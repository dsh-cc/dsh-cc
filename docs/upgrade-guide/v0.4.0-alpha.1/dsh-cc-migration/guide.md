# Migrating dsh-cc to DeepSeek Harness 0.4.0-alpha.1

**Read this before you upgrade any dsh-cc profile.** This release raises the minimum DeepSeek Harness version to `0.4.0-alpha.1` and moves the storage it reads and writes. The new harness rewrites two stores to version 3 on first use and may append a new event type to session logs; a harness pin that predates the rewrite refuses those stores and logs afterwards. Back up first (step 1), then edit your overrides (step 2), then install (step 3).

The guide is versioned with the harness line it targets (`v0.4.0-alpha.1`) and applies to the lockstep dsh-cc alpha release `0.9.8-alpha.2`.

---

## Before anything: what this release does NOT do

These are stated up front because they decide whether you can upgrade today.

- **No task-migration service.** This release ships no schedule or session task migration: no task inventory, no hold/release, no receipt reconciliation, no preset rebinding, and no workspace/environment transfer. If you have **active scheduled tasks or preset-less sessions**, keep them on the original host and profile until a separate design covers that ground.
- **No `ptc` preset beside CC host overlays.** A stock Web `ptc` preset may not share a profile with CC host overlays. Keep them in separate profiles. The shipped CC Web composition disables `preset-ptc`; do not try to re-enable it inside a CC Web profile.
- **Pre-existing v4 SQLite histories stay unreadable.** A SQLite session history that already contains required `tool/code-dispatch*` rows is refused by both the old and the new pin. The new writer only prevents new histories from being written that way; it cannot repair an existing one. Keep the backup of such a history and do not delete it.
- **No in-place migration for heavily customized presets.** A stock preset that a user has saved as a literal plugin list, a saved `id: delegation` patch, or a host `toolOrder` naming a removed tool must be edited by hand (step 2). There is no automated rewrite.

---

## 1. Back up before any upgrade step

Stop every process that uses the affected stores first — the dsh web server, any TUI or ACP session, and any launcher run. Writers must be stopped through the whole capture.

The reachable state is larger than a single directory. Copy all of it, and record anything that was absent as absent (a missing `.dsh-cc-bootstrap.json`, a missing project `.env`):

| What | Where |
| --- | --- |
| The whole dsh home | `$DSH_HOME` (default `~/.dsh`): every `profiles/<p>` in full, `cordis.patch.yml`, `package.json`, the profile lockfile, `pnpm-workspace.yaml`, `.npmrc`, any patches, `.dsh-cc-bootstrap.json` and build stamps — including their absence |
| Session logs and stores | your session root (JSONL or SQLite), the SQLite cold archives (`sessions.sqlite.cold*`) written by Web's cold archiving, and the `.segments/` routing records beside them |
| Storage domains | `$DSH_HOME/storages/workspace.json` and `schedule.json` are **defaults only** — if you configured a JSON root, a SQLite path, or per-domain routes, back those up too |
| External includes | every Include file your profile patch points at, if it lives outside `$DSH_HOME` |
| The installed closure | the prior runtime (`@deepseek-ai/dsh@<old-version>`), the profile's installed bundles and lockfile, and the **resolved launcher package itself** — the `@dsh-cc/cli` install that `dsh-cc` resolves to, plus its executable link or shim at the original path |
| The launch inputs | the command you launch with, its cwd, its environment (including `DSH_CC_SESSION_STORE` from the inherited env), any `--patch` overlay path, and the project `.env` in the effective launch directory (path + contents, or its absence) |

A copy of `$DSH_HOME` alone is not enough: the launcher reads its own manifest next to the bin and imports adjacent modules, so a rollback that restores only `$DSH_HOME` leaves the new launcher in place.

```sh
# Example: whole-home backup with timestamps. Adapt DSH_HOME and the paths.
STAMP=$(date +%Y%m%d-%H%M%S)
cp -a "$DSH_HOME" "$DSH_HOME.backup-$STAMP"
# and separately: your session root, any external include, any overlay, the
# launcher package directory + its shim, and the project .env.
```

