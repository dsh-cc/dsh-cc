# Design: mcp-workspace-isolation (the per-workspace MCP connection pool's lifecycle contract)

Model directory: `specs/tla/mcp-workspace-isolation`. Module `Model`,
spec `Spec`, safety-only.

## The mechanism this model pins

The workspace-isolated MCP server feature (this PR's design
`docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md` §3a) makes the
connection plane workspace-keyed: one child process per workspace key,
shared by every session committed to that workspace. Nine adversarial review
rounds falsified the lifecycle contract repeatedly — every open P1 landed
in interleavings, none in steady-state flow:

- r4/codex: a retiring child removed from the map before its confirmed
  exit lets a same-key acquire spawn a duplicate that shares its home and
  copied config; a `/mcp reconnect` with an unconfirmed child lets the
  child outlive the accounting that tracked it; an acquisition waiter that
  resumes into the discarded next-generation map creates an untracked
  child (single-flight lost across pool replacement).
- r5/codex: a teardown racing the pre-spawn home build lets the stale
  build land on the newer generation's home; bootstrap children escape
  capacity accounting entirely; creation-failure cleanup was undefined.
- r9/critic: cordis-fiber disposal of the owning instance would cancel the
  process-exit listeners and the kill ladder with it, parking tombstones
  and capacity forever; the release/claim ordering at remount was unstated.

The accepted contract (Design §3a), which the model verifies whole:

1. Entry states `free | preparing | connecting | ready` per workspace key;
   children tracked per key as process truth — `liveProc` (a live child
   exists) and `quarProc` (a retired corpse not yet confirmed dead) — with a
   tombstone holding the key until the exit event.
2. Capacity conservation: `#(live) + #(quarantined) ≤ maxChildren`,
   evaluated in the synchronous reservation step.
3. A key gains a **tombstone** exactly when a used child is retired
   (started-process failure or eviction); the tombstone blocks same-key
   acquisition until the child's **process-exit event**. A kill-ladder
   timeout escalates (SIGTERM→SIGKILL) but never frees a reservation;
   only the exit event either lifts the tombstone and frees capacity.
4. The accounting owner is app-scoped (survives the instance fiber and
   same-name remount): exit observation and the ladder re-arm on remount;
   an old-generation exit always releases capacity and lifts its
   tombstone — accounting bookkeeping is deliberately NOT fenced.
5. Pool replacement (`/mcp disconnect·reconnect`) is an atomic sweep:
   admission closes, generation increments, waiters cancel, in-flight
   pins error out (write-indeterminate), every entry retires with its
   tombstone, the map discards; then the newer generation opens.
6. Stale-generation continuations (staged-build commit, spawn complete,
   waiter wake, timers) abort without pool-state mutation. Creation
   failure splits: no process ⇒ synchronous release, no tombstone;
   process started ⇒ retire+quarantine+tombstone.

## Formal design screening

