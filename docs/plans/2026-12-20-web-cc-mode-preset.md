# The complete CC mode preset on the web lane

- **Status**: Rev 2 — folded from review round 1 (codex NO-GO 4×P0+1×P1+2×P2; critic GO-WITH-CHANGES 4×P1+4×P2 — all folded; grok seat absent this round: bridge balance exhausted, to be retried); round-2 re-review pending
- **Supersedes**: none; **builds on** the shipped CC plugin layer
  (PR #502, `docs/plans/2026-12-20-web-cc-plugin-layer.md`) and keeps its
  settings-overlay, loader and probe machinery.
- **Base**: `next` at `062d9f3f` (v0.9.8-rc.3 + #502).

## Why

The web profile's mode selector offers `chat`, `minimal`, `ptc` and
`standard` — the harness `agent-preset` declarations shipped by
`dsh-web-app`. The TUI's `CC mode` (`id: cc`, `order: 5`,
`packages/bundle/cc-tui/cordis.patch.yml:35-62`, body
`node_modules/@dsh-cc/preset-cc/agent.cordis.yml`) has no web counterpart:
`@dsh-cc/bundle-web` neither declares the preset row nor depends on
`@dsh-cc/preset-cc`. A web user who wants the CC working discipline —
plugin directories, plugin hooks, slash commands, persistent memory — has
no way to select it.

PR #502 shipped the plugin layer at the **bundle** level with five
component classes force-disabled (each with a recorded pre-existing
defect). This document delivers the actual mode: a complete `cc` preset
on web with those defects **fixed**, and the plugin layer relocated to
live inside the mode, matching the TUI's architecture (there,
`cc-shell-glue` is a row of the preset's `cc-services` group,
`agent.shared.cordis.yml:509-510` — not a bundle row).

## Goals

1. A selectable **CC mode** on the web profile: an
   `@deepseek-ai/dsh-agent-preset` row (`id: cc`, `name: CC mode`,
   `order: 5`) whose body composes the CC surface. The registry default
   stays `standard` — the mode is opt-in, exactly as the shipped TUI row
   makes `cc` opt-in over the TUI default.
2. The five defect classes fixed at their roots, in this repository where
   the defect lives, so web inherits them as capabilities:
   - **plugin hooks**: session-carrying hook events run in the session
     workspace, never the server's launch directory;
   - **plugin subagents**: delegation to a plugin agent works through one
     harness-owned child lifecycle, preserving task, persona and
     restrictions, on BOTH lanes (the TUI shares this defect);
   - **plugin MCP servers**: mountable from plugin declarations with
     environment expansion provenance-filtered to `['process',
     'user-env']`;
   - **plugin rules**: the `cc:plugin-rules` prompt section renders plugin
     rules on web;
   - **`/plugin` management**: project-scoped writes bind to the
     invoking session's workspace, not `process.cwd()`.
3. No TUI regressions: every fix is either in a web-only path or fixes a
   defect the TUI also carries.

## Non-goals

- **Session-workspace `.mcp.json` discovery** — MCP connections are
  process-scoped (one connection pool per server); per-workspace servers
  need connection isolation upstream. The launch-directory `.mcp.json`
  stays the server operator's surface, now with provenance-filtered env.
- **Foreign rules (cline/windsurf/copilot files) on web** — the prompt
  section API has no per-session context (the section callback is
  context-free); enabling launch-cwd rules on a multi-workspace server is
  the exact leak #502 closed. Requires an upstream per-session section
  hook; documented as the boundary.
- **Project-scoped or per-workspace plugin discovery** — user scope only,
  as shipped in #502.
- **VWA mode on web** — follows once CC mode lands; the body wrapper is
  the same pattern.

## Design

### 1. The preset row and its body

**Row** (added to `packages/bundle/cc-web/web-additions.cordis.yml` in
place of the current unconditional glue row — see §6):

```yaml
- insert:
    - id: preset-cc
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: cc
        name: CC mode
        description: >-
          Full Standard-mode capability, plus the Claude Code surface —
          .claude plugin directories, Claude hooks, slash commands,
          persistent memory, and fetch-enabled Web tools.
        order: 5
        plugins:
          - id: cc-composition
            name: '@deepseek-ai/cordis-plugin-include'
            config:
              path: node_modules/@dsh-cc/preset-cc/agent.web.cordis.yml
```

