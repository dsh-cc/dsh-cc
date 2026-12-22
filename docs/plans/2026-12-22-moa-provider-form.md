# Design: moa as a selectable model provider ("moa-provider"), v2

Status: **Draft for review, round 2** — two-seat gate (critic-proxy + codex bridge),
roster reduced from three by explicit operator decision (grok bridge excluded).
The critic seat was unspawnable on the operator's host (alias-effort validation
rejects every named spawn); a substitute seat reviews this revision.

Source baseline: `next` @ `6421b818` (branch `feature/moa-provider-form`).
Feature family: moa (tiered cascade routing), interaction realm. Harness line:
deepseek-harness 0.3.0-rc.4 (the pinned sibling line of `next`).

v2 summary of re-architecture (round-1 folds): classification moved from inside
adapter `stream()` to claim time (`agent/inbox/claimed`, parked per-session and
consumed by the adapter) — this repairs the two P0 findings (turn identity/order,
and decisions arriving after the claim bind). Remaining folds repair retry
ownership, replay stripping, judge eligibility, ledger truth, accounting,
registration ownership, cancellation, and the gate fixtures.

## 1. Goal and v1 scope

Today moa can only classify when the host application explicitly awaits
`routeBeforeAdmission(agent, opening)` before `agent.followup(...)`. Four host call
sites exist — the TUI driver queue (`packages/ui/tui/src/harness/driver-queue.ts:70,342`),
command-init (`packages/interaction/command-init/src/index.ts:25`), the plugin-loader
command path (`packages/compat/cc-plugin-loader/src/commands.ts:323`), and ACP
(`packages/acp/cc-acp/src/session.ts:307`). The **web lane has none**: web prompt
admission is owned by the harness session-controller, whose `prompt()` goes straight
to `agent.followup(message)` with no hook (deepseek-harness
`packages/api/session-controller/src/commands.ts`; the running 0.3.0-rc.4 bundle
contains zero admission-hook references). Live-verified 2026-12-22: with
`moa.enabled: true`, a web CC-preset session produces zero classification rows and
zero `kind:"moa"` events, while TUI sessions against the same settings classify
normally.

**Goal**: expose moa as a **registered LLM provider** — catalog route
`{provider: 'moa', model: 'moa'}` — selectable in every lane's model picker and
servable by every lane's request dispatch, with no change to upstream harness code.

**v1 scope**:

- A new adapter module family in the moa package implementing the harness
  `LlmAdapter` contract, registered through the public `ctx.llm.registerAdapter()`
  seam (`dsh-llm/src/index.ts:383`).
- Classification triggered at claim time (`agent/inbox/claimed`), parked per
  session, and consumed by the adapter's `stream()`; one classification per genuine
  user opening per session.
- Judge/escalation integration preserving current behavior contracts (floor,
  retry budget, crash-recovery) adapted to the session's durable selection being
  the literal `moa` route.
- Catalog advertisement sufficient for every lane's model picker (TUI, web, ACP).
- Coexistence rules with admission-mode activation (`moa.enabled`).
- Verified behavior parity between the TUI and web profiles.

**Non-goals** (v1): upstream harness changes; provider-form as the default
experience; retry-then-stream withdrawal; tool-turn escalation replay (a deferred
cross-lane item); the acceptance judge becoming default-on; multi-escalation
chains by default; replay-state continuation across turns under provider-form
(explicitly withdrawn, §4.7).

## 2. Decision record (unchanged from v1)

| Option | Change surface | Works in web | Verdict |
|---|---|---|---|
| A. Upstream pre-admission hook in session-controller `prompt()` | upstream + dsh-cc wiring | yes | Rejected: requires upstream change |
| **B. moa as a registered LLM provider (this design)** | dsh-cc only | **yes** | **Chosen** |
| C. Wrap `agent.followup`/`agent.steer` from an `agent/created` listener | dsh-cc only | yes | Rejected: monkey-patching internals; drift and duplicate-wrap hazards |

