import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { DEFAULT_FORUM_CATEGORIES, normalizeForumState, sortTopics } from "./lib/forum.mjs";
import { canManageForum, canManageSite, rolesOf } from "./lib/roles.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, "data");
const SEED_FILE = path.join(DATA_DIR, "seed.json");
const CACHE_FILE = path.join(DATA_DIR, "cache-import.json");
const DATA_FILE = process.env.DATA_FILE || path.join(DATA_DIR, "data.json");
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8000);
const TOKEN_SECRET = process.env.AUTH_SECRET || crypto.randomBytes(32).toString("hex");
const OWNER_USERNAME = String(process.env.OWNER_USERNAME || "owner").trim() || "owner";
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || "";
// AI_CONFIG_SECRET should be a stable server-side secret. AUTH_SECRET is a
// backwards-compatible fallback because the recovery deployment already
// provisions it in /etc/duyuuu-api.env.
const AI_CONFIG_SECRET = process.env.AI_CONFIG_SECRET || process.env.AUTH_SECRET || OWNER_PASSWORD || "";
const ONLINE_TTL_MS = Math.max(30_000, Number(process.env.ONLINE_TTL_MS || 90_000));
const AI_TIMEOUT_MS = Math.max(5_000, Number(process.env.AI_TIMEOUT_MS || 45_000));
const AI_RATE_LIMIT_WINDOW_MS = Math.max(30_000, Number(process.env.AI_RATE_LIMIT_WINDOW_MS || 5 * 60_000));
const AI_RATE_LIMIT_MAX = Math.max(1, Number(process.env.AI_RATE_LIMIT_MAX || 12));
const AI_DAILY_LIMIT = Math.max(1, Number(process.env.AI_DAILY_LIMIT || 200));
const OWNER_LOGIN_WINDOW_MS = Math.max(60_000, Number(process.env.OWNER_LOGIN_WINDOW_MS || 15 * 60_000));
const OWNER_LOGIN_MAX = Math.max(3, Number(process.env.OWNER_LOGIN_MAX || 8));

let state;
let writeQueue = Promise.resolve();
let persistTimer = null;
const aiRateBuckets = new Map();
const ownerLoginBuckets = new Map();

class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

function fail(status, detail) {
  throw new HttpError(status, detail);
}

function nowIso() {
  return new Date().toISOString();
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function configKey() {
  if (!AI_CONFIG_SECRET) return null;
  return crypto.createHash("sha256").update(`duyuuu-ai-config:${AI_CONFIG_SECRET}`).digest();
}

function encryptSecret(value) {
  const key = configKey();
  if (!key || !value) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

function decryptSecret(value) {
  const key = configKey();
  if (!key || !String(value || "").startsWith("v1:")) return "";
  try {
    const [, ivText, tagText, encryptedText] = String(value).split(":");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivText, "base64url"));
    decipher.setAuthTag(Buffer.from(tagText, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(encryptedText, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

function publicProvider(provider) {
  const hasStoredKey = Boolean(provider?.api_key_ciphertext);
  return {
    id: String(provider?.id || "default"),
    name: String(provider?.name || "默认中转"),
    base_url: String(provider?.base_url || ""),
    model: String(provider?.model || ""),
    vision_model: String(provider?.vision_model || ""),
    api_style: String(provider?.api_style || "chat-completions"),
    enabled: Boolean(provider?.enabled),
    has_api_key: hasStoredKey,
    key_hint: hasStoredKey ? "configured" : "",
    updated_at: provider?.updated_at || null,
  };
}

function aiProviders() {
  const config = state.aiConfig || {};
  const providers = [...(config.providers || [])];
  const envId = process.env.AI_PROVIDER_ID || "default";
  if (!providers.some(p => p.id === envId) && (process.env.AI_API_KEY || process.env.OPENAI_API_KEY)) providers.push({id:envId,name:"ChatGPT"});
  for (const [id,name] of [["kiro","Kiro Claude"],["claude","Claude"],["grok","Grok"]]) {
    if (!providers.some(p => p.id === id)) providers.push({id,name,enabled:false,model:"",base_url:"",requested_model:"Claude Opus 5.5"});
  }
  return providers;
}

function aiConfigPublic() {
  const config = state.aiConfig || {};
  const runtime = aiRuntimeConfig();
  const video = aiVideoRuntimeConfig();
  return {
    ...publicProvider(runtime), provider:config.provider || "openai-compatible",
    has_api_key:Boolean(runtime.api_key), key_hint:runtime.api_key ? "configured" : "",
    default_provider_id:runtime.provider_id,
    video_configured: video.configured,
    video_status: video.status,
    video_model: video.model,
    providers:aiProviders().map(provider => {
      const resolved = aiRuntimeConfig(provider.id);
      return {...publicProvider(resolved), name:resolved.name, enabled:resolved.enabled,
        has_api_key:Boolean(resolved.api_key), requested_model:provider.requested_model || "",
        status:resolved.enabled ? "configured" : "pending"};
    }),
  };
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return clone(fallback);
  }
}

function mergeByKey(base, extra, key) {
  const map = new Map((base || []).map((item) => [String(item[key]), item]));
  for (const item of extra || []) {
    const id = String(item[key]);
    map.set(id, { ...(map.get(id) || {}), ...item });
  }
  return [...map.values()];
}

function normalizePost(post) {
  const created = post.created_at || nowIso();
  return {
    id: Number(post.id),
    title: String(post.title || "未命名文章"),
    slug: String(post.slug || `post-${post.id}`),
    description: String(post.description || ""),
    content: String(post.content || `## ${post.title || "文章"}\n\n${post.description || ""}`),
    cover: String(post.cover || "/images/default-cover.jpg"),
    category: String(post.category || "随笔"),
    author: post.author ? String(post.author) : undefined,
    tags: Array.isArray(post.tags) ? post.tags : [],
    status: String(post.status || "published"),
    is_pinned: Boolean(post.is_pinned),
    views: Number(post.views || 0),
    likes: Number(post.likes || 0),
    word_count: Number(post.word_count || 0),
    reading_time: Number(post.reading_time || 1),
    published_at: post.published_at || created,
    created_at: created,
    updated_at: post.updated_at || created,
  };
}

function normalizeState(seed, cache) {
  const merged = {
    ...clone(seed),
    posts: mergeByKey(seed.posts, cache.posts, "slug").map(normalizePost),
    albums: mergeByKey(seed.albums, cache.albums, "id"),
  };
  merged.users ||= [];
  merged.comments ||= [];
  merged.messages ||= [];
  merged.chatterComments ||= [];
  merged.chatters ||= [];
  merged.photos ||= [];
  // These collections are used by older read-only pages that survived in the
  // compiled frontend. Keep them present even when the original database is
  // unavailable so those pages receive a valid empty list instead of a 404.
  merged.bookmarks ||= [];
  merged.friendLinks ||= [];
  merged.projects ||= [];
  merged.objects ||= [];
  merged.siteConfig ||= {};
  normalizeForumState(merged);
  merged.forum.categories = merged.forum.categories?.length
    ? merged.forum.categories
    : DEFAULT_FORUM_CATEGORIES.map((item, index) => ({ id: index + 1, ...item }));
  merged.visitors ||= { total: 0, paths: {}, last_visit_at: null };
  merged.visitors.paths ||= {};
  merged.autoOrder ||= { setting: {}, orders: [] };
  merged.autoOrder.orders ||= [];
  merged.autoOrder.setting = {
    enabled: false,
    mode: "paper",
    symbols: ["BTCUSDT", "ETHUSDT"],
    intervals: ["3m", "5m", "10m"],
    strategy: "follow",
    min_confidence: 0.6,
    prob_threshold: 0.62,
    confidence_floor: 0.6,
    leverage: 1,
    capital: 1000,
    position_pct: 0.05,
    payout_ratio: 0.9,
    ...(merged.autoOrder.setting || {}),
  };
  merged.aiConfig ||= {};
  merged.aiConfig = {
    provider: "openai-compatible",
    base_url: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    vision_model: "",
    api_style: "chat-completions",
    enabled: false,
    api_key_ciphertext: "",
    key_hint: "",
    updated_at: null,
    ...(merged.aiConfig || {}),
  };
  // Never retain a legacy plaintext key in the JSON state. It is migrated to
  // encrypted storage when a stable secret is available during boot.
  if (merged.aiConfig.api_key && !merged.aiConfig.api_key_ciphertext && AI_CONFIG_SECRET) {
    merged.aiConfig.api_key_ciphertext = encryptSecret(String(merged.aiConfig.api_key));
    merged.aiConfig.key_hint = "configured";
  }
  delete merged.aiConfig.api_key;
  if (!Array.isArray(merged.aiConfig.providers) || !merged.aiConfig.providers.length) {
    merged.aiConfig.providers = [{
      id: "default",
      name: merged.aiConfig.provider || "默认中转",
      base_url: merged.aiConfig.base_url,
      model: merged.aiConfig.model,
      vision_model: merged.aiConfig.vision_model,
      api_style: merged.aiConfig.api_style,
      enabled: Boolean(merged.aiConfig.enabled),
      api_key_ciphertext: merged.aiConfig.api_key_ciphertext || "",
      key_hint: merged.aiConfig.key_hint || "",
      updated_at: merged.aiConfig.updated_at || null,
    }];
  }
  merged.aiConfig.providers = merged.aiConfig.providers.map((provider, index) => ({
    id: String(provider.id || `provider-${index + 1}`).slice(0, 64),
    name: String(provider.name || provider.id || `中转 ${index + 1}`).slice(0, 64),
    base_url: String(provider.base_url || "https://api.openai.com/v1").replace(/\/+$/, ""),
    model: String(provider.model || "gpt-4o-mini").slice(0, 120),
    vision_model: String(provider.vision_model || "").slice(0, 120),
    api_style: provider.api_style === "responses" ? "responses" : "chat-completions",
    enabled: Boolean(provider.enabled),
    api_key_ciphertext: String(provider.api_key_ciphertext || ""),
    key_hint: provider.key_hint ? "configured" : "",
    updated_at: provider.updated_at || null,
  }));
  merged.aiConfig.default_provider_id = String(merged.aiConfig.default_provider_id || merged.aiConfig.providers[0].id);
  merged.analytics ||= {};
  merged.analytics = {
    sessions: {},
    page_views: 0,
    unique_sessions: 0,
    path_counts: {},
    events: [],
    last_seen_at: null,
     ai: { requests: 0, success: 0, errors: 0, vision: 0, chat: 0, image: 0, video: 0, tokens: 0, rate_limited: 0, daily: { date: "", requests: 0 }, last_used_at: null },
    ...(merged.analytics || {}),
  };
  if (!merged.analytics.sessions || typeof merged.analytics.sessions !== "object" || Array.isArray(merged.analytics.sessions)) merged.analytics.sessions = {};
  if (!merged.analytics.path_counts || typeof merged.analytics.path_counts !== "object" || Array.isArray(merged.analytics.path_counts)) merged.analytics.path_counts = {};
  if (!Array.isArray(merged.analytics.events)) merged.analytics.events = [];
  merged.analytics.ai = {
    requests: 0,
    success: 0,
    errors: 0,
     vision: 0,
     chat: 0,
     image: 0,
     video: 0,
    tokens: 0,
    rate_limited: 0,
    daily: { date: "", requests: 0 },
    last_used_at: null,
    ...(merged.analytics.ai || {}),
  };
  if (!merged.analytics.ai.daily || typeof merged.analytics.ai.daily !== "object" || Array.isArray(merged.analytics.ai.daily)) {
    merged.analytics.ai.daily = { date: "", requests: 0 };
  }
  if (!Array.isArray(merged.aiConversations)) merged.aiConversations = [];
  if (!Array.isArray(merged.aiVideoJobs)) merged.aiVideoJobs = [];
  merged.aiVideoJobs = merged.aiVideoJobs.map((job) => normalizeAiVideoJob(job || {})).filter((job) => job.id).slice(-AI_VIDEO_JOBS_MAX);
  return merged;
}

async function persist() {
  const snapshot = JSON.stringify(state, null, 2);
  writeQueue = writeQueue.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = `${DATA_FILE}.tmp-${process.pid}`;
    await writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, DATA_FILE);
    await chmod(DATA_FILE, 0o600);
  });
  return writeQueue;
}

function persistSoon(delay = 5_000) {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persist().catch((error) => console.error({ status: 500, detail: "deferred persistence failed", error }));
  }, delay);
  persistTimer.unref?.();
}

function nextId(items) {
  return (items || []).reduce((max, item) => Math.max(max, Number(item.id) || 0), 0) + 1;
}

function bodyJson(body) {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    fail(400, "请求体必须是 JSON");
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let value = "";
    let size = 0;
    const maxBytes = Math.max(2 * 1024 * 1024, Number(process.env.MAX_BODY_BYTES || 12 * 1024 * 1024));
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, "请求体过大"));
        req.destroy();
        return;
      }
      value += chunk;
    });
    req.on("end", () => resolve(value));
    req.on("error", reject);
  });
}

function headersFor(res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Access-Control-Allow-Origin", process.env.CORS_ORIGIN || "https://duyuuu.com");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Path, X-Session-ID");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
}

function send(res, status, payload) {
  headersFor(res);
  const text = JSON.stringify(payload);
  res.statusCode = status;
  res.end(text);
}

function sendError(res, error) {
  const status = error instanceof HttpError ? error.status : 500;
  const rawDetail = error instanceof HttpError ? error.detail : "服务器内部错误";
  const secrets = [
    process.env.AI_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.AI_IMAGE_API_KEY,
    process.env.AI_VIDEO_API_KEY,
    decryptSecret(state?.aiConfig?.api_key_ciphertext),
  ].filter(Boolean);
  let detail = String(rawDetail || "");
  for (const secret of secrets) detail = scrubSecret(detail, secret);
  if (status >= 500) console.error({ status, detail });
  send(res, status, { detail });
}

function pagination(url, rows, defaultSize = 20) {
  const page = Math.max(1, Number(url.searchParams.get("page") || 1));
  const size = Math.min(500, Math.max(1, Number(url.searchParams.get("size") || defaultSize)));
  return rows.slice((page - 1) * size, page * size);
}

function bearer(req) {
  const value = req.headers.authorization || "";
  return value.toLowerCase().startsWith("bearer ") ? value.slice(7).trim() : "";
}

