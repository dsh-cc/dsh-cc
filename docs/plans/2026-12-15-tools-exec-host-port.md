# tools: port the upstream execution-host feature (closes #468)

- **Date**: 2026-12-15
- **Status**: REV 4 (final) — three-seat round-3 verdicts: critic **GO**, codex
  **GO-WITH-CONCERNS** (3 P2), grok **GO-WITH-CONCERNS** (3 P2). Zero open
  P0/P1 on any seat; every P2 folded into REV 4. **IMPLEMENTED** on
  `worktree-alpha-issue-468`: drift gate green with `UPSTREAM_LAG` deleted
  (11/11), tools package 439/439 incl. the new `tests/exec-host.spec.ts`
  (12 tests), typecheck 0 errors.
- **Ledger**: REV 1 cold review — codex NO-GO 5×P1, grok NO-GO 3×P0+5×P1,
  critic GO-WITH-CONCERNS 2×P1+3×P2. REV 2 delta — codex NO-GO 2×P1, grok
  NO-GO 1×P1+4×P2, critic GO 3×P2.
- **Deliverable**: implementation plan. Folds the `UPSTREAM_LAG` declared in
  `packages/core/tools/tests/upstream-drift.spec.ts` by PR #466 to zero, closing
  https://github.com/dsh-cc/dsh-cc/issues/468 at harness pin `741a7ae1a5`
  (0.3.0-alpha.1).
