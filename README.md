<div align="center">

# 🪶 KU Agent

**All-in-one AI knowledge assistant for Obsidian.**
对话 · 检索 · 整理 · 智能体编辑，一个侧边栏全搞定。

[![Release](https://img.shields.io/github/v/release/qishangjh/ku-agent?color=7c5cff&label=release)](https://github.com/qishangjh/ku-agent/releases)
[![Downloads](https://img.shields.io/github/downloads/qishangjh/ku-agent/total?color=2da44e&label=downloads)](https://github.com/qishangjh/ku-agent/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/desktop%20%C2%B7%20mobile-483699)](#-install-manual--beta)

</div>

> KU Agent turns your vault into an AI workspace: **citation-backed RAG chat**, a **tool-using agent** that edits notes *with an undo stack*, a **decompose → confirm → execute** task orchestrator, and a **local-first** hybrid index — on top of any OpenAI-/Anthropic-compatible provider you already use.

---

## ✨ Highlights

| | Feature | |
|---|---|---|
| 💬 | **Fused RAG chat** — every answer is grounded in your notes with clickable citations. | 每个回答都带原文引用 |
| 🧰 | **Agent workspace** — read / search / create / edit / move / delete notes, web search, memory, sub-agents, planning — with write-confirmation gates. | 工具循环 + 写入门禁 |
| ↩️ | **Undo stack** — every agent write is revertible, one click, across sessions. | 智能体改的每笔都可撤销 |
| 🧩 | **Task orchestrator** — big requests become a step list you approve before execution. | 拆解 → 确认 → 执行 |
| 🔎 | **Hybrid index** — keyword + vector retrieval; content-hash chunk IDs mean edits only re-embed changed sections. | 增量向量索引 |
| 🔌 | **Provider-agnostic** — DeepSeek, Qwen, GLM, Kimi, OpenRouter, or a fully local gateway. No lock-in, no bundled keys. | 任意兼容端点 |
| 🧠 | **Memory 2.0** — schema-v2 durable facts + episodic sessions, explicit remember/search/forget tools, relevant fact recall in agent context, fail-closed legacy migration. | 事实记忆 · 跨会话召回 · 安全迁移 |
| 🌏 | **Bilingual UI** & **mobile-ready** — interface in 中文/English, no native deps, works on phones. | 中英双语 · 双端可用 |

## 🚀 Quick start

1. **Install** — Obsidian → Settings → Community plugins → search **KU Agent** (or [install manually](#-install-manual--beta) for the beta).
2. **Add a provider** — in the plugin settings, create a chat profile with your base URL, API key and model ([examples](#-provider-recipes)).
3. **Open the sidebar** — click the KU Agent ribbon icon. Ask something from your notes; answers arrive with citations.

Enable semantic search by configuring an OpenAI-compatible embeddings endpoint once — the index builds itself in the background on first run. Offline BM25 hybrid retrieval works without any embedding API.

## 🧠 Core v2 · Shared Knowledge & Memory for External AI Clients

The vault's Markdown + OKF files stay the single source of truth. A zero-dependency `server/` exposes them to Codex, OpenCode, Claude Code and other clients via MCP or a localhost REST gateway:

```bash
node server/cli.js status --vault D:/KL
node server/cli.js search --vault D:/KL --q "your question"
node server/cli.js mcp --vault D:/KL                    # stdio MCP (read-only by default)
KU_GATEWAY_TOKEN=... node server/cli.js gateway --vault D:/KL --port 8765
```

See [docs/CORE-ARCHITECTURE.md](docs/CORE-ARCHITECTURE.md) and [server/ku-agent.config.example.json](server/ku-agent.config.example.json) for tool list, client config snippets and routing rules. No API keys are bundled.

## 📸 Screenshots

**Chat** — streaming answers with inline citation chips; click one to jump to the source note.

![Chat interface](docs/screenshots/chat.png)

**Agent tools** — every vault read/write shows a collapsible tool-call card;
diff preview with per-file approve / deny before any change lands.

![Agent tool calls](docs/screenshots/tools.png)

**Settings** — manage multiple OpenAI / Anthropic-compatible providers and
pick a default model per profile.

![Settings](docs/screenshots/settings.png)

## 🔌 Provider recipes

Any endpoint speaking the OpenAI or Anthropic wire protocol works. Common starting points:

| Provider | Base URL | Notes |
|---|---|---|
| DeepSeek | `https://api.deepseek.com/v1` | reasoning toggle via thinking budget |
| Qwen (DashScope) | `https://dashscope.aliyuncs.com/compatible-mode/v1` | also serves embeddings |
| Zhipu GLM | `https://open.bigmodel.cn/api/paas/v4` | |
| Moonshot Kimi | `https://api.moonshot.cn/v1` | |
| OpenRouter | `https://openrouter.ai/api/v1` | one key, many models |
| Ollama (local) | `http://localhost:11434/v1` | model list auto-discovered |
| LM Studio (local) | `http://localhost:1234/v1` | |

Per-profile settings: max output tokens, tool iterations, reasoning tier (`auto` / `fast` / `balanced` / `deep`), write auto-approval is off by default.

## 🔒 Privacy

- Everything — index, history, API keys — stays in `Vault/.obsidian/plugins/ku-agent/`. **Nothing** leaves your machine except requests to the model endpoints *you* configure.
- The plugin ships no keys, no telemetry, no remote code.
- 索引、历史、密钥全部只存本地插件目录；除你配置的模型 API 外不发生任何网络请求。

## 🛠 Install (manual / beta)

Drop `main.js`, `manifest.json`, `styles.css` into `Vault/.obsidian/plugins/ku-agent/`, then enable it in Settings → Community plugins. The three files are attached to every [GitHub release](https://github.com/qishangjh/ku-agent/releases).

## 🧭 Development

The human-editable sources are `src/main.js` (hand-written CommonJS) and `src/styles.css`. `npm run build` copies them to the plugin root as `main.js` / `styles.css` and syntax-checks the result — the very same command runs in CI, where release assets are rebuilt from source and cryptographically attested, so every published `main.js` is reproducible. For day-to-day hacking: edit `src/`, `npm run build`, reload Obsidian. Architecture notes live in [ARCHITECTURE.md](ARCHITECTURE.md).

## License

[MIT](LICENSE) © [qishangjh](https://github.com/qishangjh)
