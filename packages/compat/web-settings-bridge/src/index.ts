/**
 * Mirror a settings key from `~/.dsh/settings.json` into the loader entry whose
 * config reads it, so a value a user writes through the settings service — or by
 * editing the file alone — reaches the runtime's volatile after a normal install.
 *
 * Two mirrors run, both described by data ({@link MirrorSpec}):
 * - `web.searchProvider` → the `web` entry's `searchProvider` config, so a
 *   registered search provider can be selected;
 * - `agent-preset-registry.selectedDefault` → the `agent-preset-registry` entry's
 *   `selectedDefault` config, so the browser's default-preset switch lands.
 *
 * The plugin also registers both settings namespaces on the cascade
 * (`AgentPresetSettingsSchema` for the preset registry, {@link WebSettingsSchema}
 * for web) and the web client's welcome-notice acknowledgement namespace
 * (`ui-settings-general`), so the browser can read and persist them instead of
 * reporting that the write failed.
 *
 * Why a bridge exists at all: every cc lane swaps the harness settings service
 * for the cascade, so the harness path from a settings key to the web runtime's
 * volatile is absent. The cascade also publishes only the five-layer MERGE, and
 * neither its document events nor `scope.watch` observe an edit masked by a
 * higher-precedence source — so this bridge reads the raw user file, watches the
 * home directory (the cascade persists by temp+rename, and a fresh install has
 * no file to watch), and writes through `configEditor`.
 *
 * Three invariants shape the implementation:
 * - the shared home patch is never written; a home-patch config override on the
 *   mirrored row makes the editor target that file, so ownership is detected
 *   before editing and re-checked inside the change callback;
 * - nothing loops: a value that already matches makes no write, every trigger is
 *   external, and the two mirrors read one file and write disjoint entries;
 * - nothing here can crash the session: the reconcile chain never rejects, and a
 *   file that cannot be understood leaves the previous selection alone.
 * @module @dsh-cc/web-settings-bridge
 */

import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import { registerNamespaceSafe } from '@dsh-cc/settings/ns'
import { parseSettingsNamespace } from '@dsh-cc/settings'
import { registerNamespaceGuarded, WelcomeNoticeSchema, WELCOME_NOTICE_NAMESPACE } from './welcome-namespace.ts'
import { homePatchPath, homeOwnsWebConfig, homeOwnsWebConfigSync, WEB_ENTRY_ID } from './ownership.ts'

import { readSource, SEARCH_PROVIDER_KEY, WEB_SETTINGS_NAMESPACE } from './source.ts'
import { BACKOFF_INITIAL_MS, SETTINGS_FILENAME, SettingsWatcher } from './watcher.ts'

export { homeOwnsWebConfig, homeOwnsWebConfigSync, homePatchPath, PROFILE_PATCH_FILENAME, WEB_ENTRY_ID } from './ownership.ts'
export {
  classify,
  ENOENT_CONFIRMATION_DELAYS,
  readSource,
  SEARCH_PROVIDER_KEY,
  WEB_SETTINGS_NAMESPACE,
  WEB_SOURCE,
} from './source.ts'
export type { SourceRead, SourceSelector } from './source.ts'
export { registerNamespaceGuarded, WelcomeNoticeSchema, WELCOME_NOTICE_NAMESPACE } from './welcome-namespace.ts'
export { BACKOFF_CAP_MS, BACKOFF_INITIAL_MS, SETTINGS_FILENAME, SettingsWatcher } from './watcher.ts'
export type { MirrorSink } from './watcher.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-settings-bridge'

/** The settings service this plugin reads the live document from. */
export const inject = ['settings']

/** Quiet period after a filesystem or settings event, in milliseconds. */
export const DEBOUNCE_MS = 200

/** Consecutive identical write rejections tolerated before the bridge stops trying. */
export const REJECTION_BUDGET = 3

/** Settings namespace the browser's default-preset switch writes. */
export const AGENT_PRESET_SETTINGS_NAMESPACE = 'agent-preset-registry'

/** The one key inside that namespace that selects the default agent preset. */
export const SELECTED_DEFAULT_KEY = 'selectedDefault'