Mechanical enablers (verified against the installed 0.3.0-rc.4 build):
`registerAdapter` is a public seam used by every adapter plugin at mount; the
adapter contract (`dsh-llm/src/index.ts:160-290`) offers `providerInfo`,
`providerRetryPolicy`, `listModels`, `resolveModel` (the adapter-owned override —
NOT `resolveModelInfo`, which is a runtime wrapper at `:755`), `prepareCall`, and
the abstract `stream(options)`; `listProviders()` is `@Remote` (`:462`), so one
shared catalog serves every lane; dispatch reaches the adapter downstream of the
frozen-selection invariant. The pi-ai protocol table
(`dsh-llm-pi-ai/src/provider.ts:31`) is a closed four-entry map, and no harness
package contains a `systemone` protocol adapter, so `moa` is a standalone
provider, never a pi-ai protocol.

Prior art: the original design kept `/model moa` rejected on the doctrine "moa is a
policy, not a model" (2026-10-09 tiered-cascade §3.1, §10 deferred). That doctrine
predates the driver-admission architecture that created the lane gap.

## 3. Probe evidence (phase-0, all executed; round-1 spot-checks folded)

| Probe | Result | Evidence |
|---|---|---|
| P-web-gap | web CC session, `moa.enabled: true`: zero rows for the day, zero `kind:"moa"` events; TUI rows exist on the same settings | ledger/transcript greps, exit 0 |
| P-classify-sites | classification lives only inside `routeAdmission` (`moa/src/router.ts:342,346`), solely through host-called `routeBeforeAdmission`; the three `apply()` listeners never classify | source + running pool lib greps |
| P-arm | the web pool's own `validateArming()` against the operator's real settings returns `ok: true` (`[A,A,B,C]` ladder) | pool-lib probe, exit 0 |
| P-register | `LlmAdapter` members are `providerInfo`/`providerRetryPolicy`/`listModels`/`resolveModel`/`prepareCall`/`stream`; catalog entries need `{provider, id, name}`; empty `reasoning.efforts` is rejected by the runtime | `dsh-llm/src/index.ts:160-290,700,768,840,917` |
| P-retry-default | `providerRetryPolicy() → undefined` resolves to the DEFAULT policy (`DEFAULT_MAX_RETRIES = 5`); disabling outer retries requires an explicit returned policy | `dsh-llm/src/retry-policy.ts:15` |
| P-replay-strip | `forAdapter()` removes `replayState` from history whose `source.provider` is owned by a different adapter | `dsh-llm/src/index.ts:1021` |
| P-turn-visibility | `GenerateOptions` carries `provider`, `model`, `reasoningEffort?`, `messages`, `system?`, `tools?`, `toolHistory?`, `sessionId?`, `purpose?`, `signal?` — no turn id | `dsh-llm/src/types.ts:564-605` |
| P-child-inherit | children inherit `parent.model.current()` into their options unless overridden | `dsh-subagent/src/child-agent.ts:67-78` |
| P-stamp | expected: assistant stamps record the outer (`moa`) route; frozen by G-stamp rather than guessed | §8 |

## 4. Architecture

### 4.1 Shape

```
packages/interaction/moa/src/
  provider/adapter.ts        # LlmAdapter: consume parked decision, forward, replay-strip
  provider/catalog.ts        # providerInfo/listModels/resolveModel answers
  provider/registration.ts   # module-slot registration ownership + surviving-owner election
  provider/pending.ts        # per-session parked decisions (claim-time parked)
  provider/settings.ts       # moa.provider.* namespace extension
preset row: packages/preset/cc/agent.shared.cordis.yml — `- id: moa-provider`
  inject: ['llm', 'settings', 'ccModelRoutes']
```

The new preset row lands immediately after the existing `- id: moa` row in the
shared body that both the TUI preset and the web wrapper include; ACP composes the
same tree. `agent/inbox/claimed` fires for every agent in every lane
(agent-level emit), which is what makes claim-time triggering lane-neutral.

### 4.2 Route identity

Provider id `moa`; `listModels('moa')` advertises exactly one model, `moa`, named
`moa (tiered routing)`. `{provider: 'moa', model: 'moa'}` is therefore selectable in
every lane's picker.

### 4.3 Claim-time classification (the v2 core)

