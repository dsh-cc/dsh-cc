# Design: mcp-workspace-isolation (the per-workspace MCP connection pool's lifecycle contract)

Model directory: `specs/tla/mcp-workspace-isolation`. Module `Model`,
spec `Spec`, safety-only. Second model revision (v2): folds the first
formal-review round's findings (NO-GO with 1×P0, 2×P1, 7×P2).

## The mechanism this model pins

The workspace-isolated MCP server feature (this PR's design
`docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md` §3a) makes the
connection plane workspace-keyed: one child process per workspace key,
shared by every session committed to that workspace. Nine adversarial review
rounds falsified the lifecycle contract repeatedly — every open P1 landed
in interleavings, none in steady-state flow:

- r4/codex: tombstoned before confirmed exit ⇒ duplicate same-key child;
  reconnect with unconfirmed children ⇒ accounting lost; a waiter resuming
  into the discarded map ⇒ untracked child (single-flight lost).
- r5/codex: teardown racing a staged home build ⇒ stale build lands on a
  newer generation's home; bootstrap escapes capacity accounting; creation
  failure cleanup undefined.
- r9/critic: fiber disposal would cancel exit listeners and the kill
  ladder with them (stranded tombstones forever); the remount
  release/claim moment was unstated.

The accepted contract, verified here:

1. Entry states `free | preparing | connecting | ready`; the build
   (`builder`, `builderGen`) and spawn-chain completions (`spawnPending`,
   `spawnGen`) are **continuations that outlive the map entry** — their
   generation marker, not the entry, decides whether a completion may
   land. The fence is the generation check at the two commit points, and
   the fence alone kills stale continuations (`PrepCommit` for builds,
   `SpawnListed`/`SpawnListedStaleCancel` for spawn completions,
   `BuilderCancelFull`/`BuilderCancelOrphan` for outlived builders).
2. Capacity conservation: occupying (in-flight) entries + live processes
   + unconfirmed corpses ≤ `maxChildren`, evaluated synchronously at
   reservation.
3. Per-key tombstone on retire; lifted only by the observed process-exit
   event, which is deliberately NOT generation-fenced.
4. Pool replacement is a two-phase teardown: `SweepBegin` closes
   admission, advances the generation, cancels waiters, errors in-flight
   calls, and retires every entry with its corpse accounting intact;
   `SweepComplete` reopens admission. During the closed window the map
   holds no entries.
5. Creation failure classes: no process ⇒ synchronous release, no
   tombstone; process-started ⇒ retire+quarantine+tombstone; no stale
   completion ever lands past its build/spawn fence.

## Formal design screening

- mode: **auto** (session-scoped; user request 2026-12-23 to add TLA+
  formal verification to this PR).
- decision: **enabled**
- triggerIds: FD-T1 (independent acquire lanes and shared ordering),
  FD-T2 (`acquireTimeoutMs`, drain budget, kill ladder decide outcomes),
  FD-T3 (unconfirmed children, crashed spawns, fiber disposal must not
  strand reservations), FD-T4 (per-key child exclusive ownership and the
  process budget across asynchronous generations).
- backends: `["tla"]`, modelDirs: `{"tla": "specs/tla/mcp-workspace-isolation"}`.
- behavioral source: design §3a and the landed implementation —
  `packages/mcp/mcp-client/src/isolation-lifecycle.ts`,
  `isolation-pool.ts`, `isolation-accounting.ts`, `isolation-spawn.ts`,
  `isolation-home.ts`, `isolation-bootstrap.ts`.
- Lean screening: FD-L2's `entries+quarantine ≤ cap` is folded into the
  `CapacityBound` state invariant (strictly stronger interleaved at these
  bounds, though a Lean proof would generalize further); FD-L1/L3
  (config validation, normalization) are finite enumerable rules covered
  by the mcp-config unit matrix and not a historical defect source —
  recorded as `not-needed` with this justification, not silently skipped.

## Requirements

- **REQ-1 (capacity)** `#(occupied) ≤ maxChildren` at every reachable state.
- **REQ-2 (one child per key)** at most one live child and no live child
  beside a live corpse; a live child exists only while the key is
  `connecting`/`ready`, current-generation, and untombstoned.
- **REQ-3 (tombstones die only with the child)** a tombstone exists only
  while its key's retired child is in quarantine; only the observed exit
  event lifts it — no timeout, drain, sweep, or generation boundary does.
- **REQ-4 (no stale generation entry)** every in-flight piece of work
  (preparing/connecting/ready) carries the current generation.
