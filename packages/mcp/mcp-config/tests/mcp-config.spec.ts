import { describe, expect, it, vi } from 'vitest'
import {
  expandEnv,
  parseMcpServers,
  normalizeServerEntry,
  applyEnv,
  dedupServers,
  buildRegistrations,
  type McpIsolationConfig,
  type McpServerEntry,
} from '@dsh-cc/mcp-config/src/index.ts'

const ENV: Record<string, string> = {
  TOKEN: 'secret-token',
  PORT: '8080',
  EMPTY: '',
}

describe('normalizeServerEntry', () => {
  it('defaults a command entry to the stdio transport', () => {
    const entry = normalizeServerEntry({ command: 'node', args: ['server.js'] })
    expect(entry).toEqual({
      transport: 'stdio', command: 'node', args: ['server.js'], env: {}, cwd: '',
      toolCallTimeoutMs: 60_000, failOnStartupError: true,
    })
  })

  it('normalizes an explicit stdio entry', () => {
    const entry = normalizeServerEntry({ type: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: { A: '1' }, cwd: '/tmp' })
    expect(entry).toEqual({
      transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: { A: '1' }, cwd: '/tmp',
      toolCallTimeoutMs: 60_000, failOnStartupError: true,
    })
  })

  it('normalizes an http entry', () => {
    const entry = normalizeServerEntry({ type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'x' } })
    expect(entry).toEqual({
      transport: 'streamable-http', url: 'https://example.com/mcp', headers: { Authorization: 'x' },
      toolCallTimeoutMs: 60_000, failOnStartupError: true,
    })
  })

  it('normalizes an sse entry', () => {
    const entry = normalizeServerEntry({ type: 'sse', url: 'https://example.com/sse', headers: { Authorization: 'x' } })
    expect(entry).toEqual({
      transport: 'sse', url: 'https://example.com/sse', headers: { Authorization: 'x' },
      toolCallTimeoutMs: 60_000, failOnStartupError: true,
    })
  })

  it('throws on an unknown transport type', () => {
    const bad = { type: 'websocket', url: 'ws://x' } as unknown as McpServerEntry
    expect(() => normalizeServerEntry(bad)).toThrow(/unsupported MCP transport/i)
  })

  it('throws when an http entry lacks a url', () => {
    expect(() => normalizeServerEntry({ type: 'http' })).toThrow(/url/i)
  })

  it('throws when a stdio entry lacks a command', () => {
    expect(() => normalizeServerEntry({})).toThrow(/command/i)
  })
})

describe('expandEnv', () => {
  it('leaves text without substitutions unchanged', () => {
    expect(expandEnv('plain text', ENV)).toBe('plain text')
  })

  it('substitutes ${VAR} with the surrounding value', () => {
    expect(expandEnv('prefix-${TOKEN}-suffix', ENV)).toBe('prefix-secret-token-suffix')
  })

  it('substitutes ${VAR:-default} with the value when set (including empty)', () => {
    expect(expandEnv('${PORT:-9000}', ENV)).toBe('8080')
    expect(expandEnv('${EMPTY:-9000}', ENV)).toBe('9000')
    expect(expandEnv('${MISSING:-9000}', ENV)).toBe('9000')
  })

  it('throws on an unset variable without a default', () => {
    expect(() => expandEnv('${MISSING}', ENV)).toThrow(/MISSING/i)
  })
})

describe('applyEnv', () => {
  it('expands every env value for a server entry', () => {
    const entry = normalizeServerEntry({ command: 'node', env: { TOKEN: '${TOKEN}', PORT: '${PORT:-9}' } })
    expect(applyEnv(entry, ENV)).toEqual({
      transport: 'stdio',
      command: 'node',
      args: [],
      cwd: '',
      env: { TOKEN: 'secret-token', PORT: '8080' },
      toolCallTimeoutMs: 60_000,
      failOnStartupError: true,
    })
  })

  it('also expands command and args', () => {
    const entry = normalizeServerEntry({ command: 'node-${PORT}', args: ['${PORT}'] })
    expect(applyEnv(entry, ENV)).toMatchObject({
      command: 'node-8080',
      args: ['8080'],
    })
  })
})