function encodePart(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function createToken(claims, ttlSeconds = 60 * 60 * 24 * 14) {
  const payload = { ...claims, exp: Math.floor(Date.now() / 1000) + ttlSeconds };
  const encoded = encodePart(payload);
  const signature = crypto.createHmac("sha256", TOKEN_SECRET).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function decodeToken(token) {
  if (!token || !token.includes(".")) return null;
  const [encoded, signature] = token.split(".", 2);
  const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(encoded).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return payload.exp && payload.exp < Math.floor(Date.now() / 1000) ? null : payload;
  } catch {
    return null;
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return `scrypt$${salt}$${crypto.scryptSync(password, salt, 32).toString("hex")}`;
}

function verifyPassword(password, encoded) {
  const [kind, salt, expected] = String(encoded || "").split("$");
  if (kind !== "scrypt" || !salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 32).toString("hex");
  return actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function safeEqualText(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function currentUser(req) {
  const claims = decodeToken(bearer(req));
  if (!claims) return null;
  if (claims.type === "owner") return { id: null, username: OWNER_USERNAME, nickname: OWNER_USERNAME, is_admin: true, roles: ["owner", "admin"] };
  return state.users.find((user) => user.username === claims.sub) || null;
}

function requireOwner(req) {
  const user = currentUser(req);
  if (!canManageSite(user) || user.username !== OWNER_USERNAME) fail(403, "仅站长可以执行此操作");
  return user;
}

function requireForumManager(req) {
  const user = currentUser(req);
  if (!canManageForum(user)) fail(403, "仅管理员可以管理论坛内容");
  return user;
}

function requireMember(req) {
  const user = currentUser(req);
  if (!user) fail(401, "请先登录后再参与论坛");
  return user;
}

function optionalUser(req) {
  return currentUser(req);
}

function author(userId, guestName = "") {
  const user = userId ? state.users.find((item) => item.id === userId) : null;
  if (user) {
    return {
      id: user.id,
      username: user.username,
      nickname: user.nickname || user.username,
      avatar: user.avatar || "",
      bio: user.bio || "",
      is_guest: false,
    };
  }
  return {
    id: null,
    username: "guest",
    nickname: String(guestName || "匿名访客").trim() || "匿名访客",
    avatar: "",
    bio: "",
    is_guest: true,
  };
}

function forumCategory(slug) {
  return state.forum.categories.find((item) => item.slug === slug || item.id === Number(slug));
}

function forumTopic(topic, includeBody = false) {
  const replies = state.forum.replies.filter((item) => item.topic_id === topic.id && item.status !== "deleted");
  const category = forumCategory(topic.category);
  return {
    ...topic,
    category: category?.slug || topic.category,
    category_name: category?.name || topic.category,
    author: author(topic.user_id, topic.guest_name),
    replies_count: replies.length,
    ...(includeBody ? { replies: replies.sort((a, b) => new Date(a.created_at) - new Date(b.created_at)).map(forumReply) } : {}),
  };
}

function forumReply(reply) {
  return {
    ...reply,
    author: author(reply.user_id, reply.guest_name),
  };
}

function findForumTopic(id) {
  const topic = state.forum.topics.find((item) => item.id === Number(id) || item.slug === String(id));
  if (!topic || topic.status === "deleted") fail(404, "主题不存在");
  return topic;
}

// ---------- 脏话过滤：命中就转待审，不直接公开 ----------
const PROFANITY_WORDS = [
  "操你妈", "草你妈", "草泥马", "曹尼玛", "操尼玛", "日你妈", "干你娘", "你妈死", "死你妈",
  "妈的逼", "你妈逼", "你妈的", "我妈死", "全家死", "灵车", "坟头", "骨灰",
  "傻逼", "煞笔", "沙比", "傻b", "贱人", "贱货", "婊子", "狗娘", "野爹", "狗日",
  "滚你妈", "去你妈", "你妈", "他妈", "妈的", "操蛋", "傻缺", "脑残",
  "fuck", "shit", "bitch", "asshole", "motherfuck", "nmsl", "cnm", "nmb", "tmd", "rnm",
];

function normalizeForFilter(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[0]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/[3]/g, "e")
    .replace(/[4@]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/\s+/g, "")
    .replace(/[.,!?~:;'"`，。！？、；：""''（）()【】\[\]…—\-*_~]/g, "");
}

function profanityHits(text) {
  const normalized = normalizeForFilter(text);
  if (!normalized) return [];
  return PROFANITY_WORDS.filter((word) => normalized.includes(word));
}

function tree(items, parentKey) {
  const visible = items.filter((item) => item.status === "approved");
  // 公开接口不返回访客 IP（后台 /api/admin/messages 仍可查看）
  const byId = new Map(visible.map(({ ip, ...item }) => [item.id, { ...item, author: author(item.user_id, item.guest_name), replies: [] }]));
  const roots = [];
  for (const item of visible) {
    const row = byId.get(item.id);
    if (item.parent_id && byId.has(item.parent_id)) byId.get(item.parent_id).replies.push(row);
    else roots.push(row);
  }
  const sort = (rows, direction) => {
    rows.sort((a, b) => direction * (new Date(a.created_at) - new Date(b.created_at)));
    rows.forEach((row) => sort(row.replies, 1));
  };
  sort(roots, -1);
  return roots;
}

function postOut(post, includeContent = false) {
  const output = { ...post };
  if (!includeContent) delete output.content;
  return output;
}

function categories() {
  const names = new Map([
    ["站点", ["site", "关于小站建设、内容整理与交互体验的记录"]],
    ["技术", ["tech", "代码、部署、性能和工程实践"]],
    ["随笔", ["notes", "生活观察、阅读感受和阶段性想法"]],
    ["实验", ["lab", "数据、模型与自动化方向的实验记录"]],
    ["生活", ["life", "日常生活记录"]],
  ]);
  for (const post of state.posts) {
    if (!names.has(post.category)) names.set(post.category, [post.category.toLowerCase(), ""]);
  }
  return [...names.entries()].map(([name, [slug, description]], index) => ({
    id: index + 1,
    name,
    slug,
    description,
    sort: index + 1,
    post_count: state.posts.filter((post) => post.status === "published" && post.category === name).length,
  }));
}

function findPost(idOrSlug) {
  const numeric = Number(idOrSlug);
  return Number.isInteger(numeric) && String(numeric) === String(idOrSlug)
    ? state.posts.find((post) => post.id === numeric)
    : state.posts.find((post) => post.slug === idOrSlug);
}

function autoStats() {
  const setting = state.autoOrder.setting;
  const orders = state.autoOrder.orders;
  const closed = orders.filter((order) => String(order.status).toUpperCase() === "CLOSED");
  const wins = closed.filter((order) => Number(order.pnl || 0) > 0).length;
  const losses = closed.filter((order) => Number(order.pnl || 0) < 0).length;
  const totalPnl = closed.reduce((sum, order) => sum + Number(order.pnl || 0), 0);
  const capital = Number(setting.capital || 0);
  return {
    enabled: Boolean(setting.enabled),
    mode: setting.mode,
    capital,
    equity: capital + totalPnl,
    open_count: orders.filter((order) => String(order.status).toUpperCase() === "OPEN").length,
    total_trades: orders.length,
    closed_trades: closed.length,
    wins,
    losses,
    win_rate: closed.length ? wins / closed.length : 0,
    total_pnl: Number(totalPnl.toFixed(8)),
    total_pnl_pct: capital ? Number((totalPnl / capital).toFixed(8)) : 0,
  };
}

function consensus() {
  const result = [];
  for (const symbol of ["BTCUSDT", "ETHUSDT"]) {
    for (const interval of ["3m", "5m", "10m"]) {
      result.push({
        symbol,
        interval,
        signal_price: null,
        consensus_direction: null,
        confidence: null,
        prob_up: null,
        prob_down: null,
        models: 0,
        status: "none",
        fade: null,
        follow: null,
        actual_bet: null,
        actual_strategy: null,
        engine_open: false,
        engine_note: "本地恢复模式未连接行情引擎",
        scorer_grade: null,
      });
    }
  }
  return result;
}

function clientIp(req) {
  // 链路：nginx（X-Real-IP = $remote_addr，客户端无法伪造）→ Next 重写代理 → 本服务（只监听 127.0.0.1）。
  // X-Forwarded-For 的第一个值可被客户端伪造，所以只作兜底，并取最后一个（离 nginx 最近的）。
  const real = String(req.headers["x-real-ip"] || "").trim();
  if (real) return real;
  const hops = String(req.headers["x-forwarded-for"] || "").split(",").map(v => v.trim()).filter(Boolean);
  return hops[hops.length - 1] || req.socket.remoteAddress || "unknown";
}

function hashClient(value) {
  return crypto.createHash("sha256").update(`${TOKEN_SECRET}:client:${String(value || "")}`).digest("hex").slice(0, 32);
}

function consumeRateLimit(buckets, key, limit, windowMs) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) bucket = { count: 0, resetAt: now + windowMs };
  bucket.count += 1;
  buckets.set(key, bucket);
  if (buckets.size > 10_000) {
    for (const [bucketKey, value] of buckets) if (value.resetAt <= now) buckets.delete(bucketKey);
  }
  return bucket.count > limit ? Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) : 0;
}

function enforceOwnerLoginLimit(req) {
  const key = hashClient(clientIp(req));
  const retryAfter = consumeRateLimit(ownerLoginBuckets, key, OWNER_LOGIN_MAX, OWNER_LOGIN_WINDOW_MS);
  if (retryAfter) fail(429, `登录尝试过多，请在 ${retryAfter} 秒后重试`);
  return key;
}

function clearOwnerLoginLimit(key) {
  if (key) ownerLoginBuckets.delete(key);
}

function enforceAiLimit(req) {
  const retryAfter = consumeRateLimit(aiRateBuckets, hashClient(clientIp(req)), AI_RATE_LIMIT_MAX, AI_RATE_LIMIT_WINDOW_MS);
  const today = nowIso().slice(0, 10);
  const ai = state.analytics.ai;
  if (!ai.daily || ai.daily.date !== today) ai.daily = { date: today, requests: 0 };
  if (retryAfter || Number(ai.daily.requests || 0) >= AI_DAILY_LIMIT) {
    ai.rate_limited = Number(ai.rate_limited || 0) + 1;
    persistSoon(1_000);
    if (retryAfter) fail(429, `请求太频繁，请在 ${retryAfter} 秒后重试`);
    fail(429, "今日 AI 使用额度已用完，请明天再试");
  }
  ai.daily.requests = Number(ai.daily.requests || 0) + 1;
  ai.requests = Number(ai.requests || 0) + 1;
}

function cleanPath(value) {
  const text = String(value || "/").trim();
  if (!text.startsWith("/")) return "/";
  return text.slice(0, 256);
}

function cleanDevice(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return {
    device_memory_gb: Math.max(0, Math.min(128, Number(value.device_memory_gb || 0))),
    language: String(value.language || "").slice(0, 24),
    platform: String(value.platform || "").slice(0, 48),
    screen_width: Math.max(0, Math.min(16_000, Number(value.screen_width || 0))),
    screen_height: Math.max(0, Math.min(16_000, Number(value.screen_height || 0))),
    viewport_width: Math.max(0, Math.min(16_000, Number(value.viewport_width || 0))),
    viewport_height: Math.max(0, Math.min(16_000, Number(value.viewport_height || 0))),
    pixel_ratio: Math.max(0, Math.min(8, Number(value.pixel_ratio || 0))),
    timezone: String(value.timezone || "").slice(0, 64),
    touch_points: Math.max(0, Math.min(32, Number(value.touch_points || 0))),
  };
}

function pruneOnlineSessions() {
  const sessions = state.analytics.sessions || {};
  const cutoff = Date.now() - ONLINE_TTL_MS;
  for (const [id, session] of Object.entries(sessions)) {
    if (!session || new Date(session.last_seen_at || 0).getTime() < cutoff) delete sessions[id];
  }
  return Object.keys(sessions).length;
}

function analyticsSnapshot() {
  const online = pruneOnlineSessions();
  const ai = state.analytics.ai || {};
  return {
    online,
    online_ttl_seconds: Math.round(ONLINE_TTL_MS / 1000),
    total_visits: Number(state.visitors.total || 0),
    page_views: Number(state.analytics.page_views || 0),
    unique_sessions: Number(state.analytics.unique_sessions || 0),
    path_counts: { ...(state.analytics.path_counts || {}) },
    last_seen_at: state.analytics.last_seen_at || null,
    ai: {
      requests: Number(ai.requests || 0),
      success: Number(ai.success || 0),
      errors: Number(ai.errors || 0),
      vision: Number(ai.vision || 0),
      chat: Number(ai.chat || 0),
      tokens: Number(ai.tokens || 0),
      rate_limited: Number(ai.rate_limited || 0),
      daily_requests: ai.daily?.date === nowIso().slice(0, 10) ? Number(ai.daily.requests || 0) : 0,
      daily_limit: AI_DAILY_LIMIT,
      rate_limit_max: AI_RATE_LIMIT_MAX,
      rate_limit_window_seconds: Math.round(AI_RATE_LIMIT_WINDOW_MS / 1000),
      last_used_at: ai.last_used_at || null,
      conversations: state.aiConversations.length,
    },
    generated_at: nowIso(),
  };
}

// ---- r65: per-day analytics (Beijing date). Unique-session keys are only kept for today. ----
const bjDay = (value = Date.now()) => new Date(new Date(value).getTime() + 8 * 3600_000).toISOString().slice(0, 10);
const bjHour = (value = Date.now()) => new Date(new Date(value).getTime() + 8 * 3600_000).getUTCHours();
function bumpCount(map, key, by = 1) { if (!key) return; map[key] = Number(map[key] || 0) + by; }
function emptyDay() { return { pv: 0, uv: 0, new_sessions: 0, keys: {}, paths: {}, os: {}, browser: {}, device: {}, referrers: {}, hours: Array(24).fill(0) }; }
function referrerHost(raw) {
  try { const host = new URL(String(raw || "")).hostname.replace(/^www\./, ""); return host && !/duyuuu\.com$/i.test(host) ? host.slice(0, 80) : ""; } catch { return ""; }
}
function pruneDaily() {
  const daily = state.analytics.daily || {};
  const today = bjDay();
  const days = Object.keys(daily).sort();
  for (const day of days.slice(0, Math.max(0, days.length - 90))) delete daily[day];
  for (const day of Object.keys(daily)) if (day !== today && daily[day].keys) delete daily[day].keys;
}
function recordDaily({ key, path, ua, device, referrer, isNew, at }) {
  state.analytics.daily ||= {};
  const day = bjDay(at);
  const d = state.analytics.daily[day] ||= emptyDay();
  d.keys ||= {};
  d.pv += 1;
  bumpCount(d.paths, path);
  d.hours[bjHour(at)] = Number(d.hours[bjHour(at)] || 0) + 1;
  if (isNew) d.new_sessions = Number(d.new_sessions || 0) + 1;
  if (!d.keys[key]) {
    d.keys[key] = 1;
    d.uv += 1;
    const label = publicDeviceLabel({ user_agent: ua, device });
    bumpCount(d.os, label.os || "其他");
    bumpCount(d.browser, label.browser || "其他");
    bumpCount(d.device, label.device || "desktop");
    const host = referrerHost(referrer);
    bumpCount(d.referrers, host || "直接访问");
  }
  if (Object.keys(d.paths).length > 120) d.paths = Object.fromEntries(Object.entries(d.paths).sort((a, b) => b[1] - a[1]).slice(0, 80));
  if (!state.analytics._dailyPrunedAt || state.analytics._dailyPrunedAt !== day) { pruneDaily(); state.analytics._dailyPrunedAt = day; }
}
// One-time backfill of past days from the rolling event log (no device data there).
function backfillDaily() {
  state.analytics.daily ||= {};
  if (state.analytics._dailyBackfilled) return;
  for (const event of state.analytics.events || []) {
    if (event.type !== "page_view" || !Number.isFinite(Date.parse(event.at))) continue;
    const day = bjDay(event.at);
    const d = state.analytics.daily[day] ||= emptyDay();
    d.keys ||= {};
    d.pv += 1; bumpCount(d.paths, event.path);
    d.hours[bjHour(event.at)] = Number(d.hours[bjHour(event.at)] || 0) + 1;
    if (event.session && !d.keys[event.session]) { d.keys[event.session] = 1; d.uv += 1; }
    d.backfilled = true;
  }
  state.analytics._dailyBackfilled = true;
}
function topEntries(map, limit = 10) { return Object.entries(map || {}).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name, count]) => ({ name, count })); }
function mergeCounts(days, field) { const out = {}; for (const d of days) for (const [k, v] of Object.entries(d[field] || {})) bumpCount(out, k, Number(v) || 0); return out; }
function analyticsDetail() {
  backfillDaily();
  const daily = state.analytics.daily || {};
  const series = [];
  for (let i = 29; i >= 0; i--) {
    const day = bjDay(Date.now() - i * 86400000);
    const d = daily[day] || {};
    series.push({ day, pv: Number(d.pv || 0), uv: Number(d.uv || 0), new_sessions: Number(d.new_sessions || 0) });
  }
  const today = daily[bjDay()] || emptyDay();
  const last7 = series.slice(-7).map(x => daily[x.day]).filter(Boolean);
  const last30 = series.map(x => daily[x.day]).filter(Boolean);
  const sum = (arr, f) => arr.reduce((t, x) => t + Number(x[f] || 0), 0);
  const ai = state.analytics.ai || {};
  const convByDay = {};
  for (const c of state.aiConversations || []) if (c.created_at) bumpCount(convByDay, bjDay(c.created_at));
  const recent = (state.analytics.events || []).slice(-40).reverse().map(event => {
    const session = state.analytics.sessions?.[event.session] || {};
    return { at: event.at, path: event.path, page: publicPageLabel(event.path), session: String(event.session || "").slice(0, 8), ...publicDeviceLabel(session) };
  });
  const posts = state.posts || [];
  return {
    generated_at: nowIso(),
    online: pruneOnlineSessions(),
    totals: {
      page_views: Number(state.analytics.page_views || 0), unique_sessions: Number(state.analytics.unique_sessions || 0), visits: Number(state.visitors?.total || 0),
      pv_today: Number(today.pv || 0), uv_today: Number(today.uv || 0),
      pv_7d: sum(series.slice(-7), "pv"), uv_7d: sum(series.slice(-7), "uv"), pv_30d: sum(series, "pv"), uv_30d: sum(series, "uv"),
      pv_yesterday: series[series.length - 2]?.pv || 0, uv_yesterday: series[series.length - 2]?.uv || 0,
    },
    series,
    hours_today: today.hours || Array(24).fill(0),
    hours_7d: Array.from({ length: 24 }, (_, h) => last7.reduce((t, d) => t + Number(d.hours?.[h] || 0), 0)),
    top_pages_today: topEntries(today.paths, 10),
    top_pages_30d: topEntries(mergeCounts(last30, "paths"), 15),
    top_pages_all: topEntries(state.analytics.path_counts, 15),
    devices: topEntries(mergeCounts(last30, "device"), 5),
    os: topEntries(mergeCounts(last30, "os"), 8),
    browsers: topEntries(mergeCounts(last30, "browser"), 8),
    referrers: topEntries(mergeCounts(last30, "referrers"), 10),
    ai: {
      requests: Number(ai.requests || 0), success: Number(ai.success || 0), errors: Number(ai.errors || 0), chat: Number(ai.chat || 0), vision: Number(ai.vision || 0), image: Number(ai.image || 0), video: Number(ai.video || 0),
      tokens: Number(ai.tokens || 0), rate_limited: Number(ai.rate_limited || 0), today: ai.daily?.date === nowIso().slice(0, 10) ? Number(ai.daily.requests || 0) : 0,
      daily_limit: AI_DAILY_LIMIT, conversations: (state.aiConversations || []).length, last_used_at: ai.last_used_at || null,
      by_day: series.map(x => ({ day: x.day, count: Number(convByDay[x.day] || 0) })),
    },
    content: {
      posts: posts.length, posts_published: posts.filter(x => x.status === "published").length,
      chatters: (state.chatters || []).length, comments: (state.comments || []).length, messages: (state.messages || []).length,
      photos: (state.photos || []).length, albums: (state.albums || []).length, bookmarks: (state.bookmarks || []).length,
      users: (state.users || []).length, forum_topics: (state.forum?.topics || []).length, forum_replies: (state.forum?.replies || []).length,
    },
    recent,
  };
}

