# KU Agent

An all-in-one AI knowledge assistant for Obsidian: RAG Q&A with citations, an agentic note-editing workspace with tool use and undo, and a "decompose → confirm → execute" task orchestrator.

KU Agent 是一个面向 Obsidian 的 AI 知识助手与知识库工作台，把对话、检索、整理和智能体编辑整合在同一个侧边栏里。

## Features 功能

- **Fused RAG chat 融合问答** — local vector index (configurable embedding model, content-hash chunk ids so edits only re-embed changed sections), retrieval-grounded answers with citations. 本地向量索引 + 引用溯源。
- **Agent workspace 智能体工作台** — 22 tools (read/search/create/edit/move/delete notes, web search, semantic search, memory, sub-agents, plan/task) with write confirmation gates and a full **undo stack** for every agent write. 工具循环 + 写入门禁 + 撤销。
- **Task orchestrator 任务编排** — complex requests are decomposed into steps, shown for confirmation, then executed. 拆解→确认→执行。
- **Memory 记忆** — reusable facts are written to a memory note (kept out of the index to avoid feedback loops). 跨会话记忆笔记。
- **Context management 上下文管理** — CJK-aware token estimation, rolling summaries for long conversations. 自动压缩长对话。
- **Provider-agnostic 多服务商** — any OpenAI-compatible or Anthropic-compatible endpoint (DeepSeek, Qwen/DashScope, GLM, Kimi, OpenRouter, local gateways such as ollama/LM Studio via `/v1/models` catalog…), with per-profile models, reasoning effort / thinking budget, and a built-in service preset list.
- **Bilingual UI 中英双语** — interface and assistant prompts switch in settings.
- **Mobile-friendly 双端可用** — no native dependencies; uses Obsidian `requestUrl` / `vault.adapter` only.

## Privacy 隐私

- All data lives in your vault's plugin folder (`data.json`, `cache.json`, …). Nothing is sent anywhere except the model endpoints **you** configure.
- API keys are entered by you in settings and stored locally; they are never bundled or transmitted by the plugin itself.
- 索引、历史、密钥全部只存在本地插件目录；除你配置的模型 API 外不发生任何网络请求。

## Install 安装

1. Obsidian → Settings → Community plugins → Browse, search **KU Agent** and install (once listed in the community directory).
2. 或在浏览器打开 `obsidian://show-plugin?id=ku-agent`。
3. Manual: put `main.js`, `manifest.json`, `styles.css` into `Vault/.obsidian/plugins/ku-agent/` and enable it.

Then open the KU Agent sidebar and add a provider (base URL + API key + model) in settings.

## Setup 配置要点

- **Chat profiles** — one per provider/model; set max output tokens & iterations; optionally auto-approve writes per profile.
- **Embeddings** — configure an OpenAI-compatible embeddings endpoint once to enable semantic search; the index builds on first run.
- **Web search** — optional Tavily key for the agent's `web_search` tool.
- **Reasoning** — `auto` (default, endpoint decides), `low` (fast tier), `medium/high/xhigh` (thinking-budget ladder for models that support it).

## Build 开发

No build step — the plugin is a single hand-written CommonJS `main.js`. Edit `main.js` / `styles.css`, save, and reload Obsidian.

## License

[MIT](LICENSE)
