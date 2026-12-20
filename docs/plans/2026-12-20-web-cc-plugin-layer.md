# The CC plugin layer on the web lane

- **Date**: 2026-12-20
- **Status**: Draft — three-seat review pending
- **Branch line**: `next` (harness pin `0.3.0-rc.4`)
- **Deliverable**: one PR; no version bump (rides the next release)

## Why

A web profile that mounts `@dsh-cc/bundle-web` gets none of the Claude Code
plugin layer. The operating-mode skill (`dsh-cc-mode`), the `/plugin`
management surface, plugin-provided slash commands, subagent providers and
hooks are all invisible in web sessions, while the same `enabledPlugins`
entries (e.g. `dsh-cc-mode@dsh-cc: true` in `~/.dsh/settings.json`) work in
the TUI lane. The root cause is compositional, verified at source level:

- CC plugin discovery is owned by the `ccPlugins` service, produced by the
  `cc-shell-glue` plugin (`packages/bundle/cc-shell/src/ccPlugins.ts:115`),
  which mounts every installed ∩ enabled plugin through probed seams
  (`packages/compat/cc-plugin-loader/src/index.ts:212-222`).
- The glue is mounted by the **CC preset only**
  (`packages/preset/cc/agent.shared.cordis.yml:509-510`), which the web lane
  never composes: web sessions use the harness web-app presets
  (`.harness-rc4/packages/bundle/web-app/presets/standard.patch.yml`, default
  `standard` per `web-app/cordis.patch.yml:708-714`), and
  `@dsh-cc/bundle-web`'s generated patch
  (`packages/bundle/cc-web/cordis.patch.yml`) carries no glue row —
  `scripts/generate-web-patch.mjs` unions only the cc-permissions and
  cc-shell patch sources, and the glue is not a row in either.

## Goals

1. Web sessions on a `bundle-web` composition see the CC plugin layer:
   plugin **skills** (including `dsh-cc-mode`), plugin **commands**
   (bare-name, in the host command registry the web UI lists), subagent
   **providers**, plugin **hooks**, and plugin **settings namespaces**.
2. The TUI lane is untouched — no new rows in any TUI composition, no
   double mount of the glue.
3. The generated-patch discipline is preserved: the web patch stays a
   generated artifact with shape checks; the new rows are data, not
   hand-edits to the output.

## Non-goals

- Full CC-preset parity for web sessions (the ~25 CC slash commands, the
  tool swaps, the `cc-services` per-session isolate realm). The host-plane
  cc-web patch already provides the CC tool/settings/permission swaps;
  this change adds only the plugin discovery layer.
- Surfacing plugin MCP servers as first-class web fleet entries in the
  harness `mcpManager`. The glue self-provides its own `mcp` seam and
  mounts `@dsh-cc/mcp-client` instances for `.mcp.json` / plugin servers,
  exactly as in the TUI lane; whether those tools render in a given web
  agent is verified by probe and tolerated as degraded if not.
- Editing the harness. Everything lands in the dsh-cc repo.

## Design

### Mounting plane: host, not a web CC preset

Every seam the glue probes exists **at host level** in the web lane, so the
plugin layer mounts on the host plane (the cc-web patch), not inside a
per-session preset:

| Seam | Provider in the web lane | Level |
| --- | --- | --- |
| `skills` | base `skill` row (`.harness-rc4/.../base/cordis.patch.yml:328`) | host |
| `commands` | base `commands` row (`base:342`); web UI lists/execute over Remote against it | host |
| `subagents` | base `subagents` row (`base:384`) + cc-web `subagent` config | host |
| `settings` | cc-web `settings-cc` cascade (`cc-web/cordis.patch.yml:6-10`) | host |
| `hooks` | **new**: the `hooks-claude-code` bridge row (below) | host |
| `mcp`, `rules` | self-provided by the glue when absent (`cc-shell/src/index.ts:122-147`) | host |

This is also the sanctioned publication shape: `ccPlugins` is deliberately
root-realm and register-if-absent (`ccPlugins.ts:130-142`), so a host-plane
instance is the composition the code comments describe as "move to the host
composition"; a hypothetical second instance (a tree composing both lanes)
dedupes rather than collides.

The rejected alternative — a web CC preset that copies
`web-app/presets/standard.patch.yml` plus the `cc-services` group — is the
architecturally heavier path: it duplicates the upstream preset surface
(drift risk against the harness pin, no sharing mechanism upstream) and
changes per-session composition for every web user. It stays the fallback
if host-plane mounting is proven unworkable by review or probe.

### New rows (via the generator, not hand-edits)

`scripts/generate-web-patch.mjs` gains a third source: a hand-written,
reviewed **web additions** file
`packages/bundle/cc-web/web-additions.cordis.yml`, appended to the filtered
union (after the shell source) with the same entry-YAML round-trip and the
same loud shape checks. Rows, in one `- insert:` list, in this order:

1. `hooks-claude-code` — `name: '@dsh-cc/hooks-claude-code'`,
   `config: { configPath: hooks.json }`. Provides the `hooks` seam
   **unconditionally** (`packages/hooks/hooks-claude-code/src/index.ts:251`),
   so plugin hooks mount even with no hooks config found at the cwd —
   identical to the CC preset row
   (`agent.shared.cordis.yml:499-505`). Its `inject = ['shell']` resolves
   against the base `bash-sandbox` executor row (`base:268`), which the
   web lane keeps (cc-web disables the `tool-bash` *consumer*, not the
   executor).
