const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { VaultStore } = require("../../server/vault-store.js");
const { createMcpServer } = require("../../server/mcp-server.js");
const { createGateway } = require("../../server/gateway.js");

const ROOT = path.resolve(__dirname, "..", "..");

function makeTempVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ku-vault-"));
  fs.mkdirSync(path.join(dir, "03-Wiki"), { recursive: true });
  fs.mkdirSync(path.join(dir, "02-Memory", "Preferences"), { recursive: true });
  fs.writeFileSync(path.join(dir, "03-Wiki", "混合检索.md"),
    "---\ntype: Concept\ntitle: 混合检索\ndescription: BM25 与向量融合\ntags: [检索]\ngenerated:\n  by: human:tester\n  at: '2026-12-27'\nx-personal:\n  uid: u-hybrid\n  updated: '2026-12-27'\n---\n\n# 混合检索\nBM25 与向量召回通过 RRF 融合，并保留来源引用与可追溯性。\n");
  fs.writeFileSync(path.join(dir, "02-Memory", "Preferences", "自动沉淀.md"),
    "- 用户偏好本地离线运行，不强制依赖昂贵云端 API <!-- id=mf_1 · created=2026-12-27 · strength=95% · importance=3/5 · source=对话 -->\n");
  return dir;
}

test("VaultStore: incremental sync, offline search and path safety", async () => {
  const dir = makeTempVault();
  try {
    const store = new VaultStore({ root: dir });
    const first = await store.sync();
    assert.equal(first.notes, 2);
    assert.ok(first.chunks >= 2);
    assert.equal(store.memory.all().length, 1);
    const res = await store.search("BM25 RRF 来源引用", { topK: 3 });
    assert.ok(res.hits.length >= 1);
    assert.equal(res.hits[0].path, "03-Wiki/混合检索.md");
    assert.equal(res.citations[0].source, "03-Wiki/混合检索.md");
    assert.equal(store.getNote("../package.json"), null, "path traversal must be blocked");
    const second = await store.sync();
    assert.equal(second.notes, first.notes, "re-sync is idempotent");
    const afterResync = await store.search("BM25 RRF 来源引用", { topK: 3 });
    assert.ok(afterResync.hits[0].score > 0, "reused chunk IDs must remain resolvable after incremental sync");
    assert.equal(afterResync.citations[0].index, 1, "citation indices start at 1");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("MCP server: initialize, tools, resources, citations and read-only guard", async () => {
  const dir = makeTempVault();
  try {
    const store = new VaultStore({ root: dir, writeEnabled: false });
    const srv = createMcpServer(store);
    const init = await srv.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(init.result.serverInfo.name, "ku-agent-memory");
    assert.equal(init.result.protocolVersion, "2024-11-05");
    const list = await srv.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.ok(list.result.tools.some((t) => t.name === "ku_search"));
    const search = await srv.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ku_search", arguments: { query: "RRF 融合" } } });
    assert.equal(search.result.isError, undefined);
    const payload = JSON.parse(search.result.content[0].text);
    assert.ok(payload.hits.length >= 1);
    const mem = await srv.handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ku_memory_search", arguments: { query: "离线" } } });
    assert.ok(JSON.parse(mem.result.content[0].text).length >= 1);
    const denied = await srv.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ku_memory_add", arguments: { content: "测试写入" } } });
    assert.equal(denied.result.isError, true);
    const badNote = await srv.handleMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "ku_get_note", arguments: { path: "../../etc/passwd" } } });
    assert.equal(badNote.result.isError, true);
    const okf = await srv.handleMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ku_okf_export" } });
    assert.equal(JSON.parse(okf.result.content[0].text).ok, true);
    const resList = await srv.handleMessage({ jsonrpc: "2.0", id: 8, method: "resources/list" });
    assert.equal(resList.result.resources.length, 3);
    const resRead = await srv.handleMessage({ jsonrpc: "2.0", id: 9, method: "resources/read", params: { uri: "ku://status" } });
    assert.equal(JSON.parse(resRead.result.contents[0].text).service, "ku-agent-core");
    const unknown = await srv.handleMessage({ jsonrpc: "2.0", id: 10, method: "nope" });
    assert.equal(unknown.error.code, -32601);
    const noId = await srv.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(noId, null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("Gateway: REST endpoints, auth and write opt-in", async () => {
  const dir = makeTempVault();
  try {
    const store = new VaultStore({ root: dir, writeEnabled: true });
    const gw = createGateway(store, { token: "local-test-token" });
    const addr = await gw.start(0, "127.0.0.1");
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { authorization: "Bearer local-test-token" };
    const get = async (p) => {
      const r = await fetch(base + p, { headers });
      return { status: r.status, body: await r.json() };
    };
    assert.equal((await fetch(base + "/health")).status, 401);
    const health = await get("/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    const search = await get("/search?q=RRF%20%E8%9E%8D%E5%90%88");
    assert.ok(search.body.hits.length >= 1);
    const memory = await get("/memory?q=%E7%A6%BB%E7%BA%BF");
    assert.ok(memory.body.hits.length >= 1);
    const addRes = await fetch(base + "/memory", {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ content: "通过网关新增的一条长期偏好：喜欢本地模型", layer: "preference" }),
    });
    assert.equal(addRes.status, 201);
    const okf = await get("/okf/export");
    assert.equal(okf.body.ok, true);
    assert.ok(okf.body.knowledgeJsonl.includes("混合检索"));
    const routeRes = await fetch(base + "/model/route", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ task: "你好" }) });
    assert.equal(routeRes.status, 200);
    const planRes = await fetch(base + "/agent/plan", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ goal: "检索并总结混合检索" }) });
    assert.equal(planRes.status, 200);
    const execRes = await fetch(base + "/agent/execute", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ goal: "检索混合检索" }) });
    assert.equal(execRes.status, 200);
    const execBody = await execRes.json();
    assert.ok(["succeeded", "partial", "failed", "aborted"].includes(execBody.status));
    assert.equal((await get("/nonexistent")).status, 404);
    await gw.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: status and search subcommands work end-to-end", () => {
  const dir = makeTempVault();
  try {
    const cli = path.join(ROOT, "server", "cli.js");
    const status = JSON.parse(execFileSync(process.execPath, [cli, "status", "--vault", dir], { encoding: "utf8" }));
    assert.equal(status.notes, 2);
    const search = JSON.parse(execFileSync(process.execPath, [cli, "search", "--vault", dir, "--q", "RRF"], { encoding: "utf8" }));
    assert.ok(search.hits.length >= 1);
    const okfJsonl = execFileSync(process.execPath, [cli, "export-okf", "--vault", dir], { encoding: "utf8" }).trim().split("\n");
    assert.equal(okfJsonl.length, 2);
    assert.equal(JSON.parse(okfJsonl[0]).okf_version, "0.3");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("VaultStore: hydration keeps file status and parses % / n-of-N metadata", async () => {
  const dir = makeTempVault();
  try {
    const store = new VaultStore({ root: dir });
    await store.sync();
    const all = store.memory.all();
    assert.equal(all.length, 1);
    assert.equal(all[0].status, "draft", "hydration must not flag existing entries as review_required");
    assert.equal(all[0].confidence, 0.8, "missing confidence falls back to default");
    assert.equal(all[0].importance, 0.6);
    assert.equal(store.memory.detectConflicts().length, 0, "identical note line is not a conflict");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("VaultStore: appendMemory writes one line in vault format and is read-only by default", async () => {
  const dir = makeTempVault();
  try {
    const ro = new VaultStore({ root: dir });
    await ro.sync();
    assert.equal(ro.appendMemory({ content: "只读模式不应写入" }).ok, false);

    const store = new VaultStore({ root: dir, writeEnabled: true });
    await store.sync();
    const res = store.appendMemory({ content: "用户偏好用 Obsidian 存长期记忆。", layer: "preference", tags: ["记忆/偏好"] });
    assert.equal(res.ok, true);
    assert.equal(res.path, "02-Memory/Preferences/自动沉淀.md");
    const text = fs.readFileSync(path.join(dir, "02-Memory", "Preferences", "自动沉淀.md"), "utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.startsWith("- "));
    assert.equal(lines.length, 2, "append keeps the existing line and adds exactly one");
    assert.ok(lines[1].includes("<!-- id=mf_") && lines[1].includes("created=") && lines[1].includes("source="));
    assert.ok(!lines[1].includes("status="), "machine-written lines carry no status field");
    // 刚落的这一行立刻可被水合到（未 sync 之前 notes 里没有该文件）
    assert.ok(store.memory.all().some((m) => m.id === res.id), "append is immediately searchable via memory.all()");
    await store.sync();
    assert.equal(store.memory.all().length, 2);
    const idx = store.appendMemoryIndex(res.id);
    assert.equal(idx.ok, true);
    assert.equal(idx.path, "02-Memory/_索引.md");
    const indexText = fs.readFileSync(path.join(dir, "02-Memory", "_索引.md"), "utf8");
    assert.ok(indexText.includes("`" + res.id + "`"), "memory index row carries the new id");
    assert.equal(store.appendMemoryIndex(res.id).skipped, "exists", "same id is not indexed twice");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
