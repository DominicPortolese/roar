import base64
import hashlib
import hmac
from dataclasses import dataclass, field
from time import time
from typing import Annotated, Literal

from pydantic import BaseModel, Field

VOICE_IDLE_SECONDS = 10
VOICE_MAX_BODY_BYTES = 72 * 1024
JoinId = Annotated[str, Field(pattern=r'^[a-f0-9-]{36}$')]


class VoiceDescription(BaseModel):
    target: str = Field(min_length=1, max_length=32)
    joinId: JoinId
    type: Literal['offer', 'answer']
    sdp: str = Field(min_length=1, max_length=8192)


class VoiceUpdate(BaseModel):
    joinId: JoinId
    leave: bool = False
    descriptions: list[VoiceDescription] = Field(default_factory=list, max_length=7)


class VoiceConflict(Exception):
    pass


@dataclass
class VoicePeer:
    join_id: str
    seen: float
    descriptions: dict[str, VoiceDescription] = field(default_factory=dict)


class VoiceChannel:
    def __init__(self):
        self.peers: dict[str, VoicePeer] = {}

    def remove(self, player_id: str):
        if self.peers.pop(player_id, None) is not None:
            for peer in self.peers.values():
                peer.descriptions.pop(player_id, None)

    def sweep(self, now: float):
        for player_id, peer in tuple(self.peers.items()):
            if now - peer.seen >= VOICE_IDLE_SECONDS:
                self.remove(player_id)

    def update(self, player_id: str, now: float, update: VoiceUpdate) -> list[dict]:
        peer = self.peers.get(player_id)
        if update.leave:
            if peer and peer.join_id == update.joinId:
                self.remove(player_id)
            return []
        if peer and peer.join_id != update.joinId:
            raise VoiceConflict('Voice is already open for this player in another tab.')
        if not peer:
            peer = self.peers[player_id] = VoicePeer(update.joinId, now)
        peer.seen = now
        for description in update.descriptions:
            target = self.peers.get(description.target)
            if not target or description.target == player_id or target.join_id != description.joinId:
                continue
            expected = 'offer' if player_id < description.target else 'answer'
            if description.type == expected:
                peer.descriptions[description.target] = description

        return [{'id': other_id, 'joinId': other.join_id,
                 'description': {'type': signal.type, 'sdp': signal.sdp} if signal else None}
                for other_id, other in self.peers.items() if other_id != player_id
                for signal in (other.descriptions.get(player_id),)]


def ice_servers(player_id: str, stun_url: str, turn_url: str, turn_secret: str) -> list[dict[str, str]]:
    servers = [{'urls': stun_url}] if stun_url else []
    if turn_url and turn_secret:
        username = f'{int(time()) // 600 * 600 + 1200}:{player_id}'
        signature = hmac.new(turn_secret.encode(), username.encode(), hashlib.sha1).digest()
        servers.append({'urls': turn_url, 'username': username, 'credential': base64.b64encode(signature).decode()})
    return servers