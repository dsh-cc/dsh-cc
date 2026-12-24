/**
 * The profile-patch entry-config access layer (design
 * docs/plans/2026-12-16-unify-model-config-source.md D3/D5/D6, three-seat
 * GO at r9): every model-configuration read and write goes through the
 * harness `configEditor` service face over `cordis.patch.yml`.
 *
 * Two read faces, pinned (D2):
 * - composed view — `entries()` → `options.config` (what `/model` serves);
 *   read by the TUI panel only (`readEntryConfig`).
 * - override view — `configuration()` → `.override` (the profile-patch
 *   slice only); read by the decision lane (`readOverrideProviderRecord`)
 *   and by every write's chain unit. The composed face is never consulted
 *   for provenance or for write composition — the vendored editor's edit
 *   callback receives the composed `current` as its FIRST argument, and
 *   spreading it would promote inherited keys into the patch (phase-0 pin,
 *   design D6; verified against dsh-config-editor `replaceConfig`:
 *   `current = structuredClone(entry.options.config ?? {})`, `next` is
 *   written wholesale as the patch row's config, and a `next` deep-equal to
 *   the `base`/inherited layer DELETES the override row — the
 *   revert-to-inherited deletion is editor-native).
 *
 * Serialization (D6): one per-entry promise chain per process, shared by
 * every repo writer (the TUI primitives and the migration entrypoints
 * below). Chain units are read-modify-write: state-dependent semantics (the
 * default-model tuple's omit-untouched key, the migration three-way rule)
 * resolve INSIDE the unit against the live override. Callers pass intent —
 * a caller that reads the override to compose its argument is a contract
 * violation. A thrown unit maps to `{status:'error'}` with a settled tail
 * (the bridge `enqueue` idiom); one failed unit never poisons the chain.
 *
 * Operation intent is discriminated BY ENTRYPOINT (r7): the TUI primitives
 * (`writeEntryProvider`, `writeEntryDefaultModel`) replace unconditionally;
 * the migration entrypoints (`migrateEntryProvider`,
 * `migrateEntryDefaultModel`) apply the three-way rule inside the chain and
 * return the terminal outcome for the marker.
 *
 * @module @dsh-cc/settings/entry-config
 */

import { isDeepStrictEqual } from 'node:util'

/** The `llm-pi-ai` entry id (the provider table). */
export const PROVIDER_ENTRY_ID = 'llm-pi-ai'

/** The `agent-default-model` entry id (the default-model row). */
export const DEFAULT_MODEL_ENTRY_ID = 'agent-default-model'

/** Duck-typed ctx face: the layer only ever `get`s services. */
export type EntryConfigCtx = { get(key: string): unknown }

/** Duck-typed configEditor row shape (`entries()` view). */
interface EditorEntryRow {
  options?: { id?: unknown; name?: unknown; config?: Record<string, unknown> }
}

/** One layered-view row (`configuration()` view; the override face). */
export interface ConfigurationRow {
  entry: object
  inherited: Record<string, unknown>
  override: Record<string, unknown>
}

