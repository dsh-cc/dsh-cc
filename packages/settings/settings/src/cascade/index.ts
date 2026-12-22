/**
 * Claude Code-style five-level settings cascade Provider for `ctx.settings`.
 * Five sources merge low-to-high — user settings, project settings, local
 * settings, flag settings, policy settings — under a plugin-default base.
 * The merged raw document feeds the user-settings seam, whose namespace
 * resolution layers schema defaults, the registrant `base`, and this user
 * layer in turn. A top-level `env` section is split out and applied in two
 * stages, holding dangerous variables until trust. Writes are write-through
 * to the user layer, keeping higher-layer contributions read-side only.
 *
 * NAMESPACE DISPOSITION MATRIX (migration plan 2026-09-29 Q3 addendum,
 * closed at Slice 1b):
 * - `llm-pi-ai`, `agent-default-model` → BRIDGE WITH DATA MIGRATION: the
 *   TUI reads/writes them via this cascade's user layer; tui/provider-bridge
 *   mirrors writes into the rc.2 plugin entry configs (configEditor).
 * - `agent-loop` → REMOVED upstream (rc.2 deleted AGENT_LOOP_SETTINGS_*).
 * - `permission-presets`, `llm-deepseek`, `bash-local`/`pwsh-local`,
 *   tool-subagent model-selection, `web-search-deepseek` → REMOVED / NO
 *   BRIDGE: zero dsh-cc namespace reads/writes; the no-op configure()
 *   facade covers their boot.
 *
 * @module @dsh-cc/settings/cascade
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SettingsProvider, type SettingsNamespace } from '../index.ts'
import { mergeSettingsSection } from './merge.ts'
import { reassembleTrustedAutoMode, reassembleTrustedKey, reassembleTrustedMcpToolClasses, TRUSTED_SOURCE_KEYS } from './trusted-scope.ts'
import { isPlainObject, MAX_PERSIST_ATTEMPTS } from './shared-guards.ts'
import { type EnvSettings } from './env.ts'
import { coerceEnvSection, parseSettingsDocument, prepareCascadeDocument, readOptionalSource, resolveFlagLayer, resolvePolicyLayer } from './document.ts'
import { applyOpsToSection, diffSections, readUserText, writeJsonAtomic } from './persist.ts'
import { resolveWatchPaths, resolveWatchTuning, startWatchers, type WatchTuning } from './watcher.ts'
import { applyCcKeyAliases } from './cc-key-aliases.ts'
import { editCascadeUserSection, type UserSectionEdit } from './edit-user-section.ts'

export { applyCcKeyAliases, CC_KEY_ALIASES } from './cc-key-aliases.ts'
export { runUserSectionEdit, type UserSectionEdit } from './edit-user-section.ts'

export { resolveLocalSettingsDir, type LocalRootDeps, type LocalRootExec, type LocalRootExecResult } from './local-root.ts'
export { reassembleTrustedKey, TRUSTED_SOURCE_KEYS } from './trusted-scope.ts'
export { resolveSpec } from './spec.ts'
export type { CascadePolicyConfig, Config, EntryRouteConfig, ResolvedSpec } from './spec.ts'
export { mergeValue, mergeSettingsSection, unionDenyPrecedence } from './merge.ts'
export { AutoModeSchema, AutoModeClassifierSchema, type AutoMode, type AutoModeClassifier } from './auto-mode.ts'
export { PermissionsSchema, PERMISSION_MODES, type Permissions, type PermissionMode } from './permissions.ts'
export { WorktreeSchema, WORKTREE_DEFAULTS, worktreeSettings, type Worktree, type WorktreeBaseRef } from './worktree.ts'
export { applyEnv, applyTrustedEnv, coerceEnv, DANGEROUS_ENV_VARS, type EnvSettings } from './env.ts'

/** All settings sources in merge order, low to high priority. */
export const SETTING_SOURCES = [
  'userSettings',
  'projectSettings',
  'localSettings',
  'flagSettings',
  'policySettings',
] as const

/** One source in the settings cascade. */
export type SettingsSource = (typeof SETTING_SOURCES)[number]


/**
 * Consumer-facing trusted-view seam: a provider that can reassemble one
 * top-level settings key from its TRUSTED layers only — user settings, the
 * explicit --settings flag layer, and managed/policy — skipping the project
 * and local (repo-carried) layers. Consumers duck-type the API
 * (`settings?.trustedSection?.(key)`) and MUST fail closed when the provider
 * lacks it — never fall back to the provenance-lossy merged read.
 * @see SettingsCascadeProvider.trustedSection
 */
