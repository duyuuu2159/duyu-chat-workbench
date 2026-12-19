# Duyu Chat / duyu.chat API Review

## 审查范围 / Scope
- 只读检查：`.chatter-api-source.mjs`、`duyuuu-projects-1215/source/next.config.ts`、`source/components/layout/Navbar.tsx`、`source/app/refinement.css`。
- 当前树已拥有 `source/app/codex/page.tsx`、`codex.module.css` 与 `/api/ai/video` dispatch；Next 页面复用既有导航和 rewrite。
- Evidence: `Navbar.tsx:35-44,48-60`; `next.config.ts:18-42`; API dispatch `.chatter-api-source.mjs:2306-2325`。

## 图像与对话 API / Image and chat APIs
- `GET /api/ai/config`: public metadata; returns `provider_id`, `base_url`, `model`, `vision_model`, `api_style`, `enabled`, `has_api_key`, `key_hint`, and `providers`.
- `GET /api/ai/models?provider_id=`: public inventory; returns `models`, `image_models`, `available`, `image_available`, `image_configured`, `source`, and `image_source`.
- `POST /api/ai/image`: JSON body, public AI rate limit, response `{code:0,data:{...}}`.
- `POST /api/ai/vision`: image understanding; response `{code:0,data:{id,conversation_id,text,model,provider_id,usage,created_at}}`.
- `POST /api/ai/chat`: text chat with the same normalized response; accepts image input.
- `PUT /api/ai/config` or `/api/admin/ai-config`: owner Bearer token; `GET/PUT /api/admin/ai-providers`: owner Bearer token.

### `POST /api/ai/image`
- Body: `prompt` required; `model`; `size` = `auto|1024x1024|1536x1024|1024x1536`; `quality` = `auto|low|medium|high`; `n` 1-4; `background` = `auto|transparent|opaque`; `output_format` = `png|webp|jpeg`; `references` 0-4; `conversation_id`; `web_search`.
- Server upstream calls `AI_IMAGE_BASE_URL/images/generations`; references call `/images/edits` as multipart with `image` or `image[]`. Evidence: `.chatter-api-source.mjs:1478-1517`.
- Response data: `id`, `conversation_id`, `images[]`, `image_url`, `b64_json`, `revised_prompt`, `model`, `size`, `quality`, `background`, `output_format`, `edited`, `research`, `provider_id`, `usage`, `created_at`.
- Each `images[]` item has `url`, `b64_json`, `width`, `height`, `revised_prompt`; URL results are mirrored when bytes are PNG/JPEG/WEBP and 1 KiB-12 MiB. Evidence: `.chatter-api-source.mjs:1532-1548`.

### Vision/chat image inputs
- `/api/ai/vision` and `/api/ai/chat` accept `images[]`, `image`, or `image_url`; values may be HTTP URL, `data:image/...;base64,...`, or raw base64 plus `mime_type`.
- Limits: up to 8 images; each value max 8 MiB; aggregate max 10 MiB. Evidence: `.chatter-api-source.mjs:1221-1238`.
- Provider output normalizes from `output_text`, `choices[0].message.content`, or Responses `output[].content[].text` into `data.text`. Evidence: `.chatter-api-source.mjs:1241-1248,1281-1351`.
- `stream:true` with chat-completions returns SSE events `start`, `delta`, then `done` or `error`; Responses style falls back to JSON. Evidence: `.chatter-api-source.mjs:1551-1641`.

### Video API / 视频接口
- `POST /api/ai/video` creates an upstream `/videos` job with dedicated `AI_VIDEO_*` environment variables. `GET /api/ai/video/:id` polls the job. The server normalizes provider state to `queued`, `running`, `completed`, or `failed`, stores bounded job metadata only, and never stores the prompt, API key, or video body.
- Create body: `prompt` required; optional `model`, integer `duration` 1–60 (default 5), `size` such as `1280x720`, and a safe `image_url`. Response data contains `id`, `status`, `progress`, `output_url`, and `error`.
- Upstream expects `POST <AI_VIDEO_BASE_URL>/videos` with `{model,prompt,seconds,input_reference?,size}` and `GET <AI_VIDEO_BASE_URL>/videos/:upstream_id`; provider fields are normalized. Evidence: `.chatter-api-source.mjs:1189-1534,2310-2317`.

