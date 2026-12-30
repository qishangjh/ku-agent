# Changelog

## 1.3.3 — 记忆流水索引修复（2026-12-30）

- 修复：`appendMemory()` 刚落盘的一行读不到 —— 若该记忆文件此前不在 `notes` 里（未 `sync` 或文件是新建的），`hydrateMemory()` 会跳过它，`memory.all()` / `appendMemoryIndex()` 都找不到新条目。现在写完顺手把文件登记进 `notes`，落盘即可被检索与登记流水。
- 新增：`VaultStore.appendMemoryIndex(id)` —— MCP `ku_memory_add` 与 Gateway `POST /memory` 写入成功后，向 `02-Memory/_索引.md` 的流水表追加一行（`| 日期 | 类型 | 结论 | ID |`，插在最后一行表格之后，同 id 幂等；缺表头/缺文件时按模板补齐）。
- 修复：`appendMemoryIndex` 新落盘一条记忆时，若 `02-Memory/_索引.md` 的表格后还有别的文字（如表下注释/尾注），新行会插到文末并把表格打断。现统一走 `insertMemoryIndexRow()`：只插在最后一行表格行之后，保留表头与尾注。
- 修复：同一条记忆重复落盘时，索引按 `id` 判重（原先按反引号包住的 id 文本判断，跨设备/旧格式差异会重复追加）；判定仍以整行内容为准，同 id 不同行不重复、同 id 同行不重复。
- 重构：流水行拼装抽为 `memoryIndexRow(fact)`（`| 日期 | 类型 | 结论≤60字 | id |`，日期取该条 `created` 而非写入时刻），新建索引文档抽为 `memoryIndexDoc(row)`；两者均导出供测试调用。
- 测试：新增 1 项（`tests/memory-types.test.js`「记忆写入流水」），覆盖行格式、非 `mf_` id 拒收、插入位置、尾注保留、幂等与缺表头重建；全量 59/59 通过。

## 1.3.2 — 记忆水合与写入修复（2026-12-30）

- 修复：分层记忆水合（`VaultStore.hydrateMemory` / `hydrateMemoryLayers`）误走写入侧冲突门，导致库内全部记忆被标成 `review_required`；水合现尊重笔记原 `status`。
- 修复：`LayeredMemoryStore.add()` 把 `detectConflicts()` 的空数组当冲突（真值判断），新增 `status` 判定改写为 `.length`；冲突项改为展开入列表。
- 修复：行尾注释的 `confidence=95%` / `importance=4/5` 被 `Number()` 读成 `NaN` 并变 `null`；新增 `parseConfidence` / `parseImportance` 规范化。
- 新增：`VaultStore.appendMemory()` —— 真正把结论写回「一行结论 + 行尾注释」格式（自动按类型落点、机器人字段齐全、可确认文件只加 `## 待合并更新`）；`ku_memory_add`（MCP）与 `POST /memory`（Gateway）改用此实现，写入前校验密钥并受只读模式拦截。
- 索引排除补全：`00-System/Logs`、`00-System/插件备份`、`backups`、`04-Projects`、`deliverables`、`.workbuddy-ai` 不再进入检索语料。
- 测试：新增 2 项（水合状态/元数据解析、`appendMemory` 落盘与只读拦截），全量 58/58 通过。

## 1.3.1 — 兼容性加固（2026-12-27）

- 移动端兼容：`encodeVector` 分块由 32768 降至 8192，避免旧 Android WebView / iOS WKWebView 的调用栈溢出；补 1536/4096 维向量 round-trip 测试。
- 样式回退：`styles.css` 的 13 处 `color-mix()` 增加 `@supports` 渐进增强与静态回退，旧 WebView 下仍保持可读的背景、边框与焦点态。
- 传输兼容：新增 `withAbort` 竞态守卫，低版本 Obsidian 的 `requestUrl` 忽略 `signal` 时「停止」按钮仍立即生效；供应商 400/422 思考参数熔断扩展识别 `unsupported parameter` 等错误体。
- 剪贴板兼容：`copyText` 在 `navigator.clipboard` 不可用时回退到 `execCommand("copy")`。
- 缓存与同步：`cache.json` 超过 40MB 时提示；新增「轻量索引模式」（仅离线 BM25，不加载/写入向量缓存），降低移动端同步压力。
- 回归测试：新增 7 项兼容测试（向量编解码、中止竞态、剪贴板回退、1.0.1→1.3.1 四代设置迁移、记忆 schema、cache.json v1 混合 chunk id），全量 53/53 通过。

