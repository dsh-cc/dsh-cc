/**
 * Arming state machine for the MAIN agent (design §3.1 truth table; the
 * harness-0.2.2 provenance-r3-final redesign).
 *
 * Pure and synchronous; the live `moa.enabled` read is injected at
 * construction (settings hot-reload: consumers re-read, the machine follows
 * the getter each time).
 *
 * Provenance (r3-final — EXPLICIT signals, NOT pair inference): arming is
 * driven by two write notifications, never by request-pair comparison:
 * - {@link ArmingMachine.noteUserSelection} — called by the driver's `/model`
 *   AND `/effort` write paths: updates the independently tracked
 *   `userBaseSelection` (pair + effort, so a FailOpenServe restore never
 *   resurrects a stale effort), disarms, and RE-ARMS when the pair equals the
 *   boot pair (the model's `ModelSwitchBack` transition).
 * - {@link ArmingMachine.noteMoaSelection} — called by the router's routing
 *   select and the judge's escalation select: records `lastMoaSelection`,
 *   never disarms.
 * The pre-step observation ({@link ArmingMachine.observeTripwire}) is a
 * TRIPWIRE ONLY: a non-moa, non-boot, non-userBase pair reaching a request
 * without a preceding `noteUserSelection` is a bug — it is reported, never
 * silently armed/disarmed around (observation-based arming could let
 * admission routing overwrite an explicit user choice before disarming).
 *
 * §6 precedence (high→low): explicit /model this session > moa routing >
 * boot default.
 *
 * Session keying (§4.6 session-keying inventory, S3): the live fields
 * (`armed`, `reason`, `lastMoa`, `userBase`, `deferredSwitchBack`) are keyed
 * by sessionId. A session-scoped call reads its own bucket when one exists
 * and falls back to the process-default bucket otherwise; the first
 * session-scoped WRITE seeds the bucket from the resolved state, so the
 * single-session admission truth table is byte-identical. The sessionless
 * API stays the process-default bucket; a sessionless `noteUserSelection`
 * (the external `/model` signal, which carries no session) applies to the
 * default bucket AND broadcasts to every existing session bucket — exactly
 * today's process-wide explicit-write semantics. The boot default remains
 * the documented PROCESS-GLOBAL first-wins baseline (runtime-state.ts's
 * deliberate asymmetry: the boot pair is one per process by design).
 *
 * @module
 */

/** A provider+model pair as seen entering the waterfall (pre-override). */
export interface RequestPair {
  provider?: string | undefined
  model?: string | undefined
}

/** A complete selection carried by an explicit write signal (effort included). */
export interface ProvenanceSelection {
  provider: string
  model: string
  reasoningEffort?: string | undefined
}

/** Why the machine disarmed. */
export type DisarmReason = 'explicit-model-switch' | 'resume-unconfirmed'

const same = (a: RequestPair, b: RequestPair): boolean => a.provider === b.provider && a.model === b.model

/** One arming live-state bucket (process default or one session's). */
interface ArmingLive {
  armed: boolean
  reason: DisarmReason | undefined
  lastMoa: ProvenanceSelection | undefined
  userBase: ProvenanceSelection | undefined
  /** A rehydrated user-select awaiting the boot-pair capture for its re-arm check. */
  deferredSwitchBack: boolean
}

function freshLive(): ArmingLive {
  return { armed: false, reason: undefined, lastMoa: undefined, userBase: undefined, deferredSwitchBack: false }
}

/**
 * §3.1 truth table, implementable rows (r3-final: rows 3-5 are signal-driven):
 * - `moa.enabled` false → never armed; arming when disabled does nothing.
 * - enabled + no explicit /model → armed on the main agent (boot default
 *   captured from the first observed genuine pair).
 * - enabled + `noteUserSelection(pair)` with pair ≠ boot default → disarmed
 *   until the pair returns to the boot default.
 * - `noteUserSelection(boot pair)` → re-arms (user returned to "no opinion").
 * - Settings flip enabled→true at runtime → arms at the next validation pass
 *   (`arm()`).
 * - Crash/resume: rehydrated from the routing.jsonl sidecar's last row —
 *   `route`/`escalate` ⇒ `lastMoaSelection` (armed); `user-select` ⇒
 *   `userBaseSelection` with armed = (pair equals boot, deferred until the
 *   boot pair is captured); missing/stale ⇒ unarmed-until-boot-pair
 *   (`resume-unconfirmed`).
 */
export class ArmingMachine {
  private bootDefault: RequestPair | undefined
  private readonly defaultLive: ArmingLive = freshLive()
  private readonly sessions = new Map<string, ArmingLive>()

