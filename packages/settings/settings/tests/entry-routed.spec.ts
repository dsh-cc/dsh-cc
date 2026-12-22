/**
 * Entry-routed settings namespaces (design
 * docs/plans/2026-12-22-web-model-config-entry-routing.md D1/D2/D3, Verification
 * items 1 and 3): the cascade's five-face interception over a route table,
 * the base provider's `isEntryRouted` hook, the mirrored revision, the D2
 * write semantics (override-base reduction, volatile-only validation, the
 * final-config reset rule), and `readRawUserSection`'s read taxonomy.
 *
 * Two seams, both the package's existing ones:
 * - `bootMockCascade` — the cascade over a duck-typed mock `configEditor`
 *   (fast, precise assertions on what the edit callback received);
 * - `mountRoutedCascade` — the REAL vendored ConfigEditor booted through a
 *   real Loader composition (the entry-config.spec fixture pattern), for the
 *   end-to-end patch-row assertions (native override deletion included).
 */
import { isDeepStrictEqual } from 'node:util'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import { readOverrideProviderRecord, type EntryConfigCtx } from '../src/entry-config.ts'
import { SettingsCascadeProvider, type Config } from '../src/cascade/index.ts'
import { readRawUserSection } from '../src/ns/index.ts'
import type { SettingsNamespace } from '../src/types.ts'

const NS = 'llm-pi-ai' as SettingsNamespace

const BUNDLE_PROVIDERS = {
  'llm-inherited': { baseURL: 'https://inherited.example', apiKeyEnv: 'INHERITED_KEY' },
}

/** The routed entry's profile schema: `providers` is the volatile dict (the harness llm-pi-ai shape). */
const ProviderProfile = z.object({
  baseURL: z.string(),
  apiKeyEnv: z.string(),
  apiKey: z.string().role('secret'),
})
const LlmConfig = z.object({
  providers: z.dict(ProviderProfile).default({}).volatile(),
  /** An ordinary (non-volatile) field: the volatile-only validation target. */
  label: z.string(),
})

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function tempDir(): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-entry-routed-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** One mock loader entry backing a routed namespace. */
interface MockEntry {
  id: string
  schema: z
  uid: number
  /** The patch row's written config (the OVERRIDE face); undefined when absent. */
  config?: Record<string, unknown>
  /** The bundle layer's config (the INHERITED face). */
  inherited: Record<string, unknown>
  active: boolean
}

/**
 * Duck-typed `configEditor` seam mirroring the vendored editor's contract:
 * `entries()` exposes the live fiber/config/schema, `configuration()` the
 * layered rows, and `edit()` runs the change callback and persists its result
 * — with the editor's native rule that a `next` deep-equal to the inherited
 * base DELETES the override row instead of writing it.
 */
class MockEntryEditor {
  editCalls = 0

  constructor(public entriesById: Map<string, MockEntry>) {}

