import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classify, readSource } from '@dsh-cc/web-settings-bridge'
import { ownsWebConfig, homeOwnsWebConfig, homeOwnsWebConfigSync } from '@dsh-cc/web-settings-bridge/src/ownership.ts'
import {
  AGENT_PRESET_MIRROR,
  AGENT_PRESET_SETTINGS_NAMESPACE,
  AgentPresetSettingsSchema,
  HomeOwnedError,
  REJECTION_BUDGET,
  SELECTED_DEFAULT_KEY,
  WebSettingsBridge,
  WebSettingsSchema,
  WEB_MIRROR,
  type BridgeOptions,
} from '@dsh-cc/web-settings-bridge/src/index.ts'
import { SettingsWatcher } from '@dsh-cc/web-settings-bridge/src/watcher.ts'

const LIVE_NAME = '@deepseek-ai/dsh-web'
const PRESET_LIVE_NAME = '@deepseek-ai/dsh-agent-preset-registry'

/** The home patch row that makes the editor target the home layer for the registry entry. */
const PRESET_OWNED_ROW = `- id: agent-preset-registry\n  name: ${PRESET_LIVE_NAME}\n  config:\n    selectedDefault: nope\n`

/** Poll until `predicate` holds, so a detached trigger chain can settle. */
async function until(predicate: () => boolean, budgetMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return predicate()
}

/** A home patch row that makes the editor choose the home layer as its write target. */
const OWNED_ROW = `- id: web\n  name: ${LIVE_NAME}\n  config:\n    searchProvider: nope\n`

/** A scratch directory holding a settings file and a home patch. */
function scratch(): { dir: string; settings: string; home: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'web-bridge-'))
  const settings = join(dir, 'settings.json')
  const home = join(dir, 'cordis.patch.yml')
  return { dir, settings, home, cleanup: () => { rmSync(dir, { recursive: true, force: true }) } }
}

/** A live `web` entry the bridge can read and rewrite. */
function entry(config: Record<string, unknown> = { fetchProvider: 'http' }, name: string = LIVE_NAME) {
  return { options: { id: 'web', name, config } }
}

/** A live `agent-preset-registry` entry the preset mirror can read and rewrite. */
function presetEntry(config: Record<string, unknown> = { default: 'standard' }, name: string = PRESET_LIVE_NAME) {
  return { options: { id: 'agent-preset-registry', name, config } }
}

/** A configEditor double recording every edit it is asked to perform. */
function editorDouble(
  liveEntry: ReturnType<typeof entry> | undefined,
  reject?: (call: number) => unknown,
) {
  const calls: Array<Record<string, unknown>> = []
  let count = 0
  return {
    calls,
    entries: () => liveEntry === undefined ? [] : [liveEntry],
    edit: async (target: unknown, change: (config: Record<string, unknown>) => Record<string, unknown>) => {
      count++
      const failure = reject?.(count)
      if (failure !== undefined) throw failure
      const current = (target as ReturnType<typeof entry>).options.config ?? {}
      const next = change({ ...current })
      // Model the editor's real effect: the live entry now carries the new config.
      ;(target as ReturnType<typeof entry>).options.config = next
      calls.push(next)
      return undefined
    },
  }
}

/** A configEditor double over several live entries, recording each edit under its entry id. */
function multiEditor(liveEntries: Array<ReturnType<typeof entry> | ReturnType<typeof presetEntry>>) {
  const calls: Array<{ id: string; config: Record<string, unknown> }> = []
  return {
    calls,
    /** The configs written to one entry, in order. */
    edits: (id: string) => calls.filter(call => call.id === id).map(call => call.config),
    entries: () => liveEntries,
    edit: async (target: unknown, change: (config: Record<string, unknown>) => Record<string, unknown>) => {
      const live = target as { options: { id: string; config?: Record<string, unknown> } }
      const next = change({ ...(live.options.config ?? {}) })
      // Model the editor's real effect: the live entry now carries the new config.
      live.options.config = next
      calls.push({ id: live.options.id, config: next })
      return undefined
    },
  }
}

