/**
 * Mount a Claude Code plugin's slash commands.
 *
 * Translates manifest `commands` entries (inline content or a source file) into
 * typed command definitions registered on the commands seam. Each handler
 * substitutes `$ARGUMENTS` and dispatches the rendered body as a user prompt
 * on the invoking agent; registration is effect-scoped.
 *
 * @module
 */

import { readdirSync, readFileSync } from 'node:fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { routeBeforeAdmission } from '@dsh-cc/moa'
import { parseCcFrontmatter, parseCcFrontmatterDocument } from '@dsh-cc/skill-loader'
import { basename, extname, join, resolve } from 'node:path'
import type { CcPluginManifest, CcCommand, PluginFlavor } from './types.ts'
import { ComponentTally } from './seams.ts'
import { globPathKind } from './manifest.ts'

/** The commands seam: accepts a typed slash-command definition. */
export interface CommandsSeam {
  /**
   * Register one command definition.
   * @param definition - the command to register.
   * @returns the exact disposer that removes the command.
   */
  register(definition: CommandDefinition): () => void
}

/** The minimal typed command definition this loader emits. */
export interface CommandDefinition {
  /** The bare command name (harness registries reject colon names). */
  readonly name: string
  /** Human-readable command description. */
  readonly description: string
  /** Argument placeholder hint, surfaced to the user. */
  readonly input?: { hint: string }
  /** Dispatches the rendered command body as a user prompt on the invoking agent. */
  readonly handler: (invocation: CommandInvocationLike) => CommandResult | Promise<CommandResult>
}

/** Result shape the loader's command handlers return. */
/**
 * Minimal structural view of the upstream command invocation. Duck-typed on
 * purpose: the loader never imports the commands package directly.
 */
export interface CommandInvocationLike {
  /** The agent the command was executed against; the prompt injection target. */
  readonly agent: { followup(message: unknown): unknown }
  /** Raw argument text following the command name (empty when none given). */
  readonly rawInput: string
}

export type CommandResult =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string }

/** A plugin command's public summary, using the `plugin:command` display name. */
export interface CcPluginCommandInfo {
  /** Display name `plugin:command`, even when both parts are identical. */
  readonly name: string
  /** The plugin's manifest name. */
  readonly plugin: string
  /** Human-readable command description. */
  readonly description: string
  /** Argument placeholder hint, when one is known. */
  readonly argumentHint?: string
}

/** One mounted plugin command: its public summary plus a direct dispatcher. */
export interface MountedPluginCommand {
  /** Public summary (colon display name; served by the host's own channel). */
  readonly info: CcPluginCommandInfo
  /**
   * Dispatch the rendered command body as a user prompt on the given agent —
   * the same path the harness-registered bare alias uses.
   */
  run(invocation: CommandInvocationLike): CommandResult | Promise<CommandResult>
}

/** Commands live under this directory in a plugin root, when present. */
export const STANDARD_COMMANDS_DIR = 'commands'

/** Options for mounting one plugin's commands. */
export interface MountCommandsOptions {
  /** The plugin root directory; inline `source` paths resolve against it. */
  readonly pluginRoot: string
  /** The parsed manifest, whose `commands` field drives registration. */
  readonly manifest: CcPluginManifest
  /** The commands seam (probed; `undefined` to skip commands). */
  readonly commands: CommandsSeam | undefined
  /**
   * Host-reserved bare command names (web lane: the browser client throws
   * when its own contribution collides with a host command). A command whose
   * bare name is listed is skipped BEFORE registration with an explicit
   * tally reason — never attempted, so the skip is attributable.
   */
  readonly reservedNames?: readonly string[]
}

/**
 * Register a plugin's manifest commands.
 *
 * Only bare command names reach the host commands seam: harness command
 * registries validate names against `/^[a-z][a-z0-9_-]*$/` and reject the
 * `plugin:command` colon form. The colon form stays available through the
 * returned `mounted` list, for hosts that expose plugin commands on their own
 * channel (e.g. cc-shell's `CcPluginsService.runPluginCommand`).
 *
 * A rejected registration (bare name already taken) skips that one command,
 * never the whole plugin mount.
 *
 * @param options - plugin root, manifest, and the commands seam.
 * @returns mounted disposers, per-component counts, and the mounted commands.
 */
