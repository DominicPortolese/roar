import argparse
import asyncio
import json
import math
import platform
import random
from collections import Counter
from pathlib import Path
from statistics import median
from time import perf_counter

import httpx

from backend.audio import Reference, Score, ScoringProvider, SignalBaseline, decode_wave, encode_wave, load_references
from backend.game import Game
from backend.main import create_app

ROOT = Path(__file__).resolve().parent.parent


def peak_rss_mib() -> float:
    if platform.system() != 'Windows':
        import resource

        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return rss / (2 ** 20 if platform.system() == 'Darwin' else 1024)

    import ctypes
    from ctypes import wintypes

    class MemoryCounters(ctypes.Structure):
        _fields_ = [('size', wintypes.DWORD), ('page_faults', wintypes.DWORD)] + [
            (name, ctypes.c_size_t) for name in ('peak_working_set', 'working_set', 'peak_paged_pool', 'paged_pool',
                                                'peak_nonpaged_pool', 'nonpaged_pool', 'pagefile', 'peak_pagefile')
        ]

    current_process = ctypes.WinDLL('kernel32', use_last_error=True).GetCurrentProcess
    current_process.restype = wintypes.HANDLE
    memory_info = ctypes.WinDLL('psapi', use_last_error=True).GetProcessMemoryInfo
    memory_info.argtypes = (wintypes.HANDLE, ctypes.POINTER(MemoryCounters), wintypes.DWORD)
    counters = MemoryCounters(size=ctypes.sizeof(MemoryCounters))
    if not memory_info(current_process(), ctypes.byref(counters), counters.size):
        raise ctypes.WinError(ctypes.get_last_error())
    return counters.peak_working_set / 2 ** 20


def timing(values: list[float]) -> dict:
    ordered = sorted(values)
    return {'n': len(values), 'median_ms': round(median(values) * 1000, 1),
            'p95_ms': round(ordered[math.ceil(0.95 * len(values)) - 1] * 1000, 1)}


