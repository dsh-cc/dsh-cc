# Web model configuration: entry-backed namespace routing

- **Status**: Rev 2 — folded round 1 (critic GWC 3×P1+3×P2; codex NO-GO
  3×P1+1×P2 — the NO-GO is addressed by the D1 re-shape, the migration
  source fix, and the single-transaction write contract; one seat
  conflict adjudicated on the tree: `readUserSection` DOES read
  `describe().user`, so the migration-poisoning finding stands and the
  critic's "no interaction" is overruled; the critic's symptom-1
  restatement is half-overruled too — `llm-pi-ai` IS registered on the
  web cascade, by llm-config-migration's own AnySchema registration via
  the cc preset's standing mount, so writes land in settings.json rather
  than throwing). The grok seat was absent (documented 402 balance); the
  roster question returns to the operator with round 2.
- **Supersedes**: none. Follows `2026-12-16-unify-model-config-source.md`
  (PR #486, model config unified on the profile patch) and
  `2026-12-22-web-agent-preset-settings-ns.md` (PR #506, the sibling
  symptom of the same root cause).

## Problem

On the web profile, the Models settings page still configures models through
`~/.dsh/settings.json`, while the TUI (since PR #486) configures them through
the profile patch (`~/.dsh/profiles/web/cordis.patch.yml` entry rows). The
consequences, all user-observable today:

1. **A model added on web lands in a dead file.** The Models page calls
   `remote.settings.mutate('llm-pi-ai', ops)`; on the web profile the
   settings service is the `@dsh-cc/settings` cascade (the ns is
   registered on it — by llm-config-migration's own AnySchema
   registration, standing-mounted through the cc preset), so the write
   edits the settings.json user layer — a source PR #486 retired (the
   harness pi-ai adapter, `/model`, and the decision lane all read the
   profile patch). The newly added provider never takes effect.
2. **The page reads the same dead file.** Its describe pulls the `llm-pi-ai`
   namespace view from the cascade's merged document (user layer), which no
   longer carries model config — so the configured-provider list renders
   empty or stale.
3. **"Open configuration file" opens settings.json** (the cascade's
   `documentPath` is the user layer), while the models' actual home is the
   profile patch.

## Root cause (code-verified)

The upstream harness settings service **is an entry-config router**: for
every namespace, `update/replace/mutate` finds the loader entry whose
`options.id === ns` and edits it through `configEditor.edit` — with volatile
path validation and a revision fence — so a namespace write IS a profile
patch override write (harness `settings/settings/src/index.ts:385-430`,
`describe` at :306 over `configEditor.configuration()`). The web Models page
(`ui-settings-models`, harness client, frozen) speaks exactly that protocol:
`remote.settings.mutate(ns, ops, revision)` plus `remote.credentials`.

The dsh-cc web patch swaps that service for the settings cascade
(`cc-web/cordis.patch.yml` rows 8-12), whose namespace semantics are
user-layer-file read/write. The swap was never reconciled with the model
namespaces — the same class of gap PR #506 closed for
`agent-preset-registry` (there: an unregistered-namespace throw; here: a
write that lands in the wrong file).

## Goal

On the web profile, the `llm-pi-ai` settings namespace behaves as the
upstream harness settings service made it behave: reads and writes resolve
against the **profile patch entry config** — the same single source the TUI
writes (`writeEntryProvider`) and the decision lane reads (override view).
settings.json stops being touched for model config on the web lane, exactly
as it already stopped on the TUI lane.

### Non-goals

- Any change to the TUI or VWA lanes (they never mount the Models page).
- Any change to the harness client (`ui-settings-models` is frozen; the
  protocol it speaks is the contract we implement against).
- Reintroducing a settings.json mirror for model config — PR #486's
  nine-round review killed the two-file shape; this design must not
  resurrect it.
- Moving other namespaces (`permissions`, `cc-memory-section`, …) — they
  are genuinely user-layer state and stay on the cascade.
- `agent-default-model` on web: the Models page does not write it (grep of
  the harness client: zero references); the web lane has no default-model
  editor surface today. The routing mechanism below is namespace-generic,
  so wiring it later is a one-row change — noted, not delivered.

## Design

### D1 — Entry-route table on the cascade (config, not registration)

Round-1 re-shape (both seats converged here from different angles): the
routing is a **Config option on the cascade entry**, not a per-namespace
registration option. The cc-web patch's `settings-cc` row gains:

```yaml
- id: settings-cc
  name: '@dsh-cc/settings/cascade'
  config:
    entryRoutes:
      - ns: llm-pi-ai
        entryId: llm-pi-ai
```

The cascade holds the route table and intercepts its five faces for a
routed ns BEFORE any durable-registration machinery runs. This shape was
chosen over the round-1 registration option because a durable registration
rides `register()`'s initial resolution, `publish()`'s per-event
re-resolution and revision bumps, and `writeNamespace`'s conflict check
(`provider.ts:179-210, 386-416`, `write.ts:146-227`) — five core
interactions an option would have to specify and every one of them is a
leak surface. A route-table branch in the cascade's own faces specifies
the same contract in one place, and compositions that configure no
routes compile the exact behavior they have today (lazy equivalence,
byte-for-byte).

For a routed ns:

- **`get(ns)`** — the entry's composed config projected onto the
  namespace form.
- **`describe()`** — the FULL wire view the page's diff algorithm needs
  (round-1 fold, critic P1-2): `value` = composed projection, `user` =
  override projection (what `ProviderEditor.draftAt` diffs against),
  `base` = inherited projection, `secrets` = redaction view, `revision`
  = the mirrored derivation below.
- **`update` / `replace` / `mutate(ns)`** — ONE synchronized
  `configEditor.edit` transaction per call (round-1 fold, both P1s): the
  revision fence is checked INSIDE the edit callback, the path-ops are
  reduced inside it, and the batch commits atomically — never one
  `writeEntryProvider` per provider (a partially-committed multi-provider
  batch and a stale record read before the callback are both real).
- **Revision** — the harness derivation mirrored (hash of
  `[fiber.uid, schema.toJSON(), composed config]`), recomputed on EVERY
  describe pass (the cascade's watchers do not watch the patch; external
  patch edits must be visible on the next read). It feeds the routed
  descriptor exclusively — `publish()`'s revision bump never touches a
  routed ns.
- **Events** — a routed ns is excluded from durable re-resolution in
  `publish()`; after a routed write commits, the cascade emits
  `settings/document-updated` for that ns (the page's pushed-refresh
  trigger); the cascade subscribes to the app-boot config-reload event to
  invalidate its entry-view caches on external patch edits and entry
  remounts.

### D2 — Op reduction against the OVERRIDE base (single transaction)

Round-1 fold (the design's most safety-critical correction, both seats):
the reduce base is the per-provider **override record** — the
`configuration()` row's `.override.providers[route]`, NOT the composed
face. The harness `mutate` reduces onto the composed `current` and
re-merges over the stripped raw; that shape, piped into an override-only
writer, launders untouched inherited keys (the bundle `models` catalog
is the concrete case) into the profile patch — exactly what PR #486's
D5.4 splice exists to prevent. The rules:

- ops reduce against the override record inside the single edit callback
  (D1's transaction);
- `set` writes only what the ops name; untouched inherited keys are
  never promoted into the override (pinned test);
- `unset` with a non-array parent falls back to the INHERITED value as
  an explicit override (harness semantics) — the one place the
  inherited face is consulted, and only to make the unset observable;
- volatile-only validation is the harness rule verbatim; a non-volatile
  path rejects before the editor takes its locks.

Credentials stay on `remote.credentials`; discovery stays on
`remote.llm`. Out of scope.

### D3 — Ownership, the migration, and schema derivation

- **Route table, not registration** (D1): the cc-web patch row carries
  the route, so there is no namespace-registration contest at all. The
  existing `llm-pi-ai` registration (llm-config-migration's `AnySchema`,
  standing-mounted by the cc preset — round-1 adjudication) becomes inert
  for reads and writes: the cascade's face interception precedes it.
- **The migration's source read is de-poisoned** (round-1 fold, codex
  NO-GO driver): `readUserSection` reads `describe().user`
  (`ns/index.ts:250-270`), which the routing repoints at the override —
  so the migration would read its own destination. Fix, independent of
  the routing: the migration reads the LEGACY RAW FILE (the user-layer
  document path, read directly), not the descriptor face. A
  `readRawUserSection(settings, ns)` helper in `settings/ns` that reads
  the user-layer file's own section, used by the migration, keeps the
  one-shot migration correct under any future descriptor semantics.
  Tests: legacy-only providers still migrate; both registration orders;
  surviving markers.
- **Schema derived, not hand-maintained** (round-1 fold, both seats):
  the routed ns's schema comes from the live entry —
  `configEditor.entries() → entry.fiber.runtime.Config` — resolved at
  first use (deferred past fiber activation, the guarded-path discipline
  PR #506 established), with a pinned shape test against the harness
  `describe` output for the same tree.

### D4 — "Open configuration file"

The button opens the settings service's `documentPath`. The cascade's
documentPath is (correctly, for its other namespaces) the settings.json
user layer. With model config routed to the patch:

- The button still opens settings.json — accurate for every namespace that
  still lives there, misleading for the Models page's context.
- **Decision: leave it.** The cascade's document is genuinely settings.json
  for the namespaces it still serves; per-page document targeting is a
  harness-client concern (frozen) and a cosmetic one. The Models page's
  provider editor remains the primary write surface; hand-editing the
  patch remains the power-user path (as on the TUI, where no button opens
  it either). Recorded as a known, accepted divergence.

## Verification

1. **Unit** (`packages/settings/settings/tests/`): entry-routed namespace —
   get/describe serve the composed entry view with a working revision;
   update/replace/mutate edit the entry through the editor (mock
   configEditor, the existing test seam) and never touch the user-layer
   document; volatile-path rejection; revision-conflict rejection; the
   lazy-equivalence case (non-routed namespaces byte-identical behavior).
2. **Bridge** (`packages/compat/web-settings-bridge/tests/`): the route
   registration lands; existing mirrors unaffected.
3. **Live probe** (`web-cc-layer-probe.mjs`, new step `model_config_routing`):
   - `settings.mutate('llm-pi-ai', [{op:'set', path:['providers','probe-route'], value:{…}}])`
     resolves AND the probe home's profile patch `llm-pi-ai` row carries the
     provider (the persisted-artifact assertion, PR #506's discipline);
   - `settings.json` gains no `llm-pi-ai` section (the negative artifact);
   - a describe read-back shows the provider (round trip);
   - the decision-lane face (`configuration()` override view) resolves the
     same provider record (the D2 agreement of #486, pinned both ways).
4. **Gates**: package suites, `tsc -b`, the full layer probe 30/30, five CI
   checks green on the PR.

## Risks

- The revision fence: the page's `expectedRevision` comes from describe;
   the entry-backed describe must report a revision that increments on
   configEditor edits of that entry (the harness derives revisions from its
   describe pass — we mirror that derivation) or the page degrades to
   always-conflict. Pinned by test.
- Schema drift: the registered schema must track the entry's Config
   (hand-maintained in the bridge). A pinned test asserts the shapes match
   the harness `describe` output for the same tree.
- Rollback: revert the route-table row in the cc-web patch; the namespace
   returns to the migration-registered user-layer semantics — writes land
   in settings.json again (silently ineffective, the pre-fix state) and
   describe serves the user layer (empty post-#486). No corruption either
   way: the patch keeps whatever was routed there, settings.json keeps
   nothing.

## Rollout

Single PR to `next`. No migration (the patch already holds the model config;
settings.json holds nothing to move).
