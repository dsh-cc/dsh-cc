# web-search-tavily: a configurable Tavily search provider for dsh-cc

- **Date**: 2026-12-16
- **Status**: REV 11 — **DESIGN GATE CLOSED.** REV 9 passed with critic GO, grok GO, codex
  GO-with-conditions (no open P0/P1 on any seat); the REV 10 fold was then CONFIRMED by critic
  (GO — "the latch fix is verifiably correct against the harness sources") and codex (latch PASS;
  both nested lock cleanups traced). REV 11 applies the last two editorial items BOTH confirming
  seats named — the stale parse-failure parenthetical in §4.2 step 4 and the two missing
  `insert: ''` / `insert: 0` fixture spellings — which both seats classified as no-re-review
  editorial fixes. Ready for implementation.
- **Deliverable**: design document for two new packages — `@dsh-cc/web-search-tavily` (the provider) and
  `@dsh-cc/web-settings-bridge` (the mirror that makes `~/.dsh/settings.json` reach provider
  selection). No code is written by this document.
- **Ledger**: REV 1 `70895d78…` NO-GO ×3 (settings path dead). REV 2 `d958675b…` NO-GO ×3 (write
  semantics). REV 3 `bc962866…` NO-GO ×3 (loop guard, provenance, masking, containment). REV 4
  `45c0fe1f…` critic/grok GO-with-conditions, codex NO-GO (watcher, per-key fallback, home target,
  readiness, shapes). REV 5 `ef6406db…` critic/grok GO-with-conditions, codex NO-GO (predicate,
  TOCTOU, effective-value API, ENOENT, filename-less events, startup trigger, registration throw).
  REV 6 `b244a7bf…` critic **GO**, grok NO-GO, codex NO-GO (falsy name/insert could write the
  shared home patch; watcher recovery gap; V3h did not mask; lower-layer-config fixture missing).
  REV 7 `da072403…` critic GO-with-conditions, codex NO-GO (name compared against a constant, not
  the live entry name). REV 8 `2dbc2bcb…` **all three GO-with-conditions** (rejection classifier;
  command-line overlay surface unmodeled; the alternate-name fixture used a path spelling that
  `anchorInsertedPluginNames` rewrites, so it would not fail a constant test). REV 9 `8c79a6f9…`
  **critic GO, grok GO, codex GO-with-conditions** — gate passed (codex P2: lock cleanup can
  replace the sentinel). REV 10 `2ce7febf…` fold-confirmation: **critic GO** (latch correct), codex
  **latch PASS** + 1 stale-text P2 — gate CLOSED. REV 11 (this revision) editorial only (that stale sentence +
  two fixture spellings).

## 1. Background and motivation

The harness `web` seam (`ctx.web`, `@deepseek-ai/dsh-web`) owns search-provider selection. Today the
only registered search providers in the dsh-cc host composition are the DeepSeek ones
(`deepseek-official`, `deepseek-search-api`), mounted by the harness `dsh-base` bundle (harness
`packages/bundle/base/cordis.patch.yml:513-527`). Configuration can only *select among registered
providers*, and no Tavily provider exists in either tree.

Every cc lane disables the harness settings service and mounts `@dsh-cc/settings/cascade` instead
(`packages/bundle/cc-permissions/cordis.patch.yml:13-21`), so no harness path carries a
`web.searchProvider` settings key into the seam's volatile. This design ships (a) a Tavily provider
and (b) a dsh-cc-owned bridge that closes that gap, so the user-facing configuration is:

1. `~/.dsh/settings.json`: `{"web": {"searchProvider": "tavily"}}`
2. `TAVILY_API_KEY` in the shell or `~/.dsh/.env`.

## 2. Goal and non-goals

**Goal.** After a normal dsh-cc install, a user replaces the default DeepSeek search with Tavily
through configuration only (the two lines above), the change applies without restart while running,
survives restart, removing the settings key restores the default — including the offline edit path —
and the mechanism never loops, never reloads the plugin tree when nothing changed, NEVER writes the
shared home patch, and never crashes or disables itself because of a malformed input file.

**Non-goals.** No harness changes; no fetch-provider work; no TUI settings page; no Tavily
Extract/Crawl.

## 3. Facts this design rests on

Anchors: harness = pinned deepseek-harness, 0.3.0-rc.2, commit `3c8592f5`; dsh-cc = this repo,
branch `worktree-search-providers` (HEAD `2b06d703` at review time). Facts 1-19 verified by REV 1-4
seats; facts 20-30 verified by the REV 5 round (each names its source).

1. **The seam**: `ctx.web` provider registry with execution-time selection (harness
   `packages/web/web/src/index.ts:92-102`, `:229-231`), `registerSearchProvider` (`:135-142`),
   `WebSearchProvider` contract (harness `packages/web/web/src/types.ts:126-148`).
2. **`WebRuntime.Config` marks `searchProvider`/`fetchProvider` `.volatile()`** (harness
   `packages/web/web/src/index.ts:108-111`); the loader commits snapshots through `updateVolatile`
   (harness `vendor/loader/src/config/entry.ts:198`, `vendor/cosmokit/src/volatile.ts:84-86`).
3. **The settings.json → volatile hop is dead in stock dsh-cc**: cc-permissions disables the harness
   `settings` row and inserts `@dsh-cc/settings/cascade`
   (`packages/bundle/cc-permissions/cordis.patch.yml:13-21`); the vendored provider registers under
   service key `'settings'` (`packages/settings/settings/src/provider.ts:70`) with no volatile write
   path; only `llm-pi-ai` and `agent-default-model` are bridged
   (`packages/ui/tui/src/bridge-ids.ts:9-12`); the `web` namespace is unlisted.
