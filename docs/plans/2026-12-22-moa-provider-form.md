# Design: moa as a selectable model provider ("moa-provider"), v4

Status: **Converged (round 45, three-seat clean pair r44+r45) — ready for
implementation** — 45 rounds of three-seat review; roster history in §12.

Source baseline (the merge-base at branch creation): `next` @ `6421b818`
(branch `feature/moa-provider-form`). Review briefs pin `origin/next` at
their own dispatch time, separately.
Feature family: moa (tiered cascade routing), interaction realm. Harness line:
deepseek-harness 0.3.0-rc.4 (the pinned sibling line of `next`).

v3 folds BOTH round-2 reviews (codex delta + substitute first pass — the verdicts
and fold maps are tracked in §12). Headline changes from v2: turn-open latching
with batch-final-wins classification; a frozen state-matching order with the
claim's own text; restore-before-park; passthrough class; suppressed-late-settle;
per-tree dependency binding; P1-3's carried-effort advertisement rule; session
keying extended to the tier stores.

## 1. Goal and v1 scope

Today moa can only classify where the host awaits `routeBeforeAdmission(agent,
opening)` before `agent.followup(...)` (four call sites —
`packages/ui/tui/src/harness/driver-queue.ts:70,342`,
`packages/interaction/command-init/src/index.ts:25`,
`packages/compat/cc-plugin-loader/src/commands.ts:351`,
`packages/acp/cc-acp/src/session.ts:307`). The web lane's admission (harness
session-controller `prompt()` → `agent.followup(message)`) carries no such call,
and the installed 0.3.0-rc.4 bundle contains zero admission-hook references —
live-verified 2026-12-22: web CC sessions with `moa.enabled: true` produce zero
classification rows and zero `kind:"moa"` events while TUI sessions on the same
settings classify normally.

**Goal**: expose moa as a registered LLM provider — catalog route
`{provider: 'moa', model: 'moa'}` — selectable and servable in every lane with no
upstream change.

**v1 scope**: adapter module family in the moa package registered via
`ctx.llm.registerAdapter()` (`dsh-llm/src/index.ts:383`); claim-time classification
consumed by the adapter; judge/escalation adapted to the durable selection being
the `moa` route; catalog answers for every picker; coexistence with admission
mode; verified TUI/web parity.

**Non-goals**: upstream edits; provider-form as default; retry-then-stream
withdrawal; tool-turn escalation replay; judge default-on; multi-escalation
chains; replay continuation (withdrawn, §4.7); child-refusal behavior switch
(§7 policy note).

## 2. Decision record (unchanged)

| Option | Change surface | Works in web | Verdict |
|---|---|---|---|
| A. Upstream pre-admission hook | upstream + dsh-cc | yes | Rejected: upstream change unavailable |
| **B. moa as a registered LLM provider** | dsh-cc only | **yes** | **Chosen** |
| C. Wrap `followup`/`steer` | dsh-cc only | yes | Rejected: monkey-patching internals |

## 3. Probe evidence (phase-0 + round-1/2/spot checks)

| Probe | Result | Evidence |
|---|---|---|
| P-web-gap | web zero rows/events; TUI rows on same settings | greps, exit 0 |
| P-classify-sites | classification only inside `routeAdmission` via host-called `routeBeforeAdmission` | `moa/src/router.ts:342,346` |
| P-arm | pool `validateArming()` × real settings → `ok: true` | probe exit 0 |
| P-register | adapter members + catalog requirements; empty `reasoning.efforts` rejected | `dsh-llm/src/index.ts:160-290,856-861,917-934` |
| P-retry | failed-request recovery runs the OUTER provider's prepared policy via `agent/request-error`; `ctx.llm.stream` dispatches/normalizes only; the retry plugin executes `providerRetryPolicy` — an outer fully-resolved zero-retry policy is the correct lever | `agent-loop/src/agent.ts:525-560`; `dsh-llm-retry/src/index.ts:221,241`; `dsh-llm/src/retry-policy.ts:63-81` |
| P-replay | `forAdapter()` strips foreign `replayState`; `finish.replayState` + stamp sites | `dsh-llm/src/index.ts:1016-1035`; `dsh-llm/src/types.ts:486-507`; `agent-loop/src/agent.ts:550-555` |
| P-claim | `agent/inbox/claimed` fires PER MESSAGE with no opening flag; batches and mid-turn (steer/tool-result context/notice) claims share the turn number; turn numbers increment per turn | `dsh-agent-loop/src/inbox.ts:201-206`; `agent-loop/src/agent.ts:567-585,291-311` |
| P-consumers | counting/recording consumers of `llm/stream` enumerated; see §4.8 list | repo + harness greps (enumerated in round-2 review, re-verified in S4) |
| P-settings | integer convention: finite check → truncate → clamp; nonnumeric/NaN/±Inf → default | `moa/src/settings.ts:128-147` |
| P-child-inherit | children inherit `parent.model.current()` incl. effort unless overridden | `dsh-subagent/src/child-agent.ts:67-78` |
| P-stamp | assistant stamps record the outer route; frozen by G-stamp | §8 |

## 4. Architecture

### 4.1 Shape

```
packages/interaction/moa/src/
  provider/adapter.ts        # LlmAdapter: state-machine consume, forward, replay-strip
  provider/catalog.ts        # providerInfo/listModels/resolveModel answers
  provider/registration.ts   # ownership + surviving-owner re-election
  provider/pending.ts        # per-session provider-form state (§4.4)
preset row: packages/preset/cc/agent.shared.cordis.yml — `- id: moa-provider`
  inject: ['llm', 'settings', 'ccModelRoutes']
```

### 4.2 Route identity

Provider id `moa`; advertised model `moa` (`moa (tiered routing)`) — and the
picker posture (P2-10 fold): `listModels('moa')` returns the EMPTY list whenever
no resolvable ladder exists (the adapter contract's own off switch,
`dsh-llm/src/index.ts:234-244`), so the route is invisible in pickers in a
degenerate configuration and appears once resolvable; one warn-once log at
decision time covers the configured-but-degenerate case.

### 4.3 Claim-time classification with turn-open latching

Claim event facts (P-claim): `agent/inbox/claimed` fires once per claimed
MESSAGE with no opening flag; opening batches fire several consecutive claims
for the new turn; mid-turn claims (steered user text, tool-result contexts,
notices) share the CURRENT turn number; turns increment monotonically per
session (the agent is seeded with the durable `lastTurn` across resume).

Per-session state (`lastSeenTurn`, `lastClaim`, `records`, `postedTurns`) is
created only for sessions whose `agent.model.current()?.provider === 'moa'`
(admission mode untouched; its own classification gate ALSO hard-refuses when
the current pair is the moa route — hard exclusion inside `routeAdmission`),
at the FIRST event under that gate. **Transition turn (r6-r9 folds)**: the
doctrine applies ONLY to a LIVE, in-process-OBSERVED selection change into
the moa route — the plugin's live selection observer records
`selectionChangeToMoaTurn` at observe time for the session (LAST-wins on
repeated changes; it reads the agent's own turn counter, since no
provider-form state precedes the switch). AT THE CHANGE EVENT ITSELF — and only when a turn is ACTIVE at that
moment (an IDLE selection creates the marker but NO record) — the observer
creates the transition `passthrough` record (its `origin` is
`'transition'`) AND seeds `lastSeenTurn` from the agent's own turn counter,
so a stream arriving BEFORE the next claim already finds the record by
turn, exactly like a claim-created one. When the live selection LEAVES the moa route, the session's
provider-form state is DROPPED entirely (a later switch-back re-initiates
from scratch — no stale records are ever reused across legs). The durable
`user-select` sidecar rows and anything rehydrated from them are NEVER a
transition authority: they carry a clock but no TURN (r9/r10 pins). The
transition turn is exactly the turn that was ACTIVE when that live change
landed: an in-flight switch at turn N makes TURN N the transition turn (a
`passthrough` record: silent fallback for its remaining steps, NEVER a
fresh classification of the in-flight turn, matching admission mode's
no-reroute-mid-turn); a selection made while IDLE (after turn N completed)
changes nothing for turn N+1 — it classifies normally (the doctrine binds
to the active turn at change time, so the first genuine prompt after an
idle selection is never suppressed). A claim-created state WITHOUT such a
live-observed change (boot-fresh session, process restart, any session
whose selection predates the process) proceeds by the plain claim path
below (turn-open latching plus provenance classes — including restore-first
for escalation claims, so a process restart between an escalation dispatch
and its retry NEVER degrades the retry to passthrough; the §4.4 recovery
rules additionally cover the state-loss cases). When state is created from
a STREAM with no claim yet, the unknown-`T` rule of §4.4-2(d) applies
(silent `no-claim` fallback per call, no record).

