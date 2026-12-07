# Roar — GitHub Copilot prototype instructions

## How to use this file

Place this file in the repository as `docs/roar-prototype-plan.md`. In VS Code, ask GitHub Copilot to read it and begin with Milestone 0. A suggested prompt:

> Read `docs/roar-prototype-plan.md`, inspect the existing repository, and carry out Milestone 0. Propose a short implementation plan and identify blockers before making changes. Work through the remaining milestones one at a time, running tests and reporting results after each one. Stop before creating or changing any Azure resources until I approve the deployment plan and cost estimate.

A large context window and high-effort model can help with a complex project, but neither guarantees correctness. Use this document, repository files, tests, and actual tool output as the source of truth. Do not assume any specific Copilot model, feature, or context size is available.

## Product goal

Build a small, playable browser prototype of **Roar**, a party game for up to eight people:

1. A host creates a room; other players join with a room code.
2. The game plays an animal sound to everyone.
3. Each player records their best vocal imitation using their microphone.
4. When the round closes, everyone in the room can hear the submitted imitations while the server scores them against the reference sound.
5. Everyone sees the round results and cumulative leaderboard.
6. Repeat for ten rounds, then show the final results.

The primary question is whether the scoring is fun and feels reasonably fair. A working room and an honest, measurable scoring experiment are more important than polished visuals or a sophisticated AI architecture.

## Operating rules

- First inspect the repository, development environment, and existing conventions. Preserve useful work and do not overwrite unrelated files.
- Work in bounded milestones. For each milestone: briefly state the plan; implement it; add or update tests; run the available checks; report what passed, failed, and remains unverified. Ask the owner before moving past an explicitly noted approval gate. Do not present a plan as completed work.
- Prefer a small number of boring dependencies. Use version-pinned dependencies and commit lockfiles. Record actual versions and tested commands.
- Use the official documentation corresponding to the installed versions. Do not invent API names, model capabilities, prices, or test outcomes.
- If required credentials, animal recordings, Azure access, or model downloads are unavailable, continue with safe local fixtures where possible and clearly state what is blocked. Never ask the owner to paste credentials into chat, source files, or logs.
- Do not deploy, create billable resources, enable a paid model, or change Azure subscription settings without explicit owner approval. Do not destroy resources unless explicitly approved and confirmed to be in scope.
- Do not commit secrets, player recordings, proprietary audio, model weights unless properly licensed and intentionally approved, or generated credentials. Inspect `.gitignore` and the final diff.
- Avoid premature production features: no accounts, public matchmaking, payments, mobile app, advanced moderation, voice chat, persistent player profiles, or fine-tuning in the initial prototype.

## Proposed technology and architecture

Use these as defaults, not immutable requirements; explain any necessary deviation.

- **Frontend:** TypeScript and React with Vite. Host the built static site on Azure Static Web Apps. Responsive layouts should work on recent desktop and mobile browsers, but state which combinations were actually tested.
- **Backend:** Python with FastAPI. Use one Azure Container Apps **Consumption** instance for room state and scoring initially. Host its API over HTTPS.
- **Transport:** HTTP plus modest-interval polling is acceptable for the prototype. WebSockets are an alternative if verified to be simpler. Either way, clients must not poll so aggressively that the cost or usability is unreasonable. The backend is authoritative for game state, scores, host actions, and deadlines.
- **State:** Single-process, in-memory rooms and temporary audio; at most one backend replica and one application worker. Rooms are ephemeral and are lost on restart, deployment, crash, or scale-to-zero. Surface this limitation clearly, expire inactive rooms, and handle a lost room gracefully. Do not claim reconnect or durable state survives a server restart. A minimum of zero replicas can save money, but verify the effects of cold starts and scale-to-zero on a live room; do not assume an open connection prevents scale-down. Recommend an explicit warm/idle strategy based on the actual test and cost approval.
- **Scoring:** A server-side provider interface with a transparent baseline and an optional actual audio-embedding provider. Try a CPU-capable model such as YAMNet or CLAP only after checking exact model availability, code and model-weight licenses, dependencies, input format, and resource requirements. These models have not been validated for vocal animal imitations. Foundry is optional, not a prerequisite; do not assert a specific model is available as a Foundry API without verifying it.
- **Audio:** Source reference sounds, verify usage rights, and document each recording's source, license, and required attribution. Normalize each reference once and precompute embeddings where appropriate. Accept short browser-recorded clips with size and duration limits, convert them to the provider's documented sample rate/channel format using a pinned, documented decoder, and reject invalid or silent audio gracefully.

