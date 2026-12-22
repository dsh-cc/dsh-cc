# Design: moa as a selectable model provider ("moa-provider")

Status: **Draft for review** — two-seat gate (critic + codex bridge), roster reduced
from three by explicit operator decision (grok bridge excluded).

Source baseline: `next` @ `6421b818` (branch `feature/moa-provider-form`).
Feature family: moa (tiered cascade routing), interaction realm. Harness line:
deepseek-harness 0.3.0-rc.4 (the pinned sibling line of `next`).

## 1. Goal and v1 scope

Today moa can only classify when the host application explicitly awaits
`routeBeforeAdmission(agent, opening)` before `agent.followup(...)`. Four host call
sites exist — the TUI driver queue (`packages/ui/tui/src/harness/driver-queue.ts:70,342`),
command-init (`packages/interaction/command-init/src/index.ts:25`), the plugin-loader
command path (`packages/compat/cc-plugin-loader/src/commands.ts:323`), and ACP
(`packages/acp/cc-acp/src/session.ts:307`). The **web lane has none**: web prompt
admission is owned by the harness session-controller, whose `prompt()` goes straight
to `agent.followup(message)` with no hook (deepseek-harness
`packages/api/session-controller/src/commands.ts`, verified 0 occurrences of any
admission seam in the running 0.3.0-rc.4 bundle). The result (live-verified
2026-12-22): with `moa.enabled: true`, a web CC-preset session produces zero
classification rows and zero `kind:"moa"` events, while TUI sessions against the same
settings classify normally.

**Goal**: make moa available in every lane uniformly by exposing it as a **registered
LLM provider** — a catalog route `moa` selecting the provider named `moa` — that any
lane's model picker can select and any lane's request dispatch can serve, with no
change to upstream harness code.

**v1 scope**:

- A new adapter module in the moa package implementing the harness `LlmAdapter`
  contract, registered through the public `ctx.llm.registerAdapter()` seam.
- Classification inside the adapter's `stream()`: classify once per genuine new user
  opening per session, then forward the request to the chosen tier's real route.
- Judge/escalation integration that preserves the current behavior contracts
  (floor, retry budget, crash-recovery) adapted to the fact that the session's
  durable selection is now the literal `moa` route and no longer carries a tier.
- Catalog advertisement sufficient for every lane's model picker (TUI, web, ACP).
- Coexistence rules with the existing admission-mode activation (`moa.enabled`).
- Verified behavior parity between the TUI and web profiles.

**Non-goals** (v1): changing the upstream harness in any way; making provider-form
the default experience (selection is explicit); retry-then-stream withdrawal;
tool-turn escalation replay (already a deferred cross-lane item); the acceptance
judge becoming default-on; multi-escalation chains by default.

## 2. Decision record

| Option | Change surface | Works in web | Verdict |
|---|---|---|---|
| A. Upstream pre-admission hook in session-controller `prompt()` | upstream harness + dsh-cc wiring | yes | Rejected: requires an upstream change the operator cannot make |
| **B. moa as a registered LLM provider (this design)** | dsh-cc only | **yes** | **Chosen** |
| C. Wrap `agent.followup`/`agent.steer` from an `agent/created` listener | dsh-cc only | yes | Rejected: monkey-patching runtime internals; drifts with every upstream release; duplicate-wrap hazards on resume |

Why B is mechanically possible on this harness line (all verified against the
installed 0.3.0-rc.4 build):

- `LlmRuntime.registerAdapter(providers: string[], adapter: LlmAdapter)` is a public
  registration seam (`dsh-llm/src/index.ts:383`) used by every adapter plugin
  (pi-ai and both deepseek-account adapters call it at mount).
