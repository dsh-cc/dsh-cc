# One-plugin web installation for dsh-cc

Status: REV 3 — folded from r1 (three seats) and r2 delta (grok, codex;
critic delta transport-failed and re-dispatches on this revision); pending
three-seat delta re-review.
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
exactly as today. One behavioral note from the stub removal (G2): TUI and ACP
never mount a real `sessionController`, so on those lanes scheduled delivery
to an existing session now stays PENDING until a controller appears (it
previously threw `missing Session` per delivery), and `new_once`/`new`
targets throw the harness's own `This Host cannot create Sessions`. Scheduling
itself (catalog writes, tool registration) is unchanged. The existing
`smoke:profile-boot` covers boot; the schedule-mount tests gain one delivery
assertion pinning this semantic.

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
and assert its `static inject` excludes `sessionController`, so a harness
bump that re-adds the requirement re-opens this decision visibly instead of
silently re-parking the mount.

### D2 — Root fix: permission-rules dependency metadata

`packages/interaction/permission-rules/package.json` moves
`@dsh-cc/session-cwd` from `peerDependencies` to `dependencies`
(`workspace:^`, rewritten to the published range by the release pipeline) and
drops its redundant devDependency link. It is a hard runtime import, not an
ambient composition service; this protects every lane (tui, acp, web)
regardless of which other package happens to drag session-cwd in.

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
  keep their rows). A CI drift check asserts the committed generated file
  equals the regenerated one.
- **dependencies**: the full runtime closure — the union of
  `bundle-permissions` and `bundle-shell` dependencies (16 direct today),
  PLUS every `@dsh-cc/*` package those transitively hard-import at runtime
  (enumerated by a static import scan, not by hand). Harness
  `@deepseek-ai/*` packages stay peerDependencies (ambient), validated
  against the ACTUAL CLI runtime resolution map — the launcher's
  `healProfilesModuleFallback` BFS over the dsh installation's dependency
  graph INCLUDING resolvable peers (direct-dependency membership in dsh-base
  / dsh-web-app is NOT sufficient: `dsh-session`, `dsh-scope`,
  `dsh-util-values`, `dsh-session-title-llm` are absent from both bundles'
  direct sets yet resolve through the graph). P2 scans value imports across
  BOTH namespaces and each `@deepseek-ai/*` name must be present in that
  resolution map on the supported floor; D5's presubmit gate guards this
  class end to end. The one deliberate dependency exception
  (`@deepseek-ai/dsh-session-persistence-sqlite`, pinned) follows
  bundle-shell's precedent.
- **Version** rides the repo release line (0.9.8-rc.x) with the existing
  lockstep publish pipeline; the publish-manifest gate picks it up
  automatically.

### D4 — TUI independence