Keep browser audio, gameplay state, storage, and scoring behind separable interfaces. The single-instance prototype is intentionally not production-scalable. Never silently add multiple replicas with in-memory state; that would split rooms. If the owner later wants horizontal scaling or durable recovery, propose shared state and a different architecture first.

## Gameplay specification for the prototype

The rules below are prototype defaults, not claims of pre-existing decisions. Keep constants configurable.

### Lobby and identity

- Create room with an unpredictable room identifier or code and a separate unguessable host token. Join by room code with a display name. Limit to eight players; include the host as a player if they join/play.
- Give each player an unguessable session token and require it for their actions. Use it to reconnect within the lifetime of the room; do not allow one player to impersonate another by changing a player ID. Keep tokens out of URLs and logs. Host token is needed for host-only actions.
- Make display names plain text, bounded in length, and safe to render. Show player list, host controls, room status, and a clear way to leave.
- Host can start with 1–8 players for solo testing, although the target playtest is eight. Reject joining a room already in progress. Prevent duplicate starts, duplicate player entries and over-capacity joins.

### Rounds

- Default to ten rounds. Before starting, check the sound library has at least ten playable, rights-cleared references. Do not substitute synthetic test beeps as real animal sounds or claim unlicensed sound assets are ready. If fewer than ten exist, tell the host exactly what is missing; a configurable smaller number is allowed for development and must be shown in the UI.
- Select references without replacement for a session. Show the current round number and play the reference sound. Provide a manual play/replay button to accommodate autoplay restrictions. Do not show other players' attempts or scores until the round closes.
- Give each player a configurable recording window, e.g. 30 seconds, and a maximum clip duration, e.g. 5 seconds. These are adjustable defaults, not tested balance decisions. Require microphone permission and explicit action before recording; show recording state, stop control and retry before submission. One final submission per player per round; enforce it server-side. If changing an already submitted recording is implemented, specify and test an atomic replacement rule rather than allowing duplicate scores.
- Server advances when all eligible players submit or the deadline expires; the host may close early. Missing, silent, or invalid submissions receive no score for the round and are identified as such—not treated as a valid zero-quality imitation. The server owns deadlines and validates all state transitions.
- Once the round closes, automatically present accepted attempts in server-accepted submission order to authenticated room members. Sharing is part of submitting; there is no private submission mode. Scoring runs independently. Present each clip, then reveal its points and tier when available before advancing to the next clip. Provide a manual play fallback for browsers that block autoplay, plus pause and skip controls. Skipping the showcase returns to the scores once processing completes. The replay window still expires as before.
- The showcase tiers are What? (0-49), Okay (50-59), Good! (60-69), Great! (70-79), Amazing! (80-89), and Perfect!!! (90-100). Missing or failed scores do not receive a tier. Game sound effects can be muted independently of attempts, and animations respect reduced-motion settings.
- Scores are based on the selected scoring provider; clearly label experimental scores. Use a stable, documented 0–100 mapping when appropriate, but **do not call it an accuracy percentage**. Keep raw scores for local diagnostics without logging audio or private data. Do not quietly switch to mock scoring if a model fails; show the failure and use an explicitly selected fallback only.
- Reveal scores after processing, then show leaderboard. A host advances to the next round. Award equal scores for ties, display equal rank, and use stable display ordering without inventing a tie-break advantage. Total points are the sum of valid round scores; show missing submissions distinctly. After round ten show final standings and allow a new game or room cleanup.
- Handle duplicate requests, late submissions, simultaneous submissions, disconnects, host departure, and scoring errors without deadlocks or double-scoring. For this prototype, if the host disconnects, allow the same host token to reconnect during the room lifetime; if they do not return before room expiry, end the room. Document the behavior.

