import { MOA_ESCALATION_KIND, type EscalationBookkeeping, type EscalationChainMode } from './state.ts'

type Escalation = { fromTier: number; toTier: number }

/** The typed `moa-escalation` followup source that opens a retry round. */
export type OpeningSource = { originSeq: number } & Escalation

/** One durable `serve` row, as the floor fold reads it (§4.4-2(c)(iv)). */
export interface ServeRowEvidence {
  tier?: unknown
  originSeq?: unknown
}

/**
 * RESTART FLOOR PRESERVATION (§4.4-2(c)(iv)): the origin's durable decision
 * serve rows, filtered by `originSeq` STRICT EQUALITY ALONE — the sole
 * filter (a no-cache resume serve and a reasoned fallback serve alike count,
 * max-immune). Rows without an `originSeq` (auxiliary serves) never feed the
 * max. Returns the origin's highest recorded serve tier, or undefined.
 */
export function originServeFloor(
  serveRows: readonly ServeRowEvidence[] | undefined,
  originSeq: number,
): number | undefined {
  if (serveRows === undefined) return undefined
  let floor: number | undefined
  for (const row of serveRows) {
    if (row === null || typeof row !== 'object') continue
    if (row.originSeq !== originSeq) continue
    if (typeof row.tier !== 'number' || !Number.isInteger(row.tier) || row.tier < 0) continue
    floor = floor === undefined ? row.tier : Math.max(floor, row.tier)
  }
  return floor
}

/**
 * F-3: every durable `moa-escalation` followup of one origin, read from the
 * agent's session log (the opening's own record is always included, so the
 * result is non-empty when the opening has not yet been appended). A chain's escalations are strictly increasing, so the
 * `(fromTier, toTier)` pair identifies one escalation.
 */
export function durableEscalations(
  agent: unknown,
  opening: OpeningSource,
): Escalation[] {
  const out: Escalation[] = []
  const session = (agent as { session?: { snapshotEvents?: () => readonly unknown[] } } | undefined)?.session
  const events = (session?.snapshotEvents?.() ?? []) as {
    seq?: number
    type?: string
    data?: { source?: { kind?: string; originSeq?: unknown; fromTier?: unknown; toTier?: unknown } }
  }[]
  for (const event of events) {
    const source = event.data?.source
    if (event.type !== 'user/message' || source?.kind !== MOA_ESCALATION_KIND || source.originSeq !== opening.originSeq) continue
    if (typeof source.fromTier !== 'number' || typeof source.toTier !== 'number') {
      throw new Error(`malformed escalation record for origin ${opening.originSeq}`)
    }
    out.push({ fromTier: source.fromTier, toTier: source.toTier })
  }
  // The opening itself is one of the escalations: add it unless the log already holds it.
  if (!out.some((e) => e.fromTier === opening.fromTier && e.toTier === opening.toTier)) {
    out.push({ fromTier: opening.fromTier, toTier: opening.toTier })
  }
  return out
}

/**
 * F-3: restore the escalation floor of `opening`'s origin from the durable
 * session log when the in-memory entry is missing or lower than the record
 * (crash/resume between escalation dispatch and the retry round). Never fails
 * open: a malformed record is refused loudly and the caller serves the live
 * selection explicitly.
 *
 * Provider mode (`mode === 'monotonic'`) additionally folds this origin's
 * durable decision serve rows (§4.4-2(c)(iv) RESTART FLOOR PRESERVATION): the
 * recovered floor is max(escalation-chain toTier, the origin's serve-row max).
 * Admission mode passes no serve rows and keeps the strict adjacency read
 * verbatim.
 * @returns the restored floor; undefined after a warn (live selection served).
 */
export function restoreEscalationFloor(
  bookkeeping: EscalationBookkeeping,
  agent: unknown,
  opening: OpeningSource,
  warn: (message: string) => void,
  mode: EscalationChainMode = 'strict',
  serveRows?: readonly ServeRowEvidence[],
): number | undefined {
  const serveFloor = originServeFloor(serveRows, opening.originSeq)
  const recorded = bookkeeping.floorFor(opening.originSeq)
  if (recorded !== undefined && recorded >= opening.toTier) {
    // The durable chain adds nothing; the serve-row fold still applies (a
    // climb-above-max serve wrote no escalation row — §4.4-2(c)(iv)).
    if (serveFloor !== undefined && serveFloor > recorded) {
      try {
        bookkeeping.recordFloor(opening.originSeq, serveFloor)
      } catch (error) {
        warn(`moa: cannot restore the escalation floor for origin ${opening.originSeq} (${error instanceof Error ? error.message : String(error)}); serving the live selection`)
        return undefined
      }
    }
    return bookkeeping.floorFor(opening.originSeq)
  }
  try {
    bookkeeping.restoreFromEscalations(opening.originSeq, durableEscalations(agent, opening), mode)
  } catch (error) {
    warn(`moa: cannot restore the escalation floor for origin ${opening.originSeq} (${error instanceof Error ? error.message : String(error)}); serving the live selection`)
    return undefined
  }
  if (serveFloor !== undefined) {
    const current = bookkeeping.floorFor(opening.originSeq)
    if (current === undefined || serveFloor > current) {
      try {
        bookkeeping.recordFloor(opening.originSeq, serveFloor)
      } catch (error) {
        warn(`moa: cannot restore the escalation floor for origin ${opening.originSeq} (${error instanceof Error ? error.message : String(error)}); serving the live selection`)
        return undefined
      }
    }
  }
  return bookkeeping.floorFor(opening.originSeq)
}
