# Roar

Roar is a browser party game for up to eight players. The recording game plays an animal sound and makes submitted imitations available to everyone in the room after recording closes. In multiplayer, the room rates the attempts; in Solo, the configured scorer awards experimental points, not accuracy percentages.

## Run locally

Requires Node.js 24 LTS with npm, and [uv](https://docs.astral.sh/uv/) with Python 3.13. The tested versions were Node.js 24.11.1, npm 11.6.2, uv 0.13.13, and Python 3.13.18. The Python and npm lockfiles are included.

From the workspace root in PowerShell, start the API:

```powershell
uv sync --locked
$env:ROAR_MODE = 'baseline'
$env:ROAR_ROUNDS = '10'
uv run --locked uvicorn backend.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log
```

In another terminal, start the frontend:

```powershell
Set-Location frontend
npm.cmd ci
npm.cmd run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

For this workspace's portable Windows setup, invoke `uv.exe` from `$env:LOCALAPPDATA\RoarDev` if it is not on PATH. The `node.exe` executable is under `RoarDev\node\package\bin`; prepend that directory to PATH in your terminal. If `npm.cmd` is not available, invoke `node "$env:LOCALAPPDATA\RoarDev\npm\package\bin\npm-cli.js" ci` in the frontend directory, then start Vite with `node ./node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173 --strictPort`.

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Create a room, then join from a separate browser profile using the room code. Start the game, play the reference, and record an attempt. You can listen to or discard your clip before uploading. The host can start alone.

The default is ten 30-second multiplayer rounds. The current catalog uses eight [edited Freesound recordings](audio/edited-manifest.json) plus the original dog and rooster prompts from [ESC-10](audio/manifest.json), shuffled without repeats. The supplied sources are unchanged; the game uses mono, 16 kHz, 16-bit PCM copies trimmed to at most 4.5 seconds. Showcases use resized WebP copies of the supplied [Unsplash photos and credits](roar-animal-pictures/pictures/CREDITS.md).

For a shorter local session, set `ROAR_ROUNDS` before starting the API. `ROAR_REPLAY_SECONDS` controls the authenticated room replay window after results (default 60 seconds); clips are also available during voting. Advancing or ending the room cuts replay access short. Players can download a local copy from the showcase, which does not expire with the room. The Share card creates a short video in the browser and can copy or save the game URL without a room code. Video export uses MP4 when supported, otherwise WebM.

In a multiplayer showcase, each player can rate each other player's attempt once: **Okay**, **Good**, **Great**, **Amazing**, or **Perfect** (50, 60, 70, 80, or 90 points). Voting ends when all votes are in or after 90 seconds. An attempt earns its average rating, rounded to a whole point; unrated attempts earn nothing. Only attempts with exactly equal averages go to the configured scorer to break ties in round placement. The tiebreak does not change points or cumulative standings; if the scorer cannot separate tied attempts, they stay tied.

**Join voice** opens the microphone during a multiplayer showcase. Only room members who also join voice can hear you. You can mute the microphone or leave at any time; closing the showcase or changing rounds disconnects voice, and the next showcase requires a new opt-in. Video downloads include the submitted attempt, not the live chat.

Voice uses WebRTC on localhost or HTTPS. The game API passes short-lived connection details between room members; it does not receive or record the conversation. Direct calls can expose peer network addresses. Deployed mode defaults to Cloudflare's public STUN service to find network paths; override or disable it with `ROAR_VOICE_STUN_URL`. For networks that block direct connections, configure `ROAR_VOICE_TURN_URL` and `ROAR_VOICE_TURN_SECRET` on the API with a TURN server that supports shared-secret credentials. Store the secret in the server environment, never in the frontend.

Choose **Solo** in recording mode to save all attempts before scoring and see them in one showcase. Solo has no round timer and does not create a room; the browser holds the clips and only sends them to the server for scoring after the final attempt. Solo scores below 50 add no points and show the tier without a number.

Keep the demo on loopback. Microphone access needs localhost or HTTPS; an ordinary HTTP URL on a LAN IP is not equivalent. Use one backend process with one worker. Rooms expire after 30 minutes without a state-changing action and are lost on restart. Refresh can recover the same tab's session while the room still exists. A host who closes the tab does not transfer host privileges; explicitly choosing **End room** closes it for everyone.

## Optional YAMNet experiment

Keep the baseline for normal play. YAMNet runs locally and is experimental; it does not upload audio to Google or Kaggle. The model is not bundled. From the workspace root, download the exact archive listed in the [model manifest](audio/model-manifest.json), verify it, and extract it to the ignored model directory:

```powershell
$model = Get-Content audio/model-manifest.json -Raw | ConvertFrom-Json
$cache = New-Item -ItemType Directory -Force model-cache
$archive = Join-Path $cache.FullName 'yamnet-tf2-v1.tar.gz'
Invoke-WebRequest -UseBasicParsing $model.download -OutFile $archive
if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne $model.archiveSha256) { throw 'YAMNet checksum mismatch' }
$destination = New-Item -ItemType Directory -Force model-cache/yamnet-tf2-v1
tar -xf $archive -C $destination.FullName
```

Set `ROAR_MODE=yamnet` in a fresh API shell and use `uv run --locked --group yamnet` before the same `uvicorn` command above. `ROAR_YAMNET_DIR` can override the checkpoint directory. Missing or invalid model files prevent YAMNet startup instead of silently changing the scorer. To switch back, restart with `ROAR_MODE=baseline`.

To try the newer candidate, use `$env:ROAR_MODE = 'yamnet-contrast'` instead. It uses the same checkpoint and optional dependencies and is labeled **Experimental AI contrast** in the game. Start a new room after changing providers; restarting clears local rooms. Keep the baseline for the Azure playtest. See the [contrast benchmark and limitations](docs/scoring-evaluation.md#ai-contrast-experiment) before comparing scores across providers.

## Check the demo

```powershell
# From the workspace root
uv run --locked python -m unittest discover -s backend -v

