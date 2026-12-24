# Workspace-isolated MCP servers: serena on the web CC lane

- **Status**: Rev 10 — **CONVERGED** (one seat, operator-authorized roster
  reduction). Critic verdict on this revision: GO (P0=0/P1=0/P2=0) as seat of record.
  Lane ledger: critic delivered every valid verdict from r2 on; the codex seat's valid
  verdicts (r1: 9 findings; r4: 6; r5: 6; r8: 10 — all folded) and receipts
  (anchors 14–16) are complete in this document, with four lane failures after r8
  (3 transport, 1 lock, 1 provider content-classifier kill) — the operator released
  the lane from this design's roster. Grok absent throughout (balance exhausted,
  operator approved). History: r1 codex 9 (B), r2 critic 8 (C), r3 critic 4 (D),
  r4 codex 6 + critic 4 (E), r5 codex 6 + critic 2 (F), r6 critic GO-WITH-P2s (G),
  r7 critic GO (H), r8 critic GO + codex NO-GO 10 folded (I), r9 critic NO-GO 1×P1 +
  3×P2 folded (J). Gates now: the live merge-evidence probe (verification plan 5)
  for the execution-dependent claims, and the landing-time rebase check (rollout 3).
  Analysis pin `next @ 6421b818` (branch has advanced since).
- **Supersedes**: none; **builds on** the web CC mode preset (PR #504,
  `docs/plans/2026-12-20-web-cc-mode-preset.md`), whose Non-goals recorded this exact
  gap: "per-workspace servers need connection isolation upstream."
