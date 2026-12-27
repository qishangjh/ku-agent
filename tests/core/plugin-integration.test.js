const test = require("node:test");
const assert = require("node:assert/strict");

// Minimal Obsidian host stubs so the bundled single-file plugin can be loaded in Node.
const Module = require("node:module");
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "obsidian") return {
    Plugin: global.Plugin, Modal: global.Modal, ItemView: global.ItemView,
    PluginSettingTab: global.PluginSettingTab, Notice: global.Notice, TFile: global.TFile,
    Platform: global.Platform, requestUrl: global.requestUrl, MarkdownView: class {},
    setIcon: () => {}, normalizePath: (p) => p,
  };
  return originalLoad.call(this, request, parent, isMain);
};
global.window = global;
global.Plugin = class Plugin {};
global.Modal = class Modal {};
global.ItemView = class ItemView {};
global.PluginSettingTab = class PluginSettingTab {};
global.Notice = class Notice {};
global.TFile = class TFile {};
global.Platform = { isMobile: false };
global.requestUrl = async () => ({ text: "", json: async () => ({}) });

const plugin = require("../../main.js");

test("bundled main.js exposes core v2 engine and preserves all v1 exports", () => {
  for (const key of [
    "STRINGS", "PROVIDERS", "defaultSettings", "sanitizeSettings", "Indexer", "VaultIndex",
    "VectorStore", "VaultToolExecutor", "chunkNote", "safeError", "isDangerousWrite",
    "OKF_SPEC_VERSION", "fromMarkdown", "toOkfRecord", "buildOkfBundle",
    "BM25Index", "HybridRetriever", "LayeredMemoryStore", "ModelRouter",
    "ToolPolicy", "TaskPlanner", "AgentRuntimeCore", "MultiAgentOrchestrator",
  ]) assert.ok(plugin[key] !== undefined, `missing export ${key}`);
});

test("settings sanitization preserves core v2 defaults and custom rules", () => {
  const s = plugin.sanitizeSettings({});
  assert.equal(s.hybrid.enabled, true);
  assert.equal(s.router.enabled, false);
  assert.equal(s.memoryLayers.enabled, true);
  const custom = plugin.sanitizeSettings({
    hybrid: { enabled: true, bm25Weight: 2, vectorWeight: 0.5 },
    router: { enabled: true, rules: [{ id: "r1", when: { contains: ["SQL"] }, target: { model: "deepseek-v4-pro" } }] },
  });
  assert.equal(custom.hybrid.bm25Weight, 2);
  assert.equal(custom.router.rules.length, 1);
  assert.equal(s.okfExportDir, "06-Exports/OKF-Bundles/core-v2");
  assert.equal(plugin.sanitizeSettings({ okfExportDir: "06-Exports/OKF-Bundles/latest" }).okfExportDir, "06-Exports/OKF-Bundles/core-v2");
  assert.equal(typeof plugin.KuAgentSettingTab.prototype.renderCoreSettings, "function", "Core v2 settings UI must be present");
  assert.equal(typeof plugin.KuAgentSettingTab.prototype.renderRouterRules, "function", "routing rules editor must be present");
});

test("Indexer.retrieve works offline with BM25-only (no embedding API key)", async () => {
  const settings = plugin.sanitizeSettings({});
  const fakePlugin = {
    settings,
    pluginDataPath: (n) => `.obsidian/plugins/ku-agent/${n}`,
    t: (k) => k,
    transportCfg: () => ({ baseUrl: "", apiKey: "", chatModel: "deepseek-flash", embeddingModel: "embed" }),
    lang: "zh",
  };
  const idx = Object.create(plugin.Indexer.prototype);
  idx.plugin = fakePlugin;
  idx.index = new plugin.VaultIndex();
  idx.store = new plugin.VectorStore();
  idx.vocabCache = null;
  idx.queryVectorCache = new Map();
  idx.hybridRetriever = null;
  idx.loaded = true;
  idx.ensureLoaded = async () => true;
  idx.index.sync([
    { path: "03-Wiki/混合检索.md", mtime: 1, content: "# 混合检索\nBM25 与向量结合，使用 RRF 融合排序，并保留来源引用。" },
    { path: "02-Memory/Preferences/自动沉淀.md", mtime: 1, content: "# 偏好\n用户偏好本地离线运行，不强制依赖昂贵云端 API。" },
  ], new Set(["03-Wiki/混合检索.md", "02-Memory/Preferences/自动沉淀.md"]));
  const res = await idx.retrieve("混合检索 RRF 来源引用", { topK: 3 });
  assert.equal(res.diagnostics.mode, "bm25-only");
  assert.ok(res.hits.length >= 1);
  assert.equal(res.hits[0].id, "03-Wiki/混合检索.md#" + res.hits[0].id.split("#")[1]);
  assert.equal(res.context.citations[0].source, "03-Wiki/混合检索.md");
  assert.ok(res.context.prompt.includes("混合检索"));
});

