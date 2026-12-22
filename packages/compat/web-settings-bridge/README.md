# @dsh-cc/web-settings-bridge

English | [中文](README.zh.md)

Makes `~/.dsh/settings.json`'s `web.searchProvider` reach the `web` entry's config, so a search
provider can be selected by editing a settings file — no plugin row, no code. It also registers the
web client's welcome-notice acknowledgement namespace on the settings cascade, so the browser
welcome step can persist its acknowledgement instead of reporting
"The acknowledgement could not be saved. Please try again.". And it registers the
`agent-preset-registry` namespace and mirrors `agent-preset-registry.selectedDefault` into the
registry entry's config, so switching the default agent preset in the web UI persists and takes
effect instead of throwing `settings namespace "agent-preset-registry" is not registered`.

## Why this exists

Every cc lane replaces the harness settings service with `@dsh-cc/settings/cascade`. The harness
path from a settings key to the web runtime's volatile therefore does not exist here: the key could
be written and nothing would read it. The cascade also publishes only the five-layer MERGE, and
neither its document events nor `scope.watch` observe an edit masked by a higher-precedence source,
so the merged document cannot distinguish a user edit from no edit at all. This bridge reads the raw
user file instead.

The same swap strands the browser settings surfaces that read and write through the settings
service: the harness derives those namespaces from plugin Configs automatically, the cascade
requires an explicit registration per namespace. The welcome notice is the one that surfaces
visibly — its acknowledgement lives in the `ui-settings-general` namespace — so this bridge
registers that namespace with a plain `z.object({ welcomeNoticeVersion: z.string() })` schema.
Plain `z.string()`, deliberately not the harness variant's `z.string().volatile()`: the cascade
never unwraps a Volatile cell on its serve path, so a volatile field would serve a cell object
where the client string-compares the acknowledgement version, and the notice could never be
dismissed. The registration tolerates the cc-lane mount-order race (the provider's async init
settles during the preset mount sweep, so registration defers to its arrival) and a duplicate
registration, and a stored section the schema rejects degrades to a log line instead of an escaped
throw in the deferred callback.

The same gap strands the browser's default-preset switch: the harness `ui-agent-preset` client
writes `agent-preset-registry.selectedDefault` through the settings service, and the cascade
throws on the unregistered namespace. The bridge registers that namespace with a plain
`z.object({ selectedDefault: z.string() })` — deliberately narrower than the registry entry's own
Config (its non-volatile `default` stays unwritable from the browser) — and mirrors the value into
the registry entry's config, which is exactly the mechanism the upstream settings service itself
uses for that write (a `configEditor.edit` profile override feeding the volatile field).

## What it does

Each mirror is data-described — `{ ns, sourceKey, entryId, configKey }` — and two ship: the
`web.searchProvider` mirror and the `agent-preset-registry.selectedDefault` mirror. On every
trigger each mirror reads `$DSH_HOME/settings.json`, extracts its key, and writes that value into
its live entry through `configEditor.edit` — only when the entry's config does not already carry
it. Removing the key removes it from the entry (unselecting the provider, or falling the default
preset back to the composition default). One shared directory watcher (a `SettingsWatcher` in
`src/watcher.ts`) fans every trigger out to both mirrors; there is no per-mirror watcher.

Triggers:

1. **Startup**, after `appReady` commits. `fs.watch` does not emit the current file, and the
   cascade may publish before or after this plugin subscribes, so the first pass must be explicit.
2. **The home directory**, watched non-recursively with a filename filter for `settings.json`. The
   directory rather than the file, because the cascade persists by writing a temporary file and
   renaming it into place (a file watch would follow a dead inode) and because a fresh install has
   no file at all (a file watch would fail with ENOENT and never see the creation). A callback with
   no filename is accepted rather than dropped: Node may omit it, and dropping it would lose the
   only notification of a masked edit.
