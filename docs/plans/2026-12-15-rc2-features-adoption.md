# Adopting deepseek-harness 0.3.0-rc.2 optional features into dsh-cc

- **Date**: 2026-12-15
- **Status**: REV 12 — implementation-added findings: the sqlite runtime dep pulls
  the native `koffi` addon, whose build script now needs an `allowBuilds` entry
  or frozen CI installs fail; and the store starts LAZILY (a bare boot creates
  no database file). Both folded above with measured evidence. REV 11 was — critic round-7 verdict **GO** (no open P0/P1); REV 11 folds
  its single residual P2: fixture (q)'s missing leaf must belong to a non-winning
  entry, else 5c recovery consumes the trash and the exemption passes vacuously.
  Codex round-7 confirmation pending. REV 10 was — round-6 codex fold: staging-name unification (6a), the two
  dangling references (`§6e` → §4.2 step 6d; the PR-body template is now written
  out), and the fault hook must bypass in-process rollback to reproduce a kill.
  REV 9 was — round-6 fold: critic P1 (sweep exemption must be a KNOWN
  prefix set, never a parse of a hyphen-laden name) + staging-name unification +
  a pinned deterministic fault-injection mechanism for test (r). REV 8 was — round-5 fold: critic and codex independently caught the same
  P1 (publish minted `.trash-<name>-<ts>` while recovery/sweep matched
  `.trash-<name>-<leaf>-<pid>-<ts>`), fixed in REV 7 by unifying on the
  leaf-bearing triple; REV 8 adds codex's required test (r) that interrupts the
  REAL publish path rather than a hand-seeded fixture. REV 6 was — folded round-4 findings from all three seats: critic
  (GO-with-changes: degenerate-home contract, ENOENT-tolerant bump), codex
  (NO-GO: symlink-target containment, missing-parent ENOENT), grok
  (GO-with-changes: `/resume` cannot prove storage — G2 now queries the database
  and proves jsonl absence; trash must be leaf-matched; MCP row citations
  corrected, OAuth gap re-stated as grant binding not absence; winner bump by
  raw path). No open P0 since round 1.
- **Deliverable**: implementation plan for the subset of upstream 0.3.0-rc.2 features
  that dsh-cc should proactively enable or adopt. No code is written by this document;
  it names every file, its exact change, the order, and the verification gates so an
  implementer can proceed without design decisions.