export type { TrustedSectionReader } from './trusted-section.ts'
import { parseSettingsNamespace, type SettingsNamespaceInput } from '../namespace.ts'
import type { SettingsDescribeOptions, SettingsDescriptor, SettingsPathOp } from '../contract.ts'
import { resolveSpec, type Config, type ResolvedSpec } from './spec.ts'
import { reassembleTrustedView, type TrustedSectionReader } from './trusted-section.ts'
import { EntryRoutes } from './entry-routes.ts'

/**
 * Claude Code-style five-level settings cascade Provider. Reads the user,
 * project, local, flag, and policy sources in low-to-high priority, deep-merges
 * them (permission arrays union with `deny` precedence), resolves policy by
 * first-source-wins, splits out the top-level `env` section, and publishes the
 * merged per-namespace document into `ctx.settings`. Writes are write-through
 * to the user layer, keeping project/local/flag/policy contributions
 * read-side only.
 *
 * Entry-routed namespaces (`Config.entryRoutes`, design
 * docs/plans/2026-12-22-web-model-config-entry-routing.md) bypass every one of
 * those faces: `get` / `describe` / `update` / `replace` / `mutate` resolve
 * against the routed loader entry's config through `configEditor`, and the
 * user-layer document, watcher, and shadow are never touched.
 */
export class SettingsCascadeProvider extends SettingsProvider implements TrustedSectionReader {
  static Config: z<Config> = z.object({
    projectDir: z.string(),
    dshHome: z.string(),
    userSettingsPath: z.string(),
    projectSettingsPath: z.string(),
    localSettingsPath: z.string(),
    flagSettingsPath: z.string(),
    flagSettingsInline: z.any(),
    policy: z.object({
      remoteSettings: z.any(),
      systemPath: z.string(),
      userPath: z.string(),
    }),
    watch: z.object({
      stabilityThresholdMs: z.number(),
      pollIntervalMs: z.number(),
    }),
    entryRoutes: z.array(z.object({
      ns: z.string(),
      entryId: z.string(),
    })),
  })

  private readonly spec: ResolvedSpec
  /** Entry-backed namespace routing (empty table ⇒ no interception; lazy equivalence). */
  private readonly entryRoutes: EntryRoutes
  /** Resolved watcher write-settle tuning (defaults mirror the file provider). */
  private readonly watch: WatchTuning
  /** The top-level `env` section split out of the merged document, string-valued. */
  private env: EnvSettings = {}
  /**
   * The trusted layers (user, flag, policy) exactly as last loaded, in merge
   * order. Retained for {@link trustedSection}: the published merged document
   * is provenance-lossy, so a trusted-only view can only be reassembled from
   * the raw layers while they are still distinguishable. Moves only when the
   * published document moves — set at the end of a successful `load()`.
   */
  private trustedLayerDocs: readonly Record<string, unknown>[] = []
  /**
   * Raw-user occupancy set: the namespace keys the USER settings file carries,
   * as of the last successful `load()` plus every durable write result since.
   * Volatile overlay allocation consults this fresh view — never the merged
   * document and never the raw user layer cache, which stays stale between a
   * successful user write and the next load.
   */
  private rawUserOccupancy: Set<string> = new Set()
  /**
   * Mirror of exactly what we last published to the seam via `load()`, and what
   * persist has durably stored. Invariant: shadow moves only when the seam's
   * document moves — it is updated at the end of a successful `load()` and,
   * in `persist()`, only AFTER the atomic rename resolves. Never update it in
   * a `finally` or ahead of a throw. If a file watcher is ever added, any
   * `publish(doc)` path must also update this shadow.
   */
  private shadow: Record<string, unknown> = {}
  /**
   * Single exclusive operation chain: watcher-triggered reloads and persists
   * run one at a time in queue order (settled tail), so a persist can never
   * race a reload's read-modify-publish, and a reload can never read a
   * half-committed atomic rename.
   */
  private operations: Promise<void> = Promise.resolve()
  /** Set at dispose: refuse new watcher events and let in-flight work no-op. */
  private closed = false

  /** Opaque read of {@link closed}: control flow cannot narrow it across awaits. */
  private isClosed(): boolean {
    return this.closed
  }

  constructor(ctx: Context, config: Config) {
    super(ctx)
    // Programmatic construction may bypass Schemastery normalization; resolve
    // the same defaults in one explicit step either way.
    this.spec = resolveSpec(config)
    this.watch = resolveWatchTuning(config.watch)
    this.entryRoutes = new EntryRoutes({
      ctx: this.ctx,
      commitDeps: () => this.commitDeps(),
      isClosed: () => this.isClosed(),
    }, this.spec.entryRoutes)
  }