Terminology: a **parked decision** is a per-session slot
`(turn, openingText, kind, result)` where `kind ∈ 'classify' | 'floor'`. One live
slot per session id; a new claim replaces it. A separate finalized
`(signature → {turn, tier, served})` entry per session survives the live slot for
same-turn step reuse (bounded at one entry; no LRU history — see folding note E1).

**At `agent/inbox/claimed`** (the listener already mounted by the moa plugin):

1. If the claim's `agent.model.current()?.provider !== 'moa'`, the provider-form
   path does nothing (admission mode's listener path runs exactly as today — and
   its own classification gate additionally refuses whenever the current pair IS
   the `moa` route, so admission routing can never classify a provider-form
   session; hard exclusion written into `routeAdmission`).
2. If `message.source.kind !== 'user'` (escalation provenance, workflow
   completion, notices): park `{kind: 'floor', floor: bookkeeping.floorFor(originSeq)}`
   for the claim's turn; empty floor parks a refusal marker instead (§4.6).
   No classification is started, ever, for a non-user opening.
3. Otherwise: start classification **detached** (budgets of §5), input the claimed
   message text plus the session's visible context as today, and park
   `{kind: 'classify', pending}` for the claim's turn. When it settles, the slot
   becomes `{kind: 'classify', tier, probabilities, latencyMs}` or a fallback
   outcome (`{servedTier, reason}`).

**Inside the adapter's `stream(options)`** (`options.provider === 'moa'`):

1. Compute the trailing user-message text signature from `options.messages`
   (the last message whose `source.kind === 'user'`).
2. Consume the session's slot (sessionId from `options.sessionId`; when absent, a
   process-global slot keyed by that signature — diagnostic population):
   - matching live slot, settled → its decision;
   - matching live slot, pending → await it within the remaining call budget,
     else fall to §4.5 fallback with reason `classify-timeout`;
   - matching finalized entry (same-turn retry step / later step) → its decision;
   - no match (park lost: compaction between claim and stream, process slot loss)
     → **lazy classification** here and now against the current history, tagged
     `cache: 'lazy'` in the ledger; this is a degraded fallback path, never the
     design path (folding note E2);
   - refusal marker → terminal failure chunk (§4.6), no serve.
3. Floor check: if bookkeeping for this session holds an active floor above the
   decision's tier, the served tier is the floor (never below).
4. **Forward**: `ctx.llm.stream({...options, provider: tier.provider,
   model: tier.model, purpose: 'moa-forward', reasoningEffort: clamped})` — a
   single options object (folding note E3). Yield every chunk except:
   **the inner stream's `replayState` is stripped before yielding `finish`**
   (§4.7). The forward carries purpose `moa-forward` (§4.8 accounting).
5. **Bind on first consume**: write `tierFor(turn)` from the slot's turn,
   queue the status row, and append one `type: 'route'` ledger row (§4.9). Later
   steps of the same turn consult the finalized entry only.

Cardinality: one classification per genuine user opening per session, matching
admission mode. Identical repeated submissions are two claims and two decisions;
an edited prompt is a new claim and a new classification — both matching
admission mode's per-admission semantics.

### 4.4 Turn identity (folding note E1)

Turn association comes from the claim event (which carries `{agent, message,
turn}`), never from text heuristics alone: the slot records the claim's turn; the
stream-time match on signature only *finds the slot*, and `turn` is read from it.
Escalation provenance is resolved at claim time before any classification
consideration (step §4.3-2 precedes §4.3-3 structurally), so a retry turn can
never hit the previous turn's classification path.

Mid-turn compaction: if the opening is replaced between claim and stream, the
signature match fails and the lazy path fires (the classifier then sees the
post-compaction history — a documented divergence; classified rows carry
`cache: 'lazy'`).

### 4.5 Fail-open: fallback tier and terminal failure

`moa.provider.fallback-tier` (default `'blueprint'`): served on any
classification-failure path (`classify-failed`, `classify-timeout`, `unarmed`,
`tier-unresolvable`, `lazy` impasse). Downward-never: no outcome may serve a tier
below an active floor; when the fallback rung is below the floor and the floor's
route is unavailable, the adapter yields a terminal failure chunk with code
`MOA_FLOOR_UNRESTORABLE` and performs no serve.