## 配置环境变量 / Environment variables
- Server: `HOST`=`127.0.0.1`, `PORT`=`8000`, `DATA_FILE`, `AUTH_SECRET`, `OWNER_USERNAME`=`owner`, `OWNER_PASSWORD`, `AI_CONFIG_SECRET`, `MAX_BODY_BYTES` (default 12 MiB; floor 2 MiB), `CORS_ORIGIN` (default `https://duyuuu.com`).
- Limits: `ONLINE_TTL_MS` 90 s; `AI_TIMEOUT_MS` 45 s; `AI_RATE_LIMIT_WINDOW_MS` 5 min; `AI_RATE_LIMIT_MAX` 12; `AI_DAILY_LIMIT` 200; `OWNER_LOGIN_WINDOW_MS` 15 min; `OWNER_LOGIN_MAX` 8.
- Default chat: `AI_PROVIDER_ID`, `AI_API_KEY` or `OPENAI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, `AI_VISION_MODEL`, `AI_API_STYLE` (`chat-completions` or `responses`).
- Named providers: `KIRO_API_KEY|BASE_URL|MODEL|VISION_MODEL|API_STYLE`, `CLAUDE_*`, `GROK_*`.
- Image: `AI_IMAGE_API_KEY`, `AI_IMAGE_BASE_URL`, `AI_IMAGE_MODEL`, `AI_DISCOVER_TIMEOUT_MS` 20 s, `AI_IMAGE_TIMEOUT_MS` 240 s, `AI_IMAGE_ARCHIVE_DIR`=`/opt/duyuuu/ai-images`, `AI_RESEARCH_TIMEOUT_MS` 100 s.
- Image credentials are dedicated and do not fall back to chat credentials. `AI_CONFIG_SECRET` falls back to `AUTH_SECRET` then `OWNER_PASSWORD` for persisted chat-key encryption; `AI_IMAGE_API_KEY` is environment-only in this source. Evidence: `.chatter-api-source.mjs:19-22,1131-1173,1355-1359,1422-1423`.

## 响应与错误 / Response and error contract
- JSON responses use `Content-Type: application/json`, `Cache-Control: no-store`, and CORS headers. Errors use `{detail}` with status 400/401/403/404/409/413/422/429/502/503.
- Image config missing: 503; invalid prompt/reference/model: 422; oversized body/image: 413; throttling: 429; upstream failure or empty image data: 502.
- `/api/ai/models` calls upstream `/models` and filters IDs matching `gpt-image-*`, `dall-e-*`, `flux*`, `imagen*`, or `gemini.*image`; nonstandard inventory needs a configured model fallback. Evidence: `.chatter-api-source.mjs:1178-1218`.

## 部署 rewrite / Deployment proxy rewrite
- `next.config.ts` rewrites `/api/:path*` to `http://127.0.0.1:8000/api/:path*` and `/uploads/:path*` to the matching backend path; `experimental.proxyTimeout` is `440_000` ms. Evidence: `duyuuu-projects-1215/source/next.config.ts:18-42`.
- No Nginx/Caddy proxy file appeared in the reviewed project. An external proxy needs the same `/api/` and `/uploads/` forwarding, body allowance, SSE buffering off, and a timeout above the 240 s image timeout.
- The API returns `/ai-img/<hash>.<ext>` after archive write. No `/ai-img/` static-serving rule appears in reviewed files; map this URL prefix to `AI_IMAGE_ARCHIVE_DIR` at deployment. Evidence: `.chatter-api-source.mjs:1358-1387,1395-1410`.