/** A context stub with just the services the bridge reaches for. */
function ctxDouble(editor: unknown, appReady?: { onReady: (listener: () => void) => unknown }) {
  const warnings: string[] = []
  const ctx = {
    warnings,
    logger: { warn: (message: string) => warnings.push(message), debug: () => {} },
    get(key: string) {
      if (key === 'configEditor') return editor
      if (key === 'appReady') return appReady
      return undefined
    },
  }
  return ctx
}

/** Build a bridge over explicit paths with the ready signal already fired. */
function construct(
  editor: unknown,
  space: { settings: string; home: string },
  overrides: Partial<BridgeOptions> = {},
) {
  let fire: () => void = () => {}
  const ctx = ctxDouble(editor, { onReady: (listener: () => void) => { fire = listener; return () => {} } })
  const subject = new WebSettingsBridge(ctx, {
    settingsPath: space.settings,
    homePatch: space.home,
    ...overrides,
  })
  fire()
  return { subject, ctx }
}

/** A bridge over a scratch directory, with the ready signal already fired. */
function bridge(options: {
  settings?: string
  home?: string
  liveEntry?: ReturnType<typeof entry>
  reject?: (call: number) => unknown
  ready?: boolean
  ownsSync?: (path: string, liveName: string | undefined) => boolean
} = {}) {
  const space = scratch()
  const settingsPath = options.settings ?? space.settings
  const homePatch = options.home ?? space.home
  const editor = editorDouble(options.liveEntry ?? entry(), options.reject)
  let fire: () => void = () => {}
  const appReady = options.ready === false ? undefined : { onReady: (listener: () => void) => { fire = listener; return () => {} } }
  const ctx = ctxDouble(editor, appReady)
  const overrides: BridgeOptions = {
    settingsPath,
    homePatch,
    ...options.ownsSync === undefined ? {} : { ownsWebConfigSync: options.ownsSync },
  }
  const subject = new WebSettingsBridge(ctx, overrides)
  if (appReady !== undefined) fire()
  return { subject, editor, ctx, space, settingsPath, homePatch, fireReady: () => fire() }
}

describe('source classification', () => {
  it('reads an absent key and an absent file as unset', async () => {
    expect(classify('{}', 'x')).toEqual({ kind: 'value', value: undefined })
    expect(classify('{"web":{}}', 'x')).toEqual({ kind: 'value', value: undefined })
    const space = scratch()
    try {
      const read = await readSource(join(space.dir, 'missing.json'), undefined, async () => {})
      expect(read).toEqual({ kind: 'value', value: undefined })
    } finally { space.cleanup() }
  })

  it('reads the key when it is a string', () => {
    expect(classify('{"web":{"searchProvider":"tavily"}}', 'x')).toEqual({ kind: 'value', value: 'tavily' })
  })

  it('leaves the selection alone for every unusable shape', () => {
    for (const text of [
      'not json',
      '[]',
      'null',
      '"scalar"',
      '{"web":null}',
      '{"web":[]}',
      '{"web":"tavily"}',
      '{"web":{"searchProvider":123}}',
      '{"web":{"searchProvider":null}}',
      '{"web":{"searchProvider":{}}}',
    ]) {
      expect(classify(text, 'x').kind).toBe('no-change')
    }
  })

  it('treats a transient vanish that reappears as the recreated content', async () => {
    const space = scratch()
    try {
      let attempt = 0
      const read = await readSource(
        space.settings,
        async () => {
          attempt++
          if (attempt === 1) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
          return '{"web":{"searchProvider":"tavily"}}'
        },
        async () => {},
      )
      expect(read).toEqual({ kind: 'value', value: 'tavily' })
    } finally { space.cleanup() }
  })

  it('converges to unset after the confirmation budget on a permanent deletion', async () => {
    const space = scratch()
    try {
      const waits: number[] = []
      const read = await readSource(
        space.settings,
        async () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }) },
        async ms => { waits.push(ms) },
      )
      expect(read).toEqual({ kind: 'value', value: undefined })
      expect(waits).toEqual([250, 1_000])
    } finally { space.cleanup() }
  })

  it('treats a non-ENOENT read failure as no change', async () => {
    const space = scratch()
    try {
      const read = await readSource(
        space.settings,
        async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) },
        async () => {},
      )
      expect(read.kind).toBe('no-change')
    } finally { space.cleanup() }
  })
})

