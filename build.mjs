import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const outputs = ["main.js", "styles.css"];

// test gate: never emit plugin artifacts from a tree with failing tests
execFileSync(process.execPath, ["--test"], { cwd: root, stdio: "inherit" });

// keep package.json / manifest.json / versions.json in lockstep
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const versions = JSON.parse(fs.readFileSync(path.join(root, "versions.json"), "utf8"));
if (pkg.version !== manifest.version) {
  throw new Error(`version mismatch: package.json ${pkg.version} vs manifest.json ${manifest.version}`);
}
const entry = versions[manifest.version];
const minAppVersion = typeof entry === "string" ? entry : (entry && entry.minAppVersion);
if (minAppVersion !== manifest.minAppVersion) {
  throw new Error(`versions.json[${manifest.version}]=${minAppVersion} vs manifest.minAppVersion=${manifest.minAppVersion}`);
}

// copy src -> root and verify byte-for-byte equality
for (const f of outputs) {
  const src = path.join(root, "src", f);
  const dst = path.join(root, f);
  fs.copyFileSync(src, dst);
  if (!fs.readFileSync(src).equals(fs.readFileSync(dst))) {
    throw new Error(`artifact mismatch after copy: ${f}`);
  }
}

// syntax gate
execFileSync(process.execPath, ["--check", path.join(root, "main.js")], { stdio: "inherit" });
console.log("build ok:", outputs.join(", "), "->", pkg.version);