4. **The bridge pattern** (`packages/ui/tui/src/provider-bridge.ts`) contributes three guards this
   design keeps: serialization, entry liveness, deep-equal no-op.
5. **`configEditor` mounts under a profile context** (harness base patch `:105-107`; static inject
   `['loader', 'profileContext']`, harness `packages/boot/config-editor/src/index.ts:55`).
6. **`DSH_WEB_SEARCH_PROVIDER`**: constructor-captured (harness `packages/web/web/src/index.ts:122-124`);
   a set volatile wins (`:229-230`); `DSH_` is bootstrap-only — in any `.env` it aborts boot
   (harness `packages/boot/app-boot/src/index.ts:163`, `:196-198`). `TAVILY_API_KEY` may sit in
   `~/.dsh/.env` (harness `:261-275`).
7. **Both lanes compose `@dsh-cc/bundle-shell`** (TUI `packages/launcher/tui/bootstrap.mjs:11-15`;
   ACP `scripts/smoke-acp.test.mjs:18`, no `@dsh-cc/tui`); the preset keeps `web` host-plane
   (`packages/preset/cc/agent.shared.cordis.yml:361-367`).
8. **An untargeted `- insert:` block appends to the root entry list** (harness
   `vendor/include/src/patch.ts:140-149`); a same-id restatement of `web` replaces its whole config
   (`:167-168`).
9. **Tavily API**: `POST /search` body `{ query, max_results, include_answer,
   include_raw_content, include_published_date }` — the three `include_*` flags default **false**;
   `max_results` capped at 20; `published_date` is RFC-1123-style, not ISO-8601.
10. **Error family** (harness `packages/web/web-search-deepseek/src/provider.ts`):
    `WEB_PROVIDER_CREDENTIAL_MISSING` before HTTP (`:351-358`); `WEB_PROVIDER_ERROR` for HTTP;
    `WEB_ABORTED` with the caller's reason as `cause` (`:462-471`), classified by `signal.aborted`
    state (`:262-265`), never by error name.
11. **Timeout**: dsh-cc remounts `tool-web` with `searchTimeoutMs: 60000`
    (`packages/preset/cc/agent.shared.cordis.yml:370-374`); the provider sees only `signal`.
12. **Boot-time `edit` self-waits** (REV 2): `edit` awaits a root Include `entry.update`; nested HMR
    is rejected (harness `packages/boot/hmr/src/index.ts:269`). `appReady` is provided BEFORE the
    tree mounts (harness `packages/boot/cmdline/src/index.ts:84-88`); `commit()` runs after
    `boot()`'s `loader.await()` (harness `apps/cli/src/profile-boot.ts:347-356`, harness
    `packages/boot/app-boot/src/index.ts:1387`); `onReady` is a SYNC listener (`profile-boot.ts:48-60`).
13. **`edit`'s change-callback return REPLACES the whole entry config** (harness
    `packages/boot/config-editor/src/index.ts:231-253`); an override deep-equal to the inherited
    config deletes the override row's `config` (`:243-249`), and the volatile falls through to
    `searchProvider.get() ?? DSH_WEB_SEARCH_PROVIDER` (harness `packages/web/web/src/index.ts:229-230`).
14. **`edit` throws `overridden(id)` only for entries the home patch DECLARES itself, or for config
    overrides from layers AFTER home** (harness `packages/boot/config-editor/src/index.ts:225-231`).
15. **The cascade publishes the FIVE-LAYER MERGE** as its settings document; no scope/provider API
    exposes the raw user layer. The user file is `$DSH_HOME/settings.json`
    (`packages/settings/settings/src/cascade/spec.ts:76-81`;
    `resolveDshHome` honors `DSH_HOME`, harness `packages/util/home-paths/src/index.ts:135`).
16. **Neither `scope.watch` nor `settings/document-updated` observes masked edits**: `commit` skips
    deep-equal merged values; `bumpRevision` is keyed on the MERGED document's raw section
    (`packages/settings/settings/src/events.ts:63-102`). The event seam contains listener throws and
    async rejections EXCEPT synchronous `code === 'INVARIANT'` rethrows (`:83-97`), and it does NOT
    await listener promises (`:80-87`) — so a listener's own promise cannot starve startup.
17. **Schemastery**: object fields optional unless `.required()`; no `.optional()` method; correct
    shape is `z.object({ searchProvider: z.string() })` (harness
    `vendor/schemastery/src/index.ts:534`, `:160-175`).
18. **The cascade persists the user file by temp+rename** (`writeJsonAtomic`,
    `packages/settings/settings/src/cascade/persist.ts:181-186`), watches settings files with
    POLLING (`watchFile`) so that absence/deletion/recreation still notify
    (`cascade/watcher.ts:56-92`), and creates NO `$DSH_HOME/settings.json` at boot unless a native
    editor prepares one (`cascade/index.ts:170-182`).
19. **Volatile-only config changes commit WITHOUT a remount** (`equalExceptVolatile`, harness
    `vendor/loader/src/config/entry.ts:156-167`, harness `vendor/loader/src/config/diff.ts:43` —
    correct path; the constant lives in the `config/diff.ts` module). The deep-equal no-op guard is
    still a hard requirement (it removes the spurious per-boot reload and covers non-volatile and
    remount paths).