- **Base**: `origin/alpha` @ `270d95ec` (post-#466). Branch: `worktree-alpha-issue-468`.

## 1. Background

#466 pinned the alpha line to harness 0.3.0-alpha.1. Upstream turned tool
execution into a remote execution-host feature across five commits
(`f4a6cb3993`, `22c8b4a843`, `a6ed4eae37`, `c753c36ca1`, `aad1caba46`). The
fork declared the un-ported residue in `UPSTREAM_LAG` as a shrink-only ratchet.
Current residuals (all three seats reproduced the gate's multiset logic
independently and confirmed): contracts 23/2, error-codes 2/0, index 21/0,
pipeline 41/14, schema 3/0.

Done-when (from the issue): `ToolDefinition.host` + host-aware
`ToolExecutionInput` carried; host registry resolves per scope and
`HostUnsupportedError` fires for a non-`bound` tool on a targeted host; the
pipeline adopts the `args` value/error union and retires `toolErrorMessage` in
favour of upstream's `errorMessage`; `UPSTREAM_LAG` empty with the ordinary
exact gate green; README drops the "Declared lag" paragraph.

## 2. Scope decision: fold the declared lag, not the architecture refactor

The same five commits ride on a larger upstream restructuring the fork
deliberately does not carry (`entries.ts`, `step.ts`, `ToolStep`-declared
admission, registry-shaped `ToolsService`, `register()` guidance-section
wiring). Those lines stay covered by the ordinary per-file `DRIFT_ALLOWANCE`.
The port carries exactly the lag residual lines, byte-equal (the gate compares
trimmed code-line multisets), plus minimal fork glue — glue lines get new
`forkOnly` allowance entries naming this PR; dead allowance entries removed.

## 3. Changes per file (in order)

### 3.1 `src/error-codes.ts`
Add `HOST_UNSUPPORTED = 'HOST_UNSUPPORTED'` and `HOST_UNAVAILABLE =
'HOST_UNAVAILABLE'` (doc-commented as upstream). Lag: 2 → 0.

### 3.2 `src/contracts.ts`
Add, byte-equal to upstream:
- imports: `import { HOST_UNAVAILABLE, HOST_UNSUPPORTED, TOOL_CONTEXT_UNAVAILABLE } from './error-codes.ts'`
  (replaces the fork's single-code import) and
  `import type { Branded } from '@deepseek-ai/dsh-brand'`.
- **Move `ToolCompositionError` from `registry.ts` here** (REV 2, folds
  codex-1/grok-1/critic-1): the fork's class body in `registry.ts:64-69` is
  already byte-equal to upstream's `contracts.ts` placement (verified line by
  line), and upstream's own `entries.ts:5` imports it from
  `contracts.ts` (citation corrected per grok-delta: upstream `registry.ts`
  does NOT import it — the name appears there only in JSDoc). Moving (not
  copying) keeps ONE constructor, so pipeline's `instanceof` catches the
  errors the fork's registry throws.
  `registry.ts` switches to `import { ToolCompositionError } from './contracts.ts'`
  (its `HarnessError` import stays for `ToolRegistryUnavailableError`);
  `index.ts` adjusts its import block accordingly. The barrel exports it once
  (`export * from './contracts.ts'`; `registry.ts` no longer declares it).
  This also converges the four existing contracts.ts allowance
  `upstreamOnly` lines (`export class ToolCompositionError…`,
  `constructor(message: string) {`, `super(message, 'INVALID_TOOL_COMPOSITION')`,
  `this.name = 'ToolCompositionError'`) — those allowance entries die.
- `ToolGuidance` interface + its `PromptSectionOrderName` import (forced by the
  schema.ts lag line; see 3.4).
- On `ToolDefinition`: `readonly host?: ToolHostMode`, `readonly origin?: ToolDefinition`,
  `resolveHost?(args: unknown, exec: Readonly<ToolExecutionInput>): ToolHostTarget | undefined`,
  `readonly guidance?: ToolGuidance` (inert in the fork — the fork's
  `register()` does not render guidance sections; documented).
- `ToolHostMode = 'bound' | 'explicit' | 'independent'`, `ToolHostId = Branded<'ToolHostId'>`,
  `ToolHostTarget { id, cwd? }`, `HostUnsupportedError`, `HostUnavailableError`.
- `ToolExecutionInput.parent` widens `ToolExecutionToken` → `ToolCallParent`;
  `ToolCallParent` carries BOTH fields exactly as upstream: `readonly token: ToolExecutionToken`
  and the REQUIRED `readonly host: ToolHostTarget | undefined` (grok-8: an
  optional `host?` would leave the residual in place; the extra
  `readonly token` multiset copy is expected).
- `ToolExecution` (the fork's `contracts.ts:259` interface, NOT a
  `PendingToolCall` — that type does not exist; grok-6/codex-6): gains
  `readonly host?: ToolHostTarget` and `readonly definition?: ToolDefinition`
  (both are existing allowance entries, `upstream-drift.spec.ts:200`-region;
  the port converges them and they feed the dispatch identity check in 3.5).
- Lag: 23/2 → 0/0.

### 3.3 `src/schema.ts`
Add `host` + `guidance` to `DefineToolOptions` and the two option spreads; the
type-import line becomes byte-equal upstream (adds `ToolHostMode`,
`ToolGuidance`). The old allowance prefix without `ToolHostMode` dies. Lag: 3 → 0.

### 3.4 `src/pipeline.ts`
- `import { errorMessage } from '@deepseek-ai/dsh-error'`; delete the local
  `toolErrorMessage` and its 4 call sites here; `cc-executor.ts` switches its
  import (2 sites). `cc-executor.ts` is a `FORK_ONLY_FILE` in the gate — it
  needs the type/import fix only, NO allowance entry (grok-10).
- Value import line byte-equal upstream (now valid: `ToolCompositionError`
  lives in contracts); type import line byte-equal upstream (adds
  `ToolHostTarget`; `ResolvedToolSet` moves to a second fork-only
  `import type` line — new allowance entry).
- Port upstream's `lookup()` verbatim (its `instanceof ToolCompositionError`
  now guards the single shared class). Used at prepare-time `get`/`reject`
  lookups. **`executionMode()` (codex-delta-1)**: the lookup moves INSIDE the
  classification `try` (upstream shape) — currently at `pipeline.ts:112` it
  sits outside, so a throwing lookup escapes through `batch.ts:80`
  classification into `ToolBatchExecutionError` and fails the whole batch;
  upstream's placement settles it per-call at preparation.
  **Allowance accounting (grok)**: `let refusal` /
  `if (refusal !== undefined)` lines are existing `upstreamOnly` allowance
  entries, not lag; the `try {` allowance prefix stays until the port
  balances the file-level try-count — fork 16, upstream 19; the balance is
  createExecution 1→3 (lookup's, args-snapshot's, host-resolution's) plus
  `lookup()`'s and `isMessagelessObject`'s tries, minus the deleted
  `toolErrorMessage` try (REV 3 corrects REV 2's "prepare()" mislabel —
  `prepare()` itself is already 1:1).
- `prepare()`: the `args` value/error union (`let args: { value } | { error }`;
  `{ value: deepFreeze(detached) }` or `{ error }`); `let capturedFinalizer`;
  host resolution between snapshot and base construction (fork field set:
  `callId, rootCallId, name, signal, arguments, agent?, toolSet?, parent?` —
  the fork DOES have step admission on its input (`toolSet`,
  contracts.ts:205), so it is carried through to `resolveHost` (codex-r3
  correction of REV 3's toolStep mislabel); a throwing `resolveHost` becomes
  a refusal (visible/finalizer cleared);
  `...host !== undefined ? { host } : {}`; `...visible !== undefined ? { definition: visible } : {}`;
  the `'error' in args` early-final-result path; the `refusal !== undefined`
  settle with `signal.aborted` precedence.
- `resolveCallHost()` verbatim.
- **Dispatch identity protection (codex-2, folds the prepare/dispatch
  definition-swap hole)**: port `dispatchedDefinition()` (reads
  `exec.definition`, throws `ToolNotFoundError` when prepare captured none)
  and `capturedDefinition()`. **REV 3 (grok-delta-1 / critic-delta P2): the
  re-lookup line is NOT verbatim-portable** — upstream's body calls the 1-arg
  `this.resolveExecution(exec)`; the fork's source interface is the 4-arg
  `resolveExecution(name, scope, nested, toolSet)`, so the adapted line is
  `if (this.lookup(exec, () => this.resolveExecution(exec.name, exec.agent, exec.parent !== undefined, exec.toolSet)) !== definition) throw new ToolNotFoundError(exec.name)`
  — a NEW fork-only line that gets a `forkOnly` allowance entry naming this
  port (§3.8 enumerates it). Dropping the re-lookup to stay verbatim leaves
  the swap hole open, so the adapter is required. Accounting correction
  (grok-r3): the allowance entry `if (this.lookup(exec, () =>
  this.resolveExecution(exec)) !== definition) throw new ToolNotFoundError(exec.name)`
  (upstream-drift.spec.ts:674) STAYS upstream-only — the fork's adapted line
  never converges it; only `:672-673`/`:675-678` and the
  `dispatchedDefinition` call sites converge. The
  `capturedDefinition`/`dispatchedDefinition` call-site lines and
  `readonly definition?: ToolDefinition` are existing ALLOWANCE entries
  (upstream-drift.spec.ts:200, 672-678, 697, 706-707), not lag lines — the
  port converges those allowance entries; REV 2 called them lag, wrongly.
  `dispatchToolBody` uses `capturedDefinition`; the two post-execute
  value-replacement sites use `dispatchedDefinition`.
- Cancellation semantics (`aad1caba46`): `cancellationErrorResult(error, bodyInvoked)`
  + `isMessagelessObject` + `wrapperFailureResult`; `dispatchToolBody`'s abort
  path becomes `cancellationErrorResult(error, true)`; the around-dispatch
  catch becomes `wrapperFailureResult`. **Test-flip inventory (grok-7,
  enumerated, not blanket)**: existing `TOOL_ABORTED` assertions at
  `tools.spec.ts:1421/1464/1598/1660` and `code-mode.spec.ts:1606` abort with
  STRING reasons — their success-replaced-after-abort assertions take the
  unchanged canonical `toolAbortedResult` replacement path (mechanism
  corrected per grok-delta) and stay green; only genuinely messageless-reason
  cases (none exist today — new spec adds them) take the canonical-abort path.
  `tools.spec.ts:2548` `Error: [object Object]` flips to
  `Error: {"code":500}` (errorMessage JSON-renders non-Error throwables) —
  updated with a comment naming the upstream helper.
  **REV 3 (codex-delta-2)**: `scoped.spec.ts:708-723` — the `tools/result`
  observer throws `{ toString: () => { throw } }` and the warn assertion
  expects `<unprintable thrown value>`; upstream's `errorMessage` JSON-renders
  that value as `{}` (verified by executing the pinned helper on it). Fold:
  swap the fixture's thrown value to a trapping `Proxy` (the
  `tools.spec.ts:698` shape), preserving the hostile-coercion coverage and
  leaving the assertion unchanged.
- Lag: 41/14 → 0/0.

### 3.5 `src/index.ts`
- Rename `unscopedRootKey` → `unscoped` (declaration + `setRoot`'s
  `const key: object = scope ?? this.unscopedRootKey` → **`const key = scope ?? this.unscoped`
  with the `: object` annotation dropped** — grok-2/critic-5: keeping the
  annotation leaves the line fork-only and the exact gate red after lag
  deletion; `this.unscoped = {}` is object-typed so the inference is safe).
- Add `private readonly hosts = new WeakMap<object, ToolRegistry>()`.
- Port `selectBaseRoot()` and `selectRoot()` verbatim.
- Keep the fork's tolerant local fallback: `rootFor` stays as the pre-check
  (returns `undefined` when no selection exists on the chain — preserving the
  fork's no-root local view and the scoped-registry.spec.ts:115 throw-after-
  dispose distinction, critic-4/grok-4) and delegates to `selectBaseRoot`
  otherwise. `get`/`executable`/`definitions`/`getAll`/`currentSource` change
  ONLY the root-selected arm from `root.get(...)`/`root.getAll(...)` to
  `this.selectRoot(scope).get/getAll(...)` (identical result when no host is
  installed; the nearest host answers otherwise). New fork-glue lines get
  allowance entries.
- Port `setHosts()` verbatim, including the inclusion source
  (`get/getAll` via `selectBaseRoot(viewer)`) and the guarded post-commit
  `resolveToolList` probe. **Semantics note (grok-4)**: a viewer scope with no
  root selected throws `ToolRegistryUnavailableError` when the inclusion
  queries it — faithful to upstream (upstream throws for rootless scopes
  unconditionally); the fork's wiring never reaches the inclusion for rootless
  viewers (the host-aware branch only runs after `rootFor` returned a
  registry). The probe itself is guarded by `record?.registry !== undefined`.
  Documented in the FORK DRIFT note; the new spec mounts a root before
  `setHosts` (critic-3 precondition).
- **`when`-identity gate for host copies (grok-5)**: `executable()` and
  `resolve()` currently gate conditional tools on
  `registration.definition === definition`; upstream host entries are copies
  whose `origin` names the root's definition, so a copied conditional tool
  would bypass the gate. Both checks widen to
  `registration.definition === (definition.origin ?? definition)`.
  Allowance-documented; covered by the new spec.
- `ToolCompositionError` import moves to the contracts block (per 3.2).
- Lag: 21 → 0.

### 3.6 `package.json`
- peerDependencies += `@deepseek-ai/dsh-error: >=0.3.0-alpha.1` (runtime import).
- peerDependencies += `@deepseek-ai/dsh-brand: >=0.3.0-alpha.1` (codex-5 /
  grok precedent — path corrected per grok-delta:
  `packages/acp/cc-acp/package.json:35` peer + `:58` link devDep: the exported
  `ToolHostId` declaration imports `Branded`, so it is a published-type
  dependency, not dev-only) + devDependencies `link:` entries for both
  (paths exist at the pin: `packages/util/error`, `packages/util/brand`).
  **Lockfile step (codex-r3)**: regenerate `pnpm-lock.yaml` in the same
  commit (the tools importer at `pnpm-lock.yaml:1245` lacks both entries;
  presubmit installs `--frozen-lockfile`, so an unrefreshed importer fails
  CI before any verification runs).

### 3.7 Tests
- **Full parent-type ripple (codex-3/grok-3/critic-2, replaces REV 1's
  three-site list)** — every site verified by grep on the worktree:
  - `tests/tools.spec.ts:611` (`parent: Symbol('outer') as ToolExecutionToken` →
    `{ token: …, host: undefined }`) and `:639` (`parent: exec.token` →
    `{ token: exec.token, host: exec.host }`).
  - `tests/scoped.spec.ts` (line labels corrected per grok-delta): `:463`
    (`let parent!: ToolExecutionToken` type) with the token assignments at
    `:466` and `:558` that feed it, `:476` (`expect(exec.parent).toBe(parent)`
    → `toBe` on `{ token: parent, host: undefined }`), `:486-489` (input
    `parent,` shorthand — now carries the captured object), `:513`
    (observed-array `(ToolExecutionToken | undefined)[]` type),
    `:517-529` (second construction), `:537` (the forged-getter's
    `get parent(): ToolExecutionToken | undefined` return type — the `as
    ToolExecutionInput` casts at `:541`/`:574` hide a stale return from
    typecheck, so this MUST be edited deliberately), `:556` (second
    `let parent!:` declaration), `:572` (the getter body, unannotated),
    `:583` (single-read assertion unchanged), `:588-589`
    (`toMatchObject({ parent })` → `{ token: parent, host: undefined }`).
  - `tests/current-execution.spec.ts:128` (construction) and `:134`
    (`expect(inner!.parent).toBe(outer!.token)` → assert the parent object's
    `token`/`host` relationship).
  - `tests/code-mode.spec.ts:902` (`Object.freeze(exec.parent)` — type flows,
    no assertion change; verified freeze works on the object).
  - `packages/core/tool-workflow/src/index.ts:177` — pass-through, type flows.
  - `src/cc-executor.ts:563` (`parent: exec.token` →
    `parent: { token: exec.token, host: exec.host }`).
- **`current-execution.ts` snapshot (codex-4/grok-10)**:
  `rememberToolExecution` carries `...exec.host !== undefined ? { host: exec.host } : {}`
  so `currentToolExecution().host` stays truthful for remotely targeted calls
  and nested callers inherit it.
- New spec `tests/exec-host.spec.ts` (upstream has `tests/hosts.spec.ts` as
  the coverage shape): mounts a root first, then — `setHosts` resolves per
  scope (host registry answers `get`/`getAll`/prompt `schemas`); second host
  in one scope throws; unset restores + `tools/change` fires;
  `HostUnsupportedError` fires for a non-`bound` tool whose `resolveHost`
  targets a host; a parented call inherits `parent.host`; the args union
  settles an unserializable-arguments call as a per-call error result;
  messageless abort reason yields the canonical abort result with the
  `TOOL_ABORTED` / `TOOL_ABORTED_BEFORE_DISPATCH` split by `bodyInvoked`; a
  host copy of a `when`-conditional tool stays conditional (origin-aware
  gate); prepare-captured definition swap between prepare and dispatch fails
  as `UNKNOWN_TOOL` (capturedDefinition); **a batch whose lookup throws
  during classification settles that call per-call while a healthy sibling
  completes** (codex-r3 regression pin for the executionMode try placement —
  the multiset gate cannot see control-flow placement).

### 3.8 `tests/upstream-drift.spec.ts`
Delete `UPSTREAM_LAG`, its comment block, and `assertCommitsPresent`. Update
`DRIFT_ALLOWANCE`: remove entries whose lines die (ToolCompositionError
contracts lines, schema import prefix, `unscoped`/key lines, the folded
pipeline/index residuals), add new forkOnly entries for fork glue — the full
enumeration: the adapted `capturedDefinition` re-lookup line (§3.4), the two
lookup-wrapped createExecution lines — the fork's `visible = this.lookup(call,
() => this.get(name, agent, exec.toolSet))` (NOT upstream's `this.source.get`:
native mode passes `source = {}`, so a bare `source.get` would throw on every
native call) and the rejection line shaped to the fork's `(name, nested)`
reject signature, both diverging from upstream's exec-shaped signature
(critic-r3/grok-r3) — the rewritten `index.ts` import block line that drops
`ToolCompositionError` from the registry import (grok-r3), the
rootFor wrapper, the second `ResolvedToolSet` import, the host-aware ternary
arms in `get`/`executable`/`definitions`/`getAll`/`currentSource`, the
origin-aware `when` checks in `executable`/`resolve`, registry.ts's
`import { ToolCompositionError } from './contracts.ts'`, and
`registry.ts`'s now-imported-use of the class in `inclusionCycle`/
`ambiguousTool` (unchanged lines; only the import is new) — each `why`
naming this port. The stale `const key: object` forkOnly entry dies with the
annotation drop.

### 3.9 `README.md` / `README.zh.md` / `README.i18n.yaml`
Drop the "Declared lag" paragraph; extend the FORK DRIFT note: carried
host API with no runtime consumer of `setHosts` in dsh-cc bundles today;
`guidance` carried but inert; rootless-viewer inclusion queries throw
`ToolRegistryUnavailableError` (upstream-faithful); host copies respect the
`when` gate via `origin`; the fork's `resolveCallHost` input carries the
fork's `toolSet` field where upstream threads `toolStep` (fork-only
divergence, allowance-documented), so a fork `resolveHost` reads the fork's
step-admission shape.

## 4. Verification (gates, in order)

1. `pnpm --filter @dsh-cc/tools exec vitest run` — package green.
2. `DSH_HARNESS_DIR=/Users/bytedance/workspace/github.com/deepseek-harness pnpm exec vitest run packages/core/tools/tests/upstream-drift.spec.ts` —
   green with `UPSTREAM_LAG` deleted (residuals empty; the gate itself is the
   byte-equality oracle, per all three seats).
3. `pnpm typecheck` — 0 errors (catches the full parent ripple, not just the
   enumerated sites).
4. Full `pnpm exec vitest run --maxWorkers=4` with `DSH_HARNESS_DIR` exported —
   no new failures vs the documented local-env baseline.
5. `pnpm check:publish` (new peers, incl. dsh-brand), `check:identity`,
   `check:readme --write`, `check:spec-deps`, `check:size`.
6. Commit → push branch → PR to `alpha` (title `feat(tools): port the upstream execution-host feature (#468)`), CI green, merge.

## 5. Risks / tradeoffs

- **No runtime consumer**: nothing in dsh-cc calls `setHosts` yet; the port
  carries the contract (the issue's stated purpose). `HostUnsupportedError`
  enforcement is live on the call path but fires only when a `resolveHost`
  returns a target, which only a host registry does.
- **Behavior deltas, upstream-faithful**: messageless cancellation reasons
  render the canonical abort message with the before/after-dispatch code
  split; `errorMessage` JSON-renders non-Error throwables (one pinned fork
  test updated); composition failures during prepare settle per-call instead
  of failing the batch; a definition swapped between prepare and dispatch now
  fails as `UNKNOWN_TOOL` (was: the replacement executed).
- **`guidance` inertness**: carried for import-line byte-equality; upstream's
  `register()` guidance-section rendering is NOT ported.
- **`ToolCompositionError` moves files** (public barrel path unchanged — still
  re-exported from the package root; deep imports of `./registry` would break,
  and grep shows no such consumer outside `packages/core/tools`).