### Player experience and accessibility

- Make the room code easy to share; do not include host or player tokens in the share link.
- Show upload/scoring progress, remaining time, errors, and whether the example audio is playing. Prevent accidental reference playback during recording where practical; recommend headphones to reduce speaker bleed. Browser audio processing such as echo cancellation may affect scoring: document and test the chosen settings rather than assuming a consistent result.
- Provide keyboard-operable controls, visible focus indicators, clear labels and text feedback. Explain that microphone access is necessary and must be granted. Before asking for microphone access, explain that submitted recordings are uploaded for scoring and automatically shared with everyone in the room after the round closes. Repeat this at submission and explain when server copies are deleted. Players can discard an attempt before submitting.

## Scoring experiment — do not overclaim

1. Implement a `ScoringProvider` interface and make the selected provider visible in the UI and logs. Use a deterministic fake provider only in automated tests or an explicitly enabled local test mode. Label its points as simulated, not AI scores, and do not enable it in deployed builds.
2. Implement a simple signal-feature baseline: e.g. compare duration, amplitude envelope/rhythm and pitch contour where pitch is measurable. Normalize loudness carefully and compare relative pitch patterns where possible so high- and low-pitched voices are not automatically disadvantaged. Handle unvoiced sounds; a pitch-only score is not enough. Document actual features, aggregation, failure conditions, and known weaknesses. Use this as the explicitly labelled playable fallback if the AI provider is not ready; do not imply it judges semantic animal identity.
3. Experiment with at least one suitable pretrained audio-embedding model. Compute embeddings for the reference and each imitation, compare them using a documented similarity metric such as cosine similarity, and map the raw result to points using a transparent, configurable rule. Cache reference embeddings where appropriate and pin the exact model/checkpoint and license. Pretrained embeddings may treat a human impression as speech rather than the animal: this must be measured, not assumed solved.
4. Do not award points solely for volume. Check sensitivity to microphone level, background noise, gender/pitch range, speaker bleed and different sound durations. Make no claims of fairness until real tests support them.
5. Prepare a small opt-in evaluation set: diverse human impressions for several reference sounds, including weak, good, and mismatched examples. Get permission and document where files come from; do not commit private recordings. Ask people to rank or rate samples independently, then compare model and baseline rankings with human ratings and note disagreements. Do not treat human votes or a small sample as a universal ground truth.
6. Report actual inference time and peak memory, with model loading included separately. If eight clips arrive together, measure queue delay and time from round close until all scores appear, independent of playback. Aim to reveal results as soon as they are ready; use five seconds as an initial playtest target, not a release gate. Record test hardware and sample count, and identify the selected provider's limitations. Do not promise the previous illustrative Azure estimate or a specific quality level.
7. If scoring is unreliable, present the result honestly and propose next steps such as more evaluation examples, a different model, combining features, or an optional player vote. Do not fine-tune or upload recordings to a third party without owner approval and participant consent.

## Security, privacy, and abuse limits

This is a private prototype, not a production security guarantee.

