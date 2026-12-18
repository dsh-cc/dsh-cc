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

2. **建议创建 GitHub Environment `npm-publish`** 并配 required reviewers
   (为什么:publish.yml 的 `environment: npm-publish` 引用它,给发布加一道
   人工确认;若不存在,GitHub 会在首次运行时**隐式自动创建**,不影响 workflow
   运行 —— 创建它只是获得 reviewers 门控)。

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
git switch -c release/v<x.y.z>                 # 分支名必须以 release/v 开头
git push -u origin release/v<x.y.z>
gh pr create --title "chore(release): vX.Y.Z" --base <通道分支> --head release/v<x.y.z>
gh pr merge <PR号> --rebase                    # rebase 合并:required_linear_history 拒绝 merge commit
```

> **从 v0.9.8-rc.1 起:不要手工推 tag,也不要 `--force` 覆盖 tag。**
> 合并 release PR 后,[release-tag.yml](../.github/workflows/release-tag.yml)
> 会给**合并提交**打 tag 并 dispatch publish(`--ref <tag>`,让这次运行读 tag
> 所指提交里的 workflow 文件)。手工推 tag 会多触发一次 Publish 运行:包全部
> 跳过、`gh release create` 因 Release 已存在而失败。
>
> 旧流程(本地 `git tag -f` + `git push --force` 覆盖 tag)已废弃:它假设 tag
> 可以重指,而 registry 上的版本不可重发,覆盖 tag 只会让两个 sha 指向同一版本
> 名,祖先门随机红绿。

跑完在 Actions 观察 **Release Tag** → **Publish (npm)** 两个运行。Publish 的
head ref 必须是那个 tag(证明 `--ref` 生效),祖先门必须指向对应通道分支
(`origin/main` / `origin/next` / `origin/alpha`)。

## dist-tag 约定

- 正式版(`v1.2.3`)→ `latest`;`rc` 预发布 → `next`;`alpha` 预发布 → `alpha`。
- 通道由 tag 的 prerelease 标识符决定(`scripts/release-channel.mjs`),未知
  标识符 fail-closed,不会落到 `next`。
- 与 deepseek-harness 一致:**已发布过的 prerelease 不会把 `latest` 拉过去**,
  装稳定版不受 rc 干扰。**例外:包的首次发布没有历史版本,`latest` 会被那个
  prerelease 版本一起占上**(构造性行为,不是事故;v0.9.7-rc.1 的
  `plugin-dsh-cc-mode`、v0.9.8-rc.1 的三个新包都是这样)。

## 重跑语义

- `pnpm -r publish` 自动跳过 registry 上已存在的版本 → 中断后续跑是
  **断点续发**,不是重新发布。
- **`--tag` 不会给已发布版本重挂 dist-tag**:`scripts/publish-packages.mjs` 对
  已存在的版本直接 skip,根本不会调用 pnpm publish,所以额外的 publish 参数也
  传不到 npm。要校正 dist-tag 只能用 `npm dist-tag add <pkg>@<ver> <tag>`。
- 同一 tag 可用 **workflow_dispatch** 手动重跑,路径必须带上 tag 本身:
  `gh workflow run publish.yml --ref <tag> -f tag=<tag>`。不带 `--ref` 会跑默认
  分支的 workflow 文件,祖先门与 dist-tag 映射都按那条线判,对非 main 线的 tag
  会直接拒。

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
2. **npm 发布**：`publish.yml` 的 `npm-publish` environment **没有** protection
   rules(实测 `protection_rules: []`),所以**合入 release PR 就等于发布**。人工
   确认必须发生在合并之前,不是合并之后。
3. **不要**在 daily-release 里手动补 tag；缺 Release 时用
   `gh workflow run publish.yml -f tag=vX.Y.Z`。

### dist-tag

- 预发布（`vX.Y.Z-rc.N`）→ npm dist-tag **`next`**
- 正式版（`vX.Y.Z`）→ npm dist-tag **`latest`**
- prerelease **永不**占 `latest`（与上文「dist-tag 约定」一致）

### 9/15 故障根因（已修）

[actions/runs/34928203604](https://github.com/dsh-cc/dsh-cc/actions/runs/34928203604)：
gate 用版本序 `v*` 选中了 `LAST_TAG=v0.7.1-rc.3`，随后
`daily-release-next-version.mjs` 拒绝 prerelease 基线导致 job 失败。
现改为单独选取最高**正式** tag 作 `lastStable`，并在候选线上爬 rc 梯；
CI **不再**调用旧的 stable-only 路径。

