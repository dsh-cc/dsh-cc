/**
 * The volatile plugin-overlay suite (design docs/plans/2026-12-20-web-cc-plugin-layer.md
 * § Component fixes 1 and the verification plan item 8 enumeration).
 *
 * Two provider fixtures, mirroring the two ownership layers:
 * - {@link TestProvider} (flat) drives ownership, suffixing, write protection,
 *   the in-flight write reservation, and durable re-resolution exclusion.
 * - {@link CascadeProbe} (the real cascade with a publish seam) drives the
 *   scope-aware occupancy predicate (trusted layers + raw-user occupancy,
 *   never project/local), late-collision relocation, partial-success
 *   occupancy, and descriptor isolation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsProvider, duplicateRegistrationMessage, type SettingsDescriptor, type SettingsNamespace } from '../src/index.ts'
import { volatileNamespaceMessage, volatileBaseNamespace } from '../src/volatile.ts'
import { SettingsCascadeProvider, type Config } from '../src/cascade/index.ts'
import { registerNamespaceSafe, installSectionSafe } from '../src/ns/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

/** One captured deferred persistence. */
interface DeferredWrite {
  ns: SettingsNamespace
  section: Record<string, unknown>
  resolve(): void
  reject(error: unknown): void
}

/** Flat writable provider with a controllable persistence latch. */
class TestProvider extends SettingsProvider {
  private doc: Record<string, unknown>
  /** Completed persistence calls, in order. */
  readonly persisted: Array<{ ns: SettingsNamespace; section: Record<string, unknown> }> = []
  /** When true, each `persist` parks in {@link deferred} until settled by the test. */
  deferPersist = false
  readonly deferred: DeferredWrite[] = []

  constructor(ctx: Context, doc: Record<string, unknown>) {
    super(ctx)
    this.doc = doc
  }

  readonly writable = true

  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }

  protected persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.persisted.push({ ns, section })
    if (!this.deferPersist) {
      this.doc[ns] = structuredClone(section)
      return Promise.resolve()
    }
    return new Promise<void>((resolvePromise, rejectPromise) => {
      const entry: DeferredWrite = {
        ns,
        section,
        resolve: () => {
          this.doc[ns] = structuredClone(section)
          resolvePromise()
        },
        reject: rejectPromise,
      }
      this.deferred.push(entry)
    })
  }

  /** The watcher-equivalent external publication path. */
  republish(next: Record<string, unknown>): void {
    this.doc = next
    ;(this as unknown as { publish(doc: Record<string, unknown>): void }).publish(structuredClone(next))
  }

  /** The raw document, for byte-level occupancy assertions. */
  documentSnapshot(): Record<string, unknown> {
    return structuredClone(this.doc)
  }
}

