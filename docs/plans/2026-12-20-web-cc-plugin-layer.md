# The CC plugin layer on the web lane

- **Date**: 2026-12-20
- **Status**: Rev 13 (FINAL) — three-seat GO at round 12 (critic GO, codex GO-WITH-CONDITIONS 1×P2, grok GO); final wording pins folded. Approved for implementation.
- **Branch line**: `next` (harness pin `0.3.0-rc.4`)
- **Deliverable**: one PR; no version bump (rides the next release)

## Why

A web profile that mounts `@dsh-cc/bundle-web` gets none of the Claude Code
plugin layer. The operating-mode skill (`dsh-cc-mode`), plugin-provided slash
commands and settings namespaces are all invisible in web sessions, while
the same `enabledPlugins` entries work in the TUI lane. The root cause is
compositional: CC plugin discovery is owned by the `ccPlugins` service
produced by the `cc-shell-glue` plugin
(`packages/bundle/cc-shell/src/ccPlugins.ts:115`), mounted by the CC preset
only (`packages/preset/cc/agent.shared.cordis.yml:509-510`), and the web
lane's generated patch carries no such row.

## Goals

1. Web sessions see the CC plugin layer at **user scope**, v1 surface:
   plugin **skills** (including `dsh-cc-mode`), plugin **commands**
   (bare-name, host command registry the web UI lists and executes), and
   plugin **settings namespaces** (read overlay). Every other component is
   explicitly off (§ Non-goals).
2. The TUI lane's composition and defaults are unchanged — no new rows in
   any TUI composition, no change to the shipped dual-preset shape, no
   change to the trusted-reader contract — **except the enumerated shared
   compatibility fixes** (§ Component fixes), which intentionally change
   TUI behavior for the better: a settings-declaring plugin, whose entire
   mount fails on the TUI today, mounts an overlay after the fix.
3. The generated-patch discipline is preserved: the web patch stays a
   generated artifact with shape checks.

## Non-goals (v1 scope cuts, each with its follow-up)

- **Plugin hooks — OFF.** The `hooks-claude-code` bridge row is not
  mounted. Round-4 codex: sessionless hook events dispatch without an agent
  so the executor falls back to the process cwd
  (`register-events.ts:266-297`, `run-point.ts:85-112`); the bridge's ambient
  behavior is launch-`.env`-sensitive. Benign on TUI (launch cwd = the
  workspace), expense-class on web. Follow-up: a session-carrying hook
  bridge (workdir + `sandboxPolicy.resolve({ session })` threaded through
  dispatch; sessionless events handled explicitly).
- **Plugin subagents — OFF.** Round-5 codex reproduced
  `DUPLICATE_CHILD` twice with the real harness runtime: the provider
  (`agents.ts:130-168`) wraps a local `spawn` activation as an external
  run, and the outer activation's `assertChildIdAvailable` rejects the
  already-resident inner child (harness `subagent/src/manager.ts:393,839`);
  the provider also replaces the caller's task prompt with the gated
  persona (`agents.ts:153-158`). This is a **pre-existing defect on both
  lanes** (TUI plugin agents work only through the Task tool's
  definition-catalog path, `tool.ts:320-326`, not this provider). v1
  registers no providers on web; the activation-adapter fix (one
  harness-owned child lifecycle, preserving task, persona and restrictions)
  is its own follow-up PR. v1 promises **registry absence only** — no
  plugin subagent surface on web.
- **MCP — OFF.** The harness exposes launch provenance
  (`launchEnvironmentOf(ctx)` + `getFrom`, `apps/cli/src/profile-boot.ts:335-340`),
  but threading a provenance-filtered environment through the five MCP
  expansion/execution paths is a change of its own. Follow-up: enable with
  env resolution restricted to `['process', 'user-env']`.
- **Plugin rules — OFF.** The glue self-provides the `rules` seam and a
  `cc:plugin-rules` prompt section (`cc-shell/src/index.ts:142-153`);
  Cursor-manifest rules mount into `systemPrompt`
  (`cc-plugin-loader/src/index.ts:183-187`). v1 skips both the seam child
  and the component (§ disabledComponents).
- **`/plugin` management** — deferred (input descriptors missing;
  `CcPluginManagerService` project writes bind to `process.cwd()`).
- **Project-scoped or per-workspace discovery** — out of scope.
- **Browser skill-catalog invalidation on rescan** — moot (no web-reachable
  `rescan()` caller; verified across all seats).

## Design

### Trust boundary: user scope only, deterministic roots

