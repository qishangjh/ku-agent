import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src/main.js", import.meta.url), "utf8");

function extractFunction(name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, `missing source function: ${name}`);
  const open = source.indexOf("{", start);
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false, template = false;
  for (let i = open; i < source.length; i++) {
    const c = source[i], n = source[i + 1];
    if (lineComment) { if (c === "\n") lineComment = false; continue; }
    if (blockComment) { if (c === "*" && n === "/") { blockComment = false; i++; } continue; }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (c === "\\") { escaped = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "/" && n === "/") { lineComment = true; i++; continue; }
    if (c === "/" && n === "*") { blockComment = true; i++; continue; }
    if (c === "\"" || c === "'" || c === "`") { quote = c; continue; }
    if (c === "{") depth++;
    if (c === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error("unterminated function: " + name);
}

function loadFunction(name, context = {}) {
  const sandbox = { ...context };
  vm.createContext(sandbox);
  vm.runInContext(extractFunction(name) + `; globalThis.__tested = ${name};`, sandbox);
  return sandbox.__tested;
}

const clip = (v, n) => String(v ?? "").slice(0, n);
const num = (v, fallback) => Number.isFinite(Number(v)) ? Number(v) : fallback;
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

test("searchMemoryFacts rejects zero-hit facts even when pinned/high-importance", () => {
  const search = loadFunction("searchMemoryFacts");
  const facts = [
    { id: "a", content: "喜欢蓝色", category: "preference", tags: [], status: "active", pinned: true, importance: 5, confidence: 1 },
    { id: "b", content: "项目使用 Obsidian", category: "project", tags: [], status: "active", pinned: false, importance: 5, confidence: 1 },
  ];
  assert.deepEqual(Array.from(search(facts, "🧪乱码XYZ不存在")), []);
});

test("searchMemoryFacts still recalls Chinese bigram matches and excludes deleted facts", () => {
  const search = loadFunction("searchMemoryFacts");
  const facts = [
    { id: "cn", content: "正在开发星舰计划", category: "project", tags: [], status: "active", pinned: false, importance: 3, confidence: 0.8 },
    { id: "deleted", content: "星舰计划", category: "project", tags: [], status: "deleted", pinned: true, importance: 5, confidence: 1 },
  ];
  const found = Array.from(search(facts, "星舰"));
  assert.deepEqual(found.map(x => x.id), ["cn"]);
});

test("sanitizeSettings tolerates profiles containing null and arrays", () => {
  const defaults = {
    language: "auto", baseUrl: "https://api.deepseek.com", apiKey: "", chatModel: "deepseek-flash",
    embeddingModel: "embed", embeddingBaseUrl: "", embeddingApiKey: "", maxInputTokens: 32000,
    maxOutputTokens: 8192, topK: 8, temperature: 0.3, excludeFolders: [], autoOrganizeFolders: [],
    similarityThreshold: 0.55, contextBudgetTokens: 3500, embedBatchSize: 16, embedQueryPrefix: "",
    thinkingBudget: 2048, autoOpenSidebar: false
  };
  const defaultProfile = { id: "default", name: "deepseek" };
  const sanitize = loadFunction("sanitizeSettings", {
    defaultSettings: () => ({ ...defaults, profiles: [defaultProfile], activeProfileId: "default", defaultProfileId: "default", history: [], sessionId: "", memoryNotes: true, memoryFolder: "记忆", agentReasoningEffort: "auto", inboxFolder: "收集箱" }),
    XI_DEFAULTS: defaults, PROFILE_DEFAULTS: { autoApprove: false }, MEMORY_FOLDER: "记忆",
    normalizeBaseUrl: x => String(x || "").replace(/\/$/, ""), normalizeFolder: x => String(x || ""),
    int: (v, d, min, max) => Math.min(max, Math.max(min, Number.isFinite(Number(v)) ? Number(v) : d)),
    num, bool: (v, d) => typeof v === "boolean" ? v : d,
    reconcileProviderIds: () => {}, migrateStarterAgent: () => {}
  });
  const result = sanitize({ profiles: [null, [], "bad"] });
  assert.equal(result.profiles.length, 1);
  assert.equal(result.profiles[0].id, "default");
  const mixed = sanitize({ profiles: [null, { id: "valid", name: "valid", autoApprove: false }] });
  assert.equal(mixed.profiles.length, 1);
  assert.equal(mixed.profiles[0].id, "valid");
  assert.equal(mixed.profiles[0].autoApprove, false);
});

test("parseMemoryData migrates legacy session arrays without losing sessions", () => {
  const normalizeSessions = loadFunction("normalizeMemorySessions", { clip, num });
  const normalizeFacts = loadFunction("normalizeMemoryFacts", { clip, num, clamp });
  const parse = loadFunction("parseMemoryData", { normalizeMemorySessions: normalizeSessions, normalizeMemoryFacts: normalizeFacts });
  const legacy = [{ session: "s1", title: "legacy", points: [{ q: "hello", a: "world" }] }];
  const result = parse("<!-- memory:data\n" + JSON.stringify(legacy) + "\n-->");
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].session, "s1");
  assert.deepEqual(Array.from(result.facts), []);
});

test("parseMemoryData fails closed on malformed, missing and unsupported data", () => {
  const normalizeSessions = loadFunction("normalizeMemorySessions", { clip, num });
  const normalizeFacts = loadFunction("normalizeMemoryFacts", { clip, num, clamp });
  const parse = loadFunction("parseMemoryData", { normalizeMemorySessions: normalizeSessions, normalizeMemoryFacts: normalizeFacts });
  assert.throws(() => parse("no data block"), /missing/);
  assert.throws(() => parse("<!-- memory:data\n{broken}\n-->"), /invalid/);
  assert.throws(() => parse("<!-- memory:data\n" + JSON.stringify({ schemaVersion: 999, sessions: [], facts: [] }) + "\n-->"), /unsupported/);
});

test("deleted memory facts remain tombstones after normalization", () => {
  const normalize = loadFunction("normalizeMemoryFacts", { clip, num, clamp });
  const facts = normalize([{ id: "gone", content: "deleted fact", status: "deleted" }]);
  assert.equal(facts[0].status, "deleted");
});
