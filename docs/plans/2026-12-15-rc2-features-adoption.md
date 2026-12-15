# Adopting deepseek-harness 0.3.0-rc.2 optional features into dsh-cc

- **Date**: 2026-12-15
- **Status**: REV 1 — DRAFT, awaiting three-seat cold review.
- **Deliverable**: implementation plan for the subset of upstream 0.3.0-rc.2 features
  that dsh-cc should proactively enable or adopt. No code is written by this document;
  it names every file, its exact change, the order, and the verification gates so an
  implementer can proceed without design decisions.
- **Source baseline**: dsh-cc `c05b02d7` (PR #473, main adapted to 0.3.0-rc.2);
  harness sibling checkout at tag `dsh-v0.3.0-rc.2` (`3c8592f541`).

## 1. Background and scope decision

The feature survey of `dsh-v0.2.2-rc.5..dsh-v0.3.0-rc.2` (5068 commits, 571 non-merge
`feat`) produced five candidate workstreams. Two of them collapse to verified
non-work items once the current tree is read (evidence below); one is a deferred
non-goal; two remain as real work:

| Candidate | Verdict | Evidence |
|---|---|---|
| W-A SQLite session persistence (opt-in) | **WORK** (§3) | patch-layer swap is mechanically possible; dependency resolution is the design point |
| W-B plugin cache refresh on dev sync | **WORK** (§4) | the "已合并 ≠ 已生效" gap is real and reproducible |
| Subagent model routing runtime-configurable | NON-WORK: at parity | `packages/compat/cc-model-aliases/src/resolver.ts:32-33` — "a configured value still wins over this fallback"; the `model-aliases` settings namespace overlays builtin aliases (`service.ts:44`), plugin agents resolve through it (`packages/compat/cc-plugin-loader/src/agents.ts:183-192`), the plugin README documents the flow (`packages/plugin/dsh-cc-agents/README.md:26`), and resume-time model recovery is governed by resume-pins (`packages/subagent/resume-pins/src/policy.ts:19-42`, `onUnavailableModel`). Upstream's additions here (persisted model choices, plugin-page default model) are either covered by resume-pins or are UI we do not ship. |
| MCP OAuth (grants / passive refresh / re-auth) | NON-WORK: own implementation at parity | `packages/mcp/mcp-client/src/auth.ts:1-20` (RFC 9728→8414, PKCE, DCR, refresh, 401 retry) — dsh-cc ships its own client and does not consume `@deepseek-ai/dsh-mcp-client`'s OAuth face |
| session-auto-resume bundle | DEFERRED non-goal | upstream `@deepseek-ai/dsh-session-auto-resume` drags `dsh-storage-domain` + `dsh-typert-protocol` + `dsh-api-session-controller` Remote namespaces — four new inject surfaces in dsh-cc; dsh-cc's TUI already covers the user-facing case via the project resume marker (`packages/launcher/tui/bootstrap.mjs:60-63`, `packages/bundle/cc-tui/cordis.patch.yml:73`). Revisit only if marker-based resume proves insufficient. |
| exec-host / remote execution | NON-GOAL | rc.1 adaptation verdict: no consumers in dsh-cc's tool plane; recorded in the tools fork DRIFT_ALLOWANCE and README "Not adopted" |

Non-goals for the whole plan: changing default persistence (jsonl stays the
default), upstream's compaction checkpoint-handoff instruction text (dsh-cc's
compaction packages are its own), any UI-plane feature.

## 2. Current-state anchors (verified this session)

All `file:line` references were read on `c05b02d7` unless prefixed `HARNESS:`.

- The jsonl persistence is mounted by **dsh-base**, not by dsh-cc:
  `HARNESS:packages/bundle/base/cordis.patch.yml:142-145` —
  `- id: session-persistence-jsonl / name: '@deepseek-ai/dsh-session-persistence-jsonl' / config.root: !!js dshHomePath('sessions')`.
- dsh-cc's `cc-shell` bundle patch already disables and re-mounts dsh-base rows:
  `packages/bundle/cc-shell/cordis.patch.yml:12-23` (`- id: tools / disabled: true`,
  `- id: tool-executor-native / disabled: true`) — the swap pattern is established.
