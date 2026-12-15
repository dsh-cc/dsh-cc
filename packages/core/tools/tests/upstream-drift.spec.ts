// Fork-drift gate for `@dsh-cc/tools` (design D2.4 of the harness 0.2.2-rc.1
// migration): diff the fork's `src/` against harness `packages/core/tools/src`
// at the pinned checkout and assert EXACTLY the documented delta set.
//
// Diff strategy: CODE-LINE multiset diff with whitespace normalization — each
// file is reduced to its trimmed non-empty lines with comment blocks and
// structural-only lines (`}`, `});`, `)`, …) dropped, compared as counted
// multisets in both directions, and every residual extra line (fork-side or
// upstream-side) must be covered by a DRIFT_ALLOWANCE entry that is a prefix of
// the line. Comments are documentation, not behavior: they are excluded here
// and described in README.md's FORK DRIFT note instead. Chosen over a hunk-based
// LCS diff because the allowances are described as line-level deltas, a line
// allowlist maps 1:1 onto them, and it needs no hunk extraction to stay
// deterministic.
//
// One extra rule carries the `json-schema-value.ts` extraction (a fork-only
// module): an upstream-only line of `json-schema.ts` is also covered when the
// same code line lives in the extracted file, so the extraction is asserted
// rather than allowlisted line by line.
//
// A missing sibling checkout is a HARD FAIL: drift must never read as "no
// drift". CI always has the checkout side-by-side with this repository.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const UPSTREAM_PACKAGE = 'packages/core/tools'

