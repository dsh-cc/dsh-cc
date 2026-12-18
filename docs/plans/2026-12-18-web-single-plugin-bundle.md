# One-plugin web installation for dsh-cc

Status: DRAFT — pending three-seat review.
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
   `sessionController` stub designed for CC non-app profiles (tui/acp), where
   that service never exists. In a web profile, `dsh-web-app` mounts the REAL
   session controller; the loader's same-id semantics (`EntryTree.create()`
   reuses one Entry per id and `update(options, create=true)` replaces options
   wholesale — later layer wins) let the stub win the registration race, and
   the real controller then collides. Without the controller, the web session
   API is dead.
2. `permission-rules` and `command-permissions` fail with
   `Cannot find package '@dsh-cc/session-cwd'`. Root cause:
   `@dsh-cc/permission-rules` hard-imports `@dsh-cc/session-cwd` at runtime but
   declares it only as a `peerDependency`; profiles install with
   `autoInstallPeers: false`, and nothing else in the web bundle set pulls it
   into the floor (the tui set survives only because the `bundle-tui` chain
   happens to carry it). With permission-rules dead, the CC permission-rule
   engine does not run on web.

Evidence: fresh-`DSH_HOME` reproduction on 2026-12-18 (both failures reproduced
verbatim from the README commands; both cleared by a two-part manual fix —
adding `@dsh-cc/session-cwd` and a user-layer `- insert:` row re-pointing
`schedule` to `@deepseek-ai/dsh-schedule`, which wins the same-id race by being
the last layer). No existing issue tracks this; `smoke:profile-boot` covers only
the tui composition, which is why the breakage shipped unnoticed.

Beyond the defects, the installation UX asks web users to install TWO
dsh-cc packages by name and know nothing about the missing third. The dsh-cc
web surface should be one package.

## Goals

- G1: A plain deepseek-harness user gets the full dsh-cc web capability with
  ONE install command: `dsh plugin --profile web add @dsh-cc/bundle-web`.
- G2: The schedule stub collision is fixed at its root in
  `bundle-shell/schedule-mount` (composition-aware), not papered over per
  profile.
- G3: The `@dsh-cc/session-cwd` metadata defect is fixed at the package that
  hard-imports it.
- G4: The dsh-cc TUI lane (launcher, `@dsh-cc/cli`, `bundle-tui`) is
  unchanged and is NOT part of a web profile install.
- G5: A boot smoke gate covers the web composition so a broken web path can
  never again ship green.
- G6: README/README.zh web instructions become the single command.

## Non-goals

- Bringing preset-bound dsh-cc surfaces (the CC agent preset: per-agent
  instructions, skills, slash commands, memory, subagent fleet) to the web
  profile. The web-active dsh-cc capability set is exactly the host-plane set
  the two bundles mount today (tools registry swap, permission cascade +
  rules, session titles, schedule, optional sqlite persistence, tavily search
  provider, settings bridge). Extending that set is a separate design.
- Changing harness packages (read-only upstream).
- Deprecating `bundle-permissions` / `bundle-shell` as published packages —
  the tui and acp lanes keep composing them.

## Final user behavior

### New web user (the headline flow)

```sh
npm install -g @deepseek-ai/dsh        # deepseek-harness, any recent line
dsh plugin --profile web add @dsh-cc/bundle-web
dsh web
```

- The plugin manager creates the `web` profile (dsh-base + dsh-web-app floor),
  installs `@dsh-cc/bundle-web` and its complete runtime closure into the
  profile floor, and registers the single bundle in `dsh.profile.bundles`.
- `dsh web` boots with ZERO activation failures. The web UI has working
  sessions (real session controller), the CC permission cascade and permission
  rules, the CC tools registry with stable tool ordering, schedule tools, and
  the optional sqlite session store behind `DSH_CC_SESSION_STORE=sqlite`.
- No manual `pnpm add`, no user-layer patch, no version exemptions.

### Existing web-profile user (migration)

```sh
dsh plugin --profile web remove @dsh-cc/bundle-permissions @dsh-cc/bundle-shell
dsh plugin --profile web add @dsh-cc/bundle-web
dsh web
```

