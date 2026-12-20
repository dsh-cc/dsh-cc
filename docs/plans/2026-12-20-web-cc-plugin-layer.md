# The CC plugin layer on the web lane

- **Date**: 2026-12-20
- **Status**: Rev 4 — folded from review rounds 1–3 (round 3: codex NO-GO 1×P0+4×P1+P2 table; grok NO-GO 2×P0+2×P1+4×P2 on rev 2; critic round 3 in flight); round-4 re-review pending
- **Branch line**: `next` (harness pin `0.3.0-rc.4`)
- **Deliverable**: one PR; no version bump (rides the next release)

## Why

A web profile that mounts `@dsh-cc/bundle-web` gets none of the Claude Code
plugin layer. The operating-mode skill (`dsh-cc-mode`), plugin-provided slash
commands, subagent providers, hooks and settings namespaces are all invisible
in web sessions, while the same `enabledPlugins` entries work in the TUI
lane. The root cause is compositional: CC plugin discovery is owned by the
`ccPlugins` service produced by the `cc-shell-glue` plugin
(`packages/bundle/cc-shell/src/ccPlugins.ts:115`), mounted by the CC preset
only (`packages/preset/cc/agent.shared.cordis.yml:509-510`), and the web
lane's generated patch carries no such row.

## Goals

1. Web sessions see the CC plugin layer at **user scope**: plugin skills
   (including `dsh-cc-mode`), plugin commands (bare-name, host command
   registry the web UI lists and executes), subagent providers, plugin hooks,
   and plugin settings namespaces.
2. The TUI lane is untouched — no new rows in any TUI composition, no
   behavior change in the shipped dual-preset shape, no change to the
   trusted-reader contract.
3. The generated-patch discipline is preserved: the web patch stays a
   generated artifact with shape checks.

## Non-goals (v1 scope cuts)

- **MCP on web — disabled in v1.** The pinned harness *does* expose launch
  provenance to plugins (`launchEnvironmentOf(ctx)` +
  `getFrom(name, sources)`, harness `apps/cli/src/profile-boot.ts:335-340`
  publishes `launchEnvironment` before any entry mounts — round-3 codex
  corrected this doc's round-3 claim), but threading a provenance-filtered
  environment through the five MCP expansion/execution paths
  (`cc-shell/src/index.ts:206`, `mcpSeam.ts:67-69`, `cc-plugin-loader/src/mcp.ts:95-120`,
  `mcp-config/src/index.ts:173-186`, `mcp-client/src/transport.ts:28-80`)
  is a change of its own. v1 skips MCP mounting entirely on web (§ New
  rows); the follow-up enables it with env resolution restricted to
  `['process', 'user-env']`.
- **`/plugin` management on web** — deferred (input descriptors missing;
  `CcPluginManagerService` project writes bind to `process.cwd()`).
- **Project-scoped or per-workspace discovery on web** — out of scope.
- **Browser skill-catalog invalidation on rescan** — moot (no web-reachable
  `rescan()` caller; verified across all three seats).

## Design

### Trust boundary: user scope only, deterministic roots

A web server hosts sessions across many workspaces; process-level state must
not let the server's launch directory govern any session. The launch
directory can contribute files under it, the discovery cwd, and a
launch-directory `.env` whose variables land in `process.env` before profile
boot (harness `apps/cli/src/bin.ts:35-40`, `app-boot/src/index.ts:138-163`).

1. **Hooks config**: the bridge row sets **no `configPath`** — the default
   is `$DSH_HOME/hooks.json` via `dshHomePath`
   (`hooks-claude-code/src/index.ts:149`). Hook *execution* already runs in
   the session's cwd (`run-point.ts:81-112`).
2. **Foreign rules**: `foreignRules: false` — skips `mountForeignRulesSection`
   (cwd-memoized prompt section, `foreign-rules.ts:187-208`).
3. **MCP**: off entirely (§ Non-goals) — no `.mcp.json` docs, no plugin
   `mcpServers`, no `mcp` seam self-provision, no `mcpConnections` bootstrap
   on web.
4. **Discovery — explicit `scope: 'user'` mode** (round-2, all seats; not a
   scratch cwd — `resolveLocalSettingsDir` git-hoists,
   `settings/src/cascade/local-root.ts:121-166`):
   - enabled-keys merge reads **only the user legs** — no
     `{cwd}/.claude/settings.json`, no `resolveLocalSettingsDir`, no git
     probing (`cc-plugin-loader/src/discovery.ts:231-241` must not run);
   - **deterministic homes, both pinned explicitly**: `dshHome` from the
     boot-provided `dshHomePath`, `claudeHome` = `os.homedir()/.claude`
     literal — env overrides are not consulted (closes the launch-`.env`
     `CLAUDE_CONFIG_DIR` vector). Both are passed explicitly so the
     legacy claudeHome-as-dsh-home fallback (`discovery.ts:107-109`) can
     never fire;
   - **installation records are scope-filtered at the record level** before
     `lastUpdated` selection (`discovery.ts:271-293`): only records with
     `scope` absent or user-scope are eligible — filtering must NOT be
     implemented by emptying a home's list (an empty dsh-home list is a
     deliberate tombstone that shadows the claude list,
     `discovery.ts:198-209`);
   - **relative `installPath` records are skipped with a warn**
     (`discovery.ts:302-311` resolves them against the real process dir);
   - the documented dual-home precedence is preserved for eligible records.