- `listProviders()` is a `@Remote` method (`dsh-llm/src/index.ts:462`), so every lane
  reads one shared catalog; `LlmAdapter.listModels()` exists precisely so adapters
  can offer GUI-selectable models (`dsh-llm/src/index.ts:243` region: "adapters used
  there must advertise their available models").
- Dispatch into the adapter happens downstream of the frozen-selection invariant
  (`agent/request` refuses route changes since rc.2), so the adapter does not
  conflict with it: the frozen selection genuinely is the `moa` route, and the
  adapter's internal classification + forwarding is invisible to the invariant.
- The protocol table of pi-ai (`dsh-llm-pi-ai/src/provider.ts`) is closed and
  deliberately narrow, so `moa` is a standalone provider — never a pi-ai protocol.

Prior art revisited: the original moa design (2026-10-09-tiered-cascade §3.1) kept
`/model moa` rejected on the doctrine "moa is a policy, not a model", and §10 listed
a `/model moa` convenience as deferred. That doctrine predates the driver-admission
architecture that later created the lane gap this design closes.

## 3. Probe evidence (phase-0, all executed)

| Probe | Result | Evidence |
|---|---|---|
| P-web-gap (real surface) | web CC session, `moa.enabled: true`: zero classification rows in `~/.dsh/moa/routing.jsonl` for the day; zero `kind:"moa"` events in the session transcript; TUI ledger rows exist for the same settings | `grep -c <date> routing.jsonl` → 0; transcript grep → 0 |
| P-classify-sites | classification exists only inside `routeAdmission` (`packages/interaction/moa/src/router.ts:342,346`), invoked solely through host-called `routeBeforeAdmission`; the three `apply()` listeners never classify | source read; running pool lib greps |
| P-arm | the web pool's own `validateArming()` against the operator's real settings returns `ok: true` with a `[A,A,B,C]`-shaped ladder — arming is not the web failure | probe script driving pool lib, exit 0 |
| P-register | `registerAdapter`/`listModels`/`providerInfo`/`resolveModelInfo`/`prepareCall`/`stream` contract surface; `listProviders` is `@Remote` | `dsh-llm/src/index.ts:383,462` and contract region read |
| P-protocol | pi-ai protocol table is a closed four-entry map; no `systemone` adapter exists anywhere in the harness (the `systemone` protocol string is dsh-cc-side metadata) | `dsh-llm-pi-ai/src/provider.ts:31`; harness-wide grep → 0 |
| P-turn-visibility | `GenerateOptions` carries `provider`, `model`, `reasoningEffort?`, `messages`, `system?`, `tools?`, `toolHistory?`, `sessionId?`, `purpose?`, `signal?` — no turn id; the adapter sees session identity + full message history | `dsh-llm/src/types.ts:564-605` |
| P-retry | an escalation retry turn is a followup whose opening carries `source.kind === 'moa-escalation'`; the current classifier gate skips any non-`user` opening (`router.ts:332`) | repo source read |
| P-stamp (partial, live probe deferred to §8) | under the retired request-overlay, transcripts stamped the *resolved wire model*; under provider-form the envelope is the `moa` route, so assistant-message model stamps are expected to read `moa` — a documented truth regression, mitigated in §5.6; **inferred** until the §8 live probe pins it | transcript forensics from the overlay era; §8 P-stamp-live |

## 4. Architecture

### 4.1 Shape

One new module family in `packages/interaction/moa`:

```
src/
  provider/adapter.ts        # LlmAdapter implementation (classify-then-forward)
  provider/catalog.ts        # providerInfo/listModels/resolveModelInfo answers
  provider/registration.ts   # idempotent registerAdapter() call + diagnostics
  provider/decision-cache.ts # per-session opening-signature -> tier decision store
```

One new preset row in `packages/preset/cc/agent.shared.cordis.yml` (the same tree the
TUI `agent.cordis.yml` and the web wrapper `agent.web.cordis.yml` both include), so
every CC lane mounts it identically:

```yaml
- id: moa-provider
  name: '@dsh-cc/moa/provider'
  inject: ['llm', 'settings', 'ccModelRoutes']
```

Placement: immediately after the existing `- id: moa` row (the row reuses moa's
runtime-state module). The ACP lane composes the same preset tree, so it sees the
route too.

### 4.2 Route identity

- Provider id: `moa`. Model ids advertised by `listModels`: exactly one, `moa`.
- The route `{provider: 'moa', model: 'moa'}` is selectable in any lane's picker
  because `listProviders()` enumerates registered adapters and the adapter advertises
  the model through `listModels` (the GUI membership requirement documented on the
  adapter contract).

### 4.3 The adapter: classify-then-forward inside `stream()`

For each `stream(options)` call where `options.provider === 'moa'`:

1. **Resolve the decision for this request** from the per-session decision cache
   (§4.4): keyed by `(options.sessionId, openingSignature)` where the signature is
   the canonicalized text of the last message in `options.messages` whose
   `source.kind === 'user'`. Cache hit → use it.
2. **Cache miss** → produce one:
   - If the opening carries a non-`user` source kind (moa-escalation provenance,
     workflow completion, notices): skip classification and resolve the recorded
     escalation floor when one exists (§4.6); otherwise fall back (§4.5).
   - If arming validation fails (degenerate ladder, unresolved judge route): fall
     back (§4.5) and record the unarmed reason once per process.
   - Otherwise run the same classification used today (legacy classifier with the
     same routing question and budgets, reused from the existing moa router code,
     extracted for this dual use; System One call stays on the dsh-cc side channel,
     never through `ctx.llm.stream`, so no self-recursion).
3. **Forward**: call `ctx.llm.stream(chosenTierRoute, options-with-route-rewritten)`
   and yield every chunk. The inner call is a full second dispatch through the llm
   runtime, so tier routes get their own retry policy, accounting, and `llm/stream`
   observability. The outer `moa` stream declares no retry policy
   (`providerRetryPolicy` returns `undefined`).
4. **Progress surface**: on producing a routing decision, write the same
   `routing.jsonl` classification row shape as today (plus `via: 'provider'`), so the
   sidecar ledger stays the single truth for both activations.

Failure containment: any error in classification or tier resolution resolves to the
fallback (§4.5) — never thrown into the caller's pipeline beyond what the inner
tier call itself throws.

### 4.4 Decision cache and turn boundary

- Key: `(sessionId, openingSignature)`. Value: `{tier, probabilities, latencyMs, at}`.
- Sessions without a `sessionId` in `GenerateOptions` are classified by signature
  alone with a smaller per-process map (diagnostic, not a target population: the
  main-loop path always carries a session id).
- Steps within a turn hit the same opening (the last user message is unchanged), so
  tool-call continuation steps reuse the decision — exactly one classification per
  genuine user opening per session, matching admission-mode cardinality.
- Capacity: bounded LRU (default 256 entries); eviction never affects correctness
  (a miss re-classifies).
- Cancellation: an in-flight classification honors `options.signal`.

### 4.5 Fail-open: the fallback tier

Admission-mode fail-open serves the live selection; under provider-form the live
selection is `moa` itself, so fail-open must name a tier. New settings key
`moa.provider.fallback-tier`, default `blueprint`, validated at decision time
(resolves to a concrete route; an unresolvable fallback refuses to register a
decision and the adapter falls to the next-resolvable lower rung with a warn-once).
Every fallback serve writes a ledger row with `fallbackReason` (same vocabulary the
context-routing rows use today: `below-min-top-probability`-style reasons where
applicable, plus `unarmed: <reason>`, `classify-failed`, `judge-route-unresolved`).

### 4.6 Judge and escalation integration

The acceptance judge (shared with admission mode) reads tier and opening capture
from moa's runtime-state maps. Provider-form must feed the same maps:

- **Capture and bind**: the existing `agent/inbox/claimed` listener already captures
  openings. The adapter publishes `(sessionId, openingSignature, tier)`; the bind
  step today matches a parked admission to the claim — extended to match a parked
  provider decision by the same signature. `tierFor(turn)` is written identically.
- **Status row**: the classifying decision still produces one `moa: routed → <tier>`
  row per decision, surfaced through the same queued-row mechanism (transcript
  `kind:"moa"` notice), which is the lane-neutral surface (web has no statusline).
- **Escalation retry**: the judge selects the target tier by recorded bookkeeping,
  then dispatches the escalation followup. Under provider-form the judge cannot
  `model.select()` a tier (the selection must stay `moa`); instead it records the
  escalation floor in the shared state keyed by `(sessionId, originSeq)`, and the
  retry turn's opening carries `source.kind === 'moa-escalation'` with its
  provenance (`originSeq`, `toTier`) — the adapter detects the provenance-bearing
  opening and serves the recorded floor **without classifying** (mirrors the
  admission-mode skip at `router.ts:332`).
- **Crash/resume**: the durable anchor changes. Today the tier survives in the
  session-persisted selection; under provider-form the selection is `moa`, so tier
  and floor restore rely solely on the durable escalation followup records
  (`restoreFromEscalations`, already event-sourced) and re-classification of the
  latest opening when no floor exists. The doc's invariant: a crash between
  escalation dispatch and retry turn never serves a tier below the recorded floor.
- **Out of scope** (unchanged): escalation remains limited to effect-free turns,
  single escalation per stop unless configured otherwise.

### 4.7 Catalog answers

- `providerInfo('moa')` → `{id: 'moa', name: 'moa (tiered routing)'}`.
- `listModels('moa')` → one entry `moa` with `name: 'moa (tiered routing)'`.
- `resolveModelInfo('moa', 'moa')`: advertise the **minimum context window across
  the resolved ladder** (conservative for input budgeting), the **intersection of
  advertised reasoning efforts across the ladder** mapped into the catalog
  vocabulary, and `inputModalities` as the ladder-wide intersection. Computed
  lazily per registration and invalidated on alias/settings changes (same
  invalidation cadence as arming today).

### 4.8 Coexistence with admission mode

- Selecting the `moa` route is an explicit `/model`-class write. The existing
  arming machine treats any explicit selection off the boot pair as disarm — so a
  session that selects `moa` disarms admission mode while provider-form serves it.
  The two activation modes are mutually exclusive per session by construction.
- `moa.enabled: false` no longer gates provider-form: selection is the consent.
  (Admission mode remains settings-gated as today.) The judge honors the same
  `moa.acceptance.*` toggles for both modes.
- The statusline (TUI-only) renders adapter decisions through the existing moa
  channel as `<resolved-tier-model> ◂ <tier>`, replacing the bare selection label —
  consistent in every lane that has a status surface.

### 4.9 Truth and bookkeeping policy

- Assistant-message model stamps are expected to record the `moa` route (the frozen
  selection). This is an accepted, documented tradeoff of provider-form; the §8
  live probe asserts the actual stamp to freeze the behavior. Per-turn real model
  truth lives in the sidecar ledger (`routing.jsonl` rows now carry the served
  tier's provider/model pair) and in the status row.
- The persona must not claim a model different from the selection; under
  provider-form the selection is honestly `moa`. The effective-tier pairing is
  rendered by the status row and the TUI statusline, not by persona mutation.

## 5. Settings

| Key | Default | Meaning |
|---|---|---|
| `moa.provider.fallback-tier` | `'blueprint'` | tier served on any fail-open path under provider-form |
| `moa.provider.classify-budget-tokens` | inherits `moa.classifyBudgetTokens` (4000) | per-classification input budget |
| `moa.provider.call-budget-ms` | inherits `moa.callBudgetMs` (8000) | per-classification deadline |
| `moa.provider.cache-entries` | `256` | decision-cache capacity |

Registration rows never introduce new persistent formats; ledgers remain
`~/.dsh/moa/routing.jsonl` + `~/.dsh/moa/acceptance.jsonl` with the additive
`via: 'provider'` field on provider-form rows.

## 6. Error and edge taxonomy

| Case | Behavior |
|---|---|
| classification timeout / System One unreachable | fallback tier served; ledger row with `fallbackReason: 'classify-failed'` |
| degenerate ladder at first decision | fallback tier served; unarmed reason recorded once per process |
| tier route unresolvable at forward time | next-lower resolvable rung; warn-once; ledger reason `tier-unresolvable` |
| inner tier stream throws | error propagates to the caller as the tier route's own failure (no moa-level retry at the outer layer) |
| opening signature absent (no user message, e.g. pure tool continuation) | serve the session's most recent cached decision; none → fallback |
| registration attempted twice in one process (dual preset trees) | second registration is a no-op returning the existing handle's adapter; fail loud only if the live registration is not ours |
| classification signaled (abort) | fallback tier served; no cross-fiber cancellation propagation beyond the inner call's own signal |

## 7. What must NOT change (observable invariants for reviewers)

- Admission mode behavior and arming truth table: byte-identical for sessions that
  never select the `moa` route.
- Subagent scoping: admission mode still never routes subagent sessions; provider-form
  selects apply only where the user (or a definition) explicitly names the `moa`
  route. Pinned behavior for a subagent whose definition selects `moa`: classification
  runs (it is an explicit per-decision consent), judge/escalation stay main-session
  scoped. — **flagged for the review seats as a candidate reversal**.
- No changes to upstream harness files, and no monkey-patching of runtime objects.
- Ledger files keep their current paths and additive-field-only evolution.

## 8. Test and probe plan

Unit (new `tests/provider-*.spec.ts` in the moa package): decision cache
cardinality (one classify per opening signature, multi-step reuse), fallback
taxonomy rows, escalation-provenance skip + floor serve, crash-restore floor from
escalation records only, catalog answers (min window, effort intersection),
dual-registration idempotency, effort re-clamping on forward.

Composition: new pinned row in `composition.spec.ts` for the shared body (id +
order after `moa`), plus the web generated-patch guard updated to expect the row in
both lane bundles.

Capability manifest: new `engine.moa-provider`-adjacent markers on the existing
`engine.moa` manifest row (additive), parity regen.

Live probes (isolated profiles; the `scripts/web-cc-layer-probe.mjs` harness is the
template; each gate printed by the probe, PASS/FAIL asserted):

- **G-catalog**: after boot, `moa` appears in `llm.listProviders()` and
  `listModels('moa')` — TUI-profile and web-profile boots.
- **G-route**: a web-lane session selecting `{provider:'moa', model:'moa'}` and
  receiving one genuine message produces exactly one new classification row in the
  isolated ledger with a concrete tier, and the served assistant turn's SDK-side
  wire model equals that tier's route (probe reads the adapter's forwarded route log).
- **G-parity**: the same probe against the TUI-profile isolated boot produces the
  same row shape and tier-serving behavior.
- **G-fallback**: with the System One endpoint unreachable, classification falls to
  the fallback tier with the documented ledger reason.
- **G-retry**: forced judge rejection (shadow corpus control input) produces the
  escalation followup and a retry turn served at the floor tier, including after a
  simulated crash between dispatch and retry.
- **G-stamp**: after a provider-form turn, the transcript assistant stamp equals a
  frozen value asserted by the probe — documenting the truth policy in code.

## 9. Implementation slices

- **S1**: `provider/adapter.ts`, `provider/decision-cache.ts`, extraction of the
  classifier behind a dual-use seam; settings keys; unit specs for cache/fallback.
- **S2**: `provider/catalog.ts`, `provider/registration.ts`, preset row + composition
  pins; catalog unit specs; isolated-boot G-catalog probe.
- **S3**: judge/escalation integration (tier publication bind, retry-provenance
  serve, crash-restore), escalation specs; G-retry probe.
- **S4**: G-route/G-parity/G-fallback/G-stamp probes; capability manifest markers +
  parity; README updates (package README settings table + behavior section).

## 10. Risks

| Risk | Severity of miss | Mitigation |
|---|---|---|
| stamps record `moa` everywhere (attribution truth) | medium — cost attribution by tier visually lost | §5.6 ledger-is-truth + status row pair; G-stamp freezes the behavior; a follow-up may add per-message tier stamping upstream |
| double visibility in `llm/stream` observers (outer moa + inner tier) | low-mid — usage attribution double-count in naive consumers | document; the decision-attribution lane already keys counted surfaces by route fields, outer route flagged as forwarding |
| classification latency on first token of a fresh opening | low | same budget as admission mode; per-opening cache; budgets clamped |
| alias/settings drift invalidates catalog answers | low | same invalidation cadence as arming; lazy recompute |
| subagent definitions selecting `moa` (route spam / judge mismatch) | low-mid | §7 pinned behavior; flagged for seats |

## 11. Deferred

Upstream per-message tier stamping in transcripts; making provider-form the default
moa experience; `/model moa` convenience aliases onto the route; tool-turn
escalation replay (cross-lane deferred); provider-form for non-CC presets
(registration row currently lives in the CC shared body — other presets get the
catalog route only where their lane composes the CC shared tree).

## 12. Review ledger

(To be filled: two seats — critic + codex bridge — with pinned revision SHAs and
their verdicts, folds, and delta re-reviews until no open P0/P1.)