2. `cc-shell-glue` — `name: '@dsh-cc/bundle-shell'`. Mounts the
   `CcPluginsService` + `ccPluginManager` + mcp/rules seams and runs
   `mountAll()` (`cc-shell/src/index.ts:84-180`). Must sit **after** the
   bridge: `mountAll` probes `ctx.get('hooks')` at boot
   (`agent.shared.cordis.yml:491-498` documents the same constraint).
3. `command-plugin` — `name: '@dsh-cc/command-plugin'`. Registers `/plugin`
   into the host command registry; reads `ccPlugins`/`ccPluginManager`
   (`packages/interaction/command-plugin/src/index.ts:37`), both provided by
   row 2.

Fresh ids — none of `hooks-claude-code` / `cc-shell-glue` /
`command-plugin` appears in the base or web-app patches (verified by grep),
so no duplicate-loader-entry risk. The glue row uses the id
`cc-shell-glue` (its plugin `name`, `cc-shell/src/index.ts:84`), matching
the CC preset's row id for greppability.

### Realm analysis

- `ccPlugins`: root-realm provide, register-if-absent, cleared on unload —
  safe from any mounting fiber; host mounting is the least-restricted
  shape.
- `hooks` seam: entry-local `ctx.provide` from the bridge. At host level it
  is visible to the glue (same realm) and to nothing else that could
  collide — the web-app patch provides no `hooks` service (grep: only
  `mcp-manager`/`mcp-account`, which provide `mcpManager`/`mcpAccounts`).
- `hookRun`: root-realm provide by the bridge (`hooks-claude-code/src/index.ts:233-240`),
  register-if-absent — no other web-lane provider exists.
- `mcp`/`rules`: the glue provides them via awaited child plugins only when
  absent; web provides neither name (the harness fleet service is
  `mcpManager`, a different name and API).

### Ordering

Bridge before glue, mirrored from the CC preset. Loader init order within
one insert list is not guaranteed by the YAML row order alone; the design
carries a live-boot verification (below) that asserts plugin hooks are
**not** skipped in the boot tally, which is the observable consequence of
the ordering holding. If the probe shows a race, the fallback is the
loader's `await` entry option on the bridge row (documented in the loader
surface, `vendor/loader/src/index.ts:68`) — decided by evidence, not
preemptively.

### Package dependencies

`packages/bundle/cc-web/package.json` adds (all `workspace:^`):
`@dsh-cc/hooks-claude-code`, `@dsh-cc/bundle-shell`,
`@dsh-cc/command-plugin`. The lockfile gains those edges. `check:publish`
passes because all three are workspace deps with compatible floors.

## Failure modes

- **Boot cost**: the glue mounts every installed ∩ enabled plugin at boot
  (~8 on a typical machine). The TUI lane already pays this; the web boot
  smoke's budget must absorb it — the verification step re-runs
  `smoke:web-boot` locally and watches the CI job.
- **A broken plugin**: `mountCcPlugin` is best-effort per plugin and per
  component (tallies, skipped counters, warns) — a bad plugin degrades,
  never fails the boot.
- **Ordering race** (bridge vs glue): observable as `hooks … skipped` in
  the mount tally; mitigation per § Ordering.
- **Upstream drift**: the additions file is dsh-cc-owned, so harness
  changes to the web-app presets do not interact with it. The generator's
  existing shape checks keep the union honest.
- **README trio gate**: `packages/bundle/cc-web/README{,.zh,.i18n.yaml}`
  must document the new capability (check:readme pins the records).

## Verification plan

1. **Generator**: `node scripts/generate-web-patch.mjs` regenerates the
   committed artifact; `--check` green inside the existing static gates.
   Extend `packages/bundle/cc-web/tests/generate-web-patch.spec.ts` and
   `compose.spec.ts`: the additions rows are present, ordered
   bridge → glue → command-plugin, ids fresh, and the round-trip is
   byte-stable.
2. **Focused build**: `pnpm typecheck` + `pnpm run build` green with the
   new deps; `CI=true node_modules/.bin/vitest run packages/bundle/cc-web`
   green.
3. **Live boot probe** (the decisive gate, per the repo's probe discipline):
   in-process `runProfile` boot of the web profile shape with an isolated
   `DSH_HOME` carrying one known enabled plugin (a fixture plugin with one
   skill + one command + one hook), then assert:
   - `ctx.get('ccPlugins')` resolves and `list()` contains the fixture;
   - the fixture's skill is present in the host skills registry;
   - the fixture's command is present in the host command registry;
   - the boot log carries no `did not activate` / `skipping profile
     bundle` / `disabling profile plugin row` signature;
   - the mount tally shows the fixture's hooks component **loaded**, not
     skipped (the ordering assertion).
4. **Real-profile probe** (user's actual `~/.dsh`): spawn
   `dsh web --no-open --port 0` against the updated composition and verify
   the boot line + `dsh-cc-mode` appears in the session skill set.
5. **Repo gates on the PR**: static set (incl. `check:readme`, lockfile
   guard), presubmit five checks green on GitHub.

## Rollout

Single PR to `next`. No settings migration, no version bump; web profiles
pick the layer up on their next `bundle-web` update. Rollback = revert the
PR; the rows are additive and self-contained.