// ---- r100: visit log. One compact row per session per Beijing day, for the owner dashboard.
// No IP, no geolocation, no raw user agent is stored. Fields:
// k session-key prefix, d day, f first seen, l last seen, e entry path, x last path, n pages,
// b browser, o os, t device type, bot, s screen, vw viewport width, r dpr, g language, z timezone, ref referrer host.
const VISIT_LOG_MAX = 2400;
const BOT_UA = /HeadlessChrome|Headless|bot\b|bot\/|spider|crawl|slurp|Lighthouse|PTST|python|curl\/|wget|node-fetch|undici|axios|Go-http|okhttp|Java\/|libwww|HttpClient|Puppeteer|Playwright|PhantomJS|facebookexternalhit|Bytespider|YisouSpider|Baiduspider|Sogou|Googlebot|bingbot|Applebot|Yandex/i;
let visitLogIndex = null;
function visitLog() {
  if (!Array.isArray(state.analytics.visit_log)) { state.analytics.visit_log = []; visitLogIndex = null; }
  return state.analytics.visit_log;
}
function rebuildVisitIndex() {
  visitLogIndex = new Map();
  for (const v of visitLog()) if (v && v.k && v.d) visitLogIndex.set(`${v.k}|${v.d}`, v);
  return visitLogIndex;
}
function backfillVisitLog() {
  if (state.analytics._visitLogBackfilled) return;
  const log = visitLog();
  const index = visitLogIndex || rebuildVisitIndex();
  for (const event of state.analytics.events || []) {
    if (!event || event.type !== "page_view" || !event.session || !Number.isFinite(Date.parse(event.at))) continue;
    const k = String(event.session).slice(0, 16), d = bjDay(event.at), id = `${k}|${d}`;
    const p = cleanPath(event.path);
    let v = index.get(id);
    if (!v) { v = { k, d, f: event.at, l: event.at, e: p, x: p, n: 1, old: 1 }; log.push(v); index.set(id, v); continue; }
    v.l = event.at;
    if (v.x !== p) { v.n = Number(v.n || 0) + 1; v.x = p; }
  }
  log.sort((a, b) => String(a.f).localeCompare(String(b.f)));
  if (log.length > VISIT_LOG_MAX) log.splice(0, log.length - VISIT_LOG_MAX);
  rebuildVisitIndex();
  state.analytics._visitLogBackfilled = true;
}
function recordVisit(key, session, path, pageChange, referrer, at) {
  backfillVisitLog();
  const log = visitLog();
  const index = visitLogIndex || rebuildVisitIndex();
  const k = String(key || "").slice(0, 16);
  if (!k) return;
  const d = bjDay(at), id = `${k}|${d}`;
  let v = index.get(id);
  if (!v) {
    v = { k, d, f: at, l: at, e: path, x: path, n: 1 };
    log.push(v); index.set(id, v);
    if (log.length > VISIT_LOG_MAX + 100) { log.splice(0, log.length - VISIT_LOG_MAX); rebuildVisitIndex(); }
  } else {
    v.l = at;
    if (pageChange && v.x !== path) { v.n = Number(v.n || 0) + 1; v.x = path; }
  }
  const ua = String(session?.user_agent || "");
  if (ua && !v.b) {
    const label = publicDeviceLabel(session || {});
    v.b = label.browser || "其他"; v.o = label.os || "其他"; v.t = label.device || "desktop";
    v.bot = BOT_UA.test(ua) ? 1 : 0;
  }
  const dev = session?.device || {};
  if (!v.s && Number(dev.screen_width) > 0) {
    v.s = `${Number(dev.screen_width)}×${Number(dev.screen_height || 0)}`;
    v.vw = Number(dev.viewport_width || 0); v.r = Number(dev.pixel_ratio || 0);
    v.g = String(dev.language || "").slice(0, 24); v.z = String(dev.timezone || "").slice(0, 64);
    if (ua) v.t = publicDeviceLabel(session || {}).device || v.t;
  }
  if (v.ref === undefined && typeof referrer === "string") v.ref = referrerHost(referrer);
}
function screenBucket(v) {
  const w = Number(String(v.s || "").split("×")[0]) || Number(v.vw || 0);
  if (!w) return "";
  if (w <= 430) return "手机竖屏（≤430）";
  if (w <= 834) return "大屏手机 / 平板（431–834）";
  if (w <= 1440) return "笔记本（835–1440）";
  if (w <= 1920) return "显示器（1441–1920）";
  return "大屏（>1920）";
}
function analyticsVisitors() {
  backfillVisitLog();
  const now = Date.now();
  const online = pruneOnlineSessions();
  const sessions = state.analytics.sessions || {};
  const onlineNow = Object.entries(sessions)
    .sort((a, b) => String(b[1]?.last_seen_at || "").localeCompare(String(a[1]?.last_seen_at || "")))
    .slice(0, 30)
    .map(([id, s]) => {
      const dev = s?.device || {};
      return {
        id: id.slice(0, 8), path: s?.path || "/", since: s?.first_seen_at || null, last_seen_at: s?.last_seen_at || null,
        ...publicDeviceLabel(s || {}),
        screen: Number(dev.screen_width) > 0 ? `${dev.screen_width}×${dev.screen_height}` : "",
        language: dev.language || "", timezone: dev.timezone || "", bot: BOT_UA.test(String(s?.user_agent || "")),
      };
    });
  const windowDays = 30;
  const firstDay = bjDay(now - (windowDays - 1) * 86400000);
  const log = visitLog();
  const inWindow = log.filter(v => v && v.d >= firstDay);
  const human = inWindow.filter(v => !v.bot);
  const labelled = human.filter(v => v.b);
  const withScreen = human.filter(v => v.s);
  const tally = (rows, pick) => { const out = {}; for (const v of rows) { const key = pick(v); if (key) bumpCount(out, key); } return out; };
  const durationOf = v => { const t = (Date.parse(v.l) - Date.parse(v.f)) / 1000; return Number.isFinite(t) && t > 0 ? t : 0; };
  const durations = human.map(durationOf).sort((a, b) => a - b);
  const totalPages = human.reduce((t, v) => t + Math.max(1, Number(v.n || 1)), 0);
  const single = human.filter(v => Number(v.n || 1) <= 1).length;
  const buckets = [["不到 10 秒", 10], ["10–30 秒", 30], ["30 秒–1 分", 60], ["1–3 分", 180], ["3–10 分", 600], ["10 分以上", Infinity]];
  const durationBuckets = buckets.map(([name]) => ({ name, count: 0 }));
  for (const t of durations) { const i = buckets.findIndex(([, max]) => t < max); durationBuckets[i < 0 ? buckets.length - 1 : i].count += 1; }

  const dailyVisits = [];
  const byDay = {};
  for (const v of inWindow) { const row = byDay[v.d] ||= { visits: 0, bots: 0, dur: 0 }; if (v.bot) row.bots += 1; else { row.visits += 1; row.dur += durationOf(v); } }
  for (let i = windowDays - 1; i >= 0; i--) {
    const day = bjDay(now - i * 86400000); const row = byDay[day] || { visits: 0, bots: 0, dur: 0 };
    dailyVisits.push({ day, visits: row.visits, bots: row.bots, avg_duration_s: row.visits ? Math.round(row.dur / row.visits) : 0 });
  }

  // page-to-page moves from the rolling event log (consecutive views of one session)
  const lastPath = new Map(); const moves = {};
  for (const event of state.analytics.events || []) {
    if (!event || event.type !== "page_view" || !event.session) continue;
    const prev = lastPath.get(event.session);
    if (prev && prev !== event.path) bumpCount(moves, `${prev} → ${event.path}`);
    lastPath.set(event.session, event.path);
  }

  // weekday x hour heat map from the per-day hour counts (last 28 Beijing days, Monday first)
  const heatmap = Array.from({ length: 7 }, () => Array(24).fill(0));
  const weekday = Array(7).fill(0);
  const daily = state.analytics.daily || {};
  for (let i = 27; i >= 0; i--) {
    const day = bjDay(now - i * 86400000); const d = daily[day]; if (!d) continue;
    const w = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
    weekday[w] += Number(d.pv || 0);
    for (let h = 0; h < 24; h++) heatmap[w][h] += Number(d.hours?.[h] || 0);
  }

  const recent = log.slice(-40).reverse().map(v => ({
    id: String(v.k || "").slice(0, 8), day: v.d, first_at: v.f, last_at: v.l, duration_s: Math.round(durationOf(v)),
    pages: Math.max(1, Number(v.n || 1)), entry: v.e || "/", exit: v.x || v.e || "/",
    browser: v.b || "", os: v.o || "", device: v.t || "", screen: v.s || "", viewport: Number(v.vw || 0), dpr: Number(v.r || 0),
    language: v.g || "", timezone: v.z || "", referrer: v.ref === undefined ? null : (v.ref || "直接访问"), bot: Boolean(v.bot), partial: !v.b,
  }));

  return {
    generated_at: nowIso(),
    online,
    online_ttl_seconds: Math.round(ONLINE_TTL_MS / 1000),
    online_now: onlineNow,
    window_days: windowDays,
    log_since: log[0]?.f || null,
    detail_since: (log.find(v => v && v.b) || {}).f || null,
    summary: {
      visits: human.length,
      bots: inWindow.length - human.length,
      labelled: labelled.length,
      avg_pages: human.length ? Number((totalPages / human.length).toFixed(2)) : 0,
      bounce_rate: human.length ? Number((single / human.length).toFixed(3)) : 0,
      avg_duration_s: durations.length ? Math.round(durations.reduce((t, x) => t + x, 0) / durations.length) : 0,
      median_duration_s: durations.length ? Math.round(durations[Math.floor(durations.length / 2)]) : 0,
      multi_page: human.length - single,
    },
    daily: dailyVisits,
    durations: durationBuckets,
    entry_pages: topEntries(tally(human, v => v.e), 10),
    exit_pages: topEntries(tally(human, v => v.x || v.e), 10),
    transitions: topEntries(moves, 10),
    browsers: topEntries(tally(labelled, v => v.b), 8),
    os: topEntries(tally(labelled, v => v.o), 8),
    devices: topEntries(tally(labelled, v => v.t), 3),
    screens: topEntries(tally(withScreen, screenBucket), 6),
    resolutions: topEntries(tally(withScreen, v => v.s), 8),
    dpr: topEntries(tally(withScreen, v => (v.r ? `${Number(v.r).toFixed(v.r % 1 ? 2 : 0)}x` : "")), 5),
    languages: topEntries(tally(withScreen, v => v.g), 8),
    timezones: topEntries(tally(withScreen, v => v.z), 8),
    referrers: topEntries(tally(human.filter(v => v.ref !== undefined), v => v.ref || "直接访问"), 8),
    heatmap,
    weekday,
    recent,
  };
}

function trackHeartbeat(req, body) {
  const supplied = String(body.session_id || req.headers["x-session-id"] || "").trim().slice(0, 128);
  const sessionId = supplied || crypto.randomUUID();
  const key = hashClient(sessionId);
  const previous = state.analytics.sessions[key];
  const currentPath = cleanPath(body.path || req.headers["x-path"] || "/");
  const timestamp = nowIso();
  const changedPath = !previous || previous.path !== currentPath;
  const staleView = previous && Date.now() - new Date(previous.last_view_at || 0).getTime() > 60_000;
  state.analytics.sessions[key] = {
    ...(previous || {}),
    path: currentPath,
    last_seen_at: timestamp,
    last_view_at: changedPath || staleView ? timestamp : (previous.last_view_at || timestamp),
    first_seen_at: previous?.first_seen_at || timestamp,
    user_agent: String(req.headers["user-agent"] || "").slice(0, 240),
    device: body.device ? cleanDevice(body.device) : (previous?.device || {}),
  };
  if (!previous) state.analytics.unique_sessions = Number(state.analytics.unique_sessions || 0) + 1;
  if (changedPath || staleView) {
    state.analytics.page_views = Number(state.analytics.page_views || 0) + 1;
    state.analytics.path_counts[currentPath] = Number(state.analytics.path_counts[currentPath] || 0) + 1;
    state.analytics.events.push({ type: "page_view", path: currentPath, session: key, at: timestamp });
    state.analytics.events = state.analytics.events.slice(-500);
    try { backfillDaily(); recordDaily({ key, path: currentPath, ua: String(req.headers["user-agent"] || ""), device: body.device, referrer: body.referrer, isNew: !previous, at: timestamp }); } catch (error) { console.error("daily analytics", error); }
  }
  try { recordVisit(key, state.analytics.sessions[key], currentPath, changedPath, body.referrer, timestamp); } catch (error) { console.error("visit log", error); }
  state.analytics.last_seen_at = timestamp;
  return { session_id: sessionId, online: pruneOnlineSessions(), path: currentPath };
}

function publicPageLabel(path) {
  const p = String(path || "/");
  if (p.startsWith("/admin") || p.startsWith("/auth")) return "小站";
  if (p === "/") return "首页";
  const map = [["/posts/","一篇文章"],["/posts","文章列表"],["/moments","近况"],["/photowall","照片墙"],["/music","音乐"],["/about","关于"],["/codex","Codex"],["/forum","论坛"],["/messages","留言簿"],["/projects","开源精选"],["/bookmark","收藏夹"],["/friends","友链"],["/timeline","时间线"],["/market","小铺"]];
  for (const [prefix,label] of map) if (p === prefix || p.startsWith(prefix)) return label;
  return "小站";
}

