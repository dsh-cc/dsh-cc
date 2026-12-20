# The CC plugin layer on the web lane

- **Date**: 2026-12-20
- **Status**: Rev 5 — folded from review rounds 1–4 (round 4: codex NO-GO 2×P0+5×P1+P2; critic round 3 GO-WITH-CONDITIONS 3×P2 — all folded; grok round 4 in flight); round-5 re-review pending
- **Branch line**: `next` (harness pin `0.3.0-rc.4`)
- **Deliverable**: one PR; no version bump (rides the next release)

## Why

A web profile that mounts `@dsh-cc/bundle-web` gets none of the Claude Code
plugin layer. The operating-mode skill (`dsh-cc-mode`), plugin-provided slash
commands, subagent providers and settings namespaces are all invisible in
web sessions, while the same `enabledPlugins` entries work in the TUI lane.
The root cause is compositional: CC plugin discovery is owned by the
`ccPlugins` service produced by the `cc-shell-glue` plugin
(`packages/bundle/cc-shell/src/ccPlugins.ts:115`), mounted by the CC preset
only (`packages/preset/cc/agent.shared.cordis.yml:509-510`), and the web
lane's generated patch carries no such row.

## Goals

1. Web sessions see the CC plugin layer at **user scope**: plugin skills
   (including `dsh-cc-mode`), plugin commands (bare-name, host command
   registry the web UI lists and executes), subagent providers, and plugin
   settings namespaces.
2. The TUI lane is untouched — no new rows in any TUI composition, no
   behavior change in the shipped dual-preset shape, no change to the
   trusted-reader contract.
3. The generated-patch discipline is preserved: the web patch stays a
   generated artifact with shape checks.

## Non-goals (v1 scope cuts, each with its follow-up)

- **Plugin hooks on web — OFF in v1; the `hooks-claude-code` bridge row is
  not mounted.** Round-4 codex established two P0-class exposures in the
  bridge's execution model on a multi-workspace server: sessionless hook
  events (PermissionDenied, Notification, PostCompact, SessionEnd —
  `hooks-claude-code/src/register-events.ts:266-297`) dispatch without an
  agent, so `run-point.ts:85-112` supplies no workdir and the executor
  falls back to the process cwd; and the bridge's ambient behavior
  (continuation caps, turn-safety, error-streak env vars —
  `continuation.ts:28-45`, `turn-safety.ts:23-30`, `error-streak.ts:62-66`)
  is env-sensitive to the launch `.env`. On the TUI lane the launch cwd IS
  the workspace, so both are benign there; on web they are the expense
  class. v1 skips the hooks component entirely (§ disabledComponents);
  `dsh-cc-mode` ships no hooks. Follow-up: a session-carrying hook bridge
  (workdir + `sandboxPolicy.resolve({ session })` threaded through
  dispatch, sessionless events handled explicitly).
- **MCP on web — OFF in v1.** The pinned harness exposes launch provenance
  (`launchEnvironmentOf(ctx)` + `getFrom(name, sources)`,
  `apps/cli/src/profile-boot.ts:335-340`), but threading a
  provenance-filtered environment through the five MCP expansion/execution
  paths is a change of its own. Follow-up: enable with env resolution
  restricted to `['process', 'user-env']`.
- **`/plugin` management on web** — deferred (input descriptors missing;
  `CcPluginManagerService` project writes bind to `process.cwd()`).
- **Project-scoped or per-workspace discovery on web** — out of scope.
- **Browser skill-catalog invalidation on rescan** — moot (no web-reachable
  `rescan()` caller; verified across all seats).

## Design

### Trust boundary: user scope only, deterministic roots

A web server hosts sessions across many workspaces; process-level state must
not let the server's launch directory govern any session. The launch
directory can contribute files under it, the discovery cwd, and a
launch-directory `.env` (harness `apps/cli/src/bin.ts:35-40`,
`app-boot/src/index.ts:138-163`).

1. **Foreign rules**: `foreignRules: false` — skips `mountForeignRulesSection`
   (cwd-memoized prompt section, `foreign-rules.ts:187-208`).
