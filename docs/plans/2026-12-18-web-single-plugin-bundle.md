# One-plugin web installation for dsh-cc

Status: APPROVED — three-seat GO at REV 5 (2026-12-18): critic GO (zero
findings), grok GO (r4 deadlock finding withdrawn with source-verified
mechanism), codex GO (all findings closed, permission-denial fold verified
by live probe). Implementation may proceed from this revision.
Date: 2026-12-18
Branch: `web-single-plugin-design`

## Problem

The README's web installation path is broken as shipped. Following it verbatim
(`dsh plugin --profile web add @dsh-cc/bundle-permissions @dsh-cc/bundle-shell`
then `dsh web`) produces a boot with **3 entries failing to activate**, two of
which disable core web functionality:

1. `session-controller` (`@deepseek-ai/dsh-api-session-controller`) fails with
   `service "sessionController" has been registered at <CcScheduleMount>`.
   Root cause: `@dsh-cc/bundle-shell`'s `schedule-mount` pre-provides a throwing
   `sessionController` stub. In a web profile, `dsh-web-app` mounts the REAL
   session controller; the loader's same-id semantics let the later shell row
   (schedule → schedule-mount) replace web-app's native schedule row
   (schedule → dsh-schedule), so the stub mounts and wins the registration
   race. Without the controller, the web session API is dead.
2. `permission-rules` and `command-permissions` fail with
   `Cannot find package '@dsh-cc/session-cwd'`. Root cause:
   `@dsh-cc/permission-rules` hard-imports `@dsh-cc/session-cwd`
   (session-allow-service.ts:12) but declares it only as a `peerDependency`;
   profiles install with `autoInstallPeers: false`, and nothing else in the
   web bundle set pulls it into the floor (the tui set survives only because
   the `bundle-tui` chain happens to carry it).

Evidence: fresh-`DSH_HOME` reproduction on 2026-12-18 (both failures reproduced
verbatim from the README commands; both cleared by a manual fix — adding
`@dsh-cc/session-cwd` and a user-layer `- insert:` schedule row — proving the
plain `@deepseek-ai/dsh-schedule` service mounts clean on harness 0.3.0-rc.2
without any sessionController provision). No existing issue tracks this;
`smoke:profile-boot` covers only the tui composition, which is why the
breakage shipped unnoticed.

Beyond the defects, the installation UX asks web users to install TWO
dsh-cc packages by name and know nothing about the missing third. The dsh-cc
web surface should be one package.

## Goals

- G1: A plain deepseek-harness user gets the full dsh-cc web capability with
  ONE install command: `dsh plugin --profile web add @dsh-cc/bundle-web`.
- G2: The schedule stub collision is fixed at its root by removing the
  obsolete stub from `bundle-shell/schedule-mount`.
- G3: The `@dsh-cc/session-cwd` metadata defect is fixed at the package that
  hard-imports it.
- G4: The dsh-cc TUI lane (launcher, `@dsh-cc/cli`, `bundle-tui`) is
  unchanged in composition and is NOT part of a web profile install.
- G5: Boot AND prompt-assembly gates cover the web composition so a broken
  web path can never again ship green.
- G6: README/README.zh web instructions become the single command.

## Non-goals

- Bringing preset-bound dsh-cc surfaces (the CC agent preset: per-agent
  instructions, skills, slash commands, memory, subagent fleet) to the web
  profile. The web-active dsh-cc capability set is exactly the host-plane set
  the two bundles mount today. Extending that set is a separate design.
- Changing harness packages (read-only upstream).
- Deprecating `bundle-permissions` / `bundle-shell` as published packages —
  the tui and acp lanes keep composing them.
- Switching the acp lane to the aggregate (r1 review: all three seats
  recommend a follow-up; the web composition is deliberately web-specific).

## Final user behavior

### New web user (the headline flow)

```sh
npm install -g @deepseek-ai/dsh        # deepseek-harness >= 0.3.0-rc.2
dsh plugin --profile web add @dsh-cc/bundle-web
dsh web
```

- The plugin manager creates the `web` profile (dsh-base + dsh-web-app floor),
  installs `@dsh-cc/bundle-web` and its complete runtime closure into the
  profile floor, and registers the single bundle in `dsh.profile.bundles`.
- `dsh web` boots with ZERO activation failures. The web UI has working
  sessions (real session controller), the CC permission cascade and permission
  rules, the CC tools registry, schedule tools, and the optional sqlite session
  store behind `DSH_CC_SESSION_STORE=sqlite`.
- No manual `pnpm add`, no user-layer patch, no version exemptions.

The aggregate's initial supported harness floor is **0.3.0-rc.2** (the
permission-rules peer range already requires it; the compat table records
it). Older lines are not claimed unless independently proven.

Note: the web composition deliberately does NOT apply the CC preset persona
or tool ordering — the web system prompt keeps dsh-web-app's own persona and
deterministic default tool ordering. This is intended behavior, recorded here
so it is not later filed as a bug.

### Existing web-profile user (migration)

The profile must not be live during migration — a running `dsh web` holds the
profile's `node_modules` and the Plugins page's in-process remove path throws
`stop-profile` for started bundles:

```sh
# quit dsh web first, then:
dsh plugin --profile web remove @dsh-cc/bundle-permissions @dsh-cc/bundle-shell
dsh plugin --profile web add @dsh-cc/bundle-web
dsh web
```

Postconditions of a successful migration: `dsh.profile.bundles` lists the
floor rows plus `@dsh-cc/bundle-web`; the two legacy bundles are absent from
`dependencies` and from the bundle list; `dsh web` boots with the same
zero-failure signature as a fresh install.

Caveats (verified against plugin-manager reconciler semantics in review):