function publicDeviceLabel(session) {
  const ua = String(session.user_agent || "");
  const width = Number(session.device?.viewport_width || session.device?.screen_width || 0);
  let os = "";
  if (/iPhone/i.test(ua)) os = "iPhone"; else if (/iPad/i.test(ua)) os = "iPad"; else if (/Android/i.test(ua)) os = "Android";
  else if (/HarmonyOS|OpenHarmony/i.test(ua)) os = "鸿蒙"; else if (/Mac OS X|Macintosh/i.test(ua)) os = "Mac"; else if (/Windows/i.test(ua)) os = "Windows"; else if (/Linux/i.test(ua)) os = "Linux";
  let browser = "";
  if (/MicroMessenger/i.test(ua)) browser = "微信"; else if (/QQ\//i.test(ua)) browser = "QQ"; else if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua)) browser = "Chrome"; else if (/Firefox\//i.test(ua)) browser = "Firefox"; else if (/Safari\//i.test(ua)) browser = "Safari";
  const kind = /iPad|Tablet/i.test(ua) ? "tablet" : /Mobi|iPhone|Android/i.test(ua) || (width && width < 768) ? "mobile" : "desktop";
  return { device: kind, os, browser };
}

function publicRecentVisitors() {
  const events = state.analytics?.events || [];
  const cutoff = Date.now() - 7 * 86400000;
  const dateKey = value => new Date(value).toLocaleDateString("en-CA", {timeZone:"Asia/Shanghai"});
  const today = dateKey(Date.now()), yesterday = dateKey(Date.now()-86400000);
  const names = ["阿禾","小岚","阿澈","小祈","阿树","南枝","小满","木木","小夏","阿宁","林间","小鹿"];
  const seen = new Set(), items = [];
  for (const event of [...events].reverse()) {
    if (event.type !== "page_view" || !event.session || !Number.isFinite(Date.parse(event.at)) || Date.parse(event.at)<cutoff) continue;
    const day = dateKey(event.at);
    const id = crypto.createHmac("sha256", TOKEN_SECRET).update(`public-visit:${day}:${event.session}`).digest("hex").slice(0,16);
    if (seen.has(id)) continue;
    seen.add(id);
    const seed = parseInt(id.slice(0,6),16);
    const session = state.analytics.sessions?.[event.session] || {};
    items.push({id,name:names[seed % names.length]+" · "+String(seed%100).padStart(2,"0"),avatar:seed%24,day:day===today?"今天":day===yesterday?"昨天":"最近一周",
      at:event.at, page:publicPageLabel(event.path), ...publicDeviceLabel(session)});
    if (items.length===6) break;
  }
  const todayCount = new Set(events.filter(e => e.type==="page_view" && e.session && Number.isFinite(Date.parse(e.at)) && dateKey(e.at)===today).map(e => e.session)).size;
  return {items, today:todayCount, anonymized:true, source:"browser-heartbeats"};
}

function aiMessageHistory(body) {
  const raw = Array.isArray(body.messages) ? body.messages : [];
  const recent = raw.slice(-12).reverse();
  const result = [];
  let total = 0;
  for (const item of recent) {
    const role = item?.role === "assistant" ? "assistant" : item?.role === "user" ? "user" : "";
    const content = truncate(item?.content ?? item?.text ?? "", 4_000).trim();
    if (!role || !content) continue;
    if (total + content.length > 20_000) break;
    total += content.length;
    result.push({ role, content });
  }
  return result.reverse();
}

function aiRuntimeConfig(providerId = "") {
  const config = state.aiConfig || {};
  const providers = aiProviders();
  const id = providerId || config.default_provider_id || providers[0]?.id || "default";
  const selected = providers.find(provider => provider.id === id);
  if (!selected) fail(404, "AI provider not found");
  const defaultEnv = id === (process.env.AI_PROVIDER_ID || "default");
  const prefix = id === "kiro" ? "KIRO" : id === "claude" ? "CLAUDE" : id === "grok" ? "GROK" : "";
  const env = (key) => prefix ? process.env[`${prefix}_${key}`] || "" : "";
  const envKey = defaultEnv ? process.env.AI_API_KEY || process.env.OPENAI_API_KEY || "" : env("API_KEY");
  const apiKey = envKey || decryptSecret(selected.api_key_ciphertext || (defaultEnv ? config.api_key_ciphertext : ""));
  const base = String((defaultEnv ? process.env.AI_BASE_URL : env("BASE_URL")) || selected.base_url || (defaultEnv ? config.base_url : "") || "").replace(/\/+$/, "");
  const model = String((defaultEnv ? process.env.AI_MODEL : env("MODEL")) || selected.model || (defaultEnv ? config.model : "") || "");
  return {
    ...selected, provider_id:id, api_key:apiKey,
    name:defaultEnv ? "ChatGPT" : selected.name,
    enabled:Boolean(apiKey && base && model && (selected.enabled || envKey)),
    base_url:base, model,
    vision_model:String((defaultEnv ? process.env.AI_VISION_MODEL : env("VISION_MODEL")) || selected.vision_model || ""),
    api_style:String((defaultEnv ? process.env.AI_API_STYLE : env("API_STYLE")) || selected.api_style || "chat-completions"),
  };
}

// Image generation has a dedicated server-side credential and endpoint.
// Never fall back to the chat credential when image configuration is incomplete.
function aiImageRuntimeConfig() {
  const apiKey = String(process.env.AI_IMAGE_API_KEY || "");
  const rawBase = String(process.env.AI_IMAGE_BASE_URL || "").trim();
  let baseUrl = "";
  try {
    const parsed = new URL(rawBase);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
      baseUrl = rawBase.replace(/\/+$/, "").replace(/\/(?:images\/generations)$/, "");
    }
  } catch {}
  return {
    provider_id: "image-dedicated",
    api_key: apiKey,
    enabled: Boolean(apiKey && baseUrl),
    base_url: baseUrl,
    model: String(process.env.AI_IMAGE_MODEL || ""),
  };
}

// Video generation has its own credential and base URL. It never falls back
// to the chat or image credentials, even when those channels are configured.
const AI_VIDEO_PROMPT_MAX = 4_000;
const AI_VIDEO_DURATION_DEFAULT = 5;
const AI_VIDEO_DURATION_MIN = 1;
const AI_VIDEO_DURATION_MAX = 60;
const AI_VIDEO_SIZE_DEFAULT = "1280x720";
const AI_VIDEO_SIZE_MIN = 256;
const AI_VIDEO_SIZE_MAX = 4096;
const AI_VIDEO_AREA_MAX = 8_388_608;
const AI_VIDEO_URL_MAX = 4_096;
const AI_VIDEO_JOBS_MAX = 200;
const AI_VIDEO_TIMEOUT_MS = Math.max(5_000, Number(process.env.AI_VIDEO_TIMEOUT_MS || 240_000));
const AI_VIDEO_POLL_MIN_INTERVAL_MS = Math.max(1_000, Number(process.env.AI_VIDEO_POLL_MIN_INTERVAL_MS || 3_000));
const aiVideoPollTimes = new Map();

function normalizeVideoStatus(value, hasOutput = false, hasError = false) {
  if (hasError) return "failed";
  if (hasOutput) return "completed";
  const status = String(value || "").trim().toLowerCase();
  if (["completed", "complete", "succeeded", "success", "done", "ready"].includes(status)) return "completed";
  if (["failed", "failure", "error", "cancelled", "canceled", "rejected", "expired"].includes(status)) return "failed";
  if (["running", "processing", "in_progress", "in-progress", "generating", "started"].includes(status)) return "running";
  return "queued";
}

function normalizeVideoProgress(value, status = "queued", fallback = 0) {
  const raw = Number(value);
  let progress = Number.isFinite(raw) ? raw : Number(fallback || 0);
  if (progress > 0 && progress < 1) progress *= 100;
  progress = Math.max(0, Math.min(100, Math.round(progress)));
  if (status === "completed") return 100;
  return progress;
}

function safeVideoUrl(value, allowData = false) {
  const text = String(value || "").trim();
  if (!text || text.length > AI_VIDEO_URL_MAX) return "";
  if (allowData && /^data:image\/(?:png|jpe?g|webp);base64,[a-z0-9+/=\s]+$/i.test(text)) return text;
  try {
    const parsed = new URL(text);
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return "";
    return text;
  } catch {
    return "";
  }
}

function videoErrorText(value, secret = "", prompt = "") {
  let text = typeof value === "object" && value ? (value.message || value.detail || value.error || "") : value;
  text = truncate(String(text || ""), 500);
  if (secret) text = scrubSecret(text, secret);
  if (prompt) text = scrubSecret(text, prompt);
  return truncate(text, 500);
}

function normalizeAiVideoJob(job = {}) {
  const status = normalizeVideoStatus(job.status, Boolean(job.output_url), Boolean(job.error));
  const duration = Number(job.duration);
  const safeDuration = Number.isInteger(duration) && duration >= AI_VIDEO_DURATION_MIN && duration <= AI_VIDEO_DURATION_MAX
    ? duration : AI_VIDEO_DURATION_DEFAULT;
  const size = String(job.size || AI_VIDEO_SIZE_DEFAULT).trim().toLowerCase();
  const id = String(job.id || "").trim().slice(0, 160);
  return {
    id,
    upstream_id: String(job.upstream_id || "").trim().slice(0, 256),
    model: String(job.model || "").trim().slice(0, 120),
    duration: safeDuration,
    size: /^\d{3,5}x\d{3,5}$/.test(size) ? size : AI_VIDEO_SIZE_DEFAULT,
    status,
    progress: normalizeVideoProgress(job.progress, status, 0),
    output_url: safeVideoUrl(job.output_url),
    error: videoErrorText(job.error),
    created_at: String(job.created_at || nowIso()),
    updated_at: String(job.updated_at || job.created_at || nowIso()),
    completed_at: job.completed_at ? String(job.completed_at) : null,
  };
}

function aiVideoRuntimeConfig() {
  const apiKey = String(process.env.AI_VIDEO_API_KEY || "").trim();
  const rawBase = String(process.env.AI_VIDEO_BASE_URL || "").trim();
  let baseUrl = "";
  let status = rawBase ? "invalid_base_url" : "missing_base_url";
  if (rawBase) {
    try {
      const parsed = new URL(rawBase);
      const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      const loopback = ["localhost", "127.0.0.1", "::1"].includes(hostname);
      const secureTransport = parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback);
      if (secureTransport && parsed.hostname && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
        baseUrl = rawBase.replace(/\/+$/, "").replace(/\/videos$/i, "");
        status = !apiKey ? "missing_key" : !String(process.env.AI_VIDEO_MODEL || "").trim() ? "missing_model" : "configured";
      }
    } catch {}
  }
  return {
    provider_id: "video-dedicated",
    api_key: apiKey,
    base_url: baseUrl,
    model: String(process.env.AI_VIDEO_MODEL || "").trim().slice(0, 120),
    configured: Boolean(apiKey && baseUrl && String(process.env.AI_VIDEO_MODEL || "").trim()),
    enabled: Boolean(apiKey && baseUrl && String(process.env.AI_VIDEO_MODEL || "").trim()),
    status,
  };
}

function videoPayloadCandidates(payload) {
  const candidates = [payload];
  if (payload?.data && !Array.isArray(payload.data)) candidates.push(payload.data);
  if (Array.isArray(payload?.data)) candidates.push(payload.data[0]);
  if (payload?.video && typeof payload.video === "object") candidates.push(payload.video);
  return candidates.filter((item) => item && typeof item === "object");
}

function videoPayloadValue(payload, keys) {
  for (const candidate of videoPayloadCandidates(payload)) {
    for (const key of keys) if (candidate[key] !== undefined && candidate[key] !== null) return candidate[key];
  }
  return undefined;
}

function videoOutputUrl(payload) {
  const visit = (value, depth = 0) => {
    if (depth > 3 || value === undefined || value === null) return "";
    if (typeof value === "string") return safeVideoUrl(value);
    if (Array.isArray(value)) {
      for (const item of value) { const found = visit(item, depth + 1); if (found) return found; }
      return "";
    }
    if (typeof value === "object") {
      for (const key of ["output_url", "url", "video_url", "content_url", "output"]) {
        const found = visit(value[key], depth + 1);
        if (found) return found;
      }
    }
    return "";
  };
  for (const value of [
    videoPayloadValue(payload, ["output_url", "video_url", "content_url"]),
    videoPayloadValue(payload, ["url"]),
    videoPayloadValue(payload, ["output"]),
  ]) {
    const found = visit(value);
    if (found) return found;
  }
  return "";
}

function videoPayloadError(payload) {
  const value = videoPayloadValue(payload, ["error", "detail", "message"]);
  if (value && typeof value === "object") return value.message || value.detail || value.error || "";
  return value || "";
}

function makeAiVideoJob(payload, defaults = {}) {
  const outputUrl = videoOutputUrl(payload);
  const error = videoPayloadError(payload);
  const upstreamId = String(videoPayloadValue(payload, ["id", "video_id", "task_id"]) || "").trim().slice(0, 256);
  const rawStatus = videoPayloadValue(payload, ["status", "state"]);
  const status = normalizeVideoStatus(rawStatus, Boolean(outputUrl), Boolean(error));
  const id = String(defaults.id || crypto.randomUUID());
  const progress = videoPayloadValue(payload, ["progress", "percent", "percentage"]);
  return normalizeAiVideoJob({
    id,
    upstream_id: upstreamId,
    model: videoPayloadValue(payload, ["model"]) || defaults.model,
    duration: videoPayloadValue(payload, ["duration", "seconds"]) || defaults.duration,
    size: videoPayloadValue(payload, ["size"]) || defaults.size,
    status,
    progress: normalizeVideoProgress(progress, status, defaults.progress || 0),
    output_url: outputUrl,
    error,
    created_at: defaults.created_at || nowIso(),
    updated_at: nowIso(),
    completed_at: status === "completed" || status === "failed" ? nowIso() : null,
  });
}

function publicAiVideoJob(job) {
  return {
    // Expose only our opaque local job ID; keep provider identifiers server-side.
    id: job.id,
    status: job.status,
    model: job.model,
    duration: job.duration,
    size: job.size,
    output_url: job.output_url || null,
    progress: Number(job.progress || 0),
    error: job.error || null,
    created_at: job.created_at,
    updated_at: job.updated_at,
    completed_at: job.completed_at || null,
  };
}

function saveAiVideoJob(job) {
  const normalized = normalizeAiVideoJob(job);
  const index = state.aiVideoJobs.findIndex((item) => item.id === normalized.id || (normalized.upstream_id && item.upstream_id === normalized.upstream_id));
  if (index >= 0) {
    normalized.created_at = state.aiVideoJobs[index].created_at || normalized.created_at;
    state.aiVideoJobs[index] = normalized;
  } else {
    state.aiVideoJobs.push(normalized);
  }
  if (state.aiVideoJobs.length > AI_VIDEO_JOBS_MAX) state.aiVideoJobs.splice(0, state.aiVideoJobs.length - AI_VIDEO_JOBS_MAX);
  return normalized;
}

function videoDurationInput(value) {
  if (value === undefined || value === null || String(value).trim() === "") return AI_VIDEO_DURATION_DEFAULT;
  const duration = Number(value);
  if (!Number.isInteger(duration) || duration < AI_VIDEO_DURATION_MIN || duration > AI_VIDEO_DURATION_MAX) {
    fail(422, "duration must be an integer between " + AI_VIDEO_DURATION_MIN + " and " + AI_VIDEO_DURATION_MAX);
  }
  return duration;
}

function videoSizeInput(value) {
  const size = String(value || AI_VIDEO_SIZE_DEFAULT).trim().toLowerCase();
  const match = /^(\d{3,5})x(\d{3,5})$/.exec(size);
  if (!match) fail(422, "size must use WIDTHxHEIGHT format");
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < AI_VIDEO_SIZE_MIN || width > AI_VIDEO_SIZE_MAX || height < AI_VIDEO_SIZE_MIN || height > AI_VIDEO_SIZE_MAX || width * height > AI_VIDEO_AREA_MAX) {
    fail(422, "size must be between " + AI_VIDEO_SIZE_MIN + "x" + AI_VIDEO_SIZE_MIN + " and " + AI_VIDEO_SIZE_MAX + "x" + AI_VIDEO_SIZE_MAX);
  }
  return width + "x" + height;
}

function videoImageInput(value) {
  if (value === undefined || value === null || String(value).trim() === "") return "";
  const imageUrl = safeVideoUrl(value, true);
  if (!imageUrl) fail(422, "image_url must be an HTTP(S) URL or image data URL");
  return imageUrl;
}

async function callVideo({ prompt, model, duration, size, image_url, req }) {
  const config = aiVideoRuntimeConfig();
  if (!config.enabled || !config.api_key) fail(503, "视频生成独立接口尚未配置完成，请联系站长。");
  const cleanPrompt = String(prompt || "").trim();
  if (!cleanPrompt) fail(422, "prompt is required");
  if (cleanPrompt.length > AI_VIDEO_PROMPT_MAX) fail(422, "prompt must be " + AI_VIDEO_PROMPT_MAX + " characters or fewer");
  const selectedModel = String(model || config.model || "").trim();
  if (!selectedModel) fail(422, "model is required");
  if (selectedModel.length > 120) fail(422, "model is too long");
  const selectedDuration = videoDurationInput(duration);
  const selectedSize = videoSizeInput(size);
  const selectedImage = videoImageInput(image_url);
  enforceAiLimit(req);

  const requestBody = { model: selectedModel, prompt: cleanPrompt, seconds: selectedDuration, size: selectedSize };
  if (selectedImage) requestBody.input_reference = selectedImage;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AI_VIDEO_TIMEOUT_MS);
  let response;
  let payload;
  try {
    response = await fetch(config.base_url + "/videos", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.api_key },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    payload = await response.json().catch(() => ({}));
  } catch (error) {
    const message = error?.name === "AbortError" ? "视频生成请求超时，请稍后查询任务。" : "视频服务暂时连不上，请稍后再试。";
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    persistSoon(1_000);
    fail(502, message);
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const message = videoErrorText(payload?.error?.message || payload?.error || payload?.detail || ("Video provider returned " + response.status), config.api_key, cleanPrompt);
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    persistSoon(1_000);
    fail(502, message || ("Video provider returned " + response.status));
  }

  const job = makeAiVideoJob(payload, { model: selectedModel, duration: selectedDuration, size: selectedSize });
  if (!job.upstream_id && !job.output_url) {
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    persistSoon(1_000);
    fail(502, "视频服务没有返回任务或视频地址");
  }
  const saved = saveAiVideoJob(job);
  state.analytics.ai.success = Number(state.analytics.ai.success || 0) + 1;
  state.analytics.ai.video = Number(state.analytics.ai.video || 0) + 1;
  state.analytics.ai.last_used_at = nowIso();
  await persist();
  return publicAiVideoJob(saved);
}