- **Base**: `next` at `6421b818` (v0.9.8-rc.3 + #502/#504/#505/#506). Serena claims pin
  the locally installed serena 2.1.0 (source root `S` =
  `~/.local/share/uv/tools/serena-agent/lib/python3.13/site-packages/serena`).

## Why

Serena is deployed as a stdio MCP server started with
`serena start-mcp-server --context claude-code --project-from-cwd` (CC-native user
config `~/.claude.json` `mcpServers.serena`, loaded through the cc-shell file-backed
mount loop, `packages/bundle/cc-shell/src/index.ts:230-283`). The stdio child's cwd is
`config.cwd` (`packages/mcp/mcp-client/src/transport.ts:124-130`), defaulting to `''` —
inherit the server process's cwd (`packages/mcp/mcp-config/src/index.ts:40,143,180`).
`--project-from-cwd` activates the **nearest ancestor** containing `.serena/project.yml`
or `.git`, or nothing (`S/cli.py:71`).

On the TUI this is correct: process cwd == session workspace. On the **web profile** one
server process serves many sessions with their own committed workspaces, and the MCP
child inherits the **deployment** directory instead.

### Live evidence (2026-12-22, this deployment)

- Two live serena processes: one rooted at a TUI worktree (correct), the web server's
  instance rooted at `~/.dsh/profiles/web` — the **profile** directory, not any session
  workspace (`pgrep` + `lsof -a -p <pid> -d cwd`).
- A web session on this repository calls `get_current_config` → `No active project. …
  known projects: [… 'dsh-cc', 'dsh-cc', 'dsh-cc', …]`. Symbol tools are **dormant**
  until someone activates a project by hand; the shared global registry
  (`~/.serena/serena_config.yml`, persisted by **every** activation,
  `S/config/serena_config.py:1298-1312`) carries duplicate names; and the same config
  declares `trusted_project_path_patterns: ['**']`
  (`~/.serena/serena_config.yml:217`) — every workspace's activation command would be
  trusted (§4 rule 4 is not hypothetical).

## The two candidate shapes the operator proposed

1. **One serena process, all workspaces mounted into it** (registered projects +
   `activate_project`; or shared over `--transport streamable-http`).
2. **A dedicated serena process per workspace.**

## Options analysis

### Option 1 — shared process + `activate_project`: REJECTED

The active project is **process-global mutable state**; no serena 2.1.0 tool call
carries a project argument. Concurrent sessions interleave activations, after which one
session's *write* tools edit the other workspace's files — the exact cross-session leak
class #502/#504 removed elsewhere.

### Option 2 — process per workspace: ACCEPTED, as a workspace-keyed pool

The only shape with correct state isolation: separate process ⇒ separate active
project, separate crash/domain state, bounded reclaimable resource unit. This document
specifies where the per-workspace fan-out lives and how it stays atomic.

### Option 3 — per-session MCP registration: REJECTED for v1

`serverName` uniqueness is per **app** (`packages/mcp/mcp-client/src/index.ts:41-45,237-239`);
per-session instance names would churn public tool names per session and break the
name-keyed permission classes. No session-scoped MCP mount seam exists in any
composition today.

## Design

### 0. The one sentence

Keep **one stable, composition-owned tool surface** per isolated server, and make the
**connection plane workspace-keyed**: the pool spawns and supervises one pinned
single-project child per workspace; every tool call routes, at execution time, to the
child of the **calling session's committed workspace** — a child that has passed an
**affirmative binding proof** (§3 Layer B) before it may serve.

### 1. Configuration

`McpServerEntry` gains, stdio only (a network transport with `isolation` fails config
validation). The object form is **required** (no string shorthand):

```jsonc
{
  "isolation": {
    "mode": "workspace",
    "homeEnv": "SERENA_HOME",           // REQUIRED — the per-key home env var name
    "expectTools": ["find_symbol"],     // REQUIRED non-empty — Layer A liveness gate
    "maxChildren": 8,                   // live processes: entries + quarantine + bootstrap
    "idleTtlMs": 1800000,               // idle reaping, 30 min
    "acquireTimeoutMs": 120000,         // end-to-end budget per workspace acquisition
    "drainTimeoutMs": 30000,            // bounded pin drain for disconnect/reconnect
    "pinArgs": ["--project", "${workspace}"],   // appended per child; sentinel expands
    "configSource": "${USER_HOME}/.serena/serena_config.yml",  // operator config to copy
    "configName": "serena_config.yml",  // target name inside each home (default: basename)
    "denyTools": ["query_project", "list_queryable_projects", "serena_repl"],  // hard surface filter
    "homeLinks": {                       // READ-ONLY extras only; `contexts` forbidden (§4)
      "modes": "${USER_HOME}/.serena/modes",
      "prompt_templates": "${USER_HOME}/.serena/prompt_templates"
    }
  },
  "toolCallTimeoutMs": 60000            // NEW passthrough (was hardcoded, see §6)
}
```

Rules:
- Absent `isolation` ⇒ today's process-wide behavior, bit for bit. One normalization
  path for `.mcp.json`, `~/.claude.json`, plugin-inline `mcpServers`
  (`mcp-config/src/index.ts:127-186`).
- `homeEnv` **required**: without it every child shares the serena home and persists
  activations into the shared registry concurrently
  (`S/config/serena_config.py:1298-1312`).
- `expectTools` **required non-empty** at configure time: the hard liveness gate
  (REPL-mode collapse fails mount loudly, probe 1). A stanza naming only
  `initial_instructions` would *pass* a collapsed surface — the serena stanza must name
  a real capability (`find_symbol`). `expectTools ∩ denyTools ≠ ∅` is a mount-time
  config error.
- `denyTools` = a **hard surface filter** (Layer A removes these names from the
  registered surface even when the bootstrap child lists them; routed calls to them
  error as unknown). For serena it is **prescribed non-empty** exactly as above —
  §4's ProjectServer channel and the in-child-Python hole are why.
- Argv binding for `pinArgs`: a declared project selector anywhere in the configured
  argv — `--project` token **or** `--project=*` form — is a **mount-time error**
  (ambiguous binding; last-wins precedence would silently defeat the pin); a
  standalone `--project-from-cwd` is **stripped**; each child gets `pinArgs` appended
  **last** (the appended value wins under serena's CLI precedence).
- `configSource`/`configName`: the home builder copies (§3) with §4 normalization.
  **Omitted = intentional defaults (no warn)**; **declared but unresolved ⇒ mount-time
  warn** (missing-configuration detection only; `expectTools` is the surface gate).
- `homeLinks` maps read-only extras only; the key `contexts` is a **mount-time error**
  (a user `claude-code.yml` would override the built-in context and silently disable
  single-project mode — §4 rule 3 and anchor 17's `SerenaPaths` override contract).
- Sentinel rules: `pinArgs`/`configSource`/`homeLinks` values bypass load-time
  `expandEnv` (`mcp-config/src/index.ts:169-186` throws on unset `${...}`). The pool
  expands `${USER_HOME}`/`${DSH_HOME}` everywhere, and `${workspace}` **only inside
  `pinArgs`** — a `${workspace}` anywhere else is a mount-time error.
- The serena deployment stanza is exactly the example above
  (`pinArgs`/`homeEnv`/`configSource`/`expectTools`/`denyTools`); the schema never
  hardcodes serena's paths.

### 2. Routing at execution time — two call paths, one acquisition function

Every tool-body dispatch runs inside the fork's execution-identity async-local
(`packages/core/tools/src/current-execution.ts`), and bridged tool bodies ride the same
pipeline (`tools.ts:250-278`); the agent loop supplies `agent` on every batch input
(harness `packages/core/agent-tools/batch.ts:55,68`, critic-verified), web lane
included. The acquisition function, implemented once in the pool against
`@dsh-cc/session-cwd` (`packages/workspace/session-cwd/src/api.ts:47-62`; same idiom as
the shipped `resolveHookWorkspace`):

```
workspaceFor(agent)  := live workingDirectory projection (string)  → mid-flight moves followed
                      | committed session header cwd (fallback)     → #504 Goal 0 semantics
                      | projection null                              → genuinely absent: fail closed
                      | agent undefined / service absent             → fail closed
```

**Never** `process.cwd()`; fail-closed errors name server + reason; no entry is created.
(A no-explicit-location web session is *not* fail-closed: the harness committed the
deployment default as its workspace — #504 Goal 0 — and it routes to a child rooted
there.)

Two caller classes reach it:
- **Bridged tool bodies**: `currentToolExecution()?.agent` → `workspaceFor`.
- **The internal registry API** (`registry.ts:47,198`): `callTool` gains an optional
  caller context `{ agent }`. The sole consumer besides bridged tools is
  diagnostics-on-write (`packages/interaction/lsp-on-write/src/diagnostics.ts:57`),
  dispatched from `tools/post-execute` **outside** the identity wrapper
  (`core/tools/tests/current-execution.spec.ts:90`) — it passes the agent from its own
  past execution (`wiring.ts:66` has it). Contextless calls on an **isolated** server
  fail closed; on non-isolated servers the argument is ignored. (The registry path
  accepts raw tool names; it applies the same §5 fingerprint check **and the same
  `denyTools` hard filter** as bridged calls — the filter is the security boundary
  for the deny trio, so it binds this path too.)

The rest of the registry's `McpConnectionControl` surface is specified for isolated
servers: `status`/`list` unchanged (composition-level); **`disconnect()` = full
teardown** — stop admission (§3a.8), perform a **bounded pin drain**
(`drainTimeoutMs`), retire every entry per §3a.2–3 (tombstones and quarantine persist
on the accounting owner), cancel every waiter, dispose the Layer A surface;
**`reconnect()` = `disconnect()` semantics first** (admission stops, pins drain —
hold-out pins at the drain deadline have their in-flight calls errored and their
entries force-retired through the supervisor; no call is silently re-routed), THEN
dispose the old Layer A generation **before** re-registering (occupied names,
`defer.ts:50`), THEN re-run the bootstrap against a fresh entries map. **Write
indeterminacy is stated, not hidden**: an errored hold-out call's underlying write
may be absent, partial, or fully applied (serena's symbol edits are plain file
writes; only its YAML saves are atomic, `S/util/yaml.py:221-241`) — the error text
says exactly that, and a retrying caller must re-read the target before retrying.

### 3. Three layers: surface / pool / executors

- **Layer A — surface owner (one per isolated server, composition-scoped).** At
  activation (`deferStartupConnect` semantics) run **the one home builder** (below) for
  the scratch home (`$DSH_HOME/mcp-homes/<serverName>/_bootstrap/`), spawn ONE
  **bootstrap child** in a scratch project dir with `pinArgs` expanded
  `${workspace} → $DSH_HOME/mcp-bootstrap/<serverName>/`, run `tools/list`, assert
  `expectTools` ⊆ surface (missing ⇒ mount fails loudly), apply the `denyTools` hard
  filter, run **the binding proof** against the scratch dir (below — wrong/absent
  activation or lost single-project mode fails mount loudly), register the one static
  tool generation (`tools.ts:261,270`), then **kill the bootstrap child** (budget 60 s;
  failure ⇒ skip-with-warn mount failure). The surface is rebuilt only on
  dispose/HMR/`reconnect()` — never per workspace. **The bootstrap child is itself an
  accounting-owner reservation** under the key `_bootstrap`: single-flight, counted
  against `maxChildren`, retire per §3a.2–3 with a `_bootstrap` tombstone on failed
  termination (round-5 codex P1-4).
- **The one home builder** — used for the bootstrap home and every per-key home alike:
  1. `mkdir -p` the home (`$DSH_HOME/mcp-homes/<serverName>/<hash(wsKey)>/`; bootstrap
     key `_bootstrap`); homes **persist across sessions for memories and logs**;
  2. build the new `configName` content in a **staging file**
     (`<home>/.staging-<generation>`) and **atomically rename it into place** at the
     generation-fenced commit point (§3a.8a) — a torn generation never leaves a
     half-written config behind, and stale staging files are GC'd by prefix;
     **copy `configSource` with config normalization** (§4 rules 1–4), never a
     symlink (§4's `os.replace` rule);
  3. create `homeLinks` symlinks (read-only extras only; `contexts` mount-error);
  4. pass `homeEnv=<home>` in the child env.
- **Layer B — the pool (one per isolated server).** `Map<wsKey, Entry>`; each entry owns
  one **transport-only supervisor** (reconnect/backoff; never touches shared
  registries) plus a connect-time capture of per-tool **schema fingerprints** (§5) and
  **the binding proof**:
  - **Binding proof (mandatory before `ready`)**: call `initial_instructions` and
    require an `<active-project>` element whose path, realpath-resolved, equals
    `wsKey`. Absence or mismatch (activation failed and the server continued into
    multi-project mode — `S/agent.py:688-696` logs and serves anyway; a selector
    precedence slip; a broken custom context that dropped single-project) ⇒ the
    entry is removed with the §3a.9b semantics and the call errors with the failing
    proof text. **The proof depends on `initial_instructions` being exposed** — an
    operator `excluded_tools` entry naming it makes every isolated mount/child fail
    closed at the proof step; that failure class is reported distinctly ("proof
    tool excluded" vs "proof failed") so the operator sees the config change to
    make. This is the affirmative check that closes "handshake + tool list
    looks fine while the binding is wrong" (round-8 codex P1-1; live receipts anchor
    17).
  - `wsKey` = canonicalized (absolute, symlink-resolved) committed workspace — the
    same realpath basis the proof compares against (serena prints realpaths:
    `/tmp/x` pins surface as `/private/tmp/x`, anchor 17).
  - Children spawn lazily on first routed call; exhaustion marks the entry closed and
    calls error naming the workspace. MCP **resources/prompts** bridging skipped
    (closes over a single client, `resources.ts:102,138`).
- **Layer C — executors.** Registered tool bodies: resolve workspace (§2) →
  `pool.acquire(wsKey, signal)` → fingerprint-check the called tool against the
  surface generation (§5) → call on that entry's client with `toolCallTimeoutMs`.

#### 3a. Pool lifecycle contract (atomic, no await in critical sections)

Entry states: `connecting | ready | retiring | closed`. Quarantined children, per-key
**tombstones**, capacity counters, and the **generation counter** live on the
**accounting owner**, which is **app-scoped** (a per-app record keyed by `serverName`
off `ctx[Context.root]` — the same ownership pattern as the namespace reservations,
`packages/mcp/mcp-client/src/index.ts:41-45`), so the accounting also survives a
**same-name remount** (plugin rescan disposes the instance fiber; the new fiber
inherits counters/quarantine/tombstones; an unconfirmed child is never orphaned
across remounts — round-8 codex P1-4). **Exit observation and kill-ladder
continuations live on the app-scoped owner, never on the disposable instance fiber**:
each quarantined child's process-exit listener and its §3a.3 grace→SIGTERM→SIGKILL
ladder are registered as non-fiber handles against the record itself, so a rescan
disposing the fiber mid-ladder cannot strand a tombstone or cancel an escalation
(cordis fiber disposal cancels fiber effects — round-9 critic P1); a remounting
instance **re-arms** listeners/ladders for every inherited quarantine entry at mount.
Instances release the record only when the
name has no live reservation AND the record is empty (no quarantine, no tombstones);
the release check and a remounting instance's claim are **one synchronous step on the
record** (mirroring the `ctx.effect` namespace-reservation pattern), so a release can
never interleave an in-flight claim.
Invariant: `entries(alive) + quarantine ≤ maxChildren`, evaluated in the synchronous
reservation step; the `_bootstrap` reservation counts as one.

1. `acquire(key)` — synchronous first: admission open, generation captured. Existing
   `ready`/`connecting` entry ⇒ pin++, share its promise (single-flight per key).
   **A tombstone for that key** ⇒ queue behind it under the
   `acquireTimeoutMs`/signal budget — never a second child for one key while another
   is alive-but-unconfirmed. Absent both ⇒ capacity step; full ⇒ victim step; **no
   victim** ⇒ queue on pin-release/quarantine-exit, same budget, error naming the
   workspace when it dies.
2. Victim selection: `ready` entries with pin==0, LRU order. Mark `retiring`, **remove
   from the map by identity**, **insert into quarantine**, **lay the key's
   tombstone** — all in the same synchronous step.
3. Confirmed-close accounting: capacity frees and the tombstone lifts only on the
   child's **process-exit event** (`connection.ts:484-492` shows close settles several
   promises and merely logs incomplete shutdown). After a 5 s dispose grace (the SDK's
   two 2 s periods + event budget) without exit ⇒ SIGTERM → SIGKILL; the child keeps
   counting and its tombstone keeps blocking until exit is observed. A timeout never
   frees a reservation, never authorizes a duplicate.
4. Waiters honor caller `signal` and one end-to-end `acquireTimeoutMs` covering
   tombstone waits, victim-close waits, no-victim queuing, child start, MCP handshake,
   **and the binding proof**.
5. `idleTtlMs` reaper walks ready/pin-0 entries through the same retire path.
6. Per-key reconnect windows (supervisor alive, child down): routed calls **fail
   immediately** with a retryable error ("server X workspace Y reconnecting"). A
   `tools/listChanged` from a child **suspends dispatch** on that entry until the
   supervisor's re-list completes and the §5 fingerprints refresh (calls wait inside
   the same budgets; serena emits none today, so the guard is also exercised by
   artificially bursted fixtures).
7. **Pool replacement (`/mcp disconnect|reconnect`)**: §2's drain makes every entry
   pin-0 or errored first; then every entry retires per steps 2–3 and the entries map
   discards; quarantine, tombstones, counters, and the generation counter are
   **inherited by the new generation unchanged** (and by the app-scoped owner across
   remounts).
8. **Generation fence and admission control**: the accounting owner carries a
   monotonically increasing generation counter. **Teardown starts by synchronously
   incrementing the generation and closing admission** (subsequent `acquire` fails
   fast until the new generation opens). Every asynchronous continuation that could
   mutate the entries map, alter a live home, or register tools — a waiter waking on
   a tombstone/pin-release/exit event, a creation completing after the handshake, a
   supervisor's reconnect timer firing, the `idleTtlMs` reaper walk, a supervisor's
   backoff/exhaustion callback, **a home-build staging commit or spawn** — **compares
   its captured generation to the current one** and aborts without pool-state
   mutation on mismatch. Waiters queued at increment time are **cancelled
   immediately** with a "pool replaced" error; the discarded generation's timers and
   in-flight builds are cancelled in the same synchronous step. **Accounting-owner
   bookkeeping is deliberately NOT fenced**: process-exit events of old-generation
   children always release capacity and lift tombstones — they serve the current
   generation's invariant (§3a.3), and fencing them would strand reservations
   forever.
8a. **Preparation identity**: everything before `connecting` (staging dir creation,
   config copy/normalize, `homeLinks`) shares the entry's reservation identity.
   Generation fences sit at the two commit points: **renaming staged content into the
   home** and **spawning the child** — never in the middle of a build. **The generation
   check and the initiation of each commit are one synchronous step** (the JS event
   loop then makes interleaving impossible — no torn commit can occur between fence
   and effect). A fence hit
   cancels the build and removes the staging dir. A torn build can never touch a
   home (staging is generation-named).
9. **Creation-failure cleanup, three classes**:
   - **No process created** (spawn throws — ENOENT, permission, …): release the
     reserved capacity slot synchronously, reject waiters with the spawn error,
     remove the `connecting` entry by identity. No tombstone is laid; an earlier
     same-key tombstone is untouched.
   - **Process created, startup fails** (handshake timeout, pin-activation failure,
     **binding-proof failure**, early crash): the entry retires per rules 2–3
     (quarantine + confirmed exit), waiters error, the tombstone holds until process
     exit.
   - **Preparation fails or is cancelled** (builder error, fence hit): clean the
     staging dir, release the reservation synchronously, reject waiters; no entry is
     created, no tombstone is laid.

### 4. Project pinning and the cross-workspace state ledger

Each child: `cwd = wsKey`, argv gets `pinArgs` (`--project <wsKey>` for serena), env
gets `homeEnv` from the home builder. Pinned-path startup activates exactly the
committed workspace — verified non-interactive under `--context claude-code`
(`S/agent.py:688-695`; `S/config/serena_config.py:1327-1359`; probes 1–2), with the
upward ancestor walk (`S/cli.py:71`) bypassed by construction, and the activation
**proven** per child by §3's binding proof (activation errors continue into
multi-project serving — `S/agent.py:688-696` — which is why the proof, not the
exit code, is the gate).

- **Single-project mode**: a pinned child removes `activate_project` and
  `get_current_config` from its surface (`S/agent.py:845-863`, probe-verified).
- **Config normalization in the copy (mandatory, four rules)**:
  1. **`projects: []`** (round-4): `SerenaConfig.from_config_file` iterates every
     registered path and calls `ProjectConfig.load`, which *saves* incomplete
     project configs (`S/config/serena_config.py:1105,744`) — a verbatim copy lets a
     W1-pinned child rewrite W2's `.serena/project.yml` at startup (codex's
     instrumented foreign-save probe, anchor 14).
  2. **`query_project`/`list_queryable_projects`/`serena_repl` hard-denied
     (`denyTools`, §1)**: the strip does NOT close the query channel: for *symbolic*
     tools the tool forwards to the shared **ProjectServer** before consulting the
     local registry (`S/tools/query_project_tools.py:56-68`), and that server
     instantiates its own agent from the **default-home config (full operator
     registry)** with a shared localhost port and copied auth secret
     (`S/project_server.py:76,132-135,215-227`) — codex's empty-registry probe
     returned a foreign symbol (anchor 15). The tools are `ToolMarkerOptional` —
     exposed under any deployment enabling them (both seats verified: a pinned
     single-project child exposes all three plus carries `SINGLE_PROJECT: True`,
     anchors 15–16). `serena_repl` joins for a worse reason: it executes **arbitrary
     Python inside the child** (`S/tools/repl_tools.py:12-65`), which no strip, pin,
     or project mode can contain.
  3. **`contexts` home-links forbidden; effective-context integrity by proof**: a
     user `contexts/claude-code.yml` overrides the built-in context
     (`SerenaPaths.user_contexts_dir` precedence, anchor 17) and could drop
     `single_project: true`, defeating the tool-surface guarantee — forbidden
     outright at mount (§1), with the binding proof's missing-`<active-project>`
     signature as the runtime backstop.
  4. **Trust and backend pinned**: the copy rewrites
     `trusted_project_path_patterns: []` — the operator's `['**']`
     (`~/.serena/serena_config.yml:217`) would let every workspace's
     `.serena/project.yml` fire a **shell activation command** at child startup
     (`S/agent.py:1464-1500`, `is_trusted` gate; round-8 codex P1-2; on a shared
     server that is a code-execution vector, not a trust convenience) — and forces
     `language_backend: LSP`: the JetBrains backend matches IDE instances by
     case-folded path suffix and resolves `<ext:…>` external files
     (`S/jetbrains/jetbrains_plugin_client.py:242`,
     `S/jetbrains/jetbrains_backend.py:81-89`; round-8 codex P1-3b). Serena 2.1.0's
     default backend for the `claude-code` deployment is already LSP; the rule is a
     pin, not a behavioral change.
  5. **Residual, stated explicitly (accepted, not hidden)**: `rename_symbol`'s LSP
     WorkspaceEdit application does not re-verify that every returned edit target
     stays under the project root (`S/code_editor.py:346`; round-8 codex P1-3a).
     The bridge cannot see serena-internal edit targets, so process isolation cannot
     close this; it is the same trust class every TUI serena already runs under
     (the language server is wholesale-trusted inside the project). It is recorded
     as an **upstream serena containment ask**, and Goal 2's boundary text scopes
     the guarantee accordingly: serena's *configuration-driven* channels are all
     closed; LS-behavioral fidelity is upstream's. An operator who needs the stricter
     boundary adds `rename_symbol` to `denyTools` — the stanza supports it, the doc
     recommends it only until the upstream check lands.
