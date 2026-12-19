import type { Metadata } from "next";
import { pageMetadata } from "@/lib/pageMeta";

export const metadata: Metadata = pageMetadata({
  title: "小鱼灯 · Duyu Chat",
  description: "duyuuu.com 的 Duyu Chat 创作工作台，支持 AI 生图、参考图改图与视频任务；浏览器仅调用本站中转接口，供应商密钥留在服务端。",
  path: "/codex",
});

export default function CodexLayout({ children }: { children: React.ReactNode }) {
  return children;
}