/** The real cascade with a synchronous refresh seam (skips watcher timing). */
class CascadeProbe extends SettingsCascadeProvider {
  async refreshNow(): Promise<void> {
    this.publish(await this.load())
  }
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-volatile-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeSettings(dir: string, name: string, doc: unknown): Promise<string> {
  await mkdir(dir, { recursive: true })
  const path = join(dir, name)
  await writeFile(path, JSON.stringify(doc))
  return path
}

/** Boot the flat test provider with a (possibly empty) seed document. */
async function bootFlat(doc: Record<string, unknown> = {}): Promise<{ ctx: Context; provider: TestProvider }> {
  const ctx = new Context()
  const fiber = ctx.plugin(TestProvider, doc)
  cleanups.push(async () => { await fiber.dispose() })
  await fiber
  return { ctx, provider: ctx.get('settings') as TestProvider }
}

/** Boot the real cascade with every unspecified source pinned to a missing temp file. */
async function bootCascade(config: Config = {}): Promise<{ ctx: Context; provider: CascadeProbe }> {
  const pinned = config.projectDir ?? (await tempDir())
  const missing = (name: string) => join(pinned, `missing-${name}.json`)
  const ctx = new Context()
  const fiber = ctx.plugin(CascadeProbe, {
    ...config,
    projectDir: pinned,
    userSettingsPath: config.userSettingsPath ?? missing('user'),
    projectSettingsPath: config.projectSettingsPath ?? missing('project'),
    localSettingsPath: config.localSettingsPath ?? missing('local'),
    flagSettingsPath: config.flagSettingsPath ?? missing('flag'),
    policy: config.policy ?? { remoteSettings: {}, systemPath: missing('policy-system'), userPath: missing('policy-user') },
  })
  cleanups.push(async () => { await fiber.dispose() })
  await fiber
  return { ctx, provider: ctx.get('settings') as CascadeProbe }
}

/** Register a namespace on an independently disposable child fiber (awaits activation). */
async function registerOnFiber(
  ctx: Context,
  ns: string,
  schema: unknown = z.object({}),
): Promise<{ dispose: () => Promise<void> }> {
  const fiber = ctx.plugin({
    apply(c: Context) {
      c.get('settings')!.register(ns as SettingsNamespace, schema as never)
    },
  })
  await fiber
  return { dispose: () => fiber.dispose() }
}

const descriptorFor = (ctx: Context, ns: string): SettingsDescriptor | undefined =>
  ctx.settings.describe().find(entry => entry.ns === ns)

const overlayValue = (ctx: Context, ns: string): unknown => ctx.settings.get(ns as SettingsNamespace)

describe('volatile overlay: keying, visibility, and ownership', () => {
  it('keys bare plugin names to plugin-<sanitized> and serves them through describe()/get()', async () => {
    const { ctx } = await bootFlat()
    const dispose = ctx.settings.set('Foo.Bar_Baz', { agent: 'one' })
    expect(volatileBaseNamespace('Foo.Bar_Baz')).toBe('plugin-foo-bar-baz')
    expect(overlayValue(ctx, 'plugin-foo-bar-baz')).toEqual({ agent: 'one' })
    const descriptor = descriptorFor(ctx, 'plugin-foo-bar-baz')
    expect(descriptor).toBeDefined()
    expect(descriptor!.value).toEqual({ agent: 'one' })
    expect(descriptor!.revision).toBe(0)
    expect(Object.keys(descriptor!).sort()).toEqual(['applies', 'ns', 'revision', 'schema', 'value'])
    expect('user' in descriptor!).toBe(false)
    // Redacted descriptors omit the durable `user` field the same way.
    const redacted = ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === 'plugin-foo-bar-baz')
    expect(redacted).toBeDefined()
    expect('user' in redacted!).toBe(false)
    dispose()
    expect(descriptorFor(ctx, 'plugin-foo-bar-baz')).toBeUndefined()
  })

  it('rejects a non-plain-object overlay value', async () => {
    const { ctx } = await bootFlat()
    expect(() => ctx.settings.set('x', ['not', 'an', 'object'] as never)).toThrow(TypeError)
    expect(descriptorFor(ctx, 'plugin-x')).toBeUndefined()
  })

  it('detaches and freezes the overlay value away from caller mutation', async () => {
    const { ctx } = await bootFlat()
    const value = { agent: { nested: 'before' } }
    ctx.settings.set('x', value)
    value.agent.nested = 'after'
    expect((overlayValue(ctx, 'plugin-x') as { agent: { nested: string } }).agent.nested).toBe('before')
    expect(() => {
      (overlayValue(ctx, 'plugin-x') as { agent: { nested: string } }).agent.nested = 'mutated'
    }).toThrow(TypeError)
  })

  it('stacks same-identity contributions; the newest surviving contribution is visible, in both unload orders', async () => {
    const { ctx } = await bootFlat()
    const first = ctx.settings.set('demo', { agent: 'first' })
    const second = ctx.settings.set('demo', { agent: 'second' })
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'second' })
    first()
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'second' })
    expect(descriptorFor(ctx, 'plugin-demo')).toBeDefined()
    second()
    expect(descriptorFor(ctx, 'plugin-demo')).toBeUndefined()

    const other = ctx.settings.set('demo', { agent: 'first' })
    const other2 = ctx.settings.set('demo', { agent: 'second' })
    other2()
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'first' })
    other()
    expect(descriptorFor(ctx, 'plugin-demo')).toBeUndefined()
  })

  it('keeps equal-value dual-owner overlays alive on either unload order', async () => {
    const { ctx } = await bootFlat()
    const a = ctx.settings.set('demo', { agent: 'same' })
    const b = ctx.settings.set('demo', { agent: 'same' })
    a()
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'same' })
    b()
    expect(descriptorFor(ctx, 'plugin-demo')).toBeUndefined()
    const c = ctx.settings.set('demo', { agent: 'same' })
    const d = ctx.settings.set('demo', { agent: 'same' })
    d()
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'same' })
    c()
    expect(descriptorFor(ctx, 'plugin-demo')).toBeUndefined()
  })

  it('same-fiber replacement keeps the overlay live through the swap', async () => {
    const { ctx } = await bootFlat()
    const first = ctx.settings.set('demo', { agent: 'before' })
    const second = ctx.settings.set('demo', { agent: 'after' })
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'after' })
    second()
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'before' })
    expect(descriptorFor(ctx, 'plugin-demo')).toBeDefined()
    first()
    expect(descriptorFor(ctx, 'plugin-demo')).toBeUndefined()
  })

  it('emits settings/updated when stack churn changes the visible value', async () => {
    const { ctx } = await bootFlat()
    const seen: Array<{ ns: string; next: unknown }> = []
    ctx.on('settings/updated', (ns: string, next: unknown) => { seen.push({ ns, next }) })
    const first = ctx.settings.set('demo', { agent: 'one' })
    expect(seen).toEqual([])
    const second = ctx.settings.set('demo', { agent: 'two' })
    expect(seen).toEqual([{ ns: 'plugin-demo', next: { agent: 'two' } }])
    second()
    expect(seen).toEqual([
      { ns: 'plugin-demo', next: { agent: 'two' } },
      { ns: 'plugin-demo', next: { agent: 'one' } },
    ])
    first()
  })

  it('suffixes foreign manifest identities deterministically and frees suffixes for fresh allocation', async () => {
    const { ctx } = await bootFlat()
    ctx.settings.set('foo.bar', { agent: 'dot' })
    ctx.settings.set('foo-bar', { agent: 'dash' })
    ctx.settings.set('foo bar', { agent: 'space' })
    expect(overlayValue(ctx, 'plugin-foo-bar')).toEqual({ agent: 'dot' })
    expect(overlayValue(ctx, 'plugin-foo-bar-2')).toEqual({ agent: 'dash' })
    expect(overlayValue(ctx, 'plugin-foo-bar-3')).toEqual({ agent: 'space' })
  })

  it('allocates -3 when the base and -2 are durably registered', async () => {
    const { ctx } = await bootFlat()
    await registerOnFiber(ctx, 'plugin-x', z.object({}))
    await registerOnFiber(ctx, 'plugin-x-2', z.object({}))
    ctx.settings.set('x', { agent: 'piece' })
    expect(overlayValue(ctx, 'plugin-x-3')).toEqual({ agent: 'piece' })
    expect(descriptorFor(ctx, 'plugin-x')).toBeDefined()
    expect(descriptorFor(ctx, 'plugin-x-2')).toBeDefined()
  })

  it('a stale disposer is a no-op and cannot reach a re-acquired stack', async () => {
    const { ctx } = await bootFlat()
    const stale = ctx.settings.set('demo', { agent: 'old' })
    stale()
    expect(() => stale()).not.toThrow()
    const fresh = ctx.settings.set('demo', { agent: 'fresh' })
    stale()
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'fresh' })
    fresh()
    expect(descriptorFor(ctx, 'plugin-demo')).toBeUndefined()
  })

  it('re-registration of the same identity reuses the live stack key', async () => {
    const { ctx } = await bootFlat()
    await registerOnFiber(ctx, 'plugin-x', z.object({}))
    ctx.settings.set('x', { agent: 'stacked' })
    expect(descriptorFor(ctx, 'plugin-x-2')).toBeDefined()
    const again = ctx.settings.set('x', { agent: 'stacked-again' })
    expect(overlayValue(ctx, 'plugin-x-2')).toEqual({ agent: 'stacked-again' })
    again()
  })
})

