/* KU Agent Core · Layered Long-Term Memory
 * Layers: working / session / long_term / preference / project.
 * Compatible with the vault's "one conclusion per line + trailing HTML comment" format.
 * Zero-dependency, deterministic, offline-capable (LLM extraction is an optional hook).
 */

const MEMORY_LAYERS = ["working", "session", "long_term", "preference", "project"];
const LAYER_CAPACITY = { working: 20, session: 60, long_term: 500, preference: 200, project: 200 };
const MEMORY_LINE_RE = /^-\s+(.+?)\s+<!--\s*(id=[^>]*?)\s*-->\s*$/;
const MEMORY_COMMENT_FIELD_RE = /([A-Za-z_][A-Za-z0-9_]*)=([^·>]+?)(?=\s*·|\s*$)/g;
const VAULT_TYPE_TO_LAYER = {
  "偏好": "preference", "事实": "long_term", "决定": "long_term",
  "经验": "session", "目标": "project",
  Preference: "preference", Memory: "long_term", Decision: "long_term", Project: "project",
};
const SECRET_MEMORY_GUARD_RE = /\b(?:sk|ghp|github_pat|xox[bapr]-|tvly-|AIza|AKIA)[A-Za-z0-9_-]{8,}|(?:api[_-]?key|access[_-]?token|secret|password|密码|口令|密钥)\s*(?:是|为|[:=]|：)\s*["']?[A-Za-z0-9._~+/-]{6,}/gi;

function normalizeMemoryText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function memoryDedupKey(text) {
  return normalizeMemoryText(text).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function memoryTokens(text) {
  const s = normalizeMemoryText(text).toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) out.add(m[0]);
  const cjk = s.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || [];
  for (const run of cjk) {
    for (const ch of run) out.add(ch);
    for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

function memorySimilarity(a, b) {
  const ta = memoryTokens(a), tb = memoryTokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return (2 * inter) / (ta.size + tb.size);
}

function looksLikeSecret(text) {
  SECRET_MEMORY_GUARD_RE.lastIndex = 0;
  return SECRET_MEMORY_GUARD_RE.test(String(text ?? ""));
}

// Vault memory lines store "95%" and "4/5"; accept both those and plain numbers.
function parseConfidence(value, fallback = 0.8) {
  if (value == null || value === "") return fallback;
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  const s = String(value).trim();
  if (!s) return fallback;
  if (s.endsWith("%")) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : fallback;
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : fallback;
}

function parseImportance(value, fallback = 0.5) {
  if (value == null || value === "") return fallback;
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  const s = String(value).trim();
  if (!s) return fallback;
  const ratio = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (ratio) {
    const top = parseFloat(ratio[1]), bottom = parseFloat(ratio[2]);
    return bottom ? top / bottom : fallback;
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : fallback;
}

const CONFLICT_MARKERS = ["不再", "取消", "已废弃", "作废", "改为", "反过来", "不是", "不用了", "不再使用", "instead of", "no longer", "deprecated", "not anymore"];
function detectMemoryConflict(a, b) {
  if (!a || !b || a.id === b.id) return null;
  const ta = normalizeMemoryText(a.content), tb = normalizeMemoryText(b.content);
  const sim = memorySimilarity(ta, tb);
  if (a.supersedes === b.id || b.supersedes === a.id) {
    return { kind: "supersedes", severity: "high", similarity: sim, a: a.id, b: b.id };
  }
  if (sim < 0.35) return null;
  const aMarks = CONFLICT_MARKERS.filter((m) => ta.includes(m));
  const bMarks = CONFLICT_MARKERS.filter((m) => tb.includes(m));
  if (aMarks.length || bMarks.length) {
    return { kind: "negation", severity: sim > 0.65 ? "high" : "medium", similarity: sim, markers: [...aMarks, ...bMarks], a: a.id, b: b.id };
  }
  // Same subject (prefix before "是/="), different predicate.
  const subj = (s) => { const m = /^([^是=：:]{2,18})/.exec(s); return m ? m[1].trim() : ""; };
  const sa = subj(ta), sb = subj(tb);
  if (sa && sa === sb && sim < 0.9) {
    return { kind: "attribute", severity: "medium", similarity: sim, subject: sa, a: a.id, b: b.id };
  }
  return null;
}

const PREFERENCE_CUES = ["我喜欢", "我偏好", "我习惯", "我希望", "请总是", "请一律", "不要", "别再", "不要用", "prefer", "always", "never"];
const PROJECT_CUES = ["项目", "当前任务", "本仓库", "交付", "里程碑", "待办", "计划", "project", "milestone"];
const FACT_CUES = ["决定", "已确认", "确认使用", "事实上", "架构", "约定", "规则", "是", "decided", "confirmed"];
const EXPERIENCE_CUES = ["踩坑", "教训", "经验", "实测", "发现", "修复", "避免", "lesson", "worked"];

function inferMemoryLayer(text, hint = "") {
  if (hint && MEMORY_LAYERS.includes(hint)) return hint;
  const s = String(text ?? "");
  if (PREFERENCE_CUES.some((c) => s.includes(c))) return "preference";
  if (PROJECT_CUES.some((c) => s.includes(c))) return "project";
  if (EXPERIENCE_CUES.some((c) => s.includes(c))) return "session";
  if (FACT_CUES.some((c) => s.includes(c))) return "long_term";
  return "long_term";
}

function splitConclusionSentences(text) {
  return String(text ?? "")
    .split(/(?<=[。！？；!?;\n])/)
    .map((s) => s.replace(/^[\s\-*>#\d.)]+/, "").replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 8 && s.length <= 320);
}

// Offline heuristic extraction: only high-signal, reusable conclusions.
function extractMemoryCandidates(text, opts = {}) {
  const maxItems = Math.max(1, Math.min(10, Number(opts.maxItems) || 5));
  const cues = opts.cues || [...PREFERENCE_CUES, ...PROJECT_CUES, ...EXPERIENCE_CUES, "决定", "已确认", "约定"];
  const out = [];
  for (const sentence of splitConclusionSentences(text)) {
    if (looksLikeSecret(sentence)) continue;
    if (out.length >= maxItems) break;
    if (!cues.some((c) => sentence.includes(c))) continue;
    const clean = sentence.length > 160 ? sentence.slice(0, 157) + "…" : sentence;
    out.push({ content: clean, layer: inferMemoryLayer(clean, opts.layer), confidence: opts.confidence ?? 0.7, source: opts.source || "conversation" });
  }
  return out;
}

function parseVaultMemoryLine(line, type = "事实") {
  const m = MEMORY_LINE_RE.exec(String(line ?? "").trim());
  if (!m) return null;
  const fields = {};
  for (const fm of m[2].matchAll(MEMORY_COMMENT_FIELD_RE)) fields[fm[1].trim()] = fm[2].trim();
  const created = fields.created || "";
  return {
    id: fields.id || "",
    content: m[1].trim(),
    layer: VAULT_TYPE_TO_LAYER[type] || "long_term",
    vaultType: type,
    created,
    strength: fields.strength || "",
    confidence: fields.confidence || "",
    importance: fields.importance || "",
    source: fields.source || "ku-agent",
    tags: (fields.tags || "").split(",").map((t) => t.trim()).filter(Boolean),
    status: fields.status || (fields.review_required ? "review_required" : "draft"),
  };
}

function renderVaultMemoryLine(entry) {
  const content = normalizeMemoryText(entry.content).replace(/\s*<!--[\s\S]*?-->/g, "").trim();
  const fields = ["id=" + (entry.id || "mf_auto")];
  if (entry.created) fields.push("created=" + entry.created);
  if (entry.reviews != null) fields.push("reviews=" + entry.reviews);
  if (entry.due) fields.push("due=" + entry.due);
  if (entry.strength) fields.push("strength=" + entry.strength);
  if (entry.confidence) fields.push("confidence=" + entry.confidence);
  if (entry.importance) fields.push("importance=" + entry.importance);
  if (entry.source) fields.push("source=" + entry.source);
  if (Array.isArray(entry.tags) && entry.tags.length) fields.push("tags=" + entry.tags.join(","));
  return `- ${content} <!-- ${fields.join(" · ")} -->`;
}

class LayeredMemoryStore {
  constructor(opts = {}) {
    this.entries = new Map();
    this.conflicts = [];
    this.audit = [];
    this.clock = opts.clock || (() => new Date());
    this.similarityThreshold = opts.similarityThreshold ?? 0.86;
    this.capacity = { ...LAYER_CAPACITY, ...(opts.capacity || {}) };
    if (Array.isArray(opts.entries)) for (const e of opts.entries) this.entries.set(e.id, { ...e });
  }
  newId(prefix = "mem") {
    const now = this.clock();
    return `${prefix}_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
  add(input, opts = {}) {
    const content = normalizeMemoryText(input.content);
    if (!content || looksLikeSecret(content)) return { ok: false, reason: looksLikeSecret(content) ? "secret_rejected" : "empty", entry: null };
    const layer = inferMemoryLayer(content, input.layer || opts.layer);
    const entry = {
      id: input.id || this.newId(),
      content,
      layer,
      confidence: parseConfidence(input.confidence ?? opts.confidence, 0.8),
      importance: parseImportance(input.importance ?? opts.importance, 0.5),
      source: String(input.source || opts.source || "conversation"),
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
      status: input.status || "draft",
      created: input.created || this.clock().toISOString().slice(0, 10),
      updated: this.clock().toISOString().slice(0, 10),
      supersedes: input.supersedes || null,
    };
    // Re-hydrating an existing entry (same id) is a read, not a write: keep the file's own status.
    if (this.entries.has(entry.id)) {
      const prev = this.entries.get(entry.id);
      if (prev && prev.status) entry.status = prev.status;
      this.entries.set(entry.id, entry);
      this.audit.push({ at: entry.updated, op: "hydrate", id: entry.id });
      return { ok: true, merged: false, entry, conflict: null };
    }
    // Dedup / merge: exact normalized key or high similarity in the same layer.
    const key = memoryDedupKey(content);
    for (const existing of this.entries.values()) {
      if (existing.layer !== layer || existing.status === "deprecated") continue;
      if (memoryDedupKey(existing.content) === key) {
        existing.updated = entry.updated;
        existing.confidence = Math.max(existing.confidence, entry.confidence);
        this.audit.push({ at: entry.updated, op: "dedup", id: existing.id });
        return { ok: true, merged: true, entry: existing, conflict: null };
      }
      if (memorySimilarity(existing.content, content) >= this.similarityThreshold) {
        // Keep the more informative (longer) phrasing, raise confidence.
        if (content.length > existing.content.length) existing.content = content;
        existing.updated = entry.updated;
        existing.confidence = Math.min(1, Math.max(existing.confidence, entry.confidence) + 0.05);
        this.audit.push({ at: entry.updated, op: "merge", id: existing.id, with: entry.id });
        return { ok: true, merged: true, entry: existing, conflict: null };
      }
    }
    const conflict = this.detectConflicts(entry);
    if (conflict.length) {
      entry.status = "review_required";
      this.conflicts.push(...conflict);
    }
    this.entries.set(entry.id, entry);
    this.enforceCapacity(layer);
    this.audit.push({ at: entry.updated, op: "add", id: entry.id, layer });
    return { ok: true, merged: false, entry, conflict };
  }
  detectConflicts(candidate) {
    const list = candidate ? [candidate] : [...this.entries.values()];
    const found = [];
    const all = [...this.entries.values()];
    for (const item of list) {
      for (const other of all) {
        const c = detectMemoryConflict(item, other);
        if (c) found.push(c);
      }
    }
    return found;
  }
  update(id, patch) {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, reason: "not_found" };
    if (patch.content && looksLikeSecret(patch.content)) return { ok: false, reason: "secret_rejected" };
    if (patch.content) entry.content = normalizeMemoryText(patch.content);
    if (patch.layer && MEMORY_LAYERS.includes(patch.layer)) entry.layer = patch.layer;
    if (patch.confidence != null) entry.confidence = Number(patch.confidence);
    if (patch.importance != null) entry.importance = Number(patch.importance);
    if (patch.tags) entry.tags = patch.tags.map(String);
    if (patch.status) entry.status = patch.status;
    entry.updated = this.clock().toISOString().slice(0, 10);
    this.audit.push({ at: entry.updated, op: "update", id });
    return { ok: true, entry };
  }
  forget(id) {
    const ok = this.entries.delete(id);
    if (ok) this.audit.push({ at: this.clock().toISOString().slice(0, 10), op: "forget", id });
    return ok;
  }
  enforceCapacity(layer) {
    const cap = this.capacity[layer] || 100;
    const items = [...this.entries.values()].filter((e) => e.layer === layer);
    if (items.length <= cap) return;
    items.sort((a, b) => (a.status === "pinned" ? -1 : 0) - (b.status === "pinned" ? -1 : 0) ||
      (b.importance * 0.6 + b.confidence * 0.4) - (a.importance * 0.6 + a.confidence * 0.4));
    for (const drop of items.slice(cap)) this.entries.delete(drop.id);
  }
  all(layers = MEMORY_LAYERS) {
    return [...this.entries.values()].filter((e) => layers.includes(e.layer));
  }
  search(query, opts = {}) {
    const layers = Array.isArray(opts.layers) ? opts.layers : MEMORY_LAYERS;
    const limit = Math.max(1, Number(opts.limit) || 8);
    const q = normalizeMemoryText(query).toLowerCase();
    const qTokens = memoryTokens(query);
    const scored = [];
    for (const e of this.entries.values()) {
      if (!layers.includes(e.layer) || e.status === "deprecated") continue;
      const text = normalizeMemoryText(e.content).toLowerCase();
      const sim = memorySimilarity(query, e.content);
      const exact = q && text.includes(q) ? 0.35 : 0;
      let tagHit = 0;
      for (const t of e.tags) if (q.includes(String(t).toLowerCase())) tagHit = 0.1;
      const priority = e.status === "pinned" ? 0.2 : 0;
      const score = sim * 0.55 + exact + tagHit + priority + e.importance * 0.1 + e.confidence * 0.05;
      if (score > 0.05 || (qTokens.size && sim > 0)) scored.push({ ...e, score });
    }
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return scored.slice(0, limit);
  }
  injectContext(query, opts = {}) {
    const budget = Math.max(100, Number(opts.budgetTokens) || 600);
    const header = opts.header || "## 相关长期记忆（供当前回答参考）";
    const hits = this.search(query, { ...opts, limit: opts.limit || 6 });
    const lines = [];
    let used = 0;
    for (const h of hits) {
      const line = `- [${h.layer}] ${h.content}`;
      const cost = Math.ceil(line.length * 0.7);
      if (used + cost > budget) break;
      lines.push(line); used += cost;
    }
    return { text: lines.length ? `${header}\n${lines.join("\n")}` : "", hits: lines.length ? hits.slice(0, lines.length) : [] };
  }
  // Deterministic extractive compression; optional summarizer can replace the kept skeleton.
  compress(messages, opts = {}) {
    const budget = Math.max(120, Number(opts.budgetTokens) || 1200);
    const msgs = Array.isArray(messages) ? messages : [];
    const lines = [];
    for (const m of msgs) {
      const content = typeof m === "string" ? m : String(m?.content ?? "");
      if (!content.trim()) continue;
      const role = typeof m === "string" ? "note" : (m.role || "note");
      lines.push({ role, text: normalizeMemoryText(content) });
    }
    const scored = lines.map((item, i) => {
      let s = 0.1;
      if (FACT_CUES.some((c) => item.text.includes(c))) s += 0.4;
      if (PREFERENCE_CUES.some((c) => item.text.includes(c))) s += 0.35;
      if (PROJECT_CUES.some((c) => item.text.includes(c))) s += 0.2;
      if (item.role === "user") s += 0.15;
      s += i / (lines.length * 10); // mild recency bias
      return { ...item, index: i, score: s };
    });
    const keep = scored.filter((x) => x.score >= (opts.minScore ?? 0.45))
      .sort((a, b) => b.score - a.score).slice(0, Math.max(1, opts.maxLines || 12))
      .sort((a, b) => a.index - b.index);
    const out = [];
    let used = 0;
    for (const k of keep) {
      const line = `${k.role}: ${k.text}`;
      const cost = Math.ceil(line.length * 0.7);
      if (used + cost > budget) continue;
      out.push(line); used += cost;
    }
    const summary = opts.summaryFn ? opts.summaryFn(out.join("\n")) : `（上下文已压缩，保留 ${out.length} 条关键结论）\n${out.join("\n")}`;
    return { summary, kept: out.length, original: lines.length, tokens: used };
  }
  toJSON() { return { version: 1, entries: [...this.entries.values()], conflicts: this.conflicts }; }
  loadJSON(data) {
    this.entries.clear(); this.conflicts = [];
    for (const e of (Array.isArray(data?.entries) ? data.entries : [])) if (e && e.id) this.entries.set(e.id, { ...e });
    this.conflicts = Array.isArray(data?.conflicts) ? data.conflicts : [];
    return this;
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    MEMORY_LAYERS, LAYER_CAPACITY, VAULT_TYPE_TO_LAYER,
    normalizeMemoryText, memoryDedupKey, memorySimilarity, looksLikeSecret,
    parseConfidence, parseImportance,
    detectMemoryConflict, inferMemoryLayer, extractMemoryCandidates,
    parseVaultMemoryLine, renderVaultMemoryLine, LayeredMemoryStore,
  };
}
