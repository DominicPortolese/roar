import asyncio
import logging
import math
import os
from collections import deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from functools import lru_cache
from pathlib import Path
from secrets import SystemRandom
from time import monotonic
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, Header, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError
from starlette.requests import ClientDisconnect

from backend.audio import (MAX_CLIP_SECONDS, MAX_WAVE_BYTES, SAMPLE_RATE, AudioError, Reference, ScoringProvider,
                           SignalBaseline, encode_wave, load_references, validate_clip)
from backend.game import Game, GameError, awarded_points
from backend.usage import UsageMetrics
from backend.voice import VOICE_MAX_BODY_BYTES, VoiceConflict, VoiceUpdate, ice_servers

logger = logging.getLogger('uvicorn.error')
MAX_UPLOADS = 8
AUDIO_HEADERS = {'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff'}


class Name(BaseModel):
    name: str = Field(min_length=1, max_length=64)


class Submission(BaseModel):
    round: int = Field(ge=1, le=10)
    fixture: Literal['standard', 'alternate']


class HostAction(BaseModel):
    round: int = Field(ge=0, le=10)
    action: Literal['start', 'close', 'next', 'end']


class AttemptVote(BaseModel):
    round: int = Field(ge=1, le=10)
    memberId: str = Field(min_length=1, max_length=32)
    tier: Literal['okay', 'good', 'great', 'amazing', 'perfect']


@lru_cache(maxsize=10)
def reference_wave(round_no: int) -> bytes:
    rate = SAMPLE_RATE
    frequency = 220 + 30 * round_no
    return encode_wave(tuple(int(6000 * math.sin(math.tau * frequency * index / rate)
                                 * min(1, index / 200, (rate - index) / 200)) for index in range(rate)))


async def read_upload(request: Request, limit: int = MAX_WAVE_BYTES) -> bytes:
    length = request.headers.get('content-length')
    limit_error = 'The recording exceeds the upload limit.' if limit == MAX_WAVE_BYTES else 'The voice message is too large.'
    if length and (not length.isdecimal() or len(length) > 9 or int(length) > limit):
        raise GameError(413, limit_error)
    payload = bytearray()
    async for chunk in request.stream():
        if len(payload) + len(chunk) > limit:
            raise GameError(413, limit_error)
        payload.extend(chunk)
    return bytes(payload)


async def read_recording(request: Request) -> bytes:
    if request.headers.get('content-type', '').partition(';')[0].strip().lower() != 'audio/wav':
        raise GameError(415, 'Upload a PCM WAV recording.')
    try:
        payload = await asyncio.wait_for(read_upload(request), timeout=5)
        return await asyncio.wait_for(asyncio.to_thread(validate_clip, payload), timeout=2)
    except AudioError as error:
        raise GameError(422, str(error)) from error
    except TimeoutError as error:
        raise GameError(408, 'The recording could not be processed in time. Try again.') from error
    except ClientDisconnect as error:
        raise GameError(400, 'The recording upload was interrupted.') from error


def score_attempts(provider: ScoringProvider, reference: Reference, audio: dict[str, bytes]):
    points: dict[str, int] = {}
    errors: set[str] = set()
    for member_id, clip in audio.items():
        try:
            points[member_id] = provider.score(reference, clip).points
        except Exception:
            logger.error('The %s provider could not score a recording.', provider.name)
            errors.add(member_id)
    return points, errors


def deployment_origin() -> str | None:
    enabled = os.getenv('ROAR_DEPLOYED', '0')
    if enabled == '0':
        return None
    if enabled != '1':
        raise RuntimeError('ROAR_DEPLOYED must be 0 or 1.')
    origin = os.getenv('ROAR_FRONTEND_ORIGIN', '')
    try:
        host = urlsplit(origin).hostname or ''
    except ValueError:
        host = ''
    if origin != f'https://{host}' or '.' not in host or any(
        char not in 'abcdefghijklmnopqrstuvwxyz0123456789-.' for char in host
    ):
        raise RuntimeError('Set ROAR_FRONTEND_ORIGIN to the exact HTTPS frontend origin without a trailing slash.')
    return origin


