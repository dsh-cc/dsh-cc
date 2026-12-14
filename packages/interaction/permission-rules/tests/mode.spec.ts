import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { KNOWN_SESSION_EVENT_TYPES, SessionId } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import {
  foldPermissionMode,
  foldResumeSandbox,
  setPermissionMode,
} from '../src/mode.ts'

async function session(): Promise<Session> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, { id: SessionId(`mode-${Math.random()}`) })
}

describe('permission/mode session coupling', () => {
  it('registers permission/mode into KNOWN_SESSION_EVENT_TYPES at module load', () => {
    expect((KNOWN_SESSION_EVENT_TYPES as Set<string>).has('permission/mode')).toBe(true)
  })

  it('folds undefined from an empty log', async () => {
    const sess = await session()
    expect(foldPermissionMode(sess.snapshotEvents())).toBeUndefined()
    expect(foldResumeSandbox(sess.snapshotEvents())).toBeUndefined()
  })

  it('folds the last-written mode (default then acceptEdits wins)', async () => {
    const sess = await session()
    setPermissionMode(sess, 'default')
    setPermissionMode(sess, 'acceptEdits')
    expect(foldPermissionMode(sess.snapshotEvents())).toBe('acceptEdits')
  })

  it('folds through unrelated interleaved events', async () => {
    const sess = await session()
    sess.append('turn/start', { turn: 1 })
    setPermissionMode(sess, 'acceptEdits')
    sess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(foldPermissionMode(sess.snapshotEvents())).toBe('acceptEdits')
  })

  it('appends {mode} without resumeSandbox when none is provided', async () => {
    const sess = await session()
    setPermissionMode(sess, 'auto')
    const event = sess.snapshotEvents()[sess.seq - 1]!
    expect(event.type).toBe('permission/mode')
    expect(event.data).toEqual({ mode: 'auto' })
    expect('resumeSandbox' in event.data).toBe(false)
  })

  it('records resumeSandbox when entering bypassPermissions', async () => {
    const sess = await session()
    setPermissionMode(sess, 'bypassPermissions', 'workspace-write')
    const event = sess.snapshotEvents()[sess.seq - 1]!
    expect(event.data).toEqual({ mode: 'bypassPermissions', resumeSandbox: 'workspace-write' })
  })

  it('foldResumeSandbox returns the most recent bypass event resume even past a later switchable event', async () => {
    const sess = await session()
    setPermissionMode(sess, 'bypassPermissions', 'read-only')
    setPermissionMode(sess, 'acceptEdits')
    expect(foldResumeSandbox(sess.snapshotEvents())).toBe('read-only')
  })

  it('throws for the reserved plan mode', async () => {
    const sess = await session()
    expect(() => setPermissionMode(sess, 'plan' as never)).toThrow(TypeError)
  })

  it('throws for an unknown mode', async () => {
    const sess = await session()
    expect(() => setPermissionMode(sess, 'bogus' as never)).toThrow(TypeError)
  })
})
