/* Reproducible local smoke test for Duyu Chat video routing. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const apiSource = path.join(workspace, "api", "duyuuu-api.mjs");
const tempBase = process.env.DUYU_TEST_TMP || os.tmpdir();
const secret = "duyu-local-smoke-secret";

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => { server.once("error", reject); server.once("listening", resolve); });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function spawnNode(args, cwd, env, logPath) {
  const fs = requireFs();
  const fd = fs.openSync(logPath, "a");
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", fd, fd], windowsHide: true });
  fs.closeSync(fd);
  return child;
}

function requireFs() { return importFs; }
import * as importFs from "node:fs";

async function requestJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(7000) });
  return { response, payload: await response.json() };
}

async function waitForHealth(origin, child, label) {
  for (let i = 0; i < 60; i += 1) {
    if (child.exitCode !== null) throw new Error(`${label} process exited with ${child.exitCode}`);
    try { const { response, payload } = await requestJson(`${origin}/api/health`); if (response.ok) return payload; } catch { /* retry local startup */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label} did not become healthy`);
}

function mockSource() {
  return [
    "import http from \"node:http\";",
    "let polls=0; const observations={auth:[],body:[]};",
    "const server=http.createServer(async(req,res)=>{const chunks=[];for await(const c of req)chunks.push(c);res.setHeader(\"content-type\",\"application/json\");res.setHeader(\"connection\",\"close\");",
    "if(req.url===\"/__health\"||req.url===\"/api/health\"){res.end(JSON.stringify({status:\"ok\",ok:true}));return;}",
    "if(req.method===\"POST\"&&req.url===\"/v1/videos\"){observations.auth.push(req.headers.authorization||\"\");const body=JSON.parse(Buffer.concat(chunks).toString());observations.body.push(body);if(req.headers.authorization!==`Bearer ${process.env.MOCK_KEY}`){res.statusCode=401;res.end(JSON.stringify({error:{message:\"bad key\"}}));return;}if(body.model!==\"mock-model\"||body.seconds!==5){res.statusCode=422;res.end(JSON.stringify({error:{message:\"bad body\"}}));return;}res.statusCode=202;res.end(JSON.stringify({id:\"provider-id-private\",status:\"queued\",progress:0}));return;}",
    "if(req.method===\"GET\"&&req.url===\"/v1/videos/provider-id-private\"){polls++;res.end(JSON.stringify(polls===1?{id:\"provider-id-private\",status:\"running\",progress:37}:{id:\"provider-id-private\",status:\"completed\",progress:100,output_url:\"https://media.example.invalid/result.mp4\"}));return;}",
    "if(req.url===\"/__observations\"){res.end(JSON.stringify({...observations,polls}));return;}res.statusCode=404;res.end(JSON.stringify({detail:\"not found\"}));});",
    "server.listen(Number(process.env.MOCK_PORT),\"127.0.0.1\");",
  ].join("\n");
}

async function main() {
  await mkdir(tempBase, { recursive: true });
  const temp = await mkdtemp(path.join(tempBase, "duyu-api-video-"));
  const children = [];
  try {
    await mkdir(path.join(temp, "lib"), { recursive: true });
    await mkdir(path.join(temp, "data"), { recursive: true });
    await copyFile(apiSource, path.join(temp, "server.mjs"));
    await writeFile(path.join(temp, "data", "seed.json"), "{}\n", "utf8");
    await writeFile(path.join(temp, "lib", "forum.mjs"), "export const DEFAULT_FORUM_CATEGORIES=[];export function normalizeForumState(s){s.forum??={categories:[],topics:[],replies:[]};return s;}export function sortTopics(x){return x;}\n", "utf8");
    await writeFile(path.join(temp, "lib", "roles.mjs"), "export function rolesOf(u){return u?.is_admin?[\"admin\"]:[\"member\"];}export function canManageForum(u){return Boolean(u?.is_admin);}export function canManageSite(u){return Boolean(u?.is_admin);}\n", "utf8");
    const mockPort = await freePort();
    const apiPort = await freePort();
    await writeFile(path.join(temp, "mock.mjs"), mockSource(), "utf8");
    const mockEnv = { ...process.env, MOCK_PORT: String(mockPort), MOCK_KEY: secret };
    const mock = spawnNode(["mock.mjs"], temp, mockEnv, path.join(temp, "mock.log"));
    children.push(mock);
    const apiEnv = { ...process.env, HOST: "127.0.0.1", PORT: String(apiPort), DATA_FILE: path.join(temp, "data", "state.json"), AUTH_SECRET: "local-test-auth", AI_VIDEO_API_KEY: secret, AI_VIDEO_BASE_URL: `http://127.0.0.1:${mockPort}/v1`, AI_VIDEO_MODEL: "mock-model", AI_VIDEO_TIMEOUT_MS: "5000", AI_VIDEO_POLL_MIN_INTERVAL_MS: "1000" };
    const api = spawnNode(["server.mjs"], temp, apiEnv, path.join(temp, "api.log"));
    children.push(api);
    const mockOrigin = `http://127.0.0.1:${mockPort}`;
    const apiOrigin = `http://127.0.0.1:${apiPort}`;
    await waitForHealth(mockOrigin, mock, "mock provider");
    await waitForHealth(apiOrigin, api, "Duyu API");

    const configResult = await requestJson(`${apiOrigin}/api/ai/config`);
    assert.equal(configResult.payload.video_configured, true);
    assert.equal(configResult.payload.video_model, "mock-model");
    assert.equal(configResult.payload.video_status, "configured");
    assert.equal(JSON.stringify(configResult.payload).includes(secret), false);

    const invalid = await requestJson(`${apiOrigin}/api/ai/video`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "bad", duration: 999, size: "1280x720" }) });
    assert.equal(invalid.response.status, 422);
    let observations = (await requestJson(`${mockOrigin}/__observations`)).payload;
    assert.equal(observations.body.length, 0, "invalid input must fail before forwarding");

    const created = await requestJson(`${apiOrigin}/api/ai/video`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "a paper lantern crossing a quiet river", duration: 5, size: "1280x720" }) });
    assert.equal(created.response.status, 202);
    assert.equal(created.payload.code, 0);
    const localId = created.payload.data.id;
    assert.match(localId, /^[0-9a-f-]{36}$/i);
    assert.notEqual(localId, "provider-id-private");
    assert.equal(created.payload.data.status, "queued");
    assert.equal(JSON.stringify(created.payload).includes(secret), false);
    observations = (await requestJson(`${mockOrigin}/__observations`)).payload;
    assert.deepEqual(observations.auth, [`Bearer ${secret}`]);
    assert.deepEqual(observations.body, [{ model: "mock-model", prompt: "a paper lantern crossing a quiet river", seconds: 5, size: "1280x720" }]);

    const running = (await requestJson(`${apiOrigin}/api/ai/video/${localId}`)).payload.data;
    assert.equal(running.status, "running");
    assert.equal(running.progress, 37);
    const throttled = (await requestJson(`${apiOrigin}/api/ai/video/${localId}`)).payload.data;
    assert.equal(throttled.status, "running");
    observations = (await requestJson(`${mockOrigin}/__observations`)).payload;
    assert.equal(observations.polls, 1, "rapid polling must not fan out to upstream");
    await new Promise((resolve) => setTimeout(resolve, 1050));
    const completed = (await requestJson(`${apiOrigin}/api/ai/video/${localId}`)).payload.data;
    assert.equal(completed.status, "completed");
    assert.equal(completed.progress, 100);
    assert.equal(completed.output_url, "https://media.example.invalid/result.mp4");
    assert.equal(JSON.stringify(completed).includes("provider-id-private"), false);
    assert.equal(JSON.stringify(completed).includes(secret), false);

    const stored = await readFile(apiEnv.DATA_FILE, "utf8");
    const state = JSON.parse(stored);
    assert.equal(stored.includes(secret), false);
    assert.equal(stored.includes("a paper lantern crossing a quiet river"), false);
    assert.equal(state.aiVideoJobs.length, 1);
    assert.notEqual(state.aiVideoJobs[0].id, state.aiVideoJobs[0].upstream_id);

    const unsafePort = await freePort();
    const unsafeEnv = { ...apiEnv, PORT: String(unsafePort), DATA_FILE: path.join(temp, "data", "unsafe-state.json"), AI_VIDEO_BASE_URL: "http://remote-video.example.invalid/v1" };
    const unsafeApi = spawnNode(["server.mjs"], temp, unsafeEnv, path.join(temp, "unsafe-api.log"));
    children.push(unsafeApi);
    const unsafeOrigin = `http://127.0.0.1:${unsafePort}`;
    await waitForHealth(unsafeOrigin, unsafeApi, "unsafe-url config API");
    const unsafeConfig = (await requestJson(`${unsafeOrigin}/api/ai/config`)).payload;
    assert.equal(unsafeConfig.video_configured, false);
    assert.equal(unsafeConfig.video_status, "invalid_base_url");

    console.log(JSON.stringify({ ok: true, configured: true, invalidInput: 422, created: created.payload.data.status, polled: [running.status, completed.status], opaqueLocalJobId: true, noSecretOrPromptPersistence: true, rejectsRemoteHttp: true }, null, 2));
  } finally {
    for (const child of children) { if (child.exitCode === null && child.signalCode === null) child.kill(); }
    await new Promise((resolve) => setTimeout(resolve, 250));
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
