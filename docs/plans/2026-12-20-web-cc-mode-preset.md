# The complete CC mode preset on the web lane

- **Status**: Rev 1 — initial design, three-seat review pending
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
wrapper (the same thin-wrapper pattern as `agent.cordis.yml`):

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
```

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

#### 1a. The glue row's web config

The shared body's `cc-shell-glue` row is bare (TUI defaults). Web needs
`discoveryScope: user`, `reservedCommandNames: [model, file]`, and (with
the defects fixed) everything else ON. Rather than forking the shared
body, the row gains explicit config in the shared body itself:

```yaml
- id: cc-shell-glue
  name: '@dsh-cc/bundle-shell'
  config:
    discoveryScope: user
    reservedCommandNames: [model, file]
```

`discoveryScope: user` and `reservedCommandNames` are **safe on the TUI
too** — user-scope discovery is the deterministic subset of the TUI's
full cascade (the TUI keeps project-scope discovery by NOT setting the
knob… see the tension: one shared row, two lanes). Resolution: the knobs
that are lane-safe and semantics-improving on both lanes
(`discoveryScope`, `reservedCommandNames`) go into the shared row; the
knobs that are web-only restrictions (nothing remains, once the defects
are fixed) do not exist. This is the design's central simplification:
**after the fixes, the web lane needs no disabled knobs at all** — the
five `false` knobs from #502's bundle row disappear together with the
bundle row itself.

### 2. Fix: plugin hooks run in the session workspace

**Defect** (round-4 codex, re-verified on this base): `run-point.ts:89`
derives the hook's workdir only from `opts.agent?.session.header.cwd`.
Every **session-carrying but agentless** dispatch — `session/disposed`,
`approval/asked` (Notification), `approval/decided`+rejected
(PermissionDenied), `compaction/end` (`register-events.ts:266-297`) —
passes no agent, so `workdir` stays `undefined` and the executor falls
back to the **process launch dir**. Benign on TUI (launch cwd ≈ the
workspace), expense-class on web.

**Fix** (`packages/hooks/hooks-claude-code/src/run-point.ts` +
`register-events.ts`):

1. `runPoint`'s opts gain `session?: Session`; the workdir derivation
   becomes `opts.agent?.session.header.cwd ?? opts.session?.header.cwd`,
   and `CLAUDE_PROJECT_DIR` (`config.projectDir ?? workdir`) follows it.
2. Every session-carrying dispatch site passes the session it already
   holds (`session/disposed` has `session`; the firehose observer has
   `session`; `approval/request` has `req.agent` and, for detached
   approvals, no session — see 3).
3. **Agentless and sessionless events never run in the process cwd**: an
   `approval/request` with no agent resolves the session from the
   request's execution context when the host provides one; when neither
   is available the hook is **skipped with a warn**
   (`hooks-claude-code: PermissionRequest hook skipped: no session
   workspace available`), and the approval waterfall proceeds. A skipped
   hook must not block the approval.

**Tests**: a dispatch double asserting (a) `session/disposed` hook cwd ==
the disposed session's header cwd (≠ process cwd), (b) the
agentless-sessionless approval-request path skips with the warn and
returns the waterfall's own decision, (c) TUI unchanged: an agent-carrying
dispatch resolves the same workdir as today.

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
   guard — the loader writes it).

**Why removal rather than repair**: an external provider that wraps a
local activation cannot satisfy the manager's
`assertChildIdAvailable(run.id)` contract in this harness version (the
inner child is resident before `start` returns), and `ChildComposition`
cannot carry persona on fresh creation. Repairing would require either a
harness-side ownership-transfer API or a double-registration wrapper id
(two children per delegation, half-invisible to the catalog). The
definition path already provides the exact single-lifecycle semantics
the provider wanted; the provider adds only the defects.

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

**Fix** (`packages/bundle/cc-shell/src/index.ts` +
`packages/mcp/mcp-config`):

1. The glue constructs its env lookup once per boot from the harness's
   launch provenance API — `launchEnvironmentOf(ctx)` with `getFrom`
   (`apps/cli/src/profile-boot.ts:335-340`) — filtered to records whose
   provenance is `'process'` or `'user-env'` (a launch-directory `.env`
   provenance is excluded). That filtered record replaces every
   `process.env` read in the five sites (including `applyEnv`'s default,
   `mcp-config/src/index.ts:196`).
2. `mcpConfigFiles` explicit lists and plugin-inline `mcpServers`
   (plugin-root declared, workspace-independent) are enabled on web.
3. The launch-dir `.mcp.json` loop runs against the **filtered env**
   only; it remains documented as the server operator's surface.
4. `pluginMcp: false` and `disabledComponents.mcp` survive as kill
   switches (absent = on, both lanes); nothing in the web row sets them.

**Tests**: (a) a `.env` poisoning fixture: a launch `.env` var does NOT
reach an MCP server's expanded env, while a `user-env`-provenance var
does; (b) a plugin-declared `mcpServers` entry mounts on web (the
fixture from #502's probe, now expected loaded, not skipped); (c)
`mcpConfigFiles` explicit list mounts.

### 5. Fix: plugin rules and `/plugin` management

- **`cc:plugin-rules`** (`cc-shell/src/index.ts:142-153`): the seam child
  + prompt section mount unconditionally (knob `pluginRules` survives,
  unset). Plugin rules live inside plugin roots — workspace-independent
  — so the section is web-safe once mounted. The #502 web row's
  `pluginRules: false` disappears with the row.
- **`/plugin` management** (`cc-shell/src/ccPluginManager.ts:43`):
  `CcPluginsService`-style cwd threading — the manager's `cwd` becomes a
  provider (`() => string`) resolved per invocation from the calling
  session's workspace (falling back to the launch dir when no session
  context exists, with a warn), so project-scoped installs/records bind
  to the invoking workspace. The `/plugin` command's input descriptors:
  the command surface gains the descriptor metadata the web command
  palette renders (`CcPluginCommandInfo` already carries it; the manager
  subcommands expose their option schema through the same
  `remote.commands` channel the mode's other commands use).

**Tests**: (a) a plugin with `rules/` renders its text in an assembled
web prompt's `cc:plugin-rules` section; (b) a `/plugin` project-scope
install invoked from a session bound to workspace W writes W's records
(not `process.cwd()`'s); (c) the web command palette lists `/plugin` with
descriptors.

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
workdir), plugin MCP servers, plugin rules, `/plugin` management, memory,
planning, compaction — the CC surface. With `standard` selected: today's
web, plus nothing (the bundle row is gone). The #502 probe
(`scripts/web-cc-layer-probe.mjs`) is retargeted to boot the preset and
asserts the same ten groups with the forced skips now **expected loaded**.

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
   the duplicate-ID scan gains the `cc-shell-glue` exclusion case.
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
