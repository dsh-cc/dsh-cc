/**
 * Source resolution, inline-meta handling, and async launch for the
 * CC-parity `workflow` tool (plan §3.2–§3.5). Precedence is
 * `scriptPath > script > name`, matching CC documentation verbatim. The
 * handler performs the synchronous prefix and returns immediately: the
 * launch receipt mirrors CC's documented `WorkflowOutput` subset.
 * @module @dsh-cc/tool-workflow/launch
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { WorkflowEngine, WorkflowRun, WorkflowRunId } from '@deepseek-ai/dsh-workflow'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { extractInlineMeta } from './meta-extract.ts'
import type { CcWorkflowRunRegistry } from './registry.ts'
import { resumeJournalGoneError } from './registry.ts'
import type { ToolWorkflowRunSource } from './types.ts'

/** Model-facing parameters (all optional at the schema level; validated here). */
export interface WorkflowToolParams {
  script?: string
  name?: string
  scriptPath?: string
  args?: unknown
  /** Transitional compat with the harness form; mutually exclusive with an inline meta block. */
  meta?: { name: string; description: string }
  /** Accepted and ignored, mirroring CC (the script's meta block sets the title). */
  title?: string
  /** Accepted and ignored, mirroring CC. */
  description?: string
  /** Resume one of this session's earlier runs by runId (same-session replay; see the tool description). */
  resumeFromRunId?: string
  [key: string]: unknown
}

/** The documented `async_launched` receipt subset (CC `WorkflowOutput`). */
export interface WorkflowLaunchReceipt {
  status: 'async_launched'
  taskId?: string
  taskType?: 'local_workflow'
  workflowName?: string
  runId?: string
  summary?: string
  warning?: string
  error?: string
}

/** The leading meta-block contract quoted in refusals (see `meta-extract.ts`). */
export const META_FORM_PLACEHOLDER = 'export const meta = { name, description }'

const ALLOWED_KEYS = ['script', 'name', 'scriptPath', 'args', 'meta', 'title', 'description', 'resumeFromRunId'] as const

/** Refusal text for any key outside the documented table. */
export function unknownKeyRefusal(key: string): string {
  return `workflow: unknown option "${key}" (allowed: ${ALLOWED_KEYS.join(', ')})`
}

/** Both-meta ambiguity error (plan §3.2: the file's inline meta wins nothing by dispute). */
export const BOTH_META_REFUSAL =
  'workflow: both an inline `export const meta` block and the transitional `meta` parameter were supplied — they are mutually exclusive; keep exactly one'

/**
 * Which directory legs saved-workflow discovery consults. `'project-first'`
 * (the default) is today's launch-relative project directory shadowing the
 * user directory; `'user-only'` (the web configuration) suppresses the
 * project/launch-directory leg entirely, so a launch directory contributes
 * nothing to listing OR to named execution.
 */
export type ProjectDiscovery = 'project-first' | 'user-only'

/** One discovery leg: the directory plus the run-source identity it produces. */
interface SavedWorkflowDir {
  readonly dir: string
  readonly source: 'project-saved' | 'user-saved'
}

/**
 * The saved-workflow discovery legs in lookup order — project first by
 * default, so `<cwd>/.claude/workflows` shadows the user workflows directory
 * on a name collision. The one rule for saved-workflow lookup, shared by the
 * tool's `name` resolution (`resolveScriptSource`) and the session-start
 * `/<name>` command scan (`commands.ts`), per plan §3.1's structural one-rule.
 * `discovery: 'user-only'` drops the project leg from the returned set, which
 * is what makes the knob govern execution as well as listing.
 * @param cwd - the session/launch directory the project leg is rooted at.
 * @param discovery - which legs contribute (default: today's project-first).
 * @returns the legs, each tagged with the run source it resolves to.
 */
export function savedWorkflowEntries(cwd: string, discovery: ProjectDiscovery = 'project-first'): SavedWorkflowDir[] {
  const user = { dir: join(resolveDshHome(), 'workflows'), source: 'user-saved' as const }
  if (discovery === 'user-only') return [user]
  return [{ dir: join(cwd, '.claude', 'workflows'), source: 'project-saved' as const }, user]
}

/**
 * The saved-workflow directories in lookup order (see
 * {@link savedWorkflowEntries} for the knob's effect).
 * @param cwd - the session/launch directory the project leg is rooted at.
 * @param discovery - which legs contribute (default: today's project-first).
 * @returns the directories, project first unless the project leg is suppressed.
 */
export function savedWorkflowDirs(cwd: string, discovery: ProjectDiscovery = 'project-first'): string[] {
  return savedWorkflowEntries(cwd, discovery).map(entry => entry.dir)
}

/**
 * Resolve the script source by precedence; a miss on `name` lists the probed
 * directories. `discovery` narrows the directories `name` probes (see
 * {@link savedWorkflowEntries}); `scriptPath` and inline `script` are explicit
 * and unaffected by it.
 * @param params - the model-facing tool parameters.
 * @param cwd - the session cwd resolving relative paths and the project leg.
 * @param discovery - which saved-workflow legs contribute (default project-first).
 */