- **REQ-5 (fences are load-bearing)** with the fence in place, stale
  completions never land (probes demonstrate the breach classes when the
  fence is deleted).
- **REQ-6 (creation failure classes)** a no-process failure never lays a
  tombstone (a wrongly-laid corpse-less tombstone violates
  `TombImpliesQuar` directly — see the fold note); a process-started
  failure lays exactly one.
- **REQ-WINDOW (admission gate)** while the teardown window is closed the
  map holds no entries — entries only ever form while admission is open.

Liveness is excluded by repo convention (safety-only): stuttering permits
a forever-queued waiter or a silent exit observer; the model claims no
termination. Scheduling and timer fidelity live in code, not the model.

## State variables

| Variable | Meaning |
|---|---|
| `entry[k]` | `free` / `preparing` / `connecting` / `ready` |
| `liveProc[k]` | a live child process exists for the key |
| `quarProc[k]` | a retired corpse not yet confirmed dead |
| `tomb[k]` | tombstone holding the key until the exit event |
| `pin[k]` | in-flight calls on a ready entry, `0..1` |
| `waiters[k]` | parked acquire queue, `0..1` |
| `workGen[k]` | generation the entry's work belongs to |
| `builder[k]` | staged home-build artifact in flight, `0..1` |
| `builderGen[k]` | generation the build was started under (fence basis, survives the entry) |
| `spawnPending[k]` | a spawn-chain completion genuinely in flight (post-build, pre-ready) |
| `spawnGen[k]` | generation that completion belongs to |
| `failClass[k]` | last creation-failure class: `none` / `a` (9a, no process) / `b` (9b, process-started) |
| `gen` | pool generation, bounded `0..2` (one full replacement plus headroom) |
| `admission` | acquire admission open (closed only inside the `SweepBegin→SweepComplete` window) |

Fold notes (from formal-review round 1): spawn/build completions are
sweep-surviving with their own generation markers (the earlier model had
them die with the map entry, making the stale-commit probe unreachable —
an earlier check run's strict case produced byte-identical state counts to
convention, which is how the blind probe was caught). The
`ClassAHasNoTomb` operator of REV v1 is removed: its claim is fully
carried by `TombImpliesQuar` (a wrongly-laid tombstone without a corpse
violates it immediately; the reserve-legitimate overlap of a 9a on an
already-tombstoned key is characterization-free). `WaiterWakeWithVictim`
was removed — no design counterpart; victims are retired by the acquirer
in the same step (`AcquireNewWithVictim`) and the exit event frees
capacity, after which `WaiterWakeWithSpace` proceeds.

## Coverage matrix

| Requirement | Invariant(s) | Convention | Strict case (fault switch → documented blast radius) |
|---|---|---|---|
| REQ-1 | `CapacityBound` | verified | kept in every strict case (probes never break it at these bounds) |
| REQ-2 | `NoDualProc`, `LiveNeedsEntry` | verified | `strict-second-spawn`: `SecondSpawnAllowed` corpse-on-live-key breaks NoDualProc + QuarNeedsTomb — dropped {NoDualProc, QuarNeedsTomb}. `strict-timeout-frees` has the same {NoDualProc, QuarNeedsTomb} drop (respawn on a live corpse after the tomb lifts early). |
| REQ-3 | `QuarNeedsTomb`, `TombImpliesQuar` | verified | `strict-timeout-frees`: `TimeoutFreesNoExit` breaks QuarNeedsTomb directly → then NoDualProc on resurrection (above). `strict-no-proc-tomb`: `NoProcLaysTomb` lays tomb-without-corpse → breaks TombImpliesQuar (single drop). |
| REQ-4/5 | `NoStaleEntries` | verified | `strict-stale-commit`: `StaleAllowed` opens {stale build commit (`StalePrepCommit`), stale spawn completion (`StaleSpawnListed`)}; the empirically adjudicated blast radius (dropped in this case, each backed by a verified counterexample trace in the run archive): NoStaleEntries, ClosedMapEmpty, NoDualProc, LiveNeedsEntry. `PinNeedsEntry` was ALSO re-included for adjudication after round-2's flag — it **passes** under this probe (225933/41950, runId 20261224T010729Z) and therefore STAYS in the case. |
| REQ-WINDOW | `ClosedMapEmpty` | verified | `strict-acquire-during-closed`: `AcquireDuringClosedAllowed` breaks ClosedMapEmpty ⇐ then NoDualProc (spawn chain on a tombed key) ⇐ LiveNeedsEntry (live on a tombed key) — dropped {ClosedMapEmpty, NoDualProc, LiveNeedsEntry}. |
| build discipline | `BuildSingleFlight` | verified (TypeOK-bound shape) | kept in every strict case; no probe targets it — no defect class exists in the design where two builds of one key could overlap: Acquire/New only starts a build when `builder[k]=0`; probes never touch that guard. |