2. **MCP**: off entirely (§ Non-goals).
3. **Discovery — explicit `scope: 'user'` mode** (not a scratch cwd —
   `resolveLocalSettingsDir` git-hoists,
   `settings/src/cascade/local-root.ts:121-166`):
   - enabled-keys merge reads **only the user legs** — no
     `{cwd}/.claude/settings.json`, no `resolveLocalSettingsDir`, no git
     probing (`cc-plugin-loader/src/discovery.ts:231-241` must not run);
   - **deterministic homes, both pinned explicitly**: `dshHome` and
     `claudeHome` are passed explicitly to discovery — the glue resolves
     `dshHome` from the boot-provided `ctx.get('dshHomePath')` and
     `claudeHome` as the `os.homedir()/.claude` literal — env overrides are
     not consulted (closes the launch-`.env` `CLAUDE_CONFIG_DIR` vector;
     `DSH_HOME` itself is bootstrap-only, harness
     `app-boot/src/index.ts:163-165`, so it is operator-trust by
     construction). Passing both explicitly also prevents the legacy
     claudeHome-as-dsh-home fallback (`discovery.ts:107-109`) from firing;
   - **installation records are scope-filtered at the record level** before
     `lastUpdated` selection (`discovery.ts:271-293`): only records with
     `scope` absent or user-scope are eligible — filtering must NOT be
     implemented by emptying a home's list (an empty dsh-home list is a
     deliberate tombstone that shadows the claude list,
     `discovery.ts:198-209`);
   - **relative `installPath` records are skipped with a warn**
     (`discovery.ts:302-311`);
   - the documented dual-home precedence is preserved for eligible records.

### Mounting plane: host, not a web CC preset

| Seam | Provider in the web lane | Level |
| --- | --- | --- |
| `skills` | base `skill` row (`base/cordis.patch.yml:328`) | host |
| `commands` | base `commands` row (`base:342`); web UI lists/execute over `remote.commands` | host |
| `subagents` | base `subagents` row (`base:384`) + cc-web `subagent` config | host |
| `settings` | cc-web `settings-cc` cascade (`cc-web/cordis.patch.yml:6-10`) | host |
| `mcp`, `hooks`, `rules` | off on web (§ Non-goals / § disabledComponents; rules has no web consumer) | — |

`ccPlugins` is root-realm and register-if-absent (`ccPlugins.ts:130-142`);
host mounting is the sanctioned shape. The web CC preset alternative remains
rejected (all seats, rounds 1–4).

### New rows (via the generator, not hand-edits)

`scripts/generate-web-patch.mjs` gains a third source — a hand-written,
reviewed `packages/bundle/cc-web/web-additions.cordis.yml` — appended to
the filtered union **before the duplicate-ID scan**, with the same entry-YAML
round-trip and shape checks. **One row**, in one `- insert:` list:

1. `cc-shell-glue` — `name: '@dsh-cc/bundle-shell'`, with:
   - `inject: [skills, commands, subagents, settings, systemPrompt]`
     — deterministic ordering (round-2 codex delayed-bridge probe confirmed
     the mechanism; `hooks` and `tools` are deliberately absent — no
     consumer in the glue's remaining surface). Every listed name has a
     live host provider on the web lane (round-2 critic verified each).
   - `config`:
     - `discoveryScope: user` (§ Trust boundary);
     - `foreignRules: false`;
     - `pluginMcp: false` — skips MCP mounting entirely (§ Non-goals);
     - `pluginManager: false` — skips constructing
       `CcPluginManagerService` (round-2 grok: binds `process.cwd()`, no
       web consumer);
     - `pluginHooks: false` — skips the plugin hooks component (§ Non-goals);
     - `reservedCommandNames: [model, file]` (§ Command-name collisions).

The id is fresh across the base/web-app/cc-shell/cc-permissions patches
(grep-verified on three seats). The additions file carries no `!!js`
expressions.

### disabledComponents — forced component skips (round-4 codex P1-3)

`pluginMcp: false` and `pluginHooks: false` are enforced **inside
`mountCcPlugin`**, not by omitting seams: the loader gains an explicit
`disabledComponents?: { mcp?: boolean, hooks?: boolean }` option that forces
the component's skip path **before seam probing** — a stray `mcp` (or
`hooks`) service contributed by any other composed row can never re-enable
mounting (`cc-plugin-loader/src/index.ts:212-222` probes
`overrides?.mcp ?? ctx.get('mcp')`, and `null` falls through to the ambient
lookup — the skip must not rely on seam absence). Skips surface in the
per-plugin tally as explicit entries.

### Realm invariant

Visibility of any seam the glue resolves is root-default isolate visibility
(harness `vendor/cordis/src/reflect.ts:333-339`). Invariant: **no ancestor
of this row may isolate `skills`, `commands`, `subagents`, `settings`, or
`systemPrompt`**. The probe asserts isolate-symbol identity per name
(round-4 codex P2: comparing two `undefined` keys passes vacuously — with
MCP/hooks off, their assertions move to the sentinel fixture, § Verification
7).

