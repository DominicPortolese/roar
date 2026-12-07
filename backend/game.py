from collections.abc import Callable
from dataclasses import dataclass, field
from fractions import Fraction
from secrets import SystemRandom, choice, token_urlsafe
from time import monotonic

from backend.audio import MAX_CLIP_SECONDS, Reference
from backend.voice import VoiceChannel

QUICK_LOBBY_TIMEOUT = 60
VOTING_SECONDS = 90
VOTE_POINTS = {'okay': 50, 'good': 60, 'great': 70, 'amazing': 80, 'perfect': 90}
REPLAY_PHASES = {'voting', 'scoring', 'results', 'finished'}


class GameError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


@dataclass
class Player:
    name: str
    token: str = field(default_factory=token_urlsafe)
    total: int = 0
    active: bool = True
    last_seen: float = 0


@dataclass
class Room:
    code: str
    touched_at: float
    host_token: str = field(default_factory=token_urlsafe)
    quick: bool = False
    start_votes: set[str] = field(default_factory=set)
    players: dict[str, Player] = field(default_factory=dict)
    phase: str = 'lobby'
    round_no: int = 0
    deadline: float = 0
    eligible: tuple[str, ...] = ()
    submissions: dict[str, str] = field(default_factory=dict)
    points: dict[str, int] = field(default_factory=dict)
    references: tuple[Reference, ...] = ()
    clips: dict[str, bytes] = field(default_factory=dict)
    score_audio: dict[str, bytes] = field(default_factory=dict)
    votes: dict[str, dict[str, str]] = field(default_factory=dict)
    averages: dict[str, Fraction] = field(default_factory=dict)
    round_ranks: dict[str, int] = field(default_factory=dict)
    tiebreak_used: bool = False
    replay_until: float = 0
    voice: VoiceChannel = field(default_factory=VoiceChannel)