describe('parseMcpServers / buildRegistrations', () => {
  it('rejects a non-object body', () => {
    expect(() => parseMcpServers(null)).toThrow(/object/i)
    expect(() => parseMcpServers('nope')).toThrow(/object/i)
  })

  it('rejects a body without mcpServers', () => {
    expect(() => parseMcpServers({})).toThrow(/mcpServers/i)
  })

  it('rejects a non-object mcpServers map', () => {
    expect(() => parseMcpServers({ mcpServers: 'not-an-object' })).toThrow(/mcpServers/i)
  })

  it('rejects when a duplicated server name appears twice in array-form mcpServers', () => {
    const body = {
      mcpServers: [
        { github: { command: 'node' } },
        { github: { command: 'node' } },
      ],
    }
    expect(() => dedupServers(parseMcpServers(body as never))).toThrow(/duplicate/i)
  })

  it('parses a full map and dedupes to unique normalized entries', () => {
    const body = {
      mcpServers: {
        local: { command: 'node', args: ['s.js'] },
        http: { type: 'http', url: 'http://localhost:3000/mcp', headers: {} },
        sse: { type: 'sse', url: 'http://localhost:3001/sse' },
      },
    }
    const servers = dedupServers(parseMcpServers(body))
    expect(servers).toHaveLength(3)
    expect(servers.map(s => s.name).sort()).toEqual(['http', 'local', 'sse'])
  })

  it('builds stdio registrations with expanded env', () => {
    const regs = buildRegistrations(
      { mcpServers: { github: { command: 'npx', args: ['p'], env: { T: '${TOKEN}' } } } },
      { env: ENV },
    )
    expect(regs).toEqual([{
      transport: 'stdio',
      serverName: 'github',
      command: 'npx',
      args: ['p'],
      env: { T: 'secret-token' },
      cwd: '',
      toolCallTimeoutMs: 60_000,
      failOnStartupError: true,
    }])
  })

  it('builds streamable-http registrations', () => {
    const regs = buildRegistrations(
      { mcpServers: { web: { type: 'http', url: 'http://localhost:3000/mcp', headers: { A: '${TOKEN}' } } } },
      { env: ENV },
    )
    expect(regs).toEqual([{
      transport: 'streamable-http',
      serverName: 'web',
      url: 'http://localhost:3000/mcp',
      headers: { A: 'secret-token' },
      toolCallTimeoutMs: 60_000,
      failOnStartupError: true,
    }])
  })

  it('builds sse registrations', () => {
    const regs = buildRegistrations(
      { mcpServers: { feed: { type: 'sse', url: 'http://localhost:3001/sse' } } },
      { env: ENV },
    )
    expect(regs[0]).toMatchObject({ transport: 'sse', serverName: 'feed', url: 'http://localhost:3001/sse' })
  })

  it('applies the enterprise allow/deny hooks in order', () => {
    const seen: string[] = []
    const regs = buildRegistrations(
      { mcpServers: { ok: { command: 'node' }, blocked: { command: 'node' }, silent: { command: 'node' } } },
      {
        env: ENV,
        policy: {
          deny: name => name === 'blocked',
          allow: (name) => {
            seen.push(name)
            return name !== 'silent'
          },
        },
      },
    )
    expect(seen).toEqual(['ok', 'silent'])
    expect(regs.map(r => r.serverName)).toEqual(['ok'])
  })

  it('throws on bad configuration at load time', () => {
    expect(() => buildRegistrations({ mcpServers: { bad: { type: 'http' } } } as never, { env: ENV }))
      .toThrow(/url/i)
  })
})

