# Duyu Chat / 小鱼灯

[English](README.md) | [简体中文](README.zh-CN.md)

这是 duyuuu.com 体系里的生图、改图与视频中转工作台。浏览器只负责创作界面，供应商密钥始终留在服务器端。

## 入口

- 页面：`/codex`
- 前端项目根目录：`duyuuu-projects-1215/source`
- 既有 API 源文件：工作区根目录 `.chatter-api-source.mjs`
- Next rewrite：`/api/:path*` 转发到本机 API `127.0.0.1:8000`

## 图片接口

`POST /api/ai/image` 接收 `prompt`、`model`、`size`、`quality`、`n`；改图还可传 `references` 数据 URL 数组。服务器端负责调用上游、镜像结果和记录会话。

## 视频接口

工作台约定两个中转接口：

```http
POST /api/ai/video
GET  /api/ai/video/:job_id
```

创建任务示例：

```json
{
  "prompt": "夜里的水墨山城，镜头沿河面缓慢向前",
  "model": "your-video-model",
  "duration": 5,
  "size": "1280x720"
}
```

接口返回统一任务对象，状态为 `queued`、`running`、`completed` 或 `failed`。完成时返回 `output_url`，页面会自动展示视频。上游需要提供接近 OpenAI-compatible `/videos` 的创建与查询接口，供应商差异只在服务器适配层处理。

## 服务器配置

视频使用独立配置，不复用聊天或图片密钥：

```env
AI_VIDEO_API_KEY=server-side-secret
AI_VIDEO_BASE_URL=https://video-provider.example/v1
AI_VIDEO_MODEL=your-video-model
```

图片使用已有独立配置：

```env
AI_IMAGE_API_KEY=server-side-secret
AI_IMAGE_BASE_URL=https://image-provider.example/v1
AI_IMAGE_MODEL=your-image-model
```

`AI_CONFIG_SECRET` 或 `AUTH_SECRET` 用于已有 AI 配置的加密存储。不要把变量写入前端环境，也不要把真实密钥提交到仓库。

## 运行和部署

在 `duyuuu-projects-1215/source` 这个 Next 项目根启动现有网站；API 服务继续运行在 `127.0.0.1:8000`。Next rewrite 已将 `/api` 转发给该服务。生产环境让 `duyu.chat` 与 `duyuuu.com` 使用 HTTPS，并给反向代理配置足够长的请求超时。

## 原创和开源边界

页面、样式、中转路由适配、配置约定和文档均为本项目原创源码。供应商 API 只是可替换的上游协议，不复制供应商 SDK、品牌素材或私有实现。公开仓库前请按自己的发布协议完善 LICENSE 与部署变量说明。

## 已知限制

- 不同视频供应商的状态字段需要在服务端适配，工作台统一显示四种状态。
- 上游结果 URL 可能过期；长期保存需要增加服务器对象存储镜像。
- 页面不会保存或直接发送 API key 到供应商。

采用 MIT 协议，详见仓库 LICENSE。