20. **A home-patch config override of the bundle-declared `web` row does NOT throw — the editor
    selects the HOME layer as its write target** (harness `packages/boot/config-editor/src/index.ts:117-128`,
    `:296-346`). An unwary bridge would overwrite the SHARED home patch. The selection condition is
    TRUTHINESS-based, verified by direct read of both sides (REV 7, parent):
    - the loader takes the insert branch only `if (insert)` and applies an override for a falsy
      `insert` (harness `vendor/include/src/patch.ts:140`, `:154-170`), recording
      `keys.set(id, {config: index})` — so `insert: null`, `insert: false`, `insert: ''` and
      `insert: undefined` ALL record a config override at that patch's index;
    - the loader's name check is `if (name && name !== target.name)` (`patch.ts:156`), so a FALSY
      `name` (`undefined`, `null`, `''`) passes the check and the override applies, and a NON-falsy
      name is compared against **`target.name` — the COMPOSED entry's live name, not a constant**
      (`target` is the entry the composed row list produces for that id; `Group.update` keys by id
      with the LAST declaration winning, harness `vendor/loader/src/config/group.ts:86-104`);
    - the editor's `matchesOverride` mirrors the name side with `!patch.name` (harness
      `packages/boot/config-editor/src/index.ts:363-366`), while its stricter
      `patch.insert === undefined` only affects `inherited()`/`overridesConfig`, not `target()`,
      which reads the patch INDEX (`:117-128`).
    ⇒ The bridge's ownership predicate must be
    `row.id === 'web' && !row.insert && (!row.name || row.name === LIVE_NAME) &&
    Object.hasOwn(row, 'config')`, with `LIVE_NAME = entry.options.name` — the live composed entry
    name read from `configEditor.entries()`, NEVER the string constant (REV 7 P0, codex-probe
    verified: a profile patch may re-declare `id: web` under another resolvable name, after which a
    home row `{id: web, name: <that name>, config: …}` is applied by the loader, `target()` selects
    home, and a constant-based guard passes it through to a shared-home write). Falsy semantics hold
    on BOTH fields; the constant `WEB_ENTRY_NAME` is documentation/telemetry only, never a
    comparison operand. Nested/group re-embeds fail `declaration.index >= prefix.length` and throw
    `overridden` (`index.ts:225-229`) rather than selecting home.
21. **The home patch is written in Include's YAML dialect, `!!js` allowed** (harness
    `vendor/include/src/index.ts:23-62`, `parseEntryYaml`; profile template
    `packages/boot/app-boot/src/index.ts:527-530`). A stock YAML parse throws on `!!js`. A present
    patch file that cannot be parsed must fail SAFE (inert), never fall through to an edit.
22. **`configuration()` does NOT expose override presence**: it returns `override:
    structuredClone(override?.config ?? {})` selected by `findLast` on the write-target layer, so
    "no override" and `config: {}` are the same `{}` (harness
    `packages/boot/config-editor/src/index.ts:81-110`). The composed live entry config
    (`entry.options.config`, the whole-object-replaced object) is the unambiguous effective source.
23. **A pre-check outside the editor's critical section is racy**: ownership can change between the
    bridge's read and the editor's lock+reload (`exclusive` at harness
    `packages/boot/config-editor/src/index.ts:258-263`). The change callback runs AFTER that
    synchronization, so a validating throw inside it aborts the write safely.
24. **`fs.watch` may invoke the callback with a NULL filename** (Node docs); a strict filename
    equality filter silently drops the only notification of a masked edit. A non-recursive watch of
    `$DSH_HOME` is the correct scope (the settings file is a direct child).
25. **`settings.register(ns, schema)` resolves the stored section immediately** (harness/cc
    `packages/settings/settings/src/provider.ts:191`); `section()` throws `TypeError` for a
    non-object section (`:485-490`) and schemastery throws for a wrong-typed field. A boot-time
    bad section therefore kills the registering fiber unless the call is contained — and
    `auditStartupEntries` only warns for a non-required plugin (harness
    `packages/boot/app-boot/src/index.ts:1310-1319`), leaving the process alive but the bridge (and
    its watcher) dead.
26. **`fs.watch` does not emit the current file**, and the cascade publishes during its own
    `Service.init` (`packages/settings/settings/src/cascade/index.ts:303-306`) which may run before
    OR after the bridge subscribes. The initial reconcile must therefore be an explicit trigger,
    not an assumed poke.
27. **`resolveBundleDir` prefers the installation anchor over a profile-local copy** (harness
    `packages/boot/app-boot/src/profile.ts:742-759`); V4 must install onto that anchor.
28. **`loadOptionalPatches` treats a missing patch file as "no layer"** and a present-but-broken
    file as fatal (harness `packages/boot/app-boot/src/index.ts:527-543`) — the semantics the
    ownership preflight mirrors, except that the bridge converts the fatal case to INERT rather
    than a boot failure.
29. **`ctx.get('appReady')` returns `undefined` when the service is absent** (harness
    `vendor/cordis/src/reflect.ts:280-288`); awaiting a never-resolved promise from a detached chain
    is inert, but awaiting it inside `apply` would deadlock.
30. **A `searchProvider` value of `null` is an invalid shape**, not a removal (fact 17's string
    schema); removal is key absence.
31. **The home patch path must come from the EDITOR's source, not from `resolveDshHome()` alone**
    (REV 7, folding critic P3-1): the editor writes `profileContext.home` +
    `PROFILE_PATCH_FILENAME` (harness `packages/boot/config-editor/src/index.ts:75`,
    `packages/boot/app-boot/src/profile.ts:419` — `resolveDshHome()` is only the default). A profile
    booted with an explicit `home` would otherwise make the preflight read a DIFFERENT file from
    the one the editor writes (a fail-open direction). The bridge derives the path as
    `ctx.get('profileContext')?.home ?? resolveDshHome()`, then joins `PROFILE_PATCH_FILENAME`.
32. **The ENOENT confirmation sleeps run INSIDE the serialized reconcile chain** (REV 7, folding
    critic P3-2): they block that chain (at most 1.25 s), never the fiber and never `apply`; a
    trigger arriving during the sleep queues behind it in commit order.
