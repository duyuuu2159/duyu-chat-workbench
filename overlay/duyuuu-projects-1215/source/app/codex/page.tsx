"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Clock3, Copy, ImagePlus, LoaderCircle, Sparkles, Trash2 } from "lucide-react";
import s from "./codex.module.css";

type Mode = "image" | "edit" | "video";
type Status = "idle" | "running" | "success" | "error";
type Reference = { name: string; data: string };
type Media = { url?: string; b64_json?: string; revised_prompt?: string; output_format?: string };

const tabs: { id: Mode; label: string; hint: string }[] = [
  { id: "image", label: "生图", hint: "从一句话开始" },
  { id: "edit", label: "改图", hint: "把已有画面再推一步" },
  { id: "video", label: "视频", hint: "交给中转队列" },
];

async function readJson(response: Response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.detail || payload?.error || `请求失败（${response.status}）`);
  return payload;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.onload = () => resolve(String(reader.result || ""));
    reader.readAsDataURL(file);
  });
}

function mediaUrl(media?: Media | null) {
  if (!media) return "";
  if (media.url) return media.url;
  const subtype = media.output_format === "jpeg" ? "jpeg" : media.output_format === "webp" ? "webp" : "png";
  return media.b64_json ? `data:image/${subtype};base64,${media.b64_json}` : "";
}