export function mountCommands(options: MountCommandsOptions): {
  disposers: (() => void)[]
  mounted: MountedPluginCommand[]
  tally: ComponentTally
  warnings?: string[]
} {
  const tally = new ComponentTally('commands')
  const disposers: (() => void)[] = []
  const mounted: MountedPluginCommand[] = []
  const globWarnings: string[] = []
  const reserved = new Set(options.reservedNames ?? [])
  if (options.commands === undefined) {
    tally.addSkipped('commands seam "commands" is not mounted')
    return { disposers, mounted, tally }
  }
  const flavor = options.manifest.flavor
  const entries = options.manifest.commandsDeclared
    ? expandDeclaredCommandDirs(options.pluginRoot, [...options.manifest.commands], flavor, tally, globWarnings)
    : defaultCommandEntries(options.pluginRoot, flavor, tally, globWarnings)
  if (entries.length === 0) {
    tally.addSkipped('plugin ships no commands')
    return { disposers, mounted, tally, warnings: globWarnings }
  }
  for (const entry of entries) {
    if (reserved.has(entry.name)) {
      tally.addSkipped(`command "${entry.name}": bare name is reserved by the host command registry (reservedNames)`)
      continue
    }
    const rendered = renderCommand(options.pluginRoot, entry)
    if (rendered.error !== undefined) {
      tally.addFailed(`command "${entry.name}": ${rendered.error}`)
      continue
    }
    const body = rendered.body ?? ''
    // Normalization (design 2026-12-20 § Component fixes 2): trim; a missing
    // or whitespace-only description falls back to a nonempty synthetic one;
    // a `$ARGUMENTS` body with no declared hint surfaces the arguments hint.
    const description = normalizeOptional(entry.description ?? rendered.description)
      ?? `Plugin command from ${options.manifest.name}`
    const hint = normalizeOptional(entry.argumentHint ?? rendered.argumentHint)
      ?? (body.includes('$ARGUMENTS') ? 'arguments' : undefined)
    const info: CcPluginCommandInfo = {
      name: `${options.manifest.name}:${entry.name}`,
      plugin: options.manifest.name,
      description,
      ...hint === undefined ? {} : { argumentHint: hint },
    }
    const run = (invocation: CommandInvocationLike) => dispatchCommandPrompt(invocation, body)
    try {
      disposers.push(options.commands.register({
        name: entry.name,
        description,
        ...hint === undefined ? {} : { input: { hint } },
        handler: run,
      }))
      mounted.push({ info, run })
      tally.addLoaded()
    } catch (error) {
      tally.addSkipped(`bare name "${entry.name}" not registered: ${String(error)}`)
    }
  }
  return { disposers, mounted, tally, warnings: globWarnings }
}

/** Trim-normalize an optional description/hint: whitespace-only collapses to undefined. */
function normalizeOptional(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * Scan `commands/*.{md,txt}` when the manifest omitted `commands`. Nested
 * subdirectories are skipped with a reason (no silent drop, no colon names).
 * `.txt` files mount only on the cursor flavor (plan §3.2) as plain text.
 */
function defaultCommandEntries(
  pluginRoot: string,
  flavor: PluginFlavor,
  tally: ComponentTally,
  globWarnings: string[],
): CcCommand[] {
  void globWarnings // the default dir is a literal path; no glob policy applies
  return scanCommandDir(pluginRoot, STANDARD_COMMANDS_DIR, flavor, tally)
}

/** Whether a command file name mounts for this flavor. */
function isCommandFile(name: string, flavor: PluginFlavor): boolean {
  return name.endsWith('.md') || (flavor === 'cursor' && name.endsWith('.txt'))
}

/** Walk one directory recursively collecting command files (plan §3.4 `/**`). */
function walkCommandDir(dir: string, flavor: PluginFlavor, found: CcCommand[], tally: ComponentTally): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walkCommandDir(path, flavor, found, tally)
    else if ((entry.isFile() || entry.isSymbolicLink()) && isCommandFile(entry.name, flavor)) {
      found.push({ name: basename(entry.name, extname(entry.name)), source: path })
    }
  }
}

/**
 * Expand manifest-declared command entries (plan §3.4): a `/**` suffix walks
 * the base directory recursively; any other glob metacharacter skips the
 * entry with a warning (never expanded); literals keep today's semantics.
 */