## Fault switches and drop discipline

| Switch | Breaks (verified by earlier counterexample runs) |
|---|---|
| `SecondSpawnAllowed` | `NoDualProc` + `QuarNeedsTomb` |
| `TimeoutFreesNoExit` | `QuarNeedsTomb` (then `NoDualProc` on respawn) |
| `NoProcLaysTomb` | `TombImpliesQuar` |
| `StaleAllowed` | `NoStaleEntries`, `ClosedMapEmpty`, `NoDualProc`, `LiveNeedsEntry` (PinNeedsEntry restored after adjudication: the probe cannot reach a live-pin state) |
| `AcquireDuringClosedAllowed` | `ClosedMapEmpty` (then `NoDualProc`, `LiveNeedsEntry` if chained further) |

`BuilderCancelFull`/`BuilderCancelOrphan` are specified behavior (the
fenced self-cancel), never probe-disabled: only the commit LANDING and the
list fence are probed — sweeping itself is never the mechanism the
contract names for cancelling builders.

## Assumptions

- **A-1 (synchronous primitives)** each model action IS one synchronous
  step in the design (§3a.8a) — an implementation that spreads acquire /
  retire / commit across true awaits reopens the modeled guarantees
  (regression obligation on the pool suite).
- **A-2 (exit observation eventually delivered)** the retired child truly
  dies ⇒ the exit event fires for the accounting record holder — no
  liveness promise, so no claim rests on WHEN.
- **A-3 (teardown begins the wave)** disconnect/reconnect is one fenced
  wave per Design §2 (SweepBegin); then re-bootstrap opens the newer
  generation (SweepComplete) — an implementation whose drain is not a
  wave must preserve the observable end-state or re-model.

## Out of scope (with justification, not silent)

- `_bootstrap` Layer A reservation: rides the same rules-engine functions
  (`isolation-bootstrap.ts` reserve/retire via the same accounting
  primitives; verified by targeted code grep in the review round) — no
  new invariant class.
- Per-key supervisor reconnect/backoff loops: retry pacing, not state
  ownership — their fence discipline is `workGen`/`spawnGen`-covered.
- The binding proof / expectTools / denyTools surface gates and prompt/
  resources bridging skip: presentation-level correctness pinned by unit
  suites; no interleavings to model.
- Home staging file byte content: only the two fenced COMMIT POINTS are
  modeled (consensus vs competing builder for one key). YAML itself is
  the home-builder tests' area.
- SIGTERM→SIGKILL pending phases: collapse to one ladder marker (no
  invariant distinguishes them).
- Same-key coexisting chains: a single `builder[k]` bit means a stale
  continuation and a new-generation chain of the SAME key cannot coexist in
  the model — the first-commit-point clobber (a stale staged rename landing
  on the home a new chain builds contemporaneously) is thereby documented
  unreachable-by-construction, not verified; encoding it would need a
  second ghost-builder per key and is deferred unless a future finding names it.
- Builder cancel defensive arms and failure classes handoff: `PrepCommit`'s
  free-entry leg and the `BuilderCancelFull` ("preparing") branch are retained
  defensive shaping; in-convention they are reachable only via a fence
  function (a generation advance always frees the entry first), never as a
  direct outcome — recorded so the next reader does not hunt unreachable
  traces. A residual the model deliberately cannot express: an implementation
  that treats 9a as 9b (retire+quarantine a process that never existed)
  strands a reservation forever ONLY IF the runtime's exit observer does not
  fire for a nonexistent pid — under A-2 the model cannot name that
  distinction (ExitObserved is available on any quarProc); listed here as the
  one REQ-6 class residue that needs a code reviewer's eye, not a proof engine.
- Remount release/claim atomicity: grounded out, not modeled — the
  design's "release check and a remounting instance's claim are one
  synchronous step on the record" lives inside the same A-1 synchronous
  primitive as every other owner mutation (the app's single-threaded
  record), so it adds no interleaving the sweep family doesn't already
  cover; if the implementer lands it non-atomically (multiple awaits),
  reopen modeling (the r9 finding's remaining aspect).
