/* KU Agent Core · Hybrid Retrieval (BM25 + Vector + RRF + Reranker)
 * Zero-dependency, portable between Node (MCP/Gateway) and the single-file Obsidian plugin.
 * Local-only by default: BM25 needs no cloud API; vector/rerank are injectable adapters.
 */

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const RETRIEVAL_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "are", "was", "were", "how", "what",
  "why", "when", "where", "which", "about", "into", "your", "our", "的", "了", "是", "在", "和",
  "与", "吗", "呢", "吧", "我", "你", "他", "它", "这", "那", "有", "不", "请", "帮", "一下",
]);

function tokenizeForRetrieval(text) {
  const s = String(text ?? "").toLowerCase();
  const tokens = [];
  let cjkRun = "";
  const flushCjk = () => {
    if (!cjkRun) return;
    if (cjkRun.length === 1) {
      if (!RETRIEVAL_STOPWORDS.has(cjkRun)) tokens.push(cjkRun);
    } else {
      for (let i = 0; i < cjkRun.length - 1; i++) {
        const bg = cjkRun.slice(i, i + 2);
        if (!RETRIEVAL_STOPWORDS.has(bg)) tokens.push(bg);
      }
      // Unigrams retained for short/specific terms; bleed weight slightly less via tf.
      for (const ch of cjkRun) if (!RETRIEVAL_STOPWORDS.has(ch)) tokens.push(ch);
    }
    cjkRun = "";
  };
  for (const ch of s) {
    if (CJK_RE.test(ch)) { cjkRun += ch; continue; }
    flushCjk();
    if (/[a-z0-9]/.test(ch)) continue;
  }
  flushCjk();
  for (const m of s.matchAll(/[a-z0-9][a-z0-9_.-]{1,}/g)) {
    if (!RETRIEVAL_STOPWORDS.has(m[0])) tokens.push(m[0]);
  }
  return tokens;
}

function termFrequency(tokens) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