- **Per-key homes, copy-not-symlink**: serena persists the registry via
  `os.replace(tmp, path)` (`S/config/serena_config.py:1394-1420`;
  `S/util/yaml.py:221-259`), and POSIX rename replaces the symlink itself with a
  regular file (anchor 13). Copy-on-spawn yields: (a) registry/memories writes stay
  per key — the shared `~/.serena` stops accruing web-session registrations; (b) each
  spawn sees the operator's file **as of that spawn** — edits propagate on next
  spawn (TUI-parity); (c) bootstrap and children run the same builder. Homes persist
  across sessions for **memories and logs**; the registry file is refreshed
  (normalized) per spawn by design.
- **`homeLinks` = read-only extras only** (`modes/`, `prompt_templates/`; never the
  config file, never `contexts/`, never writable `memories/`). Language servers live
  under `~/.solidlsp` — outside the home, unaffected.
- **Fresh workspaces**: pinned startup auto-generates project config asynchronously
  (`S/config/serena_config.py:424-475`) and writes `.serena/project.yml` into the
  workspace — the same mutation a first TUI launch performs.
- **The promised boundary** (Goal 2): serena's *configuration-driven project state* —
  the active project and every path its tools resolve through config/registration —
  is confined to the calling session's committed workspace subtree; the
  `rename_symbol` LSP-edit fidelity is the single named exception (rule 5). Nested
  workspaces (`W2 ⊂ W1`) behave like the session's own FS tools: W1's child covers
  W2's paths by containment. Filesystem escapes *below* the project abstraction
  (symlinks, `S/project.py:359`) are the platform FS-policy domain — out of scope,
  stated so nobody mistakes process separation for a sandbox.

