/**
 * The cc-shell glue scope-cut knobs (design 2026-12-20-web-cc-plugin-layer §
 * Trust boundary and § disabledComponents): the web row's `false` knobs skip
 * each gated surface BEFORE mounting, while absent knobs reproduce today's
 * TUI behavior. Also covers the item-8 glue-row config-change reload (one
 * surviving registry, no stale commands or descriptors) and rescan
 * serialization.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply, type Config } from '@dsh-cc/bundle-shell/src/index.ts'
import { CcPluginsService } from '@dsh-cc/bundle-shell/src/ccPlugins.ts'
import { SettingsProvider } from '@dsh-cc/settings'

/** A commands seam that tracks live (undisposed) command names with an event log. */
function createCommandsSeam(): { register: (d: { name: string }) => () => void; live: () => string[]; events: string[] } {
  const active = new Set<string>()
  const events: string[] = []
  return {
    events,
    register: (definition) => {
      active.add(definition.name)
      events.push(`register:${definition.name}`)
      return () => {
        active.delete(definition.name)
        events.push(`dispose:${definition.name}`)
      }
    },
    live: () => Array.from(active),
  }
}

/** A systemPrompt double recording registered sections. */
function createSystemPrompt(): { rows: string[]; section(row: { name: string; order: number; text: () => string }): void } {
  const rows: string[] = []
  return { rows, section: row => { rows.push(row.name) } }
}

/** A settings provider double with the volatile overlay surface. */
class MemorySettings extends SettingsProvider {
  private doc: Record<string, unknown> = {}
  readonly writable = true
  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(this.doc)
  }
  protected persist(ns: never, section: Record<string, unknown>): Promise<void> {
    Object.assign(this.doc, { [ns as string]: section })
    return Promise.resolve()
  }
}

let ctx: Context
let tmpRoot: string
let commands: ReturnType<typeof createCommandsSeam>
let systemPrompt: ReturnType<typeof createSystemPrompt>

function writePlugin(root: string, name: string, commandName: string, extra?: Record<string, unknown>): void {
  mkdirSync(join(root), { recursive: true })
  writeFileSync(join(root, 'plugin.json'), JSON.stringify({
    name,
    version: '0.1.0',
    commands: {
      [commandName]: { description: `command from ${name}`, content: `# ${name}\n\nhello` },
    },
    ...extra,
  }, null, 2))
}