  entries() {
    return [...this.entriesById.values()]
      .filter(entry => entry.active)
      .map(entry => this.#row(entry))
  }

  configuration() {
    return [...this.entriesById.values()]
      .filter(entry => entry.active)
      .map(entry => ({
        entry: { options: { id: entry.id } },
        inherited: structuredClone(entry.inherited),
        override: structuredClone(entry.config ?? {}),
      }))
  }

  async edit(entry: object, change: (current: Record<string, unknown>, base: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
    this.editCalls += 1
    const id = (entry as { options: { id: string } }).options.id
    const state = this.entriesById.get(id)!
    if (!state.active) throw new Error('Configuration plugin is no longer active')
    const current = structuredClone(state.config ?? state.inherited)
    const base = structuredClone(state.inherited)
    const next = change(current, base)
    // Validate the candidate the way the active editor does before committing.
    state.schema(next)
    if (isDeepStrictEqual(next, base)) state.config = undefined
    else state.config = structuredClone(next)
  }

  #row(entry: MockEntry) {
    return {
      options: { id: entry.id, config: entry.config },
      fiber: {
        uid: entry.uid,
        state: 2,
        runtime: { Config: entry.schema },
        effectiveConfig: entry.schema(entry.config === undefined ? entry.inherited : entry.config),
      },
    }
  }
}

function devEntry(overrides: Partial<MockEntry> = {}): MockEntry {
  return {
    id: NS,
    schema: LlmConfig,
    uid: 42,
    inherited: { providers: BUNDLE_PROVIDERS },
    active: true,
    ...overrides,
  }
}

interface BootedMock {
  ctx: Context
  settings: SettingsCascadeProvider
  editor: MockEntryEditor
  entries: Map<string, MockEntry>
  userPath: string
  events: Array<{ ns: unknown; type: 'updated' | 'document' }>
}

async function bootMockCascade(opts: {
  entries?: MockEntry[]
  routes?: Config['entryRoutes']
  userDoc?: Record<string, unknown>
} = {}): Promise<BootedMock> {
  const dir = await tempDir()
  const userPath = join(dir, 'settings.json')
  if (opts.userDoc !== undefined) writeFileSync(userPath, JSON.stringify(opts.userDoc))
  const entries = new Map<string, MockEntry>(
    (opts.entries ?? [devEntry()]).map(entry => [entry.id, entry]),
  )
  const editor = new MockEntryEditor(entries)
  const ctx = new Context()
  ctx.provide('configEditor', editor as never)
  const events: BootedMock['events'] = []
  ctx.on('settings/updated', (ns: unknown) => { events.push({ ns, type: 'updated' }) })
  ctx.on('settings/document-updated', (ns: unknown) => { events.push({ ns, type: 'document' }) })
  const fiber = ctx.plugin(SettingsCascadeProvider, {
    projectDir: dir,
    userSettingsPath: userPath,
    projectSettingsPath: join(dir, 'project.json'),
    localSettingsPath: join(dir, 'local.json'),
    entryRoutes: opts.routes ?? [{ ns: NS, entryId: NS }],
  })
  cleanups.push(async () => { await fiber.dispose() })
  await fiber
  return { ctx, settings: ctx.settings as SettingsCascadeProvider, editor, entries, userPath, events }
}

const descriptorOf = (settings: SettingsCascadeProvider, ns: string) =>
  settings.describe().find(entry => String(entry.ns) === ns)

it('get/describe serve the composed, override, and inherited faces with a working revision', async () => {
  const { settings, entries, editor, events } = await bootMockCascade()
  // Override row: only user-a.
  entries.get(NS)!.config = { providers: { 'user-a': { baseURL: 'https://a.example' } } }

  const composed = settings.get(NS)
  expect(composed).toEqual({ providers: { 'user-a': { baseURL: 'https://a.example' } } })
  const descriptor = descriptorOf(settings, NS)!
  // The FULL wire view the page diffs against (D1): value=composed, user=override,
  // base=inherited, revision mirrored, applies live, schema from the live Config.
  expect(descriptor.value).toEqual({ providers: { 'user-a': { baseURL: 'https://a.example' } } })
  expect(descriptor.user).toEqual({ providers: { 'user-a': { baseURL: 'https://a.example' } } })
  expect(descriptor.base).toEqual({ providers: BUNDLE_PROVIDERS })
  expect(descriptor.applies).toBe('live')
  expect(descriptor.revision).toBeTypeOf('number')
  const schema = descriptor.schema as {
    uid?: number
    refs?: Record<number, { type?: string; meta?: Record<string, unknown>; dict?: Record<string, number> }>
  }
  const rootNode = schema.refs?.[schema.uid ?? -1]
  // Projected form schema (the harness `form.toJSON()` refs shape): the
  // volatile marker is stripped and the ordinary field is not part of the form.
  const providersNode = schema.refs?.[rootNode?.dict?.providers ?? -1]
  expect(rootNode?.type).toBe('object')
  expect(providersNode?.type).toBe('dict')
  expect(providersNode?.meta?.volatile).toBeUndefined()
  expect(rootNode?.dict?.label).toBeUndefined()
  // The form schema rehydrates to a working schemastery schema (what the page does).
  const rehydrated = new z(descriptor.schema as never)
  expect(rehydrated({ providers: { 'user-a': { baseURL: 'https://a.example' } } })).toEqual({
    providers: { 'user-a': { baseURL: 'https://a.example' } },
  })

  // Revision is fresh per pass and stable without an entry edit; an entry edit
  // moves it exactly one step (the harness derivation mirrored).
  const again = descriptorOf(settings, NS)!
  expect(again.revision).toBe(descriptor.revision)
  await settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-b'], value: { baseURL: 'https://b.example' } }])
  const bumped = descriptorOf(settings, NS)!
  expect(bumped.revision).toBe(descriptor.revision + 1)
  // An EXTERNAL editor edit is visible on the next describe and changes revision.
  await editor.edit(
    { options: { id: NS } },
    () => ({ providers: { 'user-a': { baseURL: 'https://a.example' }, 'external-c': { baseURL: 'https://c.example' } } }),
  )
  const external = descriptorOf(settings, NS)!
  expect(external.revision).toBe(bumped.revision + 1)
  expect((external.value as { providers: Record<string, unknown> }).providers['external-c']).toEqual({ baseURL: 'https://c.example' })
  // The routed write announced settings/document-updated for the ns; the
  // durable settings/updated event never mentions the routed ns.
  expect(events.some(event => event.ns === NS && event.type === 'document')).toBe(true)
  expect(events.filter(event => event.ns === NS && event.type === 'updated')).toEqual([])
})

it('describe({redactSecrets: true}) serves the redacted faces and the secrets view', async () => {
  const { settings, entries } = await bootMockCascade()
  entries.get(NS)!.config = {
    providers: { 'user-a': { baseURL: 'https://a.example', apiKey: 'sk-secret' } },
  }
  const redacted = settings.describe({ redactSecrets: true }).find(entry => String(entry.ns) === NS)!
  expect((redacted.value as { providers: { 'user-a': Record<string, unknown> } }).providers['user-a']).toEqual({ baseURL: 'https://a.example' })
  expect((redacted.user as { providers: { 'user-a': Record<string, unknown> } }).providers['user-a']).toEqual({ baseURL: 'https://a.example' })
  expect(redacted.secrets?.some(secret => secret.path.includes('apiKey'))).toBe(true)
})

it('mutate edits the entry in ONE edit transaction, reduces against the override base, and never touches the user-layer document', async () => {
  const userDoc = { 'ui-theme': { theme: 'dark' } }
  const { settings, entries, editor, userPath } = await bootMockCascade({ userDoc })
  const beforeBytes = readFileSync(userPath, 'utf8')
  const expected = descriptorOf(settings, NS)!.revision

  await settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-a'], value: { baseURL: 'https://a.example' } }], expected)
  // ONE transaction per call, not one write per provider.
  expect(editor.editCalls).toBe(1)
  // No inherited-key promotion (the PR #486 pin): the override carries ONLY
  // what the op named; the inherited sibling never lands in the override.
  expect(entries.get(NS)!.config).toEqual({ providers: { 'user-a': { baseURL: 'https://a.example' } } })
  // The composed face serves the override record (record shadow).
  expect(settings.get(NS)).toEqual({ providers: { 'user-a': { baseURL: 'https://a.example' } } })
  // The user-layer settings.json is untouched by routed writes.
  expect(readFileSync(userPath, 'utf8')).toBe(beforeBytes)

  // A second op edits a sibling provider without dropping the first.
  await settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-b'], value: { baseURL: 'https://b.example' } }])
  expect(entries.get(NS)!.config).toEqual({
    providers: {
      'user-a': { baseURL: 'https://a.example' },
      'user-b': { baseURL: 'https://b.example' },
    },
  })
})

it('mutate unset with a non-array parent falls back to the INHERITED value as an explicit override', async () => {
  const { settings, entries } = await bootMockCascade()
  entries.get(NS)!.config = {
    providers: { 'llm-inherited': { baseURL: 'https://overridden.example' } },
  }
  await settings.mutate(NS, [{ op: 'unset', path: ['providers', 'llm-inherited', 'baseURL'] }])
  // The inherited value is restored as an EXPLICIT override (so the unset is
  // observable on the composed face), never silently dropped.
  expect(entries.get(NS)!.config).toEqual({
    providers: { 'llm-inherited': { baseURL: 'https://inherited.example' } },
  })
  expect(settings.get(NS)).toEqual({
    providers: { 'llm-inherited': { baseURL: 'https://inherited.example' } },
  })
})

it('final-config reset rule — removing the last override provider deletes the override row natively and serves the inherited table', async () => {
  const { settings, entries } = await bootMockCascade()
  await settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-a'], value: { baseURL: 'https://a.example' } }])
  expect(entries.get(NS)!.config).toEqual({ providers: { 'user-a': { baseURL: 'https://a.example' } } })
  // Last provider removed on a composition WITH an inherited providers table:
  // the next config is the inherited table, so the override row is deleted
  // (not emptied) and the composed view serves the inherited providers.
  await settings.mutate(NS, [{ op: 'unset', path: ['providers', 'user-a'] }])
  expect(entries.get(NS)!.config).toBeUndefined()
  expect(settings.get(NS)).toEqual({ providers: BUNDLE_PROVIDERS })
  expect(descriptorOf(settings, NS)!.user).toEqual({})
  expect(descriptorOf(settings, NS)!.base).toEqual({ providers: BUNDLE_PROVIDERS })
})

it('update merges onto the override record; replace({}) clears it (re-inherits)', async () => {
  const { settings, entries } = await bootMockCascade()
  await settings.update(NS, { providers: { 'user-a': { baseURL: 'https://a.example' } } })
  await settings.update(NS, { providers: { 'user-b': { baseURL: 'https://b.example' } } })
  expect(entries.get(NS)!.config).toEqual({
    providers: {
      'user-a': { baseURL: 'https://a.example' },
      'user-b': { baseURL: 'https://b.example' },
    },
  })
  // replace(section) rewrites the override record wholesale.
  await settings.replace(NS, { providers: { 'only-c': { baseURL: 'https://c.example' } } })
  expect(entries.get(NS)!.config).toEqual({ providers: { 'only-c': { baseURL: 'https://c.example' } } })
  // replace({}) clears the override entirely: the inherited table is served
  // again and the override row is gone.
  await settings.replace(NS, {})
  expect(entries.get(NS)!.config).toBeUndefined()
  expect(settings.get(NS)).toEqual({ providers: BUNDLE_PROVIDERS })
})

it('volatile-only validation rejects non-volatile paths before the editor takes its locks', async () => {
  const { settings, editor } = await bootMockCascade()
  await expect(settings.mutate(NS, [{ op: 'set', path: ['label'], value: 'nope' }])).rejects.toThrow(
    'Config field "label" is not volatile',
  )
  await expect(settings.update(NS, { label: 'nope' })).rejects.toThrow('Config field "label" is not volatile')
  await expect(settings.replace(NS, { label: 'nope' })).rejects.toThrow('Config field "label" is not volatile')
  expect(editor.editCalls).toBe(0)
})

it('revision-conflict rejection — a stale expectedRevision refuses the write and leaves the entry alone', async () => {
  const { settings, entries } = await bootMockCascade()
  const revision = descriptorOf(settings, NS)!.revision
  // An external edit moves the entry past the revision the caller read.
  entries.get(NS)!.config = { providers: { 'external': { baseURL: 'https://e.example' } } }
  await expect(
    settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-a'], value: { baseURL: 'https://a.example' } }], revision),
  ).rejects.toMatchObject({ code: 'SETTINGS_CONFLICT', expected: revision, actual: revision + 1 })
  expect(entries.get(NS)!.config).toEqual({ providers: { 'external': { baseURL: 'https://e.example' } } })
  // The fence passes again once the caller sends the fresh revision.
  const fresh = descriptorOf(settings, NS)!.revision
  await settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-a'], value: { baseURL: 'https://a.example' } }], fresh)
})

it('reload — app-boot/config-reload re-describes and emits changed/removed notifications', async () => {
  const { ctx, settings, entries, events } = await bootMockCascade()
  descriptorOf(settings, NS)
  events.length = 0
  // External patch edit + reload event: the change is announced.
  entries.get(NS)!.config = { providers: { 'external': { baseURL: 'https://e.example' } } }
  ctx.emit('app-boot/config-reload')
  // The refresh runs on a timer (macrotask): the reload event fires inside
  // the HMR exclusive operation, and a microtask refresh would re-enter it.
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  expect(events.some(event => event.ns === NS && event.type === 'document')).toBe(true)
  // Entry removed + reload event: one removed notification.
  events.length = 0
  entries.get(NS)!.active = false
  ctx.emit('app-boot/config-reload')
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  expect(events.filter(event => event.ns === NS && event.type === 'document')).toHaveLength(1)
  expect(descriptorOf(settings, NS)).toBeUndefined()
})

it('isEntryRouted hook — register() succeeds with an inert throwing scope; getDurable/installSection treat it as unregistered', async () => {
  const ctx = new Context()
  const dir = await tempDir()
  const userPath = join(dir, 'settings.json')
  // The stored user section is NOT resolved for a routed ns: a section the
  // schema would reject must not fail the registration.
  writeFileSync(userPath, JSON.stringify({ [NS]: { providers: 'not an object' }, 'ui-theme': { theme: 'dark' } }))
  ctx.provide('configEditor', new MockEntryEditor(new Map([[NS, devEntry()]])) as never)
  const fiber = ctx.plugin(SettingsCascadeProvider, {
    projectDir: dir,
    userSettingsPath: userPath,
    projectSettingsPath: join(dir, 'project.json'),
    localSettingsPath: join(dir, 'local.json'),
    entryRoutes: [{ ns: NS, entryId: NS }],
  })
  cleanups.push(async () => { await fiber.dispose() })
  await fiber
  const settings = ctx.settings as SettingsCascadeProvider

  const strict = z.object({ providers: z.dict(z.string()) })
  const scope = settings.register(NS, strict)
  expect(scope).toBeDefined()
  expect(() => scope.get()).toThrow(/entry-routed/)
  expect(() => scope.watch(() => {})).toThrow(/entry-routed/)
  expect(() => scope.update({ providers: {} })).toThrow(/entry-routed/)
  expect(() => scope.replace({})).toThrow(/entry-routed/)
  expect(settings.getDurable(NS)).toBeUndefined()
  // The inert registration contributes no second, valueless descriptor: the
  // routed ns describes once, through its route.
  const descriptors = settings.describe().filter(entry => String(entry.ns) === NS)
  expect(descriptors).toHaveLength(1)
  expect(descriptors[0]!.value).toEqual({ providers: BUNDLE_PROVIDERS })

  // installSection treats the routed ns as unregistered: the consumer keeps
  // its composition entry as the source, and no durable write/attach happens.
  let source: (() => unknown) | undefined
  let changes = 0
  settings.installSection(ctx, NS, strict, { providers: {} }, {
    setSource: (current: () => unknown) => { source = current },
    onChange: () => { changes += 1 },
  })
  expect(source?.()).toEqual({ providers: {} })
  expect(changes).toBe(1)
  // A non-routed ns is unaffected: registration resolves and getDurable serves it.
  const theme = settings.register('ui-theme' as SettingsNamespace, z.object({ theme: z.string() }))
  expect(theme.get()).toEqual({ theme: 'dark' })
  expect(settings.getDurable('ui-theme' as SettingsNamespace)).toEqual({ theme: 'dark' })
})

it('publish skips a routed ns — no re-resolution, no revision bump, no settings/updated', async () => {
  const ctx = new Context()
  const dir = await tempDir()
  const userPath = join(dir, 'settings.json')
  writeFileSync(userPath, JSON.stringify({ 'ui-theme': { theme: 'dark' } }))
  ctx.provide('configEditor', new MockEntryEditor(new Map([[NS, devEntry()]])) as never)
  const fiber = ctx.plugin(SettingsCascadeProvider, {
    projectDir: dir,
    userSettingsPath: userPath,
    projectSettingsPath: join(dir, 'project.json'),
    localSettingsPath: join(dir, 'local.json'),
    entryRoutes: [{ ns: NS, entryId: NS }],
  })
  cleanups.push(async () => { await fiber.dispose() })
  await fiber
  const settings = ctx.settings as SettingsCascadeProvider
  // A routed registration is inert and its stored user section is never resolved.
  settings.register(NS, z.object({ providers: z.dict(z.string()) }))
  // A durable (non-routed) registration on the other hand DOES re-resolve on publish.
  settings.register('ui-theme' as SettingsNamespace, z.object({ theme: z.string() }))
  const events: string[] = []
  const warn = vi.spyOn((ctx as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger, 'warn')
  ctx.on('settings/updated', (ns: unknown) => { events.push(String(ns)) })
  // Reload the document (the reload path also publishes): the user file gains a
  // routed-ns section that the strict schema would reject — publish must skip it.
  writeFileSync(userPath, JSON.stringify({ 'ui-theme': { theme: 'dark' }, [NS]: { providers: { x: 1 } } }))
  await settings.editUserSection('ui-theme' as SettingsNamespace, () => ({ theme: 'light' }))
  await settings.settled()
  expect(events).not.toContain(NS)
  expect(events).toContain('ui-theme')
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('keeping last good'), NS)
})

it('lazy equivalence — a non-routed namespace behaves identically with and without routes configured', async () => {
  const schema = z.object({ theme: z.string().default('dark'), size: z.number().default(14) })
  const build = async (routes: Config['entryRoutes']) => {
    const booted = await bootMockCascade({ routes })
    const scope = booted.settings.register('ui-theme' as SettingsNamespace, schema)
    return { booted, scope }
  }
  const plain = await build(undefined)
  const routed = await build([{ ns: NS, entryId: NS }])
  expect(plain.scope.get()).toEqual(routed.scope.get())
  const plainDesc = descriptorOf(plain.booted.settings, 'ui-theme')!
  const routedDesc = descriptorOf(routed.booted.settings, 'ui-theme')!
  expect({ ...routedDesc, schema: undefined }).toEqual({ ...plainDesc, schema: undefined })
  expect(JSON.stringify(routedDesc.schema)).toBe(JSON.stringify(plainDesc.schema))
  await plain.booted.settings.update('ui-theme' as SettingsNamespace, { theme: 'light' })
  await routed.booted.settings.update('ui-theme' as SettingsNamespace, { theme: 'light' })
  expect(plain.scope.get()).toEqual(routed.scope.get())
  expect(descriptorOf(plain.booted.settings, 'ui-theme')!.revision).toBe(descriptorOf(routed.booted.settings, 'ui-theme')!.revision)
})

// ---------------------------------------------------------------------------
// Real ConfigEditor composition (the entry-config.spec fixture pattern)
// ---------------------------------------------------------------------------

class FakeLlmPlugin {
  static Config = LlmConfig
  apply(): void {}
}

async function mountRoutedCascade(opts: { profilePatch?: unknown[]; userDoc?: Record<string, unknown> } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'entry-routed-real-')))
  const dir = join(home, 'profiles', 'test')
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  const userPath = join(home, 'settings.json')
  const cascadeConfig = {
    projectDir: home,
    dshHome: home,
    userSettingsPath: userPath,
    projectSettingsPath: join(home, 'project.json'),
    localSettingsPath: join(home, 'local.json'),
    entryRoutes: [{ ns: NS, entryId: NS }],
  }
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'config-editor', name: 'cordis:editor' },
    { id: 'settings', name: 'cordis:settings', config: cascadeConfig },
    { id: NS, name: 'cordis:llm', config: { providers: BUNDLE_PROVIDERS } },
  ] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  if (opts.profilePatch !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), JSON.stringify(opts.profilePatch))
  if (opts.userDoc !== undefined) writeFileSync(userPath, JSON.stringify(opts.userDoc))
  const profile: ProfileContext = {
    name: 'test', startedBundles: ['test-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (bctx) => {
    bctx.provide('profileContext', profile)
    bctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    Object.assign(bctx.loader.builtins, { editor: ConfigEditor, settings: SettingsCascadeProvider, llm: FakeLlmPlugin })
  })
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const editor = (ctx as unknown as { configEditor: ConfigEditor }).configEditor
  const settings = ctx.settings as SettingsCascadeProvider
  const unitCtx: EntryConfigCtx = {
    get: (key: string) => key === 'settings' ? settings
      : key === 'configEditor' ? editor
        : (ctx as unknown as Record<string, unknown>)[key],
  }
  const overrideRow = (entryId: string): Record<string, unknown> =>
    structuredClone(editor.configuration().find(candidate => String(candidate.entry.options?.id) === entryId)?.override ?? {})
  const patchFileText = (): string => {
    try {
      return readFileSync(profile.patchPath, 'utf8')
    } catch {
      return ''
    }
  }
  return { ctx, editor, settings, unitCtx, userPath, overrideRow, patchFileText }
}