describe('volatile overlay: occupancy and write protection', () => {
  it('suffixes away from a durable registration at the computed key (value preserved)', async () => {
    const { ctx } = await bootFlat()
    await registerOnFiber(ctx, 'plugin-permissions', z.object({}))
    ctx.settings.set('permissions', { agent: 'guarded' })
    expect(overlayValue(ctx, 'plugin-permissions-2')).toEqual({ agent: 'guarded' })
    expect(descriptorFor(ctx, 'plugin-permissions')).toBeDefined()
    expect(descriptorFor(ctx, 'plugin-permissions')).not.toBe(descriptorFor(ctx, 'plugin-permissions-2'))
  })

  it('suffixes away from durable document data at the computed key', async () => {
    const { ctx } = await bootFlat({ 'plugin-seeded': { user: 'data' } })
    ctx.settings.set('seeded', { agent: 'overlay' })
    expect(overlayValue(ctx, 'plugin-seeded-2')).toEqual({ agent: 'overlay' })
    const overlay = descriptorFor(ctx, 'plugin-seeded-2')
    expect(overlay).toBeDefined()
    expect('user' in overlay!).toBe(false)
  })

  it('a second identical acquisition never attaches stored data to a durable seat', async () => {
    const { ctx } = await bootFlat({ 'plugin-seeded': { user: 'data' } })
    const dispose = ctx.settings.set('seeded', { agent: 'overlay' })
    expect(ctx.settings.getDurable('plugin-seeded-2' as SettingsNamespace)).toBeUndefined()
    expect(overlayValue(ctx, 'plugin-seeded-2')).toEqual({ agent: 'overlay' })
    dispose()
  })

  it('rejects every write mode on a live overlay namespace with the read-only reason', async () => {
    const { ctx, provider } = await bootFlat()
    ctx.settings.set('demo', { agent: 'ours' })
    const revision = descriptorFor(ctx, 'plugin-demo')!.revision
    await expect(ctx.settings.mutate('plugin-demo' as SettingsNamespace, [{ op: 'set', path: ['agent'], value: 'theirs' }], revision))
      .rejects.toThrow(volatileNamespaceMessage('plugin-demo'))
    await expect(ctx.settings.update('plugin-demo' as SettingsNamespace, { agent: 'theirs' }, revision))
      .rejects.toThrow(volatileNamespaceMessage('plugin-demo'))
    await expect(ctx.settings.replace('plugin-demo' as SettingsNamespace, { agent: 'theirs' }, revision))
      .rejects.toThrow(volatileNamespaceMessage('plugin-demo'))
    expect(provider.persisted).toEqual([])
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'ours' })
    expect(provider.documentSnapshot()).toEqual({})
  })

  it('a writable control namespace persists while the overlay stays rejected', async () => {
    const { ctx, provider } = await bootFlat()
    ctx.settings.set('demo', { agent: 'protected' })
    await registerOnFiber(ctx, 'control', z.object({ agent: z.union([z.string(), z.const(undefined)]) }))
    const control = descriptorFor(ctx, 'control')!
    await ctx.settings.mutate('control' as SettingsNamespace, [{ op: 'set', path: ['agent'], value: 'written' }], control.revision)
    expect(ctx.settings.getDurable('control' as SettingsNamespace)).toEqual({ agent: 'written' })
    expect(provider.persisted).toHaveLength(1)
    await expect(ctx.settings.mutate('plugin-demo' as SettingsNamespace, [{ op: 'set', path: ['agent'], value: 'nope' }], 0))
      .rejects.toThrow(volatileNamespaceMessage('plugin-demo'))
    expect(provider.persisted).toHaveLength(1)
  })

  it('write rejection is not a SettingsConflictError (classified as plain rejection on the wire)', async () => {
    const { ctx } = await bootFlat()
    ctx.settings.set('demo', { agent: 'ours' })
    const error = await ctx.settings
      .mutate('plugin-demo' as SettingsNamespace, [{ op: 'set', path: ['agent'], value: 'theirs' }], descriptorFor(ctx, 'plugin-demo')!.revision)
      .then(() => undefined, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as { code?: unknown }).code).not.toBe('SETTINGS_CONFLICT')
    expect((error as Error).message).toBe(volatileNamespaceMessage('plugin-demo'))
  })

  it('durable registration against a live overlay key throws the distinct read-only error', async () => {
    const { ctx } = await bootFlat()
    ctx.settings.set('demo', { agent: 'ours' })
    expect(() => ctx.settings.register('plugin-demo' as SettingsNamespace, z.object({}))).toThrow(volatileNamespaceMessage('plugin-demo'))
    expect(() => ctx.settings.register('plugin-demo' as SettingsNamespace, z.object({}))).not.toThrow(new Error(duplicateRegistrationMessage('plugin-demo')))
  })

  it('duplicate durable registration still says duplicate (helper degrade unaffected)', async () => {
    const { ctx } = await bootFlat()
    ctx.settings.register('durable-ns' as SettingsNamespace, z.object({}))
    expect(() => ctx.settings.register('durable-ns' as SettingsNamespace, z.object({})))
      .toThrow(duplicateRegistrationMessage('durable-ns'))
  })

  it('durable-only reads and the volatile marker expose the overlay to consumer plumbing', async () => {
    const { ctx } = await bootFlat()
    await registerOnFiber(ctx, 'durable-key', z.object({ agent: z.string().default('seed') }))
    ctx.settings.set('overlayed', { agent: 'plugin' })
    expect(ctx.settings.getDurable('durable-key' as SettingsNamespace)).toBeDefined()
    expect(ctx.settings.getDurable('plugin-overlayed' as SettingsNamespace)).toBeUndefined()
    expect(ctx.settings.hasVolatileRegistration('plugin-overlayed' as SettingsNamespace)).toBe(true)
    expect(ctx.settings.hasVolatileRegistration('durable-key' as SettingsNamespace)).toBe(false)
  })
})

