/* Obsidian community plugin release contract checker (zero dependencies).
 * Run: node scripts/check-obsidian-release.mjs [release-tag]
 * Verifies marketplace requirements: manifest.json, versions.json, built assets,
 * tag/version alignment, and CHANGELOG coverage.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const json = (p) => JSON.parse(read(p));
const SEMVER = /^\d+\.\d+\.\d+$/;

export function checkObsidianRelease(tagArg = process.env.REL_TAG || process.argv[2] || "") {
  const errors = [];
  const manifest = json("manifest.json");
  const pkg = json("package.json");
  const versions = json("versions.json");
  const changelog = read("CHANGELOG.md");
  const main = read("main.js");
  const styles = read("styles.css");

  for (const key of ["id", "name", "version", "minAppVersion", "description", "author"]) {
    if (typeof manifest[key] !== "string" || !manifest[key].trim()) errors.push(`manifest.json missing ${key}`);
  }
  if (manifest.id !== "ku-agent") errors.push(`manifest.id must be "ku-agent", got ${manifest.id}`);
  if (!SEMVER.test(String(manifest.version || ""))) errors.push(`manifest.version must be X.Y.Z, got ${manifest.version}`);
  if (!SEMVER.test(String(manifest.minAppVersion || ""))) errors.push(`manifest.minAppVersion must be X.Y.Z, got ${manifest.minAppVersion}`);
  if (typeof manifest.isDesktopOnly !== "boolean") errors.push("manifest.isDesktopOnly must be a boolean");
  if (pkg.version !== manifest.version) errors.push(`package.json ${pkg.version} != manifest.json ${manifest.version}`);
  const mapped = typeof versions[manifest.version] === "string" ? versions[manifest.version] : versions[manifest.version]?.minAppVersion;
  if (mapped !== manifest.minAppVersion) errors.push(`versions.json[${manifest.version}]=${mapped} != manifest.minAppVersion=${manifest.minAppVersion}`);
  if (!main.includes('require("obsidian")')) errors.push("main.js must load the Obsidian API");
  if (/require\(\s*["']\.\.?\//.test(main)) errors.push("main.js must be single-file (no relative require, breaks mobile)");
  if (!main.includes("KU Agent core bundle")) errors.push("main.js is missing the core bundle marker");
  if (!styles.trim()) errors.push("styles.css is empty");
  if (!changelog.includes(`## ${manifest.version}`)) errors.push(`CHANGELOG.md missing section for ${manifest.version}`);

  const tag = String(tagArg).replace(/^v/, "").trim();
  if (tag && tag !== manifest.version) errors.push(`release tag ${tag} != manifest.json ${manifest.version}`);

  // Every semver tag in the repo must have a versions.json entry (Obsidian downgrade path).
  let tags = [];
  try { tags = execFileSync("git", ["tag", "--list"], { cwd: root, encoding: "utf8" }).trim().split(/\r?\n/).filter(Boolean); } catch (_) {}
  for (const t of tags) {
    const clean = t.replace(/^v/, "");
    if (SEMVER.test(clean) && !versions[clean]) errors.push(`versions.json missing entry for tag ${clean}`);
  }
  return { ok: errors.length === 0, errors, version: manifest.version, minAppVersion: manifest.minAppVersion, assets: ["main.js", "manifest.json", "styles.css"] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const res = checkObsidianRelease();
  if (!res.ok) { console.error("Obsidian release check failed:\n" + res.errors.map((e) => " - " + e).join("\n")); process.exit(1); }
  console.log(`Obsidian release check ok: ${res.version} (minApp ${res.minAppVersion}), assets: ${res.assets.join(", ")}`);
}