  /** D1 hook: a namespace in the route table is entry-routed, not durable. */
  protected override isEntryRouted(ns: SettingsNamespace): boolean {
    return this.entryRoutes.has(ns)
  }

  /** The routed namespace for `ns`, or `undefined` when the durable path applies. */
  private routed(ns: string): SettingsNamespace | undefined {
    const parsed = parseSettingsNamespace(ns)
    return this.entryRoutes.has(parsed) ? parsed : undefined
  }

  /** A routed namespace serves the entry's composed config projection (D2). */
  override get<const Namespace extends string>(ns: Namespace & SettingsNamespaceInput<Namespace>): unknown {
    const parsed = this.routed(ns)
    return parsed === undefined ? super.get<Namespace>(ns) : this.entryRoutes.get(parsed)
  }

  /** Routed namespaces append their fresh full wire views to the durable descriptors. */
  override describe(options?: SettingsDescribeOptions): SettingsDescriptor[] {
    if (this.entryRoutes.size === 0) return super.describe(options)
    return [...super.describe(options), ...this.entryRoutes.describe(options)]
  }

  /** Routed writes edit the entry's override record in one synchronized transaction. */
  override update<const Namespace extends string>(ns: Namespace & SettingsNamespaceInput<Namespace>, patch: object, expectedRevision?: number): Promise<void> {
    const parsed = this.routed(ns)
    return parsed === undefined ? super.update<Namespace>(ns, patch, expectedRevision) : this.entryRoutes.update(parsed, patch, expectedRevision)
  }

  /** Routed replaces rewrite the entry's override record wholesale. */
  override replace<const Namespace extends string>(ns: Namespace & SettingsNamespaceInput<Namespace>, section: object, expectedRevision?: number): Promise<void> {
    const parsed = this.routed(ns)
    return parsed === undefined ? super.replace<Namespace>(ns, section, expectedRevision) : this.entryRoutes.replace(parsed, section, expectedRevision)
  }

  /** Routed mutates reduce their path ops against the entry's override record. */
  override mutate<const Namespace extends string>(ns: Namespace & SettingsNamespaceInput<Namespace>, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void> {
    const parsed = this.routed(ns)
    return parsed === undefined ? super.mutate<Namespace>(ns, ops, expectedRevision) : this.entryRoutes.mutate(parsed, ops, expectedRevision)
  }

  /** The cascade is now writable; writes edit the user layer. */
  get writable(): boolean {
    return true
  }

  /** Absolute path of the user-editable document (the cascade's user source). */
  override get documentPath(): string {
    const path = this.spec.sources.userSettings
    if (path === undefined) {
      throw new Error('settings-cascade: userSettings source is not configured; no user layer to edit')
    }
    return path
  }

  /**
   * Materialize the user-editable document for a native editor (see
   * {@link prepareCascadeDocument}; only the cascade's user source is ever seeded).
   * @returns the absolute local document path after materialization.
   */
  override prepareDocument(): Promise<string> {
    return prepareCascadeDocument(this.documentPath)
  }

  /**
   * Durably persist one namespace's merged user section by editing the user
   * layer: the merged section is diffed against the shadow of what we last
   * published, and the delta is applied onto the user settings file's own
   * section, rewritten atomically. The shadow advances only after the atomic
   * rename resolves, so an interrupted persist never desyncs it.
   * @param ns - the namespace being written.
   * @param section - the complete merged user section to store.
   */
  protected async persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    // Freeze the diff base NOW, at capture time: a queued reload may reset the
    // live shadow before the queued persistSection executes, and diffing the
    // reset shadow would re-emit keys the document already had. Serialize with
    // watcher-triggered reloads on the one operation chain.
    const current = this.shadow[ns]
    const base: Record<string, unknown> = structuredClone(isPlainObject(current) ? current : {})
    // Serialize with watcher-triggered reloads on the one operation chain, and
    // retry optimistically when an external edit lands between the read and
    // the atomic rename.
    return this.enqueue(() => this.persistSection(ns, base, section))
  }

  /** Resolves when every queued reload/persist has settled (never rejects). */
  settled(): Promise<void> {
    return this.operations
  }