33. **Command-line overlays (`--patch`) apply AFTER the home patch** (REV 9, folding critic P1-1):
    `readProfilePatches` orders bundle layers → profile patch → home patch → overlays (harness
    `packages/boot/app-boot/src/profile-context.ts:75-84`). An overlay's untargeted `- insert:`
    re-declaring `web` REPLACES the composed entry and `keys.delete`s any recorded home config
    override (harness `vendor/include/src/patch.ts` mount path), so the home row stops being an
    override, and `replaceConfig`'s declaration check (computed against the overlay-INCLUSIVE index
    versus `loaded.prefix.length`) throws `overridden(id)` BEFORE `change()` and before any file
    write (harness `packages/boot/config-editor/src/index.ts:225-231`, `:384-386` — the message
    literally names "command-line overlay"). The bridge therefore needs NO overlay-specific
    modeling: the end state is the bounded-inert path of §4.2.
34. **`anchorInsertedPluginNames` rewrites ONLY insert-list names that look like paths** (REV 9,
    folding grok P2-3): `./`, `../` and absolute names inside `insert` lists become `file://` URLs
    (harness `packages/boot/app-boot/src/index.ts:566-574`); a BARE PACKAGE SPECIFIER is left
    byte-identical, and an override row's `name` is never rewritten. A fixture that uses a path
    spelling therefore compares `file://…` (live) against `./alt.mjs` (home row) and would NOT fail
    a constant-based predicate — the alternate-name fixtures must use a bare package specifier.
35. **Some truthiness spellings never reach the patcher, but NOT via a parse failure** (REV 10,
    correcting this fact's mechanism per grok REV 9): `parseEntryYaml` ACCEPTS `insert: false`,
    `insert: ''`, and `insert: 0` (YAML 1.2 core). They throw LATER, at
    `anchorInsertedPluginNames`'s `patch.insert?.forEach` inside `parsePatchList` (harness
    `packages/boot/app-boot/src/index.ts:574` — `?.` does not guard non-nullish falsy values).
    What makes the bridge inert on those rows is the PREDICATE's `!row.insert` (falsy ⇒ OWNED), not
    a parse failure — implement the predicate; do not rely on `parseEntryYaml` throwing. A non-array
    top-level document DOES parse and is classified OWNED explicitly by step 4. Either way the end
    state is inert with no home write.
36. **Lock cleanup can REPLACE the sentinel exception** (REV 10, folding codex's REV 9 P2):
    `withFileLock` runs the operation and awaits lock removal in a `finally` (harness
    `packages/util/atomic-write/src/index.ts:287-291`); if that `rm()` rejects, the cleanup error
    replaces the `HomeOwnedError` the guard threw, and a classifier keyed only on
    `instanceof HomeOwnedError` would fall into the ordinary-retry path instead of going
    immediately inert. Codex reproduced the replacement in a standalone JS probe. The design
    therefore uses a LATCH, not the exception identity alone (see §4.2).

## 4. Design

### 4.1 Package A: `@dsh-cc/web-search-tavily` (`packages/compat/web-search-tavily`)

Cordis plugin, no client surface. `src/index.ts` (`name = 'web-search-tavily'`,
`inject = ['web']`, `Config` schema, `apply` registers the provider and returns the disposer);
`src/provider.ts` (provider + pure mapping function).

**Options adapter.** Config fields are `Volatile`; the provider never touches the raw object.
`resolveOptions()` reads each field's `.get()` with defaults (`apiKeyEnv` → `TAVILY_API_KEY`,
`baseURL` → `https://api.tavily.com`); one fresh snapshot per `available()`/`search()` call.

Provider contract:

- `id: 'tavily'`, `title: 'Tavily'`, `description` (en + zh): per-search credit, any model route,
  needs `TAVILY_API_KEY`.
- `available()` — `!!(opts.apiKey || process.env[opts.apiKeyEnv])`; purely local.
- `ready()` — omitted (default ready).
- `search(request, signal)`:
  - `signal.aborted` checked FIRST → reject `WEB_ABORTED` with `signal.reason` as `cause`.
  - `POST {baseURL}/search`, `Authorization: Bearer <key>`, `Content-Type: application/json`,
    body `{ query, max_results: Math.min(request.maxResults ?? 10, 20), include_answer: true,
    include_raw_content: true, include_published_date: true }`.
  - No provider-side timeout; `signal` is the only cancellation channel.
  - Mapping: `results[]` (entries without `url` skipped) → `sources[] { url, title,
    snippet: (content ?? '') truncated to 300 UTF-16 code units without splitting a surrogate pair,
    no ellipsis, summary: raw_content ?? content ?? '', publishedAt: published_date parsed to
    ISO-8601, undefined when absent or unparseable }`; top-level `answer → content`;
    `truncated: false` (the seam enforces `maxResults`).
  - Errors: re-check `signal.aborted` after fetch and after body read → `WEB_ABORTED` (reason
    retained); 401/403 → `WEB_PROVIDER_CREDENTIAL_MISSING`; other non-2xx / transport / malformed
    JSON → `WEB_PROVIDER_ERROR` with the status in the message.

Config: `apiKey?: string`, `apiKeyEnv: string` (default `TAVILY_API_KEY`), `baseURL?: string`
(default `https://api.tavily.com`) — all `Volatile`.

### 4.2 Package B: `@dsh-cc/web-settings-bridge` (`packages/compat/web-settings-bridge`)

Host-plane cordis plugin. `name = 'web-settings-bridge'`, `inject = ['settings']`, constant
`WEB_ENTRY_ID = 'web'`, constant `WEB_ENTRY_NAME = '@deepseek-ai/dsh-web'`.