### Mounting plane: host, not a web CC preset

| Seam | Provider in the web lane | Level |
| --- | --- | --- |
| `skills` | base `skill` row (`base/cordis.patch.yml:328`) | host |
| `commands` | base `commands` row (`base:342`); web UI lists/execute over `remote.commands` | host |
| `subagents` | base `subagents` row (`base:384`) + cc-web `subagent` config | host |
| `settings` | cc-web `settings-cc` cascade (`cc-web/cordis.patch.yml:6-10`) | host |
| `hooks` | the `hooks-claude-code` bridge row (new) | host |
| `mcp`, `rules` | mcp: off on web (§ Non-goals); rules: self-provided by the glue | host |

`ccPlugins` is root-realm and register-if-absent (`ccPlugins.ts:130-142`);
host mounting is the sanctioned shape. The web CC preset alternative remains
rejected (all seats, rounds 1–3).

### New rows (via the generator, not hand-edits)

`scripts/generate-web-patch.mjs` gains a third source — a hand-written,
reviewed `packages/bundle/cc-web/web-additions.cordis.yml` — appended to
the filtered union **before the duplicate-ID scan**, with the same entry-YAML
round-trip and shape checks. Rows, in one `- insert:` list:

1. `hooks-claude-code` — `name: '@dsh-cc/hooks-claude-code'`, **no config**.
   Provides the `hooks` seam unconditionally
   (`hooks-claude-code/src/index.ts:251`). Its `inject = ['shell']` resolves
   against the base `bash-sandbox` executor row (`base:268`), which the web
   lane keeps (cc-web disables the `tool-bash` consumer, not the executor).
2. `cc-shell-glue` — `name: '@dsh-cc/bundle-shell'`, with:
   - `inject: [hooks, skills, commands, subagents, settings, systemPrompt]`
     — deterministic ordering (round-2 codex delayed-bridge probe confirmed
     the mechanism). **`tools` is deliberately NOT in the list** (round-2
     grok): the glue's mount does not read `ctx.tools`; a pending `tools`
     fiber would hold the glue PENDING with no error. `mcp`/`rules` stay off
     (self-provided — circular). Every listed name has a live host provider
     on the web lane (round-2 critic verified each).
   - `config`:
     - `discoveryScope: user` (§ Trust boundary);
     - `foreignRules: false`;
     - `pluginMcp: false` — skips MCP mounting entirely (§ Non-goals);
     - `pluginManager: false` — skips constructing
       `CcPluginManagerService` (round-2 grok: it binds `process.cwd()` and
       has no web consumer);
     - `reservedCommandNames: [model, file]` (§ Command-name collisions).

