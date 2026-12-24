# Web permission surface parity with the TUI

- **Status**: Rev 2 — folded round 1 (critic GO-WITH-CHANGES 2×P2; codex
  GO-WITH-CHANGES 1×P2; no P0/P1): the Verification section now names the
  exact assertions and their file, and records the in-memory composition
  count check. Both seats independently re-derived the three probed
  assumptions from the pinned code.
- **Supersedes**: none. Follows the web CC mode preset (PR #504,
  `docs/plans/2026-12-20-web-cc-mode-preset.md`).
- **Probes behind every claim**: the three load-bearing assumptions of this
  design were verified live (unit-level patch-application probe plus the
  existing `scripts/web-cc-layer-probe.mjs` boot with a temporary diagnostic
  step, since removed). Evidence is quoted inline.

## Why

On the TUI the CC permission model is the only permission surface: the composer
carries no preset picker, and `/permissions` (five modes) is the one entry
point, because the retired `/permission` line is redirected to it (PR #332).
On the web profile the same engine is in place — the `command-permissions`
host row retires `/permission` for EVERY web session, and `/permissions` is
visible and usable for both `cc`- and `standard`-admitted sessions — yet the
browser still shows the harness permission chip under the composer (Read Only
/ Workspace Write / Full access). That chip reads a different system (the
process-level `permissionPresets` catalog of sandbox/approval knob bundles)
and its picks submit a retired command line, so on a web CC-mode session it is
at best a second, divergent control and at worst a dead one.

The web profile should match the TUI shape: one permission entry point, the
`/permissions` command, on every session.

## Probes (run on `next` = `c316a5b0`, harness `.harness-rc4`, 2026-12-22)

1. **The disable patch applies across bundle layers.** Applying
   `[{id: ui-permission, name: '@deepseek-ai/dsh-client-ui-permission-presets',
   disabled: true}]` over the real `dsh-web-app` patch rows with the pinned
   include runtime sets `disabled: true` on the inserted row (unit probe over
   `applyEntryPatches`; no duplicate warnings).
2. **The #332 guard is ALREADY mounted on web.** The live boot's command
   catalog for both a `cc`-admitted and a `standard`-admitted session lists
   `permissions` and NOT `permission` — `/permission` is retired for every web
   session today. (This corrects an earlier session's inference that the
   guard was preset-scoped on web.)
3. **`/permissions` is available to every web session.** The same catalog read
   shows `permissions` in both admissions (the `command-permissions` row sits
   at the top level of the generated web patch, host-plane).

Also verified: the full existing probe is green on this base (27/27) when run
with an unrestricted host sandbox; on a workspace-write host the nested
sandbox backend is unavailable and the hooks leg fails environmentally —
a runner note, not a design dependency.

## Goals

1. The web profile shows NO harness permission chip: the
   `conversation.input.permission` composer seat, the `/permission` popup
   decoration, and the General-settings permission row all disappear —
   exactly the TUI shape, where none of these client rows are composed.
2. `/permissions` remains the single permission entry point for every web
   session, `cc` and `standard` alike (already true today; unchanged).
3. No code change outside composition metadata: the entire product diff is
   one patch row, its generated artifact, and tests.

## Non-goals

- Per-session or per-preset visibility of the chip. The operator explicitly
  chose TUI parity at the PROFILE level: the chip is gone for every web
   session, including `standard`. Anyone who wants it back reverts this patch
   row through a PR; it is deliberately not a runtime toggle (the additions
   file carries no `!!js` expressions by its own contract).
- Any change to the harness `permissionPresets` service: it stays mounted
  (it pins each new session's initial sandbox/approval knobs), only its
  browser consumers go away.
- Any change to the TUI or VWA compositions.

## Design

One row appended to `packages/bundle/cc-web/web-additions.cordis.yml`:

```yaml
# The harness permission chip (composer seat, /permission popup decoration,
# General-settings row) reads the process-level permissionPresets catalog —
# a different system from the CC permission modes, and its picks submit the
# retired /permission line. The TUI composes none of these client rows; this
# patch row brings the web profile to the same single-entry-point shape:
# /permissions, on every session (the retired line already redirects there).
- id: ui-permission
  name: '@deepseek-ai/dsh-client-ui-permission-presets'
  disabled: true
```

Then `node scripts/generate-web-patch.mjs` regenerates
`packages/bundle/cc-web/cordis.patch.yml`.

Mechanics (verified): a non-insert patch row overrides the named keys of the
existing indexed entry at any depth; the target row (`ui-permission`) is
inserted by the `dsh-web-app` bundle layer, which composes BEFORE this patch
file in the profile's bundle order, so the target exists when the row
applies; the disabled entry is skipped at mount with zero warnings (the
loader's disable path), and the duplicate-ID scan is unaffected because a
patch row introduces no new entry.

### What stops happening in the browser

| Surface | Before | After |
|---|---|---|
| Composer permission chip | three harness presets | absent |
| `/permission` popup decoration | (dead: command retired) | absent |
| General settings "permission" row | default-preset picker | absent |
| `/permissions` command | every session | every session (unchanged) |

### What deliberately keeps happening

- The `permissionPresets` service still pins each new web session's initial
  sandbox/approval knobs (base bundle, untouched).
- The session `permissions` projection still folds; the chip's disappearance
  is the client row's absence, not the projection's.

## Tradeoffs

- **Every web session loses the chip, `standard` included.** Accepted by the
  operator as the meaning of "TUI parity": on the TUI no preset has it either.
  The settings side effect — the General-settings default-preset row is
  provided by the same client package and disappears with it — is accepted
  with it; the deployment default remains configurable through the harness
  settings/config path.
- **A profile-level constant, not a toggle.** Restoring the chip is a one-row
  revert through a PR. Runtime configurability would need a `!!js` expression
  in the additions file, which that file's contract forbids.

## Verification

1. **Generator**: `node scripts/generate-web-patch.mjs` regenerates; the
   committed-patch identity test stays green.
2. **Unit (static)**: `generate-web-patch.spec.ts` gains one assertion — the
   emitted patch carries `ui-permission` with `disabled: true`; plus a
   regression guard that the additions file still contains no `!!js`.
3. **Live boot probe** (round-1 folds, both seats): ALL of these are NEW
   assertions in the asserter `scripts/web-cc-probe-assert.mjs` (the driver
   `web-cc-layer-probe.mjs` only boots):
   - both admissions' command catalogs (the existing
     `commandsRegistry.list(agentA)` / `list(agentS)` reads) assert
     `permissions` present AND `permission` absent — no such membership
     assertion exists today (the earlier diagnostic was removed), so both
     legs are fresh, not keeps;
   - one new inventory read: the profile plugin inventory (the
     `pluginInventory` Remote) shows exactly one `include:ui-permission`
     entry, module `@deepseek-ai/dsh-client-ui-permission-presets`,
     `enabled === false` — the discriminating control for the cross-layer
     disable combination (a loader that warn-skipped the row would show it
     enabled, and one that dropped it would show it absent).
   Runner note: run the probe on an unrestricted host sandbox (the
   nested-backend failure above is environmental).

   Composed-entry count: UNCHANGED by this diff — a patch row introduces no
   new entry. Verified by an in-memory composition of base → web-app → the
   proposed row with the pinned include runtime: 242 entries before and
   after, exactly one changed entry (`ui-permission.disabled = true`), zero
   warnings. The generator spec's count assertion stays at 242; if it ever
   disagrees in CI, that is a finding, not a bump.
4. **TUI**: `smoke:profile-boot` unchanged (no TUI file touched).

## Rollout

Single PR to `next`. No migration, no settings change; rollback = revert.