The `agent-preset-registry` row is NOT re-declared: `dsh-web-app`
already mounts it with `default: standard`
(`web-app/cordis.patch.yml:711-715`); a second registry row would be a
duplicate id. The web default stays `standard`.

**Body** — new file `packages/preset/cc/agent.web.cordis.yml`, the web
wrapper (the same thin-wrapper pattern as `agent.cordis.yml`; the two
lane-varying rows from §1a are mounted here, with the web knobs):

```yaml
- id: cc-shared
  name: '@deepseek-ai/cordis-plugin-include'
  config:
    path: ./agent.shared.cordis.yml
- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    prefix: >-
      You are a coding agent powered by the {{model}} model. Your working
      directory is {{cwd}}.
- id: command-preset
  name: '@dsh-cc/command-preset'
- id: cc-shell-glue
  name: '@dsh-cc/bundle-shell'
  config:
    discoveryScope: user
    reservedCommandNames: [model, file]
- id: hooks-claude-code
  name: '@dsh-cc/hooks-claude-code'
  # No configPath on web: hook sources are plugin declarations and
  # settings, never a server launch-directory file (§1a).
```

The TUI wrapper (`agent.cordis.yml`) gains its own `cc-shell-glue` row
(bare — today's defaults) and the `hooks-claude-code` row **moves there
from the shared body**, keeping its `configPath: hooks.json` (resolved
against the session workspace per §2). The shared body's `cc-services`
group loses exactly these two children.

The shared body (`agent.shared.cordis.yml`, 1049 lines) is mounted
**as-is**: its rows are lane-agnostic harness plugins (tools, planning,
compaction, delegation, memory, `cc-services`), and the drift gate
already aligns it with the upstream `standard` preset — which web mounts
today. The lane differences live in the **bundle patch**, not the preset
body; that is exactly the TUI's shape (the TUI mounts the same body
through `preset-cc`).

The `cc-services` group inside the shared body already mounts
`hooks-claude-code`, `cc-shell-glue`, `command-plugin`, `command-mcp`,
`serena-first`, … — on web these mount through the fixes below. The
glue row's config knobs (`agent.shared.cordis.yml:509-510` carries none
today) gain a **web block** via a new include-time mechanism:

#### 1a. Lane-varying rows live in the lane wrappers, not the shared body

**Round-1 ruling (codex P0-3, critic P1-3)**: two rows of the shared
body's `cc-services` group are lane-configured by nature, and one of
them carries launch-directory authority. They move OUT of
`agent.shared.cordis.yml` and into each lane's wrapper:

- `cc-shell-glue` — the TUI wrapper (`agent.cordis.yml`) mounts it bare
  (today's defaults, TUI unchanged); the web wrapper
  (`agent.web.cordis.yml`) mounts it with the web knobs:
  `discoveryScope: user` (user-scope-only discovery — the web trust
  boundary from #502; the TUI keeps full-cascade discovery by NOT
  setting the knob) and `reservedCommandNames: [model, file]`.
  Everything else is ON on both lanes — after the fixes below, the web
  lane needs no disabled component knobs at all, and the five `false`
  knobs from #502's bundle row disappear with the row.
- `hooks-claude-code` — the TUI wrapper keeps today's row including
  `configPath: hooks.json` (relative → resolved against the session
  workspace per §2, never the process cwd); the web wrapper mounts the
  row **without `configPath`** (plugin-declared and settings-driven
  hooks only), so no server launch-directory file can contribute hook
  commands on web.

With `cc-shell-glue` gone from the shared body, the duplicate-ID concern
inverts: the TUI mounts the row once (wrapper), web once (wrapper), and
the generator's **static** assertion (not the patch-row duplicate scan,
which cannot see preset-body rows — round-1 critic) pins that the web
bundle patch carries no `cc-shell-glue` insert.