### Command-name collisions

The web client throws when a browser-side contribution name collides with a
host command (harness `ui-commands` `candidates()`, `service.ts:226-249`).
`reservedCommandNames` is threaded explicitly through glue `Config` →
`CcPluginsServiceOptions` → `mountCcPlugin` → a new `reservedNames` option
on `MountCommandsOptions`, skipping before `register()` with
`tally.addSkipped(...)`. The web row sets the harness client's current
contributions (`model`, `file`); the compose test re-derives the list from
the pinned harness checkout.

### Component fixes in shared code (benefit both lanes)

1. **`SettingsCascade.set` — volatile overlay, final spec** (round-1 P0;
   sharpened through round 4). The loader's `SettingsSeam` calls
   `set(manifest.name, allowed)` with the bare manifest name
   (`cc-plugin-loader/src/settings.ts:56`); the cascade implements it:
   - **keying inside `set`**: namespace `plugin-<sanitized>` — manifest name
     lowercased, every non-`[a-z0-9]` run collapsed to `-`, matching
     `^[a-z][a-z0-9-]*$` (`settings/src/namespace.ts:13,37-39`); collision
     suffixing applies **only against foreign owners** — a remount of the
     same manifest name reuses (overwrites) its own key
     (`plugin-x` stays `plugin-x` across rescans; round-3 critic);
   - **storage**: a `Map` outside the durable `document` and its `shadow`;
   - **read visibility**: merged into `describe()` and `get()` — frozen
     snapshots, detached values, descriptor redaction preserved
     (`provider.ts:191,260-302`). **Excluded from `trustedSection()`**
     (trusted = user/flag/policy layers by definition,
     `trusted-section.ts:1-26`; codex r3/r4 concur, critic r3's inclusion
     suggestion overridden on provenance grounds);
   - **reload survival with correct ordering** (round-4 codex P1): volatile
     registrations are **excluded from durable re-resolution** during
     `publish()` (`provider.ts:455-481`); the overlay's effective value is
     composed **before any observable state commits** (no transient
     durable-fallback publication, no spurious revision bumps); a watcher
     reload must not drop live overlays;
   - **read-only, centrally enforced** (round-4 codex P1): the check lives
     in `SettingsProvider.write()` for **all three** write modes
     (`update`/`replace`/`mutate` — `provider.ts:317-383` share the private
     `write()`) and separately in `editUserSection()`: writes targeting a
     live overlay namespace are rejected, so the Remote `mutate` path
     (web-app `settings-controller` → `settings.mutate()`) cannot persist
     an overlay;
   - **synchronous, identity-checked ownership** (round-4 codex P1): a
     dedicated provider primitive acquires and releases overlay ownership
     **synchronously** (the loader's disposer contract is sync —
     `cc-plugin-loader/src/index.ts:198-207`, `L/settings.ts:19-26`); durable
     I/O stays serialized on the operations queue independently; the
     disposer releases both the overlay entry and the registration by
     identity — a stale disposer is a no-op;
   - the loader is unchanged.
2. **Command description/hint normalization** — trim; nonempty fallback
   description (`Plugin command from <manifest.name>`); same normalization
   for whitespace-only hints; commands whose body contains `$ARGUMENTS` but
   declare no hint get `input: { hint: 'arguments' }` (round-3 codex
   confirmed the hint passes the harness validator).
3. **Rescan serialization** — serialize `rescan()`'s clear-and-rebuild
   behind an in-flight promise chain (`ccPlugins.ts:212-229`). Publication
   semantics stay as shipped (the cc-tui dual-preset composition
   intentionally mounts two glue instances, `mcpSingleton.ts:4-14`).

### Subagent provider note (round-4 codex P1-7 adjudicated)

Round-4 codex's static analysis argues the plugin provider's
external-wrapped local activation hits `DUPLICATE_CHILD`
(`agents.ts:130-168`, harness `subagent/src/index.ts:287-298,837-840`). This
is contradicted by live evidence: the TUI lane has spawned plugin-defined
subagents through this exact provider repeatedly and successfully (this
very review used plugin-provided reviewer and reader agents across four
rounds). The static concern is recorded; the web fixture asserts a **real
scoped-provider activation, result and disposal** (not just registration),
which settles the question for the web lane with evidence either way.

### Package dependencies

`packages/bundle/cc-web/package.json` adds (all `workspace:^`):
`@dsh-cc/bundle-shell` (the bridge is no longer a web dependency — hooks
off in v1).

## Failure modes