Terminal catalogue (each is a named finish-chunk failure, never a silent serve):
`MOA_FLOOR_UNRESTORABLE` (floor unavailable/refusal marker),
`MOA_NO_SERVABLE_RUNG` (no ladder rung — including the fallback — resolves to a
registered adapter, or the fallback itself is already the lowest rung),
`MOA_SELF_ROUTE` (a resolved tier route names provider `moa`; detected at
resolution per use, fail loud once per process).

### 4.6 Judge and escalation integration

- **Eligibility under provider-form**: the existing gate
  `acceptance.enabled && arming.isArmed()` cannot serve provider-form (the
  arming machine legitimately disarms on an explicit selection). v2 gate:
  `acceptance.enabled && (admissionArmed || providerMarked)`, where
  `providerMarked := tierFor(turn)` was written by the adapter's bind step.
  Admission-mode behavior is byte-identical when `providerMarked` never occurs.
- **Escalation dispatch under provider-form**: `recordRetryUsed(originSeq,
  fromTier, toTier)` and the floor/retry-count bookkeeping run EXACTLY as today
  (monotonic floor, monotonic count, `fromTier` equal to the live floor,
  restore from durable followup records — `state.ts:119-140`,
  `escalation-restore.ts`). What changes is the serving hand-off: the judge no
  longer calls `model.select(toSelection)`; instead it records the floor in the
  shared state (as today) and dispatches the same provenance followup. The retry
  turn's claim parks `{kind: 'floor'}` (§4.3-2); the adapter serves the floor
  without classifying. A refusal marker (floor unrestorable) yields the
  `MOA_FLOOR_UNRESTORABLE` terminal chunk — this is the explicit refusal outcome
  replacing admission mode's "serve the durable selection" anchor, which
  provider-form cannot express (the durable selection is the route itself).
- **Mid-flight veto**: admission mode's disarm-veto becomes
  selection-departure-veto: at ACT time the judge checks
  `agent.model.current()?.provider === 'moa'`; a departure mid-flight vetoes the
  escalation and logs `stale: selection left moa route` in the judge ledger
  (folding note E4).
- **Subagent turns**: judge/escalation remain root-scoped through the existing
  `isSubagentAgent` guards, unchanged (§7).

### 4.7 Replay-state policy (folding note E5)

The loop stamps assistant messages with the outer route while the inner stream
may emit adapter-private `replayState`; `forAdapter()` (`d-sh-llm/src/index.ts:1021`)
strips history replay state owned by another adapter, which would silently
degrade the NEXT inner dispatch. v1 policy: **the moa adapter never yields inner
`replayState` outward** (stripped at the boundary, before `finish`), so no
foreign-owned replay state is ever stamped. Consequence: upstream-native replay
continuation is withdrawn for served turns in v1 — a documented behavior
concession owned by G-stamp's assertions. Restoration (adapter-owned replay
wrap/unwrap keyed by tier) is listed in §11 Deferred.

### 4.8 Accounting and purpose tagging (folding note E6)

`llm/stream` observers see both the outer (`moa`) and inner (tier) dispatches. To
keep per-physical-request counters truthful, the inner forward carries
`options.purpose = 'moa-forward'` (a `LlmRequestPurpose` value added by module
augmentation in the moa package), and the two known counting consumers are
adjusted in-repo to skip that purpose: `packages/context/context-crusher/...`
(counter increment site) and `packages/observability/cache-health/...` (record
site). A unit pin per consumer asserts one physical request increments each
counter exactly once (G-account in §8). Durable token usage is folded from
assistant settlements and is therefore not double-charged by construction; the
claim is pinned by the same gate.

### 4.9 Durable ledger schema (folding note E7)

Additive fields on `routing.jsonl` `type: 'route'` rows (additive-only; no field
removals): `via: 'provider' | 'admission'` (absent ⇒ legacy admission),
`servedTier`, `servedProvider`, `servedModel`, `effectiveEffort?`,
`cache: 'claim' | 'lazy' | 'floor'`, `originTurnId`, `bindOk: boolean`,
`fallbackReason?: ProviderFallbackReason` where the reason enum is CLOSED:
`'classify-failed' | 'classify-timeout' | 'unarmed' | 'tier-unresolvable' |
'lazy-impasse' | 'no-claim'` (folding note E8: no templated reason strings; the
diagnostic detail goes to the log, not the row).