### Restore (rollback)

Rollback is a **full replacement at the original paths**, including restoring recorded absences. Write the backup of every item above back over the location it came from — the stores must land where the old runtime expects them, because the prior pin records the SQLite database's absolute path and compares it on open. Restart the old runtime from the restored installation (same path, same shim) and confirm it opens your sessions and reads your restored workspace and schedule.

Why the backup is not optional: the standard Web lane rewrites `workspace` and `schedule` storage to version 3 and may append `environment/change` to workspace session logs on the first turn. A TUI or ACP session that mounts the upstream schedule service stamps the shared store v3 on its first task write, so **a TUI/ACP-only user upgrading the shared `schedule` store must back up too**. The earlier harness refuses rewritten stores and affected logs.

---

## 2. Edit your overrides before the first launch

These values are rejected at harness `0.4.0-alpha.1`. The shipped CC rows and presets are already cleaned by the upgrade itself; what remains is **your own** overrides. Check all of these: `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, `$DSH_HOME/cordis.patch.yml` (home patch), every `--patch` overlay, and any user-owned bundle patch or Include file. A fresh profile still reads the home patch and overlays.

### (i) Delete `compactionRetries` at both levels

Delete the key from the row `config` and from every entry of `config.modelPolicies` in every enabled **upstream** compaction declaration (`@deepseek-ai/dsh-compaction-basic`): host rows, customized Cordis/PTC presets as well as Standard, and saved Chat/Minimal presets. The new pin rejects this key at construction, which fails the plugin load.

- **Required** for stock compaction rows.
- **Optional** for the CC-vendored engine (`@dsh-cc/compaction-basic`): it normalizes the key away on first boot and warns with the key path; you may leave those rows alone.

When the normalization warning fires it names the **key path and the row/profile**, plus a filename only when the Loader can attribute the source. If no filename is shown, find the row by searching your `cordis.patch.yml` files and overlays for the id printed in the warning.

### (ii) Remove retired workflow/Ralph modules

Delete from every host and preset list, recursively, any declaration of these modules and their subpaths:

`@dsh-cc/tool-workflow`, `@dsh-cc/workflow-journal`, `@deepseek-ai/dsh-tool-workflow`, `@deepseek-ai/dsh-tool-ralph`, `@deepseek-ai/dsh-workflow-ptc`, `@deepseek-ai/dsh-workflow`, `@deepseek-ai/dsh-client-ui-workflow-run`.

Also remove ID-only overrides that target those retired rows, obsolete workflow isolation or injection entries, and any explicit Ralph-bundle dependency in your preset plugin lists. The preset registry refuses a saved preset whose plugin list still names a removed row — the **whole preset** becomes broken, not just that row.

### (iii) Prune `workflow` and `ralph` from `system-prompt.config.toolOrder`

A persisted host `system-prompt.config.toolOrder` naming `workflow` or `ralph` throws at prompt assembly. Remove those names (and any other name that is no longer registered) from the order, and keep `<unlisted-tools>` where it is.

### (iv) Rewrite a saved `id: delegation` group

The old `delegation` group is gone: the five surviving children are now flat rows. If you have a saved override that targets the group by id, replace it with the new shape. The five rows are `tool-subagent-control`, `tool-subagent`, `tool-subagent-fork`, `tool-subagent-codex`, `tool-subagent-claude-code`.

The new shipped shape puts the four non-control rows under `disabled: true` and leaves `tool-subagent-control` enabled with `config: { interrupt: true }`:

```yaml
- id: tool-subagent-control
  name: '@deepseek-ai/dsh-tool-subagent-control'
  config:
    interrupt: true

- id: tool-subagent
  name: '@deepseek-ai/dsh-tool-subagent'
  disabled: true
  config: { provider: spawn, toolName: subagent, modelSelection: true, modelDiscovery: true }

- id: tool-subagent-fork
  name: '@deepseek-ai/dsh-tool-subagent'
  disabled: true
  config: { provider: fork, toolName: subagent_fork }

