# One-plugin web installation for dsh-cc

Status: REV 2 — folded from three-seat r1 review (grok GO-with-conditions,
codex NO-GO, critic GO-with-changes); pending delta re-review.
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
   `sessionController` stub designed for CC non-app profiles, where that
   service never exists. In a web profile, `dsh-web-app` mounts the REAL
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
- G2: The schedule stub collision is fixed at its root in
  `bundle-shell/schedule-mount` (harness-shape-aware), not papered over per
  profile.
- G3: The `@dsh-cc/session-cwd` metadata defect is fixed at the package that
  hard-imports it.
- G4: The dsh-cc TUI lane (launcher, `@dsh-cc/cli`, `bundle-tui`) is
  unchanged and is NOT part of a web profile install.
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
npm install -g @deepseek-ai/dsh        # deepseek-harness >= supported floor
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

Caveats (verified against plugin-manager reconciler semantics in r1 review):

- The remove path drops a bundle from the manifest only when it was a direct
  `dependency` (the README install path's shape). A bundle hand-registered
  into `dsh.profile.bundles` without a matching dependency survives removal;
  such users must edit `package.json` by hand. The README migration note says
  so.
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

Unchanged: `npm install -g @dsh-cc/cli` boots the tui profile exactly as
today. Web profile installs never include TUI surfaces (G4).

## Design

### D1 — Root fix: harness-shape-aware schedule-mount

The stub's original motivation is obsolete on the current harness line. r1
review (two seats, independent source reads) pinned
`packages/schedule/schedule/src/index.ts:231` on 0.3.0-rc.2:
`ScheduleService.static inject = ['agents', 'sessions', 'storageDomain',
'sessionPersistence']` — `sessionController` is no longer a static inject;
the service watches it through a child `ctx.inject(['sessionController'], …)`
that stays dormant when the key never appears, and the harness's own tests
cover controller absence, late registration, and remount
(schedule/tests/plugin.spec.ts:34–76).

New shape of `schedule-mount.ts`:

- Arm the stub ONLY when the imported `ScheduleService` actually requires it:
  `const needsController = Array.isArray(ScheduleService.inject) &&
  ScheduleService.inject.includes('sessionController')`. This is a
  self-describing, name-uncoupled compatibility predicate — old harness lines
  that still hard-inject the controller keep today's stub behavior verbatim;
  new lines mount the service directly and the child inject resolves or stays
  dormant on its own (cordis re-runs injection callbacks when the key
  appears; no "re-arm" logic exists or is needed — r1 review established that
  `ctx.loader.await()` from inside the plugin deadlocks on its own init task
  and the loader has no ready event, so no boot-order-dependent waiting is
  permitted here).
- The stub branch (legacy lines only) keeps the current
  `ctx.get('sessionController') === undefined` guard and mounts
  `ctx.plugin(ScheduleService, {})` immediately after the decision — one
  decision point, no deferred mounting.
- The stub stays a mirror of the harness's own test-harness stub (throwing
  `resolveAgent`); it is only reachable on harness lines whose own
  ScheduleService shape demands it.