## 1.3.0 — Core v2 架构升级与 Studio UI 重构（2026-12-27）

- 新增 `src/core/` 五个零依赖核心模块：`knowledge-model.js`（OKF v0.3 / Markdown / LLM Wiki 统一模型与 Bundle）、`hybrid-retrieval.js`（BM25 + 向量 + RRF + 本地/HTTP Reranker + 引用打包）、`memory-layers.js`（五层记忆 / 去重合并 / 冲突检测 / 上下文压缩）、`model-router.js`（复杂度路由 / 自定义规则 / 成本统计 / 超时重试 / 故障降级）、`agent-runtime.js`（DAG 规划 / 工具权限 / 状态机超时 / 多角色协作）。
- `build.mjs` 将 core 模块打包进单文件 `main.js`，保持 Obsidian 桌面/Android 兼容与全部原有导出；新增 38 项核心与插件集成测试，全量 45/45 通过。
- 插件检索默认启用混合检索：无 Embedding API 也可离线 BM25 检索，向量异常自动降级；引用补充 `source/heading/bm25/vector/provenance`。
- 插件新增设置 `hybrid / router / memoryLayers / okfExportDir` 与命令「导出 OKF v0.3 知识包」；分层记忆只读水合注入，模型路由按 `router.rules` 生效。
- 新增 `server/` 零依赖访问层：stdio MCP Server、本地 REST Memory Gateway（默认 127.0.0.1、只读、令牌从环境变量读取）、CLI 与配置示例；Codex / OpenCode / Claude Code 可共享同一份知识与记忆。
- 文档：新增 `docs/CORE-ARCHITECTURE.md`，校正 `ARCHITECTURE.md` 的历史基线偏差。

### Studio UI 重构与设置卡片

- 设置页按功能重组，新增「核心引擎 / Core v2」标签：卡片式路由规则编辑器（关键词、目标 profile、优先级、删除/新增）、实时路由试算、故障降级链、混合检索权重与 Reranker、分层记忆预算、OKF 导出目录与一键导出。
- 侧栏升级为圆角 Studio v4 皮肤，工具调用行支持折叠；覆盖桌面浅色/深色与移动端窄屏。
- 修复 Core v2 分区标题与 OKF 导出按钮，刷新侧栏皮肤一致性。
- 适配新的单文件构建产物：CI / release 门禁改为校验 core bundle 标记与构建产物一致性。

## 1.2.0

### 记忆改为「按类型自动沉淀」