Both ids are fresh across the base/web-app/cc-shell/cc-permissions patches
(grep-verified on three seats). All `!!js`-bearing config from earlier
revisions is gone (the MCP rows were dropped), so the additions file carries
no expressions.

### Realm invariant

Sibling visibility of the bridge's entry-local `ctx.provide('hooks')` is
root-default isolate visibility (harness `vendor/cordis/src/reflect.ts:333-339`).
Invariant: **no ancestor of these rows may isolate `hooks`, `mcp`, or
`rules`**. The probe asserts isolate-symbol identity for **all three names**
(round-3 codex: `hooks`-only is half the invariant), not merely that
`ctx.get(...)` returns a value.

### Command-name collisions

The web client throws when a browser-side contribution name collides with a
host command (harness `ui-commands` `candidates()`, `service.ts:226-249`).
`reservedCommandNames` is threaded explicitly through glue `Config` →
`CcPluginsServiceOptions` → `mountCcPlugin` → a new `reservedNames` option on
`MountCommandsOptions`, skipping before `register()` with
`tally.addSkipped(...)` (round-2 grok/critic: the plumbing does not exist
today; a seams wrapper would mis-tally). The web row sets the harness
client's current contributions (`model`, `file`); the compose test re-derives
the list from the pinned harness checkout.

### Component fixes in shared code (benefit both lanes)

