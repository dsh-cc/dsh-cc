/**
 * `configEditor` work-alike for the provider flows (design
 * docs/plans/2026-12-16-unify-model-config-source.md D2/D5.6): the composed
 * `entries()` face the TUI panel reads, plus the `configuration()` override
 * face and the `editRow()` write the entry-config primitives compose from and
 * commit through.
 *
 * The double is single-layer — no bundle defaults — so its composed face IS
 * the override row. `editRow` applies the change against the live override,
 * stores the result as the new override, and mirrors it back into the
 * composed face, so a read after a write sees exactly what `/model` would.
 */
export const PROVIDER_ENTRY = 'llm-pi-ai'
export const DEFAULT_MODEL_ENTRY = 'agent-default-model'

export interface FakeEntryConfigOptions {
  /** The `llm-pi-ai` providers map as the composed face reports it. */
  providers?: Record<string, unknown>
  /** The `agent-default-model` config as the composed face reports it. */
  defaultModel?: Record<string, unknown>
  /** Per-entry write rejection: `editRow` throws the message verbatim (the
   * old `rejectMutate` / `rejectReplace` seams). */
  reject?: Partial<Record<string, string>>
}

type Change = (current: Record<string, unknown>, base: Record<string, unknown>) => Record<string, unknown>

export interface FakeEntryConfig {
  entries(): Array<{ options: { id: string; config: Record<string, unknown> } }>
  configuration(): Array<{ entry: object; inherited: Record<string, unknown>; override: Record<string, unknown> }>
  editRow(entry: object, change: Change): Promise<void>
  /** Entry ids each write was attempted against, in order (a rejected write
   * is still recorded — it reached the editor). */
  attempts: string[]
  /** Committed writes: the entry id and the config each commit stored. */
  writes: Array<{ entryId: string; config: Record<string, unknown> }>
  /** The current `llm-pi-ai` providers map (post-write assertions). */
  providers(): Record<string, unknown>
  /** Replace the providers map out of band (the "another writer won" seam). */
  setProviders(providers: Record<string, unknown>): void
  /** One entry's current override row. */
  overrideOf(entryId: string): Record<string, unknown>
}

export function fakeEntryConfig(opts: FakeEntryConfigOptions = {}): FakeEntryConfig {
  const overrides: Record<string, Record<string, unknown>> = {
    [PROVIDER_ENTRY]: { providers: structuredClone(opts.providers ?? {}) },
    [DEFAULT_MODEL_ENTRY]: structuredClone(opts.defaultModel ?? {}),
  }
  // One stable row object per entry: `configuration()` hands it back as the
  // `entry` the write targets, and `editRow` resolves the id off it.
  const rows = new Map(Object.keys(overrides).map(entryId => [entryId, { options: { id: entryId } }]))
  const attempts: string[] = []
  const writes: Array<{ entryId: string; config: Record<string, unknown> }> = []

  return {
    attempts,
    writes,
    entries: () =>
      [...rows.keys()].map(entryId => ({
        options: { id: entryId, config: structuredClone(overrides[entryId] ?? {}) },
      })),
    configuration: () =>
      [...rows].map(([entryId, row]) => ({
        entry: row,
        inherited: {},
        override: structuredClone(overrides[entryId] ?? {}),
      })),
    editRow: async (entry, change) => {
      const entryId = String((entry as { options?: { id?: unknown } }).options?.id)
      attempts.push(entryId)
      const rejection = opts.reject?.[entryId]
      if (rejection !== undefined) throw new Error(rejection)
      const next = change(structuredClone(overrides[entryId] ?? {}), {})
      overrides[entryId] = structuredClone(next)
      writes.push({ entryId, config: structuredClone(next) })
    },
    providers: () => structuredClone(overrides[PROVIDER_ENTRY]?.providers ?? {}),
    setProviders: providers => {
      overrides[PROVIDER_ENTRY] = { providers: structuredClone(providers) }
    },
    overrideOf: entryId => structuredClone(overrides[entryId] ?? {}),
  }
}