describe('ownership predicate', () => {
  const row = (patch: Record<string, unknown>) => [{ id: 'web', config: {}, ...patch }]

  it('owns the canonical row', () => {
    expect(ownsWebConfig(row({ name: LIVE_NAME }), LIVE_NAME)).toBe(true)
    expect(ownsWebConfig(row({}), LIVE_NAME)).toBe(true)
  })

  it('owns every FALSY spelling of name and insert, as the loader does', () => {
    for (const patch of [
      { name: '' }, { name: null }, { name: false }, { name: 0 },
      { insert: null }, { insert: false }, { insert: '' }, { insert: 0 },
    ]) {
      expect(ownsWebConfig(row(patch), LIVE_NAME)).toBe(true)
    }
  })

  it('does not own a truthy insert, including an empty array', () => {
    expect(ownsWebConfig(row({ insert: [] }), LIVE_NAME)).toBe(false)
    expect(ownsWebConfig(row({ insert: [{ id: 'x', name: 'y' }] }), LIVE_NAME)).toBe(false)
  })

  it('does not own a mismatched truthy name, a quoted falsy string, or another id', () => {
    for (const name of ['other-plugin', 'false', 'null', '0', true]) {
      expect(ownsWebConfig(row({ name }), LIVE_NAME)).toBe(false)
    }
    expect(ownsWebConfig([{ id: 'llm', config: {} }], LIVE_NAME)).toBe(false)
  })

  it('owns an ALTERNATE live name, because the loader compares against the composed name', () => {
    // A below-home row can re-declare `web` under another specifier; a predicate pinned to the
    // shipped name would look correct in every other fixture and still rewrite the home patch.
    const alternate = '@dsh-cc/web-search-tavily'
    expect(ownsWebConfig([{ id: 'web', name: alternate, config: {} }], alternate)).toBe(true)
    expect(ownsWebConfig([{ id: 'web', name: alternate, config: {} }], LIVE_NAME)).toBe(false)
  })

  it('does not own a row without an own config key', () => {
    expect(ownsWebConfig([{ id: 'web', name: LIVE_NAME }], LIVE_NAME)).toBe(false)
    expect(ownsWebConfig([{ id: 'web', name: LIVE_NAME, config: null }], LIVE_NAME)).toBe(true)
  })

  it('fails safe on a missing or unusable patch file', async () => {
    const space = scratch()
    try {
      expect(await homeOwnsWebConfig(space.home, LIVE_NAME)).toBe(false)
      writeFileSync(space.home, OWNED_ROW)
      expect(await homeOwnsWebConfig(space.home, LIVE_NAME)).toBe(true)
      expect(homeOwnsWebConfigSync(space.home, LIVE_NAME)).toBe(true)
      writeFileSync(space.home, 'not: [valid')
      expect(await homeOwnsWebConfig(space.home, LIVE_NAME)).toBe(true)
      expect(homeOwnsWebConfigSync(space.home, LIVE_NAME)).toBe(true)
      writeFileSync(space.home, '- insert: []\n')
      expect(await homeOwnsWebConfig(space.home, LIVE_NAME)).toBe(false)
    } finally { space.cleanup() }
  })

  it('parses the Include dialect, where a stock YAML parse would throw', async () => {
    const space = scratch()
    try {
      writeFileSync(space.home, '- id: web\n  name: !!js process.env.NAME\n  config: {}\n')
      // A `!!js` name is neither absent nor the live name, so the row is skipped — the point is
      // that the file parsed at all instead of failing to OWNED.
      expect(await homeOwnsWebConfig(space.home, LIVE_NAME)).toBe(false)
      expect(homeOwnsWebConfigSync(space.home, LIVE_NAME)).toBe(false)
    } finally { space.cleanup() }
  })
})

