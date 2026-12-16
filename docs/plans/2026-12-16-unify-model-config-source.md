# Unify model configuration on the profile patch entry config

Status: IMPLEMENTED — three-seat GO at r9; implementation landed on
`unify-model-config-source` (2026-12-16). Phase-0 pin results (against the
real vendored ConfigEditor, tests/entry-config.spec.ts): edit/editRow
persists the override wholesale with native row deletion on
next-equals-inherited; merge depth is whole-config record shadow (the
preservation splice is the required branch); the default-model plugin's
schema requires the full pair, so incomplete pairs and pair-less efforts
drop loudly instead of silently. Post-GO P2 folds landed with the
implementation (pair totality pins; the rollback procedure lives in
Risks). Full review ledger below.
Date: 2026-12-16
Branch: `unify-model-config-source`

## Problem

Model configuration currently lives in **two files** with inconsistent visibility:

- `~/.dsh/profiles/<p>/cordis.patch.yml` (`llm-pi-ai` / `agent-default-model`
  entry rows) — the only source the harness pi-ai adapter reads (`/model`
  catalog, default model).
- `~/.dsh/settings.json` (`llm-pi-ai` / `agent-default-model` namespaces) —
  read by three dsh-cc consumers (the SystemOne decision lane) and written by
  the TUI provider flows, then mirrored into the patch by
  `provider-bridge.ts`.

Observed consequences (all verified on the installed tree, 2026-12-16):

1. **Inconsistent visibility.** Hand-editing settings.json changes what
   gauge/moa/decision-usage resolve but never changes `/model`; hand-editing
   the patch changes `/model` but not the decision lane.
2. **Lossy write path.** `sectionToConfig` copies
   `{ providers: section.providers }` via `editor.edit(entry, raw =>
   ({ ...raw, ...desired }))` — a whole-providers-block replacement. A
   settings.json section whose providers lack `models` erases the model
   catalog on the next mirror write.
3. **Dead truth.** The settings.json sections only reach the harness through
   the mirror; they are a middleman, not a source.

## Goal

One **file**, two **faces** with pinned semantics: all model-configuration
reads and writes target the profile patch entry config (the `configEditor`
service face over `cordis.patch.yml`). The settings.json `llm-pi-ai` /
`agent-default-model` namespaces are retired to inert data, with a migration that provably
reaches every user of a **shipped profile composition** — headless included
— before any read switches (custom compositions are self-owned and out of
scope).

The panel and the decision lane deliberately read different faces (D2); when
both carry a value for the same key they MUST agree (pinned test), and when
only the inherited layer carries one, the panel shows it and the decision
lane fail-closes — an intended, documented divergence.

### Non-goals

- Changing where the **harness** pi-ai adapter reads (entry config only).
- Moving `model-aliases` / other dsh-cc-owned settings namespaces.
- Deleting the stale sections out of users' settings.json automatically.

## Current-state inventory (production code, no tests)

Read sites of the settings.json `llm-pi-ai` user section:

| Site | File | Reads | Wiring |
| --- | --- | --- | --- |
| gauge backend | `permission-rules/src/gauge-backend.ts` | `providers[p].baseURL`, `contextWindow` | plugin `ctx.inject(['settings'])` (`src/index.ts:246`) |
| moa judge/classify | `moa/src/index.ts` | `providers[p].baseURL` | per-use `optionalSettings(ctx)`; agent-scoped mount during preset sweep |
| decision-usage | `decision-usage/src/service.ts` | whole provider record | dep-injected reader, wired in the index plugin |
| TUI panel | `provider-read.ts` + `provider-bridge.ts` | user section | TUI plane |

Write sites: TUI `provider-settings.ts` (`setAsDefault` → `settings.replace`
+ `mirrorToEntry`), provider flows → `mirrorToEntry`. The one-shot
`ensureProviderBridge` (which also owns namespace registration) is invoked
from exactly one production site: `provider-command.ts:339`.

## Design

### D1 — Single source: the entry config

Unchanged (harness adapter reads entry config only; per-profile scoping is
correct; rc.2 already moved default-model persistence there).

### D2 — Two read faces, pinned