A web server hosts sessions across many workspaces; process-level state
must not let the server's launch directory govern any session. The launch
directory can contribute files under it, the discovery cwd, and a
launch-directory `.env` (harness `apps/cli/src/bin.ts:35-40`,
`app-boot/src/index.ts:138-163`).

1. **Foreign rules**: `foreignRules: false` — skips `mountForeignRulesSection`
   (cwd-memoized prompt section, `foreign-rules.ts:187-208`).
2. **MCP — full procedure** (round-5 critic P0 / grok P1; one knob, five
   sites): `pluginMcp: false` skips, **before `mountAll` runs**:
   `ensureMcpConnections` (`cc-shell/src/index.ts:100`), the `cc-mcp-seam`
   child plugin (do not create or provide it, `index.ts:128-137`), the
   `.mcp.json` discovery-and-mount loop (`index.ts:181-220` — the only path
   that reads `process.cwd()/.mcp.json` and expands `process.env`), and both
   MCP notice paths (`index.ts:235-274`). `disabledComponents.mcp`
   additionally forces the plugin-inline `mcpServers` skip inside
   `mountCcPlugin`. Knob absent = today's `apply()` on the TUI, unchanged.
3. **Discovery — explicit `scope: 'user'` mode**:
   - enabled-keys merge reads **only the user legs** — no
     `{cwd}/.claude/settings.json`, no `resolveLocalSettingsDir`, no git
     probing (`cc-plugin-loader/src/discovery.ts:231-241` must not run);
   - **deterministic homes, both passed explicitly**: `dshHome` from
     `ctx.get('dshHomePath')` and `claudeHome` as the `os.homedir()/.claude`
     literal — env overrides not consulted (closes the launch-`.env`
     `CLAUDE_CONFIG_DIR` vector; `DSH_HOME` is bootstrap-only, harness
     `app-boot/src/index.ts:163-165`); passing both prevents the legacy
     claudeHome-as-dsh-home fallback (`discovery.ts:107-109`);
   - **installation records scope-filtered at the record level** before
     `lastUpdated` selection (`discovery.ts:271-293`): vocabulary is
     `InstallEntry.scope: 'user' | 'project' | 'local'`
     (`cc-plugin-manager/src/types.ts:9,36-45`) — eligible records are
     `scope === 'user'` (absent scope treated as user); NOT implemented by
     emptying a home's list (an empty dsh-home list is a deliberate
     tombstone shadowing the claude list, `discovery.ts:198-209`);
   - **relative `installPath` records skipped with a warn**
     (`discovery.ts:302-311`);
   - a home whose entry list survives record-level filtering with **zero
     eligible records does NOT act as the empty-list tombstone** — it
     yields "no eligible record" and selection falls through to the other
     home's eligible records (round-6 critic; the tombstone is only the
     literal empty list `readMergedInstalled` emits, `discovery.ts:198-209`);
   - dual-home precedence preserved for eligible records.
4. **Actor-contract gate — not installed on web v1** (round-7, all three
   seats; round-5 codex probe: with a user source and a launch-project
   source, `trustedSection('actor-contract')` returns the user value but
   the gate's regular `patterns()` read returns the launch-project value —
   the cascade's project/local layers derive from the launch directory,
   `settings/src/cascade/spec.ts:76-85`). Round-7 runtime probes (codex and
   grok independently) showed `mountCcPlugin` calls
   `mountActorContractGate(ctx)` **unconditionally**
   (`cc-plugin-loader/src/index.ts:154-155`), and `installSectionSafe`
   registers the `actor-contract` namespace into the web cascade
   (`ns/index.ts:277-284`) — a launch-dir `.claude/settings.json` would
   then surface values through a web-visible settings namespace. Spec:
   - **when `pluginSubagents` is disabled, `mountActorContractGate` is not
     called at all** — `CcPluginMount.gate` (a required public property)
     is a plain `new ActorContractGate()` carrying the fixed defaults
     with no settings consumer (round-8 codex: preserve the nonoptional
     return contract; test that the disabled branch installs no
     settings section);
   - for mounts that DO install the gate (TUI; subagents enabled),
     `discoveryScope` is threaded through `CcPluginsService.mountOne()` →
     `mountCcPlugin` → the gate: `scope: 'user'` reads
     `trustedSection('actor-contract')` (or fixed trusted defaults); TUI
     mounts keep the regular merged reader;
   - implementation sweep (round-7 critic): audit `mountCcPlugin` for
     every unconditional per-mount side effect outside the component
     list (the `probeSeams` ambient `ctx.get` lookups included) — none may
     surface launch-dir-derived state on web; the probe asserts it.