class BM25Index {
  constructor(opts = {}) {
    this.k1 = opts.k1 ?? 1.5;
    this.b = opts.b ?? 0.75;
    this.docs = new Map();
    this.df = new Map();
    this.avgdl = 0;
  }
  get size() { return this.docs.size; }
  upsert(id, text, meta = {}) {
    this.remove(id);
    const tokens = tokenizeForRetrieval(text);
    const tf = termFrequency(tokens);
    this.docs.set(String(id), { id: String(id), text: String(text ?? ""), tokens, tf, length: tokens.length, meta });
    for (const term of tf.keys()) this.df.set(term, (this.df.get(term) || 0) + 1);
    let total = 0;
    for (const d of this.docs.values()) total += d.length;
    this.avgdl = this.docs.size ? total / this.docs.size : 0;
  }
  remove(id) {
    const old = this.docs.get(String(id));
    if (!old) return false;
    for (const term of old.tf.keys()) {
      const n = (this.df.get(term) || 1) - 1;
      if (n <= 0) this.df.delete(term); else this.df.set(term, n);
    }
    this.docs.delete(String(id));
    let total = 0;
    for (const d of this.docs.values()) total += d.length;
    this.avgdl = this.docs.size ? total / this.docs.size : 0;
    return true;
  }
  build(docs) {
    this.docs.clear(); this.df.clear(); this.avgdl = 0;
    for (const d of docs) this.upsert(d.id, d.text, d.meta || {});
    return this;
  }
  toJSON() {
    return { k1: this.k1, b: this.b, docs: [...this.docs.values()].map((d) => ({ id: d.id, text: d.text, meta: d.meta })) };
  }
  loadJSON(data) {
    if (!data) return this;
    this.k1 = data.k1 ?? 1.5; this.b = data.b ?? 0.75;
    return this.build(Array.isArray(data.docs) ? data.docs : []);
  }
  scoreOne(doc, queryTerms) {
    let score = 0;
    const dl = doc.length || 1;
    const norm = this.k1 * (1 - this.b + this.b * dl / (this.avgdl || 1));
    for (const term of queryTerms) {
      const f = doc.tf.get(term) || 0;
      if (!f) continue;
      const df = this.df.get(term) || 0;
      const idf = Math.log(1 + (this.docs.size - df + 0.5) / (df + 0.5));
      score += idf * (f * (this.k1 + 1)) / (f + norm);
    }
    return score;
  }
  search(query, topK = 10) {
    const queryTerms = [...new Set(tokenizeForRetrieval(query))];
    if (!queryTerms.length || !this.docs.size) return [];
    const hits = [];
    for (const doc of this.docs.values()) {
      const score = this.scoreOne(doc, queryTerms);
      if (score > 0) {
        const matched = queryTerms.filter((t) => doc.tf.has(t));
        hits.push({ id: doc.id, score, matched, coverage: matched.length / queryTerms.length, meta: doc.meta });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return hits.slice(0, Math.max(1, topK));
  }
}

function reciprocalRankFusion(rankings, opts = {}) {
  const k = opts.k ?? 60;
  const weights = opts.weights || {};
  const acc = new Map();
  for (const list of rankings) {
    const weight = list.weight ?? weights[list.name] ?? 1;
    const seen = new Set();
    (list.items || []).forEach((item, i) => {
      const id = String(item.id);
      if (seen.has(id)) return;
      seen.add(id);
      const entry = acc.get(id) || { id, score: 0, provenance: {}, scores: {} };
      const contribution = weight / (k + i + 1);
      entry.score += contribution;
      entry.provenance[list.name] = i + 1;
      entry.scores[list.name] = item.score;
      acc.set(id, entry);
    });
  }
  const out = [...acc.values()];
  out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return out;
}

function computeLocalRerankFeatures(query, text, meta = {}, semanticScore = 0) {
  const qTerms = [...new Set(tokenizeForRetrieval(query))];
  const dTokens = tokenizeForRetrieval(text);
  const dSet = new Set(dTokens);
  const matched = qTerms.filter((t) => dSet.has(t));
  const coverage = qTerms.length ? matched.length / qTerms.length : 0;
  const qNorm = String(query ?? "").toLowerCase().replace(/\s+/g, "");
  const dNorm = String(text ?? "").toLowerCase().replace(/\s+/g, "");
  const phrase = qNorm.length >= 3 && dNorm.includes(qNorm) ? 1 : 0;
  const headText = `${meta.heading || ""} ${meta.path || ""} ${meta.title || ""}`;
  const headTokens = new Set(tokenizeForRetrieval(headText));
  const headCoverage = qTerms.length ? qTerms.filter((t) => headTokens.has(t)).length / qTerms.length : 0;
  // Term proximity: smallest token window covering any two distinct query terms.
  let proximity = 0;
  if (matched.length >= 2) {
    const positions = new Map();
    dTokens.forEach((t, i) => { if (dSet.has(t) && matched.includes(t) && !positions.has(t)) positions.set(t, i); });
    const pos = [...positions.values()].sort((a, b) => a - b);
    let minSpan = Infinity;
    for (let i = 0; i < pos.length - 1; i++) minSpan = Math.min(minSpan, pos[i + 1] - pos[i]);
    proximity = minSpan < 20 ? 1 - minSpan / 20 : 0;
  }
  const sem = Math.max(0, Math.min(1, Number(semanticScore) || 0));
  return { coverage, phrase, headCoverage, proximity, semantic: sem };
}

function localRerankScore(features, weights = {}) {
  const w = {
    semantic: weights.semantic ?? 0.50,
    coverage: weights.coverage ?? 0.22,
    headCoverage: weights.headCoverage ?? 0.14,
    phrase: weights.phrase ?? 0.08,
    proximity: weights.proximity ?? 0.06,
  };
  const sum = Object.values(w).reduce((a, b) => a + b, 0) || 1;
  return (features.semantic * w.semantic + features.coverage * w.coverage +
    features.headCoverage * w.headCoverage + features.phrase * w.phrase +
    features.proximity * w.proximity) / sum;
}

function createHttpReranker(opts = {}) {
  const endpoint = String(opts.endpoint || "").trim();
  const model = String(opts.model || "rerank").trim();
  const fetchFn = opts.fetch || (typeof fetch === "function" ? fetch : null);
  const timeoutMs = opts.timeoutMs ?? 8000;
  return {
    name: "http",
    async rerank(query, candidates, getText) {
      if (!endpoint || !fetchFn || !candidates.length) return candidates;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
          body: JSON.stringify({ model, query, documents: candidates.map((c) => getText(c)), top_n: candidates.length }),
          signal: ctrl.signal,
        });
        if (!res.ok) return candidates;
        const data = await res.json();
        const list = Array.isArray(data?.results) ? data.results : (Array.isArray(data?.data) ? data.data : []);
        if (!list.length) return candidates;
        const byIndex = new Map();
        for (const r of list) byIndex.set(Number(r.index), Number(r.relevance_score ?? r.score ?? 0));
        return candidates.map((c, i) => ({ ...c, externalRerank: byIndex.get(i), rerankScore: byIndex.get(i) ?? c.rerankScore ?? 0 }))
          .sort((a, b) => (b.externalRerank ?? -1) - (a.externalRerank ?? -1));
      } catch (_) {
        return candidates; // graceful degradation to local scores
      } finally { clearTimeout(timer); }
    },
  };
}

