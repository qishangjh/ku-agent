/* KU Agent Core · Shared Vault Store for MCP Server / Gateway / CLI
 * Markdown + OKF single source of truth; offline BM25 by default, optional cloud
 * embedding/rerank adapters. Read-only unless writeEnabled is explicitly set.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const KM = require("../src/core/knowledge-model.js");
const HR = require("../src/core/hybrid-retrieval.js");
const ML = require("../src/core/memory-layers.js");
const MR = require("../src/core/model-router.js");
const AR = require("../src/core/agent-runtime.js");

const DEFAULT_EXCLUDES = [
  ".obsidian", ".git", ".trash", ".cache", "05-Sources", "06-Exports",
  "00-System/vendor", "00-System/Logs", "00-System/插件备份", "node_modules",
  "backups", "04-Projects", "deliverables", ".workbuddy-ai",
];
const MEMORY_LAYOUT = [
  ["偏好", "02-Memory/Preferences/自动沉淀.md"],
  ["事实", "02-Memory/Long-Term/自动沉淀.md"],
  ["决定", "03-Wiki/Decisions/自动沉淀.md"],
  ["经验", "02-Memory/Episodic/自动沉淀.md"],
  ["目标", "02-Memory/Long-Term/目标.md"],
];

function safeJoin(root, rel) {
  const norm = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!norm || norm.split("/").includes("..")) return null;
  const full = path.resolve(root, norm);
  const base = path.resolve(root);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

function walkMarkdown(root, excludes = DEFAULT_EXCLUDES) {
  const out = [];
  const ex = excludes.map((x) => x.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""));
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const rel = path.relative(root, path.join(dir, e.name)).replace(/\\/g, "/");
      if (ex.some((p) => rel === p || rel.startsWith(p + "/"))) continue;
      if (e.isDirectory()) visit(path.join(dir, e.name));
      else if (e.isFile() && /\.md$/i.test(e.name)) out.push(rel);
    }
  };
  visit(root);
  return out.sort();
}

class VaultStore {
  constructor(opts = {}) {
    this.root = path.resolve(opts.root || process.cwd());
    this.excludes = Array.isArray(opts.excludes) ? opts.excludes : DEFAULT_EXCLUDES;
    this.writeEnabled = !!opts.writeEnabled;
    this.notes = new Map();      // relPath -> { path, mtimeMs, hash, content, frontmatter, body }
    this.chunks = [];            // { id, path, heading, text, hash }
    this.memory = new ML.LayeredMemoryStore();
    this.router = new MR.ModelRouter({
      profiles: opts.profiles || [], rules: opts.rules || [],
      fallbackChain: opts.fallbackChain || [], timeoutMs: opts.timeoutMs || 30000,
    });
    this.retriever = null;
    this.policy = new AR.ToolPolicy({ configDir: ".obsidian", denyPaths: this.excludes.map((x) => x + "/**") });
    this.runtime = new AR.AgentRuntimeCore({ policy: this.policy });
    this.fetchFn = opts.fetch || (typeof fetch === "function" ? fetch : null);
  }
  // Incremental index: reuse BM25 entries whose chunk hash is unchanged, refresh only diffs.
  async sync() {
    const files = walkMarkdown(this.root, this.excludes);
    const nextDocs = [];
    const nextChunks = [];
    for (const rel of files) {
      const full = safeJoin(this.root, rel);
      if (!full) continue;
      let content = "";
      try { content = fs.readFileSync(full, "utf8"); } catch (_) { continue; }
      const hash = HR.contentHashForChunk("", content);
      const prev = this.notes.get(rel);
      if (prev && prev.hash === hash) {
        const prevChunks = this.chunks.filter((c) => c.path === rel);
        nextChunks.push(...prevChunks);
        for (const c of prevChunks) nextDocs.push({ id: c.id, text: `${c.heading || ""}\n${c.text}`, meta: { path: rel, heading: c.heading } });
        this.notes.set(rel, prev);
        continue;
      }
      const parsed = KM.parseFrontmatter(content);
      this.notes.set(rel, { path: rel, mtimeMs: Date.now(), hash, content, frontmatter: parsed.frontmatter, body: parsed.body });
      const chunks = HR.chunkMarkdownEnhanced(rel, content, { maxChars: 1200 });
      nextChunks.push(...chunks);
      for (const c of chunks) nextDocs.push({ id: c.id, text: `${c.heading || ""}\n${c.text}`, meta: { path: rel, heading: c.heading } });
    }
    for (const oldPath of [...this.notes.keys()]) if (!files.includes(oldPath)) this.notes.delete(oldPath);
    this.chunks = nextChunks;
    const bm25 = new HR.BM25Index();
    bm25.build(nextDocs);
    const cfg = this.routerConfig || {};
    // Local BM25 + feature reranking is the default offline path; a vector/rerank
    // adapter can be injected via options without forcing any cloud API dependency.
    this.retriever = new HR.HybridRetriever({
      bm25,
      vectorSearch: cfg.vectorSearch || null,
      reranker: cfg.rerankEndpoint ? HR.createHttpReranker({ endpoint: cfg.rerankEndpoint, model: cfg.rerankModel, fetch: this.fetchFn }) : null,
      getText: (hit) => {
        const c = this.chunks.find((x) => x.id === hit.id);
        return c ? `${c.heading || ""}\n${c.text}` : "";
      },
      getMeta: (hit) => {
        const c = this.chunks.find((x) => x.id === hit.id);
        return c ? { path: c.path, heading: c.heading } : {};
      },
      weightsBySource: cfg.weightsBySource || { bm25: 1, vector: 1 },
    });
    this.hydrateMemory();
    return { notes: this.notes.size, chunks: this.chunks.length, memories: this.memory.all().length };
  }
  hydrateMemory() {
    this.memory = new ML.LayeredMemoryStore();
    for (const [type, rel] of MEMORY_LAYOUT) {
      const note = this.notes.get(rel);
      if (!note) continue;
      for (const line of note.content.split(/\r?\n/)) {
        const entry = ML.parseVaultMemoryLine(line, type);
        if (entry && entry.id && entry.content) {
          // Hydration is a read: honour the file's own status instead of the write-side conflict gate.
          entry.status = entry.status || "draft";
          this.memory.add({ ...entry, source: entry.source || "vault" });
        }
      }
    }
    return this.memory;
  }
  // Append one conclusion to its by-type memory note, mirroring the vault's one-line format.
  // Only ever appends: a confirmed (stable/verified) note gets a "## 待合并更新" block instead of edits.
  appendMemory(input = {}) {
    if (!this.writeEnabled) return { ok: false, reason: "read_only" };
    const content = ML.normalizeMemoryText(input.content);
    if (!content) return { ok: false, reason: "empty" };
    if (ML.looksLikeSecret(content)) return { ok: false, reason: "secret_rejected" };
    const layer = ML.inferMemoryLayer(content, input.layer);
    const type = layer === "preference" ? "偏好"
      : layer === "session" ? "经验"
      : layer === "project" ? "目标"
      : (input.type || "事实");
    const target = MEMORY_LAYOUT.find(([t]) => t === type) || MEMORY_LAYOUT[1];
    const rel = target[1];
    const full = safeJoin(this.root, rel);
    if (!full) return { ok: false, reason: "bad_path" };
    const today = new Date().toISOString().slice(0, 10);
    const entry = {
      id: input.id || `mf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      content,
      created: input.created || today,
      strength: input.strength || "70%",
      confidence: input.confidence != null ? String(input.confidence) : "80%",
      importance: input.importance != null ? String(input.importance) : "3/5",
      source: input.source || "ku-agent",
      tags: Array.isArray(input.tags) ? input.tags : [],
    };
    let text = "";
    try { text = fs.readFileSync(full, "utf8"); } catch (_) { text = ""; }
    const line = ML.renderVaultMemoryLine(entry);
    const confirmed = /^status:\s*(stable|verified)\s*$/mi.test(text) || /^verified:/mi.test(text);
    const sep = !text ? "" : (text.endsWith("\n") ? "\n" : "\n\n");
    const chunk = confirmed ? `${sep}## 待合并更新\n\n${line}\n` : `${sep}${line}\n`;
    fs.writeFileSync(full, text + chunk, "utf8");
    const written = fs.readFileSync(full, "utf8");
    const note = this.notes.get(rel);
    if (note) note.content = written;
    // 没有预建笔记（未 sync 或新文件）时，先登记进 notes，水合才能读到刚落盘的这一行
    else this.notes.set(rel, { path: rel, mtimeMs: Date.now(), hash: HR.contentHashForChunk("", written), content: written, frontmatter: {}, body: written });
    this.hydrateMemory();
    return { ok: true, id: entry.id, path: rel, appended: line };
  }
  // 写入流水：MCP / Gateway 新增一条记忆后，向 02-Memory/_索引.md 追加一行（同 CLI 流水口径）。
  // 幂等：同一 id 已有流水就跳过；索引文件缺失时按记忆流水模板新建。
  appendMemoryIndex(id) {
    const entry = this.memory.all().find((e) => e.id === id);
    if (!entry) return { ok: false, reason: "not_found" };
    const rel = "02-Memory/_索引.md";
    const full = safeJoin(this.root, rel);
    if (!full) return { ok: false, reason: "bad_path" };
    const type = entry.layer === "preference" ? "偏好"
      : entry.layer === "session" ? "经验"
      : entry.layer === "project" ? "目标"
      : (entry.type === "Decision" ? "决定" : "事实");
    const row = `| ${entry.created || new Date().toISOString().slice(0, 10)} | ${type} | ${String(entry.content).slice(0, 60).replace(/\|/g, "\\|")} | \`${entry.id}\` |`;
    let text = "";
    try { text = fs.readFileSync(full, "utf8"); } catch (_) { text = ""; }
    if (text.includes(`\`${entry.id}\``)) return { ok: true, skipped: "exists", path: rel };
    const lines = text.split(/\r?\n/);
    let lastRow = -1;
    for (let i = 0; i < lines.length; i++) if (/^\|\s/.test(lines[i])) lastRow = i;
    if (lastRow >= 0) lines.splice(lastRow + 1, 0, row);
    else {
      lines.push("| 日期 | 类型 | 结论 | ID |", "|---|---|---|---|", row);
    }
    fs.writeFileSync(full, lines.join("\n").replace(/\n{3,}/g, "\n\n") + (text.endsWith("\n") ? "" : "\n"), "utf8");
    return { ok: true, path: rel, row };
  }
  async search(query, opts = {}) {
    if (!this.retriever) await this.sync();
    const res = await this.retriever.search(query, { topK: opts.topK || 8 });
    const packed = HR.packRetrievalContext(res.hits, { budgetTokens: opts.budgetTokens || 3500, prefix: opts.prefix || "以下是与问题相关的知识片段：" });
    return {
      hits: res.hits.map((h) => ({
        id: h.id, path: h.meta?.path || "", heading: h.meta?.heading || "",
        score: h.rerankScore, bm25: h.bm25, vector: h.vector, provenance: h.provenance,
        text: opts.includeText === false ? undefined : h.text,
      })),
      citations: packed.citations,
      context: opts.includeContext ? packed.prompt : undefined,
      diagnostics: res.diagnostics,
    };
  }
  getNote(rel) {
    const full = safeJoin(this.root, rel);
    if (!full) return null;
    const note = this.notes.get(String(rel).replace(/\\/g, "/").replace(/^\/+/, ""));
    if (note) return note.content;
    try { return fs.readFileSync(full, "utf8"); } catch (_) { return null; }
  }
  listNotes() { return [...this.notes.keys()]; }
  exportOkf(opts = {}) {
    const records = [];
    for (const note of this.notes.values()) {
      const rec = KM.fromMarkdown(note.content, { path: note.path, title: KM.parseFrontmatter(note.content).frontmatter.title });
      records.push(rec);
    }
    return KM.buildOkfBundle(records, { force: opts.force !== false });
  }
  status() {
    return {
      service: "ku-agent-core", version: "1.3.3", vault: path.basename(this.root),
      notes: this.notes.size, chunks: this.chunks.length,
      memories: this.memory.all().length, conflicts: this.memory.detectConflicts().length,
      mode: this.retriever ? "hybrid-local" : "unindexed", writeEnabled: this.writeEnabled,
    };
  }
}

module.exports = { VaultStore, walkMarkdown, safeJoin, DEFAULT_EXCLUDES, MEMORY_LAYOUT };