- The remove path drops a bundle from the manifest only when it was a direct
  `dependency` (the README install path's shape). A bundle hand-registered
  into `dsh.profile.bundles` without a matching dependency survives removal;
  such users must edit `package.json` by hand. The README migration note says
  so.
- The reconciler skips activation for a dependency that was already present
  before the add, so a profile that already carries `@dsh-cc/bundle-web` as a
  DISABLED dependency stays disabled after `add`. Recovery: remove it first
  (`dsh plugin --profile web remove @dsh-cc/bundle-web`) or enable it in the
  plugin manager, then re-add.
- A user who already applied the 2026-12-18 manual fix (user-layer schedule
  insert row, stray `session-cwd` install) keeps a working profile — the
  user-layer row targets the same service and remains benign — but the README
  tells them the insert row is now redundant and may be deleted.
- No claim is made that skipping migration is safe in general: when multiple
  bundles in one profile declare the same inserted plugin package, the harness
  binds that package to the FIRST declaring bundle, so a stale legacy bundle
  can keep supplying older code even when the aggregate's rows win the
  manifest. Migrating is the documented path.

### TUI user

Composition unchanged: `npm install -g @dsh-cc/cli` boots the tui profile
exactly as today. One behavioral note from the stub removal (G2), phrased as
observable outcomes: TUI and ACP never mount a real `sessionController`, so
on those lanes an overdue task targeted at an existing session is NOT
delivered while no controller is present (the task stays active and the
runtime reports an unacknowledged delivery — on both supported harness
lines the borrow fails fast into the runtime's failure handling; a
missing-service inject fiber is PENDING with no inertia, so its `await()`
returns immediately rather than parking), and arming a `new`/`new_once`
target throws the harness's own `This Host cannot create Sessions`.
Scheduling itself (catalog writes, tool registration) is unchanged. The
existing `smoke:profile-boot` covers boot; the schedule-mount tests gain
delivery assertions in exactly these terms (active overdue task, no
acknowledged delivery without a controller, delivery after controller
registration, clean stop with an overdue undelivered task — no indefinitely
pending delivery promise is required).

## Design

### D1 — Root fix: remove the obsolete schedule stub

The stub's original motivation no longer exists on any supported harness
line. Two seats verified the source on both lines: on 0.3.0-rc.2,
`packages/schedule/schedule/src/index.ts:231` has
`ScheduleService.static inject = ['agents', 'sessions', 'storageDomain',
'sessionPersistence']`, and on the dsh-cc support floor `dsh-v0.2.2-rc.5`
(tag commit 9c2670d3) the same shape already holds (`index.ts:224`, optional
controller injection at `:249`). `sessionController` is watched through a
dormant child `ctx.inject(['sessionController'], …)`; the harness's own tests
cover controller absence, late registration, and remount
(schedule/tests/plugin.spec.ts:34–76). The stub was built for harness
0.1.7-rc.2, which predates the launcher's `MIN_DSH_VERSION`.

New shape of `schedule-mount.ts`: a thin host-plane mount —
`await ctx.plugin(ScheduleService, {})` and nothing else. The stub provision,
its guard, and any harness-shape predicate are deleted (the predicate's
legacy branch would be dead code on every supported line). The module is
kept (not inlined into the row) so the `./schedule-mount` export and the
tui/acp rows stay stable; its docblock is rewritten to state the new
contract. No boot-order-dependent waiting is permitted in this plugin
(`ctx.loader.await()` from inside a plugin deadlocks on its own init task;
the loader has no ready event).

P1 becomes a checked-in pin: import the pinned `@deepseek-ai/dsh-schedule`
and assert its runtime property `ScheduleService.inject` (the source
spelling is `static inject = […]`) excludes `sessionController`, so a
harness bump that re-adds the requirement re-opens this decision visibly
instead of silently re-parking the mount.

### D2 — Root fix: permission-rules dependency metadata

`packages/interaction/permission-rules/package.json` moves
`@dsh-cc/session-cwd` from `peerDependencies` to `dependencies`
(`workspace:^`, rewritten to the published range by the release pipeline) and
drops its redundant devDependency link. It is a hard runtime import, not an
ambient composition service; this protects every lane (tui, acp, web)
regardless of which other package happens to drag session-cwd in. Because the
aggregate independently carries session-cwd in its closure (D3), a regression
of this metadata fix would stay invisible to the web smoke — so D5's
presubmit gate also asserts the PACKED permission-rules manifest declares
`@dsh-cc/session-cwd` in `dependencies` with a published semver range, the
obsolete peer declaration gone, and the dev link removed.

### D3 — The aggregate package `@dsh-cc/bundle-web`

New package at `packages/bundle/cc-web`, published as `@dsh-cc/bundle-web`:

- **Manifest**: `files: [cordis.patch.yml]`, `dsh.bundle.patch:
  ./cordis.patch.yml` — a pure composition bundle, no `lib/`, same shape as
  `cc-permissions`.
- **cordis.patch.yml is GENERATED at build time by FILTERED UNION** of the
  cc-permissions and cc-shell patch sources. A literal concatenation is NOT
  acceptable (r1 review, all three seats — it would ship boot-green
  landmines). The generator carries an explicit **exclusion list**; each
  exclusion must match EXACTLY ONE expected source row (shape and module
  asserted), and generation FAILS on any additional missing top-level target,
  name mismatch, unexpected duplicate id, or obsolete exclusion (an exclusion
  that no longer matches anything). The six exclusions on the pinned floor
  (composition-probed in r2 review: zero warnings, 241 distinct entries):
  1. **cc-shell `system-prompt` row** — personaPrefix + frozen CC `toolOrder`.
     The CC catalog names tools (`EnterWorktree`, `NotebookEdit`, `Sleep`, …)
     that the web presets never register; `orderTools()` throws at prompt
     assembly on an unknown name — after a green boot, killing every model
     turn. It would also wholesale-replace web-app's own `personaPrefix`.
  2. **the `schedule` row inside cc-shell's insert list** (schedule-mount).
     Web-app already inserts `schedule → @deepseek-ai/dsh-schedule`; with the
     shell row omitted, the native row stands and mounts the real service —
     no stub, no third "tail" row.
  3–6. **four stale top-level disable rows** whose targets do not exist on
     the pinned floor: `tool-executor-native`, `tool-str-replace-editor`,
     `workflow-worker-thread`, `tool-ralph`. They would be warn-skipped
     no-ops; the generator drops them by name instead of shipping warnings.
  The source manifests of cc-permissions/cc-shell are untouched (tui/acp
  keep their rows). The exclusion match key is **source file + container
  (top-level vs child of an `- insert:` list) + id + name** — `schedule`
  matches only the insert child at cc-shell/cordis.patch.yml:271, and a
  second row with the same id in the other container fails generation as an
  unexpected duplicate. The generator parses and EMITS through the harness's
  own entry-YAML dialect functions (`parseEntryYaml` /
  `stringifyEntryYaml`, vendor/include/src/index.ts:53,72) — the sources
  carry live `!!js` expression rows (e.g.
  `DSH_CC_SESSION_STORE`-gated persistence rows, the `DSH_TOOLS_MODE`
  executor mode) that a plain YAML round-trip would silently drop or
  mangle; a P3 test asserts every `!!js` expression in the sources appears
  verbatim in the emitted file. A CI drift check asserts the committed
  generated file equals the regenerated one.
### Final aggregate dependency list (authoritative, enumerated 2026-12-18)

The union of cc-permissions and cc-shell's direct `@dsh-cc/*` dependencies —
**15 @dsh-cc/* names**: cc-permissions's three (`@dsh-cc/command-permissions`,
`@dsh-cc/permission-rules`, `@dsh-cc/settings`) + cc-shell's twelve
(`@dsh-cc/claude-code-agents`, `@dsh-cc/hook-protocol`, `@dsh-cc/mcp-client`,
`@dsh-cc/mcp-config`, `@dsh-cc/model-aliases`, `@dsh-cc/plugin-loader`,
`@dsh-cc/plugin-manager`, `@dsh-cc/session-title-provider`, `@dsh-cc/settings`,
`@dsh-cc/systemone`, `@dsh-cc/tools`, `@dsh-cc/web-search-tavily`,
`@dsh-cc/web-settings-bridge`; `@deepseek-ai/dsh-session-persistence-sqlite`
is a harness-side dependency of cc-shell's, not counted here), **plus** the
three scan-found transitive names (`moa`, `sidecar-io`, `skill-loader`),
**plus** `@dsh-cc/session-cwd` (D2). The two BOM bundles
`@dsh-cc/bundle-shell` and `@dsh-cc/bundle-permissions` are NOT listed as
dependencies of the aggregate: their manifests come along through the union
and their composition data arrives through the generated `cordis.patch.yml`;
naming them again would hide the real runtime-path list behind a tautology.
This list supersedes every abbreviated form in D3 and P2.1.
  `@deepseek-ai/*` packages stay peerDependencies (ambient), validated
  against the actual CLI runtime resolution interface —
  `createRuntimeResolution({ installAnchor, profile })` (invoked at
  apps/cli/src/profile-boot.ts:232; its installation-graph walk includes
  resolvable peers, profile.ts:341–398,416–425 — direct-dependency
  membership in dsh-base / dsh-web-app is NOT sufficient: `dsh-session`,
  `dsh-scope`, `dsh-util-values`, `dsh-session-title-llm` are absent from
  both bundles' direct sets yet resolve through that graph). P2 scans value
  imports across BOTH namespaces and each `@deepseek-ai/*` name must be
  present in that resolution's package set on the supported floor; D5's
  presubmit gate guards this class end to end. The one deliberate
  dependency exception (`@deepseek-ai/dsh-session-persistence-sqlite`,
  pinned) follows bundle-shell's precedent.
- **Version** rides the repo release line (0.9.8-rc.x) with the existing
  lockstep publish pipeline; the publish-manifest gate picks it up
  automatically.

### D4 — TUI independence

No change to the launcher, `@dsh-cc/cli`, `bundle-tui`, or the tui profile
composition (D1 changes one plugin's body, not the rows). The acp lane keeps
its current composition this release.

### D5 — Web gates (two tiers)

`T-P4` owns the live presubmit gate whose spec is below; `T-PR2` owns
the two post-publish release gates in the release runbook. P4's
"release-verification gate before README lands" ordering is subsumed by
this split: the README change lands in T-PR1 (single PR), and the release
gates verify the published artifact after it.

**Presubmit gate** (`scripts/smoke-web-boot.sh` + a probe driver script,
`smoke:web-boot`): fresh `DSH_HOME`; install the aggregate from the CURRENT
REVISION — not from the public registry (unpublished at presubmit) and not
from sync-local (workspace symlinks bypass the npm closure). Artifact
procedure:

- From the dsh-cc workspace ROOT, after `pnpm install` and `pnpm build`
  (root `package.json`: `tsc -b` then `bundle:client` — command-permissions
  ships a separately generated `lib/client.js`; a per-directory pack before
  the root install fails with `ERR_PNPM_CANNOT_RESOLVE_WORKSPACE_PROTOCOL`).
  CI's harness `build:lib` (a different, harness-side step) runs separately
  so `dsh web` itself exists.
- Walk `dependencies` and `optionalDependencies` from `@dsh-cc/bundle-web`
  (including `@dsh-cc/session-cwd` after D2) plus `bundle-web` itself — the
  full publishable closure, not only changed packages. `pnpm pack` that set
  from the workspace root (pack rewrites `workspace:` ranges).
- Publish each tarball into a local isolated registry with dist-tag `latest`
  (the bare `dsh plugin add` selects `latest`). The registry serves every
  hosted `@dsh-cc/*` name itself and FAILS a hosted name that was not
  published; every other name (including `@deepseek-ai/*`) resolves through
  an upstream proxy — chosen over pre-population for implementation cost;
  determinism of the class under test is guaranteed by the hosted-name
  exclusivity and the integrity check below, while the proxy mirrors exactly
  what CI's own pnpm install already consumes.
- Run `dsh plugin --profile web add @dsh-cc/bundle-web --registry=<isolated>`
  (the plugin manager forwards `--registry` to both preflight and install).
- Verify installed candidate versions and tarball integrity against the
  packed artifacts for every packed name; also assert the packed
  permission-rules manifest declares `@dsh-cc/session-cwd` in
  `dependencies` (D2's regression-concealment guard).

Then TWO boots:

**Boot A (spawned, black-box)**: `dsh web --no-open --port 0` with default
env. Read the bound port from the printed `dsh web: http://…` line (printed
only after the loader settles). Assert:

1. the HTTP server answers on the printed port;
2. the boot log contains NO failure signature — `did not activate`,
   `failed to import`, `has been registered`, `Cannot find module`,
   `Cannot find package`, `ERR_MODULE_NOT_FOUND` — and NO
   `skipping profile bundle` diagnostic.

**Boot B (in-process probe driver)**: a Node script calls
`runProfile` (apps/cli/src/profile-boot.ts:281–358 — returns the settled
root context and a shutdown controller) on the SAME installed profile Boot
A used, with `patchFiles` set to a test-only probe overlay carrying a probe
plugin that contributes NO substitute production services; a spawned shell
cannot reach the running ctx (the e2e
`apps/cli/tests/web-agent-presets.e2e.ts:218–232` is only the precedent for
holding ctx in-process). Within a bounded timeout the probe performs and
returns structured results for:

1. `pluginInventory.list()` — assert EXACTLY ONE match per tuple, each with
   `enabled === true` and `fiberPhase === 'active'` (the bootstrap Include
   owns the profile entries, so their IDs carry the `include:` prefix —
   literal equality against unqualified ids would reject a healthy install):
   `include:settings-cc` → `@dsh-cc/settings/cascade`;
   `include:permission-rules` → `@dsh-cc/permission-rules`;
   `include:command-permissions` → `@dsh-cc/command-permissions`;
   `include:tools-cc` → `@dsh-cc/tools`;
   `include:schedule` → `@deepseek-ai/dsh-schedule`;
   `include:session-controller` → `@deepseek-ai/dsh-api-session-controller`.
2. session creation: `sessionController.create` on that ctx with a cwd,
   requiring a returned `sessionId`.
3. prompt assembly: `ctx.systemPrompt.assemble({ scope, toolStep:
   ToolStep.capture(ctx.tools, agent) })` on the `standard` preset's actual
   agent scope AND on one reduced preset (`minimal`) — both must resolve; a
   `has no provider/model` throw fails the gate.
4. permission denial, concretely: `await
   ctx.settings.update('permissions', { deny: ['Bash'] })` (the
   permission-rules settings namespace), then
   `ctx.waterfall('tools/pre-execute', exec, next)` with `exec` shaped
   `{ name: 'Bash', arguments: { command: 'ls' }, callId: 'c1', signal }`
   and a `next` that records it was called; require the decision
   `kind === 'deny'` AND that `next` was not called (a `has no
   provider/model` throw fails the item — "the tool body never executed"
   alone is true of any pre-body failure).
5. a second IN-PROCESS probe run (same driver, fresh boot) with
   `DSH_CC_SESSION_STORE=sqlite`, asserting
   `include:session-persistence-sqlite` is active and
   `include:session-persistence-jsonl` is not — with the env unset the
   sqlite row's `disabled` expression is TRUE (sqlite off) and the jsonl
   row's is false, so a dropped `!!js` tag on those rows is not caught by
   the default boot; the opt-in boot exercises the flip explicitly.

**Negative fixtures** — three DETERMINISTIC constructions, each installed
from its own isolated registry and cache (no cross-fixture reuse), each
requiring a successful install first and then its SPECIFIC expected
diagnostic (a bare nonzero exit proves nothing — registry, install, timeout,
or import failures would pass):

- **stub collision**: a fixture plugin whose `apply()` provides the throwing
  `sessionController` stub and then a fixture-specific readiness service
  `stubReady`; the real controller row is patched with an additional
  `inject: [stubReady]` requirement, forcing the controller's registration
  to wait for the stub regardless of the loader's concurrent sibling init
  (YAML order alone cannot — verified against the pinned loader in r3
  review; both sibling orders produce the failure). Expected: the
  `session-controller` entry fails with EXACTLY
  `service "sessionController" has been registered at <StubFixture>` (the
  generic substring admits unrelated collisions).
- **missing package**: a session-cwd-less build — `@dsh-cc/session-cwd`
  deleted from `dependencies`, `optionalDependencies`, AND
  `peerDependencies` of every packed manifest, and the name not published to
  the isolated registry. Expected: the `permission-rules` entry fails with
  `Cannot find package '@dsh-cc/session-cwd'`.
- **frozen toolOrder**: a variant aggregate restoring the CC `toolOrder`
  row. Boot SUCCEEDS (boot A goes green); the probe's assembly call (B3)
  then fails with an error whose message matches
  `/^toolOrder lists unregistered tools? /` and names at least one
  expected excluded CC tool (e.g. `EnterWorktree`) — the thrown text
  always includes the unregistered names and the known catalog, so a
  literal-equality check would never match — proving the gate reaches
  past boot to the r1 P0 class.

Warm-up/timed-run structure mirrors `smoke-profile-boot.sh`. CI wiring: same
job as the tui smoke, after the harness `build:lib` and the dsh-cc `pnpm
build`.

**Release-verification gates** (post-publish, release runbook):

- **RC**: install `@dsh-cc/bundle-web@<exact-rc-version>` in a fresh
  profile, verify every resolved constituent version matches the release
  manifest, run the same positive functional assertions.
- **Stable**: after `latest` publication, run the exact bare README command
  in a fresh profile and re-run the assertions.

### D6 — README (en + zh) and launcher floor alignment

The install docs carry a second, independent defect discovered during this
review: the stated harness floor is wrong on three fronts.

- README's quick-start says the launcher "must have `dsh >= 0.2.2-rc.5`";
  the compatibility table says `v0.9.7 → 0.3.0-rc.2` with the text
  "the launcher also uses that version as its minimum requirement"; and
  `packages/launcher/tui/bootstrap.mjs:32` pins `MIN_DSH_VERSION =
  '0.2.2-rc.5'`. All three contradict each other.
- Live probe against the bundles released as 0.9.7
  (`evaluatePluginCompatibility` on the profiles' installed manifests):
  `@dsh-cc/bundle-shell` on dsh **0.2.2-rc.5** evaluates to
  `{"@deepseek-ai/dsh-agent":">=0.3.0-rc.2","@deepseek-ai/dsh-home-paths":">=0.3.0-rc.2","@deepseek-ai/dsh-llm":">=0.3.0-rc.2","@deepseek-ai/dsh-schedule":">=0.3.0-rc.2"}` — the bundle is skipped, and the user loses the tools-registry swap, system-prompt, session-title,
  schedule, and the sqlite persistence rows. The launcher gate accepts the
  same manifest, so at the documented floor a profile boots **green and
  half-broken**.

D6 therefore does four things in one motion (the first three are the
text-side, the fourth makes the promised floor machine-enforced):

1. **README.md / README.zh.md quick start**: replace the floor sentence with
   "`dsh >= 0.3.0-rc.2` is required; earlier versions are
   incompatible with bundles released since v0.9.7." The compatibility
   table's `v0.9.7 → 0.3.0-rc.2` line becomes the canonical row and the
   "verified pair" sentence is reworded to match, so the quick start, the
   table, and the runtime gate say the same thing.
2. **README.md / README.zh.md web section**: the web install becomes the
   single command with `@dsh-cc/bundle-web`; the two-package command and the
   two-package migration note are removed; the migration snippet
   (quit-first, remove, add, disabled-aggregate recovery) and the
   hand-registered-bundle caveat are added.
3. **`packages/launcher/tui/bootstrap.mjs`**: `MIN_DSH_VERSION` raised from
   `'0.2.2-rc.5'` to `'0.3.0-rc.2'` — a user-visible breaking change on
   purpose: an under-floor harness now gets a hard refuse with the upgrade
   message instead of the silent half-boot above.
5. **Aggregate `engines.dsh` pin**: `@dsh-cc/bundle-web`'s manifest declares
   `"engines": { "dsh": ">=0.3.0-rc.2" }`. (Provenance: `cc-shell` — the
   only bundle carrying `@deepseek-ai/*` peers today — declares
   `">=0.3.0-rc.2"` on four of them; no bundle declares
   `engines.dsh`.) The aggregate is the first dsh-cc bundle to pin the
   floor in the manifest itself; the harness's own
   `evaluatePluginCompatibility` path then refuses incompatible installs
   with the standard `dsh plugin allow-version` override prompt — the
   refusal happens at the install caller
   (`packages/boot/plugin-manager/src/operations.ts:373-378`); the
   boot-time caller (`packages/boot/app-boot/src/profile.ts:803-807`) is
   the skip path the P2/r4 probes confirmed on the 0.9.7 bundles. This pin
   is additive to the README sentence (text) and `MIN_DSH_VERSION`
   (runtime), not a replacement.

Notes on scope: the only `'0.2.2-rc.5'` strings intentionally left
outside this change are four gc-scrape accuse refs in test fixtures
(`packages/bundle/cc-shell/tests/…`, `packages/plugin/dsh-cc-agents/…`,
`packages/plugin/cc-codex-bridge/…`, `packages/bundle/cc-tui/…`) —
historical-registry data, not minimum claims, and they stay untouched
as test corpus. The README's own `--profile acp` / dev-flows text is
out of scope for this change.

## Verification plan

- P2.1 (dependency closure enumeration — done 2026-12-18): static import
  scan over the two composition bundles' src trees yields the runtime
  `@dsh-cc/*` closure: `@dsh-cc/claude-code-agents`, `@dsh-cc/mcp-client`,
  `@dsh-cc/mcp-config`, `@dsh-cc/moa`, `@dsh-cc/model-aliases`,
  `@dsh-cc/plugin-loader`, `@dsh-cc/plugin-manager`, `@dsh-cc/settings`,
  `@dsh-cc/sidecar-io`, `@dsh-cc/skill-loader`, `@dsh-cc/systemone`,
  `@dsh-cc/tools`, `@dsh-cc/permission-rules`, `@dsh-cc/command-permissions`,
  `@dsh-cc/session-cwd` (D2), plus — for completeness — the two BOM
  entries themselves (`@dsh-cc/bundle-shell`, `@dsh-cc/bundle-permissions`),
  which the aggregate pulls in as packages but does not name on its own
  list so the runtime path is enumerated directly. The
  aggregator lists the runtime-path packages directly so nothing depends
  on pnpm's hoisting choices.
- P2.2 (ambient `deepseek-ai` scan — done 2026-12-18): value imports in
  the two composition bundles and their transitive `@dsh-cc` closure touch
  `@deepseek-ai/cordis`, `-credentials`, `-home-paths`, `-llm`,
  `-schedule`, `-scope`, `-session`, `-skill`, `-subprocess`,
  `-timeout`, `-util-values`, `@deepseek-ai/schemastery`. Every name is in
  the `createRuntimeResolution` package set on the pinned floor — this
  becomes a P3 assertion that regenerates the list from scratch and fails
  on any addition/decision drift.
- P1 (checked-in pin): assert the pinned `ScheduleService.inject` (the
  runtime property; the source spelling is `static inject = […]` at
  schedule/src/index.ts:231) excludes `sessionController` — G2's
  load-bearing fact. On a harness bump that re-adds it, this test fails
  loudly and the design is re-opened.
- P2 (closure enumeration): static import scan across BOTH namespaces
  (`@dsh-cc/*` dependencies → D3's dependency list; `@deepseek-ai/*` value
  imports → checked against `createRuntimeResolution({ installAnchor,
  profile })`'s package set on the supported floor).
- P3 (regression tests): D1's thin mount — service activates with no
  `sessionController` provision, child inject dormant; delivery assertions
  in observable-outcome terms (overdue task stays active and undelivered
  without a controller — the borrow fails fast, no parked promise;
  delivered after controller registration — the plugin.spec.ts:63–68
  shape; clean stop with an overdue undelivered task); generator tests —
  drift, composed-manifest snapshot (effective rows asserted against the
  exclusion list and the 241-entry composition), container-aware
  exactly-one-match per exclusion, and `!!js` expression round-trip
  verbatim into the emitted file.
- P4 (live): the D5 presubmit gate against packed artifacts; **and** the
  two post-publish release gates owned as `T-PR2` on the release runbook
  (RC: exact-version install with manifest-diff verification; stable:
  bare-command install re-running the positive assertions). P4 also
  exercises migration twice on throwaway
  profiles: (a) a profile created by the README's OLD commands with the
  legacy versions pinned (so the test keeps exercising the historical
  situation after publication), and (b) a manually repaired legacy profile
  carrying the retained user-layer schedule row and a stray session-cwd
  install; plus the disabled-aggregate recovery path.

## Risks / tradeoffs

- **Filtered generation adds a build step + a six-entry exclusion list** —
  mitigated by exactly-one-match assertions, fail-loud stale checks, and the
  drift gate; the alternative (literal concatenation) is strictly worse (r1's
  P0s).
- **Stub removal changes tui/acp delivery failure mode** — harness-native
  semantics, covered by observable-outcome delivery assertions (including
  clean stop with an overdue undelivered task) and the boot smoke.
- **Stub removal is gated on the support floor, not the install floor**:
  the launcher's `MIN_DSH_VERSION` moves to `'0.3.0-rc.2'` in this release
  (D6 item 3), and the stub's motivating harness shape (0.1.7-rc.2) is
  below even the previous floor, so no supported line needs the stub; the
  P1 pin makes any future harness change visible.
- **r4 adjudication (tree-internal evidence)**: one seat held that a
  delivery parked on the dormant controller inject would hang the service's
  cleanup chain at shutdown, requiring a `schedule/resolve-agent` event
  listener in the mount. Rejected by live probe against the pinned cordis:
  a missing-service inject fiber is PENDING with `inertia === undefined`,
  so its `await()` (fiber.ts:776–780, `while (this.inertia)`) returns
  immediately — `borrowSessionController` never parks; the borrow resolves
  `undefined`, the resolver throws `schedule: no Session activation
  provider` (index.ts:334), the runtime records an unacknowledged delivery
  and retains the task, and cleanup settles. The thin mount needs no
  listener.
- **Isolated-registry presubmit adds CI complexity** — accepted; a gate that
  cannot run, or that passes on an unrelated failure, is exactly the r1/r2
  finding class that would re-ship a broken web path.
- **Aggregate duplicates the closure of the two bundles** in npm terms
  (both remain published) — accepted; disk cost is trivial and the lanes
  share versions by lockstep.
- **Web does not get the CC persona/toolOrder** — intended (D3 exclusion);
  recorded in Final user behavior so it is not filed as a bug.

- Pre-dispatch r6 cross-check (critic+r6 briefed bridge seat): three P1s and
  five P2s all folded — (1) MIN_DSH_VERSION anchor now `bootstrap.mjs:558`
  on both §D6 body AND the T-D2 row, with the acp.spec.ts:39 pin explicitly
  kept; (2) dependency list is one authoritative 15-name union plus the
  three scan-found names plus session-cwd, in §Final aggregate dependency
  list, and the count is 15 not 16; (3) T-P4/T-PR2 are rows now, and T-PR1
  attaches the five checks AND the new smoke step log from the SAME merge
  SHA into the PR body; (4) / (5) engines.dsh pin provenance now names the
  install caller (operations.ts:373-378) vs boot skip (profile.ts:803-807)
  explicitly, and T-D5's gate now has two forms — the simulated fixture
  AND the real packed-artifact e2e run before T-PR1; (6) T-P1 scope is
  `tsconfig.packages.json` alone, no cc-shell/package.json edit; (7) the
  gc-scrape note is de-speculated (no standalone tests exist under that
  name; the four strings live in git history only).
  `MIN_DSH_VERSION` anchor corrected to `bootstrap.mjs:558`; the changed
  pins are three in `packages/launcher/tui/tests/version-gate.spec.ts`
  (:47-48, :52 passing table, :67 belowMinimumMessage), the kept pin is
  `packages/launcher/tui/tests/acp.spec.ts:39` (`ACP_APP_PIN ===
  '0.2.2-rc.5'` — the harness pin for the acp lane, NOT this release');
  (2) one authoritative aggregate dependency list — the union of the two
  bundles' direct `@dsh-cc/*` deps (**15 names**: cc-permissions's three
  + cc-shell's twelve) ∪ `{moa, sidecar-io, skill-loader}` ∪
  `{session-cwd}` (D2) — §Final aggregate dependency list above; the two
  BOM bundles (`@dsh-cc/bundle-shell`, `@dsh-cc/bundle-permissions`) are
  NOT aggregate dependencies (same section).
  shells pulled in as *packages* but NOT named as dependencies (the union
  already carries the full runtime closure through its own manifests —
  the aggregate is composition-only, so it lists the packages');
  (3) T-P4/T-PR2 are rows of the implementation plan now, owning the
  presubmit live gate and the post-publish release runbook gates
  respectively; P4's old "both release gates before README lands"
  sentence is folded into the new ownership language. (4) cc-shell's
  `@deepseek-ai/dsh-*: ">=0.3.0-rc.2"` peer ranges (the actual probe
  verdict from P2/r4) are now the stated provenance for the floor claim;
  `engines.dsh` adds the manifest-level pin D6 adds on top, and its
  refusal path is verified from the harness source (and separately in
  the D6 probes against the two 0.9.7 bundles). (5) T-D5's completion
  gate now includes one end-to-end run against REAL packed artifacts
  from the current worktree before T-PR1 opens, not only the simulated
  fixture — the three negative fixtures' exact diagnostic strings are
  proven against the same real artifacts. (6) T-P1's scope is narrowed
  to `tsconfig.packages.json` alone (no cc-shell/package.json edit —
  the devDependency needed for T-P3's spec lives on the shell package
  and is unchanged, importing from `lib/` through the workspace link
  already).
aggregate dependency list + ambient `@deepseek-ai` name set. REV 6's D6
changes (quick start, compat table, web section, MIN_DSH_VERSION, engines
pin) are specified line-for-line in §D6 so every task below cites §D6, not
interpretation.

Execution order gates: T-P4 only opens after T-PR1's CI presubmit run has
executed the newly added smoke on the same merge SHA, and its output is
captured as PR evidence. T-PR1 is the one PR that carries all of T-B1, T-B2,
T-P1, T-P3, T-C1, T-C2, T-C3, and T-D2's code. No separate PRs land the
pieces individually — the verifier gates are only meaningful landed
together.

| ID | Scope (files) | Dispatch to | Gates on completion |
|---|---|---|---|
| T-B1 | `packages/bundle/cc-shell/src/schedule-mount.ts` (D1: thin mount, docblock, delete stub + guard + predicate, keep `./schedule-mount` export stable); `packages/bundle/cc-shell/tests/schedule-mount.spec.ts` (the failing-first P3 tests). | executor | `pnpm --filter @dsh-cc/bundle-shell test` passes the new RED-before-GREEN assertions; no leftover  stub symbols in `lib/schedule-mount.js`. |
| T-B2 | `packages/interaction/permission-rules/package.json` (D2: move `@dsh-cc/session-cwd` into `dependencies`, drop peer + redundant dev link). | executor | `pnpm --filter @dsh-cc/permission-rules test` passes; `node -e` on the packed manifest asserts the three D2 effects. |
| T-P1 | `tsconfig.packages.json` only — the new package entry (D3). No other file; `packages/bundle/cc-shell/package.json` is untouched here (T-B1 owns the shell). | executor | publish-manifest gate includes the package; `pnpm typecheck` and `pnpm build` emit `lib/` and `cordis.patch.yml` for the new package. |
| T-C1 | `packages/bundle/cc-web/package.json` (new, D3 runtime closure enumerated in P2.1 + D6 engines pin); `packages/bundle/cc-web/cordis.patch.yml` (generated, not authored). | executor | `tsc` green; harness patch-compose on the file (in-memory replay of §D3) yields 241 distinct entries and zero warnings. |
| T-C2 | `scripts/generate-web-patch.mjs` (new, D3's generator: `parseEntryYaml` / `stringifyEntryYaml` dialect, exclusion list + exactly-one-match check, fail-loud on extra missing target / name mismatch / unexpected duplicate / obsolete exclusion) + its own vitest specs. | executor | own specs pass AND the generated file equals the committed file (drift check). |
| T-C3 | `packages/bundle/cc-web/tests/compose.spec.ts` (new, P3): consistent-set tests over the COMPOSED web manifest — the six exclusions match exactly one source row each; four `!!js` rows appear verbatim (P3 required-snapshot, plus self-test: broken dialect round-trip must fail); `createRuntimeResolution` ambient scan (P2.2) asserts every listed `@deepseek-ai/*` name. | executor | own specs pass; regenerate-if-any-changes test of P2.2. |
| T-D2 | `packages/launcher/tui/bootstrap.mjs:558` (`MIN_DSH_VERSION` → `'0.3.0-rc.2'`); `packages/launcher/tui/tests/version-gate.spec.ts:47-48` (+ `const` assertion), `:52` (passing table), `:67` (`belowMinimumMessage` content) all updated to `'0.3.0-rc.2'`; `packages/launcher/tui/tests/acp.spec.ts:39` (`ACP_APP_PIN === '0.2.2-rc.5'`) is a kept pin — NOT changed; README.md + README.zh.md (D6 quick-start floor sentence, compat-table row wording, web section single command + migration + no-CLI-for-web note, name `dsh-cc` bin on TUI only). | executor | `pnpm --filter @dsh-cc/cli test` passes; README typos check by eye; the only `'0.2.2-rc.5'` strings left in test/src are the four gc-scrape accuse refs (historical accusations, kept as data per §D6 "Notes on scope"). |
| T-P3 | `packages/bundle/cc-shell/tests/schedule-inject.spec.ts` (new, ∀: import `@deepseek-ai/dsh-schedule` and assert `ScheduleService.inject` (runtime prop) excludes `sessionController`). | executor | spec exists and runs in tsc + test for its package. |
| T-D5 | `scripts/smoke-web-boot.sh` + `scripts/smoke-web-boot.mjs` driver + `scripts/web-probe-plugin.mjs` (new, D5 artifact packing + isolated registry run + Boot A/B flow + sqlite opt-in boot + three negative fixtures + plugin-inventory tuples) + `package.json` (`smoke:web-boot` script) + `.github/workflows/presubmit.yml` (`Smoke web-boot` step inside `quality-gates`, immediately after the existing profile-boot step; reuses the harness `lib/` that step built). | marathon | OWN GATE (two forms, both must pass): (a) self-test on a *simulated* release-candidate workspace in a fixture dir performs every assertion with documented markers; (b) one REAL end-to-end run against real packed artifacts from the CURRENT worktree (`pnpm pack` after `pnpm build`, same registry paths as production) — the three negative fixtures' EXACT diagnostic strings (per §D5) are asserted against those real artifacts, not the simulated ones, before T-PR1 opens. |
| T-PR1 | Branch `web-single-plugin-design` → push remote → `gh pr create` with title `feat(web): single-package installation of dsh-cc via @dsh-cc/bundle-web` (English, no signing footer), body under 40 lines with `## Why`, `## What changed`, `## Scope`, `## Tradeoffs`, `## Blast Radius`, `## Verification`. Attach the five existing checks' logs plus the `Smoke web-boot` step's log from the CI run ON THE MERGE SHA into the PR body as the live evidence. | marathon (PR text) + root (CI circuit-breaker) | PR opened; the five existing checks + the new smoke step green on the merge SHA; the two PR-body attachment blobs are present; no force-push to shared branches. |
| T-P4 | Run the T-D5 ships against the just-packed artifacts on the merge SHA (same workspace where T-D5 leaves them); attach the Boot A + two Boot B outputs and each of the three fixture results to the PR as living evidence before T-PR1 opens. | root | The T-D5 real-artifact run's outputs are attached as block quote citations into the PR body; any assertion whose harness reads differ from the §D5 contract strings is surfaced and BLOCKS T-PR1. |
| T-PR2 | AFTER the PR merges and the registry publishes `@dsh-cc/bundle-web`, execute the release-runbook gates: RC — `dsh plugin --profile web add @dsh-cc/bundle-web@<exact-rc-version>` in a fresh profile + `createRuntimeResolution`-style verification of every constituent's resolved version against the release manifest; stable — the bare `dsh plugin --profile web add @dsh-cc/bundle-web` command re-running the same positive assertions. | root (release runbook), same ownership as any release | Both runs documented with the attached outputs in the PR's verification thread; a failure either rolls back the README line or rolls back the publish, by pre-written decision in the release runbook. |

Task split rationale: T-B1/T-B2/T-P1/T-P3/T-C1/T-C2/T-C3/T-D2 are small,
mechanical, mostly isolated file scopes — they go to **executor** (two
bundles of independent work per spawn per "one task one instance", batched
so each worktree stays quiet). T-D5 is the single task with real design
touchpoints (registry plumbing, three fixtures, the Boot-B probe-plugin code
path); it goes to **marathon** because it touches many modules and has its
own blind corners. T-PR1's only agent-side work is PR text; CI's five-check
circuit-breaker plus the new smoke stay under root watch — marathon never
talks to GitHub on an unverified tree. T-P4 is a root-owned evidence step that
runs before T-PR1 opens, attaching the T-D5 real-artifact run's outputs to
the PR body. T-PR2 is root-owned release-runbook work on merge.

Parallelism plan: T-B1+T-B2+T-P1+T-C1+T-C2+T-C3+T-D2+T-P3 are split across
two executor spawns in parallel (T-B1+T-D2 as the launcher-and-bundle batch,
T-B2+T-P1+T-C1+T-C2+T-C3+T-P3 as the aggregate-package batch), then T-D5 as
the marathon spawn serially after executors finish. The two executor batches
are deliberately disjoint at the file level so no two children ever share a
file's write path. No background delegations for mutating tasks
(dsh-cc-agents orchestration rule).

Verification ownership child-by-child: each child runs its own gate column;
root runs typecheck+build+the full vitest sweep once after all children
finish, then sibling-harness lint if the launcher changed, then CI gates
(`.github/workflows/presubmit.yml`) read-only as the merge SHA's five
checks, plus the new smoke. The child-owned gate commands MUST NOT match
root's sweep (executor TDD contract).

- r1 (commit `f0159412`, REV 1): grok GO-with-conditions (2×P0:
  system-prompt toolOrder breakage; D1 fallback deadlock — 4×P1); codex
  NO-GO (1×P0 toolOrder; 4×P1: D1 obsolete-stub, D5 gating, D5 blind spots,
  migration guarantees); critic GO-with-changes (2×P1: fallback
  underspecified, D5 blind spots/CI contradiction; 4×P2). Folded into REV 2.
- r2 delta (commit `d1afacfe`, REV 2): grok — composition sound; one
  amendment (document tui/acp delivery semantics after stub removal, add a
  delivery assertion). codex NO-GO — original P0 closed, deferred-stub
  deadlock closed, permission-rules metadata closed, native web schedule
  preservation closed, ACP independence closed; 5×P1 on verification
  fidelity (generator first-run failure on four stale targets; positive
  audit mechanism does not exist as specified; changed-package packing
  insufficient; negative fixtures do not reproduce their defects;
  release-verification contradiction) + 3×P2 (dead compat branch — 0.2.2-rc.5
  already has the new shape; ambient resolution map; disabled-aggregate
  migration recovery). Folded into REV 3 (this revision): stub deleted
  outright; six-entry exclusion list with exactly-one-match contract;
  plugin-inventory RPC for positive activation; full-closure packing;
  three deterministic negative fixtures; split RC/stable release gates;
  runtime-resolution-map validation; migration recovery + pinned legacy
  fixtures; tui/acp delivery semantic recorded.
- critic delta on REV 2: transport failure (HTTP 503), no report —
  re-dispatched on REV 3.
- r4 delta (commit `0e9a8f69`, REV 4): critic **GO** (one-word P2: Boot B
  item 5 mechanism — fixed); grok GO-with-conditions (2×P1: a shutdown
  deadlock claim — REJECTED on tree-internal evidence, see Risks; a
  concrete permission-denial procedure — folded; 3×P2: plural diagnostic,
  runProfile driver, runtime-property pin); codex NO-GO on one P1 (the
  exact toolOrder diagnostic can never match — the thrown text includes
  the unregistered names and pluralization; folded to a regex + at-least-
  one-name match) + 2×P2 (sqlite polarity parenthetical reversed —
  folded; parks-wording — folded per the same adjudication). Folded into
  REV 5 (this revision): regex toolOrder diagnostic; concrete
  settings/w waterfall denial procedure; runProfile + patchFiles driver;
  sqlite polarity correction; both-line fail-fast delivery semantics with
  the adjudicated no-park fact; runtime-property pin wording.
- **Status note**: REV 5 closes every open P0/P1 from every seat. The only
  rejected finding is recorded with its probe evidence above.
- r5 final verdicts (commit `b25252f3`, REV 5): critic **GO** (zero
  findings, all six r4 folds verified against the pinned tag); grok **GO**
  (r4 dispose finding withdrawn — independently traced fiber.ts
  `_refresh`/`_setEpoch`/`await` and confirmed the no-park adjudication;
  zero findings); codex **GO** (all findings closed; verified the denial
  probe live — `kind: 'deny'`, zero `next` calls — and the fiber
  lifecycle). Review closed at REV 5.
- r3 delta (commit `88518eb2`, REV 3): critic **GO** (4×P2: fixture ordering
  mechanism, toolOrder diagnostic unnamed, stop-after-pending-delivery,
  external-deps either/or); grok GO-with-conditions (3×P1: `!!js` dialect
  round-trip + default-env blind spot; shell script cannot host ctx —
  in-process driver with four named calls; packing procedure imprecise) +
  4×P2 (fixture order/diagnostic strings, container-aware exclusion match,
  both-line delivery semantics, runtime-property pin, resolution walker
  named); codex NO-GO (2×P1: inventory IDs are `include:`-prefixed with an
  exact tuple table; functional probes lack ctx access — instrumented-boot
  probe plugin) + 4×P2 (deterministic ordering barrier via `stubReady`,
  `createRuntimeResolution` naming, dependency-ownership concealment guard,
  delivery phrasing as observable outcomes). Folded into REV 4 (this
  revision): dialect-preserving generator + sqlite-env boot; two-boot gate
  (black-box + in-process probe driver with `include:`-prefixed inventory
  tuples); exact packing procedure from the workspace root with dist-tag
  `latest` and chosen proxy strategy; deterministic ordering barrier and
  exact diagnostic strings for all three fixtures; per-fixture registry
  isolation; packed-manifest D2 guard; delivery semantics restated as
  observable outcomes with clean-stop assertion; floor-gate note for the
  stub removal.
