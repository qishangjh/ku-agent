import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { checkObsidianRelease } from "../../scripts/check-obsidian-release.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("Obsidian marketplace release contract passes on current tree", () => {
  const res = checkObsidianRelease("1.3.3");
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.deepEqual(res.assets, ["main.js", "manifest.json", "styles.css"]);
  assert.equal(res.version, "1.3.3");
  assert.equal(res.minAppVersion, "1.7.2");
});

test("Obsidian marketplace release contract accepts v-prefixed tag and rejects mismatched tag", () => {
  assert.equal(checkObsidianRelease("v1.3.3").ok, true);
  const bad = checkObsidianRelease("9.9.9");
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("release tag 9.9.9")));
});

test("all semver tags have versions.json entries for Obsidian downgrade lookup", async () => {
  const fs = await import("node:fs");
  const versions = JSON.parse(fs.readFileSync(root + "versions.json", "utf8"));
  for (const tag of ["1.0.1", "1.1.0", "1.2.0", "1.3.0", "1.3.1", "1.3.2", "1.3.3"]) assert.ok(versions[tag], `missing versions.json entry for ${tag}`);
});