P3 regression tests are revised accordingly: on the pinned harness —
schedule-mount provides NO `sessionController` stub, the service activates,
and the child inject is dormant; controller late-arrival arms delivery (same
shape as harness plugin.spec.ts). There is no "absent controller produces a
stub" expectation on this line. TUI and ACP boots are regression-covered by
the existing `smoke:profile-boot` and acp smoke.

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
  cc-permissions and cc-shell patch sources, plus a generation-time
  exclusion list and target assertions. A literal concatenation is NOT
  acceptable (r1 review, all three seats — it would ship two boot-green
  landmines):
  - **Exclude the cc-shell `system-prompt` row** (personaPrefix + frozen CC
    `toolOrder`). The CC catalog names tools (`EnterWorktree`, `NotebookEdit`,
    `Sleep`, …) that the web presets never register; `orderTools()` throws at
    prompt assembly on an unknown name — after a green boot, killing every
    model turn. The row would also wholesale-replace web-app's own
    `personaPrefix`. Web keeps web-app's persona and the harness's default
    deterministic tool ordering (see Final user behavior note).
  - **Exclude the cc-shell `schedule` insert row** (schedule-mount). Web-app
    already inserts `schedule → @deepseek-ai/dsh-schedule`; with the shell row
    omitted, the native row stands and mounts the real service directly — no
    stub in the web composition at all, no third "tail" row needed (r1's
    belt-and-braces tail row is dropped: it made schedule-mount dead code in
    web and its "must stay last" invariant was comment-only).
  - **Assert every top-level `- id:` disable/patch row targets an entry that
    exists in the composed base** (dsh-base ∪ dsh-web-app rows on the
    supported harness floor). Stale targets (r1 found `tool-executor-native`,
    `tool-str-replace-editor`, `workflow-worker-thread`, `tool-ralph`
    missing on the pinned floor) fail generation loudly instead of shipping
    warn-skipped no-ops. The exclusion list and expected-targets snapshot live
    beside the generator; a CI drift check asserts the committed file equals
    the regenerated one.
- **dependencies**: the full runtime closure — the union of
  `bundle-permissions` and `bundle-shell` dependencies, PLUS every `@dsh-cc/*`
  package those two transitively hard-import at runtime (enumerated by a
  static import scan, not by hand). Harness `@deepseek-ai/*` packages stay
  peerDependencies (ambient, resolved through the dsh CLI installation's
  fallback pool) with one recorded invariant: the P2 scan must ALSO cover
  `@deepseek-ai/*` VALUE imports from the runtime closure, and every such
  name must resolve either as a profile dependency or as a dependency of
  dsh-base / dsh-web-app on every supported harness floor — D5's presubmit
  gate is the guard for exactly this class (the tui smoke's header documents
  it as incident class B). The one deliberate dependency exception
  (`@deepseek-ai/dsh-session-persistence-sqlite`, pinned) follows
  bundle-shell's precedent.
- **Version** rides the repo release line (0.9.8-rc.x) with the existing
  lockstep publish pipeline; the publish-manifest gate picks it up
  automatically.

### D4 — TUI independence

No change to the launcher, `@dsh-cc/cli`, `bundle-tui`, or the tui profile
composition. The acp lane keeps its current composition this release.

### D5 — Web gates (two tiers)

**Presubmit gate** (`scripts/smoke-web-boot.sh`, `smoke:web-boot`): fresh
`DSH_HOME`; create the web profile and install the aggregate from the CURRENT
REVISION — not from the registry (the package is unpublished at presubmit
time) and not from sync-local (workspace symlinks would bypass the npm
closure). Mechanism: `pnpm pack` the full set of changed workspace packages
into a temp directory, serve them through a local isolated registry (e.g.
`verdaccio` or a static file registry), and run
`dsh plugin --profile web add @dsh-cc/bundle-web --registry=<isolated>` (the
plugin-manager forwards `--registry` flags to its pnpm invocations). This
proves `files`, `dependencies`, and the npm resolution shape a real user gets.
Then boot `dsh web --no-open --port 0` (read the bound port from the printed
`dsh web: http://…` line — printed only after the loader settles) and assert:

1. the HTTP server answers on the printed port;
2. the boot log contains NO failure signature — `did not activate`,
   `failed to import`, `has been registered`, `Cannot find module`,
   `Cannot find package`, `ERR_MODULE_NOT_FOUND`, and no skipped bundles in
   the startup audit;
3. positive activation: the startup audit lists `settings-cc`,
   `permission-rules`, `command-permissions`, `tools-cc`, `schedule`, and
   `session-controller` as active entries;
4. functional probes beyond boot: create a session over the web API (exercises
   the real session controller), assemble a system prompt on the `standard`
   web preset (catches any toolOrder-vs-web-catalog mismatch — the r1 P0
   class), and drive one representative permission denial through the
   permission cascade;