New `type: 'serve'` row per forwarded request: `{type:'serve', sessionId, turnId,
tier, provider, model, effort?}` — emitted at each successful forward so later
steps are accounted even when they reuse a finalized decision.

Reader-mode awareness: every reader that reconstructs a concrete selection from
ledger rows (`arming.rehydrateFromSidecar`, `escalation-restore`, the router's
resume path; implementation-time grep pinned in S3) skips rows with
`via: 'provider'` when deriving the USER-selection baseline, and never treats
provider rows as user writes. The sidecar writer's swallowed failures: a missing
ledger write is not a routing failure, but the bind step must still succeed —
`bindOk` records it; a serve with `bindOk: false` is the defined
missing-evidence outcome.

### 4.10 Catalog answers

- `providerInfo('moa')` → `{id: 'moa', name: 'moa (tiered routing)'}`.
- `listModels('moa')` → `[{provider: 'moa', id: 'moa', name: 'moa (tiered routing)'}]`.
- `resolveModel('moa', 'moa')` (the adapter-owned override): context window =
  minimum across the resolved ladder; reasoning efforts = the ladder-wide
  intersection mapped to catalog ids, **the `reasoning` field omitted entirely
  when the intersection is empty** (never `efforts: []`, which the runtime
  rejects); `inputModalities` = ladder-wide intersection; any metadata dimension
  it cannot compute is omitted (never guessed). An unresolvable ladder yields the
  minimal honest entry `{provider, id, name}` (the route remains selectable;
  classification fails open per §4.5).