## 手工 curl 验证 / Manual curl checks (placeholders only)
```bash
BASE=https://duyuuu.com
curl -i "$BASE/api/health"
curl -sS "$BASE/api/ai/config" | jq .
curl -sS "$BASE/api/ai/models" | jq .
curl -sS -X POST "$BASE/api/ai/image" -H "Content-Type: application/json" --data '{"prompt":"a red lantern on a quiet lake","model":"<IMAGE_MODEL>","size":"1024x1024","n":1,"output_format":"png"}' | jq .
curl -sS -X POST "$BASE/api/ai/vision" -H "Content-Type: application/json" --data '{"prompt":"describe this image","image":"data:image/png;base64,<BASE64_IMAGE>","model":"<VISION_MODEL>"}' | jq .
curl -sS -X POST "$BASE/api/ai/chat" -H "Content-Type: application/json" --data '{"message":"hello","model":"<CHAT_MODEL>"}' | jq .
OWNER_TOKEN=$(curl -sS -X POST "$BASE/api/auth/owner/login" -H "Content-Type: application/json" --data '{"username":"<OWNER_USERNAME>","password":"<OWNER_PASSWORD>"}' | jq -r .token)
curl -sS -X PUT "$BASE/api/admin/ai-config" -H "Authorization: Bearer $OWNER_TOKEN" -H "Content-Type: application/json" --data '{"base_url":"https://api.example.invalid/v1","model":"<CHAT_MODEL>","vision_model":"<VISION_MODEL>","api_style":"chat-completions","enabled":true,"api_key":"<CHAT_KEY>"}' | jq .
curl -sS -i "${AI_IMAGE_BASE_URL%/}/models" -H "Authorization: Bearer $AI_IMAGE_API_KEY"
curl -i -X POST "$BASE/api/ai/video" -H "Content-Type: application/json" --data '{"prompt":"<VIDEO_PROMPT>","duration":5,"size":"1280x720"}'
curl -sS "$BASE/api/ai/video/<JOB_ID>" | jq .
```
The video commands create and poll a normalized job; upstream credentials remain on the server.

## 兼容关注点 / Compatibility notes
1. Video route and Codex page are now present. Keep the upstream `/videos` adapter and browser polling contract synchronized when adding another provider.
2. Image upstream follows an OpenAI-style contract (`/models`, `/images/generations`, `/images/edits`, `data[]` with `url` or `b64_json`); another schema needs an adapter.
3. `AI_IMAGE_BASE_URL` accepts HTTPS only and rejects credentials, query strings, and fragments; chat base URLs accept HTTP or HTTPS.
4. Image edits accept data URLs or local `/ai-img/` paths only; arbitrary remote reference URLs are rejected.
5. Generated URLs mirror only recognized PNG/JPEG/WEBP bytes; archive serving still needs a deployment mapping.
6. Body defaults to 12 MiB, image aggregate to 10 MiB, image timeout to 240 s, and Next proxy timeout to 440 s; provider and proxy limits must align.
7. `/models` discovery expects `data[].id`; show `image_available` and `image_models` as capability metadata.
8. Rate buckets live in process memory: 12 requests per 5 minutes per hashed client plus 200 per day; preserve `X-Real-IP` and `X-Forwarded-For` semantics.
9. Same-origin browser calls use the rewrite; a separate frontend origin needs exact `CORS_ORIGIN`.
10. `responses` style with `stream:true` returns JSON fallback; chat-completions style produces SSE. Branch on response content type.

## 发布前 checklist / Pre-release checklist
- [x] API exposes `/api/ai/video` create/poll routes with dedicated server credentials, bounded job metadata, normalized states, output URL and curl examples.
- [x] Page adds `source/app/codex/page.tsx` with image/edit/video tabs, loading/error/empty states, model capability display, reference uploads and no-key client behavior.
- [ ] Set server env values; keep image key, chat key, `OWNER_PASSWORD`, and `AUTH_SECRET` out of client bundles and logs.
- [ ] Check health, config, models, image generation, reference edit, vision, chat JSON, chat SSE, and video after the route lands.
- [ ] Verify `/api/` rewrite, `/uploads/` rewrite, 12 MiB body allowance, 440 s proxy timeout, SSE buffering, and `/ai-img/` static mapping.
- [ ] Verify archive permissions, expired upstream URL fallback, CORS origin, forwarded client IP, rate-limit reset, and owner-token config update.
- [ ] Record real provider model IDs and one redacted response fixture before release; no live secret belongs in this note.