  /** Queue one exclusive document operation behind every earlier one. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.operations.then(operation)
    this.operations = task.then(() => undefined, () => undefined)
    return task
  }

  /** Queue a reload; a failed reload keeps the last-good document and stays only a warning. */  private queueRefresh(): void {
    void this.enqueue(async () => {
      if (this.isClosed()) return
      try {
        this.publish(await this.load())
      } catch (error) {
        // A malformed or unreadable source must never take a live session
        // down: keep the last good document published and keep watching.
        this.ctx.logger.warn('settings-cascade: reload failed; keeping the last good document')
        this.ctx.logger.warn(error)
      }
    }).catch((error: unknown) => {
      // Only an invariant violation escaping the commit path can reject a
      // reload past the warn-and-keep guard; keep the queue alive so one
      // poisoned commit cannot silently end hot reloading forever.
      this.ctx.logger.warn('settings-cascade: reload commit failed')
      this.ctx.logger.warn(error)
    })
  }

  /**
   * Persist one namespace with optimistic concurrency: re-read the user-file
   * bytes immediately before the atomic rename; on concurrent change restart
   * from a fresh read (bounded, then loud). The diff base is the caller-frozen
   * shadow snapshot at capture time; the shadow moves only after the write
   * has durably succeeded.
   */
  private async persistSection(
    ns: SettingsNamespace,
    base: Record<string, unknown>,
    section: Record<string, unknown>,
  ): Promise<void> {
    const path = this.documentPath
    let lastError: unknown
    for (let attempt = 0; attempt < MAX_PERSIST_ATTEMPTS; attempt++) {
      const ops = diffSections(base, section)
      if (ops.length === 0) {
        this.shadow[ns] = structuredClone(section)
        return
      }
      const before = await readUserText(path)
      const root = before === undefined || before.trim().length === 0 ? {} : parseSettingsDocument(path, before)
      const next = applyOpsToSection(root[ns], ops)
      const updated = { ...root, [ns]: next }
      if ((await readUserText(path)) !== before) {
        lastError = new Error(`settings-cascade: user settings file at ${path} changed concurrently during persist`)
        continue
      }
      await writeJsonAtomic(path, updated)
      this.shadow[ns] = structuredClone(section)
      // The durable write result MUST feed overlay occupancy before the write
      // reservation releases: an owner disposed right after this point must
      // leave the key claimed for the overlay allocation that follows.
      this.rawUserOccupancy.add(ns)
      return
    }
    throw lastError ?? new Error(`settings-cascade: persist at ${path} exhausted ${MAX_PERSIST_ATTEMPTS} optimistic-retry attempts`)
  }

  /**
   * Edit the RAW user file's own section for a namespace (never the merged
   * section, so higher-layer entries are not smeared in), atomically with
   * optimistic re-read retry (re-applying `edit` to the fresh root — edits
   * may be non-idempotent), then republish via `load()` so the merged view
   * and shadow stay consistent. `undefined` edit = no-op. Throws without a
   * userSettings source.
   */
  editUserSection(ns: SettingsNamespace, edit: UserSectionEdit): Promise<void> {
    return editCascadeUserSection({
      enqueue: operation => this.enqueue(operation),
      hasVolatileRegistration: key => this.hasVolatileRegistration(key),
      reserveDurableWrite: key => this.reserveDurableWrite(key),
      run: () => ({
        path: this.documentPath,
        parse: (path, text) => parseSettingsDocument(path, text),
        isClosed: () => this.isClosed(),
        reload: async () => { this.publish(await this.load()) },
        // Partial-success accounting: the file already holds the section by
        // this point, so occupancy reflects the write even when reload()
        // below rejects and the edit promise fails outward.
        onWritten: editedNs => { this.rawUserOccupancy.add(editedNs) },
      }),
    }, ns, edit)
  }

  /**
   * The single scope-aware durable occupancy predicate for volatile overlay
   * allocation and relocation: user-file + flag + policy layers plus the
   * raw-user occupancy set — never the merged document's project/local layers.
   */
  protected override volatileOccupied(key: SettingsNamespace): boolean {
    if (this.rawUserOccupancy.has(key)) return true
    return this.trustedLayerDocs.some(layer => Object.hasOwn(layer, key))
  }

  /** At publish the trusted layers and occupancy set were just refreshed by the producing load(), so the regular predicate is the fresh one. */
  protected override volatileLateCollision(_doc: Record<string, unknown>, key: SettingsNamespace): boolean {
    return this.volatileOccupied(key)
  }

  /** Every concrete settings FILE path worth watching (see {@link resolveWatchPaths}). */
  private watchPaths(): Promise<{ files: string[] }> {
    return resolveWatchPaths([
      this.spec.sources.userSettings,
      this.spec.sources.projectSettings,
      this.spec.sources.localSettings,
      this.spec.sources.flagSettings,
      this.spec.policy.systemPath,
      this.spec.policy.userPath,
    ])
  }

