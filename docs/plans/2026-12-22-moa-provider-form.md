# Design: moa as a selectable model provider ("moa-provider"), v4

Status: **Draft for review, round 4** — two-seat gate (substitute seat + codex
bridge), roster reduced from three by explicit operator decision (grok bridge
excluded). The critic seat is unspawnable on the operator's host (alias-effort
validation rejects every named spawn); a substitute seat covers it.

Source baseline: `next` @ `6421b818` (branch `feature/moa-provider-form`).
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
`packages/ui/tui/src/harness/driver-queue.ts:71,342`,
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
notices) share the CURRENT turn number.

Per-session state (`lastClaim`, `lastSeenTurn`, `live`, `finalized`) is created
only for sessions whose `agent.model.current()?.provider === 'moa'` (admission
mode untouched; its own classification gate ALSO hard-refuses when the current
pair is the moa route).

Claim handling:

1. Record `lastClaim = {turn, text, kind, at}` always.
2. **Turn-open latching**: the claim is treated as turn-opening iff
   `turn > lastSeenTurn` (turns increment per turn); then `lastSeenTurn = turn`
   and the slot is parked per class below. A same-turn claim while
   `live.disposition === 'open'` is an **opening-batch sibling**: it
   REPLACES the live
   slot (the batch's last message is the opening — existing capture doctrine),
   aborting the previous pending classification. A same-turn claim AFTER
   consume is mid-turn and NEVER alters provider-form state (matching admission
   mode, where mid-turn messages never re-classify).
3. **Provenance classes** (for the parked slot):
   - `source.kind === 'moa-escalation'` → run the session-scoped **restore
     pass first** (§4.6), then park `{kind:'floor', floor}`; empty floor parks
     `{kind:'refusal', code:'MOA_FLOOR_UNRESTORABLE'}`. Never classify.
   - any other non-`user` kind → park `{kind:'passthrough'}`. Never classify,
     never consult floors (r2-N1 fold).
   - `source.kind === 'user'` → park `{kind:'classify', token, text}` and start
     the detached budgeted classification (claimed message + visible context,
     same input construction as admission mode).
4. Inside `stream(options)` (single options object): resolve the decision via
   §4.4's matching order; `refusal` yields the terminal failure chunk;
   `passthrough` serves `finalized` when present, else the §4.5 fallback with
   reason `no-claim`; a `floor` slot serves tier = floor (no classification is
   involved); a `classify` slot serves its settled tier. `finalized` binds on
   `classify` and `floor` serves ONLY — `passthrough` and `refusal` never
   finalize (r3-NEW-2 fold). Floor and classify serves are subject to the
   §4.5 floor rule.
5. Forward: `ctx.llm.stream({...options, provider: tier.provider,
   model: tier.model, purpose: 'moa-forward', reasoningEffort: clampedOrOmitted})`,
   yielding every chunk except inner `replayState` (§4.7).
6. **Outer retry policy**: `providerRetryPolicy('moa')` returns a fully resolved
   zero-retry policy whose exact `ResolvedRetryPolicy` shape is pinned against
   `dsh-llm/src/retry-policy.ts:63-81` at implementation (never a partial
   literal, never `undefined` — the default is 5). Evidence: the retry plugin
   executes the OUTER provider's prepared policy at step recovery; the moa
   adapter declares none, so transient tier failures surface once, visibly
   (deliberate v1 simplicity; composition deferred to §11).
7. **Consume transition (lifecycle vs publication split; r4-NEW-1 fold)**: a
   consume of the LIVE slot (matching-order rules 1-2 hit it, or a refusal)
   ALWAYS flips its lifecycle — `live.disposition` leaves `open` — regardless
   of slot kind, so a later same-turn claim is never re-read as an
   opening-batch sibling and continuation behavior is deterministic. The
   publish effects run ONLY for `classify`/`floor` serves, exactly once and in
   one synchronous section: (a) freeze the served outcome `{claimText, turn,
   tier, servedRoute, cacheSource}`; (b) write `tierFor(sessionId, turn)`;
   (c) replace `finalized` with the frozen outcome; (d) queue the status row;
   (e) append the one `route` ledger row for the turn; (f) set the disposition
   (`consumed-published`). A `passthrough` serve and a `refusal` consume run
   NONE of (a)-(e) — they never finalize, never write `tierFor`, never queue a
   row, never append a route row — and their disposition becomes
   `consumed-silent` (their serve is still ledgered by the §4.9 `serve` row
   with `reason`). A deadline crossing on a `classify` slot runs the same
   (a)-(f) with the fallback outcome frozen (`cache: 'claim'`,
   `fallbackReason: 'classify-timeout'`). Abort, replacement, and
   `session/disposed` set `suppressed` and publish nothing.
8. **Survivorship (publication authority)**: a classification settles its
   result into the slot only while `live.token === token &&
   live.disposition === 'open'`; any other settle is dropped entirely — no
   slot write, no finalized write, no row, no notice — and its controller is
   aborted. The claim-time sibling-replacement window (§4.3-2) expires when
   the disposition leaves `open`, so a late or aborted classifier can never
   mutate a turn's served outcome.

### 4.4 Matching order inside `stream()` (P0-2/P1-5 fold)

`live = {token, turn, claimText, kind, promise?, result?, disposition}` with
`disposition ∈ 'open' | 'consumed-published' | 'consumed-silent' |
'suppressed'` and `claimText` the
canonicalized text of THAT CLAIM's own message (whatever its kind); `finalized =
{claimText, turn, decision}` replaced only when a later turn binds. Frozen
matching order:

1. **Tail-window match (F2 fold)**: `live.claimText` text-matches ANY of the
   LAST TWO messages of `options.messages` (later index wins on a tie) → use
   `live` (await within budget when pending). The window is two, not one: the
   main loop may append exactly one trailing runtime-context message after the
   claimed batch (the loop builds `messages: [...claimed, context]` when the
   projected context changed), so the fresh claim can sit at `length - 2`; a
   deeper position is not this turn's claim to match.
2. `live.disposition !== 'open'` AND `finalized` exists AND its `claimText`
   still appears anywhere in `options.messages` (compaction guard) → use
   `finalized`
   (continuation steps: tool results or runtime context now trail, the opening
   no longer ends the list). (`live` may be absent entirely after a lazy bind;
   the check reads `live?.disposition !== 'open'`.)
3. Otherwise → **lazy classification** (r4-NEW-2 contract): the classify call
   runs INLINE inside this `stream()` await (own budget, no detached token),
   then performs the SAME atomic publish transition as a `classify` serve,
   with the row written `cache: 'lazy'` (never `'claim'`), `finalized`
   written, and the synthetic live record concluded
   (`disposition: 'consumed-published'`) so every later step of this turn
   takes rule 2. Turn binding: `turnId = lastClaim.turn` when a `lastClaim`
   exists for this session (`bindOk: true`), else `turnId: -1` with
   `bindOk: false` (the defined missing-evidence outcome; the serve remains
   legal because consent is the selection). A failed lazy classification
   serves the fallback (`reason` from the taxonomy, `cache: 'lazy'` on the
   serve row) and writes NO route row, no `tierFor`, no `finalized`.
   Sessions WITHOUT `options.sessionId` never reach here: they fail the
   matching at rule 1 immediately and take the fallback with reason `no-claim`
   (r2-P2-12 fold — no cross-session global slot exists).

Escalation turn walk-through: retry followup claims → restore-first → `floor`
slot parks (its `claimText` is the escalation prompt itself); step 1 matches by
rule 1; later steps match by rule 2; a crash between dispatch and retry resumes
to the followup's re-claim, and the restore pass rebuilds the floor from
durable records alone (never a refusal while valid records exist).

### 4.5 Fail-open and terminal catalogue (N3/n1 fold)

Fallback tier (`moa.provider.fallback-tier`, default `'blueprint'`): served on
`classify-failed`, `classify-timeout`, `unarmed`, `tier-unresolvable`,
`no-claim`, `lazy-impasse` — where `lazy-impasse` fires specifically when the
lazy path finds NO `source.kind === 'user'` message anywhere in the visible
history (there is nothing to classify; r3-NEW-4 fold), and `no-claim` when a
decision could not be associated with any claim. With the floor rule
`serve = max(decision, floor)` and never below floor. `no-claim`/`lazy-impasse`
serve the fallback tier — they are NOT terminal conditions (n1 fold).

Terminal failures (each a named finish-chunk failure, never a silent serve):
- `MOA_FLOOR_UNRESTORABLE` — refusal marker hit.
- `MOA_SELF_ROUTE` — a resolved tier names provider `moa` (per-use check, fail
  loud once per process).
- `MOA_NO_SERVABLE_RUNG` — the decision tier and every lower eligible
  (floor-permitting) rung failed to resolve; a usable fallback rung — even the
  lowest — MUST be served, so this marks only the exhaustion of resolvable
  eligible rungs.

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
  RESOLVED ladder (its own generation), never `validation.ladder`. So:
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
  followups, idempotent per session per process, `state.ts:119-140`,
  `escalation-restore.ts`) runs at every escalation-class claim BEFORE reading
  any floor.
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
meter (no `llm/stream` listener). Any further counter found by the S4
enumeration joins the skip list before the slice ships (enumeration output
pinned in the slice PR).

### 4.9 Durable ledger schema (r2-item-12 fold)

Additive fields on `routing.jsonl`:
- `type: 'route'`: `sessionId` (new on every new row; a JSON string, or the
  literal `null` for sessionless diagnostic calls — never another session's
  identity, and per-session readers compare by strict string equality so
  `null` rows are excluded by construction; F6 fold), `via: 'provider' |
  'admission'` (absent ⇒ legacy), `servedTier`, `servedProvider`, `servedModel`,
  `effectiveEffort?`, `cache: 'claim' | 'lazy' | 'floor'`, `originTurnId`,
  `bindOk`, `fallbackReason?` (closed enum: `classify-failed |
  classify-timeout | unarmed | tier-unresolvable | lazy-impasse | no-claim`;
  diagnostics go to the log, never the row).
- `type: 'serve'` per forwarded request: `{type:'serve', sessionId, turnId,
  tier, provider, model, effort?, bindOk, reason?}` — `reason` is present on
  unbound and fallback serves (additive, from the same closed enum; route rows
  exist only for classify/floor decision serves per §4.3-7).
- Readers: USER-selection baselines skip `via:'provider'` rows; per-session
  readers select by `sessionId`; provider rows are never treated as user
  writes (reader enumeration grep-pinned in S3).

### 4.10 Catalog answers (P1-3/P2-8 fold)

- `providerInfo('moa')` → `{id:'moa', name:'moa (tiered routing)'}`;
  `listModels('moa')` → one entry or empty per §4.2's posture.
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
  - `inputModalities` = ladder-wide intersection; uncomputable dimensions
    omitted. The frozen carried effort is validated against exactly this union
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
- Invalidation: catalog answers recompute on `settings/updated` for the `moa`
  and `model-aliases` namespaces (generation counter), AND each recompute
  emits `llm/models-updated` (the harness's own event for this,
  `dsh-llm/src/types.ts:26-31`) so pickers re-render.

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
  "another tree won — adopt the slot" and proceeds mounted. The bounded
  `NO_ADAPTER` window between owner disposal and survivor registration is
  accepted explicitly: it exists only across preset-tree unmounts (process
  exit in practice), and any dispatch racing it surfaces the harness's own
  `NO_ADAPTER` failure once.
- Request-time dependencies resolve BY SESSION: claims record
  `sessionId → treeTag`; forwarding uses that tree's resolver; a session whose
  tree unmounted fails open with `tier-unresolvable` (never a sibling's
  settings).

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
| classify pending past consume deadline | fallback tier; row `classify-timeout` |
| classify throws / System One unreachable | fallback tier; row `classify-failed` |
| ladder degenerate at decision time | fallback tier; row `unarmed`; warn-once |
| tier unresolvable at forward | walk lower eligible rungs ≥ floor; else `MOA_NO_SERVABLE_RUNG` |
| tier names provider `moa` | `MOA_SELF_ROUTE` (once per process) |
| floor unrestorable at escalation claim | `MOA_FLOOR_UNRESTORABLE` |
| token-replaced / disposed / aborted classification | suppressed publication everywhere (§4.3-7) |
| aborted adapter call (`options.signal`) | no serve, no publication |
| mid-turn claim after consume | no provider-form state change (§4.3-2) |
| `passthrough` opening | finalized if present, else fallback `no-claim` |
| no `sessionId` in options | fallback `no-claim` (no global slot) |
| carried effort evicted by a re-arm shrinking the resolvable union | harness `UNSUPPORTED_REASONING_EFFORT` at step preparation (documented residual in §4.10); healed by re-selecting the route or changing effort |
| inner stream throws | tier call's own terminal failure; no outer retry |
| subagent on the moa route | classification runs; judge/escalation never ACT |
| session's tree unmounted | fail-open `tier-unresolvable` |

## 7. What must NOT change (observable invariants)

- Admission-mode behavior and arming truth table for sessions that never
  select the `moa` route (byte-identical).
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

Unit (`tests/provider-*.spec.ts`): turn-open latching (batch sibling replace,
mid-turn no-op), token survivorship/abort suppression, matching order 1-3 with
escalation and post-crash re-park, restore-before-park, passthrough, floor +
terminals (incl. usable-lowest fallback and n1's non-terminal no-claim),
replay strip, catalog union/intersection/omission + `llm/models-updated`
emission, forward effort strip, zero-retry policy shape, purpose augmentation,
consumer skip pins, per-tree re-election incl. DUPLICATE reconciliation,
session isolation (concurrent sessions incl. same turn numbers).

Composition: pinned row in `composition.spec.ts`; web generated-patch guard
update. Manifest: additive markers on `engine.moa`; parity regen.

Live probes (isolated profiles, `scripts/web-cc-layer-probe.mjs` pattern; the
System One stub mirrors the `@dsh-cc/systemone` client contract — POST
`{model, state, questions}` → `{baseURL}/v1/systemone` with the strict
validation shape; the canned LLM tier fixture is a NEW ~100-line
OpenAI-compatible chat/completions SSE server built in S4 — no existing
fixture covers it — pinned against pi-ai's `openai-completions` wire
expectations; every gate prints PASS/FAIL plus the assertion payload):

- **G-catalog**: `moa` visible in `listProviders()`/`listModels('moa')` on web
  and TUI boots; absent when the ladder is degenerate.
- **G-route**: web boot, `{moa, moa}` selected, one genuine message ⇒ exactly
  one `route` row (`via:'provider'`, pinned tier, canned served pair), canned
  server saw exactly one physical request, response in transcript.
- **G-parity**: same on the TUI boot.
- **G-acp**: the ACP lane composition (same preset tree) lists the route.
- **G-fallback**: question server 500/timeout ⇒ fallback tier + reasons.
- **G-retry**: acceptance enabled, non-shadow; scripted reject ⇒ escalation
  followup + floor-tier retry; crash barrier = kill the SERVER process after
  dispatch lands (in-memory bookkeeping dies), restart, resume session, drive
  the retry ⇒ floor served from durable records alone, retry count preserved.
- **G-stamp**: stamps literal `{provider:'moa', model:'moa'}`; canned server's
  request log proves the real wire route.
- **G-account**: crusher fixture owns defer state; one physical request ⇒ each
  §4.8 consumer's counter +1 exactly; durable token-usage projection +1.
- **G-dual-mount**: cc + vwa trees; entry survives either unmount; foreign
  instance fails loud; session→tree resolution holds.

## 9. Implementation slices

- **S1**: `provider/pending.ts` (§4.3-4.4 state machine) + `provider/adapter.ts`
  (consume/forward/replay/terminals), classifier extraction; state-machine specs.
- **S2**: catalog + registration + preset row + composition pins; catalog /
  re-election / posture specs; G-catalog (+ G-acp) probe.
- **S3**: judge/escalation integration + session-keyed migration (arming,
  bookkeeping, turnTier, lastClaimedTurn, capture, pending, rows) with the
  no-diff gate; reader enumeration pin; G-retry probe.
- **S4**: purpose augmentation + consumer skips + pins; ledger writer/readers;
  canned-SSE fixture; G-route/G-parity/G-fallback/G-account probes.
- **S5**: G-stamp/G-dual-mount; manifest + parity; package README sections.

## 10. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| stamps record `moa` everywhere | medium | §4.9 serve rows + G-stamp; §11 stamping follow-up |
| effort over-advertisement while a stale effort persists | low | §4.10 union rule, documented, selection-change clears |
| no local transient retries | low-medium | deliberate v1; §11 composition |
| replay continuity loss | low-medium | §4.7 withdrawal; §11 restoration |
| bypassed-classify for a batch whose final message is structural (attachments split) | low | batch-final-wins mirrors existing capture doctrine |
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
- **R5** (this revision): both seats verify the NEW-1/NEW-2 folds +
  new-finding scan.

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
