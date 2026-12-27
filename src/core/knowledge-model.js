/* KU Agent Core · Unified Knowledge Model (Markdown <-> Google OKF <-> LLM Wiki)
 * Zero-dependency, CommonJS + plain-script dual mode: safe to concatenate into the
 * single-file Obsidian plugin and to load directly from Node/MCP/Gateway.
 * No API keys, no filesystem or Obsidian dependencies in this module.
 */

const OKF_SPEC_VERSION = "0.3";
const OKF_TYPES = [
  "Memory", "Preference", "Profile", "Relationship", "Decision", "Project",
  "Concept", "Guide", "Qa", "Procedure", "Method", "Source Summary", "Reference",
];
const OKF_STATUSES = ["draft", "stable", "deprecated"];
const OKF_ACTOR_RE = /^([a-z][a-z0-9+.-]*:.+|[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const OKF_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?([+-]\d{2}:\d{2}|Z)?)?$/;
const OKF_RESOURCE_PREFIX_RE = /^(url|vault|note|scope):/;
const WIKI_LINK_RE = /(!?)\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/g;
const MARKDOWN_LINK_RE = /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

function okfToday(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function okfScalar(raw) {
  const s = String(raw ?? "").trim();
  if (s === "") return "";
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const q = s[0];
    return s.slice(1, -1).replace(new RegExp("\\\\" + q, "g"), q).replace(/\\\\/g, "\\");
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitYamlInline(inner).map(okfScalar);
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (inner) for (const part of splitYamlInline(inner)) {
      const idx = part.indexOf(":");
      if (idx > 0) obj[part.slice(0, idx).trim()] = okfScalar(part.slice(idx + 1));
    }
    return obj;
  }
  return s;
}

function splitYamlInline(text) {
  const out = [];
  let cur = "", quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      cur += c;
      if (c === "\\" && i + 1 < text.length) { cur += text[++i]; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === ",") { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function yamlScalar(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const s = String(value);
  if (s === "" || /[:#\[\]{},&*?!|>'"%@`]|^\s|\s$|\n|^(true|false|null|~)$/i.test(s) || /^-?\d+(\.\d+)?$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

function parseFrontmatter(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const lines = src.split(/\r?\n/);
  if (lines[0].trim() !== "---") return { frontmatter: {}, body: src, hasFrontmatter: false };
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i].trim() === "---") { end = i; break; }
  if (end < 0) return { frontmatter: {}, body: src, hasFrontmatter: false };
  const frontmatter = parseYamlSubset(lines.slice(1, end).join("\n"));
  return { frontmatter, body: lines.slice(end + 1).join("\n"), hasFrontmatter: true };
}

// Indentation-based YAML subset covering OKF frontmatter (scalars, nested maps, sequences of maps).
function parseYamlSubset(yaml) {
  const root = {};
  const stack = [{ indent: -1, value: root, listKey: null }];
  const lines = String(yaml ?? "").split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const raw = lines[li];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.search(/\S/);
    const line = raw.slice(indent);
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const frame = stack[stack.length - 1];
    const parent = frame.value;
    if (line.startsWith("- ")) {
      const itemText = line.slice(2).trim();
      const arr = frame.listKey != null && frame.owner ? frame.owner[frame.listKey] : null;
      if (!Array.isArray(arr)) continue;
      const kv = splitTopLevelColon(itemText);
      if (kv) {
        const item = {};
        item[kv.key.trim().replace(/^["']|["']$/g, "")] = okfScalar(kv.value);
        arr.push(item);
        stack.push({ indent: indent + 2, value: item, listKey: null });
      } else {
        arr.push(okfScalar(itemText));
      }
      continue;
    }
    const kv = splitTopLevelColon(line);
    if (!kv) continue;
    const key = kv.key.trim().replace(/^["']|["']$/g, "");
    const val = kv.value.trim();
    if (val === "") {
      let isList = false;
      for (let j = li + 1; j < lines.length; j++) {
        if (!lines[j].trim() || /^\s*#/.test(lines[j])) continue;
        isList = lines[j].search(/\S/) > indent && /^\s*-\s/.test(lines[j]);
        break;
      }
      parent[key] = isList ? [] : {};
      stack.push({ indent, value: parent[key], owner: parent, listKey: isList ? key : null });
    } else {
      parent[key] = okfScalar(val);
    }
  }
  return root;
}

function splitTopLevelColon(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === "\\") { i++; continue; } if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === ":" && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
      return { key: line.slice(0, i), value: line.slice(i + 1) };
    }
  }
  return null;
}

function stringifyYamlSubset(obj, indent = 0) {
  const pad = " ".repeat(indent);
  const out = [];
  for (const [key, value] of Object.entries(obj || {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (!value.length) { out.push(`${pad}${key}: []`); continue; }
      out.push(`${pad}${key}:`);
      for (const item of value) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const entries = Object.entries(item);
          out.push(`${pad}  - ${entries[0][0]}: ${yamlScalar(entries[0][1])}`);
          for (const [k, v] of entries.slice(1)) out.push(`${pad}    ${k}: ${yamlScalar(v)}`);
        } else out.push(`${pad}  - ${yamlScalar(item)}`);
      }
    } else if (value && typeof value === "object") {
      const entries = Object.entries(value);
      if (!entries.length) { out.push(`${pad}${key}: {}`); continue; }
      out.push(`${pad}${key}:`);
      out.push(stringifyYamlSubset(value, indent + 2));
    } else out.push(`${pad}${key}: ${yamlScalar(value)}`);
  }
  return out.join("\n");
}

function serializeFrontmatter(frontmatter, body = "") {
  const yaml = stringifyYamlSubset(frontmatter);
  return `---\n${yaml}\n---\n${String(body ?? "").replace(/^\n+/, "")}`;
}

function extractWikiLinks(body) {
  const out = [];
  for (const m of String(body ?? "").matchAll(WIKI_LINK_RE)) {
    out.push({ raw: m[0], target: m[2].trim(), heading: (m[3] || "").trim(), alias: (m[4] || "").trim(), embed: m[1] === "!" });
  }
  WIKI_LINK_RE.lastIndex = 0;
  return out;
}

function extractMarkdownLinks(body) {
  const out = [];
  for (const m of String(body ?? "").matchAll(MARKDOWN_LINK_RE)) {
    out.push({ raw: m[0], label: m[1], href: m[2], embed: m[0].startsWith("!") });
  }
  MARKDOWN_LINK_RE.lastIndex = 0;
  return out;
}

// Canonical record: the neutral interchange form between Markdown, OKF and LLM Wiki.
function normalizeKnowledgeRecord(input, opts = {}) {
  const fm = input && input.frontmatter ? input.frontmatter : (input || {});
  const type = OKF_TYPES.includes(fm.type) ? fm.type : (opts.defaultType || "Concept");
  const status = OKF_STATUSES.includes(fm.status) ? fm.status : "draft";
  const tags = Array.isArray(fm.tags) ? fm.tags.map((x) => String(x).trim()).filter(Boolean)
    : (typeof fm.tags === "string" ? fm.tags.split(",").map((x) => x.trim()).filter(Boolean) : []);
  const sources = Array.isArray(fm.sources) ? fm.sources
    .map((s) => (typeof s === "string" ? { resource: s } : (s && typeof s === "object" ? s : null)))
    .filter((s) => s && typeof s.resource === "string" && OKF_RESOURCE_PREFIX_RE.test(s.resource)) : [];
  const personal = (fm["x-personal"] && typeof fm["x-personal"] === "object") ? fm["x-personal"] : {};
  const generated = (fm.generated && typeof fm.generated === "object") ? fm.generated : {};
  const title = String(fm.title || opts.title || (opts.path ? opts.path.replace(/\.md$/i, "").split("/").pop() : "")).trim();
  const uid = String(personal.uid || opts.uid || "").trim() || stableKnowledgeUid(opts.path || title);
  const now = okfToday();
  return {
    okf_version: OKF_SPEC_VERSION,
    type,
    title,
    description: String(fm.description || "").trim(),
    tags: tags.length ? tags : ["待分类"],
    sources,
    status,
    generated: {
      by: String(generated.by || opts.actor || "tool:ku-agent"),
      at: String(generated.at || opts.nowIso || new Date().toISOString()).slice(0, 19) + "+08:00",
    },
    "x-personal": {
      uid,
      category: String(personal.category || "knowledge"),
      scope: String(personal.scope || "global"),
      sensitivity: String(personal.sensitivity || "private"),
      updated: String(personal.updated || now),
      ...(personal.confidence != null ? { confidence: personal.confidence } : {}),
      ...(personal.importance != null ? { importance: personal.importance } : {}),
      ...(personal.review_required ? { review_required: true } : {}),
    },
    body: String(opts.body ?? input?.body ?? ""),
    path: String(opts.path || ""),
    links: extractWikiLinks(opts.body ?? input?.body ?? ""),
  };
}

function stableKnowledgeUid(key) {
  let h = 0x811c9dc5;
  const s = String(key || "").toLowerCase();
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return "ku-" + (h >>> 0).toString(36);
}

// Markdown (Obsidian) -> canonical record
function fromMarkdown(text, opts = {}) {
  const parsed = parseFrontmatter(text);
  return normalizeKnowledgeRecord({ frontmatter: parsed.frontmatter, body: parsed.body }, { ...opts, body: parsed.body });
}

// Canonical record -> Markdown with YAML frontmatter (Obsidian/LLM Wiki compatible)
function toMarkdown(record, bodyOverride) {
  const r = normalizeKnowledgeRecord(record);
  const fm = {
    type: r.type,
    title: r.title,
    description: r.description,
    tags: r.tags,
    sources: r.sources,
    status: r.status,
    generated: r.generated,
    "x-personal": r["x-personal"],
  };
  // Preserve unknown top-level keys (Obsidian native keys / custom metadata).
  for (const [k, v] of Object.entries(record || {})) {
    if (!(k in fm) && !["body", "path", "links", "okf_version"].includes(k)) fm[k] = v;
  }
  return serializeFrontmatter(fm, bodyOverride != null ? bodyOverride : r.body);
}

// Canonical record -> OKF v0.3 JSONL record (no Obsidian-specific syntax)
function toOkfRecord(record) {
  const r = normalizeKnowledgeRecord(record);
  const body = String(r.body || "").replace(WIKI_LINK_RE, (m, _e, target, _h, alias) => alias || target);
  return {
    okf_version: OKF_SPEC_VERSION,
    type: r.type,
    title: r.title,
    description: r.description,
    tags: r.tags,
    sources: r.sources,
    status: r.status,
    generated: r.generated,
    "x-personal": r["x-personal"],
    content: body.trim(),
    ...(r.path ? { path: r.path } : {}),
    ...(r.links.length ? { wiki_links: r.links.map((l) => l.target) } : {}),
  };
}

// OKF JSONL record -> canonical record -> Markdown
function fromOkfRecord(rec, opts = {}) {
  const body = String(rec?.content ?? rec?.body ?? "");
  return normalizeKnowledgeRecord({ ...(rec || {}), body }, { ...opts, body });
}

function validateKnowledgeRecord(record, opts = {}) {
  const errors = [], warnings = [];
  const r = record && record.frontmatter ? fromMarkdown(record.raw || "") : record;
  if (!r || typeof r !== "object") return { ok: false, errors: ["record must be an object"], warnings: [] };
  if (!r.type || !OKF_TYPES.includes(r.type)) errors.push(`type must be one of: ${OKF_TYPES.join(", ")}`);
  if (r.status != null && !OKF_STATUSES.includes(r.status)) errors.push(`invalid status: ${r.status}`);
  if (opts.strictProject) {
    if (!r.title) errors.push("title is required");
    if (!r.description) errors.push("description is required");
    if (!Array.isArray(r.tags) || !r.tags.length) errors.push("tags is required");
    if (!Array.isArray(r.sources) || !r.sources.some((s) => s && OKF_RESOURCE_PREFIX_RE.test(String(s.resource || "")))) {
      errors.push("sources must contain at least one entry with a prefixed resource");
    }
    const uid = r["x-personal"]?.uid;
    if (!uid) errors.push("x-personal.uid is required");
    if (!r["x-personal"]?.updated || !OKF_TIMESTAMP_RE.test(String(r["x-personal"].updated))) {
      errors.push("x-personal.updated must be YYYY-MM-DD");
    }
  }
  const by = r.generated?.by;
  if (by != null && !OKF_ACTOR_RE.test(String(by))) warnings.push(`generated.by has non-standard actor format: ${by}`);
  const at = r.generated?.at;
  if (at != null && !OKF_TIMESTAMP_RE.test(String(at))) warnings.push(`generated.at has non-standard timestamp: ${at}`);
  for (const s of (Array.isArray(r.sources) ? r.sources : [])) {
    if (!s || typeof s.resource !== "string" || !OKF_RESOURCE_PREFIX_RE.test(s.resource)) {
      errors.push(`invalid source resource: ${JSON.stringify(s?.resource ?? s)}`);
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

function buildOkfBundle(records, opts = {}) {
  const entries = records.map((r) => {
    const pass = { path: r?.path || "", title: r?.title || "", actor: opts.actor, nowIso: opts.nowIso };
    const canonical = r && r.frontmatter
      ? fromMarkdown(r.raw || "", pass)
      : normalizeKnowledgeRecord(r, pass);
    return { canonical, validation: validateKnowledgeRecord(canonical, opts) };
  });
  const invalid = entries.filter((e) => !e.validation.ok);
  if (invalid.length && !opts.force) {
    return { ok: false, errors: invalid.map((e) => ({ uid: e.canonical["x-personal"]?.uid, errors: e.validation.errors })) };
  }
  const manifest = {
    okf_version: OKF_SPEC_VERSION,
    generator: opts.generator || "ku-agent-core",
    generated_at: new Date().toISOString(),
    entry_count: entries.length,
    entries: entries.map((e) => ({ path: e.canonical.path, uid: e.canonical["x-personal"].uid, type: e.canonical.type, status: e.canonical.status })),
  };
  return {
    ok: true,
    manifest,
    jsonl: entries.map((e) => JSON.stringify(toOkfRecord(e.canonical))).join("\n") + (entries.length ? "\n" : ""),
    markdown: entries.map((e) => ({ path: e.canonical.path || `${e.canonical["x-personal"].uid}.md`, content: toMarkdown(e.canonical) })),
    errors: [],
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    OKF_SPEC_VERSION, OKF_TYPES, OKF_STATUSES,
    parseFrontmatter, parseYamlSubset, stringifyYamlSubset, serializeFrontmatter,
    extractWikiLinks, extractMarkdownLinks,
    normalizeKnowledgeRecord, stableKnowledgeUid,
    fromMarkdown, toMarkdown, toOkfRecord, fromOkfRecord,
    validateKnowledgeRecord, buildOkfBundle, okfToday,
  };
}
