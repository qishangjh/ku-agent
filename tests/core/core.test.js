const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const KM = require("../../src/core/knowledge-model.js");
const HR = require("../../src/core/hybrid-retrieval.js");
const ML = require("../../src/core/memory-layers.js");
const MR = require("../../src/core/model-router.js");
const AR = require("../../src/core/agent-runtime.js");

const coreDir = path.join(__dirname, "..", "..", "src", "core");

test("core modules are self-contained (no require / obsidian globals)", () => {
  const fs = require("node:fs");
  for (const name of ["knowledge-model", "hybrid-retrieval", "memory-layers", "model-router", "agent-runtime"]) {
    const code = fs.readFileSync(path.join(coreDir, name + ".js"), "utf8");
    assert.equal(/\brequire\s*\(/.test(code), false, `${name} must not call require()`);
    assert.equal(/\bwindow\.|\bdocument\./.test(code), false, `${name} must not use DOM globals`);
    assert.equal(/(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,})/.test(code), false, `${name} must not embed keys`);
  }
});

test("knowledge-model: Markdown <-> OKF roundtrip + strict validation", () => {
  const md = `---
type: Decision
title: 单库决策
description: Vault 单库为真源
tags:
  - ai-memory
sources:
  - resource: 'scope:对话-2026-12-27'
    title: 用户决策
    created: '2026-12-27'
generated:
  by: 'human:qishan'
  at: '2026-12-27T10:00:00+08:00'
status: stable
x-personal:
  uid: dec-single-vault
  updated: '2026-12-27'
---

# 单库决策

详见 [[External-Memory-System-Decision|决策条目]]。
`;
  const rec = KM.fromMarkdown(md, { path: "03-Wiki/Decisions/单库决策.md" });
  assert.equal(rec.type, "Decision");
  assert.equal(rec.status, "stable");
  assert.equal(rec["x-personal"].uid, "dec-single-vault");
  assert.equal(rec.sources[0].resource, "scope:对话-2026-12-27");
  assert.equal(rec.links[0].target, "External-Memory-System-Decision");
  assert.equal(KM.validateKnowledgeRecord(rec, { strictProject: true }).ok, true);

  const serialized = KM.toMarkdown(rec);
  assert.equal(KM.fromMarkdown(serialized)["x-personal"].uid, "dec-single-vault");
  const okf = KM.toOkfRecord(rec);
  assert.equal(okf.okf_version, "0.3");
  assert.equal(okf.content.includes("[["), false, "OKF export strips Obsidian wiki syntax");
  const bundle = KM.buildOkfBundle([rec]);
  assert.equal(bundle.ok, true);
  assert.equal(bundle.manifest.entry_count, 1);
  assert.equal(bundle.manifest.entries[0].path, "03-Wiki/Decisions/单库决策.md", "bundle must preserve source path");
  assert.equal(bundle.markdown[0].path, "03-Wiki/Decisions/单库决策.md");
  assert.equal(JSON.parse(bundle.jsonl.trim()).title, "单库决策");

  const bad = KM.validateKnowledgeRecord({ type: "Alien", sources: [{ resource: "naked" }] }, { strictProject: true });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length >= 2);
});

test("hybrid-retrieval: BM25 CJK tokenization, incremental upsert and ranking", () => {
  const idx = new HR.BM25Index();
  idx.upsert("a", "混合检索结合 BM25 与向量召回");
  idx.upsert("b", "用户偏好使用本地模型离线运行");
  idx.upsert("c", "BM25 词频与逆文档频率排序");
  const hits = idx.search("BM25 混合检索", 3);
  assert.equal(hits[0].id, "a");
  assert.equal(hits.length, 2);
  assert.ok(idx.df.has("bm25"));
  idx.remove("c");
  assert.equal(idx.df.get("bm25"), 1);
  assert.equal(idx.loadJSON(JSON.parse(JSON.stringify(idx.toJSON()))).size, 2);
});