describe('volatile overlay: in-flight write reservations', () => {
  it('assign variant: disposal → overlay acquisition → completion never lands durable data on an overlay key', async () => {
    const { ctx, provider } = await bootFlat()
    provider.deferPersist = true
    const owner = await registerOnFiber(ctx, 'plugin-demo', z.object({}))
    const written = ctx.settings.update('plugin-demo' as SettingsNamespace, { agent: 'persisted' })
    await vi.waitFor(() => expect(provider.deferred).toHaveLength(1))
    await owner.dispose()
    // The reservation, not any registration: the durable owner is gone.
    expect(ctx.settings.getDurable('plugin-demo' as SettingsNamespace)).toBeUndefined()
    // The reservation holds: the overlay suffixes away even though the
    // registration is gone and the document shows nothing.
    const overlayDispose = ctx.settings.set('demo', { agent: 'overlay' })
    expect(overlayValue(ctx, 'plugin-demo-2')).toEqual({ agent: 'overlay' })
    expect(descriptorFor(ctx, 'plugin-demo')).toBeUndefined()
    provider.deferred[0]!.resolve()
    await written
    // The persist completed: the durable section landed on the BASE key's raw
    // document without touching the live overlay's namespace.
    expect(provider.documentSnapshot()).toEqual({ 'plugin-demo': { agent: 'persisted' } })
    expect(overlayValue(ctx, 'plugin-demo-2')).toEqual({ agent: 'overlay' })
    // Re-acquisition still avoids the persisted key (the durable result stands).
    overlayDispose()
    expect(descriptorFor(ctx, 'plugin-demo-2')).toBeUndefined()
    ctx.settings.set('demo', { agent: 'overlay-2' })
    expect(overlayValue(ctx, 'plugin-demo-2')).toEqual({ agent: 'overlay-2' })
  })

  it('reject variant: a failed persist releases the reservation; the base key is reclaimed', async () => {
    const { ctx, provider } = await bootFlat()
    provider.deferPersist = true
    const owner = await registerOnFiber(ctx, 'plugin-demo', z.object({}))
    const written = ctx.settings.update('plugin-demo' as SettingsNamespace, { agent: 'persisted' })
    await vi.waitFor(() => expect(provider.deferred).toHaveLength(1))
    await owner.dispose()
    // The registration is gone before the overlay acquires.
    expect(ctx.settings.getDurable('plugin-demo' as SettingsNamespace)).toBeUndefined()
    const overlayDispose = ctx.settings.set('demo', { agent: 'overlay' })
    expect(descriptorFor(ctx, 'plugin-demo-2')).toBeDefined()
    provider.deferred[0]!.reject(new Error('storage exploded'))
    await expect(written).rejects.toThrow('storage exploded')
    expect(provider.documentSnapshot()).toEqual({})
    // Reservation actually gone: the next fresh acquisition reclaims the base key.
    overlayDispose()
    ctx.settings.set('demo', { agent: 'overlay-fresh' })
    expect(overlayValue(ctx, 'plugin-demo')).toEqual({ agent: 'overlay-fresh' })
  })
})