class HybridRetriever {
  constructor(opts = {}) {
    this.bm25 = opts.bm25 || new BM25Index(opts);
    this.vectorSearch = opts.vectorSearch || null; // async (query, limit) => [{id, score}]
    this.getText = opts.getText || ((hit) => hit.text || "");
    this.getMeta = opts.getMeta || ((hit) => hit.meta || {});
    this.reranker = opts.reranker || null;          // optional external reranker adapter
    this.weights = opts.weights || {};
    this.rrfK = opts.rrfK ?? 60;
    this.weightsBySource = opts.weightsBySource || { bm25: 1, vector: 1 };
    this.minScore = opts.minScore ?? 0;
  }
  index(docs) { this.bm25.build(docs); return this; }
  upsert(doc) { this.bm25.upsert(doc.id, doc.text, doc.meta || {}); return this; }
  remove(id) { this.bm25.remove(id); return this; }
  async search(query, opts = {}) {
    const topK = Math.max(1, Number(opts.topK) || 10);
    const pool = Math.max(topK * 3, Number(opts.poolSize) || 30);
    const bm25Hits = this.bm25.search(query, pool);
    let vectorHits = [], vectorError = null;
    if (this.vectorSearch && opts.vector !== false) {
      try { vectorHits = (await this.vectorSearch(query, pool)) || []; }
      catch (e) { vectorError = e; }
    }
    const fused = reciprocalRankFusion([
      { name: "bm25", items: bm25Hits, weight: this.weightsBySource.bm25 },
      { name: "vector", items: vectorHits, weight: this.weightsBySource.vector },
    ], { k: this.rrfK });
    const candidateIds = fused.slice(0, pool).map((x) => x.id);
    const byId = new Map();
    for (const h of bm25Hits) byId.set(String(h.id), { ...(byId.get(String(h.id)) || {}), bm25: h.score });
    for (const h of vectorHits) byId.set(String(h.id), { ...(byId.get(String(h.id)) || {}), vector: h.score });
    let candidates = candidateIds.map((id) => {
      const base = byId.get(id) || {};
      const text = this.getText({ id, ...base });
      const meta = this.getMeta({ id, ...base });
      const features = computeLocalRerankFeatures(query, text, meta, base.vector || 0);
      return {
        id, text, meta,
        bm25: base.bm25 || 0,
        vector: base.vector || 0,
        rrf: fused.find((x) => x.id === id)?.score || 0,
        features,
        rerankScore: localRerankScore(features, this.weights),
        provenance: fused.find((x) => x.id === id)?.provenance || {},
      };
    });
    let rerankerUsed = "local";
    if (this.reranker && candidates.length) {
      const out = await this.reranker.rerank(query, candidates, (c) => c.text);
      if (out && out.length === candidates.length && out.some((c) => c.externalRerank != null)) {
        candidates = out;
        rerankerUsed = this.reranker.name || "external";
        // Blend external relevance with local features so the score scale stays comparable.
        candidates = candidates.map((c) => ({ ...c, rerankScore: 0.7 * (c.externalRerank || 0) + 0.3 * c.rerankScore }));
      }
    }
    candidates.sort((a, b) => b.rerankScore - a.rerankScore || b.rrf - a.rrf);
    const hits = candidates.filter((c) => c.rerankScore >= this.minScore).slice(0, topK)
      .map((c, i) => ({ ...c, rank: i + 1 }));
    return {
      hits,
      diagnostics: {
        bm25Count: bm25Hits.length, vectorCount: vectorHits.length,
        vectorError: vectorError ? String(vectorError?.message || vectorError).slice(0, 200) : null,
        reranker: rerankerUsed, mode: vectorHits.length ? "hybrid" : "bm25-only",
      },
    };
  }
}