### Mounting plane: host, not a web CC preset

| Seam | Provider in the web lane | Level |
| --- | --- | --- |
| `skills` | base `skill` row (`base/cordis.patch.yml:328`) | host |
| `commands` | base `commands` row (`base:342`); web UI lists/execute over `remote.commands` | host |
| `settings` | cc-web `settings-cc` cascade (`cc-web/cordis.patch.yml:6-10`) | host |
| `subagents`, `mcp`, `hooks`, `rules` | off on web (§ Non-goals / § disabledComponents) | — |

`ccPlugins` is root-realm and register-if-absent (`ccPlugins.ts:130-142`);
host mounting is the sanctioned shape. The web CC preset alternative remains
rejected (all seats, rounds 1–5).

### New rows (via the generator, not hand-edits)

`scripts/generate-web-patch.mjs` gains a third source — a hand-written,
reviewed `packages/bundle/cc-web/web-additions.cordis.yml` — appended to
the filtered union **before the duplicate-ID scan**, with the same entry-YAML
round-trip and shape checks. **One row**, in one `- insert:` list:

1. `cc-shell-glue` — `name: '@dsh-cc/bundle-shell'`, with:
   - `inject: [skills, commands, settings]` — deterministic ordering
     (round-2 codex delayed-bridge probe confirmed the mechanism).
     `hooks`, `subagents`, `tools`, `mcp` and `systemPrompt` are
     deliberately absent (no consumer in the glue's remaining web surface
     once rules are off — the rules-seam child was the last `systemPrompt`
     reader; a pending unconsumed fiber would hold the glue PENDING
     silently — round-2 grok's `tools` finding generalizes). Every listed
     name has a live host provider on the web lane (round-2 critic
     verified); the stock composition still provides `systemPrompt`.
   - `config`:
     - `discoveryScope: user` (§ Trust boundary);
     - `foreignRules: false`;
     - `pluginMcp: false` (§ Trust boundary item 2 — all five sites);
     - `pluginRules: false` — skips the `cc-rules-seam` child plugin and
       the `cc:plugin-rules` prompt section;
     - `pluginManager: false` — skips constructing
       `CcPluginManagerService`;
     - `pluginHooks: false`, `pluginSubagents: false` (§ Non-goals);
     - `reservedCommandNames: [model, file]` (§ Command-name collisions).

The id is fresh across the base/web-app/cc-shell/cc-permissions patches
(grep-verified on three seats). The additions file carries no `!!js`
expressions.

### disabledComponents — forced component skips

`pluginMcp/pluginHooks/pluginSubagents/pluginRules: false` are enforced in
two layers: the glue's `apply()` gates its own sections (above), and the
loader gains `disabledComponents?: { mcp?, hooks?, subagents?, rules? }`
forced **before seam probing** inside `mountCcPlugin`
(`cc-plugin-loader/src/index.ts:212-222` probes `overrides?.mcp ??
ctx.get('mcp')` and `null` falls through to the ambient lookup — the skip
must not rely on seam absence). Skips surface in the per-plugin tally as
explicit entries. Option absent = today's behavior (TUI unchanged).

### Realm invariant

Visibility of any seam the glue resolves is root-default isolate visibility
(harness `vendor/cordis/src/reflect.ts:333-339`). Invariant: **no ancestor
of this row may isolate `skills`, `commands`, `settings`, or
`systemPrompt`**. The probe asserts isolate-symbol identity per name
(comparing two `undefined` keys passes vacuously — round-4 codex).

### Command-name collisions

The web client throws when a browser-side contribution name collides with a
host command (harness `ui-commands` `candidates()`, `service.ts:226-249`).
`reservedCommandNames` is threaded explicitly through glue `Config` →
`CcPluginsServiceOptions` → `mountCcPlugin` → a new `reservedNames` option
on `MountCommandsOptions`, skipping before `register()` with
`tally.addSkipped(...)`. The web row sets the harness client's current
contributions (`model`, `file`); the compose test re-derives the list from
the pinned harness checkout.

### Component fixes in shared code (benefit both lanes)

1. **`SettingsCascade.set` — volatile overlay, final spec** (round-1 P0;
   sharpened through round 5). The loader's `SettingsSeam` calls
   `set(manifest.name, allowed)` with the bare manifest name
   (`cc-plugin-loader/src/settings.ts:56`); the cascade implements it:
   - **keying inside `set`**: namespace `plugin-<sanitized>` — manifest
     name lowercased, every non-`[a-z0-9]` run collapsed to `-`, matching
     `^[a-z][a-z0-9-]*$` (`settings/src/namespace.ts:13,37-39`);
   - **ownership is stacked and reference-counted** (round-5 codex; rules
     completed in round 6): live contributions are tracked per
     registration, each storing **its own value** — a same-name replacement
     adds its own contribution under the stable namespace; a disposer
     removes only its own; the namespace frees when the count reaches zero.
     **The visible value is the most recently acquired surviving
     contribution** (round-6 grok: a single stored slot passes the
     equal-value dual-owner test and drops the survivor on the other unload
     order). Two concurrent owners (the shipped cc+vwa dual-preset shape, or
     distinct installation roots with identical manifest names) never lose
     each other's overlays, in either unload order. **Foreign-owner
     suffixing is restored and completed** (round-6 codex): a volatile
     registration suffixes away from (a) an existing volatile registration
     of a **different manifest identity** (distinct manifests whose names
     normalize to the same key, e.g. `foo.bar` and `foo-bar`, keep
     independent namespaces) and (b) a **durable section or registration**
     occupying the computed key — a volatile registration never attaches
     stored data: overlay descriptors exclude durable `user` data, and
     contributions stack only onto volatile registrations of the same
     manifest identity;
   - **storage**: a `Map` outside the durable `document` and its `shadow`;
   - **read visibility and descriptor shape**: merged into `describe()`
     and `get()` — frozen snapshots, detached values, descriptor redaction
     preserved (`provider.ts:191,260-302`). An overlay namespace owns its
     own section: its `describe()` entry carries the passthrough schema and
     the overlay value only (never durable-file data — the suffix rule
     above plus the late-collision policy below keep no durable section
     on a live overlay key), so user-file
     layers cannot override or hide a plugin overlay within its namespace,
     and the overlay cannot shadow user data outside it. **Excluded from
     `trustedSection()`** (trusted = user/flag/policy layers by definition,
     `trusted-section.ts:1-26`);
    - **late durable collisions** (round-7 codex/critic): when `publish()`
      or a watcher reload finds a durable section at a key a live overlay
      stack occupies (a hand-edited user file can introduce one — the
      `write()`/`editUserSection()` rejections stop API writes only), the
      **entire live contribution stack relocates atomically to the next
      free suffix before publication**, preserving its winning value and
      identity-based disposers, and `publish()` **warns** about the
      durable section at the live overlay key (silent data hiding is the
      failure mode); tested with both unload orders after a
      watcher-introduced collision;
    - **in-flight durable writes reserve their keys** (round-8 codex P1,
      reproduced with the pinned Cordis runtime: a durable registration
      starts `persist(ns, section)`; its owner unloads; an overlay acquires
      the apparently-free key; the earlier persistence then completes and
      `provider.ts:436` assigns `this.document[ns] = section`
      unconditionally, bypassing `publish()`): namespace keys with
      in-flight durable writes are **reserved until the write settles —
      assignment OR rejection** (round-9 critic/grok: a rejected
      `persist` never reaches the assignment; a reservation held forever
      would permanently suffix-displace the name), and excluded from
      overlay allocation; a deferred-persistence regression test covers
      owner disposal → overlay acquisition → completion **without a
      watcher refresh**, in both the assign and reject variants;
    - **user-layer occupancy is tracked in a dedicated set** (round-9
      codex P1, reproduced: after a successful user write the raw
      user-layer cache stays stale until the next load, so an overlay
      acquired after the reservation is released could claim the newly
      persisted key): a **raw-user occupancy set** is maintained —
      refreshed on every successful `load()`, and updated from the actual
      durable write result before releasing a write reservation; overlay
      allocation consults this set, never the merged document; a
      write-completion → owner-disposal → overlay-acquisition test runs
      without a watcher refresh;
    - **one scope-aware occupancy predicate, everywhere** (round-9 codex
      P1 + grok P1: the two-argument `SettingsSeam.set(name, value)`
      carries no scope, and the unconditional late-relocation rule let a
      launch-project `plugin-example` section displace a user stack to
      `-2` at the next reload despite user-only allocation — the merged
      document contains project/local layers, `cascade/index.ts:370-375`):
      `CcPluginsService.mountOne()` supplies a **scope-bound settings
      seam** to `mountCcPlugin` (the scope rides the mount, the loader's
      call shape is unchanged); the scope is retained on the overlay
      stack and applied at **initial allocation, suffix selection, and
      every relocation**. The single occupancy predicate at all three
      points: **user-file + flag + policy layers, the raw-user occupancy
      set, in-flight write reservations, and live registrations of a
      different manifest identity — never project or local layers**
      (round-10 critic: the predicate names identity discrimination so a
      same-identity re-registration stacks, not suffixes). Overlay `describe()` entries **omit the
      `this.document[ns]` `user` field** (round-9 grok:
      `provider.ts:261-279` copies it into the descriptor today). A
      launch-dir `.claude/settings.json` section named `plugin-<fixture>`
      must NOT move the fixture's overlay key, at boot and across
      unrelated reloads — pinned by an item-8 fixture that ALSO asserts
      **descriptor isolation** (round-10 codex/grok: seed a
      distinguishable project/local section at the overlay key; the
      fixture's `describe()` entry — ordinary and redacted — has **no
      own `user` field** before and after reload, while `get()` retains
      the overlay value);
    - **suffix stickiness** (round-8 critic): a relocated stack keeps its
      suffix until fully disposed — it does not reclaim the base key when
      the colliding durable section later disappears; **after full
      disposal, re-registration allocates afresh from the sanitized base
      name** (round-9 critic: "reuses its existing key" applies to live
      stacks only);
    - **suffix format** (round-7 critic): `-2`, `-3`, … — the first free
      integer appended to the sanitized name; deterministic across
      re-acquisition and reload; re-registration of the same manifest
      identity reuses its existing key **while a live stack of that
      identity exists** (round-10 critic);
   - **reload survival with correct ordering**: volatile registrations are
     **excluded from durable re-resolution** during `publish()`
     (`provider.ts:455-481`); the overlay's effective value is composed
     **before any observable state commits** — inside `publish()`'s
     registration loop, on the queue turn that called it (no post-pass
     reapply that loses to `commit()`'s own swap and `settings/updated`
     emission, `events.ts:100-132`); a watcher reload must not drop live
     overlays;
   - **read-only, centrally enforced**: the check lives in
     `SettingsProvider.write()` for all three modes (`update`/`replace`/
     `mutate` — `provider.ts:317-383`) and separately in
     `editUserSection()`: writes targeting a live overlay namespace are
     rejected (the Remote `mutate` path — web-app
     `settings-controller/src/index.ts:201-206` — cannot persist an
     overlay);
   - **synchronous, identity-checked release**: a dedicated provider
     primitive acquires and releases ownership **synchronously** (the
     loader's disposer contract is sync — `cc-plugin-loader/src/index.ts:198-207`);
     durable I/O stays serialized on the operations queue independently; a
     stale disposer is a no-op;
   - **durable-consumer isolation** (round-10 codex P1, reproduced with
     the real settings helpers and pinned Cordis; round-10 critic):
     surviving durable readers must never adopt an overlay's value.
     The A/B/C sequence: durable owner A registers `plugin-demo`;
     consumers B and C attach through `registerNamespaceSafe` and
     `installSectionSafe`; A unloads (registration gone, B and C alive);
     an overlay acquires the now-free key — B and C must NOT resolve the
     overlay's value. Mechanism:
     - overlay registrations carry an **explicit volatile marker**;
     - `registerNamespaceSafe`'s duplicate-as-read path and
       `installSectionSafe`'s `settings.get(ns)`-resolved reuse branch
       treat a live overlay key as **unowned for durable consumers**: the
       attach is **skipped with a warn, falling back to the caller's own
       entry** (round-11 critic: warn-skip is the chosen variant,
       matching the safe-helper philosophy; a thrown error here would
       propagate into a mount path; round-12 critic: the caller's own
       entry applies to `installSectionSafe` only — `registerNamespaceSafe`
       takes no entry parameter, so its fallback is the memoized reader
       below) — never
       `setSource(() => settings.get(ns))` against an overlay;
     - **memoized readers never throw and never adopt** (round-11
       critic/grok P1, codex P2): while a live volatile registration
       holds the key, an already-attached durable reader returns
       `undefined` (or its caller's own entry) on every read — it does
       NOT attempt reacquisition (the self-healing `settings.register`
       retry at `ns/index.ts:166-176` is suppressed while the volatile
       registration holds the key, so the distinct error can never
       rethrow into a hot read path), and it recovers automatically after
       the overlay is disposed; the A/B/C test asserts both the fallback
       and the recovery, with the recovery oracle pinned to a
       **distinguishable durable value** (round-12 critic: after overlay
       disposal B's reader reacquires and observes that value — not
       merely a non-overlay one), in order (round-12 codex): C's
       caller-entry fallback is asserted **before** B reacquires; exactly
       one successful B reacquisition; C's subsequent durable read; and
       C's `onChange` delivery on the next durable update
       (callback-driven recovery is distinct from read-driven recovery);
       the distinct error applies **only to a NEW
       durable `register`/`installSection` call**;
     - every durable consumer read (memoized readers, fallback sources,
       reacquisition) resolves through a **durable-only lookup** that
       skips volatile registrations — including an `installSectionSafe`
       source **already bound** before the overlay appeared (its
       `setSource(() => settings.get(ns))` closure switches to the
       durable-only lookup; round-12 grok residual);
     - a durable *registration* attempted against a live overlay key is
       rejected by the same central check with the distinct error;
     - both arrival orders and the A/B/C owner-disposal sequence are in
       the regression suite;
   - **partial-success writes** (round-10 codex risk:
     `edit-user-section.ts:70-71` performs the atomic file write before
     awaiting `reload()`, and the reload can fail reading another layer
     while the user file already contains the section): the occupancy
     set reflects the successful durable write even when the edit
     promise rejects — a fault-injection test covers it;
   - the loader is unchanged.
2. **Command description/hint normalization** — the shared frontmatter
   parser `parseCcFrontmatter` gains a `tolerateMissingDescription`
   option (round-7 critic: name the mechanism — no parser fork), used
   only by the command path; skills keep the strict parser. The option
   must cover **missing, YAML-null (unquoted empty), empty-string and
   whitespace-only** descriptions and hints (round-7 codex: the document
   parser returns `null` for an unquoted empty `description:` — the
   `optionalString()` helper alone rejects that form); unrelated invalid
   types are still rejected. The command path must **tolerate an omitted
   `description`** (round-6 codex
   reproduced: `skill-claude-code/src/frontmatter.ts:76-80` requires
   description to be a string whenever frontmatter exists, so a command
   with `argument-hint` but no description throws before the fallback
   applies — zero loaded, one failed; the tolerance is command-specific,
   skills stay strict). Then: trim; nonempty fallback description
   (`Plugin command from <manifest.name>`); same normalization for
   whitespace-only descriptions and hints; commands whose body contains
   `$ARGUMENTS` but declare no hint get `input: { hint: 'arguments' }`.
   Tests cover absent, YAML-null (unquoted empty
   `description:` / `argument-hint:`), empty-string, and whitespace-only
   descriptions with otherwise valid frontmatter.
3. **`mountSkills` transactionality** (round-6 codex reproduced: a valid
   first skill and a malformed second — frontmatter parse exceptions
   escape `loadSkillFile` at `skills.ts:235-245`, `mountSkills` registers
   sequentially at `skills.ts:87-115`, the outer rollback at
   `index.ts:190-195` cannot recall a partially completed mount, and the
   surviving skill is invisible to `ccPlugins` bookkeeping until fiber
   unload): per-skill failures are caught and tallied individually;
   escaping failures roll back every registration the component already
   made (the `agents.ts:395-400` pattern). **Each skill's disposers are
   staged locally and transferred to the component list only after that
   skill fully succeeds** (round-7 codex: registration precedes
   path-activator installation — an exception consumed by the per-skill
   catch must still unwind that skill's own registrations). Tests cover
   partial failure, an activator failure after successful registration,
   rescan and disposal against the real registry.
4. **Disabled-component declarations skip validation** (round-6 codex:
   `manifest.ts:144-183` validates agent/rules/MCP declarations
   unconditionally, so a plugin with a usable skill plus an
   unsupported-shape disabled declaration disappears entirely): in the
   disabled path those declarations are not validated; valid enabled
   components still mount. Tested with a malformed-declaration fixture.
5. **Rescan serialization** — serialize `rescan()`'s clear-and-rebuild
   behind an in-flight promise chain (`ccPlugins.ts:212-229`). Publication
   semantics stay as shipped (the cc-tui dual-preset composition
   intentionally mounts two glue instances, `mcpSingleton.ts:4-14`).

### Package dependencies

`packages/bundle/cc-web/package.json` adds (all `workspace:^`):
`@dsh-cc/bundle-shell` (the bridge is not a web dependency — hooks off in
v1).

## Failure modes

- **Boot cost**: the glue mounts every installed ∩ enabled user plugin at
  boot (TUI already pays this); the web boot smoke budget must absorb it.
- **A broken plugin**: per-plugin, per-component best-effort tallies —
  degrades, never fails the boot.
- **Upstream drift**: the additions file is dsh-cc-owned; the generator's
  shape checks keep the union honest.
- **Reserved-name list staleness**: caught by the compose test re-deriving
  the list from the pinned harness.

## Verification plan

1. **Generator**: regenerate the committed artifact; the equality test pins
   the output byte-for-byte. Update the pinned entry count; derive the
   expected expression set from all sources (the additions file carries no
   expressions). Unify the two test suites' harness URL construction on
   one verified harness root (the branch pin), and drive generation through
   the pinned rc.4 dialect (`loadInclude` accepts an `includePath`).
2. **Focused**: `pnpm typecheck` + `pnpm run build`; `CI=true vitest run
   packages/bundle/cc-web packages/compat/cc-plugin-loader
   packages/settings/settings packages/bundle/cc-shell
   packages/skill/skill-claude-code` (round-8 critic: the parser tests
   live in the skill-claude-code package — without it they sit outside
   every gate the plan runs).
3. **Live boot probe** (decisive): in-process `runProfile` boot of the web
   composition with **isolated `HOME`, `CLAUDE_CONFIG_DIR`, `DSH_HOME`, and
   cwd fixtures**, one fixture plugin declaring skill + bare command with
   description + hint-bearing `$ARGUMENTS` command with no declared hint +
   `settings.agent` + hooks + MCP + rules + subagent declarations (the
   latter four to prove the forced skips), asserting:
   - `ccPlugins.list()` contains the fixture; no `did not activate` /
     `skipping profile bundle` / `disabling profile plugin row` signature;
   - the skill appears in the session skill catalog AND `/dsh-cc-mode` is
     exercised through the **user-invocation path with its instruction
     body asserted** (round-6 codex: catalog listing filters
     user-invocable summaries only — the shipped mode skill is
     `userInvocable: true, modelInvocable: false`); the shipped mode
     plugin is seeded into the isolated installation records and the
     resolved session skill's **provider is `cc-plugin-loader` with its
     path inside that installation** (round-7 codex: the harness warns
     and ignores duplicate runtime registrations, so provenance must be
     asserted, not assumed);
   - the bare command registers and executes through `remote.commands`
     (detached path); the no-hint `$ARGUMENTS` command executes through the
     **claim path with the fallback hint delivering substituted text**;
   - the settings overlay is readable through `describe()` and `get()` with
     the exact `agent` value; `actor-contract` is absent from `describe()`
     on the web boot (round-8: the earlier "unaffected" phrasing was
     vacuous — the operative assertion is namespace absence);
   - the hooks, MCP, rules and subagents components are **tally-skipped with
     the explicit disabled reason** (not loaded, not merely absent);
   - **zero mounted MCP servers** even with `.mcp.json` fixtures present in
     the launch dir and the (isolated) dsh home — instrumented at the root
     `mountMcpServerOnce` path and the `mcpConnections` bootstrap, not just
     the seam (round-5 critic/grok);
   - `ccPluginManager` is absent; no foreign-rule or `cc:plugin-rules` text
     appears in an assembled web prompt;
   - isolate-symbol identity for `skills`, `commands`, `settings`,
     `systemPrompt`.
4. **Two-workspace negative test**: project A with a project-local
   `enabledPlugins`, a newer `scope: 'project'` installation record of a
   user-enabled plugin, and a launch-directory `.env` setting
   `CLAUDE_CONFIG_DIR`. Positive controls: assert the launch snapshot
   actually contains the poisoned value, and that a distinct decoy plugin
   WOULD be discoverable under that value. Then: a session bound to project
   B shows no A-only plugins, no project-scope installation, the older
   eligible user installation still mounts, discovery roots are unaffected
   by the `.env`, the hooks bridge service is absent (round-5 grok:
   "no A hooks" is unfalsifiable with the bridge gone — assert absence
   instead), and `actor-contract` is **absent from `describe()`** on the
   web boot under the poisoned launch dir (round-7: the persona assertion
   was unfalsifiable with subagents off — replaced by namespace absence);
   the trusted-reader branch is verified at unit level (conflicting
   user/launch-project patterns → gate `patterns()` equals the
   `trustedSection` value or fixed defaults; a TUI-lane test asserts the
   regular reader still sees the merged value).
5. **Collision test** (round-9 codex: the skip must be attributable to
   the reservation, not to any registration failure): a plugin shipping
   `commands/model.md` is tally-skipped **with the explicit reserved-name
   skip reason**; the **same valid command registers when the reservation
   is disabled** (focused control); menu candidate generation does not
   throw with the `model` and `file` browser contributions available in
   the session.
6. **Ordering determinism**: structural via inject; boot probe asserts the
   fixture's live components loaded across ≥10 boots.
7. **Sentinel fixtures**: pre-provided recording `mcp`, `hooks` and
   `rules` seams must show **zero registrations** (the forced-skip proof);
   the `subagents` sentinel (round-8, all seats: rc.4 has **no provider
   enumeration API** — `SubagentRuntime` exposes `registerProvider` and
   `getProvider` only, `providers` is private,
   `.harness-rc4/packages/subagent/subagent/src/index.ts:203,600-628`)
   taps the `subagent/provider-added` event (subscribed before glue
   activation, asserting zero fixture-specific emissions — catches
   transient register-then-dispose) and asserts
   `getProvider('<fixture scoped id>') === undefined` per fixture agent
   id afterward; `ccPluginAgents` is not the subject (created only inside
   `mountAgents`, which v1 skips); a unique `.clinerules` marker file seeds the launch
   directory so the foreign-rules absence check is falsifiable
   (`foreign-rules.ts` discovers lazily); symbol-identity assertions for
   the live names run in the main probe.
8. **Shared-code regression**: TUI dual-preset composition (cc + vwa) still
   boots and mounts; glue-row config-change reload test asserting one
   surviving registry, no stale commands or descriptors; settings overlay
   tests — user-file bytes unchanged across mount / attempted Remote
   `mutate` / watcher reload / disposal, overlay survives reload with
   correct intermediate publication (watcher notifications and revisions
   observed), **both concurrent-owner unload orders plus same-fiber
   replacement** keep live overlays, stale disposer is a no-op, and a
   pre-registered `plugin-permissions` namespace forces suffix allocation
   with value preservation, the Remote-mutate rejection is **attributed
   to overlay protection** (round-11 codex: a valid mutation against the
   live overlay's current revision is rejected with
   `settings/rejected` carrying the overlay-specific read-only reason,
   the resolved value and file bytes stay unchanged, and an equivalent
   mutation against a writable control namespace succeeds), a **watcher-introduced collision** relocates
   the live stack (round-8 critic: the case must appear in this list,
   not only in the component section), and the deferred-persistence
   sequence (owner disposal → overlay acquisition → write completion
   with no watcher refresh, in the assign and reject variants) never
   lands a durable section on a live overlay key; in the **reject
   variant**, after the failed persist, dispose the temporarily
   suffixed overlay and reacquire without a refresh, asserting the
   **base key is reclaimed** (the reservation is actually gone — a
   permanently-held reservation would keep suffixing); in the assign
   variant, reacquisition still avoids the persisted key; the launch-dir
   `plugin-<fixture>` section never displaces the fixture's overlay key
   at boot or across reloads; and the **stickiness discrimination**
   (round-9 codex): after relocation, remove the colliding durable
   section, refresh, assert the surviving stack retains its suffix, then
   dispose every owner and verify a fresh acquisition reclaims the base
   key. The **A/B/C durable-consumer isolation sequence with both
   arrival orders** and the **partial-success fault-injection test** are
   part of this item's list (round-11 critic: they lived only in the
   component section), and the launch-dir fixture asserts **descriptor
   isolation** here too (round-11 grok): the overlay's `describe()` entry
   — ordinary and redacted — carries no own `user` field before and after
   reload, while `get()` retains the overlay value.
9. **Dual-home precedence test**: distinct dsh and claude homes with
   independently enabled fixtures, asserting both legs mount and the
   documented precedence holds. Same-ID matrix cases (round-7 codex): a
   literal empty dsh list, a project-only dsh list, a relative-path-only
   dsh list, and an eligible dsh record — each against an eligible
   claude record with a distinguishable root (omitted-key vs
   `undefined`-valued-key spread-merge discrimination included).
10. **Real-profile probe**: `dsh web --no-open --port 0` against the updated
    composition; `dsh-cc-mode` appears in the session skill set.
11. **Repo gates on the PR**: static set (incl. `check:readme` trio updates,
    lockfile guard), presubmit five checks green on GitHub.

## Rollout

Single PR to `next`. No settings migration, no version bump. Rollback =
revert; the row is additive and self-contained.
