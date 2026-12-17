# @dsh-cc/llm-config-migration

English | [中文](README.zh.md)

One-time migration that retires `~/.dsh/settings.json` as a model-configuration source: at boot, the plugin copies the legacy `llm-pi-ai` and `agent-default-model` user sections into the profile patch entry configs through the migration entrypoints of [`@dsh-cc/settings/entry-config`](../settings) (the three-way rule inside the serialized chain, per-provider rows, and the default-model pair-unit + effort-row contract). Design: `docs/plans/2026-12-16-unify-model-config-source.md` (three-seat GO at r9).

## How it works

- Plain cordis plugin (no Service, no isolate realm), standing-mounted in the cc preset so every profile composition — headless included — runs it. The trigger is `ctx.inject(['settings', 'configEditor'])` (deferred fire once both services are present) with a per-process single-flight guard; the cc/vwa double-include of the shared preset is benign under the same guard.
- **Readiness before completion**: a pass writes its marker only when the editor was present, both namespaces were registered by the pass's own registration step (tolerant of an earlier registration), and each namespace's read returned a terminal read result — well-formed, explicitly-absent, or malformed. An unregistered or unreadable namespace retries next boot; an empty read can never freeze as success.
- **Per-row durable markers** at `<patchPath>.llm-config-migration.json`: per namespace, the terminal outcome of every row (a provider row; the default-model pair row and effort row). Terminal rows are never re-evaluated — post-migration deletions stay deleted; non-terminal rows retry next boot; a marker-write failure re-runs idempotently (sans-models deep-equal ⇒ copied, no rewrite); a corrupt marker is treated as absent.
- **Malformed is terminal-with-diagnostic**: a malformed section never blocks the other namespace, its rows are never copied (junk is not laundered into the trusted file), it warns once per boot for the first three boots, and it self-heals — a later well-formed read re-evaluates the namespace. Recovery: fix or delete the section, or remove the marker file.
- **Source read face**: the user layer only (`readUserSection` semantics). Flag/policy-supplied rows are deliberately not migrated (the design's flag/policy disposition; see the plan's changelog disclosure).

## Retirement

The migration stays mounted for at least two release cycles after the unified switch; its removal is gated on the direct-upgrade test (pre-migration settings state → candidate removal release → the lane resolves from the patch). Post-marker, the steady-state boot cost is one namespace registration, one user-section read, and one marker read.