async function pollAiVideo(id) {
  const localId = String(id || "").trim().slice(0, 160);
  const existing = state.aiVideoJobs.find((item) => item.id === localId);
  if (!existing) fail(404, "视频任务不存在");
  if (existing.status === "completed" || existing.status === "failed") return publicAiVideoJob(existing);
  const now = Date.now();
  const lastPoll = aiVideoPollTimes.get(localId) || 0;
  if (now - lastPoll < AI_VIDEO_POLL_MIN_INTERVAL_MS) return publicAiVideoJob(existing);
  aiVideoPollTimes.set(localId, now);
  while (aiVideoPollTimes.size > AI_VIDEO_JOBS_MAX * 4) aiVideoPollTimes.delete(aiVideoPollTimes.keys().next().value);
  const config = aiVideoRuntimeConfig();
  if (!config.enabled || !config.api_key) fail(503, "视频生成独立接口尚未配置完成，请联系站长。");
  const upstreamId = existing.upstream_id || existing.id;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AI_VIDEO_TIMEOUT_MS);
  let response;
  let payload;
  try {
    response = await fetch(config.base_url + "/videos/" + encodeURIComponent(upstreamId), {
      method: "GET",
      headers: { Authorization: "Bearer " + config.api_key },
      signal: controller.signal,
    });
    payload = await response.json().catch(() => ({}));
  } catch (error) {
    const message = error?.name === "AbortError" ? "视频任务查询超时，请稍后重试。" : "视频服务暂时连不上，请稍后再试。";
    const failed = saveAiVideoJob({ ...existing, status: "failed", error: message, updated_at: nowIso(), completed_at: nowIso() });
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    await persist();
    return publicAiVideoJob(failed);
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const message = videoErrorText(payload?.error?.message || payload?.error || payload?.detail || ("Video provider returned " + response.status), config.api_key);
    const failed = saveAiVideoJob({ ...existing, status: "failed", error: message || ("Video provider returned " + response.status), updated_at: nowIso(), completed_at: nowIso() });
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    await persist();
    return publicAiVideoJob(failed);
  }
  const update = makeAiVideoJob(payload, {
    id: existing.id,
    model: existing.model,
    duration: existing.duration,
    size: existing.size,
    progress: existing.progress,
    created_at: existing.created_at,
  });
  const merged = normalizeAiVideoJob({
    ...existing,
    ...update,
    id: existing.id,
    upstream_id: update.upstream_id || existing.upstream_id,
    output_url: update.output_url || existing.output_url,
    error: update.error || "",
    created_at: existing.created_at,
    updated_at: nowIso(),
    completed_at: update.status === "completed" || update.status === "failed" ? (existing.completed_at || nowIso()) : null,
  });
  const saved = saveAiVideoJob(merged);
  await persist();
  return publicAiVideoJob(saved);
}

// Separate caches ensure unavailable image service never hides the chat models.
const modelInventoryCaches = new Map();
const modelInventoryPending = new Map();
async function discoverAiModels(config, kind) {
  const signature = crypto.createHash("sha256").update([config.provider_id, config.base_url, config.api_key, config.enabled, config.model].join("|")).digest("hex");
  const cached = modelInventoryCaches.get(kind);
  if (cached?.signature === signature && cached.expires > Date.now()) return cached.value;
  const pending = modelInventoryPending.get(kind);
  if (pending?.signature === signature) return pending.promise;
  const promise = (async () => {
    let value;
    try {
      if (!config.enabled) throw new Error("not configured");
      const root = config.base_url.replace(/\/(?:chat\/completions|responses|images\/generations)$/, "");
      const response = await fetch(root + "/models", {headers:{Authorization:"Bearer " + config.api_key},signal:AbortSignal.timeout(Math.max(3000, Number(process.env.AI_DISCOVER_TIMEOUT_MS || 20000)))});
      if (!response.ok) throw new Error("model discovery failed");
      const payload = await response.json();
      if (!Array.isArray(payload?.data)) throw new Error("invalid model inventory");
      const models = [...new Set(payload.data.map(item => item?.id).filter(id => typeof id === "string" && /^[a-zA-Z0-9_.:/-]{1,120}$/.test(id)))].slice(0,200);
      value = {models, source:"upstream", available:true};
    } catch {
      value = {models:config.enabled ? [...new Set((kind === "chat" ? [config.model,config.vision_model] : [config.model]).filter(Boolean))] : [],source:"configured",available:false};
    }
    modelInventoryCaches.set(kind, {signature,value,expires:Date.now() + (value.available ? 600000 : 20000)});
    return value;
  })();
  modelInventoryPending.set(kind, {signature,promise});
  try { return await promise; } finally { if (modelInventoryPending.get(kind)?.promise === promise) modelInventoryPending.delete(kind); }
}

async function aiModelInventory(providerId = "") {
  const imageConfig = aiImageRuntimeConfig();
  const [chat, image] = await Promise.all([discoverAiModels(aiRuntimeConfig(providerId), "chat"), discoverAiModels(imageConfig, "image")]);
  const imageModels = image.models.filter(id => /^(gpt-image-|dall-e-|flux|imagen|gemini.*image)/i.test(id) || id === imageConfig.model);
  if (imageConfig.model && imageModels.includes(imageConfig.model)) imageModels.sort((a,b) => a === imageConfig.model ? -1 : b === imageConfig.model ? 1 : 0);
  return {
    models:chat.models.filter(id => !/^(gpt-image-|dall-e-)/i.test(id)),
    image_models:imageModels,
    source:chat.source,
    available:chat.available,
    image_available:imageConfig.enabled && imageModels.length > 0,
    image_configured:imageConfig.enabled,
    image_source:image.source,
  };
}

