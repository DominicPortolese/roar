import math
from pathlib import Path
from threading import Lock

from backend.audio import Reference, Score, decode_wave


class YamnetProvider:
    name = 'yamnet'

    def __init__(self, model_dir: Path, references: tuple[Reference, ...],
                 *, floor: float = 0, ceiling: float = 1):
        if not -1 <= floor < ceiling <= 1:
            raise ValueError('YAMNet score bounds must be increasing and between -1 and 1.')
        if not (model_dir / 'saved_model.pb').is_file():
            raise FileNotFoundError('YAMNet SavedModel is missing. See the README for checkpoint setup.')
        try:
            import numpy as np
            import tensorflow as tf
        except ImportError as error:
            raise RuntimeError('Install the optional YAMNet dependency group with uv sync --group yamnet.') from error
        self._np = np
        self._tf = tf
        self._lock = Lock()
        self._floor = floor
        self._ceiling = ceiling
        with tf.device('/CPU:0'):
            self._model = tf.saved_model.load(str(model_dir))
        self._references = {reference.playback: self._embedding(reference.playback) for reference in references}

    def _embedding(self, payload: bytes):
        waveform = self._waveform(payload)
        with self._lock, self._tf.device('/CPU:0'):
            _, embeddings, _ = self._model(self._tf.convert_to_tensor(waveform))
            frames = embeddings.numpy()
        if frames.ndim != 2 or frames.shape[1] != 1024 or not frames.shape[0]:
            raise ValueError('The checkpoint did not return per-frame 1024-dimensional YAMNet embeddings.')
        pooled = frames.mean(axis=0)
        magnitude = float(self._np.linalg.norm(pooled))
        if not math.isfinite(magnitude) or magnitude <= 0:
            raise ValueError('YAMNet returned an invalid embedding.')
        return pooled / magnitude

    def _waveform(self, payload: bytes):
        return self._np.asarray(decode_wave(payload), dtype=self._np.float32) / 32768

    def score(self, reference: Reference, payload: bytes) -> Score:
        source = self._references[reference.playback]
        attempt = self._embedding(payload)
        similarity = min(1, max(-1, float(self._np.dot(source, attempt))))
        scale = (similarity - self._floor) / (self._ceiling - self._floor)
        return Score(round(100 * min(1, max(0, scale))), similarity)


def contrast_score(target_similarity: float, contrast_similarity: float) -> Score:
    target_distance = 1 - min(1, max(-1, target_similarity))
    contrast_distance = 1 - min(1, max(-1, contrast_similarity))
    total = target_distance + contrast_distance
    preference = contrast_distance / total if total > 1e-6 else 0.5
    return Score(round(100 * preference), preference)


class YamnetContrastProvider(YamnetProvider):
    name = 'yamnet-contrast'

    def __init__(self, model_dir: Path, references: tuple[Reference, ...]):
        if len({reference.label for reference in references}) < 2:
            raise ValueError('Contrast scoring requires references from at least two animal categories.')
        super().__init__(model_dir, references)
        self._catalog = references

    def _waveform(self, payload: bytes):
        waveform = super()._waveform(payload)
        waveform -= waveform.mean()
        rms = float(self._np.sqrt(self._np.mean(waveform * waveform)))
        peak = float(self._np.max(self._np.abs(waveform)))
        if rms > 0:
            waveform *= min(0.1 / rms, 0.98 / peak)
        return waveform

    def score(self, reference: Reference, payload: bytes) -> Score:
        return self.score_excluding(reference, payload)

    def score_excluding(self, reference: Reference, payload: bytes, exclude: bytes | None = None) -> Score:
        attempt = self._embedding(payload)
        contrast = max(float(self._np.dot(self._references[item.playback], attempt))
                       for item in self._catalog if item.label != reference.label and item.playback != exclude)
        target = float(self._np.dot(self._references[reference.playback], attempt))
        return contrast_score(target, contrast)