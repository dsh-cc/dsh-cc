/**
 * Welcome-notice acknowledgement namespace registration: the browser welcome
 * step reads and writes `welcomeNoticeVersion` through the settings service,
 * so the namespace must be registered on the cc settings cascade or every
 * acknowledgement fails ("The acknowledgement could not be saved").
 *
 * Why a separate module: `registerNamespaceSafe` memoizes its reader by the
 * settings service alone, so a second call from the same module copy would
 * return the first namespace's reader without registering this one — hence
 * a direct guarded `register` here instead. The returned reader is unused:
 * the web client reads through `describe`/`mutate` on the provider.
 * @module @dsh-cc/web-settings-bridge/welcome-namespace
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { isDuplicateRegistration } from '@dsh-cc/settings'

/** The web client's welcome-notice acknowledgement namespace. */
export const WELCOME_NOTICE_NAMESPACE = 'ui-settings-general'

/**
 * The settings schema this module registers for the welcome notice. Plain
 * `z.string()` — deliberately NOT `z.string().volatile()`: the harness
 * provider unwraps Volatile cells before serving them, but the dsh-cc
 * cascade resolves `schema(merged)` verbatim, so a volatile field would
 * serve a cell object where the client string-compares the acknowledgement
 * version and the notice could never be dismissed. The volatile meta the
 * harness variant carries is presentation-only and stays absent here.
 */
export const WelcomeNoticeSchema = z.object({ welcomeNoticeVersion: z.string() })

/**
 * Register one settings namespace, tolerating the cc-lane mount-order race
 * (the provider's async init settles during the preset mount sweep) and a
 * duplicate registration. The guard also covers the DEFERRED path: a stored
 * section the schema rejects makes `settings.register` throw, and on the
 * deferred pass that throw happens inside the `ctx.inject` callback —
 * outside any caller try/catch — so it degrades to a warn here instead of
 * escaping into the fiber.
 * @param ctx - plugin context.
 * @param ns - namespace to register.
 * @param schema - settings schema for the namespace.
 * @param onWarn - diagnostic sink for refused registrations.
 */
export function registerNamespaceGuarded(
  ctx: Context,
  ns: string,
  schema: z,
  onWarn: (message: string) => void,
): void {
  const register = (): void => {
    const settings = ctx.get('settings') as { register?: (ns: string, schema: unknown) => unknown } | undefined
    if (settings?.register === undefined) return
    try {
      settings.register(ns, schema)
    } catch (error) {
      if (!isDuplicateRegistration(error, ns)) {
        onWarn(`cannot register the ${ns} settings namespace (${error instanceof Error ? error.message : String(error)})`)
      }
    }
  }
  if (ctx.get('settings') === undefined) {
    try {
      ctx.inject(['settings'], () => { register() })
    } catch {
      // Caller fiber already unloading: nothing to register into.
    }
    return
  }
  register()
}
