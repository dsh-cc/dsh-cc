/**
 * Layer B binding proof (Design §3: the affirmative `<active-project>`
 * receipt check), workspace-key canonicalization, and per-tool fingerprint
 * capture (§5.3) — with anchor-17-shaped fixture text.
 */

import { mkdirSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BINDING_PROOF_TOOL,
  BindingProofError,
  canonicalizeWorkspaceKey,
  captureToolFingerprints,
  fingerprintToolEntry,
  parseActiveProjectPath,
  verifyBindingProof,
} from '../src/isolation-binding.ts'
import { tempDir } from './isolation-rig.ts'

const PROOF_TOOLS = new Set([BINDING_PROOF_TOOL, 'find_symbol'])

/** Anchor-17 receipt shape: serena prints realpaths inside <active-project>. */
function receiptText(path: string): string {
  return `These are the initial instructions.
…general guidance…
<active-project>The project with name 'projA' at ${path} is activated. Active language servers: python. There may be more text after this.</active-project>
`
}

describe('parseActiveProjectPath (anchor-17 fixture text, tolerant parse)', () => {
  it('extracts the realpath from the anchor-17 receipt shape', () => {
    expect(parseActiveProjectPath(receiptText('/private/tmp/pin-probe/projA'))).toBe('/private/tmp/pin-probe/projA')
  })

  it('extracts the path from the FIRST-activation shape (fresh project)', () => {
    // serena 2.1.0 `get_project_activation_message` prints this form when the
    // project is newly created — the shape EVERY fresh workspace and every
    // bootstrap scratch produces (caught live by the W5 probe).
    const text = `<active-project>Created and activated a new project with name 'serena' at /private/tmp/w5/bootstrap/serena.\nActive language servers: .\nFile encoding: utf-8.\n</active-project>`
    expect(parseActiveProjectPath(text)).toBe('/private/tmp/w5/bootstrap/serena')
    expect(parseActiveProjectPath(`<active-project>Created and activated a new project with name 'x' at C:\\ws\\new-proj.\nFile encoding: utf-8.</active-project>`)).toBe('C:\\ws\\new-proj')
  })

  it('tolerates CRLF line endings and extra whitespace around the tag', () => {
    const text = `head\r\n<active-project>\r\nThe project with name 'x' at C:\\ws\\proj is activated.  \r\n</active-project>\r\ntail`
    expect(parseActiveProjectPath(text)).toBe('C:\\ws\\proj')
  })

  it('returns undefined on a missing tag (activation failed, server continued multi-project)', () => {
    expect(parseActiveProjectPath('No active project. No project was found.\nUse activate_project to activate one.')).toBeUndefined()
  })

  it('returns undefined when the tag carries no activation receipt', () => {
    expect(parseActiveProjectPath('<active-project>nothing activated today</active-project>')).toBeUndefined()
    expect(parseActiveProjectPath('<active-project></active-project>')).toBeUndefined()
  })
})

