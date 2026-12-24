------------------------------- MODULE Model -------------------------------
EXTENDS Naturals, FiniteSets

(***************************************************************************)
(* The workspace-isolated MCP connection pool's lifecycle contract         *)
(* (Design docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §3a)*)
(*                                                                        *)
(* Safety-only by repo convention; NO termination claim (stuttering       *)
(* allows a forever-queued waiter or a silent exit observer). Timer and   *)
(* scheduling fidelity live in code, not the model. Probe switches pin    *)
(* the three defect classes the seats falsified across rounds r4-r9:      *)
(* SecondSpawnAllowed (duplicate same-key child), TimeoutFreesNoExit      *)
(* (kill-ladder timeout frees the reservation — never allowed in the      *)
(* accepted contract), StaleAllowed (a stale staged-home commit landing   *)
(* on a newer generation — the r5 class).                                 *)
(***************************************************************************)

CONSTANTS Keys,                \* {k1, k2}
          MaxChildren,         \* reservation budget: occupying entries + corpses
          SecondSpawnAllowed,  \* PROBE: acquire spawns a second process for a live key
          TimeoutFreesNoExit,  \* PROBE: ladder timeout clears the tombstone without exit
          StaleAllowed         \* PROBE: commit points skip the generation fence

VARIABLES entry,      \* per key: "free" | "preparing" | "connecting" | "ready"
          liveProc,   \* per key: a live child process exists (process truth)
          quarProc,   \* per key: a retired corpsed process not yet confirmed dead
          tomb,       \* per key: tombstone blocking same-key acquisition
          pin,        \* per key: in-flight calls on a ready entry, 0..1
          waiters,    \* per key: parked acquire queue, 0..1
          workGen,    \* per key: generation the ENTRY's work belongs to
          builder,    \* per key: staged home-build artifacts in flight, 0..1
          builderGen, \* per key: generation the build was started under
          gen,        \* pool generation
          admission   \* acquire admission open

vars == <<entry, liveProc, quarProc, tomb, pin, waiters, workGen, builder, builderGen, gen, admission>>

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
  /\ gen = 0
  /\ admission = TRUE

(***************************************************************************)
(* Capacity truth (Design §3a): the reservation, not just the process,     *)
(* holds a slot. Occupied = anything with an in-flight entry or a real     *)
(* process behind it (live or retired-unconfirmed).                        *)
(***************************************************************************)
Occupied(k) == liveProc[k] \/ quarProc[k] \/ entry[k] \in {"preparing", "connecting"}
ProcCount == Cardinality({k \in Keys : Occupied(k)})

Evictable(kSelf) == {v \in Keys \ {kSelf} : entry[v] = "ready" /\ pin[v] = 0}

(***************************** acquire paths *******************************)

(* In-flight use of a ready entry: one synchronous identity check + pin++. *)
AcquireHit(k) ==
  /\ admission
  /\ entry[k] = "ready"
  /\ workGen[k] = gen
  /\ pin[k] < 1
  /\ pin' = [pin EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, waiters, workGen, builder, builderGen, gen, admission>>

(* PROBE: acquire spawns a second concurrent child for a live key (the
   missing one-child guard class from r4). *)
SecondSpawn(k) ==
  /\ SecondSpawnAllowed
  /\ admission
  /\ entry[k] = "ready"
  /\ liveProc[k]
  /\ ~quarProc[k]
  /\ quarProc' = [quarProc EXCEPT ![k] = TRUE]
  /\ UNCHANGED <<entry, liveProc, tomb, pin, waiters, workGen, builder, builderGen, gen, admission>>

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
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, gen, admission>>

(* Cap full, an evictable victim chosen in the same step: park the caller AND
   retire the victim atomically (retire = map-remove + quarantine + tombstone,
   Design §3a.2 — capacity is NOT freed; the victim's exit will free it). *)
AcquireNewWithVictim(k, v) ==
  /\ admission
  /\ entry[k] = "free"
  /\ ~tomb[k]
  /\ waiters[k] < 1
  /\ ProcCount = MaxChildren
  /\ k # v /\ v \in Evictable(k)
  /\ waiters' = [waiters EXCEPT ![k] = waiters[k] + 1]
  /\ entry' = [entry EXCEPT ![v] = "free"]
  /\ liveProc' = [liveProc EXCEPT ![v] = FALSE]
  /\ quarProc' = [quarProc EXCEPT ![v] = TRUE]
  /\ tomb' = [tomb EXCEPT ![v] = TRUE]
  /\ workGen' = [workGen EXCEPT ![v] = gen]
  /\ UNCHANGED <<pin, builder, builderGen, gen, admission>>

(* Cap full, nothing evictable: park only (the design's "no victim" row). *)
AcquireParked(k) ==
  /\ admission
  /\ entry[k] = "free"
  /\ waiters[k] < 1
  /\ ProcCount = MaxChildren
  /\ Evictable(k) = {}
  /\ waiters' = [waiters EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, workGen, builder, builderGen, gen, admission>>

(* Tombstoned key: park behind the tombstone; spawning here is forbidden. *)
AcquireTombstoned(k) ==
  /\ admission
  /\ entry[k] = "free"
  /\ tomb[k]
  /\ waiters[k] < 1
  /\ waiters' = [waiters EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, workGen, builder, builderGen, gen, admission>>

(************************** build & spawn steps ****************************)

(* Fenced staged-build commit (§3a.8a): the generation check and the commit
   initiation are ONE synchronous step. A stale builder cancels itself with no
   pool-state mutation beyond its own reservation release. *)
PrepCommit(k) ==
  /\ entry[k] = "preparing"
  /\ builder[k] = 1
  /\ IF builderGen[k] = gen
     THEN /\ entry' = [entry EXCEPT ![k] = "connecting"]
          /\ builder' = [builder EXCEPT ![k] = 0]
          /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, workGen, builderGen, gen, admission>>
     ELSE /\ entry' = [entry EXCEPT ![k] = "free"]
          /\ builder' = [builder EXCEPT ![k] = 0]
          /\ workGen' = [workGen EXCEPT ![k] = gen]
          /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, builderGen, gen, admission>>

(* PROBE: commit points without the fence — a stale staged build LANDS. *)
StalePrepCommit(k) ==
  /\ StaleAllowed
  /\ entry[k] = "preparing"
  /\ builder[k] = 1
  /\ builderGen[k] # gen
  /\ entry' = [entry EXCEPT ![k] = "connecting"]
  /\ builder' = [builder EXCEPT ![k] = 0]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, workGen, builderGen, gen, admission>>

(* Spawn starts: the child process appears. *)
SpawnGoLive(k) ==
  /\ entry[k] = "connecting"
  /\ ~liveProc[k]
  /\ liveProc' = [liveProc EXCEPT ![k] = TRUE]
  /\ UNCHANGED <<entry, quarProc, tomb, pin, waiters, workGen, builder, builderGen, gen, admission>>

(* Spawn fails BEFORE any process exists (class 9a): the reservation releases
   synchronously, no tombstone is laid; an EARLIER tombstone (belonging to a
   different corpse) is untouched. *)
SpawnFailNoProc(k) ==
  /\ entry[k] = "connecting"
  /\ ~liveProc[k]
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, builder, builderGen, gen, admission>>

(* Process exists but startup fails (class 9b — handshake / proof / early
   activation): retire per §3a.2–3 in one synchronous step: map-remove,
   corpse to quarantine, tombstone down. Capacity stays booked; the exit
   event frees it later. *)
SpawnFailStarted(k) ==
  /\ entry[k] = "connecting"
  /\ liveProc[k]
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ liveProc' = [liveProc EXCEPT ![k] = FALSE]
  /\ quarProc' = [quarProc EXCEPT ![k] = TRUE]
  /\ tomb' = [tomb EXCEPT ![k] = TRUE]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<pin, waiters, builder, builderGen, gen, admission>>

(* The fenced self-cancel (§3a.8a): a builder whose generation advanced must
   reach its commit check and die quietly — even after the owning entry was
   already swept away by a teardown. Without this action nothing would ever
   clear it, and the key could never be rebuilt (the seats' fence wording
   requires the cancellation to belong to the builder, not the entry). *)
BuilderCancelStale(k) ==
  /\ builder[k] = 1
  /\ builderGen[k] # gen
  /\ builder' = [builder EXCEPT ![k] = 0]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, waiters, workGen, builderGen, gen, admission>>

(* Handshake + list + binding proof complete: the entry serves. *)
SpawnListed(k) ==
  /\ entry[k] = "connecting"
  /\ liveProc[k]
  /\ entry' = [entry EXCEPT ![k] = "ready"]
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, waiters, workGen, builder, builderGen, gen, admission>>

(*************************** ordinary lifecycle ****************************)

CallDone(k) ==
  /\ entry[k] = "ready"
  /\ pin[k] = 1
  /\ pin' = [pin EXCEPT ![k] = 0]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, waiters, workGen, builder, builderGen, gen, admission>>

(* Ready/pin-0 retirement (eviction by the acquirer above, or the idleTTL
   reaper walking the same retire path): remove from map, corpse to
   quarantine, tombstone — ALL in one synchronous step. *)
RetireReady(k) ==
  /\ entry[k] = "ready"
  /\ pin[k] = 0
  /\ entry' = [entry EXCEPT ![k] = "free"]
  /\ liveProc' = [liveProc EXCEPT ![k] = FALSE]
  /\ quarProc' = [quarProc EXCEPT ![k] = TRUE]
  /\ tomb' = [tomb EXCEPT ![k] = TRUE]
  /\ workGen' = [workGen EXCEPT ![k] = gen]
  /\ UNCHANGED <<pin, waiters, builder, builderGen, gen, admission>>

(***************************************************************************)
(* THE accounting exit event — deliberately NOT fenced (the r9 bookkeeping  *)
(* exemption): retired-child-gone-dead fires at ANY generation and lifts    *)
(* capacity + tombstone in one step. An old-generation corpse still         *)
(* unblocks its key after a remount.                                        *)
(***************************************************************************)
ExitObserved(k) ==
  /\ quarProc[k]
  /\ quarProc' = [quarProc EXCEPT ![k] = FALSE]
  /\ tomb' = [tomb EXCEPT ![k] = FALSE]
  /\ UNCHANGED <<entry, liveProc, pin, waiters, workGen, builder, builderGen, gen, admission>>

(* PROBE: the forbidden ladder outcome — a timeout clears the tombstone
   without the exit event. The corpse still counts against capacity, but the
   key is unblocked: new life on a live corpse (REQ-3 broken). *)
TimeoutFrees(k) ==
  /\ TimeoutFreesNoExit
  /\ quarProc[k]
  /\ tomb[k]
  /\ tomb' = [tomb EXCEPT ![k] = FALSE]
  /\ UNCHANGED <<entry, liveProc, quarProc, pin, waiters, workGen, builder, builderGen, gen, admission>>

(* A parked waiter proceeds only when its key is unblocked AND capacity
   exists (fence: current generation and admission too). *)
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
  /\ UNCHANGED <<liveProc, quarProc, tomb, pin, gen, admission>>

WaiterWakeWithVictim(k, v) ==
  /\ admission
  /\ waiters[k] = 1
  /\ entry[k] = "free"
  /\ ProcCount = MaxChildren
  /\ k # v /\ v \in Evictable(k)
  /\ waiters' = [waiters EXCEPT ![k] = 0]
  /\ entry' = [entry EXCEPT ![v] = "free"]
  /\ liveProc' = [liveProc EXCEPT ![v] = FALSE]
  /\ quarProc' = [quarProc EXCEPT ![v] = TRUE]
  /\ tomb' = [tomb EXCEPT ![v] = TRUE]
  /\ workGen' = [workGen EXCEPT ![v] = gen]
  /\ UNCHANGED <<pin, builder, builderGen, gen, admission>>

(* Waiter cancelled or its budget/signal died (also how the sweep clears). *)
WaiterCancel(k) ==
  /\ waiters[k] = 1
  /\ waiters' = [waiters EXCEPT ![k] = 0]
  /\ UNCHANGED <<entry, liveProc, quarProc, tomb, pin, workGen, builder, builderGen, gen, admission>>

(************************* pool replacement (sweep) *************************)

(* /mcp disconnect or reconnect in ONE atomic wave (Design §2 / §3a.7):
   admission closes inside the wave, generation advances (bounded), every
   waiter cancels, every in-flight pin errors with the write-indeterminate
   class, every entry retires into quarantine+tombstone, the map discards —
   then the newer generation reopens admission. Builders in flight become
   stale only via their OWN fence check (builderGen); process truth and
   tombstones persist on the accounting owner. *)
Sweep ==
  /\ gen < 2
  /\ gen' = gen + 1
  /\ waiters' = [k \in Keys |-> 0]
  /\ pin' = [k \in Keys |-> 0]
  /\ entry' = [k \in Keys |-> "free"]
  /\ quarProc' = [k \in Keys |-> quarProc[k] \/ liveProc[k]]
  /\ liveProc' = [k \in Keys |-> FALSE]
  /\ tomb' = [k \in Keys |-> tomb[k] \/ liveProc[k]]
  /\ workGen' = [k \in Keys |-> gen + 1]
  /\ UNCHANGED <<builder, builderGen, admission>>

(* NOTE: workGen refresh is bookkeeping, not work: no entry exists after a
   sweep, so the refresh cannot mint stale work. builderGen is deliberately
   untouched — a builder that outlives the wave is cancelled by its own
   fenced PrepCommit/SpawnStart checks. *)

Next ==
  \/ \E k \in Keys :
      \/ AcquireHit(k) \/ SecondSpawn(k)
      \/ AcquireNewWithSpace(k)
      \/ (\E v \in Keys : AcquireNewWithVictim(k, v))
      \/ AcquireParked(k) \/ AcquireTombstoned(k)
      \/ PrepCommit(k) \/ StalePrepCommit(k)
      \/ SpawnGoLive(k) \/ SpawnFailNoProc(k) \/ SpawnFailStarted(k) \/ SpawnListed(k)
      \/ CallDone(k) \/ RetireReady(k) \/ ExitObserved(k) \/ TimeoutFrees(k)
      \/ BuilderCancelStale(k)
      \/ WaiterWakeWithSpace(k) \/ (\E v \in Keys : WaiterWakeWithVictim(k, v)) \/ WaiterCancel(k)
  \/ Sweep

Spec == Init /\ [][Next]_vars

(****************************** invariants *********************************)

(* REQ-1: reservation truth never exceeds the budget. *)
CapacityBound == ProcCount <= MaxChildren

(* REQ-2/3: one process per key, and tombstone/corpses pinned to each other. *)
NoDualProc      == \A k \in Keys : ~(liveProc[k] /\ quarProc[k])
LiveNeedsEntry  == \A k \in Keys : liveProc[k] => (entry[k] # "free" /\ ~tomb[k] /\ workGen[k] = gen)
QuarNeedsTomb   == \A k \in Keys : quarProc[k] => tomb[k]
TombImpliesQuar == \A k \in Keys : tomb[k] => quarProc[k]

(* REQ-4/5: no old-generation entry exists; builds are single-flight per key. *)
NoStaleEntries    == \A k \in Keys : entry[k] # "free" => workGen[k] = gen
BuildSingleFlight == \A k \in Keys : builder[k] <= 1

=============================================================================
\* Modification History
\* Created 2026-12-23 by the orchestrator for PR #510's §3a pool contract.