function imageInputs(body) {
  const raw = [];
  if (Array.isArray(body.images)) raw.push(...body.images);
  for (const item of [body.image, body.image_url]) if (item) raw.push(item);
  const values = raw.map((item) => {
    if (typeof item === "object" && item?.url) return item.url;
    return String(item || "").trim();
  }).filter(Boolean).slice(0, 8);
  const result = [];
  let total = 0;
  for (const value of values) {
    const image = value.startsWith("data:image/") ? value : (/^https?:\/\//i.test(value) ? value : `data:${String(body.mime_type || "image/jpeg")};base64,${value}`);
    if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(image) && !/^https?:\/\//i.test(image)) fail(422, "image must be a data URL, HTTP URL, or base64 payload");
    total += image.length;
    if (image.length > 8 * 1024 * 1024 || total > 10 * 1024 * 1024) fail(413, "image payload is too large");
    result.push(image);
  }
  return result;
}

function textFromAiPayload(payload) {
  if (typeof payload?.output_text === "string") return payload.output_text;
  const message = payload?.choices?.[0]?.message?.content;
  if (typeof message === "string") return message;
  if (Array.isArray(message)) return message.map((item) => item?.text || item?.content || "").join("").trim();
  const output = payload?.output;
  if (Array.isArray(output)) return output.flatMap((item) => item?.content || []).map((item) => item?.text || "").join("").trim();
  return "";
}

function truncate(value, size) {
  const text = String(value || "");
  return text.length > size ? `${text.slice(0, size)}...` : text;
}

function scrubSecret(value, secret) {
  const text = String(value || "");
  return secret ? text.split(String(secret)).join("[redacted]") : text;
}

function appendAiConversation({ conversationId, kind, prompt, response, images, model, status, error, usage, req }) {
  const row = {
    id: crypto.randomUUID(),
    conversation_id: truncate(conversationId || crypto.randomUUID(), 128),
    kind,
    prompt: truncate(prompt, 4000),
    response: truncate(response, 8000),
    image_count: images.length,
    model,
    status,
    error: truncate(error, 500),
    usage: usage || null,
    client_hash: hashClient(clientIp(req)),
    created_at: nowIso(),
  };
  state.aiConversations.push(row);
  state.aiConversations = state.aiConversations.slice(-1000);
  return row;
}

async function callAi({ kind, prompt, images, history, model, system, conversationId, providerId, req }) {
  const config = aiRuntimeConfig(providerId);
  if (!config.enabled || !config.api_key) fail(503, "AI is not configured yet");
  if (!prompt && !images.length) fail(422, "prompt or image is required");
  enforceAiLimit(req);
  const selectedModel = String(model || (images.length ? config.vision_model : "") || config.model).slice(0, 120);
  const content = images.length
    ? [{ type: "text", text: prompt || "Describe this image." }, ...images.map((url) => ({ type: "image_url", image_url: { url } }))]
    : (prompt || "");
  const messages = [];
  if (system) messages.push({ role: "system", content: truncate(system, 4000) });
  messages.push(...history);
  messages.push({ role: "user", content });
  let endpoint;
  let requestBody;
  if (config.api_style === "responses") {
    endpoint = `${config.base_url}/responses`;
    const inputContent = images.length
      ? [{ type: "input_text", text: prompt || "Describe this image." }, ...images.map((url) => ({ type: "input_image", image_url: url }))]
      : [{ type: "input_text", text: prompt || "" }];
    const input = history.map((item) => ({ role: item.role, content: item.content }));
    input.push({ role: "user", content: inputContent });
    requestBody = { model: selectedModel, input, max_output_tokens: 2048 };
    if (system) requestBody.instructions = truncate(system, 4000);
  } else {
    endpoint = config.base_url.endsWith("/chat/completions") ? config.base_url : `${config.base_url}/chat/completions`;
    requestBody = { model: selectedModel, messages, temperature: 0.4, max_tokens: 4096 };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  let response;
  let payload;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.api_key}` },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    payload = await response.json().catch(() => ({}));
  } catch (error) {
    const message = error?.name === "AbortError" ? "AI request timed out" : "AI provider is unreachable";
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind, prompt, response: "", images, model: selectedModel, status: "error", error: message, req });
    await persist();
    fail(502, message);
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const message = truncate(scrubSecret(payload?.error?.message || payload?.detail || `AI provider returned ${response.status}`, config.api_key), 300);
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind, prompt, response: "", images, model: selectedModel, status: "error", error: message, req });
    await persist();
    fail(502, message);
  }
  const text = textFromAiPayload(payload);
  if (!text) {
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind, prompt, response: "", images, model: selectedModel, status: "error", error: "AI response did not contain text", req });
    await persist();
    fail(502, "AI response did not contain text");
  }
  const usage = payload.usage || null;
  state.analytics.ai.success = Number(state.analytics.ai.success || 0) + 1;
  state.analytics.ai[kind] = Number(state.analytics.ai[kind] || 0) + 1;
  state.analytics.ai.tokens = Number(state.analytics.ai.tokens || 0) + Number(usage?.total_tokens || usage?.output_tokens || 0);
  state.analytics.ai.last_used_at = nowIso();
  const conversation = appendAiConversation({ conversationId, kind, prompt, response: text, images, model: selectedModel, status: "ok", usage, req });
  await persist();
  return { id: conversation.id, conversation_id: conversation.conversation_id, text, model: selectedModel, provider_id: config.provider_id, usage, created_at: conversation.created_at };
}


// 生图动辄一分多钟，不能和对话共用 45 秒的超时
const AI_IMAGE_TIMEOUT_MS = Math.max(5_000, Number(process.env.AI_IMAGE_TIMEOUT_MS || 240_000));

// 生图结果落一份到本地：中转站给的链接会过期，国内也慢
const AI_IMAGE_ARCHIVE_DIR = String(process.env.AI_IMAGE_ARCHIVE_DIR || "/opt/duyuuu/ai-images");

async function mirrorAiImage({ url, b64 }) {
  try {
    let buf;
    if (b64) {
      buf = Buffer.from(b64, "base64");
    } else if (/^https?:\/\//i.test(url)) {
      const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (!response.ok) return "";
      const declared = Number(response.headers.get("content-length") || 0);
      if (declared > 12 * 1024 * 1024) return "";
      buf = Buffer.from(await response.arrayBuffer());
    } else {
      return "";
    }
    if (!buf || buf.length < 1024 || buf.length > 12 * 1024 * 1024) return "";
    const isPng = buf[0] === 0x89 && buf[1] === 0x50;
    const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
    const isWebp = buf.slice(8, 12).toString("ascii") === "WEBP";
    const ext = isPng ? "png" : isJpg ? "jpg" : isWebp ? "webp" : "";
    if (!ext) return "";
    const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 32);
    const name = hash + "." + ext;
    await mkdir(AI_IMAGE_ARCHIVE_DIR, { recursive: true });
    const target = path.join(AI_IMAGE_ARCHIVE_DIR, name);
    await writeFile(target, buf);
    await chmod(target, 0o644).catch(() => {});
    return "/ai-img/" + name;
  } catch {
    return "";
  }
}

const AI_IMAGE_SIZES = ["auto", "1024x1024", "1536x1024", "1024x1536"];

// Reference images may be data URLs or results already archived under /ai-img/.
async function imageReferenceFiles(raw) {
  const list = (Array.isArray(raw) ? raw : []).map(v => String(typeof v === "object" && v?.url ? v.url : v || "").trim()).filter(Boolean).slice(0, 4);
  const files = [];
  let total = 0;
  for (const value of list) {
    let buf;
    let type = "image/png";
    const data = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([a-z0-9+/=\s]+)$/i.exec(value);
    const local = /^\/ai-img\/([a-f0-9]{32}\.(?:png|jpg|webp))$/i.exec(value);
    if (data) {
      type = data[1].toLowerCase().replace("jpg", "jpeg");
      buf = Buffer.from(data[2], "base64");
    } else if (local) {
      buf = await readFile(path.join(AI_IMAGE_ARCHIVE_DIR, local[1])).catch(() => null);
      type = local[1].endsWith(".png") ? "image/png" : local[1].endsWith(".webp") ? "image/webp" : "image/jpeg";
    } else {
      fail(422, "参考图只支持本地上传的图片或本站生成的图片。");
    }
    if (!buf || buf.length < 100) fail(422, "参考图读取失败，请重新选择。");
    total += buf.length;
    if (buf.length > 8 * 1024 * 1024 || total > 10 * 1024 * 1024) fail(413, "参考图太大了，请换小一点的图片。");
    files.push({ buf, type, name: "ref-" + files.length + "." + type.split("/")[1] });
  }
  return files;
}

// 生图前的联网检索：用对话通道的 /responses + web_search 查清真实对象的外观，再改写描述。
const AI_RESEARCH_TIMEOUT_MS = Math.max(10_000, Number(process.env.AI_RESEARCH_TIMEOUT_MS || 100_000));
const IMAGE_RESEARCH_INSTRUCTIONS = `你是图片生成前的“联网资料员”。用户会给一段生图描述（可能附带参考图，你看不到参考图）。
1. 判断描述里是否有需要查证的真实对象：具体人物、动漫/游戏角色、地点或建筑、品牌、产品、作品、事件、节日、近期新事物或新闻等。全是通用事物（小猫、海边、夕阳之类）就不要搜索，原样返回。
2. 需要时用 web_search 查清它们“长什么样”：外貌、发型服饰、配色、造型、标志性元素、建筑结构、场景特征、时间地点等可视化细节；涉及“最新/今年/现在”时以搜索到的最新信息为准。
3. 把查到的可视化细节融入描述，改写成一段适合图像模型的中文描述：保留用户的主题、风格、构图、文字和全部要求，只补充具体外观细节；查不到的不要编造；不超过 600 字。
只输出一个 JSON 对象，不要代码块，不要其它文字：{"searched":true或false,"prompt":"改写后的描述","notes":"一句话告诉用户查到了什么（没搜就留空字符串）"}`;

async function researchImagePrompt(prompt) {
  let config;
  try { config = aiRuntimeConfig(""); } catch { return { ok: false, error: "对话通道不可用" }; }
  if (!config.enabled || !config.api_key) return { ok: false, error: "对话通道未配置" };
  const root = config.base_url.replace(/\/(?:chat\/completions|responses)$/, "");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AI_RESEARCH_TIMEOUT_MS);
  try {
    const response = await fetch(root + "/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.api_key },
      body: JSON.stringify({ model: config.model, tools: [{ type: "web_search" }], reasoning: { effort: "low" }, instructions: IMAGE_RESEARCH_INSTRUCTIONS, input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }], max_output_tokens: 3000 }),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) return { ok: false, error: truncate(scrubSecret(payload?.error?.message || ("search " + response.status), config.api_key), 200) };
    const output = Array.isArray(payload?.output) ? payload.output : [];
    let text = "";
    const sources = [];
    const queries = [];
    for (const item of output) {
      if (item?.type === "web_search_call") {
        const a = item.action || {};
        for (const q of (Array.isArray(a.queries) ? a.queries : a.query ? [a.query] : [])) if (typeof q === "string" && !queries.includes(q)) queries.push(q);
      }
      if (item?.type !== "message" || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (part?.type !== "output_text") continue;
        text = String(part.text || "");
        for (const ann of Array.isArray(part.annotations) ? part.annotations : []) {
          const url = typeof ann?.url === "string" ? ann.url : "";
          if (!/^https?:\/\//i.test(url) || sources.some(x => x.url === url)) continue;
          sources.push({ url: url.slice(0, 500), title: truncate(String(ann.title || "").replace(/#+\s*/g, "").replace(/\s+/g, " ").trim(), 120) });
        }
      }
    }
    const match = text.match(/\{[\s\S]*\}/);
    let parsed = null;
    try { parsed = match ? JSON.parse(match[0]) : null; } catch { parsed = null; }
    const refined = truncate(String(parsed?.prompt || "").trim(), 3000);
    if (!refined) return { ok: false, error: "检索结果无法解析" };
    const searched = Boolean(parsed?.searched) || queries.length > 0;
    return { ok: true, searched, prompt: searched ? refined : prompt, notes: searched ? truncate(String(parsed?.notes || "").replace(/\s*[（(]\s*\[[^\]]*\]\([^)]*\)\s*[)）]/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim(), 300) : "", sources: sources.slice(0, 6), queries: queries.slice(0, 6) };
  } catch (error) {
    return { ok: false, error: error?.name === "AbortError" ? "联网检索超时" : "联网检索失败" };
  } finally { clearTimeout(timeout); }
}

async function callImage({ prompt, model, size, quality, n, background, outputFormat, references, conversationId, webSearch, req }) {
  const config = aiImageRuntimeConfig();
  if (!config.enabled || !config.api_key) fail(503, "图片生成独立接口尚未配置完成，请联系站长。");
  const cleanPrompt = truncate(prompt, 4000).trim();
  if (!cleanPrompt) fail(422, "prompt is required");
  const refs = await imageReferenceFiles(references);
  enforceAiLimit(req);
  const selectedModel = String(model || config.model || "").slice(0, 120);
  if (!selectedModel) fail(422, "请选择已开放的图片模型。");
  const selectedSize = AI_IMAGE_SIZES.includes(String(size)) ? String(size) : "1024x1024";
  const selectedQuality = ["auto", "low", "medium", "high"].includes(String(quality)) ? String(quality) : "auto";
  const count = Math.min(4, Math.max(1, Math.floor(Number(n) || 1)));
  const bg = ["auto", "transparent", "opaque"].includes(String(background)) ? String(background) : "auto";
  let format = ["png", "webp", "jpeg"].includes(String(outputFormat)) ? String(outputFormat) : "png";
  if (bg === "transparent" && format === "jpeg") format = "png";
  let research = null;
  let finalPrompt = cleanPrompt;
  if (webSearch) {
    const r = await researchImagePrompt(cleanPrompt);
    research = r.ok ? { searched: r.searched, notes: r.notes, sources: r.sources, queries: r.queries, prompt: r.prompt } : { searched: false, error: r.error, notes: "", sources: [], queries: [], prompt: cleanPrompt };
    if (r.ok) finalPrompt = r.prompt;
  }
  const fields = { model: selectedModel, prompt: finalPrompt, size: selectedSize, quality: selectedQuality, n: count, output_format: format };
  if (bg !== "auto") fields.background = bg;
  const kindLabel = refs.length ? "image-edit" : "image";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AI_IMAGE_TIMEOUT_MS);
  let response;
  let payload;
  try {
    if (refs.length) {
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
      for (const file of refs) form.append(refs.length > 1 ? "image[]" : "image", new Blob([file.buf], { type: file.type }), file.name);
      response = await fetch(config.base_url + "/images/edits", { method: "POST", headers: { Authorization: "Bearer " + config.api_key }, body: form, signal: controller.signal });
    } else {
      const endpoint = config.base_url.endsWith("/images/generations") ? config.base_url : config.base_url + "/images/generations";
      response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.api_key }, body: JSON.stringify(fields), signal: controller.signal });
    }
    payload = await response.json().catch(() => ({}));
  } catch (error) {
    const message = error?.name === "AbortError" ? "生成时间过长，请减少张数或降低质量后再试。" : "图片服务暂时连不上，请稍后再试。";
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind: kindLabel, prompt: cleanPrompt, response: "", images: refs, model: selectedModel, status: "error", error: message, req });
    await persist();
    fail(502, message);
  } finally { clearTimeout(timeout); }
  if (!response.ok) {
    const message = truncate(scrubSecret(payload?.error?.message || payload?.detail || ("Image provider returned " + response.status), config.api_key), 300);
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind: kindLabel, prompt: cleanPrompt, response: "", images: refs, model: selectedModel, status: "error", error: message, req });
    await persist();
    fail(502, message);
  }
  const items = (Array.isArray(payload?.data) ? payload.data : []).slice(0, count);
  const images = [];
  for (const item of items) {
    const sourceUrl = typeof item?.url === "string" ? item.url : "";
    const b64 = typeof item?.b64_json === "string" ? item.b64_json : "";
    if (!sourceUrl && !b64) continue;
    const mirrored = await mirrorAiImage({ url: sourceUrl, b64 });
    images.push({ url: mirrored || sourceUrl, b64_json: mirrored || sourceUrl ? "" : b64, width: Number(item.width) || null, height: Number(item.height) || null, revised_prompt: typeof item.revised_prompt === "string" ? truncate(item.revised_prompt, 2000) : "" });
  }
  if (!images.length) fail(502, "服务没有返回图片，请换个描述再试。");
  state.analytics.ai.success = Number(state.analytics.ai.success || 0) + 1;
  state.analytics.ai.image = Number(state.analytics.ai.image || 0) + images.length;
  state.analytics.ai.last_used_at = nowIso();
  const conversation = appendAiConversation({ conversationId, kind: kindLabel, prompt: cleanPrompt, response: images.map(i => i.url || "[inline image]").join("\n"), images: refs, model: selectedModel, status: "ok", error: "", usage: payload?.usage || null, req });
  await persist();
  const first = images[0];
  return { id: conversation.id, conversation_id: conversation.conversation_id, images, image_url: first.url, b64_json: first.b64_json, revised_prompt: first.revised_prompt, model: selectedModel, size: selectedSize, quality: selectedQuality, background: bg, output_format: format, edited: refs.length > 0, research, provider_id: config.provider_id, usage: payload?.usage || null, created_at: conversation.created_at };
}

// Streams chat-completions deltas as server-sent events. Returns false when the provider style cannot stream.
async function streamAi({ kind, prompt, images, history, model, system, conversationId, providerId, req, res }) {
  const config = aiRuntimeConfig(providerId);
  if (!config.enabled || !config.api_key) fail(503, "AI is not configured yet");
  if (!prompt && !images.length) fail(422, "prompt or image is required");
  if (config.api_style === "responses") return false;
  enforceAiLimit(req);
  const selectedModel = String(model || (images.length ? config.vision_model : "") || config.model).slice(0, 120);
  const content = images.length
    ? [{ type: "text", text: prompt || "Describe this image." }, ...images.map((url) => ({ type: "image_url", image_url: { url } }))]
    : (prompt || "");
  const messages = [];
  if (system) messages.push({ role: "system", content: truncate(system, 4000) });
  messages.push(...history);
  messages.push({ role: "user", content });
  const endpoint = config.base_url.endsWith("/chat/completions") ? config.base_url : `${config.base_url}/chat/completions`;
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.api_key}` }, body: JSON.stringify({ model: selectedModel, messages, temperature: 0.4, max_tokens: 4096, stream: true, stream_options: { include_usage: true } }), signal: controller.signal });
  } catch (error) {
    clearTimeout(connectTimer);
    const message = error?.name === "AbortError" ? "AI request timed out" : "AI provider is unreachable";
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind, prompt, response: "", images, model: selectedModel, status: "error", error: message, req });
    await persist();
    fail(502, message);
  }
  clearTimeout(connectTimer);
  if (!response.ok || !response.body) {
    const payload = await response.json().catch(() => ({}));
    const message = truncate(scrubSecret(payload?.error?.message || payload?.detail || `AI provider returned ${response.status}`, config.api_key), 300);
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind, prompt, response: "", images, model: selectedModel, status: "error", error: message, req });
    await persist();
    fail(502, message);
  }
  headersFor(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const write = (event) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`); };
  write({ type: "start", model: selectedModel, provider_id: config.provider_id });
  let closed = false;
  res.on("close", () => { if (!res.writableFinished) { closed = true; controller.abort(); } });
  const idle = { timer: null };
  const bump = () => { clearTimeout(idle.timer); idle.timer = setTimeout(() => controller.abort(), Math.max(AI_TIMEOUT_MS, 60_000)); };
  bump();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let usage = null;
  let failure = "";
  try {
    for await (const chunk of response.body) {
      bump();
      buffer += decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        if (json.usage) usage = json.usage;
        const delta = json.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta) { text += delta; write({ type: "delta", text: delta }); }
      }
    }
  } catch {
    failure = closed ? "client closed" : "stream interrupted";
  } finally { clearTimeout(idle.timer); }
  if (!text && !failure) failure = "AI response did not contain text";
  if (failure && !text) state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
  else {
    state.analytics.ai.success = Number(state.analytics.ai.success || 0) + 1;
    state.analytics.ai[kind] = Number(state.analytics.ai[kind] || 0) + 1;
    state.analytics.ai.tokens = Number(state.analytics.ai.tokens || 0) + Number(usage?.total_tokens || usage?.output_tokens || 0);
    state.analytics.ai.last_used_at = nowIso();
  }
  const conversation = appendAiConversation({ conversationId, kind, prompt, response: text, images, model: selectedModel, status: text ? "ok" : "error", error: failure, usage, req });
  await persist();
  if (failure && !text) write({ type: "error", detail: failure === "client closed" ? "已停止" : "回答中断了，请重试。" });
  else write({ type: "done", id: conversation.id, conversation_id: conversation.conversation_id, model: selectedModel, usage, partial: Boolean(failure) });
  if (!res.writableEnded) res.end();
  return true;
}

// 对话联网：走默认（ChatGPT）通道的 /responses + web_search，流式转成站内 SSE 事件。
function webChatInstructions() {
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  return `你可以使用 web_search 联网搜索。今天是 ${today}（北京时间）。
用户问到新闻、天气、价格、赛事、近况、版本号、日期、具体人物或机构的最新情况等实时或你不确定的事实时，先搜索再回答；常识、写作、翻译、编程等不需要联网的问题直接回答，不要搜索。
回答默认用中文（用户用别的语言就跟随用户），先给结论再展开；引用搜索到的关键事实时，在句末用 Markdown 链接标注来源，例如 [来源名](链接)。不要编造搜索结果里没有的信息。`;
}

async function streamAiWeb({ kind, prompt, images, history, system, conversationId, req, res }) {
  const config = aiRuntimeConfig("");
  if (!config.enabled || !config.api_key) fail(503, "AI is not configured yet");
  if (!prompt && !images.length) fail(422, "prompt or image is required");
  enforceAiLimit(req);
  const selectedModel = String((images.length ? config.vision_model : "") || config.model).slice(0, 120);
  const root = config.base_url.replace(/\/(?:chat\/completions|responses)$/, "");
  const input = history.map((item) => ({ role: item.role === "assistant" ? "assistant" : "user", content: typeof item.content === "string" ? item.content : String(item.content ?? "") }));
  input.push({ role: "user", content: images.length
    ? [{ type: "input_text", text: prompt || "请分析这张图片。" }, ...images.map((url) => ({ type: "input_image", image_url: url }))]
    : prompt });
  const instructions = [webChatInstructions(), system ? truncate(system, 4000) : ""].filter(Boolean).join("\n\n");
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), Math.max(AI_TIMEOUT_MS, 60_000));
  let response;
  try {
    response = await fetch(root + "/responses", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.api_key}` }, body: JSON.stringify({ model: selectedModel, input, instructions, tools: [{ type: "web_search" }], reasoning: { effort: "low" }, stream: true, max_output_tokens: 8000 }), signal: controller.signal });
  } catch (error) {
    clearTimeout(connectTimer);
    const message = error?.name === "AbortError" ? "AI request timed out" : "AI provider is unreachable";
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind, prompt, response: "", images, model: selectedModel, status: "error", error: message, req });
    await persist();
    fail(502, message);
  }
  clearTimeout(connectTimer);
  if (!response.ok || !response.body) {
    const payload = await response.json().catch(() => ({}));
    const message = truncate(scrubSecret(payload?.error?.message || payload?.detail || `AI provider returned ${response.status}`, config.api_key), 300);
    state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
    appendAiConversation({ conversationId, kind, prompt, response: "", images, model: selectedModel, status: "error", error: message, req });
    await persist();
    fail(502, message);
  }
  headersFor(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const write = (event) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`); };
  write({ type: "start", model: selectedModel, provider_id: config.provider_id, web: true });
  let closed = false;
  res.on("close", () => { if (!res.writableFinished) { closed = true; controller.abort(); } });
  const idle = { timer: null };
  const bump = () => { clearTimeout(idle.timer); idle.timer = setTimeout(() => controller.abort(), Math.max(AI_TIMEOUT_MS, 90_000)); };
  bump();
  const decoder = new TextDecoder();
  const phases = {};
  const sources = [];
  const queries = [];
  let buffer = "";
  let text = "";
  let usage = null;
  let failure = "";
  let searches = 0;
  try {
    for await (const chunk of response.body) {
      bump();
      buffer += decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        const type = json.type || "";
        const item = json.item || {};
        if (type === "response.output_item.added") {
          if (item.type === "message") {
            phases[json.output_index] = item.phase || "final_answer";
            if (phases[json.output_index] !== "commentary" && text && !/\n\n$/.test(text)) { text += "\n\n"; write({ type: "delta", text: "\n\n" }); }
          } else if (item.type === "web_search_call") {
            searches += 1;
            write({ type: "search", status: "searching", count: searches });
          }
        } else if (type === "response.output_text.delta") {
          const delta = typeof json.delta === "string" ? json.delta : "";
          if (!delta) continue;
          if (phases[json.output_index] === "commentary") continue;
          text += delta;
          write({ type: "delta", text: delta });
        } else if (type === "response.output_item.done") {
          if (item.type === "web_search_call") {
            const action = item.action || {};
            const list = Array.isArray(action.queries) ? action.queries : action.query ? [action.query] : [];
            for (const q of list) if (typeof q === "string" && q && !queries.includes(q) && queries.length < 8) queries.push(truncate(q, 160));
            const page = action.type === "open_page" && typeof action.url === "string" ? action.url.slice(0, 300) : "";
            write({ type: "search", status: "done", count: searches, queries: list.filter(q => typeof q === "string").slice(0, 4).map(q => truncate(q, 160)), ...(page ? { page } : {}) });
          } else if (item.type === "message") {
            for (const part of Array.isArray(item.content) ? item.content : []) {
              if (phases[json.output_index] === "commentary") { const note = String(part?.text || "").trim(); if (note) write({ type: "note", text: truncate(note, 200) }); continue; }
              for (const ann of Array.isArray(part?.annotations) ? part.annotations : []) {
                const url = typeof ann?.url === "string" ? ann.url : "";
                if (!/^https?:\/\//i.test(url) || sources.some(x => x.url === url) || sources.length >= 10) continue;
                sources.push({ url: url.slice(0, 500), title: truncate(String(ann.title || "").replace(/#+\s*/g, "").replace(/\s+/g, " ").trim(), 120) });
              }
            }
          }
        } else if (type === "response.completed") {
          usage = json.response?.usage || null;
        } else if (type === "response.failed" || type === "error") {
          failure = truncate(scrubSecret(String(json.response?.error?.message || json.error?.message || json.message || "联网回答失败"), config.api_key), 200);
        }
      }
    }
  } catch {
    failure = closed ? "client closed" : "stream interrupted";
  } finally { clearTimeout(idle.timer); }
  if (!text && !failure) failure = "AI response did not contain text";
  if (failure && !text) state.analytics.ai.errors = Number(state.analytics.ai.errors || 0) + 1;
  else {
    state.analytics.ai.success = Number(state.analytics.ai.success || 0) + 1;
    state.analytics.ai[kind] = Number(state.analytics.ai[kind] || 0) + 1;
    state.analytics.ai.tokens = Number(state.analytics.ai.tokens || 0) + Number(usage?.total_tokens || usage?.output_tokens || 0);
    state.analytics.ai.last_used_at = nowIso();
  }
  const conversation = appendAiConversation({ conversationId, kind, prompt, response: text, images, model: selectedModel, status: text ? "ok" : "error", error: failure, usage, req });
  await persist();
  if (failure && !text) write({ type: "error", detail: failure === "client closed" ? "已停止" : failure === "stream interrupted" ? "回答中断了，请重试。" : failure });
  else write({ type: "done", id: conversation.id, conversation_id: conversation.conversation_id, model: selectedModel, usage, partial: Boolean(failure), web: true, sources, queries, searches });
  if (!res.writableEnded) res.end();
  return true;
}

async function handle(req, res) {
  if (req.method === "OPTIONS") {
    headersFor(res);
    res.statusCode = 204;
    res.end();
    return;
  }
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const parts = url.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  if (parts[0] !== "api") return send(res, 404, { detail: "Not found" });
  const method = req.method || "GET";
  const body = ["POST", "PUT", "PATCH", "DELETE"].includes(method) ? bodyJson(await readBody(req)) : {};

  if (url.pathname === "/api/health" && method === "GET") {
    return send(res, 200, { status: "ok", service: "duyuuu-api", storage: "json", time: nowIso() });
  }
  if (url.pathname === "/api/routes" && method === "GET") {
    return send(res, 200, { routes: ["posts", "categories", "chatters", "comments", "messages", "albums", "bookmarks", "friend-links", "projects", "objects", "visitors", "analytics", "ai", "video", "admin", "auth", "auto-order"] });
  }

  if (url.pathname === "/api/analytics/heartbeat" && method === "POST") {
    const result = trackHeartbeat(req, body);
    persistSoon();
    return send(res, 200, { code: 0, data: result });
  }
  if (url.pathname === "/api/analytics/online" && method === "GET") {
    const snapshot = analyticsSnapshot();
    return send(res, 200, { online: snapshot.online, online_ttl_seconds: snapshot.online_ttl_seconds, generated_at: snapshot.generated_at });
  }

  if (parts[1] === "forum") {
    if (parts[2] === "categories" && method === "GET") {
      return send(res, 200, [...state.forum.categories].sort((a, b) => Number(a.sort || 0) - Number(b.sort || 0)));
    }
    if (parts[2] === "topics" && !parts[3] && method === "GET") {
      const sort = ["latest", "hot", "unresolved"].includes(url.searchParams.get("sort")) ? url.searchParams.get("sort") : "latest";
      const category = url.searchParams.get("category");
      const rows = sortTopics(
        state.forum.topics.filter((topic) => topic.status === "published" && (!category || topic.category === category)),
        sort,
      ).map((topic) => forumTopic(topic));
      return send(res, 200, pagination(url, rows, 24));
    }
    if (parts[2] === "topics" && !parts[3] && method === "POST") {
      const user = requireMember(req);
      const title = String(body.title || "").trim();
      const content = String(body.content || "").trim();
      const category = String(body.category || "chat").trim();
      if (!title || title.length > 120) fail(422, "主题标题不能为空或过长");
      if (!content || content.length > 20_000) fail(422, "主题内容不能为空或过长");
      if (!forumCategory(category)) fail(422, "论坛板块不存在");
      const created = nowIso();
      const topic = {
        id: nextId(state.forum.topics),
        slug: `topic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        category,
        title,
        content,
        user_id: user.id,
        guest_name: "",
        status: "published",
        is_pinned: false,
        is_locked: false,
        is_resolved: false,
        views: 0,
        likes: 0,
        replies_count: 0,
        created_at: created,
        updated_at: created,
      };
      state.forum.topics.push(topic);
      await persist();
      return send(res, 201, forumTopic(topic, true));
    }
    if (parts[2] === "topics" && parts[3] && !parts[4] && method === "GET") {
      const topic = findForumTopic(parts[3]);
      topic.views = Number(topic.views || 0) + 1;
      await persist();
      return send(res, 200, forumTopic(topic, true));
    }
    if (parts[2] === "topics" && parts[3] && parts[4] === "replies" && method === "POST") {
      const user = requireMember(req);
      const topic = findForumTopic(parts[3]);
      if (topic.is_locked) fail(409, "主题已锁定，暂时不能回复");
      const content = String(body.content || "").trim();
      if (!content || content.length > 8_000) fail(422, "回复内容不能为空或过长");
      const reply = {
        id: nextId(state.forum.replies),
        topic_id: topic.id,
        user_id: user.id,
        guest_name: "",
        content,
        status: "published",
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      state.forum.replies.push(reply);
      topic.replies_count = Number(topic.replies_count || 0) + 1;
      topic.updated_at = reply.created_at;
      await persist();
      return send(res, 201, forumReply(reply));
    }
    if (parts[2] === "topics" && parts[3] && ["pin", "lock", "resolve"].includes(parts[4]) && method === "POST") {
      requireForumManager(req);
      const topic = findForumTopic(parts[3]);
      const key = parts[4] === "pin" ? "is_pinned" : parts[4] === "lock" ? "is_locked" : "is_resolved";
      topic[key] = body.value === undefined ? !topic[key] : Boolean(body.value);
      topic.updated_at = nowIso();
      await persist();
      return send(res, 200, forumTopic(topic));
    }
    if (parts[2] === "replies" && parts[3] && method === "DELETE") {
      requireForumManager(req);
      const reply = state.forum.replies.find((item) => item.id === Number(parts[3]));
      if (!reply) fail(404, "回复不存在");
      reply.status = "deleted";
      reply.updated_at = nowIso();
      await persist();
      return send(res, 200, { id: reply.id, status: reply.status });
    }
  }

  if (url.pathname === "/api/ai/config" && method === "GET") return send(res, 200, aiConfigPublic());
  if (url.pathname === "/api/ai/models" && method === "GET") return send(res, 200, await aiModelInventory(url.searchParams.get("provider_id") || ""));
  if ((url.pathname === "/api/ai/config" || url.pathname === "/api/admin/ai-config") && method === "PUT") {
    requireOwner(req);
    const previous = state.aiConfig || {};
    const next = { ...previous };
    if (body.provider !== undefined) next.provider = String(body.provider || "openai-compatible").slice(0, 64);
    if (body.base_url !== undefined) {
      const base = String(body.base_url || "").trim().replace(/\/+$/, "");
      let parsed;
      try { parsed = new URL(base); } catch { fail(422, "base_url must be a valid HTTP(S) URL"); }
      if (!parsed || !["http:", "https:"].includes(parsed.protocol)) fail(422, "base_url must use HTTP or HTTPS");
      if (parsed.username || parsed.password || parsed.search || parsed.hash) fail(422, "base_url must not contain credentials or query data");
      next.base_url = base;
    }
    for (const key of ["model", "vision_model", "api_style"]) if (body[key] !== undefined) next[key] = String(body[key] || "").slice(0, 120);
    if (body.enabled !== undefined) next.enabled = Boolean(body.enabled);
    if (body.clear_api_key) {
      next.api_key_ciphertext = "";
      next.key_hint = "";
      if (body.enabled === undefined) next.enabled = false;
    }
    if (body.api_key !== undefined && String(body.api_key || "").trim()) {
      if (!AI_CONFIG_SECRET) fail(503, "AI_CONFIG_SECRET or AUTH_SECRET is required to store an API key");
      const apiKey = String(body.api_key).trim();
      if (apiKey.length > 512) fail(422, "api_key is too long");
      next.api_key_ciphertext = encryptSecret(apiKey);
      next.key_hint = "configured";
      if (body.enabled === undefined) next.enabled = true;
    }
    next.updated_at = nowIso();
    state.aiConfig = next;
    await persist();
    return send(res, 200, aiConfigPublic());
  }
  if (url.pathname === "/api/ai/vision" && method === "POST") {
    const images = imageInputs(body);
    const history = aiMessageHistory(body);
    if (body.stream === true && body.web_search === true && await streamAiWeb({ kind: "vision", prompt: String(body.prompt || body.question || "").trim(), images, history, system: body.system, conversationId: body.conversation_id, req, res })) return;
    if (body.stream === true && await streamAi({ kind: "vision", prompt: String(body.prompt || body.question || "").trim(), images, history, model: body.model, system: body.system, conversationId: body.conversation_id, providerId: body.provider_id, req, res })) return;
    const result = await callAi({ kind: "vision", prompt: String(body.prompt || body.question || "").trim(), images, history, model: body.model, system: body.system, conversationId: body.conversation_id, providerId: body.provider_id, req });
    return send(res, 200, { code: 0, data: result });
  }
  if (url.pathname === "/api/ai/image" && method === "POST") {
    const result = await callImage({ prompt: String(body.prompt || "").trim(), model: body.model, size: body.size, quality: body.quality, n: body.n, background: body.background, outputFormat: body.output_format, references: body.references, conversationId: body.conversation_id, webSearch: body.web_search === true, req });
    return send(res, 200, { code: 0, data: result });
  }
  if (url.pathname === "/api/ai/video" && method === "POST") {
    const result = await callVideo({ prompt: body.prompt, model: body.model, duration: body.duration, size: body.size, image_url: body.image_url, req });
    const statusCode = ["queued", "running"].includes(result.status) ? 202 : 200;
    return send(res, statusCode, { code: 0, data: result });
  }
  if (parts[1] === "ai" && parts[2] === "video" && parts[3] && !parts[4] && method === "GET") {
    const result = await pollAiVideo(parts[3]);
    return send(res, 200, { code: 0, data: result });
  }
  if (url.pathname === "/api/ai/chat" && method === "POST") {
    const images = imageInputs(body);
    const history = aiMessageHistory(body);
    if (body.stream === true && body.web_search === true && await streamAiWeb({ kind: "chat", prompt: String(body.prompt || body.message || "").trim(), images, history, system: body.system, conversationId: body.conversation_id, req, res })) return;
    if (body.stream === true && await streamAi({ kind: "chat", prompt: String(body.prompt || body.message || "").trim(), images, history, model: body.model, system: body.system, conversationId: body.conversation_id, providerId: body.provider_id, req, res })) return;
    const result = await callAi({ kind: "chat", prompt: String(body.prompt || body.message || "").trim(), images, history, model: body.model, system: body.system, conversationId: body.conversation_id, providerId: body.provider_id, req });
    return send(res, 200, { code: 0, data: result });
  }

  if (parts[1] === "admin") {
    const manager = currentUser(req);
    if (!manager) fail(401, "管理员会话已失效");
    if (parts[2] === "messages" && !parts[3] && method === "GET") {
      if (!canManageSite(manager)) fail(403, "没有权限");
      const status = String(url.searchParams.get("status") || "").trim();
      const rows = status ? state.messages.filter((item) => item.status === status) : state.messages;
      return send(res, 200, [...rows].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))));
    }
    if (parts[2] === "messages" && parts[3] && method === "PATCH") {
      if (!canManageSite(manager)) fail(403, "没有权限");
      const item = state.messages.find((row) => row.id === Number(parts[3]));
      if (!item) fail(404, "留言不存在");
      const next = String(body.status || "").trim();
      if (!["approved", "pending", "rejected"].includes(next)) fail(422, "status 只能是 approved / pending / rejected");
      item.status = next;
      item.moderated_at = nowIso();
      item.moderated_reason = String(body.reason || "站长手动处理").slice(0, 200);
      await persist();
      return send(res, 200, item);
    }
    if (parts[2] === "ai-providers" && method === "GET") {
      requireOwner(req);
      return send(res, 200, {
        default_provider_id: state.aiConfig.default_provider_id,
        providers: state.aiConfig.providers.map(publicProvider),
      });
    }
    if (parts[2] === "ai-providers" && method === "PUT") {
      requireOwner(req);
      if (!Array.isArray(body.providers) || body.providers.length < 1 || body.providers.length > 12) fail(422, "至少保留一个 AI 提供商");
      const providers = body.providers.map((item, index) => {
        const id = String(item.id || `provider-${index + 1}`).trim().slice(0, 64);
        const name = String(item.name || id).trim().slice(0, 64);
        const baseUrl = String(item.base_url || "").trim().replace(/\/+$/, "");
        let parsed;
        try { parsed = new URL(baseUrl); } catch { fail(422, "base_url must be a valid HTTP(S) URL"); }
        if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) fail(422, "base_url 不得包含凭据或查询参数");
        const previous = state.aiConfig.providers.find((provider) => provider.id === id);
        const next = {
          id,
          name,
          base_url: baseUrl,
          model: String(item.model || "").trim().slice(0, 120),
          vision_model: String(item.vision_model || "").trim().slice(0, 120),
          api_style: item.api_style === "responses" ? "responses" : "chat-completions",
          enabled: Boolean(item.enabled),
          api_key_ciphertext: previous?.api_key_ciphertext || "",
          key_hint: previous?.key_hint || "",
          updated_at: nowIso(),
        };
        const apiKey = String(item.api_key || "").trim();
        if (apiKey) {
          if (!AI_CONFIG_SECRET) fail(503, "AI_CONFIG_SECRET or AUTH_SECRET is required to store an API key");
          if (apiKey.length > 512) fail(422, "api_key is too long");
          next.api_key_ciphertext = encryptSecret(apiKey);
          next.key_hint = "configured";
        }
        if (item.clear_api_key) {
          next.api_key_ciphertext = "";
          next.key_hint = "";
          next.enabled = false;
        }
        return next;
      });
      const defaultId = String(body.default_provider_id || providers[0].id);
      if (!providers.some((provider) => provider.id === defaultId)) fail(422, "default_provider_id 不存在");
      state.aiConfig.providers = providers;
      state.aiConfig.default_provider_id = defaultId;
      const primary = providers.find((provider) => provider.id === defaultId) || providers[0];
      state.aiConfig.provider = primary.name;
      state.aiConfig.base_url = primary.base_url;
      state.aiConfig.model = primary.model;
      state.aiConfig.vision_model = primary.vision_model;
      state.aiConfig.api_style = primary.api_style;
      state.aiConfig.enabled = primary.enabled;
      state.aiConfig.api_key_ciphertext = primary.api_key_ciphertext;
      state.aiConfig.key_hint = primary.key_hint;
      state.aiConfig.updated_at = nowIso();
      await persist();
      return send(res, 200, { default_provider_id: defaultId, providers: providers.map(publicProvider) });
    }
    if (parts[2] === "site-config" && method === "GET") {
      requireOwner(req);
      return send(res, 200, state.siteConfig || {});
    }
    if (parts[2] === "site-config" && method === "PUT") {
      requireOwner(req);
      const allowed = ["title", "bio", "chatterTitle", "chatterDescription", "defaultBackgroundMode", "dynamicWallpaper", "homeNotice"];
      for (const key of allowed) if (body[key] !== undefined) state.siteConfig[key] = truncate(body[key], key === "bio" || key === "chatterDescription" ? 280 : 160);
      state.siteConfig.updated_at = nowIso();
      await persist();
      return send(res, 200, state.siteConfig);
    }
    if (parts[2] === "users" && !parts[3] && method === "GET") {
      requireOwner(req);
      return send(res, 200, state.users.map((user) => ({
        id: user.id,
        username: user.username,
        nickname: user.nickname,
        email: user.email || "",
        roles: rolesOf(user),
        created_at: user.created_at,
        updated_at: user.updated_at,
      })));
    }
    if (parts[2] === "users" && parts[3] && parts[4] === "role" && method === "PUT") {
      requireOwner(req);
      if (String(parts[3]) === OWNER_USERNAME) fail(422, "owner 账号不可在网页中修改");
      const user = state.users.find((item) => item.username === String(parts[3]));
      if (!user) fail(404, "用户不存在");
      const role = String(body.role || "member") === "admin" ? "admin" : "member";
      user.is_admin = role === "admin";
      user.updated_at = nowIso();
      await persist();
      return send(res, 200, { username: user.username, roles: rolesOf(user) });
    }
    if (!canManageForum(manager)) fail(403, "仅管理员可以查看站长数据");
    if (parts[2] === "metrics" && method === "GET") return send(res, 200, analyticsSnapshot());
    if (parts[2] === "ai-config" && method === "GET") return send(res, 200, aiConfigPublic());
    if (parts[2] === "ai-conversations" && method === "GET") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
      const kind = url.searchParams.get("kind");
      const rows = state.aiConversations.filter((row) => !kind || row.kind === kind).slice(-limit).reverse();
      return send(res, 200, { items: rows, total: state.aiConversations.length });
    }
    if (parts[2] === "analytics" && parts[3] === "visitors" && method === "GET") { requireOwner(req); return send(res, 200, analyticsVisitors()); }
    if (parts[2] === "analytics" && parts[3] === "detail" && method === "GET") return send(res, 200, analyticsDetail());
    if (parts[2] === "analytics" && method === "GET") {
      const snapshot = analyticsSnapshot();
      const sessions = Object.entries(state.analytics.sessions)
        .map(([id, session]) => ({ id, ...session }))
        .sort((left, right) => new Date(right.last_seen_at || 0) - new Date(left.last_seen_at || 0))
        .slice(0, 200);
      return send(res, 200, { ...snapshot, sessions, events: state.analytics.events.slice(-200).reverse() });
    }
  }

  if (parts[1] === "auth") {
    const action = parts[2];
    if (action === "login" && method === "POST") {
      const username = String(body.username || "").trim();
      const user = state.users.find((item) => item.username === username);
      if (!user || !verifyPassword(String(body.password || ""), user.password_hash)) fail(401, "用户名或密码错误");
      return send(res, 200, authPayload(user));
    }
    if (action === "admin" && method === "POST") {
      const username = String(body.username || "").trim();
      const user = state.users.find((item) => item.username === username);
      if (!user || !user.is_admin || !verifyPassword(String(body.password || ""), user.password_hash)) fail(401, "管理员账号或密码错误");
      return send(res, 200, authPayload(user));
    }
    if (action === "register" && method === "POST") {
      const username = String(body.username || "").trim();
      const nickname = String(body.nickname || "").trim();
      const password = String(body.password || "");
      if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) fail(422, "用户名格式不正确");
      if (password.length < 8 || password.length > 72) fail(422, "密码长度不正确");
      if (!nickname || nickname.length > 32) fail(422, "昵称不能为空");
      if (state.users.some((item) => item.username === username)) fail(409, "用户名已被使用");
      const user = { id: nextId(state.users), username, nickname, email: String(body.email || ""), bio: "", avatar: "", is_admin: false, password_hash: hashPassword(password), created_at: nowIso(), updated_at: nowIso() };
      state.users.push(user);
      await persist();
      return send(res, 201, authPayload(user));
    }
    if (action === "owner" && parts[3] === "login" && method === "POST") {
      const rateKey = enforceOwnerLoginLimit(req);
      if (!OWNER_PASSWORD) fail(503, "OWNER_PASSWORD 未配置");
      if (String(body.username || OWNER_USERNAME).trim() !== OWNER_USERNAME) fail(401, "站长账号或密码错误");
      if (!safeEqualText(body.password || "", OWNER_PASSWORD)) fail(401, "密码错误");
      clearOwnerLoginLimit(rateKey);
      return send(res, 200, { token: createToken({ sub: OWNER_USERNAME, type: "owner", admin: true, roles: ["owner", "admin"] }), login: OWNER_USERNAME, roles: ["owner", "admin"] });
    }
    if (action === "me" && method === "GET") {
      const user = optionalUser(req);
      if (!user) fail(401, "未登录");
      return send(res, 200, { code: 0, message: "success", data: { avatar: user.avatar || "", username: user.username, nickname: user.nickname || user.username, email: user.email || "", description: user.bio || "", phone: "", roles: user.is_admin ? ["admin"] : [], permissions: user.is_admin ? ["*:*:*"] : [] } });
    }
    if (action === "me" && method === "PUT") {
      const user = optionalUser(req);
      if (!user) fail(401, "未登录");
      for (const key of ["nickname", "email", "bio", "avatar"]) if (key in body) user[key] = String(body[key] || "");
      user.updated_at = nowIso();
      await persist();
      return send(res, 200, { code: 0, message: "更新成功" });
    }
  }

  if (parts[1] === "posts") {
    if (parts[2] === "count" && method === "GET") {
      const status = url.searchParams.get("status");
      return send(res, 200, { count: state.posts.filter((post) => !status || post.status === status).length });
    }
    if (!parts[2] && method === "GET") {
      const status = url.searchParams.get("status") || "published";
      const category = url.searchParams.get("category");
      const tag = url.searchParams.get("tag");
      let rows = state.posts.filter((post) => (!status || post.status === status) && (!category || post.category === category || categories().find((item) => item.slug === category)?.name === post.category) && (!tag || post.tags.includes(tag)));
      rows.sort((a, b) => Number(b.is_pinned) - Number(a.is_pinned) || new Date(b.published_at) - new Date(a.published_at));
      return send(res, 200, pagination(url, rows).map((post) => postOut(post)));
    }
    if (parts[2] === "detail" && method === "GET") {
      const post = findPost(parts[3]);
      if (!post) fail(404, "文章不存在");
      post.views += 1;
      await persist();
      return send(res, 200, postOut(post, true));
    }
    if (parts[3] === "like" || parts[3] === "unlike") {
      const post = findPost(parts[2]);
      if (!post || method !== "POST") fail(404, "文章不存在");
      post.likes = Math.max(0, post.likes + (parts[3] === "unlike" ? -1 : 1));
      await persist();
      return send(res, 200, { likes: post.likes });
    }
    if (method === "GET") {
      const post = findPost(parts[2]);
      if (!post) fail(404, "文章不存在");
      if (post.status !== "published" && !currentUser(req)) fail(404, "文章不存在");
      post.views += 1;
      await persist();
      return send(res, 200, postOut(post, true));
    }
  }

  if (parts[1] === "categories" && method === "GET") return send(res, 200, categories());
  if (parts[1] === "tags" && method === "GET") {
    const tags = [...new Set(state.posts.flatMap((post) => post.tags || []))];
    return send(res, 200, tags.map((name, id) => ({ id: id + 1, name, slug: name })));
  }
  if (parts[1] === "bookmarks" && method === "GET") return send(res, 200, state.bookmarks);
  if (parts[1] === "friend-links" && method === "GET") return send(res, 200, state.friendLinks);
  if (parts[1] === "projects" && method === "GET") return send(res, 200, state.projects);
  if (parts[1] === "objects" && method === "GET") return send(res, 200, state.objects);
  if (parts[1] === "site-config" && method === "GET") return send(res, 200, state.siteConfig);

  if (parts[1] === "comments") {
    if (parts[2] === "post" && method === "GET") return send(res, 200, tree(state.comments.filter((item) => item.post_id === Number(parts[3])), "parent_id"));
    if (method === "POST" && !parts[2]) {
      const post = findPost(body.post_id);
      if (!post) fail(404, "文章不存在");
      const content = String(body.content || "").trim();
      if (!content || content.length > 2000) fail(422, "评论内容不能为空或过长");
      if (body.parent_id && !state.comments.some((item) => item.id === Number(body.parent_id))) fail(404, "被回复的评论不存在");
      const user = optionalUser(req);
      const comment = { id: nextId(state.comments), post_id: Number(body.post_id), parent_id: body.parent_id ? Number(body.parent_id) : null, user_id: user?.id || null, guest_name: user ? "" : String(body.guest_name || "").trim(), content, likes: 0, status: profanityHits(`${content} ${body.guest_name || ""}`).length ? "pending" : "approved", ip: clientIp(req), created_at: nowIso() };
      state.comments.push(comment);
      await persist();
      return send(res, 201, tree([comment], "parent_id")[0] || { ...comment, pending_review: true, author: author(comment.user_id, comment.guest_name), replies: [] });
    }
    if (method === "POST" && (parts[3] === "like" || parts[3] === "unlike")) {
      const item = state.comments.find((row) => row.id === Number(parts[2]));
      if (!item) fail(404, "评论不存在");
      item.likes = Math.max(0, item.likes + (parts[3] === "unlike" ? -1 : 1));
      await persist();
      return send(res, 200, tree([item], "parent_id")[0]);
    }
  }

  if (parts[1] === "messages") {
    if (parts[2] === "count" && method === "GET") return send(res, 200, { count: state.messages.filter((item) => item.status === "approved" && !item.parent_id).length });
    if (!parts[2] && method === "GET") return send(res, 200, pagination(url, tree(state.messages, "parent_id")));
    if (!parts[2] && method === "POST") {
      const content = String(body.content || "").trim();
      if (!content || content.length > 2000) fail(422, "留言内容不能为空或过长");
      if (body.parent_id && !state.messages.some((item) => item.id === Number(body.parent_id))) fail(404, "被回复的留言不存在");
      const user = optionalUser(req);
      const hits = profanityHits(`${content} ${body.guest_name || ""}`);
      const item = { id: nextId(state.messages), user_id: user?.id || null, parent_id: body.parent_id ? Number(body.parent_id) : null, guest_name: user ? "" : String(body.guest_name || "").trim(), content, ip: clientIp(req), status: hits.length ? "pending" : "approved", likes: 0, created_at: nowIso(), ...(hits.length ? { moderation_reason: `命中敏感词：${hits.slice(0, 3).join("、")}` } : {}) };
      state.messages.push(item);
      await persist();
      return send(res, 201, tree([item], "parent_id")[0] || { ...item, pending_review: true, author: author(item.user_id, item.guest_name), replies: [] });
    }
    if (parts[3] === "like" || parts[3] === "unlike") {
      const item = state.messages.find((row) => row.id === Number(parts[2]));
      if (!item) fail(404, "留言不存在");
      item.likes = Math.max(0, item.likes + (parts[3] === "unlike" ? -1 : 1));
      await persist();
      return send(res, 200, tree([item], "parent_id")[0]);
    }
  }

  if (parts[1] === "chatters") {
    if (parts[2] === "count" && method === "GET") {
      const status = url.searchParams.get("status") || "published";
      return send(res, 200, { count: state.chatters.filter((item) => !status || item.status === status).length });
    }
    if (!parts[2] && method === "GET") {
      const status = url.searchParams.get("status") || "published";
      const rows = state.chatters.filter((item) => !status || item.status === status).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      return send(res, 200, pagination(url, rows));
    }
    if (parts[2] === "comments" && parts[3] === "admin" && method === "GET") return send(res, 200, tree(state.chatterComments, "parent_id"));
    if (parts[2] === "comments" && !parts[3] && method === "POST") {
      const chatter = state.chatters.find((item) => item.id === Number(body.chatter_id));
      if (!chatter) fail(404, "说说不存在");
      const content = String(body.content || "").trim();
      if (!content || content.length > 2000) fail(422, "评论内容不能为空或过长");
      const user = optionalUser(req);
      const item = { id: nextId(state.chatterComments), chatter_id: chatter.id, parent_id: body.parent_id ? Number(body.parent_id) : null, user_id: user?.id || null, guest_name: user ? "" : String(body.guest_name || "").trim(), content, likes: 0, status: profanityHits(`${content} ${body.guest_name || ""}`).length ? "pending" : "approved", ip: clientIp(req), created_at: nowIso() };
      state.chatterComments.push(item);
      chatter.comments_count = Number(chatter.comments_count || 0) + 1;
      await persist();
      return send(res, 201, tree([item], "parent_id")[0] || { ...item, pending_review: true, author: author(item.user_id, item.guest_name), replies: [] });
    }
    if (parts[2] === "comments" && (parts[4] === "like" || parts[4] === "unlike") && method === "POST") {
      const item = state.chatterComments.find((row) => row.id === Number(parts[3]));
      if (!item) fail(404, "评论不存在");
      item.likes = Math.max(0, item.likes + (parts[4] === "unlike" ? -1 : 1));
      await persist();
      return send(res, 200, tree([item], "parent_id")[0]);
    }
    if (parts[3] === "comments" && method === "GET") return send(res, 200, tree(state.chatterComments.filter((item) => item.chatter_id === Number(parts[2])), "parent_id"));
    if ((parts[3] === "like" || parts[3] === "unlike") && method === "POST") {
      const item = state.chatters.find((row) => row.id === Number(parts[2]));
      if (!item) fail(404, "说说不存在");
      item.likes = Math.max(0, item.likes + (parts[3] === "unlike" ? -1 : 1));
      await persist();
      return send(res, 200, { likes: item.likes });
    }
    if (method === "GET") {
      const item = state.chatters.find((row) => row.id === Number(parts[2]));
      if (!item) fail(404, "说说不存在");
      return send(res, 200, item);
    }
    if (!parts[2] && method === "POST") {
      const item = { id: nextId(state.chatters), content: String(body.content || "").trim(), images: Array.isArray(body.images) ? body.images : [], mood: String(body.mood || ""), likes: 0, comments_count: 0, status: String(body.status || "draft"), created_at: nowIso(), updated_at: nowIso() };
      if (!item.content) fail(422, "内容不能为空");
      state.chatters.push(item);
      await persist();
      return send(res, 201, item);
    }
  }

  if (parts[1] === "albums") {
    if (!parts[2] && method === "GET") {
      const albums = [...state.albums].sort((a, b) => Number(a.sort || 0) - Number(b.sort || 0)).map((album) => ({ ...album, photo_count: state.photos.filter((photo) => photo.album_id === album.id).length || album.photo_count || 0 }));
      return send(res, 200, albums);
    }
    if (parts[3] === "photos" && method === "GET") return send(res, 200, state.photos.filter((photo) => photo.album_id === Number(parts[2])).sort((a, b) => Number(a.sort || 0) - Number(b.sort || 0)));
    if (method === "GET") {
      const album = state.albums.find((item) => item.id === Number(parts[2]));
      if (!album) fail(404, "相册不存在");
      return send(res, 200, album);
    }
  }

  if (url.pathname === "/api/visitors/recent" && method === "GET") return send(res, 200, publicRecentVisitors());

  if (parts[1] === "visitors") {
    if (parts[2] === "record" && method === "POST") {
      const visitPath = String(req.headers["x-path"] || "/");
      state.visitors.total = Number(state.visitors.total || 0) + 1;
      state.visitors.paths[visitPath] = Number(state.visitors.paths[visitPath] || 0) + 1;
      state.visitors.last_visit_at = nowIso();
      const heartbeat = trackHeartbeat(req, { path: visitPath, session_id: body.session_id });
      await persist();
      return send(res, 200, { code: 0, data: { total: state.visitors.total, ...heartbeat } });
    }
    if (parts[2] === "location" && method === "GET") return send(res, 200, { code: 0, data: { city: "", region: "", country: "" } });
    if ((parts[2] === "stats" || parts[2] === "count") && method === "GET") return send(res, 200, { total: state.visitors.total, paths: state.visitors.paths, last_visit_at: state.visitors.last_visit_at });
  }

  if (parts[1] === "auto-order") {
    if (parts[2] === "setting" && method === "GET") return send(res, 200, state.autoOrder.setting);
    if (parts[2] === "setting" && method === "PUT") {
      requireOwner(req);
      state.autoOrder.setting = { ...state.autoOrder.setting, ...body };
      await persist();
      return send(res, 200, state.autoOrder.setting);
    }
    if (parts[2] === "stats" && method === "GET") return send(res, 200, autoStats());
    if (parts[2] === "orders" && method === "GET") {
      const status = url.searchParams.get("status");
      const rows = state.autoOrder.orders.filter((order) => !status || String(order.status).toUpperCase() === String(status).toUpperCase()).sort((a, b) => new Date(b.open_at) - new Date(a.open_at));
      return send(res, 200, rows.slice(0, 500));
    }
    if (parts[2] === "reset" && method === "POST") {
      requireOwner(req);
      state.autoOrder.orders = [];
      await persist();
      return send(res, 200, autoStats());
    }
    if (parts[2] === "turbofollow" && parts[3] === "status" && method === "GET") return send(res, 200, { configured: false, connection: { ok: false, configured: false, error: "本地恢复模式未配置 TurboFollow" }, base_url: "" });
    if (parts[2] === "model-accuracy" && method === "GET") return send(res, 200, []);
    if (parts[2] === "consensus" && method === "GET") return send(res, 200, consensus());
    if (parts[2] === "strategy-backtest" && method === "GET") return send(res, 200, { follow: { pnl_units: 0, samples: 0, win_rate: 0, wins: 0, losses: 0 }, fade: { pnl_units: 0, samples: 0, win_rate: 0, wins: 0, losses: 0 }, recent_signals: [] });
    if (parts[2] === "manual" && method === "POST") {
      requireOwner(req);
      const symbol = String(body.symbol || "").toUpperCase();
      const direction = String(body.direction || "").toUpperCase();
      const amount = Number(body.amount);
      const interval = String(body.interval || "5m");
      if (!["BTCUSDT", "ETHUSDT"].includes(symbol) || !["UP", "DOWN"].includes(direction) || !["3m", "5m", "10m"].includes(interval) || !Number.isFinite(amount) || amount < 2) fail(400, "手动订单参数不正确");
      const open = nowIso();
      const due = new Date(Date.now() + Number(interval.slice(0, -1)) * 60 * 1000).toISOString();
      const order = { id: nextId(state.autoOrder.orders), run_id: nextId(state.autoOrder.orders), symbol, interval, side: direction, mode: state.autoOrder.setting.mode, leverage: Number(state.autoOrder.setting.leverage || 1), entry_price: 0, quantity: 0, notional: amount, margin: amount, confidence: null, prob: null, status: "OPEN", open_at: open, due_at: due, close_price: null, close_at: null, pnl: null, pnl_pct: null, close_reason: "" };
      state.autoOrder.orders.push(order);
      await persist();
      return send(res, 201, order);
    }
  }

  return send(res, 404, { detail: "Not found" });
}

function authPayload(user) {
  const roles = rolesOf(user);
  const token = createToken({ sub: user.username, admin: roles.includes("admin"), roles });
  return {
    code: 0,
    message: "success",
    data: {
      accessToken: token,
      refreshToken: "",
      expires: new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString(),
      avatar: user.avatar || "",
      username: user.username,
      nickname: user.nickname || user.username,
      roles,
      permissions: roles.includes("admin") ? ["forum:manage"] : ["forum:read"],
    },
  };
}

async function boot() {
  const seed = await readJson(SEED_FILE, { posts: [], chatters: [], albums: [], photos: [] });
  const cache = await readJson(CACHE_FILE, { posts: [], albums: [] });
  const existing = await readJson(DATA_FILE, null);
  state = existing ? normalizeState(existing, {}) : normalizeState(seed, cache);
  if (!existing) await persist();
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => sendError(res, error));
  });
  server.listen(PORT, HOST, () => {
    console.log(`duyuuu-api listening on http://${HOST}:${PORT}`);
    console.log(`storage: ${DATA_FILE}`);
    console.log(`posts: ${state.posts.length}, albums: ${state.albums.length}, photos: ${state.photos.length}`);
  });
}

boot().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
