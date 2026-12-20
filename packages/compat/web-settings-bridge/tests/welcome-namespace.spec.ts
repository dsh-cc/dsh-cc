import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SettingsProvider } from '@dsh-cc/settings'
import * as bridge from '@dsh-cc/web-settings-bridge'

/**
 * The welcome-notice acknowledgement namespace (`ui-settings-general`): the
 * browser welcome step reads and writes `welcomeNoticeVersion` through the
 * settings service, so the bridge must register the namespace on the cascade
 * — the exact gap that surfaced as "The acknowledgement could not be saved.
 * Please try again." on every cc web lane. These cases mount `apply` on a REAL
 * cascade provider, because a stubbed `register` cannot prove the client's
 * read/write verbs (`describe` / `mutate` with a describe-sourced revision)
 * actually succeed against the namespace the bridge registered.
 */

/** In-memory cascade provider over one raw document, recording persists. */
class MemorySettings extends SettingsProvider {
  private doc: Record<string, unknown>
  readonly persisted: Array<{ ns: string; section: Record<string, unknown> }> = []
  constructor(ctx: Context, doc: Record<string, unknown>) {
    super(ctx)
    this.doc = doc
  }
  readonly writable = true
  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(this.doc)
  }
  protected persist(ns: string, section: Record<string, unknown>): Promise<void> {
    this.persisted.push({ ns, section: structuredClone(section) })
    this.doc = { ...this.doc, [ns]: section }
    return Promise.resolve()
  }
}

/** The provider face `apply`'s registration path talks to. */
interface ProviderFace {
  register(ns: string, schema: unknown): unknown
  describe(): Array<{ ns: string; value: unknown; revision: number }>
  mutate(ns: string, ops: ReadonlyArray<{ op: string; path: readonly string[]; value?: unknown }>, revision?: number): Promise<void>
}

let space: string | undefined

/** A throwaway DSH_HOME holding a settings file, with the env pointed at it. */
function home(body: string): string {
  space = mkdtempSync(join(tmpdir(), 'web-bridge-welcome-'))
  writeFileSync(join(space, 'settings.json'), body)
  vi.stubEnv('DSH_HOME', space)
  return space
}

afterEach(() => {
  vi.unstubAllEnvs()
  if (space !== undefined) rmSync(space, { recursive: true, force: true })
  space = undefined
})

/** Mount `apply` once on a real context over a real provider. */
async function mount(settingsDoc: Record<string, unknown> = {}): Promise<{ ctx: Context; settings: MemorySettings }> {
  const ctx = new Context()
  ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
  ctx.provide('configEditor', {
    entries: () => [{ options: { id: 'web', name: '@deepseek-ai/dsh-web', config: { fetchProvider: 'http' } } }],
    edit: async () => {},
  })
  await ctx.plugin(MemorySettings, settingsDoc)
  bridge.apply(ctx)
  const settings = ctx.get('settings') as MemorySettings
  return { ctx, settings }
}

/** Await the deferred registration: on the immediate path this is already done. */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 50))
}

describe('welcome-notice namespace on the cc settings cascade', () => {
  it('registers ui-settings-general so describe lists it with an empty-section value', async () => {
    home('{"web":{"searchProvider":"tavily"}}')
    const { ctx, settings } = await mount()
    try {
      await settle()
      const rows = settings.describe().filter(row => row.ns === bridge.WELCOME_NOTICE_NAMESPACE)
      expect(rows).toHaveLength(1)
      // The load-time seam the bug manifested through: with no stored user
      // section the resolved value must be the plain `{}` the client's
      // ConfigForm decode accepts as a ready, unacknowledged section.
      expect(rows[0].value).toEqual({})
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('acknowledges through the client verbs: mutate with a describe-sourced revision, then read back', async () => {
    home('{"web":{"searchProvider":"tavily"}}')
    const { ctx, settings } = await mount()
    try {
      await settle()
      const face = settings as unknown as ProviderFace
      const before = face.describe().find(row => row.ns === bridge.WELCOME_NOTICE_NAMESPACE)
      expect(before).toBeDefined()
      // The client's actual write verb: ConfigForm.set → mutate([{op:'set',...}], revision).
      await face.mutate(bridge.WELCOME_NOTICE_NAMESPACE, [
        { op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1' },
      ], before!.revision)
      // The persisted user section round-trips the field...
      expect(settings.persisted.at(-1)).toMatchObject({
        ns: bridge.WELCOME_NOTICE_NAMESPACE,
        section: { welcomeNoticeVersion: '2026-09-28.1' },
      })
      // ...and the served descriptor value is the PLAIN STRING equality the
      // welcome store performs — not a volatile cell, which the cascade never
      // unwraps. This is the read-back that decides whether the notice dismisses.
      const after = face.describe().find(row => row.ns === bridge.WELCOME_NOTICE_NAMESPACE)
      expect(after).toBeDefined()
      expect(after!.value).toEqual({ welcomeNoticeVersion: '2026-09-28.1' })
      expect((after!.value as Record<string, unknown>)['welcomeNoticeVersion']).toBe('2026-09-28.1')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('degrades a duplicate registration to silence instead of throwing (shared provider double mount)', async () => {
    home('{"web":{"searchProvider":"tavily"}}')
    const ctx = new Context()
    ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    ctx.provide('configEditor', { entries: () => [], edit: async () => {} })
    await ctx.plugin(MemorySettings, {})
    try {
      // Same provider, two mounts: the second registration must not throw —
      // a fresh Context per mount would make this path unreachable.
      expect(() => bridge.apply(ctx)).not.toThrow()
      expect(() => bridge.apply(ctx)).not.toThrow()
      await settle()
      const rows = (ctx.get('settings') as MemorySettings).describe().filter(row => row.ns === bridge.WELCOME_NOTICE_NAMESPACE)
      expect(rows).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps the welcome namespace readable when the settings service arrives late (deferred inject path)', async () => {
    home('{"web":{"searchProvider":"tavily"}}')
    const ctx = new Context()
    ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    ctx.provide('configEditor', { entries: () => [], edit: async () => {} })
    bridge.apply(ctx)
    try {
      // The provider mounts AFTER apply: the deferred ctx.inject callback
      // must run the guarded registration when it arrives.
      await ctx.plugin(MemorySettings, {})
      await settle()
      const rows = (ctx.get('settings') as MemorySettings).describe().filter(row => row.ns === bridge.WELCOME_NOTICE_NAMESPACE)
      expect(rows).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('degrades a malformed stored section to a warn instead of an escaped deferred throw', async () => {
    home('{"web":{"searchProvider":"tavily"}}')
    const ctx = new Context()
    ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    ctx.provide('configEditor', { entries: () => [], edit: async () => {} })
    bridge.apply(ctx)
    try {
      // A junk stored section makes settings.register throw at resolution
      // time — on the deferred path that throw sits inside the ctx.inject
      // callback, so it must be swallowed by the guard, not escape.
      await expect(ctx.plugin(MemorySettings, { [bridge.WELCOME_NOTICE_NAMESPACE]: 'junk' })).resolves.toBeTruthy()
      await settle()
      expect(() => (ctx.get('settings') as MemorySettings).describe()).not.toThrow()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