describe('buildRegistrations serverName normalization', () => {
  it('normalizes invalid characters in a server name to a single dash', () => {
    const regs = buildRegistrations(
      { mcpServers: { 'pxpipe docs': { type: 'http', url: 'https://example.com/mcp' } } },
      { env: ENV },
    )
    expect(regs).toHaveLength(1)
    expect(regs[0]?.serverName).toBe('pxpipe-docs')
    expect(regs[0]?.serverName).toMatch(/^[A-Za-z0-9_-]{1,32}$/)
  })

  it('passes already-valid server names through unchanged', () => {
    const regs = buildRegistrations(
      { mcpServers: { context7: { type: 'stdio', command: 'npx', args: [] } } },
      { env: ENV },
    )
    expect(regs).toHaveLength(1)
    expect(regs[0]?.serverName).toBe('context7')
  })

  it('gives policy hooks the original unnormalized name', () => {
    const seen: string[] = []
    buildRegistrations(
      { mcpServers: { 'pxpipe docs': { type: 'http', url: 'https://example.com/mcp' } } },
      {
        env: ENV,
        policy: {
          allow: (name) => {
            seen.push(name)
            return true
          },
        },
      },
    )
    expect(seen).toEqual(['pxpipe docs'])
  })

  it('truncates overlong server names to the 32-char tool-prefix limit', () => {
    const long = `${'a'.repeat(20)} ${'b'.repeat(19)}`
    const regs = buildRegistrations(
      { mcpServers: { [long]: { type: 'http', url: 'https://example.com/mcp' } } },
      { env: ENV },
    )
    expect(regs).toHaveLength(1)
    const name = regs[0]?.serverName ?? ''
    expect(name.length).toBeGreaterThan(0)
    expect(name.length).toBeLessThanOrEqual(32)
    expect(name).toMatch(/^[A-Za-z0-9_-]{1,32}$/)
  })
})

/** Build a valid isolation object with optional overrides (tests cast invalid shapes too). */
function isolation(overrides: Record<string, unknown> = {}): McpIsolationConfig {
  return {
    mode: 'workspace',
    homeEnv: 'SERENA_HOME',
    expectTools: ['find_symbol'],
    ...overrides,
  } as McpIsolationConfig
}