  constructor(private readonly isEnabled: () => boolean) {}

  /** The bucket a read resolves to: the session's own when it exists, else the default. */
  private readLive(sessionId: string | undefined): ArmingLive {
    if (sessionId === undefined) return this.defaultLive
    return this.sessions.get(sessionId) ?? this.defaultLive
  }

  /** The bucket a write targets: the session's own (seeded from the default), else the default. */
  private writeLive(sessionId: string | undefined): ArmingLive {
    if (sessionId === undefined) return this.defaultLive
    let live = this.sessions.get(sessionId)
    if (live === undefined) {
      live = { ...this.defaultLive }
      this.sessions.set(sessionId, live)
    }
    return live
  }

  /** Called by the wiring slice at mount when `moa.enabled` reads true. */
  arm(sessionId?: string): void {
    if (!this.isEnabled()) return
    // Boot default is captured from the first observed genuine pair, not here.
    if (sessionId === undefined) {
      if (this.defaultLive.reason === undefined) this.defaultLive.armed = true
      // A session bucket cloned while the feature was still unarmed follows
      // the process-level arm (settings hot-reload re-arm).
      for (const live of this.sessions.values()) {
        if (live.reason === undefined) live.armed = true
      }
      return
    }
    const live = this.writeLive(sessionId)
    if (live.reason === undefined) live.armed = true
  }

  /** Seed a bucket's userBase from the captured boot pair + resolve its deferred switch-back. */
  private initializeBase(live: ArmingLive, pair: RequestPair & { reasoningEffort?: string | undefined }): void {
    if (live.userBase === undefined) {
      live.userBase = {
        provider: pair.provider ?? '',
        model: pair.model ?? '',
        ...(pair.reasoningEffort === undefined ? {} : { reasoningEffort: pair.reasoningEffort }),
      }
    }
    if (live.deferredSwitchBack) {
      live.deferredSwitchBack = false
      if (live.userBase !== undefined && this.bootDefault !== undefined && same(live.userBase, this.bootDefault)) {
        live.reason = undefined
        live.armed = true
      }
    }
  }

  /**
   * First-wins boot-baseline capture (effective-model-truth design §5.2
   * part 1): the first non-undefined pair wins, never overwritten.
   * UNCONDITIONAL — runs regardless of `moa.enabled` so a ship-dark session
   * that later enables still shares one baseline. Also first-wins the
   * `userBaseSelection` (absent any explicit signal the boot pair IS the
   * user's pair) and resolves a deferred rehydrated switch-back check.
   * Callers must never feed moa's own writes here (the tripwire helpers
   * filter them).
   */
  noteBootPair(pair: (RequestPair & { reasoningEffort?: string | undefined }) | undefined, sessionId?: string): void {
    if (pair === undefined || pair.model === undefined) return
    if (this.bootDefault !== undefined) return
    this.bootDefault = { provider: pair.provider, model: pair.model }
    this.initializeBase(this.defaultLive, pair)
    for (const live of this.sessions.values()) this.initializeBase(live, pair)
    // A bucket written before the boot capture (session-scoped signal first)
    // is seeded too — the writeLive clone of a bare default carries no base.
    if (sessionId !== undefined) this.initializeBase(this.writeLive(sessionId), pair)
  }

  /** One explicit user write applied to a bucket. */
  private applyUserSelection(live: ArmingLive, selection: ProvenanceSelection): void {
    live.userBase = { ...selection }
    if (this.bootDefault !== undefined && same(selection, this.bootDefault)) {
      live.reason = undefined
      live.armed = true
      return
    }
    live.armed = false
    live.reason = 'explicit-model-switch'
  }

  /**
   * Explicit USER write signal (r3-final): `/model` AND `/effort` paths call
   * this with the pair they just selected — regardless of the pair value,
   * which dissolves the same-tier ambiguity by construction. Updates
   * `userBaseSelection` (effort included — a stale effort must not ride a
   * later FailOpenServe restore), disarms, and re-arms on the boot pair
   * (`ModelSwitchBack`). With the boot pair still unknown, the write itself
   * proves the user left whatever default they had: disarm.
   *
   * The external signal carries no session: a sessionless call is the
   * process-wide explicit write (default bucket + every existing session
   * bucket). A session-scoped call addresses its own bucket only.
   */
  noteUserSelection(selection: ProvenanceSelection, sessionId?: string): void {
    if (sessionId === undefined) {
      this.applyUserSelection(this.defaultLive, selection)
      for (const live of this.sessions.values()) this.applyUserSelection(live, selection)
      return
    }
    this.applyUserSelection(this.writeLive(sessionId), selection)
  }

