import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import * as commandReleaseNotes from '@dsh-cc/command-release-notes'
import { CHANGELOG, renderReleaseNotes } from '@dsh-cc/command-release-notes/release-notes'

/** Harness 0.3.0: live Session fixture (the store's direct create is gone). */
async function liveSession(ctx: Context, id: SessionId, meta?: { cwd?: string }): Promise<Session> {
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
  return createLiveSession(ctx, { id, ...(meta === undefined ? {} : { meta }) })
}


async function harness(): Promise<{
  ctx: Context
  agent: Agent
  plugin: Awaited<ReturnType<Context['plugin']>>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(CommandRuntime)
    if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
    if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const plugin = await ctx.plugin(commandReleaseNotes)
  const session = await liveSession(ctx, SessionId(`command-release-notes-${Math.random()}`))
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox: null as never,
    ctx: new Context(),
    get status(): 'idle' { return 'idle' },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  await ctx.agents.register(agent)
  return { ctx, agent, plugin }
}

describe('@dsh-cc/command-release-notes registration', () => {
  it('registers one global command with Loader-safe exports and disposes it', async () => {
    expect(commandReleaseNotes.name).toBe('command-release-notes')
    expect(commandReleaseNotes.inject).toEqual(['commands'])
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(commandReleaseNotes)).toBe(commandReleaseNotes)
    const { ctx, agent, plugin } = await harness()
    expect(ctx.commands.find(agent, 'release-notes')).toBeDefined()
    await plugin.dispose()
    expect(ctx.commands.find(agent, 'release-notes')).toBeUndefined()
  })
})

describe('/release-notes content', () => {
  it('embeds a seeded changelog with the version section', () => {
    expect(CHANGELOG).toContain('# Release notes')
    expect(CHANGELOG).toContain('Permissions')
    expect(CHANGELOG).toContain('Commands')
  })
  it('newest section version tracks this package version', async () => {
    // Drift tripwire: the constant is an author-time snapshot, so without this
    // pin a version bump leaves the command reporting a stale release (it once
    // shipped 0.1.0-rc.5 facts at 0.9.4). Offline-safe: reads the package's own
    // manifest, no network.
    const { readFile } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url))
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { version: string }
    const newestSection = /^## (\S+)/mu.exec(CHANGELOG)
    expect(newestSection?.[1]).toBe(manifest.version)
  })
  it('renders a bounded prefix of lines', () => {
    const short = renderReleaseNotes(CHANGELOG, 4)
    expect(short.split('\n')).toHaveLength(4)
    expect(short.startsWith('# Release notes')).toBe(true)
  })
  it('renders the full changelog when no limit is requested', () => {
    expect(renderReleaseNotes(CHANGELOG)).toBe(CHANGELOG.replace(/\r\n/gu, '\n'))
  })
})

describe('/release-notes human command', () => {
  it('prints the bundled release notes', async () => {
    const { ctx, agent } = await harness()
    const execution = await ctx.commands.execute(agent, '/release-notes', [], new AbortController().signal)
    expect(execution?.result.kind).toBe('success')
    const text = (execution?.result as { text: string }).text
    expect(text).toContain('# Release notes')
    expect(text).toContain('0.9.4')
  })
  it('honors a line-count argument and ignores an invalid one', async () => {
    const { ctx, agent } = await harness()
    const short = await ctx.commands.execute(agent, '/release-notes 3', [], new AbortController().signal)
    expect((short?.result as { text: string }).text.split('\n')).toHaveLength(3)
    const full = await ctx.commands.execute(agent, '/release-notes bogus', [], new AbortController().signal)
    expect((full?.result as { text: string }).text).toContain('0.9.4')
  })
})


describe('/release-notes trailing help request', () => {
  it('answers `/release-notes help` with the rendered usage text, not a model turn', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(CommandRuntime)
        if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
        if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(commandReleaseNotes)
  const session = await liveSession(ctx, SessionId(`release-notes-${Math.random()}`))
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox: null as never,
    ctx: new Context(),
    get status(): 'idle' { return 'idle' },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  await ctx.agents.register(agent)
  return agent
    const execution = await ctx.commands.execute(agent, '/release-notes help', [], new AbortController().signal)
    expect(execution?.result.kind).toBe('success')
    const text = (execution?.result as { text: string }).text
    expect(text).toContain('/release-notes')
    expect(text).toContain('Usage:')
    expect(text).toContain('lines')
  })
})