test("hybrid-retrieval: RRF fusion, hybrid fallback and context citations", async () => {
  const retriever = new HR.HybridRetriever({
    vectorSearch: async () => [{ id: "b", score: 0.9 }, { id: "a", score: 0.5 }],
    getText: (h) => ({ a: "混合检索 BM25 与向量召回", b: "本地离线记忆检索" })[h.id],
    getMeta: (h) => ({ a: { path: "docs/rag.md", heading: "混合检索" }, b: { path: "docs/memory.md", heading: "离线" } })[h.id],
  });
  retriever.index([
    { id: "a", text: "混合检索 BM25 与向量召回", meta: { path: "docs/rag.md", heading: "混合检索" } },
    { id: "b", text: "本地离线记忆检索", meta: { path: "docs/memory.md", heading: "离线" } },
  ]);
  const res = await retriever.search("混合检索", { topK: 2 });
  assert.equal(res.diagnostics.mode, "hybrid");
  assert.equal(res.hits.length, 2);
  assert.ok(res.hits[0].provenance.bm25 && res.hits[0].provenance.vector);
  const packed = HR.packRetrievalContext(res.hits, { budgetTokens: 500 });
  assert.equal(packed.citations.length, 2);
  assert.ok(packed.prompt.includes("docs/rag.md"));

  // Vector service down -> graceful BM25-only degradation.
  const broken = new HR.HybridRetriever({ vectorSearch: async () => { throw new Error("ECONNREFUSED"); }, getText: (h) => h.id });
  broken.index([{ id: "a", text: "混合检索与重排序" }]);
  const degraded = await broken.search("混合检索");
  assert.equal(degraded.diagnostics.mode, "bm25-only");
  assert.equal(degraded.hits.length, 1);
  assert.ok(degraded.diagnostics.vectorError);
});

test("hybrid-retrieval: enhanced chunking and incremental diff", () => {
  const md = "---\ntype: Concept\n---\n# 标题一\n第一段内容\n## 小节\n第二段内容\n";
  const chunks = HR.chunkMarkdownEnhanced("a.md", md, { maxChars: 200 });
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => !c.text.includes("type: Concept")));
  const diff = HR.incrementalIndexDiff(
    { "a.md": { hash: "old" }, "gone.md": { hash: "x" } },
    { "a.md": { hash: chunks[0].hash, content: md }, "new.md": { hash: "n", content: "# 新\n内容" } },
    (p, c) => [{ id: p + "#0", text: c }],
  );
  assert.deepEqual(diff.removed, ["gone.md"]);
  assert.deepEqual(diff.added.map((x) => x.path), ["new.md"]);
  assert.equal(diff.changedCount, 3);
});

test("memory-layers: extraction, dedup, conflict, update and injection", () => {
  const store = new ML.LayeredMemoryStore();
  const cands = ML.extractMemoryCandidates("我偏好使用本地模型离线运行。我们决定采用 Vault 单库作为唯一真源。这个项目当前处于阶段二。");
  assert.ok(cands.length >= 2);
  for (const c of cands) store.add(c);
  assert.equal(store.all().some((e) => e.layer === "preference"), true);
  const first = store.all()[0];
  const before = store.all().length;
  const dup = store.add({ content: first.content, layer: first.layer });
  assert.equal(dup.merged, true);
  assert.equal(store.all().length, before);
  const conflict = store.add({ content: "不再使用旧网关，改为单库直读", layer: "long_term" });
  assert.equal(conflict.ok, true);
  assert.ok(store.detectConflicts().length > 0 || conflict.conflict);
  const inj = store.injectContext("本地模型偏好");
  assert.ok(inj.text.includes("相关长期记忆"));
  const comp = store.compress([{ role: "user", content: "我们决定采用 Vault 单库作为唯一真源。" }, { role: "assistant", content: "好的" }], { budgetTokens: 400 });
  assert.ok(comp.summary.includes("单库"));
  assert.equal(store.add({ content: "apiKey=sk-abcdef1234567890" }).ok, false);
  assert.equal(store.forget(first.id), true);
});

test("memory-layers: vault line format compatibility", () => {
  const line = "- 用户决定收敛为 Vault 单库 <!-- id=mf_123 · created=2026-12-27 · strength=95% · confidence=80% · importance=3/5 · source=对话 · tags=架构,记忆 -->";
  const parsed = ML.parseVaultMemoryLine(line, "决定");
  assert.equal(parsed.id, "mf_123");
  assert.equal(parsed.strength, "95%");
  assert.equal(parsed.importance, "3/5");
  assert.deepEqual(parsed.tags, ["架构", "记忆"]);
  assert.equal(parsed.layer, "long_term");
  assert.equal(ML.renderVaultMemoryLine(parsed), line);
});

