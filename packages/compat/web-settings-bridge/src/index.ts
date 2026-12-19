/**
 * Make `~/.dsh/settings.json`'s `web.searchProvider` reach the `web` entry's
 * config, so a user can select a registered search provider by editing the
 * settings file alone after a normal install — and register the web client's
 * welcome-notice acknowledgement namespace (`ui-settings-general`) on the
 * cascade, so the browser welcome step can read and persist its
 * acknowledgement instead of reporting "The acknowledgement could not be
 * saved".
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
 *   `web` row makes the editor target that file, so ownership is detected before
 *   editing and re-checked inside the change callback;
 * - nothing loops: a value that already matches makes no write, and every trigger
 *   is external;
 * - nothing here can crash the session: the reconcile chain never rejects, and a
 *   file that cannot be understood leaves the previous selection alone.
 * @module @dsh-cc/web-settings-bridge
 */

import { join } from 'node:path'
import { watch, type FSWatcher } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import { registerNamespaceSafe } from '@dsh-cc/settings/ns'
import { parseSettingsNamespace } from '@dsh-cc/settings'
import { registerNamespaceGuarded, WelcomeNoticeSchema, WELCOME_NOTICE_NAMESPACE } from './welcome-namespace.ts'
import { homePatchPath, homeOwnsWebConfig, homeOwnsWebConfigSync, WEB_ENTRY_ID } from './ownership.ts'
import { readSource, SEARCH_PROVIDER_KEY, WEB_SETTINGS_NAMESPACE } from './source.ts'

export { homeOwnsWebConfig, homeOwnsWebConfigSync, homePatchPath, PROFILE_PATCH_FILENAME, WEB_ENTRY_ID } from './ownership.ts'
export {
  classify,
  ENOENT_CONFIRMATION_DELAYS,
  readSource,
  SEARCH_PROVIDER_KEY,
  WEB_SETTINGS_NAMESPACE,
} from './source.ts'
export type { SourceRead } from './source.ts'
export { registerNamespaceGuarded, WelcomeNoticeSchema, WELCOME_NOTICE_NAMESPACE } from './welcome-namespace.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-settings-bridge'

/** The settings service this plugin reads the live document from. */
export const inject = ['settings']

/** File name of the settings document inside the home directory. */
export const SETTINGS_FILENAME = 'settings.json'

/** Quiet period after a filesystem or settings event, in milliseconds. */
export const DEBOUNCE_MS = 200

/** First re-arm delay after a watcher failure, in milliseconds. */
export const BACKOFF_INITIAL_MS = 250

/** Ceiling of the re-arm delay, in milliseconds. */
export const BACKOFF_CAP_MS = 5_000

/** Consecutive identical write rejections tolerated before the bridge stops trying. */
export const REJECTION_BUDGET = 3

/**
 * Thrown by the in-callback ownership guard. The bridge identifies this case by
 * its `homeOwned` latch rather than by the exception, because the editor's file
 * locks await their own cleanup in a `finally` and a failing unlink replaces
 * whatever the callback threw.
 */
