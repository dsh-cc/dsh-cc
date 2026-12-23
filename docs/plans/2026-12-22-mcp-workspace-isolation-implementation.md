# Implementation plan: workspace-isolated MCP servers (mcp-config, mcp-client, lsp-on-write)

- **Status**: v3 — W1–W4 landed and live-probed (see below); folds the three
  defects the W5 live probe caught. Implements the converged
  design [2026-12-22-web-cc-serena-workspace-isolation.md](2026-12-22-web-cc-serena-workspace-isolation.md) Rev 10 ("the Design"; section refs §1–§8/§3a are to it).
- **Base**: `feat/mcp-workspace-isolated-servers` @ `1e71526c` docs commit on
  `2eec4156` (origin/next), in `.claude/worktrees/pair-next/dsh-cc`
  (harness-paired; sibling harness rc.4).
- **Delegation**: W1 executor, W2 marathon, W3 executor, W4 executor; the main
  thread owns gates, integration commits, docs stanza, and the PR.
  **Sequencing**: W1 and W2 run CONCURRENTLY (safe: `mcp-client` has no type import
  of `mcp-config` — cc-shell passes plain objects; both packages carry their own
  Config schema for the same design-frozen shape; W4's full-path spec is the
  integration check). W3 starts only after W2's registry `{ agent }` API is on the
  branch (its typecheck depends on it). W4 runs last. W5 (merge-evidence probe,
  below) gates the PR.

## Task split (files, order, verification)

### W0 — plumbing (main thread, done)
Branch (above); design doc + this plan committed at `1e71526c` (v2 folds pending
commit). Cold review (critic) NO-GO v1 (4×P1, 4×P2) — all folded here in v2.

### W1 — `packages/mcp/mcp-config`: isolation schema + timeout passthrough (executor)
Files: `src/index.ts` (McpServerEntry + McpTransport + normalize/expand),
`src/types.ts` if the entry type lives there, `tests/mcp-config.spec.ts`, README trio
if the README carries the schema (check first).
- Add `McpServerEntry.isolation` object per Design §1 (required `mode:'workspace'`,
  `homeEnv`, `expectTools`; defaults `maxChildren 8`, `idleTtlMs 1800000`,
  `acquireTimeoutMs 120000`, `drainTimeoutMs 30000`; optional `pinArgs`,
  `configSource`, `configName` (default basename), `denyTools`, `homeLinks`).
- Add `toolCallTimeoutMs` passthrough at entry level: stdio normalization
  (replacing the hardcoded `60_000` at `index.ts:143-149`) AND `networkConfig`
  (same hardcode there) — when the entry declares it; absent keeps the hardcoded
  value bit-for-bit everywhere.
- Validation errors: non-stdio + isolation; isolation without object form;
  missing `homeEnv`/`expectTools`(non-empty); `expectTools ∩ denyTools ≠ ∅`;
  literal `--project` or `--project=*` anywhere in `command/args`;
  `${workspace}` outside `pinArgs`; `homeLinks` key `contexts`.
- `--project-from-cwd` standalone stripped during normalization (log a debug note).
- Sentinel fields (`pinArgs`, `configSource`, `homeLinks` values) bypass
  `expandEnv`; everything else keeps today's expansion.
- Verify (child-owned): `pnpm exec vitest run packages/mcp/mcp-config/tests` green
  (run from the worktree ROOT — `--filter <pkg> test` runs ZERO suites where packages
  lack a scripts block; cold-review probed: empty exit 0 while the direct vitest run
  executes 27). The validation matrix above asserted per Design verification row 1.

