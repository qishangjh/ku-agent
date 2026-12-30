/* KU Agent · Local Memory Gateway (REST API, zero external dependencies)
 * Default bind 127.0.0.1; auth via KU_GATEWAY_TOKEN env (never stored in source).
 * Read-only by default; KU_GATEWAY_WRITE=1 opts into memory writes.
 */
"use strict";

const http = require("node:http");
const { URL } = require("node:url");
const { VaultStore } = require("./vault-store.js");
const { TaskPlanner, AgentRuntimeCore, ToolPolicy } = require("../src/core/agent-runtime.js");

const MAX_BODY_BYTES = 1024 * 1024;

function createGateway(store, opts = {}) {
  const token = String(opts.token || process.env.KU_GATEWAY_TOKEN || "").trim();
  const allowCorsOrigin = (origin) => !origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

  async function readBody(req) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY_BYTES) { const e = new Error("body too large"); e.status = 413; throw e; }
      chunks.push(c);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text.trim()) return {};
    try { return JSON.parse(text); } catch (_) { const e = new Error("invalid JSON body"); e.status = 400; throw e; }
  }

  function send(res, status, data, req) {
    const origin = req.headers.origin;
    const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
    if (allowCorsOrigin(origin) && origin) headers["access-control-allow-origin"] = origin;
    res.writeHead(status, headers);
    res.end(JSON.stringify(data, null, 2));
  }

  async function handle(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const method = (req.method || "GET").toUpperCase();
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      return send(res, 401, { error: "unauthorized" }, req);
    }
    try {
      if (method === "GET" && pathname === "/health") return send(res, 200, { ok: true, ...store.status() }, req);
      if (method === "GET" && pathname === "/status") return send(res, 200, store.status(), req);
      if (method === "GET" && pathname === "/search") {
        const q = url.searchParams.get("q") || "";
        if (!q.trim()) return send(res, 400, { error: "missing q" }, req);
        return send(res, 200, await store.search(q, {
          topK: Number(url.searchParams.get("topK")) || 8,
          includeText: url.searchParams.get("includeText") !== "0",
          includeContext: url.searchParams.get("includeContext") === "1",
        }), req);
      }
      if (method === "GET" && pathname === "/note") {
        const p = url.searchParams.get("path") || "";
        const content = store.getNote(p);
        return content == null ? send(res, 404, { error: "note not found or unsafe path" }, req) : send(res, 200, { path: p, content }, req);
      }
      if (method === "GET" && pathname === "/notes") return send(res, 200, { notes: store.listNotes() }, req);
      if (method === "GET" && pathname === "/memory") {
        const q = url.searchParams.get("q") || "";
        const layer = url.searchParams.get("layer");
        const hits = q.trim() ? store.memory.search(q, { layers: layer ? [layer] : undefined, limit: Number(url.searchParams.get("limit")) || 8 })
          : store.memory.all(layer ? [layer] : undefined);
        return send(res, 200, { hits, conflicts: store.memory.detectConflicts() }, req);
      }
      if (method === "POST" && pathname === "/memory") {
        if (!store.writeEnabled) return send(res, 403, { error: "read-only gateway (set KU_GATEWAY_WRITE=1)" }, req);
        const body = await readBody(req);
        const added = store.appendMemory({
          content: body.content, layer: body.layer, source: body.source || "gateway",
          tags: body.tags, confidence: body.confidence, importance: body.importance,
        });
        if (added.ok) store.appendMemoryIndex(added.id);
        return send(res, added.ok ? 201 : 400, added, req);
      }
      if (method === "GET" && pathname === "/okf/export") {
        const bundle = store.exportOkf({ force: true });
        return send(res, bundle.ok ? 200 : 422, {
          ok: bundle.ok, manifest: bundle.manifest, knowledgeJsonl: bundle.jsonl,
          markdown: url.searchParams.get("markdown") === "1" ? bundle.markdown : undefined,
        }, req);
      }
      if (method === "POST" && pathname === "/model/route") {
        const body = await readBody(req);
        return send(res, 200, store.router.route(body.task || body.messages || "", { activeProfileId: body.activeProfileId, pinActive: body.pinActive }), req);
      }
      if (method === "POST" && pathname === "/agent/plan") {
        const body = await readBody(req);
        return send(res, 200, new TaskPlanner().plan(body.goal || ""), req);
      }
      if (method === "POST" && pathname === "/agent/execute") {
        const body = await readBody(req);
        const runtime = new AgentRuntimeCore({ policy: new ToolPolicy({ configDir: ".obsidian" }) });
        const plan = body.plan || new TaskPlanner().plan(body.goal || "");
        const run = await runtime.execute(plan, {
          autoApprove: false, readOnly: !store.writeEnabled,
          timeoutMs: Math.min(30000, Number(body.timeoutMs) || 10000),
          stepTimeoutMs: 5000,
          executor: async (step) => {
            if (step.tool === "semantic_search" || step.tool === "search_memory") {
              return step.tool === "search_memory" ? store.memory.search(String(step.args?.query || plan.goal), { limit: 5 }) : await store.search(String(step.args?.query || plan.goal), { topK: 5 });
            }
            return { ok: true, note: `dry-run:${step.tool}` };
          },
        });
        return send(res, 200, { status: run.status, error: run.error, steps: run.steps.map((s) => ({ id: s.id, tool: s.tool, status: s.status, error: s.error, attempts: s.attempts })) }, req);
      }
      if (method === "GET" && pathname === "/usage") return send(res, 200, store.router.usageReport(), req);
      return send(res, 404, { error: `not found: ${method} ${pathname}` }, req);
    } catch (e) {
      const status = Number(e?.status) || 500;
      return send(res, status, { error: String(e?.message || e).slice(0, 300) }, req);
    }
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(() => { try { send(res, 500, { error: "internal error" }, req); } catch (_) {} }); });
  return {
    server, handle,
    start(port = 8765, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => { server.removeListener("error", reject); resolve({ host, port: server.address().port }); });
      });
    },
    close() { return new Promise((resolve) => server.close(() => resolve())); },
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const idx = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const root = idx("--vault") || process.cwd();
  const port = Number(idx("--port")) || 8765;
  const host = idx("--host") || "127.0.0.1";
  const store = new VaultStore({
    root,
    writeEnabled: args.includes("--write") || process.env.KU_GATEWAY_WRITE === "1",
  });
  const gw = createGateway(store);
  store.sync().then(() => gw.start(port, host)).then((addr) => {
    process.stdout.write(`KU Agent Gateway listening on http://${addr.host}:${addr.port} (vault: ${store.status().vault})\n`);
  }).catch((e) => { process.stderr.write(String(e?.message || e) + "\n"); process.exitCode = 1; });
}

module.exports = { createGateway };
