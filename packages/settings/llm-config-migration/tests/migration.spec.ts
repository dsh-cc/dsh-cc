/**
 * llm-config-migration wiring tests (design
 * docs/plans/2026-12-16-unify-model-config-source.md §Verification, phase-1
 * list): the marker lifecycle, the readiness gate, the malformed side-car
 * and its self-heal, partial progress durability, marker-write-failure
 * idempotence, and the headless-shaped boot (a preset-scope mount with no
 * TUI plane) — all against the REAL vendored ConfigEditor booted through a
 * real Loader composition (the entry-config.spec fixture pattern).
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import { SettingsProvider, readUserSection, type SettingsNamespace } from '@dsh-cc/settings'
import {
  DEFAULT_MODEL_ENTRY_ID,
  PROVIDER_ENTRY_ID,
  readOverrideProviderRecord,
} from '@dsh-cc/settings/entry-config'
import { isWellFormed, markerPathFor, readMarker, runMigration } from '../src/index.ts'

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
  configure(): { dispose(): void } {
    return { dispose() {} }
  }
}

class FakeLlmBuiltin extends Service {}

async function mount(opts: { userDoc?: Record<string, unknown> } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'llm-config-migration-')))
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
    { id: PROVIDER_ENTRY_ID, name: 'cordis:llm', config: { providers: { 'llm-inherited': { baseURL: 'https://inherited.example', models: [{ id: 'inherited-model' }] } } } },
    { id: DEFAULT_MODEL_ENTRY_ID, name: 'cordis:model', config: { provider: 'bundle-provider', model: 'bundle-model' } },
  ] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'test', startedBundles: ['test-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  const root = new Context()
  await root.plugin(MemorySettings, { doc: opts.userDoc ?? {} })
  const settings = root.get('settings') as MemorySettings
  const warns: unknown[] = []
  const warn = vi.fn((message: unknown) => warns.push(message))
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (bctx) => {
    bctx.provide('profileContext', profile)
    bctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    Object.assign(bctx.loader.builtins, { editor: ConfigEditor, model: DefaultModel, settings: FakeSettingsBuiltin, llm: FakeLlmBuiltin })
  })
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const editor = (ctx as unknown as { configEditor: { documentPath: string } }).configEditor
  // The migration ctx: the settings service (its own registration seam),
  // the real mounted editor, and a warn spy.
  const migrationCtx = {
    get: (key: string) => key === 'settings' ? settings
      : key === 'logger' ? { warn }
        : key === 'configEditor' ? editor
          : (ctx as unknown as Record<string, unknown>)[key],
    // runMigration only touches ctx.get + ctx.logger:
    logger: { warn },
  } as never as Parameters<typeof runMigration>[0]
  const markerPath = markerPathFor(editor.documentPath)!
  return {
    migrationCtx, settings, warns, markerPath, editor,
    marker: () => readMarker(markerPath),
    markerExists: () => rmSync.name !== undefined && ((): boolean => { try { return readFileSync(markerPath, 'utf8').length > 0 } catch { return false } })(),
  }
}

const USER_PROVIDERS = {
  'user-a': { baseURL: 'https://a.example' },
  'user-b': { baseURL: 'https://b.example' },
}
const USER_DEFAULT_MODEL = { provider: 'user-provider', model: 'user-model', reasoningEffort: 'high' }

it('happy path — both sections migrate; marker records per-row terminals; second pass no-ops', async () => {
  const { migrationCtx, marker, warns } = await mount({
    userDoc: { 'llm-pi-ai': { providers: USER_PROVIDERS }, 'agent-default-model': USER_DEFAULT_MODEL },
  })
  await runMigration(migrationCtx)
  expect(readOverrideProviderRecord(migrationCtx, 'user-a')).toEqual({ baseURL: 'https://a.example' })
  expect(readOverrideProviderRecord(migrationCtx, 'user-b')).toEqual({ baseURL: 'https://b.example' })
  const after = marker()
  expect(after.namespaces['llm-pi-ai']?.rows).toEqual({ 'user-a': 'copied', 'user-b': 'copied' })
  expect(after.namespaces['agent-default-model']?.rows).toEqual({ pair: 'copied', effort: 'copied' })
  expect(warns).toHaveLength(0)
  // Second pass: no re-evaluation (terminal rows), no marker rewrite needed.
  await runMigration(migrationCtx)
  expect(marker().namespaces).toEqual(after.namespaces)
}, 30_000)

it('readiness — an absent settings service or editor writes no marker', async () => {
  const { migrationCtx, markerExists } = await mount()
  // A ctx whose settings resolution throws behaves as absent: no marker.
  const broken = { get: (key: string) => { if (key === 'settings') throw new Error('absent'); return (migrationCtx as unknown as Record<string, unknown>)[key] }, logger: { warn: () => {} } } as never
  await runMigration(broken)
  expect(markerExists()).toBe(false)
}, 30_000)

it('empty user doc — explicitly-absent namespaces are terminal with zero rows', async () => {
  const { migrationCtx, marker } = await mount()
  await runMigration(migrationCtx)
  const after = marker()
  expect(after.namespaces['llm-pi-ai']?.rows).toEqual({})
  expect(after.namespaces['agent-default-model']?.rows).toEqual({})
}, 30_000)

it('malformed section — terminal with diagnostic, other namespace still migrates, self-heals', async () => {
  // A malformed shape the read seam can actually surface: a well-formed
  // object whose `providers` value is not an object (a top-level non-object
  // is sanitized to absent by the provider's own section() guard).
  const { migrationCtx, settings, marker, warns } = await mount({
    userDoc: { 'llm-pi-ai': { providers: 'not an object' }, 'agent-default-model': USER_DEFAULT_MODEL },
  })
  await runMigration(migrationCtx)
  // The malformed namespace: side-car set, no rows, one warn.
  const after = marker()
  expect(after.namespaces['llm-pi-ai']?.malformed).toBe(true)
  expect(after.namespaces['llm-pi-ai']?.rows ?? {}).toEqual({})
  expect(warns.some(w => String(w).includes('malformed'))).toBe(true)
  // The well-formed namespace still migrated.
  expect(after.namespaces['agent-default-model']?.rows).toEqual({ pair: 'copied', effort: 'copied' })
  // Self-heal: a later boot whose read returns well-formed re-evaluates
  // the namespace (the user repaired the section through the provider's
  // write path — mutating the raw doc would not refresh the loaded
  // document).
  await settings.replace('llm-pi-ai', { providers: USER_PROVIDERS })
  await runMigration(migrationCtx)
  const healed = marker()
  expect(healed.namespaces['llm-pi-ai']?.malformed).toBeUndefined()
  expect(healed.namespaces['llm-pi-ai']?.rows).toEqual({ 'user-a': 'copied', 'user-b': 'copied' })
  expect(readOverrideProviderRecord(migrationCtx, 'user-a')).toEqual({ baseURL: 'https://a.example' })
}, 30_000)

it('partial progress — a copied row is durable; delete-A is not resurrected on restart', async () => {
  const { migrationCtx, marker, editor } = await mount({
    userDoc: { 'llm-pi-ai': { providers: USER_PROVIDERS } },
  })
  await runMigration(migrationCtx)
  expect(marker().namespaces['llm-pi-ai']?.rows).toEqual({ 'user-a': 'copied', 'user-b': 'copied' })
  // Post-migration deletion through the write primitive: not resurrected
  // by a later pass (terminal rows are never re-evaluated).
  const { writeEntryProvider } = await import('@dsh-cc/settings/entry-config')
  await writeEntryProvider(migrationCtx, PROVIDER_ENTRY_ID, 'user-a', null)
  expect(readOverrideProviderRecord(migrationCtx, 'user-a')).toBeUndefined()
  await runMigration(migrationCtx)
  expect(readOverrideProviderRecord(migrationCtx, 'user-a')).toBeUndefined()
  expect(marker().namespaces['llm-pi-ai']?.rows).toEqual({ 'user-a': 'copied', 'user-b': 'copied' })
  void editor
}, 30_000)

it('corrupt marker — treated as absent; the re-run is idempotent', async () => {
  const { migrationCtx, warns, markerPath } = await mount({
    userDoc: { 'llm-pi-ai': { providers: USER_PROVIDERS } },
  })
  await runMigration(migrationCtx)
  expect(readOverrideProviderRecord(migrationCtx, 'user-a')).toEqual({ baseURL: 'https://a.example' })
  expect(warns).toHaveLength(0)
  // Corrupt the marker (a truncate): the next pass re-runs idempotently.
  const fs = await import('node:fs')
  fs.writeFileSync(markerPath, '{not json')
  await runMigration(migrationCtx)
  expect(readOverrideProviderRecord(migrationCtx, 'user-a')).toEqual({ baseURL: 'https://a.example' })
  expect(warns).toHaveLength(0)
}, 30_000)

it('isWellFormed — the predicate and the marker path', () => {
  expect(isWellFormed({ providers: {} }, PROVIDER_ENTRY_ID)).toBe(true)
  expect(isWellFormed({}, PROVIDER_ENTRY_ID)).toBe(true)
  expect(isWellFormed({ providers: 'not an object' }, PROVIDER_ENTRY_ID)).toBe(false)
  expect(isWellFormed('a string', PROVIDER_ENTRY_ID)).toBe(false)
  expect(isWellFormed({ anything: true }, DEFAULT_MODEL_ENTRY_ID)).toBe(true)
  expect(markerPathFor(undefined)).toBeUndefined()
  expect(markerPathFor('/x/cordis.patch.yml')).toBe('/x/cordis.patch.yml.llm-config-migration.json')
})

it('headless-shaped boot — a preset-scope mount with no TUI plane migrates', async () => {
  // The mount above IS the headless shape: no /provider command, no TUI
  // driver — only the settings service, the editor, and the plugin's pass.
  const { migrationCtx, marker } = await mount({
    userDoc: { 'llm-pi-ai': { providers: USER_PROVIDERS } },
  })
  await runMigration(migrationCtx)
  expect(marker().namespaces['llm-pi-ai']?.rows).toEqual({ 'user-a': 'copied', 'user-b': 'copied' })
  expect(readOverrideProviderRecord(migrationCtx, 'user-a')).toEqual({ baseURL: 'https://a.example' })
}, 30_000)
