# Web agent-preset settings namespace: registration and mirror

- **Status**: Rev 3 — adds Change 3 (the cua-macos boot-blocker discovery,
  live-probed end to end) after Rev 2 folded round 1 (critic
  GO-WITH-CHANGES: 2×P1 watcher ownership + probe coverage, 2×P2 schema
  divergence + UI staleness note).
  The seat independently verified the two load-bearing claims in harness
  source: `configEditor.edit` → `replaceConfig` → `fiber.resolveConfig`
  live-reflects (config-editor/src/index.ts:233), and the registry entry
  exists in the web composition (web-app cordis.patch.yml:711-714,
  `default: standard`).
- **Bug**: switching the default agent preset in the web profile throws
  `settings namespace "agent-preset-registry" is not registered`.

## Reproduction (live, on the probe's real web composition)

The repo's web layer probe (`scripts/web-cc-layer-probe.mjs` boots the real
generated web patch in a temp home) with a temporary diagnostic step — since
removed — reproduced the exact user-visible failure:

```
settings.update('agent-preset-registry', { selectedDefault: 'cc' })
→ Error: settings namespace "agent-preset-registry" is not registered
  (defaultId stayed "standard")
```

## Root cause (code-verified, both by this session and an independent seat)

- The write comes from the harness browser client
  (`ui-agent-preset` → `writeDefaultPreset` →
  `remote.settings.update('agent-preset-registry', …)`).
- Upstream harness settings derives namespaces from plugin entries (entry id
  = ns, Config schema = ns schema), so the write is legal there and lands as a
  profile override feeding the registry's volatile `selectedDefault`.
- The web profile swaps that service for `@dsh-cc/settings/cascade`
  (`cc-web/cordis.patch.yml` rows 8-12), which is explicit-registration-only:
  `update` on an unregistered ns throws (`settings/src/write.ts:156`), and the
  registry's boot-time `configure()` registers nothing on either face.
- The TUI never hits it because `/preset` (command-preset) registers its own
  `vwa-preset` ns at mount — the documented precedent for exactly this error
  class. The browser write path is web-only.

## Fix (option B, operator-approved): register + mirror, in web-settings-bridge