describe('isolation validation', () => {
  it('accepts the object form and carries it through unchanged (defaults are not materialized)', () => {
    const config = isolation({
      maxChildren: 4,
      pinArgs: ['--project', '${workspace}'],
      configSource: '${USER_HOME}/.serena/serena_config.yml',
      homeLinks: { modes: '${USER_HOME}/.serena/modes' },
      denyTools: ['query_project'],
    })
    const normalized = normalizeServerEntry({ command: 'serena', args: ['start-mcp-server'], isolation: config })
    expect(normalized).toMatchObject({
      transport: 'stdio',
      command: 'serena',
      args: ['start-mcp-server'],
      isolation: {
        mode: 'workspace',
        homeEnv: 'SERENA_HOME',
        expectTools: ['find_symbol'],
        maxChildren: 4,
        pinArgs: ['--project', '${workspace}'],
        configSource: '${USER_HOME}/.serena/serena_config.yml',
        homeLinks: { modes: '${USER_HOME}/.serena/modes' },
        denyTools: ['query_project'],
      },
    })
    const carried = (normalized as { isolation?: Record<string, unknown> }).isolation ?? {}
    expect(carried).not.toHaveProperty('idleTtlMs')
    expect(carried).not.toHaveProperty('acquireTimeoutMs')
    expect(carried).not.toHaveProperty('drainTimeoutMs')
    expect(carried).not.toHaveProperty('configName')
  })

  it('rejects a network transport with isolation', () => {
    for (const type of ['http', 'streamable-http', 'sse'] as const) {
      expect(() => normalizeServerEntry({ type, url: 'http://localhost:3000/mcp', isolation: isolation() }))
        .toThrow(/isolation.*stdio|stdio.*isolation/i)
    }
  })

  it('rejects a non-object isolation value (no string shorthand)', () => {
    const bad = (value: unknown) => ({ command: 'serena', isolation: value as McpIsolationConfig })
    expect(() => normalizeServerEntry(bad('workspace'))).toThrow(/isolation.*object/i)
    expect(() => normalizeServerEntry(bad(null))).toThrow(/isolation.*object/i)
    expect(() => normalizeServerEntry(bad(['workspace']))).toThrow(/isolation.*object/i)
  })

  it('requires isolation.mode to be "workspace"', () => {
    expect(() => normalizeServerEntry({ command: 'serena', isolation: isolation({ mode: undefined }) })).toThrow(/mode/i)
    expect(() => normalizeServerEntry({ command: 'serena', isolation: isolation({ mode: 'project' }) })).toThrow(/mode/i)
  })

  it('requires isolation.homeEnv', () => {
    expect(() => normalizeServerEntry({ command: 'serena', isolation: isolation({ homeEnv: undefined }) })).toThrow(/homeEnv/i)
    expect(() => normalizeServerEntry({ command: 'serena', isolation: isolation({ homeEnv: '' }) })).toThrow(/homeEnv/i)
  })

  it('requires a non-empty expectTools list', () => {
    expect(() => normalizeServerEntry({ command: 'serena', isolation: isolation({ expectTools: undefined }) })).toThrow(/expectTools/i)
    expect(() => normalizeServerEntry({ command: 'serena', isolation: isolation({ expectTools: [] }) })).toThrow(/expectTools/i)
    expect(() => normalizeServerEntry({ command: 'serena', isolation: isolation({ expectTools: 'find_symbol' }) })).toThrow(/expectTools/i)
  })

  it('rejects an expectTools/denyTools overlap', () => {
    expect(() => normalizeServerEntry({
      command: 'serena',
      isolation: isolation({ denyTools: ['find_symbol', 'query_project'] }),
    })).toThrow(/disjoint|overlap/i)
    expect(() => normalizeServerEntry({
      command: 'serena',
      isolation: isolation({ denyTools: ['query_project'] }),
    })).not.toThrow()
  })

  it('rejects a literal --project token or --project=* form in command/args', () => {
    const withArgs = (args: string[]) => ({ command: 'serena', args, isolation: isolation() })
    expect(() => normalizeServerEntry(withArgs(['start-mcp-server', '--project', '/x']))).toThrow(/--project/)
    expect(() => normalizeServerEntry(withArgs(['start-mcp-server', '--project=/x']))).toThrow(/--project/)
    expect(() => normalizeServerEntry({
      command: '--project=x',
      args: [],
      isolation: isolation(),
    })).toThrow(/--project/)
    expect(() => normalizeServerEntry(withArgs(['start-mcp-server', '--projection', '--project-from-cwd']))).not.toThrow()
  })

  it('confines ${workspace} to pinArgs', () => {
    expect(() => normalizeServerEntry({
      command: 'serena',
      isolation: isolation({ pinArgs: ['--project', '${workspace}'] }),
    })).not.toThrow()
    expect(() => normalizeServerEntry({ command: 'serena', args: ['--root=${workspace}'], isolation: isolation() }))
      .toThrow(/workspace[^]*pinArgs|pinArgs[^]*workspace|workspace/i)
    expect(() => normalizeServerEntry({ command: '${workspace}/serena', isolation: isolation() })).toThrow(/workspace/i)
    expect(() => normalizeServerEntry({ command: 'serena', env: { PROJ: '${workspace}' }, isolation: isolation() })).toThrow(/workspace/i)
    expect(() => normalizeServerEntry({ command: 'serena', cwd: '${workspace}', isolation: isolation() })).toThrow(/workspace/i)
    expect(() => normalizeServerEntry({
      command: 'serena',
      isolation: isolation({ configSource: '${workspace}/serena_config.yml' }),
    })).toThrow(/workspace/i)
    expect(() => normalizeServerEntry({
      command: 'serena',
      isolation: isolation({ configName: '${workspace}.yml' }),
    })).toThrow(/workspace/i)
    expect(() => normalizeServerEntry({
      command: 'serena',
      isolation: isolation({ homeLinks: { modes: '${workspace}/modes' } }),
    })).toThrow(/workspace/i)
  })

  it('rejects a contexts key in homeLinks', () => {
    expect(() => normalizeServerEntry({
      command: 'serena',
      isolation: isolation({ homeLinks: { contexts: '${USER_HOME}/.serena/contexts' } }),
    })).toThrow(/contexts/i)
    expect(() => normalizeServerEntry({
      command: 'serena',
      isolation: isolation({ homeLinks: { modes: '${USER_HOME}/.serena/modes', prompt_templates: '${USER_HOME}/.serena/prompt_templates' } }),
    })).not.toThrow()
  })
})

