# KU Agent 发布规则（Obsidian 社区插件市场）

依据 `obsidianmd/obsidian-releases` 官方说明：Obsidian 通过仓库 `manifest.json` 判断最新版本，按**与 `manifest.json` 版本完全一致的 GitHub Release tag** 下载 `manifest.json`、`main.js`、`styles.css`（若有）；`versions.json` 用于按 Obsidian 版本回退兼容版本。

## 硬性契约

1. `manifest.json`：`id=ku-agent`、`name`、`version`（`X.Y.Z`）、`minAppVersion`（`X.Y.Z`）、`description`、`author`、`isDesktopOnly` 必填且合法。
2. `package.json` 的 `version` 与 `manifest.json` 一致；`versions.json` 必须包含当前版本及**所有历史 semver tag** 的 `minAppVersion` 映射。
3. GitHub Release tag 必须与 `manifest.json.version` 一致（`1.3.1` 或 `v1.3.1` 均可，推荐无前缀 `1.3.1`）。
4. Release 资产必须直接附带在 Release 上，文件名精确为：`main.js`、`manifest.json`、`styles.css`。
5. `main.js` 为单文件 CommonJS，必须 `require("obsidian")`，禁止相对 `require`；`src/core/*.js` 由 `build.mjs` 打包进 `main.js`。
6. `CHANGELOG.md` 包含当前版本小节。

## 本地校验

```bash
npm test                       # 全量测试（含 Obsidian 发布契约测试）
npm run build                  # 版本一致 + 打包 + 双语法门禁
npm run check:release          # 校验 manifest / versions / 资产 / tag / CHANGELOG
npm run check:release -- 1.3.1 # 指定 tag 校验
```

## 自动化流程

- `ci.yml`：每次 push/PR 运行测试、构建、core bundle 标记检查与 `npm run check:release`。
- `release.yml`：`release: published`、`push: tags: ['*']` 与手动触发均会：
  1. 跑测试与构建门禁；
  2. 运行 `npm run check:release`（校验 tag 与 manifest/versions 一致）；
  3. 若 tag 尚无 Release 则自动 `gh release create`；
  4. 幂等上传 `main.js`/`manifest.json`/`styles.css`（**不覆盖**已存在资产，避免破坏构建证明）；
  5. 用 `actions/attest-build-provenance` 生成构建证明。

## 发布步骤

1. 更新 `manifest.json` / `package.json` / `versions.json` 与 `CHANGELOG.md` 版本号；
2. `npm test && npm run build && npm run check:release`；
3. 提交并打 tag：`git tag -a 1.3.1 -m "..." && git push origin main --tags`；
4. 工作流自动创建 Release 并附加资产；或在 GitHub 手动新建 Release 后由工作流补齐资产；
5. 在 BRAT 或 Obsidian 社区插件目录提交 `qishangjh/ku-agent` 即可。

> 注意：本机 OAuth 凭据缺 `workflow` scope，推送涉及 `.github/workflows/` 的提交需要带 `workflow` 权限的 PAT。