beforeEach(() => {
  ctx = new Context()
  commands = createCommandsSeam()
  ctx.provide('commands', commands)
  systemPrompt = createSystemPrompt()
  ctx.provide('systemPrompt', systemPrompt)
  tmpRoot = mkdtempSync(join(tmpdir(), 'cc-shell-knobs-'))
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(tmpRoot, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe('cc-shell glue scope-cut knobs', () => {
  it('pluginManager:false skips the manager service; default mounts it', async () => {
    await apply(ctx, { pluginDirs: [], pluginManager: false })
    expect(ctx.get('ccPluginManager')).toBeUndefined()
    const second = new Context()
    second.provide('commands', createCommandsSeam())
    try {
      await apply(second, { pluginDirs: [] })
      expect(second.get('ccPluginManager')).toBeDefined()
    } finally {
      await second.fiber.dispose()
    }
  })

  it('pluginRules:false skips the rules seam and the cc:plugin-rules prompt section', async () => {
    await apply(ctx, { pluginDirs: [], pluginRules: false })
    expect(ctx.get('rules')).toBeUndefined()
    expect(systemPrompt.rows).not.toContain('cc:plugin-rules')
    const second = new Context()
    second.provide('commands', createCommandsSeam())
    second.provide('systemPrompt', systemPrompt)
    try {
      await apply(second, { pluginDirs: [] })
      expect(second.get('rules')).toBeDefined()
      expect(systemPrompt.rows).toContain('cc:plugin-rules')
    } finally {
      await second.fiber.dispose()
    }
  })

  it('foreignRules:false skips the cc:foreign-rules prompt section', async () => {
    await apply(ctx, { pluginDirs: [], foreignRules: false })
    expect(systemPrompt.rows).not.toContain('cc:foreign-rules')
    const second = new Context()
    second.provide('commands', createCommandsSeam())
    second.provide('systemPrompt', systemPrompt)
    try {
      await apply(second, { pluginDirs: [] })
      expect(systemPrompt.rows).toContain('cc:foreign-rules')
    } finally {
      await second.fiber.dispose()
    }
  })

  it('pluginMcp:false skips all five sites: no seam, no registry, no .mcp.json read, no notice paths', async () => {
    // Site 3 poison: an explicit mcpConfigFiles file that WOULD mount (and
    // fail loudly through the warn channel) if the loop ran.
    const poison = join(tmpRoot, 'poison.mcp.json')
    writeFileSync(poison, JSON.stringify({ mcpServers: { boom: { command: 'false' } } }))
    const warns: string[] = []
    const infos: string[] = []
    const spy = vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.join(' ')) })
    const infoSpyFirst = vi.spyOn(ctx.logger, 'info').mockImplementation((...args: unknown[]) => { infos.push(args.join(' ')) })
    await apply(ctx, {
      pluginDirs: [],
      mcpConfigFiles: [poison],
      pluginMcp: false,
    })
    spy.mockRestore()
    infoSpyFirst.mockRestore()
    // Site 2: no cc-mcp-seam child.
    expect(ctx.get('mcp')).toBeUndefined()
    // Site 1: no mcpConnections bootstrap on the root realm.
    expect(ctx[Context.root].get('mcpConnections', false)).toBeUndefined()
    // Site 3: the .mcp.json mount loop never ran (no server was mounted).
    expect(infos.some(text => text.includes('mcp server'))).toBe(false)
    expect(warns.some(text => text.includes('failed to mount MCP server'))).toBe(false)
    // Default control: the same poison file runs the loop and mounts the server.
    const second = new Context()
    second.provide('commands', createCommandsSeam())
    const secondInfo: string[] = []
    const infoSpy = vi.spyOn(second.logger, 'info').mockImplementation((...args: unknown[]) => { secondInfo.push(args.join(' ')) })
    try {
      await apply(second, { pluginDirs: [], mcpConfigFiles: [poison] })
      infoSpy.mockRestore()
      expect(secondInfo.some(text => text.includes('mcp server boom mounted'))).toBe(true)
      expect(second.get('mcpConnections', false)).toBeDefined()
    } finally {
      await second.fiber.dispose()
    }
  })

  it('pluginHooks/pluginSubagents/pluginRules/pluginMcp false thread disabledComponents into every mount', async () => {
    const dir = join(tmpRoot, 'declarer')
    mkdirSync(dir, { recursive: true })
    writePlugin(dir, 'declarer', 'hello', {
      hooks: { SessionStart: [{ matcher: '*', hooks: [] }] },
      mcpServers: { srv: { command: 'echo' } },
      agents: ['agents'],
    })
    mkdirSync(join(dir, 'agents'), { recursive: true })
    writeFileSync(join(dir, 'agents', 'helper.md'), '---\ndescription: helper\n---\npersona\n')
    await apply(ctx, {
      pluginDirs: [dir],
      pluginMcp: false,
      pluginHooks: false,
      pluginSubagents: false,
      pluginRules: false,
      pluginManager: false,
    })
    const summary = ctx.ccPlugins.list().find(entry => entry.name === 'declarer')!
    const tallyOf = (kind: string) => summary.components.find(component => component.kind === kind)
    expect(tallyOf('hooks')?.reasons.some(reason => reason.includes('disabledComponents.hooks'))).toBe(true)
    expect(tallyOf('mcpServers')?.reasons.some(reason => reason.includes('disabledComponents.mcp'))).toBe(true)
    expect(tallyOf('agents')?.reasons.some(reason => reason.includes('disabledComponents.subagents'))).toBe(true)
  })

  it('reservedCommandNames threads to every mounted plugin with the attributable skip reason', async () => {
    const dir = join(tmpRoot, 'moder')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
      name: 'moder',
      commands: {
        model: { description: 'picker', content: 'pick' },
        free: { description: 'free', content: 'body' },
      },
    }))
    await apply(ctx, { pluginDirs: [dir], reservedCommandNames: ['model', 'file'], pluginManager: false })
    expect(commands.live()).toEqual(['free'])
    const commands_ = ctx.ccPlugins.listPluginCommands()
    expect(commands_.map(info => info.name)).toEqual(['moder:free'])
    const summary = ctx.ccPlugins.list()[0]!
    expect(summary.components.find(component => component.kind === 'commands')?.reasons.some(reason => reason.includes('reserved'))).toBe(true)
  })
})