### 5. Surface divergence policy (no equality claim; fingerprint guard)

The composition surface is Layer A's list, taken from the config **as of mount**
(snapshot C0), minus `denyTools`. Divergence sources and their handling:
1. **Per-workspace project config** (`excluded_tools`, read-only): the child fails
   the call with serena's own error, verbatim.
2. **Added/removed tools after operator edits** (child reads Cn ≠ C0): a removed tool
   fails at the child with its MCP "unknown tool" error; an added tool is simply
   absent until the next mount/`reconnect()`.
3. **Same-name changed schema** (codex's fixture: surface default `unit: m`, child
   `unit: ft`, call `{}` returned `ft` silently): **rejected before forwarding**.
   At connect each entry captures per-tool schema fingerprints from the child's
   `tools/list`; Layer C (and the §2 registry path) compares the called tool's
   fingerprint against the surface generation's and closes the call with an error
   naming tool + workspace + "surface snapshot differs — `/mcp reconnect`
   refreshes" on **any** mismatch. The guarantee covers the last completed re-list:
   a `tools/listChanged` suspends dispatch on that entry until fingerprints refresh
   (§3a.6); changes the server has not yet signalled are unknowable by any client
   and outside the promise.
4. Serena's own signatures are stable in practice; the guard exists so the policy
   never rests on that luck. Language-server readiness is **not** gated beyond the
   binding proof: initial symbol calls on huge repos queue behind serena's own
   startup work and can time out at the bridge (`toolCallTimeoutMs`) — retryable,
   read-only-safe errors; the acquisition budget covers spawn+handshake+proof, the
   request budget covers the call (§6).
