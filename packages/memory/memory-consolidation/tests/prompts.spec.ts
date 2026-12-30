import { describe, expect, it } from 'vitest'
import { MEMORY_AGENT_TOOLS, MEMORY_TOOL_FILTER, DRIVER_INJECTED_TOOL } from '../src/tools.ts'
import { buildConsolidationPrompt, buildExtractionPrompt, buildWindowedExtractionPrompt } from '../src/prompts.ts'
import type { ExtractionWindow } from '../src/extraction-window.ts'

/** A minimal complete review window (the prompt builder reads only its fields). */
function window(existingIndex: string): ExtractionWindow {
  return {
    fromExclusive: -1,
    throughInclusive: 2,
    events: [{ kind: 'user', seq: 0, text: 'hello' }] as unknown as ExtractionWindow['events'],
    evidenceHash: 'evidence',
    indexHash: 'index',
    existingIndex,
    complete: true,
  }
}

describe('MEMORY_TOOL_FILTER', () => {
  it('allows only read/search tools (the report rides the final text message)', () => {
    expect([...MEMORY_AGENT_TOOLS].sort()).toEqual(['glob', 'grep', 'read', 'read_image'])
    // The filter is the prompt vocabulary minus the driver-injected
    // child-scoped tool (tools.restrict() throws on non-global names).
    expect(MEMORY_TOOL_FILTER.allow).toEqual(MEMORY_AGENT_TOOLS.filter(name => name !== DRIVER_INJECTED_TOOL))
    expect(MEMORY_TOOL_FILTER.allow).not.toContain(DRIVER_INJECTED_TOOL)
    // The forks hold no write capability; the plugin writes host-side.
    expect(MEMORY_AGENT_TOOLS).not.toContain('write')
    expect(MEMORY_AGENT_TOOLS).not.toContain('edit')
  })
})

describe('buildExtractionPrompt', () => {
  it('names the memory directory, tool filter, and message count', () => {
    const prompt = buildExtractionPrompt(3, '/mem', '- a.md: desc')
    expect(prompt).toContain('last 3 messages')
    expect(prompt).toContain('`/mem`')
    expect(prompt).toContain('a.md: desc')
    expect(prompt).toContain('user` | `feedback` | `project` | `reference`')
  })

  it('teaches the text-JSON contract instead of write tools', () => {
    const prompt = buildExtractionPrompt(3, '/mem', '')
    expect(prompt).toContain('ONE JSON object')
    expect(prompt).toContain('{ "writes": [{ "path", "content" }] }')
    expect(prompt).toContain('return an empty `writes` array')
    expect(prompt).not.toContain('write nothing at all')
  })

  it('closes with the FINAL CONTRACT as the LAST content line (design 2026-09-24 §4.3)', () => {
    const prompt = buildExtractionPrompt(3, '/mem', '')
    expect(prompt).toContain('FINAL CONTRACT: your turn is incomplete until your final message is exactly one JSON object `{ "writes": [...] }` carrying the full report.')
    const lines = prompt.split('\n').filter(line => line.trim() !== '')
    expect(lines[lines.length - 1]).toContain('FINAL CONTRACT')
  })
})

describe('extraction prompts declare the host as the index owner (2026-11-12 design §C)', () => {
  it('buildExtractionPrompt reports topic files only and drops the index-maintenance instruction', () => {
    const prompt = buildExtractionPrompt(3, '/mem', '- a.md: desc')
    expect(prompt).not.toContain('Add or update a one-line pointer')
    expect(prompt).toContain('the host maintains `MEMORY.md`')
    // The dedupe guidance survives the rewrite.
    expect(prompt).toContain('Existing topics:')
    expect(prompt).toContain('- a.md: desc')
  })

  it('buildWindowedExtractionPrompt reports topic files only and drops the index-maintenance instruction', () => {
    const prompt = buildWindowedExtractionPrompt(window('- a.md: desc'), '/mem')
    expect(prompt).not.toContain('Add or update a one-line pointer')
    expect(prompt).toContain('the host maintains `MEMORY.md`')
    expect(prompt).toContain('Existing topics:')
    expect(prompt).toContain('- a.md: desc')
  })
})

describe('buildConsolidationPrompt', () => {
  it('lists the sessions to review and the text-JSON contract', () => {
    const prompt = buildConsolidationPrompt('/mem', '/transcripts', ['s1', 's2'])
    expect(prompt).toContain('`/mem`')
    expect(prompt).toContain('`/transcripts`')
    expect(prompt).toContain('- s1')
    expect(prompt).toContain('- s2')
    expect(prompt).toContain('ONE JSON object')
    expect(prompt).toContain('read, read_image, grep, glob')
  })

  it('prescribes the 5-phase workflow invariants', () => {
    const prompt = buildConsolidationPrompt('/mem', '/transcripts', ['s1'])
    // Phase 3: relative dates become absolute.
    expect(prompt).toContain('convert every relative date')
    expect(prompt).toContain('absolute date')
    // Phase 2: drift check names the workspace as the fork's cwd.
    expect(prompt).toContain("working directory IS the session's workspace")
    expect(prompt).toContain('contradiction between two memories')
    // Phase 4: hints are provenance only; transcripts are never opened.
    expect(prompt).toContain('never attempt to open or grep them')
    // Phase 5: index size target.
    expect(prompt).toContain('under 140 lines')
  })

  it('closes with the FINAL CONTRACT as the LAST content line, after the session-hints block (design 2026-09-24 §4.3)', () => {
    const prompt = buildConsolidationPrompt('/mem', '/transcripts', ['s1'])
    expect(prompt).toContain('FINAL CONTRACT: your turn is incomplete until your final message is exactly one JSON object `{ "writes": [...] }` carrying the full report.')
    expect(prompt.indexOf('Session provenance hints')).toBeLessThan(prompt.indexOf('FINAL CONTRACT'))
    const lines = prompt.split('\n').filter(line => line.trim() !== '')
    expect(lines[lines.length - 1]).toContain('FINAL CONTRACT')
  })
})
