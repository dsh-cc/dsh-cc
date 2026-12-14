/**
 * Synchronous detached-Session construction for test fixtures — the harness
 * 0.3.0 replacement for the removed `Session.create(id, seed?, header?)`
 * static. Mirrors the harness's own session-data spec fixture: an
 * `ArraySessionData` bound to a module-level `MemorySessionDataService`,
 * wrapped by `Session.fromData` in create mode. The result appends events and
 * snapshots like the old detached sessions; it never enters a store.
 * @module @dsh-cc/agent-loop-mock/detached-session
 */

import { Context } from '@deepseek-ai/cordis'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'

/** The Memory sessionData service every detached fixture of this module binds. */
const service = new MemorySessionDataService(new Context())

/**
 * Construct a detached Session over an event log, synchronously.
 * @param id - session identity.
 * @param seed - initial events (contiguous from seq 0), or none for an empty log.
 * @param header - optional storage header; defaults to a fresh header for `id`.
 * @returns the writable detached Session.
 */
export function detachedSession(
  id: SessionId,
  seed?: readonly SessionEvent[],
  header?: SessionHeader,
): Session {
  const data: SessionData = new ArraySessionData(
    checkSessionLog(id, header ?? buildSessionHeader(id), [...(seed ?? [])], undefined, 'snapshot'),
    service,
  )
  return Session.fromData(data, { mode: 'create' })
}
