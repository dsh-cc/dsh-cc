# dsh-tools

English | [中文](README.zh.md)

<!-- FORK DRIFT: this package re-vendors the harness tools tree verbatim and
     re-applies an enumerated delta set. The authoritative delta list, the
     drift gate, and the rationale are in the "Fork drift versus upstream"
     section below. -->

Repository: <https://github.com/dsh-cc/dsh-cc>. Source: `packages/core/tools`.

## Fork drift versus upstream

`@dsh-cc/tools` is a fork: the vendored sources are the harness `core/tools` tree at the pinned harness release, re-applied with an enumerated delta set. `tests/upstream-drift.spec.ts` gates the fork — the vendored file set is exact, and every divergent code line must be covered by that gate's allowance list. The delta set is:

1. **Registry surface** — `reserve(name)` / `isAdmitted(name, scope)` (a reserved name joins the known/restrictable universe without a visible definition) and a public `restrictableNames(scope?)` accessor, since upstream's visibility resolver is private.
2. **Tool-name translation** — the `cc-names` module is carried verbatim from the previous fork.
3. **Execution identity** — the `current-execution` module plus ONE `tools/execute` listener registered by the registry, entering an async-local context around the delegated body dispatch only; the `prepare()` guards run outside it.
4. **Code Mode dispatch telemetry** — the `types` module carries the `tool/code-dispatch-start` / `tool/code-dispatch` session events and registers both into the known-event set at module load; the `events` module declares the live `tools/code-dispatch-log` waterfall, and the settle event carries the dispatch `meta` writer.
5. **Program working directory** — `run_code` resolves its cwd through `ctx.workingDirectory`.
6. **Schema dialect tolerance** — the `$schema` dialect annotation is accepted, and the value validator is extracted into its own module re-exported by `json-schema`.
7. **Presentation modes** — the fork `ToolExecutor` plugin (`cc-executor`, exported as `@dsh-cc/tools/executor`) implements `native` / `code` / `both` over the shared batch pipeline, carrying the `run_code` transport and the SDK/protocol sections; `both` states no code-only rule because its native calls do execute. The SDK renderers themselves are imported from upstream `@deepseek-ai/dsh-tool-registry-ptc` at runtime through `src/ptc-renderers.ts` (a widened dynamic import — see that file's header for why a static import is structurally impossible here), with two fork-owned pieces: `src/sdk-schema.ts` (the `ToolSdkSchema` declaration, same reason) and a `$schema` annotation strip at the render boundary (delta 6's tolerance, continued on the SDK path so MCP schemas render at full fidelity). The TS instruction copy follows `runtime.programFormat` (delta c in the switch PR). One deliberate residual split: the `run_code` transport's flavor copy stays function-body while the SDK section follows the runtime's format — upstream itself runs this split, the transport schema being the runtime's to define.
8. **Registration tripwire** — a flat parameter spec hard-fails in test mode and warns in production, which is the CI arm of the tool-schema gate.
9. **Approval-seam denial copy** — ask-reason hygiene plus the environment/permission guidance tails in `pipeline`, carried across every harness bump.
10. **MCP executor metadata** — `ToolDefinition` carries the MCP bridge's stamped registration identity (`mcp: { server, rawName }`) and the server-authored `tools/list` annotations (`annotations.readOnlyHint`) as executor metadata next to `timeoutMs`: never model-visible (`projectToolSchema` allowlists only name/description/parameters), and consumed by the permission engine's deterministic MCP tool classification (server identity is never recovered by parsing a public tool name).
11. **Delegated-session ask-rejection guidance** — the `ask-guidance` module builds a structured agent-addressed deny reason for asks that provably cannot be answered (a delegated session whose folded approval policy is `never`, or a delegated session with no approval channel composed at all), keyed by a last-wins fold of the session's `approval/policy` events plus a fail-closed delegated-ancestry predicate and a closed trigger-category table; `pipeline`'s three ask-deny branches in `serviceAsk` route through it, and the delta-9 denial-copy helpers (`sanitizeAskReason`, `askRaisedClause`, the `ASK_*_GUIDANCE` sentences) moved into the module and are re-imported. ASK decisions, answerable surfaces (a policy `ask` rejection by a human or the TUI modal, a main session), and the CC-parity copy there are byte-identical — only the unanswerable-rejection copy specializes.

