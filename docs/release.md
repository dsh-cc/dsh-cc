# Release (npm) runbook

本文面向 dsh-cc 的维护者。tag 推送自动发布全部非 private 包到 npmjs;
版本走 lockstep(所有可发布包同版号)。发布由本仓 `.github/workflows/publish.yml`
驱动,presubmit 不做发布。

## 概述

`git push` 一个 `v*` tag 即触发 [Publish (npm)](../.github/workflows/publish.yml):
它与 presubmit 等价的全量门禁全部跑完后,再把**所有非 private 包**发布到
npmjs 并打 GitHub Release。CI 校验 tag 与版本清单一致(`scripts/check-release-version.mjs`)
才放行,防止 tag 与清单失配。发布可重跑:已发布版本自动跳过,断点续发。

**preset 插件闭包不变量**(0.7.1 起):CC preset 的每个 `@dsh-cc/*` 行必须能
从 launcher 的三个 bundle 出发、只走运行时 `dependencies`、且全部经过**非
private 包**到达 —— 由 `packages/preset/cc/tests/composition.spec.ts` 的
closure-reachability 门禁守护。`@dsh-cc/preset-cc`(及 `command-learn`、
`session-forensics`)必须保持可发布:它们一旦回到 private,preset 行在
store 安装上将无法解析(v0.5.0–v0.7.0 曾因此全线无法启动)。

## 首次发布前的手动准备(一次性)

1. **npm granular access token**(为什么:授权范围最小、无全局写入权):
   在 npmjs → Access Tokens 创建一个 granular token,权限 **Read+Write**,
   scope 选 `@dsh-cc`(若平台不提供 scope 粒度,先选 **All packages**,发布后
   收窄回 scope 粒度)。过期时间最长 **1 年**。
   然后到 GitHub repo → Settings → Secrets and variables → Actions,新建仓库
   secret **`NPM_TOKEN`**,值填该 token。发布 workflow 的发布时间(bootstrap)
   完全由它供电。

2. **`npm-publish` environment 目前没有保护规则。** 2026-12-15 实测
   `protection_rules: []`、`deployment_branch_policy: null`，因此
   publish.yml 的 `environment: npm-publish` **不提供任何人工确认**：门禁一过
   就直接发布（`v0.9.7-rc.2` 的运行在创建后 4 秒即开始）。
   要真正获得 reviewers 门控，需要在仓库 Settings → Environments →
   `npm-publish` 里配置 required reviewers。在配置之前，**确认必须发生在推
   tag 之前**——推出去就发了，没有回旋余地，且版本号不可重用。

## 发布 SOP

> **重要**：`main` 受 org ruleset 保护——**只接受 PR、禁止 merge commit**（只能
> rebase/squash）。因此不能按老流程直接 `git push origin main vX.Y.Z`。
> rebase 合并会改写 commit sha，所以 **tag 要在合并后重指到 main 上的新 sha**。

发布脚本带 dry-run:

```bash
pnpm release <x.y.z[-rc.N]> --dry-run   # 先看会改哪些版本、改哪个 tag,不改任何文件
pnpm release <x.y.z[-rc.N]>             # 改写所有可发布包版本 → 提交 → 打 tag
```

人工核对:
- 版本号与计划一致,恰为 `x.y.z`(正式)或 `x.y.z-rc.N`(预发布);
- 提交与 `vX.Y.Z` tag 就位(带 `--dry-run` 不会真的改动它们)。