5. negative fixtures: the gate runs once against a deliberately broken
   composition (stub-bearing shell schedule row) and once with session-cwd
   removed, asserting both FAIL the gate (proving the gate catches the two
   shipped defect classes).

Warm-up/timed-run structure mirrors `smoke-profile-boot.sh`. CI wiring: same
job as the tui smoke, after build:lib.

**Release-verification gate** (post-publish, manual/CI step on the release
runbook): run the documented bare command
(`dsh plugin --profile web add @dsh-cc/bundle-web`) against the public
registry, verify the resolved constituent versions match the release
manifest, and re-run the same assertions. Required because rc prereleases
publish under `next` and the bare command only reliably selects the stable
release once it takes `latest`.

### D6 — README (en + zh)

- Web section becomes the single command with `@dsh-cc/bundle-web`.
- The two-package command is removed; the migration snippet (quit-first,
  remove, add) goes into the web section with the hand-registered-bundle
  caveat.
- The compatibility table gains the harness floor row for the aggregate and
  stays keyed to dsh harness lines.

## Verification plan

- P1 (pre-implementation probe): pin the harness-shape predicate — import the
  pinned `@deepseek-ai/dsh-schedule` and assert
  `ScheduleService.static.inject` excludes `sessionController` on 0.3.0-rc.2
  (r1 review read this from source; P1 turns it into a checked-in test so a
  harness bump that re-adds the inject re-opens the stub branch visibly).
  Additionally verify the 0.2.2-rc.5 floor's shape via its published tarball
  (read-only `pnpm view` + unpack), so the compat predicate's both branches
  are evidenced, not assumed.
- P2 (closure enumeration): static import scan of the two bundles' runtime
  packages across BOTH namespaces (`@dsh-cc/*` and `@deepseek-ai/*` value
  imports) → the exact dependency list for D3; each `@deepseek-ai/*` name
  checked against dsh-base/dsh-web-app dependencies on the supported floors.
- P3 (regression tests): D1's revised expectations (no stub on the pinned
  line; dormant child inject; late controller arrival arms delivery);
  generator drift test; composed-manifest snapshot test (effective rows of
  the web composition asserted against the exclusion list).
- P4 (live): the D5 presubmit gate against packed artifacts; the release gate
  against the published rc before README lands. P4 also exercises the
  migration path once on a throwaway profile created by the README's OLD
  commands (reconciler remove + aggregate add + boot), covering the normal
  legacy shape.

## Risks / tradeoffs

- **Filtered generation adds a build step + exclusion list to maintain** —
  mitigated by the drift gate and the target assertions; the alternative
  (hand-copied or literal-concatenated union) is strictly worse (r1's P0s).
- **D1's compat predicate keys off a harness internal shape**
  (`static.inject`) — it is the same shape the stub was built to serve, so the
  coupling is symmetric with the original problem; P1's checked-in test makes
  any harness change visible.
- **Aggregate duplicates the closure of the two bundles** in npm terms
  (both remain published) — accepted; disk cost is trivial and the lanes
  share versions by lockstep.
- **Isolated-registry presubmit adds CI complexity** — accepted; a gate that
  cannot run (registry install of an unpublished package) is exactly the r1
  finding that would re-ship a broken web path.
- **Web does not get the CC persona/toolOrder** — intended (D3 exclusion);
  recorded in Final user behavior so it is not filed as a bug.

## Review ledger

- r1 (commit `f0159412`, REV 1): grok GO-with-conditions (2×P0: system-prompt
  toolOrder breakage; D1 fallback deadlock — 4×P1); codex NO-GO (1×P0
  toolOrder; 4×P1: D1 obsolete-stub, D5 gating, D5 blind spots, migration
  guarantees); critic GO-with-changes (2×P1: fallback underspecified, D5
  blind spots/CI contradiction; 4×P2). Folded into REV 2 (this revision):
  filtered union with exclusion list; fallback deleted, harness-shape
  predicate; two-tier gates with functional assertions; migration caveats;
  Q1/Q2/Q3 closed (predicate-based, tail row dropped via shell-row omission,
  acp unchanged).