/** One settings key mirrored into one loader entry, described entirely by data. */
export interface MirrorSpec {
  /** Settings namespace in the user file, e.g. `web`. */
  readonly ns: string
  /** Key inside that namespace's section, e.g. `searchProvider`. */
  readonly sourceKey: string
  /** Loader id of the entry whose config receives the value. */
  readonly entryId: string
  /** Key inside the entry's config the value is written to. */
  readonly configKey: string
}

/** The shipped mirror: `web.searchProvider` → the `web` entry's `searchProvider`. */
export const WEB_MIRROR: MirrorSpec = {
  ns: WEB_SETTINGS_NAMESPACE,
  sourceKey: SEARCH_PROVIDER_KEY,
  entryId: WEB_ENTRY_ID,
  configKey: SEARCH_PROVIDER_KEY,
}

/** The agent-preset mirror: `agent-preset-registry.selectedDefault` → the registry entry. */
export const AGENT_PRESET_MIRROR: MirrorSpec = {
  ns: AGENT_PRESET_SETTINGS_NAMESPACE,
  sourceKey: SELECTED_DEFAULT_KEY,
  entryId: AGENT_PRESET_SETTINGS_NAMESPACE,
  configKey: SELECTED_DEFAULT_KEY,
}

/**
 * Thrown by the in-callback ownership guard. The bridge identifies this case by
 * its `homeOwned` latch rather than by the exception, because the editor's file
 * locks await their own cleanup in a `finally` and a failing unlink replaces
 * whatever the callback threw.
 */
export class HomeOwnedError extends Error {
  constructor(message = 'the home patch owns the entry config') {
    super(message)
    this.name = 'HomeOwnedError'
  }
}

/** Duck-typed configEditor face: the bridge only reads entries and writes one config. */
export interface ConfigEditorFace {
  entries?: () => unknown[]
  edit?: (
    entry: unknown,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ) => Promise<void>
}

/** Duck-typed appReady face: the launcher provides it before the tree mounts. */
export interface AppReadyFace {
  onReady?: (listener: () => void) => unknown
}

/** Whatever the bridge needs from a context; kept structural so tests can pass a stub. */
export interface BridgeContext {
  get(key: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  effect?(register: () => () => void, label?: string): unknown
}

/** One live loader entry, as far as this bridge reads it. */
interface LiveEntry {
  options?: { id?: unknown; name?: unknown; config?: Record<string, unknown> }
}

/** Collaborators and paths, injectable so tests need no real filesystem or editor. */
export interface BridgeOptions {
  /** Absolute path of the user settings file. */
  settingsPath?: string
  /** Absolute path of the home patch the editor would write. */
  homePatch?: string
  /** Read the settings file. */
  readSource?: (path: string) => ReturnType<typeof readSource>
  /** Preflight ownership check. */
  ownsWebConfig?: (path: string, liveName: string | undefined) => Promise<boolean>
  /** In-callback ownership check. */
  ownsWebConfigSync?: (path: string, liveName: string | undefined) => boolean
  /** The settings key → entry config mapping this instance mirrors; defaults to {@link WEB_MIRROR}. */
  mirror?: MirrorSpec
}

/**
 * Mirror one settings key into one loader entry.
 *
 * Trigger wiring is external to this class: it exposes {@link enqueue} and
 * {@link schedule}, and the plugin mounts the shared filesystem watch (see
 * `watcher.ts`), the settings poke, and the startup pass. No watch is owned here,
 * so one instance's teardown cannot kill another's triggers.
 */
export class WebSettingsBridge {
  private inert = false
  private homeOwned = false
  private chain: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private rejectionKey: string | undefined
  private rejectionCount = 0
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private readonly logged = new Set<string>()
  private readonly mirror: MirrorSpec
  private readonly settingsPath: string
  private readonly homePatch: string
  private readonly readSourceImpl: (path: string) => ReturnType<typeof readSource>
  private readonly ownsImpl: (path: string, liveName: string | undefined) => Promise<boolean>
  private readonly ownsSyncImpl: (path: string, liveName: string | undefined) => boolean
  private ready: Promise<void>
  private settleReady: () => void = () => {}

