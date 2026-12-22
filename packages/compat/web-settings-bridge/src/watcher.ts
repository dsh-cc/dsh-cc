/**
 * The one filesystem watch every settings mirror shares.
 *
 * Watching the directory rather than the file is deliberate: the cascade
 * persists by writing a temporary file and renaming it into place, which leaves
 * a file-level watch following a dead inode, and a fresh install has no
 * `settings.json` at all. A null filename is accepted because Node may omit it,
 * and dropping such an event would silently lose the only notification of a
 * masked edit.
 *
 * Ownership of the watch lives HERE, not on a mirror instance: one watch fans
 * every event out to every registered mirror, and the plugin's single `ctx.effect`
 * disposer closes it — so one mirror's teardown can never kill the other's
 * triggers.
 * @module @dsh-cc/web-settings-bridge/watcher
 */

import { watch, type FSWatcher } from 'node:fs'

/** File name of the settings document inside the home directory. */
export const SETTINGS_FILENAME = 'settings.json'

/** First re-arm delay after a watcher failure, in milliseconds. */
export const BACKOFF_INITIAL_MS = 250

/** Ceiling of the re-arm delay, in milliseconds. */
export const BACKOFF_CAP_MS = 5_000

/** What the watcher needs from a mirror: a way to debounce one trigger. */
export interface MirrorSink {
  /**
   * Debounce a trigger.
   * @param reason - the trigger label carried into the reconcile.
   */
  schedule(reason: string): void
}

/**
 * One directory watch over the settings file, fanning its events out to every
 * registered mirror.
 */
export class SettingsWatcher {
  private watcher: FSWatcher | undefined
  private closed = false
  private backoff = BACKOFF_INITIAL_MS
  private readonly sinks: MirrorSink[] = []
  private readonly logged = new Set<string>()

  /**
   * @param settingsPath - absolute path of the settings file whose DIRECTORY is watched.
   * @param warn - sink for an actionable watcher failure, already prefixed by the caller.
   */
  constructor(
    private readonly settingsPath: string,
    private readonly warn: (message: string) => void = () => {},
  ) {}

  /**
   * Add a mirror to fan events out to. A mirror registered before {@link start}
   * receives the startup pass too.
   * @param sink - the mirror to schedule.
   */
  register(sink: MirrorSink): this {
    this.sinks.push(sink)
    return this
  }

  /**
   * Attach the filesystem watch and keep it attached.
   *
   * A successful attachment schedules a pass on every mirror, because an edit made
   * while the watch was unarmed produced no event that re-attaching can replay.
   */
  start(): void {
    this.attach()
  }

  /** Close the watch and stop scheduling any mirror. */
  close(): void {
    this.closed = true
    this.watcher?.close()
    this.watcher = undefined
  }

  /** Attach the watch, re-arming with a growing delay if the attach itself fails. */
  private attach(): void {
    if (this.closed) return
    let watcher: FSWatcher
    try {
      watcher = watch(resolveDirname(this.settingsPath), { persistent: false }, (_event, filename) => {
        if (filename === null || filename === undefined || filename === SETTINGS_FILENAME) {
          this.notify('file')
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
        this.attach()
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
        this.attach()
      }, BACKOFF_INITIAL_MS)
      timer.unref?.()
    })
    watcher.unref?.()
    this.watcher = watcher
    // A successful attachment resets the delay.
    this.backoff = BACKOFF_INITIAL_MS
    this.notify('watch-attached')
  }

  /** Schedule one trigger on every registered mirror. */
  private notify(reason: string): void {
    if (this.closed) return
    for (const sink of this.sinks) sink.schedule(reason)
  }

  /** Emit one diagnostic per distinct class. */
  private logOnce(key: string, emit: () => void): void {
    if (this.logged.has(key)) return
    this.logged.add(key)
    emit()
  }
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
