/* KU Agent Core CLI — status / search / memory / export-okf / route / plan / mcp / gateway */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { VaultStore } = require("./vault-store.js");
const { createMcpServer } = require("./mcp-server.js");
const { createGateway } = require("./gateway.js");

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (["write", "help"].includes(k)) out.flags[k] = true;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else out._.push(a);
  }
  return out;
}

function loadConfig(filePath) {
  if (!filePath) return {};
  try { return JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8")); } catch (_) { return {}; }
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const cmd = args._[0] || "help";
  if (cmd === "help" || args.flags.help) {
    process.stdout.write([
      "KU Agent Core CLI",
      "  node server/cli.js status   --vault <dir>",
      "  node server/cli.js search   --vault <dir> --q <query> [--topK 8]",
      "  node server/cli.js memory   --vault <dir> [--q <query>]",
      "  node server/cli.js export-okf --vault <dir> [--out <dir>]",
      "  node server/cli.js route    --vault <dir> --q <task>",
      "  node server/cli.js plan     --vault <dir> --q <goal>",
      "  node server/cli.js mcp      --vault <dir> [--write]",
      "  node server/cli.js gateway  --vault <dir> [--port 8765] [--write]",
      "Auth: KU_GATEWAY_TOKEN, KU_GATEWAY_WRITE=1; model keys via env only (never in config/source).",
    ].join("\n") + "\n");
    return 0;
  }
  const cfg = loadConfig(args.flags.config || path.join(__dirname, "ku-agent.config.json"));
  const store = new VaultStore({
    root: args.flags.vault || cfg.vault || process.cwd(),
    writeEnabled: !!args.flags.write || process.env.KU_GATEWAY_WRITE === "1",
    profiles: cfg.profiles || [],
    rules: cfg.rules || [],
    fallbackChain: cfg.fallbackChain || [],
    routerConfig: cfg.retrieval || {},
  });
  await store.sync();
  const q = String(args.flags.q || "");
  switch (cmd) {
    case "status": process.stdout.write(JSON.stringify(store.status(), null, 2) + "\n"); break;
    case "search": process.stdout.write(JSON.stringify(await store.search(q, { topK: Number(args.flags.topK) || 8 }), null, 2) + "\n"); break;
    case "memory": process.stdout.write(JSON.stringify(q ? store.memory.search(q) : store.memory.all(), null, 2) + "\n"); break;
    case "export-okf": {
      const bundle = store.exportOkf({ force: true });
      if (!bundle.ok) { process.stderr.write(JSON.stringify(bundle.errors) + "\n"); return 1; }
      if (args.flags.out) {
        const dir = path.resolve(args.flags.out);
        fs.mkdirSync(path.join(dir, "markdown"), { recursive: true });
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(bundle.manifest, null, 2));
        fs.writeFileSync(path.join(dir, "knowledge.jsonl"), bundle.jsonl);
        for (const item of bundle.markdown) {
          const target = path.join(dir, "markdown", item.path);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, item.content);
        }
        process.stdout.write(`OKF bundle exported: ${bundle.manifest.entry_count} entries -> ${dir}\n`);
      } else process.stdout.write(bundle.jsonl);
      break;
    }
    case "route": process.stdout.write(JSON.stringify(store.router.route(q), null, 2) + "\n"); break;
    case "plan": process.stdout.write(JSON.stringify(new (require("../src/core/agent-runtime.js").TaskPlanner)().plan(q), null, 2) + "\n"); break;
    case "mcp": await createMcpServer(store).startStdio(); break;
    case "gateway": {
      const gw = createGateway(store);
      const addr = await gw.start(Number(args.flags.port) || 8765, args.flags.host || "127.0.0.1");
      process.stdout.write(`KU Agent Gateway listening on http://${addr.host}:${addr.port}\n`);
      break;
    }
    default: process.stderr.write(`unknown command: ${cmd}\n`); return 1;
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((e) => { process.stderr.write(String(e?.message || e) + "\n"); process.exitCode = 1; });
}

module.exports = { main, parseArgs, loadConfig };