  /**
   * @param ctx - plugin context; `configEditor` and `appReady` are read lazily so
   *   a mount-order race degrades instead of throwing.
   * @param options - path, mirror, and collaborator overrides for tests.
   */
  constructor(private readonly ctx: BridgeContext, options: BridgeOptions = {}) {
    const home = resolveDshHome()
    this.mirror = options.mirror ?? WEB_MIRROR
    const { ns, sourceKey, entryId } = this.mirror
    this.settingsPath = options.settingsPath ?? join(home, SETTINGS_FILENAME)
    const profileHome = (ctx.get('profileContext') as { home?: unknown } | undefined)?.home
    this.homePatch = options.homePatch ?? homePatchPath(profileHome)
    this.readSourceImpl = options.readSource ?? (path => readSource(path, undefined, undefined, { ns, sourceKey }))
    this.ownsImpl = options.ownsWebConfig
      ?? ((path, liveName) => homeOwnsWebConfig(path, liveName, undefined, entryId))
    this.ownsSyncImpl = options.ownsWebConfigSync
      ?? ((path, liveName) => homeOwnsWebConfigSync(path, liveName, entryId))
    this.ready = new Promise<void>((resolve) => { this.settleReady = resolve })
    // `appReady` is provided before the tree mounts; a subscriber after commit fires
    // synchronously. Without the service (an embedder) this promise never settles and every
    // trigger queues forever: no edits, no crash, documented as inert.
    const appReady = ctx.get('appReady') as AppReadyFace | undefined
    appReady?.onReady?.(() => { this.settleReady() })
  }

  /** True once the bridge has stopped editing for this session. */
  get isInert(): boolean {
    return this.inert
  }

  /** True when the in-callback guard observed home ownership. */
  get isHomeOwned(): boolean {
    return this.homeOwned
  }

  /**
   * Serialize one reconcile behind the current chain. The chain never rejects, so
   * a caller cannot observe an error from a trigger.
   * @param reason - a short trigger label, for the start of a diagnostic.
   * @returns a promise resolved when this pass finished.
   */
  enqueue(reason: string): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.chain = this.chain.then(() => this.reconcile(reason))
    return this.chain
  }

