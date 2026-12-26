<img src="./docs/duyu-cover.webp" width="100%" alt="图像与视频">

# Duyu Chat 工作台

[English](README.md)　·　**[预览](#start-here)**　·　[项目目录](https://github.com/duyuuu2159/duyuuu2159/blob/main/PROJECTS.zh-CN.md)

这是一个原创开源集成包，用于把生图、改图与视频工作台接入现有 duyuuu.com 网站。它为现有 Next.js 网站增加 `/codex` 页面，并为已有服务端 AI 中转扩展异步视频任务能力。

## 项目内容

- `overlay/duyuuu-projects-1215/source/app/codex/`：Next.js 页面源码、CSS module、页面元数据和页面内中英说明。
- `api/duyuuu-api.mjs`：恢复出的 Duyu API 源码快照，含独立视频上游适配、`/api/ai/video` 创建/轮询路由、本地随机任务 ID、受限任务元数据与频率控制。
- `tests/duyu-chat-video-api-smoke.mjs`：零第三方依赖的 Node smoke test，使用本机 mock provider，不请求 duyuuu.com 或真实 AI 服务。
- `preview/duyu-chat-preview.html`：可独立打开的静态视觉预览，不会调用线上 API。
- `overlay/duyuuu-projects-1215/CODEX-WORKBENCH-HANDOFF.md`：部署与验证交接说明。

<a name="start-here"></a>

## 预览

可直接在浏览器打开 `preview/duyu-chat-preview.html` 查看界面。把 overlay 应用到完整网站源码后，集成页面位于 `/codex`。

## 应用到网站源码

本仓库是**现有网站的集成补丁，不是完整网站的独立克隆**。当前恢复的源码快照缺少网站的 `package.json`、锁文件、`node_modules`、`lib/forum.mjs` 和 `lib/roles.mjs`；API 文件依赖宿主项目提供这些模块。请保留完整网站，只把文件放入对应路径：

```text
api/duyuuu-api.mjs                                    -> 服务端 API 源码（先审阅，再合并进宿主 API 文件）
overlay/duyuuu-projects-1215/source/app/codex/*       -> source/app/codex/*
overlay/duyuuu-projects-1215/CODEX-WORKBENCH-HANDOFF.md -> CODEX-WORKBENCH-HANDOFF.md
```

API 文件是一个源码快照。不要直接覆盖较新的生产 API；应将视频配置、辅助函数、校验逻辑与路由分支合并到当前宿主源码，同时保留宿主已有改动。

## 服务端配置

以下变量**只写入 API 服务端环境**：

```dotenv
AI_VIDEO_API_KEY=<服务端视频供应商密钥>
AI_VIDEO_BASE_URL=https://video-provider.example/v1
AI_VIDEO_MODEL=<供应商视频模型>
AI_VIDEO_TIMEOUT_MS=240000
```

远程上游必须使用 HTTPS。只有 `localhost`、`127.0.0.1`、`::1` 本机联调可以使用 HTTP。图像和视频凭证彼此独立。供应商密钥严禁使用 `NEXT_PUBLIC_` 前缀。

上游适配需要兼容 OpenAI 风格的 `POST /videos` 创建任务与 `GET /videos/{id}` 查询任务，并映射为 `queued`、`running`、`completed` 或 `failed`。当前工作台的视频模式只发送文字提示词；参考帧上传等上游能力尚未接入。

## 运行隔离后端 smoke test

要求 Node.js 20+。在本仓库根目录执行：

```powershell
$env:DUYU_TEST_TMP='D:/DuyuChatWorkbench/.tmp'
npm test
```

Smoke test 会启动隔离的 API 副本与本地 mock provider，验证公开配置脱敏、非法输入拒绝、任务创建和轮询、本地随机任务 ID、轮询限频、密钥/提示词不落盘以及远程明文 HTTP 拒绝；不会联系外网。GitHub Actions 会在 push 与 pull request 时运行相同的 `npm test`。

## 验证状态

API 源码已通过 `node --check`，隔离视频 smoke 从 `queued → running → completed` 通过。没有运行完整 Next 构建：当前网站源码快照缺少 package manifest、锁文件、依赖包及宿主导入模块。

## 许可证

本工作台原创集成代码采用 MIT 协议，详见 `LICENSE`。供应商服务仍须遵循其自身条款；仓库不包含供应商 SDK 或品牌素材。

---

接着逛　·　[AgentNest](https://github.com/duyuuu2159/yuchao) — 会话检索