  override async* [Service.init](): AsyncGenerator<() => Promise<void> | void, void, void> {
    // The base init loads and publishes the merged document; a parse failure
    // there is a boot failure and stays loud.
    yield* super[Service.init]()
    // D1: a profile reload may have changed (or removed) a routed entry —
    // re-describe those namespaces so changed/removed notifications fire.
    if (this.entryRoutes.size > 0) {
      this.ctx.on('app-boot/config-reload', () => { this.entryRoutes.scheduleRefresh() })
    }
    const refresh = () => {
      if (this.isClosed()) return
      this.queueRefresh()
    }
    const closeWatchers = startWatchers({
      paths: await this.watchPaths(),
      tuning: this.watch,
      refresh,
      onError: (error) => {
        this.ctx.logger.warn('settings-cascade: watcher error')
        this.ctx.logger.warn(error)
      },
    })
    yield async () => {
      this.closed = true
      await closeWatchers()
      await this.operations
    }
  }

  /**
   * Read the merged top-level `env` section. Values are already coerced to
   * strings. Pass the result to {@link applyEnv} / {@link applyTrustedEnv} for
   * the untrusted and trusted application stages.
   * @returns the detached `env` section (empty object when none is configured).
   */
  getEnv(): EnvSettings {
    return structuredClone(this.env)
  }

  /**
   * Read one top-level settings `key` from the TRUSTED layers only — user
   * settings, the flag layer (file + inline), and managed/policy — skipping
   * the project and local (repo-carried) layers. Same rule as
   * {@link reassembleTrustedKey}; `key` is deliberately NOT added to
   * {@link TRUSTED_SOURCE_KEYS} (per-consumer view, not a global opt-in).
   * Total by contract; see {@link reassembleTrustedView}.
   * @param key - the top-level settings key to reassemble.
   * @returns the trusted-only value of `key`, or `undefined`.
   */
  trustedSection(key: string): Record<string, unknown> | undefined {
    return reassembleTrustedView(this.trustedLayerDocs, key)
  }

  /**
   * Merge all five sources low-to-high and publish the per-namespace document,
   * splitting the top-level `env` section into {@link getEnv}. A present-but-
   * invalid source file fails load loud; absent sources contribute nothing.
   * @returns the merged document minus its top-level `env` key.
   */
  protected async load(): Promise<Record<string, unknown>> {
    // The five source resolutions are independent; read them concurrently.
    // With MULTIPLE invalid sources, serial loading surfaced the lowest layer
    // deterministically while Promise.all surfaces whichever rejects first in
    // time — both fail loud. Single-invalid behavior is unchanged.
    const [user, project, local, flag, policy] = await Promise.all([
      readOptionalSource(this.spec.sources.userSettings),
      readOptionalSource(this.spec.sources.projectSettings),
      readOptionalSource(this.spec.sources.localSettings, true),
      resolveFlagLayer(this.spec),
      resolvePolicyLayer(this.spec),
    ])

    const merged = [user, project, local, flag, policy]
      .reduce<Record<string, unknown>>(
        (acc, layer) => (Object.keys(layer).length === 0
          ? acc
          : mergeSettingsSection(acc, layer)),
        {},
      )

    // D12 trusted scope: reassemble the trusted-only keys from trusted layers
    // (user/flag/policy) only — see ./trusted-scope.ts.
    const trustedLayers = [user, flag, policy]
    reassembleTrustedAutoMode(merged, trustedLayers)
    // MCP tool classes + annotation trust (permission-rules design D5) follow
    // the SAME trusted-only rule: repo layers can never classify MCP tools.
    reassembleTrustedMcpToolClasses(merged, trustedLayers)
    for (const key of TRUSTED_SOURCE_KEYS) reassembleTrustedKey(merged, trustedLayers, key)

    // CC camelCase top-level keys alias onto kebab namespaces before the env
    // split / publish, so the shadow mirrors exactly what the seam resolves.
    const { env, ...document } = applyCcKeyAliases(merged)
    this.env = coerceEnvSection(env)
    this.shadow = structuredClone(document)
    // Retain the raw trusted layers for {@link trustedSection} — after the
    // alias application, so the trusted view moves only with the document.
    this.trustedLayerDocs = trustedLayers
    // Refresh raw-user occupancy with the load: post-write markings fold back
    // into the layer picture, and sections the user removed leave the set.
    this.rawUserOccupancy = new Set(Object.keys(user))
    return document
  }
}

export default SettingsCascadeProvider

