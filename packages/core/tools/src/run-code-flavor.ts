/** Language-specific `run_code` schema text for the fork's executor: the
 * flavor table, programFormat-aware resolution, and the ownerless tail.
 * Extracted from cc-executor.ts so the 899-line size ratchet stays intact.
 * @module @dsh-cc/tools/run-code-flavor */
import type { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'

/** Language-specific `run_code` schema text: the tool `description` and its `code` parameter description. */
export interface RunCodeFlavor {
  /** The tool `description` the model sees for this language. */
  readonly description: string
  /** The `code` parameter's description for this language. */
  readonly codeDescription: string
}

/**
 * The TypeScript flavor for a `function-body` runtime (upstream's copy). A
 * schema read with no runtime mounted falls back to this flavor
 * ({@link resolveFlavor} owns which readers reach that).
 */
export const TYPESCRIPT_FUNCTION_FLAVOR: RunCodeFlavor = {
  description:
    'Execute a TypeScript program against the available tools. Takes two required '
    + 'arguments: `code`, the BODY of an async function (erasable syntax only; top-level '
    + '`await` and `return` work), and `description`, a short summary of what the program '
    + 'does. Call tools as `await tools.name(args)` per the declarations in the system '
    + 'prompt. Only what you print or return comes back — curate it.',
  codeDescription: 'The program: the body of an async TypeScript function.',
}

/** The generic TypeScript flavor for any non-function-body program format. */
export const TYPESCRIPT_FLAVOR: RunCodeFlavor = {
  description:
    'Execute a TypeScript program against the available tools. Takes two required '
    + 'arguments: `code`, the program to execute, and `description`, a short summary of '
    + 'what the program does. Call tools as `await tools.name(args)` per the declarations '
    + 'in the system prompt. Show selected values with `inspect(...values)`.',
  codeDescription: 'The program to execute, following this tool\'s execution instructions.',
}

/** Languages Code Mode ships a presentation for (schema flavor + SDK renderer).
 *
 * Python was removed with the harness's typescript-only PTC decision
 * (0.2.3-alpha.3): no runtime backs it and no renderer exists upstream. A
 * runtime reporting `python` (or any unknown language) is rejected loudly at
 * `requirePtcRuntime` / `resolveFlavor`.
 */
export type CodeSdkLanguage = 'typescript'

export const RUN_CODE_FLAVORS: Record<string, RunCodeFlavor> = {
  typescript: TYPESCRIPT_FLAVOR,
} satisfies Record<CodeSdkLanguage, RunCodeFlavor>

const OWNERLESS_SYNTAX = 'The program contains TypeScript REPL statements; only erasable syntax is accepted, with no enum or namespaces. Type annotations are advisory. Top-level declarations and await are supported; top-level return is not supported.'
const OWNERLESS_OUTPUT = 'Use inspect(...values) to display output. Do not use console. Use the raw form of a template literal only for short text whose backslashes must stay exactly as written, such as a regular expression; write other text, in particular file contents and commands, as ordinary strings. Write file contents as an array of quoted strings, one line each, joined with newlines; never as one template literal.'
const OWNERLESS_FRESH = 'Each call runs in its own environment; variables, functions, and imports do NOT persist across calls. File and tool effects persist.'
const OWNERLESS_MARGIN = 'Await tools and cleanup before the program ends; unfinished tools reject. Await child-process completion before the program ends; raw output belongs to the active evaluation.'

/** Ownerless runs (no stateOwner) get fresh processes per call; the provider's
 * scoped-repl instructions promise cross-call retention, which would be false.
 * This keeps the provider's enabled/disabled module sentence verbatim when
 * recognized and omits import guidance otherwise; other formats pass through. */
export function ownerlessInstructions(runtime: PtcRuntime): string {
  const provider = runtime.executionInstructions
  if (runtime.programFormat !== 'scoped-repl') return provider
  const enabled = "Use await import(...) for modules; require and module are unavailable. Relative import specifiers resolve from the working directory of this environment's first program, while process.cwd() and relative file paths follow each program's working directory. Direct filesystem access follows the environment's launch-time sandbox policy; process.env starts empty."
  const disabled = 'Module loading (import, require, and module), WebAssembly, Web/network APIs (including fetch), and Node APIs (including process and Buffer) are unavailable.'
  const moduleSentence = provider.includes(enabled) ? enabled : provider.includes(disabled) ? disabled : ''
  return [OWNERLESS_SYNTAX, moduleSentence, OWNERLESS_OUTPUT, OWNERLESS_FRESH, OWNERLESS_MARGIN].filter(Boolean).join(' ')
}

/**
 * Resolve the {@link RunCodeFlavor} for the loaded runtime's language, read at
 * schema-emission time so the model-visible `run_code` schema always matches
 * the SDK section's language.
 * @param peekRuntime - runtime reader that does not throw when none is mounted.
 * @returns the flavor the emitted schema must use.
 */
export function resolveFlavor(peekRuntime: () => PtcRuntime | undefined): RunCodeFlavor {
  const runtime = peekRuntime()
  if (runtime === undefined) return TYPESCRIPT_FUNCTION_FLAVOR
  // Own-property read: a language like `toString`/`constructor` would otherwise
  // resolve an inherited Object.prototype member as a flavor.
  const flavor = RUN_CODE_FLAVORS[runtime.language]
  if (!Object.hasOwn(RUN_CODE_FLAVORS, runtime.language) || flavor === undefined) {
    const known = Object.keys(RUN_CODE_FLAVORS).map(name => JSON.stringify(name)).join(', ')
    throw new Error(`dsh-tools: no run_code schema flavor registered for runtime language ${JSON.stringify(runtime.language)} (known: ${known})`)
  }
  return runtime.programFormat === 'function-body' ? TYPESCRIPT_FUNCTION_FLAVOR : flavor
}
