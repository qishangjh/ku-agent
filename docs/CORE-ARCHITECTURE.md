# KU Agent Core v2 架构说明（2026-12-27）

> 战略前提：**Markdown + Google OKF 单库是唯一真源**；Memory Gateway / MCP Server 只是访问层，Hindsight / Mem0 仅作能力参考。本阶段不启用旧 `8766` / `8888` 网关，不修改用户知识数据与运行态设置。

## 1. 分层与目录

```
src/core/                     零依赖纯 JS，双模式（Node require + 拼入单文件插件）
  ├─ knowledge-model.js       OKF v0.3 / Markdown / LLM Wiki 统一数据模型 + 校验 + Bundle
  ├─ hybrid-retrieval.js      BM25(CJK bigram) + 向量 + RRF + 本地/HTTP Reranker + 引用打包
  ├─ memory-layers.js         五层记忆、去重合并、冲突检测、更新/遗忘、注入与上下文压缩
  ├─ model-router.js          复杂度判断、自定义路由规则、成本统计、超时重试、故障降级
  └─ agent-runtime.js         DAG 任务规划、工具权限策略、状态机/超时/重试/审计、多角色协作
src/main.js                   Obsidian 插件源码（UI + 生命周期 + 对 core 的适配）
build.mjs                     测试/版本门禁 + core 打包进单文件 main.js + 双语法检查
server/                       Node 侧共享访问层（零外部依赖）
  ├─ vault-store.js           增量索引、离线检索、记忆水合、OKF 导出
  ├─ mcp-server.js            stdio MCP（JSON-RPC 2.0）
  ├─ gateway.js               本地 REST Memory Gateway
  ├─ cli.js                   status/search/memory/export-okf/route/plan/mcp/gateway
  └─ ku-agent.config.example.json
```

构建产物 `main.js` = `src/core/*.js`（去掉 Node 导出保护）+ `src/main.js`，Obsidian 插件仍是单文件，Windows / Android 兼容，无原生依赖。`src/core/*.js` 可直接被 Node/MCP/Gateway `require`，同一套算法在插件与外部客户端之间不重复实现。

## 2. 核心数据流

```
Markdown 笔记（唯一真源）
   ├── 插件 Indexer  ── BM25 + 可选向量 ── RRF ── 本地/HTTP Reranker ── 带来源引用上下文
   ├── KuAgentRuntime ── 五层记忆水合（只读）──系统提示注入（转义 + 去重）
   ├── 命令「导出 OKF v0.3 知识包」── manifest.json / knowledge.jsonl / markdown/
   └── server/VaultStore ──┬─ MCP stdio → Codex / OpenCode / Claude Code
                           └─ REST Gateway(127.0.0.1) → 其他 AI 客户端
```

### 2.1 检索（RAG）
- **离线可用**：`hybrid.enabled: true`（默认）时，即使没有配置 Embedding API，BM25（中文 bigram + 英文词）与本地特征 Reranker 也能工作；向量服务异常自动降级为 `bm25-only`，不再返回空结果。
- **混合与重排**：向量余弦与 BM25 用 RRF 融合，本地 Reranker 按语义分/词面覆盖/标题匹配/短语/邻近度加权；可选 HTTP cross-encoder（`/rerank`）在配置 `hybrid.externalRerankEndpoint` 后启用，失败回退本地分。
- **来源与可追溯**：每条上下文与 `citations` 携带 `chunkId / source / heading / bm25 / vector / provenance`；`chunk id` 仍为内容哈希，编辑只重算变化块。
- **增量索引**：`VaultStore.sync` 与插件 `Indexer.syncAll` 均按文件 hash 复用未变块；`incrementalIndexDiff` / `chunkMarkdownEnhanced` 提供标题感知分块与变更差分。

### 2.2 分层记忆
五层：`working`（工作）/`session`（会话）/`long_term`（长期事实）/`preference`（用户偏好）/`project`（项目）。
- 自动提取：离线规则抽取高信号结论（可选 LLM hook）；密钥正则命即拒收。
- 去重与合并：归一化精确键 + token Dice 相似度；保留信息量更高的措辞并提升置信度。
- 冲突检测：否定/废弃标记、同主语不同谓语、显式 `supersedes`；冲突标 `review_required`，不删旧条。
- 与库内格式互通：`parseVaultMemoryLine` / `renderVaultMemoryLine` 完全兼容「一行结论 + 行尾 `<!-- id=… · created=… -->`」，插件侧只读水合，不覆盖人工确认内容。
- 上下文压缩：`compress()` 按结论重要性做抽取式压缩，可注入自定义 `summaryFn`。