1. **`SettingsCascade.set` — volatile overlay, final spec** (round-1 P0;
   sharpened by every seat through round 3). The loader's `SettingsSeam`
   calls `set(manifest.name, allowed)` with the bare manifest name
   (`cc-plugin-loader/src/settings.ts:56`); the cascade implements it:
   - **keying inside `set`**: namespace `plugin-<sanitized>` — manifest name
     lowercased, every non-`[a-z0-9]` run collapsed to `-`, matching
     `^[a-z][a-z0-9-]*$` (`settings/src/namespace.ts:13,37-39`); if the
     derived name collides with an existing registered or real namespace,
     append `-2`, `-3`, … until free;
   - **storage**: a `Map` outside the durable `document` and its `shadow`
     (grok round-2 F1: merging into the published document is what makes
     `persist`'s shadow-diff write plugin settings into the user file);
   - **read visibility**: merged into `describe()` and `get()` — frozen
     snapshots, detached values, descriptor redaction preserved
     (`provider.ts:191,260-302`). **Excluded from `trustedSection()`**
     (round-3 codex: trusted data is user/flag/policy layers by definition,
     `trusted-section.ts:1-26`; plugin overlays carry no verified
     provenance — including them would change the TUI trusted-reader
     contract);
   - **reload survival**: the overlay map is reapplied after **every**
     `publish()` — a watcher reload (`publish(await this.load())`,
     `cascade/index.ts:223`) must not drop live overlays;
   - **read-only**: durable writes (`update`/`replace`/`editUserSection`)
     targeting a live overlay namespace are rejected; the registration is a
     passthrough schema that admits reads only;
   - **disposal**: one identity-checked disposer releases BOTH the overlay
     entry and the passthrough registration, joined onto the cascade's
     `operations` queue (`cascade/index.ts:211-216`) — round-3 codex: a
     disposer that releases only the map entry leaks the registration, and
     a same-fiber rescan would then allocate `plugin-x-2`, `-3`, …
     (namespace drift);
   - the loader is unchanged.
2. **Command description/hint normalization** — trim; nonempty fallback
   description (`Plugin command from <manifest.name>`); same normalization
   for whitespace-only hints; commands whose body contains `$ARGUMENTS` but
   declare no hint get `input: { hint: 'arguments' }` (round-3 codex
   confirmed the hint passes the harness validator) so the web claim path
   can dispatch them.
3. **Rescan serialization** — serialize `rescan()`'s clear-and-rebuild
   behind an in-flight promise chain (`ccPlugins.ts:212-229`). The
   owner-guard throw from round 2 is dropped (the shipped cc-tui dual-preset
   composition intentionally mounts two glue instances,
   `mcpSingleton.ts:4-14`); the register-if-absent/overwrite publication
   semantics stay as shipped, with the multiple-owner limitation documented,
   not "fixed".

### Package dependencies

`packages/bundle/cc-web/package.json` adds (all `workspace:^`):
`@dsh-cc/hooks-claude-code`, `@dsh-cc/bundle-shell`.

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
   the output byte-for-byte (there is no `--check` flag — the test is the
   check). Update the pinned entry count; derive the expected expression
   set from all sources (the additions file carries no expressions). The
   two test suites construct harness URLs independently of `loadInclude` —
   unify them on one verified harness root (the branch pin), and drive
   generation through the pinned rc.4 dialect (`loadInclude` accepts an
   `includePath`).
2. **Focused**: `pnpm typecheck` + `pnpm run build`; `CI=true vitest run
   packages/bundle/cc-web packages/compat/cc-plugin-loader
   packages/settings/settings packages/bundle/cc-shell`.
3. **Live boot probe** (decisive): in-process `runProfile` boot of the web
   composition with **isolated `HOME`, `CLAUDE_CONFIG_DIR`, `DSH_HOME`, and
   cwd fixtures**, one fixture plugin declaring **all five components**
   (skill + bare command with description + hint-bearing `$ARGUMENTS`
   command **with no declared hint** + hooks + `settings.agent` + subagent),
   asserting:
   - `ccPlugins.list()` contains the fixture; no `did not activate` /
     `skipping profile bundle` / `disabling profile plugin row` signature;
   - the skill appears in the session skill catalog;
   - the bare command registers and executes through `remote.commands`
     (detached path); the no-hint `$ARGUMENTS` command executes through the
     **claim path with the fallback hint delivering substituted text**
     (round-3 codex: the fixture must exercise the fallback, not a declared
     hint);
   - the hook's side effect fires **exactly once**;
   - the settings overlay is readable through `describe()` and `get()` with
     the exact `agent` value; **actor-contract settings are unaffected**
     (round-3 codex: the fixture's overlay has no route to
     `actor-contract.models` — asserting otherwise was a false-positive
     gate);
   - the subagent provider resolves;
   - isolate-symbol identity for `hooks`, `mcp`, and `rules`.
4. **Two-workspace negative test**: project A with a root `hooks.json`, a
   project-local `enabledPlugins`, a **newer project-scope installation**
   record of a user-enabled plugin, and a launch-directory `.env` setting
   `CLAUDE_CONFIG_DIR`; a session bound to project B shows no A hooks, no
   A-only plugins, **no project-scope installation, and the older eligible
   user installation still mounts** (round-3 codex: an empty discovery
   result must not satisfy the negative assertions), and discovery roots
   are unaffected by the `.env`.
5. **Collision test**: a plugin shipping `commands/model.md` is
   tally-skipped; menu candidate generation does not throw.
6. **Ordering determinism**: structural via inject; boot probe asserts the
   fixture's hooks component loaded (not skipped) across ≥10 boots.
7. **Shared-code regression**: TUI dual-preset composition (cc + vwa, two
   glue instances) still boots and mounts; glue-row config-change reload
   test asserting one surviving hook, one current registry, no stale
   commands or descriptors; settings overlay tests — user-file bytes
   unchanged across mount / attempted durable write / watcher reload /
   disposal, overlay survives reload, same-fiber rescan keeps the namespace
   stable, stale disposer is a no-op, and a pre-registered
   `plugin-permissions` namespace forces suffix allocation with value
   preservation (round-3 codex: the bare `permissions` name never
   collides — the test must pre-register the derived name).
8. **Dual-home precedence test**: distinct dsh and claude homes with
   independently enabled fixtures, asserting both legs mount and the
   documented precedence holds (round-3 codex).
9. **Real-profile probe**: `dsh web --no-open --port 0` against the updated
   composition; `dsh-cc-mode` appears in the session skill set.
10. **Repo gates on the PR**: static set (incl. `check:readme` trio updates,
    lockfile guard), presubmit five checks green on GitHub.

## Rollout

Single PR to `next`. No settings migration, no version bump. Rollback =
revert; the rows are additive and self-contained.