3. **`settings/document-updated`**, as a hint. It fires for a committed document, so it is never
   the load-bearing path for a masked edit.

Events are debounced, and all passes run on one serialized chain behind the readiness gate.

## Three guarantees

**It never writes the shared home patch.** A HOME-layer `cordis.patch.yml` config override on the
`web` row does not make `configEditor.edit` throw — the editor selects the HOME layer as its write
target, and rewriting the file would change the config for every profile. This bridge detects that
ownership before editing, and re-checks inside the change callback, which runs after the editor took
its locks and reloaded the layers. A patch file that cannot be read or parsed counts as owned:
failing safe here means never attempting the write.

The row predicate mirrors the loader's own truthiness rules — it is written as
`row.id === 'web' && !row.insert && (!row.name || row.name === <live entry name>) && Object.hasOwn(row, 'config')`,
because the loader takes its insert branch only `if (insert)` and applies a config override only when
`!name || name === target.name`. An `undefined` check instead of a truthiness check misses
`name: ""`/`null` and `insert: null`/`false` and rewrites the shared file; comparing against the
shipped plugin name instead of the live entry name misses a `web` row a profile patch re-declared
under another specifier. `insert` lists are not walked: a child there re-declares the entry, so the
editor throws `overridden` before writing anything.

**It never loops.** A value that already matches the live config makes no write, so the reconcile
that follows a write converges instead of repeating. The live composed entry config is the effective
value, never the editor's `configuration()` view: that view reports `override?.config ?? {}`, which
erases the difference between no override and an explicitly empty one and invites a per-key fallback
into the inherited layer — exactly the comparison that would loop.

**It never crashes the session.** The reconcile chain never rejects. A file that is present but
unusable (bad JSON, a non-object root, a non-object `web` section, a non-string value including
`null`) leaves the previous selection alone: absence is the unset path, and a broken file must not
erase a working configuration. Only ENOENT is retried — briefly, to separate a permanent deletion
from the temp+rename write hole — and a confirmed deletion converges to unset.

## When it stops trying

A rejected write is classified structurally, never by matching an error message:

- The in-callback guard sets an ownership latch and **then** throws. The catch tests the latch, not
  the exception: the editor awaits its file locks' cleanup in a `finally`, so a failing unlink
  replaces whatever the callback threw, and only the latch survives that.
- A home-patch ownership verdict — from the preflight or from the guard — stops editing for the
  session and says so. Remove the home override and restart to resume.
- Anything else (the editor's own "configuration changed during the edit" race, a lock timeout, the
  `overridden` rejection a re-declared row produces) stays armed and retries, counting consecutive
  rejections of the same unanswered change. The bridge retries on its own timer, not only on the next
  event: one settings edit is the last event of that edit, so a write that lost a race would otherwise
  wait for a trigger that never comes — and the warning that reported it is invisible in the TUI. On
  the third rejection it stops, leaving one log line per distinct failure. A real race converges on
  the retry; a structural conflict spends three attempts and then goes quiet.

## Configuration

`~/.dsh/settings.json`:

```json
{ "web": { "searchProvider": "tavily" } }
```

Precedence for the key: the settings file (mirrored into the live config) beats
`DSH_WEB_SEARCH_PROVIDER`, which is a launch-shell override, beats the route default. A
profile-layer patch value for `searchProvider` is overwritten by the mirror — use a HOME-layer
override to pin a selection instead.

## API

`apply`, `name`, `inject`, `WebSettingsBridge`, `WebSettingsSchema`, `HomeOwnedError`,
`WELCOME_NOTICE_NAMESPACE`, `WelcomeNoticeSchema`, `AGENT_PRESET_SETTINGS_NAMESPACE`,
`AgentPresetSettingsSchema`, `MirrorSpec`, `SettingsWatcher`, and the
helpers `readSource`, `classify`, `ownsWebConfig`, `homeOwnsWebConfig`, `homeOwnsWebConfigSync`,
`homePatchPath`.
