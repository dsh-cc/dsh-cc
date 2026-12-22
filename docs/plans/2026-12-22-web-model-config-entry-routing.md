# Web model configuration: entry-backed namespace routing

- **Status**: Rev 1 — awaiting review (roster per the three-seat rule; the
  operator approves any reduction)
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
   settings service is the `@dsh-cc/settings` cascade, so the write edits
   the settings.json user layer — a source PR #486 retired (the harness
   pi-ai adapter, `/model`, and the decision lane all read the profile
   patch). The newly added provider never takes effect.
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

### D1 — Entry-backed namespace routing in the settings provider

`packages/settings/settings` gains a registration option that routes one
namespace to an entry config instead of the user-layer document:

```ts
settings.register(ns, schema, { entry: { id: 'llm-pi-ai' } })
```

For a namespace registered with an `entry` route:

- **Read faces** (`get`, `describe`'s ns view): the value is the entry's
  composed config projected onto the namespace schema (the same
  `configuration()`/`entries()` faces the harness settings serves);
  `describe` reports the entry-override revision so the page's
  stale-revision fence keeps working.
- **Write faces** (`update`, `replace`, `mutate`): translated to
  `configEditor.edit` of the target entry — the harness `write()` shape
  (volatile-path validation, revision fence, `mergeLayers` against the
  inherited base), NOT a user-layer persist. The user-layer document,
  watcher, and shadow are untouched for this namespace.
- **Persistence**: none in settings.json. The profile patch is the store
  (atomic via configEditor's own locking).

Namespaces without the option behave exactly as today (lazy-equivalence
guarantee, the PR #502 discipline: the routing code is dead unless a
namespace opts in).

### D2 — Translation of the Models page's operations

The page issues path-ops against the `llm-pi-ai` ns
(`{op:'set'|'unset', path:['providers', route, …]}`). The routing layer
reduces them exactly as the harness `mutate` does (schema-guided path
application, `unset` falls back to the inherited value when the parent is
not an array), then writes through the #486 primitives already shipped and
reviewed:

- `providers.<route>` whole-record writes → `writeEntryProvider` semantics
  (one provider per call, whole-record replacement, `null` = explicit unset).
- The volatile-only validation is the harness rule verbatim: only volatile
  fields of the entry's Config are writable through the ns (the `llm-pi-ai`
  entry's provider fields are volatile — that is what made the upstream
  Models page work).

Credentials stay on `remote.credentials` (a separate service, unaffected by
the settings swap); model discovery stays on `remote.llm`. Neither is in
scope.

### D3 — Who registers the route

The web-settings-bridge (`packages/compat/web-settings-bridge`) — the web
lane's established composition seam for exactly this class of gap (its
header: "every cc lane swaps the harness settings service for the
cascade") — adds the `llm-pi-ai` entry-route registration next to its
existing namespace registrations. The schema handed to `register` is the
entry's own Config shape (mirroring what harness `describe` serves), and
the registration uses the guarded path (the memo hazard PR #506 hit and
`welcome-namespace.ts` documents).

The bridge's existing mirrors (`web.searchProvider`,
`agent-preset-registry.selectedDefault`) are unaffected: they solve the
reverse direction (settings.json → patch) for namespaces that genuinely
live in the user file. Model config is the opposite case (page → patch
directly, no user-file involvement), so it takes the new routing, not a
mirror. A design note in the bridge header separates the two classes.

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
- Rollback: revert the route registration row; the namespace falls back to
   user-layer semantics (the settings.json sections are absent post-#486
   migration, so the page simply shows unconfigured — no corruption).

## Rollout

Single PR to `next`. No migration (the patch already holds the model config;
settings.json holds nothing to move).