### W2 — `packages/mcp/mcp-client`: three layers + app-scoped accounting (marathon)
Design §2–§8. Files (existing): `src/index.ts` (Config schema + apply +
  reservations), `src/connection.ts` (reuse reconnect/backoff in transport-only
  mode), `src/tools.ts` (executors, registry-call plumbing, fingerprint compare),
  `src/registry.ts` (`callTool` gains `{ agent }`; disconnect/reconnect semantics),
  `src/transport.ts` (cwd per spawned child), `src/resources.ts`/`src/prompts.ts`
  (skip for isolated), **new** `src/isolation-home.ts` (home builder),
  **new** `src/isolation-pool.ts` (Layer B/C + lifecycle state machine),
  **new** `src/isolation-binding.ts` (proof parse/fingerprint/canonicalize),
  **new** `src/isolation-accounting.ts` (app-scoped owner keyed off
  `ctx[Context.root]` + serverName, mirroring the reservations pattern).
- Seam shape: mcp-client's schemastery `Config` union (`src/index.ts:150,165+`)
  gains the isolation object schema with the SAME sentinel-preserved fields
  (unexpanded `${workspace}`/`${USER_HOME}`/`${DSH_HOME}` survive into the pool's
  spawn-time expansion — W1 must not expand them, W2 must not collapse them).
- Layer A bootstrap: scratch project dir (`$DSH_HOME/mcp-bootstrap/<server>/`),
  scratch home via builder, `tools/list`, `expectTools ⊆ surface` else loud mount
  failure, `denyTools` filter, binding proof on scratch root, kill within 60 s,
  reservation `_bootstrap` counted; surface rebuilt only on dispose/HMR/reconnect.
- Binding proof: `initial_instructions` call, parse `<active-project>` path,
  realpath-equals wsKey; distinct error classes "proof tool excluded" /
  "proof failed" / "proof mismatch".
- Pool/lifecycle per Design §3a rules 1–9 + 8a verbatim (tombstones, quarantine,
  confirmed-close, generation fence with the accounting-bookkeeping exemption,
  preparer's staged commits as single synchronous steps, failure classes 9a/9b/9c,
  `tools/listChanged` dispatch suspension + fingerprint refresh, TTL reaper,
  per-key transport-only supervisors).
- Routing: `currentToolExecution()?.agent` → `resolveSessionCwd(agent)`
  (dependency addition: `@dsh-cc/session-cwd` workspace link, lockfile importer
  stanza per repo discipline — see W4 gate); canonicalize wsKey (resolve+realpath);
  fail-closed classes per Design §2.
- Non-opted-in configs: today's path untouched bit-for-bit (Design §7.3, the
  standing regression bar).
- Verify (child-owned): `pnpm exec vitest run packages/mcp/mcp-client/tests` green
  incl. new suites (pool rules 1–9+8a, home builder normalization, binding proof,
  fingerprint compare, registry-path deny+fingerprint, reconnect/replacement/remount
  traces), Design verification rows 2–3.

### W3 — `packages/interaction/lsp-on-write`: registry caller context (executor)
Files: `src/diagnostics.ts` (`mcpConnections.callTool(..., { agent: exec.agent })`
from the post-execute payload), `src/wiring.ts` if the agent must be threaded,
tests. Verify (child-owned): `pnpm exec vitest run packages/interaction/lsp-on-write/tests`
green; a spec asserting the agent is forwarded (Design row 3 tail).

### W4 — integration + docs (executor, after W1–W3 merge into the branch)
- Integration spec at `packages/mcp/mcp-client/tests/isolation-integration.spec.ts`
  with fixture `packages/mcp/mcp-client/tests/fixtures/sentinel-server.mjs`
  (echo-pid/cwd stdio server) — the ONLY source paths W4 touches besides READMEs:
  Design row 4 verbatim (two in-memory workspaces routing, move-re-route,
  child-restart surface stability, operator edit on next spawn, m/ft schema-drift
  rejection, reconnect during in-flight call wording, same-name remount with an
  unconfirmed child, slow-backend budget attribution).
- Docs stanza: README trio for `mcp-config`/`mcp-client` (the §1 example, the
  four named TUI opt-in deltas, the serena stanza with dashboard note) +
  `pnpm run check-readme` green (`node scripts/check-readme.mjs` direct, not
  `--write` through pnpm run).