def fixtures(reference: Reference, catalog: tuple[Reference, ...]) -> dict[str, bytes]:
    samples = decode_wave(reference.playback)
    similar = next(item for item in catalog if item.label == reference.label and item is not reference)
    mismatch = next(item for item in catalog if item.label != reference.label)
    wrong_samples = decode_wave(mismatch.playback)
    noise = random.Random(741)
    noise_scale = math.sqrt(sum(value * value for value in samples) / len(samples)) * 10 ** (-12 / 20)

    def wave_for(values):
        return encode_wave(tuple(round(max(-32768, min(32767, value))) for value in values))

    return {
        'exact': reference.playback,
        'quiet_minus_12_db': wave_for(value * 10 ** (-12 / 20) for value in samples),
        'white_noise_12_db_snr': wave_for(value + noise.gauss(0, noise_scale) for value in samples),
        'shortened': wave_for(samples[:len(samples) * 3 // 4]),
        'same_animal_different_source': similar.playback,
        'different_animal': mismatch.playback,
        'different_animal_with_reference_bleed': wave_for(
            wrong + 0.25 * samples[index % len(samples)] for index, wrong in enumerate(wrong_samples)
        ),
        'two_sources': wave_for((first + second) * 0.5 for first, second in zip(samples, wrong_samples)),
    }


class TimedProvider:
    def __init__(self, provider: ScoringProvider):
        self.provider = provider
        self.name = provider.name
        self.elapsed: list[float] = []

    def score(self, reference: Reference, payload: bytes) -> Score:
        started = perf_counter()
        result = self.provider.score(reference, payload)
        self.elapsed.append(perf_counter() - started)
        return result


class TimedGame(Game):
    def __init__(self, references: tuple[Reference, ...]):
        super().__init__(references=references)
        self.close_time: dict[int, float] = {}
        self.claim_time: dict[int, float] = {}

    def _close(self, room):
        self.close_time[room.round_no] = perf_counter()
        super()._close(room)

    def take_scoring_work(self):
        work = super().take_scoring_work()
        if work:
            self.claim_time[work[0].round_no] = perf_counter()
        return work


async def simulate(provider: TimedProvider, catalog: tuple[Reference, ...], inputs: dict[bytes, dict[str, bytes]]):
    game = TimedGame(catalog)
    app = create_app(game, scoring_provider=provider)
    close_to_claim, close_to_reveal, upload_to_reveal = [], [], []
    totals: Counter[str] = Counter()
    seen_references = set()
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url='http://benchmark.invalid',
    ) as client:
        host = (await client.post('/api/rooms', json={'name': 'Fixture 1'})).raise_for_status().json()
        path = f"/api/rooms/{host['code']}"
        room_members = [host]
        for index in range(2, 9):
            joined = await client.post(f'{path}/join', json={'name': f'Fixture {index}'})
            room_members.append(joined.raise_for_status().json())
        headers = [{'X-Roar-Session': player['playerToken']} for player in room_members]
        host_header = {'X-Roar-Host': host['hostToken']}
        for round_no in range(1, 11):
            action = 'start' if round_no == 1 else 'next'
            change = await client.post(f'{path}/host', headers=host_header, json={'action': action, 'round': round_no - 1})
            change.raise_for_status()
            reference = (await client.get(f'{path}/reference/{round_no}', headers=headers[0])).raise_for_status().content
            assert reference not in seen_references, 'A reference was repeated'
            seen_references.add(reference)
            replay = f"{path}/replay/{round_no}/{room_members[0]['playerId']}"
            before = await client.get(replay, headers=headers[1])
            assert before.status_code == 404, 'Replay visible before the round closed'

            expected = 8 if round_no < 10 else 6
            attempts = list(inputs[reference].values())[:expected]
            requests = list(zip(headers, attempts))
            if round_no == 1:
                requests.append(requests[0])
            started = perf_counter()
            responses = await asyncio.gather(*(client.post(
                f'{path}/capture/{round_no}', headers={**member, 'Content-Type': 'audio/wav'}, content=clip,
            ) for member, clip in requests))
            assert Counter(response.status_code for response in responses) == (
                {204: expected, 409: 1} if round_no == 1 else {204: expected}
            ), [response.status_code for response in responses]
            if expected != 8:
                closed = await client.post(f'{path}/host', headers=host_header, json={'action': 'close', 'round': round_no})
                closed.raise_for_status()

            for voter in room_members:
                for attempt in room_members[:expected]:
                    if voter != attempt:
                        game.vote_attempt(host['code'], voter['playerToken'], round_no, attempt['playerId'], 'great')

            while True:
                snapshot = (await client.get(path, headers=headers[0])).raise_for_status().json()
                if snapshot['phase'] in {'results', 'finished'}:
                    observed = perf_counter()
                    break
                if perf_counter() - started > 15:
                    raise RuntimeError('Results were not visible within 15 seconds.')
                await asyncio.sleep(0.08)

            assert snapshot['provider'] == provider.name
            assert sum(player['missing'] for player in snapshot['players']) == 8 - expected
            assert snapshot['submissionCount'] == expected
            for player in snapshot['players']:
                assert player['missing'] == (player['points'] is None)
                assert player['missing'] or player['points'] == 70
                totals[player['id']] += player['points'] or 0
                assert totals[player['id']] == player['total'], 'A round was scored more than once'
            shared = await client.get(replay, headers=headers[1])
            outsider = await client.get(replay, headers={'X-Roar-Session': 'not-in-this-room'})
            assert shared.content == attempts[0] and outsider.status_code == 403
            if expected == 8:
                close_to_claim.append(game.claim_time[round_no] - game.close_time[round_no])
                close_to_reveal.append(observed - game.close_time[round_no])
                upload_to_reveal.append(observed - started)
        assert snapshot['phase'] == 'finished' and len(seen_references) == 10
    return {'accepted_clips': len(provider.elapsed), 'per_clip': timing(provider.elapsed),
            'round_close_to_claim': timing(close_to_claim), 'round_close_to_visible': timing(close_to_reveal),
            'first_upload_to_visible': timing(upload_to_reveal)}


def main():
    parser = argparse.ArgumentParser(description='Measure Roar providers on public, non-human fixtures.')
    parser.add_argument('--provider', choices=('baseline', 'yamnet', 'yamnet-contrast'), required=True)
    parser.add_argument('--model-dir', type=Path, default=ROOT / 'model-cache' / 'yamnet-tf2-v1')
    arguments = parser.parse_args()

    started = perf_counter()
    catalog = load_references(ROOT / 'audio' / 'manifest.json')
    reference_ms = (perf_counter() - started) * 1000
    if len(catalog) != 10:
        raise RuntimeError('This benchmark expects the ten documented reference clips.')
    started = perf_counter()
    if arguments.provider != 'baseline':
        from backend.yamnet import YamnetContrastProvider, YamnetProvider

        model = YamnetContrastProvider if arguments.provider == 'yamnet-contrast' else YamnetProvider
        provider: ScoringProvider = model(arguments.model_dir, catalog)
    else:
        provider = SignalBaseline()
    load_ms = (perf_counter() - started) * 1000
    init_rss = peak_rss_mib()
    inputs = {asset.playback: fixtures(asset, catalog) for asset in catalog}
    session = asyncio.run(simulate(TimedProvider(provider), catalog, inputs))
    comparisons = []
    for asset in catalog:
        examples = inputs[asset.playback]
        if arguments.provider == 'yamnet-contrast':
            held_out = examples['different_animal']
            comparisons.append({label: provider.score_excluding(asset, clip, held_out)
                                for label, clip in examples.items()})
        else:
            comparisons.append({label: provider.score(asset, clip) for label, clip in examples.items()})
    variants = {}
    for label in comparisons[0]:
        points = [result[label].points for result in comparisons]
        variants[label] = {'min': min(points), 'median': median(points), 'max': max(points)}
    def separation(same: str, other: str) -> int:
        return sum(result[same].similarity > result[other].similarity for result in comparisons)

    print(json.dumps({
        'provider': arguments.provider, 'python': platform.python_version(), 'os': platform.platform(),
        'reference_preprocessing_ms': round(reference_ms, 1), 'provider_init_ms': round(load_ms, 1),
        'peak_rss_at_init_mib': round(init_rss, 1), 'peak_rss_total_mib': round(peak_rss_mib(), 1),
        'simulated_session': session, 'quality_fixture_scores': variants,
        'same_animal_ranked_above_different_animal': separation('same_animal_different_source', 'different_animal'),
        'different_with_bleed_ranked_above_without': separation('different_animal_with_reference_bleed', 'different_animal'),
    }, indent=2))


if __name__ == '__main__':
    main()