test("model-router: complexity, custom rules, cost, retry and failover", async () => {
  const profiles = [
    { id: "p-flash", providerId: "deepseek", model: "deepseek-flash", baseUrl: "https://api.deepseek.com/v1" },
    { id: "p-pro", providerId: "deepseek", model: "deepseek-v4-pro", baseUrl: "https://api.deepseek.com/v1" },
    { id: "p-qwen", providerId: "qwen", model: "qwen-plus", baseUrl: "https://dashscope.aliyqun.com/compatible-mode/v1" },
  ];
  const router = new MR.ModelRouter({
    profiles,
    rules: [{ id: "r-code", priority: 10, when: { contains: ["SQL"] }, target: { profileId: "p-pro" } }],
    fallbackChain: ["p-qwen", "p-flash"],
    sleep: async () => {},
  });
  const simple = router.route("你好");
  assert.equal(simple.reason, "complexity:low");
  assert.equal(simple.profile.model, "deepseek-flash");
  const complex = router.route("请重构整个 Agent 架构并设计多阶段实现方案与测试");
  assert.equal(complex.complexity.tier, "high");
  assert.equal(complex.profile.model, "deepseek-v4-pro");
  const ruled = router.route("帮我写一段 SQL 查询");
  assert.equal(ruled.ruleId, "r-code");
  assert.equal(ruled.profile.model, "deepseek-v4-pro");
  assert.equal(router.failureChain(router.profileById("p-pro")).length, 2);
  const usage = router.recordUsage(router.profileById("p-pro"), { prompt_tokens: 1000, completion_tokens: 500 });
  assert.ok(usage.costUsd > 0);
  assert.equal(router.usageReport().calls, 1);
  assert.equal(router.resolveApiKey({ apiKeyEnv: "KU_TEST_KEY" }, { KU_TEST_KEY: "secret-from-env" }), "secret-from-env");

  let n = 0;
  const ok = await router.withRetry(async () => { if (++n < 3) { const e = new Error("429"); e.status = 429; throw e; } return "ok"; }, { retries: 3 });
  assert.equal(ok, "ok");
  assert.equal(n, 3);
  const eAbort = new Error("aborted"); eAbort.name = "AbortError";
  assert.equal(MR.isModelErrorRetryable(eAbort), false);

  // Custom model IDs (not in presets) must stay on the user's active profile by default.
  const custom = new MR.ModelRouter({
    profiles: [
      { id: "a", model: "deepseek-v4.1-flash", providerId: "deepseek" },
      { id: "b", model: "qwen3.8-flash", providerId: "qwen" },
    ],
    rules: [{ id: "r-code", priority: 10, when: { contains: ["重构"] }, target: { profileId: "a" } }],
  });
  assert.equal(custom.route("你好", { activeProfileId: "b" }).profile.id, "b");
  assert.equal(custom.route("请重构检索模块", { activeProfileId: "b" }).ruleId, "r-code");
  assert.equal(custom.failureChain(custom.profileById("a"))[0].id, "b");
});

test("agent-runtime: tool policy, plan validation, retries, timeout and multi-agent", async () => {
  const policy = new AR.ToolPolicy({ configDir: ".obsidian" });
  assert.equal(policy.check({ name: "edit_note", args: { path: "AGENTS.md" } }).allowed, false);
  assert.equal(policy.check({ name: "edit_note", args: { path: "../secret.md" } }).allowed, false);
  assert.equal(policy.check({ name: "edit_note", args: { path: "a.txt" } }, { readOnly: true }).allowed, false);
  assert.equal(policy.check({ name: "create_note", args: { path: "03-Wiki/test.md", content: "sk-abcdef1234567890" } }).allowed, false);
  assert.equal(policy.check({ name: "edit_note", args: { path: "03-Wiki/a.md" } }, { autoApprove: true }).allowed, true);
  assert.equal(policy.check({ name: "edit_note", args: { path: "03-Wiki/a.md" } }).requiresApproval, true);

  const planner = new AR.TaskPlanner();
  const plan = planner.plan("检索并编辑笔记，总结结论");
  assert.equal(plan.validation.ok, true);
  assert.equal(AR.validatePlan({ steps: [{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }] }).ok, false);

  const runtime = new AR.AgentRuntimeCore({ sleep: async () => {} });
  let calls = 0;
  const run = await runtime.execute(plan, {
    timeoutMs: 5000, stepTimeoutMs: 1000, maxRetries: 1, autoApprove: true,
    executor: async (step) => {
      if (step.tool === "semantic_search" && ++calls === 1) throw new Error("temporarily unavailable");
      return { ok: true, tool: step.tool };
    },
  });
  assert.equal(run.status, "succeeded");
  assert.equal(calls, 2, "failed step should be retried once");
  assert.ok(run.events.some((e) => e.type === "step_retry"));

  const slow = await runtime.execute({ goal: "timeout", steps: [{ id: "s1", tool: "think", dependsOn: [] }] }, {
    timeoutMs: 50, stepTimeoutMs: 50,
    executor: () => new Promise(() => {}),
  });
  assert.equal(slow.status, "timed_out");

  const approved = await runtime.execute({ goal: "deny", steps: [{ id: "s1", tool: "edit_note", args: { path: "a.md" }, dependsOn: [] }] }, {
    approvalFn: () => false,
  });
  assert.equal(approved.status, "aborted");
  assert.equal(approved.steps[0].status, "denied");

  const orch = new AR.MultiAgentOrchestrator({ maxRounds: 2 });
  const out = await orch.run("优化检索");
  assert.equal(out.status, "succeeded");
  assert.equal(out.blackboard.plan.steps.length > 0, true);
  assert.ok(out.blackboard.artifacts.length >= 1);
});