- **`disabled:` accepts `!!js` expressions** — verified against the installed loader:
  `~/.dsh/profiles/node_modules/@deepseek-ai/cordis-plugin-loader/lib/index.js:473-477`
  ("Effective disabled state: a `!!js` expression evaluates against the loader";
  `isJsExpr(options.disabled) ? Boolean(this.evaluate(options.disabled.__jsExpr))`).
  Precedent for env-driven config in a patch yml:
  `packages/bundle/cc-tui/cordis.patch.yml:73`
  (`autoResume: !!js process.env.DSH_CC_AUTO_RESUME === '1'`).
- Upstream sqlite plugin contract: `HARNESS:packages/session/session-persistence-sqlite/src/index.ts` —
  `Config = { root (required), compression, listConcurrency (default 3), recovery: 'replace'|'report' (default 'replace'), coldAfterDays (default 30) }`;
  it mounts a `session-persistence-sqlite-service` that wraps a
  `JsonlSessionPersistence` for legacy import on open.
- Storage layout stays `<root>/<projectKey>/<sessionId>/` with a per-session
  `sessions.sqlite` file (`HARNESS:.../session-persistence-sqlite/src/persistence.ts:62-63`)
  and `HARNESS:.../src/paths.ts` (`encodeSegment`, `projectKey` — JSONL retains a
  separate copy of the same helpers, so directory shapes match).
- **Dependency resolution**: the shared pool `~/.dsh/profiles/node_modules/@deepseek-ai/`
  (249 packages) contains `dsh-session-persistence-jsonl` and
  `dsh-session-query-sqlite` but **NOT** `dsh-session-persistence-sqlite`
  (it is absent from `HARNESS:packages/bundle/base/package.json` deps). The
  profile-local pattern for packages with `@deepseek-ai/*` peers is proven in
  production (`~/.dsh/profiles/tui/node_modules/@deepseek-ai/` holds
  `cosmokit`, `dsh-web-fetch-http`, `schemastery`; peers resolve by walking up to
  the shared pool).
- Readers of the sessions tree that assume jsonl file names (blast-radius inventory):
  - `packages/session/session-forensics/src/scan.ts:4` — expects `session.v4.jsonl.zstd`;
  - `packages/memory/memory-consolidation/src/index.ts:132` — walks `join(defaultDshHome(),'sessions')`;
  - `packages/memory/memory/src/title-sidecar.ts:27-28` — reads a sidecar next to session files;
  - `/resume` lists through the persistence service (works for both backends);
    `command-resume` README already names `dsh-session-query-sqlite` as an example backend.
- Plugin cache: state dir `~/.dsh/plugins` (`packages/compat/cc-plugin-manager/src/paths.ts:60-70`),
  cache layout `<cache>/<marketplace>/<plugin>/<version>` (`install.ts:51-53`),
  same version ⇒ update no-op (`update.ts:57-59`), `materializeCacheDir` at
  `install.ts:140`. Dev sync touches only profile `node_modules`
  (`scripts/sync-local-profile.sh:40-41`) and never the plugin cache — the
  "已合并 ≠ 已生效" gap.

## 3. W-A — opt-in SQLite session persistence

### 3.1 Goal and shape

A user opts in with `DSH_CC_SESSION_STORE=sqlite`; the default stays jsonl with
byte-identical behavior (the disabled-expression evaluates false and the new row
is inert). Sessions live in the same `dshHomePath('sessions')` root; legacy jsonl
sessions import on open (upstream plugin behavior, no dsh-cc code).

### 3.2 Changes

**File 1 — `packages/bundle/cc-shell/cordis.patch.yml`** (append two rows at top
level, after the `tool-executor-native` block; comment style of the file applies):

