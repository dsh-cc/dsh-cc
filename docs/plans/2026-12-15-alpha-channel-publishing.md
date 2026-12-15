# Wire the alpha publishing channel, then release v0.9.8-alpha.1

- **Date**: 2026-12-15
- **Status**: REV 5 — **FINAL**. Round 3: critic **GO-WITH-CHANGES**
  (1×P1 + 4×P2), grok **GO-WITH-CONCERNS** (0 P0/P1, 4×P2). Every P1 and every
  P2 is folded below. **Zero open P0/P1 on both working seats.**
- **Seat reduction**: codex is recorded as unavailable for rounds 2-3 (bridge
  exited 101 twice, replaying its round-1 text); its round-1 findings are
  folded. Two seats (critic + grok bridge) carried the final verdict.
- **Ledger**: R1 cold — critic GWC, codex NO-GO, grok NO-GO (3 P0).
  R2 delta — critic GO, grok NO-GO (2 P1). R3 — critic GWC (1 P1: the false
  human-approval claim at `docs/release.md:139`), grok GWC (0 P0/P1).
- **Seat note**: codex participated in R1 (its 4 P1 + 3 P2 are folded here) but
  its R2/R3 bridge runs returned cached round-1 text and exited 101; the box is
  recorded rather than silently filled.
- **Deliverable**: (A) wire the alpha publishing channel; (B) release
  `v0.9.8-alpha.1` off `origin/alpha`.

## 0. What the review overturned

Two facts I had not checked, both independently confirmed by ≥2 seats and
re-verified here:

1. **`alpha` is protected by org ruleset `22367074`** ("PRs & conventional
   commits", `target: branch`, active, no bypass actors), rules
   `pull_request`, `non_fast_forward`, `required_linear_history`, `creation`,
   `deletion`. `gh api repos/dsh-cc/dsh-cc/rules/branches/alpha` returns
   exactly those five; classic branch protection is **not** used (404).
   **Consequence**: `git push origin alpha <tag>` — REV 1 §4 step 3 — is
   *rejected for the branch and accepted for the tag*, because a tag is not a
   branch ref. The tag then fires `publish.yml`, the ancestry gate fails, and
   `release.mjs:194-213` refuses to recreate an existing tag: a **burned tag
   name**. REV 1's sequence was unlandable.
2. **Publishing does not actually run from a tag push.** `gh run list
   --workflow "Publish (npm)" --limit 8` is `workflow_dispatch` /
   `headBranch: main` for every publish since `v0.9.5-rc.1`; the tag-push path
   last ran at `v0.9.1`. Both `release-tag.yml:161` and the documented manual
   recovery (`docs/release.md:85`) dispatch **main's** workflow file. So a fix
   that lives only on the alpha tag does not cover the recovery path, and
   main's copy still maps `-alpha.N` → `next`.

## 1. Channel model: three independent axes

REV 1 conflated them and got `rc` wrong. Verified: **`v0.9.7-rc.1` and
`v0.9.7-rc.2` are ancestors of `origin/main` but NOT of `origin/next`**
(`origin/next` tops out at `v0.9.6-rc.3`); `origin/main` and `origin/next`
have diverged. Rc releases are cut on **main** by the daily ladder. Mapping
`rc` → branch `next` would break every weekday publish the moment the file
was ported.

`scripts/release-channel.mjs` resolves three separate facts from the tag —
never one derived from another:

| version shape | npm dist-tag | ancestry branch | GH `--prerelease` |
|---|---|---|---|
| `X.Y.Z` | `latest` | `main` | false |
| `X.Y.Z-rc.N` | `next` | **`main`** | true |
| `X.Y.Z-alpha.N` | `alpha` | `alpha` | true |
| anything else | **exit 1**, naming the supported identifiers | — | — |

An unknown identifier (beta, canary, …) fails closed rather than inheriting
today's `*-*` → `next` catch-all. History check: all **44** tags are `17`
stable + `27` rc; none would be misclassified, and the daily ladder emits
only `X.Y.Z` / `X.Y.Z-rc.N` (`daily-release-decide.mjs:35-37`).

CLI contract (pinned by tests): `node scripts/release-channel.mjs <tag>
--field dist-tag|branch|prerelease` prints exactly one line —
`latest|next|alpha`, `main|alpha`, or `true|false` — and exits non-zero on an
unrecognized tag. `prerelease` prints the literal strings `true`/`false` so
shell callers never depend on emptiness.

## 2. publish.yml — four fixes, two of them mechanical traps

1. **Ancestry gate per channel** (replaces the hard-coded `origin/main`,
   `publish.yml:70-75`):
   ```
   BRANCH="$(node scripts/release-channel.mjs "$TAG" --field branch)"
   git fetch origin "$BRANCH" --quiet
   git merge-base --is-ancestor "${TAG}^{commit}" "origin/$BRANCH" || { error naming $BRANCH; exit 1; }
   node scripts/check-release-version.mjs "$TAG"
   ```
2. **dist-tag step** (`publish.yml:200-205`) — REV 1 named neither trap:
   the step has **no `working-directory`** (the checkout lives at `dsh-cc`,
   so the resolver would not be found), and a bare shell assignment does not
   survive into later steps. Both are required:
   ```yaml
   - name: Resolve dist-tag (stable → latest; rc → next; alpha → alpha)
     working-directory: dsh-cc
     run: |
       DIST_TAG="$(node scripts/release-channel.mjs "$TAG" --field dist-tag)"
       echo "DIST_TAG=$DIST_TAG" >> "$GITHUB_ENV"
   ```
3. **GH release prerelease flag** (`publish.yml:257`): derive from
   `--field prerelease`, not from `$DIST_TAG = next`. `gh release create`
   auto-marks the *highest* version as Latest, and `0.9.8-alpha.1` sorts
   above both `v0.9.6` and `v0.9.7-rc.2` — without `--prerelease` this release
   would claim GitHub's Latest.
   **Shell contract (grok-r2 P1)**: compute into a plain variable first, then
   validate, then use —
   ```bash
   PRERELEASE="$(node scripts/release-channel.mjs "$TAG" --field prerelease)"
   case "$PRERELEASE" in true|false) ;; *) echo "::error::unresolved prerelease flag"; exit 1 ;; esac
   extra=(); [ "$PRERELEASE" = "true" ] && extra+=(--prerelease)
   ```
   A bare `[ "$(cmd)" = … ]` test is **not** errexit-checked (bash ignores
   `-e` inside an `if`/test), so a failed substitution would silently drop
   `--prerelease` and still create the release. A plain assignment *is*
   errexit-checked, and the `case` makes an empty/garbage value loud.
   This fragment is the **head of the existing gh-release step**, not a
   standalone step: when `PRERELEASE=false` the final line's status is 1, which
   is harmless only because `gh release create` follows it (same shape as
   today's `publish.yml:257-258`). Pin that in the file with a comment.
4. **The file must exist on `main` too, before any `-alpha.N` tag exists.**
   The recovery/default-dispatch path runs main's copy. Same content, one
   behavior-neutral PR to `main` (for existing stable/rc tags the resolver
   returns exactly today's `latest`/`next`, and rc ancestry stays `main`).
   Do **not** copy alpha's `presubmit.yml` onto main wholesale: the two files
   differ in `DSH_HARNESS_REF` (`9c2670d3` vs `741a7ae1`) and main does not
   gate alpha branches.
   **What crosses to main** (critic-r3 P2, resolving an inconsistency between
   this item and §5): `publish.yml` (§2 items 1-3), `scripts/release-channel.mjs`
   + both test files, `scripts/release.mjs` (§5 item 4), **one added
   static-gates step** in main's own `presubmit.yml` (§5 item 6 — a one-step
   edit **ported in place** — add the step to main's own `static-gates` job;
   `static-gates` already has Node and no pnpm and main's `on:` need not grow,
   since main's CI runs its own commits. Without the step main's resolver copy
   is never tested, because vitest excludes `scripts/**`), root
   `package.json`'s script entry
   (§5 item 5), the README trio lines (§5 item 9), and the docs (§5 items
   7-8, 10-11). Everything §5 lists crosses; nothing else does.

## 3. Release sequence — ruleset-compliant

The tag must be created **after** the merge, on the SHA that is actually on
`origin/alpha` (the `release-tag.yml` idiom):

1. `git checkout -B alpha origin/alpha` (**not** `git checkout origin/alpha`,
   which detaches HEAD and makes `release.mjs:180-182`'s branch check fail with
   a confusing message); confirm `HEAD === origin/alpha` and a clean tree —
   `release.mjs`'s precondition (`:180-192`).
2. `node scripts/release.mjs 0.9.8-alpha.1 --dry-run`, then the real run:
   lockstep writes (root + **104** publishable manifests + **7** plugin
   manifests + `FALLBACK_VERSION` + the release-notes section —
   `release.mjs:225-256`), commit `chore(release): v0.9.8-alpha.1`. Its local
   tag is **discarded** (deleted) — the tag is created in step 5.
3. Push the commit to a release branch, not to `alpha`:
   `git push origin HEAD:refs/heads/release/v0.9.8-alpha.1`, open the release
   PR → `alpha`, merge (squash is fine; the ruleset requires linear history,
   which squash satisfies).
4. **Operator confirmation point.** Restate the exact remaining action — tag
   `<merge-sha>` and push that one ref — and get an explicit go. There is no
   approval gate downstream (§7): the tag push publishes.
5. `git fetch origin alpha`, verify the merge commit is on `origin/alpha`,
   then `git tag v0.9.8-alpha.1 <merge-sha>` and **push only the tag**.
   `--prerelease` keeps it off Latest; the ancestry gate passes.
6. Verify `npm view @dsh-cc/cli dist-tags` shows `alpha: 0.9.8-alpha.1` with
   `latest`/`next` untouched.

Never push branch and tag in one command (they cannot succeed together here),
and never re-tag a name once published — `publish-packages.mjs:94-97` skips
already-published versions **without** reattaching `--tag`, so a wrong tag is
not repaired by a rerun.

## 4. Recovery runbook (the hole grok called P0)

`gh workflow run publish.yml -f tag=<tag>` with no `--ref` reads the **default
branch's** file. For an alpha tag that is main's pre-fix copy → `next`.
Documented command becomes:

```
gh workflow run publish.yml --ref <tag> -f tag=<tag>
```

so the tagged commit's own workflow file runs. `docs/release.md:85` gets this
command. `release-tag.yml` is **unchanged**: its PR trigger is
`branches: [main]` only and its manual dispatch targets main, so it has no
non-main path — a channel release never goes through it (critic-r2 P2).

## 5. Changes per file

1. `scripts/release-channel.mjs` (new) — resolver + CLI per §1.
2. `scripts/release-channel.test.mjs` (new) — node:test: every table row, the
   leading-`v` tolerance, `alpha`/`alpha.1` and `rc`/`rc.1` shapes, the
   unknown-identifier rejection, the exact one-line CLI contract, exit codes.
3. `.github/workflows/publish.yml` — §2 items 1-3.
4. `scripts/release.mjs` — the working branch comes from the resolver instead
   of the hard-coded `main` (`:182`, `:188-192`) **and the push hint at `:300`
   is replaced by the safe two-phase sequence, not parameterized**
   (grok-r2 P1): today it prints `git push origin main <tag>`, which
   `daily-release.yml:196-197` already contradicts in a comment ("Pushing it
   here would fail publish.yml's ancestry gate") — and both `main` and `alpha`
   are ruleset-protected, so the branch half of that push is rejected while the
   tag half succeeds. The hint becomes: push
   `HEAD:refs/heads/release/v<version>`, open the PR, merge, then
   `git tag v<version> <merge-sha> && git push origin v<version>`. The local
   tag `:297` creates stays advisory — `daily-release.yml:196` already deletes
   it (`git tag -d`) for the same reason. **The printed hint must carry all
   three parts** (grok-r3 P2): `git tag -d v<version>` (the tag just created
   makes the later `git tag` fail and `&&` then skips the push),
   `gh pr create --base <branch>` (no `--base` targets the default branch — an
   alpha commit squash-merged into `main` is not an ancestor of `origin/alpha`),
   and the tag-on-merge-SHA tail. Likewise `publish.yml:74`'s failure text must
   stop ending in `git push origin main $TAG` / a bare branch substitution —
   that reproduces the burned-tag command; it must point at the two-phase
   sequence. The
   version-shape regex (`:41-42`) already admits `-alpha.N`. Add the
   branch-mismatch assertions to `scripts/release.test.mjs` (which today never
   spawns the CLI) — reject stable-on-alpha, alpha-on-main, rc-on-alpha,
   mismatched remote HEAD, unknown identifier, all **before** any write.
   Harness note (critic-r2 P2, corrected grok-r3 P2): `release.mjs:29-30` sets
   `ROOT` to `join(__dirname, "..")` — the **parent of `scripts/`** — so the
   fixture must place the copied (import-free) script at
   `<temp>/scripts/release.mjs`, not the repo root, and give `<temp>` a bare
   `origin` remote. Every listed assertion fails at
   `:176-213`, i.e. **before** the unconditional
   `packages/observability/version-info/src/index.ts` read (`:225-237`), so the
   fixture need not reproduce the full tree — state that in the test file so a
   later positive-path test does not silently break.
5. `package.json` — `check:release-channel`: `node scripts/release-channel.test.mjs`.
   (Not via vitest: `vitest.config.ts:96` only includes
   `packages/*/*/tests/**`, so `scripts/*.test.mjs` never run there.)
6. `.github/workflows/presubmit.yml` — one static-gates step running
   `node scripts/release-channel.test.mjs` **and** `node scripts/release.test.mjs`
   explicitly (the static job has no pnpm; the pin-sync precedent at `:214-220`
   is the shape).
7. `docs/release.md` — dist-tag table + the alpha channel runbook (§3) + the
   `--ref` recovery command (§4) **+ line 139** ("`npm-publish` environment 需
   人工批准" — false; the environment has no protection rules, so an operator
   who trusts the runbook pushes the tag and publishes with no pause; the same
   false claim is echoed at `release-tag.yml:162` and `daily-release.yml:207`,
   both corrected) **+ line 84** ("`--tag` 会对已发布版本重挂
   dist-tag"), which is false for the skip path
   (`publish-packages.mjs:94-97`) and is exactly the belief that makes an
   operator think a wrong-tag publish can be repaired by rerunning (grok-r2 P2).
8. `docs/dev.md` — replace the "not wired yet" paragraph (`:251-256`) **and the
   channel table at `:204-208`**, which still maps the `next` git branch to the
   `next` dist-tag and marks alpha "not wired yet" (grok-r2 P2); note the
   ancestry gate lives in `publish.yml` (not `release-tag.yml`, which the
   current text mis-blames).
9. `README.md:42` / `README.zh.md:42` — the `latest` / `next` / `alpha` trio.
10. `.github/workflows/daily-release.yml:208` — refresh the stale
    "dist-tag: `-rc.N` → `next`; stable → `latest`" comment.
12. **Remaining stale channel/approval lines** (grok-r3 P2), all one-line
    edits: `docs/release.md:31-34` (the "two-way mapping" prose),
    `:143-147` (the second dist-tag list), `release-tag.yml:162` and
    `daily-release.yml:207` (both echo the false human-approval claim, same as
    `docs/release.md:139`), `docs/dev.md:197-202` ("one branch per channel"
    pair table, and its alpha harness pin `841f76d3c5` → `741a7ae1`). Line
    numbers are **this branch's**; `docs/dev.md`'s not-wired paragraph is
    `:252-258` here and `:245-251` on `main` — an implementer must locate by
    content, not offset, since the two files differ.
11. `publish.yml`'s own header comments (`:4`, `:11-14`) — "Triggered by
    pushing a v\* tag" is not the operational path (dispatch on main is), and
    "`--tag` reattaches the dist-tag for versions already published"
    contradicts `publish-packages.mjs:94-97`, which skips without reattaching
    (critic-r2 P2). Correct both while editing the file.

Left alone deliberately: `release-tag.yml`'s ancestry assumption (it tags
main HEAD, so main-channel rules still apply — but §4 documents that a
non-main release must not go through it), `daily-release.yml`'s ladder
(schedule-triggered, main-only), and the harness pin.

## 6. Pre-flight hygiene

This worktree's HEAD `ced2fb1c` is **not** on `origin/alpha` (`25f37f04`) —
identical tree, different commit. Reset the branch onto `origin/alpha` before
opening the wiring PR, or the PR re-merges a duplicate of #468.

## 7. Risks

- **Two-file world**: until both main and alpha carry the resolver, the
  behavior differs by which ref runs the workflow. §2 item 4 lands main first;
  §4 makes every recovery command ref-pinned regardless.
- **`alpha` must never hold a stable release**: the resolver refuses
  `X.Y.Z` → `alpha` by construction (stable → `latest`, branch `main`), and
  `release.mjs` refuses a stable version off `main`.
- **There is NO human approval gate** (grok-r2 P2, correcting REV 2):
  `gh api repos/dsh-cc/dsh-cc/environments/npm-publish` returns
  `protection_rules: []` and `deployment_branch_policy: null`, and the
  `v0.9.7-rc.2` run started 4 s after creation. `environment: npm-publish`
  (`publish.yml:60`) therefore pauses nothing: **pushing the tag publishes as
  soon as the gate chain passes**. The operator confirmation must happen
  before the tag push, not after it.
- **Merge method**: `required_linear_history` is on and the ruleset allows
  `merge`/`squash`/`rebase`; a **merge commit is rejected**. Squash or rebase
  only (grok-r2 P2).
- **Ruleset protection is the real gate** for alpha: any release commit
  reaches the branch only through a PR, which is why §3 uses a release branch.