function expandDeclaredCommandDirs(
  pluginRoot: string,
  entries: CcCommand[],
  flavor: PluginFlavor,
  tally: ComponentTally,
  globWarnings: string[],
): CcCommand[] {
  const expanded: CcCommand[] = []
  for (const entry of entries) {
    if (entry.source === undefined) {
      expanded.push(entry)
      continue
    }
    const kind = globPathKind(entry.source)
    if (kind === 'unsupported') {
      const reason = `skipped commands entry "${entry.source}": glob patterns other than a trailing "/**" are not expanded`
      tally.addSkipped(reason)
      globWarnings.push(reason)
      continue
    }
    if (kind === 'recursive') {
      walkCommandDir(resolve(pluginRoot, entry.source.slice(0, -3)), flavor, expanded, tally)
      continue
    }
    const path = resolve(pluginRoot, entry.source)
    let files
    try {
      files = readdirSync(path, { withFileTypes: true })
    } catch {
      // Not a directory (or unreadable): keep the entry and let renderCommand fail loud.
      expanded.push(entry)
      continue
    }
    for (const file of files) {
      if (!file.isFile() && !file.isSymbolicLink()) continue
      if (!isCommandFile(file.name, flavor)) continue
      expanded.push({ ...entry, name: basename(file.name, extname(file.name)), source: join(path, file.name) })
    }
  }
  return expanded
}

/** List command files under one commands directory, relative paths preserved. */
function scanCommandDir(
  pluginRoot: string,
  dirRelativeToRoot: string,
  flavor: PluginFlavor,
  tally: ComponentTally,
): CcCommand[] {
  const dir = join(pluginRoot, dirRelativeToRoot)
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const found: CcCommand[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) {
      tally.addSkipped(`skipped nested commands directory "${entry.name}"`)
      continue
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    if (!isCommandFile(entry.name, flavor)) continue
    found.push({ name: basename(entry.name, extname(entry.name)), source: join(dirRelativeToRoot, entry.name) })
  }
  return found
}

/** Resolve a command entry to consumable content, or a failure reason. */
function renderCommand(pluginRoot: string, entry: CcCommand): {
  body?: string
  description?: string
  argumentHint?: string
  error?: string
} {
  if (entry.content !== undefined) {
    return { body: entry.content }
  }
  if (entry.source !== undefined) {
    const path = resolve(pluginRoot, entry.source)
    try {
      const raw = readFileSync(path, 'utf8')
      const document = parseCcFrontmatterDocument(raw)
      // Command-path tolerance (design 2026-12-20 § Component fixes 2): a
      // missing/null/empty/whitespace description or hint must NOT fail the
      // command — the renderer normalizes and the caller applies fallbacks.
      const parsed = parseCcFrontmatter(raw, { tolerateMissingDescription: true })
      if (document === undefined || parsed === undefined) return { body: raw }
      return {
        body: document.body,
        ...parsed.description === undefined ? {} : { description: parsed.description },
        ...parsed.argumentHint === undefined ? {} : { argumentHint: parsed.argumentHint },
      }
    } catch (error) {
      return { error: `could not read command file "${entry.source}": ${String(error)}` }
    }
  }
  return { error: 'has neither "content" nor a readable "source"' }
}

/**
 * Substitute `$ARGUMENTS` with the invocation's raw input and steer the
 * rendered command body into the conversation as a user message — the same
 * cross-plane seam the upstream `/plan` command uses. Returning success
 * without `text` keeps the command plane from echoing the body back as a
 * status row: the injected message itself is the visible artifact.
 *
 * `Agent.followup` is async upstream, so a thenable return is awaited and a
 * rejection is folded into `{ kind: 'error' }` instead of surfacing as an
 * unhandled rejection (a synchronous throw is caught the same way).
 */
export function dispatchCommandPrompt(invocation: CommandInvocationLike, body: string): CommandResult | Promise<CommandResult> {
  const text = body.split('$ARGUMENTS').join(invocation.rawInput)
  const opening = createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  // Entry-point admission (D3.2): a plugin/slash command expansion opens a
  // genuine user turn — it classifies before the followup, so moa routing
  // never misses this entry point.
  return Promise.resolve(routeBeforeAdmission(invocation.agent, opening)).then(
    () => {
      let scheduled: unknown
      try {
        scheduled = invocation.agent.followup(opening)
      } catch (error) {
        return { kind: 'error' as const, text: `could not dispatch command prompt: ${String(error)}` }
      }
      if (scheduled === null || scheduled === undefined || typeof (scheduled as { then?: unknown }).then !== 'function') {
        return { kind: 'success' as const }
      }
      return Promise.resolve(scheduled).then(
        () => ({ kind: 'success' } as const),
        (error: unknown) => ({ kind: 'error' as const, text: `could not dispatch command prompt: ${String(error)}` }),
      )
    },
    (error: unknown) => ({ kind: 'error' as const, text: `could not dispatch command prompt: ${String(error)}` }),
  )
}