describe('cc-shell glue user-scope discoveryScope', () => {
  it("scope 'user': only user-leg enablement mounts; the scope-bound settings seam registers the overlay", async () => {
    // Isolate the deterministic homes: HOME pins the os.homedir()/.claude
    // literal; the dshHomePath service pin points at the dsh fixture home.
    const home = join(tmpRoot, 'home')
    const claude = join(home, '.claude')
    mkdirSync(join(claude, 'plugins'), { recursive: true })
    const dsh = join(tmpRoot, 'dsh-home')
    mkdirSync(join(dsh, 'plugins'), { recursive: true })
    vi.stubEnv('HOME', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(tmpRoot, 'poison-claude'))

    const installA = join(tmpRoot, 'install-alpha')
    const installDecoy = join(tmpRoot, 'install-decoy')
    writePlugin(installA, 'alpha', 'alpha-command', { settings: { agent: 'alpha-model' } })
    writePlugin(installDecoy, 'decoy', 'decoy-command')

    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'alpha@official': true } }))
    writeFileSync(join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: {
        'alpha@official': [{ scope: 'user', installPath: installA, lastUpdated: '2026-01-01' }],
        'decoy@official': [{ scope: 'user', installPath: installDecoy, lastUpdated: '2026-01-01' }],
      },
    }))
    writeFileSync(join(dsh, 'settings.json'), JSON.stringify({ enabledPlugins: {} }))
    // Poison vectors: project-leg enablement at the launch cwd and a
    // CLAUDE_CONFIG_DIR-homed poisoned decoy — both inert under scope user.
    mkdirSync(join(tmpRoot, '.claude'), { recursive: true })
    writeFileSync(join(tmpRoot, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'decoy@official': true } }))
    const poisonClaude = join(tmpRoot, 'poison-claude')
    mkdirSync(join(poisonClaude, 'plugins'), { recursive: true })
    writeFileSync(join(poisonClaude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'decoy@official': true } }))
    writeFileSync(join(poisonClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: { 'decoy@official': [{ scope: 'user', installPath: installDecoy, lastUpdated: '2026-12-01' }] },
    }))

    await ctx.plugin(MemorySettings)
    ctx.provide('dshHomePath', () => dsh)
    await apply(ctx, {
      discoveryScope: 'user',
      cwd: tmpRoot,
      pluginManager: false,
      reservedCommandNames: ['model', 'file'],
    })
    const names = ctx.ccPlugins.list().map(entry => entry.name).sort()
    expect(names).toEqual(['alpha'])
    expect(commands.live()).toEqual(['alpha-command'])
    // The scope-bound settings seam registered alpha's overlay namespace.
    const settings = ctx.get('settings') as SettingsProvider
    expect(settings.get('plugin-alpha' as never)).toEqual({ agent: 'alpha-model' })
    expect(settings.hasVolatileRegistration('plugin-alpha' as never)).toBe(true)
  })
})

describe('cc-shell glue-row config-change reload (item 8 control)', () => {
  it('one surviving registry, no stale commands or descriptors after a glue-row reload', async () => {
    const alphaDir = join(tmpRoot, 'alpha')
    writePlugin(alphaDir, 'alpha', 'alpha-command')
    const betaDir = join(tmpRoot, 'beta')
    writePlugin(betaDir, 'beta', 'beta-command')

    const first = ctx.plugin({
      name: 'cc-shell-glue',
      apply: (c: Context) => apply(c, { pluginDirs: [alphaDir], pluginManager: false }),
    })
    await first
    const firstRegistry = ctx.ccPlugins
    expect(firstRegistry.list().map(entry => entry.name)).toEqual(['alpha'])
    expect(commands.live()).toEqual(['alpha-command'])

    await first.dispose()
    expect(commands.live()).toEqual([])

    const second = ctx.plugin({
      name: 'cc-shell-glue',
      apply: (c: Context) => apply(c, { pluginDirs: [betaDir], pluginManager: false }),
    })
    await second
    // One surviving registry: the root publication is the new instance.
    expect(ctx.ccPlugins).not.toBe(firstRegistry)
    expect(ctx.ccPlugins.list().map(entry => entry.name)).toEqual(['beta'])
    // No stale commands and no stale per-plugin descriptors.
    expect(commands.live()).toEqual(['beta-command'])
    expect(ctx.ccPlugins.listPluginCommands().map(info => info.name)).toEqual(['beta:beta-command'])
    await second.dispose()
    expect(commands.live()).toEqual([])
  })
})

describe('cc-shell rescan serialization', () => {
  it('concurrent rescans never interleave a clear-and-rebuild', async () => {
    const alphaDir = join(tmpRoot, 'alpha')
    writePlugin(alphaDir, 'alpha', 'alpha-command')
    await apply(ctx, { pluginDirs: [alphaDir], pluginManager: false })
    expect(ctx.ccPlugins.list()).toHaveLength(1)
    const [errorsA, errorsB] = await Promise.all([ctx.ccPlugins.rescan(), ctx.ccPlugins.rescan()])
    expect(errorsA).toEqual([])
    expect(errorsB).toEqual([])
    // Serialized passes alternate dispose/register strictly; an interleaved
    // (unsynchronized) pair leaks a second registration of the same command.
    expect(commands.events).toEqual([
      'register:alpha-command',
      'dispose:alpha-command',
      'register:alpha-command',
      'dispose:alpha-command',
      'register:alpha-command',
    ])
    expect(commands.live()).toEqual(['alpha-command'])
    expect(ctx.ccPlugins.list()).toHaveLength(1)
  })

  it('a mid-flight rescan serializes mounts; a service-constructed registry stays coherent', async () => {
    const alphaDir = join(tmpRoot, 'alpha')
    writePlugin(alphaDir, 'alpha', 'alpha-command')
    const service = new CcPluginsService(ctx, { pluginDirs: [alphaDir] })
    await service.mountAll()
    expect(service.list()).toHaveLength(1)
    await Promise.all([service.rescan(), service.rescan(), service.rescan()])
    expect(service.list()).toHaveLength(1)
    expect(commands.live()).toEqual(['alpha-command'])
  })
})
