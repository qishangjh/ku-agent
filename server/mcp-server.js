/* KU Agent · MCP Server (JSON-RPC 2.0 over stdio)
 * Lets Codex / OpenCode / Claude Code / any MCP client share one vault's knowledge & memory.
 * Usage: node server/mcp-server.js --vault D:\KL [--write]
 */
"use strict";

const readline = require("node:readline");
const { VaultStore } = require("./vault-store.js");

const TOOLS = [
  { name: "ku_status", description: "KU Agent 知识库与记忆层状态", inputSchema: { type: "object", properties: {} } },
  { name: "ku_search", description: "混合检索（BM25 + 可选向量 + Reranker），返回带来源引用的片段", inputSchema: { type: "object", properties: { query: { type: "string" }, topK: { type: "number" }, includeText: { type: "boolean" }, includeContext: { type: "boolean" } }, required: ["query"] } },
  { name: "ku_get_note", description: "按 vault 相对路径读取笔记原文", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "ku_memory_search", description: "检索五层长期记忆（working/session/long_term/preference/project）", inputSchema: { type: "object", properties: { query: { type: "string" }, layer: { type: "string" }, limit: { type: "number" } }, required: ["query"] } },
  { name: "ku_memory_conflicts", description: "检测记忆冲突", inputSchema: { type: "object", properties: {} } },
  { name: "ku_memory_add", description: "写入一条分层记忆（仅在 --write 模式且非密钥内容时可用）", inputSchema: { type: "object", properties: { content: { type: "string" }, layer: { type: "string" }, source: { type: "string" }, tags: { type: "array", items: { type: "string" } }, confidence: { type: "number" }, importance: { type: "number" } }, required: ["content"] } },
  { name: "ku_okf_export", description: "导出可移植 OKF v0.3 知识包（manifest + knowledge.jsonl）", inputSchema: { type: "object", properties: {} } },
  { name: "ku_model_route", description: "根据任务复杂度与自定义规则选择模型并估算成本", inputSchema: { type: "object", properties: { task: { type: "string" }, activeProfileId: { type: "string" } }, required: ["task"] } },
  { name: "ku_agent_plan", description: "为任务生成带依赖的执行计划（不写数据）", inputSchema: { type: "object", properties: { goal: { type: "string" } }, required: ["goal"] } },
];

function textResult(obj) { return { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] }; }
function errorResult(msg) { return { content: [{ type: "text", text: String(msg) }], isError: true }; }

function createMcpServer(store, opts = {}) {
  const info = { name: "ku-agent-memory", version: "1.3.3" };
  const protocolVersion = "2024-11-05";

  async function callTool(name, args = {}) {
    switch (name) {
      case "ku_status": return textResult(store.status());
      case "ku_search": return textResult(await store.search(String(args.query || ""), { topK: args.topK, includeText: args.includeText, includeContext: args.includeContext }));
      case "ku_get_note": {
        const content = store.getNote(String(args.path || ""));
        return content == null ? errorResult(`note not found or unsafe path: ${args.path}`) : textResult({ path: args.path, content });
      }
      case "ku_memory_search": return textResult(store.memory.search(String(args.query || ""), { layers: args.layer ? [args.layer] : undefined, limit: args.limit || 8 }));
      case "ku_memory_conflicts": return textResult(store.memory.detectConflicts());
      case "ku_memory_add": {
        if (!store.writeEnabled) return errorResult("read-only server: start with --write to enable memory writes");
        const res = store.appendMemory({
          content: args.content, layer: args.layer, source: args.source || "mcp",
          tags: args.tags, confidence: args.confidence, importance: args.importance,
        });
        if (res.ok) store.appendMemoryIndex(res.id);
        return res.ok ? textResult(res) : errorResult(`memory rejected: ${res.reason}`);
      }
      case "ku_okf_export": {
        const bundle = store.exportOkf({ force: true });
        return textResult(bundle.ok ? { ok: true, manifest: bundle.manifest, knowledgeJsonl: bundle.jsonl } : bundle);
      }
      case "ku_model_route": return textResult(store.router.route(String(args.task || ""), { activeProfileId: args.activeProfileId }));
      case "ku_agent_plan": return textResult(new (require("../src/core/agent-runtime.js").TaskPlanner)().plan(String(args.goal || "")));
      default: return errorResult(`unknown tool: ${name}`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
    const { id, method, params = {} } = msg;
    if (method === "notifications/initialized" || method === "notifications/cancelled" || id === undefined) return null;
    try {
      let result;
      switch (method) {
        case "initialize":
          result = { protocolVersion, capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } }, serverInfo: info };
          break;
        case "ping": result = {}; break;
        case "shutdown": result = {}; break;
        case "tools/list": result = { tools: TOOLS }; break;
        case "tools/call": {
          const name = String(params.name || "");
          result = await callTool(name, params.arguments || {});
          break;
        }
        case "resources/list":
          result = { resources: [
            { uri: "ku://status", name: "KU Agent Status", mimeType: "application/json" },
            { uri: "ku://notes", name: "Vault Notes", mimeType: "application/json" },
            { uri: "ku://memory", name: "Layered Memory", mimeType: "application/json" },
          ] };
          break;
        case "resources/read": {
          const uri = String(params.uri || "");
          if (uri === "ku://status") result = { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(store.status(), null, 2) }] };
          else if (uri === "ku://notes") result = { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(store.listNotes(), null, 2) }] };
          else if (uri === "ku://memory") result = { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(store.memory.all(), null, 2) }] };
          else return { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown resource: ${uri}` } };
          break;
        }
        default: return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
      }
      return { jsonrpc: "2.0", id, result };
    } catch (e) {
      return { jsonrpc: "2.0", id, error: { code: -32603, message: String(e?.message || e).slice(0, 300) } };
    }
  }

  async function startStdio() {
    await store.sync();
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch (_) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n"); continue; }
      const reply = await handleMessage(msg);
      if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
    }
  }
  return { handleMessage, callTool, startStdio, tools: TOOLS };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const vaultIdx = args.indexOf("--vault");
  const root = vaultIdx >= 0 ? args[vaultIdx + 1] : process.cwd();
  const store = new VaultStore({ root, writeEnabled: args.includes("--write") });
  createMcpServer(store).startStdio().catch((e) => { process.stderr.write(String(e?.message || e) + "\n"); process.exitCode = 1; });
}

module.exports = { createMcpServer, TOOLS };