- **Source baseline**: dsh-cc `c05b02d7` (PR #473, main adapted to 0.3.0-rc.2);
  harness sibling checkout at tag `dsh-v0.3.0-rc.2` (`3c8592f541`).
- **Ledger**: REV 1 `2838b1f0` (critic GO-with-changes: P0×1, P1×2, P2×4; codex NO-GO:
  P0×1, P1×6, P2×1 — all folded, none rejected). REV 2 `da6c2b7e` (round-1 folds).
  REV 3 `313abfa9` (MCP client-swap verdict). REV 4 = this revision (round-2 folds:
  critic GO-with-changes — ownership predicate equality case, File-4 mechanism
  via `applyEntryPatches`, trash-recovery startup step, fingerprint citation,
  probe specificity; codex NO-GO — clone-case scope-out, crash window as
  serialized publication + recovery step, winner-preserving bump, cold-archive
  backup story, opt-out one-way-door documentation, disposable-DSH_HOME gates;
  grok delta pending — folded on arrival if it reports).

## 1. Background and scope decision

The feature survey of `dsh-v0.2.2-rc.5..dsh-v0.3.0-rc.2` (5068 commits, 571 non-merge
`feat`) produced five candidate workstreams. Two collapse to verified non-work or
deferred items once the current tree is read (evidence below); two remain as real work:

| Candidate | Verdict | Evidence |
|---|---|---|
| W-A SQLite session persistence (opt-in) | **WORK** (§3) | patch-layer swap is mechanically possible; dependency resolution is the design point |
| W-B plugin cache refresh on dev sync | **WORK** (§4) | the "已合并 ≠ 已生效" gap is real and reproducible |
| Subagent model routing runtime-configurable | NON-WORK: at parity | `packages/compat/cc-model-aliases/src/resolver.ts:32-33` — "a configured value still wins over this fallback"; the `model-aliases` settings namespace overlays builtin aliases (`service.ts:44`), plugin agents resolve through it (`packages/compat/cc-plugin-loader/src/agents.ts:183-192`), the plugin README documents the flow (`packages/plugin/dsh-cc-agents/README.md:26`), and resume-time model recovery is governed by resume-pins (`packages/subagent/resume-pins/src/policy.ts:19-42`, `onUnavailableModel`). Upstream's additions here (persisted model choices, plugin-page default model) are either covered by resume-pins or are UI we do not ship. |
| MCP client swap to upstream | NON-GOAL (direct replacement); upstream OAuth grant model = future targeted enhancement | Round-1+scout verdict: upstream has NO `.mcp.json` support (zero readers repo-wide; servers come from `mcp-manager` Settings config and `register()`), no separate legacy-SSE transport discriminant (upstream ships stdio + streamable-http only — `HARNESS:packages/mcp/mcp-client/src/transport.ts:36,43`; dsh-cc's distinct `transport: 'sse'` (`packages/mcp/mcp-client/src/index.ts:121`) is a dsh-cc-only capability), no `deferStartupConnect`, no prompts bridge, and no `ToolDefinition.mcp` stamp (`HARNESS:packages/mcp/mcp-client/src/tools.ts:431-451` returns none) — the load-bearing surface for permission-rules MCP classes, `/mcp`, command-doctor, serena-first, lsp-on-write, and the plugin MCP seam (`packages/mcp/mcp-client/src/tools.ts:279`; the registry service surface `packages/mcp/mcp-client/src/registry.ts:18-44,46-66,78-108`; consumers `packages/interaction/permission-rules/src/pre-execute.ts:206-227`). Upstream is stronger at the OAuth grant RECORD richness — it binds a grant to endpoint+issuer+client+resource (`HARNESS:packages/mcp/mcp-client/src/oauth-credentials.ts:21-38`) whereas dsh-cc has a credentials-backed `OAuthClientProvider` keyed by server name (`packages/mcp/mcp-client/src/auth.ts:51-71`), so the gap is grant binding/lifecycle, NOT the absence of OAuth — plus on-demand per-agent tool loading and server instructions; adopt those as targeted follow-ups; the vendored cc-acp already runs the upstream client per ACP session (`packages/acp/cc-acp/src/mcp.ts:12`), so both SDK generations already coexist by design. |
| session-auto-resume bundle | DEFERRED non-goal | upstream `@deepseek-ai/dsh-session-auto-resume` drags `dsh-storage-domain` + `dsh-typert-protocol` + `dsh-api-session-controller` Remote namespaces — four new inject surfaces in dsh-cc. dsh-cc's TUI marker resumes REOPENING a known project session (`packages/launcher/tui/bootstrap.mjs:60-63`, `packages/bundle/cc-tui/cordis.patch.yml:73`); upstream restores interrupted turns across sessions after a crash — adjacent but distinct capabilities. Revisit if marker-based resume proves insufficient for crash recovery. |
| exec-host / remote execution | NON-GOAL | rc.1 adaptation verdict: no consumers in dsh-cc's tool plane; recorded in the tools fork DRIFT_ALLOWANCE and README "Not adopted" |

Non-goals for the whole plan: changing default persistence (jsonl stays the
default), upstream's compaction checkpoint-handoff instruction text (dsh-cc's
compaction packages are its own), the MCP OAuth grant-lifecycle gap (§1, deferred),
any UI-plane feature.

## 2. Current-state anchors (verified this session, incl. round-1 review)

All `file:line` references were read on `c05b02d7` unless prefixed `HARNESS:`
(harness checkout at tag `dsh-v0.3.0-rc.2`) or `INSTALLED:` (the live runtime under
`~/.dsh/`).

- The jsonl persistence is mounted by **dsh-base**, not by dsh-cc:
  `HARNESS:packages/bundle/base/cordis.patch.yml:142-145` —
  `- id: session-persistence-jsonl / name: '@deepseek-ai/dsh-session-persistence-jsonl' / config.root: !!js dshHomePath('sessions')`
  (inside dsh-base's single large `- insert:` block).
- dsh-cc's `cc-shell` bundle patch already overrides dsh-base rows at top level:
  `packages/bundle/cc-shell/cordis.patch.yml:12-23` (`- id: tools / disabled: true`,
  `- id: tool-executor-native / disabled: true`) — the same-id disable pattern.
- **Patch compositor invariant (round-1 finding, both seats)**: a top-level
  non-`insert` patch row whose `id` does NOT exist in the entry map is warned
  (`patch: entry <id> not found`) and SKIPPED —
  `INSTALLED:~/.dsh/profiles/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`
  (`applyPatches`, ~line 527); same behavior `HARNESS:vendor/include/src/patch.ts:143-164`.
  Therefore: **same-id overrides go at top level; NEW rows must go inside an
  `- insert:` block** — cc-shell adds new rows inside its existing insert list
  (`cordis.patch.yml:229-231`), and its own comments document the top-level-vs-insert
  semantics (`:49-52`, `:112-114`).
- **`disabled:` accepts `!!js` expressions** — verified against the installed loader:
  `INSTALLED:~/.dsh/profiles/node_modules/@deepseek-ai/cordis-plugin-loader/lib/index.js:473-477`
  ("Effective disabled state: a `!!js` expression evaluates against the loader";
  `isJsExpr(options.disabled) ? Boolean(this.evaluate(options.disabled.__jsExpr))`).
  Precedent for env-driven config in a patch yml:
  `packages/bundle/cc-tui/cordis.patch.yml:73`
  (`autoResume: !!js process.env.DSH_CC_AUTO_RESUME === '1'`). `dshHomePath` is a
  loader-context global available to bundle patches (`INSTALLED:dsh-app-boot/lib/index.js:5278`).
- Upstream sqlite plugin contract: `HARNESS:packages/session/session-persistence-sqlite/src/index.ts` —
  `Config = { root (required), compression, listConcurrency (default 3), recovery: 'replace'|'report' (default 'replace'), coldAfterDays (default 30) }`;
  it mounts a `session-persistence-sqlite-service` that wraps a
  `JsonlSessionPersistence` for legacy import on open.
- **SQLite storage layout (round-1 correction)**: ONE shared database at
  `<root>/.segments/sessions.sqlite` across all sessions
  (`HARNESS:.../session-persistence-sqlite/src/persistence.ts:60-63` —
  `this.directory = join(this.rootPath, '.segments')`, `path: join(this.directory, 'sessions.sqlite')`,
  `legacyRoot: this.rootPath`). The `<root>/<projectKey>/<sessionId>/` directory shape
  (from `HARNESS:.../src/paths.ts`) is the legacy-JSONL layout the import reader and
  the archive/`coldAfterDays` machinery operate on, not per-session databases.
- **Dependency resolution**: the shared pool `~/.dsh/profiles/node_modules/@deepseek-ai/`
  (249 packages) contains `dsh-session-persistence-jsonl` and
  `dsh-session-query-sqlite` but **NOT** `dsh-session-persistence-sqlite`
  (absent from `HARNESS:packages/bundle/base/package.json` deps). The profile root's
  `pnpm-workspace.yaml` sets `nodeLinker: hoisted` and `autoInstallPeers: false`
  (verified round 1), so a bundle-shell dependency tree lands its transitive
  `@deepseek-ai/*` deps at the profile root — evidenced today by `cosmokit` /
  `schemastery` sitting profile-locally as transitives of the direct profile dep
  `dsh-web-fetch-http` (the direct-dep placement of that package is NOT the precedent
  for a bundle-shell dependency — round-1 correction). Resolution probes from a
  profile-local package and from shared `dsh-base` reach the SAME physical cordis
  module (round-1 verification), so no dual-instance of cordis — but sqlite's own
  `dependencies` (`dsh-llm`, `dsh-brand`, `dsh-session-format`,
  `dsh-session-persistence-jsonl`, `schemastery`, `zod@4.6.6`, `koffi`) will exist
  BOTH profile-locally and in the shared pool; G2 must check for identity-sensitive
  duplicates (§3.4).
- Readers of the sessions tree that assume jsonl file names (blast-radius inventory,
  expanded in round 1):
  - `packages/session/session-forensics/src/scan.ts:4` — expects `session.v4.jsonl.zstd`;
  - `packages/memory/memory-consolidation/src/index.ts:132` walks the root, and the
    file-name logic lives in `.../src/session-scan.ts:47` (`V4_STREAM`);
  - `packages/memory/memory/src/title-sidecar.ts:27-28` — reads a sidecar next to session files;
  - `scripts/smoke-acp.mjs:226-241` — searches v4/v3/legacy JSONL headers under
    `<home>/sessions/<projectKey>/<sessionId>/` and fails when absent (an active
    `smoke:acp` gate in `package.json`);
  - `scripts/audit-subagent-children.mjs:155-161` — discovers only `session.jsonl.zstd`;
  - `packages/interaction/permission-rules/scripts/replay-gauge-asks.mjs:37-49` and
    `.../replay-segment-coverage.mjs:160` — select/read v3 JSONL transcripts
    (pre-existing v3-only limitation, not a new sqlite regression);
  - `/resume` lists through the persistence service (works for both backends);
    `command-resume` README already names `dsh-session-query-sqlite` as an example backend.
- Plugin cache: state dir `~/.dsh/plugins` (`packages/compat/cc-plugin-manager/src/paths.ts:60-70`),
  cache layout `<cache>/<marketplace>/<plugin>/<version>` (`install.ts:51-53`),
  same version ⇒ update no-op (`update.ts:57-59`), `materializeCacheDir` at
  `install.ts:140-143` — which is ONLY `cp(sourceDir, dest, { recursive: true })`:
  an overlay that never deletes, not a replace (round-1 finding, both seats).
  Installed-plugin id format is `<name>@<marketplace>`
  (`packages/compat/cc-plugin-manager/src/resolve-id.ts:34-39`); discovery picks the
  winning installPath by greatest `lastUpdated` then later array index
  (`packages/compat/cc-plugin-loader/src/discovery.ts:279-292`). Dev sync touches
  only profile `node_modules` (`scripts/sync-local-profile.sh:40-41`) and never the
  plugin cache — the "已合并 ≠ 已生效" gap.

## 3. W-A — opt-in SQLite session persistence

### 3.1 Goal and shape

A user opts in with `DSH_CC_SESSION_STORE=sqlite`; the default stays jsonl with
byte-identical behavior. Sessions live under the same `dshHomePath('sessions')`
root, but sqlite keeps ONE shared database at `<root>/.segments/sessions.sqlite`
(plus its `legacyRoot` view of the existing jsonl tree); legacy jsonl sessions
import on open (upstream plugin behavior, no dsh-cc code).

### 3.2 Changes

**File 1 — `packages/bundle/cc-shell/cordis.patch.yml`**, two edits:

(1) A top-level same-id override that disables the base jsonl row under the
opt-in (same pattern as `tools` / `tool-executor-native`, `cordis.patch.yml:12-23`):

```yaml
# Opt-in SQLite session persistence (deepseek-harness 0.3.0-rc.2). The base
# bundle mounts the jsonl backend; when DSH_CC_SESSION_STORE=sqlite this row
# disables it and the sqlite row inside the insert list below mounts instead,
# on the same root. The loader evaluates `disabled:` expressions
# (cordis-plugin-loader lib/index.js "effective disabled state"), same
# mechanism as cc-tui's autoResume config.
- id: session-persistence-jsonl
  disabled: !!js process.env.DSH_CC_SESSION_STORE === 'sqlite'
```

(2) The new sqlite row INSIDE the existing `- insert:` list of the same file
(a new-id row at top level would be warned and skipped by the patch compositor —
§2; this is not a stylistic choice):

```yaml
    # Same root as the jsonl row. The sqlite backend keeps ONE shared database
    # at <root>/.segments/sessions.sqlite (legacyRoot = the sessions root), so
    # the existing <root>/<projectKey>/<sessionId>/ jsonl tree is imported on
    # open, not rewritten. coldAfterDays 30 matches the upstream default
    # (idle-session archiving; jsonl files are never deleted by it).
    - id: session-persistence-sqlite
      name: '@deepseek-ai/dsh-session-persistence-sqlite'
      disabled: !!js process.env.DSH_CC_SESSION_STORE !== 'sqlite'
      config:
        root: !!js dshHomePath('sessions')
        compression: zstd
        coldAfterDays: 30
```

The two `disabled:` expressions are exact complements, so exactly one backend is
mounted under any environment value (including values other than `sqlite`, which
keep jsonl).

**File 2 — `packages/bundle/cc-shell/package.json`**:
- add `"@deepseek-ai/dsh-session-persistence-sqlite": "0.3.0-rc.2"` to
  `dependencies` (exact pin — same discipline as `ACP_APP_PIN` in
  `packages/launcher/tui/bootstrap.mjs:32-33`; bump with harness pin bumps);
- add the same package as a devDependency
  `"link:../../../../deepseek-harness/packages/session/session-persistence-sqlite"`
  next to the existing jsonl link (line 76). After editing, regenerate
  `pnpm-lock.yaml` (`pnpm install --lockfile-only` is not used in this repo —
  run `pnpm install` and commit the lockfile diff).

**File 2b — `pnpm-workspace.yaml` (found during implementation, REV 12)**: add
`koffi: true` to `allowBuilds`. The sqlite package depends on `koffi@3.1.1`, a
native addon whose install script is not in the workspace's allow-list, so a
frozen CI install fails with `ERR_PNPM_IGNORED_BUILDS` and `pnpm install` exits
1. Allow, do not deny: the upstream harness takes the same decision at the same
pin for the same reason (`HARNESS:pnpm-workspace.yaml` — "JSONL durability calls
MoveFileExW with write-through publication on Windows. Consumers pin 3.1.1").
Comment the entry with the plan pointer, as the file's other entries do. §3.3's
"no dsh-cc code" claim is about CODE; this one-line policy entry is still
required for installs to work, and omitting it blocks CI.

**File 3 — `docs/dev.md`**: add a short section "SQLite session storage (opt-in)":
the env var, the shared `.segments/sessions.sqlite` database plus its
**cold-archive siblings** (`sessions.sqlite.cold*` — idle-session archiving
moves events OUT of the main database, so a backup that copies only
`sessions.sqlite` loses archived history), the **only** documented backup
procedure — quiesce the host, then copy the ENTIRE `<root>` tree; a
database-only copy, including one made through SQLite's backup API, is stated
to be insufficient because it omits the `.cold*` archives and the routing
metadata. Then: the legacy-import-on-open behavior,
**the opt-out limitation** (turning the env var off returns to jsonl: an
imported session reopens at its import-time snapshot — NOT its latest state,
because sqlite writes never update the jsonl files — and sessions CREATED
under sqlite are invisible to the jsonl backend; the doc says plainly that
switching back is a one-way door without an export procedure, which is
out of scope here), and the reader-compatibility caveat in §3.5.

**File 4 — new test `packages/bundle/cc-shell/tests/session-store-patch.spec.ts`**
(the per-topic spec naming of that directory; there is no `composition.spec.ts` and
no `profile-stack.spec.ts` in cc-shell/tests). The test must COMPOSE the patch
stack, not parse the yml alone — the mechanism is `applyEntryPatches` exported
by `@deepseek-ai/cordis-plugin-include` (already a cc-shell devDependency;
`HARNESS:vendor/include/src/index.ts:16`):
- load dsh-base's `cordis.patch.yml` by an explicit path — add a devDependency
  `"link:../../../../deepseek-harness/packages/bundle/base"` to cc-shell (the
  same link pattern as the jsonl link, line 76) and read
  `<resolved>/cordis.patch.yml`; do NOT fall back to yml-text parsing (every
  neighboring spec is parse-only — that fallback would hollow this guard);
- apply base then cc-shell patches through `applyEntryPatches`, and evaluate
  the `disabled:` `!!js` expressions through the loader's expression evaluator
  with a context providing `dshHomePath` (loader ctx supplies it at runtime —
  `INSTALLED:dsh-app-boot/lib/index.js:5278`);
- assertions: default (env unset, save/restore-bracketed): jsonl row enabled,
  sqlite row present but effectively disabled; with `DSH_CC_SESSION_STORE=sqlite`:
  jsonl row effectively disabled, sqlite row enabled; in BOTH modes the
  compositor emits NO "entry not found" warning for `session-persistence-sqlite`
  (guards the §2 invariant);

### 3.3 How the dependency resolves (the design point)

Runtime: `@dsh-cc/bundle-shell`'s dependency tree installs
`@deepseek-ai/dsh-session-persistence-sqlite` at the profile root (the profile's
`nodeLinker: hoisted` layout — same placement as today's `cosmokit` /
`schemastery` transitives). Its peers (`@deepseek-ai/cordis`, `dsh-session`,
`dsh-session-persistence`) resolve to the shared pool
`~/.dsh/profiles/node_modules/@deepseek-ai/` — the same physical cordis the
running app uses (verified round 1 by resolution probes). Residual risk: the
package's own `dependencies` will exist BOTH profile-locally and in the shared
pool; G2 (§3.4) must detect identity-sensitive duplicates and compare resolved
module identities rather than trusting the layout.

Dev: the devDependency link satisfies imports during build/test. For a live dev
boot with `DSH_CC_SESSION_STORE=sqlite`, the profile-local copy comes from the
bundle install; the dev-repo-synced profile (`sync-local-profile.sh` copies only
`@dsh-cc/*`) will NOT have it. Therefore **Gate G3** must first confirm
profile-local resolution in the dev setup; if the loader cannot resolve the
yml-named plugin there, the fallback is extending `scripts/sync-local-profile.sh`
with a copy of the linked package into `$profile_dir/node_modules/@deepseek-ai/`
(flat copy, never a symlink — the script header documents why symlinks
realpath back into the dev tree and create a second cordis instance). The
implementer adds that fallback only if G3 fails, and records the outcome in the
PR description.

### 3.4 Verification gates (W-A)

- **G1 (static)**: `pnpm --filter @dsh-cc/bundle-shell test` green, including the
  new `session-store-patch.spec.ts` cases.
- **G2 (durability probe, live, dev-synced scratch profile under a DISPOSABLE
  `DSH_HOME`)** — all live gates in this plan run with a throwaway
  `DSH_HOME` so the home-scoped plugin cache and sessions root are never the
  developer's real ones: `DSH_HOME=<tmp> DSH_CC_SESSION_STORE=sqlite dsh --profile <scratch>` —
  create a session, run one turn, then verify the turn is actually IN the
  opt-in store, because `/resume` alone cannot prove it (round-4 grok finding:
  the `/resume` list merges live in-memory sessions with persisted headers,
  `HARNESS:packages/session-query/session-query/src/corpus.ts:62-85`, and renders
  a never-materialized header as `live`,
  `packages/interaction/command-resume/src/resume.ts:61`; a same-process listing
  therefore passes against a broken store, and `smoke:acp` scans jsonl files
  only). Required procedure: (i) after the turn, shut the host down, confirm
  `<root>/.segments/sessions.sqlite` exists, and query it for a marker string
  placed in the turn (e.g. `sqlite3 … "select count(*) from …"`, or a byte-level
  grep if the schema is opaque); (ii) confirm that marker is ABSENT from the
  jsonl tree under `<root>` for the same session; (iii) restart with a FRESH
  process and `dsh --resume <sessionId>` (not the in-process `/resume` list) and
  see the turn. Don't proceed past a failing (i)-(iii) — that is exactly the
  silent-unpersisted case the gate exists for. Additionally: (a) resolve `@deepseek-ai/cordis`
  from both the sqlite package and a shared-pool package (e.g.
  `node -e "console.log(require.resolve(...))"` from each package directory
  against the disposable profile's pool) and assert the same physical module
  (no dual instance); (b) list duplicate `@deepseek-ai/*` roots under the
  profile and record them in the PR — a duplicated `zod` or
  `dsh-session-persistence-jsonl` is acceptable only if G2 passes end to end;
  any zod-schema cross-instance error surfaced during the boot is a blocker.
  Exit code recorded in the PR. **Lazy start (measured, REV 12)**: the plugin's
  `apply` does NOT call the store's `start()`, so `sessions.sqlite` appears only
  once a consumer first uses the persistence service — a boot that merely mounts
  the row creates no database file. A verified probe: mount the plugin in a bare
  cordis `Context`, call the registered service's `start()`, and confirm
  `<root>/.segments/sessions.sqlite` plus its `-wal`/`-shm` siblings appear
  (measured PASS on this tree). G2's (i) therefore must run a real turn, not
  just boot. **Ordering caveat to record**: the base bundle's
  `session-data-persisted` row creates an in-memory session when no
  `sessionPersistence` service is mounted (`HARNESS:packages/session/session-data-persisted/src/index.ts:48-49`);
  anything that creates a session BEFORE the insert-list sqlite row finishes
  `apply` is therefore memory-only for that boot. G2 must create its session
  through the normal user path after boot completes, and the PR notes whether
  the boot's session rows precede or follow the persistence row.
- **G3 (dev-resolution probe)**: G2's boot in the dev-repo-synced profile; if the
  plugin fails to resolve, apply the documented §3.3 fallback and re-run.
- **G4 (import-takeover probe — round-3 codex finding: appearance alone is not
  takeover)**: seed the scratch profile with a distinctive legacy jsonl session
  (a marker string in one message). Boot with `DSH_CC_SESSION_STORE=sqlite`,
  `/resume` that session, and **append a distinctive SQLite-only turn** (a
  second marker). Restart under sqlite and reopen: BOTH markers must be present
  — proving the legacy transcript was imported AND subsequent writes landed in
  sqlite. (Without the appended turn, a `list`/`stat` that consults the legacy
  backend would look identical to real takeover.)
- **G5 (default-untouched AND opt-out behavior)**: same scratch profile without
  the env var — jsonl backend mounts exactly as on `c05b02d7`, and `smoke:acp`
  (`scripts/smoke-acp.mjs`, a jsonl reader per §2) still passes against the
  profile. Additionally, continuing from G4: boot WITHOUT the env var and
  `/resume` the imported session — it must reopen at the ORIGINAL legacy
  transcript only (first marker present, the sqlite-only second marker ABSENT),
  which is the documented one-way-door behavior and is only observable because
  G4 created a newer state to lose. Separately, a session CREATED under sqlite
  must be absent from the jsonl `/resume` list. Both observations go in the PR
  as PASS/FAIL, not as notes: the gate FAILS if the opt-out run shows the
  sqlite-only marker (the one-way door is not what the doc claims) or if the
  sqlite-created session appears in the jsonl listing.

### 3.5 Known blast radius (documented, not fixed here)

Under the opt-in, the jsonl-file-name readers degrade: session-forensics scan,
memory-consolidation's session scan, title-sidecar, `smoke-acp`,
`audit-subagent-children`, and (pre-existing v3-only limitation, unchanged by
this work) the permission-rules replay scripts. The doc section (File 3) states
this plainly, tool by tool: those tools are jsonl-only until a follow-up; the
opt-in is for users who want sqlite's idle-archiving and store compaction more
than those readers. Fixing them is explicitly out of scope (a follow-up plan if
adoption lands).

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
   **Degenerate home is a clean no-op** (round-4 critic finding: the script runs
   under `set -euo pipefail`, so any unguarded ENOENT aborts the whole dev sync):
   a missing `<home>/plugins/`, `<home>/plugins/cache/`,
   `<home>/plugins/installed_plugins.json`, or
   `<home>/plugins/known_marketplaces.json` is a legitimate state (the plugin
   manager's own loader treats both files as `{}` on ENOENT —
   `packages/compat/cc-plugin-manager/src/state-store.ts:20-27`; its cache-dir
   helper canonicalizes-tolerant, `install.ts:128`) ⇒ print
   `nothing to do (no plugin state under <home>)` and exit 0. Every later
   `fs.realpathSync` in this contract (`cacheReal`, `parentReal`, the target) has
   the same treatment: ENOENT ⇒ per-key skip, never a throw.
2. Discover plugins: iterate `packages/plugin/*/.claude-plugin/plugin.json`;
   the plugin name is the manifest's `name`.
3. Read `<home>/plugins/installed_plugins.json`. Keys are `<name>@<marketplace>`
   (`resolve-id.ts:34-39` — the marketplace part is everything after the LAST
   `@`); values are `InstallEntry[]` (`types.ts:37-50`: `scope`, `installPath`,
   `version`, `installedAt`, `lastUpdated`). ONLY the dsh home's file is read
   and written; entries recorded solely in a claude home are out of scope and
   the script says so in its `--help` (the merged-view claude read-root is a
   read-only surface for this tool).
4. Source-ownership check (round-2, both seats): for each installed key
   `<name>@<marketplace>`, load `<home>/plugins/known_marketplaces.json`, resolve
   the marketplace's `installLocation`, canonicalize both it and the repo root
   with `fs.realpathSync`, and accept ONLY when
   `installReal === repoReal || installReal.startsWith(repoReal + sep)` —
   the equality arm is load-bearing: the common dev setup is
   `marketplace add <repo-root>`, where `installLocation === repoReal` exactly.
   A git-sourced marketplace clone (canonicalized under
   `<home>/plugins/marketplaces/<name>`) can NEVER satisfy containment and is
   skipped with a printed notice naming the clone case (out of scope: a clone
   has no filesystem identity with this repo; matching it would need a
   source-URL comparison, deliberately not attempted in v1). Entries failing
   the check are skipped with a printed notice. Fixtures must cover: exact
   root, nested directory under the repo, separate clone, and unrelated
   marketplace. **Degenerate inputs are skips, not errors** (round-3 critic
   finding): a marketplace name absent from `known_marketplaces.json`
   (tombstoned/removed) or whose `installLocation` does not exist ⇒ report
   `skipped <name> (marketplace unavailable)` and continue; never throw, never
   exit 1, because a stale entry must not block the rest of the run.
5. **Installation selection, scoped recovery, then refresh — one executable
   order** (round-3 codex finding: the earlier draft canonicalized before
   recovery while claiming otherwise, and recovery touched every key including
   paths outside the dsh cache). Execute these sub-steps in exactly this order,
   per plugin key:
   a. **Select** — compute `pickInstallPath` (greatest `lastUpdated`, then
      later array index — `packages/compat/cc-plugin-loader/src/discovery.ts:279-292`)
      over the key's entries and take ONLY the winning entry. Non-winning
      entries are never refreshed and never mutated (they are reported
      `skipped <name> (not the active installation)`), which is also what keeps
      discovery selection stable (§4.2 step 6d).
   b. **Parent containment, with a defined ENOENT outcome** — compute
      `parent = dirname(winning installPath)` and canonicalize it with
      `fs.realpathSync(parent)`, requiring
      `parentReal === cacheReal || parentReal.startsWith(cacheReal + sep)` where
      `cacheReal = fs.realpathSync(<home>/plugins/cache)`. Two ENOENT cases must
      NOT throw (and for `cacheReal` this subsection is CONTROLLING over step
      1's "per-key skip" phrasing: a missing cache root is a whole-run clean
      no-op with its own line, not a per-key skip) — the wording is unified
      here so an implementer has exactly one reading (round-4 codex finding: deleting a plugin's whole cache subtree
      leaves a recorded winner whose parent is gone; the earlier text wrongly
      claimed the parent always exists): `cacheReal` ENOENT ⇒ the whole run is a
      clean no-op (§1's degenerate-home contract); `parent` ENOENT ⇒ report
      `skipped <name> (cache subtree missing)` and continue with the next key.
      A key whose canonical parent is outside the dsh cache is skipped here and
      NEVER mutated — this gate runs BEFORE recovery so a recorded external path
      can never trigger an external rename.
   c. **Recovery (selected winner only, leaf-matched)** — inside the validated
      parent: if the winning `installPath` does not exist, look for trash dirs
      whose name MATCHES that leaf (the name must therefore encode it:
      `.trash-<name>-<leaf>-<pid>-<ts>`, round-4 grok finding: trash dirs live
      beside ALL versions of a plugin, so a bare `.trash-<name>-*` lets a stale
      missing version consume the crashed version's only copy) and `rename` the
      NEWEST matching one back to `installPath`, printing `recovered <name>`.
      "Newest" means the greatest numeric `<ts>` component of the directory
      name (not mtime — the name is authoritative and survives copies).
      Recovery NEVER runs for a key that failed (a) or (b), and never touches a
      trash dir belonging to another leaf.
   d. **Target canonicalization with containment re-check, and a defined ENOENT
      outcome** — `fs.realpathSync(installPath)`. On ENOENT report
      `skipped <name> (cache directory missing)` and continue; it must NOT
      throw, because `sync-local-profile.sh` runs under `set -euo pipefail` and
      one stale entry would otherwise block every other plugin's refresh. Then
      re-apply containment to the RESOLVED target and to the path the
      implementation will actually mutate (round-4 codex finding: a symlink can
      have a contained parent while its canonical target resolves outside the
      cache): require `targetReal === cacheReal || targetReal.startsWith(cacheReal + sep)`,
      and derive EVERY subsequent mutation path (staging, trash, publish
      renames) from the validated `parent` with the leaf as a plain name — never
      from the canonical target, and never through a path component that
      resolved outside the cache. A target that escapes is
      `skipped <name> (cache boundary)` with no mutation at all.
   e. **Unconditional sweep, once per run, with a recovery-safety guard** —
      after all keys are processed, sweep `.staging-*` dirs whose owning pid is
      dead (liveness by `process.kill(pid, 0)`; the pid is the `<pid>` component
      of the name) and `.trash-*` dirs whose `<ts>` component is older than 1
      hour, both best-effort and only inside parents that passed (b).
      **Never sweep a trash dir whose matching leaf is still missing** (round-4
      grok finding: that dir is the only recovery copy; a skipped/missing leaf
      therefore exempts its trash from this run and every later one until
      recovery succeeds). **Do not parse `<leaf>` out of the name** — plugin
      names and versions both contain hyphens (`dsh-cc-agents`, `0.3.0-rc.2`),
      so the name is not splittable by any delimiter rule (round-6 critic P1).
      Instead build a PREFIX SET up front from `installed_plugins.json`: for
      every key and every one of its entries, the expected trash prefix is
      `.trash-<name>-<leaf>-` where `<name>`/`<leaf>` are the KNOWN values (the
      key's name part and the entry's own `installPath` basename). A trash dir
      is exempt iff its name starts with one of those prefixes AND that entry's
      `installPath` is currently missing; everything else is swept by pid/ts.
      Prefix matching is unambiguous because both components are known, never
      inferred.
6. **Refresh the selected installation** (round-3 codex findings 2: the bump
   must be monotonic):
   - compute the source fingerprint: SHA-256 over the sorted relative paths +
     contents of `packages/plugin/<name>`, excluding `node_modules`, `lib`,
     `.git`, and `*.log` (this rule is stated here as the contract — it is NOT
     `write-build-fingerprints.mjs`'s rule, which walks only `src/`+`package.json`
     and excludes a smaller set; do not copy that walker);
   - read the cache stamp `<installPath>/.dsh-cc-plugin-fingerprint` (absent ⇒
     treated as stale);
   - if equal: report `unchanged <name>`, no mutation; if different:
     **staged replace, serialized** (publications happen one at a time;
     `materializeCacheDir` is an overlay `cp` that never deletes, and two
     renames are not one atomic replacement):
     a. copy `packages/plugin/<name>` →
        `<installPath>/../.staging-<name>-<leaf>-<pid>-<ts>` — the SAME
        leaf-bearing triple as the trash name in 5c/6c (`<leaf>` = the winning
        installPath's own directory name), so one naming rule covers staging,
        trash, recovery and sweep (round-6 critic P2: the earlier draft had a
        leaf-less staging name); full copy, excluding the same file classes as
        the fingerprint;
     b. write the new stamp into the staging dir;
     c. publish, using the ONE trash-name format defined in 5c so that
        recovery and the sweep can recognize what a crash leaves behind:
        `rename(<installPath>, <installPath>/../.trash-<name>-<leaf>-<pid>-<ts>)`
        then `rename(staging, <installPath>)`; on failure of the second rename,
        rename the trash back (in-process rollback) and exit non-zero. `<leaf>`
        is the winning `installPath`'s own directory name (the `<version>`
        segment), `<pid>` is this process's pid, `<ts>` is epoch millis — the
        exact triple 5c matches and 5e sweeps. The staging dir uses the same
        triple with the `.staging-` prefix. (Naming is ours alone: upstream's
        own orphan convention is an in-directory `.orphaned_at` marker and it
        never deletes — `packages/compat/cc-plugin-manager/src/install.ts:103-136`
        — so `.trash-*`/`.staging-*` cannot collide with it.) Sweeping is NOT
        done here — see step 5e, which runs once per invocation;
     d. **monotonic `lastUpdated` bump for the winner only**: let
        `prev = Date.parse(winning entry's lastUpdated)` (NaN/absent ⇒ `-Infinity`)
        and `next = Math.max(prev, Date.now())`; write `new Date(next).toISOString()`
        ONLY on entries of that key whose RAW `installPath` string is identical
        to the selected winner's raw `installPath` (round-4 grok finding: matching
        by `realpath` would bump several alias entries to the same timestamp and
        let the later array index change which path discovery returns). Raw-string
        equality is also ENOENT-proof — no canonicalization of a possibly missing
        entry path is performed at all (round-4 critic finding). `Math.max` is load-bearing: a machine whose clock moved
        backward, or an imported state with a future timestamp, must not let the
        refreshed winner fall behind a non-winning entry — the winner can only
        move forward or stay put, never lose precedence. Non-winning paths are
        never bumped (5a). The version is deliberately NOT changed —
        same-version cache refresh is the exact capability `updatePlugin` lacks;
     e. write `installed_plugins.json` atomically (write-temp-then-rename).
7. Output: one line per plugin — `unchanged <name>`, `refreshed <name> (<n> files)`,
   `recovered <name>`, or `skipped <name> (<reason>)`; exit 0 even when nothing
   to do; exit 1 only on IO errors (with a clear message).

**File 2 — `scripts/sync-local-profile.sh`**: after the existing lib-sync
stamper (end of script), add:

```bash
# Refresh the plugin cache for repo-sourced plugins (fingerprint-aware,
# same-version staged re-materialize — updatePlugin cannot do this). See
# docs/plans/2026-12-15-rc2-features-adoption.md §4.
node "$repo_root/scripts/sync-plugin-cache.mjs" --home "$dsh_home"
```

**File 3 — `scripts/sync-plugin-cache.test.mjs`** (new, node:test, same
convention as `check-harness-pin-sync.test.mjs`). Fixtures: a fake repo tree
with `packages/plugin/x/.claude-plugin/plugin.json`, a fake home with
`known_marketplaces.json`, an installed entry, and a stale cache dir. Cases:
- (a) stale ⇒ cache dir fully REPLACED (a file deleted from the source must be
  gone from the cache), stamp written, `lastUpdated` bumped per the
  winner-preserving rule, version unchanged;
- (b) fresh stamp ⇒ untouched (assert `lastUpdated` unchanged);
- (c) non-cache installPath (e.g. claude-owned) ⇒ skipped;
- (d) source-ownership matrix: installLocation at the repo root exactly
  (`marketplace add <repo-root>` — the equality arm) ⇒ accepted; nested
  directory under the repo ⇒ accepted; a git-clone marketplace (installLocation
  outside the repo, e.g. under the fake home's `marketplaces/`) ⇒ skipped with
  notice; an unrelated marketplace ⇒ skipped;
- (e) crash recovery: installPath absent + a `.trash-x-*` sibling with older
  contents ⇒ next run restores it (rename back), prints `recovered x`, and the
  subsequent refresh proceeds from the restored dir;
- (f) interrupted staging: pre-create a `.staging-` dir with a dead pid ⇒ next
  run sweeps it and succeeds;
- (g) **boundary case (round-3)**: an entry whose winning `installPath` is
  MISSING and whose parent sits OUTSIDE `<home>/plugins/cache`, with a matching
  `.trash-*` sibling present ⇒ the run must NOT rename anything (no mutation
  outside the cache) and must report `skipped`; assert the external tree is
  byte-identical afterwards;
- (h) **selection stability (round-3)**: two entries for one key with DIFFERENT
  installPaths — a non-winning entry is never bumped nor refreshed; the winner
  stays the winner. Sub-cases: (i) winner's `lastUpdated` is in the FUTURE
  (e.g. 2030) while wall clock is 2026 ⇒ after refresh its timestamp must not
  decrease and it must remain `pickInstallPath`'s result; (ii) both entries
  share a timestamp and the later array index wins ⇒ after refreshing the
  winner the result is unchanged; (iii) absent/invalid `lastUpdated` (maps to
  `-Infinity`) ⇒ refresh still leaves the same winner. Each sub-case asserts
  the actual computed winner, not just the written timestamps;
- (i) multi-entry same installPath where that path is the winner ⇒ both
  entries' `lastUpdated` move to the same monotonic value;
- (j) **absent leaf without a trash sibling (round-3 critic P1)**: winning
  `installPath` does not exist, no `.trash-*` sibling, parent inside the cache ⇒
  the run reports `skipped x (cache directory missing)`, does NOT throw, exits 0,
  and STILL refreshes a second stale plugin in the same run (proving one
  deleted entry cannot block the rest);
- (k) **unconditional sweep (round-3 critic P2)**: every plugin fresh (no
  refresh at all) but a dead-pid `.staging-*` and a >1h `.trash-*` exist ⇒ both
  are reclaimed in that run;
- (l) **degenerate marketplace (round-3 critic P2)**: a key whose marketplace is
  absent from `known_marketplaces.json`, and a second key whose `installLocation`
  does not exist ⇒ both `skipped` with notice, exit 0, other plugins unaffected;
- (n) **symlink escape (round-4 codex P1)**: a winner whose `installPath` is a
  symlink into a contained parent but whose canonical TARGET resolves outside
  `<home>/plugins/cache` ⇒ `skipped x (cache boundary)`, NO rename/copy/delete
  anywhere, external tree byte-identical;
- (o) **missing parent (round-4 codex P1)**: the winner's entire cache subtree
  deleted (parent absent, no trash) ⇒ `skipped x (cache subtree missing)`, no
  throw, and a second stale plugin still refreshes in the same run;
- (p) **leaf-matched trash (round-4 grok P1)**: two versions of one plugin, the
  OLDER version's installPath missing while the crashed NEWER winner's trash
  sits beside both ⇒ recovery restores only the leaf the winner names; the older
  missing entry does not consume it;
- (q) **sweep exemption (round-4 grok risk, hardened rounds 6-7)**: a >1h trash
  whose matching leaf is still missing ⇒ NOT swept. Construction constraints,
  both load-bearing: (i) the fixture MUST use a hyphenated plugin name AND a
  hyphenated prerelease version (e.g. `dsh-cc-agents` at `0.3.0-rc.2`) so a
  name-splitting implementation fails here rather than in production; (ii) the
  missing leaf MUST belong to a NON-WINNING entry placed beside an intact
  winner — if the winner's own leaf were missing, step 5c recovery would rename
  the trash back before the sweep ever runs and the exemption would pass
  vacuously with nothing left to sweep;
- (r) **real publish interruption (round-5 codex P1, mechanism pinned round 6)**:
  drive the ACTUAL publish path with ONE deterministic mechanism — an
  env-var-gated fault hook in the script, `DSH_CC_PLUGIN_CACHE_FAULT=after-first-rename`,
  which throws immediately after the publish's first rename returns and before
  the second. The hook must simulate a KILL, not an ordinary error: it bypasses
  the in-process rollback (which only runs for a caught failure of the second
  rename), leaving the intermediate state exactly as a crash would. A
  kill-the-child variant is rejected as the primary mechanism — it can fire
  before the first rename completes and then pass vacuously. The test asserts the INTERMEDIATE
  state first (installPath absent AND a leaf-bearing `.trash-<name>-<leaf>-<pid>-<ts>`
  exists), then runs the script again and asserts `recovered x` plus discovery
  resolving the restored path. A hand-seeded `installPath`-absent fixture
  (case e) alone would pass even if 6c minted an unmatched trash name — this is
  the case that catches that class of contradiction. The hook exists only to
  make this failure reachable; it must be inert unless the env var is set;
- (m) **degenerate home (round-4 critic P1)**: an empty home (no `plugins/` dir),
  a home with `plugins/` but no `installed_plugins.json`, and a home with the
  state files but a `rm -rf`'d `plugins/cache/` ⇒ each prints the no-op or skip
  line and exits 0, touching nothing; the harness for G7/G8 must therefore
  pre-create whatever state it needs rather than assuming the script will.

**File 4 — `package.json`**: add `"sync:plugin-cache": "node scripts/sync-plugin-cache.mjs"`
to scripts (next to the sync-related entries).

**File 5 — `packages/plugin/dsh-cc-agents/README.md:39-48`**: update the
two-command-flow paragraph to state that dev syncs refresh the cache
automatically via the fingerprint path, and the manual flow remains for release
installs.

### 4.3 Verification gates (W-B)

- **G6**: `node --test scripts/sync-plugin-cache.test.mjs` — exit 0.
- **G7 (live, cache side, under a DISPOSABLE `DSH_HOME`)**: dirty a file in
  `packages/plugin/dsh-cc-agents` with a change that provably reaches a loaded
  surface (e.g. edit an agent `.md` frontmatter `description:` line — it
  surfaces in the agents listing), DELETE a second file (a removable
  fixture-like file), run `scripts/sync-local-profile.sh` with
  `DSH_HOME=<tmp>` pointing at a home whose marketplace installLocation is
  this repo root, then confirm the cache dir content changed, the deleted file
  is GONE from the cache, and `installed_plugins.json.lastUpdated` moved
  (winner preserved). Record command + exit code.
- **G8 (live, boot pickup — round-1 addition)**: with the disposable home,
  restart dsh and verify the changed content is actually loaded (the edited
  agent `description:` visible via the agents listing / skill surface), proving
  end-to-end pickup, not just cache bytes.
- **G9 (idempotence)**: run twice; second run reports `unchanged` for every
  plugin and leaves `lastUpdated` byte-identical.

## 5. Implementation order

1. W-B first (independent, unblocks honest dev iteration for everything else,
   including W-A's G3 fallback testing).
2. W-A files 1-2 + gates G1-G5.
3. Docs (W-A file 3, W-B file 5) land with their workstreams, not after.

Branch: `feat/rc2-features-adoption` off `c05b02d7`. One PR per workstream
(W-B then W-A). PR body, under 40 lines, exactly these sections with empty ones
dropped:

```
## Why
## What changed
## Scope
## Tradeoffs
## Blast Radius
## Verification
```

Title format: `type(scope): subject` (e.g. `feat(plugin-cache): refresh repo-sourced plugins on dev sync`).
Evidence logs and long tables go into PR comments or linked files, not the body.
No absolute local paths in shipped text; no signing footers.

## 6. What an implementer must NOT do

- Do not flip the default store, add a settings namespace for it, or touch
  dsh-base's jsonl row beyond the same-id disable in dsh-cc's patch.
- Do not place the sqlite row at the patch top level (the compositor skips
  unknown top-level ids — §2).
- Do not "adopt" exec-host, auto-resume, the MCP OAuth grant lifecycle, or
  model-routing work in the same PRs.
- Do not modify `updatePlugin`'s same-version no-op (release semantics stay).
- Do not widen the plugin-cache script beyond repo-sourced, dsh-home-installed
  plugins (no marketplace cloning, no network, no claude-home writes).

## 7. Review anchors for the cold seats

Load-bearing claims to attack:
- The two-row env-gated swap (top-level disable + insert-list new row) mounts
  exactly one backend in every environment value (compositor + loader evidence
  in §2; G2/G5 are the live proofs).
- Profile-local `@deepseek-ai/*` install resolves peers from the shared pool and
  boots without identity-sensitive duplicate breakage (§3.3/§3.4 G2; the
  fallback is specified for the dev case).
- The staged-replace cache refresh is crash-safe enough for a dev tool (staging
  dir + trash-rename rollback; §4.2), and same-version refresh + shared
  `lastUpdated` bump preserves discovery selection.
- The jsonl-reader inventory in §3.5 is the complete set of file-name-level
  consumers of the sessions tree (any missed consumer is a P1 finding; round 1
  already caught four — assume more may exist and search hard).