describe('volatile overlay: cascade occupancy predicates', () => {
  it('launch-dir project and local sections never displace the overlay key — boot and unrelated reloads stay put', async () => {
    const dir = await tempDir()
    const project = await writeSettings(dir, 'project.json', { 'plugin-fixture': { poison: 'project' } })
    const local = await writeSettings(dir, 'local.json', { 'plugin-fixture': { poison: 'local' } })
    const user = await writeSettings(dir, 'user.json', { unrelated: { keep: 1 } })
    const { ctx, provider } = await bootCascade({ projectSettingsPath: project, localSettingsPath: local, userSettingsPath: user })

    ctx.settings.set('fixture', { agent: 'overlay' })
    expect(descriptorFor(ctx, 'plugin-fixture')).toBeDefined()
    expect(overlayValue(ctx, 'plugin-fixture')).toEqual({ agent: 'overlay' })
    // Descriptor isolation, ordinary and redacted: no own `user` field.
    expect('user' in descriptorFor(ctx, 'plugin-fixture')!).toBe(false)
    const redacted = ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === 'plugin-fixture')
    expect(redacted).toBeDefined()
    expect('user' in redacted!).toBe(false)

    // An unrelated user-file edit plus reloads never relocates the stack.
    await writeSettings(dir, 'user.json', { unrelated: { keep: 2 } })
    await provider.refreshNow()
    expect(descriptorFor(ctx, 'plugin-fixture')).toBeDefined()
    expect(descriptorFor(ctx, 'plugin-fixture-2')).toBeUndefined()
    expect('user' in descriptorFor(ctx, 'plugin-fixture')!).toBe(false)
    expect(overlayValue(ctx, 'plugin-fixture')).toEqual({ agent: 'overlay' })
    await provider.refreshNow()
    expect('user' in ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === 'plugin-fixture')!).toBe(false)
  })

  it('flag and policy layers occupy the computed key (they are trusted user scope)', async () => {
    const dir = await tempDir()
    const flagFile = await writeSettings(dir, 'flag.json', { 'plugin-flagged': { from: 'flag-file' } })
    const { ctx } = await bootCascade({
      flagSettingsPath: flagFile,
      flagSettingsInline: { 'plugin-inline': { from: 'flag-inline' } },
      policy: { remoteSettings: { 'plugin-managed': { from: 'policy' } }, systemPath: join(dir, 'none-a.json'), userPath: join(dir, 'none-b.json') },
    })
    ctx.settings.set('flagged', { agent: 'one' })
    ctx.settings.set('inline', { agent: 'two' })
    ctx.settings.set('managed', { agent: 'three' })
    expect(descriptorFor(ctx, 'plugin-flagged-2')).toBeDefined()
    expect(descriptorFor(ctx, 'plugin-inline-2')).toBeDefined()
    expect(descriptorFor(ctx, 'plugin-managed-2')).toBeDefined()
  })

  it('the overlay never enters the trusted view', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', { 'my-durable': { trusted: 'value' } })
    const { ctx, provider } = await bootCascade({ userSettingsPath: user })
    ctx.settings.set('demo', { agent: 'overlay' })
    expect(provider.trustedSection('plugin-demo')).toBeUndefined()
    expect(provider.trustedSection('my-durable')).toEqual({ trusted: 'value' })
  })

  it('user-file bytes stay unchanged across mount, attempted mutate, watcher reload, and disposal', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', { seeded: { keep: true } })
    const { ctx, provider } = await bootCascade({ userSettingsPath: user })
    const dispose = ctx.settings.set('bytes-demo', { agent: 'readonly' })
    await expect(ctx.settings.mutate('plugin-bytes-demo' as SettingsNamespace, [{ op: 'set', path: ['agent'], value: 'x' }], 0))
      .rejects.toThrow(volatileNamespaceMessage('plugin-bytes-demo'))
    await writeSettings(dir, 'user.json', { seeded: { keep: false } })
    await provider.refreshNow()
    dispose()
    expect(await readFile(user, 'utf8')).toBe('{"seeded":{"keep":false}}')
    expect(descriptorFor(ctx, 'plugin-bytes-demo')).toBeUndefined()
  })

  it('a user editUserSection write claims occupation for the overlay that follows (no refresh)', async () => {
    const { ctx, provider } = await bootCascade()
    await ctx.settings.editUserSection('plugin-milestone' as SettingsNamespace, () => ({ agent: 'via-edit' }))
    ctx.settings.set('milestone', { agent: 'overlay' })
    expect(descriptorFor(ctx, 'plugin-milestone-2')).toBeDefined()
    expect('user' in descriptorFor(ctx, 'plugin-milestone-2')!).toBe(false)
    expect(provider.trustedSection('plugin-milestone-2')).toBeUndefined()
  })

  it('editUserSection rejects a live overlay namespace with the same read-only reason', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', {})
    const { ctx } = await bootCascade({ userSettingsPath: user })
    ctx.settings.set('guarded', { agent: 'overlay' })
    await expect(ctx.settings.editUserSection('plugin-guarded' as SettingsNamespace, () => ({ agent: 'edit' })))
      .rejects.toThrow(volatileNamespaceMessage('plugin-guarded'))
    expect(await readFile(user, 'utf8')).toBe('{}')
    // Control: an unowned durable namespace accepts the same edit shape.
    await ctx.settings.editUserSection('plugin-open' as SettingsNamespace, () => ({ agent: 'edit' }))
    expect(await readFile(user, 'utf8')).toContain('plugin-open')
  })

  it('a durable write completion → owner disposal → overlay acquisition suffixes without any refresh', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', {})
    const { ctx } = await bootCascade({ userSettingsPath: user })
    const owner = await registerOnFiber(ctx, 'plugin-demo', z.object({ agent: z.union([z.string(), z.const(undefined)]) }))
    await ctx.settings.update('plugin-demo' as SettingsNamespace, { agent: 'persisted' })
    await owner.dispose()
    // No watcher refresh happened: the raw-user occupancy set carries the write result.
    ctx.settings.set('demo', { agent: 'overlay' })
    expect(overlayValue(ctx, 'plugin-demo-2')).toEqual({ agent: 'overlay' })
  })

  it('partial-success: occupancy reflects the durable edit even when reload rejects', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', {})
    const project = await writeSettings(dir, 'project.json', { fine: true })
    const { ctx } = await bootCascade({ userSettingsPath: user, projectSettingsPath: project })
    // Break the reload AFTER boot: the section write will land, then the
    // required reload fails on the poisoned project layer.
    await writeFile(project, '{ not json')
    await expect(ctx.settings.editUserSection('plugin-flaky' as SettingsNamespace, () => ({ agent: 'landed' }))).rejects.toThrow()
    ctx.settings.set('flaky', { agent: 'overlay' })
    expect(descriptorFor(ctx, 'plugin-flaky-2')).toBeDefined()
    // Control: without the occupancy mark the base key would have been taken.
    expect(descriptorFor(ctx, 'plugin-flaky')).toBeUndefined()
  })

  it('sticky suffix: the stack keeps its suffix when the colliding section disappears; fresh allocation reclaims the base', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', { 'plugin-sticky': { colliding: 'durable' } })
    const { ctx, provider } = await bootCascade({ userSettingsPath: user })
    const dispose = ctx.settings.set('sticky', { agent: 'overlay' })
    expect(descriptorFor(ctx, 'plugin-sticky-2')).toBeDefined()
    // The collision disappears: no reclaim while any owner survives.
    await writeSettings(dir, 'user.json', {})
    await provider.refreshNow()
    expect(descriptorFor(ctx, 'plugin-sticky-2')).toBeDefined()
    expect(descriptorFor(ctx, 'plugin-sticky')).toBeUndefined()
    // After full disposal, fresh acquisition starts from the sanitized base again.
    dispose()
    expect(descriptorFor(ctx, 'plugin-sticky-2')).toBeUndefined()
    ctx.settings.set('sticky', { agent: 'again' })
    expect(overlayValue(ctx, 'plugin-sticky')).toEqual({ agent: 'again' })
  })
})