export function resolveScriptSource(
  params: WorkflowToolParams,
  cwd: string,
  discovery: ProjectDiscovery = 'project-first',
): { script: string; source: ToolWorkflowRunSource; fileName?: string } {
  if (typeof params.scriptPath === 'string' && params.scriptPath.length > 0) {
    // An arbitrary path relative to the session cwd; a file-policy denial
    // surfaces verbatim (same posture as the `read` tool).
    const path = isAbsolute(params.scriptPath) ? params.scriptPath : resolve(cwd, params.scriptPath)
    const script = readFileSync(path, 'utf8')
    return { script, source: 'scriptPath', fileName: params.scriptPath }
  }
  if (typeof params.script === 'string' && params.script.length > 0) {
    return { script: params.script, source: 'inline' }
  }
  if (typeof params.name === 'string' && params.name.length > 0) {
    const safeName = params.name.replaceAll('..', '').replaceAll('/', '')
    const legs = savedWorkflowEntries(cwd, discovery)
    const probed = legs.map(leg => join(leg.dir, `${safeName}.js`))
    for (const [index, leg] of legs.entries()) {
      try {
        return { script: readFileSync(probed[index]!, 'utf8'), source: leg.source, fileName: safeName }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    throw new Error(
      `workflow: no saved workflow named "${params.name}" — probed ${probed.join(' and ')} ` +
      '(save it first with the write tool: project `.claude/workflows/<name>.js` or the user workflows directory)',
    )
  }
  throw new Error('workflow: one of scriptPath, script, or name is required (precedence scriptPath > script > name)')
}

export interface LaunchDeps {
  engine: WorkflowEngine
  registry: CcWorkflowRunRegistry
  maxResultChars: number
  /** Log-grade sink for the saved-name disagreement note. */
  warn?: (message: string) => void
  /** Which saved-workflow legs `name` resolution probes (default project-first). */
  projectDiscovery?: ProjectDiscovery
}

export interface LaunchExec {
  agent: Agent
  signal?: AbortSignal
  /** The harness tool-execution token; undefined = top-level call (drives durable-event recording). */
  parent?: unknown
}

/**
 * The synchronous launch prefix shared by the tool body and the scripted
 * tests: resolve source, extract meta, start the engine, register the run,
 * and return the documented receipt. `engine.start` throwing synchronously
 * on meta/parse failure yields CC's documented no-start receipt
 * `{status: "async_launched", error}` with no `taskId` (no task was
 * registered; semantically forced, not faked).
 */
export function startWorkflowRun(deps: LaunchDeps, params: WorkflowToolParams, exec: LaunchExec): WorkflowLaunchReceipt {
  for (const key of Object.keys(params)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) throw new Error(unknownKeyRefusal(key))
  }
  // Resume seam: validate synchronously and read the journal text in the SAME
  // tick (TOCTOU absorption, design §3.2); a vanished file surfaces as the
  // structured "journal gone" refusal, never a raw fs error.
  let resumeOf: WorkflowRunId | undefined
  let journalText: string | undefined
  if (params.resumeFromRunId !== undefined) {
    if (typeof params.resumeFromRunId !== 'string' || params.resumeFromRunId.length === 0) {
      throw new Error('workflow: resumeFromRunId must be a non-empty runId string')
    }
    const projection = deps.registry.validateResume(params.resumeFromRunId)
    try {
      journalText = readFileSync(projection.journalPath, 'utf8')
    } catch {
      throw resumeJournalGoneError(params.resumeFromRunId)
    }
    resumeOf = params.resumeFromRunId as WorkflowRunId
  }
  const cwd = exec.agent.session.header.cwd ?? process.cwd()
  // Under `user-only` the launch directory contributes no saved workflow, so
  // named execution resolves through the SAME set the `/<name>` scan mounted —
  // a same-name project file can never shadow the user entry that advertised it.
  const { script, source, fileName } = resolveScriptSource(params, cwd, deps.projectDiscovery)

  let body: string
  let meta: unknown
  if (source === 'inline') {
    const extracted = extractInlineMeta(script)
    if (!extracted.ok) {
      if (extracted.missing && params.meta !== undefined) {
        // Legal combination: `script` + `meta` param and no inline block.
        body = script
        meta = params.meta
      } else {
        return { status: 'async_launched', error: extracted.error }
      }
    } else {
      if (params.meta !== undefined) throw new Error(BOTH_META_REFUSAL)
      body = extracted.body
      meta = extracted.meta
    }
  } else {
    // `name`/`scriptPath` alone: the file carries its own inline meta; a
    // `meta` param on this path is the both-meta ambiguity error.
    if (params.meta !== undefined) throw new Error(BOTH_META_REFUSAL)
    const extracted = extractInlineMeta(script)
    if (!extracted.ok) return { status: 'async_launched', error: extracted.error }
    body = extracted.body
    meta = extracted.meta
  }

  const typedMeta = meta as { name: string; description: string }

  // Saved-name disagreement: file name governs lookup, meta name governs
  // display; surfaced as the receipt's `warning` field plus a log-grade note.
  let warning: string | undefined
  if (fileName !== undefined && typedMeta.name !== fileName.replace(/\.js$/, '')) {
    warning = `workflow: the script's meta name "${typedMeta.name}" disagrees with its file name "${fileName}" (file name governs lookup, meta name governs display)`
    deps.warn?.(warning)
  }

  let run: WorkflowRun
  try {
    run = deps.engine.start({
      script: body,
      meta: typedMeta,
      ...params.args !== undefined ? { args: params.args } : {},
      parent: exec.agent,
      ...exec.signal !== undefined ? { signal: exec.signal } : {},
    })
  } catch (error) {
    return { status: 'async_launched', error: error instanceof Error ? error.message : String(error) }
  }

  deps.registry.register({
    run,
    meta: typedMeta,
    args: params.args,
    scriptText: script,
    source,
    startedAt: Date.now(),
    session: exec.agent.session,
    agent: exec.agent,
    maxResultChars: deps.maxResultChars,
    record: exec.parent === undefined,
    ...resumeOf !== undefined ? { resumeOf, journalText: journalText! } : {},
  })

  return {
    status: 'async_launched',
    taskId: run.id,
    taskType: 'local_workflow',
    workflowName: typedMeta.name,
    runId: run.id,
    summary: typedMeta.description,
    ...warning !== undefined ? { warning } : {},
  }
}