Re-registering the shared surface per workspace/config-version would thrash the
model-facing schema — structurally unresolvable; pinned surface + deny filter +
fingerprint guard + call-time honesty is load-bearing and keeps permission classes
(`mcp__serena__*`) stable.

### 6. Failure modes

| Failure | Behavior |
| --- | --- |
| Workspace deleted before first call / pin-activation failure | Startup failure class (§3a.9b): the entry retires to quarantine; the call errors naming the workspace; waiters error; an earlier tombstone persists until its own exit. Spawn-none (ENOENT) releases synchronously (§3a.9a); builder failure cancels with staging cleanup (§3a.9c). |
| Binding-proof failure (wrong/absent `<active-project>`) | Entry never becomes ready; §3a.9b semantics; the error carries the proof text — no surface, no routed calls (§3). |
| Bootstrap child fails / `expectTools` misses / proof fails | Mount fails loudly via skip-with-warn; no partial surface; the `_bootstrap` reservation retires per §3a with its tombstone. |
| `configSource` declared but unresolved | Mount-time warn (missing-configuration detection); `expectTools` + binding proof remain the gates (§1). |
| Workspace `project.yml` carries an activation command | Never trusted (`trusted_project_path_patterns: []` in every copy): serena logs a skip warning and serves normally (§4 rule 4). |
| `contexts` in `homeLinks` / broken custom context | Mount-time error (§1); a runtime drop of single-project would fail the binding proof anyway (§3). |
| Plugin rescan remounts the server name | App-scoped accounting owner inherits counters/quarantine/tombstones; unconfirmed children stay accounted (§3a owner rule). |
| Child crash loop in one workspace | Entry supervisor exhausts; that workspace's calls error; other keys unaffected. |
| Cap full, no victim | Waiters queue on pin-release/quarantine-exit under `acquireTimeoutMs`, then error naming the workspace (§3a.1). |
| Same-key acquire during graceful close | Tombstone blocks a duplicate child until process exit (§3a.1,3). |
| Victim close hangs | Quarantine + SIGKILL; quarantined processes keep counting and holding tombstones (§3a.3). |
| `/mcp disconnect\|reconnect` with in-flight calls | Admission closes and pins drain bounded (`drainTimeoutMs`); hold-out pins error **with the write-indeterminate wording** (§2), entries force-retire; stale waiters/builds cancel via the fence (§3a.7–8a). |
| Timed-out/aborted write call | Same write-indeterminate wording (absent/partial/applied — the SDK rejects locally while serena's executor may keep running, `S/task_executor.py:82-116`); subsequent calls on the live entry queue behind the running task (serena serializes); retirement always goes through §3a's kill ladder. |
| Call routed during a reconnect window | Immediate retryable error naming server + workspace (§3a.6). |
| Schema drift after operator edit | Same-name fingerprint mismatch ⇒ closed error with reconnect hint (§5); added/removed tools surface as visible errors; `tools/listChanged` suspends dispatch until refresh. |
| First call on a large repo | Spawn+handshake+proof fit in `acquireTimeoutMs` (120 s) or error retryably; LS boot queues inside serena behind the request budget (`toolCallTimeoutMs`, 60 s) — initial calls may time out retryably (§5.4). |
| Nested workspaces | Each child pins its own committed workspace; `W2 ⊂ W1` ⇒ containment coverage (§4). |
| Operator enables serena optional tools | `denyTools` keeps the trio off the surface regardless (§1/§4). |
| Operator sets a metadata folder template | The copy normalizes it to in-project `.serena`; identical basenames cannot alias (§3 builder). |

### 7. Goals

1. A web CC session's serena tools resolve against that session's own committed
   workspace — **provably** bound (binding proof), live on first use, no manual
   activation.
2. Cross-workspace reads **and writes through serena's configuration-driven channels
   are structurally unreachable** (pin + per-key home + normalization + deny trio),
   with the single named upstream exception (`rename_symbol`, §4 rule 5) and the
   boundary stated honestly at the workspace subtree.
3. Zero behavior change for **non-opted-in** servers on either lane (critic-verified:
   no `isolation` ⇒ existing path, bit for bit). The **opt-in** TUI delta is exactly
   four visible changes: the transient bootstrap child at mount, the deny trio
   absent from the surface, per-home memory visibility starting empty (operator
   global memories no longer shared — §4), and lazy first-call spawn latency.
4. No harness upstream changes: `mcp-config`, `mcp-client` (layers, pool, app-scoped
   accounting, registry caller context), `lsp-on-write` (passes its agent) are all
   dsh-cc packages. The one serena-side containment ask (`rename_symbol`) is an
   upstream follow-up, not a blocker (§4 rule 5).
5. Bounded operator surface: one opt-in object, two required fields, five numeric
   knobs, small optional lists.

### 8. Non-goals

- Shared-process multi-project mode (Option 1) in any form.
- Per-session (rather than per-workspace) children.
- Session-workspace `.mcp.json` file discovery (still the #504 non-goal).
- Filesystem sandboxing below the project abstraction (symlink escapes), and
  containment enforcement *inside* backend edit application (upstream serena work,
  §4 rule 5).
- Sharing serena **global** memories across workspaces (that sharing is the round-1
  leak; `homeLinks` is read-only-extras only and memories are not linkable at all).
- Hosting or shadowing serena's shared **ProjectServer** (the channel is closed by
  the `denyTools` filter — §4; standing one up is out of scope).
- The JetBrains language backend (excluded by the normalization pin, §4 rule 4).
- Per-workspace or per-config-version surface re-registration (§5).
- V2 on demand only: eager spawn on `session/created`; pool metrics.

## Self-check anchors (Rev 9)

Against `next @ 6421b818` and installed serena 2.1.0:

1. Child cwd from `config.cwd`, `''` default — `mcp-client/src/transport.ts:124-130`,
   `mcp-config/src/index.ts:40,143,180`.
2. `serverName` per-app uniqueness — `mcp-client/src/index.ts:41-45,237-239` (the same
   app-root ownership pattern the accounting owner reuses).
3. Execution identity carries `agent`; agent per batch input; post-execute outside it —
   `core/tools/src/current-execution.ts`; harness `core/agent-tools/batch.ts:55,68`
   (installed checkout); `core/tools/tests/current-execution.spec.ts:90`.
4. File-backed mounts process-wide — `cc-shell/src/index.ts:230-283`; rescan dispose
   + remount seam `cc-shell/src/mcpSeam.ts:150-215` (the app-scoped accounting
   owner's motivation).
5. Projection-first resolution precedent — `hooks-claude-code/src/session-workspace.ts`;
   `workspace/session-cwd/src/api.ts:47-62`.
6. Supervisor re-registers on shared ctx; close settles multiple promises —
   `mcp-client/src/connection.ts:235,301,484-493`; registry control surface
   `registry.ts:47,60-65,198`; solo registry caller `lsp-on-write/diagnostics.ts:57`,
   agent available `wiring.ts:66`.
7. Tool list/build/swap; per-request timeout — `mcp-client/src/tools.ts:161,261,270,304,310,424`; ToolSearch name rejection `defer.ts:50,53`.
8. Serena: registry persistence on activation `S/config/serena_config.py:1298-1359`;
   non-interactive pinned activation `S/agent.py:688-695` **and its error-continue
   behavior `:688-696`** (activation failure logs and serves multi-project anyway —
   the binding proof's necessity); single-project tool removal `S/agent.py:845-863`;
   global-memory home scope `S/tools/memory_tools.py:24,69,81,96`,
   `S/memories/memory_manager.py:189`; atomic config write destroys symlinks
   `S/config/serena_config.py:1394-1420`, `S/util/yaml.py:221-259`; registry key
   required `:1106-1108`; activation command gate `S/agent.py:1464-1500` +
   `activation_command` config `S/config/serena_config.py:339-340,603-610,667-668`;
   default-home operator trust `['**']` `~/.serena/serena_config.yml:217`; ProjectServer
   self-registry + shared port/secret `S/project_server.py:76,132-135,215-227`;
   symbolic forward before local lookup `S/tools/query_project_tools.py:56-68`;
   optional `serena_repl` arbitrary Python `S/tools/repl_tools.py:12-65`; metadata
   template `S/config/serena_config.py:302,932-942,1500-1545`; project memories under
   the resolved folder `S/project.py:53-63`; JetBrains suffix match + external files
   `S/jetbrains/jetbrains_plugin_client.py:242`, `S/jetbrains/jetbrains_backend.py:81-89`;
   user-context override contract `SerenaPaths.user_contexts_dir` docstring;
   language servers outside the home (`~/.solidlsp`); upward walk `S/cli.py:71`;
   symlink escapes `S/project.py:359`; `rename_symbol` edit application
   `S/code_editor.py:346`; executor thread survives local cancel
   `S/task_executor.py:82-116`.
9. `expandEnv` throws on unset `${...}` — `mcp-config/src/index.ts:169-186`.
10. Web-lane dormant serena receipts — "Live evidence" above.
11. **Probe 1 (author)**: `--project <fresh dir>` + FRESH empty home: non-interactive
    start, surface `["initial_instructions","serena_repl"]` only — REPL collapse.
    Scratch script `packages/mcp/mcp-client/.scratch-serena-pin-probe.mjs`
    (delete before PR).
12. **Probe 2 (author)**: operator config present: 14-tool single-project surface
    (`activate_project`/`get_current_config` absent; `find_symbol` present),
    non-interactive activation, `rootPath = pinned dir`.
13. **Probe-2 artifact audit**: home config created as symlink ⇒ now a 15 275-B
    regular file; shared config has zero probe entries (why copy-not-symlink).
14. **Round-4 seat evidence**: codex's instrumented `foreign_save_calls:
    ['/private/tmp/serena-pin-probe/projA/.serena/project.yml']`
    (`S/config/serena_config.py:1105,744`); critic's `query_project` trace and the
    activation list-consultation.
15. **Round-5 seat evidence**: empty-registry symbolic `query_project` returned a
    foreign symbol through the mocked ProjectServer endpoint; `$projectFolderName`
    metadata template aliased two workspaces; schema-drift fixture returned `ft`
    silently.
16. **Round-7/8 seat evidence (both, independently reproduced)**: a pinned
    single-project child with `included_optional_tools` expanded exposes the 14
    standard tools **plus the deny trio** while `SINGLE_PROJECT: True` — the
    single-project label alone does not gate them.
17. **Binding-proof channel (author, live)**: `initial_instructions` ends with
    `<active-project>The project with name 'projA' at /private/tmp/… is activated.
    Active language servers: python. …</active-project>` — an affirmative,
    realpath-canonical activation receipt per child (§3 Layer B); serena prints
    realpaths, so the comparison basis is wsKey-realpath by construction.

## Verification plan

1. **Unit (mcp-config)**: object form + `homeEnv` + `expectTools` required; network
   rejected; argv selector rules (`--project` token AND `--project=*` mount errors;
   `--project-from-cwd` stripped); `${workspace}` confined to `pinArgs`;
   `expectTools ∩ denyTools` mount error; `contexts` in `homeLinks` mount error;
   sentinels bypass load-time `expandEnv`; `toolCallTimeoutMs` passthrough.
2. **Unit (pool)**: §3a rules 1–9 + 8a — single-flight; pin-before-victim;
   identity-checked removal + same-step quarantine+tombstone; tombstone blocks
   same-key until exit; no-victim queueing; confirmed-close accounting; waiter
   cancel/deadline; TTL reaper; reconnect-window fast error; `tools/listChanged`
   dispatch suspension; bounded drain + force-retire; generation fence incl.
   staging-commit+spawn commit points; creation classes 9a/9b/9c; bootstrap
   reservation; **app-scoped accounting across same-name remount** — incl. a rescan
   landing mid-kill-ladder: exit still observed via the app-scoped listener, ladder
   re-armed on remount, tombstone lifts, record empties, release fires.
3. **Unit (home builder/surface/binding)**: normalized copy has `projects: []`,
   metadata-folder default, `trusted_project_path_patterns: []`,
   `language_backend: LSP`; staged-build atomicity (no partial config on fence hit);
   binding proof parses `<active-project>` and rejects missing/mismatched roots
   (incl. the activation-failed-continues-serving shape); `denyTools` removes names
   even when listed; `expectTools` miss ⇒ loud failure; declared-but-missing
   `configSource` ⇒ warn; schema fingerprint mismatch ⇒ closed error;
   `disconnect`/`reconnect` semantics per §2.
4. **Integration (fixture)**: two in-memory sessions, sentinel fixture echoing
   pid/cwd; workspace move re-routes; surface stable across child restarts; operator
   config edit lands on next child spawn; schema-drift fixture (m/ft) rejected;
   reconnect during pinned in-flight call → drained/errored with the
   write-indeterminate wording asserted verbatim; same-key remount of the server
   name with an unconfirmed child keeps accounting; deliberately slow backend —
   acquire vs request budget attribution per §5.4.
5. **Live web probe (merge evidence bar)**: real `dsh web`, serena stanza per §1.
   W1 ≠ W2 ≠ deployment dir: (a) `find_symbol` returns only the session's own tree;
   (b) one child per workspace, correct cwd; (c) children expose no
   `activate_project`, surface exposes none of the deny trio despite
   `included_optional_tools` enabled; (d) per-key homes hold normalized regular-file
   configs and separate memories; an operator config edit lands exactly on the next
   child spawn; (e) a W1 write attempt at `../W2/...` is rejected by serena's path
   policy — if it passes, the escape is documented; (f) deployment-default sessions
   route to a rooted child; genuinely-absent workspace state fails closed with a
   named error and no child; (g) two same-basename workspaces keep separate project
   memories; (h) a hostile workspace with a `.serena/project.yml`
   `activation_command:` line starts its child with the command **skipped**
   (untrusted) and the skip warning in the child's stderr log.
6. **TUI regression**: non-opt-in config ⇒ identical single child at launch dir;
   opt-in ⇒ exactly the §7.3 four named changes, each observed.

## Rollout

1. Land `isolation` + `toolCallTimeoutMs` (mcp-config), the three-layer pool +
   home builder + app-scoped accounting + binding proof + registry caller context +
   fingerprint guard (mcp-client), and the lsp-on-write agent pass-through behind
   the schema default (absent ⇒ off).
2. Docs follow-up with the exact serena stanza (§1), incl. the dashboard note
   (each child runs its own dashboard backend; a fixed configured listen port
   contends across children — the recommended stanza keeps it off).
3. Landing-time rebase check against the then-current `next` (analysis pin here is
   frozen at `6421b818` by design).
4. Optional v2 on demand only: eager spawn on `session/created`; pool metrics; the
   upstream `rename_symbol` containment ask (§4 rule 5).

## Appendix A — Round-1 evidence (codex seat)

Two-child live probe (temporary `SERENA_HOME`): a `global/` memory written by child A
was read back by child B; `excluded_tools` changed the exposed surface; single-project
children exposed neither `activate_project` nor `get_current_config`.

## Appendix B — Fold ledger for round 1 (codex NO-GO, 9 findings)

| # | Sev | Finding | Fold |
| --- | --- | --- | --- |
| 1 | P0 | Upward walk breaks the boundary; symlinks escape | §4 pins `--project <wsKey>`; Goal 2 = project-state isolation at the subtree; symlink escapes out of scope. |
| 2 | P1 | Global memories shared across children | §1/§4 per-key `homeEnv` with copy-on-spawn normalized config and per-key memories. |
| 3 | P1 | Lazy start has no schema source | §3 Layer A bootstrap child, then kill. |
| 4 | P1 | Supervisors collide on shared surface | §3 split: transport-only per-key supervisors. |
| 5 | P1 | Surface project-dependent; `get_current_config` gone | Bootstrap pins scratch project; §5 (broadened Rev 5/Rev 6 fingerprint guard). |
| 6 | P1 | Diagnostics-on-write loses service | §2 registry `{ agent }`; lsp-on-write passes it. |
| 7 | P1 | Cap/eviction races | §3a lifecycle (tombstones Rev 5, fence Rev 6). |
| 8 | P1 | Disposal unbounded | §3a confirmed-close + quarantine + SIGKILL; accounting owner (app-scoped Rev 9). |
| 9 | P2 | Timeout knob unreachable | §1 `toolCallTimeoutMs`; §6 budget split. |

## Appendix C — Fold ledger for round 2 (critic NO-GO, 8 findings)

| # | Sev | Finding | Fold |
| --- | --- | --- | --- |
| 1 | P1 | Optional homeEnv ⇒ shared-registry concurrent writes | §1 required; §4 per-key homes; stripped copies. |
| 2 | P1 | Cap-full-no-victim unspecified | §3a.1 waiter queue + budget. |
| 3 | P1 | `/mcp` disconnect/reconnect unspecified | §2 semantics (Rev 6: drain + fence; Rev 9: app-scoped owner). |
| 4 | P1 | Bootstrap home ≠ child home breaks surface equality | §3 one builder; §5 drops equality claims. |
| 5 | P2 | False `list_mcp_resources` citation | §3 Layer B: generic single-client constraint only. |
| 6 | P2 | `${workspace}` collides with `expandEnv` | §1 sentinel rule. |
| 7 | P2 | Quarantine insertion timing | §3a.2 same sync step. |
| 8 | P2 | Calls during reconnect window unspecified | §3a.6 immediate retryable error. |

## Appendix D — Fold ledger for round 3 (critic NO-GO, 4 findings)

| # | Sev | Finding | Fold |
| --- | --- | --- | --- |
| 1 | P1 | `os.replace` destroys the config symlink | copy-on-spawn (§1/§3/§4); anchor 13. |
| 2 | P2 | String shorthand can never validate | object form required. |
| 3 | P2 | `reconnect()` omitted old-generation disposal | §2 dispose-first. |
| 4 | P2 | Silent REPL collapse without config/expectTools | `expectTools` required; warn on declared-but-missing `configSource`. |

## Appendix E — Fold ledger for round 4 (both seats NO-GO)

| # | Seat | Sev | Finding | Fold |
| --- | --- | --- | --- | --- |
| 1 | codex+critic | P1 | Verbatim `projects:` ⇒ foreign load+rewrite / query channel | Mandatory strip; symbolic-forward residue closed by `denyTools`. |
| 2 | codex | P1 | Quarantine loses key ownership | Per-key tombstones (§3a.1–3). |
| 3 | codex | P1 | Reconnect loses reservations | Accounting owner (§3a.7; app-scoped Rev 9). |
| 4 | codex | P2 | Per-spawn refresh breaks equality | §5 rewritten; `${workspace}` confined. |
| 5 | codex | P2 | Warn misses present-but-REPL config | `expectTools` required; warn = missing-config only. |
| 6 | codex+critic | P2 | Stale text | B#2 reworded; §8 sentence deleted; 5(f) rewritten. |
| 7 | critic | P2 | Homes-persist "registries" false | Homes persist for memories+logs; registry refreshed per spawn. |

## Appendix F — Fold ledger for round 5 (both seats NO-GO)

| # | Seat | Sev | Finding | Fold |
| --- | --- | --- | --- | --- |
| 1 | critic | P1 | `reconnect()` cannot retire pinned entries | §2 bounded drain (`drainTimeoutMs`); hold-outs error + force-retire. |
| 2 | critic | P2 | §6 row-1 tombstone wording contradicts §3a.3 | §3a.9 classes; §6 row 1 rewritten. |
| 3 | codex | P1 | Symbolic `query_project` bypasses the strip via ProjectServer | `denyTools` hard filter. |
| 4 | codex | P1 | Metadata-folder template aliases workspaces | Normalization overrides the folder to in-project default. |
| 5 | codex | P1 | Old-generation waiters create untracked children | §3a.8 admission close + generation fence + waiter cancel. |
| 6 | codex | P1 | Bootstrap children escape lifecycle accounting | Layer A bootstrap reservation (`_bootstrap`). |
| 7 | codex | P2 | Creation-failure cleanup undefined | §3a.9 classes (9c added Rev 9). |
| 8 | codex | P2 | Same-name schema drift succeeds silently | §5 fingerprint guard (refresh suspension added Rev 9). |

## Appendix G — Round 6 (critic GO-WITH-P2s; codex lane crash)

| # | Sev | Finding | Fold |
| --- | --- | --- | --- |
| 1 | P2 | Drain-deadline write outcome indeterminate | §2 write-indeterminacy sentence; §6 row; verification row 4. |
| 2 | P2 | Fence enumeration omits reaper/supervisor timers | §3a.8 enumeration + accounting-bookkeeping exemption. |
| 3 | P2 | Registry path applies fingerprint but not `denyTools` | §2: the registry path applies both. |

## Appendix H — Round 7 (critic GO; codex crashes; carried receipt)

Critic verdict on Rev 7: **GO (0/0/0)**. Codex lane: three consecutive transport
crashes (no verdict); the one completed receipt from its crashed r7-retry transcript
(anchor 16 — an optional-tools-enabled pinned child exposes the trio with
`SINGLE_PROJECT: True`) drove Rev 8 (trio denied). Recorded as: crash events with no
verdict, per the lane's own stdout; stronger attributions cite this ledger's receipts
only.

## Appendix I — Fold ledger for round 8 (critic GO; codex NO-GO 6×P1+4×P2)

Critic r8 micro-delta on the Rev-8 trio text: **GO-WITH-P2s → GO** after its two
one-line consistency finds (§2 parenthetical trio; verification 5(c) trio) were
folded. Codex's fourth attempt completed with **NO-GO**; every finding folded here.

| # | Sev | Finding | Fold |
| --- | --- | --- | --- |
| 1 | P1 | Handshake + tool list can coexist with a wrong/absent binding (activation error-continue; selector precedence; contexts override) | §3 Layer B **binding proof** (`initial_instructions` `<active-project>` path assertion, anchor 17); argv selector mount errors (`--project` token AND `--project=*`); `contexts` homeLink mount error; §6 proof rows. |
| 2 | P1 | Trusted activation commands execute workspace-defined shell (`['**']` live) | Normalization rule 4: `trusted_project_path_patterns: []` in every copy; §6 hostile-workspace row; verification 5(h). |
| 3 | P1 | Backend escapes (`rename_symbol` LSP rename targets; JetBrains suffix/external) | Rule 4 forces `language_backend: LSP`; the `rename_symbol` containment ask recorded as upstream work with an explicit accepted-residual and a `denyTools` upgrade path (§4 rule 5); Goal 2 wording scopes it. |
| 4 | P1 | Same-name remount (plugin rescan) loses live reservations | Accounting owner moved **app-scoped** (serverName-keyed off `ctx[Context.root]`, anchor 2/4); §3a owner rule + release condition; §6 remount row; unit row 2. |
| 5 | P1 | Fence misses pre-spawn side effects (home build racing teardown) | §3a.8a preparation identity + staged-build + two fenced commit points + GC; §3a.9c class. |
| 6 | P1 | Request timeout makes a still-writing child look settle-able | §6 timeout/abort row: indeterminate wording extended; queue-behind serialization noted; retirement only through the confirmed ladder. |
| 7 | P2 | Fingerprint compare can race a pending `tools/listChanged` | §3a.6 suspends dispatch on the entry until re-list+refresh completes; §5 states the last-completed-list coverage boundary. |
| 8 | P2 | LS async boot vs budget attribution | §5.4: acquire covers spawn+handshake+proof; request budget covers the call; initial LS-boot waits are retryable read-only timeouts; integration slow-backend row. |
| 9 | P2 | TUI opt-in promise over-scoped | §7.3 scopes "identical" to non-opt-in and names the four opt-in deltas; verification row 6 checks each. |
| 10 | P2 | Appendices textual errors (probe-1 REPL citation; crash attribution wording) | Appendix H re-recorded: probe 1 POSITIVELY lists `serena_repl` (the REPL-collapse surface — its absence in probe 2 is the config difference, not a mode gate); crashes recorded as no-verdict with receipts cited. Standing claim in "Live evidence" (probe 2's absent trio) is untouched and correct. |

## Appendix J — Fold ledger for round 9 (critic NO-GO 1×P1+3×P2; codex lane failure)

Critic verdict: NO-GO with one sharp lifecycle hole; all folds landed in Rev 10.

| # | Sev | Finding | Fold (Rev 10) |
| --- | --- | --- | --- |
| 1 | P1 | Exit observation and the kill ladder die with the instance fiber (cordis disposal cancels fiber effects) ⇒ remount mid-ladder strands tombstone/capacity forever | §3a owner rule: listeners and ladder continuations register as non-fiber handles on the app-scoped record; remount re-arms them for inherited quarantine. |
| 2 | P2 | Staged-commit atomicity unstated (async `fs.rename` could interleave a fence) | §3a.8a: generation-check and commit-initiation are one synchronous step. |
| 3 | P2 | Binding proof silently depends on `initial_instructions` being exposed | §3 Layer B: dependency named; distinct "proof tool excluded" vs "proof failed" error classes. |
| 4 | P2 | App-record release-vs-claim ordering unstated | §3a owner rule: release check and remount claim are one synchronous step on the record. |

Critic's verified-sound sweep this round: binding-proof receipt shape and spoofing
(receipt generated from actual activated state — `S/agent.py:1201`; path component
not workspace-influenceable); `_run_project_activation_command` log-and-skip under
untrusted (`S/agent.py:1479-1490`); TaskExecutor cancel semantics
(`S/task_executor.py:82-116`); LSP-pin consistency; and concurrence that the
`rename_symbol` residual is correctly scoped (LS misbehavior is the same trust class
as TUI serena, with the documented `denyTools` upgrade path).

Codex lane r9: **no verdict** — the run was killed by the provider's content
classifier (`This content was flagged for possible cybersecurity risk …`) mid-review;
the bridge then replayed an unrelated stale verdict (an moa-provider-form NO-GO from
another concurrent session on the same shared rescue home, crosses-referenced by
document path and plan-sha mismatch — not this design's material). Lane failure log
for the roster: crashes at r6, r7, r7-retry (transport), lock loss at r8-attempt-3,
classifier kill at r9; valid verdicts at r1, r4, r5, r8.