```yaml
# Opt-in SQLite session persistence (deepseek-harness 0.3.0-rc.2). The base
# bundle mounts the jsonl backend; when DSH_CC_SESSION_STORE=sqlite this row
# disables it and the sqlite row below mounts instead, on the same root. The
# loader evaluates `disabled:` expressions (cordis-plugin-loader lib/index.js
# "effective disabled state"), same mechanism as cc-tui's autoResume config.
- id: session-persistence-jsonl
  disabled: !!js process.env.DSH_CC_SESSION_STORE === 'sqlite'

# Same root as the jsonl row: the sqlite backend keeps the
# <root>/<projectKey>/<sessionId>/ directory shape (a per-session
# sessions.sqlite), imports legacy jsonl sessions on open, archives idle
# sessions after coldAfterDays, and reads the jsonl settings for the import
# reader. coldAfterDays 30 matches the upstream default.
- id: session-persistence-sqlite
  name: '@deepseek-ai/dsh-session-persistence-sqlite'
  disabled: !!js process.env.DSH_CC_SESSION_STORE !== 'sqlite'
  config:
    root: !!js dshHomePath('sessions')
    compression: zstd
    coldAfterDays: 30
```

Ordering contract: the `session-persistence-jsonl` disable row is a same-id
restatement at top level of the bundle patch — exactly the `tools` /
`tool-executor-native` pattern (`cordis.patch.yml:12-23`). The sqlite row is a
new plugin id, so `insert:` is not required for it (it is a plain new row in the
patch's plugin list, like the existing `decision-usage` row in
`packages/preset/cc/agent.shared.cordis.yml:574-577`). If the patch schema
requires new rows inside `- insert:`, place the sqlite row in the existing
insert list instead — the implementer verifies against how `cc-shell`'s patch
already adds new plugin rows and follows that precedent; both shapes are
schema-legal, the disabled-expressions are what carry the gate.

**File 2 — `packages/bundle/cc-shell/package.json`**:
- add `"@deepseek-ai/dsh-session-persistence-sqlite": "0.3.0-rc.2"` to
  `dependencies` (exact pin — same discipline as `ACP_APP_PIN` in
  `packages/launcher/tui/bootstrap.mjs:32-33`; bump with harness pin bumps);
- add the same package as a devDependency
  `"link:../../../../deepseek-harness/packages/session/session-persistence-sqlite"`
  next to the existing jsonl link (line 76).

**File 3 — `docs/dev.md`**: add a short section "SQLite session storage (opt-in)"
under the persistence/channel notes: the env var, what changes on disk, the
legacy-import behavior, and the reader-compatibility caveat in §3.5.

**File 4 — `packages/bundle/cc-shell/tests/composition.spec.ts`**: two cases —
(a) default: yml snapshot keeps jsonl mounted, sqlite row present-but-disabled
(plain row disabled-expression must evaluate false under unset env);
(b) opt-in: with `DSH_CC_SESSION_STORE=sqlite` set for the loader evaluation,
jsonl row disabled, sqlite row enabled. Follow the existing test file's rig;
assert on the parsed patch rows (loader entry `disabled` effective state), not
on yml text.

### 3.3 How the dependency resolves (the design point)

Runtime: `@dsh-cc/bundle-shell`'s dependency tree installs
`@deepseek-ai/dsh-session-persistence-sqlite` into the profile-local
`node_modules` (the `dsh-web-fetch-http` precedent). Its peers
(`@deepseek-ai/cordis`, `dsh-session`, `dsh-session-persistence`) resolve by
walking up to the shared pool `~/.dsh/profiles/node_modules/@deepseek-ai/`, the
same physical copies the running app uses — no dual-instance break.

Dev: the devDependency link satisfies imports during build/test. For a live dev
boot with `DSH_CC_SESSION_STORE=sqlite`, the profile-local copy comes from the
bundle install (a profile booted from the dev repo has `@dsh-cc` libs synced by
`sync-local-profile.sh`, which copies only `@dsh-cc/*` — see W-B; the sqlite
package is `@deepseek-ai/*` and is NOT synced). Therefore **Gate G3** (below)
must first confirm profile-local resolution; if the loader cannot resolve the
yml-named plugin from the profile-local tree in the dev setup, the fallback is a
one-line addition to `scripts/sync-local-profile.sh` copying the linked package
into `$profile_dir/node_modules/@deepseek-ai/` (same copy loop as the `@dsh-cc`
one, scope name changed) — the implementer adds that only if G3 fails, and
records the outcome in the PR description.