- Build gates (main thread runs): `pnpm run typecheck` (= `tsc -b
  tsconfig.packages.json`), `pnpm exec vitest run packages/mcp/mcp-config/tests
  packages/mcp/mcp-client/tests packages/interaction/lsp-on-write/tests`,
  `pnpm run check:publish` — REQUIRED whenever a runtime workspace dependency is
  added (it is, if hazard 2 resolves to the package dep).

### W5 — merge-evidence gate (main thread, pre-PR, no PR without it)
Design verification rows 5(a)–(h) and 6 on the real branch build:
live web profile with the serena stanza — two workspaces ≠ deployment dir routing
+ receipts, deny-trio absence with optional tools on, per-key normalized homes,
hostile `.serena/project.yml` `activation_command:` skipped with the warning in
stderr, deployment-default routing, `expectTools` collapse gate; TUI non-opt-in
identicality + opt-in four named deltas. Rows that hit environment limits
(sandbox LS EPERM class recorded in repo memory) are marked with their reason,
not silently dropped. Evidence goes into the PR body's verification section.

## Commit and PR shape

Commits per W-block on the single feature branch (W1, W2, W3, W4+docs), then ONE
PR `feat(mcp): workspace-isolated MCP servers with a per-workspace serena pool`
to `next`, body per repo shape (Why/What changed/Scope/Tradeoffs/Blast Radius/
Verification), design doc linked; **no** absolute paths/footers.
Design doc itself rides the branch as `docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md`.

## Hazards and where the plan can be wrong

1. The pool state machine is the largest correctness surface; marathon is routed,
   and its OWN final self-verification must include the remount-mid-ladder and
   teardown-during-build traces as executable specs, not prose.
2. `@dsh-cc/session-cwd` dependency addition into mcp-client requires lockfile
   importer stanza editing discipline (no fresh install in this environment;
   cold-review confirmed the importer entry absent and a fresh install attempting
   a modules purge). If the importer stanza fights back, take the structural reach
   the hooks use (`packages/hooks/hooks-claude-code/src/session-workspace.ts`
   precedent) — recorded as a one-line DESIGN-NOTE AMENDMENT (duplication + drift
   risk acknowledged: the design names session-cwd as the single path; the reach
   is semantically identical but structurally second), and `check:publish` is then
   NOT implicated. If the dep lands, `check:publish` is mandatory.
3. TUI regression bar: every commit must keep non-opted-in behavior identical;
   the main thread runs mcp-client's existing suite before the PR, not after.
4. The binding proof's parse is serena-text-shaped; keep it tolerant (find tag,
   extract path, realpath compare) and covered by fixture text from anchor 17.
5. (v3, W5-discovered) The fork's vitest-only `assertSupportedJsonSchema` gate in
   `core/tools.register` rejects common external MCP schemas (serena 2.1.0 uses
   bare `anyOf`, e.g. `find_declaration.containing_symbol_name_path`,
   `replace_in_files.occurrence_ids`), and `syncTools`' generation-level rollback
   turns one rejection into a ZERO-tool surface with the entry still `ready`.
   Production `register` keeps such schemas verbatim — the vitest-only demotion
   (`schemaForRegistration` → permissive `{type:'object'}`) exists so tests can
   mount real servers; it must stay VITEST-scoped or it defeats the gate.
6. (v3, W5-discovered) serena 2.1.0's activation receipt has TWO phrasings
   (`The project with name 'X' at P is activated.` vs the first-activation
   `Created and activated a new project with name 'X' at P.`) — the binding-proof
   parser accepts both (`get_project_activation_message`).
7. (v3, W5-discovered) any pre-existing `.serena/project.yml` a POINTED
   workspace carries MUST include the `language_servers:` key — serena 2.1.0
   `_from_dict` reads it unguarded (`KeyError 'language_servers'` → child dies
   at startup with a `Connection closed` client-side error). Legit workspaces
   always have it (autogen writes the full template); fixtures must too.
   Hostile-workspace probe rows supply a complete minimal project.yml.