  /**
   * Explicit MOA write signal: the router's routing select and the judge's
   * escalation select record the pair here. NEVER disarms; the tripwire
   * treats this pair as moa-authored.
   */
  noteMoaSelection(selection: ProvenanceSelection, sessionId?: string): void {
    this.writeLive(sessionId).lastMoa = { ...selection }
  }

  /**
   * TRIPWIRE-ONLY observation (r3-final): observes one pair reaching a
   * request path. Never mutates arming state beyond the first-wins boot
   * baseline (skipped for moa's own writes — a routed pair must not become
   * "boot"). Returns a violation message when the pair is non-moa, non-boot,
   * and lacks a preceding `noteUserSelection` — a wiring bug, reported by
   * the caller; undefined when the pair is accounted for (or the boot pair
   * is not yet known and the write could be moa's first).
   */
  observeTripwire(pair: RequestPair, sessionId?: string): string | undefined {
    if (pair.model === undefined) return undefined
    const live = this.readLive(sessionId)
    const isMoa = live.lastMoa !== undefined && same(pair, live.lastMoa)
    if (!isMoa) this.noteBootPair(pair, sessionId)
    if (isMoa) return undefined
    if (this.bootDefault === undefined) return undefined
    if (same(pair, this.bootDefault)) return undefined
    if (live.userBase !== undefined && same(pair, live.userBase)) return undefined
    return (
      `moa tripwire: selection ${pair.provider ?? '?'}/${pair.model} reached a request without a preceding `
      + 'noteUserSelection — an explicit user write bypassed the notification seam'
    )
  }

  /**
   * Resume rehydration (D3.2 provenance): apply the routing.jsonl sidecar's
   * LAST row — already freshness-checked by the caller against the session's
   * durable `model/selection` state. `route`/`escalate` ⇒ `lastMoaSelection`
   * (armed); `user-select` ⇒ `userBaseSelection` with armed = (pair equals
   * the boot pair — deferred via the next boot capture when the boot pair is
   * not yet known); missing-file/stale-check-failure ⇒ conservative
   * unarmed-until-boot-pair. Run at most once per session.
   */
  rehydrateFromSidecar(row:
    | { kind: 'route' | 'escalate'; selection: ProvenanceSelection }
    | { kind: 'user-select'; selection: ProvenanceSelection }
    | undefined, sessionId?: string): void {
    const live = this.writeLive(sessionId)
    if (row === undefined) {
      live.armed = false
      live.reason = 'resume-unconfirmed'
      return
    }
    if (row.kind === 'user-select') {
      live.userBase = { ...row.selection }
      if (this.bootDefault === undefined) {
        // The boot pair arrives with the first genuine observation; the
        // switch-back check defers to that capture (ModelSwitchBack
        // survives restart).
        live.deferredSwitchBack = true
        live.armed = false
        live.reason = 'resume-unconfirmed'
      } else if (same(row.selection, this.bootDefault)) {
        live.reason = undefined
        live.armed = true
        live.deferredSwitchBack = false
      } else {
        live.armed = false
        live.reason = 'explicit-model-switch'
        live.deferredSwitchBack = false
      }
      return
    }
    // route/escalate: the durable selection IS moa's last write.
    live.lastMoa = { ...row.selection }
    live.reason = undefined
    live.armed = true
    live.deferredSwitchBack = false
  }

  isArmed(sessionId?: string): boolean {
    return this.readLive(sessionId).armed && this.isEnabled()
  }

  disarmReason(sessionId?: string): DisarmReason | undefined {
    return this.readLive(sessionId).reason
  }

  /** The captured boot-default pair (test/wiring introspection). */
  getBootDefaultModel(): RequestPair | undefined {
    return this.bootDefault === undefined ? undefined : { ...this.bootDefault }
  }

  /** moa's last recorded write, or undefined (tripwire filter input). */
  lastMoaSelection(sessionId?: string): ProvenanceSelection | undefined {
    const lastMoa = this.readLive(sessionId).lastMoa
    return lastMoa === undefined ? undefined : { ...lastMoa }
  }

  /**
   * The independently tracked user/base selection (FailOpenServe restore
   * target): the latest explicit user write, the rehydrated user-select row,
   * or the boot-pair first-wins initialization.
   */
  userBaseSelection(sessionId?: string): ProvenanceSelection | undefined {
    const userBase = this.readLive(sessionId).userBase
    return userBase === undefined ? undefined : { ...userBase }
  }
}