describe('volatile overlay: reload survival and late collisions', () => {
  it('overlay survives a reload; watchers observe it during the intermediate publication', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', {})
    const { ctx, provider } = await bootCascade({ userSettingsPath: user })
    ctx.settings.set('sentinel', { agent: 'alive' })
    const scope = ctx.settings.register('control' as SettingsNamespace, z.object({ note: z.union([z.string(), z.const(undefined)]) }))
    const duringReload: Array<{ overlayVisible: unknown; revision: number }> = []
    scope.watch(() => {
      duringReload.push({ overlayVisible: ctx.settings.get('plugin-sentinel' as SettingsNamespace), revision: descriptorFor(ctx, 'control')!.revision })
    })
    await writeSettings(dir, 'user.json', { control: { note: 'edited' } })
    await provider.refreshNow()
    // The durable namespace re-resolved and bumped; the overlay stood through it.
    expect(duringReload.length).toBeGreaterThan(0)
    expect(duringReload.at(-1)!.overlayVisible).toEqual({ agent: 'alive' })
    expect(duringReload.at(-1)!.revision).toBe(1)
    expect(descriptorFor(ctx, 'plugin-sentinel')!.value).toEqual({ agent: 'alive' })
    expect(descriptorFor(ctx, 'plugin-sentinel')!.revision).toBe(0)
  })

  it('a watcher-introduced durable collision relocates the whole stack, warns, and preserves both unload orders', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', {})
    const { ctx, provider } = await bootCascade({ userSettingsPath: user })
    const warns = vi.spyOn(ctx.logger, 'warn')
    const first = ctx.settings.set('demo', { agent: 'first' })
    const second = ctx.settings.set('demo', { agent: 'second' })
    await writeSettings(dir, 'user.json', { 'plugin-demo': { late: 'collision' } })
    await provider.refreshNow()
    expect(overlayValue(ctx, 'plugin-demo-2')).toEqual({ agent: 'second' })
    expect(descriptorFor(ctx, 'plugin-demo-2')).toBeDefined()
    expect('user' in descriptorFor(ctx, 'plugin-demo-2')!).toBe(false)
    expect(warns.mock.calls.some(call => String(call.join(' ')).includes('plugin-demo') && String(call.join(' ')).includes('relocat'))).toBe(true)
    // First unload order: newest owner leaves → earlier value survives at the same key.
    second()
    expect(overlayValue(ctx, 'plugin-demo-2')).toEqual({ agent: 'first' })
    first()
    expect(descriptorFor(ctx, 'plugin-demo-2')).toBeUndefined()
  })

  it('collision relocation preserves the earlier owner when the first disposer fires', async () => {
    const dir = await tempDir()
    const user = await writeSettings(dir, 'user.json', {})
    const { ctx, provider } = await bootCascade({ userSettingsPath: user })
    const first = ctx.settings.set('demo', { agent: 'first' })
    const second = ctx.settings.set('demo', { agent: 'second' })
    await writeSettings(dir, 'user.json', { 'plugin-demo': { late: 'collision' } })
    await provider.refreshNow()
    expect(descriptorFor(ctx, 'plugin-demo-2')).toBeDefined()
    first()
    expect(overlayValue(ctx, 'plugin-demo-2')).toEqual({ agent: 'second' })
    second()
    expect(descriptorFor(ctx, 'plugin-demo-2')).toBeUndefined()
  })
})

