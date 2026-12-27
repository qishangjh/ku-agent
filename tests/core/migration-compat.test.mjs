import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createSourceLoader } from "../helpers/load-source.js";

const { api, load } = createSourceLoader(fileURLToPath(new URL("../../src/main.js", import.meta.url)), {
  window: { setTimeout, clearTimeout },
  console: { ...console, error: () => {}, warn: () => {} },
  btoa: (s) => Buffer.from(s, "binary").toString("base64"),
  atob: (s) => Buffer.from(s, "base64").toString("binary"),
});
load("XI_DEFAULTS"); // spread-only reference is not picked up by the generic loader's identifier regex

const SAMPLES = {
  "1.0.1": { language: "auto", baseUrl: "https://api.deepseek.com/v1", apiKey: "", chatModel: "deepseek-chat", maxInputTokens: 12000, similarityThreshold: 0.82 },
  "1.1.0": {
    language: "zh", baseUrl: "https://api.deepseek.com/v1", apiKey: "",
    profiles: [{ id: "p1", name: "deepseek", providerId: "deepseek", model: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", apiKey: "" }],
    activeProfileId: "p1", memoryNotes: true, memoryFolder: "KU Agent",
    settingsVersion: 3,
  },
  "1.2.0": {
    language: "zh", baseUrl: "https://api.deepseek.com/v1", apiKey: "",
    profiles: [{ id: "p2", name: "deepseek", providerId: "deepseek", model: "deepseek-flash", baseUrl: "https://api.deepseek.com/v1", apiKey: "", autoApprove: false }],
    activeProfileId: "p2", defaultProfileId: "p2", memoryLayout: "by-type", memoryFolder: "", memoryExtract: true,
    settingsVersion: 5,
  },
  "1.3.0": {
    language: "zh", baseUrl: "https://api.deepseek.com/v1", apiKey: "",
    profiles: [{ id: "p3", name: "qwen", providerId: "qwen", model: "qwen3.8-flash", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: "" }],
    activeProfileId: "p3", defaultProfileId: "p3",
    hybrid: { enabled: true, bm25Weight: 2, vectorWeight: 0.5 },
    router: { enabled: true, rules: [{ id: "r1", when: { contains: ["重构"] }, target: { profileId: "p3" } }], fallbackChain: ["p3"] },
    memoryLayers: { enabled: true, budgetTokens: 800 },
    okfExportDir: "06-Exports/OKF-Bundles/core-v2", lightweightIndex: true,
    settingsVersion: 5,
  },
};

test("settings migration: 1.0.1 → 1.3.0 keeps user fields and seeds core v2 defaults", () => {
  for (const [version, raw] of Object.entries(SAMPLES)) {
    const s = api.sanitizeSettings(raw);
    assert.equal(s.language, raw.language, `${version}: language preserved`);
    assert.equal(s.baseUrl, raw.baseUrl, `${version}: baseUrl preserved`);
    assert.ok(s.profiles && s.profiles.length >= 1, `${version}: profiles present`);
    assert.equal(typeof s.hybrid.enabled, "boolean", `${version}: hybrid seeded`);
    assert.equal(typeof s.router.enabled, "boolean", `${version}: router seeded`);
    assert.equal(typeof s.memoryLayers.enabled, "boolean", `${version}: memoryLayers seeded`);
    assert.equal(s.okfExportDir, "06-Exports/OKF-Bundles/core-v2", `${version}: safe OKF export dir`);
    assert.equal(typeof s.lightweightIndex, "boolean", `${version}: lightweightIndex seeded`);
  }
  // 1.0.1 legacy similarity 0.82 migrates to modern default
  assert.equal(api.sanitizeSettings(SAMPLES["1.0.1"]).similarityThreshold, 0.55);
  // 1.3.0 custom values survive
  const cur = api.sanitizeSettings(SAMPLES["1.3.0"]);
  assert.equal(cur.hybrid.bm25Weight, 2);
  assert.equal(cur.router.rules.length, 1);
  assert.equal(cur.memoryLayers.budgetTokens, 800);
  assert.equal(cur.lightweightIndex, true);
  // legacy default export dir is migrated away from latest/
  assert.equal(api.sanitizeSettings({ okfExportDir: "06-Exports/OKF-Bundles/latest" }).okfExportDir, "06-Exports/OKF-Bundles/core-v2");
});

test("settings migration: malformed router rules are dropped, valid profiles remain", () => {
  const s = api.sanitizeSettings({
    profiles: [null, [], { id: "ok", name: "ok" }],
    router: { enabled: true, rules: [null, { id: "x" }, { id: "good", target: { profileId: "ok" } }], fallbackChain: ["ok", 42] },
  });
  assert.equal(s.profiles.length, 1);
  assert.equal(s.router.rules.length, 1);
  assert.equal(s.router.rules[0].id, "good");
  assert.deepEqual(s.router.fallbackChain, ["ok"]);
});

test("memory migration: legacy bare session array and schema-v2 data", () => {
  const wrap = (obj) => `<!-- memory:data\n${JSON.stringify(obj)}\n-->`;
  const legacy = api.parseMemoryData(wrap([{ id: "s1", session: "旧会话", ts: 1700000000000 }]));
  assert.equal(legacy.schemaVersion, 2);
  assert.equal(legacy.sessions.length, 1);
  assert.equal(legacy.facts.length, 0);
  const v2 = api.parseMemoryData(wrap({ schemaVersion: 2, sessions: [], facts: [{ id: "mf_1", content: "偏好本地模型", category: "偏好" }] }));
  assert.equal(v2.facts[0].category, "偏好");
  assert.throws(() => api.parseMemoryData(wrap({ schemaVersion: 99, sessions: [], facts: [] })));
});

test("cache.json v1 payload: hashed + legacy offset chunk ids load without data loss", () => {
  const idx = new api.VaultIndex();
  const store = new api.VectorStore();
  const payload = {
    version: 1,
    embeddingModel: "embed",
    index: {
      notes: {
        "a.md": { mtime: 1, hash: "h1", chunkIds: ["a.md#abc", "a.md#0"] },
      },
      chunks: {
        "a.md#abc": { id: "a.md#abc", path: "a.md", heading: "标题", text: "混合检索内容" },
        "a.md#0": { id: "a.md#0", path: "a.md", heading: "", text: "旧偏移块" },
      },
    },
    vectors: { model: "embed", dim: 2, vectors: { "a.md#abc": api.encodeVector([0.1, 0.2]) } },
  };
  idx.fromJSON(payload.index);
  store.fromJSON(payload.vectors);
  assert.equal(idx.chunks.size, 2);
  assert.equal(store.vectors.size, 1);
  assert.equal(store.get("a.md#abc")[0].toFixed(1), "0.1");
});