**Mode boundary, stated honestly (round-1 codex P0-1 / critic P1-1)**:
the harness registry **eagerly loads every declared preset tree at
registration** (`agent-preset-registry/src/index.ts:123-164` — standing
mounts, zero users required), and several CC surfaces deliberately
escape preset scope: `ccPlugins` / `ccPluginManager` / `ccPluginAgents` /
`hookRun` publish through the **root**, and file/plugin-backed MCP
clients mount under the **root** (`mcpSingleton.ts:78-103`), registering
tools and skills server-wide. The boundary therefore holds at
**admission scope** — a session admitted under `standard` sees none of
the cc tree's scoped registrations (skills, commands, prompt sections,
the Task plugin-agent catalog) — while **process scope is the server
operator's surface once the operator ships the `cc` preset row**,
exactly as the TUI's own shape (its cc tree is standing-mounted too).
Root-mounted MCP tools are the one cross-cutting residue; the probe
asserts what a standard-admitted session's agent actually surfaces
(schema-visible tool set, skill catalog, command list) rather than
assuming admission filtering, and the residue is documented here rather
than silently accepted.

### 2. Fix: plugin hooks run in the session workspace

**Defect** (round-4 codex, re-verified on this base): `run-point.ts:89`
derives the hook's workdir only from `opts.agent?.session.header.cwd`.
Every **session-carrying but agentless** dispatch — `session/disposed`,
`approval/asked` (Notification), `approval/decided`+rejected
(PermissionDenied), `compaction/end` (`register-events.ts:266-297`) —
passes no agent, so `workdir` stays `undefined` and the executor falls
back to the **process launch dir**. Benign on TUI (launch cwd ≈ the
workspace), expense-class on web.

**Fix** (`packages/hooks/hooks-claude-code/src/run-point.ts`,
`register-events.ts`, `dispatch.ts`, `payloads.ts`, and the
`hook-protocol` runner):

1. `runPoint`'s opts gain `session?: Session`; the workdir derivation
   becomes `opts.agent?.session.header.cwd ?? opts.session?.header.cwd`,
   and `CLAUDE_PROJECT_DIR` (`config.projectDir ?? workdir`) follows it.
   The **live** workspace (the working-directory service,
   `working-directory/src/index.ts:129-175`) is consulted after the
   header cwd, so a mid-session workspace move is honored.
2. **The session is carried through the whole executor path, not just
   the cwd** (round-1 codex P0-2): `dispatchHook` forwards the session
   to the protocol runner, and the runner's executor resolution calls
   `sandboxPolicy.resolve({ session })` (harness
   `sandbox-policy/src/index.ts:224-249`) — a hook whose cwd is W2 must
   also receive a workspace-write policy rooted at W2, never the
   deployment default rooted at `process.cwd()`
   (`bash-sandbox/src/index.ts:80-100`). The test asserts **allowed and
   denied file effects** under two distinct workspaces, not just the
   spawned cwd.
3. Every dispatch site passes what it holds: the session-carrying
   agentless sites (`register-events.ts:268,274,283,297` — the firehose
   observer and `session/disposed`) pass `session`; the agent-carrying
   sites pass the agent (as today). The **remaining invocation seams**
   (round-1 codex P1-5) are covered by the same mechanism: tool
   interception, unavailable-subagent notifications, `TaskCreated`, and
   the worktree invocation seam (which already carries a workspace in
   its payload — `tool-git-worktree/src/hooks.ts:22-35,69-71`; the bridge
   forwards it instead of only the signal).
4. **Agentless and sessionless never runs in the process cwd** — as a
   defensive fallback only (round-1 critic P2: rc.4's `ApprovalRequest`
   carries a mandatory agent, so no normal request is agentless; the
   branch asserts that and skips with a warn rather than inventing an
   execution-context lookup). The payload constructors' independent
   `process.cwd()` fallbacks (`payloads.ts:45-54,126-131`) resolve the
   same session workspace or omit the field — one decision point in
   `runPoint`, not per payload.

**Tests**: a dispatch double asserting (a) `session/disposed` hook cwd ==
the disposed session's header cwd (≠ process cwd), (b) the sandbox policy
resolved with the session (allow W2 write, deny W1 write), (c) TUI
unchanged: an agent-carrying dispatch resolves the same workdir as
today, (d) the worktree seam's payload workspace is forwarded as the
hook workdir.

### 3. Fix: plugin subagents — one harness-owned child lifecycle