`dsh plugin remove` forwards to pnpm AND the profile reconciler drops the
bundles from `dsh.profile.bundles`; the add then registers the aggregate. A
user who already applied the manual `session-cwd` + schedule-row fix keeps a
working profile either way — the aggregate's rows win the same-id races by
construction — but the manual rows become redundant and the README tells them
they may delete the `- insert:` schedule row from `cordis.patch.yml`.

### TUI user

Unchanged: `npm install -g @dsh-cc/cli` boots the tui profile exactly as
today (bundle-permissions + bundle-shell + bundle-tui via the launcher). Web
profile installs never include TUI surfaces (G4).

## Design

### D1 — Root fix: composition-aware schedule-mount

`packages/bundle/cc-shell/src/schedule-mount.ts` keeps its purpose for CC
non-app profiles but stops assuming "no sessionController anywhere". The stub
may be provided only when the composition cannot possibly provide the real
service.

- Primary mechanism (to be pinned by probe P1): enumerate the composed loader
  entries from inside the plugin (`ctx.loader` / the entry tree — the
  cordis-plugin-loader `EntryTree` is reachable from the plugin context; P1
  verifies the exact accessor). Provide the stub iff (a) no live
  `sessionController` service exists AND (b) no composed entry named
  `session-controller` (or otherwise providing `sessionController`) is present.
- Fallback if P1 finds no clean accessor: defer the stub provision to
  end-of-boot (after `ctx.loader.await()` / the loader `ready` event) and skip
  it if the real service has registered by then; if the service is still
  absent, provide the stub and re-arm the `ScheduleService` inject (its
  `ctx.inject(['sessionController'], …)` resolves when the key appears).
- The web aggregate (D3) ALSO carries an explicit final `schedule` insert row
  pointing at `@deepseek-ai/dsh-schedule` — belt-and-braces under the
  documented last-wins semantics, live-verified 2026-12-18. If P1's primary
  mechanism lands, this row stays as the composition's explicit intent
  statement (web always wants the real service), not as the collision fix.

### D2 — Root fix: permission-rules dependency metadata

`packages/interaction/permission-rules/package.json` moves
`@dsh-cc/session-cwd` from `peerDependencies` to `dependencies` (it is a hard
runtime import, not an ambient composition service). This protects every lane
that composes permission-rules (tui, acp, web) regardless of which other
package happens to drag session-cwd in.

### D3 — The aggregate package `@dsh-cc/bundle-web`

New package at `packages/bundle/cc-web`, published as `@dsh-cc/bundle-web`:

- **Manifest**: `files: [cordis.patch.yml]`, `dsh.bundle.patch:
  ./cordis.patch.yml` — a pure composition bundle, no `lib/`, same shape as
  `cc-permissions`.
- **cordis.patch.yml is GENERATED at build time** by concatenating the
  cc-permissions and cc-shell patch sources (in that order) plus a small
  web-specific tail block:
  - the final `- insert: [schedule → @deepseek-ai/dsh-schedule]` row (D1's
    belt-and-braces), with a comment stating it must stay last;
  - nothing else. The two source files remain the single source of truth; the
    generator script lives in `scripts/` and runs in the build + a CI drift
    check asserts the committed file equals the regenerated one (the repo
    already runs equivalent generated-file drift gates).
- **dependencies**: the full runtime closure — the union of
  `bundle-permissions` and `bundle-shell` dependencies, PLUS every `@dsh-cc/*`
  package those two transitively hard-import at runtime (`@dsh-cc/session-cwd`,
  `@dsh-cc/sidecar-io`, `@dsh-cc/skill-loader`, … enumerated by scanning
  imports, not by hand). Harness `@deepseek-ai/*` packages stay
  peerDependencies (ambient, provided by the dsh installation) — matching the
  existing bundle convention; the one deliberate exception
  (`@deepseek-ai/dsh-session-persistence-sqlite` as a pinned dependency)
  follows bundle-shell's precedent.
