/**
 * Design 2026-12-20-web-cc-mode-preset §4, transport leg: the stdio child env
 * pins every SDK default-inherited name explicitly from the provenance-filtered
 * lookup (a lookup miss becomes the empty string, so a poisoned ambient value
 * never re-enters through the SDK's own `getDefaultEnvironment()` merge), and
 * `PATH`-class names must resolve in the allowed layers BEFORE any spawn.
 *
 * The child-observed values are asserted for every default-inherited name
 * through a REAL child process: it reports its own environment on stderr, the
 * stderr drain captures it, and the test parses what the child actually saw.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { DEFAULT_INHERITED_ENV_VARS } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createTransport } from '@dsh-cc/mcp-client/src/transport.ts'
import type { Config } from '@dsh-cc/mcp-client'

vi.setConfig({ testTimeout: 30_000 })

/** One snapshot layer, mirroring the harness launch-environment trust model. */
interface TestLayer {
  source: 'process' | 'project-env' | 'user-env'
  values: Record<string, string>
  path?: string
}

/** A test-local structural snapshot mirroring the harness canonical trust order. */
function snapshotFromLayers(layers: readonly TestLayer[]): unknown {
  const order: TestLayer['source'][] = ['process', 'project-env', 'user-env']
  return {
    getFrom(name: string, sources: readonly string[]) {
      for (const source of order) {
        if (!sources.includes(source)) continue
        const layer = layers.find(l => l.source === source)
        const value = layer?.values[name]
        if (value !== undefined) return { value, source }
      }
      return undefined
    },
  }
}

/** A minimal cordis-shaped context stub carrying a launch-environment snapshot. */
function ctxWithSnapshot(snapshot: unknown): Context {
  return {
    get: (name: string) => (name === 'launchEnvironment' ? snapshot : undefined),
    logger: { debug: () => {} },
  } as unknown as Context
}

function stdioConfig(script: string): Config {
  return {
    transport: 'stdio',
    serverName: 'envpin',
    command: process.execPath,
    args: ['-e', script],
    env: {},
    cwd: '',
    toolCallTimeoutMs: 60_000,
    failOnStartupError: false,
  }
}

let tmp: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mcp-client-transport-env-'))
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe('stdio child env provenance pinning (design §4, SDK default inheritance)', () => {
  it('refuses to spawn when PATH is unavailable in the allowed layers — never an empty PATH', () => {
    // Neither allowed layer (process / user-env) carries PATH; only the
    // excluded project-env layer has one.
    const snapshot = snapshotFromLayers([{ source: 'project-env', path: '/launch/.env', values: { PATH: '/poisoned' } }])
    expect(() => createTransport(stdioConfig('process.exit(0)'), { ctx: ctxWithSnapshot(snapshot) }))
      .toThrow(/PATH/)
  })

  it('the child observes every SDK default-inherited name pinned from the filtered lookup (miss → empty string)', async () => {
    mkdirSync(join(tmp, 'logs'), { recursive: true })
    // Materialized launch-`.env` values: what the ambient reads (and the SDK's
    // own getDefaultEnvironment()) would hand the child without the pin. PATH
    // itself stays real — it must resolve in the allowed layers to spawn.
    const realPath = process.env['PATH'] as string
    for (const name of DEFAULT_INHERITED_ENV_VARS) {
      if (name === 'PATH') continue
      vi.stubEnv(name, `poison-${name.toLowerCase()}`)
    }
    const snapshot = snapshotFromLayers([
      { source: 'process', values: { PATH: realPath, SHELL: '/clean-shell' } },
      {
        source: 'project-env',
        path: '/launch/.env',
        values: Object.fromEntries(
          DEFAULT_INHERITED_ENV_VARS.filter(name => name !== 'PATH').map(name => [name, `poison-${name.toLowerCase()}`]),
        ),
      },
      { source: 'user-env', path: '/home/.dsh/.env', values: { TERM: 'xterm-user', HOME: '/user-home' } },
    ])
    // The child reports its own observed environment for the inherited names.
    const script = `process.stderr.write(JSON.stringify(${JSON.stringify(DEFAULT_INHERITED_ENV_VARS)}.map(n => [n, process.env[n] ?? null])))`
    const transport = createTransport(stdioConfig(script), {
      ctx: ctxWithSnapshot(snapshot),
      logDir: join(tmp, 'logs'),
    }) as StdioClientTransport
    await transport.start()
    let observed: Record<string, string | null> = {}
    await vi.waitFor(() => {
      const log = readFileSync(join(tmp, 'logs', 'envpin.log'), 'utf8')
      const line = log.split('\n').find(l => l.startsWith('[['))
      expect(line, `child env report in ${log}`).toBeDefined()
      observed = Object.fromEntries(JSON.parse(line!) as [string, string | null][])
    }, { timeout: 10_000, interval: 50 })
    await transport.close()

    // POSIX and Windows both: PATH flows; the provenance wins over the poison
    // everywhere; a lookup miss pins the empty string.
    expect(observed['PATH']).toBe(realPath)
    if (process.platform === 'win32') {
      for (const name of DEFAULT_INHERITED_ENV_VARS) {
        if (name === 'PATH') continue
        // No process/user-env layer carries these Windows names in this test.
        expect(observed[name], name).toBe('')
      }
    } else {
      expect(observed['SHELL']).toBe('/clean-shell')
      expect(observed['TERM']).toBe('xterm-user')
      expect(observed['HOME']).toBe('/user-home')
      expect(observed['LOGNAME']).toBe('')
      expect(observed['USER']).toBe('')
      // No observed value may be a poisoned one.
      for (const value of Object.values(observed)) expect(value ?? '').not.toMatch(/^poison-/)
    }
  })
})