export class HomeOwnedError extends Error {
  constructor(message = 'the home patch owns the web entry config') {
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

/** One live `web` entry, as far as this bridge reads it. */
interface WebEntry {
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
}

/**
 * Mirror one settings key into one loader entry.
 *
 * Trigger wiring is external to this class: it exposes {@link enqueue}, and the
 * plugin mounts the filesystem watch, the settings poke, and the startup pass.
 */
export class WebSettingsBridge {
  private inert = false
  private homeOwned = false
  private chain: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private watcher: FSWatcher | undefined
  private closed = false
  private backoff = BACKOFF_INITIAL_MS
  private rejectionKey: string | undefined
  private rejectionCount = 0
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private readonly logged = new Set<string>()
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
   * @param options - path and collaborator overrides for tests.
   */
  constructor(private readonly ctx: BridgeContext, options: BridgeOptions = {}) {
    const home = resolveDshHome()
    this.settingsPath = options.settingsPath ?? join(home, SETTINGS_FILENAME)
    const profileHome = (ctx.get('profileContext') as { home?: unknown } | undefined)?.home
    this.homePatch = options.homePatch ?? homePatchPath(profileHome)
    this.readSourceImpl = options.readSource ?? (path => readSource(path))
    this.ownsImpl = options.ownsWebConfig ?? homeOwnsWebConfig
    this.ownsSyncImpl = options.ownsWebConfigSync ?? homeOwnsWebConfigSync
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

  /**
   * Attach the filesystem watch on the home directory and keep it attached.
   *
   * Watching the directory rather than the file is deliberate: the cascade
   * persists by writing a temporary file and renaming it into place, which
   * leaves a file-level watch following a dead inode, and a fresh install has no
   * `settings.json` at all. A null filename is accepted because Node may omit it,
   * and dropping such an event would silently lose the only notification of a
   * masked edit.
   */
  watchHome(): void {
    if (this.closed) return
    let watcher: FSWatcher
    try {
      watcher = watch(resolveDirname(this.settingsPath), { persistent: false }, (_event, filename) => {
        if (filename === null || filename === undefined || filename === SETTINGS_FILENAME) {
          this.schedule('file')
        }
      })
    } catch (error) {
      this.logOnce(`watch:${describe(error)}`, () => {
        this.warn(`cannot watch the settings directory, retrying in ${this.backoff}ms: ${describe(error)}`)
      })
      const delay = this.backoff
      this.backoff = Math.min(this.backoff * 2, BACKOFF_CAP_MS)
      const timer = setTimeout(() => {
        if (this.closed) return
        this.watchHome()
      }, delay)
      timer.unref?.()
      return
    }
    watcher.on('error', (error: unknown) => {
      this.warn(`settings watch failed, re-arming in ${BACKOFF_INITIAL_MS}ms: ${describe(error)}`)
      watcher.close()
      if (this.watcher === watcher) this.watcher = undefined
      this.backoff = BACKOFF_INITIAL_MS
      const timer = setTimeout(() => {
        if (this.closed) return
        this.watchHome()
      }, BACKOFF_INITIAL_MS)
      timer.unref?.()
    })
    watcher.unref?.()
    this.watcher = watcher
    // A successful attachment resets the delay, and a pass is enqueued because an edit made
    // while the watch was unarmed produced no event that re-attaching can replay.
    this.backoff = BACKOFF_INITIAL_MS
    void this.enqueue('watch-attached')
  }

  /** Close the watcher and stop accepting triggers. */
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
    this.watcher?.close()
    this.watcher = undefined
  }

  /**
   * One reconcile pass: read the raw file, refuse to touch what the home patch
   * owns, and write only when the live value differs.
   * @param reason - the trigger label.
   */
  private async reconcile(reason: string): Promise<void> {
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
      const entry = entries.find(candidate => (candidate as WebEntry | undefined)?.options?.id === WEB_ENTRY_ID)
      if (entry === undefined) {
        this.logOnce('no-entry', () => { this.debug(`${reason}: no live ${WEB_ENTRY_ID} entry; nothing to mirror into`) })
        return
      }
      const liveName = (entry as WebEntry).options?.name
      const liveEntryName = typeof liveName === 'string' ? liveName : undefined
      if (await this.ownsImpl(this.homePatch, liveEntryName)) {
        this.goInert(`${reason}: ${this.homePatch} overrides the ${WEB_ENTRY_ID} config; leaving the home patch alone`)
        return
      }
      // The live composed entry config is the effective value. The editor's `configuration()`
      // view cannot serve here: it reports `override?.config ?? {}`, which erases the
      // difference between no override and an explicitly empty one, and invites a per-key
      // fallback that would reopen the reload loop.
      current = ((entry as WebEntry).options?.config ?? {})[SEARCH_PROVIDER_KEY]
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
          const { [SEARCH_PROVIDER_KEY]: _unset, ...rest } = config
          return rest
        }
        return { ...config, [SEARCH_PROVIDER_KEY]: desired }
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
    if (this.homeOwned || error instanceof HomeOwnedError) {
      this.goInert(`${reason}: the home patch now overrides the ${WEB_ENTRY_ID} config; leaving it alone`)
      return
    }
    const detail = describe(error)
    this.logOnce(`write:${detail}`, () => { this.warn(`${reason}: mirroring ${WEB_ENTRY_ID}.${SEARCH_PROVIDER_KEY} failed: ${detail}`) })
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
      this.goInert(`${reason}: ${WEB_ENTRY_ID}.${SEARCH_PROVIDER_KEY} was rejected ${this.rejectionCount} times,`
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
 * Register the bridge on a plugin context.
 * @param ctx - plugin context.
 */
export function apply(ctx: Context): void {
  // Registration only keeps the namespace discoverable; the mirror reads the raw file and
  // does not depend on owning it. A stored section the schema rejects (`{"web": null}`) throws
  // here, and letting that escape would kill this fiber along with the watcher.
  try {
    registerNamespaceSafe(ctx, parseSettingsNamespace(WEB_SETTINGS_NAMESPACE), WebSettingsSchema)
  } catch (error) {
    ctx.logger?.['warn']?.(`web-settings-bridge: cannot register the ${WEB_SETTINGS_NAMESPACE} settings namespace`
      + ` (${error instanceof Error ? error.message : String(error)}); mirroring from the settings file anyway`)
  }
  registerNamespaceGuarded(ctx, WELCOME_NOTICE_NAMESPACE, WelcomeNoticeSchema, message => {
    ctx.logger?.['warn']?.(`web-settings-bridge: ${message}`)
  })
  const bridge = new WebSettingsBridge(ctx as unknown as BridgeContext)
  // `effect` CALLS the callback to obtain the disposer, so closing the bridge here would run at
  // apply time and silently disable every later trigger — the whole feature dead on arrival.
  ctx.effect?.(() => () => { bridge.close() }, 'web-settings-bridge')
  // The settings document event is only a hint: the cascade publishes the merged document, so
  // an edit masked by a higher-precedence source emits nothing and the directory watch is what
  // makes it visible.
  ctx.on?.('settings/document-updated', () => { bridge.schedule('document-updated') })
  bridge.watchHome()
}

/** Directory containing a path, without importing `node:path` for one call site. */
function resolveDirname(path: string): string {
  const index = path.lastIndexOf('/')
  return index <= 0 ? '/' : path.slice(0, index)
}

/** Render a caught value for a diagnostic. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