- id: tool-subagent-codex
  name: '@deepseek-ai/dsh-tool-subagent'
  disabled: true
  config: { provider: codex, toolName: subagent_codex, maxDepth: provider-managed }

- id: tool-subagent-claude-code
  name: '@deepseek-ai/dsh-tool-subagent'
  disabled: true
  config: { provider: claude-code, toolName: subagent_claude_code, maxDepth: provider-managed }
```

**Whole-preset blast radius.** The preset is mounted through a chain: `preset-cc -> cc-composition (agent.cordis.yml, or agent.web.cordis.yml on Web) -> cc-shared -> agent.shared.cordis.yml` (VWA: `preset-vwa -> vwa-composition -> agent.vwa.cordis.yml -> vwa-shared -> agent.shared.cordis.yml`). Include replaces `config` wholesale, so a profile patch that overrides the preset must restate the preset's whole config (id, name, the per-lane description, order, plugins) -> the lane's composition include -> the lane's inner shared patch (restating `config.path` and the full `patches:` list). A wholesale `preset-cc.config` replacement **freezes** the preset: later upstream preset changes will not reach you until you re-copy the file.

`Include` applies its `config.patches` only to its OWN tree: a flat disable placed in the OUTER include's `config.patches` is silently skipped and leaves the control row enabled.

**Five rows.** A whole-group `disabled: true` on the old group propagated to all five children. The converted edit disables all five and deletes any pre-existing per-row enable (an enable in a later layer, or later in the same list, would override the disable).

**Home-patch hazard.** Web and TUI/ACP share the `preset-cc` id, and the home patch applies AFTER the profile patch. A home-wide TUI envelope would replace Web's Include and strip its Web-specific policies, and the shell `system-prompt` row would reinstate an order Web excludes. Put replacement rows in **profile-bound** patches or overlays. If you already hold a home-owned override, move it into each affected profile and preserve that profile's effective config.

**Host order (TUI/ACP lanes only).** A separate host `system-prompt` row carries the pruned `config.toolOrder` (the four control names `interrupt_agent`, `list_agents`, `send_message`, `wait_agent` removed; the other fields and `<unlisted-tools>` preserved). `tool-subagent-control` is the row that registers those four. The recipe is **never** applied to a Web profile: Web's effective host config is preserved as-is. If your profile lets a user choose between CC and VWA (or a sibling CC preset), pick ONE supported outcome:

- **(a) Separate profile-bound host configs per preset** — the sibling keeps its original order. This is the supported outcome; do not share one pruned order across both presets.
- **(b) A shared order** — then toolOrder is host-wide and validated against the active scope: the four control names move to `<unlisted-tools>` in the sibling too. If you choose this, state the effect on the sibling.

**Retained group for a live `insert:`** (only if you keep the group form with a live `insert:`): add a ROOT `insert:` (no target id) inside the inner Include's `config.patches`, carrying a `cordis:group` that preserves the winning raw `disabled` expression (not a frozen boolean), the effective `disabled` and `intercept`, and the surviving `isolate` keys **with their values** (a string-valued realm is a live binding — never rebuild it from published services, never replace a label with `true`). Drop only the retired workflow keys. Give every root-insert child a **distinct id** from the flat shipped row (which stays disabled under its shipped id) and update any override that referenced the old child to the new id.

### The schedule name-guard

If you have a saved override with `id: schedule`, its `name` guard must change from `@dsh-cc/bundle-shell/schedule-mount` to `@deepseek-ai/dsh-schedule`. The Include compositor checks the exact module name; an old guard is **silently skipped**, so the override appears not to apply.

### Manual title-route move (session titles)

The cheap-lane title provider now reads its route from the stock `auxiliary-model-session-title` slot instead of its own `provider`/`model` config. Move your existing explicit pair to that slot row:

```yaml
- id: auxiliary-model-session-title
  config:
    model: <your-model>
