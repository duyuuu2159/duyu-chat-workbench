<img src="./docs/duyu-cover.webp" width="100%" alt="Image & video">

# Duyu Chat Workbench

[简体中文](README.zh-CN.md)　·　**[Preview](#start-here)**　·　[All projects](https://github.com/duyuuu2159/duyuuu2159/blob/main/PROJECTS.md)

An original, open-source integration kit for the Duyu Chat image, image-edit, and video workbench. It adds the `/codex` experience to the existing duyuuu.com Next.js site and extends its existing server-side AI relay with asynchronous video jobs.

## Contents

- `overlay/duyuuu-projects-1215/source/app/codex/`: Next.js route source, CSS module, page metadata, and bilingual in-page README files.
- `api/duyuuu-api.mjs`: the recovered Duyu API source snapshot with the dedicated video provider adapter, `/api/ai/video` create/poll routes, opaque local task IDs, bounded task metadata, and rate-limit integration.
- `tests/duyu-chat-video-api-smoke.mjs`: dependency-free Node smoke test using a local mock provider; no requests go to duyuuu.com or a real AI provider.
- `preview/duyu-chat-preview.html`: standalone visual preview. It is intentionally static and does not call production APIs.
- `overlay/duyuuu-projects-1215/CODEX-WORKBENCH-HANDOFF.md`: integration and verification handoff.

<a name="start-here"></a>

## Preview

Open `preview/duyu-chat-preview.html` in a browser to inspect the layout. The fully integrated page runs at `/codex` after applying the overlay to the complete website source checkout.

## Apply to the website checkout

This repository is an integration overlay, **not a standalone clone of the full website**. The recovered source snapshot does not include the website's `package.json`, lockfile, `node_modules`, `lib/forum.mjs`, or `lib/roles.mjs`; the API source expects those existing host modules. Preserve the complete site and apply these paths into its matching root:

```text
api/duyuuu-api.mjs                                    -> server API source (review/merge into the host's API file)
overlay/duyuuu-projects-1215/source/app/codex/*       -> source/app/codex/*
overlay/duyuuu-projects-1215/CODEX-WORKBENCH-HANDOFF.md -> CODEX-WORKBENCH-HANDOFF.md
```

The API source is a snapshot; do not blindly overwrite a newer production API. Review and merge its video configuration, helpers, sanitization, and route dispatch into the current host source, retaining unrelated host changes.

## Server configuration

Set these variables in the **API server environment only**:

```dotenv
AI_VIDEO_API_KEY=<server-side provider key>
AI_VIDEO_BASE_URL=https://video-provider.example/v1
AI_VIDEO_MODEL=<provider video model>
AI_VIDEO_TIMEOUT_MS=240000
```

Remote upstreams require HTTPS. Plain HTTP is accepted only for `localhost`, `127.0.0.1`, or `::1` during local development. Image and video credentials are separate. Never use `NEXT_PUBLIC_` for provider keys.

The provider adapter expects an OpenAI-style `POST /videos` and `GET /videos/{id}` API. It maps video results to `queued`, `running`, `completed`, or `failed`. This workbench currently sends text video prompts; reference-frame uploads remain disabled until a provider-specific adapter supports them.

## Run the isolated backend smoke

Requirements: Node.js 20+. From this repository root, run the smoke test with:

```powershell
$env:DUYU_TEST_TMP='D:/DuyuChatWorkbench/.tmp'
npm test
```

The smoke starts an isolated API copy and mock provider, then checks public config redaction, invalid-input rejection, task creation and polling, local opaque IDs, poll throttling, secret/prompt non-persistence, and rejection of remote plaintext HTTP. It does not contact external hosts. GitHub Actions runs the same `npm test` check on pushes and pull requests.

## Verification

The API source passed `node --check`. The isolated video smoke passed with `queued → running → completed`. A full Next build was not run: the checked-in website snapshot lacks its package manifest, lockfile, dependencies, and imported host modules.

## License

Original workbench integration code is licensed under MIT; see `LICENSE`. The provider service remains subject to its own terms; no provider SDK or brand assets are bundled.

---

Explore next　·　[AgentNest](https://github.com/duyuuu2159/yuchao) — Session search