12. **Execution hosts (ported 0.3.0-alpha.1)** — the upstream exec-host contract is carried: `ToolDefinition.host` (`bound` / `explicit` / `independent`), `resolveHost` / `origin`, `ToolCallParent` (token + host), the `args` value/error union in `createExecution`, upstream's `errorMessage` / `lookup` / `capturedDefinition` / cancellation semantics, and `setHosts` / `selectBaseRoot` / `selectRoot` in the registry. Fork-side adaptations: the host-aware lookups keep the `rootFor` no-root local fallback (upstream throws for rootless scopes), the `when` admission gates are `origin`-aware so host copies of conditional tools stay conditional, `ToolGuidance` and `definition.guidance` are carried for import parity but inert (the fork's `register()` does not render guidance sections), and `resolveCallHost`'s input carries the fork's `toolSet` field where upstream threads `toolStep`. No dsh-cc bundle calls `setHosts` yet — the port carries the contract; enforcement (`HostUnsupportedError`) is live on the call path but fires only when a host registry's `resolveHost` returns a target.

Not re-applied, because upstream absorbed them: nested `presentationMeta` support, and the staged-scheduler shim (executors own scheduling).

Tool registry and execution pipeline. Tool plugins register their schemas and executors; the agent loop executes each call through `tools/pre-execute` (the extensible allow/deny gate) → monotonic registered guards → `tools/execute` (an around-dispatch wrapper for timeout/retry/metrics plugins) → `tools/post-execute` (inspect/replace the result, attach context) → the definition-owned `finalizeContent` boundary → the observe-only `tools/result` notification. The registry itself takes no presentation config: the executor plugin (below) decides whether the model sees native function calling, [Code Mode](#code-mode), or both, and that choice is per scope.

## Service: `ToolRuntime` (ctx key: `tools`)

### Config and execution

The registry takes no presentation config. Upstream 0.2.2 moved execution behind pluggable `ToolExecutor`s: a composition selects one per scope with `ctx.tools.setExecutor(executor)` (one per scope; nearest-scope-then-root selection; a missing selection throws `ToolExecutorUnavailableError`). This fork ships its own executor plugin as `@dsh-cc/tools/executor`:

```yaml
executor:
  mode: native   # native (default) | code | both
```

`native` describes visible tools as function definitions. `code` describes only the reserved `run_code` transport, generates the `tools:sdk` section, and states the `tools:code-only` rule that only `run_code` may be called directly — which the executor enforces, resolving a model-direct call naming any other tool to `UNKNOWN_TOOL` before policy runs; `both` describes both forms and states no such rule, because its native calls do execute. Non-native modes require a `ctx.ptcRuntime` whose `language` has a registered SDK renderer. This fork ships the TypeScript renderer in `cc-executor.ts`; `@deepseek-ai/dsh-ptc-runtime-node` is one provider of `ctx.ptcRuntime`, and the renderer lives here. A runtime language with no renderer fails prompt assembly loudly, and a `systemPrompt.toolOrder` entry for a tool the mode does not contribute rejects prompt assembly. A `system-prompt/assemble` listener may replace the executor's sections; its returned sections are authoritative, so that listener owns preserving a usable Code Mode protocol.

### Public API

- `ctx.tools.register(definition: ToolDefinition): () => void` Register a trusted typed same-process definition with a mandatory canonical `output` declaration. The layer is the calling context's scope: a plain plugin context registers globally; an agent's `agent.ctx` registers for that agent alone, shadowing a same-named global tool there. Duplicate names within one layer throw, and the reserved `run_code` transport name is rejected at registration in every mode. Missing or unsupported output declarations and a non-positive or non-finite `timeoutMs` fail at registration. The optional synchronous `finalizeContent` callback is snapshotted when a call starts and may replace only final model-facing content after every pipeline outcome is normalized, including an error discovered while materializing another result field. Disposed with the calling fiber.
- `ctx.tools.setExecutor(executor: ToolExecutor): () => void` Select the executor for the calling scope (upstream 0.2.2 contract: one per scope — a second registration in the same scope throws; selection walks the scope chain then the root, and a missing selection throws `ToolExecutorUnavailableError`). The model-facing presentation is the executor's: the fork plugin in `src/cc-executor.ts`, exported as `@dsh-cc/tools/executor`, implements `native`/`code`/`both` over the shared batch pipeline. Disposed with the calling fiber; an unloaded selection stays unavailable rather than falling through to another executor.
- `ctx.tools.restrictableNames(scope?: ScopeKey): ReadonlySet<string>` The pre-restriction capability names a scoped restriction may name, reserved names included (fork accessor: upstream's `view()` is private). Filter sanitization reads it live, so a subagent tool filter is checked against every name mounted at execute time.
- `ctx.tools.restrict(filter)` applies an agent-scoped allow/deny mask to global tools and throws from a plain context. The filter is snapshotted at registration; multiple masks intersect and scope-local tools merge afterwards. Deny masks admit later unnamed globals, while allow masks exclude later names. Unknown, local, or reserved names and empty filters reject. This is live visibility composition, not an authority boundary.
- `ctx.tools.reserve(name: string): () => void` Reserve a capability NAME in the calling layer without registering a visible definition. The name joins the known/restrictable universe — a scope may later `restrict()` it and `toolOrder` may list it — but it never reaches the model-facing schema until a real `register()` supplies the definition. This lets a deferred-tool registry seed the names a composition may gate before their heavy definitions load ([`@dsh-cc/tool-search`](../tool-search/README.md)).
- `ctx.tools.isAdmitted(name: string, scope?: ScopeKey): boolean` Whether a global capability name passes every scoped restriction on the viewing scope's chain, independent of registration. A name masked by an `allow` list it is absent from, or present in a `deny` list, is not admitted; restrictions intersect across the chain exactly as they do for registration visibility. Used to gate whether a deferred capability may load for one agent.
- `ctx.tools.get(name: string, scope?: ScopeKey): ToolDefinition | undefined` Resolution as one scope sees it (shadowing applied; a restricted-away global reads as absent) — presenters pass the calling agent so the card matches what executed.
- `ctx.tools.schemas(scope?: ScopeKey): ToolSchema[]` Schemas of everything the scope can see (without the `execute` functions). The shipped tools' schemas are catalogued by booting each tool plugin and harvesting this method.
- `ctx.tools.guard(guard: ToolGuard): () => void` Register a monotonic synchronous execution guard after `tools/pre-execute`: returning a reason denies the call, while `undefined` leaves it unchanged. A plain-context guard applies globally; an `agent.ctx` guard applies only to that agent. Later waterfall listeners cannot turn a guard denial back into permission. Disposed with the calling fiber.
- `ctx.tools.execute(exec)` losslessly snapshots and freezes arguments, assigns an opaque token, runs the complete policy/dispatch/result pipeline, then independently snapshots the authoritative outcome before final observation. Invalid arguments use the same result path without reaching policy or the body. Around wrappers may replace only `signal`; the registry re-fuses the original caller signal immediately before the body.
- `ctx.tools.executionMode(exec)` returns `parallel` only when the visible definition's `isConcurrencySafe(exec.arguments)` classifier returns exactly `true`; unknown, hidden, undeclared, invalid, or throwing classifications are exclusive.

### Injected services

`SystemPrompt` — the registry automatically feeds its tool schemas into the system-prompt assembly via `ctx.systemPrompt.tools()`. The approval seam is consumed opportunistically instead (`ctx.get('approval')`, no static inject): a deployment without it keeps the ask→deny degrade, and the registry stays active either way.

### Cancellation

Cancellation is cooperative and quiescent. Every typed invocation supplies a caller-owned `AbortSignal`; tool bodies receive it as required readonly `exec.signal`, while only `tools/execute` wrappers may temporarily replace the required signal. The registry preserves caller cancellation through replacement and never races away from a started same-process promise. Cancellation before body invocation is `ABORTED_BEFORE_DISPATCH`; cancellation after invocation can replace only a successful outcome with `ABORTED`. A denial, wrapper failure, tool failure, post-policy failure, or timeout-owned `TOOL_TIMEOUT` remains more specific. A pre-aborted entry materializes and freezes arguments, then skips every policy and dispatch phase and publishes one result. Every async tool must observe or forward the signal and settle only after owned work stops.

### Live events

The live registry pipeline has three transformable waterfalls, then the definition-owned content finalizer, then the observe-only `tools/result` event; registry changes are deliberately unfiltered shared-state notifications. Exact signatures, dispatch modes, scope filtering, and failure containment contracts live in `src/` alongside the runtime. `tools/result` is live; the similarly named `tool/result` is the durable session event the agent loop appends afterwards.

### Key types

- `ToolDefinition` — `ToolSchema` + mandatory `output { schema, render, presentationMeta? }` + `execute(args, exec)`, optional final-content and presentation callbacks, cooperative `timeoutMs`, and optional per-call `isConcurrencySafe(args)` classification. A body returns only the canonical JSON value declared by the output schema and cooperatively stops through `exec.signal`. `finalizeContent(exec, result)` runs exactly once for every normalized result, including failures that bypass post-policy, and can replace only `content`; it must be synchronous and total.
- `ToolExecutionInput` — the caller-supplied call description: `{ callId, name, arguments, signal, agent?, parent? }`; `signal` is required and readonly, callers may pass an enclosing execution's opaque token as `parent`, and callers never choose the new execution's own token.
- `ToolExecutionToken` — a fresh branded `Symbol` assigned by the registry. It supports equality correlation only and never crosses a model, log, or worker boundary.
- `ToolExecution` — the readonly pipeline view: immutable `{ token, callId, name, arguments, signal, agent?, parent? }`; the registry separately retains and re-fuses the original caller signal. `ToolDispatchExecution` is the `tools/execute`-only view whose required signal is mutable, so a wrapper may replace and restore it but cannot delete it. A nested call's `parent` is a `ToolExecutionToken`, not an execution object.
- `ToolRunContext` — the execution passed to a tool body, extending `ToolExecution` with `deferContext(context)`. It defers one context until the tool's final result reaches the loop — typically a nested-dispatch context ferried by a composite tool, or a fresh plugin-sourced instruction minted by a leaf tool (`tool-goal`'s wrap-up) — even when the tool later throws or cancellation wins; it never injects immediately.
- `ToolExecutionResult` — discriminated execution-local outcome. Success is `{ isError:false, value:JsonValue, content, meta?, additionalContexts? }`; failure is `{ isError:true, error:{ message, info? }, content, meta?, additionalContexts? }` and has no value. Call identity stays on the immutable `ToolExecution`. The registry snapshots, validates, and freezes the canonical value before rendering, then materializes the durable presentation fields before final observation. `ToolFailure.info` carries an internal `{ name, code }` for a `HarnessError`; `additionalContexts` preserves every deferred or post-execute identified `UserMessage` for the loop's post-result FIFO.
- `PreToolDecision` — `{kind:'allow'}` | `{kind:'deny', reason}` | `{kind:'ask', reason?}`. Input rewrite is deliberately not offered; `ask` is serviced by `ctx.approval` when mounted and otherwise degrades to deny.
- `PostToolDecision` — accept may replace `content` or `value`, never both, and may attach `additionalContexts`; block turns feedback into a valueless failure. Content replacement preserves the canonical value and metadata. Value replacement is revalidated and rerenders content/metadata. Accept preserves tool-deferred contexts before decision contexts; block discards tool-deferred contexts and exposes only contexts explicitly supplied by the blocking decision.
- `ToolGuard` — `(execution) => string | ToolGuardDenial | undefined`; a returned string or `{ reason, info? }` denial is a final monotonic denial reason evaluated after the reorderable pre-execute waterfall and before dispatch, with the optional structured `info` recorded as the failed call's error identity.
- `ToolCallView` / `ToolResultView` — provider-neutral `card`-tagged render intents a tool returns from `presentCall` / `presentResult` to own how a UI renders ITS calls (see "Tool-owned UI presentation").

### Extension points

- Tool plugins call `ctx.tools.register()` — schemas flow into the assembly automatically.
- `tools/pre-execute` is the reorderable allow/deny/ask gate; `ctx.tools.guard()` adds monotonic owner policy after it.
- `tools/execute` wraps normalized canonical dispatch for timeout, retry, or metrics. Wrappers may replace only the operational signal; a wrapper-authored success is normalized through the resolved tool's output declaration. Each canonical result belongs to one immutable dispatch token, so a cached result from another call or tool is revalidated under the active declaration.
- `tools/post-execute` may replace presentation content, replace the canonical value, block with feedback, or attach ordered contexts. A definition's optional `finalizeContent` then owns its last content-only invariant across normal results and outer pipeline failures; `tools/result` observes the immutable final outcome. Content replacement is not a confidentiality boundary: block or replace the value when programmatic consumers must not receive it.
- Exact signatures and ordering live in `src/` alongside the runtime.
- MCP servers: one plugin per server, discover tools, call `ctx.tools.register()` with the server's schemas.

### CC tool-name translation (`cc-names`)

The harness registers global tools under its own names (mostly lowercase: `read`, `bash`, `web_fetch`; a few capitalized: `NotebookEdit`, `Sleep`), while Claude Code config authors write CC names (`Read`, `Bash`, `WebFetch`). `tools.restrict()` validates names strictly and throws on unknown ones, so CC names must be translated at the ingestion boundary — never compared or restricted raw:

- `CC_TO_HARNESS_TOOLS` — the one-to-many map (e.g. `Read` → `read` + `read_image`, since the harness splits image reading out of `read`).
- `translateToolNames(names, policy, onDiagnostic?)` — for allow/deny lists bound for `restrict()`. `strict` (agent frontmatter, load time) passes unknown names through so `restrict()` fails loudly with its own error; `lenient` (skill activation, user/model-driven data) drops unknown names with a diagnostic and yields `undefined` when nothing survives — a dropped name must never kill the session. Parenthesized arg-specs (`Bash(git status)`) are stripped to the bare name, deliberately widening to a name-level gate.
- `ccToolAliases(name)` / `ccToolAliases`-based matching — for comparisons (permission rules, hook matchers): match a CC-authored name against every alias of the harness `exec.name`, so both `Bash(...)` and `bash(...)` rules work; aliases are match-only and never written back into a restriction.
- `ccCanonicalToolName(name)` — the CC name for CC-facing payloads (e.g. hook `tool_name`), or the input when no CC alias exists.

### Typed tool parameter schemas

First-party plugin authors can use the `defineTool()` helper (exported from this package) for typed tool parameter schemas:

```ts
import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@dsh-cc/tools'

declare const ctx: Context

ctx.tools.register(defineTool({
  name: 'read_file',
  description: 'Read a file from disk.',
  parameters: {
    path: { type: 'string', required: true, description: 'Absolute file path' },
    offset: { type: 'number' },
    limit: { type: 'number' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args, exec) {
    // args is typed: { path: string; offset?: number; limit?: number }
    return readFile(args.path, { encoding: 'utf8', signal: exec.signal })
  },
}))
```

The unified schema DSL uses `ParameterSchemaSpec` for the implicit open parameter object and `ValueSchemaSpec` for any JSON-value root. It supports `string`, `number`, `integer`, `boolean`, `null`, `array`, `object`, author-only `json`, and exact-one `oneOf`; scalar `enum`/`const` values are type-correct. Every explicit DSL object declares `additionalProperties: true | false`, while the implicit parameter root and raw JSON Schema keep the standard open default. Schema records accept only own enumerable string keys, and schema arrays must be dense ordinary arrays. Compilation, validation, registry detachment, and schema-to-TypeScript rendering use explicit work stacks, so runtime processing of valid deep schemas is memory-bounded rather than call-stack-bounded; `InferValue` preserves exact types through 16 container levels and then falls back to `JsonValue` so TypeScript itself remains stack-safe.

A `defineTool` definition validates model arguments before execution and turns missing required values, wrong primitives, invalid enum members, and nested violations into `ToolArgsError` (`INVALID_ARGS`) for the normal error-result path. It also infers the body return and pure output projectors from `output.schema`; the registry snapshots and validates the returned lossless JSON before presentation. The implicit parameter root is open; an explicit object accepts extra keys only with `additionalProperties: true`, and a closed object with no declared properties accepts only `{}`. Raw JSON Schema objects remain open unless they explicitly set `additionalProperties: false`. Defaults are not applied; open objects without `properties` and arrays without `items` receive only a container type check. Raw-registered tools own input validation but still declare and receive registry-enforced output.

See `defineTool`, `validateArgs`, `ToolArgsError`, `ValueSchemaSpec`, `ParameterSchemaSpec`, `InferValue`, `InferArgs`, `valueSchemaSpecToJsonSchema`, and `parameterSchemaSpecToJsonSchema` in the public API for details.

Optional `timeoutMs` must be positive and finite; it is policy metadata, not model-visible schema.

Optional `isConcurrencySafe(args)` receives typed, softly validated arguments. Exact `true` permits concurrent dispatch/body execution; invalid input and all other outcomes remain exclusive. Opted-in bodies do not mutate parent-owned state, and shared-state races must commute or fail closed.

### Enforced raw JSON Schema subset

`JsonSchemaNode` is the raw counterpart shared by tool outputs, Code Mode generation, subagents, and workflows. It permits any JSON root, an annotation-only unconstrained JSON node, and exact-one `oneOf`; annotations must remain lossless JSON. `assertSupportedJsonSchema()` rejects unsupported constructs, while `validateJsonSchemaValue()` returns path-qualified violations. Subagents and workflows retain their caller-defined object-root requirement through `assertObjectJsonSchema()` and `ObjectJsonSchema`, not through a limitation in the shared vocabulary.

### Tool-owned UI presentation

Tools optionally own pure `presentCall()` and `presentResult()` render intents, so UIs do not special-case tool names:

- Call views are `{ card: 'generic', title, kind?, rawInput?, content?, locations? }`, `{ card: 'terminal', title, description?, cwd? }`, or `{ card: 'diff', title, diffs, locations? }`.
- Result views are `{ card: 'generic', title?, content? }`, `{ card: 'terminal', title?, output?, exitCode?, signal? }`, `{ card: 'diff', title?, diffs }`, `{ card: 'search', shape, title?, truncated, total, … }` (a completed discovery search — grouped-by-file matches for `shape: 'matches'` (grep) or a flat path list for `shape: 'paths'` (glob), with `truncated`/`total` so a UI never presents a capped result as complete; the view carries no result text and a search has no `card: 'search'` call-time analogue), `{ card: 'read', title?, path, offset, lines, totalLines, lang?, content? }` (a completed file read → a line-numbered, optionally syntax-highlighted code view; `offset` is the 1-based first line the window requested, kept even when `lines` is empty; `lines` is `{ number, text }[]` keeping each file line number, and `content` is the envelope-stripped text a UI without read support falls back to), or `{ card: 'web', kind: 'search' | 'fetch', title?, … }` (a completed web retrieval; the `kind` arms carry the structured search sources or the fetch summary, and a UI without the `web` capability falls back to the raw result content).

Returning `undefined` selects generic fallback. Presenters depend only on their arguments and the durable result because UIs call them during live streaming and log replay. `output.presentationMeta(args, value)` derives JSON metadata for direct top-level calls; that metadata persists with `tool/result` and returns to `presentResult`, while the canonical value itself remains execution-local and is never replayed. Nested Code dispatches do not compute metadata. `defineTool` soft-validates older logged arguments and falls back instead of crashing replay. `dsh-tool-bash` and `dsh-tool-fs` are the reference implementations.

### Code Mode

Under `code` or `both`, the registry exposes the reserved `run_code` transport and a deterministic SDK for the current scope, generated in the loaded runtime's language — the registry selects the renderer by `ctx.ptcRuntime.language` (`typescript` → the TypeScript SDK below; the harness removed the Python PTC surface with its typescript-only decision, and any other language is rejected at assembly). Only the program's outer logs and return value re-enter model context. The SDK declares exact per-tool argument and canonical-output types for every visible tool (`ToolArgsMap`/`ToolOutputMap` in TypeScript), and each binding resolves to the tool's canonical JSON value. Each lossless-JSON binding call re-enters the complete tool pipeline under the native scheduling contract (concurrency-safe calls may overlap up to `maxParallelSubCalls`; exclusive calls run alone as ordering barriers) with logged correlation to the outer call. Denials and other failed results reject with the real program-visible `ToolCallError` carrying only `toolName` and `message`; Native content and internal error codes stay outside the Code contract. Ordinary side effects are not rolled back, and sub-call `additionalContexts` are deferred through the parent result to preserve call/result adjacency. Run settlement aborts and drains outstanding bindings; runtime failures surface as `CodeRunFailedError`.

Under `code` — not `both` — the transport is also the only entry the model may use: a model-direct call naming any other visible tool resolves to `UNKNOWN_TOOL` at execution creation, before `tools/pre-execute`, approval `ask`, and guards, so nothing observes or approves a call that can only fail. The denial names the route back (`only \`run_code\` is callable directly — call \`<name>\` from inside a \`run_code\` program instead`), because the same prompt declares that tool and a bare `unknown tool` reads as a broken deployment. SDK sub-dispatches carry the outer execution's `parent` token and are exempt, so programs keep every binding the SDK declared.

- **The SDK section** (`tools:sdk`, order 150): a lazy prompt section regenerating the language-appropriate SDK text at each assembly. It emits `JsonValue`, exact `ToolArgsMap` / `ToolOutputMap`, `ToolName`, the `ToolCallError` declaration, and a mapped `tools` namespace for the calling scope's visible end capabilities (exotic names via quoted keys), plus fixed usage instructions. Deterministic — lexicographic tool order, byte-identical text for an unchanged tool set (prefix-cache-friendly). The codegen is exported and never throws during prompt assembly: `jsonSchemaToTs` handles every unified schema construct and degrades unsupported raw constructs to `unknown`.
- **The dispatch bridge** (`run_code`'s execute): every binding call is snapshotted as lossless JSON before dispatch (`undefined`, `BigInt`, cycles, sparse arrays, `-0`, and exotic objects reject that one call), scheduled through a per-run pool that reuses the native concurrency contract — calls start strictly in submission order, consecutive `isConcurrencySafe` calls overlap up to the validated `maxParallelSubCalls` config (default 10; `1` restores serial dispatch), and an exclusive-classified call drains the pool, runs alone, and bars later calls — given the outer execution's opaque token as `parent`, and run through the complete pre-execute → guards → execute → post-execute → result pipeline. A success returns the final canonical value after policy; a failure reaches the worker as one message and becomes `ToolCallError(toolName, message)`. Each started sub-call logs a `tool/code-dispatch-start` event (deterministic id `<parent>:code:<n>`, numbered by submission) at pipeline entry and settles with one `tool/code-dispatch` event carrying the complete model-facing `content`/`isError` outcome (the `tool/result` vocabulary, so UIs render sub-calls through the native path — the pair's `time` fields carry per-sub-call timing); a queued call abandoned by run settlement logs neither. `deriveMessages()` surfaces neither event nor persists the canonical value. Token correlation lets commit-style observers defer an inner success until the final `run_code` result without exposing the live outer execution; ordinary tool side effects are not rolled back. Every sub-call `additionalContexts` entry is deferred through the outer `ToolRunContext` in dispatch order; the loop appends those contexts only after the parent `run_code` result, preserving adjacency and retaining each source/meta even when the program later fails.
- **Settlement discipline**: the bridge owns a run-scoped abort that follows the outer signal in and fires when the run settles for any reason, so a budget expiry aborts an in-flight sub-tool instead of orphaning it; the bridge then drains its queue BEFORE returning, so every `tool/code-dispatch` lands inside the open turn. A failed run throws `CodeRunFailedError` (`code: 'CODE_RUN_FAILED'`, message = the failure kind + captured logs), which the pipeline converts to a structured `isError` the model self-corrects from.
- **Result size**: intermediate binding values cross the worker process whole and have no per-binding byte cap. `run_code` returns canonical `{ logs: string[], sandbox?, result?: JsonValue, outputTruncated? }` (the optional `sandbox` arm carries the file-sandbox mode plus, when present, its enforcement and whether an operation was denied); strings render raw, every other present JSON root renders through a stack-safe pretty JSON traversal whose total indentation is capped at ten characters (deeper subtrees stay compact), `null` remains explicit, and absent `result` means the program returned `undefined`. The worker's configurable `maxOutputBytes` (default 64 MiB) applies only to the combined serialized outer log-array, completion-value, or failure-message payloads; fixed result-envelope syntax and presentation whitespace are outside that limit. Invalid and over-limit completions fail explicitly, and only this outer result is eligible for ordinary spill.

### Parallel execution

The agent loop groups consecutive `parallel` calls into a bounded rolling pool and treats each `exclusive` call as an ordering barrier. Only dispatch/body overlaps; policy, durable results, and context retain model order. Code Mode bindings reuse the same classification through the bridge's own pool.

## Model Experience

### Normal tool schemas

#### What the model sees

In normal mode the model sees each visible definition's exact name, description, and JSON schema; the shipped definitions are those the registry exposes. Agent-scoped restrictions, shadows, and extension registrations change that agent's end-tool set.

#### Token effect

Fixed per-request cost proportional to the visible definitions. Restrictions that hide tools remove their entire schema cost for that agent.

#### KV Cache effect

Prefix-stable while visible definitions and their order are unchanged. Registration, disposal, or scoped restriction may invalidate reuse from the first changed schema token.

### Code Mode schema and system prompt

#### What the model sees

Code Mode exposes the generated `run_code` schema, the SDK instructions below, and the generated exact SDK block for the loaded runtime's language (the TypeScript `declare const tools` block). `both` exposes normal schemas and this Code Mode API. Under `code` the prompt also carries the `tools:code-only` rule, ordered ahead of the per-tool guidance band so the model reads which tools it may call before it reads what each one is for; `both` renders it empty. The instructions and SDK block match the loaded runtime's language; the TypeScript version is shown below.

##### Code Mode SDK instructions

```markdown
## Writing code for run_code

`run_code` takes two required arguments: `code` — the body of an async TypeScript function (erasable syntax only — no `enum` or namespaces; type annotations are advisory, the code runs type-stripped) — and `description`, a short summary of what the program does. Inside the program:

- Call tools as `await tools.name(args)` — quoted access for exotic names: `tools["my-tool"](args)`. Every call resolves to the tool's typed canonical JSON value. Tool arguments must be lossless JSON.
- A FAILED tool call rejects with `ToolCallError`, whose `toolName` identifies the failed tool and whose `message` is human-readable — `try/catch` it to handle and continue.
- Independent read-only calls MAY overlap under `Promise.all` (safe calls run concurrently; mutating calls run alone, in submission order). Sequence dependent work with `await`.
- Emit results with `return` and/or `console.log(...)`. ONLY what you print or return comes back to you — intermediate tool results never enter the conversation, so extract just what you need.

The available tools:
```

#### Token effect

Fixed per-request cost proportional to the visible definitions. Code Mode trades end-tool schemas for generated SDK text plus one transport schema rather than promising a universal reduction.

#### KV Cache effect

Prefix-stable while the Code Mode selection, generated SDK, transport schema, and visible tool set are unchanged. Mode or filter changes may invalidate reuse from the first changed prompt or schema token.

### Tool-call history and results

#### What the model sees

The loop retains model-emitted arguments and the registry's final content. Any thrown or denied call becomes exactly `Error: <message>`. Code Mode returns only the outer program's printed lines and rendered return value, `(run_code completed with no output)` when both are empty, or `Error: code run failed (<kind>): <message>` followed conditionally by `Captured output:` and the captured lines. Inner dispatch events stay log-only; post-execute listeners may append source-attributed context after the result.

#### Token effect

Arguments, results, and additional context are data-dependent and resent until compaction. Restrictions that hide tools also remove their schemas before the model can call them.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **Concurrency policy is not an event gate** — `executionMode()` reads the resolved tool definition directly; plugins can only declare a classifier on definitions they own.
- **`tools/pre-execute` deliberately cannot rewrite `exec.arguments`** — logged and rendered args would desync from what ran.
- **Caller-defined subagent and workflow structured outputs remain object-rooted** — this is a consumer-level guard; the shared schema vocabulary and tool outputs support every JSON root.
- **`timeoutMs` on a definition is declarative only** — the registry never enforces deadlines; enforcement requires the `@deepseek-ai/dsh-tool-call-timeout-policy` wrapper.
- **Code Mode's SDK language follows the one loaded runtime, and a presentation is per agent rather than per tool** — `mode: code`/`both` rejects prompt assembly unless `ctx.ptcRuntime.language` has a registered SDK renderer (TypeScript); scoped restrictions and shadows choose each agent's visible bindings, but within one agent no tool can be native-only while another is code-only.
- **Code Mode intermediate values are execution-local and unbounded by bytes** — the canonical typed values cannot be reconstructed from session replay and may exhaust process or worker memory; only the outer `run_code` output has the worker's configurable hard cap. The durable log copy of each sub-call IS bounded: the `tools/code-dispatch-log` waterfall lets the spill policy replace an oversized `tool/code-dispatch` content with a preview + locator.
- **`run_code` state is fresh per run** — a persistent REPL-style kernel is rejected for the MVP (cross-call state would be invisible to the log).