function findHarnessRoot(): string {
  // Explicit override first (same convention as scripts/smoke-profile-boot.sh): a
  // pair worktree's own harness checkout lives under `.claude/`, which the walk
  // below deprioritizes, so without this the gate would silently diff against
  // whichever sibling clone sits higher up the tree.
  const override = process.env.DSH_HARNESS_DIR
  if (override !== undefined && override.length > 0) {
    if (!existsSync(join(override, UPSTREAM_PACKAGE, 'src', 'index.ts'))) {
      throw new Error(`upstream drift gate: DSH_HARNESS_DIR=${override} has no ${UPSTREAM_PACKAGE}/src/index.ts`)
    }
    return override
  }
  let dir = fileURLToPath(new URL('../../../..', import.meta.url)) // repo root
  const candidates: string[] = []
  for (;;) {
    const candidate = join(dir, 'deepseek-harness')
    if (existsSync(join(candidate, UPSTREAM_PACKAGE, 'src', 'index.ts'))) {
      // Prefer the canonical side-by-side checkout over a .claude worktree copy.
      if (!candidate.includes('.claude')) return candidate
      candidates.push(candidate)
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (candidates.length > 0) return candidates[0]
  throw new Error(
    `upstream drift gate: no sibling deepseek-harness checkout with ${UPSTREAM_PACKAGE} found next to or above this repository — `
      + 'the gate hard-fails when the checkout is missing, because a missing checkout must never read as "no drift"',
  )
}

const HARNESS = findHarnessRoot()
const FORK_SRC = fileURLToPath(new URL('../src', import.meta.url))
const upstreamSrc = (name: string): string => join(HARNESS, UPSTREAM_PACKAGE, 'src', name)

/** Vendored files with an upstream counterpart (`src/x.ts` ↔ upstream `src/x.ts`). */
const PAIRS = [
  'batch', 'contracts', 'error-codes', 'events', 'index', 'json-schema', 'pipeline', 'presentation', 'registry', 'schema',
]

/**
 * Fork-only modules (no upstream counterpart). Each is backed by a delta entry
 * in README.md's FORK DRIFT note.
 */
const FORK_ONLY_FILES = [
  'executor.ts', // fork-owned: upstream 0.2.3-alpha.3 removed the executor concept; the fork keeps its externally-owned ToolExecutor (and the batch types it moved into registry.ts)
  'ask-guidance.ts', // D1 (executor reliability) — delegated-session ask-rejection guidance: policy-never fold, delegated ancestry, trigger categories; fork-owned, re-imported by pipeline.ts
  'cc-executor.ts', // D7 — the native/code/both ToolExecutor plugin + run_code transport; also strips $schema annotations at the SDK-render boundary (D2.1 continuation) and loads the upstream renderers through the vendored module below
  'cc-names.ts', // CC↔harness tool-name translation
  'current-execution.ts', // execution-identity instrumentation (tools/execute listener)
  'json-schema-value.ts', // extracted value validator, re-exported by json-schema.ts
  'sdk-schema.ts', // fork-owned ToolSdkSchema declaration (the upstream type cannot be imported; see ptc-renderers.ts)
  'types.ts', // durable tool/code-dispatch* session-event payloads + KNOWN registration
  'ptc-renderers.ts', // runtime load of the upstream SDK renderers with locally-owned types — the upstream .d.ts chain re-augments Context.tools and collides with this fork's own augmentation
]

/** Lines that carry no behavior: pure structure left behind by an added block. */
const STRUCTURAL = new Set(['}', '})', ');', ')', '};', ']', '[', '{', '(', '});', '];', '},'])

/** Trimmed, non-empty, non-comment, non-structural code lines as a counted multiset. */
function codeLines(path: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    if (line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue
    if (STRUCTURAL.has(line)) continue
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  return counts
}

/** Lines present on `side` in excess, after removing those covered by `other` or an allowance prefix. */
function uncovered(
  side: Map<string, number>,
  other: Map<string, number>,
  allowances: readonly string[],
  alsoCoveredBy?: Map<string, number>,
): string[] {
  const out: string[] = []
  for (const [line, count] of side) {
    const surplus = count - (other.get(line) ?? 0)
    if (surplus <= 0) continue
    if (allowances.some(prefix => line.startsWith(prefix))) continue
    const covered = alsoCoveredBy?.get(line) ?? 0
    for (let i = covered; i < surplus; i += 1) out.push(line)
  }
  return out
}

/**
 * DRIFT_ALLOWANCE: per vendored file, `why` (ties to README FORK DRIFT / the
 * migration design) plus the extra code lines each side contributes. An entry
 * covers a divergent line when it is a prefix of the line.
 */
const DRIFT_ALLOWANCE: Record<string, { why: string, forkOnly: string[], upstreamOnly: string[] }> = {
  'src/batch.ts': {
    why: "harness 0.2.3-alpha.3 moved the batch types into registry.ts; the fork keeps them in executor.ts",
    forkOnly: [
      "import { ToolBatchExecutionError } from './executor.ts'",
      "import type { ToolBatchInput, ToolBatchResult, ToolCallResult } from './executor.ts'",
      "export async function executeToolBatch(",
      "input: ToolBatchInput,",
      "pipeline: ToolExecutionPipeline,",
      "maxParallel: () => number,",
      "): Promise<ToolBatchResult> {",
      "const { calls: toolCalls, signal, agent, toolSet, maxParallelToolCalls } = input",
      "...toolSet === undefined ? {} : { toolSet },",
      "pipeline, settlement, maxParallelToolCalls ?? maxParallel(), group, mode, signal,",
    ],
    upstreamOnly: [
      "import { ToolBatchExecutionError } from './registry.ts'",
      "import type { ToolBatchInput, ToolBatchResult, ToolCallResult } from './registry.ts'",
      "export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10",
      "export async function executeToolBatch(input: ToolBatchInput, pipeline: ToolExecutionPipeline): Promise<ToolBatchResult> {",
      "const { calls: toolCalls, signal, agent, toolStep, maxParallelToolCalls } = input",
      "...toolStep === undefined ? {} : { toolStep },",
      "pipeline, settlement, maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS, group, mode, signal,",
    ],
  },
  'src/contracts.ts': {
    why: "D2.1 — the `tools/code-dispatch-log` waterfall payload type (CodeDispatchLog), plus the MCP permission-class executor metadata (`mcp`/`annotations` on ToolDefinition)",
    forkOnly: [
      "import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'",
      "import type { ScopeKey } from '@deepseek-ai/dsh-scope'",
      "mcp?: { readonly server: string; readonly rawName: string }",
      "annotations?: { readonly readOnlyHint?: boolean }",
      "export interface ToolActivationContext {",
      "readonly agent: Agent",
      "readonly modelSelection: Readonly<ModelSelection>",
      "readonly signal: AbortSignal",
      "export interface ToolRegistrationOptions {",
      "readonly when?: (context: ToolActivationContext) => boolean | Promise<boolean>",
      "export interface ResolvedToolSet {",
      "dispose(): void",
      "view(scope: ScopeKey | undefined): ReadonlyMap<string, ToolDefinition>",
      "export class ToolActivationError extends HarnessError {",
      "constructor(name: string, cause: unknown) {",
      "super(`cannot resolve availability of tool \"${name}\"`, 'TOOL_ACTIVATION_FAILED', { cause })",
      "this.name = 'ToolActivationError'",
      "readonly name: string",
      "readonly agent?: Agent",
      "readonly toolSet?: ResolvedToolSet",
      "export interface CodeDispatchLog {",
      "readonly exec: ToolExecution",
      "readonly subCallId: ToolCallId",
      "readonly isError: boolean",
      "readonly content: ContentBlock[]",
      "constructor(toolName: string, reachableFrom?: string) {",
      "reachableFrom === undefined",
      ": `unknown tool \"${toolName}\": ${reachableFrom}`,",
    ],
    upstreamOnly: [
      "import type { PromptSectionOrderName } from '@deepseek-ai/dsh-system-prompt'",
      "import type { Agent } from '@deepseek-ai/dsh-agent'",
      "import type { ToolStep } from './step.ts'",
      "export interface ToolGuidance {",
      "readonly section?: string",
      "readonly order: PromptSectionOrderName",
      "readonly text: string | ((available: readonly string[]) => string)",
      "readonly retirement?: string",
      "readonly guidance?: ToolGuidance",
      "export class ToolCompositionError extends HarnessError {",
      "constructor(message: string) {",
      "super(message, 'INVALID_TOOL_COMPOSITION')",
      "this.name = 'ToolCompositionError'",
      "readonly toolStep?: ToolStep",
      "readonly definition?: ToolDefinition",
      "constructor(toolName: string, callable: readonly string[] = []) {",
      "callable.length === 0",
      ": `unknown tool \"${toolName}\"; tools you can call directly: ${callable.join(', ')}`,",
    ],
  },
  'src/events.ts': {
    why: "D2.1 — declares the fork `tools/code-dispatch-log` waterfall",
    forkOnly: [
      "import type { ContentBlock } from '@deepseek-ai/dsh-llm'",
      "import type { CodeDispatchLog, ToolExecution, ToolDispatchExecution, ToolExecutionResult, PreToolDecision, PostToolDecision } from './contracts.ts'",
      "'tools/code-dispatch-log'(this: Scoped<ToolsService>, dispatch: CodeDispatchLog, next: () => Promise<ContentBlock[]>): Promise<ContentBlock[]>",
    ],
    upstreamOnly: [
      "import type { ToolExecution, ToolDispatchExecution, ToolExecutionResult, PreToolDecision, PostToolDecision } from './contracts.ts'",
    ],
  },
  'src/index.ts': {
    why: "D2.1 — reserve()/isAdmitted()/restrictableNames(), the execution-identity listener, the flat-spec registration tripwire, and the fork barrel exports",
    forkOnly: [
      "import { Context, Service } from '@deepseek-ai/cordis'",
      "import { ToolExecutorUnavailableError } from './executor.ts'",
      "import type { ToolExecutor, ToolBatchInput, ToolBatchResult } from './executor.ts'",
      "import './types.ts'",
      "import { instrumentToolExecution } from './current-execution.ts'",
      "import type { ToolSchema } from '@deepseek-ai/dsh-llm'",
      "import { assertSupportedJsonSchema } from './json-schema.ts'",
      "import { RUN_CODE_NAME, ToolActivationError } from './contracts.ts'",
      "import {",
      "findIncluded, inclusionCycle, mergeCandidate, resolveCandidate, resolveToolList,",
      "ToolCompositionError, ToolRegistryUnavailableError,",
      "} from './registry.ts'",
      "import type { ToolRegistry, ToolSource } from './registry.ts'",
      "import type {",
      "ToolDefinition, ToolRestriction, ToolExecution, ToolGuard, ToolGuardDenial,",
      "ResolvedToolSet, ToolActivationContext, ToolRegistrationOptions,",
      "} from './contracts.ts'",
      "toolSet?: ResolvedToolSet",
      "type Candidate = ToolDefinition | ToolDefinition[]",
      "interface PlacedCandidate {",
      "readonly candidate: Candidate",
      "readonly registration: ToolRegistration | undefined",
      "interface ToolRegistration {",
      "readonly definition: ToolDefinition",
      "readonly when: ToolRegistrationOptions['when']",
      "interface ToolView {",
      "readonly visible: ReadonlyMap<string, ToolDefinition>",
      "readonly registrations: ReadonlyMap<string, ToolRegistration>",
      "readonly knownNames: ReadonlySet<string>",
      "readonly restrictableNames: ReadonlySet<string>",
      "readonly tools: NamedEntries<ToolRegistration>",
      "readonly reserved: NamedEntries<undefined>",
      "this.reserved = new NamedEntries(name => new Error(scope === undefined",
      "? `tool name \"${name}\" is already reserved`",
      ": `tool name \"${name}\" is already reserved in this scope`))",
      "return this.tools.isEmpty() && this.reserved.isEmpty() && this.includes.isEmpty() && this.restrictions.isEmpty()",
      "interface Registration {",
      "executor: ToolExecutor | undefined",
      "export class ToolsService extends Service {",
      "mode: z.never().description('Removed. Mount a native or PTC tool executor instead.'),",
      "maxParallelSubCalls: z.never().description('Moved to the PTC tool executor configuration.'),",
      "private readonly layers = new ScopedLayers(scope => new ToolLayer(scope), () => { this.ctx.emit('tools/change') })",
      "private readonly scoped = new WeakMap<ScopeKey, Registration>()",
      "private root: Registration | undefined",
      "private readonly unscopedRootKey = {}",
      "get: (name, scope) => this.view(scope).visible.get(name),",
      "getAll: scope => [...this.view(scope).visible.values()],",
      "ctx.on('tools/execute', (exec, next) => instrumentToolExecution(exec, next))",
      "ctx.systemPrompt.tools(({ scope, toolSet }) => {",
      "const executor = this.selectExecutor(scope)",
      "const description = executor.describe(this.definitions(scope, toolSet))",
      "return { ...description, knownNames: description.knownNames ?? [...this.view(scope).knownNames] }",
      "register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void {",
      "const name = definition.name",
      "const output = (definition as Partial<ToolDefinition>).output",
      "if (output === undefined || typeof output !== 'object'",
      "|| typeof output.render !== 'function'",
      "|| (output.presentationMeta !== undefined && typeof output.presentationMeta !== 'function')) {",
      "throw new TypeError(`tool \"${name}\" must declare output { schema, render, presentationMeta? }`)",
      "assertSupportedJsonSchema(output.schema)",
      "if (definition.parameters !== undefined && definition.parameters !== null) {",
      "try {",
      "assertSupportedJsonSchema(definition.parameters)",
      "} catch (error) {",
      "if (process.env.VITEST !== undefined) {",
      "throw new Error(",
      "`tool \"${name}\" parameters is not a supported JSON Schema (${String(error)}); fix the schema or route the tool through defineTool`,",
      "this.ctx.logger.warn(",
      "`tool \"${name}\" parameters is not a supported JSON Schema; the model-facing schema may degrade (${String(error)})`,",
      "const timeoutMs = definition.timeoutMs",
      "if (timeoutMs !== undefined",
      "&& (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {",
      "throw new TypeError(`tool \"${name}\" timeoutMs must be a positive finite number`)",
      "if (name === RUN_CODE_NAME) {",
      "throw new Error(`tool name \"${RUN_CODE_NAME}\" is reserved for the PTC mode presentation transport and cannot be registered or shadowed`)",
      "return this.layers.effect(",
      "this.ctx,",
      "layer => layer.tools.insert(name, { definition, when: options.when }),",
      "{ label: 'tools.register()' },",
      "reserve(name: string): () => void {",
      "throw new Error(`tool name \"${RUN_CODE_NAME}\" is reserved for the Code Mode presentation transport and cannot be registered or shadowed`)",
      "layer => layer.reserved.insert(name, undefined),",
      "{ label: 'tools.reserve()' },",
      "isAdmitted(name: string, scope?: ScopeKey): boolean {",
      "return this.layers.chainLayers(scope).every(layer => layer.admits(name))",
      "restrictableNames(scope?: ScopeKey): ReadonlySet<string> {",
      "return this.view(scope).restrictableNames",
      "const scope = scopeOf(this.ctx)",
      "throw new Error(`tools.restrict() cannot name reserved PTC mode presentation transport \"${RUN_CODE_NAME}\"; restrict end-capability tools instead`)",
      "const known = this.view(scope).restrictableNames",
      "const unknown = [...allow ?? [], ...deny ?? []].filter(name => !known.has(name))",
      "throw new Error(`tools.restrict() names unknown global tool${unknown.length > 1 ? 's' : ''} ${unknown.map(n => `\"${n}\"`).join(', ')}; known global tools: ${[...known].sort().join(', ') || '(none)'}`)",
      "layer => layer.restrictions.append(compiled),",
      "{ label: 'tools.restrict()' },",
      "private view(scope?: ScopeKey): ToolView {",
      "return this.read(() => this.deriveView(scope))",
      "private deriveView(scope?: ScopeKey): ToolView {",
      "const namesOf = (layer: ToolLayer): string[] => [",
      "...layer.tools.keys(),",
      "...[...layer.includes.values()].flatMap(source => source.getAll().map(tool => tool.name)),",
      "const candidatesOf = (layer: ToolLayer | undefined): Map<string, PlacedCandidate> => {",
      "const byName = new Map<string, PlacedCandidate>()",
      "if (layer === undefined) return byName",
      "const place = (name: string, definition: ToolDefinition, registration: ToolRegistration | undefined): void => {",
      "const existing = byName.get(name)",
      "byName.set(name, existing === undefined",
      "? { candidate: definition, registration }",
      ": { candidate: mergeCandidate(existing.candidate, definition), registration: existing.registration ?? registration })",
      "for (const [name, registration] of layer.tools.entries()) place(name, registration.definition, registration)",
      "for (const source of layer.includes.values()) {",
      "for (const definition of source.getAll(scope)) place(definition.name, definition, undefined)",
      "return byName",
      "const visible = new Map<string, ToolDefinition>()",
      "const registrations = new Map<string, ToolRegistration>()",
      "const knownNames = new Set<string>()",
      "const restrictableNames = new Set<string>()",
      "for (const layer of inheritedLayers) {",
      "for (const name of namesOf(layer)) {",
      "knownNames.add(name)",
      "restrictableNames.add(name)",
      "const inherited = new Map<string, PlacedCandidate>()",
      "for (const [name, placed] of candidatesOf(layer)) {",
      "const existing = inherited.get(name)",
      "inherited.set(name, existing === undefined ? placed : {",
      "candidate: mergeCandidate(existing.candidate, resolveCandidate(name, placed.candidate)!),",
      "registration: existing.registration ?? placed.registration,",
      "for (const [name, placed] of inherited) {",
      "if (layers.every(layer => layer.admits(name))) {",
      "const definition = resolveCandidate(name, placed.candidate)!",
      "visible.set(name, definition)",
      "registrations.set(name, placed.registration ?? { definition, when: undefined })",
      "if (own !== undefined) {",
      "for (const name of namesOf(own)) knownNames.add(name)",
      "for (const [name, placed] of candidatesOf(own)) {",
      "for (const { reserved } of [this.layers.global, ...layers]) {",
      "for (const name of reserved.keys()) {",
      "return { visible, registrations, knownNames, restrictableNames }",
      "get(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined {",
      "if (toolSet !== undefined) return toolSet.view(scope).get(name)",
      "const root = this.rootFor(scope)",
      "return root === undefined ? this.view(scope).visible.get(name) : this.callRoot(() => root.get(name, scope))",
      "executable(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined {",
      "const view = this.view(scope)",
      "if (root === undefined) {",
      "return view.registrations.get(name)?.when === undefined ? view.visible.get(name) : undefined",
      "const definition = this.callRoot(() => root.get(name, scope))",
      "if (definition === undefined) return undefined",
      "const registration = view.registrations.get(name)",
      "return registration !== undefined && registration.definition === definition && registration.when !== undefined",
      "? undefined",
      ": definition",
      "async resolve(context: ToolActivationContext): Promise<ResolvedToolSet> {",
      "const { agent, signal } = context",
      "signal.throwIfAborted()",
      "const view = this.view(agent)",
      "const source = this.currentSource(agent)",
      "const admitted = new Map<string, ToolDefinition>()",
      "for (const [name, definition] of source) {",
      "const when = registration !== undefined && registration.definition === definition ? registration.when : undefined",
      "let enabled: boolean",
      "enabled = when === undefined || await when(context)",
      "} catch (cause: unknown) {",
      "throw new ToolActivationError(name, cause)",
      "if (enabled) admitted.set(name, definition)",
      "let closed = false",
      "return Object.freeze({",
      "dispose: () => { closed = true },",
      "view: (scope: ScopeKey | undefined): ReadonlyMap<string, ToolDefinition> => {",
      "if (closed || scope !== agent) return visible",
      "const current = this.currentSource(agent)",
      "for (const [name, definition] of admitted) {",
      "if (current.get(name) === definition) visible.set(name, definition)",
      "definitions(scope?: ScopeKey, toolSet?: ResolvedToolSet): readonly ToolDefinition[] {",
      "if (toolSet !== undefined) return [...toolSet.view(scope).values()]",
      "return root === undefined ? [...this.view(scope).visible.values()] : this.callRoot(() => [...root.getAll(scope)])",
      "schemas(scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolSchema[] {",
      "return this.definitions(scope, toolSet).map(definition => projectToolSchema(definition, true))",
      "private currentSource(scope?: ScopeKey): ReadonlyMap<string, ToolDefinition> {",
      "if (root === undefined) return this.view(scope).visible",
      "return new Map(this.callRoot(() => resolveToolList(root.getAll(scope))).map(definition => [definition.name, definition]))",
      "return root === undefined ? [...this.view(scope).visible.values()] : this.callRoot(() => resolveToolList(root.getAll(scope)))",
      "include(registry: ToolSource): () => void {",
      "resolveCandidate(name, findIncluded(name, layer?.tools.get(name)?.definition, sources, undefined))",
      "const key: object = scope ?? this.unscopedRootKey",
      "private rootFor(scope?: ScopeKey): ToolRegistry | undefined {",
      "const keys: object[] = [...scopeChainOf(scope), this.unscopedRootKey]",
      "const record = keys.map(key => this.roots.get(key)).find(found => found !== undefined)",
      "if (record === undefined) return undefined",
      "if (record.registry === undefined) throw new ToolRegistryUnavailableError()",
      "return record.registry",
      "setExecutor(executor: ToolExecutor): () => void {",
      "const existing = scope === undefined ? this.root : this.scoped.get(scope)",
      "if (existing?.executor !== undefined) throw new Error('Only one tool executor may be registered in each scope')",
      "const record: Registration = { executor }",
      "for (const section of executor.sections ?? []) {",
      "name: section.name,",
      "order: section.order,",
      "...section.interpolate === undefined ? {} : { interpolate: section.interpolate },",
      "text: ({ scope, toolSet }) => {",
      "if (this.selectExecutor(scope) !== executor) return ''",
      "return typeof section.text === 'function' ? section.text(this.definitions(scope, toolSet)) : section.text",
      "if (scope === undefined) this.root = record",
      "else this.scoped.set(scope, record)",
      "record.executor = undefined",
      "}.bind(this), 'tools.setExecutor()')",
      "private selectExecutor(scope?: ScopeKey): ToolExecutor {",
      "let record: Registration | undefined",
      "for (const key of scopeChainOf(scope)) {",
      "record = this.scoped.get(key)",
      "if (record !== undefined) break",
      "record ??= this.root",
      "const executor = record?.executor",
      "if (executor === undefined) throw new ToolExecutorUnavailableError()",
      "return executor",
      "return this.selectExecutor(input.agent).execute(input)",
      "export * from './executor.ts'",
      "export { currentToolExecution } from './current-execution.ts'",
      "export { CodeRunFailedError } from './cc-executor.ts'",
      "export type { ToolPresentationMode } from './cc-executor.ts'",
      "export { CODE_DISPATCH_EVENT, CODE_DISPATCH_START_EVENT } from './types.ts'",
      "export type { CodeDispatchEventData, CodeDispatchStartEventData } from './types.ts'",
      "export {",
      "CC_TO_HARNESS_TOOLS,",
      "KNOWN_HARNESS_TOOLS,",
      "translateToolNames,",
      "ccToolAliases,",
      "ccCanonicalToolName,",
      "type ToolNameTranslationPolicy,",
      "} from './cc-names.ts'",
      "export type { JsonValue } from '@deepseek-ai/dsh-util-values'",
    ],
    upstreamOnly: [
      "import { Service } from '@deepseek-ai/cordis'",
      "import type { Context } from '@deepseek-ai/cordis'",
      "import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'",
      "import { ToolRegistryUnavailableError } from './registry.ts'",
      "import type { ToolRegistry, ToolBatchInput, ToolBatchResult } from './registry.ts'",
      "import { RUN_CODE_NAME, ToolCompositionError, ToolNotFoundError } from './contracts.ts'",
      "import type { ToolDefinition, ToolGuidance, ToolRestriction, ToolExecution, ToolGuard, ToolGuardDenial } from './contracts.ts'",
      "import { assertToolDefinition, collectToolCandidates, findToolCandidate, listToolCandidates, mergeToolCandidate, resolveToolCandidate, resolveToolList } from './entries.ts'",
      "import type { ToolCandidate, ToolSource } from './entries.ts'",
      "import type { ToolStep } from './step.ts'",
      "import { ToolExecutionPipeline } from './pipeline.ts'",
      "import { executeToolBatch } from './batch.ts'",
      "toolStep?: ToolStep",
      "interface ToolNames {",
      "readonly known: ReadonlySet<string>",
      "readonly restrictable: ReadonlySet<string>",
      "readonly tools: NamedEntries<ToolDefinition>",
      "return this.tools.isEmpty() && this.includes.isEmpty() && this.restrictions.isEmpty()",
      "candidates(scope: ScopeKey | undefined): Map<string, ToolCandidate> {",
      "return collectToolCandidates(this.tools.values(), this.includes.values(), scope)",
      "candidate(name: string, scope: ScopeKey | undefined): ToolCandidate | undefined {",
      "return findToolCandidate(this.tools.get(name), this.includes.values(), name, scope)",
      "names(): string[] {",
      "return [...this.tools.keys(), ...[...this.includes.values()].flatMap(source => source.getAll().map(tool => tool.name))]",
      "export class ToolsService extends Service implements ToolRegistry {",
      "mode: z.never().description('Removed. Mount a native or PTC root tool registry instead.'),",
      "maxParallelSubCalls: z.never().description('Moved to the PTC tool registry configuration.'),",
      "private readonly layers = new ScopedLayers(scope => new ToolLayer(scope), this.notifyChange)",
      "private readonly unscoped = {}",
      "private readonly guidanceTools = new Map<string, ToolDefinition[]>()",
      "get: (name, scope) => this.registered(name, scope),",
      "getAll: scope => listToolCandidates(this.visible(scope)),",
      "ctx.systemPrompt.tools(({ scope, toolStep }) => {",
      "const declared = toolStep !== undefined && toolStep.agent === scope",
      "? toolStep.declarations",
      ": this.getAll(scope)",
      "return {",
      "schemas: declared.map(definition => projectToolSchema(definition, false)),",
      "knownNames: [...new Set([...declared.map(definition => definition.name), ...this.names(scope).known])],",
      "register(tool: ToolDefinition): () => void {",
      "assertToolDefinition(tool)",
      "this.read(() => {",
      "const offered = findToolCandidate(undefined, this.ownLayer()?.includes.values() ?? [], tool.name, undefined)",
      "if (offered !== undefined) resolveToolCandidate(tool.name, mergeToolCandidate(offered, tool))",
      "const guidance = tool.guidance",
      "if (guidance === undefined) {",
      "return this.layers.effect(this.ctx, layer => layer.tools.insert(tool.name, tool), { label: 'tools.register()' })",
      "const section = guidance.section ?? `tool:${tool.name}`",
      "yield this.layers.effect(this.ctx, layer => layer.tools.insert(tool.name, tool), { label: 'tools.register()' })",
      "const tools = this.guidanceTools.get(section) ?? []",
      "this.guidanceTools.set(section, tools)",
      "tools.push(tool)",
      "tools.splice(tools.indexOf(tool), 1)",
      "if (tools.length === 0) this.guidanceTools.delete(section)",
      "name: section,",
      "order: this.ctx.systemPrompt.getSectionOrder(guidance.order),",
      "interpolate: false,",
      "...guidance.retirement === undefined ? {} : { retirement: guidance.retirement },",
      "text: context => this.guidanceText(tools, guidance, context),",
      "}.bind(this), 'tools.register()')",
      "private guidanceText(tools: readonly ToolDefinition[], guidance: ToolGuidance, context: AssembleContext): string {",
      "const available = new Set(tools.filter(tool => this.registered(tool.name, context.scope) === tool).map(tool => tool.name))",
      "if (available.size === 0) return ''",
      "return typeof guidance.text === 'string' ? guidance.text : guidance.text([...available].sort())",
      "include(registry: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {",
      "resolveToolCandidate(name, findToolCandidate(layer?.tools.get(name), sources, name, undefined))",
      "throw new Error(`tools.restrict() cannot name reserved PTC program entry \"${RUN_CODE_NAME}\"; restrict the tools programs call instead`)",
      "const known = this.names(scope).restrictable",
      "const unknown = (allow ?? []).filter(name => !known.has(name))",
      "throw new Error(`tools.restrict() names unknown inherited tool${unknown.length > 1 ? 's' : ''} ${unknown.map(n => `\"${n}\"`).join(', ')}; known inherited tools: ${[...known].sort().join(', ') || '(none)'}`)",
      "return this.layers.effect(this.ctx, layer => layer.restrictions.append(compiled), { label: 'tools.restrict()' })",
      "private visible(scope: ScopeKey | undefined): Map<string, ToolCandidate> {",
      "return this.read(() => {",
      "const layers = this.layers.chainLayers(scope)",
      "const own = this.layers.peek(scope)",
      "const inherited = this.layers.global.candidates(scope)",
      "for (const layer of layers) {",
      "if (layer === own) continue",
      "for (const [name, candidate] of layer.candidates(scope)) inherited.set(name, candidate)",
      "const visible = new Map<string, ToolCandidate>()",
      "for (const [name, candidate] of inherited) {",
      "if (layers.every(layer => layer.admits(name))) visible.set(name, candidate)",
      "for (const [name, candidate] of own?.candidates(scope) ?? []) visible.set(name, candidate)",
      "private names(scope: ScopeKey | undefined): ToolNames {",
      "const restrictable = new Set(inheritedLayers.flatMap(layer => layer.names()))",
      "return { restrictable, known: new Set([...restrictable, ...own?.names() ?? []]) }",
      "private registered(name: string, scope: ScopeKey | undefined): ToolDefinition | undefined {",
      "return resolveToolCandidate(name, this.read(() => {",
      "const owned = own?.candidate(name, scope)",
      "if (owned !== undefined) return owned",
      "if (!layers.every(layer => layer.admits(name))) return undefined",
      "for (const layer of layers.toReversed()) {",
      "const inherited = layer.candidate(name, scope)",
      "if (inherited !== undefined) return inherited",
      "return this.layers.global.candidate(name, scope)",
      "}))",
      "get(name: string, scope?: ScopeKey): ToolDefinition | undefined {",
      "return this.callRoot(() => this.selectRoot(scope).get(name, scope))",
      "return this.callRoot(() => resolveToolList(this.selectRoot(scope).getAll(scope)))",
      "const key = scope ?? this.unscoped",
      "private selectRoot(scope?: ScopeKey): ToolRegistry {",
      "const record = [...scopeChainOf(scope), this.unscoped].map(key => this.roots.get(key)).find(found => found !== undefined)",
      "const registry = record?.registry",
      "if (registry === undefined) throw new ToolRegistryUnavailableError()",
      "return registry",
      "const root = this.selectRoot(input.agent)",
      "const pipeline = new ToolExecutionPipeline(this.ctx, {",
      "get: (name, scope, toolStep) => {",
      "const entry = this.callRoot(() => root.get(name, scope))",
      "return entry !== undefined && (toolStep?.declares(entry) ?? true) ? entry : undefined",
      "reject: (exec) => {",
      "if (this.callRoot(() => root.get(exec.name, exec.agent)) !== undefined) return undefined",
      "if (this.registered(exec.name, exec.agent) === undefined) return undefined",
      "const callable = exec.toolStep === undefined",
      "? this.callRoot(() => root.getAll(exec.agent))",
      ": exec.toolStep.declarations.filter(entry => this.callRoot(() => root.get(entry.name, exec.agent)) === entry)",
      "return new ToolNotFoundError(exec.name, [...new Set(callable.map(entry => entry.name))])",
      "return executeToolBatch(input, pipeline)",
      "function inclusionCycle(): ToolCompositionError {",
      "return new ToolCompositionError('tool registry inclusion cycle reaches ctx.tools')",
      "export type { ToolStep } from './step.ts'",
      "export type { AgentToolRegistry } from './agent-tools.ts'",
      "export type { NativeToolRegistry } from './native-registry.ts'",
    ],
  },
  'src/json-schema.ts': {
    why: "D2.1 — `$schema`-dialect annotation tolerance and the json-schema-value.ts extraction (see EXTRACTED_FILES)",
    forkOnly: [
      "$schema?: string",
      "const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples',",
      "'$schema'])",
      "export const SCHEMA_TYPES: readonly JsonSchemaType[] = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']",
      "export function isJsonNumber(value: unknown): value is number {",
      "if (Object.hasOwn(node, '$schema') && typeof node.$schema !== 'string') {",
      "violations.push(`${path}.$schema must be a string`)",
      "export { validateJsonSchemaValue } from './json-schema-value.ts'",
    ],
    upstreamOnly: [
      "const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples'])",
      "const SCHEMA_TYPES: readonly JsonSchemaType[] = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']",
      "function isJsonNumber(value: unknown): value is number {",
    ],
  },
  'src/pipeline.ts': {
    why: "D2.1 — the fork rewrites the model-facing approval-seam denial copy (ask-reason hygiene + guidance tails), a documented divergence carried across every harness bump; the rc.5 ApprovalError structured identity IS folded — every fork denial is wrapped in upstream's approvalDenial, only the reason copy diverges; D1 (executor reliability) moves the denial-copy helpers and the ASK_*_GUIDANCE constants into fork-only ask-guidance.ts (re-imported below, one prefix per import line) and adds the delegated-session structured deny to serviceAsk",
    forkOnly: [
      "import { askRaisedClause, ASK_CHANNEL_GUIDANCE, ASK_DENIAL_GUIDANCE, sanitizeAskReason } from './ask-guidance.ts'",
      "import { approvalPolicyIsNever, isDelegatedSession, subagentAskGuidance } from './ask-guidance.ts'",
      "import { TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH, ToolNotFoundError, ToolOutputError } from './contracts.ts'",
      "import type { ResolvedToolSet, ToolDefinition, ToolExecutionInput, ToolExecutionMode, ToolExecution, ToolRunContext, ToolExecutionResult, ToolExecutionSuccess, ToolErrorInfo, ToolExecutionToken, PreToolDecision, PostToolDecision } from './contracts.ts'",
      "get?(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined",
      "reject?(name: string, nested: boolean): Error | undefined",
      "constructor(private readonly ctx: Context, private readonly source: ToolExecutionSource = {}) {",
      "private get(name: string, scope: ScopeKey | undefined, toolSet: ResolvedToolSet | undefined): ToolDefinition | undefined {",
      "return this.source.get === undefined",
      "? this.tools.executable(name, scope, toolSet)",
      ": this.source.get(name, scope, toolSet)",
      "private resolveExecution(",
      "name: string, scope: ScopeKey | undefined, nested: boolean, toolSet: ResolvedToolSet | undefined,",
      "): ToolDefinition | undefined {",
      "const tool = this.get(name, scope, toolSet)",
      "return tool !== undefined && this.source.reject?.(name, nested) === undefined ? tool : undefined",
      "const tool = this.resolveExecution(exec.name, exec.agent, exec.parent !== undefined, exec.toolSet)",
      "const agent = exec.agent",
      "const visible = this.get(name, agent, exec.toolSet)",
      "const rejection = visible === undefined ? undefined : this.source.reject?.(name, parent !== undefined)",
      "const rejected = rejection !== undefined",
      "...exec.toolSet !== undefined ? { toolSet: exec.toolSet } : {},",
      "const finalizerFor = (): ToolDefinition['finalizeContent'] | undefined =>",
      "rejected && !signal.aborted ? undefined : capturedFinalizer",
      "this.contentFinalizers.set(execution, finalizerFor())",
      "if (!rejected) this.contentProjectors.set(execution, capturedProjector)",
      "if (rejected) {",
      "if (signal.aborted) {",
      "return { kind: 'final-result', exec: execution, result: toolAbortedBeforeDispatchResult() }",
      "return {",
      "kind: 'final-result',",
      "exec: execution,",
      "result: toolErrorResult(rejection),",
      "if (!tool) throw new ToolNotFoundError(exec.name)",
      "return { kind: 'final-result', result: toolErrorResult(error) }",
      "exec: ToolExecution,",
      "ask: Extract<PreToolDecision, { kind: 'ask' }>,",
      "if (isDelegatedSession(exec.agent)) {",
      "return { decision: approvalDenial(subagentAskGuidance(exec.name, ask.reason), APPROVAL_UNAVAILABLE), approvalCancelled: false }",
      "const reason = ask.reason === undefined",
      "? `tool \"${exec.name}\" requires approval (not yet supported)`",
      ": sanitizeAskReason(ask.reason)",
      "decision: approvalDenial(`${reason}. ${ASK_CHANNEL_GUIDANCE}`, APPROVAL_UNAVAILABLE),",
      "decision: approvalDenial(`tool \"${exec.name}\" requires approval, but the call has no agent to route it through${askRaisedClause(ask)}. ${ASK_CHANNEL_GUIDANCE}`, APPROVAL_UNAVAILABLE),",
      "decision: approvalDenial(this.unattendedAskDeny(exec, ask) ?? `the user rejected tool \"${exec.name}\"${askRaisedClause(ask)}. ${ASK_DENIAL_GUIDANCE}`, APPROVAL_REJECTED),",
      "decision: approvalDenial(this.unattendedAskDeny(exec, ask) ?? `tool \"${exec.name}\" requires approval, but no approval channel is available${askRaisedClause(ask)}. ${ASK_CHANNEL_GUIDANCE}`, APPROVAL_UNAVAILABLE),",
      "private unattendedAskDeny(",
      "): string | undefined {",
      "if (agent === undefined || !isDelegatedSession(agent)) return undefined",
      "return approvalPolicyIsNever(agent.session.snapshotEvents())",
      "? subagentAskGuidance(exec.name, ask.reason)",
      ": undefined",
      "if (tool === undefined) throw new ToolNotFoundError(exec.name)",
      "const replaced = this.createSuccessResult(exec, tool, decision.value)",
      "const normalized = this.createSuccessResult(exec, tool, result.value)",
      "export { executeToolBatch } from './batch.ts'",
    ],
    upstreamOnly: [
      "import { TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH, ToolCompositionError, ToolNotFoundError, ToolOutputError } from './contracts.ts'",
      "import type { ToolStep } from './step.ts'",
      "import type { ToolDefinition, ToolExecutionInput, ToolExecutionMode, ToolExecution, ToolRunContext, ToolExecutionResult, ToolExecutionSuccess, ToolErrorInfo, ToolExecutionToken, PreToolDecision, PostToolDecision } from './contracts.ts'",
      "get(name: string, scope: ScopeKey | undefined, toolStep: ToolStep | undefined): ToolDefinition | undefined",
      "reject?(exec: ToolExecutionInput): Error | undefined",
      "constructor(private readonly ctx: Context, private readonly source: ToolExecutionSource) {",
      "private resolveExecution(exec: ToolExecutionInput): ToolDefinition | undefined {",
      "return this.source.get(exec.name, exec.agent, exec.toolStep)",
      "private lookup<T>(call: Pick<ToolExecutionInput, 'name' | 'callId' | 'agent'>, lookup: () => T): T {",
      "try {",
      "return lookup()",
      "} catch (error: unknown) {",
      "if (!(error instanceof ToolCompositionError)) throw error",
      "const caller = call.agent === undefined ? '' : ` from Agent ${call.agent.id}`",
      "this.ctx.logger.warn(`tool \"${call.name}\" (call ${call.callId}${caller}) cannot run: ${error.message}`)",
      "throw new ToolCompositionError(`tool \"${call.name}\" cannot run because it is misconfigured in this environment; do not retry it; use another tool or tell the user`)",
      "private capturedDefinition(exec: ToolExecution): ToolDefinition {",
      "const definition = this.dispatchedDefinition(exec)",
      "if (this.lookup(exec, () => this.resolveExecution(exec)) !== definition) throw new ToolNotFoundError(exec.name)",
      "return definition",
      "private dispatchedDefinition(exec: ToolExecution): ToolDefinition {",
      "const definition = exec.definition",
      "if (definition === undefined) throw new ToolNotFoundError(exec.name)",
      "const tool = this.resolveExecution(exec)",
      "let visible: ToolDefinition | undefined",
      "let refusal: { readonly error: unknown } | undefined",
      "const call = { name, callId, ...agent !== undefined ? { agent } : {} }",
      "visible = this.lookup(call, () => this.source.get(name, agent, exec.toolStep))",
      "const rejection = this.lookup(call, () => this.source.reject?.(exec))",
      "if (rejection !== undefined) refusal = { error: rejection }",
      "refusal = { error }",
      "if (refusal !== undefined) visible = undefined",
      "...exec.toolStep !== undefined ? { toolStep: exec.toolStep } : {},",
      "...visible !== undefined ? { definition: visible } : {},",
      "this.contentFinalizers.set(execution, capturedFinalizer)",
      "if (refusal !== undefined) {",
      "const result = signal.aborted ? toolAbortedBeforeDispatchResult() : toolErrorResult(refusal.error)",
      "return { kind: 'final-result', exec: execution, result }",
      "this.contentProjectors.set(execution, capturedProjector)",
      "const state = this.cancellationStates.get(exec)",
      "if (state === undefined) throw new Error('tool registry scheduler invariant violated: missing cancellation state')",
      "const tool = this.capturedDefinition(exec)",
      "return { kind: 'final-result', result: this.wrapperFailureResult(exec, error) }",
      "private wrapperFailureResult(exec: ToolRunContext, error: unknown): ToolExecutionResult {",
      "if (!isAborted(state.callerSignal) || !isUnclassifiedCancellation(error, state.callerSignal)) return toolErrorResult(error)",
      "return toolErrorResult(error, { name: 'AbortError', code: state.bodyInvoked ? TOOL_ABORTED : TOOL_ABORTED_BEFORE_DISPATCH })",
      "decision: approvalDenial(ask.reason ?? `tool \"${exec.name}\" requires approval (not yet supported)`, APPROVAL_UNAVAILABLE),",
      "decision: approvalDenial(`tool \"${exec.name}\" requires approval, but the call has no agent to route it through`, APPROVAL_UNAVAILABLE),",
      "decision: approvalDenial(`the user rejected tool \"${exec.name}\"`, APPROVAL_REJECTED),",
      "decision: approvalDenial(`tool \"${exec.name}\" requires approval, but no approval channel is available`, APPROVAL_UNAVAILABLE),",
      "const replaced = this.createSuccessResult(exec, this.dispatchedDefinition(exec), decision.value)",
      "const normalized = this.createSuccessResult(exec, this.dispatchedDefinition(exec), result.value)",
      "export { DEFAULT_MAX_PARALLEL_TOOL_CALLS, executeToolBatch } from './batch.ts'",
      "export { ToolEntries } from './entries.ts'",
      "export { ToolStep } from './step.ts'",
      "export { NativeToolRegistry } from './native-registry.ts'",
      "export { AgentToolRegistry } from './agent-tools.ts'",
    ],
  },
  'src/registry.ts': {
    why: "harness 0.2.3-alpha.3 (scoped tool registries): the fork adopts the registry composition contract (root selection, inclusions, cycle guards) while keeping its externally-owned executor",
    forkOnly: [
      "import type { ToolDefinition } from './contracts.ts'",
      "export type ToolSource = Pick<ToolRegistry, 'get' | 'getAll'>",
      "type Candidate = ToolDefinition | ToolDefinition[]",
      "export class ToolCompositionError extends HarnessError {",
      "constructor(message: string) {",
      "super(message, 'INVALID_TOOL_COMPOSITION')",
      "this.name = 'ToolCompositionError'",
      "export function inclusionCycle(): ToolCompositionError {",
      "return new ToolCompositionError('tool registry inclusion cycle reaches ctx.tools')",
      "function summaryLine(description: string): string {",
      "return description.split('\\n')[0] ?? ''",
      "export function ambiguousTool(name: string, definitions: readonly ToolDefinition[]): ToolCompositionError {",
      "const described = definitions.map(definition => JSON.stringify(summaryLine(definition.description))).join(', ')",
      "return new ToolCompositionError(`tool \"${name}\" has several definitions in the place that decides it: ${described}`)",
      "export function mergeCandidate(existing: Candidate | undefined, definition: ToolDefinition): Candidate {",
      "if (existing === undefined) return definition",
      "if (Array.isArray(existing)) {",
      "if (!existing.includes(definition)) existing.push(definition)",
      "return existing",
      "return existing === definition ? existing : [existing, definition]",
      "export function resolveCandidate(name: string, candidate: Candidate | undefined): ToolDefinition | undefined {",
      "if (candidate === undefined) return undefined",
      "if (Array.isArray(candidate)) throw ambiguousTool(name, candidate)",
      "return candidate",
      "export function findIncluded(name: string, own: ToolDefinition | undefined, sources: Iterable<ToolSource>, scope: ScopeKey | undefined): Candidate | undefined {",
      "let found: Candidate | undefined = own",
      "for (const source of sources) {",
      "const definition = source.get(name, scope)",
      "if (definition !== undefined) found = mergeCandidate(found, definition)",
      "return found",
      "export function resolveToolList(definitions: readonly ToolDefinition[]): ToolDefinition[] {",
      "const byName = new Map<string, Candidate>()",
      "for (const definition of definitions) byName.set(definition.name, mergeCandidate(byName.get(definition.name), definition))",
      "return [...byName].map(([name, candidate]) => resolveCandidate(name, candidate)!)",
    ],
    upstreamOnly: [
      "import type { ToolCallBlock, ToolCallId } from '@deepseek-ai/dsh-llm'",
      "import type { Agent } from '@deepseek-ai/dsh-agent'",
      "import type { UserMessage } from '@deepseek-ai/dsh-session'",
      "import type { ToolDefinition, ToolExecutionResult } from './contracts.ts'",
      "import type { ToolStep } from './step.ts'",
      "export interface ToolBatchInput {",
      "readonly calls: readonly ToolCallBlock[]",
      "readonly signal: AbortSignal",
      "readonly maxParallelToolCalls?: number",
      "readonly agent?: Agent",
      "readonly toolStep?: ToolStep",
      "readonly log?: {",
      "readonly turn: number",
      "readonly step: number",
      "export interface ToolCallResult {",
      "readonly callId: ToolCallId",
      "readonly result: ToolExecutionResult",
      "export interface ToolBatchResult {",
      "readonly results: readonly ToolCallResult[]",
      "readonly additionalContexts: readonly UserMessage[]",
      "readonly concluded: boolean",
      "export class ToolBatchExecutionError extends Error {",
      "constructor(cause: unknown, readonly partial: ToolBatchResult) {",
      "super('Tool batch execution failed', { cause })",
      "this.name = 'ToolBatchExecutionError'",
    ],
  },
  'src/schema.ts': {
    why: "follows the batch-type move (registry.ts upstream, executor.ts in the fork)",
    forkOnly: [
      "import type { ToolDefinition, ToolExecution, ToolExecutionResult, ToolRunContext, ToolResult } from './contracts.ts'",
    ],
    upstreamOnly: [
      "import type { ToolDefinition, ToolExecution, ToolExecutionResult, ToolGuidance, ToolRunContext, ToolResult } from './contracts.ts'",
      "readonly guidance?: ToolGuidance",
      "...(options.guidance !== undefined ? { guidance: options.guidance } : {}),",
    ],
  },
}

/**
 * UPSTREAM_LAG — upstream capabilities deliberately NOT ported into the fork
 * yet, declared per file with the upstream commits that introduced them and an
 * exact digest of the upstream-only code lines they account for.
 *
 * This is a SHRINK-ONLY ratchet, the same idiom as `check:size`'s baseline: the
 * gate still fails on ANY change to the residual delta (a new upstream line, or
 * a line swapped for another), so a further harness bump cannot slip through
 * unreviewed. Folding part of the lag requires re-reviewing the upstream delta
 * and re-baselining the digest downward; the assertion message prints the exact
 * residual lines to make that review cheap.
 *
 * Every `introducedBy` commit must exist in the harness checkout, so the
 * declaration is bound to real upstream history rather than to prose.
 *
 * Why the lag exists (0.3.0-alpha.1): upstream turned tool execution into a
 * remote-execution-host feature — `ToolHostId` / `ToolHostMode` /
 * `ToolHostTarget`, an exec-host registry per scope with host-switch selection
 * (`ToolsService.setHosts`, `selectBaseRoot`), `HostUnsupportedError` /
 * `HostUnavailableError`, and a restructured pipeline call path that carries the
 * resolved host through `ToolExecutionInput.parent` and the `args` value/error
 * union. Porting it means adopting the exec-host subsystem (its registry
 * service, `list_host`, and the bound/explicit/independent execution modes),
 * which is a feature port in its own right — tracked as a follow-up, not folded
 * into a pin-adaptation change.
 */
const UPSTREAM_LAG: Record<
  string,
  { why: string, introducedBy: readonly string[], lines: number, sha: string, forkLines?: number, forkSha?: string }
> = {
  'src/contracts.ts': {
    why: 'tool execution hosts: ToolHostId/ToolHostMode/ToolHostTarget, HostUnsupportedError/HostUnavailableError, and the host-carrying ToolCallParent/ToolExecutionInput',
    introducedBy: ['f4a6cb3993', '22c8b4a843', 'c753c36ca1'],
    lines: 23,
    sha: 'ed2ae8eac07a9452',
    forkLines: 2,
    forkSha: '8b040553fd0f5cb9',
  },
  'src/error-codes.ts': {
    why: 'the HOST_UNSUPPORTED / HOST_UNAVAILABLE codes of the execution-host errors',
    introducedBy: ['f4a6cb3993', 'c753c36ca1'],
    lines: 2,
    sha: '0153aaac657aa83d',
  },
  'src/index.ts': {
    why: 'the per-scope exec-host registry (setHosts, selectBaseRoot) and the host-aware root selection in lookups and includes',
    introducedBy: ['f4a6cb3993', 'c753c36ca1'],
    lines: 21,
    sha: 'c45e9bf1443a2eb1',
  },
  'src/pipeline.ts': {
    why: 'host resolution and enforcement in the call path (resolveCallHost, HostUnsupportedError on a non-bound tool), the upstream errorMessage helper, and the args value/error union the host path threads',
    introducedBy: ['f4a6cb3993', '22c8b4a843', 'aad1caba46'],
    lines: 41,
    sha: '62adc28e363ad5bb',
    forkLines: 14,
    forkSha: 'e2a4b4746c0d5a68',
  },
  'src/schema.ts': {
    why: "the declarable `host` mode on ToolDefinition/ToolSpec (beside the `guidance` field the fork already carries)",
    introducedBy: ['a6ed4eae37', '22c8b4a843'],
    lines: 3,
    sha: '81ad4f76bb5a334c',
  },
}

/** Digest of an empty line multiset (the value of a declaration with no fork-side residual). */
const EMPTY_SHA = 'e3b0c44298fc1c14'


/**
 * Assert each named upstream commit exists in the harness checkout. CI checks
 * the sibling repository out at depth 1, so history is legitimately absent
 * there: the check is skipped on a shallow clone (the digest ratchet above does
 * not depend on it) and enforced wherever the history is present — which is
 * where the diff review happens.
 */
function assertCommitsPresent(key: string, refs: readonly string[]): void {
  const shallow = spawnSync('git', ['-C', HARNESS, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' })
  if (shallow.status !== 0 || shallow.stdout.trim() === 'true') return
  for (const ref of refs) {
    const probe = spawnSync('git', ['-C', HARNESS, 'cat-file', '-e', `${ref}^{commit}`], { encoding: 'utf8' })
    expect(probe.status, `UPSTREAM_LAG ${key} names ${ref}, which is not a commit in ${HARNESS}`).toBe(0)
  }
}

/** Vendored file → fork-only module(s) whose code lines cover its upstream-only lines (an extraction). */
const EXTRACTED_FILES: Record<string, string[]> = {
  // Upstream inlines the value validator; the fork carries it in its own module
  // and re-exports it, so every inline upstream line must exist there verbatim.
  'src/json-schema.ts': ['json-schema-value.ts'],
}

describe('tools fork drift (harness 0.2.2-rc.1)', () => {
  it('vendors exactly the documented file set', () => {
    const forkFiles = readdirSync(FORK_SRC).filter(name => name.endsWith('.ts')).sort()
    const expected = [...PAIRS.map(name => `${name}.ts`), ...FORK_ONLY_FILES].sort()
    expect(forkFiles).toEqual(expected)
  })

  it.each(PAIRS)('%s.ts differs from upstream only by its documented delta', (name) => {
    const forkPath = join(FORK_SRC, `${name}.ts`)
    const upstreamPath = upstreamSrc(`${name}.ts`)
    expect(existsSync(upstreamPath), `missing upstream ${name}.ts — the checkout is not at the pin`).toBe(true)
    const key = `src/${name}.ts`
    const allowance = DRIFT_ALLOWANCE[key] ?? { why: 'no delta', forkOnly: [], upstreamOnly: [] }
    const forkMultiset = codeLines(forkPath)
    const upstreamMultiset = codeLines(upstreamPath)
    const extracted = new Map<string, number>()
    for (const extraFile of EXTRACTED_FILES[key] ?? []) {
      for (const [line, count] of codeLines(join(FORK_SRC, extraFile))) {
        extracted.set(line, (extracted.get(line) ?? 0) + count)
      }
    }
    const forkOnly = uncovered(forkMultiset, upstreamMultiset, allowance.forkOnly)
    const upstreamOnly = uncovered(upstreamMultiset, forkMultiset, allowance.upstreamOnly, extracted)
    // Both sides are exact; the declared lag is a shrinking baseline, not a budget.
    const lag = UPSTREAM_LAG[key]
    if (lag === undefined) {
      expect({ why: allowance.why, forkOnly }).toEqual({ why: allowance.why, forkOnly: [] })
      expect({ why: allowance.why, upstreamOnly }).toEqual({ why: allowance.why, upstreamOnly: [] })
      return
    }
    // A declaration that stopped describing reality must be lowered, never widened.
    const forkSha = createHash('sha256').update([...forkOnly].sort().join('\n')).digest('hex').slice(0, 16)
    expect(
      { lines: forkOnly.length, sha: forkSha },
      `${key}: the fork-side residual changed. ${lag.why} declared ${lag.forkLines ?? 0} line(s) `
        + `(sha ${lag.forkSha ?? EMPTY_SHA}); the fork now develops ${forkOnly.length} (sha ${forkSha}). `
        + `Residual fork-only lines:\n${forkOnly.map(line => `  ${line}`).join('\n')}`,
    ).toEqual({ lines: lag.forkLines ?? 0, sha: lag.forkSha ?? EMPTY_SHA })
    const sha = createHash('sha256').update([...upstreamOnly].sort().join('\n')).digest('hex').slice(0, 16)
    expect(
      { lines: upstreamOnly.length, sha },
      `${key}: the upstream delta changed. ${lag.why} declared ${lag.lines} line(s) of lag `
        + `(sha ${lag.sha}); the checkout now develops ${upstreamOnly.length} (sha ${sha}). `
        + 'Re-review the upstream delta, fold what is mechanical, then lower the declaration (shrink-only). '
        + `Residual upstream-only lines:\n${upstreamOnly.map(line => `  ${line}`).join('\n')}`,
    ).toEqual({ lines: lag.lines, sha: lag.sha })
    assertCommitsPresent(key, lag.introducedBy)
  })
})
