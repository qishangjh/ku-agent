# KU Agent 架构（1.2.x，Memory 2.1 + Core v2）

> 历史段落（1.1.0 基线）保留如下；2026-12-27 的真实基线见文末「Core v2」：`cache.json` 实际 `version: 1`，工具集 15 个，检索已升级为 BM25+向量混合，构建由 `build.mjs` 将 `src/core/*.js` 打包进单文件 `main.js`。

原名 Vault Pilot，2026-12-21（1.0.0）起全面更名 **KU Agent**（助手人格名 **kuku**）：插件 `id`、目录名、视图类型 id、类名（`KuAgentPlugin/Runtime/SettingTab`）、console 前缀均已切到 `ku-agent`；升级时数据文件随目录迁移，无需重建索引。单一代码库，手写 CommonJS `main.js`（~4390 行，无构建步骤）。双端可用（requestUrl / vault.adapter / atob / Platform.isMobile）。

## 数据文件（插件目录内，经 vault.adapter 读写）
- `data.json` — 设置 + 聊天会话 + 历史（saveData 全量）
- `cache.json` — 向量索引 v4：`{version:4, embeddingModel, index:{notes:{path:{mtime,hash,chunkIds}}, chunks:{id:{id,path,heading,text}}}, vectors:{model,dim,vectors:{id:base64(Float32LE)}}}`
  - **chunk id = `path#FNV1a(heading\u0001text)`**（内容哈希，2026-12-21 起）：位置无关，编辑只换变化节的 id；`VaultIndex.sync` 带文本复用池，未变 chunk 保留旧 id → 向量零重嵌。旧偏移 id 缓存迁移时按文本全等继承，不触发重嵌。
- `history.jsonl` — agent 追加转录（>2.5MB 自动滚动保尾 1.5MB；记录已瘦身：reasoning≤800、工具结果≤500 字符）
- 记忆笔记：默认 `99-系统/04-插件配置/记忆.md`（frontmatter + 条目 + 末尾 JSON 块；**不入索引**，防回灌雪球；横幅署名已随改名更新为 KU Agent）

## UI 样式（2026-12-21 起全部在 styles.css）
- `styles.css` = 基础样式（1–198 行）+ ChatGPT 皮肤（**:200 起，原 main.js `VP_CHATGPT_CSS` 整块迁出**，源序保持原注入优先级）。改样式只动这个文件，Hot Reload 保存即预览。
- main.js 内不再有 CSS 模板串；`<style>` 注入与 onunload 移除逻辑已删。
- UI 精简（1.0）：ChatView 无标题行/无语言按钮/无设置齿轮；首行 = 「AI 对话 / 知识工作台」标签药丸（宽 100%，flex 自适应侧栏），次行 = 会话条。叶子标签标题 `getDisplayText` 返回 `"·"`。语言切换入口仅剩设置页下拉。

## 关键组件
- **Transport / chatCompletion**（OpenAI + Anthropic）：流式。`buildOpenAIPayload`（:743）：qwen 系 `low`=快速档发 `enable_thinking:false`（不发 reasoning_effort）；`medium/high/xhigh` 发 `thinking_budget=2048×{1,4,8}` 阶梯；`auto`=不发思考参数。端点 400/422 拒绝思考参数时 `cfg.noReasoning` 熔断重发（不断流）。Anthropic 走原生 `thinking`。
- **Indexer**：loadCache 异步（`ensureLoaded` 去重 promise，onload 不阻塞）；listMarkdownFiles 排除记忆文件；sync 复用池；persist 防抖 `persistSoon(10s)`（onunload flushPersist）；retrieve 先 ensureLoaded。
- **Agent 循环**（sendUnified/chatCompletion 路径）：工具集 22（fs/search/index/web/remember/spawn/plan_mode/task）；`confirmWrite` 门：profile.autoApprove → 直通，否则 planTrust 未解锁写时仅非 dangerous 直通，再否则弹确认。**sanitize 曾写死 autoApprove=true（12-20 回归），已修**。
- **上下文压缩**：estimateTokens CJK 感知；`effectiveMaxTokens` = min(profile.maxTokens||8192, 探测值, 32768)；预算 maxInputTokens 截历史；summarizeHistory 滚动摘要。
- **记忆（1.1.0 / Memory 2.0）**：`记忆.md` 数据块升级为 `{schemaVersion:2,sessions,facts}`；兼容旧版裸数组会话记录。`parseMemoryData` 对缺失/损坏/未知 schema 采取 fail-closed，写入前重读原文件，禁止静默覆盖。事实条目含 id/category/content/source/confidence/importance/created/updated/lastUsedAt/status/pinned/tags；提供 remember_fact / search_memory / forget_memory 工具，相关事实按关键词、固定状态、重要性和置信度排序后注入 ChatView 与 AgentView 上下文。
- **撤销**：modify/delete/create 前记录，`persistUndoStackSoon(5s)` 防抖。

## 统一设置要点（DEFAULT_SETTINGS + sanitizeSettings）
topK 8 / contextBudgetTokens 3500 / maxInputTokens / maxOutputTokens；profile：protocol、model、maxTokens、maxIterations、autoApprove(false)、searchMode；全局：agentReasoningEffort（low|medium|high|xhigh|auto，**默认 auto**）、thinkingBudget（默认 2048）、autoCompactTokens、autoMaxTokens、history。