- mode: **auto** (session-scoped; user request 2026-12-23 "这个 PR 是否需要
  增加 tla+ 的 formal-design 形式化验证？需要的话补充到这个 PR 里").
- decision: **enabled**
- triggerIds: FD-T1 (independent acquirers/session lanes and shared pool
  state with ordering-critical single ownership), FD-T2
  (`acquireTimeoutMs`, drain budget, and the kill ladder decide outcomes —
  retry/timeout is part of the protocol, not overhead), FD-T3 (an
  unconfirmed retired child, a crashed spawn, or a remount fiber disposal
  must never strand reservations/tombstones), FD-T4 (the workspace-key
  exclusive-child ownership and the app-wide process budget are leases
  across asynchronous generations).
- backends: `["tla"]`, modelDirs: `{"tla": "specs/tla/mcp-workspace-isolation"}`.
- behavioral source: the design's §3a contract and the implementation it
  produced — `packages/mcp/mcp-client/src/isolation-lifecycle.ts` (rules
  engine), `isolation-pool.ts` (sweep/drain/quarantine/tombstone/spawn),
  `isolation-accounting.ts` (app-scoped owner with non-fiber handles),
  `isolation-spawn.ts` (creation classes 9a/9b), `isolation-home.ts`
  (staged commits), `isolation-bootstrap.ts` (`_bootstrap` reservation).
- Lean screening: FD-L2's capacity bound is folded INTO this model as a
  state invariant (a strict superset of a separate arithmetic proof);
  FD-L1/L3 (config validation, normalization) are finite enumerable rules
  fully covered by the mcp-config unit matrix (45 tests) and are **not a
  historical defect source** across eleven review rounds; recorded as
  `not-needed` with this justification, not silently skipped.

## Requirements

- **REQ-1 (capacity conservation)** `#(live) + #(quarantined) ≤
  maxChildren` at every reachable state.
- **REQ-2 (one child per key)** a key has at most one live child, and a
  live child exists only while its key is `connecting`/`ready` and NOT
  tombstoned; a tombstoned key never gains a second child.
- **REQ-3 (tombstones die only with the child)** a tombstone exists only
  while that key's retired child is in quarantine; only the observed
  process-exit event lifts it — no timeout, drain, sweep, or generation
  boundary does.
- **REQ-4 (no stale generation entry)** every in-flight piece of work
  (preparing/connecting/ready) carries the CURRENT generation; the atomic
  sweep leaves no pins, waiters, or ready entries behind and never drops
  quarantine or tombstones.
- **REQ-5 (stale commit never lands)** with the fence guards in place, a
  completion whose generation no longer matches never alters pool state
  (the `StaleAllowed` probe shows the guard is load-bearing: remove it
  and a stale staged commit/spawn lands).
- **REQ-6 (creation-failure classes)** no-process spawn failure leaves no
  tombstone (clean retry); process-started failure leaves exactly one
  tombstone on one key (never duplicated by a later failure of the same
  retry family).

Liveness is excluded by repo convention (safety-only): stuttering always
permits a forever-queued waiter or a silent exit observer; the model
claims no termination. Runtime guarantees (scheduling, timer fidelity,
exit-event delivery) live in code, not the model — the model pins what is
*never allowed to happen*, exactly the shape every seat falsified.

## State variables

| Variable | Meaning |
|---|---|
| `entry[k]` | `free` / `preparing` / `connecting` / `ready` |
| `liveProc[k]` | a live child process exists for the key |
| `quarProc[k]` | a retired corpse not yet confirmed dead (the kill-ladder's watch object) |
| `tomb[k]` | key's tombstone held until the exit event |
| `pin[k]` | in-flight calls on a ready entry, bounded `0..1` |
| `waiters[k]` | parked acquire queue, bounded `0..1` |
| `workGen[k]` | generation the entry's work belongs to |
| `builder[k]` | staged home-build artifacts in flight, `0..1` |
| `builderGen[k]` | generation the build started under (fence basis when the entry is gone) |
| `gen` | pool generation, bounded `0..2` so one full replacement is reachable |
| `admission` | acquire admission open (closed only inside the atomic sweep wave) |

## Coverage matrix

| Requirement ID | Property ID | TLA operator | Case IDs and bounds | Fault-or-race trace challenged | Assumption IDs | Planned code symbol and atomicity mechanism | Regression scenario | Exclusion and justification |
|---|---|---|---|---|---|---|---|---|
| REQ-1 | `CapacityBound` | invariant | convention (core), all strict; Keys=2, maxChildren=2 | victim close hangs past grace while a new acquire reserves (the quarantined child still counts) | A-1 | `isolation-pool` reservation step: `entries(alive)+quarantine≤maxChildren` BEFORE any await; capacity frees only on exit | the r4 "seven pinned, one idle, two new acquires race" interleaving | supervisor backoff windows and the `_bootstrap` reservation: encoded by the same rules engine functions; including their retries adds states, no new invariant class |
| REQ-2 | `OneChildPerKey` | invariant | convention, strict-second-spawn (probe drops it) | tombstone removed from map pre-exit ⇒ duplicate same-key child | A-1 | `isolation-lifecycle` tombstone laid at victim/retire synchronously; `acquire` checks `workGen` and `tomb` in ONE synchronous step | r4 quarantine-loses-key-owner trace | — |
| REQ-3 | `TombOnlyQuarantined` | invariant | convention, strict-timeout-frees | kill-ladder timeout falsely lifts the tombstone (capacity freed early, echo of the r5 complaint) | A-2 | `isolation-accounting` non-fiber exit listener; ladder marks never write tomb/capacity | ladder-hang at disconnect mid-retire | SIGTERM→SIGKILL pending phases collapse to one ladder marker (no invariant distinguishes them) |
| REQ-4 | `NoStaleEntries`, `AdmissionGatesNothing` | invariants | convention, strict-stale-commit | sweep while a spawn completes; waiter wakes into the discarded map | A-3 | `isolation-pool` atomic `Sweep` (fence+pin-drain+ map discard); `workGen`-checked commit points (§3a.8a) | r5 stale staged-build landing on a newer-gen home | drain's write-indeterminate error wording is presentation, not state |
| REQ-5 | `StaleCommitNoEffect` | probe gate | strict-stale-commit (probe action enabled) | stale completion writes pool state when the fence is deleted | — | §3a.8 fence at every mutation continuation | — | — |
| REQ-6 | `NoTombAfterSpawnNone` | invariant | convention | spawn throws ENOENT; the reservation must release without laying a tombstone | A-1 | `isolation-spawn` 9a branch; prior tombstones from an EARLIER retire untouched | retry loop after 9a double-lays the tombstone | — |

Non-vacuity: convention constants admit acquire→ready→(pin cycle)→victim→
exit cycles and a full disconnect/reconnect sweep with quarantined strays;
TLC coverage output confirms creation, drain, sweep, and exit actions all
fire (documented in the checks.json convention case).

## Assumptions

- **A-1 (synchronous primitives)** "One synchronous step" in the design
  means exactly one model action here acquires, retires, and tombstones
  atomically — the event-loop-single-thread justification the design
  makes at §3a.8a; a future implementation spreading those over real
  awaits reopens the modeled guarantees (regression obligation on the
  pool suite).
- **A-2 (exit observation is reliable once armed)** the child exit event
  is eventually delivered to the holder of the accounting record when the
  process truly dies; the model does not promise WHEN (stuttering allows
  arbitrary delay, so no liveness claim depends on it).
- **A-3 (sweeps are atomic in the contract)** the implementation's
  disconnect/reconnect drain is one fenced wave per Design §2; the model
  enforces atomically only what the contract demands (an implementation
  that drains non-atomically must preserve the same observable end-state
  or re-model).

## Fault switches

| Switch | Emulates |
|---|---|
| `SecondSpawnAllowed` | an acquire that spawns a second child for a ready/live key (TUI-parity missing guard) — should break `OneChildPerKey` |
| `TimeoutFreesNoExit` | a kill-ladder timeout that releases capacity and lifts the tombstone without an exit event — should break `TombOnlyQuarantined` and `CapacityBound` |
| `StaleAllowed` | commit points without the `workGen = gen` fence — stale staged build/spawn writes pool state and violates `StaleCommitNoEffect`/`NoStaleEntries` |

expansion cases: each probe alone (strict-*), convention with all three FALSE.

## Out of scope (with justification, not silent)

- `_bootstrap` Layer A reservation: encoded through the same pool
  accounting functions (`isolation-bootstrap.ts` reserve/retire via the
  same lifecycle engine) — adding it duplicates the retire path without a
  new invariant class.
- Per-key supervisor reconnect/backoff loops: retry pacing, not state
  ownership — their fence discipline is `workGen`-covered.
- The binding proof / expectTools / denyTools surface gates and
  resources/prompts skip: presentation-level correctness, pinned by unit
  suites; no interleavings modeled there.
- Home staging file contents: the model pins the two fenced COMMIT
  POINTS, not the YAML byte tool.
- SIGTERM→SIGKILL pending phases: one ladder marker (see REQ-3 row).
