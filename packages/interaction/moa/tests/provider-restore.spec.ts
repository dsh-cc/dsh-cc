/**
 * Provider-mode escalation chain restore specs (§4.4-2(c)(ii)/§8 S1):
 * provider mode accepts a NON-DECREASING chain (`fromTier` may equal or
 * exceed the previous row's `toTier`); admission mode keeps the strict
 * adjacency check verbatim.
 */

import { describe, expect, it } from 'vitest'
import { restoreEscalationFloor } from '../src/escalation-restore.ts'
import { EscalationBookkeeping } from '../src/state.ts'

const rows = [
  { fromTier: 0, toTier: 1 },
  { fromTier: 2, toTier: 3 },
]

describe('provider-mode monotonic escalation chain acceptance (§4.4-2(c)(ii))', () => {
  it('accepts a non-decreasing chain in provider mode and rebuilds the floor as max over toTier', () => {
    const bookkeeping = new EscalationBookkeeping()
    bookkeeping.restoreFromEscalations(7, rows, 'monotonic')
    expect(bookkeeping.stateFor(7)).toEqual({ tierFloor: 3, retriesUsed: 2 })
    expect(bookkeeping.floorFor(7)).toBe(3)
  })

  it('still rejects the same gap in the default (admission strict) mode', () => {
    const bookkeeping = new EscalationBookkeeping()
    expect(() => bookkeeping.restoreFromEscalations(7, rows)).toThrow(/chain/)
    expect(bookkeeping.stateFor(7)).toBeUndefined()
    // Strict adjacency remains accepted for admission mode.
    bookkeeping.restoreFromEscalations(8, [{ fromTier: 0, toTier: 1 }, { fromTier: 1, toTier: 2 }])
    expect(bookkeeping.stateFor(8)).toEqual({ tierFloor: 2, retriesUsed: 2 })
  })

  it('provider mode still rejects a descending row and malformed records', () => {
    const bookkeeping = new EscalationBookkeeping()
    expect(() => bookkeeping.restoreFromEscalations(9, [{ fromTier: 0, toTier: 2 }, { fromTier: 1, toTier: 3 }], 'monotonic'))
      .toThrow(/chain/)
    expect(bookkeeping.stateFor(9)).toBeUndefined()
    expect(() => bookkeeping.restoreFromEscalations(9, [{ fromTier: 0, toTier: 1 }, { fromTier: 3, toTier: 3 }], 'monotonic'))
      .toThrow(/malformed/)
    expect(() => bookkeeping.restoreFromEscalations(9, [{ fromTier: 0, toTier: 1 }, { fromTier: 4, toTier: 5 }], 'monotonic'))
      .toThrow(/malformed/)
  })

  it('restoreEscalationFloor threads the mode flag: a climb-above chain restores in provider mode only', () => {
    const opening = { kind: 'moa-escalation' as const, originSeq: 7, fromTier: 2, toTier: 3 }
    const agent = {
      session: {
        snapshotEvents: () => [
          { type: 'user/message', data: { source: { kind: 'moa-escalation', originSeq: 7, fromTier: 0, toTier: 1 } } },
          { type: 'user/message', data: { source: { kind: 'moa-escalation', originSeq: 7, fromTier: 2, toTier: 3 } } },
        ],
      },
    }
    const providerBookkeeping = new EscalationBookkeeping()
    const providerWarnings: string[] = []
    expect(restoreEscalationFloor(providerBookkeeping, agent, opening, (m) => providerWarnings.push(m), 'monotonic')).toBe(3)
    expect(providerBookkeeping.stateFor(7)).toEqual({ tierFloor: 3, retriesUsed: 2 })
    expect(providerWarnings).toEqual([])

    const admissionBookkeeping = new EscalationBookkeeping()
    const admissionWarnings: string[] = []
    expect(restoreEscalationFloor(admissionBookkeeping, agent, opening, (m) => admissionWarnings.push(m))).toBeUndefined()
    expect(admissionBookkeeping.stateFor(7)).toBeUndefined()
    expect(admissionWarnings).toHaveLength(1)
  })
})