function packRetrievalContext(hits, opts = {}) {
  const budget = Math.max(200, Number(opts.budgetTokens) || 3500);
  const maxPerSource = Math.max(1, Number(opts.maxPerSource) || 3);
  const maxChars = Math.max(100, Number(opts.maxChunkChars) || 800);
  const estimate = opts.estimateTokens || ((s) => {
    const str = String(s ?? "");
    const cjk = (str.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    return Math.ceil(cjk + (str.length - cjk) / 4);
  });
  const prefix = opts.prefix || "以下是与问题相关的知识片段，请据此回答并保留来源编号：";
  const blocks = [], citations = [];
  const perSource = new Map();
  let total = estimate(prefix);
  for (const hit of hits) {
    const source = hit.meta?.path || hit.meta?.source || hit.id;
    const used = perSource.get(source) || 0;
    if (used >= maxPerSource) continue;
    const label = hit.meta?.heading ? `${source} › ${hit.meta.heading}` : source;
    const body = String(hit.text || "").slice(0, maxChars) + (String(hit.text || "").length > maxChars ? "…" : "");
    const cost = estimate(label) + estimate(body) + 10;
    if (blocks.length && total + cost > budget) break;
    const citationIndex = blocks.length + 1;
    blocks.push(`[${citationIndex}] 《${label}》\n${body}`);
    citations.push({ index: citationIndex, chunkId: hit.id, source, heading: hit.meta?.heading || "", score: hit.rerankScore ?? hit.score ?? 0 });
    perSource.set(source, used + 1);
    total += cost;
  }
  return { prompt: blocks.length ? `${prefix}\n\n${blocks.join("\n\n")}` : "", citations, tokens: total };
}

// Content-hash incremental diff: only added/updated chunks require re-embedding.
function incrementalIndexDiff(previousByPath, nextByPath, chunkFn) {
  const added = [], updated = [], removed = [], unchanged = [];
  const prevPaths = new Set(Object.keys(previousByPath || {}));
  const nextPaths = new Set(Object.keys(nextByPath || {}));
  for (const path of prevPaths) if (!nextPaths.has(path)) removed.push(path);
  for (const path of nextPaths) {
    const next = nextByPath[path];
    const prev = previousByPath?.[path];
    if (!prev) { added.push({ path, chunks: chunkFn(path, next.content, next) }); continue; }
    if (prev.hash === next.hash) { unchanged.push(path); continue; }
    updated.push({ path, chunks: chunkFn(path, next.content, next), previous: prev });
  }
  return { added, updated, removed, unchanged, changedCount: added.length + updated.length + removed.length };
}

function chunkMarkdownEnhanced(path, content, opts = {}) {
  const maxChars = Math.max(200, Number(opts.maxChars) || 1200);
  const overlap = Math.max(0, Number(opts.overlap) || 0);
  const src = String(content ?? "").replace(/^\uFEFF/, "");
  // Strip YAML frontmatter from retrieval text (metadata is stored separately).
  const fmEnd = src.startsWith("---\n") ? src.indexOf("\n---", 4) : -1;
  const body = fmEnd > 0 ? src.slice(src.indexOf("\n", fmEnd) + 1) : src;
  const lines = body.split(/\r?\n/);
  const sections = [];
  let heading = "", buf = [];
  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) sections.push({ heading, text });
    buf = [];
  };
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (m) { flush(); heading = m[2].trim(); }
    else buf.push(line);
  }
  flush();
  const chunks = [];
  let seq = 0;
  const emit = (h, text) => {
    if (!text.trim()) return;
    chunks.push({ id: `${path}#${seq++}`, path, heading: h, text: text.trim(), hash: contentHashForChunk(h, text.trim()) });
  };
  for (const sec of sections) {
    let text = sec.text;
    while (text.length > maxChars) {
      let cut = text.lastIndexOf("\n", maxChars);
      if (cut < maxChars * 0.6) cut = maxChars;
      emit(sec.heading, text.slice(0, cut));
      text = overlap ? text.slice(Math.max(0, cut - overlap)) : text.slice(cut);
    }
    emit(sec.heading, text);
  }
  return chunks;
}

function contentHashForChunk(heading, text) {
  let h = 0x811c9dc5;
  const s = String(heading ?? "") + "\u0001" + String(text ?? "");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    tokenizeForRetrieval, BM25Index, reciprocalRankFusion,
    computeLocalRerankFeatures, localRerankScore, createHttpReranker,
    HybridRetriever, packRetrievalContext, incrementalIndexDiff,
    chunkMarkdownEnhanced, contentHashForChunk,
  };
}
