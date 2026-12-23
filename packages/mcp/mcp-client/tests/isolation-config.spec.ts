/**
 * mcp-client's own isolation-stanza validation (Design §1; the W1/W2
 * plain-object contract — W1's mcp-config tests cover its side, this side
 * re-judges every rule at resolve time, mirroring resolveReconnectPolicy).
 */

import { describe, expect, it } from 'vitest'
import type { StdioConfig } from '../src/index.ts'
import { Config as ConfigSchema } from '../src/index.ts'
import {
  assertWorkspaceSentinelConfined,
  bindIsolationArgv,
  resolveIsolationConfig,
} from '../src/isolation-config.ts'
import { isoStanza } from './isolation-rig.ts'

const PATH = `mcp-client(srv): config`

function stdio(overrides: Partial<StdioConfig> = {}): StdioConfig {
  return {
    transport: 'stdio',
    serverName: 'srv',
    command: 'run-server',
    args: ['serve'],
    env: {},
    cwd: '',
    toolCallTimeoutMs: 60_000,
    failOnStartupError: false,
    ...overrides,
  }
}

describe('resolveIsolationConfig — shape and transport rules (§1)', () => {
  it('returns undefined for a non-isolated stdio config (bit-for-bit path preserved)', () => {
    expect(resolveIsolationConfig(stdio(), PATH)).toBeUndefined()
  })

  it('rejects isolation on a network transport at resolution (apply re-judges it before any effect)', () => {
    expect(() => resolveIsolationConfig({ transport: 'streamable-http', isolation: isoStanza() }, PATH)).toThrow(/only valid on stdio/)
    expect(() => resolveIsolationConfig({ transport: 'sse', isolation: {} }, PATH)).toThrow(/only valid on stdio/)
  })

  it('rejects non-object and wrong-mode stanzas', () => {
    expect(() => resolveIsolationConfig(stdio({ isolation: 'workspace' as never }), PATH)).toThrow(/object form/)
    expect(() => resolveIsolationConfig(stdio({ isolation: { ...isoStanza(), mode: 'shared' as never } }), PATH)).toThrow(/mode must be "workspace"/)
  })

  it('rejects unknown isolation keys', () => {
    expect(() => resolveIsolationConfig(stdio({ isolation: { ...isoStanza(), maxChildren2: 3 } as never }), PATH)).toThrow(/not an isolation option/)
  })

  it('requires homeEnv and a non-empty expectTools list', () => {
    expect(() => resolveIsolationConfig(stdio({ isolation: { ...isoStanza(), homeEnv: '' } }), PATH)).toThrow(/homeEnv is required/)
    expect(() => resolveIsolationConfig(stdio({ isolation: { ...isoStanza(), expectTools: [] } }), PATH)).toThrow(/expectTools is required non-empty/)
  })

  it('rejects expectTools ∩ denyTools ≠ ∅ at mount', () => {
    expect(() => resolveIsolationConfig(stdio({ isolation: isoStanza({ expectTools: ['find_symbol'], denyTools: ['find_symbol'] }) }), PATH)).toThrow(/expectTools ∩ denyTools/)
  })

  it('materializes the §1 defaults when omitted', () => {
    const resolved = resolveIsolationConfig(stdio({ isolation: { mode: 'workspace', homeEnv: 'H', expectTools: ['a'] } }), PATH)!
    expect(resolved.maxChildren).toBe(8)
    expect(resolved.idleTtlMs).toBe(1_800_000)
    expect(resolved.acquireTimeoutMs).toBe(120_000)
    expect(resolved.drainTimeoutMs).toBe(30_000)
    expect(resolved.pinArgs).toEqual([])
    expect(resolved.configSource).toBeUndefined()
    expect(resolved.denyTools).toEqual(new Set())
  })

  it('rejects out-of-bounds numeric knobs', () => {
    expect(() => resolveIsolationConfig(stdio({ isolation: isoStanza({ maxChildren: 0 }) }), PATH)).toThrow(/maxChildren must be an integer/)
    expect(() => resolveIsolationConfig(stdio({ isolation: isoStanza({ acquireTimeoutMs: 0 }) }), PATH)).toThrow(/acquireTimeoutMs/)
  })

  it('rejects a contexts home link and a config-shadowing link name', () => {
    expect(() => resolveIsolationConfig(stdio({
      isolation: isoStanza({ homeLinks: { contexts: '/x/modes' } }),
    }), PATH)).toThrow(/"contexts" is forbidden/)
    expect(() => resolveIsolationConfig(stdio({
      isolation: isoStanza({ configName: 'serena_config.yml', homeLinks: { 'serena_config.yml': '/etc/x.yml' } }),
    }), PATH)).toThrow(/would shadow the copied config file/)
  })
})