**Defect** (round-5 codex, reproduced twice on the real runtime;
re-verified at code level on this base): `AgentProvider.start()`
(`agents.ts:130-168`) wraps a **nested** `subagents.startActivation({
provider: 'spawn' })` inside the outer activation's external-run
materialization: the outer `materializeTracked` (external kind,
`subagent/src/manager.ts:995-1009`) calls `provider.start()`, then
asserts `assertChildIdAvailable(run.id)` — but the inner spawn activation
has **already made that child resident**, so the assert rejects with
`DUPLICATE_CHILD`. Additionally the provider **replaces the caller's task
prompt** with the gated persona (`agents.ts:153-158`), and
`ChildComposition.persona` is documented as cold-resume-only
(`child-agent.ts:147-154`) — fresh local creations cannot carry persona
through the spec at all.

**The working path already exists**: the Task tool treats plugin agents
as a **definition source** (`subagent/task/src/tool.ts:320-326`):
`PluginAgentIndex` reads the root-realm `ccPluginAgents` registry (which
`mountAgents` already records at registration time,
`agents.ts:374-383`), and dispatches through the ordinary definition path
— one harness-owned local activation, gated persona + sanitized
toolFilter + model override applied by the Task tool itself. Plugin
agents on the TUI work **only** through this path today; the provider
surface has no working consumer on either lane.

**Fix — remove the broken surface, keep the working one**:

1. `mountAgents` stops registering `AgentProvider` instances with the
   subagents service. It keeps (and keeps transactionally rolling back)
   the `ccPluginAgents` registry records — that registry is the
   authoritative catalog the Task tool reads (rc.5 removed the service's
   provider enumeration, so the provider registration served no listing
   consumer either).
2. `AgentProvider` is deleted along with its `start()`, the
   `SubagentsSeam` no longer needs `registerProvider`/`startActivation`
   faces in the loader, and the loader's devDependency edge on the
   subagent seam shape shrinks accordingly.
3. The actor-contract gate stays: the Task tool already applies
   `applyActorContract` + `actorContractPatterns(ctx)` at dispatch
   (`tool.ts:388-397`), so plugin agents keep their gated persona.
   With no provider to arm, `mountActorContractGate`'s settings-section
   install becomes the sole gate feed — unchanged from today's TUI.
4. The `subagent/provider-added` catalog listener and the
   `isPluginAgentProvider` structural guard in `plugin-agents.ts` are
   updated: the guard's provider-payload path is dead (no providers
   registered); `ccPluginAgents` remains the read side (it needs no
   guard — the loader writes it). The catalog's invalidation channel is
   re-pointed at the loader's `system-prompt/change` emission (see the
   paragraph above).

**Catalog invalidation on mount/unmount (round-1 critic P2)**: the
subagent catalog's `system-prompt/change` fires today only from
`subagent/provider-added`/`removed` (`subagent/task/src/catalog.ts:186-205`).
With no providers registered, the loader emits `system-prompt/change`
whenever a `ccPluginAgents` record is added or removed, so mounting or
unmounting a plugin still invalidates the catalog section.

**Why removal rather than repair**: an external provider that wraps a
local activation cannot satisfy the manager's
`assertChildIdAvailable(run.id)` contract in this harness version (the
inner child is resident before `start` returns; verified at
`manager.ts:1004` and `agents.ts:153-168`). Repairing would require
either a harness-side ownership-transfer API or a double-registration
wrapper id (two children per delegation, half-invisible to the catalog).
The definition path already provides the exact single-lifecycle
semantics the provider wanted; the provider adds only the defects.

**Tests**: (a) a Task-tool dispatch naming a fixture plugin agent (scoped
id) spawns exactly ONE child (catalog count), preserves the task prompt
(not the persona) as the child's first message, applies the gated persona
and tool restriction, and the actor-contract strip honored; (b)
`subagents.getProvider(scopedId) === undefined` while
`ccPluginAgents.get(scopedId)` returns the definition (the new
invariant); (c) TUI regression: the existing Task-tool plugin-agent suite
stays green.

### 4. Fix: plugin MCP with provenance-filtered environment

**Defect**: the glue's five MCP sites expand `process.env` and read
`process.cwd()/.mcp.json` (`cc-shell/src/index.ts:100,128-137,181-220,
235-274`) — on a web server, `process.env` includes launch-`.env` values
the operator never intended as session trust, and the launch cwd governs
discovery.

**Fix — one provenance-aware lookup, threaded through every env read
in the MCP path** (round-1 codex P0-4 / critic P1-2: the five glue sites
are NOT the whole story):