describe('isolation normalization', () => {
  it('strips standalone --project-from-cwd from isolated args and logs a debug note', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    try {
      const originalArgs = ['start-mcp-server', '--context', 'claude-code', '--project-from-cwd']
      const normalized = normalizeServerEntry({ command: 'serena', args: originalArgs, isolation: isolation() })
      expect(normalized).toMatchObject({
        transport: 'stdio',
        args: ['start-mcp-server', '--context', 'claude-code'],
      })
      expect(debug).toHaveBeenCalled()
      expect(debug.mock.calls.flat().map(String).join(' ')).toMatch(/--project-from-cwd/)
      expect(originalArgs).toEqual(['start-mcp-server', '--context', 'claude-code', '--project-from-cwd'])
    } finally {
      debug.mockRestore()
    }
  })

  it('keeps non-standalone --project-from-cwd forms in isolated args', () => {
    const normalized = normalizeServerEntry({
      command: 'serena',
      args: ['--project-from-cwd=1', 'x--project-from-cwd'],
      isolation: isolation(),
    })
    expect(normalized).toMatchObject({ args: ['--project-from-cwd=1', 'x--project-from-cwd'] })
  })

  it('does not strip --project-from-cwd for non-isolated entries (bit-for-bit)', () => {
    const normalized = normalizeServerEntry({ command: 'serena', args: ['start-mcp-server', '--project-from-cwd'] })
    expect(normalized).toMatchObject({ args: ['start-mcp-server', '--project-from-cwd'] })
    expect(normalized).not.toHaveProperty('isolation')
  })

  it('does not inject an isolation key for non-isolated entries', () => {
    const normalized = normalizeServerEntry({ command: 'node' })
    expect(Object.hasOwn(normalized, 'isolation')).toBe(false)
  })
})

describe('toolCallTimeoutMs passthrough', () => {
  it('uses the declared timeout on stdio entries', () => {
    const normalized = normalizeServerEntry({ command: 'node', toolCallTimeoutMs: 123_456 })
    expect(normalized).toMatchObject({ transport: 'stdio', toolCallTimeoutMs: 123_456, failOnStartupError: true })
  })

  it('uses the declared timeout on network entries', () => {
    expect(normalizeServerEntry({ type: 'http', url: 'https://example.com/mcp', toolCallTimeoutMs: 90_000 }))
      .toMatchObject({ transport: 'streamable-http', toolCallTimeoutMs: 90_000 })
    expect(normalizeServerEntry({ type: 'sse', url: 'https://example.com/sse', toolCallTimeoutMs: 90_001 }))
      .toMatchObject({ transport: 'sse', toolCallTimeoutMs: 90_001 })
  })

  it('keeps the hardcoded 60_000 when absent', () => {
    expect(normalizeServerEntry({ command: 'node' })).toMatchObject({ toolCallTimeoutMs: 60_000 })
    expect(normalizeServerEntry({ type: 'http', url: 'https://example.com/mcp' })).toMatchObject({ toolCallTimeoutMs: 60_000 })
    expect(normalizeServerEntry({ type: 'sse', url: 'https://example.com/sse' })).toMatchObject({ toolCallTimeoutMs: 60_000 })
  })
})