### 3.4 Verification gates (W-A)

- **G1 (static)**: `pnpm --filter @dsh-cc/bundle-shell test` green, including the
  two new composition cases.
- **G2 (resolve probe, live)**: in a scratch profile, `DSH_CC_SESSION_STORE=sqlite dsh --profile <scratch>` —
  boot must reach the main loop with the sqlite backend mounted (log line from
  the plugin, or a session created and `<sessionsRoot>/<projectKey>/<id>/sessions.sqlite`
  existing after one turn). Exit code recorded in the PR.
- **G3 (dev-resolution probe)**: same boot in the dev-repo-synced profile; if the
  plugin fails to resolve, apply the documented fallback in §3.3 and re-run.
- **G4 (import probe)**: with an existing jsonl session in the scratch profile,
  boot with the env var and `/resume` — the legacy session must appear and open
  (upstream import-on-open).
- **G5 (default-untouched)**: same scratch profile without the env var — jsonl
  backend mounts exactly as on `c05b02d7` (no behavior delta; compare boot log
  persistence line).

### 3.5 Known blast radius (documented, not fixed here)

Under the opt-in, the three jsonl-file-name readers degrade: session-forensics
scan, memory-consolidation's directory walk, title-sidecar. The doc section
(File 3) states this plainly: those tools are jsonl-only until a follow-up;
the opt-in is for users who want sqlite's idle-archiving and compaction more
than those readers. Fixing them is explicitly out of scope (a follow-up plan
if adoption lands).

## 4. W-B — plugin cache refresh on dev sync (fingerprint-aware)

### 4.1 Problem

`sync-local-profile.sh` updates the profile's `@dsh-cc` libs, but the plugin
cache (`~/.dsh/plugins/cache/dsh-cc/<plugin>/<version>/`) is version-keyed and
`updatePlugin` no-ops on equal versions (`update.ts:57-59`). A dev who syncs libs
but not the cache runs the OLD plugin code — the "已合并 ≠ 已生效" gap. The
manual workaround (marketplace update + plugin update + version bump) is
documented in `packages/plugin/dsh-cc-agents/README.md:39-48` and is error-prone.

### 4.2 Changes

**File 1 — `scripts/sync-plugin-cache.mjs`** (new). Node script, runnable
standalone and wired into sync. Contract:

1. Inputs: `--home` (default `$DSH_HOME` or `~/.dsh`), `--repo` (default: repo
   root relative to the script). No network, no git writes.
2. Discover plugins: iterate `packages/plugin/*/.claude-plugin/plugin.json`;
   the plugin name is the manifest's `name`.
3. Read `~/.dsh/plugins/installed_plugins.json` (shape:
   `plugins[id]: InstallEntry[]`, id `"<marketplace>/<name>"` — see
   `packages/compat/cc-plugin-manager/src/types.ts` and `install.ts:203`).
4. For each installed entry whose plugin name matches a repo plugin AND whose
   `installPath` sits under `<home>/plugins/cache`:
   - compute the source fingerprint: SHA-256 over the sorted relative paths +
   contents of `packages/plugin/<name>` excluding `node_modules`, `lib`, `.git`,
   and `*.log` — the same file-class rules as `scripts/write-build-fingerprints.mjs`;
   - read the cache stamp `<installPath>/.dsh-cc-plugin-fingerprint` (absent ⇒
   treated as stale);
   - if equal: no-op; if different: re-materialize the cache dir by calling the
   SAME `materializeCacheDir(cacheDir, marketplace, name, version, sourceDir)`
   from `packages/compat/cc-plugin-manager/lib/index.js` (re-export it from
   `src/index.ts` if it is not already in the export list — check lines 49-56;
   the script imports the built lib by a relative path so workspace resolution
   cannot diverge), then write the new stamp into the new cache dir, then bump
   `lastUpdated` (ISO now) on that entry in `installed_plugins.json` with an
   atomic write (write-temp-then-rename, same as `saveJsonFileAtomic`).
   The version is deliberately NOT changed — same-version cache refresh is the
   exact capability `updatePlugin` lacks.
