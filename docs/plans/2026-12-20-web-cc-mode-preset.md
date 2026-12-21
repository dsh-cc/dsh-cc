# The complete CC mode preset on the web lane

- **Status**: Rev 17 — CONVERGED. Round 16: critic GO (no new findings), codex GO (no P0/P1). The three codex P2s are folded here (intro ledger says four repaired classes, the promotion/probe skill lookup gains an explicit scope, the `/plugin` absence assertion is qualified to manager-contributed commands). Roster: two seats (critic + codex); grok absent for the whole design phase (balance exhausted, operator approved the reduction). Ready for implementation.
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
defect). This document delivers the actual mode: a `cc` preset on web
with **four** of those classes **fixed** — hooks, subagents, MCP,
rules — while the fifth (`/plugin` management) is REMOVED from the web
surface and deferred to the follow-up (round-16 codex P2: the ledger
must say four, not five), and the plugin layer relocated to live inside
the mode, matching the TUI's architecture (there,
`cc-shell-glue` is a row of the preset's `cc-services` group,
`agent.shared.cordis.yml:509-510` — not a bundle row).

## Goals

0. **Every web surface resolves the SESSION's committed workspace,
   never the process cwd** (round-12 codex P0 removed the earlier,
   stronger rule: an admission-time "explicit workspace" guard has NO
   in-repo observation point — the session controller resolves
   `workspace?.path ?? request.cwd ?? defaultCwd` BEFORE the agent
   exists (`api/session-controller/src/commands.ts:119-141`,
   `index.ts:127`), persists that directory into the header
   (`agent.ts:231-234,263-274,439-452`), and preset selection
   recomposes an ALREADY-CREATED agent
   (`preset/agent-preset-registry/src/index.ts:404-415`) — codex
   reproduced it: an omitted location and an explicitly supplied
   deployment directory produce IDENTICAL forwarded values, before and
   after `ensure()`).
   What this design guarantees instead, and can test: a web session's
   workspace is whatever the harness committed — the deployment default
   when the client omitted one — and that value is the SESSION's own
   truth, not a cross-session leak.

   The surfaces split into two groups, and the tests differ accordingly
   (round-13 codex + critic: the earlier single list over-claimed — it
   made deliberately user-only surfaces look workspace-dependent):

   - **Workspace-resolving** — plugin hooks, the sandbox policy behind
     them, Task definition discovery + catalog + resume-pin capture, and
     `/learn`. These resolve the session's committed workspace, follow a
     mid-flight move, and skip (with a warn) only on genuinely absent
     state.
   - **User-only by design** — plugin discovery (`discoveryScope: user`),
     saved workflow commands and output styles (`projectDiscovery:
     user-only`). On web these read user-level roots only and are
     cwd-free: the project leg contributes nothing, so no workspace
     value can enter them. Their invariant is the vacuous one — they
     never read the process cwd because they read no project root at
     all. **The loader's own user-mode path must stop evaluating
     `process.cwd()` as well** (round-13 codex: `cc-plugin-loader/src/
     discovery.ts:121` computes `options.cwd ?? process.cwd()` even when
     the mode is user-only; the value has no project-selection effect
     today, but on a server it is an ambient read with no consumer —
     pass an explicit `undefined` in user mode and assert it).

   A server operator who needs sessions confined to specific workspaces
   gives clients explicit workspaces; dsh-cc does not add a second
   confining layer it cannot enforce, and says so here rather than
   shipping a guard that silently cannot work.

   Tests: (a) two sessions with DIFFERENT explicit workspaces on one
   server — the workspace-resolving surfaces each resolve their own and
   never each other's; (b) one session created with NO location field —
   the workspace-resolving surfaces all resolve the SAME committed
   deployment default the harness put in the header, and no surface
   reads a different process-level value; (c) a session that moves to
   W2 mid-flight — the workspace-resolving surfaces follow the live
   projection; (d) the user-only surfaces ignore a poisoned launch
   directory entirely (no project root is consulted, including the
   loader's `options.cwd ?? process.cwd()` path).
1. A selectable **CC mode** on the web profile: an
   `@deepseek-ai/dsh-agent-preset` row (`id: cc`, `name: CC mode`,
   `order: 5`) whose body composes the CC surface. The web registry
   default stays `standard` (round-7 codex P2 citation fix: the TUI's
   registry sets `default: cc` — the mode is the TUI's default there,
   not opt-in; on web it is opt-in).
2. The FOUR defect classes fixed at their roots, in this repository where
   the defect lives, so web inherits them as capabilities (round-14 codex
   P1: the fifth — `/plugin` management — is NOT delivered on web; the
   whole surface is gated off and its contract is [DEFERRED]):
   - **plugin hooks**: session-carrying hook events run in the SESSION's
     committed workspace — which is the deployment default when the
     client omitted a location (Goal 0) — and never in an unrelated
     process-level directory;
   - **plugin subagents**: delegation to a plugin agent works through one
     harness-owned child lifecycle, preserving task, persona and
     restrictions, on BOTH lanes (the TUI shares this defect);
   - **plugin MCP servers**: mountable from plugin declarations with
     environment expansion provenance-filtered to `['process',
     'user-env']`;
   - **plugin rules**: the `cc:plugin-rules` prompt section renders plugin
     rules on web.

   `/plugin` management (the fifth class from #502's follow-up list) is
   **deferred**: the `command-plugin` row is disabled on web, the glue's
   `pluginManager` knob stays `false`, and the workspace-bound write
   surface ships with the install-pipeline follow-up. The web lane's
   fifth "capability" is therefore a REMOVAL, not a repair — stated here
   so the ledger is honest.
3. No TUI regressions: every fix is either in a web-only path or fixes a
   defect the TUI also carries.

## Non-goals

- **Session-workspace `.mcp.json` discovery** — MCP connections are
  process-scoped (one connection pool per server); per-workspace servers
  need connection isolation upstream. The launch-directory `.mcp.json`
  stays the server operator's surface, now with provenance-filtered env.
- **Foreign rules (cline/windsurf/copilot files) on web** — stays OFF
  for scope, not feasibility (round-4 critic P1 factual correction: the
  pinned harness DOES pass `AssembleContext.session` to section `text`
  callbacks — `core/system-prompt/src/index.ts:53-63,787` — so a
  per-session foreign-rules section IS implementable). The scope cut
  holds on trust grounds: launch-cwd rules on a multi-workspace server
  remain the leak #502 closed, and per-session resolution of
  cline/windsurf files from each session's workspace is follow-up work
  (the same per-session mechanism §2.6 uses for the worktree section).
- **Project-scoped or per-workspace plugin discovery** — user scope only,
  as shipped in #502.
- **VWA mode on web** — follows once CC mode lands; the body wrapper is
  the same pattern.
- **The worktree tool on web (round-8 re-scope)** — `tool-git-worktree`
  is gated OFF in the web preset (a wrapper patch, like `foreignRules`:
  the row gains `disabled: true` semantics through the include patch
  mechanism). It is NOT one of the FOUR component classes this design
  fixes (nor the fifth, deferred `/plugin` one); it rode in on the
  shared body, and rounds 3-7 established
  that its ownership defects span **four independent removal
  implementations** (direct tools, Task isolation, the TUI exit driver,
  and the launcher sweep — `driver-run-local.ts:114,175-204,432-460`,
  `worktree-exit.ts:244-315` sends an empty session id and
  force-removes; branch ownership is reset-blind through
  `git worktree add -B` at `bootstrap.mjs:358-380`,
  `worktree.ts:93-112`; the ownership record sits in writable Git
  metadata with no independent trust anchor). Gating it OFF on web is
  strictly safer than shipping the current process-global ownership on
  a multi-session server. The ownership protocol accumulated in this
  document's §2 item 6 (session-keyed ownership, exclusive path
  reservation, Task session threading, launcher sweep/named-reuse
  integration, persisted records, restart semantics) is the SEED SPEC
  for that follow-up, which must land it across all four
  implementations and re-enable the tool on web. The TUI keeps the
  tool with today's behavior (its defects are pre-existing there).

  **The boundary covers Task's worktree isolation for EVERY resolved
  definition, not just plugin agents** (round-8 critic P1; round-9
  codex P0 — the plugin-only refusal was a hole: Task resolves the
  FILE registry FIRST (`tool.ts:320-326`) and those definitions
  (`preset/claude-code-agents/src/discovery.ts:98-109` — project and
  user `.claude/agents`) reach the same `worktree-isolation.ts`
  create/settle path, which passes an empty session id and
  force-removes on absent outputs). The lane channel is ONE row — the
  web wrapper's `tool-task` patch (§1) sets `worktreeIsolation:
  refuse`; `Task.apply()` threads it (`subagent/task/src/index.ts:
  226-246,291-293` gains the option; absent = today) and the dispatch
  site refuses ANY definition whose `isolation` is `worktree` BEFORE
  tool preloading or any Git activity, with the existing
  `EPHEMERAL_WORKTREE_REJECT` wording class (anchored at
  `tool.ts:383-384`; round-9 critic P2 citation fix). The ephemeral
  rejection remains as-is (it already refuses ephemeral definitions on
  BOTH lanes — the TUI-preservation claim holds for non-ephemeral
  definitions, now stated explicitly). Tests: plugin, project and user
  definitions with `ephemeral: false` + `isolation: worktree` — zero
  creation, zero hook dispatch, zero cleanup calls on web; the TUI
  keeps today's behavior for the same three.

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
wrapper. THE ONLY SHAPE (round-3 codex/critic: the round-2 fork and the
round-3 stale example both superseded): the two lane-varying rows stay
in the shared body's `cc-services` group; the web wrapper's include of
the shared body carries the patches:

```yaml
- id: cc-shared
  name: '@deepseek-ai/cordis-plugin-include'
  config:
    path: ./agent.shared.cordis.yml
    patches:
      # Round-3 critic P2: `config: {}` is an EXPLICIT empty config — a
      # patch that merely omits the key would retain configPath.
      - id: hooks-claude-code
        config: {}
      - id: cc-shell-glue
        inject: [skills, commands, settings, hooks, systemPrompt, subagents]
        config:
          discoveryScope: user
          foreignRules: false
          # Round-11/12 codex: keep the management service OFF so no
          # mutation-capable manager is published on web at all.
          pluginManager: false
          reservedCommandNames: [model, file]
      # Round-4 codex P0: the two launch-dir consumers' web scopes ride
      # THIS wrapper too — without them the rows keep launch-dir discovery.
      - id: tool-workflow-cc
        config:
          projectDiscovery: user-only
      - id: cc-output-styles
        config:
          projectDiscovery: user-only
      # Round-8 re-scope: the worktree tool is OFF on web until the
      # ownership-protocol follow-up lands (see Non-goals).
      - id: tool-git-worktree
        disabled: true
      # Round-9/10: THE lane channel for every web-only Task policy, on
      # ONE row (codex P1-3 + critic P1-1: the earlier text mandated
      # behaviors with no configuration path, and no lane signal existed
      # anywhere in Task). Absent config = today's TUI behavior.
      - id: tool-task
        config:
          worktreeIsolation: refuse
          actorContract: trusted
          discoveryWorkspace: live
      # Round-11 re-scope: the /plugin SURFACE is OFF on web. The
      # read-only variant was unsound — `enable`/`disable` write settings
      # and trigger a process-wide rescan, the management reader sees a
      # different record universe than the loader, and nothing in the
      # five component classes needs it to load plugins.
      - id: command-plugin
        disabled: true
- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    prefix: >-
      You are a coding agent powered by the {{model}} model. Your working
      directory is {{cwd}}.
- id: command-preset
  name: '@dsh-cc/command-preset'
```

Notes on the patches (both verified against the pinned include runtime,
`vendor/include/src/patch.ts:120-170`, and the isolation audit at
`agent-preset-registry/src/mount.ts:209-213`): a non-insert patch
overrides only the named keys on the nested row — the enclosing
`cc-services` group, its isolate realm and its child order are
retained; `inject` is supplied by the patch (the shared body's bare row
carries none; #502's bundle row carried `[skills, commands, settings]`
for deterministic ordering — in the preset tree the glue additionally
needs `hooks`, `systemPrompt` and `subagents` readiness, because the
loader probes seams at mount time (`cc-plugin-loader/src/index.ts:
264-270`) and provider removal does NOT remove the loader's dependency
on the `subagents` seam for `getProvider` duplicate preflight and the
Task catalog); `config: {}` on the hooks row deletes `configPath`
(web hook sources are plugin declarations, settings, and the operator's
`$DSH_HOME/hooks.json` — §2 item 7; the executed hook's inherited
environment follows the §4 provenance-filtered lookup, round-5 codex
residue).

The TUI wrapper (`agent.cordis.yml`) and the VWA wrapper
(`agent.vwa.cordis.yml`) are **unchanged** — no patches, the shared body
mounts as today on both lanes.

The shared body (`agent.shared.cordis.yml`, 1049 lines) is mounted
**as-is**: its rows are lane-agnostic harness plugins (tools, planning,
compaction, delegation, memory, `cc-services`), and the drift gate
already aligns it with the upstream `standard` preset — which web mounts
today. The lane differences live in the **bundle patch**, not the preset
body; that is exactly the TUI's shape (the TUI mounts the same body
through `preset-cc`).

The `cc-services` group inside the shared body already mounts
`hooks-claude-code`, `cc-shell-glue`, `command-plugin`, `command-mcp`,
`serena-first`, … — on web these mount through the fixes below EXCEPT
`command-plugin`, which the wrapper disables (round-14 codex P1: this
sentence used to imply it mounts). The
glue row's config knobs (`agent.shared.cordis.yml:509-510` carries none
today) gain a **web block** via a new include-time mechanism:

#### 1a. Lane-varying config rides the web wrapper's include patches; the rows STAY in `cc-services`

**Round-2 ruling (codex P0, reproduced with the pinned Cordis runtime
and the real `leakedServices()` audit; round-3 codex re-verified the
patch mechanism in both patch orders)**: moving the two rows out of the
`cc-services` group breaks the preset-service isolation audit —
`cc-shell-glue` and `hooks-claude-code` publish `hookBridgeStatus`,
`hooks`, `mcp` and `rules` through the group's **isolate realm**, and a
bare wrapper-level mount publishes them at preset scope, so
`mountPreset()` rejects the tree and the browser filters the broken
definition from the selector. The fork also loses the bridge's shared
access to the isolated `ccModelRoutes`. **Both rows stay in
`agent.shared.cordis.yml`'s `cc-services` group, exactly as today; the
operative YAML is §1's wrapper above — the only shape.**

Lane differences are delivered by the **web wrapper's include patches**
(the include plugin's `Config.patches?: PatchOptions[]`,
`vendor/include/src/index.ts:189,459` — verified: `applyPatches`
supports overriding a nested row's config while retaining the enclosing
group and its isolate realm):

- a patch on `cc-shell-glue`: config → `{ discoveryScope: user,
  foreignRules: false, pluginManager: false, reservedCommandNames:
  [model, file] }` (round-13 critic: the §1a enumeration had drifted
  from §1's YAML, which is the only shape).
  `discoveryScope: user` is the #502 web trust boundary (the TUI keeps
  full-cascade discovery by NOT patching); `reservedCommandNames` keeps
  the browser collision guard; **`foreignRules: false` is the ONE
  disabled knob that survives** (round-2 codex P0 / critic P0: with it
  absent, `mountForeignRulesSection` reads `process.cwd()`
  (`foreign-rules.ts:200`) and renders cline/windsurf/copilot files
  from the server launch directory into every CC-mode session's prompt —
  the exact leak this plan's own Non-goals keeps closed). Everything
  else is ON on both lanes: the four COMPONENT knobs from #502's bundle
  row (`pluginMcp`, `pluginRules`, `pluginHooks`, `pluginSubagents`)
  disappear with the row. **`pluginManager: false` is RETAINED** on web
  (round-11/12 codex): with the `/plugin` surface gated off, publishing
  a mutation-capable manager service would be an unused write surface —
  the TUI keeps today's value.
- a patch on `hooks-claude-code`: `config: {}` (round-4 critic P2 —
  the explicit empty object, not a merely-omitted key, which would
  retain `configPath`). Web hook sources are plugin declarations,
  settings, and the operator's `$DSH_HOME/hooks.json` (§2 item 7 —
  round-6 codex: this note's older "declarations and settings only"
  phrasing is deleted). The TUI keeps
  today's row untouched — including `configPath: hooks.json`, which
  resolves against the **process cwd at activation on the TUI, today's
  deliberate semantics, unchanged by this design** (round-2 critic P2:
  §2 fixes hook *execution*, not the config-file read; no false
  parenthetical).
- the patched glue row's `inject` list is §1's six-item list (round-4
  critic P1: this section's older three-item residue is deleted — §1 is
  the only shape; the probe asserts the glue entry is **not PENDING**
  after the web tree settles, pinning that every named inject seam is
  actually provided).

The TUI wrapper (`agent.cordis.yml`) and the VWA wrapper
(`agent.vwa.cordis.yml`) carry **no patches** — both lanes' presets
mount the shared body unchanged (round-2 codex: the Rev-2 fork would
have silently dropped both rows from VWA; keeping the rows in place
fixes that too). The generator's **static** assertion (not the
patch-row duplicate scan, which cannot see preset-body rows — round-1
critic) pins that the web bundle patch carries no `cc-shell-glue`
insert.

**Mode boundary, stated honestly (round-1 codex P0-1 / critic P1-1)**:
the harness registry **eagerly loads every declared preset tree at
registration** (`agent-preset-registry/src/index.ts:123-164` — standing
mounts, zero users required), and several CC surfaces deliberately
escape preset scope: `ccPlugins` / `ccPluginAgents` / `hookRun` publish
through the **root** (`ccPluginManager` is NOT among them on web — the
glue's `pluginManager: false` skips its construction entirely,
`cc-shell/src/index.ts:154-167`; round-14 codex P1). **MCP splits in
two, and the split decides visibility** (round-15 codex P1, reproduced
with the real seam + the rc.4 scoped tool registry): the CONNECTION
registry is shared process-wide (`mcpSingleton.ts:78-103`), but
TOOL/SKILL REGISTRATION follows the mounting context —
plugin-inline `mcpServers` mount through the GLUE context
(`cc-shell/src/index.ts:177`, `mcpSeam.ts:60-61,97-98`) and are
therefore **preset-scoped** (visible and executable in a CC session,
unknown tool in a standard session), while the launch-dir `.mcp.json`
file-backed servers are explicitly root-mounted
(`cc-shell/src/index.ts:269`) and ARE server-wide. The boundary therefore holds at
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
   is **live-projection-first** (round-3 codex P0: the header cwd is
   only the projection's INITIAL value, and a populated header can mask
   a later `workspace-root/change` move —
   `working-directory/src/index.ts:129-132,157-175`): the live
   working-directory projection resolves first; the header cwd is the
   fallback only when no live projection exists; `CLAUDE_PROJECT_DIR`
   (`config.projectDir ?? workdir`) follows it.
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
   interception, unavailable-subagent notifications, `TaskCreated`.
   **The worktree invocation route is explicitly EXEMPT** (round-10
   codex P1: the bridge must not gain a generic sessionless early
   return — that route reaches the shared `runPoint` with only a
   signal (`hooks-claude-code/src/index.ts:234-235`), so any general
   skip would recreate the round-9 destructive regression even with
   the invocation site untouched). That route runs byte-identically to
   today on both lanes; the follow-up owns it.
4. **An ordinary hook runs in the session's COMMITTED workspace;
   it is skipped only when the session or its workspace is genuinely
   ABSENT** (round-13 codex P1 + critic: the round-10 text demanded an
   "explicitly assigned" workspace, which Goal 0 no longer distinguishes
   — a session created without a location field has the deployment
   default COMMITTED in its header, and that committed value IS its
   workspace). Ordinary web hook execution resolves the workspace
   through the non-coalescing idiom (`workspace/session-cwd/src/
   api.ts:47-62`), which returns the committed directory — never a
   second process-level fallback. The facade is AGENT-shaped today
   (`resolveSessionCwd(agent)` needs an `Agent` for realm context) while
   the agentless sites hold a `Session`; the underlying `stateOf(session,
   key)` is session-shaped, so the agentless path reaches the projections
   registry through the bridge's own mount context and reads the same
   state — the implementer must NOT invent a second resolution path
   (round-14/15 critic). Skip-with-warn is reserved for
   genuinely absent state: no session at all (the defensive branch
   above) or a null projection with no committed header value. The
   payload constructors' `process.cwd()` fallbacks (`payloads.ts:
   45-54,126-131`) resolve the same non-coalescing value or omit the
   field — one decision point in `runPoint`, not per payload.
   **cwd-inequality assertions are qualified to DISTINCT-workspace
   fixtures** (round-13 codex: asserting `cwd != process.cwd()` is
   meaningless when the session's committed workspace legitimately IS
   the deployment default). Tests: (i) a session created with no
   location field dispatches in the committed deployment default (the
   default-session POSITIVE case, matching Goal 0 test (b)); (ii) a
   session with a genuinely null projection and no header value skips
   with the warn; (iii) two distinct-workspace sessions each dispatch
   in their own, and neither sees the other's marker file.
5. [DEFERRED WITH ITEM 6 ONLY — items 7-8 SHIP] **The worktree seam ships NOTHING in this PR** (round-9 codex P0 +
   critic P1, found independently: the earlier "empty-ID skips with a
   warn" text was a **destructive TUI regression** — today an
   empty-ID invocation DOES dispatch, so a configured hook's veto
   keeps the tree, whereas skipping means no hook output, which
   `tool-git-worktree/src/hooks.ts:104-108` reads as DEFAULT REMOVAL
   and `worktree-exit.ts`/`worktree-isolation.ts` then force-remove
   and delete the branch; codex reproduced both sides on the built
   bridge with a mock shell). The entire worktree seam rework
   (live-Session-by-ID resolution, ownership-gated payload workdir,
   authorization-unavailable result) moves to the follow-up with
   item 6 — NOT item 7 (round-14/15 codex: items 7-8 SHIP). In THIS PR the bridge's worktree invocations run exactly
   as today on BOTH lanes — no code change on that path — and the web
   lane cannot reach it with a live tree at stake because the tool row
   is disabled and Task refuses worktree isolation for every
   definition (Non-goals). The follow-up's seed spec carries the
   before/after veto table so the regression cannot be reintroduced.
6. **Worktree ownership is session-keyed with an exclusive path
   reservation** — [DEFERRED — the LAST deferred item; the block
   following item 6's sub-bullets, i.e. item 7 (the bridge's ambient
   reads) and item 8 (the constructed hook child environment), are
   [SHIPS] — round-14 codex P1: the older "DEFERRED WITH ITEMS 6-7"
   accidentally deferred the in-scope environment fix;
   the text below is the seed spec for that PR, kept verbatim; on THIS
   design's web lane the tool is gated OFF and none of it ships here]
   (round-3 codex P0 + round-4 codex P1):
   `tool-git-worktree` keeps one process-wide `currentSession`
   (`worktree.ts:205-225`) and `ExitWorktree` can release the lock, run
   removal hooks and force-remove the worktree and its branch
   (`src/index.ts:99-107,363-376,407-438`), so on web a session B can
   operate on session A's recorded worktree. The fix:
   - ownership keyed by the **live Session** PLUS an **exclusive
     canonical-path reservation**: the reservation is acquired
     transactionally at the start of every entry path (the three
     adoption paths at `src/index.ts:188-192,254-258,303-308` — two
     sessions racing before either records ownership cannot both win),
     with rollback on failed moves and release on disposal and resume;
   - prompt injection reads only the entering session's record, through
     the per-session section mechanism (`AssembleContext.session`,
     `core/system-prompt/src/index.ts:53-63,787` — converting
     `registerWorktreeCwdContext`'s context-free closure to a
     `(context) => context.session ? lookup(...) : ''` callback);
   - **ownership is verified before every exit, hook and Git
     operation** (the Git executor threads the session-bound policy,
     `src/exec.ts:79-88`, and stops pinning the header cwd — `exec.ts:
     31-35` — following the live projection instead);
   - **Task isolation carries its owning Session** (round-4 codex P0:
     both Task callers supply EMPTY session ids
     (`subagent/task/src/worktree-isolation.ts:210-217,261-266`), and
     absent hook outputs are interpreted as DEFAULT REMOVAL
     (`hooks.ts:99-108` then `worktree-isolation.ts:267-283`
     force-removes and deletes the branch). Task creation and
     settlement thread the actual parent Session — available before
     creation at `worktree-isolation.ts:375-377` — so the hook path
     distinguishes "authorization unavailable" (preserve the tree,
     warn) from "no hooks" (today's default removal), and a plugin's
     veto/replacement hook survives);
   - **Task's separate implementation is covered** (round-5 codex P0):
     Task runs its own Git shell without session policy
     (`worktree-isolation.ts:136-143` — threads the parent Session's
     policy like `exec.ts`), validates the computed path BEFORE the
     creation hook but lets the hook REPLACE it
     (`worktree-isolation.ts:188-190,209-235`) — the reservation is
     (re)acquired transactionally on the FINAL canonical path whenever
     a hook replaces it, and a branch name derived from the original
     slug is re-derived or refused on mismatch — its settlement path
     (`worktree-isolation.ts:273-283`) goes through the same
     ownership-verified removal, and its parent-directory derivation
     (`worktree-isolation.ts:375-378`) follows the live projection /
     the parent session's workspace, never the raw process cwd;
   - **ownership records persist across restarts** (round-5 critic
     risk): the reservation and session-identity record are persisted
     alongside the worktree (a state file inside the worktree's git
     metadata), so a web-server restart does not orphan an on-disk
     tree. A post-restart operation on an unowned-or-stale-identity
     tree **never force-removes**: it preserves the tree and demands
     explicit re-adoption or manual cleanup. **Re-adoption is
     identity-checked** (round-6 critic P2: the record must match the
     entering session's identity/lineage, not merely exist — the
     record sits in the main repo's `.git/worktrees/<name>`, writable
     by any session with write access to that `.git`; a forged record
     cannot re-adopt another owner's tree). Tests: a restart fixture —
     the tree survives, a destructive exit without re-adoption is
     refused, and a forged record does not re-adopt;
   - **the launcher's startup sweep and named-reuse paths join the
     same protocol** (round-6 codex P0, reproduced on a mock Git
     runner — a NEW pre-existing defect, both lanes): the TUI
     launcher's `sweepWorktrees()`
     (`launcher/tui/worktree-lifecycle.mjs:170-179,260-279`) decides
     ownership by directory convention, branch prefix, age, Git lock
     and cleanliness alone — no persisted-owner check — and requested
     `worktree remove --force` + `branch -D` on an old clean unlocked
     convention tree; the named-reuse path
     (`launcher/tui/bin/dsh-cc.js:310-340,369`) runs its reset
     predicate BEFORE locking and requested `reset --hard` on another
     owner's clean tree. Both consult the SAME persistent ownership
     protocol: a tree with a live or re-adoptable owner is exempt from
     the sweep and from named-reuse reset unless the entering identity
     matches the record; Git-lock tolerance
     (`workspace/tool-git-worktree/src/index.ts:291-300`,
     `subagent/task/src/worktree-isolation.ts:227-233`) never reads as
     "unlocked means unowned". Tests: an unlocked stale tree with a
     persisted owner survives the sweep; named reuse of another live
     owner's tree refuses the reset;
   - tests: interleaved sessions (B's enter/exit on A's worktree
     refused with an explicit error; a prohibited cross-session removal
     never reaches the branch delete); racing adoption (the loser
     refuses); Task isolation with a veto hook preserves the tree, and
     with a replacement hook runs the replaced script (and the
     replacement path is reservation-checked).

[SHIPS] 7. **The bridge's own ambient sources** (round-4 codex P1): with
   `config: {}` the bridge defaults `configPath` to
   `$DSH_HOME/hooks.json` (`hooks-claude-code/src/index.ts:143-149,
   168-173`) — on web this is the **server operator's DSH home**, an
   authorized source (the operator controls it like the launch-dir
   `.mcp.json`), so it stays, documented here; the bridge's behavioral
   env reads (`turn-safety.ts:28-30`, `continuation.ts:44`,
   `error-streak.ts:27-29` — stop/continuation/error limits) resolve
   through the SAME provenance-filtered lookup as §4, with
   poisoned-environment regression tests.
[SHIPS] 8. **The executed hook's child environment is constructed, not
   inherited** (round-6 critic P1 — the round-5 promise named no
   mechanism): the dispatch layer builds the hook spawn environment as
   the §4 filtered-lookup base (the same lookup object) plus
   `CLAUDE_PROJECT_DIR` — the hook runner's `options.env`
   (`hook-protocol/src/runner.ts:82-91`, forwarded at
   `dispatch.ts:139`) carries that constructed record, and the bash
   executor's layered `ENV_OVERRIDES + spec.env + dshEnv` merge
   resolves `spec.env` from it (never a raw `process.env` pass-through).
   **Tombstones for excluded ambient names** (round-7 codex P0,
   verified on the pinned runtime: `childEnv()` at
   `subprocess-local/src/spawn.ts:36-53` starts from
   `scrubbedParentEnv()` and overlays the supplied overrides — a name
   merely OMITTED from the overrides is retained from the ambient
   parent; only an explicit `undefined` tombstone removes it): for
   every ambient name the filtered lookup EXCLUDES, the constructed
   env carries that key as an explicit `undefined` tombstone. The
   `dshEnv` layer is NOT touched: the harness reserves it for managed
   `DSH_*` facts (`shell/src/types.ts:104-112`), and the launcher
   consumes `spec.env` (`runner-launch.ts:300-308`) — the filtered
   record rides `spec.env`, never `dshEnv` (round-10 codex P2). The
   harness's own scrubbing policy is retained.
   **A typed adapter carries the tombstones** (round-9 codex P1: the
   pinned shell contract's env type does not admit `undefined` values,
   so the tombstones land in a small in-repo adapter at the
   shell/subprocess boundary rather than a cast at each call site; the
   harness's managed `DSH_*` names keep their existing ownership — the
   adapter never tombstones a managed name it does not understand).
   Test: a launch-`.env`-poisoned variable does NOT reach the hook
   child's observed environment (through BOTH the normal and the
   sandboxed execution paths — round-7 codex), while a
   `user-env`-provenance variable does, and credential-shaped variables
   stay excluded.

[SHIPS] **Tests** (round-4 critic P1: the moved-workspace case is the
fold's core scenario and must be pinned): a dispatch double asserting (a)
`session/disposed` hook cwd == **the session's live projection value**
(== header cwd only when no move occurred; the ≠ process-cwd inequality
holds only in a DISTINCT-workspace fixture — round-14/15 critic: the
default-session positive case is test (i) of item 4), (b) the
sandbox policy resolved with the session (allow W2 write, deny W1
write), (b2) **a session that performed a `workspace-root/change`
after start**: hook cwd AND sandbox root follow the MOVED workspace —
an implementation that kept header-cwd-first fails this test, (c) TUI
unchanged for never-moved sessions: an agent-carrying dispatch
resolves the same workdir as today, (d) the worktree seam: payload
[round-11 critic F4: the older (d) assertion about the worktree seam
is REMOVED from the shipping suite — the route is byte-identical to
today on both lanes and the ownership check moves to the follow-up.
The shipping test asserts the ABSENCE of any change on that route.
Historical text follows for the seed spec:] (historically:
policy verified to authorize the operation (round-4 codex P1:
ownership alone does not grant write to a distinct root — temporary
grants or refusal), a hook during cleanup preserved when authorization
cannot be established (`workingDirectory.get()` coalescing an absent
projection to the deployment dir must not read as an assigned
workspace).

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
   authoritative catalog the Task tool reads (the service's provider
   enumeration surface was already absent on the pinned 0.3.0-rc.4 —
   `SubagentRuntime` exposes `getProvider`/`registerProvider` only —
   so the provider registration served no listing consumer either;
   round-5 critic P2 citation fix: the historical "rc.5" label referred
   to the pre-0.3.0 line and is dropped).
2. `AgentProvider` is deleted along with its `start()`, the
   `SubagentsSeam` no longer needs `registerProvider`/`startActivation`
   faces in the loader, and the loader's devDependency edge on the
   subagent seam shape shrinks accordingly.
3. The actor-contract gate stays — **threaded to the gate that
   actually dispatches** (round-7 codex P1: there are TWO gate feeds —
   the loader's trusted reader
   (`cc-plugin-loader/src/actor-contract-gate.ts:124-140`) and Task's
   own gate (`subagent/task/src/index.ts:293`, its
   `actor-contract-gate.ts:79-101` uses ordinary settings
   registration; `tool.ts:388-392` reads THAT one — a conflicting
   launch-project setting could still influence the web plugin-agent
   persona through it). The Task gate's reader gains the same
   trusted-section mode the loader's uses (user/flag/policy layers
   only — the same `trustedSection` idiom), while the TUI keeps the
   merged-settings behavior. Test: conflicting user/launch-project
   patterns against the resulting child persona on web (the
   launch-project value is ignored) and on TUI (the merged value
   applies).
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
**Owner-specific catalog handles** (round-7 codex P1): with the
provider surface gone, the `getProvider()` duplicate preflight can no
longer detect two plugins contributing the same scoped id — the
shared root registry's unconditional `Map.set`/`Map.delete`
(`agents.ts:235-254,278-289,360-389`) would let either owner's
disposal erase the survivor (the CC and VWA presets standing-mount
together can both contribute definitions). Catalog registrations
carry owner-specific handles, with **equivalent contributions shared
rather than refused** (round-9 codex P1: a blanket refusal would let
one colliding id disable an otherwise healthy CC or VWA mount): an
owner contributing a definition **canonically equal** to the
incumbent's shares it silently and registers its own disposer; only a
GENUINELY CONFLICTING definition is refused, locally, with a named
error and a tally entry — the mount stays loaded and its unrelated
components stay available. Canonical equality compares the PARSED
definition with every execution-relevant field the Task tool consumes
(`preset/claude-code-agents/src/types.ts:76-122` read at
`subagent/task/src/tool.ts:347-385,400-405,438-466`: agentType,
systemPrompt, model, `toolRestriction`, `effort`, `background`,
`ephemeral`, `ephemeralTtlMs`, `autoReleaseMs`, `isolation`) plus the
contributing plugin's provenance — never a hand-picked subset (round-10
codex P1: two identical prompts with different isolation are NOT
equivalent). Non-semantic metadata (description, display order) is
excluded and said so. Disposal is
identity-checked (one owner's disposer never removes another's entry).
Tests: both unload orders, a rescan with CC and VWA mounted together
(catalog stays available after either unloads), and an explicitly
conflicting pair (refused locally, mount alive).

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
2. That lookup replaces **every** ambient read in the MCP and
   plugin-discovery path — all eight identified sites (round-2 critic
   P1-3 + codex): the glue's direct reads (`cc-shell/src/index.ts:265`,
   `mcpSeam.ts:69`), the loader's `substituteEnv`/`collectUnresolvedVars`
   (`cc-plugin-loader/src/mcp.ts:102,120` — the plugin-inline
   `mcpServers` path this design itself enables; the lookup is threaded
   through `mountMcp`'s options), the stdio transports'
   `scrubbedParentEnv()` base (`mcp-client/src/transport.ts:22-29,
   74-77` — filtered base env, not the materialized `process.env`),
   the default config-path resolution's ambient `CLAUDE_CONFIG_DIR`
   (`mcp-config/src/paths.ts:47-57`), Cursor-flavor variable
   interpolation/validation (the cursor prep in the same loader file,
   which interpolates before reaching the seam), the
   **plugin-discovery home** (`resolveClaudeHome()` at
   `cc-plugin-loader/src/discovery.ts:142` reads ambient
   `CLAUDE_CONFIG_DIR` — a launch-`.env` value there redirects which
   plugins load, hence the whole mounted surface; the lookup threads
   into `resolveClaudeHome` and the plugin-manager's `claudeHome`
   resolution), and the **MCP SDK's own default inheritance**
   (`@modelcontextprotocol/sdk` stdio merges `getDefaultEnvironment()` —
   which independently reads `process.env` (`HOME`, `LOGNAME`, `PATH`,
   `SHELL`, `TERM`, `USER` on POSIX; the SDK owns the spawn, so only an
   explicit key override can exclude — round-2 codex reproduced the
   bypass with a real child probe; round-3 critic P1: an undefined miss
   leaves the merge to the SDK and the poisoned value re-enters). The
   transport enumerates the SDK's default-inherited names per platform
   and supplies **each explicitly from the filtered lookup**; a lookup
   miss supplies the empty string with a debug log (a poisoned ambient
   value never re-enters); `PATH`-class names are asserted present in
   the allowed layers before any spawn (a hard failure otherwise —
   never an empty `PATH`); the poisoning test asserts the
   **child-observed value of every default-inherited name** equals the
   filtered expectation).
3. `mcpConfigFiles` explicit lists and plugin-inline `mcpServers`
   (plugin-root declared, workspace-independent) are enabled on web.
4. The launch-dir `.mcp.json` loop runs against the filtered lookup
   only; it remains documented as the server operator's surface.
5. `pluginMcp: false` and `disabledComponents.mcp` survive as kill
   switches (absent = on, both lanes); nothing in the web row sets them.

**A rescan never leaves a stale inline server** (round-10 codex P1: a
rescan disposes mounts synchronously and starts rediscovery
immediately (`ccPlugins.ts:283-300`), while the MCP seam's global
collision check runs BEFORE the pending-release ledger (`mcpSeam.ts:
91-95` versus `124-139`) and the old connection's disposal is awaited
later (`mcp-client/src/index.ts:311-315` — reproduced:
`skipped plugin MCP server "fixture": already registered`, final
registered servers `[]`): the seam awaits a SAME-OWNER pending release
before its collision preflight, and a rescan's failures propagate
rather than being discarded. Test: the sentinel tool executes again
after repeated rescans.

**Tests**: (a) a `.env` poisoning fixture **pinned to a plugin-declared
`mcpServers` entry** (round-1 critic: via `.mcp.json` the old test stayed
green while the loader path leaked): a launch `.env` var does NOT reach
the server's expanded env (HTTP headers/URLs AND the child process's
observed environment — including an **SDK-inherited variable such as
`TERM`**, round-2 codex), while a `user-env`-provenance var does; (b) **inline and
file-backed registrations assert SEPARATELY** (round-9 codex P1: the
two mount through different contexts — plugin-inline through the
glue-supplied context (`mcpSeam.ts:60-61`), file-backed explicitly
through the ROOT (`cc-shell/src/index.ts:269`) — so one shared
expectation conflates them): a plugin-declared `mcpServers` entry
mounts on web **with a FUNCTIONING fixture** (round-7 codex P1: the #502 probe's `process.exit(0)`
command exits before any tool call — the loaded tally increments even
on a no-op or failed activation, `mcp.ts:63-67` +
`mcpSeam.ts:71-105`; the fixture serves a callable sentinel tool and
the probe asserts the tool is VISIBLE and EXECUTED under the admitted
preset, exercising plugin-inline and file-backed servers
independently); (c) `mcpConfigFiles` explicit list mounts with the
same function check; (d) an ambient `CLAUDE_CONFIG_DIR` set by the
launch `.env` redirects **neither config-path discovery nor plugin
discovery** (the discovery-home leg is the round-2 addition); (e) the
hooks sentinel uses an OBSERVABLE command (a file append, not `true`)
and the rules marker is a valid `.mdc` file (`rules.ts:94-115`).

### 5. Fix: plugin rules and `/plugin` management

- **`cc:plugin-rules`** (`cc-shell/src/index.ts:142-153`): the seam child
  + prompt section mount unconditionally (knob `pluginRules` survives,
  unset). Plugin rules live inside plugin roots — workspace-independent
  — so the section is web-safe once mounted. The #502 web row's
  `pluginRules: false` disappears with the row.
- **`/plugin` — OFF on web in this PR** (round-11 re-scope, final): the
  `command-plugin` row is gated off by the web wrapper patch (§1). The
  earlier "read-only management" variant was rejected on evidence: the
  surviving `enable`/`disable` verbs are **settings writes that trigger
  a process-wide plugin rescan** (`cc-plugin-manager/src/toggles.ts:
  34-69`; the manager binds `process.cwd()` at
  `cc-shell/src/ccPluginManager.ts:39-45`), the management reader
  reports a DIFFERENT record universe than discovery
  (`list.ts:53-105` + `merged-state.ts:73-90` versus the deterministic
  homes at `ccPlugins.ts:177-193` and the eligibility-before-precedence
  rule at `discovery.ts:244-284`), and the destructive verb is
  `uninstall` (not `remove`). None of the five component classes needs
  the surface to LOAD plugins — loading happens through the glue (§1).
  Plugin installation, toggling and marketplace management are the
  server operator's business and belong to the follow-up below.
  Probe assertion: the admitted CC-mode session's command list carries
  no `/plugin` entry.

  [DEFERRED — seed spec, none of it ships in this PR] (round-1 critic P1-4 + rounds 4-5 codex:
  the round-1 per-call-cwd text with its header-cwd extraction and
  launch-dir fallback is DELETED — superseded by the unified-authority
  paragraph below): **per-call workspace threading**. The harness
  `CommandInvocation` carries `agent: Agent`; the `/plugin` command
  handlers (`command-plugin/src/index.ts:69` closes over the
  mount-time fiber ctx) extract the **live committed workspace** (the
  working-directory projection, not the header cwd) and pass it as a
  new `cwd` field in each seam method's options;
  `CcPluginManagerSeam` (`command-plugin/src/manage.ts:41-57`) and the
  manager API behind it (`@dsh-cc/plugin-manager`) thread it to the
  project-scope reads and writes that today bind `process.cwd()`
  (`cc-shell/src/ccPluginManager.ts:43`). The manager's own
  missing-cwd-to-`process.cwd()` default
  (`compat/cc-plugin-manager/src/index.ts:105-113`) is REMOVED — a
  missing workspace is never reconstructed by the manager (round-5
  codex). The `/plugin` command's input descriptors (round-7 codex P2
  sharpened): the browser command palette claims a NON-BARE command
  only when it carries an input descriptor
  (`client/ui-commands/src/client/service.ts:359-363`); the harness
  command surface exposes a free-form `hint` and optional attachment
  capability, NOT a structured options schema
  (`interaction/commands/src/types.ts:19-30`). The fix therefore
  ships CONCRETE descriptor text per `/plugin` subcommand (name,
  argument-hint naming the expected arguments — the channel the
  palette actually renders), and the test exercises a real browser
  claim and a `/plugin install <id>` dispatch end to end, not a
  schema-shaped promise.

[SHIPS] **Launch-directory consumers beyond the glue (round-2 codex P0-3)** —
three more shared-body surfaces read `process.cwd()` or launch-relative
paths and must be web-scoped:

- **Saved workflow commands** (`core/tool-workflow/src/index.ts:118`,
  `commands.ts:208-229,312-336`): discovered from `process.cwd()` at
  preset activation — which is session-less (the registry awaits
  `activate()` at registration), so the project leg needs a real
  channel, not a "when a session is present" hope (round-3 critic P1):
  the row's config gains a `projectDiscovery` knob — `'user-only'`
  (the web patch's value: the launch directory contributes nothing at
  activation) or `'per-session'` (project entries resolve and register
  lazily through the session workspace at first invocation, disposed
  with the session); the TUI keeps today's activation-time behavior
  (the default). **The knob governs EXECUTION, not just listing**
  (round-4 codex P0: `commands.ts:261-274` dispatches by name and
  `launch.ts:70-96,153-154` re-resolves that name project-first — a
  user-level command could advertise one script and execute a
  different same-name project script): under `user-only`, named
  execution resolves through the SAME user-only set, and the selected
  entry carries its source identity through dispatch so a later
  same-name project entry cannot shadow it. Tests: same-name user,
  launch-directory and session-project scripts with distinguishable
  execution results — the user entry wins on web in all three.
- **`/learn`** (`session/command-learn/src/index.ts:151-167`): selects
  project history and writes project memory via `process.cwd()` — the
  command binds to the **invoking session's workspace**. **The PROMOTION
  path rides the same resolution** (round-14 codex P1: promotion
  separately calls `ctx.skills.list({ cwd: process.cwd() })` at
  `index.ts:192` when checking whether a learned skill would shadow
  another claimant — a W2 session would select W2 history and write W2
  memory while assessing promotion against LAUNCH-directory skills):
  history selection, memory application AND promotion claimant
  discovery all take the one resolved invocation workspace **and pass
  an explicit scope** (round-16 codex P2: `skills.list({ cwd })` with no
  `scope` reads the GLOBAL layer alone — `skill/src/index.ts:130-132,
  575-587` — so a plugin-contributed skill would be invisible to the
  collision check; the call is `{ cwd: resolvedWorkspace, scope:
  invocation.agent }`). The same applies to the probe's skill lookups.
  Test: a
  promotion candidate whose name collides with a launch-directory skill
  but NOT with a W2 skill succeeds on a W2 session (and the mirrored
  case refuses).
- **Output styles** (`compat/cc-prompt-extras/src/output-styles.ts:
  90-95,115-140`): discovery includes a launch-relative project
  directory — on web, **user-only**, carried by the same
  `projectDiscovery`-style knob on the row's config via the include
  patch (round-3 critic P1: name the knob and the patch, not just the
  policy).

**Task definition discovery resolves the committed workspace**
(round-9 codex P1: the live-projection policy never reached Task's own
discovery — `tool.ts:320-325` and `catalog.ts:158,226` call `cwdOf()`,
which is `agent.session.header.cwd ?? process.cwd()`
(`memory/src/paths.ts:206-208`), so a moved session's defs are stale and
an unassigned session falls through to the LAUNCH directory). The
`tool-task` row's config (same lane channel as §1) gains
`discoveryWorkspace: live`: discovery and catalog generation resolve
the live working-directory projection first, and **suppress the
project leg entirely when no workspace is assigned** (a server session
never inherits a DIFFERENT workspace's agents). Under Goal 0 a session
whose committed workspace IS the deployment default resolves that
directory's agents as its own — the suppression keys on a genuinely
ABSENT workspace (null projection, no header value), not on "the
workspace happens to equal the deployment default" (round-13 critic:
the older parenthetical was true only under the deleted refusal rule).
**Project
discovery is bounded to the authorized workspace root on web**
(round-11 codex P1: the loader walks UPWARD to the filesystem root and
gives project definitions precedence over user ones —
`preset/claude-code-agents/src/discovery.ts:45-55,109-127` — so an
explicit nested workspace with no nearer `.claude/agents` still
inherits the launch directory's agents): `discoveryWorkspace: live`
bounds the project leg's ascent at the resolved workspace root; user
definitions keep their own root. Test: a NESTED workspace with no local
agents and a poisoned ancestor — the ancestor's definitions are never
listed (a same-name test alone can pass when a nearer definition
exists, which is why this fixture has none).

**Resume-pin capture rides the SAME resolution** (round-10/11 codex,
round-11 critic: this fold was claimed and never written): the
background-start path captures foreground and background resume pins
as `request.cwd ?? cwdOf(parent)`
(`subagent/task/src/background-start.ts:295-305,450-460`), and `cwdOf`
falls back to the immutable header plus the process cwd
(`memory/src/paths.ts:206-208`) — a moved parent therefore spawns in
W2 while recording W1 as the child's resume workspace. Under
`discoveryWorkspace: live` the pin capture resolves the live
non-coalescing workspace like discovery does, so the recorded pin and
the spawn workspace agree. Test: a moved parent, both foreground and
background dispatch — the recorded pin equals the spawn workspace, and
a resumed child returns there. Discovery test:
same-name definitions across a workspace move and a poisoned launch
directory — the moved workspace's definition wins, the launch
directory's is never listed.

[DEFERRED — FEED SPEC for the follow-up; NOTHING below until the
**[SHIPS] marker ships in this PR]** `/plugin` unified workspace
authority (round-2/4 codex):
per-call `cwd` threads through the seam's selection paths too, with
**one derivation everywhere** (round-4 codex P0: the earlier
invocation-handler text still extracted the header cwd and fell back
to the launch dir — the workspace-refusal rule this block states
below; the document-wide "refuse a session's admission" rule was
deleted in rounds 12-13 and no longer exists, round-15 critic/codex):
live projection
first (the header cwd is only its initial value), and **a write with
no resolvable workspace is REFUSED with a warn — no launch-dir
fallback anywhere**. Record selection (update/uninstall currently
pick the first matching scope, `update.ts:41`, `uninstall.ts:52`)
selects by canonical plugin ID + scope + **workspace** (the record's
`projectPath`, `install.ts:210-212`), preserving the shared mutation
queue; relative marketplace sources resolve against the invoking
workspace, not the process dir (`marketplace.ts:94-96,239`).
**Marketplace clone refresh is serialized** (round-7 critic P2,
restored per round-8 critic P2: the fold ledger dropped it silently):
`marketplace-update` mutates the shared clone in place
(`interaction/command-plugin/src/manage.ts:167-170`); a refresh racing
an install/update reading `sourceDir` is a torn read. The refresh runs
inside the same cross-process mutation lock as the state transaction —
or clones into a temp directory and renames — so readers never see a
half-refreshed source. Tests:
same-ID operations across two workspaces (disjoint), a mid-session
workspace move (the moved workspace's records are selected), and a
missing workspace (refused). **[These tests ship with the follow-up —
they belong to the deferred surface.]**

[DEFERRED] **Marketplace removal is workspace-preflighted** (round-6 codex P0,
reproduced — a NEW defect under the workspace-qualified record model):
`marketplace.ts:444-460` enumerates every installation of the
marketplace, deduplicates records to a SET OF SCOPES and uninstalls
once per scope — with workspace-qualified records, two project
installations of the same plugin in different workspaces collapse to
one uninstall call, and the surviving workspace retains an
installation whose marketplace source was removed (the guard also
never checks its own project settings). The fix: marketplace removal
**preflights every referencing record across workspaces** and REFUSES
while a foreign-workspace record exists (naming it), unless the
invocation carries an explicit authorized global cascade with
per-record identity validation and transactional failure handling.
The command is web-reachable
(`interaction/command-plugin/src/manage.ts:163-166`). Tests: two
workspaces with project installs from one marketplace — removal from
W1 is refused while W2's record exists; the authorized cascade
uninstalls both and the marketplace.

[DEFERRED] **Installation storage is scope-isolated** (round-5 codex P0 — a NEW
defect, both lanes): the manager's cache destination is derived solely
from marketplace + plugin + version (`install.ts:51-53,139-143`), and
`update.ts:61-72` reuses it, so a project-scope installation of the
same ID and version can **replace the executable files referenced by an
existing user installation** — the record-level scope filter
(`discovery.ts:274-305`) cannot see the mutation, and a web rescan
would execute the changed files through the still-eligible user
record. The fix: cached installations are **content-keyed and
immutable** — an install into a path whose existing contents do not
match the record's content identity is REFUSED (never overwritten);
each (id, version) resolves to exactly one immutable cache entry,
shared across scopes by reference. **The storage contract** (round-6
codex P1 + critic P2):
- **content identity** = a sorted digest of the materialized cache
  directory (file contents and relative paths; symlinks resolved to
  their targets; the `.orphaned_at` lifecycle marker EXCLUDED —
  `install.ts:103-119,127-136` writes it inside unreferenced cache
  dirs today, and it must not break a legitimate reinstall's
  comparison); the digest is recorded in the installation record and
  the cache manifest;
- **legacy migration**: existing records without an identity get one
  computed lazily at first read, with a one-time warning (never a
  refusal — pre-existing installs stay usable);
- **unversioned plugins** (`unknown`, `install.ts:68-82`): the
  content digest IS the identity — each distinct materialization gets
  its own entry, never a shared `(id, unknown)` slot;
- **`update.ts:54-59`'s `upToDate` on version equality alone** gains
  an integrity check (a corrupted cache entry is reported, not
  silently executed);
- **corruption recovery** (round-6 critic P1): a `--repair`/purge
  action evicts an entry ONLY when no live record references it,
  re-deriving content identity from the marketplace source;
- **scope-aware uninstall tombstones** (round-9 codex P1, a
  round-7 residue this document never folded): an uninstall tombstone
  written for a project record must not disable the eligible USER
  fallback of the same id — deletion semantics are scope-aware and a
  project uninstall leaves the user installation executable (dual-home
  regression);
- **exclusive lock acquisition** (round-9 codex P1: the round-8
  prescription said "take a cross-process lock file" without stating
  mutual exclusion): exclusive acquisition (create-exclusive or
  advisory-lock primitive, never last-writer-wins), owner-checked
  release, defined crash recovery (stale-owner timeout + explicit
  takeover record), and ONE lock spanning refresh → source
  materialization → state commit. Race tests: refresh/install,
  install/install, repair/install;
- **marketplace source identity bound to provenance** (round-9 codex
  P1): a project-scope marketplace registration may not replace the
  source a USER installation's update reads — the update resolves the
  marketplace named by the INSTALLATION's provenance, and a conflicting
  same-name marketplace across scopes requires explicit user-scope
  authorization. Test: conflicting same-name marketplaces in two
  scopes, update from each record hits its own source;
- **cross-process publish**: the destination publish is atomic
  (temp-dir + rename), so two manager processes racing to publish the
  same (id, version) converge on one entry. **Cross-process state
  transaction** (round-7 codex P1: the mutation queue is per-instance,
  `index.ts:118-126`; `install.ts:199-215` builds the new record array
  from an earlier snapshot and `state-store.ts:35-41` atomically
  replaces one JSON file — two processes can read, append different
  workspace records, and overwrite each other): installation state
  mutations take a cross-process lock file (the same temp+rename
  discipline on the lock), and removal/repair preflights re-check
  references INSIDE the lock;
- **boot-time integrity** (round-7 codex P1): the integrity check is
  not confined to `update` — rescan-time discovery validates each
  mounted record's cache digest and reports a mismatch loudly (a
  corrupted entry never silently executes at boot);
- **symlink materialization** (round-7 codex P1): the cache copy
  dereferences symlinks (or REFUSES unsupported links —
  `install.ts:139-143` currently copies recursively without a
  dereference flag, so a retained link can observe later source
  changes); the digest is computed over the materialized bytes.
Tests: a same-ID/same-version project install against a mounted user
installation does not change the user plugin's files or behavior
(byte-compare plus a post-install rescan executing the ORIGINAL
code); an `.orphaned_at` marker does not block reinstall; an
`unknown`-version plugin publishes distinct entries per
materialization; a corrupted entry fails the integrity check loudly;
`--repair` evicts only unreferenced entries.

**Tests [SHIPS]**: (a) a plugin with `rules/` renders its text in an
assembled web prompt's `cc:plugin-rules` section; (b) **the `/plugin`
surface is absent** on the web lane — the admitted session's command
list carries no MANAGER-contributed `/plugin` entry and a Remote dispatch of a management
verb returns the unknown-command result (round-11: the row is
disabled, so absence is the assertion — there is no refusal path to
test); (c) a launch-dir saved-workflow file and a launch-dir output
style are NOT visible to a CC-mode web session, while the user-level
entries are; (d) `/learn` from a W-bound session reads and writes W's
history.

### 6. Bundle-level cleanup from #502

`packages/bundle/cc-web/web-additions.cordis.yml`'s unconditional
`cc-shell-glue` row is **replaced by the preset row** (§1): the plugin
layer becomes part of CC mode, matching the TUI. `scripts/generate-web-patch.mjs`
regenerates; the generator's third source now carries the preset row.
The patch-row duplicate scan CANNOT see preset-body rows
(`generate-web-patch.mjs:204-220` scans patch rows only), so the
`cc-shell-glue` double-mount guard is a **static assertion** in the
generator test — the bundle patch carries no `cc-shell-glue` id once
the row moves (round-10 codex P2: the older sentence claimed the
duplicate scan did this). `@dsh-cc/bundle-web` gains the
`@dsh-cc/preset-cc` dependency (lockfile updated), and the
`@dsh-cc/bundle-shell` edge from #502 stays (the glue is still the
bundle's row-mount vehicle through the shared body's include).

### 7. What the user selects

With the mode selected: plugin skills, commands (slash + palette),
settings overlays, plugin agents via Task, plugin hooks (session-scoped
workdir and sandbox), plugin MCP servers, plugin rules, memory,
planning, compaction — the CC surface. `/plugin` management is NOT
part of it on web (round-11 critic F2: the re-scope removed the
surface; the TUI keeps it). With
`standard` selected: the session surfaces none of the cc tree's scoped
registrations (skills, commands, sections, Task plugin-agent catalog) —
the admission-scoped boundary of §1a; the process-scoped residue (root
services, root-mounted MCP connections and their tools) is the
operator's surface, documented above. The #502 probe
(`scripts/web-cc-layer-probe.mjs`) is retargeted to boot the preset and
asserts the same ten groups with the forced skips now **expected
loaded**, plus the admission-boundary assertions — including that the
admitted CC-mode session's tool schema **lacks the worktree tool**
(round-8 critic P2: the gate's central safety claim is otherwise a
green-capable omission — a patch regression re-enabling the row would
pass every listed gate) and that the `isolation: worktree` fixture
agent is refused with the named error — **scoped explicitly**, and the
MCP leg now asserts the FOUR outcomes the mounting contexts imply
(round-15 codex P1, reproduced; round-2 critic's earlier "root-mounted
residue" framing was wrong for the inline case): the boundary leg (no
`mcpServers`) asserts the standard-admitted session's visible skill
catalog, command list and tool schema carry no CC-plugin scoped
surfaces; a second leg with a **plugin-inline** `mcpServers` fixture
and DISTINCT sentinel tool names asserts plugin-inline tools are
visible AND EXECUTED in the CC session and reported as an UNKNOWN TOOL
in the standard session (glue-context scoped); a third leg with a
**file-backed** launch-dir `.mcp.json` asserts its tools are visible and
executed in BOTH admissions (root-mounted — the documented
process-scope residue). Three legs, distinct sentinel names, no shared
expectation.

## Failure modes

- A preset-body row that cannot mount on web is recorded as a BROKEN
  definition, not a hard boot failure (round-10 codex P2: the registry
  records the failure and continues — `agent-preset-registry/src/
  index.ts:159-163`), and the browser filters it from the selector. The
  probe therefore asserts the preset is **present and not marked
  broken** after the web tree settles, and that an admitted session can
  commit the selection — a regression that breaks a body row surfaces
  as a red probe, not a silent absent mode.
- The hooks skip-path (agentless-sessionless) warns per event; a
  misconfigured hook that expected to fire there is visible in the
  server log.
- MCP provenance filtering fails closed: an unresolvable provenance
  record is excluded, not passed through.

## Verification plan

1. **Generator**: committed artifact byte-equality (existing suite);
   entry count updated (the bundle row is replaced by the preset row);
   a **static assertion** that the web bundle patch carries no
   `cc-shell-glue` insert (round-1 critic + round-7 codex P2: the
   patch-row duplicate scan can never see preset-body rows —
   `generate-web-patch.mjs:204-220` scans patch rows only — so the
   guard is the static assertion, stated as such everywhere).
   `packages/preset/cc/package.json` `files:` gains
   `agent.web.cordis.yml` — without it a registry install of
   `@dsh-cc/preset-cc` cannot ship the web body and the include path
   fails (round-1 critic P2).
2. **Focused suites**: settings / plugin-loader / skill-loader /
   cc-shell / cc-web / hooks-claude-code / subagent-task / mcp-config /
   tool-git-worktree / cc-plugin-manager (round-6 critic P2: §2 item 6
   and §5 put their heaviest tests in the last two) — all green
   (`CI=true vitest run <paths>`).
3. **Live boot probe** (retargeted `web-cc-layer-probe.mjs`): boot the
   web profile, select the `cc` preset for a session **through the
   session Remote endpoint** and assert the committed selection is
   reflected back (round-9 codex P2: a registry read is not proof the
   session committed the selection), then the #502 ten assertion groups
   with inverted expectations (components loaded, hooks dispatched with
   the session workspace, one child per plugin-agent delegation,
   provenance-filtered MCP, rules section rendered, and — round-11
   critic F1 — **no MANAGER-contributed `/plugin` entry in the command
   list** (round-16 codex P2: the bare name can legitimately be claimed
   by an ordinary plugin command or a saved workflow —
   `cc-plugin-loader/src/commands.ts:141,166-167`,
   `tool-workflow/src/commands.ts:227-230,277` — so the assertion uses a
   fixture with no such independent contributor, and separately asserts
   the MANAGER SERVICE is absent), matching
   the disabled row rather than the withdrawn surface) plus: the
   standard-mode session on the SAME
   server mounts no CC plugin layer (the mode boundary).
4. **TUI regression**: `smoke:profile-boot` green (the TUI boots the
   same shared body with the provider removal); the Task-tool
   plugin-agent suites green.
5. **Two-workspace**: session A (workspace W1) and session B (W2) on one
   server: hooks resolve their own workdirs; Task discovery and resume
   pins resolve each session's own workspace; a THIRD session created
   with no location field resolves the committed deployment default
   CONSISTENTLY across every surface (Goal 0's invariant — the refusal
   rule is gone: it had no in-repo observation point, round-12
   codex/critic); the `/plugin` project-write clause is REMOVED
   (round-11 critic F3: that surface is deferred with the install
   pipeline); a W1 `.mcp.json` is NOT mounted for B (launch-dir only,
   filtered env). [round-12 codex: the orphaned fragment from the
   deleted `/plugin` clause is removed.]
6. **Real profile**: `dsh web --no-open --port 0` with the user profile;
   the mode selector lists `CC mode`; selecting it loads the fixture
   plugin's surface.
7. **Repo gates**: static set, presubmit five checks on the PR.

## Rollout

Single PR to `next` on top of #502. No settings migration; the
`web-additions` bundle row is replaced in the same release that
introduced it (v0.9.8 has not shipped, so no compat window is owed).
Rollback = revert.