```

or set it in a profile patch. The legacy pair is still read (legacy pair > haiku alias > logged route) until you move it.

### A note on the compaction retention default

`retainTail` stays upstream's default (`false`, quoted `<recent-messages>` checkpoint). If your own config or tests assumed a tail pin, set `retainTail: true` explicitly.

### The Web literal-list recipe for saved `cordis` and `ptc` preset lists

If you hold a saved preset whose plugin list is a literal list (a customized `cordis` or `ptc` preset), the same edits apply: remove the retired rows from the literal list and re-validate the order.

---

## 3. Install the exact versions

The harness pin for this line is `@deepseek-ai/dsh@0.4.0-alpha.1`. A bare `dsh plugin add` can select stable `latest`, so pin the bundle version explicitly.

> Note: a generic stable install (`npm install -g @deepseek-ai/dsh @dsh-cc/cli && dsh-cc`) installs the latest stable channel. For this migration line, use the exact versions below.

### TUI / ACP (launcher)

```sh
npm install -g @deepseek-ai/dsh@0.4.0-alpha.1
npm install -g @dsh-cc/cli@0.9.8-alpha.2
dsh-cc
```

`dsh-cc acp` boots the `cc-acp` profile from the ACP floor bundles; the same harness pin applies.

### Web (direct bundle install, no launcher)

```sh
dsh plugin --profile web add --save-exact @dsh-cc/bundle-web@0.9.8-alpha.2
dsh web
```

To verify the loaded bundle version, read `package.json` in the package directory the profile resolved:

```sh
node -e "const p=require('@deepseek-ai/dsh-app-boot').loadProfile('web'); console.log(p.layers.map(l=>l.packageDir))"
```

The `packageDir` of the `@dsh-cc/bundle-web` layer holds its `package.json`; check its `version` equals `0.9.8-alpha.2` and that `skippedBundles` is absent for CC.

### TUI direct bundle install (without the launcher)

```sh
dsh plugin --profile tui add \
  @dsh-cc/bundle-permissions@0.9.8-alpha.2 \
  @dsh-cc/bundle-shell@0.9.8-alpha.2 \
  @dsh-cc/bundle-tui@0.9.8-alpha.2
dsh --profile tui
```

### Migrating an existing web profile

Existing web profiles built on the two-package command (`@dsh-cc/bundle-permissions` + `@dsh-cc/bundle-shell`) should quit `dsh web`, remove both, then add the aggregate at the exact version:

```sh
dsh plugin --profile web remove @dsh-cc/bundle-permissions @dsh-cc/bundle-shell
dsh plugin --profile web add --save-exact @dsh-cc/bundle-web@0.9.8-alpha.2
dsh web
```

---

## 4. Per-lane notes and the PTC session-compat steps

- **Web**: on first turn the standard Web lane may rewrite `workspace`/`schedule` to version 3 and append `environment/change` to workspace session logs. Restoring the pre-upgrade backup is the only rollback.
- **TUI / ACP**: the shell mounts the upstream schedule service on the shared `$DSH_HOME` default root; a first task write stamps the store v3. Without a backup the old runtime cannot read it back.
- **PTC sessions**: to keep a pre-upgrade CC Web session readable, change `selectedDefault` on CC Web, keep any saved PTC overrides in the STOCK profile (not the CC profile), and verify readability with the stock runtime on the ORIGINAL backend and root after stopping the CC writer. A pre-upgrade CC Web session can carry a required `permission/mode` event that stock Web refuses; if it does, the history is preserved as-is and you can still read it with the harness that wrote it.

---

## 5. If something does not come up

- Restore the full backup at the original paths (step 1) and restart the old runtime from the restored installation.
- If a preset is reported broken, check its saved plugin list for a retired workflow row (step 2 ii).
- If the engine refuses to construct for a compaction row, delete `compactionRetries` at both levels (step 2 i).
- If prompt assembly throws naming `toolOrder`, remove the `workflow`/`ralph` names (step 2 iii).

For the exact upstream input-validation rules see the harness release notes for 0.4.0-alpha.1 and its `retain-keys` compaction guide.