5. Output: one line per plugin — `unchanged <name>` or `refreshed <name> (<n> files)`;
   exit 0 even when nothing to do; exit 1 only on IO errors (with a clear message).

**File 2 — `scripts/sync-local-profile.sh`**: after the existing lib-sync
stamper (end of script), add:

```bash
# Refresh the plugin cache for repo-sourced plugins (fingerprint-aware,
# same-version re-materialize — updatePlugin cannot do this). See
# docs/plans/2026-12-15-rc2-features-adoption.md §4.
node "$repo_root/scripts/sync-plugin-cache.mjs" --home "$dsh_home"
```

**File 3 — `scripts/sync-plugin-cache.test.mjs`** (new, node:test, same
convention as `check-harness-pin-sync.test.mjs`): fixture tree with a fake
`packages/plugin/x/.claude-plugin/plugin.json` + fake home with
`installed_plugins.json` and a stale cache dir; assert (a) stale ⇒ cache dir
contents replaced + stamp written + `lastUpdated` bumped, version unchanged;
(b) fresh stamp ⇒ untouched; (c) non-cache installPath (e.g. claude-owned) ⇒
skipped.

**File 4 — `package.json`**: add `"sync:plugin-cache": "node scripts/sync-plugin-cache.mjs"`
to scripts (next to the sync-related entries).

**File 5 — `packages/plugin/dsh-cc-agents/README.md:39-48`**: update the
two-command-flow paragraph to state that dev syncs refresh the cache
automatically via the fingerprint path, and the manual flow remains for release
installs.

### 4.3 Verification gates (W-B)

- **G6**: `node --test scripts/sync-plugin-cache.test.mjs` — exit 0.
- **G7 (live)**: dirty a file in `packages/plugin/dsh-cc-agents` (e.g. append a
  comment to an agent .md), run `scripts/sync-local-profile.sh` against a
  scratch profile, then confirm the cache dir content changed and
  `installed_plugins.json.lastUpdated` moved. Record command + exit code.
- **G8 (idempotence)**: run twice; second run reports `unchanged` for every
  plugin and leaves `lastUpdated` byte-identical.

## 5. Implementation order

1. W-B first (independent, unblocks honest dev iteration for everything else,
   including W-A's G3 fallback testing).
2. W-A files 1-2 + gates G1-G5.
3. Docs (W-A file 3, W-B file 5) land with their workstreams, not after.

Branch: `feat/rc2-features-adoption` off `c05b02d7`. One PR per workstream
(W-B then W-A), each with the §"Branch discipline" body shape.

## 6. What an implementer must NOT do

- Do not flip the default store, add a settings namespace for it, or touch
  dsh-base's jsonl row (the disable is dsh-cc's patch only).
- Do not "adopt" exec-host, auto-resume, or MCP-OAuth work in the same PRs.
- Do not modify `updatePlugin`'s same-version no-op (release semantics stay).
- Do not widen the plugin-cache script beyond repo-sourced plugins (no
  marketplace cloning, no network).

## 7. Review anchors for the cold seats

Load-bearing claims to attack:
- `disabled: !!js` actually gates a base-bundle row from a dependent bundle's
  patch (loader lib evidence in §2; G2 is the live proof).
- Profile-local `@deepseek-ai/*` installs resolve peers from the shared pool
  without dual-instance breakage (§3.3; G3 is the live proof; the fallback is
  specified for the dev case).
- Same-version cache re-materialize with a `lastUpdated` bump is enough for a
  booted session to pick the new plugin code (plugin cache is read at boot;
  `sync-local-profile.sh:24-26` documents the restart requirement — G7 proves
  the cache side; the boot pick-up is the existing documented behavior).
- The three jsonl-only readers (§3.5) are the complete set of file-name-level
  consumers of the sessions tree (any missed consumer is a P1 finding).
