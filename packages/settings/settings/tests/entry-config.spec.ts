/**
 * entry-config contract tests (design
 * docs/plans/2026-12-16-unify-model-config-source.md §Verification):
 * every test below runs against the REAL vendored ConfigEditor booted
 * through a real Loader composition (the provider-bridge-config-editor.spec
 * fixture pattern), NOT contract doubles — these are the phase-0 hard-gate
 * pins:
 *
 * - `edit()` persistence: the change callback's `current` is the COMPOSED
 *   document; our units must never spread it (inherited-key promotion);
 *   `next` is written wholesale as the patch row's config; a `next`
 *   deep-equal to the inherited layer deletes the override row.
 * - merge depth: whole-config record shadow (the design's branch gate —
 *   the models-preservation splice is the REQUIRED branch).
 * - read faces: field-level fallback forbidden; both-layers-agree.
 * - write contract: unnamed-provider preservation; deletion reverts to
 *   inherited; per-provider whole-record replacement; the tuple contract.
 *
 * If upstream's configuration()/entries() layered contract drifts, these
 * fail loudly instead of degrading.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import { SettingsProvider, type SettingsNamespace } from '../src/index.ts'
import {
  DEFAULT_MODEL_ENTRY_ID,
  PROVIDER_ENTRY_ID,
  migrateEntryDefaultModel,
  migrateEntryProvider,
  readEntryConfig,
  readOverrideProviderRecord,
  writeEntryDefaultModel,
  writeEntryProvider,
  type EntryConfigCtx,
} from '../src/entry-config.ts'

class MemorySettings extends SettingsProvider {
  doc: Record<string, unknown>

  constructor(ctx: ConstructorParameters<typeof SettingsProvider>[0], options?: { doc?: Record<string, unknown> }) {
    super(ctx)
    this.doc = structuredClone(options?.doc ?? {})
  }

  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }

  protected async persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc[ns] = structuredClone(section)
  }

  get writable(): boolean {
    return true
  }
}

class FakeSettingsBuiltin extends Service {
  constructor(ctx: ConstructorParameters<typeof Service>[0]) {
    super(ctx, 'settings')
  }

  configure(): { dispose(): void } {
    return { dispose() {} }
  }
}

/** Stand-in for the harness llm builtin: the editor contract only cares
 * that the row activates; the plugin body is irrelevant to these pins. */
class FakeLlmBuiltin extends Service {
  constructor(ctx: ConstructorParameters<typeof Service>[0]) {
    super(ctx, 'llm-pi-ai')
  }
}

/** Bundle defaults: the provider entry ships a full inherited providers map
 * (the models-catalog carrier for the preservation pins) and the
 * default-model entry ships a composite pair. */
const BUNDLE_PROVIDERS = {
  'llm-deepseek': { baseURL: 'https://inherited.example', apiKeyEnv: 'INHERITED_KEY', models: [{ id: 'inherited-model' }] },
  'llm-openai': { baseURL: 'https://openai.example', models: [{ id: 'gpt-inherited' }] },
}
const BUNDLE_DEFAULT_MODEL = { provider: 'deepseek-official', model: 'deepseek-flash' }

async function mount(opts: { profilePatch?: unknown[] } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'entry-config-')))
  const dir = join(home, 'profiles', 'test')
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'config-editor', name: 'cordis:editor' },
    { id: 'settings', name: 'cordis:settings' },
    { id: PROVIDER_ENTRY_ID, name: 'cordis:llm', config: { providers: BUNDLE_PROVIDERS } },
    { id: DEFAULT_MODEL_ENTRY_ID, name: 'cordis:model', config: BUNDLE_DEFAULT_MODEL },
  ] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  if (opts.profilePatch !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), JSON.stringify(opts.profilePatch))
  const profile: ProfileContext = {
    name: 'test', startedBundles: ['test-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  const root = new Context()
  await root.plugin(MemorySettings, { doc: {} })
  const settings = root.get('settings') as MemorySettings
  const warns: unknown[] = []
  const warn = vi.fn((message: unknown) => warns.push(message))
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (bctx) => {
    bctx.provide('profileContext', profile)
    bctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    Object.assign(bctx.loader.builtins, { editor: ConfigEditor, model: DefaultModel, settings: FakeSettingsBuiltin, llm: FakeLlmBuiltin })
  })
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const editor = (ctx as unknown as { configEditor: ConfigEditor }).configEditor
  const unitCtx: EntryConfigCtx = {
    get: (key: string) => key === 'settings' ? settings
      : key === 'logger' ? { warn }
        : key === 'configEditor' ? editor
          : (ctx as unknown as Record<string, unknown>)[key],
  }
  const overrideRow = (entryId: string): Record<string, unknown> =>
    structuredClone(editor.configuration().find(candidate => String(candidate.entry.options?.id) === entryId)?.override ?? {})
  return {
    unitCtx, editor, warns, profile,
    overrideRow,
    patchFileText: () => readFileSync(profile.patchPath, 'utf8'),
  }
}