# From frontend, after npm ci
npm.cmd run build
npm.cmd run lint
$env:ROAR_BROWSER_CHANNEL = 'chrome'
npm.cmd run test:browser
```

The browser suite defaults to simulated mode. For that test, use a new API shell without `ROAR_MODE` set and start with `ROAR_LOCAL_TEST_MODE=1`, `ROAR_ROUNDS=10`, and the default ports. To test the round showcase instead, run the baseline API and set `$env:ROAR_BROWSER_MODE = 'baseline'` in the test terminal. It uses Chrome when `ROAR_BROWSER_CHANNEL` is `chrome`; otherwise install Playwright Chromium first with `npx playwright install chromium`. In the portable Windows setup, run `node ./node_modules/typescript/bin/tsc -b`, `node ./node_modules/vite/bin/vite.js build`, `./node_modules/.bin/oxlint.cmd`, and `node ./node_modules/@playwright/test/cli.js test --workers=1 --reporter=list` from `frontend` when npm's command shims are unavailable.

## Verification status

- Milestone 1: seven Python tests and a two-profile Chrome 158.0.8127.108 test passed on the simulated demo. Fixtures A and B give 75 and 50 points respectively and play synthetic references; this mode doesn't retain or upload microphone audio.
- Milestone 2: Python compilation, TypeScript typechecking, and the Vite build passed. Unit and browser tests were not run for this milestone at the owner's request. Capture-to-score, real microphone permissions, cross-browser replay, and score quality remain unverified.
- Milestone 3: both providers completed an eight-client, ten-round in-process API simulation on public audio. No human impressions or independent ratings were collected, and no new browser playtest was run. See the [scoring evaluation](docs/scoring-evaluation.md) for measurements and limitations.
- Local-only abuse limits are not production protections. No model weights are bundled and no Azure resources have been created.

See the [prototype brief](roar-copilot-prototype.md), [Milestone 0 plan](docs/milestone-0.md), and [scoring evaluation](docs/scoring-evaluation.md) for details. The [Azure proposal](docs/azure-deployment.md) is ready for review; deployment requires explicit approval.