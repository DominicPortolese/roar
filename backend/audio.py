import io
import json
import math
import struct
import wave
from dataclasses import dataclass
from pathlib import Path
from statistics import median
from typing import Protocol

SAMPLE_RATE = 16_000
MAX_CLIP_SECONDS = 5
MAX_WAVE_BYTES = SAMPLE_RATE * MAX_CLIP_SECONDS * 2 + 4096
FRAME = SAMPLE_RATE // 40


class AudioError(ValueError):
    pass


@dataclass(frozen=True)
class Features:
    duration: float
    envelope: tuple[float, ...]
    pitch: tuple[float | None, ...]


@dataclass(frozen=True)
class Reference:
    label: str
    source: str
    credit: str
    license: str
    license_url: str
    playback: bytes
    features: Features
    animal: str = ''

    def public_details(self) -> dict[str, str]:
        return {'label': self.label, 'animal': self.animal, 'credit': self.credit, 'source': self.source,
                'license': self.license, 'licenseUrl': self.license_url}


def decode_wave(payload: bytes) -> tuple[int, ...]:
    if len(payload) > MAX_WAVE_BYTES:
        raise AudioError('The recording exceeds the upload limit.')
    try:
        with wave.open(io.BytesIO(payload), 'rb') as audio:
            if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (SAMPLE_RATE, 1, 2):
                raise AudioError('Expected 16 kHz mono PCM audio.')
            count = audio.getnframes()
            if not SAMPLE_RATE // 4 <= count <= SAMPLE_RATE * MAX_CLIP_SECONDS:
                raise AudioError('Record between 0.25 and 5 seconds.')
            frames = audio.readframes(count)
    except (wave.Error, EOFError, struct.error) as error:
        raise AudioError('The recording is not a valid WAV file.') from error
    if len(frames) != count * 2:
        raise AudioError('The recording ended before its declared duration.')
    return struct.unpack(f'<{count}h', frames)


def encode_wave(samples: tuple[int, ...]) -> bytes:
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setparams((1, 2, SAMPLE_RATE, len(samples), 'NONE', 'not compressed'))
        audio.writeframes(struct.pack(f'<{len(samples)}h', *samples))
    return output.getvalue()


def _rms(frame: tuple[int, ...]) -> float:
    offset = sum(frame) / len(frame)
    return math.sqrt(sum((sample - offset) ** 2 for sample in frame) / len(frame)) / 32768


def validate_clip(payload: bytes) -> bytes:
    samples = decode_wave(payload)
    if sum(_rms(samples[start:start + FRAME]) >= 0.003
           for start in range(0, len(samples), FRAME)) < 3:
        raise AudioError('The recording is too quiet. Try recording again.')
    return encode_wave(samples)


def _pitch(frame: tuple[int, ...]) -> float | None:
    downsampled = [sum(frame[start:start + 4]) / 4 for start in range(0, len(frame) - 3, 4)]
    if len(downsampled) < 75:
        return None
    mean = sum(downsampled) / len(downsampled)
    centered = [sample - mean for sample in downsampled]
    correlations = []
    for lag in range(6, 59):
        left, right = centered[:-lag], centered[lag:]
        energy = math.sqrt(sum(value * value for value in left) * sum(value * value for value in right))
        correlations.append(sum(first * second for first, second in zip(left, right)) / energy if energy else 0)
    peaks = [(index + 6, value) for index, value in enumerate(correlations[1:-1], 1)
             if value >= 0.72 and value > correlations[index - 1] and value >= correlations[index + 1]]
    if not peaks:
        return None
    strongest = max(value for _, value in peaks)
    lag = next(lag for lag, value in peaks if value >= strongest - 0.08)
    return (SAMPLE_RATE // 4) / lag


def features_for(payload: bytes) -> Features:
    samples = decode_wave(payload)
    frames = [samples[start:start + FRAME] for start in range(0, len(samples), FRAME)]
    levels = [_rms(frame) for frame in frames]
    peak = max(levels)
    gate = max(0.003, peak * 0.08)
    active = [index for index, level in enumerate(levels) if level >= gate]
    if not active:
        raise AudioError('The recording has no measurable signal.')
    first, last = active[0], active[-1] + 1
    buckets = [range(first + index * (last - first) // 16,
                     first + (index + 1) * (last - first) // 16) for index in range(16)]
    envelope = tuple(sum(levels[index] / peak for index in bucket) / len(bucket) if bucket
                     else levels[bucket.start] / peak for bucket in buckets)
    pitch = tuple(_pitch(frames[bucket.start]) if levels[bucket.start] >= gate else None for bucket in buckets)
    voiced = [value for value in pitch if value is not None]
    center = median(voiced) if voiced else 1
    return Features((last - first) * FRAME / SAMPLE_RATE, envelope,
                    tuple(math.log2(value / center) if value is not None else None for value in pitch))


@dataclass(frozen=True)
class Score:
    points: int
    similarity: float


class ScoringProvider(Protocol):
    name: str

    def score(self, reference: Reference, payload: bytes) -> Score: ...


class SignalBaseline:
    name = 'baseline'

    def score(self, reference: Reference, payload: bytes) -> Score:
        return self.compare(reference.features, features_for(payload))

    def compare(self, reference: Features, attempt: Features) -> Score:
        duration = min(reference.duration, attempt.duration) / max(reference.duration, attempt.duration)
        envelope = 1 - sum(abs(first - second) for first, second in zip(reference.envelope, attempt.envelope)) / 16
        pitch_pairs = [abs(first - second) for first, second in zip(reference.pitch, attempt.pitch)
                       if first is not None and second is not None]
        weighted = 0.25 * duration + 0.55 * envelope
        if len(pitch_pairs) >= 3:
            weighted += 0.20 * math.exp(-sum(pitch_pairs) / len(pitch_pairs))
        else:
            weighted /= 0.80
        similarity = min(1, max(0, weighted))
        return Score(round(100 * similarity), similarity)


def load_references(manifest: Path) -> tuple[Reference, ...]:
    if not manifest.exists():
        return ()
    catalog = json.loads(manifest.read_text(encoding='utf-8'))
    references = []
    root = manifest.parent.resolve()
    for item in catalog:
        path = (root / item['file']).resolve()
        if not path.is_relative_to(root) or path.suffix.lower() != '.wav':
            raise ValueError('Reference paths must be WAV files inside the audio directory.')
        with path.open('rb') as asset:
            playback = validate_clip(asset.read(MAX_WAVE_BYTES + 1))
        references.append(Reference(item['label'], item['source'], item['credit'], item['license'],
                                    item['licenseUrl'], playback, features_for(playback), item['id'].partition('-')[0]))
    return tuple(references)