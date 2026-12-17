import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import * as WebSettingsBridge from '@dsh-cc/web-settings-bridge'

/** The cc-shell patch rows, flattened over every `insert` block. */
function shellRows(): Array<Record<string, unknown>> {
  const parsed = parseEntryYaml(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')) as unknown
  expect(Array.isArray(parsed)).toBe(true)
  const rows: Array<Record<string, unknown>> = []
  for (const row of parsed as Array<Record<string, unknown>>) {
    if (Array.isArray(row.insert)) rows.push(...(row.insert as Array<Record<string, unknown>>))
    else rows.push(row)
  }
  return rows
}

describe('cc-shell patch — the web search rows', () => {
  it('mounts both plugins the feature needs', () => {
    const rows = shellRows()
    expect(rows.find(row => row.id === 'web-settings-bridge')?.name).toBe('@dsh-cc/web-settings-bridge')
    const tavily = rows.find(row => row.id === 'web-search-tavily')
    expect(tavily?.name).toBe('@dsh-cc/web-search-tavily')
    expect(tavily?.config).toEqual({ apiKeyEnv: 'TAVILY_API_KEY' })
  })

  it('leaves the harness web row alone rather than restating it', () => {
    // A same-id restatement replaces the WHOLE entry config, which would drop the fetch provider
    // the base bundle composes there.
    expect(shellRows().some(row => row.id === 'web' && row.name === '@deepseek-ai/dsh-web')).toBe(false)
  })
})

describe('bridge plugin surface', () => {
  it('mounts without a configEditor and without an appReady service', async () => {
    // An embedder with neither service must degrade, not throw: no edits, no crash, no file writes.
    const ctx = new Context()
    expect(() => { WebSettingsBridge.apply(ctx) }).not.toThrow()
    await ctx.fiber.dispose()
  })

  it('registers the settings namespace so the key stays discoverable', async () => {
    const ctx = new Context()
    const registered: string[] = []
    ctx.provide('settings', {
      register: (ns: string) => { registered.push(ns); return { get: () => undefined } },
      get: () => undefined,
    } as never)
    WebSettingsBridge.apply(ctx)
    expect(registered).toContain('web')
    await ctx.fiber.dispose()
  })

  it('survives a settings service that rejects the stored section', async () => {
    // `{"web": null}` in the settings file makes the schema reject at registration; letting that
    // escape would kill this fiber along with the directory watch, so it is contained.
    const ctx = new Context()
    ctx.provide('settings', {
      register: () => { throw new TypeError('web: expected object') },
      get: () => undefined,
    } as never)
    expect(() => { WebSettingsBridge.apply(ctx) }).not.toThrow()
    await ctx.fiber.dispose()
  })
})