- 对话里抽取的**结论**（不再存完整问答）按五类分文件写入：偏好 `02-Memory/Preferences/自动沉淀.md`、事实 `02-Memory/Long-Term/自动沉淀.md`、经验 `02-Memory/Episodic/自动沉淀.md`、目标 `02-Memory/Long-Term/目标.md`、决定 `03-Wiki/Decisions/自动沉淀.md`；流水登记在 `02-Memory/_索引.md`。落点与 `okf_schema.yaml` 的 `memory_root`、`Standards/DATA-DICTIONARY.md` §3/§4 一致。
- **一条结论一行**，行尾 HTML 注释存机器字段（id / created / reviews / due / strength / confidence / importance / source / tags）。**改这行文字就是就地修正，删掉这一行就是遗忘**——不必进设置面板。
- 新增回合结束后的结论抽取（一次小请求，最多 3 条，temperature 0）：含密钥的结论一律拒收；与已有结论去重（精确键 + 包含关系 + 词面重合三级判定）；语义冲突只标 `review_required` 并保留旧条，不自动删。可用设置关闭。
- frontmatter 升级为 OKF v0.3 + `x-personal`：`type` 取 `Preference|Memory|Decision`，机器只写 `status: draft`。人工确认过的文件（`stable` 或有 `verified:`）不再被覆写，新结论改为追加到文末「## 待合并更新」。
- 分类型记忆文件不再被索引排除，「我的偏好是什么」这类提问可直接命中；旧版单文件 `记忆.md` 仍可读取（只读兼容，不再回写），设置页提供「把旧记忆文件按类型拆分」一次性迁移。
- **每轮提问自动关联记忆**：系统提示里按最近一条提问检索记忆并注入「## 相关长期记忆」（最多 6 条）。词面命中不足两条时改用向量索引兜底，从记忆文件的命中行行尾注释反查 id 补齐——问法与记忆用词不同也不会漏。可用设置「自动关联记忆时允许语义兜底」关闭（关闭后只走词面匹配，零额外开销）。
- 修复：`memoryFolder` 被填成标准根（`02-Memory`）时，记忆会平铺成 `02-Memory/偏好.md` 而不是落到登记表目录 —— 现在标准根与旧目录（`KU Agent`）一律归一为「留空 = 按登记表分文件」，`memoryFileForType` 也不会再把标准根当自定义目录。
- 修复：索引流水行追加在文件末尾，会把已有表格打断成两段（Obsidian 里表现为多出一个空行、并生成 `_索引 1.md` 重复文件）—— 现在插在最后一行表格数据之后。
- 修复：「人工确认过的文件不得覆写」此前全文匹配 `status: stable`，会命中正文里给人看的说明句而误判 —— 现在只检查 frontmatter 区。
- 修复：长期约束 `AGENTS.md` 的查找此前只找插件目录，现按 `02-Memory/AGENTS.md → 库根 AGENTS.md` 回退，规则真正注入系统提示。
- 修复：`foldMemoryFacts` 此前浅拷贝输入，墓碑与时间戳会写回调用方数组，连续折叠互相污染。
- 测试：`tests/memory-types.test.js`（9 项，覆盖类型映射、v0.3 往返、折叠规则、密钥拒收、待合并追加、摘要预算、抽取解析与提示词）+ 既有 `tests/memory.test.js`（6 项）共 15 项。1.2.0 发布时因测试沙箱声明白名单未收录新增的 `safeMemoryClip` / `extraMemoryMeta`，`memory-types.test.js` 有 3 项失败；现已改为自动收集顶层声明及传递依赖，并补齐 CI / 构建 / 发布测试门禁。
- 已知限制：结论抽取目前只支持 OpenAI 兼容协议（Anthropic profile 会跳过并告警）；复习曲线仍按条目时间近似，未按类型分权。

## 1.1.0 — Memory 2.0

- Introduce schema-v2 memory storage with separate durable facts and episodic session records.
- Migrate legacy session-array data in memory without discarding existing sessions.
- Fail closed when the memory data block is missing, malformed, or uses an unsupported schema; preserve the original note instead of overwriting it.
- Add durable fact fields for category, source, confidence, importance, usage time, status, pinning, and tags.
- Add agent tools to remember, search, and forget durable facts.
- Retrieve relevant durable facts and inject them into both chat and agent system context.
- Require the normal write-approval path for memory mutations.
- Keep the existing session review workflow and memory-note location.
- Fix zero-hit memory recall leakage so importance, confidence, and pin bonuses cannot surface unrelated facts without a lexical/CJK match.
- Harden settings sanitization against null or malformed profile entries and retain safe defaults when no valid profiles remain.
- Remove the private API endpoint fallback, use the official DeepSeek API base URL, and correct the default model ID to `deepseek-flash`.
- Make write auto-approval opt-in for profiles without an explicit setting.
- Add automated regression tests for recall filtering, Chinese bigram matching, deleted facts, settings sanitization, legacy migration, fail-closed behavior, and tombstone preservation.
- Add `npm test` to the CI workflow; tests, build, and JavaScript syntax validation pass.
- Verify Android runtime basics on Obsidian: durable memory write, precise retrieval, and unrelated-query rejection.
