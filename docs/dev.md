# Dev notes

## Node version line

`.nvmrc` holds the primary runtime line (`24`). Workflows resolve it with
`node-version-file` wherever the checkout is the commit under test: presubmit
`static-gates` and `unit-tests`, both `formal-design` jobs,
`parity-freshness`, and `daily-release` (which only ever checks out main).

`publish` and `release-tag` keep a literal `node-version: 24` instead. Both can
be dispatched against an older tag or commit that predates `.nvmrc` (`publish`
rerun with an existing tag, `release-tag` with an older `TARGET`), and a
republish must not fail on a missing version file. Keep those two literals
equal to `.nvmrc`.

presubmit `quality-gates` runs a literal `node-version: 24` — the harness
engines floor since the 0.4.0-rc.1 migration (rc.2 keeps it; the pinned sibling declares
`^24.22.3 || >=26.13.1`; Node 22 left the harness's own range). It covers
install, typecheck, bundle, exports, pack and the profile-boot smoke; it does
not run the vitest suite, which runs on the primary line only. The claim that
job proves is therefore "still builds and boots on the harness floor", not
"still passes every test". Note the residual gap this leaves: no job runs
Node 22 anymore, so this repo's own `engines: ^22.19 || >=24` floor is
currently a claim, not a guarantee — acceptable only because the harness
(the runtime the artifacts actually boot on) excluded 22 first; revisit if
this repo ever needs to re-prove its own floor.

`scripts/check-workflow-node.mjs` enforces the mechanical half of this in the
static prefix and in pre-commit: every job must carry an `actions/setup-node`
step (a job without one inherits the runner image's Node), each such step must
pin exactly one line, and a `node-version:` literal must be `.nvmrc`, the
engines floor, or — only in the `node-26-boot-smoke` job — the known-bad Node
major. A new job that skips the pin, or a harness pin bumped without its
runtime, fails there.

Why 24 is the primary line: the pinned sibling harness declares
`engines.node ^24.22.3 || >=26.13.1` and runs its own CI on 24.

`@types/node` tracks the *floor* (22.x), not the primary line. Types must
never be newer than the oldest runtime we support, or code that type-checks on
the primary line can crash on the floor.

### The node-26 known-bad line (2026-12-30)

The harness *declares* `>=26.13.1` but its profile module interception layer
breaks on node 26 (dsh-app-boot reaches into Node-internal ESM loader APIs
written against Node 24 internals): every boot dies as `tools-cc failed to
import` with 9 plugins waiting on the `tools` service, while the same profile
boots green on node 24 (verified against the 0.4.0-rc.1 and 0.4.0-rc.2 pins).
The fix belongs upstream in deepseek-harness. Until it ships:

- the launcher warns (never exits — fail-open): `nodeRuntimeNotice` in
  `packages/launcher/tui/bootstrap.mjs`, printed before the child spawns and
  repeated after a non-zero exit, so the guidance is the last line on screen;
- `command-doctor` still reports node 26 as *healthy* (it satisfies this
  repo's `engines`), an intentional disagreement: the doctor answers "is this
  version supported by the declared ranges", the launcher answers "is this
  version known to break the pinned harness right now";
- presubmit runs `node-26-boot-smoke`, an **informational** lane (step-level
  `continue-on-error`) that boots the profile on node 26 — the retirement
  oracle. The JOB badge is always green through `continue-on-error`; the
  oracle's signal is the smoke STEP's outcome (id `node26-boot`, verdict
  written to the job's step summary). The step's
  FIRST run must be inspected before trusting it as an oracle: the smoke log
  must show the incident's loader-failure signature (`tools-cc failed to
  import`), not an install/preflight failure or a Linux-only divergence — if
  it fails for a different reason, fix the lane first. Only then is the
  smoke step going green at a `DSH_HARNESS_REF` bump the signal that the
  harness fix landed.

Retirement runbook (one PR at the pin bump whose node-26 smoke step goes
green): drop `KNOWN_BAD_NODE_MAJOR` and the `nodeRuntimeNotice` call sites in
`packages/launcher/tui` (one initial print + two exit-handler repeats in
`bin/dsh-cc.js`, plus the export in `bootstrap.mjs`), drop the
`badMajorJobs` exception (and its test
cases) in `scripts/check-workflow-node.mjs`, and drop `continue-on-error`
from the lane — at that point the lane becomes a normal required gate
proving the harness's node-26 claim.

## pnpm verification on network-restricted hosts

pnpm 11.7.0 verifies package integrity against registry attestations and
re-verifies the lockfile against supply-chain policies whenever its stat
(size/mtime/inode) changes. Crucially, pnpm fetches these per-package
attestations **even under `--offline`** — each one retrying ~10s against
registry.npmjs.org — so on a host where the registry is unreachable, any
install-resolution (`pnpm install`, `pnpm install --lockfile-only`) stalls
~10s per uncached package and is effectively unavailable here. Recovery: run
`pnpm install --frozen-lockfile` once on a host with registry access (or let
CI be the authority), then the resolved tree is usable here.

(An earlier revision of this note claimed a `lockfile-verified.jsonl` refresh
script "lives in the repo history" — it does not; nothing usable was ever
committed, and the cache records' hash field is not reconstructible from the
lockfile text. Do not hand-write cache entries.)

What to do instead when a branch adds packages or changes dependency
declarations:

- **Preferred**: run `pnpm install --lockfile-only` on a host with registry
  access, or let CI's `pnpm install --frozen-lockfile` be the authority.
- **On this host**: edit `pnpm-lock.yaml` textually, then verify with the
  invariants below (they are exactly what the frozen check reads).

### Lockfile invariants (what `pnpm install --frozen-lockfile` checks)

For every workspace `packages/<group>/<pkg>/package.json`:

- Every name in `dependencies` / `devDependencies` / `optionalDependencies`
  appears in the package's `importers:` entry with `specifier:` equal to the
  package.json text:
  `workspace:^` keeps that specifier and gets `version: link:<relative path>`;
  `link:` deps keep the same `link:` text for both fields. `link:` and
  `workspace:` entries need no `packages:`/`snapshots:` rows.
- **Section purity**: the lockfile importer's `devDependencies` must NOT
  repeat a name that also appears in `dependencies` or `optionalDependencies`
  of the same package.json (pnpm de-dups; listing it twice fails with a count
  mismatch). The same rule applies to `dependencies` vs `optionalDependencies`.
- Entry order and quoting style are cosmetic; the comparison is
  order-insensitive.

## Pre-commit hook 环境与锁文件护栏

本地 pre-commit 只跑秒级静态 gate(spec-deps / identity / publish / readme / marketplace / size / tui-boundary / deep-imports / vendor-purity / capabilities / parity 等纯 node 脚本)。typecheck、bundle、check:exports、全量 vitest、subagent-paste 与 profile-boot smoke 交给 CI presubmit(合并门禁);需要时本地按需手动跑。

git 会向 hook 环境注入仓库绑定变量,其中 `GIT_INDEX_FILE` 在 pre-commit 中是**相对顶层目录**的 `.git/index`;子孙进程若以其他 cwd 调 git(真仓库测试、临时仓库 fixture,或 `git worktree add` 内部在 linked worktree 重跑 reset——那里 `.git` 是指针文件)会按自己的 cwd 重解析,读写错位的 index 乃至真仓库 index。`.husky/pre-commit` 因此在 gate 前 `unset` 整个 repo-pinning 变量族(CI 与按需手跑的测试同理);脚本自带 `set -e`,直接 `sh .husky/pre-commit` 裸调用时各 gate 同样全部生效(husky 的正式提交路径本就是 `sh -e`)。

**新增任何 spawn 真 git(或其他读环境外部命令)的测试,必须在 spec 模块顶同样 strip 该变量族**(参考 `packages/workspace/tool-git-worktree/tests/integration.spec.ts` 顶部)。

锁文件卫生:pre-commit 在 gate 前查一次 `git diff --quiet -- pnpm-lock.yaml`(worktree vs index),任何未暂存漂移立即拦截 —— 改 workspace 依赖须 `pnpm install`(仅限获得显式授权的环境)并把 `pnpm-lock.yaml` 与 package.json 改动放进**同一 commit** stage。正常 `git commit` 不再需要 `--no-verify`:hook 全绿是提交前提而非可选项。

## Dependency declaration contract for tests

On CI, each package's `node_modules` is populated strictly from its own
declared `dependencies` / `devDependencies` / `optionalDependencies` /
`peerDependencies` (link: targets symlinked in). A test importing a harness
package (`@deepseek-ai/*`) that the package never declares fails at test time
with `ERR_MODULE_NOT_FOUND` — even when it passes locally behind a flattened
or hand-linked root `node_modules`.

`pnpm check:spec-deps` (scripts/check-spec-deps.mjs) enforces this in
presubmit and the pre-commit gate, scanning `packages/*/tests` without needing
node_modules. When it flags an import, declare the package in the importing
package's `package.json` **and** add the matching lockfile entry (see above).

## Claude Code capability manifest / parity matrix edit loop

`docs/claude-code-capabilities.yaml` is the machine-readable source of truth
for Claude Code parity status. `README.md` (between the
`<!-- parity:matrix:start/end -->` markers) and `docs/cc-parity-matrix.md` are
**generated** — never hand-edit them. The edit loop:

1. Edit the manifest YAML (status, evidence, deviations).
2. Run `pnpm docs:parity` to regenerate the README block and the matrix.
3. Commit the manifest and both regenerated files together.

`pnpm check:capabilities` (manifest invariants) and `pnpm check:parity`
(freshness, `--check` mode) run in both the pre-commit gate and presubmit;
their paired self-tests run via `pnpm test:capabilities` and as explicit
presubmit steps. Docs citing a capability must link the matrix by anchor —
`docs/cc-parity-matrix.md#cap-<id>` — never by line number, since generated
output is not line-stable. See
`docs/plans/2026-09-03-claude-code-capability-manifest.md` for the full design.

Governance: a PR that touches capability-affecting code (preset composition,
hook bridging, command mounting, settings/permissions surface, plugin loader)
must update `docs/claude-code-capabilities.yaml` in the same PR — see the
"Capability manifest (parity docs)" section in CLAUDE.md. Reviewers: the
manifest entry is where you check that a claimed status change carries evidence
(I4 anchors) and an explicit deviation; stale generated docs are CI's job,
stale claims are yours.

## Worktree local setup

- After `bash scripts/sync-local-profile.sh web`, the `cc` agent preset is
  available in any profile: the bundle patch declares it against the harness
  agent-preset registry, and the composition ships inside the
  `@dsh-cc/preset-cc` package (no preset-copy step is needed).
- Deps in a fresh worktree: run `pnpm install --frozen-lockfile` inside the
  worktree. pnpm hard-links packages from its shared global content-addressable
  store, so this is fast, needs no network, and yields a real self-contained
  node_modules (`.bin` shims included). `dist/` is not needed either — a
  mid-work `Cannot find module` means run the install, not a build.
- A worktree's base is HEAD: uncommitted changes in the main checkout are
  invisible there. Commit or stash in the main checkout first if the worktree
  needs them.
- Never symlink node_modules from the main checkout into a worktree (the
  removed `scripts/link-worktree-deps.sh` approach): it polluted sibling
  worktrees, missed per-package node_modules, and broke `.bin`.

### Parallel harness lines (pair worktrees)

Every `@deepseek-ai/*` `link:` dependency materializes in `node_modules` as a
relative symlink that climbs out of the package tree, so **a dsh-cc checkout
resolves its harness from the sibling `deepseek-harness` directory next to
the checkout root**. The main checkout's sibling is the shared
`../deepseek-harness` clone pinned to the `DSH_HARNESS_REF` line, and flat
`.claude/worktrees/<name>` checkouts reach the same clone through the
`.claude/worktrees/deepseek-harness` symlink — so by default every checkout
follows ONE harness line.

To adapt dsh-cc to a different harness line (e.g. npm `next` when it has
diverged from `latest`) **in parallel with main-line work**, use a pair
worktree: a directory under `.claude/worktrees/` holding a dsh-cc worktree
plus its own private harness checkout as its sibling. The scaffold is
`scripts/mk-harness-pair.sh` (git-ignored location, both worktree
registrations land in their respective repos' metadata):

```bash
# create: <ref> is a sha/rev in the harness repo (e.g.
# 9c2670d3bce5275e0d1610272958121af87787bb), or a bare version like 0.2.2-rc.5
# (resolved to its `release(dsh):` commit, version re-checked)
scripts/mk-harness-pair.sh create pair-next --ref <next-line-sha-or-version>
scripts/mk-harness-pair.sh list
scripts/mk-harness-pair.sh remove pair-next   # teardown, branch kept by default
```

`create` checks out the harness at the ref, runs `pnpm install` + `build:lib`
(+ `build:native-system` with `--native` for Task/background specs), installs
the dsh-cc worktree, and verifies the node_modules links resolve into the
pair's own harness. The script needs an escalated shell when run from inside a
sandboxed session (it writes worktree metadata in both repos' `.git`).

Discipline:

- **Stale/absent harness `lib/` is the #1 false-green source** — never trust
  `tsc`/vitest output from a pair whose harness was not built after checkout.
- Sessions working on a pair should launch with their cwd inside
  `.claude/worktrees/<pair>/dsh-cc` (serena binds to the startup cwd).
- After the line lands in main: retarget `DSH_HARNESS_REF` in presubmit.yml,
  move the shared sibling clone to the new ref
  (`git checkout --detach <sha> && git clean -xfd packages && pnpm install
  --frozen-lockfile && pnpm run build:lib`), then `remove` the pair so stale
  harness snapshots do not accumulate.

### Branch lines: `main` (latest), `next`, `alpha`

The harness publishes three channels — `latest` (`X.Y.Z`), `next`
(`X.Y.Z-rc.N`) and `alpha` (`X.Y.Z-alpha.N`). dsh-cc mirrors that pairing with
one branch per channel, each pinning its own `DSH_HARNESS_REF`, so a harness
alpha bump cannot drag the stable release line with it.

| Line | Branch | Harness pin today | npm dist-tag |
| --- | --- | --- | --- |
| latest | `main` | `3c8592f541` (0.3.0-rc.2) | `latest` |
| next | `next` | `29eacede0b` (0.4.0-rc.2) | `next` |
| alpha | `alpha` | `741a7ae1a5` (0.3.0-alpha.1) | `alpha` |

The harness `next` channel has advanced onto the 0.4.0 rc line —
`dsh-v0.4.0-rc.2` is the channel tip and `next` pins it. `main` still
follows the 0.3.0 rc series (`dsh-v0.3.0-rc.2`) until a stable tag exists on
the 0.3.0 line, so the two lines are allowed to drift exactly the way this
table shows: `next` tracks the newest publishable harness rc on the current
minor, `latest` stays on the oldest un-stabilized one. That drift is the
design, not a regression — each branch pins what its channel advertises.

Rules:

- **Only harness adaptation lands on `next` / `alpha`.** Features go to
  `main` through a `worktree-*` PR and reach the channel branches by merging
  `main` in — a merge commit, never a squash, so a fix that has to travel
  back up stays cherry-pickable.
- **The merge direction is one-way until stabilization.** A channel branch
  never flows into `main` mid-line; at stabilization its pin moves to the
  stable SHA, any adaptation commits fold into a normal PR, and the stable
  tag takes `latest`. That direction is what keeps `latest` untouched by
  channel work.
- **Each branch pins its own `DSH_HARNESS_REF`** in
  `.github/workflows/presubmit.yml` **and**
  `.github/workflows/formal-design.yml` — the one value is hand-copied in both,
  so they must be moved together. `publish.yml` greps the `presubmit.yml` line
  at the tagged commit, so publishing needs no third copy, and CI caches are
  branch-scoped, so a pin change costs one cold build on that line only (the
  Lean toolchain cache is keyed on `lean-toolchain.json`, not on this pin, so
  it survives a pin move; only the pnpm-store key forks, and that entry has a
  `restore-keys` fallback).
  **Each new line also needs its `on:` extended**: both workflows gate
  `branches: [main, next]` on this branch (`presubmit.yml` additionally keeps
  `'split/vwa-*'` for stacked VWA PRs), so a `next`-based pull request runs
  the full suite, the Lean/TLA+ acceptance and a harness checkout at next's
  own pin. `alpha` gates itself the same way on its own branch.
- **Merge `main` down weekly at minimum**, or immediately after every
  harness channel release. The longer the gap, the more expensive the
  adaptation PR.
- **Local work on a channel uses a pair worktree** (previous section) at that
  channel's ref: `scripts/mk-harness-pair.sh create pair-next --ref
  0.3.0-rc.2`. The shared sibling clone stays on the `main` line so
  ordinary worktrees keep building against it.

Publishing from a channel is wired on the `alpha` branch (2026-12-15, #470)
and on `next` (2026-12-17): `publish.yml` derives the npm dist-tag, the
ancestry branch and the GitHub prerelease flag from
`scripts/release-channel.mjs`, so an `-alpha.N` tag publishes to `alpha` and is
gated against `origin/alpha`, and an `-rc.N` tag on the `next` line publishes to
`next` and is gated against `origin/next`. Unknown prerelease identifiers fail
the run instead of falling through to `next`.

**`release-channel.mjs` is line-owned, like `DSH_HARNESS_REF`.** Its `BRANCHES`
table names the branch each channel is cut from, and that differs per line: on
`main` and `alpha` an `rc` is cut on `main`, while on `next` it is cut on
`next`. Each branch therefore owns its copy, and a future port must NOT carry
`next`'s `rc → next` row over to `main` — the conflict that produces when the
copies meet is the alarm, not a bug. `scripts/release-channel.test.mjs` pins the
mapping on each line.

`main` still carries the channel-blind `publish.yml`: every `*-*` tag maps to
`next`, and the ancestry gate checks `origin/main`. That is correct for the
stable ladder it runs, and porting the resolver there is a separate port, not a
config change.

`release-tag.yml` now accepts release PRs on `[main, next]` and dispatches
publish **at the tag** (`gh workflow run publish.yml --ref "$TAG"`). The `--ref`
is load-bearing: a dispatch without it runs the default branch's copy of the
workflow, which would gate a `next`-only tag against `origin/main` and fail.
Its manual-dispatch recovery path still tags `main` HEAD, so it stays a main-line
tool; on `next`, recover with `gh workflow run publish.yml --ref <tag> -f tag=<tag>`.
The `daily-release` ladder emits just `X.Y.Z` and `X.Y.Z-rc.N` on the main line,
so an alpha tag never enters it.

## Cache hit-rate benchmark (`cache-trajectory`)

`packages/test-support/cache-trajectory` is the Item 6 benchmark: a standard
trajectory schema, a deterministic runner, a report fold, and the regression
thresholds used by the cache hit-rate suite. Hit-rate口径:
`cacheRead / (input + cacheRead)` — the harness buckets are disjoint and
`inputTokens` is uncached input only.

Three layers, ordered by flakiness risk (hard assertions only on the
deterministic layers; the rate floors are conservative soft limits):

- **L2 runner + report** (pure, always on): `runCacheTrajectory(ctx, trajectory)`
  drives `trajectories/standard.json` — long byte-stable persona (> 64-token
  cache-block granularity), one deterministic content tool, four turns, forced
  tool call on turn 1 — and folds a report
  (`schemaVersion`/trajectory/provider/model/per-request buckets/rates/thresholds/`verdict`).
  `hitRate()`, `foldRates()`, `evaluateInvariants()`, `renderReportTable()`,
  and the report zod schema are pure. Shape invariants always apply (request
  floor — never a ceiling — per-request usage, forced tool call); cache
  invariants apply only when `cacheHitsExpected`.
- **L0 keyless prefix stability**: the mock-backed e2e asserts, straight off
  the mock server's captured requests, that request N+1's messages are a
  strict prefix-extension of request N's — a broken request prefix becomes a
  deterministic failure, decoupled from provider cache behavior. Scope guard:
  append-only surface only (no compaction plugin mounted / microcompactor
  passive; a surface-rewriting scenario would need the degraded
  "prefix until the latest replace" assertion).
- **L1 with-key regression** (`tests/real-provider-cache.spec.ts`,
  `describe.skipIf(!process.env.DEEPSEEK_API_KEY)`): the standard trajectory
  against the live DeepSeek API over the minimal cc-plugin composition (token
  meter + passive microcompactor). Gates: `cacheReadTokens > 0` from request 2
  on, per-request rate ≥ 0.3, session aggregate excluding the first request
  ≥ 0.6. Both floors scale from `DSH_CACHE_E2E_MIN_HIT_RATE` (one knob, `[0,1]`).

Usage:

```sh
# unit + keyless layers (part of pnpm test)
pnpm exec vitest run packages/test-support/cache-trajectory/tests/
pnpm exec vitest run packages/bundle/cc-tui/tests/cache-trajectory.e2e.spec.ts

# with-key regression (skipped without DEEPSEEK_API_KEY)
DSH_CACHE_E2E_MIN_HIT_RATE=0.5 pnpm exec vitest run \
  packages/test-support/cache-trajectory/tests/real-provider-cache.spec.ts

# standalone calibration bin — always exits 0; verdict lives in the report
pnpm exec tsx packages/test-support/cache-trajectory/src/bin.ts --out /tmp/report.json
pnpm exec tsx packages/test-support/cache-trajectory/src/bin.ts --report-only /tmp/report.json
# keyless against a mock server (see harness dsh-llm-mock-server bin)
pnpm exec tsx packages/test-support/cache-trajectory/src/bin.ts \
  --base-url http://127.0.0.1:8000/v1 --api-key mock-key --model mock-model \
  --no-cache-expected
```

Workflow: calibrate with `--report-only`/`--out` distributions first, then
tighten the trajectory's `thresholds` (or set the env gate in CI). The full
bundle-patch composition (preset roster + TUI rows) boots only under a
deployed dsh installation — sync the bundles with `scripts/sync-local-profile.sh`, then run
the bin there; harness-side clients link this package rather than the reverse.

## SQLite session storage (opt-in)

The default session store stays JSONL, byte for byte. `DSH_CC_SESSION_STORE=sqlite`
swaps the backend in the shell bundle
(`packages/bundle/cc-shell/cordis.patch.yml`): dsh-base's `session-persistence-jsonl`
row is disabled and `session-persistence-sqlite` mounts instead, on the same
root — `dshHomePath('sessions')`. The two rows carry complementary `disabled:`
expressions, so exactly one backend mounts for any value of the variable
(unset, `sqlite`, or anything else — which keeps JSONL).

Layout under the opt-in: ONE shared database per sessions root at
`<root>/.segments/sessions.sqlite`, not one file per session. The existing
`<root>/<projectKey>/<sessionId>/` JSONL tree stays where it is — it is what
the legacy importer reads and what idle archiving operates on.

**Cold archives.** Idle-session archiving (`coldAfterDays`, 30 in this patch and
the upstream default) moves events OUT of the main database into cold-archive
siblings named `sessions.sqlite.cold*` beside it. The main database therefore
stops being a complete copy of the history: a backup that copies only
`sessions.sqlite` silently loses every archived session.

**The only supported backup procedure** is to quiesce the host (no `dsh`
process running against that home) and then copy the ENTIRE sessions root. A
database-only copy is not sufficient, including one taken through SQLite's own
backup API: it captures the main database and omits the `.cold*` archives and
the routing metadata that says which session's history lives in which archive.

**Legacy import on open.** The first time a JSONL session is opened under the
SQLite backend its transcript is imported into the shared database (upstream
plugin behavior — no dsh-cc code). Nothing in `<root>` is rewritten: the JSONL
files stay exactly as they were.

**Opting back out is a one-way door.** There is no export procedure; it is out
of scope for this workstream. Unsetting `DSH_CC_SESSION_STORE` returns to the
JSONL backend, where:

- a session that was imported under SQLite reopens at its **import-time
  snapshot**, not its latest state — SQLite writes never update the JSONL files;
- a session CREATED under SQLite is invisible to the JSONL backend: it exists
  only in the shared database.

### Reader caveat under the opt-in

These readers walk the sessions tree by JSONL file name, so under
`DSH_CC_SESSION_STORE=sqlite` they see nothing useful. They stay JSONL-only
until a follow-up; a fix is not part of this opt-in:

- session forensics (`packages/session/session-forensics`) — scans for
  `session.v4.jsonl.zstd`;
- memory consolidation's session scan (`packages/memory/memory-consolidation`) —
  walks the root with the v4-stream file-name logic;
- the title sidecar (`packages/memory/memory/src/title-sidecar.ts`) — reads a
  sidecar next to session files;
- `pnpm smoke:acp` (`scripts/smoke-acp.mjs`) — searches v4/v3/legacy JSONL
  headers under `<home>/sessions/<projectKey>/<sessionId>/` and fails when they
  are absent;
- `scripts/audit-subagent-children.mjs` — discovers only `session.jsonl.zstd`;
- the permission-rules replay scripts
  (`packages/interaction/permission-rules/scripts/replay-*.mjs`) — a
  pre-existing v3-only limitation, unchanged by this opt-in.

`/resume` itself is backend-agnostic (it lists through the persistence service),
so the opt-in is for users who want SQLite's idle archiving and store
compaction more than those readers.

## Capability freshness ritual

Monthly (or per notable Claude Code release):

1. Run `pnpm report:freshness`. It lists capabilities whose newest
   `upstream.refs` retrieval is older than `baseline.freshness_threshold_days`
   ("Stale baselines") and capabilities with empty `upstream.refs` ("Backfill
   queue").
2. For each stale / backfill-queue area, re-query Context7
   (`/websites/code_claude`; resolve the library id first if needed) on the
   relevant topic and update that capability's `upstream.refs` — add or refresh
   the ref and set `retrieved` to the actual query date.
3. Run `pnpm docs:parity` so the generated matrix, README block, and
   `docs/claude-code-capabilities.json` stay in sync.
4. Open a PR titled `docs(capabilities): freshness refresh YYYY-MM`.

The monthly `parity-freshness` workflow (`.github/workflows/parity-freshness.yml`)
runs the same report with `--fail-on-stale` and fails when any baseline ages
past the threshold.
