import unittest

from backend.audio import Features, Reference
from backend.game import QUICK_LOBBY_TIMEOUT, Game, GameError


class GameTests(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.game = Game(clock=lambda: self.now)
        self.host = self.game.create('Host')
        self.code = self.host['code']
        self.token = self.host['playerToken']
        self.owner = self.host['hostToken']

    def action(self, action, round_no):
        self.game.host_action(self.code, self.owner, action, round_no)

    def state(self):
        return self.game.state(self.code, self.token)

    def test_room_capacity_names_and_authorization(self):
        for count in range(7):
            self.game.join(self.code, f'Player {count}')
        with self.assertRaisesRegex(GameError, 'already taken'):
            self.game.join(self.code, ' HOST ')
        with self.assertRaisesRegex(GameError, 'full'):
            self.game.join(self.code, 'Ninth')
        other = self.game.create('Other room')
        with self.assertRaisesRegex(GameError, 'not valid'):
            self.game.state(other['code'], self.token)
        with self.assertRaisesRegex(GameError, 'Only the host'):
            self.game.host_action(self.code, self.token, 'start', 0)
        self.assertNotIn('playerToken', str(self.state()))
        self.assertNotIn(self.owner, str(self.state()))

    def test_duplicate_submission_and_tied_results(self):
        guest = self.game.join(self.code, 'Guest')
        self.action('start', 0)
        with self.assertRaises(GameError):
            self.action('start', 0)
        with self.assertRaisesRegex(GameError, 'already started'):
            self.game.join(self.code, 'Late guest')
        self.game.submit(self.code, self.token, 1, 'standard')
        self.assertIsNone(self.state()['players'][0]['points'])
        with self.assertRaisesRegex(GameError, 'already submitted'):
            self.game.submit(self.code, self.token, 1, 'alternate')
        self.game.submit(self.code, guest['playerToken'], 1, 'standard')
        state = self.state()
        self.assertEqual(state['phase'], 'results')
        self.assertEqual([player['rank'] for player in state['players']], [1, 1])
        self.assertEqual([player['total'] for player in state['players']], [75, 75])

    def test_late_missing_and_room_expiry(self):
        self.action('start', 0)
        self.now = 30
        with self.assertRaisesRegex(GameError, 'closed'):
            self.game.submit(self.code, self.token, 1, 'standard')
        self.assertTrue(self.state()['players'][0]['missing'])
        self.now = 1800
        with self.assertRaisesRegex(GameError, 'expired'):
            self.state()

    def test_ten_rounds_and_stale_requests(self):
        self.action('start', 0)
        for round_no in range(1, 11):
            with self.assertRaises(GameError):
                self.game.submit(self.code, self.token, round_no - 1, 'standard')
            self.game.submit(self.code, self.token, round_no, 'alternate')
            if round_no < 10:
                self.action('next', round_no)
        self.assertEqual(self.state()['phase'], 'finished')
        self.assertEqual(self.state()['players'][0]['total'], 500)
        with self.assertRaises(GameError):
            self.action('next', 10)

    def test_leaving_revokes_access_and_can_close_round(self):
        guest = self.game.join(self.code, 'Guest')
        self.action('start', 0)
        self.game.submit(self.code, self.token, 1, 'standard')
        self.game.leave(self.code, guest['playerToken'])
        with self.assertRaises(GameError):
            self.game.state(self.code, guest['playerToken'])
        self.assertEqual(self.state()['phase'], 'results')
        self.assertTrue(self.state()['players'][1]['missing'])

    def test_tier_voting_preserves_replay_order_and_uses_ai_only_for_equal_averages(self):
        reference = Reference('Fixture', '', '', '', '', b'', Features(1, (), ()))
        game = Game(rounds=1, references=(reference,))
        host = game.create('Host')
        code, token = host['code'], host['playerToken']
        guest = game.join(code, 'Guest')
        third = game.join(code, 'Third')
        game.host_action(code, host['hostToken'], 'start', 0)
        game.submit(code, guest['playerToken'], 1, b'guest')
        self.assertEqual(game.state(code, token)['replays'], [])
        game.submit(code, token, 1, b'host')
        game.submit(code, third['playerToken'], 1, b'third')
        expected = [guest['playerId'], host['playerId'], third['playerId']]
        state = game.state(code, token)
        self.assertEqual(state['phase'], 'voting')
        self.assertEqual([clip['id'] for clip in state['replays']], expected)
        self.assertIsNone(game.take_scoring_work())
        with self.assertRaisesRegex(GameError, 'another player'):
            game.vote_attempt(code, token, 1, host['playerId'], 'perfect')
        game.vote_attempt(code, token, 1, guest['playerId'], 'great')
        self.assertEqual(game.state(code, token)['myVotes'], {guest['playerId']: 'great'})
        self.assertEqual(game.state(code, guest['playerToken'])['myVotes'], {})
        with self.assertRaisesRegex(GameError, 'already voted'):
            game.vote_attempt(code, token, 1, guest['playerId'], 'perfect')
        for voter, target, tier in ((host, third, 'okay'), (guest, host, 'good'), (guest, third, 'okay'),
                                    (third, host, 'amazing'), (third, guest, 'great')):
            game.vote_attempt(code, voter['playerToken'], 1, target['playerId'], tier)
        room, _, clips = game.take_scoring_work()
        self.assertEqual(set(clips), {host['playerId'], guest['playerId']})
        game.finish_scoring(room, {host['playerId']: 49, guest['playerId']: 50}, set())
        state = game.state(code, token)
        self.assertEqual([clip['id'] for clip in state['replays']], expected)
        self.assertTrue(state['tiebreakUsed'])
        self.assertEqual([(player['points'], player['total'], player['roundRank']) for player in state['players']],
                         [(70, 70, 2), (70, 70, 1), (50, 50, 3)])

    def test_voting_timeout_counts_partial_ballots_without_scoring_unrated_attempts(self):
        reference = Reference('Fixture', '', '', '', '', b'', Features(1, (), ()))
        game = Game(clock=lambda: self.now, rounds=1, references=(reference,), replay_seconds=1)
        host = game.create('Host')
        code, token = host['code'], host['playerToken']
        guest = game.join(code, 'Guest')
        game.host_action(code, host['hostToken'], 'start', 0)
        game.submit(code, token, 1, b'host')
        game.submit(code, guest['playerToken'], 1, b'guest')
        game.vote_attempt(code, token, 1, guest['playerId'], 'perfect')
        self.now = 2
        self.assertEqual(game.replay(code, token, 1, guest['playerId']), b'guest')
        self.now += game.state(code, token)['remainingSeconds']
        state = game.state(code, token)
        self.assertEqual(state['phase'], 'finished')
        self.assertEqual([player['points'] for player in state['players']], [90, None])
        self.assertIsNone(game.take_scoring_work())
        with self.assertRaisesRegex(GameError, 'Voting is closed'):
            game.vote_attempt(code, guest['playerToken'], 1, host['playerId'], 'perfect')
        self.now += 1
        self.assertEqual(game.state(code, token)['replays'], [])

    def test_quick_play_starts_on_two_distinct_votes_and_keeps_private_rooms_separate(self):
        first = self.game.quick_play('First')
        second = self.game.quick_play('Second')
        code = first['code']
        first_token, second_token = first['playerToken'], second['playerToken']
        self.assertEqual(second['code'], code)
        self.assertNotEqual(code, self.code)
        self.assertNotIn('hostToken', first)
        with self.assertRaises(GameError):
            self.game.vote_start(code, self.token)
        with self.assertRaises(GameError):
            self.game.vote_start(self.code, self.token)
        self.game.vote_start(code, first_token)
        self.game.vote_start(code, first_token)
        self.assertEqual(self.game.state(code, first_token)['startVotes'], 1)
        self.assertEqual(self.game.state(code, first_token)['phase'], 'lobby')
        self.game.vote_start(code, second_token)
        self.assertEqual(self.game.state(code, first_token)['round'], 1)
        self.assertNotEqual(self.game.quick_play('Late')['code'], code)
        self.game.submit(code, first_token, 1, 'standard')
        self.game.submit(code, second_token, 1, 'standard')
        self.game.leave(code, first_token)
        self.game.quick_next(code, second_token, 1)
        self.assertEqual(self.game.state(code, second_token)['round'], 2)

    def test_quick_play_leaving_removes_vote_and_empty_room(self):
        first = self.game.quick_play('First')
        second = self.game.quick_play('Second')
        code = first['code']
        self.game.vote_start(code, first['playerToken'])
        self.game.leave(code, first['playerToken'])
        self.game.vote_start(code, second['playerToken'])
        self.assertEqual(self.game.state(code, second['playerToken'])['phase'], 'lobby')
        self.assertEqual(self.game.state(code, second['playerToken'])['startVotes'], 1)
        self.game.leave(code, second['playerToken'])
        self.assertNotIn(code, self.game.rooms)

    def test_quick_play_expires_idle_seat_but_preserves_polling_players(self):
        first = self.game.quick_play('First')
        second = self.game.quick_play('Second')
        code = first['code']
        self.game.vote_start(code, first['playerToken'])
        self.now = QUICK_LOBBY_TIMEOUT - 1
        self.game.state(code, second['playerToken'])
        self.now = QUICK_LOBBY_TIMEOUT
        self.game.vote_start(code, second['playerToken'])
        state = self.game.state(code, second['playerToken'])
        self.assertEqual(state['phase'], 'lobby')
        self.assertEqual(state['startVotes'], 1)
        self.assertEqual([player['name'] for player in state['players']], ['Second'])

    def test_quick_play_skips_full_lobby_and_fills_freed_spot(self):
        players = [self.game.quick_play(f'Player {number}') for number in range(8)]
        code = players[0]['code']
        self.assertTrue(all(player['code'] == code for player in players))
        self.assertNotEqual(self.game.quick_play('Overflow')['code'], code)
        self.game.leave(code, players[-1]['playerToken'])
        self.assertEqual(self.game.quick_play('Replacement')['code'], code)