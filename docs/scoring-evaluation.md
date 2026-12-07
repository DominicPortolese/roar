# Local scoring evaluation

Keep the signal baseline as the default. In these public-audio checks it separated same-animal recordings from mismatches more often than YAMNet and used much less memory. Neither provider has been validated on vocal imitations. The displayed 0-100 numbers are game points, not accuracy percentages or confidence values. Both providers run locally; no third-party service receives player audio.

## Signal comparison

- The browser captures one channel at its Web Audio context rate and resamples locally to 16 kHz with `OfflineAudioContext`. It uploads uncompressed, signed 16-bit PCM in WAV. Echo cancellation is requested; automatic gain and noise suppression are disabled where the browser honors the request. Headphones are preferable to relying on echo cancellation.
- The runtime decoder is the Python 3.13 `wave` module, using the local Python 3.13.18 toolchain. It accepts only 16 kHz, mono, signed 16-bit PCM for 0.25 to 5 seconds, within a 164,096 byte upload limit. A clip needs at least three frames above the absolute quiet threshold. Audio is rewritten as a canonical WAV; unknown metadata is not included in the replay.
- The scorer computes DC-removed RMS in 25 ms frames. The active span starts and ends where the RMS crosses the greater of 0.003 and 8% of peak. Duration similarity is shorter active duration divided by longer. Rhythm similarity is one minus the mean absolute difference between 16 time-aligned, peak-normalized envelope buckets.
- Pitch is estimated from normalized autocorrelation on a 4 kHz signal. It is centered on the median voiced pitch of each clip and measured in octaves. With at least three comparable buckets, pitch similarity is the exponential of the negative mean absolute pitch difference. Duration, rhythm, and pitch contribute 25%, 55%, and 20%. When pitch is unavailable, duration and rhythm are reweighted in the same ratio. The final score is clamped and rounded to 0-100 points.
- Normalization avoids directly rewarding volume, but the quiet threshold, clipping, background noise, speaker bleed, room acoustics, pitch tracking, and browser processing can still change results. Similar timing and amplitude can score well even when the sound is the wrong animal. The simple time alignment can punish a shifted or differently paced imitation.

## References and retention