- Ask for microphone access only after an intentional player action. Make the upload and room-sharing notice explicit. Do not capture continuously or record background audio outside the intended clip.
- Keep audio only as long as needed for scoring or room playback. Delete raw uploads and decoded scoring files after processing, including error paths, unless a file is still needed for replay. Set a short, configurable replay window from round close, including for the final round. Stop serving clips and delete replay copies when that window expires, the host advances, or the room closes, whichever comes first. Do not write audio, tokens, or names unnecessarily to logs. Any opt-in evaluation recordings need separate consent and a documented retention/deletion plan.
- Limit upload bytes, duration, type, concurrent jobs, room creation/join frequency, and API request rates. Enforce on the server, not just the client. Treat file type declarations as untrusted; use safe bounded decoding and timeouts. Avoid unsafe shell interpolation and path traversal. Do not let a bad or oversized clip block the event loop.
- Isolate room data; never leak another room's recordings, state, or credentials. Authorize each replay request against room membership and the round's replay window. Do not expose public clip URLs or cache clips in shared caches. Restrict CORS to the configured frontend origin in deployed environments. Use HTTPS and an explicit development origin for local use.
- Use environment variables and Azure-managed secrets where appropriate; never put Azure or model credentials in the frontend. Supply `.env.example` with placeholders only. Verify logging and errors do not expose tokens or raw audio.
- Enforce inactivity expiry and bound memory usage. Explain that a private room code, rate limits and a single-process design are not sufficient for an internet-scale public launch.

## Repository deliverables

Adapt paths to an existing repository if appropriate and explain the choice:

```text
frontend/                 # React/TypeScript client and tests
backend/                  # FastAPI server, scoring, and tests
audio/manifest.example.json  # reference IDs, paths, labels, license/attribution fields
docs/roar-prototype-plan.md  # this plan
docs/scoring-evaluation.md   # method, results, limitations and benchmark
docs/azure-deployment.md     # verified steps, costs, monitoring and cleanup
README.md                 # setup, run, test, limitations, and actual status
.env.example              # placeholders only
```

Include a reproducible container build, appropriate dependency lockfiles, test fixtures that carry no private audio, and a simple CI workflow running local checks without Azure secrets. Include a separate asset/license manifest for every reference recording and model/checkpoint. Keep generated model and audio caches outside source control. Avoid adding infrastructure-as-code unless it materially simplifies the approved deployment; if added, document the resources and cost impacts.

## Milestones and acceptance gates

### 0. Inspect and plan

- Inspect the existing tree, tools, and available credentials without printing secrets. Identify conflicts with these defaults, platform requirements, and dependencies.
- Propose the smallest viable architecture, initial audio format choices, test approach, and milestone sequence. List decisions and access or assets needed. If the repository is empty, say so.
- Verify official documentation and licensing for the selected model, model weights, decoder, and any audio assets. If not yet verified, mark as blocked rather than asserting compatibility.

**Gate:** report the plan and assumptions before making substantial changes.

### 1. Local playable room, without real scoring

- Build the frontend and backend skeleton and the authoritative lobby/round state machine. Use the clearly labelled local test mode and public-domain/synthetic non-animal test fixtures solely to exercise the plumbing.
- Write unit tests for authorization, eight-player cap, room isolation, deadlines, transitions, round count, ties, missing players, duplicate and late requests, and concurrent submissions. The fake provider must never be described as an AI score.
- Provide clear local startup commands, including secure-context guidance: microphone access typically needs HTTPS or localhost. Verify microphone permissions and failure handling on a browser you actually test.

**Gate:** demonstrate a room running locally with multiple browser clients, and report exactly what was tested and what is still simulated.

### 2. Real audio capture and baseline scoring

- Implement bounded recording, upload, validation, normalization, room-only playback, cleanup and the labelled baseline scorer. Check the player experience with at least one rights-cleared animal clip or a clearly stated asset blocker.
- Test valid and invalid formats, empty/silent/oversized/corrupt clips, permission denial, cancellation, decoder timeout and cleanup after both success and failure. Verify replay is available to room members only after round close and ends at expiry, host advance, or room closure. Exercise concurrent submissions and confirm playback does not delay server-side scoring.
- Document the playable fallback's method and shortcomings; it is not yet evidence of human-like judgment.

**Gate:** locally complete a real capture-to-score flow with room playback, or explicitly report the blocker and available test evidence.

### 3. AI evaluation and eight-player playtest