describe('canonicalizeWorkspaceKey (the realpath basis the proof compares against)', () => {
  it('resolves symlinks and relative spelling into the canonical key', async () => {
    const dir = tempDir('dsh-iso-canon-')
    const real = join(dir, 'real')
    mkdirSync(real)
    const link = join(dir, 'link')
    symlinkSync(real, link)
    const canon = await canonicalizeWorkspaceKey(join(link, '.'))
    expect(canon).toBe(realpathSync(real))
    // macOS /tmp is /private/tmp — the canonicalization MUST already show it
    // (anchor 17's `/tmp/x` → `/private/tmp/x`); on Linux it stays verbatim.
    if (process.platform === 'darwin') {
      expect(tempDir('dsh-iso-canon-check-')).toMatch(/^\/private\//)
    }
  })

  it('throws (fail-closed input) on a deleted/absent workspace', async () => {
    await expect(canonicalizeWorkspaceKey(join(tmpdir(), `gone-${process.pid}-never`))).rejects.toThrow()
  })
})

describe('verifyBindingProof — distinct error classes (Design §3 Layer B)', () => {
  it('fails closed with "proof tool excluded" when initial_instructions is not listed', async () => {
    const error = await verifyBindingProof(async () => '', new Set(['find_symbol']), 'mcp-client(srv)', '/ws/a').catch(e => e)
    expect(error).toBeInstanceOf(BindingProofError)
    expect((error as BindingProofError).kind).toBe('proof tool excluded')
    expect(String(error.message)).toContain('excluded_tools')
  })

  it('fails with "proof failed" when the proof call itself errors', async () => {
    const error = await verifyBindingProof(async () => { throw new Error('MCP error -32602: Unknown tool') }, PROOF_TOOLS, 'mcp-client(srv)', '/ws/a').catch(e => e)
    expect((error as BindingProofError).kind).toBe('proof failed')
    expect(String(error.message)).toContain('proof call')
  })

  it('fails with "proof failed" on the activation-failed-continues-serving shape (no receipt)', async () => {
    const error = await verifyBindingProof(async () => 'No active project. known projects: […]', PROOF_TOOLS, 'mcp-client(srv)', '/ws/a').catch(e => e)
    expect((error as BindingProofError).kind).toBe('proof failed')
    expect(String(error.message)).toContain('/ws/a')
  })

  it('fails with "proof failed" when the receipt path does not exist on disk', async () => {
    const error = await verifyBindingProof(async () => receiptText('/nonexistent/never-exists-xyz'), PROOF_TOOLS, 'mcp-client(srv)', '/ws/a').catch(e => e)
    expect((error as BindingProofError).kind).toBe('proof failed')
  })

  it('fails with "proof mismatch" when a real but DIFFERENT root is activated', async () => {
    const real = tempDir('dsh-iso-mismatch-')
    const other = tempDir('dsh-iso-other-')
    const error = await verifyBindingProof(async () => receiptText(other), PROOF_TOOLS, 'mcp-client(srv)', real).catch(e => e)
    expect((error as BindingProofError).kind).toBe('proof mismatch')
    expect(String(error.message)).toContain(real)
    expect(String(error.message)).toContain(other)
  })

  it('accepts an exact realpath match', async () => {
    const real = tempDir('dsh-iso-match-')
    await expect(verifyBindingProof(async () => receiptText(real), PROOF_TOOLS, 'mcp-client(srv)', real)).resolves.toBeUndefined()
  })
})

describe('captureToolFingerprints / fingerprintToolEntry (§5.3)', () => {
  const tool = (name: string, unit: string): unknown => ({
    name,
    description: 'Finds a symbol',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, unit: { type: 'string', enum: [unit] } } },
  })

  it('is stable across list order and key order (payload semantics, not bytes)', () => {
    const listA = [tool('a', 'm'), tool('b', 'm')]
    const listB = [tool('b', 'm'), tool('a', 'm')]
    const fpA = captureToolFingerprints('srv', listA)
    const fpB = captureToolFingerprints('srv', listB)
    expect(fpA.get('a')).toBe(fpB.get('a'))
    expect(fpA.get('b')).toBe(fpB.get('b'))
  })

  it('differs on the m/ft schema drift (Design §5.3 codex fixture)', () => {
    expect(fingerprintToolEntry('srv', tool('find_symbol', 'm'))).not.toBe(fingerprintToolEntry('srv', tool('find_symbol', 'ft')))
  })

  it('differs when a description changes and is namespaced by server', () => {
    const a = { name: 'x', description: 'one' }
    const b = { name: 'x', description: 'two' }
    expect(fingerprintToolEntry('srv', a)).not.toBe(fingerprintToolEntry('srv', b))
  })

  it('skips malformed entries without crashing', () => {
    const fp = captureToolFingerprints('srv', [null, { description: 'no name' }, tool('ok', 'm')])
    expect([...fp.keys()]).toEqual(['ok'])
  })
})

describe('schemaForRegistration (serena-class anyOf schemas)', () => {
  it('keeps supported schemas verbatim and demotes only out-of-subset ones under vitest', async () => {
    const { schemaForRegistration } = await import('../src/tools.ts')
    const supported = { type: 'object', properties: { a: { type: 'string' } } }
    expect(schemaForRegistration(supported)).toBe(supported)
    // serena 2.1.0 find_declaration.containing_symbol_name_path: anyOf [object, null]
    const serenaLike = {
      type: 'object',
      properties: {
        containing_symbol_name_path: { anyOf: [{ type: 'object' }, { type: 'null' }], default: null },
      },
      required: ['regex'],
    }
    // vitest gate: out-of-subset demoted to the permissive fallback (production keeps it verbatim)
    const demoted = schemaForRegistration(serenaLike)
    expect(demoted).toEqual({ type: 'object' })
    expect(schemaForRegistration(undefined)).toBeUndefined()
    expect(schemaForRegistration(null)).toBeUndefined()
  })
})
