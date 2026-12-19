import { describe, expect, it } from 'vitest'
import ScheduleService from '@deepseek-ai/dsh-schedule'

/**
 * Checked-in pin for the schedule mount on the supported harness floor
 * (docs/plans/2026-12-18-web-single-plugin-bundle.md §D1/§P1): the service's
 * runtime `inject` list must not require `sessionController`, so the host-plane
 * mount activates on the web, tui and acp lanes with no controller present
 * (the harness watches it through a dormant child inject instead). A harness
 * bump that re-adds the requirement fails here loudly and re-opens the design
 * rather than silently parking the mount.
 */
describe('pinned @deepseek-ai/dsh-schedule inject contract', () => {
  it('does not require sessionController', () => {
    const inject = (ScheduleService as unknown as { inject: string[] }).inject
    expect(Array.isArray(inject)).toBe(true)
    expect(inject).not.toContain('sessionController')
  })
})