  /**
   * Debounce a trigger: a burst of filesystem or settings events becomes one pass.
   * @param reason - the trigger label carried into the reconcile.
   */
  schedule(reason: string): void {
    if (this.closed) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.enqueue(reason)
    }, DEBOUNCE_MS)
    // A pending debounce must not hold the process open.
    this.timer.unref?.()
  }

  /** Stop accepting triggers and clear the pending debounce and retry timers. */
  close(): void {
    this.closed = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }

  /**
   * One reconcile pass: read the raw file, refuse to touch what the home patch
   * owns, and write only when the live value differs.
   * @param reason - the trigger label.
   */
  private async reconcile(reason: string): Promise<void> {
    const { entryId, configKey } = this.mirror
    let desired: string | undefined
    let current: unknown
    try {
      await this.ready
      if (this.inert || this.closed) return
      const read = await this.readSourceImpl(this.settingsPath)
      if (read.kind === 'no-change') {
        this.logOnce(`source:${read.reason}`, () => { this.warn(`${reason}: ${read.reason}; keeping the current selection`) })
        return
      }
      desired = read.value
      const editor = this.ctx.get('configEditor') as ConfigEditorFace | undefined
      if (editor === undefined || typeof editor.edit !== 'function') {
        this.logOnce('no-editor', () => { this.debug(`${reason}: no configEditor service; nothing to mirror into`) })
        return
      }
      const entries = typeof editor.entries === 'function' ? editor.entries() : []
      const entry = entries.find(candidate => (candidate as LiveEntry | undefined)?.options?.id === entryId)
      if (entry === undefined) {
        this.logOnce('no-entry', () => { this.debug(`${reason}: no live ${entryId} entry; nothing to mirror into`) })
        return
      }
      const liveName = (entry as LiveEntry).options?.name
      const liveEntryName = typeof liveName === 'string' ? liveName : undefined
      if (await this.ownsImpl(this.homePatch, liveEntryName)) {
        this.goInert(`${reason}: ${this.homePatch} overrides the ${entryId} config; leaving the home patch alone`)
        return
      }
      // The live composed entry config is the effective value. The editor's `configuration()`
      // view cannot serve here: it reports `override?.config ?? {}`, which erases the
      // difference between no override and an explicitly empty one, and invites a per-key
      // fallback that would reopen the reload loop.
      current = ((entry as LiveEntry).options?.config ?? {})[configKey]
      if (isDeepStrictEqual(current, desired)) {
        this.rejectionKey = undefined
        this.rejectionCount = 0
        return
      }
      await editor.edit(entry, (config) => {
        // Runs after the editor took its locks and reloaded the layers: re-check here so a
        // home override that appeared meanwhile aborts the write instead of being overwritten.
        if (this.ownsSyncImpl(this.homePatch, liveEntryName)) {
          this.homeOwned = true
          throw new HomeOwnedError()
        }
        if (desired === undefined) {
          const { [configKey]: _unset, ...rest } = config
          return rest
        }
        return { ...config, [configKey]: desired }
      })
      this.rejectionKey = undefined
      this.rejectionCount = 0
    } catch (error) {
      this.classifyRejection(error, reason, desired, current)
    }
  }

  /**
   * Decide what a rejected write means.
   *
   * The three cases are distinguished structurally, never by matching an error
   * message: an ownership verdict reached by the in-callback guard (the latch),
   * an ownership verdict reached by the preflight, and everything else — the
   * editor's own "configuration changed during the edit" race, a lock timeout, or
   * the `overridden` rejection a re-declared row produces. The last group gets a
   * bounded budget: a real race resolves on a later trigger, while a structural
   * conflict burns exactly {@link REJECTION_BUDGET} attempts and then stops.
   * @param error - whatever the pass threw.
   * @param reason - the trigger label.
   * @param desired - the value the pass tried to write.
   * @param current - the value it read before writing.
   */
  private classifyRejection(
    error: unknown, reason: string, desired: string | undefined, current: unknown,
  ): void {
    const { entryId, configKey } = this.mirror
    if (this.homeOwned || error instanceof HomeOwnedError) {
      this.goInert(`${reason}: the home patch now overrides the ${entryId} config; leaving it alone`)
      return
    }
    const detail = describe(error)
    this.logOnce(`write:${detail}`, () => { this.warn(`${reason}: mirroring ${entryId}.${configKey} failed: ${detail}`) })
    // The budget counts repetitions of the same UNANSWERED change, so a race that resolves, or a
    // different value arriving, starts a fresh budget instead of escalating.
    const key = JSON.stringify([desired ?? null, current ?? null])
    if (this.rejectionKey === key) this.rejectionCount++
    else {
      this.rejectionKey = key
      this.rejectionCount = 1
    }
    if (this.rejectionCount >= REJECTION_BUDGET) {
      // One line per class in total: the first rejection already reported `detail`, so the
      // escalation adds the verdict without repeating it.
      this.goInert(`${reason}: ${entryId}.${configKey} was rejected ${this.rejectionCount} times,`
        + ' so this composition owns that config')
      return
    }
    // Retry on our own timer, not only on the next external trigger. One settings edit is the last
    // event of that edit, so a write that lost a race would otherwise be lost silently — and the
    // warning above is invisible in the TUI. The delay grows with the attempt and the budget is
    // fixed, so this terminates.
    this.scheduleRetry(reason)
  }

  /**
   * Re-run one reconcile shortly, so a write that lost a race converges without
   * waiting for an event that may never come.
   * @param reason - carried into the retry so its diagnostics name the trigger chain.
   */
  private scheduleRetry(reason: string): void {
    if (this.closed || this.inert || this.retryTimer !== undefined) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      void this.enqueue(`${reason}-retry`)
    }, BACKOFF_INITIAL_MS * this.rejectionCount)
    this.retryTimer.unref?.()
  }

  /** Stop editing for the rest of the session, keeping the triggers armed. */
  private goInert(reason: string): void {
    if (this.inert) return
    this.inert = true
    this.warn(`${reason}. Restart after changing the home patch to resume mirroring.`)
  }

  /** Emit one diagnostic per distinct class. */
  private logOnce(key: string, emit: () => void): void {
    if (this.logged.has(key)) return
    this.logged.add(key)
    emit()
  }

  /** Report an actionable failure. */
  private warn(message: string): void {
    (this.ctx as { logger?: { warn?: (msg: string) => void } }).logger?.warn?.(`web-settings-bridge: ${message}`)
  }

  /** Report a benign skip. */
  private debug(message: string): void {
    (this.ctx as { logger?: { debug?: (msg: string) => void } }).logger?.debug?.(`web-settings-bridge: ${message}`)
  }
}