describe('bindIsolationArgv — argv selector rules (§1)', () => {
  it('rejects a bare --project token and the --project=… form anywhere in command/args', () => {
    expect(() => bindIsolationArgv(stdio({ args: ['serve', '--project', '/x'] }), PATH)).toThrow(/declared project selector/)
    expect(() => bindIsolationArgv(stdio({ args: ['--project=/x'] }), PATH)).toThrow(/declared project selector/)
    expect(() => bindIsolationArgv(stdio({ command: '--project' }), PATH)).toThrow(/declared project selector/)
  })

  it('strips a standalone --project-from-cwd (the pin replaces it) and keeps the rest verbatim', () => {
    expect(bindIsolationArgv(stdio({ args: ['start-mcp-server', '--context', 'claude-code', '--project-from-cwd'] }), PATH))
      .toEqual(['start-mcp-server', '--context', 'claude-code'])
    expect(bindIsolationArgv(stdio({ args: ['--project-from-cwd=1'] }), PATH)).toEqual(['--project-from-cwd=1'])
    expect(bindIsolationArgv(stdio({ args: ['serve'] }), PATH)).toEqual(['serve'])
  })
})

describe('assertWorkspaceSentinelConfined — ${workspace} only inside pinArgs (§1)', () => {
  const iso = resolveIsolationConfig(stdio({ isolation: isoStanza() }), PATH)!

  it('accepts ${workspace} inside pinArgs and rejects it everywhere else', () => {
    expect(() => assertWorkspaceSentinelConfined(
      stdio({ isolation: isoStanza({ pinArgs: ['--project', '${workspace}'] }) }),
      resolveIsolationConfig(stdio({ isolation: isoStanza({ pinArgs: ['--project', '${workspace}'] }) }), PATH)!,
      PATH,
    )).not.toThrow()
    expect(() => assertWorkspaceSentinelConfined(
      stdio({ isolation: isoStanza({ configSource: '${workspace}/x.yml' }) }),
      resolveIsolationConfig(stdio({ isolation: isoStanza({ configSource: '${workspace}/x.yml' }) }), PATH)!,
      PATH,
    )).toThrow(/\$\{workspace\} in isolation\.configSource is a mount-time error/)
    expect(() => assertWorkspaceSentinelConfined(
      stdio({ args: ['serve', '${workspace}'] }),
      iso,
      PATH,
    )).toThrow(/\$\{workspace\} in args\[1\]/)
    expect(() => assertWorkspaceSentinelConfined(
      stdio({ env: { WHERE: '${workspace}' } }),
      iso,
      PATH,
    )).toThrow(/\$\{workspace\} in env\.WHERE/)
    expect(() => assertWorkspaceSentinelConfined(
      stdio({ isolation: isoStanza({ homeLinks: { modes: '${workspace}/modes' } }) }),
      resolveIsolationConfig(stdio({ isolation: isoStanza({ homeLinks: { modes: '${workspace}/modes' } }) }), PATH)!,
      PATH,
    )).toThrow(/\$\{workspace\} in isolation\.homeLinks\.modes/)
  })
})

describe("mcp-client's own Config schema (the plain-object contract)", () => {
  it('keeps a config WITHOUT isolation absent — schema must not fabricate the stanza', () => {
    const resolved = ConfigSchema({ transport: 'stdio', serverName: 'srv', command: 'echo' } as never)
    expect('isolation' in resolved).toBe(false)
  })

  it('accepts a valid stanza with sentinel fields preserved unexpanded', () => {
    const resolved = ConfigSchema({
      transport: 'stdio',
      serverName: 'srv',
      command: 'echo',
      isolation: { mode: 'workspace', homeEnv: 'H', expectTools: ['a'], pinArgs: ['--project', '${workspace}'], configSource: '${USER_HOME}/.serena/serena_config.yml' },
    } as never)
    expect(resolved.transport).toBe('stdio')
    const stanza = (resolved as StdioConfig).isolation!
    expect(stanza.homeEnv).toBe('H')
    expect(stanza.pinArgs).toEqual(['--project', '${workspace}'])
    expect(stanza.configSource).toBe('${USER_HOME}/.serena/serena_config.yml')
    expect(stanza.maxChildren).toBe(8)
  })

  it('rejects a stanza missing the required fields at the schema stage', () => {
    expect(() => ConfigSchema({
      transport: 'stdio',
      serverName: 'srv',
      command: 'echo',
      isolation: { mode: 'workspace', expectTools: ['a'] },
    } as never)).toThrow()
    expect(() => ConfigSchema({
      transport: 'stdio',
      serverName: 'srv',
      command: 'echo',
      isolation: { mode: 'workspace', homeEnv: 'H' },
    } as never)).toThrow()
  })
})
