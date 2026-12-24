/**
 * Purpose-skip pin (§4.8, S4): cache-health's record site skips the moa
 * provider-form inner forward (`purpose: 'moa-forward'`) — the outer moa
 * request is the one physical stream this consumer records. Admission-mode /
 * ordinary counting is untouched.
 */

import { describe, expect, it } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { observeRequest } from '@dsh-cc/cache-health'
import { PrefixTracker } from '@dsh-cc/cache-health/tracker'
import type { SessionId } from '@deepseek-ai/dsh-session'

function options(sessionId: string, purpose?: string): GenerateOptions {
  return {
    provider: 'moa',
    model: 'moa',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as GenerateOptions['messages'],
    ...(purpose === undefined ? {} : { purpose: purpose as never }),
    sessionId: sessionId as GenerateOptions['sessionId'],
  } as GenerateOptions
}

function rig() {
  const rows: { projectKey: string; sessionId: string; row: unknown }[] = []
  const session = {
    id: 's1' as SessionId,
    header: { cwd: '/tmp/cache-health-purpose' },
    snapshotEvents: () => [],
  }
  const deps = {
    sessions: { get: (id: SessionId) => (id === 's1' ? session : undefined) },
    ledger: {
      append: (projectKey: string, sessionId: string, row: unknown) => {
        rows.push({ projectKey, sessionId, row })
      },
    },
    tracker: new PrefixTracker(),
    warn: () => undefined,
  }
  return { deps, rows }
}

describe('cache-health purpose skip (§4.8)', () => {
  it('skips the moa provider-form inner forward (purpose moa-forward)', () => {
    const { deps, rows } = rig()
    observeRequest(deps as never, options('s1', 'moa-forward'))
    expect(rows).toHaveLength(0)
  })

  it('still records the outer main-loop request (no purpose) once', () => {
    const { deps, rows } = rig()
    observeRequest(deps as never, options('s1'))
    expect(rows).toHaveLength(1)
    expect((rows[0]?.row as { provider?: string }).provider).toBe('moa')
  })

  it('keeps the pre-existing auxiliary skips unchanged', () => {
    const { deps, rows } = rig()
    observeRequest(deps as never, options('s1', 'compaction'))
    observeRequest(deps as never, options('s1', 'session-title'))
    expect(rows).toHaveLength(0)
  })
})