### 2.3 多模型系统
- 统一 OpenAI 兼容适配器（`ModelRouter` + `OpenAICompatibleClient`），内置 DeepSeek Flash/Pro、Qwen 系列与自定义端点预设；密钥只从 profile 或运行时环境变量读取（如 `DEEPSEEK_API_KEY`），**源码与配置文件不含任何密钥**。
- 复杂度评估（长度、多轮、规划/代码/推理/多步线索）决定 fast/balanced/pro 档位；`router.rules` 支持按关键词、正则、tier、provider、模型定制路由（priority 排序）。
- `withRetry` 提供超时 + 指数退避抖动 + AbortSignal；4xx 不重试、429/5xx/网络错误重试；`failureChain` 故障降级。
- `recordUsage` / `usageReport` 统计 token 与估算成本（USD，价格表可在 `router.costPrices` 覆盖，默认值为保守估计）。
- 插件中 `router.enabled: true` 时，`KuAgentRuntime.routeProfile(input)` 在 ChatView / AgentView 发消息前选择 profile，不改变用户 `activeProfileId`。

### 2.4 Agent Runtime
- `ToolPolicy`：工具白/黑名单、路径 glob、`..` 穿越、`AGENTS.md`/`.obsidian`/数据文件保护、非 Markdown 写拦截、内容密钥拒收、危险写审批门。
- `TaskPlanner`：按意图拆解带 `dependsOn` 的 DAG，`validatePlan` 检查重复 id / 缺失依赖 / 环。
- `AgentRuntimeCore.execute`：状态机（pending→running→succeeded/failed/denied/timed_out/skipped）、全局与分步超时、AbortController 传播、非协作 executor 也不挂死（`abortable`）、步进重试与审计事件流。
- `MultiAgentOrchestrator`：planner / researcher / writer / critic 角色共享 blackboard，有界轮次，可注入自定义 `runRole`。

### 2.5 知识标准化
- `knowledge-model.js` 定义中立记录：OKF v0.3 13 种 type、status、sources 前缀（`url:/vault:/note:/scope:`）、`x-personal.*`、RFC3339 时间戳与 actor 格式。
- `fromMarkdown` ↔ `toMarkdown` ↔ `toOkfRecord` / `fromOkfRecord` 双向映射；OKF 导出剥离 `[[wikilink]]` 为纯文本并保留 `wiki_links` 元数据。
- `validateKnowledgeRecord({strictProject:true})` 与 `buildOkfBundle` 对齐 `D:\KL\00-System\okf_schema.yaml`；插件命令「导出 OKF v0.3 知识包」写出 `manifest.json` + `knowledge.jsonl` + `markdown/`。

## 3. 外部 AI 客户端接入

所有客户端访问同一份 Markdown/OKF 知识与记忆。服务默认只读、仅监听 `127.0.0.1`；需要写记忆时显式加 `--write` 或 `KU_GATEWAY_WRITE=1`。

```bash
# CLI（只读）
node server/cli.js status --vault D:/KL
node server/cli.js search --vault D:/KL --q "混合检索"
node server/cli.js export-okf --vault D:/KL --out D:/KL/06-Exports/OKF-Bundles/latest

# MCP Server（stdio，供 Claude Code / Codex / OpenCode）
node server/cli.js mcp --vault D:/KL

# REST Gateway
KU_GATEWAY_TOKEN=<your-local-token> node server/cli.js gateway --vault D:/KL --port 8765
```

Claude Code 的 `.mcp.json` 示例（密钥不写进文件）：

```json
{
  "mcpServers": {
    "ku-agent": { "command": "node", "args": ["D:/KL/04-Projects/ku-agent/server/mcp-server.js", "--vault", "D:/KL"] }
  }
}
```

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.ku-agent]
command = "node"
args = ["D:/KL/04-Projects/ku-agent/server/mcp-server.js", "--vault", "D:/KL"]
```

OpenCode（`opencode.json`）：

```json
{ "mcp": { "ku-agent": { "type": "local", "command": ["node", "D:/KL/04-Projects/ku-agent/server/mcp-server.js", "--vault", "D:/KL"], "enabled": true } } }
```

MCP 工具：`ku_status`、`ku_search`、`ku_get_note`、`ku_memory_search`、`ku_memory_conflicts`、`ku_memory_add`（写模式）、`ku_okf_export`、`ku_model_route`、`ku_agent_plan`；资源：`ku://status`、`ku://notes`、`ku://memory`。

REST 端点：`GET /health /status /search /note /notes /memory /okf/export /usage`，`POST /memory /model/route /agent/plan /agent/execute`。

## 4. 安全与兼容边界

- 禁止密钥入源码/配置示例；网关认证令牌从 `KU_GATEWAY_TOKEN` 读取；模型 API Key 从 `apiKeyEnv` 指向的环境变量读取。
- 路径穿越与保护文件统一拦截；MCP/Gateway 默认只读，写入 opt-in；请求体 1MB 上限。
- 插件设置新增 `hybrid / router / memoryLayers / okfExportDir`，旧 `data.json` 缺字段时由 `sanitizeSettings` 补默认值，不改变既有记忆行格式与 `cache.json` v1 payload。
- 旧架构文档（`memory-system.md`、`memory-manual.md`）仍为历史记录，现行约定以 `AGENTS.md` §七/§九 与本文为准。