## 视图
`ku-agent-chat`（RAG：对话/整理/整合）、`ku-agent-agent`（工具循环 + 知识工作台 5 tab）、`ku-agent-pilot`（编排）。

## 修改纪律
- 1.0 起开发期 .bak 备份已清理；再改前先另存或用 git。
- 静态验证：`node --check main.js`；索引层纯函数可临时写冒烟脚本（chunkNote/sync/复用率），验证后删除。
- apply_patch：`-` 行必须整行原文；hunk 按文件顺序。

## 观察项（未做）
- qwen3.8-flash 若无视 `thinking_budget`：考虑混合思考档位模型（qwen-plus 可关思考）。
- 检索词构造仍带完整用户消息（历史已瘦身，影响有限）。
- 单文件 4500 行的模块化拆分（README 路线）。

## 记忆层（1.2.0 起）

对话结束后另发一次小请求，把这轮的**结论**抽成最多 3 条，按类型写进库内笔记：

| 类型 | 文件 | OKF type |
|---|---|---|
| 偏好 | `02-Memory/Preferences/自动沉淀.md` | Preference |
| 事实 | `02-Memory/Long-Term/自动沉淀.md` | Memory |
| 经验 | `02-Memory/Episodic/自动沉淀.md` | Memory |
| 目标 | `02-Memory/Long-Term/目标.md` | Memory |
| 决定 | `03-Wiki/Decisions/自动沉淀.md` | Decision |

- 纯函数（可测、无 Obsidian 依赖）：`memoryTypeOf` / `memoryFileForType` / `renderMemoryNote` / `parseMemoryNote` / `foldMemoryFacts` / `overlapRatio` / `memoryDiffSmall` / `memoryPendingAppend` / `parseConclusions` / `dialogueDigest` / `memoryConclusionPrompt`，均挂在 `module.exports` 上，测试用 `node:vm` 从源码抠声明执行（因此**别名表必须写在同一个对象字面量里**，独立的 `Object.assign` 语句在沙箱里不会执行）。
- 落点常量：`MEMORY_TARGETS`（登记表）/ `MEMORY_TYPE_FOLDER = ""`（空=标准目录，非空=用户自定义统一目录）/ `MEMORY_STD_ROOT` / `MEMORY_INDEX_PATH` / `MEMORY_ACTOR = "tool:ku-agent"`。
- 不变式：一条结论一行；`status` 机器只写 draft；人工确认过的文件只追加「## 待合并更新」；密钥正则命中即拒收；语义冲突只标 `review_required` 不删旧条；旧 `记忆.md` 只读兼容。

### 每轮自动关联（只读）

`buildSystemPrompt()` 拿最近一条用户消息 → `findMemoryFacts(query, 6)` → 命中的结论作为「## 相关长期记忆（供当前回答参考）」注入系统提示；同时提示里给出五类落点路径，模型可再调 `search_memory` 扩查。

词面命中少于 2 条时走**语义兜底**：`indexer.retrieve()` 的结果只保留落在记忆文件（`memoryFileForType` 算出的路径集合）里的 chunk，再按行尾注释 `id=mf_*` 反查条目补齐——这样「问法」和「记忆用词」不同也不会漏（例：记的是「台账结案即删」，问的是「处理完的清单还要留着吗」）。整条链路**只读，绝不回写笔记**；设置项 `memorySemantic` 关掉后只走词面匹配，零额外开销。
## Core v2（2026-12-27，实际基线）

- **单文件构建升级**：`build.mjs` 先跑 `npm test` + 版本三方一致门禁，再按固定顺序把 `src/core/*.js`（去掉 Node 导出保护）与 `src/main.js` 拼成根目录 `main.js`，随后 `node --check` 双检。`src/core/` 五个零依赖模块同时供 Node 侧 MCP/Gateway/CLI `require`，算法不重复实现。
- **实际数据格式**：`cache.json` payload 为 `{version:1, embeddingModel, index, vectors}`；工具集 15 个；仅 `VIEW_CHAT` 视图注册（其他视图类型常量保留）。
- **混合检索**：`Indexer.retrieve` 默认走 `HybridRetriever`（BM25 + 可选向量 + RRF + 本地/HTTP Reranker），无 API Key 也能离线 BM25 检索；引用携带 `source/heading/bm25/vector/provenance`。设置 `hybrid.enabled: false` 可回退旧向量单路。
- **分层记忆**：`KuAgentRuntime.memoryLayers` / `hydrateMemoryLayers()` 只读水合库内五类记忆笔记；`buildSystemPrompt` 去重后注入分层记忆；不改变原有一行结论与行尾注释格式。
- **模型路由**：设置 `router.enabled` 后，`routeProfile(input)` 在 ChatView/AgentView 按复杂度与自定义规则选 profile，不改 `activeProfileId`。
- **知识标准化**：命令「导出 OKF v0.3 知识包」经 `buildOkfBundle` 写 `manifest.json / knowledge.jsonl / markdown/`；导出目录自动被索引排除，避免回灌。
- 详见 `docs/CORE-ARCHITECTURE.md`。