`web-settings-bridge` already exists for this gap class (its header: "every
cc lane swaps the harness settings service for the cascade") and already has
ONE fully-hardened mirror (settings `web.searchProvider` → the `web` entry's
config, via raw-file watch + `configEditor.edit`, with ownership guards,
no-op short-circuit, bounded rejection budget, and inert-on-ownership). The
fix generalizes that machinery to a second mirror.

### Change 1 — register the namespace (write side)

In `apply()`: register `agent-preset-registry` with
`AgentPresetSettingsSchema = z.object({ selectedDefault: z.string() })`
(matching the harness registry's own Config shape for that field).
IMPLEMENTATION CORRECTION (found on the tree, executor round): the plan's
original wording said `registerNamespaceSafe` — that helper memoizes ONE
reader per settings provider object (`settings/src/ns/index.ts` WeakMap keyed
by the provider alone) and returns it before any `settings.register` call, so
a second namespace from the same module copy is a provable silent no-op (the
in-package `welcome-namespace.ts:7-13` header documents exactly this hazard
and its workaround). The registration therefore uses the in-package
`registerNamespaceGuarded` — the same helper `apply()` already uses for
`ui-settings-general`, with the same mount-order deferral, duplicate
tolerance, and warn-on-rejected-section containment. After this, the browser
write lands in the user `settings.json` under that ns and the throw
disappears.

Round-1 fold (P2), intentional divergence: the registered schema is
deliberately NARROWER than the registry entry's real Config (which also has
a non-volatile `default`) — this blocks browser writes to `default`, at the
cost of the describe view reporting a base without that field. A hand-edited
section carrying extra keys hits ordinary cascade schema resolution; the
unit suite covers that case. Known cosmetic gap (round-1 P2): the browser
section store reloads its roster immediately after the write resolves,
~200ms before the mirror's debounce fires, so the `isDefault` marker can
briefly show the old default — the throw is gone and the value converges;
not fixed here.

Registration alone is a silent no-op fix (nothing reads the value back), so:

### Change 2 — mirror `selectedDefault` into the registry entry (read side)

Generalize the bridge class from "one hardcoded mirror" to "a mirror
described by data", then run two instances:

- **Mirror spec** (new, injectable): `{ ns, sourceKey, entryId, configKey }`.
  - existing (unchanged behavior): `{ ns: 'web', sourceKey: 'searchProvider',
    entryId: 'web', configKey: 'searchProvider' }`
  - new: `{ ns: 'agent-preset-registry', sourceKey: 'selectedDefault',
    entryId: 'agent-preset-registry', configKey: 'selectedDefault' }`
- `readSource` (source.ts) generalizes from "read web.searchProvider" to
  "read `<ns>.<sourceKey>`" with the same no-change/absent classification.
- The entry lookup, ownership preflight (preflight + in-callback re-check),
  no-op short-circuit (`isDeepStrictEqual`), unset-on-absent (delete the
  config key when the settings value is absent — falling back to the
  composition default), rejection budget, and inert-on-ownership all stay
  per-instance, exactly as today.
- `ownership.ts` generalizes the entry id (the home-patch override scan is
  the same operation against a different entry id and name).
- Both instances share one filesystem watch through a NAMED shared watcher
  module (round-1 fold, P1): the watcher (directory watch, error backoff,
  re-arm, close, and the `watch-attached` startup pass) moves OUT of the
  per-instance class into one shared owner that schedules BOTH mirrors; each
  mirror instance keeps only `enqueue`/`schedule` and its reconcile chain.
  Disposal is the plugin's single `ctx.effect` closing the shared watcher —
  no per-instance watcher exists, so one instance's teardown cannot kill the
  other's triggers. Files list gains this module explicitly.
- The `settings/document-updated` poke schedules both.

### Why a mirror and not "make the registry read settings"

The registry is pinned harness code (frozen). `configEditor.edit` writing a
profile override for the registry entry is the harness-native mechanism the
upstream settings service itself uses — the mirror is a faithful
reconstruction of that semantic for one key, on the already-shipped and
reviewed searchProvider pattern, not a new invention.

### Loop-freedom argument (carried over from the existing mirror)

`configEditor.edit` writes the profile patch, never `settings.json`; the
watcher watches only the settings file; a value that already matches makes
no write. Every trigger remains external (file event, document event, retry
timer). Adding the second mirror adds no cycle: both mirrors read
`settings.json` and write disjoint entries.

### One shared-behavior subtlety (called out for review)

The registry's `selectedDefault` is `z.string().volatile()`; the probe must
confirm that a `configEditor.edit` of the registry entry is reflected by
`agentPresets.defaultId` **without a restart**. If cordis does not live-reload
an entry's effective config after an edit, the mirror still persists the
value (correct after restart) but the live read lags — in that case the
fallback is to accept restart-scoped semantics and document it. The probe
assertion below discriminates exactly this.

## Files

1. `packages/compat/web-settings-bridge/src/index.ts` — mirror
   generalization, second instance, ns registration.
2. `packages/compat/web-settings-bridge/src/watcher.ts` (NEW, round-1 fold
   P1) — the shared directory watcher: attach, error backoff, re-arm, close,
   and fan-out to every registered mirror's `schedule`.
3. `packages/compat/web-settings-bridge/src/source.ts` — generalized
   `<ns>.<key>` read.
4. `packages/compat/web-settings-bridge/src/ownership.ts` — generalized
   entry id/name.
5. `packages/compat/web-settings-bridge/tests/` — existing suite keeps
   passing (constructor-injected collaborators unchanged); new cases:
   second-mirror reconcile, unset-on-absent, ownership abort, shared-watcher
   fan-out to both mirrors, and a hand-edited settings section carrying an
   extra key (the schema-divergence case below).
6. `packages/bundle/cc-web/web-additions.cordis.yml` + the regenerated
   `cordis.patch.yml` — the `cua-macos` disable row (Change 3).
7. `scripts/web-cc-probe-assert.mjs` — permanent assertion (below).

## Verification

1. Unit: `CI=true npx vitest run packages/compat/web-settings-bridge`.
2. Live probe (`node scripts/web-cc-layer-probe.mjs`, unrestricted host
   sandbox — the nested-backend hooks leg is environmental), new record step
   `preset_default_settings` (round-1 fold P1: the set-value path alone
   exercises none of the new branches):
   - `settings.update('agent-preset-registry', { selectedDefault: 'cc' })`
     resolves (no throw) — the user-visible bug is gone;
   - after the bridge's debounce window, `agentPresets.defaultId === 'cc'`
     — the default actually changed (discriminates the volatile live-reload
     subtlety);
   - the persisted artifact: the profile patch's `agent-preset-registry`
     row carries `config.selectedDefault: 'cc'` — the only assertion that
     pins the MECHANISM (configEditor.edit), not just the outcome;
   - the unset branch: removing the section from settings.json → after the
     debounce window `defaultId === 'standard'` (the composition default
     wins again);
   - a second identical update makes no further change (idempotence; the
     mirror's no-op short-circuit).
3. `tsc -b tsconfig.packages.json`.

### Change 3 (Rev 3, live-probed): unblock the boot by disabling cua-macos

The first live probe of Changes 1-2 exposed a PRE-EXISTING blocker, found by
tracing the mirror's dead `ready` gate: the `cua-macos` entry (mounted by the
upstream web-app bundle's own `cua.patch.yml`, `inject: [cuaEnabled]`) stays
in FiberState LOADING forever in a normal web boot — its native handshake
never completes without a CUA consumer — so the loader never settles, so
`boot()` never resolves, so the launcher's `appReady.commit()` never runs,
and EVERY appReady-gated consumer is inert. This means the already-shipped
searchProvider mirror has been dead in real web boots since it shipped (no
e2e boot ever exercised it; its composition spec only checks mounting).

One row in `web-additions.cordis.yml` disables the `cua-macos` entry (the
web profile's roster is standard/cc — no `ptc` agent exists to consume the
macOS computer-use provider). Live-probed causality: with the row, the probe
observed `onReady` firing for both mirrors and the full
`preset_default_settings` step green; without it, `appReady` never commits
(DIAG: subscription made, never called; loader `getTasks()` shows exactly
one pending task, the cua-macos fiber in LOADING).

## Rollout

Single PR to `next`; no migration (the ns is absent from existing user
files until first write, and absent = unset = composition default).
