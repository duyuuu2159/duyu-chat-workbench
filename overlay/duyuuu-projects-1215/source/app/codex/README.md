# Duyu Chat · 小鱼灯

面向 duyuuu.com 的原创生图、改图与视频中转工作台。页面提供统一的创作入口；浏览器只请求本站 API，供应商凭据由服务端读取并随服务端请求发送。

## 能力与入口

- 工作台路由：`/codex`。前端并行读取 `GET /api/ai/config` 与 `GET /api/ai/models`；读取 JSON 时优先使用 `payload.data`，否则使用 `payload`。`/api/ai/config` 提供视频状态及公开的 `video_model`，`/api/ai/models` 提供图片/聊天模型清单；接口都不返回上游密钥。
- 生图与改图：统一调用既有 `POST /api/ai/image`；改图时把参考图作为 data URL 字符串放入 `references`。当前页面支持 1–4 张 PNG/JPEG/WebP 图片，单张文件不超过 6 MiB，文件总大小不超过 7 MiB。
- 视频：调用 `POST /api/ai/video` 创建任务，再按任务 ID 请求 `GET /api/ai/video/:id`；页面每 4 秒轮询，约 8 分钟后停止自动等待。视频模式不接受参考帧，也不发送 `image_url` 或 `references`。

## 图片 API

工作台发送 JSON：

```json
{
  "prompt": "雨后的纸灯笼沿着河岸亮起，远处有一座安静的桥",
  "model": "<已开放的图片模型，可省略以使用服务端默认值>",
  "size": "1024x1024",
  "quality": "auto",
  "n": 1,
  "references": []
}
```

`references` 在生图模式为空数组，在改图模式为 1–4 张图片 data URL 数组；页面只接受 PNG/JPEG/WebP，单张文件上限 6 MiB、总文件上限 7 MiB。接口返回 `{ "code": 0, "data": ... }`；工作台优先读取 `data.images[0]`，图片项包含 `url`、`b64_json`、`width`、`height`、`revised_prompt` 等字段。服务器端调用图片上游并整理结果。

## 视频 API

### 创建与轮询

`POST /api/ai/video` 的请求字段：

| 字段 | 必需 | 含义与校验 |
| --- | --- | --- |
| `prompt` | 是 | 去除首尾空白后必填，最多 4000 个字符。 |
| `model` | 否 | 上游模型 ID；当前页面从公开配置 `video_model` 读取，非空时发送；为空时省略。接口省略此字段时读取 `AI_VIDEO_MODEL`。 |
| `duration` | 否 | 整数秒，默认 `5`，范围 `1`–`60`。 |
| `size` | 否 | `WIDTHxHEIGHT`，默认 `1280x720`；宽、高各为 `256`–`4096`，像素面积不超过 `8,388,608`。 |
| `image_url` | 否（当前页面不发送） | 服务端接口可接收 HTTP(S) 图片地址或 PNG/JPEG/WebP base64 data URL，最长 4096 个字符，并映射为上游 `input_reference`。视频请求不接收 `references`；当前视频 UI 不提供参考帧。 |

创建示例（假设 API 服务已设置 `AI_VIDEO_MODEL`）：

```http
POST /api/ai/video
Content-Type: application/json

{"prompt":"一艘木船穿过晨雾中的江面","duration":5,"size":"1280x720"}
```

接口以 `{ "code": 0, "data": { ... } }` 返回统一任务对象。示例：

```json
{
  "code": 0,
  "data": {
    "id": "local-task-id",
    "status": "queued",
    "model": "configured-video-model",
    "duration": 5,
    "size": "1280x720",
    "output_url": null,
    "progress": 0,
    "error": null,
    "created_at": "2026-12-19T08:00:00.000Z",
    "updated_at": "2026-12-19T08:00:00.000Z",
    "completed_at": null
  }
}
```

若任务仍在 `queued` 或 `running`，创建请求返回 HTTP `202`；同步完成的任务返回 HTTP `200`。使用返回的本地随机 `data.id`（与上游任务 ID 分离）轮询：

```http
GET /api/ai/video/local-task-id
```

轮询返回同一任务字段，状态统一为 `queued`、`running`、`completed` 或 `failed`。成功时 `output_url` 有值且 `progress` 为 `100`；没有值时 `output_url` 或 `error` 为 `null`。

### 上游兼容要求

视频服务端要求上游兼容 OpenAI 风格的 `/videos` 接口：创建时对 `${AI_VIDEO_BASE_URL}/videos` 发起 JSON `POST`，以 `Authorization: Bearer ...` 携带服务端密钥；轮询时对 `${AI_VIDEO_BASE_URL}/videos/{upstream_id}` 发起 `GET`。创建响应须返回可识别的视频 URL（`url` 或 `output_url`），或任务 ID 与状态；异步响应须能通过后续查询取回结果。

服务端把请求字段映射为上游 `{ model, prompt, seconds, size }`，有 `image_url` 时另带 `input_reference`。它会把上游同步 URL 或异步任务结果整理成上述统一对象。上游若不是 `/videos` 兼容接口，须在服务端适配；仅配置一个普通图像或聊天端点不够。

## 服务端环境变量

视频使用独立凭据和配置，不回退到聊天或图片凭据：