it('real editor — a routed mutate writes the profile patch entry and leaves settings.json absent', async () => {
  const { settings, unitCtx, userPath, patchFileText } = await mountRoutedCascade()
  const expected = descriptorOf(settings, NS)!.revision
  await settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-a'], value: { baseURL: 'https://a.example' } }], expected)
  // The patch row's override carries the provider; the override view (the
  // decision-lane face) resolves the same record.
  expect(readOverrideProviderRecord(unitCtx, 'user-a')).toEqual({ baseURL: 'https://a.example' })
  expect(patchFileText()).toContain('user-a')
  // The composed face serves the override record (no inherited-key promotion).
  expect(settings.get(NS)).toEqual({ providers: { 'user-a': { baseURL: 'https://a.example' } } })
  expect(JSON.stringify(descriptorOf(settings, NS)!.user)).toBe(
    JSON.stringify({ providers: { 'user-a': { baseURL: 'https://a.example' } } }),
  )
  // The routed ns never touches the user-layer settings.json.
  expect(() => readFileSync(userPath, 'utf8')).toThrow()
})

it('real editor — the final-config reset rule deletes the override row natively on the last-provider removal', async () => {
  const { settings, unitCtx, overrideRow, patchFileText } = await mountRoutedCascade()
  await settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-a'], value: { baseURL: 'https://a.example' } }])
  expect(overrideRow(NS)).toEqual({ providers: { 'user-a': { baseURL: 'https://a.example' } } })
  const beforeReset = descriptorOf(settings, NS)!.revision

  // Removing the only override provider on a composition WITH an inherited
  // providers table: the composed view serves the inherited providers AND the
  // patch row's config override is GONE (native deletion), not emptied.
  await settings.mutate(NS, [{ op: 'unset', path: ['providers', 'user-a'] }])
  expect(overrideRow(NS)).toEqual({})
  expect(patchFileText()).not.toContain('config:')
  expect(overrideRow(NS)).not.toHaveProperty('providers')
  expect(settings.get(NS)).toEqual({ providers: BUNDLE_PROVIDERS })
  expect(descriptorOf(settings, NS)!.base).toEqual({ providers: BUNDLE_PROVIDERS })
  const afterReset = descriptorOf(settings, NS)!.revision
  expect(afterReset).toBeGreaterThan(beforeReset)
  expect(readOverrideProviderRecord(unitCtx, 'user-a')).toBeUndefined()
})