it('read faces — composed view vs override view; field-level fallback forbidden', async () => {
  const { unitCtx } = await mount()
  // Composed face: the bundle's provider table is visible.
  const composed = readEntryConfig(unitCtx, PROVIDER_ENTRY_ID)
  expect(composed?.providers).toEqual(BUNDLE_PROVIDERS)
  // Override face: no profile patch row ⇒ fail closed (no inherited fallback).
  expect(readOverrideProviderRecord(unitCtx, 'llm-deepseek')).toBeUndefined()
  // Field-level fallback ban: an override record lacking baseURL does NOT
  // borrow the inherited baseURL.
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-deepseek', { apiKeyEnv: 'OTHER' })
  expect(readOverrideProviderRecord(unitCtx, 'llm-deepseek')).toEqual({ apiKeyEnv: 'OTHER' })
}, 30_000)

it('phase-0 pin — edit persists the override wholesale; no inherited-key promotion', async () => {
  const { unitCtx, overrideRow, editor } = await mount()
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-deepseek', { baseURL: 'https://user.example' })
  // The override row contains ONLY what the unit composed: the named
  // provider. The inherited sibling (llm-openai) and the named provider's
  // other inherited fields are NOT promoted into the patch.
  const override = overrideRow(PROVIDER_ENTRY_ID)
  expect(override.providers).toEqual({ 'llm-deepseek': { baseURL: 'https://user.example' } })
  // Phase-0 pin (record shadow): the composed face shows the override's
  // providers ONLY — the inherited sibling is shadowed once the override
  // row exists. (The models-preservation splice exists because of this.)
  const composed = readEntryConfig(unitCtx, PROVIDER_ENTRY_ID)
  expect(composed?.providers).toEqual({ 'llm-deepseek': { baseURL: 'https://user.example' } })
  void editor
}, 30_000)

it('phase-0 pin — merge depth is whole-config record shadow; the preservation splice is required', async () => {
  const { unitCtx } = await mount()
  // A settings record lacking models, copied onto the empty override with
  // the inherited catalog present ⇒ the carried catalog keeps /model whole.
  await migrateEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-deepseek', { baseURL: 'https://migrated.example' })
  const record = readOverrideProviderRecord(unitCtx, 'llm-deepseek')
  expect(record).toEqual({
    baseURL: 'https://migrated.example',
    models: [{ id: 'inherited-model' }], // the splice: models-only, from the inherited face
  })
  const composed = readEntryConfig(unitCtx, PROVIDER_ENTRY_ID)
  expect((composed?.providers as Record<string, unknown>)['llm-deepseek']).toEqual(record)
  // Phase-0 pin (record shadow): the inherited sibling does NOT survive on
  // the composed face once the override row exists.
  expect((composed?.providers as Record<string, unknown>)['llm-openai']).toBeUndefined()
}, 30_000)

it('writeEntryProvider — unnamed providers preserved; null reverts to inherited; whole-record replacement', async () => {
  const { unitCtx } = await mount()
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-a', { baseURL: 'https://a.example' })
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-b', { baseURL: 'https://b.example' })
  // Editing user-a does not touch user-b.
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-a', { baseURL: 'https://a2.example', apiKeyEnv: 'A_KEY' })
  let override = readOverrideProviderRecord(unitCtx, 'user-b')
  expect(override).toEqual({ baseURL: 'https://b.example' })
  // Whole-record replacement: the stale baseURL key is gone.
  expect(readOverrideProviderRecord(unitCtx, 'user-a')).toEqual({ baseURL: 'https://a2.example', apiKeyEnv: 'A_KEY' })
  // null removes the override key. Phase-0 pin (record shadow): while the
  // override row still carries other providers, the composed face LOSES the
  // removed provider (the whole config shadows the bundle's) — the
  // revert-to-inherited fallback applies only once the override row is
  // gone entirely (next deep-equals the inherited config).
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-deepseek', { baseURL: 'https://x.example' })
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-deepseek', null)
  let composed = readEntryConfig(unitCtx, PROVIDER_ENTRY_ID)
  expect((composed?.providers as Record<string, unknown>)['llm-deepseek']).toBeUndefined()
  // user-a/user-b untouched by the deletion.
  override = readOverrideProviderRecord(unitCtx, 'user-a')
  expect(override).toEqual({ baseURL: 'https://a2.example', apiKeyEnv: 'A_KEY' })
  // Emptying the override's providers back to the inherited table reverts
  // the composed face wholesale (the editor deletes the config key when
  // next deep-equals the inherited layer).
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-a', null)
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-b', null)
  composed = readEntryConfig(unitCtx, PROVIDER_ENTRY_ID)
  expect(composed?.providers).toEqual(BUNDLE_PROVIDERS)
}, 30_000)

