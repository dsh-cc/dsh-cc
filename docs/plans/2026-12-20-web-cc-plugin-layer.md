# The CC plugin layer on the web lane

- **Date**: 2026-12-20
- **Status**: Rev 3 — folded from review rounds 1–2 (round 2: codex NO-GO 3×P0+4×P1, critic GO-WITH-CONDITIONS 2×P1+3×P2); round-3 re-review pending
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
   behavior change in the shipped dual-preset shape.
3. The generated-patch discipline is preserved: the web patch stays a
   generated artifact with shape checks.

## Non-goals (v1 scope cuts)

- **`/plugin` management on web** — deferred (input descriptors missing,
  `CcPluginManagerService` project writes bind to `process.cwd()`).
- **Project-scoped or per-workspace discovery on web** — out of scope (§ Trust
  boundary).
- **Full environment-provenance filtering for MCP interpolation** —
  follow-up; needs the harness to expose the launch-environment snapshot to
  plugins. § Trust boundary documents the v1 trust argument.
- **Browser skill-catalog invalidation on rescan** — moot while no web
  surface can trigger a rescan (verified: the only production `rescan()`
  callers are in the deferred `command-plugin`).

## Design

### Trust boundary: user scope only, deterministic roots

A web server hosts sessions across many workspaces; process-level state must
not let the server's launch directory govern any session. The launch
directory can contribute three things: files under it, the discovery cwd,
and a launch-directory `.env` whose variables land in `process.env` before
profile boot (harness `apps/cli/src/bin.ts:35-40`,
`boot/app-boot/src/index.ts:138-163`). Each surface is closed or scoped:

1. **Hooks config**: the bridge row sets **no `configPath`** — the default is
   `$DSH_HOME/hooks.json` via `dshHomePath`
   (`hooks-claude-code/src/index.ts:149`). A relative `configPath` would
   resolve against the server launch cwd (the TUI row's `hooks.json` is
   correct there because the launch cwd IS the workspace; on web it is not).
   Hook *execution* already runs in the session's cwd
   (`run-point.ts:81-112`).
2. **`.mcp.json` documents**: the web row pins the user-level file only
   (§ New rows) — never `process.cwd()/.mcp.json`
   (`mcp-config/src/paths.ts:47-58`). Plugin-declared inline `mcpServers`
   still mount (they ride user-installed plugins).
3. **Foreign rules**: `foreignRules: false` — skips `mountForeignRulesSection`
   (cwd-memoized prompt section, `foreign-rules.ts:187-208`).
4. **Discovery — explicit user-only mode, not a scratch cwd.** A scratch cwd
   is unsound: `resolveLocalSettingsDir` hoists to the containing repo's git
   toplevel (`settings/src/cascade/local-root.ts:121-166`), so a scratch dir
   under the launch cwd re-reads that repo's `settings.local.json`, and a
   `mkdtemp` location was anyway unspecified. Instead the discovery gains an
   explicit `scope: 'user'` option (round-2, both seats):
   - the enabled-keys merge reads **only the user legs** — no
     `{cwd}/.claude/settings.json`, no `resolveLocalSettingsDir`, no git
     probing (`cc-plugin-loader/src/discovery.ts:231-241` is the code that
     must not run);
   - **deterministic homes**: the dsh home comes from the boot-provided
     `dshHomePath`; the claude home is pinned to `os.homedir()/.claude`
     literal — env overrides (`CLAUDE_CONFIG_DIR`) are deliberately NOT
     consulted, which also closes the launch-`.env` redirection vector for
     discovery (a user who sets `CLAUDE_CONFIG_DIR` in their shell keeps the
     dsh-home leg; the claude leg is documented as web-unavailable);
   - **installation records are scope-filtered before selection**
     (`discovery.ts:271-293` selects by `lastUpdated` regardless of scope —
     round-2 codex P0): only records with `scope` absent or user-scope are
     eligible; a project-scope record never mounts on web even when newer;
   - **relative `installPath` values are skipped with a warn**
     (`discovery.ts:302-311` resolves them against the real process dir);
   - the documented dual-home precedence is preserved for eligible records.
5. **MCP env interpolation** (residual, documented): `.mcp.json` expansion and
   plugin MCP env read ambient `process.env`, which a launch `.env` can
   shape. The launch `.env` sits in the **server operator's** launch
   directory — the operator can already set any variable by launching with
   one; this is TUI-equivalent operator trust, not session-user reach. The
   v1 negative probe asserts the *discovery* roots are `.env`-redirect-proof;
   full snapshot-based provenance is the follow-up.

### Mounting plane: host, not a web CC preset

Every seam the glue probes exists at host level in the web lane, so the
plugin layer mounts on the host plane (the cc-web patch), not inside a
per-session preset:

| Seam | Provider in the web lane | Level |
| --- | --- | --- |
| `skills` | base `skill` row (`base/cordis.patch.yml:328`) | host |
| `commands` | base `commands` row (`base:342`); web UI lists/execute over `remote.commands` | host |
| `subagents` | base `subagents` row (`base:384`) + cc-web `subagent` config | host |
| `settings` | cc-web `settings-cc` cascade (`cc-web/cordis.patch.yml:6-10`) | host |
| `hooks` | the `hooks-claude-code` bridge row (new) | host |
| `mcp`, `rules` | self-provided by the glue when absent (`cc-shell/src/index.ts:122-147`) | host |

`ccPlugins` is deliberately root-realm and register-if-absent
(`ccPlugins.ts:130-142`); host mounting is the sanctioned shape. The rejected
alternative — a web CC preset duplicating `web-app/presets/standard.patch.yml`
plus the `cc-services` group — duplicates the upstream preset surface with
no sharing mechanism and changes per-session composition for every user;
both seats judged the rejection sound in round 1.

### New rows (via the generator, not hand-edits)

`scripts/generate-web-patch.mjs` gains a third source: a hand-written,
reviewed file `packages/bundle/cc-web/web-additions.cordis.yml`, appended to
the filtered union **before the duplicate-ID scan** (the scan runs over the
composed rows, so additions participate — round-2 verification), with the
same entry-YAML round-trip and shape checks. Rows, in one `- insert:` list:

1. `hooks-claude-code` — `name: '@dsh-cc/hooks-claude-code'`, **no config**.
   Provides the `hooks` seam unconditionally
   (`hooks-claude-code/src/index.ts:251`). Its `inject = ['shell']` resolves
   against the base `bash-sandbox` executor row (`base:268`), which the web
   lane keeps (cc-web disables the `tool-bash` consumer, not the executor) —
   verified on both seats in round 2.
2. `cc-shell-glue` — `name: '@dsh-cc/bundle-shell'`, with:
   - `inject: [hooks, skills, commands, subagents, settings, systemPrompt, tools]`
     — **deterministic ordering** (round-2 codex confirmed by a
     delayed-bridge probe: the glue stayed pending until the bridge's
     `hooks` provide went ACTIVE). Entry-level `inject` is a supported
     loader option (`vendor/loader/src/index.ts:149-155`); `mcp`/`rules` are
     deliberately NOT injected (the glue self-provides them — circular).
     Every injected name has a live host provider on the web lane
     (round-2 critic verified each).
   - `config`:
     - `discoveryScope: user` — the § Trust boundary discovery mode.
     - `foreignRules: false`.
     - `mcpConfigFiles` as a **sequence of tagged scalars** (round-2 codex
       P1: `!!js` is a scalar tag in the pinned dialect — a tagged sequence
       fails `parseEntryYaml` with `Unresolved tag`; codex verified the
       corrected form parses and validates):
       ```yaml
       mcpConfigFiles:
         - !!js dshHomePath('.mcp.json')
       ```
     - `reservedCommandNames: [model, file]` (§ Command-name collisions).

Both ids are fresh across the base/web-app/cc-shell/cc-permissions patches
(grep-verified on both seats). The corrected two-row composition yields 243
entries, zero warnings (round-2 codex in-memory composition check).

### Realm invariant

Sibling visibility of the bridge's entry-local `ctx.provide('hooks')` to the
glue is root-default isolate visibility: a provide of a name not isolated by
any ancestor uses the root-default isolate symbol and is tree-visible
(harness `vendor/cordis/src/reflect.ts:333-339`). Invariant: **no ancestor of
these rows may isolate `hooks`, `mcp`, or `rules`**. Round-2 codex caveat:
sibling resolution alone cannot prove the absence of a shared ancestor
isolate, so the probe asserts **isolate-symbol identity** — the isolate
symbol the glue's fiber resolves for `hooks` equals the root-default symbol
(not merely that `ctx.get('hooks')` returns a value).

### Command-name collisions

The web client throws when a browser-side contribution name collides with a
host command (harness `ui-commands` `candidates()`, `service.ts:226-249`) —
a plugin shipping `commands/model.md` would break the whole slash menu. The
glue gains `reservedCommandNames?: string[]`; the skip is implemented as an
**explicit `reservedNames` option on `MountCommandsOptions` /
`MountCcPluginOptions`** that skips before registration with
`tally.addSkipped(...)` (round-2 critic: a seams-override wrapper would tally
skipped commands as *loaded* — wrong observability). The web row sets the
harness client's current contributions: `model`, `file`; the compose test
re-derives the list from the pinned harness checkout and fails if the
patch's list is stale.

### Component fixes in shared code (benefit both lanes)

1. **`SettingsCascade.set` (round-1 P0; round-2 both seats sharpened the
   spec)** — the plugin loader's `SettingsSeam` requires
   `set(name, value): () => void` and calls it with the **bare manifest
   name** (`cc-plugin-loader/src/settings.ts:56`), but the cascade exposes
   only `settled/editUserSection/getEnv/trustedSection` — so any plugin
   declaring `settings.agent` throws at mount and the loader drops the whole
   plugin (`cc-plugin-loader/src/index.ts:188-195` rethrows;
   `ccPlugins.ts:157-178` omits). Latent on the TUI lane today (loader tests
   use synthetic `set` implementations). Fix, pinned exactly:
   - the cascade (not the loader) applies the keying: `set(name, value)`
     derives a namespace `plugin-<sanitized>` where `<sanitized>` is the
     manifest name lowercased with every non-`[a-z0-9]` run collapsed to `-`,
     matching the namespace grammar `^[a-z][a-z0-9-]*$`
     (`settings/src/namespace.ts:13,37-39` — the round-2 `plugin:<name>`
     spelling was invalid);
   - if the derived name would collide with an **existing registered or
     real** namespace (e.g. a plugin named `permissions`), append `-2`,
     `-3`, … until free — a plugin can never shadow a real namespace;
   - `set` registers a passthrough schema for the namespace and stores the
     value in a **volatile overlay map** (separate store, never merged into
     the durable document or its shadow/freeze invariants —
     `cascade/index.ts:112-135,338-395`);
   - the overlay is composed into **every read path consistently**:
     `describe()`, `get()`, and `trustedSection()` — an overlay namespace
     invisible to `describe`/`trustedSection` (round-2 critic's core
     finding) would make plugin settings silently inert while probes stay
     green;
   - the disposer removes the overlay entry by identity (a stale disposer
     from a pre-reload mount is a no-op);
   - the loader is unchanged.
2. **Command description/hint normalization** — the loader defaults a
   missing description to `''` (`cc-plugin-loader/src/commands.ts:140-141`),
   which the harness registry rejects; the failing **command** (not the
   whole plugin — round-2 correction: `commands.ts:156-158` catches per
   command) is skipped. Fix: trim; fall back to a nonempty constant
   (`Plugin command from <manifest.name>`); same normalization for
   whitespace-only hints; and commands whose body contains `$ARGUMENTS` but
   declare no hint get a fallback `input: { hint: 'arguments' }` so the web
   claim path can dispatch them (round-2 codex: the browser declines an
   argument-bearing command without an input descriptor).
3. **Rescan serialization (round-1 P1-6, narrowed in round 2)** — serialize
   `rescan()`'s clear-and-rebuild behind an in-flight promise chain
   (`ccPlugins.ts:212-229`). The round-2 draft's constructor **throw on a
   live second owner is DROPPED**: the shipped cc-tui composition declares
   two presets (`cc` and `vwa`) that both include
   `agent.shared.cordis.yml`, so two glue instances sharing one root are the
   **intended shipped shape** (`mcpSingleton.ts:4-14` documents the
   multi-mount architecture; `bundle/cc-tui/cordis.patch.yml:40-64`;
   round-2 codex P0-3). The register-if-absent/overwrite publication
   semantics stay as shipped; a cleared slot (`root.set(..., undefined)`)
   remains reclaimable per `reflect.ts:301-311`.

### Package dependencies

`packages/bundle/cc-web/package.json` adds (all `workspace:^`):
`@dsh-cc/hooks-claude-code`, `@dsh-cc/bundle-shell`.

## Failure modes

- **Boot cost**: the glue mounts every installed ∩ enabled user plugin at
  boot (TUI already pays this); the web boot smoke budget must absorb it.
- **A broken plugin**: per-plugin, per-component best-effort tallies —
  degrades, never fails the boot.
- **Upstream drift**: the additions file is dsh-cc-owned; the generator's
  existing shape checks keep the union honest.
- **Reserved-name list staleness**: caught by the compose test re-deriving
  the list from the pinned harness.

## Verification plan

1. **Generator**: regenerate the committed artifact; the equality test pins
   the output byte-for-byte (there is no `--check` flag — the test is the
   check). Update the pinned entry count (243) and derive the expected
   expression set from **all three sources** (round-2: the current test
   derives from two; the MCP expression changes the emitted set). The two
   test suites construct harness URLs independently of `loadInclude` —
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
   command + hooks + `settings.agent` + subagent), asserting:
   - `ccPlugins.list()` contains the fixture; no `did not activate` /
     `skipping profile bundle` / `disabling profile plugin row` signature;
   - the skill appears in the session skill catalog;
   - the bare command registers and executes through `remote.commands`
     (detached path); the hint-bearing command executes through the
     **claim path** (round-2 critic N5);
   - the hook's side effect fires **exactly once**;
   - the settings overlay is registered, **readable through `describe()`,
     `get()` and `trustedSection()`**, and the actor-contract consumer sees
     it;
   - the subagent provider resolves;
   - isolate-symbol identity for `hooks` (§ Realm invariant).
4. **Two-workspace negative test**: project A with a root `hooks.json`, a
   project-local `enabledPlugins`, a newer **project-scope installation**
   record of a user-enabled plugin, and a launch-directory `.env` setting
   `CLAUDE_CONFIG_DIR`; a session bound to project B must show no A hooks,
   no A-only plugins, no project-scope installation, and discovery roots
   unaffected by the `.env` (deterministic roots).
5. **Collision test**: a plugin shipping `commands/model.md` is
   tally-skipped (skipped, not loaded); menu candidate generation does not
   throw.
6. **Ordering determinism**: structural via inject; boot probe asserts the
   fixture's hooks component loaded (not skipped) across ≥10 boots (round-2
   codex delayed-bridge probe already confirmed the mechanism).
7. **Shared-code regression**: TUI dual-preset composition (cc + vwa, two
   glue instances) still boots and mounts (round-2 codex P0-3's regression
   gate); glue-row config-change reload test (round-2 critic N4); settings
   overlay reload + stale-disposer + shadow-attempt tests (a plugin named
   `permissions` must not shadow the real namespace).
8. **Real-profile probe**: `dsh web --no-open --port 0` against the updated
   composition; `dsh-cc-mode` appears in the session skill set.
9. **Repo gates on the PR**: static set (incl. `check:readme` trio updates,
   lockfile guard), presubmit five checks green on GitHub.

## Rollout

Single PR to `next`. No settings migration, no version bump. Rollback =
revert; the rows are additive and self-contained.