/** The settings schema this bridge registers so the namespace stays discoverable. */
export const WebSettingsSchema = z.object({ searchProvider: z.string() })

/**
 * Schema of the agent-preset registry's settings section.
 *
 * Deliberately NARROWER than the registry entry's own Config (which also carries
 * a non-volatile `default`): browsers may write the volatile `selectedDefault`
 * only. A hand-edited section that carries extra keys still resolves — the
 * schema passes them through — and the mirror reads just this one key from the
 * raw file.
 */
export const AgentPresetSettingsSchema = z.object({ selectedDefault: z.string() })

/**
 * Register the bridge on a plugin context.
 * @param ctx - plugin context.
 */
export function apply(ctx: Context): void {
  // Registration only keeps the namespace discoverable; the mirrors read the raw file and
  // do not depend on owning it. A stored section the schema rejects (`{"web": null}`) throws
  // here, and letting that escape would kill this fiber along with the watcher.
  try {
    registerNamespaceSafe(ctx, parseSettingsNamespace(WEB_SETTINGS_NAMESPACE), WebSettingsSchema)
  } catch (error) {
    ctx.logger?.['warn']?.(`web-settings-bridge: cannot register the ${WEB_SETTINGS_NAMESPACE} settings namespace`
      + ` (${error instanceof Error ? error.message : String(error)}); mirroring from the settings file anyway`)
  }
  const warn = (message: string): void => { ctx.logger?.['warn']?.(`web-settings-bridge: ${message}`) }
  // The preset registry's namespace CANNOT go through `registerNamespaceSafe`: that helper
  // memoizes ONE reader per settings provider, so its second call for another namespace returns
  // the first reader WITHOUT registering anything (the hazard `welcome-namespace.ts` documents).
  // The guarded direct register does the same containment job — defers on the mount-order race,
  // tolerates a duplicate, warns on a rejected section — for a namespace of its own.
  registerNamespaceGuarded(ctx, AGENT_PRESET_SETTINGS_NAMESPACE, AgentPresetSettingsSchema, warn)
  registerNamespaceGuarded(ctx, WELCOME_NOTICE_NAMESPACE, WelcomeNoticeSchema, warn)
  const settingsPath = join(resolveDshHome(), SETTINGS_FILENAME)
  const mirrors = [
    new WebSettingsBridge(ctx as unknown as BridgeContext, { mirror: WEB_MIRROR, settingsPath }),
    new WebSettingsBridge(ctx as unknown as BridgeContext, { mirror: AGENT_PRESET_MIRROR, settingsPath }),
  ]
  // ONE watch, fanned out to every mirror: no mirror owns a watcher, so one mirror's teardown
  // cannot kill the other's triggers.
  const watcher = new SettingsWatcher(settingsPath, warn)
  for (const mirror of mirrors) watcher.register(mirror)
  // `effect` CALLS the callback to obtain the disposer, so closing the watcher here would run at
  // apply time and silently disable every later trigger — the whole feature dead on arrival.
  ctx.effect?.(() => () => {
    watcher.close()
    for (const mirror of mirrors) mirror.close()
  }, 'web-settings-bridge')
  // The settings document event is only a hint: the cascade publishes the merged document, so
  // an edit masked by a higher-precedence source emits nothing and the directory watch is what
  // makes it visible.
  ctx.on?.('settings/document-updated', () => {
    for (const mirror of mirrors) mirror.schedule('document-updated')
  })
  watcher.start()
}

/** Render a caught value for a diagnostic. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
