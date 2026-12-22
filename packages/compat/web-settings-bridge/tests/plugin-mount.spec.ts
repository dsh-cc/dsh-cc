import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as bridge from '@dsh-cc/web-settings-bridge'

/**
 * These cases mount the plugin on a REAL cordis context instead of constructing
 * the bridge directly. That distinction is the whole point: `apply` wires the
 * triggers, and a direct-construction test cannot see a wiring mistake. One
 * shipped-would-have-been-dead case was exactly this — an `effect` callback that
 * closed the bridge while returning the disposer, which ran at apply time and
 * silently disabled every trigger after it.
 */

/** The `web` entry a stub editor reports. */
function webEntry(config: Record<string, unknown> = { fetchProvider: 'http' }) {
  return { options: { id: 'web', name: '@deepseek-ai/dsh-web', config } }
}

/** Poll until `predicate` holds, so a detached trigger chain can settle. */
async function until(predicate: () => boolean, budgetMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return predicate()
}

let space: string | undefined

/** A throwaway DSH_HOME holding a settings file, with the env pointed at it. */
function home(body: string): string {
  space = mkdtempSync(join(tmpdir(), 'web-bridge-mount-'))
  writeFileSync(join(space, 'settings.json'), body)
  vi.stubEnv('DSH_HOME', space)
  return space
}

afterEach(() => {
  vi.unstubAllEnvs()
  if (space !== undefined) rmSync(space, { recursive: true, force: true })
  space = undefined
})

/** Mount `apply` on a real context with the services the launcher provides. */
function mount(liveEntry = webEntry()) {
  const edits: Array<Record<string, unknown>> = []
  const ctx = new Context()
  ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
  ctx.provide('configEditor', {
    entries: () => [liveEntry],
    edit: async (target: unknown, change: (config: Record<string, unknown>) => Record<string, unknown>) => {
      const current = (target as ReturnType<typeof webEntry>).options.config ?? {}
      const next = change({ ...current })
      ;(target as ReturnType<typeof webEntry>).options.config = next
      edits.push(next)
    },
  })
  ctx.provide('settings', {
    register: () => ({ get: () => undefined }),
    get: () => undefined,
  } as never)
  bridge.apply(ctx)
  return { ctx, edits, liveEntry }
}

/** The `agent-preset-registry` entry the preset mirror configures. */
function presetEntry(config: Record<string, unknown> = { default: 'standard' }) {
  return { options: { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config } }
}

/** Mount `apply` over several live entries, recording edits and namespace registrations. */
function mountEntries(entries: Array<ReturnType<typeof webEntry> | ReturnType<typeof presetEntry>>) {
  const edits: Array<{ id: string; config: Record<string, unknown> }> = []
  const registered: string[] = []
  const ctx = new Context()
  ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
  ctx.provide('configEditor', {
    entries: () => entries,
    edit: async (target: unknown, change: (config: Record<string, unknown>) => Record<string, unknown>) => {
      const live = target as { options: { id: string; config?: Record<string, unknown> } }
      const next = change({ ...(live.options.config ?? {}) })
      live.options.config = next
      edits.push({ id: live.options.id, config: next })
    },
  })
  ctx.provide('settings', {
    register: (ns: string) => { registered.push(ns); return { get: () => undefined } },
    get: () => undefined,
  } as never)
  bridge.apply(ctx)
  return { ctx, edits, registered }
}

describe('apply — the trigger wiring actually fires', () => {
  it('mirrors the settings key after mounting, through the real effect machinery', async () => {
    home('{"web":{"searchProvider":"tavily"}}')
    const { ctx, edits } = mount()
    try {
      expect(await until(() => edits.length > 0)).toBe(true)
      expect(edits[0]).toEqual({ fetchProvider: 'http', searchProvider: 'tavily' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps working after the first write, so a later settings change still lands', async () => {
    const root = home('{"web":{"searchProvider":"tavily"}}')
    const { ctx, edits } = mount()
    try {
      expect(await until(() => edits.length === 1)).toBe(true)
      // A second reconcile must not be inert: the guard reads the shared home patch, which this
      // bridge never writes, so its own write cannot latch its own trigger off.
      writeFileSync(join(root, 'settings.json'), '{"web":{"searchProvider":"model-b"}}')
      expect(await until(() => edits.length === 2, 5_000)).toBe(true)
      expect(edits[1]).toEqual({ fetchProvider: 'http', searchProvider: 'model-b' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does nothing when the mapping is already in place', async () => {
    home('{"web":{"searchProvider":"tavily"}}')
    const { ctx, edits } = mount(webEntry({ fetchProvider: 'http', searchProvider: 'tavily' }))
    try {
      // Give any (wrongly) scheduled write a chance to land before asserting silence.
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(edits).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('registers the preset namespace and mirrors both keys through the one shared watch', async () => {
    home('{"web":{"searchProvider":"tavily"},"agent-preset-registry":{"selectedDefault":"cc"}}')
    const { ctx, edits, registered } = mountEntries([webEntry(), presetEntry()])
    try {
      expect(await until(() => edits.length === 2)).toBe(true)
      expect(registered).toContain('web')
      expect(registered).toContain('agent-preset-registry')
      expect(edits.filter(call => call.id === 'web').map(call => call.config))
        .toEqual([{ fetchProvider: 'http', searchProvider: 'tavily' }])
      expect(edits.filter(call => call.id === 'agent-preset-registry').map(call => call.config))
        .toEqual([{ default: 'standard', selectedDefault: 'cc' }])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