```dotenv
AI_VIDEO_API_KEY=<仅写入 API 服务端的密钥>
AI_VIDEO_BASE_URL=https://provider.example/v1
AI_VIDEO_MODEL=<上游视频模型 ID>
# 可选；请求超时默认 240000 毫秒，代码设置的下限为 5000 毫秒
AI_VIDEO_TIMEOUT_MS=240000
```

`AI_VIDEO_BASE_URL` 必须使用 `https`；本机联调可用 `http://localhost`、`http://127.0.0.1` 或 `http://[::1]`。URL 须包含主机名，不带用户名、密码、查询参数或片段。路径前缀（例如 `/v1`）可保留；若末尾写了 `/videos`，服务端会归一化后再拼接 `/videos`。

既有图片接口使用独立的 `AI_IMAGE_API_KEY`、`AI_IMAGE_BASE_URL`、`AI_IMAGE_MODEL`。视频和图片配置互不借用。不要给密钥加 `NEXT_PUBLIC_` 前缀，不要把密钥放进页面代码、浏览器存储、构建产物或公开配置响应。

`GET /api/ai/config` 会公开 `video_configured` 布尔值、`video_status`（`configured`、`missing_key`、`missing_model`、`missing_base_url`、`invalid_base_url`）和非密钥字段 `video_model`。响应不包含 `AI_VIDEO_API_KEY`。视频任务记录只存任务标识、模型、尺寸、时长、状态、进度、输出地址与时间等元数据，不保存提示词或 `image_url`。

## 部署步骤

1. 在运行 Duyu API 的服务环境中配置 `AI_VIDEO_API_KEY`、`AI_VIDEO_BASE_URL`、`AI_VIDEO_MODEL`；可按需配置 `AI_VIDEO_TIMEOUT_MS`。只在服务器的秘密管理或服务环境文件中保存真实密钥。
2. 确认配置的上游提供 `/videos` 创建和 `/videos/{id}` 查询能力，并核对模型 ID 与 `seconds`、`size`、可选 `input_reference` 的支持情况。
3. 保留 Next.js 与 API 的同源转发。当前 `source/next.config.ts` 将 `/api/:path*` 转发至 `http://127.0.0.1:8000/api/:path*`；自建部署需用等效反向代理同时转发 POST 与 GET。
4. 按仓库现有发布流程构建并发布包含 `/codex` 的 Next.js 应用；重启 API 服务以加载环境变量。当前视频选择器读取公开的 `video_model`，请配置 `AI_VIDEO_MODEL` 作为工作台默认模型。外层代理应保留 JSON 请求体、HTTP `202` 响应，并为长任务设置合适的请求超时。
5. 访问 `GET /api/ai/config`，确认 `video_configured` 为 `true` 且 `video_status` 为 `configured`；发送一次测试任务，再以返回的 `data.id` 调用轮询接口。确认密钥未出现在浏览器网络请求、页面源码与日志中。

示例检查命令（替换站点地址；测试前应先配置服务端默认模型）：

```sh
curl -fsS https://YOUR_HOST/api/ai/config
curl -fsS -X POST https://YOUR_HOST/api/ai/video \
  -H "Content-Type: application/json" \
  -d '{"prompt":"晨雾中的江面与木船","duration":5,"size":"1280x720"}'
# 将创建响应中的 data.id 用在下行
curl -fsS https://YOUR_HOST/api/ai/video/LOCAL_TASK_ID
```

## 开源协作

工作台的界面、样式与本说明面向 Duyu Chat 的使用方式独立编写；视频供应商作为可替换上游，不在浏览器中引入供应商密钥或私有 SDK。欢迎通过 issue 说明复现步骤与上游兼容差异，再提交带测试和文档更新的变更。贡献时请：

- 不提交真实 API key、服务端环境文件、个人生成素材或日志中的私密内容。
- 保持前端只访问本站 `/api/ai/*`；上游认证和适配留在服务端。
- 新增上游支持时附上脱敏的请求/响应样例，并写明状态字段与结果 URL 映射。
- 新增工作台代码以仓库根目录的 [`CODEX-WORKBENCH-LICENSE`](../../../CODEX-WORKBENCH-LICENSE) 作为 MIT 授权；既有网站/API 代码沿用原仓库授权。

## 限制

- 视频生成依赖上游兼容 `/videos` 的创建与查询 API；仅有图片生成 API 的服务不可用于视频。不同供应商对模型、时长、尺寸、参考图和任务状态的支持不一。
- 页面最多轮询约 8 分钟（每 4 秒一次）；超出后页面停止自动等待，服务端任务或上游任务的生命周期仍由部署端与供应商决定。
- 工作台把视频结果 URL 直接交给浏览器播放，不负责长期存储或下载归档；URL 是否过期由上游决定。
- 当前视频 UI 不接受参考帧，视频请求只发送 `prompt`、可选 `model`、`duration` 与 `size`；接口不接收 `references` 字段。底层服务端接口另有可选 `image_url` 字段，长度上限为 4096 个字符，但页面未开放此输入。
- 服务端最多保留 200 条视频任务元数据；该记录不包含提示词、参考图或 API 密钥。图像参考图上传和存储规则由既有图片 API 管理。
- 生成速度、内容效果、上游可用性和计费由实际配置的服务商决定；本工作台不提供模型本身。