it('writeEntryDefaultModel — pair + independent effort; shapes pinned', async () => {
  const { unitCtx, overrideRow } = await mount()
  // Set the pair, clear a (nonexistent) effort — legal.
  await writeEntryDefaultModel(unitCtx, { provider: 'p', model: 'm', reasoningEffort: null })
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({ provider: 'p', model: 'm' })
  // Omitted effort leaves it untouched.
  await writeEntryDefaultModel(unitCtx, { provider: 'p', model: 'm2' })
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({ provider: 'p', model: 'm2' })
  // Set the effort independently.
  await writeEntryDefaultModel(unitCtx, { provider: 'p', model: 'm2', reasoningEffort: 'high' })
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
  // Mixed pair rejected.
  const mixed = await writeEntryDefaultModel(unitCtx, { provider: 'p', model: null })
  expect(mixed.status).toBe('error')
  // Removed pair + effort string rejected.
  const removed = await writeEntryDefaultModel(unitCtx, { provider: null, model: null, reasoningEffort: 'high' })
  expect(removed.status).toBe('error')
  // Full removal reverts to inherited (the override row's config is deleted
  // editor-natively when next deep-equals the inherited layer).
  await writeEntryDefaultModel(unitCtx, { provider: BUNDLE_DEFAULT_MODEL.provider, model: BUNDLE_DEFAULT_MODEL.model })
  await writeEntryDefaultModel(unitCtx, { provider: null, model: null })
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({})
}, 30_000)