it('real editor — replace({}) reaches the same de-inherited end state with native deletion', async () => {
  const { settings, unitCtx, overrideRow } = await mountRoutedCascade()
  await settings.mutate(NS, [{ op: 'set', path: ['providers', 'user-a'], value: { baseURL: 'https://a.example' } }])
  await settings.replace(NS, {})
  expect(overrideRow(NS)).toEqual({})
  expect(settings.get(NS)).toEqual({ providers: BUNDLE_PROVIDERS })
  expect(readOverrideProviderRecord(unitCtx, 'user-a')).toBeUndefined()
})

// ---------------------------------------------------------------------------
// readRawUserSection taxonomy (D3)
// ---------------------------------------------------------------------------

it('readRawUserSection — well-formed, explicitly-absent, and malformed classifications', async () => {
  const dir = await tempDir()
  const file = join(dir, 'settings.json')
  writeFileSync(file, JSON.stringify({ [NS]: { providers: { a: { baseURL: 'https://a.example' } } }, other: { k: 1 } }))

  // Well-formed: a plain-object section, detached from the parsed document.
  const wellFormed = readRawUserSection({ documentPath: file }, NS)
  expect(wellFormed).toEqual({ status: 'well-formed', section: { providers: { a: { baseURL: 'https://a.example' } } } })

  // Explicitly-absent: a valid document with no section for the namespace.
  expect(readRawUserSection({ documentPath: file }, 'missing-ns')).toEqual({ status: 'explicitly-absent' })

  // Malformed: a present non-object section.
  writeFileSync(file, JSON.stringify({ [NS]: 'not an object' }))
  const nonObject = readRawUserSection({ documentPath: file }, NS)
  expect(nonObject.status).toBe('malformed')
  expect(nonObject).toMatchObject({ reason: expect.stringContaining('is not an object') })

  // Malformed: invalid JSON.
  writeFileSync(file, '{ not json')
  const invalidJson = readRawUserSection({ documentPath: file }, NS)
  expect(invalidJson.status).toBe('malformed')
  expect(invalidJson).toMatchObject({ reason: expect.stringContaining('not valid JSON') })

  // Malformed: an unreadable document (a directory). An ABSENT file is the
  // fresh-install normal case — explicitly absent, never malformed (a fresh
  // tree must not warn or record a malformed side-car).
  const unreadable = readRawUserSection({ documentPath: dir }, NS)
  expect(unreadable.status).toBe('malformed')
  expect(readRawUserSection({ documentPath: join(dir, 'absent.json') }, NS).status).toBe('explicitly-absent')

  // Malformed: no provider, no file-backed document path, or a throwing path getter.
  expect(readRawUserSection(undefined, NS).status).toBe('malformed')
  expect(readRawUserSection({}, NS).status).toBe('malformed')
  const throwing = { get documentPath(): string { throw new Error('no document') } }
  expect(readRawUserSection(throwing, NS).status).toBe('malformed')
})

it('readRawUserSection stays independent of describe().user — the routed override never poisons the legacy read', async () => {
  const { settings, entries } = await bootMockCascade({
    userDoc: { [NS]: { providers: { legacy: { baseURL: 'https://legacy.example' } } } },
  })
  entries.get(NS)!.config = { providers: { 'routed-only': { baseURL: 'https://routed.example' } } }
  // The descriptor face serves the override (the destination)...
  expect(descriptorOf(settings, NS)!.user).toEqual({ providers: { 'routed-only': { baseURL: 'https://routed.example' } } })
  // ...while the raw file read still resolves the legacy source.
  const read = readRawUserSection(settings as unknown as { documentPath?: unknown }, NS)
  expect(read).toEqual({ status: 'well-formed', section: { providers: { legacy: { baseURL: 'https://legacy.example' } } } })
})