- **Composed view** — `entries()` → row `options.config` (what `/model`
  serves). Read by the **TUI panel only**.
- **Override view** — `configuration()` → row `.override` (the profile-patch
  slice only). Read by the **decision lane** (gauge, moa, decision-usage).

**Threat model.** `entries().options.config` is *whatever the harness loader
composes* — not enumerated. The override-only read makes enumeration
unnecessary: the decision lane trusts exactly the document at
`~/.dsh/profiles/<p>/cordis.patch.yml`, which no repo, project, flag, or
policy contributor reaches. Fail-closed: absent override/record →
`undefined`, like `trustedSection` today.

**Field-level fallback forbidden:** an override record lacking `baseURL`
does NOT borrow an inherited `baseURL` — pinned test.

**Intended divergence, stated:** a provider whose record exists only in an
installed bundle renders configured in the panel and `/model` while the
decision lane fail-closes (gauge-unresolvable warn). Deliberate. Converse
pinned test: when both layers set `baseURL`, panel and lane resolve the
SAME value.

**Flag/policy disposition.** Deliberate contract cut for decision-usage (the
one real `trustedSection` consumer), changelog states it plainly;
harness-owner confirmation is an entry gate of the unified switch.

### D3 — Shared read/write module in `@dsh-cc/settings`

`packages/settings/settings/src/entry-config.ts`:

```ts
readEntryConfig(ctx, entryId): Record<string, unknown> | undefined
readOverrideProviderRecord(ctx, provider): ProviderRecord | undefined
writeEntryProvider(ctx, entryId, provider, record | null): Promise<WriteOutcome>
writeEntryDefaultModel(ctx, fields: {
  provider: string | null        // null removes the override key → revert to inherited
  model: string | null
  reasoningEffort?: string | null
}): Promise<WriteOutcome>
```

**Migration operations (r7, distinct from the TUI primitives).** The
migration gets its OWN entrypoints — r6's single `writeEntryProvider`
could not distinguish migration intent (a divergent override must be
preserved and recorded conflict) from TUI replacement (which must
overwrite), because both produce identical arguments:
- `migrateEntryProvider(ctx, entryId, provider, sourceRecord)` — the
  three-way rule (deep-equal ⇒ copied / diverging ⇒ conflict-skip /
  absent ⇒ copy-with-preservation) executes inside the chain and the
  RETURNED terminal outcome feeds the marker directly.
- `migrateEntryDefaultModel(ctx, sourceSection)` — **pair-unit +
  effort-row** (r8: replaces r7's pure per-key rule, which could construct
  a cross-source split pair — override `provider` + settings `model` — that
  exists in neither document and silently misconfigures the default
  route): `provider` and `model` migrate as ONE UNIT under a TOTAL two-branch
  rule (r9: r8's rule left the middle cases undefined — an override pair
  key that MATCHES the source, and complementary shapes — and the bridge
  citation licensed a cross-source split pair through
  `conflictsWithUserEntryConfig`'s unequal-only predicate,
  `provider-bridge.ts:125`):
  - the override carries NEITHER pair key ⇒ the pair's source-carried
    keys copy (a provider-only source copies just `provider`; a
    model-only source just `model`; no key invented);
  - the override carries EITHER pair key — ANY value, matching or
    diverging ⇒ the WHOLE pair is terminal skip: the patch already owns
    the pair, no member is copied, no split pair is constructible.
    Outcome label: `copied` (no warn, no write) when every carried
    override pair key deep-equals its source counterpart; `conflict`
    (one warn) when any diverges. `reasoningEffort` is an INDEPENDENT
  row: an effort-only section (`{reasoningEffort: 'high'}`) migrates the
  effort key alone (no pair invented, no existing pair cleared); a
  diverging override effort is conflict-skipped for that row only. This
  covers legacy shapes the TUI pair contract deliberately does not accept
  (the pair contract governs TUI writes; migration handles pre-existing
  documents).
