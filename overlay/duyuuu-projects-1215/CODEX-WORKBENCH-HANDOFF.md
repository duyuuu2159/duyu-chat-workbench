# Duyu Chat Workbench — Source Handoff

## License

Original Duyu Chat workbench files are MIT-licensed under `duyuuu-projects-1215/CODEX-WORKBENCH-LICENSE`. The existing website/API source retains the parent repository's license.

## Delivered source

- `.chatter-api-source.mjs`: dedicated video provider configuration (`AI_VIDEO_API_KEY`, `AI_VIDEO_BASE_URL`, `AI_VIDEO_MODEL`), OpenAI-compatible `/videos` create/poll adapter, local opaque job IDs, bounded job metadata, request limits, error-secret scrubbing, HTTPS for remote upstreams (loopback HTTP allowed for local development), and poll throttling.
- `duyuuu-projects-1215/source/app/codex/page.tsx`: original image/edit/video workbench UI for `/codex`.
- `duyuuu-projects-1215/source/app/codex/codex.module.css`: Duyu paper/sky/ink responsive visual design and dark theme.
- `duyuuu-projects-1215/source/app/codex/layout.tsx`, `README.md`, `README.zh-CN.md`, and `review-notes.md`.
- `duyuuu-projects-1215/tests/duyu-chat-video-api-smoke.mjs`: Node built-in local mock-provider smoke test.

## Verification run

1. `node --check .chatter-api-source.mjs` — passed.
2. `node duyuuu-projects-1215/tests/duyu-chat-video-api-smoke.mjs` with `DUYU_TEST_TMP` on D: — passed. It starts isolated temporary API/mock processes and checks config-secret redaction, 422 input validation, queued → running → completed polling, opaque local ID, no prompt/key persistence, and rejection of remote plaintext HTTP.
3. Frontend build was not run: the available `duyuuu-projects-1215/source` snapshot does not include `package.json`, lockfile, `node_modules`, or the imported `lib/forum.mjs` / `lib/roles.mjs`; it is not a complete buildable Next checkout.

## Apply to the full website checkout

Copy the listed relative files onto the complete Duyu website/API source tree, retain its existing project files and dependencies, configure the three `AI_VIDEO_*` values only in the API service environment, then run its normal Next build/deploy checks. This workspace does not contain a Git repository, so no site commit or production deployment was performed.

The page never receives provider keys. The video UI currently submits text prompts only; reference-frame input remains disabled until the selected provider adapter implements that capability.