describe('reconcile', () => {
  it('writes the mirrored value and preserves sibling keys', async () => {
    const { subject, editor, space, settingsPath } = bridge()
    try {
      writeFileSync(settingsPath, '{"web":{"searchProvider":"tavily"}}')
      await subject.enqueue('test')
      expect(editor.calls).toEqual([{ fetchProvider: 'http', searchProvider: 'tavily' }])
    } finally { space.cleanup(); subject.close() }
  })

  it('removes the key on unset, keeping the siblings', async () => {
    const { subject, editor, space, settingsPath } = bridge({
      liveEntry: entry({ fetchProvider: 'http', searchProvider: 'tavily' }),
    })
    try {
      writeFileSync(settingsPath, '{"web":{}}')
      await subject.enqueue('test')
      expect(editor.calls).toEqual([{ fetchProvider: 'http' }])
    } finally { space.cleanup(); subject.close() }
  })

  it('makes no edit when the value already matches — in every branch', async () => {
    const cases: Array<{ config: Record<string, unknown>; body: string }> = [
      { config: { fetchProvider: 'http' }, body: '{}' },
      { config: { fetchProvider: 'http', searchProvider: 'tavily' }, body: '{"web":{"searchProvider":"tavily"}}' },
      // A lower layer supplied the selection and the override omits it: the live value is
      // undefined, so an absent settings key is already satisfied. A per-key fallback into the
      // inherited layer would see "tavily" here and loop.
      { config: { fetchProvider: 'http' }, body: '{"web":{}}' },
    ]
    for (const testCase of cases) {
      const { subject, editor, space, settingsPath } = bridge({ liveEntry: entry(testCase.config) })
      try {
        writeFileSync(settingsPath, testCase.body)
        await subject.enqueue('test')
        expect(editor.calls).toEqual([])
      } finally { space.cleanup(); subject.close() }
    }
  })

  it('mirrors an explicit empty override exactly as an absent one', async () => {
    // `config: {}` and "no override" both read as {} from the live entry, so an absent key is
    // already satisfied; the editor's own `configuration()` view would agree here for the wrong
    // reason, which is why the live config is the pinned source.
    const { subject, editor, space, settingsPath } = bridge({ liveEntry: entry({}) })
    try {
      writeFileSync(settingsPath, '{}')
      await subject.enqueue('test')
      expect(editor.calls).toEqual([])
      writeFileSync(settingsPath, '{"web":{"searchProvider":"tavily"}}')
      await subject.enqueue('test')
      expect(editor.calls).toEqual([{ searchProvider: 'tavily' }])
    } finally { space.cleanup(); subject.close() }
  })

  it('leaves the home patch alone and goes inert, with no edit at all', async () => {
    const space = scratch()
    try {
      writeFileSync(space.home, OWNED_ROW)
      const before = readFileSync(space.home, 'utf8')
      const editor = editorDouble(entry())
      const { subject } = construct(editor, space)
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"}}')
      await subject.enqueue('test')
      expect(editor.calls).toEqual([])
      expect(subject.isInert).toBe(true)
      expect(readFileSync(space.home, 'utf8')).toBe(before)
    } finally { space.cleanup() }
  })

  it('aborts inside the change callback when ownership appears after the preflight', async () => {
    // The preflight reads "not owned", then the guard sees ownership: this is the TOCTOU the
    // in-callback re-check exists for.
    const { subject, editor, space, settingsPath } = bridge({ ownsSync: () => true })
    try {
      writeFileSync(settingsPath, '{"web":{"searchProvider":"tavily"}}')
      await subject.enqueue('test')
      expect(editor.calls).toEqual([])
      expect(subject.isHomeOwned).toBe(true)
      expect(subject.isInert).toBe(true)
    } finally { space.cleanup(); subject.close() }
  })

  it('is inert before the editor is reachable and performs no write', async () => {
    const { subject, editor, space, settingsPath } = bridge({ ready: false })
    try {
      writeFileSync(settingsPath, '{"web":{"searchProvider":"tavily"}}')
      const pending = subject.enqueue('test')
      // The ready promise never settles without the service, so the pass is still parked.
      const settled = await Promise.race([pending.then(() => 'done'), Promise.resolve('parked')])
      expect(settled).toBe('parked')
      expect(editor.calls).toEqual([])
    } finally { space.cleanup(); subject.close() }
  })

  it('serializes concurrent triggers on one chain', async () => {
    const { subject, editor, space, settingsPath } = bridge()
    try {
      writeFileSync(settingsPath, '{"web":{"searchProvider":"tavily"}}')
      await Promise.all([subject.enqueue('a'), subject.enqueue('b'), subject.enqueue('c')])
      // The first pass writes; the rest observe the new value and are no-ops.
      expect(editor.calls).toEqual([{ fetchProvider: 'http', searchProvider: 'tavily' }])
    } finally { space.cleanup(); subject.close() }
  })
})