No change to the launcher, `@dsh-cc/cli`, `bundle-tui`, or the tui profile
composition (D1 changes one plugin's body, not the rows). The acp lane keeps
its current composition this release.

### D5 — Web gates (two tiers)

**Presubmit gate** (`scripts/smoke-web-boot.sh`, `smoke:web-boot`): fresh
`DSH_HOME`; install the aggregate from the CURRENT REVISION — not from the
public registry (unpublished at presubmit) and not from sync-local
(workspace symlinks bypass the npm closure). Artifact contract:

- Pack EVERY reachable publishable `@dsh-cc/*` runtime package from the
  candidate revision (not only changed ones — unchanged workspace
  dependencies are otherwise unavailable in an isolated registry, and
  unrestricted upstream fallback would let published copies satisfy
  workspace ranges), after both `tsc` and `bundle:client` (command-permissions
  ships a separately generated `lib/client.js`).
- Serve those packages EXCLUSIVELY from a local isolated registry with
  version metadata and dist-tags; proxy or pre-populate external
  dependencies separately.
- Run `dsh plugin --profile web add @dsh-cc/bundle-web --registry=<isolated>`
  (the plugin manager forwards `--registry` to both preflight and install).
- Verify installed candidate versions and tarball integrity against the
  packed artifacts.

Then boot `dsh web --no-open --port 0` (read the bound port from the printed
`dsh web: http://…` line — printed only after the loader settles) and assert:

1. the HTTP server answers on the printed port;
2. the boot log contains NO failure signature — `did not activate`,
   `failed to import`, `has been registered`, `Cannot find module`,
   `Cannot find package`, `ERR_MODULE_NOT_FOUND` — and NO
   `skipping profile bundle` diagnostic (the CLI's skipped-bundle report);
3. positive activation through the authenticated plugin-inventory RPC
   (`pluginInventory.list()` → `entryId`, `moduleName`, `enabled`,
   `fiberPhase`): assert `settings-cc`, `permission-rules`,
   `command-permissions`, `tools-cc`, `schedule` (module
   `@deepseek-ai/dsh-schedule`), and `session-controller` (module
   `@deepseek-ai/dsh-api-session-controller`) are present, enabled, and
   `fiberPhase === 'active'` (the startup audit itself emits only failures —
   it has no success inventory);
4. functional probes on the live context (precedent:
   `apps/cli/tests/web-agent-presets.e2e.ts:452–456`): create a session over
   the web API (real session controller); assemble a system prompt with
   `ToolStep.capture` on the `standard` web preset's actual agent scope AND
   on one reduced preset (catches any toolOrder-vs-web-catalog mismatch — the
   r1 P0 class); drive one representative permission denial through the
   cascade;
5. negative fixtures — three DETERMINISTIC constructions, each requiring a
   successful install first and then its SPECIFIC expected diagnostic (a
   bare nonzero exit proves nothing — registry, install, timeout, or import
   failures would pass):
   - **stub collision**: a fixture module that provides the throwing
     `sessionController` stub, with registration order forced
     deterministically → expect the `has been registered` diagnostic;
   - **missing package**: a session-cwd-less build with EVERY resolution
     path removed (not just one declaration) → expect
     `Cannot find package '@dsh-cc/session-cwd'`;
   - **frozen toolOrder**: a variant aggregate restoring the CC `toolOrder`
     row → boot SUCCEEDS, then prompt assembly fails with the
     unregistered-tool error (proves the gate reaches past boot).

Warm-up/timed-run structure mirrors `smoke-profile-boot.sh`. CI wiring: same
job as the tui smoke, after build:lib.

**Release-verification gates** (post-publish, release runbook):

- **RC**: install `@dsh-cc/bundle-web@<exact-rc-version>` in a fresh
  profile, verify every resolved constituent version matches the release
  manifest, run the same positive functional assertions.
- **Stable**: after `latest` publication, run the exact bare README command
  in a fresh profile and re-run the assertions.

### D6 — README (en + zh)

- Web section becomes the single command with `@dsh-cc/bundle-web`.
- The two-package command is removed; the migration snippet (quit-first,
  remove, add, disabled-aggregate recovery) goes into the web section with
  the hand-registered-bundle caveat.
- The compatibility table gains the aggregate's `0.3.0-rc.2` floor row.

## Verification plan

- P1 (checked-in pin): assert the pinned `ScheduleService.static inject`
  excludes `sessionController` (G2's load-bearing fact). On a harness bump
  that re-adds it, this test fails loudly and the design is re-opened.
- P2 (closure enumeration): static import scan across BOTH namespaces
  (`@dsh-cc/*` dependencies → D3's dependency list; `@deepseek-ai/*` value
  imports → checked against the CLI runtime resolution map on the supported
  floor).
- P3 (regression tests): D1's thin mount — service activates with no
  `sessionController` provision, child inject dormant, late controller
  arrival arms delivery, existing-session delivery stays pending without a
  controller (the tui semantic); generator drift test; composed-manifest
  snapshot test (effective rows asserted against the exclusion list and the
  241-entry composition); the six exclusions each match exactly one source
  row.
- P4 (live): the D5 presubmit gate against packed artifacts; both release
  gates before README lands. P4 also exercises migration twice on throwaway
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
- **Stub removal changes tui/acp delivery failure mode** (pending instead of
  `missing Session`) — harness-native semantics, covered by a delivery
  assertion and the boot smoke.
- **Isolated-registry presubmit adds CI complexity** — accepted; a gate that
  cannot run, or that passes on an unrelated failure, is exactly the r1/r2
  finding class that would re-ship a broken web path.
- **Aggregate duplicates the closure of the two bundles** in npm terms
  (both remain published) — accepted; disk cost is trivial and the lanes
  share versions by lockstep.
- **Web does not get the CC persona/toolOrder** — intended (D3 exclusion);
  recorded in Final user behavior so it is not filed as a bug.

## Review ledger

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