test("runtime.exportOkfBundle writes nested markdown paths without root artifacts", async () => {
  const settings = plugin.sanitizeSettings({});
  const dirs = new Set([""]);
  const files = new Map([
    ["03-Wiki/Decisions/单库.md", "---\ntype: Decision\ntitle: 单库决定\ndescription: 单库为真源\ntags: [架构]\nsources:\n  - resource: scope:对话\nx-personal:\n  uid: dec-1\n  updated: '2026-12-27'\n---\n\n# 单库决定\n正文。\n"],
    ["02-Memory/Preferences/自动沉淀.md", "- 偏好本地模型 <!-- id=mf_1 -->\n"],
  ]);
  const adapter = {
    async exists(p) { return dirs.has(p) || files.has(p); },
    async mkdir(p) {
      const parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
      if (!dirs.has(parent)) throw new Error("ENOENT: parent missing for " + p);
      if (files.has(p)) throw new Error("EISDIR: " + p);
      dirs.add(p);
    },
    async write(p, content) {
      const parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
      if (!dirs.has(parent)) throw new Error("ENOENT: parent missing for " + p);
      files.set(p, content);
    },
  };
  const fakePlugin = {
    settings,
    app: {
      vault: {
        configDir: ".obsidian",
        adapter,
        getMarkdownFiles: () => [...files.keys()].filter((k) => !k.startsWith(settings.okfExportDir + "/")).map((path) => ({ path, basename: path.split("/").pop().replace(/\.md$/, "") })),
        cachedRead: async (f) => files.get(typeof f === "string" ? f : f.path),
      },
    },
  };
  const runtime = Object.create(plugin.KuAgentRuntime.prototype);
  runtime.plugin = fakePlugin;
  const res = await runtime.exportOkfBundle();
  assert.equal(res.ok, true);
  assert.equal(res.entries, 2);
  const base = settings.okfExportDir;
  assert.ok(files.has(`${base}/manifest.json`));
  assert.ok(files.has(`${base}/knowledge.jsonl`));
  assert.ok(files.has(`${base}/markdown/03-Wiki/Decisions/单库.md`));
  assert.equal(JSON.parse(files.get(`${base}/manifest.json`)).entries[0].path, "03-Wiki/Decisions/单库.md");
  assert.equal([...files.keys()].filter((k) => /^ku-[a-z0-9]+\.md$/.test(k)).length, 0, "no root-level uid.md artifact");
  assert.equal([...dirs].filter((k) => /^ku-[a-z0-9]+\.md$/.test(k)).length, 0, "no root-level uid.md directory");
});

test("compat: encodeVector handles large dimensions without call-stack overflow", () => {
  for (const dim of [1536, 4096]) {
    const vec = new Float32Array(dim);
    for (let i = 0; i < dim; i++) vec[i] = (i % 100) / 100;
    const decoded = plugin.decodeVector(plugin.encodeVector(vec));
    assert.equal(decoded.length, dim);
    for (let i = 0; i < dim; i += 97) assert.ok(Math.abs(decoded[i] - vec[i]) < 1e-6);
  }
});

test("compat: withAbort releases immediately even when requestUrl ignores signal", async () => {
  const ctrl = new AbortController();
  const pending = plugin.withAbort(new Promise(() => {}), ctrl.signal);
  ctrl.abort();
  await assert.rejects(pending, (e) => e.name === "AbortError");
});

test("compat: copyText falls back to execCommand when clipboard API is unavailable", async () => {
  const originalClipboard = global.navigator.clipboard;
  const originalDocument = global.document;
  let copied = "";
  global.navigator.clipboard = undefined;
  global.document = {
    createElement: () => ({ style: {}, select() {}, remove() {}, set value(v) { copied = v; } }),
    body: { appendChild() {} },
    execCommand: (cmd) => cmd === "copy",
  };
  try {
    assert.equal(await plugin.copyText("偏好本地模型"), true);
    assert.equal(copied, "偏好本地模型");
  } finally {
    global.navigator.clipboard = originalClipboard;
    global.document = originalDocument;
  }
});