it('migrateEntryProvider — three-way rule with both preservation branches', async () => {
  const { unitCtx, warns } = await mount()
  // Absent branch: copy with preservation.
  const absent = await migrateEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-a', { baseURL: 'https://a.example' })
  expect(absent.status).toBe('copied')
  expect(readOverrideProviderRecord(unitCtx, 'user-a')).toEqual({ baseURL: 'https://a.example' })
  // Deep-equal branch: copied, no warn, no rewrite.
  expect((await migrateEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-a', { baseURL: 'https://a.example' })).status).toBe('copied')
  // Diverging: conflict, one warn, patch wins.
  const conflict = await migrateEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-a', { baseURL: 'https://other.example' })
  expect(conflict.status).toBe('conflict')
  expect(warns).toHaveLength(1)
  expect(readOverrideProviderRecord(unitCtx, 'user-a')).toEqual({ baseURL: 'https://a.example' })
  // Deep-equal models-less row + inherited catalog ⇒ the catalog is carried
  // (the stranded-today population): migrating the inherited sibling's
  // connection facts onto an override that already equals them sans models.
  const carried = await migrateEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-openai', { baseURL: 'https://openai.example' })
  expect(carried.status).toBe('copied')
  expect(readOverrideProviderRecord(unitCtx, 'llm-openai')).toEqual({
    baseURL: 'https://openai.example',
    models: [{ id: 'gpt-inherited' }],
  })
  // Re-run after the carry: sans-models deep-equal ⇒ copied, no re-write, no warn.
  expect((await migrateEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-openai', { baseURL: 'https://openai.example' })).status).toBe('copied')
  expect(warns).toHaveLength(1)
}, 30_000)

it('migrateEntryDefaultModel — pair-unit + effort-row totality', async () => {
  const { unitCtx, warns, overrideRow } = await mount()
  // Empty override: the pair's source-carried keys copy.
  const first = await migrateEntryDefaultModel(unitCtx, { provider: 'p', model: 'm' })
  expect(first.pair.status).toBe('copied')
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({ provider: 'p', model: 'm' })
  // DIVERGING carried pair key ⇒ whole pair conflict-skipped, one warn.
  const conflict = await migrateEntryDefaultModel(unitCtx, { provider: 'q', model: 'm' })
  expect(conflict.pair.status).toBe('conflict')
  expect(warns).toHaveLength(1)
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({ provider: 'p', model: 'm' })
  // Phase-0 schema pin: a provider-only source onto an emptied pair cannot
  // persist (the plugin requires both members) — dropped loudly.
  await writeEntryDefaultModel(unitCtx, { provider: null, model: null })
  const providerOnly = await migrateEntryDefaultModel(unitCtx, { provider: 'x' })
  expect(providerOnly.pair.status).toBe('conflict')
  expect(warns.some(w => String(w).includes('incomplete pair'))).toBe(true)
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({})
  // A full-pair source migrates cleanly.
  const fullPair = await migrateEntryDefaultModel(unitCtx, { provider: 'x', model: 'y' })
  expect(fullPair.pair.status).toBe('copied')
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({ provider: 'x', model: 'y' })
  // MATCHING: every carried override pair key deep-equals its source
  // counterpart ⇒ terminal `copied` with no member copied and no warn (the
  // patch already owns the pair).
  const matching = await migrateEntryDefaultModel(unitCtx, { provider: 'x', model: 'y' })
  expect(matching.pair.status).toBe('copied')
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({ provider: 'x', model: 'y' })
  // Effort-only section: the effort key migrates alone (the pair is
  // carried by the override, so the config stays schema-valid); untouched.
  const effortOnly = await migrateEntryDefaultModel(unitCtx, { reasoningEffort: 'high' })
  expect(effortOnly.pair.status).toBe('copied')
  expect(effortOnly.effort?.status).toBe('copied')
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({ provider: 'x', model: 'y', reasoningEffort: 'high' })
  // Diverging carried effort conflicts only that row.
  const effortConflict = await migrateEntryDefaultModel(unitCtx, { reasoningEffort: 'low' })
  expect(effortConflict.pair.status).toBe('copied')
  expect(effortConflict.effort?.status).toBe('conflict')
  expect(warns).toHaveLength(3)
}, 30_000)

it('migrateEntryDefaultModel — phase-0 schema pins: incomplete pair and pair-less effort drop loudly', async () => {
  const { unitCtx, warns, overrideRow } = await mount()
  // An effort-only source with no pair anywhere: the plugin requires the
  // pair, so the effort row is terminal `conflict` with the without-a-pair warn.
  const effortDropped = await migrateEntryDefaultModel(unitCtx, { reasoningEffort: 'high' })
  expect(effortDropped.pair.status).toBe('copied')
  expect(effortDropped.effort?.status).toBe('conflict')
  expect(warns.some(w => String(w).includes('without a pair'))).toBe(true)
  expect(overrideRow(DEFAULT_MODEL_ENTRY_ID)).toEqual({})
}, 30_000)

it('read-decide-write race — a write queued ahead of a migration unit is what the migration sees', async () => {
  const { unitCtx } = await mount()
  // Two concurrent units on the same chain: the TUI write lands first, the
  // migration's three-way rule then reads the LIVE override (not a stale
  // pre-chain snapshot).
  const [write, migrate] = await Promise.all([
    writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-a', { baseURL: 'https://tui.example' }),
    migrateEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-a', { baseURL: 'https://tui.example' }),
  ])
  expect(write.status).toBe('written')
  expect(migrate.status).toBe('copied') // sees the TUI value: deep-equal, no overwrite
  expect(readOverrideProviderRecord(unitCtx, 'user-a')).toEqual({ baseURL: 'https://tui.example' })
}, 30_000)

it('migration-then-write regression — migrate carrying a catalog, then writeRoute on another provider', async () => {
  const { unitCtx } = await mount()
  await migrateEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-deepseek', { baseURL: 'https://migrated.example' })
  const carried = readOverrideProviderRecord(unitCtx, 'llm-deepseek')
  expect(carried?.models).toEqual([{ id: 'inherited-model' }])
  // A TUI write on ANOTHER provider leaves the carried catalog and every
  // patch-only field untouched.
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'user-b', { baseURL: 'https://b.example' })
  expect(readOverrideProviderRecord(unitCtx, 'llm-deepseek')).toEqual(carried)
  // Remove via the panel semantics: the provider's override key is removed;
  // patch-only providers untouched.
  await writeEntryProvider(unitCtx, PROVIDER_ENTRY_ID, 'llm-deepseek', null)
  expect(readOverrideProviderRecord(unitCtx, 'user-b')).toEqual({ baseURL: 'https://b.example' })
}, 30_000)
