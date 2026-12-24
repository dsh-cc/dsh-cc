------------------------------- MODULE Model -------------------------------
EXTENDS Naturals, FiniteSets

(***************************************************************************)
(* The workspace-isolated MCP connection pool's lifecycle contract         *)
(* (Design docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §3a)*)
(*                                                                        *)
(* Safety-only by repo convention; NO termination claim (stuttering       *)
(* allows a forever-queued waiter or a silent exit observer). Timer and   *)
(* scheduling fidelity live in code, not the model. Probe switches pin    *)
(* the defect classes the seats falsified across rounds r4-r9:            *)
(* SecondSpawnAllowed (duplicate same-key child), TimeoutFreesNoExit      *)
(* (kill-ladder timeout frees the reservation — never allowed in the      *)
(* accepted contract), StaleAllowed (a stale staged-home COMMIT lands on  *)
(* a newer generation), AcquireDuringClosedAllowed (an acquire forms an   *)
(* entry while teardown admission is closed), NoProcLaysTomb (a no-process*)
(* spawn failure wrongly retiring a tombstone).                           *)
(***************************************************************************)

CONSTANTS Keys,                \* {k1, k2}
          MaxChildren,         \* reservation budget: occupying entries + corpses
          SecondSpawnAllowed,  \* PROBE
          TimeoutFreesNoExit,  \* PROBE
          StaleAllowed,        \* PROBE: commit points may land a stale commit
          AcquireDuringClosedAllowed,  \* PROBE: acquire inside the closed window
          NoProcLaysTomb       \* PROBE: class-9a failure wrongly lays a tombstone

VARIABLES entry,      \* per key: "free" | "preparing" | "connecting" | "ready"
          liveProc,   \* per key: a live child process exists (process truth)
          quarProc,   \* per key: a retired corpse not yet confirmed dead
          tomb,       \* per key: tombstone blocking same-key acquisition
          pin,        \* per key: in-flight calls on a ready entry, 0..1
          waiters,    \* per key: parked acquire queue, 0..1
          workGen,    \* per key: generation the ENTRY's work belongs to
          builder,    \* per key: staged home-build artifacts in flight, 0..1
          builderGen, \* per key: generation the build was started under
          spawnPending, \* per key: a spawn-chain completion genuinely in flight
          spawnGen,   \* per key: generation the spawn completion belongs to
          failClass,  \* per key: "none" | "a" (9a, no process) | "b" (9b, process-started)
          gen,        \* pool generation
          admission   \* acquire admission open (FALSE inside the sweep window)

vars == <<entry, liveProc, quarProc, tomb, pin, waiters, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

TypeOK ==
  /\ entry      \in [Keys -> {"free", "preparing", "connecting", "ready"}]
  /\ liveProc   \in [Keys -> BOOLEAN]
  /\ quarProc   \in [Keys -> BOOLEAN]
  /\ tomb       \in [Keys -> BOOLEAN]
  /\ pin        \in [Keys -> 0..1]
  /\ waiters    \in [Keys -> 0..1]
  /\ workGen    \in [Keys -> 0..2]
  /\ builder    \in [Keys -> 0..1]
  /\ builderGen \in [Keys -> 0..2]
  /\ spawnPending \in [Keys -> 0..1]
  /\ spawnGen   \in [Keys -> 0..2]
  /\ failClass  \in [Keys -> {"none", "a", "b"}]
  /\ gen        \in 0..2
  /\ admission  \in BOOLEAN

Init ==
  /\ entry = [k \in Keys |-> "free"]
  /\ liveProc = [k \in Keys |-> FALSE]
  /\ quarProc = [k \in Keys |-> FALSE]
  /\ tomb = [k \in Keys |-> FALSE]
  /\ pin = [k \in Keys |-> 0]
  /\ waiters = [k \in Keys |-> 0]
  /\ workGen = [k \in Keys |-> 0]
  /\ builder = [k \in Keys |-> 0]
  /\ builderGen = [k \in Keys |-> 0]
  /\ spawnPending = [k \in Keys |-> 0]
  /\ spawnGen = [k \in Keys |-> 0]
  /\ failClass = [k \in Keys |-> "none"]
  /\ gen = 0
  /\ admission = TRUE

(***************************************************************************)
(* Capacity truth (Design §3a): the RESERVATION, not just the process,      *)
(* holds a slot. Occupied = anything behind an in-flight chain or a real   *)
(* process (live or retired-unconfirmed).                                  *)
(***************************************************************************)
Occupied(k) == liveProc[k] \/ quarProc[k] \/ entry[k] \in {"preparing", "connecting"}
ProcCount == Cardinality({k \in Keys : Occupied(k)})

Evictable(kSelf) == {v \in Keys \ {kSelf} : entry[v] = "ready" /\ pin[v] = 0}

(***************************** acquire paths *******************************)

(* In-flight use of a ready OR connecting entry (Design §3a.1 — concurrent
   callers on the same key share the one promise: the single-flight shape).
   One synchronous identity check + pin++. *)
AcquireHit(k) ==
  /\ admission
  /\ entry[k] \in {"ready", "connecting"}
  /\ workGen[k] = gen
  /\ pin[k] < 1
  /\ pin' = [pin EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, waiters, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

(* PROBE: acquire spawns a second concurrent child for a live key. *)
SecondSpawn(k) ==
  /\ SecondSpawnAllowed
  /\ admission
  /\ entry[k] = "ready"
  /\ liveProc[k]
  /\ ~quarProc[k]
  /\ quarProc' = [quarProc EXCEPT ![k] = TRUE]
  /\ UNCHANGED <<entry, liveProc, tomb, pin, waiters, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

(* Free capacity: reserve synchronously and stage the home build. *)
AcquireNewWithSpace(k) ==
  /\ admission
  /\ entry[k] = "free"
  /\ ~tomb[k]
  /\ builder[k] = 0
  /\ ProcCount < MaxChildren
  /\ entry' = [entry EXCEPT ![k] = "preparing"]
  /\ builder' = [builder EXCEPT ![k] = 1]
  /\ builderGen' = [builderGen EXCEPT ![k] = gen]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, spawnPending, spawnGen, failClass, gen, admission>>

(* Cap full, an evictable victim chosen in the same step: park the caller AND
   retire the victim atomically (retire = map-remove + quarantine + tombstone,
   Design §3a.2 — capacity is NOT freed; the victim's exit frees it later). *)
AcquireNewWithVictim(k, v) ==
  /\ admission
  /\ entry[k] = "free"
  /\ ~tomb[k]
  /\ waiters[k] < 1
  /\ ProcCount = MaxChildren
  /\ k # v /\ v \in Evictable(k)
  /\ waiters' = [waiters EXCEPT ![k] = @ + 1]
  /\ entry' = [entry EXCEPT ![v] = "free"]
  /\ liveProc' = [liveProc EXCEPT ![v] = FALSE]
  /\ quarProc' = [quarProc EXCEPT ![v] = TRUE]
  /\ tomb' = [tomb EXCEPT ![v] = TRUE]
  /\ workGen' = [workGen EXCEPT ![v] = gen]
  /\ UNCHANGED <<pin, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

(* Cap full, nothing evictable: park only (the design's "no victim" row). *)
AcquireParked(k) ==
  /\ admission
  /\ entry[k] = "free"
  /\ waiters[k] < 1
  /\ ProcCount = MaxChildren
  /\ Evictable(k) = {}
  /\ waiters' = [waiters EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

AcquireTombstoned(k) ==
  /\ admission
  /\ entry[k] = "free"
  /\ tomb[k]
  /\ waiters[k] < 1
  /\ waiters' = [waiters EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

(************************** build & spawn steps ****************************)

(* The build completion is a CONTINUATION of the builder, surviving entry
   removal (teardown): §3a.8a — the fence check and the commit initiation are
   one synchronous step. A current-generation completion opens the spawn
   chain (pending); a stale one self-cancels, releasing its reservation. *)
PrepCommit(k) ==
  /\ builder[k] = 1
  /\ builderGen[k] = gen
  /\ entry[k] \in {"preparing", "free"}
  /\ entry' = [entry EXCEPT ![k] = "connecting"]
  /\ builder' = [builder EXCEPT ![k] = 0]
  /\ spawnPending' = [spawnPending EXCEPT ![k] = 1]
  /\ spawnGen' = [spawnGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, builderGen, workGen, failClass, gen, admission>>

(* PROBE: the stale BUILD COMMIT LANDS (missing fence at the FIRST commit
   point, §3a.8a's staged-home rename): a stale builder opens the spawn
   chain with its stale generation marker on a free entry. *)
StalePrepCommit(k) ==
  /\ StaleAllowed
  /\ builder[k] = 1
  /\ builderGen[k] # gen
  /\ entry[k] = "free"
  /\ entry' = [entry EXCEPT ![k] = "connecting"]
  /\ builder' = [builder EXCEPT ![k] = 0]
  /\ workGen' = [workGen EXCEPT ![k] = builderGen[k]]
  /\ spawnPending' = [spawnPending EXCEPT ![k] = 1]
  /\ spawnGen' = [spawnGen EXCEPT ![k] = builderGen[k]]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, failClass, gen, admission>>
(* The fenced build-cancel (§3a.8a): an outlived builder cancels at its own
   commit check, even after its entry was swept away years ago in models.
   (Never disabled by probes — sweeping is NOT the mechanism the contract
   names for cancelling builders; the fence is. *)
BuilderCancelFull(k) ==
  /\ builder[k] = 1
  /\ builderGen[k] # gen
  /\ entry[k] = "preparing"
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ builder' = [builder EXCEPT ![k] = 0]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, builderGen, failClass, spawnPending, spawnGen, gen, admission>>

BuilderCancelOrphan(k) ==
  /\ builder[k] = 1
  /\ builderGen[k] # gen
  /\ entry[k] = "free"
  /\ builder' = [builder EXCEPT ![k] = 0]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, waiters, workGen, builderGen, failClass, spawnPending, spawnGen, gen, admission>>

(* Spawn starts: the child process appears. *)
SpawnGoLive(k) ==
  /\ entry[k] = "connecting"
  /\ ~liveProc[k]
  /\ liveProc' = [liveProc EXCEPT ![k] = TRUE]
  /\ UNCHANGED <<entry, quarProc, tomb, pin, waiters, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

(* Spawn fails BEFORE any process exists (class 9a): the reservation releases
   synchronously, no tombstone is laid; a different, EARLIER tombstone is
   untouched. failClass marks the class for the REQ-6 invariant. *)
SpawnFailNoProc(k) ==
  /\ entry[k] = "connecting"
  /\ ~liveProc[k]
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ failClass' = [failClass EXCEPT ![k] = "a"]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ spawnPending' = [spawnPending EXCEPT ![k] = 0]
  /\ pin' = [pin EXCEPT ![k] = 0]
  /\ UNCHANGED <<liveProc, quarProc, tomb, waiters, builder, builderGen, spawnGen, gen, admission>>

(* PROBE: the REQ-6 breaker — a no-process failure wrongly lays a tombstone. *)
NoProcLaysTombAction(k) ==
  /\ NoProcLaysTomb
  /\ entry[k] = "connecting"
  /\ ~liveProc[k]
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ failClass' = [failClass EXCEPT ![k] = "a"]
  /\ tomb' = [tomb EXCEPT ![k] = TRUE]
  /\ pin' = [pin EXCEPT ![k] = 0]
  /\ UNCHANGED <<liveProc, quarProc, waiters, builder, builderGen, workGen, spawnPending, spawnGen, gen, admission>>

(* Process exists but startup fails (class 9b): retire per §3a.2–3 — remove,
   corpse to quarantine, tombstone. Capacity stays booked; exit frees later. *)
SpawnFailStarted(k) ==
  /\ entry[k] = "connecting"
  /\ liveProc[k]
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ liveProc' = [liveProc EXCEPT ![k] = FALSE]
  /\ quarProc' = [quarProc EXCEPT ![k] = TRUE]
  /\ tomb' = [tomb EXCEPT ![k] = TRUE]
  /\ failClass' = [failClass EXCEPT ![k] = "b"]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ spawnPending' = [spawnPending EXCEPT ![k] = 0]
  /\ pin' = [pin EXCEPT ![k] = 0]
  /\ UNCHANGED <<waiters, builder, builderGen, spawnGen, gen, admission>>

(* Listing + binding proof complete — FENCED: the completion checks its own
   generation. A stale post-sweep completion dies harmlessly; a current one
   serves. (Pre-existing spawnPending already 1 from the commit step.) *)
SpawnListed(k) ==
  /\ entry[k] = "connecting"
  /\ liveProc[k]
  /\ spawnPending[k] = 1
  /\ spawnGen[k] = gen
  /\ entry' = [entry EXCEPT ![k] = "ready"]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ spawnPending' = [spawnPending EXCEPT ![k] = 0]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, builder, builderGen, spawnGen, failClass, gen, admission>>

SpawnListedStaleCancel(k) ==
  /\ spawnPending[k] = 1
  /\ spawnGen[k] # gen
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ spawnPending' = [spawnPending EXCEPT ![k] = 0]
  /\ pin' = [pin EXCEPT ![k] = 0]
  /\ IF entry[k] # "free" THEN workGen' = [workGen EXCEPT ![k] = gen] ELSE UNCHANGED workGen
  /\ UNCHANGED <<liveProc, quarProc, tomb, waiters, builder, builderGen, spawnGen, failClass, gen, admission>>

(* PROBE: a stale spawn completion REGISTERS anyway (missing list fence). *)
StaleSpawnListed(k) ==
  /\ StaleAllowed
  /\ spawnPending[k] = 1
  /\ spawnGen[k] # gen
  /\ entry' = [entry EXCEPT ![k] = "ready"]
  /\ workGen' = [workGen EXCEPT ![k] = spawnGen[k]]
  /\ spawnPending' = [spawnPending EXCEPT ![k] = 0]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, builder, builderGen, spawnGen, failClass, gen, admission>>

(*************************** ordinary lifecycle ****************************)

CallDone(k) ==
  /\ entry[k] = "ready"
  /\ pin[k] = 1
  /\ pin' = [pin EXCEPT ![k] = 0]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, waiters, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

RetireReady(k) ==
  /\ entry[k] = "ready"
  /\ pin[k] = 0
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ liveProc' = [liveProc EXCEPT ![k] = FALSE]
  /\ quarProc' = [quarProc EXCEPT ![k] = TRUE]
  /\ tomb' = [tomb EXCEPT ![k] = TRUE]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<pin, waiters, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

(***************************************************************************)
(* THE accounting exit event — deliberately NOT fenced: retired-child-gone   *)
(* dead fires at ANY generation and frees capacity + tombstone in one step. *)
(***************************************************************************)
ExitObserved(k) ==
  /\ quarProc[k]
  /\ quarProc' = [quarProc EXCEPT ![k] = FALSE]
  /\ tomb' = [tomb EXCEPT ![k] = FALSE]
  /\ failClass' = [failClass EXCEPT ![k] = "none"]
  /\ UNCHANGED <<entry, liveProc, pin, waiters, workGen, builder, builderGen, spawnPending, spawnGen, gen, admission>>

(* PROBE: the forbidden ladder outcome — a timeout clears the tombstone
   without the exit event. *)
TimeoutFrees(k) ==
  /\ TimeoutFreesNoExit
  /\ quarProc[k]
  /\ tomb[k]
  /\ tomb' = [tomb EXCEPT ![k] = FALSE]
  /\ UNCHANGED <<entry, liveProc, quarProc, pin, waiters, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

(* A parked waiter proceeds when its key is unblocked AND capacity exists. *)
WaiterWakeWithSpace(k) ==
  /\ admission
  /\ waiters[k] = 1
  /\ entry[k] = "free"
  /\ ~tomb[k]
  /\ builder[k] = 0
  /\ ProcCount < MaxChildren
  /\ waiters' = [waiters EXCEPT ![k] = 0]
  /\ entry' = [entry EXCEPT ![k] = "preparing"]
  /\ builder' = [builder EXCEPT ![k] = 1]
  /\ builderGen' = [builderGen EXCEPT ![k] = gen]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, spawnPending, spawnGen, failClass, gen, admission>>

WaiterCancel(k) ==
  /\ waiters[k] = 1
  /\ waiters' = [waiters EXCEPT ![k] = 0]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen, admission>>

(************************* pool replacement (sweep) *************************)

(* /mcp disconnect begins (Design §2): ONE fenced wave — admission closes,
   generation advances, waiters cancel, in-flight pins error with the
   write-indeterminate class, every entry retires per §3a.2–3 (live corpses
   to quarantine with tombstones), the map discards. Builders and spawn
   completions ARE continuations and survive by their OWN fence check
   (builderGen/spawnGen); process truth and tombstones stay on the owner. *)
SweepBegin ==
  /\ admission
  /\ gen < 2
  /\ gen' = gen + 1
  /\ admission' = FALSE
  /\ waiters' = [k \in Keys |-> 0]
  /\ pin' = [k \in Keys |-> 0]
  /\ entry' = [k \in Keys |-> "free"]
  /\ quarProc' = [k \in Keys |-> quarProc[k] \/ liveProc[k]]
  /\ liveProc' = [k \in Keys |-> FALSE]
  /\ tomb' = [k \in Keys |-> tomb[k] \/ liveProc[k]]
  /\ workGen' = [k \in Keys |-> gen + 1]
  /\ UNCHANGED <<builder, builderGen, spawnPending, spawnGen, failClass>>

(* The newer generation reopens: bootstrap re-run complete. *)
SweepComplete ==
  /\ ~admission
  /\ admission' = TRUE
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, waiters, workGen, builder, builderGen, spawnPending, spawnGen, failClass, gen>>

(* PROBE: an acquire forms an entry while the window is still closed (the
   missing admission gate class). *)
AcquireDuringClosed(k) ==
  /\ AcquireDuringClosedAllowed
  /\ ~admission
  /\ entry[k] = "free"
  /\ entry' = [entry EXCEPT ![k] = "preparing"]
  /\ builder' = [builder EXCEPT ![k] = 1]
  /\ builderGen' = [builderGen EXCEPT ![k] = gen]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, spawnPending, spawnGen, failClass, gen, admission>>

Next ==
  \/ \E k \in Keys :
      \/ AcquireHit(k) \/ SecondSpawn(k)
      \/ AcquireNewWithSpace(k)
      \/ (\E v \in Keys : AcquireNewWithVictim(k, v))
      \/ AcquireParked(k) \/ AcquireTombstoned(k) \/ AcquireDuringClosed(k)
      \/ PrepCommit(k) \/ BuilderCancelFull(k) \/ BuilderCancelOrphan(k)
      \/ SpawnGoLive(k) \/ SpawnFailNoProc(k) \/ NoProcLaysTombAction(k)
      \/ SpawnFailStarted(k) \/ SpawnListed(k) \/ SpawnListedStaleCancel(k) \/ StaleSpawnListed(k)
      \/ CallDone(k) \/ RetireReady(k) \/ ExitObserved(k) \/ TimeoutFrees(k)
      \/ WaiterWakeWithSpace(k) \/ WaiterCancel(k)
  \/ SweepBegin \/ SweepComplete

Spec == Init /\ [][Next]_vars

(****************************** invariants *********************************)

(* REQ-1: reservation truth never exceeds the budget. *)
CapacityBound == ProcCount <= MaxChildren

(* REQ-2/3: one process per key and tombstone/corpses pinned to each other. *)
NoDualProc      == \A k \in Keys : ~(liveProc[k] /\ quarProc[k])
LiveNeedsEntry  == \A k \in Keys : liveProc[k] => (entry[k] \in {"connecting", "ready"} /\ ~tomb[k] /\ workGen[k] = gen)
QuarNeedsTomb   == \A k \in Keys : quarProc[k] => tomb[k]
TombImpliesQuar == \A k \in Keys : tomb[k] => quarProc[k]

(* REQ-4/5: no old-generation entry exists; single-flight build per key. *)
NoStaleEntries    == \A k \in Keys : entry[k] \in {"preparing", "connecting", "ready"} => workGen[k] = gen
BuildSingleFlight == \A k \in Keys : builder[k] <= 1

(* REQ-pin: an in-flight count exists only on a live, current-generation
   entry (every failure leg and the sweep release it; the pin never outlives
   the entry it was taken on). *)
PinNeedsEntry == \A k \in Keys : pin[k] > 0 => (entry[k] \in {"connecting", "ready"} /\ workGen[k] = gen)

(* REQ-window: teardown admission gate — the closed window holds no map
   entries (entries only ever form while admission is open). *)
ClosedMapEmpty == admission = FALSE => (\A k \in Keys : entry[k] = "free")

(* (REQ-6's no-tomb-on-9a consequence is carried by TombImpliesQuar:
   a wrongly-laid-without-corpse tombstone violates it directly; a 9a proper
   never lays one — the reserved-legitimate overlap is characterization-free
   because TombImpliesQuar keys on corpse presence, not on failure history. *)=============================================================================
\* Modification History
\* v2 2026-12-24 for PR #510's §3a pool contract — fold formal-review
\*    findings: spawn/build completions are sweep-surviving fenced
\*    continuations (the StaleAllowed probe is now REACHABLE); teardown's
\*    admission window modeled (SweepBegin/SweepComplete); REQ-6 failure
\*    classes tracked with failClass; WaiterWakeWithVictim removed (no
\*    design counterpart); LiveNeedsEntry domain matches REQ-2.