- Effort remapping before forward: a carried effort absent from the tier's
  advertised efforts is **removed** from the inner options (never forwarded
  unsupported effort; mirrors withTier's re-validation).
- Invalidation: catalog answers are recomputed whenever the signals that drive
  arming fire — `settings/updated` for the `moa` and `model-aliases` namespaces —
  and a catalog generation counter is bumped on those events; `resolveModel`
  serves the generation current at call time (never a successful-arming
  short-circuit).

### 4.11 Coexistence and selection semantics

- Selecting the `moa` route is an explicit `/model`-class write; admission mode
  disarms on it (existing truth table), provider-form serves the session.
  Conversely, admission routing never classifies a provider-form session
  (§4.3-1's hard exclusion inside `routeAdmission`).
- `moa.enabled` gates admission mode only; provider-form's consent is the
  selection itself. `moa.acceptance.*` governs the judge in both modes.
- The statusline (TUI) renders provider-marked turns as
  `<served-model> ◂ <tier>` through the existing moa channel; the transcript
  status row remains the lane-neutral surface (§4.3-5).
- **Presentation concession (v1)**: a provider-form status row is queued at bind
  time (first consume at stream time) and lands at the next pre-step splice —
  within a multi-step turn, or at the start of the next turn for a single-step
  turn; a session that ends before any later step expires the row. Rows carry
  `originTurnId` and can never be attributed to the wrong turn; the ledger is
  the authoritative timeline.

### 4.12 Registration ownership and session isolation (folding note E9)

- **Ownership**: a module-level slot `{handle, adapterInstance, ownerTag}`.
  First apply registers (`ctx.llm.registerAdapter(['moa'], instance)`). A later
  tree in the same process skips registration when the live registration's
  adapter instance identity matches this module's instance; if the live
  registration is a DIFFERENT instance (duplicate package copies), mount fails
  loud. On owner-fiber disposal the harness disposes the registration; every
  mounted tree holds an effect that, on that disposal, attempts
  re-registration — the first surviving tree to re-register becomes the new
  owner (deterministic outcome: identical adapter objects, so any survivor is
  semantically equivalent).
- **Session isolation**: all cross-request stores introduced by provider-form
  are keyed by session id (pending slots, finalized entries, queued rows). The
  existing process-level moa stores used by admission mode (capture,
  pending-admission, row queue) are migrated to the same session-keyed maps in
  an S3 slice with a single-session behavioral no-diff gate, fixing the
  latent multi-session collision the web profile already carries.

## 5. Settings (exact contracts; extend the existing `moa` namespace via its
registerNamespaceSafe convention)

| Key | Type / clamp | Default | Malformed value |
|---|---|---|---|
| `moa.provider.fallback-tier` | one of `sketch\|draft\|blueprint\|masterplan` | `blueprint` | coerced to default + warn-once |
| `moa.provider.classify-budget-tokens` | integer clamp 512..16000 | 4000 | clamped (existing convention) |
| `moa.provider.call-budget-ms` | integer clamp 500..60000 | 8000 | clamped |

No other new persistent formats. `moa.provider.*` is absent-preserving: an old
settings reader lacking the section yields the defaults.

## 6. Error and edge taxonomy

| Case | Outcome |
|---|---|
| claim-triggered classify pending at stream deadline | fallback tier; row reason `classify-timeout` |
| classify throws / unreachable System One | fallback tier; row reason `classify-failed` |
| ladder degenerate at decision time | fallback tier; row reason `unarmed`, unarmed-reason warn-once |
| tier route unresolvable at forward time | next-lower resolvable rung ABOVE OR AT the floor, else `MOA_NO_SERVABLE_RUNG` |
| tier route names the `moa` provider | `MOA_SELF_ROUTE` (once per process, fail loud) |
| floor unrestorable at a provenance turn | `MOA_FLOOR_UNRESTORABLE` |
| `options.signal` aborted during classify | no serve, no slot publication, no row; slot cleared |
| no pending slot and no lazy-classify basis (empty visible history) | `MOA_NO_SERVABLE_RUNG` after row reason `no-claim` |
| inner stream throws | propagates as the tier call's own failure; outer-layer adapter policy disables local retries (§4.3 note below) |
| repeated/duplicated registration | per §4.12 |
| subagent session on the moa route (inherited or declared) | classification runs; judge/escalation never ACT (root-scoped guards) |

**Outer retry policy**: `providerRetryPolicy('moa')` returns an explicit policy
verbatim-equivalent to `{ maxRetries: 0 }` resolved against
`dsh-llm/src/retry-policy.ts` at implementation (field names pinned there;
documented default is 5). Rationale: the inner forward already executes the tier
route's own policy; an outer retry layer would compound latencies and
re-execute classification decisions against possibly-mutated slots.

## 7. What must NOT change (observable invariants)

- Admission-mode behavior and arming truth table for sessions that never select
  the `moa` route (byte-identical; the §4.3-1 exclusion is additive).
- No upstream edits, no runtime object monkey-patching.
- Subagent judge/escalation scoping; `isSubagentAgent` guards untouched.
- Ledger files keep their paths; evolution is additive-field-only.
- The `moaForwardPurpose` addition touches exactly the two named consumers'
  skip-conditions and nothing else.

Open decision recorded for the seats: **provider-form consent inherits into
subagent sessions** because children inherit `parent.model.current()`
(`dsh-subagent/src/child-agent.ts:67-78`). A child whose definition or spawn
request overrides the route escapes it; otherwise the child is classified, while
judge/escalation remain root-scoped (§7 above). The alternative — refusing the
route in child sessions — is not expressible at the adapter (no origin field in
`GenerateOptions`), so inheritance is the v1 shape, with `scope: 'child'` additive
on provider-form ledger rows.

## 8. Test and probe plan

Unit (new `tests/provider-*.spec.ts`): slot lifecycle (park/settle/consume/
replace), provenance-before-classification ordering, lazy-path tagging,
floor-above-fallback terminal, `MOA_SELF_ROUTE` detection, replay stripping at
finish, catalog answers (empty-intersection omits `reasoning`; unresolvable
ladder degrades to minimal entry), effort stripping on forward, purpose-tagged
forward options object shape, consumer skip pins (context-crusher, cache-health),
registration ownership (skip-on-same-instance, fail-loud on foreign),
surviving-owner re-election, session-keyed isolation (two concurrent sessions do
not cross-consume).

Composition: pinned row in `packages/preset/cc/tests/composition.spec.ts`
(id + order after `moa`); web generated-patch guard expectation updated.

Capability manifest: additive markers on `engine.moa` documenting provider-form
surfaces; `pnpm docs:parity` regen.

Live probes (isolated profiles built on the `scripts/web-cc-layer-probe.mjs`
pattern; every gate prints its own PASS/FAIL with the assertion payload):

- **G-catalog**: boot the isolated web profile; assert `moa` in
  `llm.listProviders()` and in `listModels('moa')`. Repeat for the TUI profile.
- **G-route**: in the isolated web profile, against a scripted local System One
  endpoint (probe-controlled question server returning a pinned tier
  distribution) and scripted tier endpoints (local canned LLM servers pinned via
  the probe's llm-pi-ai entry config), select `{moa, moa}`, send one genuine
  message; assert exactly one new `route` row with `via:'provider'`, the pinned
  tier, `servedProvider/Model` of the canned tier server, the canned server saw
  exactly one physical request, and the response reached the transcript.
- **G-parity**: the same probe against the TUI profile; identical assertions.
- **G-fallback**: System One endpoint forced to 500/timeout; assert fallback
  tier served plus row reason `classify-failed`/`classify-timeout`.
- **G-retry**: judge route driven by the scripted endpoint returning a pinned
  reject verdict with `acceptance.enabled: true, shadow: false`; assert the
  escalation followup, one retry turn served at the floor tier, and the
  retry-budget ledger; then crash-barrier (kill server between dispatch and
  retry, restart, drive the retry turn) and assert the floor is restored from
  the durable followup records alone.
- **G-stamp**: transcript assertion — assistant stamps equal the frozen literal
  `{provider:'moa', model:'moa'}` while the canned tier server logs the real
  wire route; both asserted independently.
- **G-account**: one physical user request increments each pinned consumer
  counter exactly once (counters read before/after per pinned consumer).
- **G-dual-mount**: compose the cc + vwa trees in one boot; the catalog entry
  survives either tree's unmount and a foreign-instance mount fails loud.

## 9. Implementation slices

- **S1**: `provider/pending.ts`, `provider/adapter.ts` (slot, claim trigger,
  consume+forward, replay strip, terminal catalogue), classifier extraction for
  dual use; unit specs for slots/ordering/lazy/terminal.
- **S2**: `provider/catalog.ts`, `provider/registration.ts`, preset row +
  composition pins; catalog/registration/ownership specs; G-catalog probe.
- **S3**: judge/escalation integration (eligibility, floor park/serve, veto,
  reader-mode awareness grep-pin), session-keyed stores migration; escalation
  specs; G-retry probe.
- **S4**: purpose tagging + consumer skip adjustments + their pins; ledger schema
  writer/reader updates; G-route/G-parity/G-fallback/G-account probes.
- **S5**: G-stamp/G-dual-mount probes; capability manifest + parity; package
  README settings/behavior sections.

## 10. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| stamps record `moa` everywhere (attribution truth) | medium | §4.9 serve rows + §4.11 concession + G-stamp; §11 upstream stamping follow-up |
| lazy re-classification diverging under mid-turn compaction | low | tagged rows; documented divergence |
| claim-time classification racing stream deadline | low | budgets = admission mode's; settle-or-timeout rule |
| usage counters regress via double dispatch | medium | §4.8 purpose tag + consumer pins + G-account |
| replay continuity loss for tier models | low-medium | §4.7 explicit withdrawal; §11 restoration work |
| subagent inheritance surprise | low-medium | §7 consent wording; additive `scope` row field; seat review |

## 11. Deferred

Upstream per-message tier stamping; provider-form as the default experience;
`/model moa` convenience aliasing; tool-turn escalation replay; adapter-owned
replay wrap/unwrap (restores §4.7's withdrawn continuation); registration for
non-CC presets.

## 12. Review ledger

- **Round 1** (doc @ `b608d3ec`): critic seat unspawnable (host alias-effort
  blocker, operator-side); codex bridge verdict **NO-GO** — 2 P0, 12 P1, 1 P2.
  All findings folded into v2 (fold map circulated in the delta brief; §12 detail
  expands after the substitute seat completes its first-pass review of this
  revision, to keep seats blind).
- **Round 2** (this revision): substitute seat (first pass, full) + codex
  (delta from `b608d3ec`).