describe('rejection classifier', () => {
  it('stays armed across an ordinary rejection and converges on a later trigger', async () => {
    let fail = true
    const space = scratch()
    try {
      const editor = editorDouble(entry())
      const original = editor.edit
      editor.edit = async (target, change) => {
        if (fail) {
          fail = false
          throw new Error('Configuration changed during the edit; reload and try again')
        }
        return original(target, change)
      }
      const { subject } = construct(editor, space)
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"}}')
      await subject.enqueue('first')
      expect(subject.isInert).toBe(false)
      await subject.enqueue('second')
      expect(editor.calls).toEqual([{ fetchProvider: 'http', searchProvider: 'tavily' }])
      expect(subject.isInert).toBe(false)
    } finally { space.cleanup() }
  })

  it('retries on its own timer, so a single lost race is not lost for good', async () => {
    // One settings edit is the last event of that edit: without a self-retry, a write that lost the
    // editor's race would wait forever for a trigger that never comes.
    let fail = true
    const space = scratch()
    try {
      const editor = editorDouble(entry())
      const original = editor.edit
      editor.edit = async (target, change) => {
        if (fail) {
          fail = false
          throw new Error('Configuration changed during the edit; reload and try again')
        }
        return original(target, change)
      }
      const { subject } = construct(editor, space)
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"}}')
      await subject.enqueue('single')
      expect(editor.calls).toEqual([])
      // No second trigger: only the bridge's own retry timer can complete this.
      await vi.waitFor(() => { expect(editor.calls).toHaveLength(1) }, { timeout: 2_000 })
      expect(subject.isInert).toBe(false)
    } finally { space.cleanup() }
  })

  it('goes inert on the third identical rejection and logs one line for the class', async () => {
    const space = scratch()
    try {
      const failure = () => new Error('Configuration entry is no longer available')
      const editor = editorDouble(entry(), failure)
      const { subject, ctx } = construct(editor, space)
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"}}')
      for (let attempt = 0; attempt < REJECTION_BUDGET; attempt++) await subject.enqueue(`pass-${attempt}`)
      expect(subject.isInert).toBe(true)
      const forClass = ctx.warnings.filter(message => message.includes('no longer available'))
      expect(forClass).toHaveLength(1)
      await subject.enqueue('after-inert')
      expect(editor.calls).toEqual([])
    } finally { space.cleanup() }
  })

  it('treats a HomeOwnedError from the guard as immediate and permanent', async () => {
    const space = scratch()
    try {
      const editor = editorDouble(entry())
      editor.edit = async () => { throw new HomeOwnedError() }
      const { subject } = construct(editor, space)
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"}}')
      await subject.enqueue('once')
      expect(subject.isInert).toBe(true)
      await subject.enqueue('twice')
      expect(editor.calls).toEqual([])
    } finally { space.cleanup() }
  })

  it('keeps the verdict when lock cleanup replaces the thrown error', async () => {
    // The editor awaits its file locks' cleanup in a `finally`, so a failing unlink replaces
    // whatever the callback threw. Only the latch carries the verdict through that.
    const space = scratch()
    try {
      const editor = editorDouble(entry())
      // Faithful to the editor: the callback RUNS (so the guard latches), then the lock's
      // `finally` cleanup rejects and replaces what the callback threw.
      editor.edit = async (target, change) => {
        change((target as ReturnType<typeof entry>).options.config ?? {})
        throw new Error('EACCES: unlink cordis.patch.yml.lock')
      }
      const { subject } = construct(editor, space, { ownsWebConfigSync: () => true })
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"}}')
      await subject.enqueue('once')
      expect(subject.isInert).toBe(true)
    } finally { space.cleanup() }
  })
})