- The migration entrypoints return `MigrationOutcome = { status: 'copied'
  | 'conflict' | 'pending-retry' | 'absent-editor' | 'absent-entry' |
  'error' }` — per row: a provider row, the default-model pair row, or
  the default-model effort row (r8: the marker's row identity for
  `agent-default-model` is thus TWO rows — pair and effort — each with an
  independent terminal outcome; mixed pass results record independently,
  preserving the partial-success invariant). The models-preservation
  splice is an arm of `migrateEntryProvider` itself, firing on BOTH the
  absent and the deep-equal branch inside the chain unit (r8: r7's D3 arm
  list attached preservation only to absence, stranding the deep-equal
  catalog case).
- The TUI primitives (`writeEntryProvider`, `writeEntryDefaultModel`)
  keep their unconditional-replacement / pair semantics — operation
  intent is discriminated BY ENTRYPOINT, not by flags or caller-side
  reads.

`readEntryConfig` returns the **composed** face (the panel's face, D2);
`readOverrideProviderRecord` returns the override face.

`WriteOutcome` = `{ status: 'written' | 'noop' | 'absent-editor' |
'absent-entry' | 'error', detail?: unknown }` — the migration requires
explicit outcomes; the bridge's void-shaped `applySubtree` could not
distinguish retry from done from conflict (the r1 marker bug's root shape).
**Throw semantics (r6):** a chain unit that throws is mapped to
`{status:'error'}` and the chain continues (settled-tail, the bridge
`enqueue` idiom `previous.then(unit, unit)`) — one failed unit never
poisons the queue or stalls the single writer.

`writeEntryDefaultModel` writes the default-model tuple with a pinned
contract (r6 — replaces r5's contradictory reject rule):
- `provider` and `model` form a **pair**: both non-null (set) or both
  `null` (remove the override keys → revert to inherited). A tuple mixing
  one set and one null pair-member is REJECTED.
- `reasoningEffort` is an **independent third key**: a string sets it,
  `null` clears it, and **omission leaves it untouched** — the untouched
  semantics resolve INSIDE the chain (the helper reads the live override
  when applying an omitted-effort tuple; callers never read-then-write).
- So `{provider: p, model: m, reasoningEffort: null}` — set the pair, clear
  the effort — is the ordinary `setAsDefault` shape and is legal; full
  removal is `{provider: null, model: null}` (effort omitted is then
  meaningless and cleared with the pair). `{null, null, effort: string}`
  (pair removed but effort set) is REJECTED — a removed pair cannot
  carry an effort (r7).

Fail-closed reads preserved; the duck-typed `ConfigEditorLike` moves here
from `provider-bridge.ts`.

### D4 — Consumers switch reads (in the unified switch; gated)

Unchanged: gauge (add `'configEditor'` to the `src/index.ts:246` inject
scope), moa (per-use `optionalConfigEditor(ctx)`; never captured at mount),
decision-usage (dep implementation changes, seam shape does not). Lands
in the unified switch (phase 1), gated on phase 0.

### D5 — Migration (r4: readiness-gated, per-row-durable, single-writer)

The r3 design is retained where it held and tightened where the seats found
holes. Owner: a new plain plugin **`@dsh-cc/llm-config-migration`** (one
choice, not r3's either/or: handoff-store pattern — publishes no cordis
Service, needs no isolate key, legal standing mount in
`packages/preset/cc/agent.shared.cordis.yml`). Composition evidence for
every profile — headless included — is a phase-0/1 **completion-evidence**
gate, not an assertion (D7.b).

1. **Trigger + single-flight.** `ctx.inject(['settings', 'configEditor'],
   run)` wrapped in try/catch for unloading fibers (the moa `:206-208`
   idiom). The inject re-fires on re-provide, so `run` is single-flight
   per process (in-flight promise guard) and re-entrant only after a
   completed pass. The cc/vwa double-include of the shared preset makes a
   double mount benign under the same guard.
2. **Readiness before completion (kills vacuous success).** The plugin owns
   namespace registration (taken over from `ensureProviderBridge` in phase
   1; the `provider-command.ts:339` call is removed; registration keeps the
   bridge's `"already registered"` tolerance for the double-include case).
   A migration pass may write its marker only when: the editor was
   present, AND both namespaces were registered by this pass's own
   registration step, AND each namespace's read returned a terminal read
   result — **one of: well-formed, explicitly-absent, or malformed** (r6:
   malformed is a marker-legal terminal read result; r5's precondition
   list omitted it, making the latch unwritable).
   **Well-formed, defined (r5):** a plain object whose `providers` value
   (when present) is a plain object — matching `readUserSection`'s
   structural tolerance; anything else is `malformed`.
   **Malformed is terminal-with-warning, not infinite retry (r5).** A
   malformed section does NOT block the other namespace: the gate is
   per-namespace. The malformed namespace is recorded in the marker as
   `malformed` (terminal; its rows are never copied — junk is not laundered
   into the trusted file), with a warn-once per boot for the first three
   boots, then silent (a stuck-pass diagnostic: the user sees WHY nothing
   migrated, and the well-formed namespace still migrates). **Self-healing
   (r6):** on a later boot, a namespace whose marker entry says
   `malformed` but whose read now returns well-formed is RE-EVALUATED (the
   latch clears itself when the harm is repaired; marker removal remains
   the documented recovery for stubborn cases). `malformed` is a
   namespace-level SIDE-CAR status (r7): it never erases the per-row
   terminal map of the other namespace, and a heal re-evaluates only rows
   without recorded terminals (a malformed namespace recorded no rows, so
   its heal is a fresh first three-way — no resurrection path). Recovery is documented:
   fix or delete the malformed section. An unregistered or unreadable
   (transient) namespace is a retry, never a terminal state. Transient
   absence is trusted only because the settings service is fully loaded at
   provide time — pinned as a phase-0 probe (D7.b), not a note.
3. **Source read face pinned (user layer only).** The migration reads the
   sections with `readUserSection` semantics — the user layer ONLY, never
   the merged or trusted views. Flag/policy-supplied rows are deliberately
   NOT migrated (consistent with the flag/policy unified-switch gate; the release
   notes say so). This forbids the implementer error of promoting
   project/flag-layer records into the patch — the one component that
   could launder untrusted layers into the trusted file.
4. **Per-provider units; the entrypoints own the judgment (r8).** For
   each provider `p` in the user section, `migrateEntryProvider(ctx,
   entryId, p, sourceRecord)` applies the three-way rule INSIDE the chain
   — no caller-side override read, no TUI primitive on the migration
   path:
   - deep-equal record already in the override ⇒ terminal `copied`
     (no warn — r3's presence-only check misclassified re-runs as
     conflicts); with the models-preservation splice when the inherited
     face carries a catalog;
   - present-and-diverging ⇒ terminal `conflict`, the patch wins, one
     warn;
   - absent ⇒ copy with preservation.
   `agent-default-model` migrates via `migrateEntryDefaultModel` under the
   pair-unit + effort-row contract (D3).
   **Models preservation (r6, re-sourced).** The predicate fires whenever
   the row's effective override record lacks `models` and the **inherited
   view** (`configuration().inherited.providers[p]`) carries a catalog for
   `p` — on the absent branch AND the deep-equal branch. r5 sourced it from
   the composed face, which is vacuous under a record-shadow merge (the
   composed view for that provider IS the models-less override — the
   stranded population's exact case); the inherited face carries the bundle
   catalog under EITHER merge answer. The write splices ONLY the `models`
   array onto the user-section record — no other composed or inherited
   field is copied. Phase 0's merge-depth pin is a **branch gate** (r6):
   under key-merge the write is redundant-but-harmless; under record-shadow
   it is required; the pin records which answer holds. Marker-loss re-run
   comparison (r6): a row whose override was catalog-augmented compares on
   the user-section-relevant fields (sans the carried `models`) —
   deep-equal-sans-models ⇒ terminal copied, no warn; the idempotence
   claim holds. Disclosure (P2-grade, accepted): the patch may carry
   non-user-authored catalog rows copied from the inherited face; the lane
   reads only `baseURL`/`apiKeyEnv`/`contextWindow` (never the carried
   rows), and phase 0 records which layers contribute the carried catalog.
5. **Durable per-row marker.** A state file at the profile root (outside
   the configEditor-managed document; same trust boundary as the patch)
   records, per namespace, the terminal outcome of every row
   (`{llm-pi-ai: {p1: 'copied', p2: 'conflict'}, …}`), written atomically
   after the pass. Marker semantics:
   - Rows with terminal recorded outcomes are never re-evaluated;
     non-terminal rows retry next boot.
   - **Partial progress is durable:** A copied + B erroring leaves A
     recorded; a later delete of A is NOT resurrected on restart.
   - **Marker write failure / process exit mid-pass:** no marker ⇒ re-run,
     which is idempotent (deep-equal ⇒ terminal copied, no rewrite, no
     warn).
   - **Corrupt/unreadable marker:** treated as absent — safe because the
     re-run is idempotent for every row except previously-deleted ones.
     Residual, documented: total marker loss may re-import once a row the
     user deleted post-migration; recovery = delete it again, or restore
     the marker file from backup. Accepted (P2-grade; per-row records
     remove every deterministic resurrection path).
   - **Patch reset semantics, stated:** a reset that deletes both patch
     and marker re-imports correctly; a reset that deletes only the patch
     does NOT re-import (marker survives) — recovery procedure: delete
     the marker file to re-run the migration. Documented in release notes.
6. **Direct operations from phase 1 (r5: the snapshot mirror is deleted, not
   rewired).** The r4 fold — rewire `mirrorToEntry` through per-provider
   helpers — is **rejected** by review: `mirrorToEntry(ns)` receives a
   namespace and re-reads the whole settings section; it does not know which
   provider changed, so per-provider whole-record replacement has no
   operation semantics (deletion was expressed by omission; a re-mirror
   would strip the catalogs the migration just carried; a partial tuple
   leaves stale keys). Instead, in phase 1 the TUI write paths pass
   EXPLICIT operations to the helper primitives — they know the provider
   and the change:
   - `writeRoute(provider, record)` and the remove flows
     (`writeEntryProvider(…, null)`) — deletion is an explicit `null`, never
     omission; unnamed patch providers are untouched by construction.
   - `setAsDefault` → `writeEntryDefaultModel` with the caller's complete
     intended tuple (clearing `reasoningEffort` explicitly when the new
     pair should not carry the old one).
   The `settings.replace` + `mirrorToEntry` detour, `sectionToConfig`, and
   the bridge's own `enqueue` chain are deleted in phase 1. The `/provider`
   panel read switches to `readEntryConfig` in the SAME phase (a panel that
   writes entry config must read entry config). `ensureProviderBridge`'s
   registration + one-shot are replaced by the migration plugin's readiness
   step; the `provider-command.ts:339` call is removed. From phase 1 on:
   exactly ONE write chain into these entries, every write an explicit
   operation, and settings.json is read-only-inert for the TUI.
   **The switch ships as ONE release (r6).** r5's phase split froze the
   decision lane on the migration-time settings snapshot for the whole
   soak — every post-migration panel edit landed only in the patch while
   gauge/moa/decision-usage kept reading settings (removed providers still
   resolved; replaced baseURLs still called; unbounded). The split is
   rejected: migration, TUI direct operations, panel read switch, and the
   consumers' read switch land together, so no window exists in which the
   panel edits a file the lane does not read. The first-boot ordering
   transient is bounded and documented: a lane read that races the boot
   migration (per-call reads vs the inject-fired pass) sees an
   unconfigured route and takes the lane's existing designed degradation
   (gauge → haiku fallback, moa fail-open, decisions unconfigured) until
   the pass lands seconds later in the same boot; pinned as a test.
   **Atomic chain units (r5).** Every unit on the helper's serialized chain
   is a read-modify-write: state-dependent semantics (the tuple's
   omit-untouched key, the migration's three-way rule) resolve INSIDE the
   chain against the live override. Callers pass intent, never a
   read-then-write composition — a caller that reads the override to build
   its argument is a contract violation.

### D6 — Write contract

`writeEntryProvider` (and the default-model tuple primitive) scope one
provider / one tuple, whole-record replacement per provider; unnamed
providers untouched; `null` removes the override key (revert to inherited —
a bundled provider remains on `/model`; stated). **Serialization = atomic
read-modify-write units (r6 wording):** the per-entry promise chain lives
in the helper, covers **every repo writer**, and every state-dependent
decision (the tuple's omit-untouched key, the migration's three-way rule)
is evaluated against the live override INSIDE the chain unit — callers
pass intent (complete records / the pinned tuple shapes), never a
read-then-write composition; a thrown unit maps to `WriteOutcome error`
and the chain continues (settled tail). The harness's own
`configEditor.edit` is outside this chain; whether `edit` serializes or
rechecks liveness is a harness-service property pinned in phase 0 (the
bridge docstring's liveness claim is attributed to the harness service and
verified, not assumed).

**`edit()` persistence + merge-depth pin — the crux.** Phase 0 MUST run the
ACTUAL helper callbacks (`writeEntryProvider`, `writeEntryDefaultModel`)
against a real ConfigEditor mount with a NON-EMPTY inherited layer and
assert: (a) the patch file receives only the override delta — no inherited
keys promoted (a sparse-callback false-pass is not possible because the
helper's own callback runs); (b) whether an override record lacking
`models` shadows or merges with the inherited catalog on the composed face
(merge-depth pin — feeds D5.4's models-preservation rule). **Abort if (a)
fails** — the two-face contract collapses. Both entry shapes covered.

### D7 — Phase ordering

- **Phase 0 — probe & pin (hard gates; abort = stop, keep settings reads,
  report):**
  a. Consumer reachability, call-time for moa, scope-fire for
     permission-rules (unchanged).
  b. Migration realm: the plugin's inject fires AND **completion evidence**
     — namespace registration visible, section read returned, marker
     written with per-row outcomes — in every shipped profile composition,
     headless first. The provide-time trust is pinned by a TWO-fixture
     sentinel (r7: an empty read alone cannot distinguish genuine absence
     from a not-yet-loaded service): a known-EMPTY fixture must read
     zero-row terminal at provide time, and a known-POPULATED fixture
     (headless first) must show its rows in the marker at provide time —
     the populated fixture is the actual pass criterion; premature
     absence of a populated fixture fails the gate.
  c. `edit()` persistence + merge-depth pin (D6, a branch gate), running
     the real helper callbacks.
  d. Contract tests (read faces incl. field-level-fallback ban and
     both-layers-agree; write contract incl. unnamed-provider preservation,
     deletion-reverts-to-inherited, serialization across every repo writer on
     the helper chain).
  e. **TUI caller inventory (r6):** read
     `provider-actions.ts`/`provider-detail.ts`/`provider-settings.ts`/
     `provider-read.ts` and confirm every write path can supply a complete
     provider record or the pinned tuple shape, and the panel read can
     switch to `readEntryConfig`; a caller that only holds a partial record
     must compose it through a helper-provided read-inside-the-chain
     operation — if none exists, abort and extend D3 before implementing.
- **Phase 1 — the unified switch (r6: one release).** Migration (D5) +
  TUI direct operations (D5.6) + panel read switch + consumers' read switch
  (D4), landing together. Soak ≥ one release cycle of the unified state.
  Compose-probe pass condition: never-mirrored profiles show the
  section's providers in the composed view (changed in the expected
  direction); already-converged profiles unchanged. Custom compositions
  outside the shipped presets are out of the gate's scope (self-owned; the
  Goal's reach claim is scoped to shipped compositions).
- **Phase 2 — cleanup.** Delete the bridge module's remnants (panel read
  paths off settings, any leftover registration shims that the migration
  plugin has not already absorbed); the TUI has written entry config
  directly since phase 1.
- **Phase 3 — retirement (D8; was phase 4 before the r6 collapse).**

### D8 — Retirement (r4: upgrade-safe)

Deleting the migrator strands users who upgrade directly from a
pre-migration release to the retirement release (a soak interval measures
elapsed time, not population coverage). Therefore: **the retirement release
still contains the migration** — what retires first is
detour's remnants and the panel's settings-based read, while registration +
the boot migration stay for at least two additional release cycles and are
removed only in a later release, gated on the **direct-upgrade test**
(pre-migration settings state → candidate removal release → the lane
resolves from the patch). The migration's steady-state cost post-marker is
one describe + one read.

## Verification per phase

- Phase 0: probe report (per-realm pass/fail with completion evidence) +
  the D6 helper-callback pin + all contract tests of D7.d.
- Unified switch (phase 1): registration-readiness (unregistered namespace
  ⇒ no marker, retry; transient absence pinned by the provide-time
  sentinel); malformed section ⇒ terminal `malformed` with the stuck-pass
  diagnostic, other namespace still migrates, **and self-heals when the
  section is later fixed**; empty-but-registered section ⇒ terminal with
  zero rows; partial success (A copied, B errors ⇒ A durable, B retries,
  delete-A not resurrected); marker-write failure ⇒ idempotent re-run;
  corrupt marker ⇒ idempotent re-run with the documented deletion
  residual; deep-equal ⇒ copied-no-warn, **compared sans the carried
  `models`**; deep-equal models-less row + INHERITED-face catalog ⇒ the
  catalog is carried (both merge answers); pair-unit totality (override
  `provider` + settings `{provider, model}`: DIVERGING ⇒ the pair
  conflict-skipped wholesale with one warn, MATCHING ⇒ pair `copied`
  with no member copied and no warn — no member copied under either, no
  split pair constructible — while a carried effort still migrates its
  independent row); migration-then-write regression (migrate A carrying its
  catalog, then `writeRoute(B)` ⇒ A's catalog and every patch-only field
  untouched; remove A via the panel ⇒ A's override key removed, patch-only
  providers untouched); setAsDefault shapes ({p, m, effort:null} clears
  the effort; {p, m} leaves it — resolved inside the chain); read-decide-
  write race (a TUI write interleaved before a migration chain unit is
  NOT overwritten); **lane first-boot race** (a lane read before the boot
  migration lands takes the designed degradation and converges once the
  pass completes); headless first-boot with completion evidence;
  compose-probe with the corrected pass condition.
- Unified switch, consumer half (per-package tests: override-slice
  resolves; settings.json no longer contributes; strand test).
- Unified switch: write → patch contains the row, other providers and their
  `models` untouched, settings.json untouched; panel renders from the
  composed entry config; tuple pair/reasoningEffort independence (set+clear,
  set+omit-untouched, pair-removal shapes all pinned).
- Retirement: direct-upgrade test (the gate for each removal step); stale
  sections inert; marker lifecycle per D5.5.

## Risks

- **`edit()` persistence / merge depth** — phase-0 hard gate (abort defined).
- **configEditor availability** — phase-0 hard gate per realm with
  completion evidence.
- **Lost flag/policy override** — accepted, gated on harness-owner
  confirmation (unified-switch entry gate).
- **Unified-switch rollback (r8, corrected — r7's re-convergence claim
  was FALSE: the old bridge's conflict preference runs only on its
  migration-path calls, never on `mirrorToEntry`, so a post-rollback
  panel save spreads the stale settings providers map over the entry —
  patch-only rows and spliced catalogs vanish from `/model`, and
  re-upgrade alone does NOT repair them because the marker's rows are
  terminal).** The documented rollback procedure is therefore (r9: the earlier
  "the old code re-populated settings.json through its mirror" mechanism
  was FALSE — the mirror's direction is settings → entry, never the
  reverse): (1) BEFORE reverting, copy `cordis.patch.yml` aside —
  in-window patch-only edits exist in NO other file and are unrecoverable
  after a rollback panel save; (2) revert the release; (3) delete the
  migration marker; (4) on re-upgrade, re-run the migration (which
  re-splices inherited catalogs via the preservation arm) from the
  surviving settings.json — which covers every row settings ever carried
  — and restore the backed-up patch (or re-add the lost rows by hand) for
  in-window edits. Marker deletion alone re-opens migration for
  surviving source rows; it cannot resurrect patch-only rows. The
  without-marker-deletion residual is the old system's own lossy mirror
  behavior. A failed (errored) migration pass leaves the lane on
  its designed degradation for that boot — same class as the first-boot
  race — and retries next boot.
- **Marker loss residual** — one possible re-import of a deleted row on
  total marker loss; documented recovery procedure (P2-grade, accepted).
- **Steady-state boot cost** — one describe + one read post-marker.

## Review ledger

- r1 → three-seat NO-GO (7 findings) → folded into r2.
- r2 → three-seat delta NO-GO (13 findings) → folded into r3.
- r3 → three-seat delta NO-GO (10 findings) → folded into r4.
- r4 → three-seat delta NO-GO on convergent phase-1 mirror semantics;
  folded into r5.
- r5 → three-seat delta NO-GO on narrow contract corrections; folded into
  r6:
  - tuple contract contradiction (all three seats: reject-mixed vs
    null-clear vs omit-retain) → D3 pair + independent-effort contract;
  - D3 value-shaped API vs D6 decision-function mandate (critic, grok P2)
    → D6 r6 wording: callers pass intent, state-dependent semantics
    resolve inside the chain; throw ⇒ error outcome, settled tail;
  - marker precondition forbade the malformed latch (grok) → malformed is
    a marker-legal terminal read result, plus self-healing on repair
    (critic P2);
  - phase split froze the lane on the migration-time settings snapshot
    for the whole soak (grok, new P1) → phases 1+2 collapse into ONE
    release with a bounded, tested first-boot lane race;
  - preservation predicate vacuous under record-shadow merge (critic) →
    re-sourced to the INHERITED face, merge-depth pin made a branch gate,
    models-only splice, sans-models deep-equal;
  - readEntryConfig face unspecified (critic P2) → composed, stated;
  - caller-knowledge unverifiable (all seats' P2) → D7.e TUI caller
    inventory probe with abort;
  - transient absence (grok P2) → provide-time sentinel probe in D7.b.
- r6 → critic GO, grok GO, codex NO-GO (2×P1); folded into r7:
  - codex P1-1 (migration intent indistinguishable from TUI replacement
    under identical arguments) → D3 r7: distinct migration entrypoints;
    the TUI primitives keep unconditional semantics.
  - codex P1-2 (legacy partial default-model sections unrepresentable
    under the pair contract) → r7 per-key migration (later corrected to
    r8 pair-unit + effort-row).
  - P2 folds: malformed side-car; two-fixture provide-time sentinel;
    `{null, null, effort}` rejected; rollback note (later corrected in
    r8); stale cross-refs.
- r7 → three-seat NO-GO (codex 1×P1, critic 2×P1, grok 3×P1 — one
  family); folded into r8.
- r8 → critic GO (2×P2), codex NO-GO (1×P1), grok NO-GO (2×P1); folded
  into r9:
  - pair-unit totality (grok P1, critic P2-1): the matching-key and
    complementary middle cases were undefined, and the bridge citation
    licensed a split pair → the two-branch total rule (carried ⇒ whole
    pair terminal skip, copied/conflict by deep-equality; neither ⇒
    copy), verification pin covers both cases.
  - rollback data-flow (codex P1, grok P1, critic P2-2): the "old code
    re-populates settings.json" mechanism was false (mirror direction is
    settings → entry) → honest procedure: back up the patch BEFORE
    reverting, revert, delete the marker, re-upgrade re-runs from
    settings + restore the backup; patch-only rows unrecoverable without
    the backup, stated.
  - r7's pure per-key `migrateEntryDefaultModel` contradicted D5.4's
    leftover "one tuple" wording, the whole-tuple-skip verification pin,
    and the old bridge's whole-object conflict rule — and could construct
    a cross-source split pair → D3 r8 pair-unit + effort-row (either pair
    key diverging skips the whole pair; effort migrates independently);
    the verification pin updated to match.
  - marker granularity for `agent-default-model` undefined →
    `MigrationOutcome` per row; the namespace's rows are the PAIR and the
    EFFORT, each independently terminal.
  - D5.4 still described the caller-side judgment and the
    `writeEntryProvider` copy → rewritten to route through the migration
    entrypoints; the models-preservation splice made an arm of
    `migrateEntryProvider` on BOTH branches.
  - grok: the r7 rollback claim cited the wrong rule (the old mirror
    never conflict-protects) → rollback procedure corrected to revert +
    delete the marker, with the lossy-mirror residual stated.
  - P2: stale "Phases 1 and 2 ship in ONE release" label fixed.
