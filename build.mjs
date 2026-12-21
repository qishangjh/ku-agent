import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const outputs = ["main.js", "styles.css"];
for (const f of outputs) {
  fs.copyFileSync(path.join(root, "src", f), path.join(root, f));
}

// keep the two version fields in lockstep
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
if (pkg.version !== manifest.version) {
  throw new Error(`version mismatch: package.json ${pkg.version} vs manifest.json ${manifest.version}`);
}

// syntax gate
execFileSync(process.execPath, ["--check", path.join(root, "main.js")], { stdio: "inherit" });
console.log("build ok:", outputs.join(", "), "->", pkg.version);