describe('plugin surface', () => {
  it('registers a schema that accepts a string provider id and nothing else', () => {
    expect(String(WebSettingsSchema({}))).toBeDefined()
    expect(WebSettingsSchema({ searchProvider: 'tavily' })).toEqual({ searchProvider: 'tavily' })
    expect(() => WebSettingsSchema({ searchProvider: 123 })).toThrow()
  })

  it('registers a selectedDefault-only schema for the preset registry namespace', () => {
    expect(String(AgentPresetSettingsSchema({}))).toBeDefined()
    expect(AgentPresetSettingsSchema({ selectedDefault: 'cc' })).toEqual({ selectedDefault: 'cc' })
    expect(() => AgentPresetSettingsSchema({ selectedDefault: 123 })).toThrow()
  })
})

describe('mirror specifications', () => {
  it('pins the shipped web/searchProvider mirror unchanged', () => {
    expect(WEB_MIRROR).toEqual({ ns: 'web', sourceKey: 'searchProvider', entryId: 'web', configKey: 'searchProvider' })
  })

  it('pins the agent-preset-registry mirror', () => {
    expect(AGENT_PRESET_SETTINGS_NAMESPACE).toBe('agent-preset-registry')
    expect(SELECTED_DEFAULT_KEY).toBe('selectedDefault')
    expect(AGENT_PRESET_MIRROR).toEqual({
      ns: 'agent-preset-registry',
      sourceKey: 'selectedDefault',
      entryId: 'agent-preset-registry',
      configKey: 'selectedDefault',
    })
  })
})