本地预发布自检(需要先构建 `lib/`):先 `pnpm typecheck`(tsc -b,产出各包
`lib/` 〔src:ws:package.json#L15-L16〕),再 `pnpm check:artifacts` —— 校验每个
可发布包 tarball 内的相对导入都能解析(问题 #249 类缺陷的门禁)
〔src:ws:scripts/check-publish-artifacts.mjs#L1-L27〕。

然后走 PR 流程同推 main 和 tag(rebase 合并保留单 commit 线性历史):

```bash
git switch -c release-<x.y.z>                  # 从 release 提交建分支
git push -u origin release-<x.y.z>
gh pr create --title "chore(release): vX.Y.Z" --base main --head release-<x.y.z>
gh pr merge <PR号> --rebase                    # sha 会被改写!
git fetch origin main && git tag -f vX.Y.Z origin/main
git push origin vX.Y.Z --force                 # 覆盖脚本先打的旧 sha tag
```

强推 tag 会触发 [Publish (npm)](../.github/workflows/publish.yml) 重跑(幂等:
脚本先打的旧 sha tag 触发的首跑会因 tag 不在 main 祖先上失败,新跑放行)。
workflow 校验 `vX.Y.Z` 必须落在 `origin/main` 上的提交。推完去 Actions 观察
**Publish (npm)** 跑完、全绿。

## dist-tag 约定

- 正式版(`v1.2.3`)→ `latest`;`rc` 预发布(`v1.2.3-rc.1`)→ `next`;
  alpha 预发布(`v1.2.3-alpha.1`)→ `alpha`。
- 与 deepseek-harness 一致:**prerelease 永不占 `latest`**,装稳定版不受
  rc / alpha 干扰。
- 未知预发布标识符直接失败,不再一律进 `next`（见下文「dist-tag 与通道」）。

## 重跑语义

- `pnpm -r publish` 自动跳过 registry 上已存在的版本 → 中断后续跑是
  **断点续发**,不是重新发布。
- `--tag` **不会**对已发布版本重挂 dist-tag:`publish-packages.mjs` 对
  registry 上已存在的版本直接跳过,根本不调用 `pnpm publish`,附带的
  `--tag` 到不了 npm。挂错 dist-tag 要用 `npm dist-tag add` 重新指向;
  版本本身不可变,也无法重发。
- 同一 tag 可用 **workflow_dispatch** 手动重跑,无需重新推 tag。**必须带
  `--ref`**,否则 GitHub 读的是默认分支(即 main)上的 workflow 文件:

  ```sh
  gh workflow run publish.yml --ref <tag> -f tag=<tag>
  ```

  `--ref` 让运行用被打 tag 那个提交里的 publish.yml,这正是该版本的通道
  映射。省略它就可能在错误的通道上发布剩余包。

## 升级到 Trusted Publishing(OIDC,可选加固)

把静态 token 换成 OIDC 短时凭据;发布 workflow 已内置兼容,无需改文件。

1. npmjs 里对**每个包**:Settings → Trusted Publisher ➜ 新增 trusted publisher,
   填 `dsh-cc` / `dsh-cc` / `publish.yml` / `npm-publish`。
2. 全部包配完后,删除 GitHub 的 `NPM_TOKEN` secret。
3. 用**下一个 rc tag** 验证 OIDC 路径确能发布,再切换日常流程。
4. 若 OIDC 失败,回退 = 重新补上 `NPM_TOKEN` secret(不必动别的)。

## 与 deepseek-harness 的联动

`node scripts/check-publish-manifests.mjs`(即 pnpm `check:publish`)
在 deepseek-harness sibling 存在时,校验每个包对 `@deepseek-ai/dsh-*` 的
**peer 下限仍命中当前 pin 的 harness 版本**。升级 harness pin(`DSH_HARNESS_REF`)
跨版本族时(如 `0.1.1 → 0.2.0`)必须同步提高 peer range,否则 presubmit 会拦截。

2026-09-12:harness 锚点已迁移至 0.1.5-rc.1(`DSH_HARNESS_REF=1ef9c1fa9a`),
相关 peer 下限同步提高至 `>= 0.1.5-rc.1`。

[Superseded: the current harness anchor is 0.2.0-rc.2 (`DSH_HARNESS_REF=c1b47e41fcd5`, see `.github/workflows/presubmit.yml`).]

## token 轮换

granular token 最长 1 年。到期前在 npmjs 生成新 token 并替换 GitHub secret;
或完成上面的 OIDC 升级后不再依赖静态 token。

## Daily Release RC ladder（工作日自动提案）

工作日 08:00 北京时间（cron `0 0 * * 1-5`，UTC 00:00）由
[daily-release.yml](../.github/workflows/daily-release.yml) 跑一次**提案**
（只开 `release/v*` 分支 + PR，**从不**在本 workflow 里 tag / publish）。
决策在 `scripts/daily-release-decide.mjs`，时区按 **Asia/Singapore** 的
周一至周日自然周：

| 条件 | 动作 |
|------|------|
| 本周（周一–周日 SGT）已有正式版 `vX.Y.Z` | **跳过**全部提案 |
| main 相对上一正式版无未发布提交 | **跳过**（可触发 stuck-publish 恢复：若该正式版缺 GitHub Release 则重派 `publish.yml`） |
| 本周尚无该候选线上的 rc | 提案下一线路 `X.Y.Z-rc.1`（含周中首次跑） |
| 上一 rc 之后 main 有新提交 | 提案 `X.Y.Z-rc.(N+1)` |
| 上一 rc 之后无新提交 | 提案正式版 `X.Y.Z` |

线路 bump：`auto` 时自上一正式版以来有 conventional `feat` → minor，否则
patch；`workflow_dispatch` 可显式选 `patch` / `minor`。

### 人工门禁

1. **合并 release PR**：仍走 main 的分支保护（rebase/squash）；合并后
   [release-tag.yml](../.github/workflows/release-tag.yml) 打 tag 并
   dispatch publish。
2. **npm 发布**：`publish.yml` 的 `npm-publish` environment 需人工批准。
3. **不要**在 daily-release 里手动补 tag；缺 Release 时用
   `gh workflow run publish.yml -f tag=vX.Y.Z`。

### dist-tag 与通道

一条 tag 决定三个**相互独立**的事实，不要从一个推出另一个
（`scripts/release-channel.mjs` 是唯一来源，`check:release-channel` 守住它）：

| tag 形态 | npm dist-tag | 祖先分支 | GitHub prerelease |
| --- | --- | --- | --- |
| `vX.Y.Z` | `latest` | `main` | 否 |
| `vX.Y.Z-rc.N` | `next` | **`main`** | 是 |
| `vX.Y.Z-alpha.N` | `alpha` | `alpha` | 是 |
| 其他标识符 | 失败退出 | — | — |

`rc` 是关键反例：它发到 npm `next`，但由 daily-release 在 `main` 上切、
由 release-tag.yml 给 `main` 的合并提交打 tag，所以祖先分支是 `main`，
不是 `next`。未知标识符（`beta`、`canary`、拼错）一律失败退出，不再沿用
旧的「所有预发布都进 `next`」。

prerelease **永不**占 `latest`（与上文「dist-tag 约定」一致）。

### alpha 通道发布

`main`、`next`、`alpha` 三线都受分支规则集保护（PR-only、
`required_linear_history`、禁止非快进），所以**不能**直接推分支。顺序：

1. `git checkout -B alpha origin/alpha`；确认 `HEAD === origin/alpha`、工作区干净。
2. `node scripts/release.mjs 0.9.8-alpha.1 --dry-run` 过一遍，再正式跑。
3. 把提交推到 release 分支并开 PR → `alpha`，合并（squash 或 rebase，
   **合并提交会被 `required_linear_history` 拒绝**）。
4. **确认点**：把「给合并提交打 tag 并推这一个 ref」这一步向操作员复述并取得明确同意。
5. `git fetch origin alpha`，确认合并提交在 `origin/alpha` 上，然后
   `git tag v0.9.8-alpha.1 <merge-sha> && git push origin v0.9.8-alpha.1`。
6. 验证：`npm view @dsh-cc/cli dist-tags` 出现 `alpha: 0.9.8-alpha.1`，
   `latest` / `next` 不变。

**永远不要**在一条命令里同时推分支和 tag：分支会因规则集被拒、tag 会成功，
于是用了一个不在分支上的提交去发布；祖先门必然失败，而该 tag 名字再也用不了
（`release.mjs` 拒绝重建已存在的 tag）。

### 9/15 故障根因（已修）

[actions/runs/34928203604](https://github.com/dsh-cc/dsh-cc/actions/runs/34928203604)：
gate 用版本序 `v*` 选中了 `LAST_TAG=v0.7.1-rc.3`，随后
`daily-release-next-version.mjs` 拒绝 prerelease 基线导致 job 失败。
现改为单独选取最高**正式** tag 作 `lastStable`，并在候选线上爬 rc 梯；
CI **不再**调用旧的 stable-only 路径。