/** Duck-typed configEditor face (verified against @deepseek-ai/dsh-config-editor). */
export interface ConfigEditorLike {
  entries?(): Array<EditorEntryRow>
  configuration?(): Array<ConfigurationRow>
  /** Persist whether or not the row's plugin runs (the durable spelling). */
  editRow?(entry: object, change: (current: Record<string, unknown>, base: Record<string, unknown>) => Record<string, unknown>): Promise<void>
  /** Persist and require the row's plugin active (the live-reconcile spelling). */
  edit?(entry: object, change: (current: Record<string, unknown>, base: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

/** TUI write outcome (D3): explicit statuses, never `Promise<void>`. */
export type WriteOutcome =
  | { status: 'written'; detail?: unknown }
  | { status: 'noop'; detail?: unknown }
  | { status: 'absent-editor'; detail?: unknown }
  | { status: 'absent-entry'; detail?: unknown }
  | { status: 'error'; detail?: unknown }

/** Migration row outcome (D3): the terminal set the marker records. */
export type MigrationStatus = 'copied' | 'conflict' | 'pending-retry' | 'absent-editor' | 'absent-entry' | 'error'
export type MigrationOutcome = { status: MigrationStatus; detail?: unknown }

/** The default-model TUI tuple (D3, pair + independent effort). */
export interface DefaultModelFields {
  /** Pair member; `null` removes the override key (revert to inherited). */
  provider: string | null
  /** Pair member; `null` removes the override key (revert to inherited). */
  model: string | null
  /** Independent third key: a string sets it, `null` clears it, omission
   *  leaves it untouched (resolved inside the chain). */
  reasoningEffort?: string | null
}

/** A provider record as stored under `providers.<key>`. */
export type ProviderRecord = Record<string, unknown>

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Resolve the duck-typed configEditor off the ctx; undefined when absent. */
export function editorOf(ctx: EntryConfigCtx): ConfigEditorLike | undefined {
  const editor = ctx.get('configEditor') as ConfigEditorLike | undefined
  if (editor === undefined || editor === null) return undefined
  return editor
}

/** The layered-view row for `entryId` (the override face carrier). */
function configurationRowOf(editor: ConfigEditorLike, entryId: string): ConfigurationRow | undefined {
  try {
    return editor.configuration?.().find(row => String((row.entry as EditorEntryRow).options?.id) === entryId)
  } catch {
    return undefined
  }
}

/** The composed-view config for `entryId` — the TUI panel's face (D2). */
export function readEntryConfig(ctx: EntryConfigCtx, entryId: string): Record<string, unknown> | undefined {
  const editor = editorOf(ctx)
  const row = editor?.entries?.().find(candidate => String(candidate.options?.id) === entryId)
  const config = row?.options?.config
  return isPlainObject(config) ? structuredClone(config) : undefined
}

/**
 * The override-slice provider record — the decision lane's trusted face
 * (D2). Fail-closed: absent editor, absent entry, absent providers map, or
 * a non-object record all yield `undefined`; there is deliberately no
 * fallback to the composed or inherited faces (field-level fallback is
 * forbidden and pinned by test).
 */
export function readOverrideProviderRecord(ctx: EntryConfigCtx, provider: string): ProviderRecord | undefined {
  const editor = editorOf(ctx)
  if (editor === undefined) return undefined
  const row = configurationRowOf(editor, PROVIDER_ENTRY_ID)
  const providers = row?.override?.providers
  if (!isPlainObject(providers)) return undefined
  const record = providers[provider]
  return isPlainObject(record) ? structuredClone(record) : undefined
}

/** Per-entry serialization chains (D6): settled tail, one writer family. */
const chains = new Map<string, Promise<unknown>>()

/** Enqueue one read-modify-write unit on the entry's chain. */
function enqueue<T>(entryId: string, unit: () => Promise<T>): Promise<T> {
  const previous = chains.get(entryId) ?? Promise.resolve()
  const run = previous.then(unit, unit)
  chains.set(entryId, run.catch(() => {}))
  return run
}

/**
 * Run one read-modify-write unit on the per-entry serialization chain (D6).
 * Exported so the cascade's entry-routed settings faces (design
 * docs/plans/2026-12-22-web-model-config-entry-routing.md D1/D2) join the
 * SAME in-process writer family as the TUI primitives and the migration
 * entrypoints: one writer per entry, never interleaved.
 * @param entryId - the entry whose chain the unit joins.
 * @param unit - the unit to run when its turn arrives.
 * @returns the unit's result.
 */
export function withEntryEditChain<T>(entryId: string, unit: () => Promise<T>): Promise<T> {
  return enqueue(entryId, unit)
}

/** A warn sink resolved off the ctx (best-effort; the lane surfaces it). */
function warnOf(ctx: EntryConfigCtx): ((message: string) => void) | undefined {
  const logger = ctx.get('logger') as { warn?(message: string): void } | undefined
  return typeof logger?.warn === 'function' ? message => logger.warn!(message) : undefined
}

/** Deep-equal on the user-section-relevant fields, sans a carried `models` array (D5.4). */
function deepEqualSansModels(a: unknown, b: unknown): boolean {
  if (!isPlainObject(a) || !isPlainObject(b)) return isDeepStrictEqual(a, b)
  const strip = (value: Record<string, unknown>): Record<string, unknown> => {
    const clone = { ...value }
    delete clone.models
    return clone
  }
  return isDeepStrictEqual(strip(a), strip(b))
}

/** The models-preservation splice (D5.4, r6): ONLY the `models` array from the inherited face. */
function withInheritedModels(source: ProviderRecord, base: unknown): ProviderRecord {
  const inheritedRecord = isPlainObject(base) ? base : undefined
  const models = inheritedRecord === undefined ? undefined : inheritedRecord.models
  if (source.models !== undefined || models === undefined) return source
  return { ...source, models: structuredClone(models) }
}

/** Compose `next` (the full intended override config) and commit via editRow
 * (preferred — persists whether or not the row's plugin runs, the durable
 * spelling for config the next boot must see) with an edit() fallback. */
async function commitOverride(
  editor: ConfigEditorLike,
  row: ConfigurationRow,
  next: Record<string, unknown>,
): Promise<void> {
  const editRow = editor.editRow ?? editor.edit
  if (typeof editRow !== 'function') throw new Error('entry-config: the editor exposes no edit()/editRow()')
  // Bound to the editor: extracting the method would drop its `this`.
  await editRow.call(editor, row.entry, (_current, base) => {
    // The vendored editor deletes the override row when `next` deep-equals
    // `base` (revert-to-inherited is native). We pass our composed `next`
    // through unchanged; `current` (the composed face) is deliberately
    // ignored — spreading it would launder inherited keys into the patch.
    void base
    return structuredClone(next)
  })
}

/** Build the providers map for `next` from the live override + one operation. */
function composeProviders(
  override: Record<string, unknown>,
  apply: (providers: Record<string, ProviderRecord>) => Record<string, ProviderRecord>,
): Record<string, unknown> {
  const existing = isPlainObject(override.providers) ? override.providers : {}
  return apply(existing as Record<string, ProviderRecord>)
}
/** Resolve the editor + row for `entryId`, or the failure outcome. */
function resolveForWrite(ctx: EntryConfigCtx, entryId: string): { editor: ConfigEditorLike; row: ConfigurationRow } | { absent: 'absent-editor' | 'absent-entry' } {
  const editor = editorOf(ctx)
  if (editor === undefined || (typeof editor.edit !== 'function' && typeof editor.editRow !== 'function')) return { absent: 'absent-editor' }
  const row = configurationRowOf(editor, entryId)
  if (row === undefined) return { absent: 'absent-entry' }
  return { editor, row }
}

/**
 * TUI primitive (D3): replace one provider's record wholesale — unnamed
 * providers untouched by construction (the next map is composed from the
 * live OVERRIDE, never the composed face). `record === null` removes the
 * provider key (revert to inherited when the bundle ships one).
 */
export async function writeEntryProvider(
  ctx: EntryConfigCtx,
  entryId: string,
  provider: string,
  record: ProviderRecord | null,
): Promise<WriteOutcome> {
  if (record !== null && !isPlainObject(record)) return { status: 'error', detail: 'record must be a plain object or null' }
  return enqueue(entryId, async (): Promise<WriteOutcome> => {
    const resolved = resolveForWrite(ctx, entryId)
    if ('absent' in resolved) return { status: resolved.absent }
    const { editor, row } = resolved
    try {
      const override = structuredClone(row.override ?? {})
      const providers = composeProviders(override, existing => {
        const next: Record<string, ProviderRecord> = { ...existing }
        if (record === null) delete next[provider]
        else next[provider] = structuredClone(record)
        return next
      })
      let next = { ...override, providers }
      // Phase-0 pin (record shadow + native row deletion): removing the
      // last override provider restores the INHERITED table so `next` can
      // deep-equal `base` — the editor then deletes the config row and
      // `/model` genuinely reverts to the bundle defaults. Without this,
      // an empty providers map would shadow the bundle table away.
      if (record === null && Object.keys(providers).length === 0 && isPlainObject(row.inherited?.providers)) {
        next = { ...override, providers: structuredClone(row.inherited.providers) }
      }
      if (isDeepStrictEqual(row.override ?? {}, next)) return { status: 'noop' }
      await commitOverride(editor, row, next)
      return { status: 'written' }
    } catch (error) {
      return { status: 'error', detail: error }
    }
  })
}

/**
 * TUI primitive (D3): the default-model tuple. `provider`/`model` form a
 * pair (both set or both `null`; mixing rejected); `reasoningEffort` is an
 * independent third key (string sets, `null` clears, omission leaves
 * untouched — resolved inside this chain unit against the live override).
 * `{null, null, effort: string}` is rejected: a removed pair cannot carry
 * an effort.
 */
export async function writeEntryDefaultModel(
  ctx: EntryConfigCtx,
  fields: DefaultModelFields,
): Promise<WriteOutcome> {
  const providerSet = fields.provider !== null
  const modelSet = fields.model !== null
  if (providerSet !== modelSet) return { status: 'error', detail: 'provider and model form a pair: both set or both null' }
  if (!providerSet && typeof fields.reasoningEffort === 'string') {
    return { status: 'error', detail: 'a removed pair cannot carry a reasoning effort' }
  }
  return enqueue(DEFAULT_MODEL_ENTRY_ID, async (): Promise<WriteOutcome> => {
    const resolved = resolveForWrite(ctx, DEFAULT_MODEL_ENTRY_ID)
    if ('absent' in resolved) return { status: resolved.absent }
    const { editor, row } = resolved
    try {
      let next = structuredClone(row.override ?? {})
      if (providerSet) {
        next.provider = fields.provider
        next.model = fields.model
      } else {
        // Full pair removal: the effort is cleared with the pair (a removed
        // pair cannot carry one — D3), and an emptied config reverts to the
        // INHERITED trio so `next` deep-equals `base` and the editor deletes
        // the config row natively.
        delete next.provider
        delete next.model
        delete next.reasoningEffort
      }
      if (providerSet && fields.reasoningEffort !== undefined) {
        if (fields.reasoningEffort === null) delete next.reasoningEffort
        else next.reasoningEffort = fields.reasoningEffort
      }
      if (!providerSet && Object.keys(next).length === 0 && Object.keys(row.inherited ?? {}).length > 0) {
        next = structuredClone(row.inherited ?? {})
      }
      if (isDeepStrictEqual(row.override ?? {}, next)) return { status: 'noop' }
      await commitOverride(editor, row, next)
      return { status: 'written' }
    } catch (error) {
      return { status: 'error', detail: error }
    }
  })
}

/**
 * Migration entrypoint (D3/D5.4): the provider-row three-way rule, executed
 * inside the chain against the live override:
 * - deep-equal (sans a carried `models`) ⇒ terminal `copied` (no warn), with
 *   the models-preservation splice when the row's effective override record
 *   lacks `models` and the INHERITED face carries a catalog;
 * - present-and-diverging (sans models) ⇒ terminal `conflict` (the patch
 *   wins, one warn);
 * - absent ⇒ copy with preservation.
 * The splice copies ONLY the `models` array off the inherited record.
 */
export async function migrateEntryProvider(
  ctx: EntryConfigCtx,
  entryId: string,
  provider: string,
  sourceRecord: ProviderRecord,
): Promise<MigrationOutcome> {
  return enqueue(entryId, async (): Promise<MigrationOutcome> => {
    const resolved = resolveForWrite(ctx, entryId)
    if ('absent' in resolved) return { status: resolved.absent }
    const { editor, row } = resolved
    try {
      const override = structuredClone(row.override ?? {})
      const providers = isPlainObject(override.providers) ? override.providers : {}
      const existing = providers[provider]
      const inheritedRecord = isPlainObject(row.inherited?.providers)
        ? (row.inherited.providers as Record<string, unknown>)[provider]
        : undefined
      if (isPlainObject(existing)) {
        if (deepEqualSansModels(existing, sourceRecord)) {
          if (existing.models === undefined && isPlainObject(inheritedRecord) && inheritedRecord.models !== undefined) {
            const augmented = withInheritedModels(sourceRecord, inheritedRecord)
            const next = { ...override, providers: { ...providers, [provider]: augmented } }
            await commitOverride(editor, row, next)
          }
          return { status: 'copied' }
        }
        warnOf(ctx)?.(`llm-config-migration: entry "${entryId}" provider "${provider}" already carries a diverging profile value; keeping it over the settings.json section`)
        return { status: 'conflict' }
      }
      const augmented = withInheritedModels(sourceRecord, inheritedRecord)
      const next = { ...override, providers: { ...providers, [provider]: augmented } }
      await commitOverride(editor, row, next)
      return { status: 'copied' }
    } catch (error) {
      return { status: 'error', detail: error }
    }
  })
}

/**
 * Migration entrypoint (D3, r8/r9): the default-model pair-unit +
 * effort-row contract, executed inside the chain against the live override:
 * - the pair migrates as ONE UNIT under the total two-branch rule — the
 *   override carries NEITHER pair key ⇒ the pair's source-carried keys copy
 *   (nothing invented); the override carries EITHER pair key (any value,
 *   matching or diverging) ⇒ the WHOLE pair is terminal skip (the patch
 *   already owns it; `copied` when every carried key deep-equals its source
 *   counterpart, `conflict` when any diverges);
 * - `reasoningEffort` is an INDEPENDENT row: an effort-only section
 *   migrates the effort key alone; a diverging override effort conflicts
 *   only that row.
 */
export async function migrateEntryDefaultModel(
  ctx: EntryConfigCtx,
  sourceSection: Record<string, unknown>,
): Promise<{ pair: MigrationOutcome; effort?: MigrationOutcome }> {
  return enqueue(DEFAULT_MODEL_ENTRY_ID, async () => {
    const resolved = resolveForWrite(ctx, DEFAULT_MODEL_ENTRY_ID)
    if ('absent' in resolved) {
      return { pair: { status: resolved.absent } as MigrationOutcome }
    }
    const { editor } = resolved
    // Sub-units re-resolve the LIVE row before composing `next`: the pair
    // unit's commit invalidates any earlier capture (a stale override would
    // compose a schema-invalid partial config).
    const liveRow = (): ConfigurationRow | undefined => configurationRowOf(editor, DEFAULT_MODEL_ENTRY_ID)
    const run = async (unit: () => Promise<MigrationOutcome>): Promise<MigrationOutcome> => {
      try {
        return await unit()
      } catch (error) {
        return { status: 'error', detail: error }
      }
    }
    const pair = await run(async () => {
      const row = liveRow()
      if (row === undefined) return { status: 'absent-entry' }
      const override = structuredClone(row.override ?? {})
      const sourceProvider = sourceSection.provider
      const sourceModel = sourceSection.model
      if (sourceProvider === undefined && sourceModel === undefined) {
        // The source carries no pair member: nothing to migrate on this row.
        return { status: 'copied' }
      }
      const overrideCarriesPair = override.provider !== undefined || override.model !== undefined
      if (overrideCarriesPair) {
        const providerMatches = override.provider === undefined ? true : isDeepStrictEqual(override.provider, sourceProvider)
        const modelMatches = override.model === undefined ? true : isDeepStrictEqual(override.model, sourceModel)
        if (providerMatches && modelMatches) return { status: 'copied' }
        warnOf(ctx)?.('llm-config-migration: entry "agent-default-model" already carries a diverging profile pair; keeping it over the settings.json section')
        return { status: 'conflict' }
      }
      const next = { ...override }
      if (sourceProvider !== undefined) next.provider = structuredClone(sourceProvider)
      if (sourceModel !== undefined) next.model = structuredClone(sourceModel)
      // Phase-0 pin (schema): the default-model plugin requires BOTH pair
      // members in its config. A partial pair (source carries one member,
      // the override carries neither) cannot persist — drop loudly (the old
      // bridge dropped such sections silently on the plugin's rejection).
      if (next.provider === undefined || next.model === undefined) {
        warnOf(ctx)?.('llm-config-migration: entry "agent-default-model" carries an incomplete pair; the section cannot persist and is dropped')
        return { status: 'conflict' }
      }
      await commitOverride(editor, row, next)
      return { status: 'copied' }
    })
    const effort = sourceSection.reasoningEffort === undefined ? undefined : await run(async () => {
      const row = liveRow()
      if (row === undefined) return { status: 'absent-entry' }
      const override = structuredClone(row.override ?? {})
      if (override.reasoningEffort !== undefined) {
        if (isDeepStrictEqual(override.reasoningEffort, sourceSection.reasoningEffort)) return { status: 'copied' }
        warnOf(ctx)?.('llm-config-migration: entry "agent-default-model" already carries a diverging profile reasoning effort; keeping it over the settings.json section')
        return { status: 'conflict' }
      }
      // Phase-0 pin (schema): the default-model plugin requires
      // provider+model in its config, so an effort cannot persist onto an
      // override (or source) that carries no pair — the old bridge dropped
      // such sections silently; we drop them loudly (terminal skip, one
      // warn) instead of writing a config the plugin would reject.
      const pairCarried = override.provider !== undefined || override.model !== undefined
        || sourceSection.provider !== undefined || sourceSection.model !== undefined
      if (!pairCarried) {
        warnOf(ctx)?.('llm-config-migration: entry "agent-default-model" carries a reasoning effort without a pair; the section cannot persist and is dropped')
        return { status: 'conflict' }
      }
      const next = { ...override, reasoningEffort: structuredClone(sourceSection.reasoningEffort) }
      await commitOverride(editor, row, next)
      return { status: 'copied' }
    })
    return { pair, ...(effort === undefined ? {} : { effort }) }
  })
}

export { isPlainObject as isRecord }
