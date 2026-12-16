/**
 * `/provider` settings-write seam (design doc docs/plans/2026-09-05-provider-
 * management.md doc D1/D8a/D8c): the duck-typed write-capable settings seam,
 * the revision-guarded path-op write, and the agent-default-model seed.
 * Split out of provider-command.ts purely for line budget.
 * @module @dsh-cc/tui/provider-command-settings
 */
import { PROVIDER_ENTRY_ID, writeEntryDefaultModel, writeEntryProvider } from '@dsh-cc/settings/entry-config'
import { setMessage } from './store/provider-panel.ts'
import type { LlmManageLike } from './provider-flow.ts'
import type { ProviderCore } from './provider-command.ts'

/** One path-op for the settings cascade facade (doc D8a: `{op:'set'|'unset', path}`). */
export type ProviderSettingsOp = { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }

/**
 * Direct entry-config write (design
 * docs/plans/2026-12-16-unify-model-config-source.md D5.6): explicit
 * operations on the profile patch through the writeEntryProvider primitive —
 * one provider per call, whole-record replacement, unnamed providers
 * untouched, `unset` an explicit null. No settings mirror: the entry config is
 * the single source. Returns the verbatim error message on failure (§7:
 * rendered as-is, previous routes keep serving).
 */
export const writeRoute = async (core: ProviderCore, op: ProviderSettingsOp): Promise<string | undefined> => {
  if (op.path[0] !== 'providers' || op.path.length !== 2 || typeof op.path[1] !== 'string') {
    return 'Only llm-pi-ai.providers.* paths can be written here.'
  }
  const route = op.path[1]
  const value = op.op === 'unset' ? null : op.value
  if (op.op === 'set' && (value === null || typeof value !== 'object')) {
    return 'A provider profile must be an object.'
  }
  const outcome = await writeEntryProvider(core.rt.ctx, PROVIDER_ENTRY_ID, route, value as Record<string, unknown> | null)
  if (outcome.status === 'error') return outcome.detail instanceof Error ? outcome.detail.message : String(outcome.detail ?? 'the write failed')
  if (outcome.status === 'absent-editor') return 'The config editor is not mounted.'
  if (outcome.status === 'absent-entry') return 'The provider entry is not mounted.'
  return undefined
}

/**
 * D8(c) agent-default-model seed: opportunistic — all failures degrade to a
 * note and the running session is never touched.
 */
export const setAsDefault = async (core: ProviderCore, route: string): Promise<void> => {
  const llm = core.rt.ctx.get('llm') as LlmManageLike | undefined
  try {
    const models = await llm?.listModels(route)
    const model = Array.isArray(models) ? models[0]?.id : undefined
    if (model === undefined || model === '') throw new Error('no models are registered for the route yet')
    // Direct entry-config write (design D3/D5.6): the pair + independent
    // effort contract; a new default clears any previous effort explicitly.
    const outcome = await writeEntryDefaultModel(core.rt.ctx, { provider: route, model, reasoningEffort: null })
    if (outcome.status === 'error') throw new Error(outcome.detail instanceof Error ? outcome.detail.message : String(outcome.detail ?? 'the write failed'))
    if (outcome.status === 'absent-editor') throw new Error('the config editor is not mounted')
    if (outcome.status === 'absent-entry') throw new Error('the default-model entry is not mounted')
    core.patch(p => setMessage(p, `Default model set to ${route}/${model} for new sessions — /model switches the running one.`))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    core.patch(p => setMessage(p, `Could not set the default model: ${reason} — this step is optional; /model can pick any registered route.`))
  }
}