describe('isolation environment handling', () => {
  it('leaves sentinel fields verbatim through applyEnv while expanding the transport strings', () => {
    const raw = isolation({
      pinArgs: ['--project', '${workspace}', '--user-home', '${USER_HOME}/.serena'],
      configSource: '${USER_HOME}/.serena/serena_config.yml',
      configName: '${DSH_HOME}-serena.yml',
      homeLinks: {
        modes: '${USER_HOME}/.serena/modes',
        prompt_templates: '${DSH_HOME}/prompt_templates',
      },
      denyTools: ['query_project'],
    })
    const normalized = normalizeServerEntry({
      command: 'serena-${PORT}',
      args: ['--token', '${TOKEN}'],
      env: { A: '${TOKEN}' },
      cwd: '${TOKEN}/dir',
      isolation: raw,
    })
    const applied = applyEnv(normalized, ENV)
    expect(applied).toMatchObject({
      transport: 'stdio',
      command: 'serena-8080',
      args: ['--token', 'secret-token'],
      env: { A: 'secret-token' },
      cwd: 'secret-token/dir',
    })
    expect((applied as { isolation?: unknown }).isolation).toEqual(raw)
  })

  it('does not throw at load for unset ${USER_HOME}/${DSH_HOME}/workspace sentinels in isolation', () => {
    const raw = isolation({
      pinArgs: ['--project', '${workspace}'],
      configSource: '${USER_HOME}/.serena/serena_config.yml',
      homeLinks: { modes: '${USER_HOME}/.serena/modes', prompts: '${DSH_HOME}/prompts' },
    })
    const regs = buildRegistrations(
      { mcpServers: { serena: { command: 'serena', args: ['start-mcp-server', '--project-from-cwd'], isolation: raw } } },
      { env: {} },
    )
    expect(regs).toHaveLength(1)
    expect((regs[0] as { isolation?: unknown }).isolation).toEqual(raw)
  })

  it('carries isolation through buildRegistrations unharmed alongside expanded command/args/env', () => {
    const raw = isolation({
      pinArgs: ['--project', '${workspace}'],
      configSource: '${USER_HOME}/.serena/serena_config.yml',
      homeLinks: { modes: '${USER_HOME}/.serena/modes' },
      denyTools: ['query_project'],
    })
    const regs = buildRegistrations(
      {
        mcpServers: {
          serena: {
            command: 'serena-${PORT}',
            args: ['start-mcp-server', '--project-from-cwd', '${TOKEN}'],
            env: { TOKEN: '${TOKEN}' },
            isolation: raw,
            toolCallTimeoutMs: 45_000,
          },
        },
      },
      { env: ENV },
    )
    expect(regs).toHaveLength(1)
    expect(regs[0]).toMatchObject({
      transport: 'stdio',
      serverName: 'serena',
      command: 'serena-8080',
      args: ['start-mcp-server', 'secret-token'],
      env: { TOKEN: 'secret-token' },
      toolCallTimeoutMs: 45_000,
      failOnStartupError: true,
    })
    expect((regs[0] as { isolation?: unknown }).isolation).toEqual(raw)
  })

  it('still expands ordinary entries and their toolCallTimeoutMs registration field', () => {
    const regs = buildRegistrations(
      { mcpServers: { plain: { command: 'node', args: ['${TOKEN}'], toolCallTimeoutMs: 75_000 } } },
      { env: ENV },
    )
    expect(regs[0]).toMatchObject({
      transport: 'stdio',
      serverName: 'plain',
      command: 'node',
      args: ['secret-token'],
      toolCallTimeoutMs: 75_000,
    })
    expect(Object.hasOwn(regs[0] as object, 'isolation')).toBe(false)
  })
})
