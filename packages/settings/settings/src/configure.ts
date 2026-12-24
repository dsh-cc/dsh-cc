/**
 * The no-op `configure()` compatibility facade of the settings provider,
 * lifted out of the class (same move as ./events.ts, so the provider file
 * stays under the 500-line gate). Semantics are the provider's verbatim.
 *
 * @module @dsh-cc/settings/configure
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'

/**
 * One-shot debug flag for the {@link configureFacade} facade: the
 * semantic-gap note is logged once per process, not once per caller boot.
 */
let configureNoted = false

/**
 * NO-OP COMPATIBILITY FACADE (Q3 step 4 / G16 — the one deliberate addition
 * to the vendored surface). Signature-compatible with the rc.2 harness
 * `SettingsForms.configure(presentation, owner)` so the harness base rows
 * that call `ctx.settings.configure({ auto }, fiber)` at boot
 * (`agent-default-model`, `permission-presets`, `agent-preset-registry`)
 * mount unchanged. INTENTIONAL SEMANTIC GAP: dsh-cc settings are the Claude
 * Code JSON cascade, not rc.2 profile-patch forms — there are no
 * auto-generated form pages, so a "presentation policy" has nothing to
 * attach to. The facade accepts and ignores both arguments, returns a
 * disposer, and logs once at debug. A harness surface needing the fuller
 * `SettingsForms` API is a flagged integration item (plan Q3 step 6).
 * @param ctx - the provider's own context (debug-log channel).
 * @param presentation - rc.2 presentation policy; accepted and ignored.
 * @param owner - fiber the policy would belong to; accepted and ignored.
 * @returns a disposer (no-op), matching the rc.2 return shape.
 */
export function configureFacade(ctx: Context, presentation: { auto?: boolean }, owner: Fiber): () => void {
  void owner
  if (!configureNoted) {
    configureNoted = true
    ctx.logger.debug(
      'settings: configure({ auto: %s }) is a no-op — dsh-cc settings are the CC JSON cascade, not profile-patch forms',
      String(presentation?.auto ?? true),
    )
  }
  return () => undefined
}