- **Boot cost**: the glue mounts every installed ∩ enabled user plugin at
  boot (TUI already pays this); the web boot smoke budget must absorb it.
- **A broken plugin**: per-plugin, per-component best-effort tallies —
  degrades, never fails the boot.
- **Upstream drift**: the additions file is dsh-cc-owned; the generator's
  shape checks keep the union honest.
- **Reserved-name list staleness**: caught by the compose test re-deriving
  the list from the pinned harness.

## Verification plan

1. **Generator**: regenerate the committed artifact; the equality test pins
   the output byte-for-byte. Update the pinned entry count; derive the
   expected expression set from all sources (the additions file carries no
   expressions). Unify the two test suites' harness URL construction on one
   verified harness root (the branch pin), and drive generation through the
   pinned rc.4 dialect (`loadInclude` accepts an `includePath`).
2. **Focused**: `pnpm typecheck` + `pnpm run build`; `CI=true vitest run
   packages/bundle/cc-web packages/compat/cc-plugin-loader
   packages/settings/settings packages/bundle/cc-shell`.
3. **Live boot probe** (decisive): in-process `runProfile` boot of the web
   composition with **isolated `HOME`, `CLAUDE_CONFIG_DIR`, `DSH_HOME`, and
   cwd fixtures**, one fixture plugin declaring skill + bare command with
   description + hint-bearing `$ARGUMENTS` command with no declared hint +
   `settings.agent` + subagent provider + hooks + MCP declarations (the
   latter two to prove the forced skips), asserting:
   - `ccPlugins.list()` contains the fixture; no `did not activate` /
     `skipping profile bundle` / `disabling profile plugin row` signature;
   - the skill appears in the session skill catalog;
   - the bare command registers and executes through `remote.commands`
     (detached path); the no-hint `$ARGUMENTS` command executes through the
     **claim path with the fallback hint delivering substituted text**;
   - the settings overlay is readable through `describe()` and `get()` with
     the exact `agent` value; actor-contract settings are unaffected;
   - the subagent provider resolves AND a **real scoped-provider activation
     runs to completion and disposes**;
   - the hooks and MCP components are **tally-skipped with the explicit
     disabled reason** (not loaded, not merely absent);
   - isolate-symbol identity for `skills`, `commands`, `subagents`,
     `settings`, `systemPrompt`.
4. **Two-workspace negative test**: project A with a root `hooks.json`, a
   project-local `enabledPlugins`, a newer project-scope installation record
   of a user-enabled plugin, and a launch-directory `.env` setting
   `CLAUDE_CONFIG_DIR`. Positive controls (round-4 codex P2): assert the
   launch snapshot actually contains the poisoned value, and that a distinct
   decoy plugin WOULD be discoverable under that value (proving the test can
   discriminate). Then: a session bound to project B shows no A hooks, no
   A-only plugins, no project-scope installation, the older eligible user
   installation still mounts, and discovery roots are unaffected by the
   `.env`.
5. **Collision test**: a plugin shipping `commands/model.md` is
   tally-skipped; menu candidate generation does not throw.
6. **Ordering determinism**: structural via inject; boot probe asserts the
   fixture's components loaded across ≥10 boots.
7. **Sentinel fixtures** (round-4 codex P2): with MCP/hooks disabled, a
   pre-provided recording `mcp` seam and a recording hooks seam must show
   **zero registrations** (the forced-skip path proof); symbol-identity
   assertions for the live names run in the main probe.
8. **Shared-code regression**: TUI dual-preset composition (cc + vwa) still
   boots and mounts; glue-row config-change reload test asserting one
   surviving registry, no stale commands or descriptors; settings overlay
   tests — user-file bytes unchanged across mount / attempted Remote
   `mutate` / watcher reload / disposal, overlay survives reload with
   correct intermediate publication (watcher notifications and revisions
   observed), same-fiber rescan keeps the namespace stable while a blocked
   reload is outstanding, stale disposer is a no-op, and a pre-registered
   `plugin-permissions` namespace forces suffix allocation with value
   preservation.
9. **Dual-home precedence test**: distinct dsh and claude homes with
   independently enabled fixtures, asserting both legs mount and the
   documented precedence holds.
10. **Real-profile probe**: `dsh web --no-open --port 0` against the updated
    composition; `dsh-cc-mode` appears in the session skill set.
11. **Repo gates on the PR**: static set (incl. `check:readme` trio updates,
    lockfile guard), presubmit five checks green on GitHub.

## Rollout

Single PR to `next`. No settings migration, no version bump. Rollback =
revert; the row is additive and self-contained.