export default function CodexStudio() {
  const [mode, setMode] = useState<Mode>("image");
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
  const [videoModel, setVideoModel] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [imageModels, setImageModels] = useState<string[]>([]);
  const [providerName, setProviderName] = useState("Duyu 中转");
  const [providerReady, setProviderReady] = useState(false);
  const [videoReady, setVideoReady] = useState(false);
  const [size, setSize] = useState("1024x1024");
  const [quality, setQuality] = useState("auto");
  const [duration, setDuration] = useState("5");
  const [videoSize, setVideoSize] = useState("1280x720");
  const [references, setReferences] = useState<Reference[]>([]);
  const [status, setStatus] = useState<Status>("idle");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [image, setImage] = useState<Media | null>(null);
  const [video, setVideo] = useState<Media | null>(null);
  const [videoJob, setVideoJob] = useState<{ id: string; status: string; progress?: number } | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeModels = useMemo(() => mode === "video" ? (videoModel ? [videoModel] : []) : (imageModels.length ? imageModels : models), [imageModels, mode, models, videoModel]);

  useEffect(() => () => { if (pollRef.current) clearTimeout(pollRef.current); }, []);

  useEffect(() => {
    let alive = true;
    Promise.all([fetch("/api/ai/config").then(readJson), fetch("/api/ai/models").then(readJson)])
      .then(([configPayload, inventoryPayload]) => {
        if (!alive) return;
        const config = configPayload?.data || configPayload;
        const inventory = inventoryPayload?.data || inventoryPayload;
        const providers = Array.isArray(config.providers) ? config.providers : [];
        const selected = providers.find((item: { id?: string }) => item.id === config.default_provider_id) || providers[0];
        setProviderName(selected?.name || config.provider || "Duyu 中转");
        setProviderReady(Boolean(inventory.image_configured || inventory.image_available));
        setVideoReady(Boolean(config.video_configured));
        setVideoModel(typeof config.video_model === "string" ? config.video_model : "");
        const chat = Array.isArray(inventory.models) ? inventory.models : [];
        const images = Array.isArray(inventory.image_models) ? inventory.image_models : [];
        setModels(chat); setImageModels(images);
        setModel(images[0] || chat[0] || "");
      })
      .catch(() => { if (alive) setNotice("中转配置还没准备好；你仍然可以先写好提示词。"); });
    return () => { alive = false; };
  }, []);

  const chooseFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const files = Array.from(input.files || []);
    input.value = "";
    if (!files.length) return;
    try {
      if (files.length > 4) throw new Error("一次最多添加 4 张参考图。");
      if (files.some((file) => !["image/png", "image/jpeg", "image/webp"].includes(file.type))) throw new Error("参考图请使用 PNG、JPEG 或 WebP。");
      if (files.some((file) => file.size > 6 * 1024 * 1024) || files.reduce((sum, file) => sum + file.size, 0) > 7 * 1024 * 1024) throw new Error("参考图总大小请控制在 7 MB 以内。");
      const loaded = await Promise.all(files.map(async (file) => ({ name: file.name, data: await fileToDataUrl(file) })));
      setReferences(loaded);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取参考图失败。");
    }
  };

  const pollVideo = async (id: string, attempt = 0): Promise<void> => {
    if (attempt > 120) throw new Error("视频任务等待超时，请到任务记录查看");
    const payload = await readJson(await fetch(`/api/ai/video/${encodeURIComponent(id)}`));
    const data = payload.data || payload;
    setVideoJob({ id, status: String(data.status || "running"), progress: Number.isFinite(Number(data.progress)) ? Number(data.progress) : undefined });
    if (data.status === "completed" || data.status === "succeeded" || data.output_url || data.url) {
      setVideo({ url: data.output_url || data.url }); setStatus("success"); setNotice("视频已经回来，可以复制链接或直接预览。"); return;
    }
    if (["failed", "error", "cancelled"].includes(String(data.status))) throw new Error(data.error || "视频任务失败");
    await new Promise<void>((resolve) => { pollRef.current = setTimeout(resolve, 4000); });
    return pollVideo(id, attempt + 1);
  };

  const submit = async () => {
    setError(""); setNotice(""); setImage(null); setVideo(null); setVideoJob(null);
    if (!prompt.trim()) { setError("先写一句你想要的画面。"); return; }
    setStatus("running");
    try {
      if (mode === "video") {
        const created = await readJson(await fetch("/api/ai/video", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: prompt.trim(), model: videoModel || undefined, duration: Number(duration), size: videoSize }) }));
        const data = created.data || created;
        if (!data.id && !data.output_url && !data.url) throw new Error("视频中转没有返回任务编号或视频地址");
        setVideoJob({ id: String(data.id || "completed"), status: String(data.status || "queued"), progress: Number(data.progress) || undefined });
        if (data.output_url || data.url) { setVideo({ url: data.output_url || data.url }); setStatus("success"); return; }
        await pollVideo(String(data.id));
        return;
      }
      const payload = await readJson(await fetch("/api/ai/image", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: prompt.trim(), model: model || undefined, size, quality, n: 1, references: mode === "edit" ? references.map((item) => item.data) : [] }) }));
      const data = payload.data || payload;
      const first = Array.isArray(data.images) ? data.images[0] : data;
      if (!mediaUrl({ ...first, output_format: data.output_format })) throw new Error("中转服务没有返回图片地址");
      setImage({ ...first, output_format: data.output_format }); setStatus("success"); setNotice(mode === "edit" ? "改图完成，原始文件仍留在你的浏览器。" : "图片已生成。");
    } catch (cause) { setStatus("error"); setError(cause instanceof Error ? cause.message : "中转请求失败"); }
  };

  const copy = async (value: string) => { try { await navigator.clipboard.writeText(value); setNotice("链接已经复制。"); } catch { setError("当前浏览器不允许复制，请手动选择链接。"); } };
  const outputUrl = mediaUrl(image) || mediaUrl(video);

  return <div className={s.shell}><div className={s.ambient} aria-hidden="true" /><div className={s.page}>
     <div className={s.brand}><span>小鱼灯</span><span>·</span><span>Duyu Chat</span></div>
    <p className={s.eyebrow}>duyu.chat · PRIVATE MEDIA WORKBENCH</p>
    <h1 className={s.title}>让想象先亮起来。</h1>
    <p className={s.subtitle}>一个属于你的生图与视频中转工作台。提示词留在你手里，密钥只在服务器端，画面从这里去往你选定的上游。</p>
    <div className={s.layout}>
      <section className={s.controlPanel} aria-label="生成控制">
        <div className={s.providerBadge}>{(mode === "video" ? videoReady : providerReady) ? `${providerName} · 已连接` : `${providerName} · 等待配置`}</div>
        <div className={s.tabs} role="tablist">{tabs.map((tab) => <button type="button" key={tab.id} role="tab" aria-selected={mode === tab.id} className={`${s.tab} ${mode === tab.id ? s.tabActive : ""}`} onClick={() => setMode(tab.id)}><span>{tab.label}</span><small>{tab.hint}</small></button>)}</div>
        <label className={s.field}><span>提示词 <small>{prompt.length}/4000</small></span><textarea className={s.textarea} maxLength={4000} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={mode === "video" ? "一段水墨山城在雨里慢慢亮灯，镜头从桥面推向远处的江……" : "雾里的白墙、窗边的灯、留一点不说满的余白……"} /></label>
        <div className={s.fieldGroup}><label className={s.field}><span>模型</span><select value={mode === "video" ? videoModel : model} onChange={(e) => mode === "video" ? setVideoModel(e.target.value) : setModel(e.target.value)}><option value="">中转默认</option>{activeModels.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>{mode === "video" ? <label className={s.field}><span>时长</span><select value={duration} onChange={(e) => setDuration(e.target.value)}><option value="5">5 秒</option><option value="10">10 秒</option><option value="15">15 秒</option></select></label> : <label className={s.field}><span>尺寸</span><select value={size} onChange={(e) => setSize(e.target.value)}><option value="1024x1024">正方形</option><option value="1536x1024">横幅</option><option value="1024x1536">竖幅</option></select></label>}</div>
        {mode !== "video" && <label className={s.field}><span>质量</span><select value={quality} onChange={(e) => setQuality(e.target.value)}><option value="auto">自动</option><option value="low">草稿</option><option value="medium">标准</option><option value="high">精细</option></select></label>}
        {mode === "video" && <label className={s.field}><span>画幅</span><select value={videoSize} onChange={(e) => setVideoSize(e.target.value)}><option value="1280x720">横向 16:9</option><option value="720x1280">竖向 9:16</option><option value="1024x1024">方形 1:1</option></select></label>}
        {mode !== "image" && <div className={s.dropzone}><div><ImagePlus size={19} aria-hidden="true" /><div>{mode === "edit" ? "改图参考图（可选）" : "视频参考帧（暂不可用）"}</div><small>{mode === "edit" ? "只发送给你的 Duyu 中转，不会把密钥放入浏览器" : "当前中转接口只接收文本视频提示词"}</small><input type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={chooseFiles} disabled={mode === "video"} /></div></div>}
        {references.length > 0 && <ul className={s.referenceList}>{references.map((item, index) => <li className={s.referenceChip} key={`${item.name}-${index}`}><span>{item.name}</span><button className={s.removeButton} type="button" onClick={() => setReferences((current) => current.filter((_, i) => i !== index))} aria-label={`移除 ${item.name}`}><Trash2 size={13} /></button></li>)}</ul>}
        <div className={s.actions}><button className={s.primaryButton} type="button" onClick={submit} disabled={status === "running"}>{status === "running" ? <><LoaderCircle className={s.spinner} />处理中</> : <><Sparkles size={16} />{mode === "video" ? "提交视频任务" : mode === "edit" ? "开始改图" : "点亮这张图"}</>}</button><button className={s.ghostButton} type="button" onClick={() => { setPrompt(""); setReferences([]); setImage(null); setVideo(null); setError(""); setNotice(""); }} disabled={status === "running"}>清空</button></div>
        {error && <p className={s.error} role="alert">{error}</p>}{notice && <p className={s.notice}>{notice}</p>}
      </section>
      <section className={s.resultPanel} aria-live="polite">
        <div className={s.status} data-status={status}>{status === "running" ? <><LoaderCircle className={s.spinner} />正在排队 / 中转</> : status === "success" ? "已完成" : status === "error" ? "请求失败" : "等待一束光"}</div>
        {videoJob && <div className={s.metric}><strong>{videoJob.progress !== undefined ? `${Math.round(videoJob.progress)}%` : videoJob.status}</strong><span>video job</span></div>}
        {outputUrl ? <>{video ? <video className={s.resultVideo} src={outputUrl} controls playsInline /> : <img className={s.resultImage} src={outputUrl} alt={prompt || "Duyu Chat 生成结果"} />}{<div className={s.actions}><button type="button" className={s.ghostButton} onClick={() => copy(outputUrl)}><Copy size={15} />复制结果链接</button></div>}</> : <div className={s.empty}><strong>这里会出现你的结果</strong><p>先写一句话。图片会直接落在结果区；视频会先进入中转队列，完成后自动回来。</p><Clock3 size={17} aria-hidden="true" /></div>}
      </section>
    </div>
  </div></div>;
}