describe('volatile overlay: durable-consumer isolation (A/B/C)', () => {
  const SchemaA = z.object({ marker: z.union([z.string(), z.const(undefined)]) })
  const B_BASE = { marker: 'b-durable' }

  async function abcHarness(): Promise<{
    ctx: Context
    b: () => { marker?: string } | undefined
    c: { source: () => { marker?: string } | undefined; changes: number }
    ownerA: { dispose: () => Promise<void> }
  }> {
    const { ctx } = await bootFlat()
    const ownerA = await registerOnFiber(ctx, 'plugin-demo', SchemaA)
    const b = registerNamespaceSafe<{ marker?: string }>(ctx, 'plugin-demo' as SettingsNamespace, SchemaA, { base: B_BASE })
    const changes = { count: 0 }
    let source: () => { marker?: string } | undefined = () => undefined
    installSectionSafe<{ marker?: string }>(ctx, 'plugin-demo' as SettingsNamespace, SchemaA, { marker: 'c-entry' }, {
      setSource: next => { source = next as () => { marker?: string } | undefined },
      onChange: () => { changes.count += 1 },
    })
    return {
      ctx,
      b: b as () => { marker?: string } | undefined,
      c: { source: () => source(), get changes() { return changes.count } },
      ownerA,
    }
  }

  it('consumers attaching before the overlay never adopt its value and recover in order', async () => {
    const { ctx, b, c, ownerA } = await abcHarness()
    // While A owns the namespace, both consumers read the durable value.
    expect(b()).toEqual({})
    expect(c.source()).toEqual({})
    await ownerA.dispose()
    const disposeOverlay = ctx.settings.set('demo', { marker: 'overlay' })
    // While the overlay holds the key: B reads undefined and never throws;
    // C reads its caller entry — C's fallback is asserted BEFORE B reacquires.
    // The reads also never re-register: no durable registration may appear
    // underneath the overlay (reacquisition is suppressed).
    expect(c.source()).toEqual({ marker: 'c-entry' })
    expect(b()).toBeUndefined()
    expect(b()).toBeUndefined()
    expect(ctx.settings.getDurable('plugin-demo' as SettingsNamespace)).toBeUndefined()
    expect(ctx.settings.hasVolatileRegistration('plugin-demo' as SettingsNamespace)).toBe(true)

    disposeOverlay()
    // B reacquires through a plain read and observes the distinguishable
    // durable value — not merely a non-overlay one; repeated reads serve the
    // B-owned registration without duplicate-registration churn.
    expect(b()).toEqual({ marker: 'b-durable' })
    expect(b()).toEqual({ marker: 'b-durable' })
    expect(ctx.settings.getDurable('plugin-demo' as SettingsNamespace)).toEqual({ marker: 'b-durable' })
    // C's subsequent durable read resolves through the durable-only lookup.
    expect(c.source()).toEqual({ marker: 'b-durable' })

    // Callback-driven recovery: C's onChange fires on the next durable update.
    const before = c.changes
    await ctx.settings.update('plugin-demo' as SettingsNamespace, { marker: 'c-next' })
    expect(c.changes).toBeGreaterThan(before)
    expect(c.source()).toEqual({ marker: 'c-next' })
    expect(ctx.settings.get('plugin-demo' as SettingsNamespace)).toEqual({ marker: 'c-next' })
  })

  it('late arrival: registerNamespaceSafe warn-skips and later recovers through a plain read', async () => {
    const { ctx } = await bootFlat()
    const disposeOverlay = ctx.settings.set('demo', { marker: 'overlay' })
    const warns = vi.spyOn(ctx.logger, 'warn')
    const b = registerNamespaceSafe<{ marker?: string }>(ctx, 'plugin-demo' as SettingsNamespace, SchemaA, { base: B_BASE })
    expect(warns.mock.calls.some(call => String(call.join(' ')).includes('volatile plugin overlay'))).toBe(true)
    expect(b()).toBeUndefined()
    expect(b()).toBeUndefined()
    disposeOverlay()
    expect(b()).toEqual({ marker: 'b-durable' })
  })

  it('late arrival: installSectionSafe warn-skips to the caller entry and stays there', async () => {
    const { ctx } = await bootFlat()
    const disposeOverlay = ctx.settings.set('demo', { marker: 'overlay' })
    const warns = vi.spyOn(ctx.logger, 'warn')
    let source: () => { marker?: string } | undefined = () => undefined
    installSectionSafe<{ marker?: string }>(ctx, 'plugin-demo' as SettingsNamespace, SchemaA, { marker: 'c-entry' }, {
      setSource: next => { source = next as () => { marker?: string } | undefined },
      onChange: () => undefined,
    })
    expect(warns.mock.calls.some(call => String(call.join(' ')).includes('skipping durable attach'))).toBe(true)
    expect(source()).toEqual({ marker: 'c-entry' })
    disposeOverlay()
    expect(source()).toEqual({ marker: 'c-entry' })
  })

  it('a durable owner never adopts the overlay value that arrives later', async () => {
    const { ctx } = await bootFlat()
    let source: () => { marker?: string } | undefined = () => undefined
    installSectionSafe<{ marker?: string }>(ctx, 'plugin-demo' as SettingsNamespace, SchemaA, { marker: 'c-entry' }, {
      setSource: next => { source = next as () => { marker?: string } | undefined },
      onChange: () => undefined,
    })
    // The fresh attach registered; the overlay arriving later must suffix
    // away and can never become this consumer's source.
    const disposeOverlay = ctx.settings.set('demo', { marker: 'overlay' })
    expect(descriptorFor(ctx, 'plugin-demo-2')!.value).toEqual({ marker: 'overlay' })
    expect(source()).not.toEqual({ marker: 'overlay' })
    expect(source()).toEqual({ marker: 'c-entry' })
    disposeOverlay()
    expect(source()).toEqual({ marker: 'c-entry' })
  })
})
