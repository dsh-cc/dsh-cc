import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

/**
 * Hermetic ScheduleService double: the real harness class is a host service
 * whose `static inject` names four sibling services. Mounting the fixture
 * here keeps this spec independent of the harness runtime (no storage, agent
 * loop, or session persistence) while preserving the only shape the mount
 * relies on — a class plugin carrying an inject list that does NOT name
 * `sessionController` (plan docs/plans/2026-12-18-web-single-plugin-bundle.md
 * §D1). The 0.2.2-rc.5 / 0.3.0-rc.2 source spellings both read
 * `static inject = ['agents', 'sessions', 'storageDomain',
 * 'sessionPersistence']`; `sessionController` is watched through a dormant
 * child injection inside the harness package, not required here.
 */
const { SCHEDULE_SERVICE_INJECT_EXPECTED } = vi.hoisted(() => ({
  SCHEDULE_SERVICE_INJECT_EXPECTED: ['agents', 'sessions', 'storageDomain', 'sessionPersistence'],
}))

vi.mock('@deepseek-ai/dsh-schedule', () => ({
  default: class FakeScheduleService {
    static inject = SCHEDULE_SERVICE_INJECT_EXPECTED
    constructor(_ctx: unknown, _config: unknown) {}
  },
}))

import { default as ScheduleService } from '@deepseek-ai/dsh-schedule'
import CcScheduleMount from '../src/schedule-mount.ts'

describe('CcScheduleMount thin host-plane mount', () => {
  it('resolves and leaves sessionController absent — no stub is provisioned', async () => {
    // (a) + (b): the deleted stub is observable as an ABSENT service. The
    // dormant inject set does not crash the mount: `await ctx.plugin(...)`
    // settles with the plugin's four injects unsatisfied (cordis parks the
    // fiber without inertia), so the mount resolves instead of throwing.
    const ctx = new Context()
    await expect(CcScheduleMount(ctx)).resolves.toBeUndefined()
    expect(ctx.get('sessionController')).toBeUndefined()
  })

  it('mounts the ScheduleService class plugin, whose inject list omits sessionController', async () => {
    // (d): the mount is `await ctx.plugin(ScheduleService, {})` and nothing
    // else, so the module's default export is a registered plugin afterwards.
    const ctx = new Context()
    await CcScheduleMount(ctx)
    expect(typeof ScheduleService).toBe('function')
    expect(SCHEDULE_SERVICE_INJECT_EXPECTED).not.toContain('sessionController')
    expect(ctx.registry.has(ScheduleService as never)).toBe(true)
    expect(ctx.registry.get(ScheduleService as never)?.name).toBe('FakeScheduleService')
  })

  it('accepts a real sessionController provided after the mount (no collision)', async () => {
    // (c): the harness registers the controller when an api-proxy profile
    // supplies it. A mount that had pre-provided its own stub would collide
    // here with cordis' `service "sessionController" has been registered`.
    const ctx = new Context()
    await CcScheduleMount(ctx)
    const controller = {
      resolveAgent: async (): Promise<never> => {
        throw new Error('missing Session')
      },
    }
    expect(() => ctx.provide('sessionController', controller as never)).not.toThrow()
    expect(ctx.get('sessionController')).toBe(controller)
  })
})