A **turn record** is the per-turn carrier of everything the turn serves its
decisions: `{kind, disposition, token?, claimText?, promise?, decision?,
failure?, origin?, originSeq?, claimMessageId?}` — `claimText` is judge-input-BEARING (the provider-form judge
reads the WINNING claim from the record, never the last-wins capture slot:
a losing image/notice sibling can never starve or poison the judge;
admission capture is untouched, r9-codex #5) — with
`kind ∈ 'classify' | 'floor' | 'passthrough' | 'refusal'` and
`disposition ∈ 'open' | 'consumed-published' | 'consumed-silent' |
'suppressed'`. `records` is a `Map<turnNumber, TurnRecord>`; `postedTurns` is
the per-session set of turns that already wrote their route row (the
publish-once guard). RETIREMENT (codex-r16): a turn's record retires when
a LATER turn opens (records hold the live turn plus at most the previous
turn's concluded entry for its conclusion-tail readers; `postedTurns`
is bounded to the same recent-turns window,
capped by the same sliding rule — stale-claim rejection (`turn <
lastSeenTurn`) and publish-once are both preserved across retirement
since no retired turn can still be awaiting a serve or a publish;
long-lived multi-thousand-turn sessions cannot accumulate state.)

Claim handling:

1. Record `lastClaim = {turn, text, kind, at}` only AFTER the
   stale-claim check inside rule 2 (a `turn < lastSeenTurn` claim is
   dropped BEFORE the write, so `lastClaim` itself never holds stale
   data and the stale-claim fixture's no-mutation invariant covers it
   too, codex-r19 write-order fold). `lastClaim` is a DIAGNOSTIC slot,
   not state: a frozen turn's failed-restore frozen-continue is
   unaffected by (and may legitimately update) it (codex-r25).
2. **Turn-open latching with recovery disposition (r6-r10 folds)**: `turn >
   lastSeenTurn` turns the claim turn-opening: set `lastSeenTurn = turn`.
   Whenever the state's recovery outcome memoizes a verdict for THE CLAIM'S
   OWN TURN (not only on the creation edge — `recoveryDone` is the rebuild
   flag; the outcome is consulted at every turn-opening claim, r11 fold):
   - Order of precedence at THIS branch (identical to §4.4-2(b)'s AND
     §4.4-2(c)'s composite): `refusal-shaped match > ANY authority error >
     decision match > restored-floor serve (provenance-bound only) >
     clean`. A refusal-shaped match for the claim's turn ⇒ replay
     `MOA_FLOOR_UNRESTORABLE` ONLY when nothing is frozen for the turn
     (a frozen outcome frozen-continues per §4.4-2(c) — three-seat r21
     scope; the replay remains terminal, zero forwards, zero rows, the
     ONLY action allowed even under authority error); ANY authority reader
     error ⇒ a `passthrough` born DIRECTLY at `consumed-silent` (serving
     the fallback; a silent record of any
     recovery-verdict outcome — error or status-row-only — is born
     `consumed-silent`, NEVER `open`, so no opening-batch sibling can undo
     it; plain claim-class passthroughs (non-user / image-only kinds) are
     born `open` as always, so a later text sibling in the same opening
     batch still promotes them to `classify`, r13-codex split). A decision
     match ⇒ the silent record per §4.4-2(c) (status-row-only ⇒
     `passthrough` with the §4.5 fallback, born `consumed-silent` too).
   - Otherwise the normal latch below (clean authorities / plain path).
   Within one turn's claims, provenance classes carry precedence
   `escalation (floor/refusal) > classify > passthrough`. A same-turn claim
   whose class is STRICTLY HIGHER than the live record's class REPLACES the
   record — AND the equal-precedence `classify`-over-`classify` replacement of
   the opening-batch sibling rule — but ONLY WHILE the live record's
   disposition is `open`; any pending classification of a replaced record is
   aborted. A record whose disposition has left `open` (consumed, suppressed)
   is never reopened or replaced by any same-turn claim; records whose
   `origin === 'transition'` are additionally IMMUNE to replacement: the
   escalation carve follows the FINAL FROZEN SEMANTICS of §4.4-2(c) instead
   (nothing frozen ⇒ refusal-birth or floor record as the restore outcome;
   anything frozen ⇒ raise-and-keep on the existing record, NEVER a textual
   replacement and NEVER a refusal replay — three-seat r11-r18 folds). A same-turn
   claim of LOWER precedence, or a claim with `turn < lastSeenTurn` (stale),
   never alters provider-form state (matching admission mode, where mid-turn
   messages never re-classify).
3. **Provenance classes** (for the created record):
   - THE CARVE CONSULTS FIRST, IN FREEZE-STATE ORDER, RESTORE-CHECKED
     (r14-r24): on ANY turn — transition-origin or ordinary — an
     escalation-class claim FIRST asks whether ANY outcome is already
     frozen for that turn; on ANY frozen record (either origin) the
     claim NEXT runs the restore check — a SUCCESSFUL restore performs
     the LATE-ESCALATION PROVENANCE BINDING write of §4.4-2(c) plus its
     tierFor companion (the §6-named exception pair, the sole
     post-consume mutations); a FAILED restore performs NOTHING
     (frozen-continue; codex-r24 ordering). Frozen ⇒ §4.4-2(c)'s
     raise-and-keep (restorable) or frozen-continue (unrestorable) —
     the verdict NEVER re-derives a publishable outcome against a
     frozen turn. Nothing frozen ⇒ the per-turn composite verdict
     decides: a refusal verdict replays the terminal (zero forwards,
     zero rows), an authority error creates a `consumed-silent`
     passthrough, a decision match creates the silent ledger resume —
     and ONLY on a PUBLISH-CAPABLE outcome (clean OR restored-floor
     serve — the composite's fourth term; codex-r23 widening) does
     the provenance class below produce a fresh `floor`/`refusal`
     record. The carve never produces a publishable outcome against a
     refusal or authority-error verdict, including when the transition
     passthrough already forwarded.
   - `source.kind === 'moa-escalation'` → run the session-scoped **restore
     pass first** (§4.6), then create
     `{kind:'floor', disposition:'open', decision:{tier: floor},
     originSeq}`; empty floor creates `{kind:'refusal', disposition:'open',
     failure:'MOA_FLOOR_UNRESTORABLE'}`. Never classify. `claimText`/
     provenance of an escalation record comes from the restored origin
     followup (`originSeq` and the original user text), so the judge reads
     the ORIGINAL request, not the dispatch. FLOOR BINDING (r11-codex
     floor-binding fold): a floor serves ONLY for a turn whose own CLAIM
     carried escalation provenance (the record holds that provenance); a
     floor from the session-wide restore is never served to an unmatched
     turn (pre-claim streams take the unknown-`T` rule instead).
   - `source.kind === 'moa-escalation'`'s first-class claims are NEVER
     shadowed by the transition doctrine (critic r10 NEW-2 fold): an
     escalation-class claim always takes this class even on a transition
     turn (the transition passthrough is pre-empted for THAT claim).
   - any other non-`user` kind → create `{kind:'passthrough',
     disposition:'open'}`. Never classify, never consult floors.
   - `source.kind === 'user'` with an EMPTY canonicalized text (image-only
     opening) → create `{kind:'passthrough', disposition:'open'}` (there is
     nothing to classify; r5-critic nit).
   - `source.kind === 'user'` otherwise → create `{kind:'classify',
     disposition:'open', token, claimText, claimMessageId}` (both from the
     claimed message itself) and start the detached budgeted
     classification (claimed message + visible context, same input
     construction as admission mode).

4. Inside `stream(options)` (single options object): **purpose gate first
   (r6/r7 auxiliary folds)** — any request with `options.purpose !==
   undefined` (the compaction summarizer's `purpose: 'compaction'` is the
   concrete verified caller) BYPASSES the record store entirely: served by
   the §4.5 fallback tier, silently — AUXILIARY PATHS ARE EXEMPT FROM THE
   FLOOR RULE (it applies UNIFORMLY to the claim classes — classify,
   floor, passthrough — their fallback/decision computations floor to the
   same `serve = max(decision, floor)`; ONLY the auxiliary purpose-gated
   path is exempt uniformly; a floor-raised compaction summarization would
   be wrong, r8/r14 folds) — and the serve row carries
   `reason: 'auxiliary'`, `turnId: -1`, `bindOk: false`, and no `cache` —
   never classified, never touches records/postedTurns/status rows, even
   when it arrives with a valid `sessionId`. Scope note, normative:
   main-conversation requests are TODAY'S ONLY purposeless,
   sessionId-bearing streams reaching this adapter (verified callers surveyed
   in r7); the S4 enumeration gate (G-aux) asserts that third class EMPTY
   across repo + harness callers — `[(purpose set) | (no sessionId)]` — and
   any violator is retrofitted (given a purpose or stripped session) BEFORE
   the slice ships. With the gate passed: resolve the turn via §4.4's
   record lookup; `refusal` yields the terminal failure chunk;
   `passthrough` serves its stored silent decision (computed once at first
   consume, §4.5 fallback with reason `no-claim` initially) with no
   publication anywhere; a `floor` record serves tier = floor; a `classify`
   record serves its settled tier. The §4.5 floor rule applies to the
   CLAIM classes uniformly (classify, floor, passthrough — one sentence, no
   second floor rule survives anywhere; only the auxiliary purpose-gated
   path is exempt).

5. Forward: `ctx.llm.stream({...options, provider: tier.provider,
   model: tier.model, purpose: 'moa-forward', reasoningEffort: clampedOrOmitted})`,
   yielding every chunk except inner `replayState` (§4.7). The
   `'moa-forward'` key is DECLARED in the `LlmRequestPurposeMap`
   augmentation in S1 with its first use (codex-r40: the typed
   `ctx.llm.stream` entry point fails type checking until the
   augmentation lands — the declaration moves with the forward, not
   with S4's ledger work).
   TOOL PROJECTION CONTRACT (codex-r39→r43, ONE RULE): the OUTER
   dispatch runs `projectToolUpdates` against the moa CATALOG ENTRY
   BEFORE the moa adapter is invoked — `undefined` strips developer
   messages and deferLoading there; `'addition-only'` REBASES
   removals and first-additions-to-empty, stranding active tools
   (codex-r40/r42, run-verified); so the moa catalog entry DECLARES
   `toolUpdate: 'in-history'` — the maximally-preserving mode: the
   outer pass PRESERVES the update messages and message IDs, the
   raw materials reach the moa adapter unchanged, and the INNER
   tier's own projection (against its own `resolveModelInfo`)
   reproduces the DIRECT-tier wire. The moa adapter never
   re-projects, never strips, never clears. Same rule for
   MODALITY (codex-r40/r45): the moa entry declares `inputModalities`
   as the UNION of the ladder's individually resolvable routes' input
   modalities (an image-capable tier keeps images on the wire; the
   outer modality intersection must not strip them before the walk
   selects the tier) — and when the walk selects a TEXT-ONLY tier,
   the INNER projection against that tier's own model info replaces
   image blocks with the harness's stable placeholders
   (`projectImagesForTextModel` at the inner route — never at the
   moa entry FOR REQUESTS WHOSE OUTER UNION ADVERTISES IMAGE
   SUPPORT, codex-r45 scoping: an all-text ladder's outer union is
   text-only, and there the OUTER pass legitimately produces the
   placeholder — the inner-route claim covers exactly the
   image-capable-union case the direct-parity standard needs). §4.10's intersection line is correspondingly UNION for
   this dimension. The DEFERRED-TOOL named case in §8 pins the
   harness's own deferred-tools request-3 sequence and asserts the
   activation reaches the wire (tool_addition or an immediate
   declaration, whichever the DIRECT tier itself would send — the
   direct-parity standard, replacing r41's functional-equivalence
   descope). Residual, owned: a tier whose own `toolUpdate` is
   undefined still strips its developer messages — identical to
   that tier's direct behavior (never a moa-caused difference).
6. **Outer retry policy**: `providerRetryPolicy('moa')` returns a fully
   resolved zero-retry policy whose exact `ResolvedRetryPolicy` shape is
   pinned against `dsh-llm/src/retry-policy.ts:63-81` at implementation
   (never a partial literal, never `undefined` — the default is 5). The retry
   plugin executes the OUTER provider's prepared policy at step recovery; the
   moa adapter declares none (deliberate v1; composition deferred to §11).
7. **Publish transition (once per turn, atomic)**: revalidation FIRST — after
   ANY await in the consume path, before any serve/publish/forward, the
   adapter re-checks (i) the bookkeeping STATE OBJECT for this session is
   still the very one captured at consume entry (each purge-on-switch-away
   bumps the generation, so a held-by-reference stale map fails here,
   never serving a record from a removed state), and (ii) `records.get(T)`
   returns the SAME record object it parked with `disposition === 'open'`
   (identity revalidated after the await; a replaced/disposed record's
   serve is DROPPED and re-resolved from the current map — never served
   stale, r10/r11 folds; the still-open clause scopes the PRE-publication
   consume, later-step serves of a consumed record are legal by design).
   Then, on the FIRST serve of a
   `classify` or `floor` record — including a deadline crossing that freezes
   the fallback outcome as the classification's decision — perform exactly
   once, in one synchronous section, guarded by `postedTurns` (a repeat
   attempt for an already-posted turn suppresses entirely + warn-once):
   (a) freeze the served outcome `{turn, tier, servedRoute, cacheSource}`;
   (b) write `tierFor(sessionId, turn)`; (c) queue the status row; (d) append
   exactly one `route` ledger row for the turn (its `cache` records the
   acquisition: `'claim'` for claim-time, `'floor'` for floor;
   `fallbackReason` carries the reason on fallback serves); (e) set the record's `decision` to the frozen outcome and the
   disposition `consumed-published`; add the turn to `postedTurns`. A
   `passthrough` consume computes the SILENT decision exactly once — the §4.5
   fallback tier with reason `no-claim`, FLOOR-SUBJECT like every claim-class
   serve (one floor rule for the claim classes: classify, floor, passthrough;
   ONLY the auxiliary purpose-gated path is exempt, r9 fold) — and
   serves it for every later step of the turn with disposition
   `consumed-silent` and NEVER any finalize/tierFor/status row/route row
   (one formulation; floors are never consulted at claim for this class). A
   `refusal` consume writes exactly one `type:'route'` row for the turn
   (`cache:'floor'`, `bindOk:false`, `failure:'MOA_FLOOR_UNRESTORABLE'`),
   guarded by `postedTurns` like any other publish, with disposition
   `consumed-silent`; it yields the terminal chunk and NEVER appends a
   `serve` row (nothing is forwarded). Abort/replacement/`session/disposed` set `suppressed` and
   publish nothing; a suppressed turn serves the fallback silently on any
   later consume, never re-classifying.
8. **Survivorship (publication authority)**: a classification settles its
   result into the record only while `record.token === token &&
   record.disposition === 'open'`; any other settle is dropped entirely and
   its controller is aborted. A batch-sibling REPLACE or a new-latch
   supersession aborts the superseded classification identically, so a late
   detached settle can never overwrite the live record (r5-critic 1 fold;
   deleted self-reference retired with it).

### 4.4 Record lookup inside `stream()` (turn-anchored, no text matching)

Matching is anchored on the current turn, never on message text. The agent
loop serializes turns per session, so the turn a `stream()` belongs to is the
session's most recent claim: `T = lastSeenTurn`. `rec = records.get(T)`.

1. `rec` exists → serve per its kind and disposition as §4.3-4/-7/-8 describe
   (await its promise within budget when `classify` + `open`; the serve steps
   of the whole turn read this same record — compaction, hook/appended
   context, tool results, and canonicalization quirks can never route the
   continuation elsewhere, because no text property participates). An
   observer-origin record is NEVER fast-pathed blind: the composite verdict
   for its turn is consulted BEFORE the first forward of that record, and
   an escalation carve prefix-consults that verdict before producing any
   publishable floor/refusal outcome (a refusal/error-shaped verdict wins
   over the carve on an UNFROZEN turn; a frozen observer leg
   frozen-continues per (c) — r13-r23 fold).
2. No record for `T` → **recovery BEFORE anything else, normatively
   (r6-r11 folds; strict ordering)**. (a)+(b) run exactly ONCE per
   session-state creation, at ANY of the THREE creation paths — a
   claim-created state runs them BEFORE any record is created, a
   stream-first state DEFERS the windowed evidence selection until the
   first claim binds `T` (the window anchor is the binding claim's
   turn — evidence outside the live+previous window of THAT turn is
   historical and skipped, so a stream-first state cannot discard a
   durable refusal or publication the binding claim needs; the
   authority read happens AT BINDING ONLY — the scan is DEFERRED to the
   binding claim, one read per state lifetime total, and the verdict
   consumes that binding-time read, never a creation-time cache, so a
   refusal append landing any time before the binding claim is honored,
   codex-r20/r21 binding-read fold), and an
   observer-created state
   (transition) runs them at the EARLIER of its FIRST claim OR its
   first consume (so a stream-before-first-claim triggers the rebuild
   itself instead of finessing it; and before the transition record's
   FIRST forward, the (a)+(b) composite verdict for that turn is consulted
   exactly like a claim-created state's — a refusal- or match-shaped
   verdict replaces the transition passthrough with the refuse/silent
   outcome instead, so an observer leg never forwards past a durable
   refusal on an UNFROZEN turn, a frozen observer leg frozen-continues
   per (c) — r12-r21 folds, enumerated explicitly per r11) — with
   `recoveryDone` sticking for the state's life, so
   no entry point can consume a rebuilt record unchecked:
   (a) **Provenance restore (collect only)**: run the session-scoped restore
   pass (`restoreEscalationFloor` over this session's durable
   `moa-escalation` records) and hold the outcome; NOTHING is served or
   published yet — an open floor whose retry has not landed marks the
   turn's provenance as escalation.
   (b) **Publication-authority rebuild (strict readers; provider-mode
   scoped; sliding-window bounded)**: rebuild `postedTurns` for THIS
   session from the two durable authorities, loading only the entries of
   the SLIDING WINDOW relevant to the live turn window per §4.3's
   retirement rule (recent turns of THIS session, same window that
   retirement evicts beyond); older entries outside the window are simply
   SKIPPED from the match though still READ (the sidecar ledger is a
   flat PROFILE-LEVEL JSONL shared across a profile's sessions — the
   baseline path is preserved, so every state rebuild scans the
   profile's full routing history once, retaining evidence for ITS
   session only via `sessionId` strict-equality; malformed rows —
   unparseable lines, torn tails, schema-invalid rows — are skipped
   PER-ROW for ANY session (the reader's `readJsonl` already skips
   torn tails; a malformed row never aborts the scan and never removes
   a later valid row: a valid refusal appearing after a malformed line
   is still retained); the window bounds the
   EVIDENCE/RETENTION, not the read io — one full profile scan per
   state creation
   is the documented per-lifetime bound, codex-r18/r29 io honesty). The two authorities are EACH filtered to this session's provider-form
   evidence: the session's ledger `route` rows restricted to
   `via: 'provider'` (admission/legacy rows never count, r12 normative
   filter), AND the session's durable `kind:'moa'` status rows restricted
   to rows whose source payload carries BOTH the additive `{via:'provider'}`
   marker AND a well-formed numeric `originTurnId` — the full conjunct
   named identically at §4.9's contract bullet — that this design's own queuer sets
   (admission-mode notices of the same `kind:'moa'` family lack it and
   never count — the status authority CANNOT alias an admission notice to
   a provider publication, r12-codex marker fold). Both readers distinguish
   `ok | empty | error` (an error is NEVER an empty read; a strict
   sidecar-reader variant is an S4 work item). Policy by case, identical
   at §4.3-2's claim branch AND at (c)'s dispositions:
   `refusal-shaped match > ANY authority error > decision match >
   restored-floor serve (provenance-bound only) > clean`.
   A refusal-shaped match replays the terminal ONLY on a
   nothing-frozen turn (frozen ⇒ frozen-continue per (c); zero
   forwards, zero rows — the ONLY action allowed even under authority
   error); ANY authority reader erroring ⇒
   recover SILENT — fail-closed on publication (fallback serves, warn-once,
   zero publish, zero classification); a decision match for `T` ⇒ `T` is
   already published; BOTH readable and BOTH empty for `T` ⇒ the plain
   claim-class latch proceeds (classify/passthrough by provenance kind). The accepted-residual window stands owned: a
   publication whose ledger append died AND whose status row expired
   before landing is unobservable after state loss — the turn is freshly
   classified at its next claim and its publish may then duplicate
   (publish-once holds PER STATE
   LIFETIME, capped at one duplicated row per lifetime; identical both-lost
   evidence CAN repeat across lifetimes, each warned anew — no durable cap
   is claimed, per the r10 honesty pass); its observable trigger is "ANY publish
   after a state-loss recovery for this session — by the claim path or
   classification route" and it warns once, explicitly. EVICTION
   SIBLING (critic-r19/r20/r21): a fresh state's LIVE-TURN anchor is
   the binding claim's own turn, and any later old-turn claim is
   dropped by the stale-claim guard (`turn < lastSeenTurn`) — so within
   the serialized turn model this residual is UNREACHABLE (only a
   protocol violation that bypasses the claim serializer could reach
   it; no warn, bounded identically at one duplicated row per state
   lifetime; named so the residual family is closed). Adjacent residual, owned: a REFUSAL row is a
   single-authority publication (a refusal queues NO status row), so its
   replay marker survives EXACTLY as well as its one best-effort ledger
   append — the both-lost window for a refusal is "the append died",
   stated next to the decision window instead of hidden by the
   two-authority framing.
   (c) **Dispositions under the ONE composite (r12)**: consumed under the
   SAME literal order as (b) — `refusal-shaped match > ANY authority error >
   decision match > restored-floor serve (provenance-bound only) > clean`:
   - A refusal-shaped authority row for `T` replays the terminal ONLY
     when NOTHING is frozen for the turn (zero forwards, zero new rows;
     frozen-continue dominates over a late refusal row — three-seat
     r20 freeze-scope). It outranks any floor mark from (a).
   - ANY authority reader error sides silent (fallback, floor-subject) —
     a restored floor does NOT outrank a reader error.
   - A decision match resumes silently from the ledger row's
     `servedTier`/`servedProvider`/`servedModel` (zero re-classification;
     resume serve rows carry NO `cache` — a resume is not an acquisition) — the served route is
     `max(ledger served route, floor)` under the same floor rule, so a
     provenance-matched escalation floor above the recorded tier raises
     the resume to the floor (codex-r13 cell route); a status-row-only match
     (served-route triple not durable) ⇒ §4.5 fallback silently, warn-once.
   - FRESH PUBLICATION sits under the unfrozen publish-capable outcomes
     ONLY (codex-r22/r24 gate fix): fresh floor/refusal records are created
     and published when nothing is frozen AND the composite outcome is
     `clean` OR `restored-floor serve (provenance-bound only)` — the
     restored-floor outcome IS the composite's publish path for a fresh
     floor record (the composite's own fourth term names it; requiring
     literal `clean` there would make fresh floor publication
     unreachable, the exact defect codex-r22 found) — AND, for the
     fresh FLOOR branch only, (a) marked the turn's provenance
     escalation AND the turn's own RECORD carries that provenance
     (floor binding, provenance-matched turns only; the fresh REFUSAL
     birth needs no (a)-mark — its provenance is the claim's escalation
     class plus the failed restore, codex-r24 split) —
     publishing per the (b)-guarded transition (a `T` already posted
     suppresses its row per §4.3-7). An authority error or a refusal
     match with nothing frozen NEVER produces a fresh record. FROZEN
     handling stays independent of the verdict
     (three-seat r20-r22 unnest): LATE-FLOOR BINDING
     (r15-r17 folds; the FINAL frozen/unclean semantics) — given the
     SAME composite's outcome and regardless of entry path:
     - When NOTHING was served or frozen yet for the turn AND the
       composite outcome is publish-capable (clean OR restored-floor
       serve) AND the escalation's floor is UNRESTORABLE ⇒ refusal
       birth per §4.3-7 (0 forwards / exactly one `type:'route'` row
       {cache:'floor', bindOk:false, failure} / 0 status rows); the
       refusal's provenance is the claim's own escalation class plus the
       FAILED restore — the (a)-mark is not required for a refusal
       birth (codex-r23/r24 source fix); bullets
       1-2 inherit the FRESH PUBLICATION gate verbatim (an
       authority-error or refusal-match turn with nothing frozen NEVER
       produces a fresh record — critic-r22/codex-r22 conjunct).
     - When NOTHING was served or frozen yet for the turn AND the
       composite outcome is publish-capable (clean OR restored-floor
       serve) AND a floor IS restored ⇒ serve the floor per the
       ordinary floor path (provisionally published per §4.3-7; same
       gate).
     - SERVE-ROW ORIGIN IDENTITY (codex-r30/r32): `type:'serve'` rows
       gain the additive field `originSeq?: number` (present on EVERY
       serve of a RETRY-CHAIN turn of that origin — marked retries,
       raised silent-resume turns, and raised status-only resumes
       alike: any turn whose record carries escalation provenance or
       a decision-resume from it; ABSENT on auxiliary serves, which
       never feed the restore max). (iv)'s serve-row fold reads the
       origin's serves by `originSeq` STRICT-EQUALITY ALONE — the
       sole filter (codex-r33 simplification: a reason- or
       cache-based exclusion layer is REDUNDANT and harmful —
       fallback-reasoned serves of a retry-chain turn carry originSeq
       and the fold MIRRORS the in-memory recordFloor of every
       decision forward (FORWARD-FLOOR invariant) — fallback-reasoned
       or not — so counting them is truthful by construction
       (a fallback serve is floor-subject: never below the live
       floor; critic-r34 phrasing); the r30-r32 cache and
       reason exclusions are retired; a no-cache resume serve and a
       reasoned fallback serve alike count, max-immune); §8 tests two
       origins in one session (a higher-tier serve of origin B —
       marked OR a raised silent/status-only resume — must not lift
       origin A's restored floor, and B itself restores to its higher
       rung).
     - When ANY frozen outcome already exists for the turn (classify-
       frozen published, silent-error, decision-resume, or plain
       passthrough, of any entry leg) AND a floor IS restored ⇒ the
       LATE-ESCALATION PROVENANCE BINDING (codex-r21/r23): the matching
       late escalation claim binds its floor to the frozen record —
       transition-origin OR ordinary alike — by writing `{originSeq,
       floorTier}` into that record's decision (the winning claim,
       disposition, and prior publication all preserved verbatim; the
       record's EXISTING kind and origin are preserved verbatim —
       `classify`, `passthrough` (either origin: a transition-origin OR
       an ordinary image-only/non-user turn), or a silent-error record's
       kind alike; nothing about the binding write rewrites either
       field);
       the raise below then reads the bound floor.
       remaining steps' serves RAISE to the LIVE FLOOR
       `max(frozen route, bound floor, bookkeeping floor)` on
       the existing record — no new record, no new route/status rows
       (per-forward `serve` telemetry continues), the published ledger
       and verdict untouched; the raise also promotes `tierFor` for this
       turn to the RESOLVED RUNG ACTUALLY FORWARDED — ONE RESOLUTION
       shared with the forward (codex-r24/r25/r26 alignment): the
       tierFor companion and the forward BOTH derive from §4.5's walk
       AT FORWARD TIME, from the LIVE FLOOR
       `max(frozen route, bound floor, bookkeeping floor)` as its starting
       tier
       (never the raw floor, never the pre-walk max; when the walk must
       climb above the max because lower rungs are unresolvable, the
       SERVED tier is what the walk forwarded and the judge's fromTier
       matches it; and a ladder/alias change landing between the claim
       and the forward moves the served rung and the recorded tierFor
       TOGETHER — no claim-time snapshot of tierFor is ever taken, the
       binding write carries the floor and the companion is settled
       when the walk runs, codex-r26 single-resolution; across MULTIPLE
       post-raise forwards of the same turn, tierFor follows the LATEST
       forwarded rung — each forward re-settles it, never pinning to
       the first, critic-r27 re-settlement) — and the FORWARD-FLOOR
       INVARIANT (codex-r28 mechanism change, replacing the r27
       late-binding-scoped reconciliation): EVERY DECISION forward —
       fresh floor record and late-binding raise alike — ends by
       recording the rung it actually served into escalation
       bookkeeping AND re-settling tierFor to that same rung (a single
       per-forward update for BOTH values on every marked retry,
       ordinary and late alike — codex-r29 unification):
       `recordFloor(sessionId+originSeq, servedRung)` +
       `tierFor := servedRung` (monotonic, never lowers, preserves
       retriesUsed). Consequently:
       (i) the judge's next `recordRetryUsed(fromTier = servedRung)`
       always matches the live floor (dispatch-time fromTier IS
       tierFor, which IS the last served rung — no desync possible on
       ANY path); (ii) the DURABLE ESCALATION CHAIN is read MONOTONIC,
       not strictly chained: each row's `fromTier` may equal OR EXCEED
       the previous row's `toTier` (a climb-above-max serve makes the
       next escalation's fromTier strictly greater), so
       `restoreFromEscalations` relaxes its strict-chain check to
       non-decreasing and still rebuilds the floor as
       max over `toTier` — a reconciled chain remains restorable
       (codex-r28 durable-chain monotonicity; restart-after-second-
       dispatch fixture added to G-retry); the relaxation is SCOPED TO
       PROVIDER MODE ONLY — the admission-mode caller keeps the strict
       adjacency check verbatim (§7 single-session parity; the helper
       takes a MODE FLAG parameter (the chosen mechanism, critic-r30 N4), codex-r29); (iii) every subsequent walk
       of the raised turn starts from the LIVE FLOOR
       max(frozen route, bound floor, bookkeeping floor) — the live
       floor constrains the walk, so a later forward can never select
       a rung below the recorded floor and `recordFloor` can never hit
       its decrease guard (codex-r28 walk-start constraint); (iv)
       RESTART FLOOR PRESERVATION (codex-r29): the in-memory
       recordFloor rung of a climb-above-max serve writes no durable
       escalation row, so the claim-time restore ALSO folds in this
       session's ledger `serve` rows — the recovered floor is
       max(escalation-chain toTier, the session's max serve-row tier)
       for the origin — a crash between the higher forward and the next
       dispatch cannot serve below the last recorded live floor —
       OWNED RESIDUAL (codex-r30/r31): serve rows are best-effort
       fire-and-forget (§4.9 write boundary), so a crash in the
       enqueue-to-flush gap — or an append failure — can lose the
       higher serve row entirely; in that window the recovered floor
       degrades to the escalation-chain max — and the degradation CAN
       PERSIST: if the lower rung becomes resolvable again after the
       restart, the walk serves it and stays there until the next
       escalation (NO re-climb promise — a self-correcting re-climb
       was r29's overstatement, codex-r31); this is the accepted
       residual's full extent, exactly the both-lost family's shape —
       never asserted impossible, always bounded. OBSERVABILITY SPLIT
       (codex-r31): an APPEND FAILURE is observable (`appendJsonl`
       `onError` ⇒ warn-once); a CRASH-LOST row is NOT — the
       surviving evidence is indistinguishable from a retry that
       never climbed, so no warn is promised in that window. The
       residual's degrade path (floor falls back to the chain max;
       the walk proceeds) has its own unit fixture — the
       DEGRADE-PATH cell in §8's recovery matrix (grep
       "DEGRADE-PATH unit fixture"). (G-retry-full, S4, adds the
       crash-window family: the live barrier asserting the chain,
       retry count, and monotonic second-dispatch recovery, the
       controlled serve-row-fold fixture asserting the restored
       floor, and the claim-authority replay fixture — each
       assertion in its own seat, codex-r35/r36) —
       the binding write's sole companion update, both being the
       §6-named exception pair (IN-MEMORY ONLY — the durable route row
       of an
       earlier publish is not rewritten) so the judge's fromTier reads
       the effective tier and escalation bookkeeping never targets
       at-or-below the actually-served tier. The promotion updates the
       EFFECTIVE tier for an ALREADY-MARKED turn only: a silent resume
       (restart-spanning) stays judge-ineligible regardless of the
       raise — §4.6's eligibility boundary dominates, absent a
       subsequent fresh claim-driven publish (codex-r18/r19 folds).
       Raised SERVE rows on a
       decision-resume keep the
       resume's NO-`cache` (it is NOT an acquisition); a serve born
       FROM the floor keeps `cache:'floor'`.
     - When a frozen outcome exists and the floor is UNRESTORABLE ⇒ the
       frozen outcome simply keeps serving (the refusal outcome is NOT
       replayed on a frozen turn (the frozen record's own doctrine is
       terminal for what it froze — a refusal verdict never re-derives
       it); log+ warn-once; terminal replay happens only when the turn had no
       frozen disposition yet).
   The carve runs in the SAME freeze-state order as §4.3-3 (frozen ⇒
   raise-and-keep/frozen-continue FIRST — the verdict never re-derives a
   publishable outcome against a frozen turn; nothing frozen ⇒ the
   composite verdict); on a publish-capable outcome (clean OR
   restored-floor serve) WITHOUT a frozen outcome it PUBLISHES (either
   above); WITH a frozen outcome it NEVER publishes again (three-seat
   r20-r22 alignment).
   Owned boundary: a silent resume never re-binds
   `tierFor(sessionId, turn)`, so the judge's provider-mark eligibility
   stays false for a turn spanning a restart — fail-safe, acceptable in
   v1 while the escalation floor itself remains restored (§6 row names it).
   (d) **Unknown `T`** (fresh state, stream-first with no claim yet): serve
   the §4.5 fallback silently with rows carrying `turnId: -1` and
   `bindOk: false` — a silent `no-claim` fallback per call, with NO lazy
   classification and NO record, so no repeated classify and no sentinel
   record ever binds turns together. Until the first claim binds `T`, the
   stream-first oracle is EXACTLY this and nothing else (a restored floor
   or authority outcome can only take effect once a claim exists to bind
   provenance to; the baseline restore itself requires an opening with
   `originSeq`, codex-r13 same-turn oracle constraint).
   (e) **There is no lazy recovery path (r14-codex reachable-shape fold)**:
   with turn-anchored records, every genuine opening is classified at CLAIM
   time (detached), and a stream can never precede its own turn's claim in
   this loop — a reachable `known-T ∧ no-record` state cannot occur, so the
   former lazy-inline branch was dead text making unkeepable promises.
   Claim-time classification fully subsumes it. Writer-retired remnants,
   kept ONLY for reader tolerance on historical rows: the `cache` value
   `'lazy'` and the `fallbackReason` value `'lazy-impasse'` REMAIN VALID
   ON READ and are NEVER WRITTEN by this design (new serve rows use
   `cache: 'claim' | 'floor'` only, and the `'no-claim'` reason family).
Escalation turn walk-through: retry followup claims → restore-first → `floor`
record created (decision already holds the floor tier); every step of the
turn serves the record; a crash between dispatch and retry resumes to the
followup's re-claim, and the restore pass rebuilds the floor from durable
records alone (never a refusal while valid records exist).

### 4.5 Fail-open and terminal catalogue (N3/n1 fold)

Fallback tier (`moa.provider.fallback-tier`, default `'blueprint'`): served on
`classify-failed`, `classify-timeout`, `unarmed`, `tier-unresolvable`,
`no-claim` (and the RETIRED read-only token `lazy-impasse`, listed for
historical-row readers only — the lazy path was removed in r14, so this
catalogue never emits it) — where `no-claim` fires when a
decision could not be associated with any claim. With the floor rule
`serve = max(decision, floor)` and never below floor. `no-claim` (and the
retired `lazy-impasse` for historical readers) serves the fallback tier —
they are NOT terminal conditions (n1 fold).

Terminal failures (each a named finish-chunk failure, never a silent serve):
- `MOA_FLOOR_UNRESTORABLE` — refusal marker hit.
- `MOA_SELF_ROUTE` — a resolved tier names provider `moa` (per-use check, fail
  loud once per process).
- `MOA_NO_SERVABLE_RUNG` — the decision tier and every lower eligible rung
  failed to resolve, WHERE "eligible" means floor-permitting at every step
  (the floor rule binds the walk itself); WALK ORDER (codex-r24/r29):
  "the floor" in this walk is ALWAYS the LIVE FLOOR
  `max(frozen route, bound floor, bookkeeping floor)` — the bookkeeping
  floor is a hard lower bound on every path, ordinary floor records
  and late raises alike (a descending forward is unreachable by
  construction); the search descends from the decision tier to that
  floor inclusive; if NO
  resolvable rung exists in that descending span, it then checks the
  floor itself and ABOVE the floor upward (to the masterplan ceiling)
  for the lowest resolvable floor-permitting rung — a usable rung ABOVE
  the floor (e.g. an unresolvable `blueprint` floor with a usable
  `masterplan`) MUST be served, so this failure marks only the
  exhaustion of resolvable floor-permitting rungs on BOTH sides of the
  floor; the floor-walk fixture pins the above-floor case.

### 4.6 Judge, escalation, restore (P1-4/P1-6/P1-7 fold; F4/F5 fold)

- **Common gates, factored (F5 fold)**: eligibility for ACT evaluation requires
  ALL of, independent of mode: `acceptance.enabled`; the turn is effect-free by
  the existing judge snapshot doctrine (no executed tool calls in the turn);
  root scope (`isSubagentAgent` guard); a distinct next rung exists on the
  mode's ladder oracle; and retry budget remains for the origin, READ from the
  booking state per origin (`chainCount(origin) < max-escalations` — an
  explicit read, because `recordRetryUsed()` itself enforces invariants, not
  the configured budget).
- **Mode oracle**: admission mode keeps today's full gate set
  (`validation.ok && arming.isArmed()` plus its existing companions,
  `judge.ts:158-184,419-423`). Provider-form substitutes exactly one component:
  `providerMarked :=` the adapter bound `tierFor(sessionId, turn)` for a
  provider-form turn, with the LADDER oracle taken from the adapter's
  RESOLVED ladder (its own generation), never `validation.ladder`. Judge
  INPUT for provider-marked turns comes from the turn RECORD (`claimText`,
  plus escalation provenance when chained) — the record selection IS the
  precedence-winning claim, which the shared capture slot cannot express.
  Retry-origin identity is bound BY MESSAGE ID, never by text
  (r11-r12 folds): the record stores `claimMessageId` — the claimed
  `UserMessage`'s own `id` (present on every claimed message, and durable
  on the appended `user/message` event) — and the escalation's `originSeq`
  is derived as the seq of the durable `source.kind === 'user'` event whose
  `data.id` equals the record's `claimMessageId`. Identical TEXT repeated
  within a turn (steered or resubmitted) can never steal the retry origin,
  and a same-text notice never counted. NO match ⇒ the turn is
  escalation-ineligible with a log-once (never a fabricated origin). So:
  `eligible = acceptance.enabled && commonGates && (admissionOracle ||
  providerMarked)` — a marked tool turn or a budget-exhausted origin fails the
  common gates regardless of marking.
- **ACT order under provider-form (F4 fold)**: (0) re-check
  `agent.model.current()?.provider === 'moa'`; departure vetoes and logs
  `stale: selection left moa route` — checked BEFORE any bookkeeping; (1) the
  same monotonic `recordRetryUsed(originSeq, fromTier, toTier)` keyed
  `(sessionId, originSeq)`; (2) the same provenance followup dispatch;
  (3) **never `model.select(toSelection)`** — the provider-form branch of the
  judge's dispatch removes that call outright (today's site:
  `judge.ts:380-388`): under provider-form the durable selection REMAINS
  `{provider:'moa', model:'moa'}`, so the retry turn's claim passes §4.3's
  provider gate and reaches the adapter's floor path; the escalated tier is
  carried exclusively by the recorded floor. Admission-mode ordering and its
  select path are byte-identical.
- **Restore-before-park**: the session-scoped restore pass
  (`restoreEscalationFloor` over this session's durable `moa-escalation`
  followups PLUS this origin's decision serve rows per §4.4-2(c)(iv),
  idempotent per session per process, `state.ts:119-140`,
  `escalation-restore.ts`) runs at every escalation-class claim BEFORE reading
  any floor. PROVENANCE EQUIVALENCE (codex-r25): a SUCCESSFUL claim-time
  restore (the live, non-restart retry chain — the common case where the
  state predates the first escalation and step (a) ran before any
  escalation record existed) establishes the (a)-mark for the claiming
  turn exactly as a state-creation-time restore would; the two restore
  sites are provenance-equivalent, so a fresh floor publication is never
  unreachable on the live chain. §8 tests the UNINTERRUPTED retry (no
  restart between dispatch and retry claim) alongside the restart
  recovery fixture.
- **Session-keying inventory** (S3, grep-pinned): the singleton stores migrate
  to `(sessionId, …)` keys: escalation bookkeeping `(sessionId, originSeq)`,
  **`turnTier`/`tierFor(turn)` → `tierFor(sessionId, turn)` with all readers
  (judge `fromTier`/eligibility sites, runtime-state sticky writes)**,
  `lastClaimedTurn`, capture, pending-admission, row queue, and the arming
  machine's live fields. The existing moa spec suite is the no-diff gate for
  single-session behavior. (Fold note: `turnTier` is process-global keyed by
  bare turn today, and turn numbers restart per session — without this
  migration two web sessions collide; P1-6 verbatim.)

### 4.7 Replay policy (unchanged policy, corrected hazard note)

The moa adapter never yields inner `replayState` outward (stripped before
`finish`), so moa-routed history never carries state the runtime would strip
anyway (`forAdapter`, `dsh-llm/src/index.ts:1016-1035`). Replay continuation is
withdrawn for served turns in v1 (owned, documented, asserted by G-stamp);
adapter-owned wrap/unwrap restoration is deferred (§11).

### 4.8 Accounting and purpose tagging (P2-11 fold)

Inner forwards carry `purpose: 'moa-forward'` (module augmentation of
`LlmRequestPurposeMap`, `dsh-llm/src/types.ts:554-558`; same pattern as moa's
`MessageSourceMap` kinds). Skip conditions are added at the record site of each
consumer that counts or records per physical stream, verbatim list (re-verified
by grep at S4): **context-crusher** (`defer/pass.ts:93` exclusion site),
**cache-health** (record site), **reasoning-fold** (`index.ts:78-88` record
site), **input-ledger** (`observe.ts:455-474` record/observer sites). Acknowledged-benign
consumers left untouched: `session-checkpoint-policy` (double flush is
idempotent). Verified-clean-by-construction: advisor-watchdog,
compaction-cost-gate, dsh-timeline main-request filter, session-title, token
meter (no `llm/stream` listener), and the cc-model-aliases `llm/stream` guard
(service.ts:141 region) — it neither counts nor records; the live hazard it
implies: a mis-resolved tier route pointing at a System One alias fails at
forward via that guard (mapped by the §6 taxonomy row for tier-forward guard
failures). Any further counter found by the S4
enumeration joins the skip list before the slice ships (enumeration output
pinned in the slice PR).

### 4.9 Durable ledger schema (r2-item-12 fold)

Additive fields on `routing.jsonl`:
- `type: 'route'`: `sessionId` (new on every new row; a JSON string, or the
  literal `null` for sessionless diagnostic calls — never another session's
  identity, and per-session readers compare by strict string equality so
  `null` rows are excluded by construction; F6 fold), `via: 'provider' |
  'admission'` (absent ⇒ legacy), `servedTier?`, `servedProvider?`,
  `servedModel?` (present on every DECISION serve — classify and floor;
  ABSENT on refusal rows, which serve nothing), `effectiveEffort?`,
  `cache: 'claim' | 'floor'` (plus the reader-tolerant
  retired value `'lazy'`, never written since the lazy path was subsumed),
  `originTurnId`, `bindOk`,
  `fallbackReason?` (closed enum: `classify-failed | classify-timeout |
  unarmed | tier-unresolvable | no-claim`, plus the retired read-only
  value `lazy-impasse` for historical rows), `failure?`
  (the refusal row's terminal code, e.g. `MOA_FLOOR_UNRESTORABLE`),
  and `scope?: 'child'` (absent ⇒ root; additive, computed from the claim's
  agent via the existing subagent guard). Diagnostics go to the log, never
  the row. Route rows exist for classify serves, floor serves, and refusal
  consumes (which carry `failure` and no `served*`); they never exist for
  `passthrough`/suppressed/silent serves.
- `type: 'serve'` per forwarded request: `{type:'serve', sessionId, turnId,
  tier, provider, model, effectiveEffort?, bindOk, reason?, cache?, originSeq?,
  scope?: 'child'}` (originSeq present on every retry-chain turn's
  decision serves — marked retries, raised silent resumes, and raised
  status-only resumes alike, per §4.4-2(c) SERVE-ROW ORIGIN IDENTITY,
  codex-r32/r33)
  where `cache ∈ 'claim' | 'floor'` (plus reader-tolerant `'lazy'` on
  historical rows) records the acquisition of the
  serve's decision and `reason` is present on unbound and fallback serves
  (additive, from the same closed enum extended with `auxiliary`; route rows
  exist only for classify/floor/refusal outcomes per §4.3-7).
- **Status rows as publication authority (r14 marker site)**: this design's
  own queued status rows are `kind:'moa'` notice payloads carrying the
  additive fields `{via:'provider', tier?, model?, originTurnId}` — BOTH
  `via:'provider'` AND a well-formed numeric `originTurnId` are REQUIRED
  for any row that may stand in as a provider-form publication authority
  (an unmarked row, or a marked row whose `originTurnId` is missing or
  malformed, NEVER enters the authority match — the turn's evidence then
  stands ONLY on its ledger route row(s), losing the status authority);
  admission-mode
  notices never carry the marker, so `kind:'moa'` alone never qualifies
  (the reader contract both sides of queue/reader share, closing the
  marker site).
- Readers: USER-selection baselines skip `via:'provider'` rows; per-session
  readers select by `sessionId`; provider rows are never treated as user
  writes (reader enumeration grep-pinned in S3).
- Write boundary (r5-codex #6): every publish appends EXACTLY ONE best-effort
  row per document point (`appendJsonl` enqueue, fire-and-forget); persistence
  is NOT awaited before forwarding (ordering/latency wins over durability of
  instrumentation); a write failure logs warn-once and never blocks or alters
  the serve; `bindOk` reflects in-memory bind state only, not ledger
  persistence.

### 4.10 Catalog answers (P1-3/P2-8 fold)

- `providerInfo('moa')` → `{id:'moa', name:'moa (tiered routing)'}`;
  `listModels('moa')` → one entry or empty per §4.2's posture.
- **Tree scope (r8 fold)**: catalog answers are computed from the SLOT
  OWNER tree's ladder. On a re-election, the new owner compares its resolved
  ladder against the previous owner's hash: divergence triggers a warn-once
  and a recompute + `llm/models-updated` re-emit (ladders are equivalent by
  design — both trees read the same user namespaces; divergence is a defect
  signal, never a silent fork).
- `resolveModel('moa', 'moa')` — **session-independent by design (F1 fold)**:
  `resolveModel`/`prepareCall` receive provider/model/signal only (no session,
  no requested effort — `dsh-llm/src/index.ts:255,272`), so every answer must
  be computable without learning WHO is asking:
  - context window = minimum over individually resolvable ladder routes,
    omitted when none resolve;
  - reasoning efforts = the **union of advertised efforts across every
    individually resolvable ladder route** (computed from the alias chain one
    route at a time — meaningful even when collective ladder validation fails,
    keeping a degenerate-mode configuration's catalog honest); `reasoning`
    omitted only when the union itself is empty;
  - `inputModalities` = ladder-wide UNION (codex-r40 reversal of the
    r8 intersection: the outer modality intersection must not strip
    images before the walk selects an image-capable tier — the INNER
    tier's own projection handles text-only selection); uncomputable
    dimensions omitted.
  - `toolUpdate` = `'in-history'` (codex-r42, run-verified: the
    maximally-preserving mode — the outer pass keeps developer
    messages and update message IDs so the inner tier's projection
    reproduces the direct wire; `'addition-only'` strands tools on
    replacement sequences — see the TOOL PROJECTION CONTRACT in
    §4.3's forward step). The frozen carried effort is validated against exactly this union
    at call preparation (`dsh-llm/src/index.ts:905-937` rejects before the
    adapter sees the call), so union-wide-but-not-intersection effort always
    passes preparation and is then clamped per tier at the FORWARD boundary
    (below), with `effectiveEffort` recorded per serve row. Residual, owned:
    after a re-arm that shrinks the union, a session still carrying an evicted
    effort hits the harness's `UNSUPPORTED_REASONING_EFFORT` at step
    preparation until the selection is re-written — surfaced loudly, healed by
    re-selecting the route or changing effort (§6 taxonomy row).
- Forward boundary: a carried effort absent from the tier's OWN advertised
  efforts is REMOVED from the inner options (per-tier re-clamp against that
  tier's `resolveModelInfo`).
- Invalidation (codex-r41/r42 widened): catalog answers recompute on
  `settings/updated` for the `moa` namespaces AND for every TIER
  provider's own settings namespaces (a capability-only edit — e.g.
  a pi-ai `modelOverrides` input change — does NOT re-register or
  emit anything, so the tier namespaces are the only signal the
  union gets, codex-r42; a fixture asserts a newly prepared request
  carries the image after the edit) AND on `llm/models-updated` from
  any tier's provider EXCLUDING `provider === 'moa'` itself
  (critic-r42: the listener must never hear moa's own recompute
  emit — a self-referential ladder would livelock recompute/emit
  before the forward-time `MOA_SELF_ROUTE` guard is ever reached;
  the same exclusion applies at LADDER ARMING — a rung resolving to
  `moa/<any>` is rejected LOUD at arming time, and the SELF-ROUTE
  CHECK runs BEFORE any catalog metadata lookup so `resolveModel`
  never recurses through `moa/moa`, codex-r42).
- The `settings/updated` trigger namespaces above ADDITIONALLY
  INCLUDE `model-aliases` (generation counter — an alias-only edit can
  retarget a rung without any tier-provider refresh, so it is a
  first-class trigger, codex-r43), AND each recompute emits
  `llm/models-updated` (the harness's own event for this,
  `dsh-llm/src/types.ts:26-31`) so pickers re-render.
- OWNED RESIDUAL, generation drift (its own bullet,
  代席-r42/r43 editorial): the outer preparation freezes the moa
  entry's model metadata, so a ladder update landing in the
  preparation-to-dispatch window can serve an image-capable tier
  the PLACEHOLDER from a then-text-only union (bounded, self-heals
  on the next request; never asserted impossible).

### 4.11 Coexistence and presentation (n4/n5 fold)

Admission-mode disarm on selecting the `moa` route; admission routing never
classifies provider-form sessions (§4.3 gate 1/2's hard exclusion inside
`routeAdmission`); `moa.enabled` gates admission mode only; `moa.acceptance.*`
governs the judge in both modes. Statusline activation oracle widened: the moa
statusline channel renders whenever admission-mode overlays are active OR
provider-marking exists for the session (today's oracle is admission-only,
`runtime-state.ts`-adjacent — the provider path is additive). Status-row
concession, now exhaustive: the row lands at the next pre-step splice or
expires — for single-step turns, and likewise for any turn that ends (normal
or by streamed failure) before a later pre-step exists. Never a
mis-attribution; rows carry `originTurnId`.

### 4.12 Registration ownership (P2-13 fold)

Each mounted tree builds its OWN adapter instance and deps resolver (settings
reader, routes, forward stream) — sibling contexts are not interchangeable
(precedent `moa/src/index.ts:60`). A process-level module slot
`{provider, ownerTreeTag, adapterInstance}` guards the `moa` id:

- First apply registers and writes the slot. Later same-tree re-entry skips
  (identity match). A foreign instance (duplicate package copies — including
  an HMR-doubled copy) fails mount LOUD. The scheme assumes one shared module
  instance across preset trees — the same assumption today's moa core already
  makes (`index.ts:137-152`) and now stated.
- Owner fiber disposal removes the id (`dsh-llm/src/index.ts:383-410`) and
  emits `llm/adapters-updated`; each surviving tree re-checks on that event
  and the first to observe the absence re-registers its OWN adapter and takes
  the slot. A loser's `DUPLICATE_ADAPTER`-class throw is reconciled as
  "another tree won — adopt the slot" and proceeds mounted. DEPOSIT ORDERING:
  every tree's per-tree deps resolver is written into the process-level slot
  registry at apply time, BEFORE any registration attempt, so the winner's
  adapter can always resolve a loser-tree session's dependencies (a tree that
  never deposited — a stale copy — degrades those sessions to
  `tier-unresolvable` with a warn, never a sibling's settings). The bounded
  `NO_ADAPTER` window between owner disposal and survivor registration is
  accepted explicitly: it exists only across preset-tree unmounts (process
  exit in practice), and any dispatch racing it surfaces the harness's own
  `NO_ADAPTER` failure once.
- Request-time dependencies resolve BY SESSION: claims record
  `sessionId → treeTag`; forwarding uses that tree's resolver; a session whose
  tree unmounted fails open with `tier-unresolvable` (never a sibling's
  settings). For requests with NO recorded mapping (auxiliary calls,
  sessionless calls, pre-first-claim fallback serves): the adapter uses the
  SLOT OWNER tree's resolver — a live tree by construction — as the
  documented degraded default (identical composition by preset; never a
  stale tree; r7-codex resolver fold).

## 5. Settings (P2-9 fold: one provider key only; budgets reused)

| Key | Type / clamp | Default |
|---|---|---|
| `moa.provider.fallback-tier` | `sketch\|draft\|blueprint\|masterplan`, else coerced + warn-once | `blueprint` |

Provider-form classification REUSES the existing `moa.classify-budget-tokens`
and `moa.call-budget-ms` (one budget family, one clamp convention —
`settings.ts:128-147`: finite check → truncate → clamp; nonnumeric/NaN/±Inf →
default). Extended via the existing registerNamespaceSafe convention;
absent-preserving readers yield defaults.

## 6. Error and edge taxonomy

| Case | Outcome |
|---|---|
| claim-path classify pending past consume deadline | fallback tier; `route` row `fallbackReason: 'classify-timeout'` — a deadline crossing freezes the fallback as the classification's decision (the publish transition applies once; the same rule holds for every claim-path failure reason) |
| classify throws / System One unreachable | same asymmetry as above under `classify-failed` |
| auxiliary request (`options.purpose !== undefined`) on the moa route | fallback tier; serve row `reason: 'auxiliary'`; zero record interaction |
| LIVE-observed mid-turn switch INTO the moa route | transition turn (transition-origin `passthrough`): silent fallback for the turn's remaining steps; idle selection after turn N does NOT create one (turn N+1 classifies) |
| recovery: provenance restored (open floor) | turn serves per restored floor/refusal; zero classification |
| recovery: ANY authority reader erroring (NO refusal row present — with a refusal row the refusal outranks it per §4.4-2(b)) | silent fallback (fail-closed); warn-once; zero publish, zero classification |
| authority match restricted by mode | only `via:'provider'` ledger rows (admission/legacy rows never stand in), and status rows admitted only when the row payload carries BOTH the `{via:'provider'}` marker AND a well-formed numeric `originTurnId`; a marked row missing/malformed on the ID is treated as an unmarked status row (ledger-route authority alone) |
| recovery: `T` already published (dual-authority match) | serve `max(ledger-recorded tier, floor)` silently (zero re-classification, floor-rule consistent); status-row-only authority ⇒ serve `max(fallback, floor)` silently, warn-once |
| recovery: `T` matched by a REFUSAL-shaped ledger row | nothing frozen: replay `MOA_FLOOR_UNRESTORABLE` (zero forwards, zero new rows); frozen: frozen-continue (§4.4-2(c)) |
| recovery: a turn serving after silent resume can never be judge-marked | `tierFor` stays unbound for it (fail-safe; the escalation floor itself stays restored) |
| escalation claim on a turn already frozen + restorable floor | bind `{originSeq, floorTier}` into the record's decision; raise to the walk-resolved rung from the LIVE FLOOR `max(frozen, bound, bookkeeping)` (§4.5's walk may climb above it), zero new rows, serve telemetry continues (kind AND origin preserved verbatim, whatever the record's existing kind; winning claim preserved) |
| fresh state + out-of-protocol old-turn claim (bypassing the claim serializer) | the only reachable shape of the eviction sibling — the serialized model drops old-turn claims via the stale guard; if a protocol violation reaches it, an ordinary latch with a possible duplicate (bounded per state lifetime) |
| recovery: both authorities readable but BOTH EMPTY for `T` | ordinary latch by the claim's provenance class (never-posted turn; a route row per §4.3-7 possible) |
| accepted residual: ledger append lost + status row expired (both-lost) | the turn is freshly classified at its next claim and its publish can duplicate — capped at one duplicated row PER STATE LIFETIME; cross-lifetime repeats possible under identical evidence, each warned (§4.4-2(b) honesty note) |
| recovery: unknown `T` (stream-first, no claim) | silent `no-claim` fallback per call; rows `turnId: -1`, `bindOk: false` |
| ladder degenerate at decision time | fallback tier; row `unarmed`; warn-once |
| tier unresolvable at forward | §4.5 walk order: descend decision→floor inclusive, then floor and above upward to the masterplan ceiling; `MOA_NO_SERVABLE_RUNG` only when BOTH sides are exhausted |
| tier names provider `moa` | `MOA_SELF_ROUTE` (once per process) |
| floor unrestorable at escalation claim | publish-capable + nothing frozen ⇒ `MOA_FLOOR_UNRESTORABLE` + exactly one `route` row (`cache:'floor'`, `bindOk:false`, `failure`) — never a serve row; any frozen outcome ⇒ frozen-continue (no terminal, no new row) |
| durable refusal row present, nothing frozen (regardless of an authority reader error too) | terminal replay of `MOA_FLOOR_UNRESTORABLE` — zero forwards, zero new rows (refusal outranks reader error in the composite, codex-r24 split) |
| authority reader error only, no refusal row, nothing frozen | silent fallback serve (never a fresh record) |
| tier route rejected by an outside stream guard (e.g. System One alias) | the inner call's own failure propagates per the inner-throw rule; ladder hygiene: such tiers' arming-time resolution SHOULD exclude System One routes (config hygiene, logged) |
| suppressed turn (aborted/superseded claim work) consumes | fallback served silently; zero classification, zero publish |
| image-only (empty-text) opening | `passthrough` — fallback serve with serve-row reason `no-claim` |
| token-replaced / disposed / aborted classification | suppressed publication everywhere (§4.3-7) |
| aborted adapter call (`options.signal`) | no serve, no publication |
| mid-turn claim after consume | no provider-form state change (§4.3-2) — EXCEPT a late escalation-class claim on a frozen turn with a successful restore, which performs the LATE-ESCALATION PROVENANCE BINDING write of §4.4-2(c) (`{originSeq, floorTier}` into the existing record's decision) plus its tierFor companion — the §6-named exception PAIR, the sole post-consume mutations (codex-r22/r24) |
| `passthrough` opening | its stored silent decision when computed, else fallback `no-claim` (silent; zero publish, §4.3-7) |
| no `sessionId` in options | fallback `no-claim` (no global slot) |
| carried effort evicted by a re-arm shrinking the resolvable union | harness `UNSUPPORTED_REASONING_EFFORT` at step preparation (documented residual in §4.10); healed by re-selecting the route or changing effort |
| inner stream throws | tier call's own terminal failure; no outer retry |
| subagent on the moa route | classification runs; judge/escalation never ACT |
| session's tree unmounted | fail-open `tier-unresolvable` |

## 7. What must NOT change (observable invariants)

- Admission-mode behavior and arming truth table are byte-identical for
  SINGLE-SESSION admission mode; for concurrent sessions, the §4.6 keyed-store
  migration changes cross-session isolation only (removing today's collision
  surface — a strict improvement, not a behavior change within one session).
- No upstream edits; no runtime monkey-patching.
- Judge/escalation subagent scoping (`isSubagentAgent` untouched).
- Ledger paths; additive-field-only evolution.
- The `moa-forward` purpose touches exactly the §4.8 list.
- **Subagent inheritance stays v1 policy**: children inherit
  `parent.model.current()` (`child-agent.ts:67-78`); child sessions on the moa
  route ARE classified (claim-time code can see the agent, so child-refusal
  would be implementable — the choice is explicit policy, not mechanism);
  judge/escalation remain root-scoped; provider rows carry additive `scope`.

## 8. Test and probe plan

Unit (`tests/provider-*.spec.ts`): turn-open latching incl. class
precedence (`escalation > classify > passthrough`; batch-final sibling
replace absorbs no escalation), transition-turn passthrough doctrine, token
survivorship/abort suppression, turn-anchored record lookup (same-turn step
reuse across runtime-context/hook splices, tool results, and post-bind
compaction — NO text property participates), publish-once via `postedTurns`
incl. its dual-authority strict-reader rebuild (ok/empty/error split;
error ⇒ silent fail-closed), refused publish-repeat
suppression, silent-decision persistence for passthrough and silent resumes,
restore-before-anything recovery (open-floor first; ledger-unreadable →
silent; unknown-T → silent `no-claim`), refusal ledger doctrine (one route
row, `failure` field, zero serve rows), auxiliary purpose gate, floor rule +
terminals (incl. floor-permitting walk and usable-lowest), replay strip,
catalog union/per-route computation/omission + `llm/models-updated`
emission, forward effort strip, zero-retry policy shape, purpose
augmentation, consumer skip pins, per-tree re-election incl. DUPLICATE
reconciliation + deposit ordering + slot-owner catalog scope + ladder-
divergence warn, session isolation (concurrent sessions incl. same turn
numbers). Recovery case matrix FULL (canonical composite literal `refusal-shaped
match > ANY authority error > decision match > restored-floor serve
(provenance-bound only) > clean` — identical to §4.3-2/§4.4-2(b)/(c),
refusal replay as the ONLY error-surviving local action). Oracle columns:
expected forwards / NEW route rows appended / DURABLE status rows
CREATED this turn (queued rows expiring unserved do not count):
{refusal+error+floor ⇒ 0/0/0 ONLY on a nothing-frozen turn; a FROZEN
turn under this overlap serves 1/0/0 with the next-route assertion
(restorable floor ⇒ raise-and-keep; unrestorable ⇒ frozen-continue);
clean+provenance-matched escalation with UNRESTORABLE floor AND NOTHING
FROZEN YET ⇒ refusal birth per §4.3-3/§4.3-7 (0 forwards / 1
type:'route' row {cache:'floor', bindOk:false, failure} / 0 status rows);
clean+provenance-matched WITH a frozen outcome ⇒ the LATE EVENT ITSELF:
raise-and-keep (restorable) or frozen-continue (unrestorable) — each
0 forwards / 0 NEW route rows / 0 NEW status rows for the LATE EVENT
(the frozen refusal+error+floor cell likewise asserts the next served
route: restorable floor ⇒ raise-and-keep; unrestorable ⇒ continue)
(the frozen turn's earlier own forwards/route/status entries stay
intact verbatim; per-forward `serve` telemetry continues); the oracle
ALSO asserts the NEXT forwarded request's tier and route after the
raise (restorable ⇒ the walk-resolved rung from the LIVE FLOOR
max(frozen, bound, bookkeeping)
— which may climb above that max when lower rungs are unresolvable;
unrestorable ⇒ the prior frozen route verbatim) — a no-op handler
fails the cell;}
decision+error ⇒ silent fallback 1/0/0; decision+floor ⇒ silent resume
max(ledger,floor) 1/0/0 (a resume publishes NOTHING, status rows
included); status-row-only match ⇒ silent resume max(fallback,floor)
1/0/0; clean-or-restored-floor+provenance-matched ⇒ publish as §4.3-7 (1
serve / 1 route row / 0-1 durable status rows by later pre-step
survival — the restored-floor composite outcome is the publish path);
both-unreadable ⇒ silent fallback 1/0/0; DEGRADE-PATH unit fixture
(the higher serve row absent — append lost or crash-unflushed — with
the escalation chain at the lower toTier AND the chain-max rung
RESOLVABLE after restart: assert BOTH the restored floor and the
forwarded tier equal that chain-max rung, codex-r33); accepted both-lost window ⇒
ordinary claim-class latch (a possible duplicate route row: 1/1/0-1) —
each outcome READ FROM §4.3-2/§4.4-2/§4.9, none invented by this matrix;
plus MARKER fixtures for the status authority — the marked well-formed
row gets its own POSITIVE status-authority assertion, while {marked
missing-ID, marked malformed-ID, unmarked} each yield NO status authority
(ledger-route authority alone);
SELF-ROUTE ladder fixture (codex-r42): a ladder with one rung
resolving to `moa/<any>` and otherwise valid routes FAILS LOUD at
ladder arming (never at catalog build, never at forward); the
listener's moa-exclusion keeps recompute/emit from livelocking;
TWO-ORIGINS fixture: two escalation origins in ONE session, BIDIRECTIONAL
(codex-r33/r34) — origin B's ONLY higher evidence is a
FALLBACK-REASONED, NO-CACHE, status-only resume serve (the strictest
flavor on BOTH retired-filter axes: the fixture fails if the reader
drops no-cache rows OR reason-bearing rows — either retired filter's
residue is caught); assert BOTH that B restores to its own higher rung
AND that origin A stays at its own floor (the restore max is
originSeq-scoped; asserted per §4.4-2(c) SERVE-ROW ORIGIN IDENTITY); UNINTERRUPTED-RETRY fixture (the
live chain: provider state already initialized, dispatch and claim in
the SAME process — claim-time restore establishes the (a)-mark, fresh
floor publication succeeds, exactly one new route row; alongside the
restart recovery fixture); LADDER-CHANGE fixture (a ladder/alias update
landing between the claim and the forward: the tierFor companion and
the forward share ONE resolution — both derive from the walk at
forward time, so a rung newly unresolvable (or newly resolvable) moves
the served rung and the recorded tierFor together, codex-r26);
stream-first ((d), unknown-T oracle
ONLY: 1/0/0 until the first claim binds; after the binding claim, a
positive fixture asserts matching durable authority TAKES EFFECT — the
authority read happens AT BINDING ONLY (no refresh; one read per state lifetime), never a stale
creation-time cache, codex-r20 binding-read); judge-eligibility
fixtures: a PUBLISHED raise's judge reads the promoted effective tier,
and a raised SILENT-RESUME turn stays unmarked (§4.6 boundary); the
tierFor-vs-forwarded pairing is asserted in ONE fixture (the resolved
rung the walk actually forwarded and the tierFor the companion write
recorded are the SAME value — including the lower-floor case, where
fromTier stays at the frozen serve, and the climb-above-max case,
where fromTier follows the walked rung); the fixture drives a SECOND
forward of the same raised turn (possibly after a mid-turn ladder
change) and asserts the pairing AGAIN on the latest rung — never
pinned to the first, critic-r27/代席-r28 re-settlement); the
binding write is asserted at record level (`{originSeq, floorTier}` in
the decision; kind AND origin preserved verbatim, whatever the
existing kind — asserted for both a `classify` and a `passthrough`
frozen record, transition-origin and ordinary alike; the winning
claim preserved verbatim); observer first-consume
(rebuild fires there identically).
`via:'provider'`-only ledger rows AND status rows carrying BOTH the
`{via:'provider'}` marker AND a well-formed numeric `originTurnId`
(schema site §4.9); escalation carve-over-immunity case (a frozen
transition outcome raised or continued by an escalated claim on the
SAME turn — frozen-keep, NEVER replaced-and-published; refusal birth
only when nothing was frozen, three-seat r18 shape);
transition-turn scoping (live in-flight switch vs idle vs restart vs
boot-fresh; observer-created record; purge-on-switch-away); RETIREMENT
cells: long-session turn progression keeps `records`/`postedTurns`
bounded to the live+previous window; a claim for a retired (stale) turn
never mutates state; the rebuild scans only window-relevant rows as
evidence (one full read per state lifetime, io-bounded per state, not
per turn); a conclusion-tail reader still reads the previous turn's
concluded record; auxiliary floor
policy (exempt); replacement disposition guard (open-only) +
transition-origin immunity; stale-record after-await revalidation; judge
input = record claimText (any classify record; floor/refusal carry provenance).

Composition: pinned row in `composition.spec.ts`; web generated-patch guard
update. Manifest: additive markers on `engine.moa`; parity regen.

Live probes (isolated profiles, `scripts/web-cc-layer-probe.mjs` pattern; the
System One stub mirrors the `@dsh-cc/systemone` client contract — POST
`{model, state, questions}` → `{baseURL}/v1/systemone` with the strict
validation shape; the canned LLM tier fixture is a NEW ~100-line
OpenAI-compatible chat/completions SSE server built in S3 (with the
System One stub, one commit before their consumers — the §9 schedule
is normative) — no existing fixture covers it — pinned against pi-ai's `openai-completions` wire
expectations; every gate prints PASS/FAIL plus the assertion payload):

- **G-catalog**: `moa` visible in `listProviders()`/`listModels('moa')` on web
  and TUI boots; degenerate-mode assertions SPLIT (codex-r39): the
  provider entry REMAINS in `listProviders()` (it stays registered)
  while `listModels('moa')` is EMPTY — the absence check applies
  only to the model list, never the provider entry.
- **G-route**: web boot, `{moa, moa}` selected, one genuine message ⇒ exactly
  one `route` row (`via:'provider'`, pinned tier, canned served pair), canned
  server saw exactly one physical request, response in transcript.
  DEFERRED-TOOL named case (codex-r40/r41/r42, DIRECT-PARITY
  standard): the DeepSeek Messages adapter against a
  Messages-protocol fixture server (NOT the chat/completions SSE
  server — the DeepSeek adapter posts to `/messages`,
  codex-r42): the harness's own deferred-tools request-3 sequence —
  the wire shows whatever the DIRECT tier itself would send for the
  same sequence (the outer `in-history` pass preserves the update
  IDs; the activation reaches the wire as `tool_addition` or an
  immediate declaration per the tier's own projection), and the
  all-deferred-tools shape stays deferred (`defer_loading` intact,
  `tool_addition` carrying the activation).
  MIXED-MODALITY named case: an image-capable canned tier receives
  the image block intact; a text-only canned tier receives the
  harness placeholder (inner-route projection); CAPABILITY-EDIT leg
  (codex-r43/r44): the leg's ladder starts ENTIRELY TEXT-ONLY (no
  image-capable tier anywhere — reusing the mixed ladder's existing
  image tier could pass on stale catalog metadata, codex-r44): a
  live `llm-pi-ai` `modelOverrides` input edit mid-session adds
  image capability to the canned tier provider — the probe asserts
  the served wire CHANGES from the placeholder to the image block
  on a NEWLY prepared request (fails if the outer catalog
  invalidation is missing), pinned here rather than §4.10's
  promise alone. The SELF-ROUTE ladder fixture runs in S3 (arming is S3's
  surface).
- **G-parity**: same on the TUI boot.
- **G-acp**: the ACP lane composition (same preset tree) lists the route.
- **G-fallback**: question server 500/timeout ⇒ fallback tier + reasons.
- **G-retry (barrier scope, S3)**: acceptance enabled, non-shadow;
  the probe profile pins `max-escalations >= 2` wherever a second
  same-origin dispatch is driven (the common gates admit it only
  under budget, §4.6; substitute-r34);
  scripted reject ⇒ escalation followup + floor-tier retry. Crash
  barrier — restart the DSH SERVER process (the bookkeeping owner: its
  in-memory EscalationBookkeeping dies with it), in the explicit
  sequence: boot the isolated harness, force the reject and let the
  dispatch land, with the SAME pre-claim hold and persisted-splice
  witness on the FIRST dispatch's followup as on the second
  (codex-r38 first-dispatch extension: the retry's `user/message`
  is written only after its claim settles, so killing at that
  witness leaves NO queued retry for the resumed driver to deliver —
  the probe holds the FIRST followup's inbox claim too and
  witnesses the PERSISTED `agent/inbox/spliced` record (target
  next-turn, the followup's exact ID in `inserted`) as its durable
  stop signal — a harness-owned artifact, never the S4-scheduled
  routing.jsonl writer, codex-r36 slice dependency; "durable" means
  a persisted JSONL read — never the in-memory event API whose
  appends ride a write-behind window, 代席-r36; and the probe
  asserts the ID REMAINS QUEUED at the kill checkpoint — an
  acknowledged hold confirms the claim never happened before the
  kill, so the fixture proves the PRE-CLAIM boundary itself, not
  merely that a claimed message could be restored, codex-r39),
  then
  terminate via a DISPOSAL-BYPASSING path (SIGKILL-class — SIGTERM
  runs graceful disposal and would clear the inbox, codex-r37;
  wherever this barrier's reconciled-chain leg drives a second
  pre-termination dispatch, the same hold and spliced-record witness
  apply — INCLUDING the queued-at-kill checkpoint assertion (the
  second followup's exact ID remains queued at the kill checkpoint,
  explicit on this leg too, codex-r40), critic-r37),
  restart it with the same profile,
  resume the SAME session id, then drive the retry turn. Assert the
  floor is served and the retry count preserved — proving rebuild from
  durable records alone (the in-memory owner is gone). The fixture's
  canned tier/question servers play NO role in the barrier. The
  publication-authority assertions of the recovered claim (dual-reader
  checks) belong to S4's rerun — **G-retry-full** — which re-drives
  the same sequence against the strict reader and ledger wiring once
  S4 lands them (codex-r27 scheduling split; the S3 barrier asserts
  the recovery path, S4 asserts its publication authority).
- **G-stamp**: stamps literal `{provider:'moa', model:'moa'}`; canned server's
  request log proves the real wire route; REPLAY STRIP (codex-r43):
  an inner canned fixture that EMITS `replayState` in its finish —
  the probe asserts `replayState` is ABSENT from the outer finish
  chunk (the withdrawal §4.7 pins).
- **G-account**: crusher fixture owns defer state; one physical request ⇒ each
  §4.8 consumer's counter +1 exactly; durable token-usage projection +1.
- **G-dual-mount**: cc + vwa trees; entry survives either unmount; foreign
  instance fails loud; session→tree resolution holds.
- **G-aux**: enumerate every `ctx.llm.stream`/llm caller across repo +
  harness deps; assert the third class EMPTY — every non-main caller either
  sets `purpose` or omits `sessionId` (asserts §4.3-4's gate premise live).

## 9. Implementation slices

- **S1**: `provider/pending.ts` (§4.3-4.4 state machine) + `provider/adapter.ts`
  (consume/forward/replay/terminals), classifier extraction; the
  `'moa-forward'` `LlmRequestPurposeMap` augmentation (with the
  forward's first use — S1 must type-check standalone, codex-r40/r41);
  state-machine specs.
- **S2**: catalog + registration + preset row + composition pins; catalog /
  re-election / posture specs; G-catalog (+ G-acp) probe.
- **S3**: judge/escalation integration + session-keyed migration (arming,
  bookkeeping, turnTier, lastClaimedTurn, capture, pending, rows) with the
  no-diff gate (incl. the provider-scoped monotonic restore read +
  the strict-adjacency preservation for admission, both as explicit
  code changes against `state.ts`/`escalation-restore.ts`); reader
  enumeration pin; the canned System One + OpenAI-SSE
  fixtures build HERE (one commit earlier than their consumers); G-retry
  barrier probe (rescheduled from S4, codex-r21 ordering; full
  publication-authority rerun stays in S4 — codex-r27 split; the
  barrier ALSO drives a restart AFTER A SECOND DISPATCH on a reconciled
  chain (climb-above-max serve between the two escalations) and asserts
  the retry count is preserved and the chain restores under the
  monotonic read — codex-r28).
- **S4**: consumer skips + pins (the purpose augmentation lives in
  S1; G-route's DEFERRED-TOOL and MIXED-MODALITY named wire cases
  run here, the CAPABILITY-EDIT leg included); ledger
  writer/readers; G-route/G-parity/G-fallback/G-account/**G-aux** probes
  (G-aux owned here: the caller enumeration gate from §4.3-4);
  **G-retry-full** (the G-retry crash sequence re-driven against the
  strict publication-authority readers, codex-r27) — DELIVERY SPLIT
  (codex-r32): the live resume path cannot re-deliver an old turn ID
  (the turn counter seeds from durable `lastTurn` and only advances),
  so the SAME-TURN authority match is asserted in a CONTROLLED unit
  fixture (the claim handler driven directly with the recorded turn
  ID), and the live probe's scope is RESTART FLOOR RECOVERY — the
  recovered claim serves at the restored floor with the retry count
  preserved (a same-turn re-claim through the live harness is
  out-of-protocol, never probed) — and the crash-window family is
  three separate fixtures (codex-r34/r35 final shape):
  (a) the LIVE probe asserts ONLY the barrier facts, with the second
  dispatch driven BEFORE the hard kill (codex-r35 ordering): boot,
  force the first reject (first dispatch, marked retry turn), let
  the marked retry forward and climb, then drive the SECOND
  ESCALATION DISPATCH from that still-eligible MARKED turn (probe
  profile pins `max-escalations >= 2`), with a PROBE-OWNED CLAIM
  HOLD on the second followup (codex-r36/r37/r38 lifecycle-final:
  the hold gates the followup's INBOX CLAIM, and the durability
  witness is the PERSISTED `agent/inbox/spliced` event — the
  harness's durable JSONL record — with `data.target ===
  'next-turn'` and the exact followup ID inside `data.inserted`
  (codex-r38 event-name correction: `agent/inbox/inserted` is the
  in-memory LIVE EMISSION of that splice, never a persisted row; and
  the `user/message` the restore reads is appended only AFTER
  claim, which the hold deliberately delays — a pre-claim hold can
  witness neither; the probe polls the persisted JSONL for the
  spliced record and asserts the ID REMAINS QUEUED at the kill
  checkpoint (an acknowledged hold — the claim never happened, so
  the fixture proves the PRE-CLAIM boundary itself, not merely that
  a claimed message could be restored, codex-r39), then hard-kills),
  TERMINATION BYPASSING DISPOSAL
  (codex-r37: the
  pinned CLI's SIGTERM runs graceful disposal, which CLEARS the
  inbox and drains storage — a held followup would be durably
  DISCARDED; the probe terminates via a disposal-bypassing path
  (SIGKILL-class), and after restart wakes the restored queue with
  a separate message (the pinned harness resume test's precedent)),
  then resume the same session id, release the hold, and drive the
  second followup's retry turn (a NEW turn: protocol-legal; the
  probe asserts the reopened queue delivers that exact message ID
  and the turn carries the second dispatch's provenance). Assert the
  chain restores under the monotonic read and the retry count is
  preserved — the live probe does NOT and CANNOT assert the
  serve-row fold (a second dispatch's toTier exceeds the climbed
  rung, so its restore floor would mask the fold, codex-r34);
  (b) the SERVE-ROW FOLD is asserted in the CONTROLLED unit fixture
  — the chain held at its FIRST dispatch (lower toTier), the higher
  serve row flushed into a fixture routing.jsonl, the restore entry
  driven directly (no dispatch, no claim): assert the restored floor
  equals the climb-above served rung and nothing else (the fold's
  only unmasked home, codex-r34);
  (c) the CLAIM-AUTHORITY replay is its OWN controlled fixture
  (separated from (b) by critic-r35/codex-r35): the restart happens
  AFTER the retry turn's route row and status row have both been
  written, and the re-claim is driven as a SAME-TURN replay (the
  replay turn ID is established INDEPENDENTLY — recorded
  pre-restart and used to drive the replay claim, not derived FROM
  the authority match the claim itself must produce; the probe
  asserts the recovered claim's turn ID equals that pre-restart
  record), so the recovered claim hits non-empty authorities and
  must serve SILENTLY with ZERO new route/status rows (an
  empty-authority pass proves nothing, codex-r28/r29).
- **S5**: G-stamp/G-dual-mount; manifest + parity; package README sections.

## 10. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| stamps record `moa` everywhere | medium | §4.9 serve rows + G-stamp; §11 stamping follow-up |
| effort over-advertisement while a stale effort persists | low | §4.10 union rule, documented, selection-change clears |
| no local transient retries | low-medium | deliberate v1; §11 composition |
| replay continuity loss | low-medium | §4.7 withdrawal; §11 restoration |
| a batch that is all-structural (image/attachment only) never classifies | low | §6's `passthrough`-at-empty-text path; precedence keeps a text claim winning from ANY position in a mixed batch |
| duplicate-copy mount fails loud on HMR | low | §4.12 stated, same assumption as moa core |

## 11. Deferred

Upstream per-message tier stamping; provider-form as default; `/model moa`
convenience aliasing; tool-turn escalation replay; adapter-owned replay
wrap/unwrap; outer-retry composition; non-CC preset registration; child-refusal
switch.

## 12. Review ledger

(convergence process kept terse to keep seats blind; expands at close-out)

- **R1** (`b608d3ec`): codex NO-GO (2 P0 / 12 P1 / 1 P2); critic unspawnable
  (host alias-effort blocker).
- **R2** (`5728c5f4`): codex NO-GO (4 RESOLVED / 11 PARTIALLY / N1-N4 new);
  substitute seat NO-GO (2 P0 / 5 P1 / 7 P2 / 5 nits). All findings folded here.
  Process note (self-disclosed): v2's working copy was edited toward v3 while
  the substitute's r2 review was in flight; the pinned commit bytes were never
  altered and were hash-verified by the seat.
- **R3** (`cfe6092a`): codex fold-verification NO-GO — r2 items largely
  RESOLVED, six new findings (F1-F6: session-independent catalog contract,
  tail-window claim matching, atomic consume-close, ACT prohibition on
  `model.select(toSelection)`, common judge gates factored, sessionless ledger
  representation). All folded into v4. Substitute seat: **GO-WITH-CHANGES** —
  all 19 folds RESOLVED; NEW-1 (P1, union session-scope — satisfied by F1's
  ladder-route union, which is strictly wider and session-independent), NEW-2 /
  NEW-4 (P2 wording pins), NEW-3 (nit typo); all folded here. Process notes:
  (a) v4 drafting ran during the substitute's r3 window — pinned commit bytes
  were never altered and the seat hash-verified them; from r4 onward all
  drafting freezes while ANY review is in flight. (b) The substitute
  self-disclosed an accidental `git checkout cfe6092a -- <doc>` +
  `git restore --staged` executed mid-review on a then-clean worktree — net
  content effect zero, reviewed bytes re-verified against the `/tmp` staged
  copy; disclosed verbatim for the record.
- **R4** (6687876e basis): substitute seat **GO-WITH-CHANGES** — the four r3
  folds RESOLVED; P2-1 (line-pin defect, corrected), P2-2 (consume-close scope
  ambiguity — scoped to classify/floor serves), plus a batch of pre-existing
  ±line pins (driver-queue :71, commands :351, retry-policy :63-81,
  inbox :201-206, off-switch :234-244, observe.ts :455-474, resolveModel/
  prepareCall :255,272) — all folded in v4.1 (`de291196`). Codex r4 on
  `de291196`: **NO-GO** — F1-F6 RESOLVED; NEW-1 (P1: passthrough consumes
  never closed the slot — fixed by the lifecycle/publication split:
  `disposition ∈ open | consumed-published | consumed-silent | suppressed`)
  and NEW-2 (P2: lazy transition contract ambiguous — lazy is inline, runs the
  same atomic publish with `cache:'lazy'`, concludes a synthetic live record;
  failed lazy = fallback serve only) — both folded into this revision (v4.2).
- **R5** (`ddf67a00`): three verdicts. codex NO-GO — NEW-1/NEW-2 folds
  largely RESOLVED, 4 P1 + 2 P2 new (closed-slot tail match, passthrough next-
  step classification, splice bypass of a parked floor/refusal, compaction
  double-publication, lazy serve-row fields, ledger write boundary).
  substitute NO-GO — same lazy cluster: F-A (publish-once per turn violated
  twice) + F-B/F-C/F-D + 2 nits. critic native (first pass)
  **GO-WITH-CHANGES** — all load-bearing harness pins independently verified;
  2 P1 (lazy-with-open-live token interlock; G-retry barrier does not lose
  the bookkeeping) + 4 P2 + 3 nits. v4.3 folds all three with ONE structural
  rework: **turn-anchored per-turn record store replaces ALL text matching**
  (records keyed by turn; publish-once via postedTurns; silent decisions
  persist per turn; refusal writes one terminal route row; G-retry barrier
  restarts the DSH server process explicitly).
- **R6** (`2ba73d6c`): codex NO-GO — r5 folds largely RESOLVED; #5 PARTIALLY
  (refusal-row schema); new P1×3 (opening-batch record precedence,
  recovery provenance, publication authority after state loss) + P2×2.
  critic GO-WITH-CHANGES — 9/9 RESOLVED; new P1 (auxiliary `llm.stream`
  carrying the moa route, e.g. the compaction summarizer's
  conversation-route fallback) + P2×2 + nits. substitute GO-WITH-CHANGES —
  R6-NEW-1 (P1: same refusal-schema contradiction), NEW-2..4 (taxonomy
  scope, state-loss corner, passthrough formulation), 3 nits. v4.4 folds
  all: class-precedence batches (`escalation > classify > passthrough`),
  transition-turn passthrough doctrine, recovery-before-anything
  (provenance restore → ledger-rebuilt publication authority → silent
  when unavailable → unknown-T silent `no-claim`), auxiliary purpose gate,
  refusal-row schema made explicit (`failure?`, `served*` absent, row-exists
  sentence corrected, `scope?: 'child'` additive on both row types),
  taxonomy scoping/rows, unit list updated to record-store terms.
- **R7** (`82e8eb2d`): codex NO-GO (new-1/new-2/new-3 NOT-RESOLVED —
  traced: three fold items claimed but never landed on disk after a batched
  script aborted pre-write; owned, fixed in v4.5) + 4 new (dual-authority
  publication, transition-turn creation rule, resolver fallback, baseline
  labels). critic GO-WITH-CHANGES (auxiliary gate premise FALSE vs baseline —
  PurposeMap empty in types.ts; producers only sometimes set it — gate
  mended + G-aux probe; sticky-passthrough inversion; recovery authority
  normativity) + N3/N4. substitute GO-WITH-CHANGES (R7-NEW-1 publish-once
  not restart-safe; R7-NEW-2 precedence inverted as implemented) + 4 nits.
  v4.5 folds all: A1 precedence actually landed, A2 transition creation,
  rule-2 recovery (provenance → dual-authority publication rebuild →
  unknown-T silent → lazy), auxiliary gate + G-aux, resolver fallback,
  pins (`driver-queue.ts:70`, blank line, baseline labels).
- **R8** (`c093dfe0`): codex NO-GO (consumed-record reopen, claim-first
  init breaks fresh/restart, recovery sequencing, dual-source both-lost
  window, cross-tree catalog scope, taxonomy/test stale). critic
  GO-WITH-CHANGES (transition rule must exempt escalation/state-loss,
  replacement disposition guard, auxiliary floor scope). substitute
  GO-WITH-CHANGES (transition doctrine regressions, both-lost + serve
  divergence, G-aux slice ownership, taxonomy dual-authority row, stale
  risk row) — three verdicts zero structural dissent, all folds local.
  v4.6 folds all: replacement open-only guard; transition scoped to a
  SELECTION-CHANGE authority (restart/boot-fresh exempt, escalation
  restore-first); recovery (a)-(e) with positive-match silent-resume from
  the ledger-recorded tier + both-lost residual OWNED; auxiliary floor
  exemption; slot-owner catalog scope + divergence warn; taxonomy/test/
  slices realigned (G-aux owned by S4).
- **R9** (`2ba7f129`): codex NO-GO (5 P1 + 1 P2 + 1 nit — transition recency
  anchor, recovery entry-point authority order, error-vs-empty miss safety,
  published-refusal resume, judge reads the losing claim, passthrough two
  floor rules). critic GO-WITH-CHANGES (recency anchor not computable;
  refusal resume; lazy-classifies-escalation; 2 nits). substitute
  GO-WITH-CHANGES (cross-ref letter, silent-resume judge eligibility,
  status-row-only reason imprecision, mid-vs-idle turn binding). v4.7 folds
  all: transition = live-observed selection change bound to the ACTIVE turn
  (idle selection never suppresses; rehydrated rows never authority);
  recovery (a)+(b) once per state creation at EITHER entry point
  (recoveryDone), strict ok/empty/error readers with error ⇒ silent
  fail-closed; refusal-row replay rule; judge input = the winning claim
  from the record; ONE claim-class floor rule with auxiliary-only exemption;
  silent-resume judge-ineligibility named in §6.
- **R10** (`d0cd24e2`): codex NO-GO (7 PARTIALLY + 2 new P1 + 2 P2 —
  claim-first shadow of authority matches, stale-record after await,
  authority mode filter, durable-cap absence). critic GO-WITH-CHANGES
  (lazy claimText absent, escalation-vs-transition precedence in live
  branch, nit). substitute GO-WITH-CHANGES (claim-path unwired positives,
  user-select clock nit, two §6 rows stale). v4.8 folds all: recovery
  outcome becomes the CLAIM-TIME branch (matched ⇒ silent resume /
  refusal replay, error ⇒ silent passthrough, else latch) with the
  authority mode filter; observer creates the transition record at the
  change event and state is purged on switch-away; transition-origin
  records immune to precedence; claimText on every constructor
  (lazy/floor/refusal via provenance); after-await identity+disposition
  revalidation; §6/§8 matrices completed; residual cap honestly bounded
  per state lifetime.
- **R11** (`211e5772`): codex NO-GO (7 items with fine-line residuals +
  3 new P1 + 1 P2 — sibling-after-error reopen, floor-to-claim binding,
  winning-claim durable identity, refusal single-authority residual).
  critic GO-WITH-CHANGES (immunity-vs-carve contradiction, observer as
  third un-enumerated entry, still-open revalidation scope, normative
  mode filter + commas/nits). substitute GO-WITH-CHANGES (composite
  precedence conflict between §4.3/§4.4/§8, immunity-vs-carve,
  observer in-flight qualifier, origin field, third-path discipline).
  v4.9 folds all: immunity explicitly yields to the escalation carve;
  ONE composite precedence `refusal-match > error > decision-match >
  clean` at BOTH normative sites; claim branch consults per-claim-turn
  outcomes (not just on creation edge); observer seeds lastSeenTurn at
  the in-flight change event only; purge bumps the state generation and
  after-await revalidation checks it; silent records born consumed-silent
  (sibling-proof); floor serves ONLY provenance-matched turns;
  retry originSeq bound to kind:'user' durable identity; refusal
  single-authority residual owned; third creation path enumerated.
- **R12** (`c88640a5`): codex NO-GO (fine-line residuals incl.
  observer-verdict bypass, kind:'moa' admission aliasing, retry identity
  by text, claim-path both-lost warning gap, oracle cells) + 5 new P1 + 2
  P2. critic GO-WITH-CHANGES (mode filter absent at normative site,
  carve-vs-open-guard ambiguity, escalation-vs-error cell, 2 nits).
  substitute GO-WITH-CHANGES (§8 inverted composite wording, originSeq
  temporal bound, carve test name). v4.10 folds all: ONE composite at
  every consult surface (refusal > error > decision > floor > clean);
  provider marker on status rows + inline via:'provider' filter at the
  normative site; originSeq bound by claimMessageId (text outranks
  nothing); carve outranks immunity AND open-only guard; silent outcomes
  uniformly born consumed-silent; observer leg consults the composite
  before its first forward; warning covers claim-path publishes; §8
  canonical matrix with 3-path oracle cells and the carve case.
- **R13** (`352dc2f3`): codex NO-GO (finer residuals + 4 new P1 + 1 P2
  — escalation carve bypassing the memoized verdict, stream-first oracle
  inputs, decision+floor cell route ambiguity, ordinary passthrough's
  birth disposition, §6 stale outcomes). critic **GO** (all 5 folds
  RESOLVED + 2 nits only). substitute GO-WITH-CHANGES (claim ctor
  claimMessageId, lazy-impasse orphaned, §6 marker qualifier, composite
  literal nonuniformity, observer gate sentence). v4.11 folds all:
  claimMessageId on every classify constructor; silent births scoped to
  recovery-verdict outcomes only (plain passthrough stays open for batch
  promotion); observer-origin consume prefix-consults the verdict;
  carve prefix-consults before any publishable outcome; stream-first
  oracle pinned to unknown-T-until-first-claim; decision+floor route =
  max(ledger route, floor); lazy-impasse attribution restored; ONE
  five-term composite literal at all consult sites.
- **R14** (`5f7bb14e`): codex NO-GO (carve must consult verdict before
  replacement; observer consume scheduling; restricted-floor sentence
  alive; lazy-impasse serves; reachable-shape of the lazy path itself);
  critic GO-WITH-CHANGES (§4.9 marker site absent + lazy-impasse def
  mismatch + status-row floor-subjectness + nit); substitute
  GO-WITH-CHANGES (marker dangling cross-ref; §6 already-published cell
  vs new max-route rule; 3 nits). v4.12 folds all: THE DEAD LAZY PATH
  IS REMOVED (no reachable known-T-no-record state exists — claim-time
  subsumes it; `cache:'lazy'`/`lazy-impasse` kept reader-retired only);
  §4.9 gains the status-row marker schema site (queue/reader shared
  contract); the carve consumes the composite verdict BEFORE any
  replacement incl. post-forward; observer legs rebuild at min(first
  claim, first consume); the restricted-floor sentence is replaced by
  one uniform claim-class rule; §6 resume routes = max(ledger, floor)
  / max(fallback, floor); §8 matrix becomes per-cell-per-entry oracle
  counts for every overlap class.
- **R15** (`e2695e3c`): codex NO-GO (observer-first freeze-below-floor,
  oracle matrix contradicts runtime, six-plus live lazy sites,
  originTurnId required) with zero tolerance verdicts. critic
  GO-WITH-CHANGES (lazy-path remnant contradictions, oracle status
  column underivable, fold-tag nit). substitute GO-WITH-CHANGES
  (NEW-F1 remaining live sites, NEW-F2 oracle contradictions and cell
  coverage regressions, F3/F4 nits). v4.13 folds all: ALL live lazy
  sites swept (catalogue retired-note only); oracle rewritten per entry
  path with accurate forwards/route rows/status rows incl. clean-floor
  publish and both-lost cells; marker requires well-formed
  `originTurnId` (malformed degrades to ledger-route only);
  LATE-FLOOR BINDING raises frozen silent outcomes to
  `max(frozen, floor)` with zero republish; nits swept (stray 'S,
  hyphen wrap, §6:693 dangling asymmetry, fold tag).
- **R16** (`8aceafb3`): codex NO-GO (carve-after-frozen still publishable,
  error/decision late-binding scope, `serve`-row telemetry wording, no
  retirement rule). critic **GO** (all folds resolved, one cosmetic nit:
  the (c) composite's contracted literal). substitute GO-WITH-CHANGES
  (missing refuse-birth-on-clean 0/1/0 cell, two-conjunct not echoed at
  normative site, antecedent nit). v4.14 folds all: the carve partitions
  cleanly by freeze-state (fresh-publish only when nothing frozen; else
  raise-and-keep); LATE-FLOOR covers every frozen disposition with
  route/status rows zero and per-forward `serve` rows continuing;
  retirement rule bounds records/postedTurns to a sliding turn window;
  refusal-birth cell added to §8 with its 0/1/0 counts; the marker
  conjunct is echoed identically at §4.9 and §4.4-2(b); the (c)
  composite literal is byte-identical to (b)'s.
- **R17** (`30050070`): codex NO-GO (carve-instructions-after-serve
  contradiction, LATE-BINDING scope parked under clean-only, unrestorable
  floor after freeze undefined, rebuild no cutoff, originTurnId test
  coverage). critic GO-WITH-CHANGES (§8 lacks the v4.14 mechanisms'
  oracle/test cells; two nits). substitute GO-WITH-CHANGES (the
  clean+frozen+unrestorable joint state underdetermined, serve-row
  cache for raised resume, remaining shorthands). v4.15 folds all: the
  FINAL frozen semantics (restorable raise-and-keep vs unrestorable
  frozen-continue vs nothing-frozen publish/birth), refusal birth
  explicitly scoped to nothing-frozen, rebuild sliding-window bounded,
  marker conjunct echoed identically across §6/§8/§4.4-2(b)/§4.9 incl.
  fixtures for missing and malformed originTurnId, raised-resume
  keeps no-cache while floor-born serve keeps 'floor', summary sites
  quote one composite literal everywhere.
- **R18** (`b618fc1a`): codex NO-GO (rule-2 carve replacement sentence
  survived; §6 refusal row unscoped; judge tierFor misaligned with
  raises; rebuild read io unbounded claim; fixture grouping; late-event
  oracle ambiguity). critic GO-WITH-CHANGES (retirement-window §8 cells
  absent, conjunct shorthand at :834). substitute GO-WITH-CHANGES (same
  carve sentence remnant; §6:758 scope; nits incl. garbled prose).
  v4.16 folds all: the carve's rule-2 sentence retired into the FINAL
  FROZEN SEMANTICS (frozen-keep, never replace-and-publish);
  §6 refusal row scoped nothing-frozen vs frozen-continue; the raise
  promotes tierFor in-memory (judge fromTier reads the effective tier);
  rebuild window honestly bounds EVIDENCE not read io (one scan per
  state lifetime); fixtures split positive/negative; late-event oracle
  cells labelled 0/0/0 with earlier entries intact; §8 conjunct dual;
  garbled refusal prose rewritten; the retirement §8 cells added in the same
  commit (this line's earlier still-owed claim was stale).
- **R19** (`1d858036`): codex NO-GO (carve freeze-order consult,
  judge-eligibility leak on raises, stream-first window anchor,
  late-event no-op oracle, lastClaim-before-stale write, plus the
  §12-still-owed contradiction). critic **GO** (both carryovers
  RESOLVED; new P2 eviction residual + phrasing nit only).
  substitute GO-WITH-CHANGES (§12 changelog self-contradiction, the
  raise-vs-silent-eligibility joint). v4.17 folds all: carve consults
  in FREEZE-STATE ORDER; raise preserves silent resumes'
  judge-ineligibility (§4.6's boundary dominates); stream-first
  rebuild anchors on the binding claim's turn; late-event oracle
  asserts the next served tier/route; lastClaim written only after the
  stale check; the eviction sibling residual named + §6 row; §12
  still-owed line corrected to added-in-commit.
- **R20** (`1e592a2c`): critic **GO** (both P2 duplications only —
  folded by dedup in this commit). substitute GO-WITH-CHANGES (fixture
  pair for the eligibility split — N3; duplications N1/N2). codex NO-GO
  (the §4.4 carve-composite-first sentence contradicted §4.3-3's
  freeze-first; refusal replay unscoped; frozen handling nested under
  clean; §8 replay-at-any-entry-path cell; the two missing fixture
  assertions; an early scan could miss authority that lands between
  scan and binding; the eviction anchor tautology). v4.18 folds all:
  carve runs in freeze-state order at BOTH sites; refusal replay
  scoped to nothing-frozen; frozen handling un-nested from clean; §8
  refusal cell scoped; the binding-time authority read (never a stale
  creation cache); the judge-eligibility fixture pair (published raise
  reads the promoted tier; raised silent-resume stays unmarked); the
  eviction anchor restated as live-turn-anchored (reachable only via
  out-of-protocol old-turn claims); §6/§8 duplications deduped.
- **R21** (`fa6b8729`): substitute **GO** (all folds landed; one
  cosmetic dangling-paren nit). critic GO-WITH-CHANGES (the fourth
  refusal-replay occurrence at §4.3-2 unscoped — folded in this
  commit). codex NO-GO (reader-policy refusal unscoped; observer-leg
  never-past-refusal conflicting with frozen-continue; fresh
  publication moved outside clean by the unnest; ordinary frozen
  records lack a late-provenance binding; the optional creation scan
  can exceed the one-scan bound; G-retry scheduled before its fixture).
  v4.19 folds all: refusal replay scoped at ALL FOUR normative
  occurrences (§4.3-2 memoized branch, §4.4 reader policy, (c), §6);
  the observer-leg clause freeze-scoped; FRESH PUBLICATION re-nested
  under unfrozen-clean (errors and refusals never produce fresh
  records); LATE-ESCALATION PROVENANCE BINDING writes {originSeq,
  floorTier} into an ordinary frozen record's decision; the stream-first scan is
  DEFERRED to binding (one read per state lifetime; the observer path
  keeps its earlier-of-first-claim-or-first-consume timing);
  G-retry + its fixtures rescheduled into S3.
- **R22** (`2e326f82`): substitute GO-WITH-CHANGES pending (report in
  flight at press time; its r21 GO carried one cosmetic nit folded
  here). critic GO-WITH-CHANGES (clean conjunct absent from LATE-FLOOR
  bullets 1-2 — P1; §8/§9 fixture-slice contradiction; §6 raise row
  absent; 2 nits). codex verdict pending at press time. v4.20 folds
  the critic set: bullets 1-2 inherit the FRESH PUBLICATION gate
  verbatim (clean + nothing-frozen); §8's fixture-build site pinned to
  S3; §6 gains the restorable-raise row; the changelog "entirely"
  softened; the record-level binding assertion added.
- **R22** verdicts closed (`2e326f82`): substitute GO (cosmetic nit
  only — folded). critic GO-WITH-CHANGES (clean conjunct in LATE-FLOOR
  bullets; §8/§9 fixture-slice; §6 raise row; 2 nits — folded in
  v4.20). codex NO-GO (fresh floor publication unreachable under
  literal clean — the composite's restored-floor term IS the publish
  path; mid-turn post-consume claim rule contradicted the late
  binding; observer existing-record clause; §8 "refresh" permitted two
  scans; fixture-slice echo). v4.20+v4.21 fold all: FRESH PUBLICATION
  gate widened to publish-capable outcomes (clean OR restored-floor
  serve) at the gate, both bullets, and the carve's closing clause; the
  ordinary-frozen record wired into the same claim-time binding path
  (the carve consults freeze-state on ANY turn); §6 names the
  sole-exception post-consume mutation; §8 cell wording aligned;
  observer existing-record clause freeze-scoped; the scan read pinned
  binding-only; fixture-build site pinned S3; §6 restorable-raise row;
  record-level binding assertion.
- **R23** (`cc6a33a5`): substitute GO-WITH-CHANGES (one unmatched ")"
  at the oracle tail — folded; refresh wording unchanged byte-identical
  — folded). critic GO-WITH-CHANGES (§4.3-3 clean-only remnant — P1;
  refresh parenthetical; §6 refusal gate; binding scope ordinary-only;
  the unmatched paren). codex NO-GO (§4.3-3 remnant; binding-write
  ordering + tierFor sole-mutation clash; observer ever-clause;
  refresh; eviction §6 row; refusal-birth provenance mark; binding
  scope). v4.22 folds all: §4.3-3 widened to publish-capable; the
  binding write scoped to ANY frozen record (either origin; kind
  preserved per origin); tierFor named as the binding's companion
  exception; the observer ever-clause freeze-scoped; the refresh
  parenthetical removed; the eviction §6 row restated as
  protocol-violation-only; the refusal birth's provenance source fixed
  (claim class + failed restore; no (a)-mark needed); the §6 refusal
  row gate-conjoined; the unmatched paren removed.
- **R24** (`877108b0`): critic **GO** (all five r23 items RESOLVED,
  no new P0/P1 — seat line satisfies the stop condition). substitute
  GO-WITH-CHANGES (kind-stays-classify echoes at §6/§8; §6 named a
  single mutation while §4.4 claimed a pair — both P2/nit). codex
  NO-GO (binding write preceded the restore check; the (a)-mark gated
  refusal birth too; the tierFor promotion could LOWER the judge's
  fromTier on a lower floor; §6 merged refusal replay into the
  error-fallback cell; the fallback walk could terminate with a usable
  above-floor rung). v4.23 folds all: restore-check BEFORE the binding
  pair (failed restore does nothing); the (a)-mark scoped to the fresh
  floor branch only; tierFor promoted to the EFFECTIVE SERVED TIER
  max(frozen, floor) (never the raw floor); §6 refusal row split from
  reader-error fallback; the walk order pinned (descend to floor, then
  above-floor upward to the ceiling; fixture pins the above-floor
  case); the kind echoes per-origin at §6/§8; §6 names the exception
  PAIR.
- **R25** (`28fee6a5`): critic **GO** (seat line met the stop
  condition: r24+r25 consecutive GOs). substitute **GO** (both r24
  items RESOLVED; one cosmetic fold-tag nit; seat line met the stop
  condition). codex NO-GO (2 new P1: the live retry chain's fresh
  floor publication unreachable — the (a)-mark only originates at
  state creation while restore-before-park runs at claim time; and the
  walk's forwarded rung can exceed max(frozen, floor) while tierFor
  records the pre-walk max — plus 4 partials). v4.24 folds all: claim-
  time successful restore is PROVENANCE-EQUIVALENT to the state-creation
  restore (the live chain publishes; §8 adds the uninterrupted-retry
  fixture); tierFor derives from the RESOLVED RUNG ACTUALLY FORWARDED
  (§8 asserts tierFor==forwarded in one fixture, covering the
  lower-floor and climb-above-max cases); kind+origin preserved
  verbatim whatever the existing kind; §6 reader-error row scoped
  no-refusal; §6 walk row syncs both sides; lastClaim declared a
  diagnostic slot; fold-tags unified.
- **R26** (`e7fa50e4`): critic **GO** (third consecutive; 2 nits —
  grammar, serve-target wording). substitute GO-WITH-CHANGES (the
  promised §8 uninterrupted-retry fixture absent — phantom-fold
  recurrence; §6 raise-row max unqualified; grammar). codex NO-GO
  (same fixture gap; the §8 next-forward oracle's `max` conflicts with
  climb-above-max; new P1: a ladder/alias change between claim and
  forward could desynchronize tierFor from the served rung). v4.25
  folds all: the uninterrupted-retry and ladder-change fixtures added
  to §8's entry-path clause; ONE RESOLUTION — tierFor and the forward
  both derive from the walk AT FORWARD TIME (no claim-time snapshot;
  ladder changes move them together); the §8 oracle and §6 raise row
  walk-resolved; grammar fixed.
- **R27** (`9598e20a`): critic **GO** (fourth consecutive; one P2
  multi-forward tierFor re-settlement + one nit). substitute **GO**
  (first fully clean round; one cosmetic nit). codex NO-GO (new P1: a
  climb-above-max serve desynchronizes the judge's fromTier from
  bookkeeping's bound floor — `recordRetryUsed`'s live-floor invariant
  then rejects the dispatch; P2: G-retry's publication-authority
  checks depend on S4's readers). v4.26 folds all: the served rung is
  RECONCILED into bookkeeping via `recordFloor(originSeq, servedRung)`
  after a climb-above-max forward (monotonic; durable restore
  unchanged — it already rebuilds from the escalation rows);
  G-retry split into the S3 crash barrier and S4's G-retry-full
  publication-authority rerun; tierFor re-settles on the LATEST
  forward of the raised turn (critic P2).
- **R28** (`225a6d1c`): critic **GO** (fifth consecutive; P2s:
  descending-forward tierFor/floor divergence, climb-above crash-resume
  unproven). substitute **GO** (P2: no dedicated multi-forward
  assertion; the carried count nit). codex NO-GO (3 new P1 on the r27
  reconciliation mechanism — the durable chain unrestorable after a
  reconciled retry; the ordinary retry bypasses the reconciliation;
  a later walk can attempt to lower the reconciled floor — the
  mechanism-recurrence trigger of the convergence ladder). v4.27
  REPLACES the mechanism (no more local patches): the FORWARD-FLOOR
  INVARIANT — every DECISION forward records its served rung via
  recordFloor (fresh floor and late-binding alike); the durable
  escalation chain is read MONOTONIC (fromTier ≥ previous toTier;
  restore still max over toTier — reconciled chains restorable); every
  subsequent walk starts from the LIVE FLOOR max(frozen, bound,
  bookkeeping) so a descending forward is unreachable by
  construction; G-retry gains the restart-after-second-dispatch
  fixture; G-retry-full pinned on a positive evidence case (non-empty
  authorities ⇒ silent serve, zero new rows); the single-resolution
  fixture drives a second forward and re-asserts.
- **R29** (`623fbcfd`): critic GO-WITH-CHANGES (walk-start arity
  contradiction — the (iii) 3-term live floor vs three 2-term echo
  sites; §4.5 floor undefined; S3 change naming). substitute
  GO-WITH-CHANGES (the same three echo sites at :510/:888/:968; nits;
  mechanism judged SOUND incl. baseline spec compatibility of the
  monotonic read). codex NO-GO (partials: per-forward tierFor not on
  ordinary retries; the shared walk lacks the live-floor input; G-retry-
  full needs a same-turn replay trigger; new P1: a restart between a
  climb-above serve and the next dispatch loses the in-memory floor;
  the unqualified monotonic relaxation leaks into admission mode; P2:
  the ledger is profile-level, not per-session). v4.28 folds all: the
  LIVE FLOOR 3-term start propagated to every echo and pinned as §4.5's
  floor definition (bookkeeping is a hard lower bound on every path);
  ONE per-forward update pair (recordFloor + tierFor) on every marked
  retry; the claim-time restore folds in the session's serve rows
  (recovered floor = max(chain toTier, max serve tier); G-retry crash
  fixture in that window); the monotonic read SCOPED to provider mode
  (admission keeps strict adjacency, named as an explicit S3 code
  change); G-retry-full drives a SAME-TURN replay with turn-ID
  assertion; the ledger scan restated profile-level with per-row
  malformed handling.
- **R30** (`7ac7d306`): critic GO-WITH-CHANGES (serve rows lack the
  origin identity (iv) requires; the fire-and-forget crash claim
  overstates durability; 2 nits). substitute GO-WITH-CHANGES (the
  crash fixture asserts the wrong things — no floor-level assertion; 2
  nits; no P0/P1 on this seat's line). codex NO-GO (2 new P1: serve
  rows cannot identify the origin; the enqueue-to-flush crash window
  still permits a lower restored floor; plus the unscheduled fixture
  and same-turn derivation circularity). v4.29 folds all: serve rows
  gain the additive `originSeq?` (decision serves only; fallback and
  auxiliary excluded from the restore max by construction); a
  TWO-ORIGINS fixture (origin B's higher serve must not lift origin
  A's floor); the fire-and-forget window OWNED as an accepted residual
  (both-lost family shape: degrade to the chain max, re-climb,
  warn-once — never asserted impossible); the CRASH-WINDOW fixture
  scheduled in S4's G-retry-full (asserting the restored floor equals
  the climb-above rung and the retry count); the replay turn ID
  established INDEPENDENTLY (recorded pre-restart, not derived from
  the match it must produce); the :509 two-term residue fixed;
  malformed-row handling per-row for ANY session with later-valid-row
  retention; §4.6's restore description names the serve-row fold.
- **R31** (`ae22b3bf`): critic GO-WITH-CHANGES (the two-origins
  fixture dangling — §4.4 names it, §8 lacks it; flush
  synchronization unspecified; degrade unasserted). substitute
  GO-WITH-CHANGES (the same two-origins phantom as P2; no P0/P1 on
  the line — stop-count +1). codex NO-GO (carryover: the re-climb
  promise overstates — the degrade can persist when the lower rung
  resolves again; the two-origins fixture phantom; 2 P2s: fixture
  isolation, warn observability). v4.30 folds all: the TWO-ORIGINS
  fixture genuinely in §8; the owned residual's re-climb promise
  removed (degrade can persist; the residual's full extent stated);
  the observability split (append failure warns via onError; a
  crash-lost row is indistinguishable — no warn promised); the
  degrade-path unit fixture; deterministic flush (poll the JSONL
  before SIGTERM) and isolation (freeze low on the first forward,
  climb later) in the crash-window fixture.
- **R32** (`226ec975`): critic GO-WITH-CHANGES (P1: originSeq is
  marked-only while (iv)'s guarantee is unconditional — silent-resume
  raised turns forward, settle floors, and can climb, but their serves
  are unattributable; P2: the S3 barrier's SIGTERM flush unpinned;
  nit: the degrade fixture still unseated). substitute GO-WITH-CHANGES
  (the degrade fixture phantom as P2). codex NO-GO (2 P1: the
  silent-resume climb is excluded from the restore by the cache
  filter — floor loss extends beyond the append window; G-retry-full
  has no path that DELIVERS a same-turn claim — the live resume
  advances the turn counter; P2: the degrade fixture). v4.31 folds
  all: originSeq widened to every RETRY-CHAIN turn's decision serves
  (marked and raised silent-resume alike); the restore filter keys on
  ORIGIN-BOUND decision serves (a no-cache resume serve counts;
  fallback/auxiliary still excluded); the TWO-ORIGINS fixture covers
  an unmarked-resume origin; the same-turn authority assertion moved
  to a CONTROLLED unit fixture with the live probe scoped to restart
  floor recovery; the DEGRADE-PATH unit fixture genuinely seated in
  §8's matrix; the S3 barrier gets the routing.jsonl poll before
  SIGTERM.
- **R33** (`3e4b630b`): critic **GO** (all folds resolved; one nit:
  the TWO-ORIGINS cell does not pin the serve flavor — stop-count
  +1). substitute GO-WITH-CHANGES (the flavor gap as P2). codex NO-GO
  (2 P1: a raised STATUS-ONLY resume's fallback-reasoned serve is
  excluded by the restore filter — floor loss for a flushed climb;
  the crash-window probe has no protocol-legal post-restart claim
  bound to the same origin; P2: TWO-ORIGINS asserts isolation only).
  v4.32 folds all: the restore filter simplified to originSeq
  STRICT-EQUALITY ALONE (the r30-r32 cache/reason exclusion layers
  retired — a retry-chain turn's fallback-reasoned serve carries
  originSeq and its lower tier is max-immune; the raised status-only
  resume counts); originSeq widened to raised status-only resumes;
  the crash-window probe drives a SECOND ESCALATION DISPATCH as the
  protocol-legal same-origin re-claim; TWO-ORIGINS made BIDIRECTIONAL
  on the strictest flavor (an unmarked no-cache resume — fails if the
  reader drops every no-cache row; B restores high AND A stays); the
  degrade fixture's forwarded tier pinned to the chain-max rung.
- **R34** (`0c0bee18`): critic **GO** (all four folds resolved; one
  sub-nit observation on fallback-tier phrasing). substitute
  GO-WITH-CHANGES (P2s: the §4.9 schema site still carries the
  two-flavor originSeq enumeration; the second-dispatch leg lacks a
  max-escalations >= 2 pin). codex NO-GO (P1: a second dispatch's
  toTier exceeds the climbed rung — its restore MASKS the serve-row
  fold, so the equality assertion would fail on a correct restore;
  carryover: a silent-resume recovered turn is judge-ineligible, the
  scripted reject unreachable; P2: TWO-ORIGINS can pass with a reason
  filter — B's evidence should be fallback-reasoned). v4.33 folds
  all: the crash-window case SPLIT — the live probe asserts only the
  barrier facts (chain + retry count + monotonic second-dispatch
  recovery from an ELIGIBLE marked turn, profile pinned
  max-escalations >= 2) and never the serve-row fold; the fold's
  ONLY home is the CONTROLLED unit fixture (chain at first dispatch,
  flushed serve row, restore driven directly — unmasked); §4.9's
  schema enumeration updated to the three flavors; TWO-ORIGINS's B
  evidence is fallback-reasoned no-cache (catching either retired
  filter's residue).
- **R35** (`60629482`): critic GO-WITH-CHANGES (one P2: the split
  edit dragged the POSITIVE-evidence paragraph onto leg (b)'s
  anchor). substitute GO-WITH-CHANGES (the same co-mingling as a nit;
  both r34 P2s RESOLVED — stop-count reached on that line). codex
  NO-GO (P1: the live sequence has no post-restart trigger for the
  second dispatch — the mark dies with the process, same-turn
  recovery is judge-ineligible, a fresh prompt cannot carry the old
  origin; P2s: the flush condition watches routing.jsonl telemetry
  while the restore reads session-log events; the authority replay
  conflated with the no-claim fold fixture). v4.34 folds all: the
  second dispatch driven BEFORE the SIGTERM (from the still-eligible
  marked turn; SIGTERM only after the second followup is durable in
  the SESSION LOG — the restore's actual input); the crash-window
  family restated as THREE fixtures (live barrier / controlled
  serve-row fold / claim-authority replay, each assertion in its own
  seat); §4.4's reference updated to the family shape.
- **R36** (`bf3ed70b`): critic GO-WITH-CHANGES (P2s: the S3
  barrier still witnesses routing.jsonl while S4 uses the session
  log — one restore input, two witnesses; "polls the SESSION LOG"
  unpinned to a durable read — the in-memory event API rides a
  write-behind window). substitute GO-WITH-CHANGES (the same
  durability pin as P2; verified the flush semantics against the
  linked harness checkout). codex NO-GO (2 P1: the live barrier can
  race the retry it needs to recover — no hold keeps the second
  retry pending before the SIGTERM; the S3 gate waits for ledger
  output scheduled in S4). v4.35 folds all: BOTH crash-restart
  fixtures witness the SESSION LOG as a DURABLE READ (await a
  session/flush checkpoint or read the persisted JSONL artifact —
  never the in-memory event API; the S3 dependency drops to the
  harness-owned session log, never the S4 writer, codex-r36); the
  S4 (a) probe injects a PROBE-OWNED CLAIM HOLD on the second
  followup (its retry cannot race the SIGTERM; released after
  restart, provenance asserted on the new turn); §4.4's family
  summary names the monotonic leg.
- **R37** (`2a987d83`): critic GO-WITH-CHANGES (P2: the S3
  second-dispatch leg lacks the claim hold the v4.35 fix added to
  S4). substitute **GO** (all folds RESOLVED, one nit — the
  claim-authority fixture's "written" unpinned to durable — the
  seat's first clean round). codex NO-GO (2 P1, harness-lifecycle:
  a pre-claim hold can never witness the `user/message` the restore
  reads — it is appended only after claim; the pinned CLI's SIGTERM
  runs graceful disposal, which CLEARS the inbox and durably
  discards the held followup; P2: the serve row's effort field has
  two names — schema `effort?` vs forward-contract
  `effectiveEffort`). v4.36 folds all: the hold/witness lifecycle
  corrected (the witness is the PERSISTED `agent/inbox/inserted`
  event for the exact message ID — the restore's `user/message`
  exists only post-claim, which the hold delays); termination via a
  DISPOSAL-BYPASSING path (SIGKILL-class; SIGTERM's graceful
  disposal would clear the inbox) with the restored queue woken by
  a separate message (the harness resume test's precedent), the
  reopened queue asserted to deliver that exact message ID; the same
  hold and witness extended to the S3 barrier's second-dispatch
  leg; the serve row's effort field unified to `effectiveEffort?`
  (matching the route row and the forward contract).
- **R38** (`3f2918ba`): critic **GO** (the S3 hold extension
  RESOLVED; two non-blocking nits). substitute **GO** (all four
  folds RESOLVED with source verification; one nit — the persisted
  record is `agent/inbox/spliced`, `inserted` is the live emission).
  codex NO-GO (2 P1: both second-dispatch probes wait for the wrong
  persisted event — the harness appends `agent/inbox/spliced` and
  emits `inserted` live, so a disk poll for the latter cannot pass;
  the S3 first-dispatch barrier still kills past retry admission —
  its `user/message` witness is written after the claim settles,
  leaving no queued retry; nit: stale "BEFORE the SIGTERM"
  wording). v4.37 folds all: the witness corrected to the PERSISTED
  `agent/inbox/spliced` record (data.target === 'next-turn', the
  followup's exact ID in data.inserted) at every hold site; the
  pre-claim hold and spliced witness extended to the S3
  FIRST-dispatch crash leg (its stop signal is the first followup's
  persisted splice — never the post-claim user/message); the stale
  SIGTERM wording fixed.
- **R39** (`06fe7619`): critic **GO** (all three folds RESOLVED
  with source verification; zero new findings — the seat's second
  consecutive clean round). substitute **GO** (one nit: the stale
  "BEFORE the SIGTERM" phrase itself). codex NO-GO (1 new P1 in a
  FRESH domain — TOOL PROJECTION: the outer moa dispatch strips
  developer messages and clears `deferLoading` before the inner
  adapter runs, so an `addition-only` tier's deferred tools reach
  the wire differently; 2 P2s: the crash probes can pass without
  proving the pre-claim boundary (a claimed message can be restored
  if the crash precedes step/start); G-catalog's degenerate absence
  check is ambiguous (the provider stays registered — only the
  model list is empty); nit: the stale SIGTERM phrase). v4.38 folds
  all: the TOOL PROJECTION CONTRACT (the spread carries toolHistory
  and tools through unchanged — projection runs ONCE at the inner
  tier's dispatch; the outer dispatch's projection against the moa
  catalog entry is a no-op pass-through; addition-only tiers keep
  their deferred declarations) plus a DEFERRED-TOOL wire fixture in
  G-route (the wire shows defer_loading intact and later
  activations in the tier's own update shape — routing through moa
  changes nothing that reaches the wire); the queued-at-kill
  checkpoint assertion (an acknowledged hold proves the claim never
  happened — the PRE-CLAIM boundary itself) at all three hold legs;
  G-catalog's degenerate assertions split (provider entry visible,
  model list empty); the stale phrase fixed.
- **R40** (`94352028`): codex NO-GO (the r39 tool-projection fold
  judged NOT-RESOLVED — the pinned runtime runs `projectToolUpdates`
  against the moa catalog entry BEFORE the adapter, so an undefined
  `toolUpdate` strips developer messages and deferLoading and the
  spread preserves the already-projected request; 2 new P1: the
  outer modality INTERSECTION strips images before a vision tier
  can be selected; S1's forward passes `'moa-forward'` to the typed
  entry point whose purpose-map augmentation lands only in S4 —
  type-checking fails at S1; P2: the deferred-tool fixture
  underspecified — a named case with adapter, request sequence and
  wire assertions pinned to the harness's own fixtures; the S3
  second-dispatch leg's queued-at-kill assertion implicit).
  v4.39 folds all: the moa catalog entry DECLARES the preservation
  semantics — `toolUpdate: 'addition-only'` (developer messages and
  deferLoading survive the outer projection; projection runs once
  at the inner tier) and `inputModalities` = ladder-wide UNION
  (the §4.10 intersection reversed for this dimension — images
  reach an image-capable selected tier; a text-only selection
  projects placeholders at the INNER route); `'moa-forward'`'s
  purpose-map augmentation moved into S1 with its first use; the
  DEFERRED-TOOL fixture its own named G-route case (DeepSeek
  Messages adapter, wire assertions per the harness's
  deferred-tools fixture) plus a MIXED-MODALITY wire fixture; the
  S3 second-dispatch leg's queued-at-kill assertion explicit.
- **R41** (`89e9aee0`): critic GO-WITH-CHANGES + substitute
  GO-WITH-CHANGES (the same two P1s: the purpose augmentation not
  in S1's §9 slice while S4 still lists it; the two wire fixtures
  named only in §4.3, absent from §8's gate list and §9's slices).
  codex NO-GO (P1: the `addition-only` declaration itself FAILS the
  harness's own deferred-tools sequence — the outer rebase drops
  update messages on a tool replacement and no `toolUpdate` value
  preserves them; P1: catalog and forwarding can use different
  ladder GENERATIONS — the prepared call freezes the outer
  modality snapshot, a ladder update in the prep-to-dispatch window
  serves an image-capable tier placeholders; P2: the wire fixtures
  unscheduled + the fixture-shape corrections; nit: the ledger's
  v4.41 label). v4.40 folds all: deferred-tool transparency
  DESCOPED to functional equivalence with an OWNED RESIDUAL
  (initially-deferred stays deferred; replacement-crossing degrades
  to immediate declarations — availability asserted, never wire
  identity); §4.10's invalidation widened to `llm/models-updated`
  with the generation-drift residual owned and self-healing pinned;
  the purpose augmentation moved into S1's slice (struck from S4);
  the DEFERRED-TOOL and MIXED-MODALITY named cases seated in §8's
  G-route bullet and scheduled in S4; the version label corrected.
- **R42** (`5fcf1bfd`): critic GO-WITH-CHANGES (P1: the widened
  listener can hear `moa` itself — a self-referential ladder
  livelocks recompute/emit before `MOA_SELF_ROUTE`). substitute
  GO-WITH-CHANGES (no new P0/P1 — the line's first clean round on
  the axis; a P2 editorial splice + a nit). codex NO-GO (3 P1,
  run-verified: the outer `addition-only` pass STRANDS an active
  tool on the replacement sequence — while an outer `in-history`
  pass preserves the update IDs and reproduces the direct-tier
  projection, disproving the no-mode-preserves descope claim; a
  pi-ai capability-only edit changes `input` without re-registering
  or emitting, leaving the union stale; a self-routed tier recurses
  in catalog preparation before the forward-time guard; P2: the
  DEFERRED-TOOL fixture needs a Messages-protocol server). v4.41
  folds all: the moa entry declares `toolUpdate: 'in-history'` (the
  maximally-preserving mode) and the preservation standard is
  DIRECT-PARITY (the wire equals what the direct tier would send);
  the invalidation widened to the tier providers' own settings
  namespaces with a post-edit image fixture; the listener excludes
  `provider === 'moa'` and ladder arming rejects self-referential
  rungs LOUD (the self-route check before any metadata lookup, with
  a SELF-ROUTE ladder fixture); the DEFERRED-TOOL case pinned to a
  Messages-protocol fixture server; the generation-drift residual
  moved to its own bullet.
- **R43** (`41ca2d5c`): critic GO-WITH-CHANGES (no new P0/P1 —
  the axis is satisfied; a P2 dangling `model-aliases` tail).
  substitute GO-WITH-CHANGES (the same splice as P2 + the
  capability-edit fixture unseated + a nit). codex NO-GO (P1: the
  §4.3 forward-contract preamble still carried the stale
  `'addition-only'` declaration and the "projection runs ONCE"
  claim alongside the new rule — an editing residue; P2s: the
  capability-edit fixture unscheduled; the alias invalidation
  stranded; G-stamp missing its replay assertion). v4.42 folds
  all: the preamble rewritten as ONE rule (undefined strips,
  addition-only rebases and strands, `in-history` preserves — the
  inner tier's projection reproduces the direct wire; the
  duplicated mode paragraph removed); the `model-aliases` trigger
  and the recompute emission returned to the invalidation family
  as their own bullet; the CAPABILITY-EDIT leg seated in G-route's
  MIXED-MODALITY case (live pi-ai override edit, post-edit request
  carries the image); the SELF-ROUTE fixture assigned to S3; the
  G-stamp REPLAY STRIP assertion added (an inner fixture emitting
  replayState, absent from the outer finish).
- **R44** (`65444e5c`): critic **GO** (second consecutive clean
  round — stop-count satisfied; 2 nits). substitute **GO** (all
  four folds RESOLVED; no new findings — stop-count satisfied).
  codex **GO-WITH-CHANGES** (the seat's first non-NO-GO verdict in
  the series — all four r43 folds RESOLVED; NO new or open P0/P1:
  one P2: the CAPABILITY-EDIT leg should start from an entirely
  text-only ladder so the probe fails when the outer catalog
  invalidation is missing; one nit: trailing whitespace in the
  ledger). v4.43 folds both: the leg's ladder pinned text-only with
  the placeholder→image wire change asserted; the whitespace
  stripped.
- **R45** (`f82a751c`, CONVERGENCE): critic **GO** (both folds
  RESOLVED; one pre-existing whitespace nit). substitute **GO**
  (both folds RESOLVED; explicitly recommends converging under the
  two-consecutive-clean-rounds rule). codex GO-WITH-CHANGES (both
  folds RESOLVED; "R44 and R45 satisfy the stop rule for this
  seat"; one P2 wording scope + one pre-existing whitespace nit).
  Every seat line holds two consecutive clean rounds on the P0/P1
  axis — the stop condition is satisfied. The convergence commit
  folds the last P2 (the inner-only placeholder wording scoped to
  requests whose outer union advertises image support — an
  all-text ladder's outer pass legitimately produces the
  placeholder), both whitespace nits, and the two critic wording
  nits. **The design is converged; S1-S5 implementation may
  proceed.**

### Fold index, round 2 (per-seat per-item resolutions live in the r3 briefs)

codex r2: 15 items + N1-N4 → §4.3 (2,5,13), §4.4 (1+N2), §4.5 (11+N3),
§4.6 (5-restore,9), §4.8 (8,14), §4.9 (12), §4.10 (6), §4.12 (9,N4), §5 (15),
§7 (10), §8 (8,14).
substitute r2: P0-1/P1-5 → §4.3-2 latching + §4.4; P0-2 → §4.3-2 + §4.4 +
§4.5; P1-3 → §4.10 + §6; P1-4 → §4.6 restore-before-park; P1-6 → §4.6
inventory; P1-7 → §4.6 eligibility/ACT order; P2-8 → §4.10 models-updated;
P2-9 → §5; P2-10 → §4.2 posture; P2-11 → §4.8 list; P2-12 → §4.4-3/§6;
P2-13 → §4.12; P2-14 → §8 gate realism + G-acp; n1 → §4.5/§6; n2 → §4.7;
n3 → §4.7 typo fixed; n4 → §4.11 oracle; n5 → §4.11 concession.
