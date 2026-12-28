/**
 * G-aux (§4.3-4 premise, §4.8, §8 S4): enumerate every `ctx.llm.stream`/llm
 * caller across this repo AND the harness dependency, and assert the THIRD
 * CLASS EMPTY — every non-main caller either sets `purpose` or omits
 * `sessionId`. `[(purpose set) | (no sessionId)]` is the gate premise the
 * provider adapter's purpose-gate-first dispatch relies on: a purposeless,
 * sessionId-bearing caller would enter the record store as a main conversation.
 *
 * The pinned enumeration below is the gate output; any new/removed caller
 * changes the scan and fails until it is classified.
 */

import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const moaRoot = join(here, '..')
const repoRoot = join(here, '..', '..', '..', '..')

/** The sibling harness checkout, resolved through the linked dsh-llm package. */
function harnessRoot(): string {
  const llm = realpathSync(join(moaRoot, 'node_modules', '@deepseek-ai', 'dsh-llm'))
  // <harness>/packages/llm/llm
  return join(llm, '..', '..', '..')
}

const SKIP_DIRS = new Set(['node_modules', 'lib', 'dist', 'tests', 'eval', 'scripts', '.scratch', 'fixtures'])
const TS_FILE = /\.(ts|tsx|mts|mjs)$/

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.endsWith('.d.ts')) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(path, out)
    else if (TS_FILE.test(entry.name)) out.push(path)
  }
  return out
}

/** LLM-looking stream call receivers (not HTTP/event/other `.stream()` methods). */
const CALL = /\b(?:llm|preparedCall|prepared|call|deps|service)\??\.stream\s*\(/

const HARNESS_SUBTREE_EXCLUDES = [
  'packages/llm/llm/src', // the runtime itself (is the stream entry point, not a caller)
  'packages/llm/llm-pi-ai/src', // adapter internals
  'packages/llm/llm-deepseek/src', // adapter internals
  'packages/test-support', // test infrastructure, not product callers
]

type CallerClass = 'purpose' | 'no-sessionId' | 'main-loop' | 'moa-forward' | 'third'

/** Search-service receivers with .stream() that the LLM regex should not count. */
const SEARCH_SERVICE_FILES = new Set([
  // rc.1: session/searchStream goes through ctx.sessionSearch.stream (SessionSearchService),
  // not an LLM adapter. The CALL regex's `service` receiver word collides; verified at the
  // pin (session-controller's list.ts:172 yields SearchFrame frames, not LLM chunks).
  'packages/api/session-controller/src/list.ts',
])

/** Classify one caller file by its own option construction (§4.3-4 gate premise). */
function classifyFile(rel: string, text: string): CallerClass {
  if (rel.startsWith('packages/interaction/moa/src/provider/')) return 'moa-forward'
  if (rel === 'packages/core/agent-loop/src/agent.ts') return 'main-loop'
  if (/\bpurpose\s*:\s*'/.test(text)) return 'purpose'
  if (!/\bsessionId\b/.test(text)) return 'no-sessionId'
  return 'third'
}

interface Enumerated {
  file: string
  cls: CallerClass
}

function enumerate(root: string, relBase: string, excludes: string[] = []): Enumerated[] {
  const out: Enumerated[] = []
  for (const path of sourceFiles(join(root, 'packages'))) {
    const rel = relative(root, path).split(sep).join('/')
    if (excludes.some((prefix) => rel.startsWith(prefix))) continue
    if (SEARCH_SERVICE_FILES.has(rel)) continue
    const lines = textOf(path).split('\n')
    const isCaller = lines.some((line) => {
      const trimmed = line.trim()
      if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return false
      return CALL.test(line)
    })
    if (!isCaller) continue
    out.push({ file: relBase === '' ? rel : `${relBase}:${rel}`, cls: classifyFile(rel, textOf(path)) })
  }
  return out
}

function textOf(path: string): string {
  return readFileSync(path, 'utf8')
}

const HARNESS = harnessRoot()

describe('G-aux: every llm.stream caller is purpose-set, sessionless, the main loop, or the moa-forward seam', () => {
  it('the pinned enumeration output: repo callers', () => {
    const repo = enumerate(repoRoot, '', ['packages/ui/tui/presets']) // preset YAML never matches; TS only anyway
    expect(repo).toEqual([
      { file: 'packages/core/tool-web-fetch/src/index.ts', cls: 'no-sessionId' },
      { file: 'packages/interaction/moa/src/provider/adapter.ts', cls: 'moa-forward' },
      { file: 'packages/interaction/moa/src/provider/registration.ts', cls: 'moa-forward' },
      { file: 'packages/interaction/permission-rules/src/classifier-lane.ts', cls: 'no-sessionId' },
      { file: 'packages/interaction/permission-rules/src/llm-classifier.ts', cls: 'no-sessionId' },
      { file: 'packages/interaction/vwa-argument/src/review-adapter.ts', cls: 'no-sessionId' },
      { file: 'packages/llm-tuning/side-query/src/index.ts', cls: 'no-sessionId' },
    ])
  })

  it('the pinned enumeration output: harness dependency callers', () => {
    const harness = enumerate(HARNESS, 'harness', HARNESS_SUBTREE_EXCLUDES)
    expect(harness).toEqual([
      { file: 'harness:packages/compaction/compaction-basic/src/summarizer.ts', cls: 'purpose' },
      { file: 'harness:packages/core/agent-loop/src/agent.ts', cls: 'main-loop' },
      { file: 'harness:packages/experimental/auto-review/src/index.ts', cls: 'purpose' },
      { file: 'harness:packages/experimental/timeline/src/summary.ts', cls: 'purpose' },
      { file: 'harness:packages/experimental/translator/src/llm.ts', cls: 'purpose' },
      { file: 'harness:packages/session/session-title-llm/src/index.ts', cls: 'purpose' },
    ])
  })

  it('the THIRD CLASS IS EMPTY across repo + harness deps', () => {
    const all = [
      ...enumerate(repoRoot, ''),
      ...enumerate(HARNESS, 'harness', HARNESS_SUBTREE_EXCLUDES),
    ]
    const third = all.filter((entry) => entry.cls === 'third')
    expect(third).toEqual([])
  })

  it('the moa-forward declaration moves with the forward (purpose augmentation used at the inner stream)', () => {
    const adapter = textOf(join(moaRoot, 'src', 'provider', 'adapter.ts'))
    expect(adapter).toContain("'moa-forward': true")
    expect(adapter).toContain("purpose: 'moa-forward'")
    // The registration seam is the ctx.llm.stream forward, invoked with the
    // adapter's moa-forward options (the only purpose the provider form sets).
    const registration = textOf(join(moaRoot, 'src', 'provider', 'registration.ts'))
    expect(registration).toContain('return service.stream(options)')
  })
})
