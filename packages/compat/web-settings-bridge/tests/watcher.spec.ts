import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsWatcher } from '@dsh-cc/web-settings-bridge/src/watcher.ts'

/** Poll until `predicate` holds, so a detached trigger chain can settle. */
async function until(predicate: () => boolean, budgetMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return predicate()
}

/** A mirror sink recording every trigger it is scheduled with. */
function sink() {
  const reasons: string[] = []
  return { reasons, schedule: (reason: string) => { reasons.push(reason) } }
}

/** A scratch directory holding one settings file path. */
function scratch(): { dir: string; settings: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'web-bridge-watch-'))
  return { dir, settings: join(dir, 'settings.json'), cleanup: () => { rmSync(dir, { recursive: true, force: true }) } }
}

describe('shared settings watcher', () => {
  it('fans the startup pass and one directory event out to every registered mirror', async () => {
    const space = scratch()
    const first = sink()
    const second = sink()
    const watcher = new SettingsWatcher(space.settings)
    watcher.register(first)
    watcher.register(second)
    try {
      watcher.start()
      // A successful attachment schedules a pass on EVERY mirror, because an edit made while
      // the watch was unarmed produced no event that re-attaching can replay.
      expect(first.reasons).toEqual(['watch-attached'])
      expect(second.reasons).toEqual(['watch-attached'])
      writeFileSync(space.settings, '{}')
      expect(await until(() => first.reasons.includes('file') && second.reasons.includes('file'))).toBe(true)
    } finally {
      watcher.close()
      space.cleanup()
    }
  })

  it('stops scheduling every mirror after close', async () => {
    const space = scratch()
    const first = sink()
    const second = sink()
    const watcher = new SettingsWatcher(space.settings)
    watcher.register(first)
    watcher.register(second)
    try {
      writeFileSync(space.settings, '{}')
      watcher.start()
      watcher.close()
      first.reasons.length = 0
      second.reasons.length = 0
      writeFileSync(space.settings, '{"web":{"searchProvider":"tavily"}}')
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(first.reasons).toEqual([])
      expect(second.reasons).toEqual([])
    } finally {
      watcher.close()
      space.cleanup()
    }
  })
})
