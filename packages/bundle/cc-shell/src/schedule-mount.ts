/**
 * Mount the harness ScheduleService into CC profiles — a THIN host-plane
 * mount and nothing else. Plan
 * docs/plans/2026-12-18-web-single-plugin-bundle.md §D1.
 *
 * Contract: `await ctx.plugin(ScheduleService, {})`. No `sessionController`
 * provision, no guard on it, no harness-shape predicate, no listener, no
 * boot-order-dependent waiting.
 *
 * Why the mount exists at all: the row must stay at the HOST plane (where
 * upstream bundles schedule), not inside the per-agent preset — a preset-plane
 * class plugin would park the agent mount on its unsatisfied injects.
 *
 * Why no `sessionController` stub: on every supported harness line
 * (0.2.2-rc.5, tag commit 9c2670d3, and 0.3.0-rc.2) the service's inject list
 * is `['agents', 'sessions', 'storageDomain', 'sessionPersistence']` — it does
 * NOT require `sessionController`. The controller is watched through a dormant
 * child injection inside the harness package, so its late arrival (and its
 * absence) is the harness's own machinery: with no controller the borrow
 * resolves `undefined`, the resolver fails fast instead of parking, and the
 * runtime records an unacknowledged delivery and retains the task. The old
 * stub — built for harness 0.1.7-rc.2, which predates the launcher's
 * `MIN_DSH_VERSION` — is deleted rather than kept as dead code: provisioning
 * it pre-empted the real controller whenever a profile supplied one.
 *
 * No boot-order waiting is permitted here either: `ctx.loader.await()` from
 * inside a plugin deadlocks on its own init task, and the loader has no ready
 * event.
 *
 * The module is kept (rather than inlined into the cc-shell cordis patch row)
 * so the `./schedule-mount` export path and the tui/acp rows stay stable.
 *
 * @module @dsh-cc/bundle-shell/schedule-mount
 */

import type { Context } from '@deepseek-ai/cordis'
import ScheduleService from '@deepseek-ai/dsh-schedule'

export default async function CcScheduleMount(ctx: Context): Promise<void> {
  await ctx.plugin(ScheduleService, {})
}