- **Version** rides the repo release line (0.9.8-rc.x) with the existing
  lockstep publish pipeline; the publish-manifest gate picks it up
  automatically (new package under `packages/` is enumerated dynamically).

Rationale for generated-union over "depend on the two bundles": the loader
composes only packages listed in `dsh.profile.bundles`; transitive deps are
never composed. Single-install therefore requires the aggregate to carry the
union itself, and generation removes the drift risk that a hand-copied union
would create.

### D4 — TUI independence

No change to the launcher, `@dsh-cc/cli`, `bundle-tui`, or the tui profile
composition. `bundle-permissions` and `bundle-shell` remain published for the
tui/acp lanes. The acp lane (cc-acp profile) MAY adopt `bundle-web` later —
out of scope here.

### D5 — Web boot smoke gate

`scripts/smoke-web-boot.sh` (plus `smoke:web-boot` in package.json): fresh
`DSH_HOME`, create the web profile via the plugin manager with the AGGREGATE
package (registry install, not sync-local — the gate must prove the published
closure, which is exactly what failed here), boot `dsh web --no-open` on a
spare port, and assert:

1. the HTTP server binds and answers on the expected port;
2. the boot log contains NO `did not activate` / `failed to import` /
   `has been registered` / `ERR_MODULE_NOT_FOUND` signature;
3. a positive marker (the `dsh web: http://…` line) appears within budget.

Warm-up/timed-run structure mirrors `smoke-profile-boot.sh`. CI wiring: same
job as the tui smoke, after build:lib.

### D6 — README (en + zh)

- Web section becomes the single command with `@dsh-cc/bundle-web`.
- The two-package command is removed (the aggregate supersedes it); the
  migration snippet for existing users goes into the web section.
- Compatibility table unchanged (still keyed to dsh harness lines).

## Verification plan

- P1 (design-critical probe, before implementation): from inside a plugin,
  enumerate the composed loader entries / detect another provider row. Method:
  instrument `schedule-mount` in a dev-synced profile to dump
  `ctx.loader`-reachable state at boot; assert we can see the web-app
  `session-controller` entry. Decides D1 primary vs fallback.
- P2 (closure enumeration): static import scan of the two bundles' runtime
  packages → the exact `@dsh-cc/*` dependency list for D3; cross-check against
  a fresh-registry install of the aggregate booting clean (D5's gate is the
  proof).
- P3 (regression tests): schedule-mount unit tests for the three compositions
  (no controller → stub; real controller present at mount time → no stub;
  real controller in a later entry → no stub under the D1 primary mechanism).
- P4 (live): the D5 smoke on the published rc before README lands (staged:
  gate first against a packed tarball install).

## Risks / tradeoffs

- **Generated yml adds a build step** — mitigated by the drift gate; the
  alternative (hand-copied union) is strictly worse.
- **D1 fallback (deferred stub) changes tui boot timing** — the stub appears
  after loader settle instead of at mount; the ScheduleService inject
  re-arm must be verified against the tui smoke (the parked-mount failure
  mode that motivated the stub is exactly what the smoke catches).
- **Aggregate duplicates the closure of the two bundles** in npm terms
  (both remain published) — accepted; disk cost is trivial and the lanes
  share versions by lockstep.
- **Migration requires remove-then-add** — `dsh plugin remove` exists (forwards
  to pnpm, profile reconciler drops the bundle entries); verified in help
  output. Users who skip migration keep a working-but-redundant composition
  (aggregate rows win by last-wins).
- **`bundle-web` name collision** with the harness's own `dsh-web-app`
  semantics — none: different scope, different role (composition vs surface).

## Open questions (for review)

- Q1: Should D1's primary mechanism gate on "entry named session-controller"
  or on "any entry whose plugin provides sessionController" (broader, but
  requires knowing the provider map)? The narrow check is simpler and covers
  the only known real provider row.
- Q2: Is the belt-and-braces schedule row in the aggregate acceptable long
  term, or should it be dropped once D1 primary lands (leaving pure
  composition-awareness)?
- Q3: Should the acp lane switch to `bundle-web` in the same release or a
  follow-up?