1. A single lookup object wraps `launchEnvironmentOf(ctx)`
   (`getFrom(name, sources)`, a per-name lookup — NOT an enumerable
   record; `util/launch-environment/src/index.ts:37-51,88-116`,
   provided at `apps/cli/src/profile-boot.ts:~344`) restricted to
   sources `['process', 'user-env']` — a launch-directory `.env`
   provenance is excluded. It exposes `get(name)` and a
   `record()`-shaped view for call sites that currently pass a
   `Record<string, string | undefined>`.
2. That lookup replaces **every** `process.env` read in the MCP path —
   all six identified sites: the glue's five
   (`cc-shell/src/index.ts:100,128-137,181-220,235-274`), the loader's
   own `substituteEnv`/`collectUnresolvedVars`
   (`cc-plugin-loader/src/mcp.ts:62-66,86-120` — the plugin-inline
   `mcpServers` path this design itself enables; the lookup is threaded
   through `mountMcp`'s options), the stdio transports'
   `scrubbedParentEnv()` base (`mcp-client/src/transport.ts:22-29,
   74-77` — filtered base env, not the materialized `process.env`), the
   default config-path resolution's ambient `CLAUDE_CONFIG_DIR`
   (`mcp-config/src/paths.ts:47-57`), and Cursor-flavor variable
   interpolation/validation (`cc-plugin-loader/src/mcp.ts` cursor
   prep, which interpolates before reaching the seam).
3. `mcpConfigFiles` explicit lists and plugin-inline `mcpServers`
   (plugin-root declared, workspace-independent) are enabled on web.
4. The launch-dir `.mcp.json` loop runs against the filtered lookup
   only; it remains documented as the server operator's surface.
5. `pluginMcp: false` and `disabledComponents.mcp` survive as kill
   switches (absent = on, both lanes); nothing in the web row sets them.

**Tests**: (a) a `.env` poisoning fixture **pinned to a plugin-declared
`mcpServers` entry** (round-1 critic: via `.mcp.json` the old test stayed
green while the loader path leaked): a launch `.env` var does NOT reach
the server's expanded env (HTTP headers/URLs AND the child process's
observed environment), while a `user-env`-provenance var does; (b) a
plugin-declared `mcpServers` entry mounts on web (the fixture from
#502's probe, now expected loaded, not skipped); (c) `mcpConfigFiles`
explicit list mounts; (d) an ambient `CLAUDE_CONFIG_DIR` set by the
launch `.env` does not redirect config-path discovery.

### 5. Fix: plugin rules and `/plugin` management

- **`cc:plugin-rules`** (`cc-shell/src/index.ts:142-153`): the seam child
  + prompt section mount unconditionally (knob `pluginRules` survives,
  unset). Plugin rules live inside plugin roots — workspace-independent
  — so the section is web-safe once mounted. The #502 web row's
  `pluginRules: false` disappears with the row.
- **`/plugin` management** (round-1 critic P1-4: a `() => string`
  provider on the construction-time singleton cannot see the calling
  session — the service is root-published register-if-absent and every
  `CcPluginManagerSeam` method takes only `(arg, { scope })`):
  **per-call cwd threading**. The harness `CommandInvocation` carries
  `agent: Agent`; the `/plugin` command handlers
  (`command-plugin/src/index.ts:69` closes over the mount-time fiber ctx)
  extract `invocation.agent.session.header.cwd` and pass it as a new
  `cwd` field in each seam method's options; `CcPluginManagerSeam`
  (`command-plugin/src/manage.ts:41-57`) and the manager API behind it
  (`@dsh-cc/plugin-manager`) thread it to the project-scope reads and
  writes that today bind `process.cwd()`
  (`cc-shell/src/ccPluginManager.ts:43`). A missing agent falls back to
  the launch dir with a warn. The `/plugin` command's input descriptors:
  the command surface gains the descriptor metadata the web command
  palette renders (`CcPluginCommandInfo` already carries it; the manager
  subcommands expose their option schema through the same
  `remote.commands` channel the mode's other commands use).

**Tests**: (a) a plugin with `rules/` renders its text in an assembled
web prompt's `cc:plugin-rules` section; (b) a `/plugin` project-scope
install invoked from a session bound to workspace W writes W's records
(not `process.cwd()`'s) — two sessions, two workspaces, disjoint
records; (c) the web command palette lists `/plugin` with descriptors.

### 6. Bundle-level cleanup from #502

`packages/bundle/cc-web/web-additions.cordis.yml`'s unconditional
`cc-shell-glue` row is **replaced by the preset row** (§1): the plugin
layer becomes part of CC mode, matching the TUI. `scripts/generate-web-patch.mjs`
regenerates; the generator's third source now carries the preset row;
its duplicate-ID scan keeps guarding `cc-shell-glue` against
double-mount (shared-body row + stale bundle row would collide — the
generator test asserts the bundle patch carries no `cc-shell-glue` id
once the row moves). `@dsh-cc/bundle-web` gains the
`@dsh-cc/preset-cc` dependency (lockfile updated), and the
`@dsh-cc/bundle-shell` edge from #502 stays (the glue is still the
bundle's row-mount vehicle through the shared body's include).

### 7. What the user selects

With the mode selected: plugin skills, commands (slash + palette),
settings overlays, plugin agents via Task, plugin hooks (session-scoped
workdir and sandbox), plugin MCP servers, plugin rules, `/plugin`
management, memory, planning, compaction — the CC surface. With
`standard` selected: the session surfaces none of the cc tree's scoped
registrations (skills, commands, sections, Task plugin-agent catalog) —
the admission-scoped boundary of §1a; the process-scoped residue (root
services, root-mounted MCP connections and their tools) is the
operator's surface, documented above. The #502 probe
(`scripts/web-cc-layer-probe.mjs`) is retargeted to boot the preset and
asserts the same ten groups with the forced skips now **expected
loaded**, plus the admission-boundary assertions (a standard-admitted
session's visible skill catalog, command list and tool schema carry no
CC-plugin surfaces).

## Failure modes

- A preset-body row that cannot mount on web fails the boot loudly (the
  loader's failure signatures the probe scans) — the triage list in
  `agent.shared.cordis.yml` is the drift-gated surface, so a new
  lane-incompatible row surfaces as a red preset boot, not a silent
  skip.
- The hooks skip-path (agentless-sessionless) warns per event; a
  misconfigured hook that expected to fire there is visible in the
  server log.
- MCP provenance filtering fails closed: an unresolvable provenance
  record is excluded, not passed through.

## Verification plan

1. **Generator**: committed artifact byte-equality (existing suite);
   entry count updated (the bundle row is replaced by the preset row);
   a **static assertion** that the web bundle patch carries no
   `cc-shell-glue` insert (round-1 critic: the patch-row duplicate scan
   cannot see preset-body rows). `packages/preset/cc/package.json`
   `files:` gains `agent.web.cordis.yml` — without it a registry install
   of `@dsh-cc/preset-cc` cannot ship the web body and the include path
   fails (round-1 critic P2).
2. **Focused suites**: settings / plugin-loader / skill-loader /
   cc-shell / cc-web / hooks-claude-code / subagent-task / mcp-config —
   all green (`CI=true vitest run <paths>`).
3. **Live boot probe** (retargeted `web-cc-layer-probe.mjs`): boot the
   web profile, select the `cc` preset for a session (registry read/
   select through the settings seam), then the #502 ten assertion groups
   with inverted expectations (components loaded, hooks dispatched with
   the session workspace, one child per plugin-agent delegation,
   provenance-filtered MCP, rules section rendered, `/plugin`
   descriptors present) plus: the standard-mode session on the SAME
   server mounts no CC plugin layer (the mode boundary).
4. **TUI regression**: `smoke:profile-boot` green (the TUI boots the
   same shared body with the provider removal); the Task-tool
   plugin-agent suites green.
5. **Two-workspace**: session A (workspace W1) and session B (W2) on one
   server: hooks resolve their own workdirs; `/plugin` project writes
   bind per session; a W1 `.mcp.json` is NOT mounted for B (launch-dir
   only, filtered env).
6. **Real profile**: `dsh web --no-open --port 0` with the user profile;
   the mode selector lists `CC mode`; selecting it loads the fixture
   plugin's surface.
7. **Repo gates**: static set, presubmit five checks on the PR.

## Rollout

Single PR to `next` on top of #502. No settings migration; the
`web-additions` bundle row is replaced in the same release that
introduced it (v0.9.8 has not shipped, so no compat window is owed).
Rollback = revert.