def create_app(game: Game | None = None, *, scoring_provider: ScoringProvider | None = None) -> FastAPI:
    origin = deployment_origin()
    mode = os.getenv('ROAR_MODE')
    if origin and (mode not in {'baseline', 'yamnet-contrast'} or game is not None or scoring_provider is not None):
        raise RuntimeError('The deployed prototype requires ROAR_MODE=baseline or yamnet-contrast and licensed references.')
    if game is None:
        if mode not in {None, 'baseline', 'yamnet', 'yamnet-contrast'}:
            raise RuntimeError('Set ROAR_MODE to baseline, yamnet, or yamnet-contrast, or set ROAR_LOCAL_TEST_MODE=1 for fixtures.')
        if mode is None and os.getenv('ROAR_LOCAL_TEST_MODE') != '1':
            raise RuntimeError('Set ROAR_LOCAL_TEST_MODE=1 for simulated mode or ROAR_MODE=baseline for recording.')
        if mode is not None and os.getenv('ROAR_LOCAL_TEST_MODE') == '1':
            raise RuntimeError('Choose either recording or simulated mode, not both.')
        root = Path(__file__).resolve().parent.parent
        audio_root = root / 'audio'
        references = None if mode is None else (
            load_references(audio_root / 'edited-manifest.json') + load_references(audio_root / 'manifest.json')[:2]
        )
        if mode in {'yamnet', 'yamnet-contrast'}:
            from backend.yamnet import YamnetContrastProvider, YamnetProvider

            model_dir = Path(os.getenv('ROAR_YAMNET_DIR', str(root / 'model-cache' / 'yamnet-tf2-v1')))
            if mode == 'yamnet-contrast':
                scoring_provider = YamnetContrastProvider(model_dir, references or ())
            else:
                scoring_provider = YamnetProvider(model_dir, references or (),
                                                  floor=float(os.getenv('ROAR_YAMNET_FLOOR', '0')),
                                                  ceiling=float(os.getenv('ROAR_YAMNET_CEILING', '1')))
        game = Game(rounds=int(os.getenv('ROAR_ROUNDS', '10')),
                    round_seconds=int(os.getenv('ROAR_ROUND_SECONDS', '30')),
                    replay_seconds=int(os.getenv('ROAR_REPLAY_SECONDS', '60')),
                    references=references, max_rooms=12)
        if origin and (not references or len(references) < game.rounds):
            raise RuntimeError('The deployed prototype does not have enough reference recordings.')

    provider = scoring_provider if scoring_provider is not None else SignalBaseline()
    provider_name = 'simulated' if game.references is None else provider.name
    usage_resource = os.getenv('ROAR_USAGE_METRICS_RESOURCE_ID')
    usage = UsageMetrics(usage_resource, os.getenv('ROAR_USAGE_METRICS_REGION', 'eastus')) if origin and usage_resource else None
    uploads: set[tuple[str, int, str]] = set()
    solo_workers = asyncio.Semaphore(2)
    request_times: deque[float] = deque()
    usage_times: deque[float] = deque()
    voice_times: deque[float] = deque()
    join_times: deque[float] = deque()
    stun_url = os.getenv('ROAR_VOICE_STUN_URL', 'stun:stun.cloudflare.com:3478' if origin else '')
    turn_url = os.getenv('ROAR_VOICE_TURN_URL', '')
    turn_secret = os.getenv('ROAR_VOICE_TURN_SECRET', '')
    if bool(turn_url) != bool(turn_secret):
        raise RuntimeError('Set both ROAR_VOICE_TURN_URL and ROAR_VOICE_TURN_SECRET to use a voice relay.')

    async def sweep_rooms():
        while True:
            await asyncio.sleep(1)
            game.sweep()

    async def score_rounds():
        while True:
            work = game.take_scoring_work()
            if work is None:
                await asyncio.sleep(0.15)
                continue
            room, reference, attempts = work
            points, errors = await asyncio.to_thread(score_attempts, provider, reference, attempts)
            attempts.clear()
            game.finish_scoring(room, points, errors)

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        logger.info('Roar scoring provider: %s', provider_name)
        tasks = [asyncio.create_task(sweep_rooms())]
        if game.references is not None:
            tasks.extend(asyncio.create_task(score_rounds()) for _ in range(2))
        stopped = asyncio.Event()
        usage_task = asyncio.create_task(usage.run(stopped)) if usage else None
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            for task in tasks:
                with suppress(asyncio.CancelledError):
                    await task
            if usage_task:
                stopped.set()
                await usage_task

    app = FastAPI(title='Roar local prototype', lifespan=lifespan, docs_url=None,
                  redoc_url=None, openapi_url=None)
    session_header = Annotated[str, Header(alias='X-Roar-Session')]
    host_header = Annotated[str, Header(alias='X-Roar-Host')]

    @app.middleware('http')
    async def rate_limit(request: Request, call_next):
        now = monotonic()
        path = request.url.path
        if path == '/healthz' and request.method == 'GET':
            return await call_next(request)
        voice_request = request.method == 'POST' and '/voice/' in path and path.startswith('/api/rooms/')
        if path.startswith('/api/rooms/usage/'):
            limits = [(usage_times, 10, 60)]
        else:
            limits = [(voice_times, 10, 1200)] if voice_request else [(request_times, 10, 240)]
        if request.method == 'POST' and (path in {'/api/rooms', '/api/rooms/quick-play'} or path.endswith('/join')):
            limits.append((join_times, 60, 40))
        for history, seconds, limit in limits:
            while history and now - history[0] >= seconds:
                history.popleft()
            if len(history) >= limit:
                return JSONResponse({'detail': 'Too many requests. Try again in a moment.'}, status_code=429)
        for history, _, _ in limits:
            history.append(now)
        return await call_next(request)

    if origin:
        app.add_middleware(CORSMiddleware, allow_origins=[origin], allow_methods=['GET', 'POST'],
                           allow_headers=['Content-Type', 'X-Roar-Session', 'X-Roar-Host'], max_age=600)

    @app.get('/healthz', status_code=204)
    async def readiness():
        return Response(status_code=204, headers={'Cache-Control': 'no-store'})

    @app.exception_handler(GameError)
    async def game_error(_request, error: GameError):
        return JSONResponse({'detail': str(error)}, status_code=error.status)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_request, _error):
        return JSONResponse({'detail': 'The request is incomplete or invalid.'}, status_code=422)

    @app.post('/api/rooms/usage/{event}', status_code=204)
    async def visit(event: Literal['visit', 'new-browser'], request: Request):
        if usage is None:
            raise GameError(404, 'Usage reporting is disabled.')
        if request.headers.get('origin') != origin:
            raise GameError(403, 'Usage reporting is only available from the playtest site.')
        usage.record('Visit')
        if event == 'new-browser':
            usage.record('DailyBrowser')

    @app.post('/api/rooms', status_code=201)
    async def create(body: Name):
        return JSONResponse(game.create(body.name), status_code=201, headers={'Cache-Control': 'no-store'})

    @app.post('/api/rooms/quick-play', status_code=201)
    async def quick_play(body: Name):
        return JSONResponse(game.quick_play(body.name), status_code=201, headers={'Cache-Control': 'no-store'})

    @app.post('/api/rooms/{code}/join', status_code=201)
    async def join(code: str, body: Name):
        return JSONResponse(game.join(code, body.name), status_code=201, headers={'Cache-Control': 'no-store'})

    def solo_catalog() -> tuple[Reference, ...]:
        if game.references is None or len(game.references) < game.rounds:
            raise GameError(409, 'Single-player needs the recording game server.')
        return game.references

    def solo_asset(index: int) -> Reference:
        catalog = solo_catalog()
        if not 0 <= index < len(catalog):
            raise GameError(404, 'That animal prompt is not available.')
        return catalog[index]

    @app.get('/api/rooms/solo')
    async def solo_game():
        catalog = solo_catalog()
        indices = SystemRandom().sample(range(len(catalog)), game.rounds)
        if usage:
            usage.record('SoloStarted')
        return JSONResponse({'prompts': [{'id': index, **catalog[index].public_details()} for index in indices],
                             'clipSeconds': MAX_CLIP_SECONDS}, headers={'Cache-Control': 'no-store'})

    @app.get('/api/rooms/solo/reference/{index}')
    async def solo_reference(index: int):
        return Response(solo_asset(index).playback, media_type='audio/wav', headers=AUDIO_HEADERS)

    @app.post('/api/rooms/solo/score/{index}')
    async def solo_score(index: int, request: Request):
        asset = solo_asset(index)
        if solo_workers.locked():
            raise GameError(429, 'The solo scoring queue is full. Try again in a moment.')
        async with solo_workers:
            playback = await read_recording(request)
            points, errors = await asyncio.to_thread(score_attempts, provider, asset, {'solo': playback})
        if errors:
            raise GameError(503, 'Could not score this attempt. Try again.')
        return JSONResponse({'points': awarded_points(points['solo'])}, headers={'Cache-Control': 'no-store'})

    @app.get('/api/rooms/{code}')
    async def state(code: str, token: session_header):
        return JSONResponse({**game.state(code, token), 'provider': provider_name}, headers={'Cache-Control': 'no-store'})

    @app.post('/api/rooms/{code}/host', status_code=204)
    async def host_action(code: str, token: host_header, body: HostAction):
        game.host_action(code, token, body.action, body.round)
        if usage and body.action == 'start':
            usage.record('PrivateStarted')

    @app.post('/api/rooms/{code}/vote-start', status_code=204)
    async def vote_start(code: str, token: session_header):
        started = game.vote_start(code, token)
        if usage and started:
            usage.record('QuickPlayStarted')

    @app.post('/api/rooms/{code}/vote-attempt', status_code=204)
    async def vote_attempt(code: str, token: session_header, body: AttemptVote):
        game.vote_attempt(code, token, body.round, body.memberId, body.tier)

    @app.post('/api/rooms/{code}/quick-next/{round_no}', status_code=204)
    async def quick_next(code: str, round_no: int, token: session_header):
        game.quick_next(code, token, round_no)

    @app.post('/api/rooms/{code}/submit', status_code=204)
    async def submit(code: str, token: session_header, body: Submission):
        game.submit(code, token, body.round, body.fixture)

    @app.post('/api/rooms/{code}/capture/{round_no}', status_code=204)
    async def capture(code: str, round_no: int, token: session_header, request: Request):
        player_id = game.check_capture(code, token, round_no)
        key = (code, round_no, player_id)
        if key in uploads:
            raise GameError(409, 'A recording is already uploading for this round.')
        if len(uploads) >= MAX_UPLOADS:
            raise GameError(429, 'The upload queue is full. Try again.')
        uploads.add(key)
        try:
            game.submit(code, token, round_no, await read_recording(request))
        finally:
            uploads.discard(key)

    @app.post('/api/rooms/{code}/leave', status_code=204)
    async def leave(code: str, token: session_header):
        game.leave(code, token)

    @app.get('/api/rooms/{code}/reference/{round_no}')
    async def reference(code: str, round_no: int, token: session_header):
        asset = game.reference(code, token, round_no)
        return Response(asset.playback if asset else reference_wave(round_no), media_type='audio/wav', headers=AUDIO_HEADERS)

    @app.get('/api/rooms/{code}/replay/{round_no}/{member_id}')
    async def replay(code: str, round_no: int, member_id: str, token: session_header):
        return Response(game.replay(code, token, round_no, member_id), media_type='audio/wav', headers=AUDIO_HEADERS)

    @app.post('/api/rooms/{code}/voice/{round_no}')
    async def voice(code: str, round_no: int, token: session_header, request: Request):
        game.voice_channel(code, token, round_no)
        try:
            payload = await asyncio.wait_for(read_upload(request, VOICE_MAX_BODY_BYTES), timeout=3)
            update = VoiceUpdate.model_validate_json(payload)
        except ValidationError as error:
            raise GameError(422, 'The voice message is invalid.') from error
        except (TimeoutError, ClientDisconnect) as error:
            raise GameError(408, 'The voice request was interrupted.') from error
        channel, player_id = game.voice_channel(code, token, round_no)
        try:
            peers = channel.update(player_id, game.clock(), update)
        except VoiceConflict as error:
            raise GameError(409, str(error)) from error
        return JSONResponse({'peers': peers, 'iceServers': ice_servers(player_id, stun_url, turn_url, turn_secret)},
                            headers={'Cache-Control': 'no-store'})

    return app