The ten included recordings come from the CC BY 3.0 ESC-10 subset, not the non-commercial remainder of ESC-50. They represent ten distinct sources across only two species. Their [manifest](../audio/manifest.json) records exact source files, original creators, and changes. See the [pinned upstream attribution file](https://github.com/karoldvl/ESC-50/blob/33c8ce9eb2cf0b1c2f8bcf322eb349b6be34dbb6/LICENSE). Offline conversion used FFmpeg 7.1 from `imageio-ffmpeg==0.6.0` on Windows to trim leading silence, normalize to -20 LUFS with a -2 dB true peak target, resample to mono 16 kHz PCM WAV, cap at 4.5 seconds, and strip source metadata. FFmpeg is not bundled or needed at runtime. The sheep, goose, and owl remain candidates; Wikimedia returned HTTP 429 for the earlier downloads.

The server keeps accepted audio in process memory only. On round close, it releases recording copies from scoring once processing finishes and serves replay only to authenticated room members. It stops serving and releases replay copies after the configured window, on host advance, or on room closure. Clients only fetch when a player plays the queue; the app releases its local playback URL when the queue ends or is removed. This does not stop a room member from independently saving or recording a clip they heard.

## YAMNet method

The [model manifest](../audio/model-manifest.json) pins Google's TensorFlow 2 YAMNet v1 SavedModel, the checked archive SHA-256, the Apache 2.0 code and checkpoint licenses, and TensorFlow 2.20.0 with NumPy 2.2.6. The provider converts signed PCM to a float32 mono waveform in `[-1, 1]`, runs on CPU, mean-pools the 1,024-dimensional frame embeddings, and L2-normalizes the result. It caches reference embeddings for the process lifetime. One inference at a time runs through the loaded model. Similarity is the dot product between normalized embeddings (cosine similarity). It maps linearly from the configured floor to ceiling (defaults 0 and 1), clamps to 0-100 and rounds. No threshold or score calibration was fit on this dataset.

## Measured results

Run from the workspace root after the [checkpoint setup](../README.md#optional-yamnet-experiment):

```powershell
uv run --locked python -m backend.benchmark_scoring --provider baseline
uv run --locked --group yamnet python -m backend.benchmark_scoring --provider yamnet
```

Measured on Windows 10 (build 19045), Python 3.13.18, Intel Core i5-10400F (6 cores, 12 logical processors), 31.9 GiB RAM. Each provider ran in a separate process. The benchmark uses eight independent player sessions through in-process ASGI, not eight people or devices. Each provider accepted and scored 78 WAV uploads: nine rounds with eight clips, then one round with six clips and host close. It checked that references did not repeat, duplicate requests did not double-score, missing players stayed unscored, replay was unavailable before close, and unauthorized listeners could not fetch it. No real microphones or browser rendering were part of this measurement.

| Metric | Signal baseline | YAMNet |
| --- | ---: | ---: |
| Reference WAV validation and signal feature preparation | 347 ms | 332 ms |
| Provider initialization (import, model load and reference embeddings for YAMNet) | under 1 ms | 7.05 s |
| Peak working set at initialization / over entire run | 53 / 69 MiB | 462 / 514 MiB |
| Warm per-clip scoring, median / p95 (78 clips) | 20 / 30 ms | 17 / 25 ms |
| Round close to worker claim, median / p95 (9 full rounds) | 107 / 164 ms | 23 / 42 ms |
| Round close to all scores visible, median / p95 (9 full rounds) | 375 / 432 ms | 178 / 303 ms |
| First concurrent upload to all scores visible, median / p95 (9 full rounds) | 477 / 572 ms | 294 / 415 ms |

Per-clip time includes decoding and feature extraction or embedding inference, plus comparison. The API visibility measurements use an 80 ms polling client with no network; the real browser polls more slowly. Queue timings include the worker's scheduling and small-sample variance. With nine full rounds, the reported p95 is the slowest observed round, not a reliable tail estimate. Both stayed under the five-second target in this simulation. These measurements do not establish Azure costs, fit, or end-user latency.

| Public fixture, ten comparisons per row | Baseline median (range) | YAMNet median (range) |
| --- | ---: | ---: |
| Exact copy | 100 (100-100) | 100 (100-100) |
| Same clip, 12 dB quieter | 100 (100-100) | 100 (96-100) |
| Same clip, white noise at 12 dB SNR | 81.5 (45-100) | 18 (4-77) |
| First 75% of clip | 100 (76-100) | 99 (36-100) |
| Same animal, different source | 74 (34-87) | 98.5 (11-100) |
| Different animal | 47 (37-55) | 97.5 (12-100) |
| Different animal mixed with replay bleed | 68.5 (40-83) | 81.5 (15-98) |

On unrounded scores, the baseline ranked a different take of the same animal above a mismatch in 7 of 10 comparisons, versus 5 of 10 for YAMNet. Bleed raised the mismatched clip's score in 9 of 10 baseline comparisons and 3 of 10 YAMNet comparisons. The figures depend on two species and specific clips. They show compression, noise sensitivity, and bleed risks; they do not establish how a voice or microphone across different pitch ranges would score.

## AI contrast experiment

`yamnet-contrast` uses the same local checkpoint but removes DC offset and scales each waveform toward 0.1 RMS, limited to a 0.98 peak. It compares the attempt's cosine distance to the reference with its distance to the closest reference from another animal category. The game score is `100 * other_distance / (target_distance + other_distance)`, rounded, with 50 for effectively identical distances near zero. It measures relative preference in this catalog, not absolute match quality or a probability. Nothing is sent to a third party and the deployed scorer is unchanged.

```powershell
uv run --locked --group yamnet python -m backend.benchmark_scoring --provider yamnet-contrast
```

On the same Windows CPU setup, the candidate scored 78 uploads in the ten-round simulation. Median/p95 per-clip scoring was 17.6/21.9 ms. Median/p95 round close to visible results across nine full rounds was 189/369 ms. Initialization took 7.0 s and peak working set was 509 MiB. These are local API results, not cloud or browser measurements.

In the ten public-fixture comparisons, the exact mismatched recording was held out of the other-animal comparison bank for every variant of that reference. The median points were 100 for exact copies, 100 for 12 dB quieter copies, 48.5 for the noise fixture, 33.5 for other recordings of the right animal (range 0-94), and 1.5 for mismatched animals (range 0-29). The earlier raw-cosine scorer gave mismatches a median of 97.5 points. The contrast candidate ranked the right animal above the mismatch in 7/10 comparisons, equal to the baseline, and bleed raised the mismatch score in 10/10 comparisons. The closer-to-zero mismatches are promising, but the candidate is not ready to replace the baseline: it can still underrate good attempts, reward speaker bleed, and give a misleadingly high relative score to a clip far from every reference. Test against consented human impressions and distractors before choosing a score mapping or claiming improved fairness.

## Human evaluation still needed

No consented recordings or independent human ratings were collected, so there is no human ranking correlation, gender/pitch bias result, or evidence that either scorer is fair or fun for eight people. Next, agree on a small evaluation set: several reference animals, volunteer impressions spanning different voices and skill levels, and intentional mismatches. Get separate opt-in consent for retention and independent listening, assign anonymous IDs, and restrict access to an ignored local recording directory with an agreed deletion date. Ask multiple independent listeners to rank the clips blind, then compare each scorer with the aggregate ranks using a tie-aware measure such as Kendall's tau-b and review disagreements. Measure microphone and speaker bleed with the same set. Treat the outcome as a playtest, not a universal ground truth.