class Game:
    def __init__(self, clock: Callable[[], float] = monotonic, rounds: int = 10,
                 round_seconds: int = 30, room_seconds: int = 1800, max_rooms: int = 100,
                 references: tuple[Reference, ...] | None = None, replay_seconds: int = 60):
        if not 1 <= rounds <= 10 or min(round_seconds, room_seconds, max_rooms, replay_seconds) < 1:
            raise ValueError('Invalid local game limits.')
        self.clock = clock
        self.rounds = rounds
        self.round_seconds = round_seconds
        self.room_seconds = room_seconds
        self.max_rooms = max_rooms
        self.references = references
        self.replay_seconds = replay_seconds
        self.rooms: dict[str, Room] = {}

    def sweep(self):
        now = self.clock()
        for room in tuple(self.rooms.values()):
            if room.quick and room.phase == 'lobby':
                for player_id, player in tuple(room.players.items()):
                    if now - player.last_seen >= QUICK_LOBBY_TIMEOUT:
                        del room.players[player_id]
                        room.start_votes.discard(player_id)
                if not room.players:
                    self._remove(room)
                continue
            if now - room.touched_at >= self.room_seconds:
                self._remove(room)
                continue
            if room.clips and room.phase in {'results', 'finished'} and now >= room.replay_until:
                room.clips.clear()
                room.voice.peers.clear()
            room.voice.sweep(now)
            if room.phase == 'recording' and now >= room.deadline:
                self._close(room)
            if room.phase == 'voting' and now >= room.deadline:
                self._close_voting(room)

    def _remove(self, room: Room):
        room.clips.clear()
        room.score_audio.clear()
        room.voice.peers.clear()
        del self.rooms[room.code]

    def _room(self, code: str) -> Room:
        self.sweep()
        if code not in self.rooms:
            raise GameError(404, 'Room not found or expired.')
        return self.rooms[code]

    def create(self, name: str) -> dict:
        self.sweep()
        room, session = self._create_room(name, quick=False)
        return {**session, 'hostToken': room.host_token}

    def quick_play(self, name: str) -> dict:
        self.sweep()
        for room in self.rooms.values():
            if room.quick and room.phase == 'lobby' and len(room.players) < 8:
                return self._join(room, name)
        _, session = self._create_room(name, quick=True)
        return session

    def _create_room(self, name: str, *, quick: bool) -> tuple[Room, dict]:
        if len(self.rooms) >= self.max_rooms:
            raise GameError(429, 'Too many open rooms. Try again later.')
        code = ''
        while not code or code in self.rooms:
            code = ''.join(choice('ABCDEFGHJKLMNPQRSTUVWXYZ23456789') for _ in range(6))
        room = Room(code, self.clock(), quick=quick)
        session = self._join(room, name)
        self.rooms[code] = room
        return room, session

    def join(self, code: str, name: str) -> dict:
        room = self._room(code)
        if room.quick:
            raise GameError(409, 'Use Quick Play to join an open lobby.')
        return self._join(room, name)

    def _join(self, room: Room, name: str) -> dict:
        name = name.strip()
        if not 1 <= len(name) <= 24 or not name.isprintable():
            raise GameError(422, 'Enter a display name of 1 to 24 characters.')
        if room.phase != 'lobby':
            raise GameError(409, 'This game already started.')
        if any(player.name.casefold() == name.casefold() for player in room.players.values()):
            raise GameError(409, 'That display name is already taken.')
        if len(room.players) >= 8:
            raise GameError(409, 'This room is full.')
        player_id = token_urlsafe(9)
        player = Player(name, last_seen=self.clock())
        room.players[player_id] = player
        room.touched_at = self.clock()
        return {'code': room.code, 'playerId': player_id, 'playerToken': player.token}

    def _player(self, room: Room, token: str) -> str:
        for player_id, player in room.players.items():
            if player.active and player.token == token:
                return player_id
        raise GameError(403, 'Your player session is not valid for this room.')

    def host_action(self, code: str, token: str, action: str, expected_round: int):
        room = self._room(code)
        if room.quick or room.host_token != token:
            raise GameError(403, 'Only the host can do that.')
        if room.round_no != expected_round:
            raise GameError(409, 'This round has already changed.')
        if action == 'end':
            self._remove(room)
            return
        if (action == 'start' and room.phase == 'lobby'
                or action == 'next' and room.phase == 'results'):
            self._start_round(room)
        elif action == 'close' and room.phase == 'recording':
            self._close(room)
        else:
            raise GameError(409, 'That action is not available now.')
        room.touched_at = self.clock()

    def vote_start(self, code: str, token: str) -> bool:
        room = self._room(code)
        player_id = self._player(room, token)
        if not room.quick or room.phase != 'lobby':
            raise GameError(409, 'This lobby is not accepting start votes.')
        room.players[player_id].last_seen = self.clock()
        if player_id in room.start_votes:
            return False
        if len(room.start_votes) == 1:
            self._start_round(room)
            return True
        room.start_votes.add(player_id)
        room.touched_at = self.clock()
        return False

    def quick_next(self, code: str, token: str, expected_round: int):
        room = self._room(code)
        self._player(room, token)
        if not room.quick or room.phase != 'results' or room.round_no != expected_round:
            raise GameError(409, 'The next round is not available.')
        self._start_round(room)

    def _start_round(self, room: Room):
        if room.round_no == 0 and self.references is not None:
            if len(self.references) < self.rounds:
                shortfall = self.rounds - len(self.references)
                raise GameError(409, f'Only {len(self.references)} reference clips are available. '
                                     f'Add {shortfall} more or lower the configured round count for local play.')
            room.references = tuple(SystemRandom().sample(self.references, self.rounds))
        room.eligible = tuple(player_id for player_id, player in room.players.items() if player.active)
        if not room.eligible:
            raise GameError(409, 'At least one player is needed.')
        room.round_no += 1
        room.phase = 'recording'
        room.touched_at = self.clock()
        room.deadline = room.touched_at + self.round_seconds
        room.start_votes.clear()
        room.submissions.clear()
        room.points.clear()
        room.clips.clear()
        room.voice.peers.clear()
        room.votes.clear()
        room.averages.clear()
        room.round_ranks.clear()
        room.tiebreak_used = False
        room.replay_until = 0

    def _submission_target(self, code: str, token: str, expected_round: int) -> tuple[Room, str]:
        room = self._room(code)
        player_id = self._player(room, token)
        if room.round_no != expected_round or room.phase != 'recording' or player_id not in room.eligible:
            raise GameError(409, 'This round is closed.')
        if player_id in room.submissions:
            raise GameError(409, 'You already submitted this round.')
        return room, player_id

    def check_capture(self, code: str, token: str, expected_round: int) -> str:
        if self.references is None:
            raise GameError(409, 'This room uses simulated fixtures only.')
        _, player_id = self._submission_target(code, token, expected_round)
        return player_id

    def submit(self, code: str, token: str, expected_round: int, attempt: str | bytes):
        room, player_id = self._submission_target(code, token, expected_round)
        if isinstance(attempt, bytes):
            if self.references is None:
                raise GameError(409, 'This room uses simulated fixtures only.')
            room.clips[player_id] = attempt
            attempt = 'audio'
        elif self.references is not None:
            raise GameError(409, 'This room requires a microphone recording.')
        room.submissions[player_id] = attempt
        room.touched_at = self.clock()
        self._maybe_close(room)

    def leave(self, code: str, token: str):
        room = self._room(code)
        player_id = self._player(room, token)
        room.voice.remove(player_id)
        if room.phase == 'lobby':
            del room.players[player_id]
            room.start_votes.discard(player_id)
        else:
            room.players[player_id].active = False
            if room.phase == 'recording':
                self._maybe_close(room)
            elif room.phase == 'voting':
                self._maybe_close_voting(room)
        if room.quick and not any(player.active for player in room.players.values()):
            self._remove(room)
            return
        room.touched_at = self.clock()

    def _maybe_close(self, room: Room):
        if all(player_id in room.submissions or not room.players[player_id].active
               for player_id in room.eligible):
            self._close(room)

    def _close(self, room: Room):
        if self.references is not None and room.clips:
            room.phase = 'voting'
            room.deadline = self.clock() + VOTING_SECONDS
            self._maybe_close_voting(room)
            return
        points = ({player_id: 75 if attempt == 'standard' else 50
                   for player_id, attempt in room.submissions.items()} if self.references is None else {})
        self._finish(room, points)

    def vote_attempt(self, code: str, token: str, expected_round: int, member_id: str, tier: str):
        room = self._room(code)
        voter = self._player(room, token)
        if room.phase != 'voting' or room.round_no != expected_round:
            raise GameError(409, 'Voting is closed for that round.')
        if voter == member_id or member_id not in room.clips:
            raise GameError(422, 'Choose another player\'s submitted attempt.')
        if tier not in VOTE_POINTS:
            raise GameError(422, 'Choose a tier from Okay to Perfect.')
        ballot = room.votes.setdefault(voter, {})
        if member_id in ballot and ballot[member_id] != tier:
            raise GameError(409, 'You already voted on this attempt.')
        ballot[member_id] = tier
        room.touched_at = self.clock()
        self._maybe_close_voting(room)

    def _maybe_close_voting(self, room: Room):
        if all(not room.players[voter].active or all(
                voter == member_id or member_id in room.votes.get(voter, {}) for member_id in room.clips
        ) for voter in room.eligible):
            self._close_voting(room)

    def _close_voting(self, room: Room):
        groups: dict[Fraction, list[str]] = {}
        for member_id in room.clips:
            ratings = [VOTE_POINTS[ballot[member_id]] for ballot in room.votes.values() if member_id in ballot]
            if ratings:
                average = Fraction(sum(ratings), len(ratings))
                room.averages[member_id] = average
                groups.setdefault(average, []).append(member_id)
        room.score_audio = {member_id: room.clips[member_id]
                            for group in groups.values() if len(group) > 1 for member_id in group}
        if room.score_audio:
            room.phase = 'scoring'
        else:
            self._finish_voting(room, {})

    def take_scoring_work(self) -> tuple[Room, Reference, dict[str, bytes]] | None:
        for room in self.rooms.values():
            if room.phase == 'scoring' and room.score_audio:
                audio, room.score_audio = room.score_audio, {}
                return room, room.references[room.round_no - 1], audio
        return None

    def finish_scoring(self, room: Room, points: dict[str, int], errors: set[str]):
        if self.rooms.get(room.code) is room and room.phase == 'scoring':
            self._finish_voting(room, {member_id: score for member_id, score in points.items() if member_id not in errors})

    def _finish_voting(self, room: Room, scores: dict[str, int]):
        groups: dict[Fraction, list[str]] = {}
        for member_id, average in room.averages.items():
            groups.setdefault(average, []).append(member_id)
        position = 1
        for _, group in sorted(groups.items(), reverse=True):
            keys = {member_id: scores[member_id] for member_id in group} if all(
                member_id in scores for member_id in group) else dict.fromkeys(group, 0)
            room.tiebreak_used |= len(set(keys.values())) > 1
            ranks: dict[int, int] = {}
            for member_id in sorted(group, key=keys.__getitem__, reverse=True):
                room.round_ranks[member_id] = ranks.setdefault(keys[member_id], position)
                position += 1
        self._finish(room, {member_id: int(average + Fraction(1, 2)) for member_id, average in room.averages.items()})

    def _finish(self, room: Room, points: dict[str, int]):
        room.points = {player_id: awarded_points(raw) for player_id, raw in points.items()}
        for player_id, points in room.points.items():
            room.players[player_id].total += points
        room.replay_until = self.clock() + self.replay_seconds
        room.phase = 'finished' if room.round_no == self.rounds else 'results'

    def reference(self, code: str, token: str, round_no: int) -> Reference | None:
        room = self._room(code)
        self._player(room, token)
        if room.phase != 'recording' or round_no != room.round_no:
            raise GameError(404, 'There is no active reference for that round.')
        return room.references[round_no - 1] if room.references else None

    def replay(self, code: str, token: str, round_no: int, member_id: str) -> bytes:
        room = self._room(code)
        self._player(room, token)
        if room.round_no != round_no or room.phase not in REPLAY_PHASES or member_id not in room.clips:
            raise GameError(404, 'This replay is not available.')
        return room.clips[member_id]

    def voice_channel(self, code: str, token: str, round_no: int) -> tuple[VoiceChannel, str]:
        room = self._room(code)
        player_id = self._player(room, token)
        if room.round_no != round_no or room.phase not in REPLAY_PHASES or not room.clips:
            raise GameError(404, 'Voice chat is available only during the round presentation.')
        return room.voice, player_id

    def state(self, code: str, token: str) -> dict:
        room = self._room(code)
        player_id = self._player(room, token)
        if room.quick and room.phase == 'lobby':
            room.players[player_id].last_seen = self.clock()
        revealed = room.phase in {'results', 'finished'}
        ranked = sorted(room.players, key=lambda member_id: -room.players[member_id].total)
        ranks: dict[int, int] = {}
        players = []
        for index, member_id in enumerate(ranked, 1):
            player = room.players[member_id]
            players.append({
                'id': member_id, 'name': player.name, 'active': player.active,
                'total': player.total, 'rank': ranks.setdefault(player.total, index),
                'points': room.points.get(member_id) if revealed else None,
                'roundRank': room.round_ranks.get(member_id) if revealed else None,
                'missing': revealed and member_id in room.eligible and member_id not in room.submissions,
                'scoringError': False,
            })
        return {
            'code': code, 'playerId': player_id, 'phase': room.phase, 'round': room.round_no,
            'rounds': self.rounds, 'players': players, 'submitted': player_id in room.submissions,
            'quickPlay': room.quick, 'startVotes': len(room.start_votes), 'votedToStart': player_id in room.start_votes,
            'submissionCount': len(room.submissions),
            'remainingSeconds': max(0, room.deadline - self.clock()) if room.phase in {'recording', 'voting'} else 0,
            'myVotes': room.votes.get(player_id, {}).copy(),
            'tiebreakUsed': revealed and room.tiebreak_used,
            'referenceCount': self.rounds if self.references is None else len(self.references),
            'reference': room.references[room.round_no - 1].public_details() if room.references else None,
            'clipSeconds': MAX_CLIP_SECONDS,
            'replayWindowSeconds': self.replay_seconds,
            'replays': [{'id': member_id, 'name': room.players[member_id].name}
                        for member_id in room.clips] if room.phase in REPLAY_PHASES else [],
        }


def awarded_points(raw: int) -> int:
    return raw if raw >= 50 else 0