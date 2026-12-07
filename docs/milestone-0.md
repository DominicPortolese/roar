# Milestone 0: Local prototype plan

This report records the initial decisions for the [Roar prototype](../roar-copilot-prototype.md). No application or Azure resources have been created.

## Workspace and prerequisites

- The Windows workspace started with the prototype brief and a placeholder text file. `git --version` reported `2.55.0.windows.5`; `git rev-parse --show-toplevel` confirmed there is no worktree here.
- `Get-Command` found WinGet and the Microsoft Store Python alias, but no usable Python runtime, Node.js/npm, FFmpeg, Docker, or Azure CLI on PATH. Set up Node.js 24 LTS and a Python 3.13 environment first; record actual versions and add dependency lockfiles when scaffolding. [Vite's documented Node.js minimum](https://vite.dev/guide/#scaffolding-your-first-vite-project) is 20.19+ or 22.12+.
- No common Azure credential variables were present in this shell. Azure access is unverified and is not a local prerequisite. Do not sign in or provision resources for the local milestones.

## Smallest viable design

- React/TypeScript with Vite, and FastAPI with one worker and in-memory rooms. Use HTTP mutations and poll active rooms about every two seconds to start. The API owns round deadlines, credentials, and state transitions. Keep submission acceptance and scoring updates idempotent. No database, WebSockets, or model dependency for the first room demo.
- Use [MediaRecorder MIME detection](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder/isTypeSupported_static) rather than browser sniffing. Start by testing WebM/Opus and MP4/AAC capture; replay a bounded, normalized mono PCM WAV via authenticated requests after round close. Use localhost or HTTPS for [microphone access](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia). Treat playback and scoring as independent; replay expires and never holds up results.
- Use FFmpeg as the decoder candidate in Milestone 2, not a Milestone 1 dependency. [Upstream FFmpeg licensing](https://ffmpeg.org/legal.html) is LGPL-2.1-or-later by default and can change with build options. The exact binary, build flags, decoder support, and redistribution obligations are still unverified. Pin and verify a build before shipping it. Bound decode time, output size, and concurrency.
- Start scoring with duration and loudness-normalized envelope/rhythm, plus relative pitch only where measurable. For Milestone 3, try [Google YAMNet TensorFlow 2 v1](https://www.kaggle.com/models/google/yamnet/tensorFlow2/yamnet/1): the card lists Apache 2.0 for that checkpoint, and the [Model Garden license](https://github.com/tensorflow/models/blob/c14bf9ad91962cf189f9f58db2132c06247fcd53/LICENSE) covers its source under Apache 2.0. The checkpoint expects a mono 16 kHz float32 waveform in `[-1, 1]` and emits 1,024-dimensional frame embeddings. The model has not been downloaded or run. Validate an isolated CPU environment, record the artifact digest, and measure quality, latency, and memory before selecting it.

## Reference audio candidates

The Wikimedia Commons API reported these per-file licenses and credits. These are candidates, not verified playable assets. No audio was downloaded or listened to. Before adding an asset, check provenance on the file page, audition it, verify that the trimmed clip plays, and record the source, license link, credit, and any changes in the manifest.

| Recording | Reported license | Credit |
| --- | --- | --- |
| [Sheep bleat](https://commons.wikimedia.org/wiki/File:Sheep_bleat.ogg) | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) | Eviatar Bach |
| [Red-breasted goose call](https://commons.wikimedia.org/wiki/File:Red-breasted_Goose_call_%28Branta_ruficollis%29.ogg) | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) | Gr&eacute;goire Chauvot |
| [Pacific pygmy owl call](https://commons.wikimedia.org/wiki/File:Pacific_Pygmy_Owl_call_%28Glaucidium_peruanum%29.ogg) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Fernando Angulo |

The local room demo can use clearly labeled synthetic fixtures. One approved, playable clip is needed for the real capture-to-score check; a complete ten-round playtest needs ten.

## Sequence and verification

1. **Room demo:** Set up the local runtimes, scaffold the app, and explicitly enable the simulated provider for local demo use. Use pytest with an injectable clock for authorization, deadlines, round transitions, capacity, duplicate requests, and simultaneous submissions. Use two separate browser contexts to verify host/join, a round, and standings. Check the microphone permission flow on localhost and record the browser and result.
2. **Real audio and baseline:** Add verified references, bounded capture and decode, scoring, and automatic room sharing. Test valid and rejected clips, decoder timeout and cleanup, and confirm replay is never available early, across rooms, or after expiry. Check real capture and replay in a supported desktop browser, then test iOS/Safari when a device and HTTPS endpoint are available.
3. **Scoring experiment:** Gather separately consented evaluation clips and independent ratings. Compare the baseline and YAMNet rankings and document disagreements. Test an eight-player session and measure round close to score reveal independently of replay, using five seconds as an initial target, not a release gate.
4. **Azure:** Draft and price the single-instance deployment after the local measurements. Provision nothing until the owner approves the resource list and costs.

Milestone 0 checks were workspace inspection, the Git/tool and credential presence checks, official documentation review, and the Commons metadata query. There is no application build, browser session, or scoring benchmark to report yet.