describe('second mirror — agent-preset-registry.selectedDefault', () => {
  const PRESET = { mirror: AGENT_PRESET_MIRROR }

  it('mirrors selectedDefault into the registry entry and is idempotent', async () => {
    const space = scratch()
    try {
      const web = entry()
      const preset = presetEntry()
      const editor = multiEditor([web, preset])
      const { subject } = construct(editor, space, PRESET)
      try {
        writeFileSync(space.settings, '{"agent-preset-registry":{"selectedDefault":"cc"}}')
        await subject.enqueue('test')
        expect(editor.edits('agent-preset-registry')).toEqual([{ default: 'standard', selectedDefault: 'cc' }])
        // Disjoint entries: the preset mirror must not touch the web entry.
        expect(editor.edits('web')).toEqual([])
        expect(web.options.config).toEqual({ fetchProvider: 'http' })
        await subject.enqueue('again')
        expect(editor.calls).toHaveLength(1)
      } finally { subject.close() }
    } finally { space.cleanup() }
  })

  it('removes the config key when the settings section is absent', async () => {
    const space = scratch()
    try {
      const preset = presetEntry({ default: 'standard', selectedDefault: 'cc' })
      const editor = multiEditor([preset])
      const { subject } = construct(editor, space, PRESET)
      try {
        writeFileSync(space.settings, '{}')
        await subject.enqueue('test')
        expect(editor.edits('agent-preset-registry')).toEqual([{ default: 'standard' }])
      } finally { subject.close() }
    } finally { space.cleanup() }
  })

  it('goes inert when the home patch owns the registry entry', async () => {
    const space = scratch()
    try {
      writeFileSync(space.home, PRESET_OWNED_ROW)
      const before = readFileSync(space.home, 'utf8')
      const editor = multiEditor([presetEntry()])
      const { subject } = construct(editor, space, PRESET)
      try {
        writeFileSync(space.settings, '{"agent-preset-registry":{"selectedDefault":"cc"}}')
        await subject.enqueue('test')
        expect(editor.calls).toEqual([])
        expect(subject.isInert).toBe(true)
        expect(readFileSync(space.home, 'utf8')).toBe(before)
      } finally { subject.close() }
    } finally { space.cleanup() }
  })

  it('mirrors a hand-edited section carrying an extra key and leaves the extra key alone', async () => {
    // The registered schema is deliberately narrower than the registry's real Config
    // (`default` is not in it). A hand-edited section with extra keys must still resolve
    // and still mirror the one key this bridge owns.
    const space = scratch()
    try {
      const editor = multiEditor([presetEntry()])
      const { subject } = construct(editor, space, PRESET)
      const body = '{"agent-preset-registry":{"selectedDefault":"cc","default":"minimal"}}'
      try {
        writeFileSync(space.settings, body)
        await subject.enqueue('test')
        expect(editor.edits('agent-preset-registry')).toEqual([{ default: 'standard', selectedDefault: 'cc' }])
        // The bridge never writes the settings file, so the extra key survives.
        expect(readFileSync(space.settings, 'utf8')).toBe(body)
        expect(AgentPresetSettingsSchema({ selectedDefault: 'cc', default: 'minimal' }))
          .toEqual({ selectedDefault: 'cc', default: 'minimal' })
      } finally { subject.close() }
    } finally { space.cleanup() }
  })
})

describe('shared watcher fan-out', () => {
  it('schedules both mirrors from one settings file event', async () => {
    const space = scratch()
    const web = entry()
    const preset = presetEntry()
    const editor = multiEditor([web, preset])
    const readyListeners: Array<() => void> = []
    const ctx = ctxDouble(editor, { onReady: listener => { readyListeners.push(listener); return () => {} } })
    const webMirror = new WebSettingsBridge(ctx, {
      settingsPath: space.settings, homePatch: space.home, mirror: WEB_MIRROR,
    })
    const presetMirror = new WebSettingsBridge(ctx, {
      settingsPath: space.settings, homePatch: space.home, mirror: AGENT_PRESET_MIRROR,
    })
    // One `appReady` service fans its ready signal out to every subscriber (mirror).
    for (const listener of readyListeners) listener()
    const watcher = new SettingsWatcher(space.settings)
    watcher.register(webMirror)
    watcher.register(presetMirror)
    try {
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"}}')
      watcher.start()
      // The startup pass reaches both mirrors: only the web entry has a value to take.
      expect(await until(() => editor.calls.length === 1)).toBe(true)
      expect(editor.edits('web')).toEqual([{ fetchProvider: 'http', searchProvider: 'tavily' }])
      expect(editor.edits('agent-preset-registry')).toEqual([])
      // ONE file event: the preset mirror converges and the web mirror stays a no-op.
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"},"agent-preset-registry":{"selectedDefault":"cc"}}')
      expect(await until(() => editor.calls.length === 2, 5_000)).toBe(true)
      expect(editor.edits('agent-preset-registry')).toEqual([{ default: 'standard', selectedDefault: 'cc' }])
      expect(editor.edits('web')).toHaveLength(1)
    } finally {
      watcher.close()
      webMirror.close()
      presetMirror.close()
      space.cleanup()
    }
  })
})