**Namespace registration is CONTAINED (fact 25).** `settings.register('web',
z.object({ searchProvider: z.string() }))` runs inside a try/catch: on throw (bad stored section,
wrong-typed field, duplicate registration) the bridge logs ONCE and CONTINUES — the mirror does not
depend on owning the registration, and the raw-file path must keep working. Without this the boot
section `{"web":null}` would kill the fiber and never arm the watcher.

**Source of truth**: the raw `$DSH_HOME/settings.json` (fact 15). Read + shape rules:
- File absent (ENOENT) → candidate UNSET, subject to the confirmation rule below.
- Present but unparseable, or root not a plain object → NO CHANGE (log once per class).
- `web` absent → UNSET (candidate). `web` not a plain object (null/array/scalar) → NO CHANGE.
- `web.searchProvider` absent → UNSET. Present but not a string (including `null`) → NO CHANGE
  (fact 30: `null` is not a removal path; removal is key absence).
- No other read error is ever a removal.

**ENOENT confirmation rule (facts 18, 24; folds the REV 5 contradiction).** A single failed read
cannot distinguish permanent deletion from a temp+rename hole. One rule: on ENOENT, retry after
250 ms, then 1 s (max 2 retries); if the file is STILL absent, the candidate is UNSET (converges
without any further external event); if it reappears, use its content. Every non-ENOENT read error
is NO CHANGE.

**Readiness boundary (facts 12, 29).** One promise, resolved from `ctx.get('appReady')?.onReady`;
when `appReady` is undefined it NEVER resolves and the bridge is inert by design (documented
degradation; both shipped lanes provide it). The chain that consumes it is started from `apply` but
`apply` NEVER awaits it (awaiting inside `apply` would deadlock). The initial reconcile is
trigger 1.

**Triggers** (fact 26 — the initial read must be explicit, `fs.watch` does not emit the current
file):
1. **Startup reconcile**: a detached chain begun in `apply`, first action `await ready`, then one
   reconcile. This is what makes V3a/V3d apply with no subsequent file change.
2. **Directory watch**: non-recursive `fs.watch($DSH_HOME)`; a callback with a NULL or absent
   filename schedules a reconcile (fact 24 — never filtered out); a named event schedules only for
   `settings.json`; 200 ms debounce. Watch errors start an INDEPENDENTLY SCHEDULED re-arm loop with
   exponential backoff (250 ms doubling to a 5 s cap — never a hot spin; a SUCCESSFUL attachment
   RESETS the backoff to 250 ms, so a later independent failure starts cheap again); **after every
   successful (re)attachment the bridge enqueues a fresh reconcile**, so an edit made while the watch was
   unarmed still converges with no further external event (a masked edit emits no poke, and
   re-attaching does not replay the current file).
3. **In-process poke**: `ctx.on('settings/document-updated', ...)` → the same debounced reconcile
   (its own promise chain cannot starve startup — fact 16; the bridge's never-reject catch is the
   containment, including the `INVARIANT` rethrow the event seam allows).

**Reconcile procedure** — serialized on ONE promise chain behind `ready`, NEVER rejects (every
error caught and logged once per class), and takes the following steps in order:

1. Read + shape-classify the source (above). Produce `desired: string | undefined` or NO-CHANGE.
2. `configEditor = ctx.get('configEditor')`; absent → log once, return.
3. Entry lookup via `configEditor.entries()`; find `options.id === WEB_ENTRY_ID`; absent → log
   once, return. `LIVE_NAME = entry.options.name` (fact 20 — the loader compares against the
   composed entry's name, so the guard must too).
4. **Home-patch ownership preflight (facts 20-22, 28, 31)** — the cheap path that avoids
   attempting a write the editor would route to the shared home patch:
   - Path from the EDITOR's own source (fact 31):
     `const home = ctx.get('profileContext')?.home; join(typeof home === 'string' ? home :
     resolveDshHome(), PROFILE_PATCH_FILENAME)` — the `typeof` guard (REV 9, critic P3) matters
     because the editor would throw on `join(undefined, …)`; the bridge must not manufacture that
     failure. Constant `PROFILE_PATCH_FILENAME = 'cordis.patch.yml'`. Missing file → not owned.
   - Parse with `parseEntryYaml` from `@deepseek-ai/cordis-plugin-include` (the Include dialect —
     `!!js` and aliases legal). A present file that fails to READ or PARSE → treat as OWNED
     (fail safe, fact 21).
   - Inspect the **TOP-LEVEL array only** (never `insert` lists — see the note below). A top-level
     row is OWNED when it satisfies the TRUTHINESS-faithful predicate (fact 20):
     `row.id === WEB_ENTRY_ID && !row.insert && (!row.name || row.name === LIVE_NAME) &&
     Object.hasOwn(row, 'config')`.
     Concretely: `name: ""`, `name: null`, `name: ~`, `name: false`, `name: 0`, `insert: null`,
     `insert: false`, `insert: ''`, `insert: 0` all count as FALSY. NOTE (fact 35): these spellings
     all PARSE successfully — `parseEntryYaml` accepts them — so the parse-failure rule NEVER fires
     for them. What classifies them OWNED is the predicate's `!row.insert` / `!row.name` alone; do
     not rely on a parse throw. (`insert: false`/`''`/`0` do break the LOADER later, at
     `anchorInsertedPluginNames`, but that is the harness booting, not this preflight.) `insert: []`
     is a TRUTHY array, so the
     loader takes the insert branch and records no config override — `!row.insert` is false,
     correctly NOT owned. For `name`: a falsy value counts; a non-falsy value equal to `LIVE_NAME`
     counts; any OTHER non-falsy value does NOT (the loader skips the row) — and that includes the
     QUOTED string spellings `name: "false"`, `name: "null"`, `name: "0"`, which are truthy and
     therefore mismatches (REV 9, folding critic P2).
   - A top-level value that parses but is not an ARRAY is a parse failure for this purpose ⇒ OWNED
     (fact 35).
   - **Why `insert` lists are not walked**: a child of an `insert` list is a DECLARATION, not a
     config override. A home `insert` re-declaring `id: web` makes the editor throw `overridden`
     BEFORE `change()` runs (harness `packages/boot/config-editor/src/index.ts:225-229`), which the
     never-reject catch converts to the bounded-inert path of §4.2 (inert within three identical
     rejections — never a home write, never a loop). An
     `insert` whose target row is missing or is not a group is skipped with a loader warning and
     records nothing, so classifying it as OWNED would disable a bridge the editor would happily
     have written. `insert` children are therefore OUT OF SCOPE for step 4.
   - OWNED → the bridge goes INERT for the remainder of the session: log once, perform no edit ever
     again, leave the home patch byte-identical. Listeners stay armed and reads continue; only the
     edit step is skipped. Removal of the home pin takes effect after a RESTART (documented).
5. **Effective-value read (fact 22 — the pinned API)**: `current = entry.options.config?.searchProvider`
   — the live composed entry config, which the loader already whole-object-replaced (fact 13). NOT
   `configuration().override` (it erases override presence as `{}`), and NEVER a per-key fallback
   into the inherited layer.
6. **No-op guard**: `isDeepStrictEqual(current, desired)` → return with NO `edit` call. This
   covers both-undefined, set-equal, unset-equal (no override at all), AND the
   inherited-set/override-omits case (a lower layer supplies `searchProvider`, the override omits
   it → `entry.options.config.searchProvider` is `undefined` → no edit; the forbidden per-key
   fallback would loop here).
7. **Set**: `edit(entry, current => { assertNotHomeOwned(); return { ...current, searchProvider:
   desired } })`. **Unset**: `edit(entry, current => { assertNotHomeOwned(); const {
   searchProvider: _, ...rest } = current; return rest })`.
   `assertNotHomeOwned()` re-runs the SAME truthiness-faithful ownership test (step 4's predicate)
   with `LIVE_NAME = entry.options.name` (facts 20+23) INSIDE the change callback: the callback
   runs after the editor's lock+reload (`change()` precedes `commit()`, which reaches
   `writeFileAtomic`), so a throw here aborts before any file write instead of rewriting the shared
   home patch. The thrown rejection is
   caught by the never-reject catch → the bridge goes inert, logged once. Both guards must use the
   identical predicate — a guard that repeats an inexact predicate leaves the home write open.

**Rejection classifier (REV 9 — the discriminator all three seats demanded).** One `edit()` promise
can reject three ways, and the bridge distinguishes them STRUCTURALLY — never by matching an error
message:
1. `assertNotHomeOwned()` **sets the bridge's own `homeOwned` latch FIRST, then throws** the
   package's `HomeOwnedError`. The CATCH tests the LATCH (`homeOwned === true`), not the exception
   identity — because lock cleanup can replace the thrown error (fact 36). Either signal alone
   would be sufficient in the normal case; only the latch survives a failing
   `withFileLock` cleanup. → **INERT immediately**, one log line (the sentinel is retained so the
   cause is legible in the log and in tests).
2. The step-4 preflight verdict OWNED → **INERT immediately**, one log line, without attempting any
   edit.
3. Every other rejection — the editor's home-file race ("Configuration changed during the edit"),
   a liveness failure, or an `overridden(id)` thrown for an insert-child re-declaration or a
   `--patch` overlay (facts 33, 34) — enters the **bounded-retry** path: log once per class, stay
   armed, and count consecutive rejections for the SAME `(desired, current)` pair. On the THIRD
   consecutive identical rejection the bridge escalates to **INERT**, emitting exactly ONE TOTAL
   log line for that class (the per-class line is emitted on the FIRST rejection; the escalation
   reuses it — no second line; REV 10, folding codex's P3 log-count oracle). The counter resets
   whenever a reconcile observes a different `(desired, current)` pair or an `edit` succeeds.
   Rationale: `overridden` cannot be told from a race by inspecting a plain `Error` without
   string-matching a harness-internal message (a coupling the design refuses), so the deterministic
   resolution is a bounded budget — a genuine race resolves on a later trigger, while a structural
   ownership conflict consumes exactly three attempts and then stops (fact 33's overlay case lands
   here). No path ever writes the home patch: cases 1-3 all end before or without a home write,
   because the editor itself throws before `writeFileAtomic` in every `overridden` case.

**Ownership semantics**: for this key the settings file is authoritative at the PROFILE layer (a
profile-layer patch value is overwritten, documented). A HOME-layer config override on `web` pins
the selection and disables the bridge; the bridge never writes the home patch. `fetchProvider` and
every other `web` key are never touched.

Precedence, documented: settings.json `web.searchProvider` > `DSH_WEB_SEARCH_PROVIDER` (launch
shell only) > route default.

### 4.3 Mount and dependency owner

A second `- insert:` block in `packages/bundle/cc-shell/cordis.patch.yml` (fact 8):

```yaml
- insert:
    - id: web-settings-bridge
      name: '@dsh-cc/web-settings-bridge'
    - id: web-search-tavily
      name: '@dsh-cc/web-search-tavily'
      config:
        apiKeyEnv: TAVILY_API_KEY
```

`packages/bundle/cc-shell/package.json` `dependencies` gains both packages. Package B runtime
imports: `@dsh-cc/settings` (dependency), `@deepseek-ai/cordis`, `@deepseek-ai/schemastery`,
`@deepseek-ai/cordis-plugin-include` (`parseEntryYaml`), `@deepseek-ai/dsh-home-paths` (peer,
already present).

### 4.4 User configuration

1. `~/.dsh/settings.json`: `{"web": {"searchProvider": "tavily"}}`.
2. `TAVILY_API_KEY` in the shell or `~/.dsh/.env`.
3. Alternative: `DSH_WEB_SEARCH_PROVIDER=tavily` in the launching shell — never `.env`, no live
   reload, loses to a set settings value.
4. Escape hatch: a HOME-layer patch config override on the `web` row pins the selection and disables
   the bridge for the session (restart to recover). A profile-layer `searchProvider` value is
   overwritten — do not use it for pinning.

### 4.5 Repo integration

`tsconfig.packages.json` references for both packages; manifests (`publishConfig.access: "public"`,
`repository.url` + `repository.directory`, Apache-2.0, no `link:` runtime deps;
`check-spec-deps.mjs` scans `tests/` only, so SRC imports must be real dependencies); Package A
runtime `@deepseek-ai/dsh-web` + `@deepseek-ai/cordis` + `@deepseek-ai/schemastery`; README trio + i18n
hash; parity matrix regeneration; presets untouched (the preset drift gate does not watch this
feature — stated).

## 5. Tests

`packages/compat/web-search-tavily/tests/provider.spec.ts`: mapping fixture (answer, raw_content,
RFC-1123 date); snippet truncation (300 units, surrogate boundary, null content → empty); ISO
normalization and unparseable → undefined; url-less entries skipped; request body (three flags,
clamp 20, default 10); error family (401/403, 500, malformed JSON, `WEB_ABORTED` in three shapes
with custom reason and `TimeoutReason`, reason retained); `available()` truth table; options adapter
one snapshot per call; composition against a real `WebRuntime`.

`packages/compat/web-settings-bridge/tests/`:
- **No-op guard**: zero `edit` calls for both-undefined, set-equal, unset-equal, AND
  inherited-set/override-omits (`entry.options.config` from a below layer supplying
  `searchProvider`, override omitting it) — the per-key-fallback regression.
- **Empty-override case**: an override row with `config: {}` (distinguishable only via
  `entry.options.config`, not `configuration()`) → no edit when desired is undefined, one edit when
  desired is a string.
- Remount convergence (appReady already ready → synchronous onReady) → no second edit.
- Set/unset round trip: spread / key-omission; siblings preserved; override row deleted when it
  deep-equals the inherited config.
- **Home ownership**: canonical row (`id`, matching name, `config`) → zero edits, home bytes
  unchanged (real `ConfigEditor` composition). FALSY spellings must behave identically and are
  explicit fixtures (fact 20 — the REV 6 P0): `name: ""`, `name: null`, `name: false`, `name: 0`,
  `insert: null`, `insert: false`, `insert: ''`, `insert: 0`, each with
  `config: {searchProvider: …}` → OWNED, zero edits, home bytes unchanged. `name: false` / `name: 0`
  parse as a falsy BOOLEAN and NUMBER, and `insert: ''`/`insert: 0` as a falsy STRING and NUMBER —
  real falsy values, not strings that merely look falsy — and the loader applies `name` while the
  predicate must catch `insert`. An allowlist (`insert == null || insert === false`, or `name` limited
  to `""`/`null`) would pass a NARROWER fixture set and still write the shared home patch, so the
  fixture set covers every falsy spelling the predicate enumerates (REV 10-11, grok P3 + critic P2). NOT owned AND still mirrors (a working bridge must survive): `id` + a non-falsy
  mismatched `name`; `insert: []`; a skipped `insert` whose target row is missing or is not a
  group (the loader warns and records nothing). NOT owned and BOUNDED-INERT by the `overridden`
  path (a different end state, tested separately): a top-level `insert:` list child declaring
  `id: web` (step 4 does not classify it; `edit` throws `overridden` before `change()`; the
  §4.2 classifier makes it inert within three identical rejections).
- **Alternate-name re-declaration (REV 7 P0; fixture spelling corrected REV 9, grok P2-3)**: a
  below-home profile row re-declares `id: web` under an ALTERNATE **bare package specifier** (a path
  spelling is rewritten to a `file://` URL by `anchorInsertedPluginNames` on the insert side only,
  fact 34, which would make the fixture pass a constant test), and the home patch overrides `web`
  with that same specifier + `config` → OWNED (zero edits, home bytes unchanged). A constant-based
  name test FAILS this fixture; `LIVE_NAME` passes it.
- **Classifier fixtures (REV 9, latch added REV 10)**: (i) the in-callback guard sets the latch and
  throws → inert, one further trigger performs zero edits; and (i-b) the same case with the
  `withFileLock` cleanup ALSO rejecting (the thrown error is replaced) → STILL inert, proving the
  latch and not the exception identity carries the verdict (fact 36); (ii) an ordinary rejection (stubbed race) followed by a
  successful trigger → still ARMED and converges on that trigger, counter reset; (iii) three
  consecutive identical rejections → INERT on the third, zero edits on the fourth trigger, one log;
  (iv) an insert-child re-declaration and a `--patch` overlay re-declaration of `web` → bounded-inert
  within three attempts, home bytes unchanged.
- **Quoted-name spellings**: `name: "false"`, `name: "null"`, `name: "0"` (quoted ⇒ truthy strings)
  are NOT owned and the bridge still mirrors.
- **Lower-layer config fixture (REV 6, distinguishing the pinned API)**: a below layer whose `web`
  config itself carries `searchProvider: brave`, with NO write-target override → the live
  `entry.options.config.searchProvider` is `'brave'` (an implementation reading
  `configuration().override.searchProvider` would see `undefined`); an absent settings key must
  clear it with one edit. Pairs with the `config: {}` and override-omits fixtures.
- **TOCTOU**: inject the home override while `edit` waits for the editor's lock → the change
  callback's throw aborts, home bytes unchanged.
- **YAML dialect**: a home patch containing `!!js` parses (with `parseEntryYaml`); an unparseable
  present file → INERT (zero edits), not "pass".
- **Shape/ENOENT**: `{"web":null}`, `[]`, `{"web":{"searchProvider":123}}`, `{"web":{"searchProvider":null}}`,
  malformed JSON → NO CHANGE from a previously mirrored value, logged once; missing file with
  confirmation retries → unset; transient vanish + recreation within the retry window → uses the
  recreated content; permanent deletion → unset without another external event.
- **Registration containment**: a stored section that makes `settings.register` throw → bridge
  continues, watcher armed, mirror still works.
- **Triggers**: startup reconcile runs before any file event; filename-less watch event schedules a
  reconcile; watch error re-arms with backoff (assert no spin) AND a reconcile is enqueued after
  the successful re-attachment — including the case where the raw file changed DURING the unarmed
  interval (assert convergence with no further external write); event-before-ready queues and does
  not edit before ready; `appReady` absent → no edit, no crash.
- **Masked-edit leg**: the masking value lives in a HIGHER-PRECEDENCE SETTINGS CASCADE SOURCE
  (project/local/flag/policy — NOT a Cordis patch, which does not participate in the cascade merge
  and would leave the poke firing: REV 6 codex finding), so the merged section is unchanged while
  the raw user file changes → assert ZERO `settings/document-updated` emissions AND that the mirror
  still converges (proves the file watcher, not the poke, is load-bearing).
- Serialization: concurrent triggers → one chain, trigger order.

Composition spec: the cc-shell patch contains both insert rows.

## 6. Alternatives considered

Env-only selection (secondary only); user-layer local JS plugin (not npm-managed); upstream harness
contribution (the gap is dsh-cc's cascade swap); extending the TUI bridge (ACP uncovered); verbatim
TUI-bridge semantics (conflict guard self-shadows, merge-only callback cannot unset); scope.watch or
settings events as the trigger (masked edits invisible); file-path `fs.watch` (inode death +
missing-file ENOENT); `configuration().override` as the effective value (erases override presence).

## 7. Risks and mitigations

- **The bridge is novel**: mitigated by the §5 regression suite (loop, home bytes, TOCTOU, YAML
  dialect, shapes, ENOENT confirmation, triggers, masked-edit) and V3's live legs.
- **Platform watch variance**: directory watch + null-filename handling + backoff + the poke + the
  startup reconcile form the fallback chain.
- **Tavily drift**: defensive mapping, pinned fixtures, V3b echo server.

## 8. Verification gates

- V1: both package test suites green.
- V2: `pnpm build`, `pnpm typecheck`, `check-publish-manifests.mjs`, `check-spec-deps.mjs`,
  `check:readme`, `check:parity`, full `pnpm test`, presubmit CI.
- V3 (live, pre-merge; real `tui` profile under a scratch `DSH_HOME`; `DSH_WEB_SEARCH_PROVIDER`
  unset; the `web-search-tavily` row's `baseURL` pointed at a local echo server via the scratch
  profile's own patch):
  - a. `{"web":{"searchProvider":"nope"}}` → boot → `web_search` fails
    `WEB_PROVIDER_CONFIGURED_MISSING`.
  - b. `"tavily"` + `TAVILY_API_KEY=dummy` → result contains the fixture sources; the received body
    carries the three flags and `max_results ≤ 20`.
  - c. Hot reload: `nope → tavily` (bounded waitFor); then key removed → the profile patch's `web`
    config carries NO `searchProvider` (file-level oracle; no in-process error-code claim).
  - d. Offline edit after a prior mirrored write (process stopped) → the new value serves.
  - e. Offline removal (process stopped) with `TAVILY_API_KEY` cleared → the search does not hit the
    echo server and the patch carries no `searchProvider`.
  - f. **Reload oracle (named)**: instrument the `web` row's loader fiber uid at boot and after the
    bridge's initial reconcile; assert it is UNCHANGED and that `configEditor.edit` was called 0
    times when no `web` section exists (a silent reload changes the uid; an unrelated HMR tick does
    not affect this row's uid).
  - g. Creation after boot: with `settings.json` ABSENT at boot, create it after boot → the next
    search serves tavily.
  - h. Masked live edit: put the masking `web.searchProvider` in a higher-precedence SETTINGS
    CASCADE SOURCE (e.g. the project settings file — a Cordis patch does NOT mask the cascade, REV 6
    codex finding), instrument `settings/document-updated` (assert zero emissions for the masked
    change), then edit the raw user file → the selected provider changes (watcher-driven, not
    poke-driven).
  - i. **Alternate-name home pin (REV 7 P0 live leg)**: re-declare `id: web` below home under an
    alternate BARE PACKAGE SPECIFIER (not a path — fact 34) and add a home override for `web` under
    that same specifier → boot → the bridge performs ZERO edits and
    `$DSH_HOME/cordis.patch.yml` bytes are unchanged (the constant-based predicate would rewrite the
    shared home patch here).
  - j. Both lanes: repeat a+b on ACP.
- V4 (clean install): `pnpm pack` both packages + `@dsh-cc/bundle-shell`; install the tarballs onto
  the INSTALLATION ANCHOR the scratch `dsh` resolves (fact 27) with registry deps from npm; boot TUI
  and ACP; `listProviders` contains `tavily`; repeat V3a in the packed install.

## 9. Implementation order

1. Package A + unit tests.
2. Package B + the §5 regression suite.
3. cc-shell mount rows + dependency edges + tsconfig references + composition test.
4. README trio + parity matrix.
5. V2 gates.
6. V3/V4 live gates.
7. `ship-pr`: PR `feat(web): add configurable Tavily search provider with settings bridge`.
