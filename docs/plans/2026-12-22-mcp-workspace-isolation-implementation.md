# Implementation plan: workspace-isolated MCP servers (mcp-config, mcp-client, lsp-on-write)

- **Status**: v1 — cold review requested (critic seat). Implements the converged
  design [2026-12-22-web-cc-serena-workspace-isolation.md](2026-12-22-web-cc-serena-workspace-isolation.md) Rev 10 ("the Design"; section refs §1–§8/§3a are to it).
- **Base**: `feat/mcp-workspace-isolated-servers` @ `2eec4156` (origin/next), in
  `.claude/worktrees/pair-next/dsh-cc` (harness-paired; sibling harness rc.4).
- **Delegation**: W1/T3 executors, W2 marathon (foreground, disjoint packages);
  the main thread owns gates, integration, docs stanza, and the PR.

## Task split (files, order, verification)

### W0 — plumbing (main thread, done)
Branch (above); design doc copied into the branch. No commit yet.

### W1 — `packages/mcp/mcp-config`: isolation schema + timeout passthrough (executor)
Files: `src/index.ts` (McpServerEntry + McpTransport + normalize/expand),
`src/types.ts` if the entry type lives there, `tests/mcp-config.spec.ts`, README trio
if the README carries the schema (check first).
- Add `McpServerEntry.isolation` object per Design §1 (required `mode:'workspace'`,
  `homeEnv`, `expectTools`; defaults `maxChildren 8`, `idleTtlMs 1800000`,
  `acquireTimeoutMs 120000`, `drainTimeoutMs 30000`; optional `pinArgs`,
  `configSource`, `configName` (default basename), `denyTools`, `homeLinks`).
- Add `toolCallTimeoutMs` passthrough to stdio normalization (replacing the
  hardcoded `60_000` at `index.ts:143-149` only when the entry declares it —
  absent keeps the hardcoded value bit-for-bit).
- Validation errors: non-stdio + isolation; isolation without object form;
  missing `homeEnv`/`expectTools`(non-empty); `expectTools ∩ denyTools ≠ ∅`;
  literal `--project` or `--project=*` anywhere in `command/args`;
  `${workspace}` outside `pinArgs`; `homeLinks` key `contexts`.
- `--project-from-cwd` standalone stripped during normalization (log a debug note).
- Sentinel fields (`pinArgs`, `configSource`, `homeLinks` values) bypass
  `expandEnv`; everything else keeps today's expansion.
- Verify: `pnpm --filter @dsh-cc/mcp-config test` green; the validation matrix
  above asserted per Design verification row 1.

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
- Verify: `pnpm --filter @dsh-cc/mcp-client test` green incl. new suites
  (pool rules 1–9+8a, home builder normalization, binding proof, fingerprint
  compare, registry-path deny+fingerprint, reconnect/replacement/remount traces),
  Design verification rows 2–3.

### W3 — `packages/interaction/lsp-on-write`: registry caller context (executor)
Files: `src/diagnostics.ts` (`mcpConnections.callTool(..., { agent: exec.agent })`
from the post-execute payload), `src/wiring.ts` if the agent must be threaded,
tests. Verify: package tests green; a spec asserting the agent is forwarded
(Design row 3 tail).

### W4 — integration + docs (executor, after W1–W3 merge into the branch)
- Cross-package integration spec (test-support in-memory sessions + sentinel stdio
  fixture): per Design verification row 4 (two workspaces routing, move-re-route,
  child-restart surface stability, operator edit on next spawn, m/ft schema-drift
  rejection, reconnect during in-flight call wording, same-name remount with
  unconfirmed child, slow-backend budget attribution).
- Docs stanza: README trio for `mcp-config`/`mcp-client` (the §1 example, the
  four named TUI opt-in deltas, the serena stanza with dashboard note) +
  `check-readme` gate green.
- Build gates (main thread runs): `pnpm exec tsc -b tsconfig.packages.json`,
  `pnpm --filter @dsh-cc/{mcp-config,mcp-client,lsp-on-write} test`,
  `pnpm check:publish` if implicated by the new dependency wiring.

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
   importer stanza editing discipline (no fresh install in this environment) —
   if the importer stanza fights back, fall back to the structural reach the
   hooks use (session-workspace.ts precedent) instead of wiring a new package dep.
3. TUI regression bar: every commit must keep non-opted-in behavior identical;
   the main thread runs mcp-client's existing suite before the PR, not after.
4. The binding proof's parse is serena-text-shaped; keep it tolerant (find tag,
   extract path, realpath compare) and covered by fixture text from anchor 17.