- Add one real model provider behind the interface if feasible. Pin and verify exact dependencies, model checkpoint, weights, rights and input shape. If infeasible, report why and continue with the baseline rather than hiding the failure.
- Create `docs/scoring-evaluation.md` with reproducible benchmark commands, actual model and hardware, sample count, per-clip and eight-clip end-to-end latency, peak memory, qualitative comparisons with independent human rankings, and known bias/quality risks. Separate measured facts from proposals.
- Verify with a real or simulated eight-player, ten-round session using appropriately licensed sounds. State exactly which parts used real players versus automated clients. Confirm no double scoring and orderly handling of missing uploads.

**Gate:** recommend whether AI or the baseline should be used, supported by test results. If there aren't enough licensed animal sounds or human recordings, do not fabricate a full playtest; document the exact gap.

### 4. Azure deployment plan — approval required

Before provisioning anything, provide the owner:

- Target subscription and region to confirm; a list of proposed resources, names, access, dependencies, and each potentially billable component (including registry/build, logs, storage, bandwidth, static hosting, model serving, and any always-on replicas).
- Whether one instance can actually meet the measured model memory and latency needs, how warmup and cold start work, the single-instance state-loss limitation, and how scale-to-zero affects active rooms.
- A monthly and per-session estimate using current regional Azure pricing and measured or explicitly assumed resource use. Show the calculation, free-tier assumptions and what is excluded. The earlier illustrative 30-minute, 1-vCPU/2-GiB example was about $0.054 of active compute before free allowances; it is **not** a quote or evidence that the model fits. Verify current pricing.
- A suggested Azure budget and email alerts; note that alerts are not a hard spending cap and billing/notifications can be delayed. Confirm how resources will be stopped or deleted, and how to review actual charges.
- A safe deployment and rollback/cleanup plan; require explicit approval of the resources and expected costs.

Do not proceed to resource creation until the owner approves. Do not use Foundry merely because it is available: verify any chosen endpoint/model supports the audio input and comparison task and price its actual billing mode.

### 5. Deploy and verify — only after approval

- Deploy the frontend and one backend instance according to the approved plan. Configure HTTPS, the production frontend origin, API URL, secret handling, room limits, scale settings, and reasonable monitoring. Do not introduce unapproved paid resources.
- Test the deployed site from separate browsers/devices: create/join, reference playback, permissions, real submissions, room-only replay, scoring, leaderboard, late/missing players, host reconnect, cleanup, and a cold start. Verify the eight-player load if feasible; report actual test results, not assumptions.
- Document exact commands and resource names, how to inspect costs/logs without exposing private data, limits of the current security/state design, and how to shut down/delete **only the resources created for Roar** after explicit owner approval. Note that disabling the app alone may not stop charges from supporting resources.

## Completion report

At the end of each milestone provide:

1. What changed, with relevant file paths.
2. Commands actually run and their results; distinguish automated tests, manual checks and untested work.
3. Current provider, model/checkpoint if any, scoring limitations, and asset/license status.
4. Known bugs, security/privacy limitations, and next step.
5. For Azure, actual resources created only if approved, current configuration, expected cost and how to check it; never claim deployment or billing was verified without evidence.

## Reference documentation

Verify current details before implementation or deployment:

- Azure Container Apps deployment: https://learn.microsoft.com/en-us/azure/container-apps/get-started
- Container Apps billing: https://learn.microsoft.com/en-us/azure/container-apps/billing
- Container Apps pricing: https://azure.microsoft.com/en-us/pricing/details/container-apps/
- Azure Static Web Apps plans: https://learn.microsoft.com/en-us/azure/static-web-apps/plans
- Azure cost budgets and alerts: https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/tutorial-acm-create-budgets
- Microsoft Foundry deployment options: https://learn.microsoft.com/en-us/azure/foundry/concepts/deployments-overview
- CLAP project: https://github.com/LAION-AI/CLAP
- YAMNet transfer learning: https://www.tensorflow.org/tutorials/audio/transfer_learning_audio
- Browser microphone access: https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia
