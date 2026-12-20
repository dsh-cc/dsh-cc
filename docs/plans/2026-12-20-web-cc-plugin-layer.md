# The CC plugin layer on the web lane

- **Date**: 2026-12-20
- **Status**: Rev 2 — folded from three-seat review round 1 (codex NO-GO: 2×P0, 7×P1; critic GO-WITH-CONDITIONS: 3×P1, 2×P2); re-review pending
- **Branch line**: `next` (harness pin `0.3.0-rc.4`)
- **Deliverable**: one PR; no version bump (rides the next release)

## Why

A web profile that mounts `@dsh-cc/bundle-web` gets none of the Claude Code
plugin layer. The operating-mode skill (`dsh-cc-mode`), plugin-provided slash
commands, subagent providers, hooks and settings namespaces are all invisible
in web sessions, while the same `enabledPlugins` entries work in the TUI lane.
The root cause is compositional: CC plugin discovery is owned by the
`ccPlugins` service produced by the `cc-shell-glue` plugin
(`packages/bundle/cc-shell/src/ccPlugins.ts:115`), mounted by the CC preset
only (`packages/preset/cc/agent.shared.cordis.yml:509-510`), and the web
lane's generated patch carries no such row.

## Goals

1. Web sessions see the CC plugin layer at **user scope**: plugin skills
   (including `dsh-cc-mode`), plugin commands (bare-name, host command
   registry the web UI lists and executes), subagent providers, plugin hooks,
   and plugin settings namespaces.
2. The TUI lane is untouched — no new rows in any TUI composition.
3. The generated-patch discipline is preserved: the web patch stays a
   generated artifact with shape checks.

## Non-goals (v1 scope cuts from review round 1)

- **`/plugin` management on web** — deferred. `command-plugin` registers
  `/plugin` without an input descriptor (argument-bearing commands cannot be
  claimed by the web composer, `packages/interaction/command-plugin/src/index.ts:65-75`
  vs harness `ui-commands` claim rules), and `CcPluginManagerService` binds
  project-scoped writes to `process.cwd()`
  (`packages/bundle/cc-shell/src/ccPluginManager.ts:39-45`) — wrong
  directory on a multi-workspace web server. Follow-up: input descriptors +
  a workspace-aware manager.
- **Project-scoped discovery on web** — deferred (see § Trust boundary).
- **Browser skill-catalog invalidation on rescan** — moot while no web
  surface can trigger a rescan; revisited with `/plugin`.

## Design

### Trust boundary: user scope only

A web server hosts sessions across many workspaces; process-level state must
not let the server's launch directory govern any session. Four cwd-scoped
surfaces are therefore pinned to user scope on the web row:

1. **Hooks config**: the bridge row sets **no `configPath`**. The default is
   `$DSH_HOME/hooks.json` via `dshHomePath`
   (`packages/hooks/hooks-claude-code/src/index.ts:149`); a relative
   `configPath` would resolve against the server launch cwd and apply one
   repo's `hooks.json` to every session (the TUI row's
   `configPath: hooks.json` is correct there because the launch cwd IS the
   workspace — on web it is not). Hook *execution* already runs in the
   session's cwd (`run-point.ts:81-112` uses `agent.session.header.cwd`).
2. **Plugin discovery**: the glue gains a config knob `discoveryCwd` —
   `null` means user scope only, implemented by running discovery with a
   neutral empty scratch dir so the project/local `enabledPlugins` legs find
   nothing (discovery options at
   `packages/compat/cc-plugin-loader/src/discovery.ts:35-109`; the enabled
   set still merges the claude-user and dsh-user legs). The web row sets
   `discoveryCwd: null`.
3. **`.mcp.json` documents**: the web row sets
   `mcpConfigFiles: !!js [dshHomePath('.mcp.json')]` — the user-level file
   only, never `process.cwd()/.mcp.json`
   (`packages/mcp/mcp-config/src/paths.ts:47-58`). Plugin-declared inline
   `mcpServers` still mount (they ride user-installed plugins).
4. **Foreign rules**: the glue gains `foreignRules: boolean` (default
   `true`); the web row sets `false`, skipping `mountForeignRulesSection`
   (cwd-memoized prompt section, `foreign-rules.ts:187-208`).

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
no sharing mechanism and changes per-session composition for every user; both
review seats independently judged the rejection sound.

### New rows (via the generator, not hand-edits)

`scripts/generate-web-patch.mjs` gains a third source: a hand-written,
reviewed file `packages/bundle/cc-web/web-additions.cordis.yml`, appended to
the filtered union (after the shell source) with the same entry-YAML
round-trip and shape checks (the existing duplicate-id union check and
exclusion matching operate on the two named sources and are untouched by an
appended third — review-verified). Rows, in one `- insert:` list:

1. `hooks-claude-code` — `name: '@dsh-cc/hooks-claude-code'`, **no config**.
   Provides the `hooks` seam unconditionally
   (`hooks-claude-code/src/index.ts:251`). Its `inject = ['shell']` resolves
   against the base `bash-sandbox` executor row (`base:268`), which the web
   lane keeps (cc-web disables the `tool-bash` consumer, not the executor) —
   review-verified on both seats.
2. `cc-shell-glue` — `name: '@dsh-cc/bundle-shell'`, with:
   - `inject: [hooks, skills, commands, subagents, settings, systemPrompt, tools]`
     — **deterministic ordering**. Loader entries inside one insert list
     initialize concurrently (`EntryGroup.update` → `Promise.all`,
     harness `vendor/loader/src/config/group.ts:93-102`); row order alone is
     a race won only by import latency. Entry-level `inject` is a supported
     loader option (harness `vendor/loader/src/index.ts:149-155`) and cordis
     enforces the dependency (`fiber._checkImpl`). `mcp` and `rules` are
     deliberately NOT injected: the glue self-provides them (circular).
   - `config: { discoveryCwd: null, foreignRules: false,
     mcpConfigFiles: !!js [dshHomePath('.mcp.json')],
     reservedCommandNames: [model, file] }` (see § Trust boundary;
     `reservedCommandNames` in § Command-name collisions).

Both ids are fresh across the base/web-app/cc-shell/cc-permissions patches
(grep-verified on both seats).

### Realm invariant (review round 1, critic finding 4)

Sibling visibility of the bridge's entry-local `ctx.provide('hooks')` to the
glue is NOT "same realm" — it is root-default isolate visibility: a provide
of a name not isolated by any ancestor uses the root-default isolate symbol
and is tree-visible (harness `vendor/cordis/src/reflect.ts:333-339`). The
invariant to protect: **no ancestor of these rows may isolate `hooks`,
`mcp`, or `rules`** — precisely the shape the TUI's `cc-services` realm uses.
Pinned by the live-boot probe asserting the glue fiber resolves
`ctx.get('hooks')` and plugin hooks load (not skipped).

### Command-name collisions (review round 1, codex finding 5)

The web client throws when a browser-side contribution name collides with a
host command (harness `ui-commands` `candidates()`,
`packages/client/ui-commands/src/client/service.ts:226-249`) — a plugin
shipping `commands/model.md` would break the whole slash menu. The glue
gains `reservedCommandNames?: string[]` (default absent); plugin commands
whose bare name is in the list are skipped with an explicit tally note. The
web row sets the harness client's current contributions: `model`, `file`
(browsers also contribute popup-backed names — the compose test re-derives
the list from the pinned harness checkout and fails if the patch's list is
stale).

### Component fixes in shared code (benefit both lanes)

1. **`SettingsCascade.set` (P0)** — the plugin loader's `SettingsSeam`
   requires `set(name, value): () => void`
   (`packages/compat/cc-plugin-loader/src/settings.ts:16-26`), but the
   cascade exposes only `settled/editUserSection/getEnv/trustedSection`
   (`packages/settings/settings/src/cascade/index.ts`) — so ANY plugin
   declaring `settings.agent` throws at mount and the loader drops the whole
   plugin (`cc-plugin-loader/src/index.ts:188-195` rethrows;
   `ccPlugins.ts:157-178` catches and omits). This is a latent bug on the
   TUI lane today (loader tests use synthetic `set` implementations, masking
   it). Fix: implement `set` on the cascade as a **volatile in-memory
   overlay** — plugin-scoped namespaces layered above user sections in the
   composed read path (`describe` / `trustedSection`), disposer removes the
   section; kebab-case namespace names (`plugin:<name>` collision-safe);
   never persisted to user files.
2. **Command description fallback** — the loader defaults a missing command
   description to `''`
   (`cc-plugin-loader/src/commands.ts:140-141`), which the harness command
   registry rejects (`commands/src/index.ts:179-188` in harness) → plugin
   dropped. Fix: fall back to a nonempty constant
   (`Plugin command from <manifest.name>`).
3. **Rescan serialization + single-owner guard (P1)** — `rescan()` clears and
   rebuilds its tables with no lock (`ccPlugins.ts:212-229`); overlapping
   rescans overwrite tracked disposers and can double-register hooks. Fix:
   serialize mount cycles behind an in-flight promise chain. The
   constructor's else-branch overwrites a different existing root registry
   (`ccPlugins.ts:130-142`) — change to a loud failure (throw): one live
   owner per root; sequential reloads still work (the unload effect clears
   the slot first).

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

1. **Generator**: regenerate the committed artifact; the equality test in
   `packages/bundle/cc-web/tests/generate-web-patch.spec.ts` pins the output
   byte-for-byte (there is no `--check` flag — direct invocation writes;
   the test is the check). Update the pinned entry count (two new rows) and
   the two-source assertion to three sources. The generator resolves its
   entry-YAML dialect via `ROOT/../deepseek-harness` — in a worktree that
   resolves to the shared checkout, which may sit on a different line than
   the branch pin; the implementation must drive generation through the
   pinned rc.4 dialect (the exported `loadInclude` accepts an
   `includePath`) and assert the two dialects produce identical output, or
   fail loudly.
2. **Focused**: `pnpm typecheck` + `pnpm run build`; `CI=true vitest run
   packages/bundle/cc-web packages/compat/cc-plugin-loader
   packages/settings/settings packages/bundle/cc-shell`.
3. **Live boot probe** (decisive): in-process `runProfile` boot of the web
   composition with **isolated `HOME`, `CLAUDE_CONFIG_DIR`, `DSH_HOME`, and
   cwd fixtures**, one fixture plugin declaring **all five components**
   (skill + command with description + hooks + `settings.agent` +
   subagent), asserting:
   - `ccPlugins.list()` contains the fixture; no `did not activate` /
     `skipping profile bundle` / `disabling profile plugin row` signature;
   - the skill appears in the session skill catalog;
   - the command is registered **and executable** through the
     `remote.commands` path (not just listed);
   - the hook's side effect fires **exactly once**;
   - the settings section is registered and readable through the cascade;
   - the subagent provider resolves.
4. **Two-workspace negative test**: project A with a root `hooks.json` and
   project-local `enabledPlugins`; a session bound to project B must show
   no A hooks and no A-only plugins (the cross-workspace release gate).
5. **Collision test**: a plugin shipping `commands/model.md` is
   tally-skipped; menu candidate generation does not throw.
6. **Ordering determinism**: the inject list makes the dependency
   structural; the boot probe additionally asserts the fixture's hooks
   component is loaded (not skipped) across repeated boots (≥10).
7. **Real-profile probe**: `dsh web --no-open --port 0` against the updated
   composition; `dsh-cc-mode` appears in the session skill set.
8. **Repo gates on the PR**: static set (incl. `check:readme` trio updates,
   lockfile guard), presubmit five checks green on GitHub.

## Rollout

Single PR to `next`. No settings migration, no version bump. Rollback =
revert; the rows are additive and self-contained.
