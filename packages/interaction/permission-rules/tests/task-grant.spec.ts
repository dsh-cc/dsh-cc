import { describe, expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { KNOWN_SESSION_EVENT_TYPES, SessionId } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@dsh-cc/tools'
import { TaskGrants } from '../src/task-grant-service.ts'
import {
  TASK_GRANT_EVENT,
  TaskGrantStore,
  appendTaskGrantEvent,
  buildTaskGrant,
  descriptorFromJson,
  foldTaskGrants,
  validateDescriptor,
  type TaskGrant,
} from '../src/task-grant.ts'

async function session(id = `grant-${Math.random()}`): Promise<Session> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, { id: SessionId(id) })
}

/** A validated capability face with overridable fields. */
function face(overrides: Record<string, unknown> = {}) {
  return validateDescriptor({
    rules: ['Bash(git add)', 'Bash(git commit)'],
    tools: ['argument.*'],
    writePaths: ['docs/vwa-reports/', '.dsh/vwa/batches/b1/'],
    sandboxEscalation: true,
    ...overrides,
  } as never)
}

function grant(overrides: Partial<TaskGrant> = {}): TaskGrant {
  return {
    ...buildTaskGrant({ root: '/work', branch: 'task-grant-chain', goalId: null, face: face() }),
    ...overrides,
  }
}

describe('task grant object + validator (§3.2)', () => {
  it('registers permission/task-grant into KNOWN_SESSION_EVENT_TYPES at module load', () => {
    expect((KNOWN_SESSION_EVENT_TYPES as Set<string>).has(TASK_GRANT_EVENT)).toBe(true)
  })

  it('derives a grant_ id, user provenance, session-end expiry and the conditional contentScope default', () => {
    const built = grant()
    expect(built.grantId.startsWith('grant_')).toBe(true)
    expect(built.createdBy).toBe('user')
    expect(built.expires).toEqual({ kind: 'session-end' })
    expect(built.modeCeiling).toBe('workspace-write')
    expect(built.contentScope).toBe('tracked-md-only')
  })

  it('goal-linked grants expire on goal-complete', () => {
    const built = buildTaskGrant({ root: '/work', branch: 'b', goalId: 'goal-1', face: face() })
    expect(built.expires).toEqual({ kind: 'goal-complete', goalId: 'goal-1' })
  })

  it('contentScope defaults to any when escalation is off (or no git write rule is granted)', () => {
    expect(face({ sandboxEscalation: false }).contentScope).toBe('any')
    expect(face({ rules: ['Bash(echo)'] }).contentScope).toBe('any')
  })

  it('writePaths reject authoritative VWA state and accept the batches subtree', () => {
    expect(() => face({ writePaths: ['.dsh/vwa/prj_1/adjudications.json'] })).toThrow(/authoritative VWA state/)
    expect(() => face({ writePaths: ['.dsh/vwa/current-project.json'] })).toThrow(/authoritative VWA state/)
    expect(face({ writePaths: ['.dsh/vwa/batches/b1/'] }).writePaths).toEqual(['.dsh/vwa/batches/b1'])
  })

  it('writePaths reject absolute paths and root escapes', () => {
    expect(() => face({ writePaths: ['/etc/passwd'] })).toThrow(/root-relative/)
    expect(() => face({ writePaths: ['../outside'] })).toThrow(/escapes the workspace root/)
  })

  it('rules reject whole-tool bash rules, wildcards, ":*" forms and git config overrides', () => {
    expect(() => face({ rules: ['Bash'] })).toThrow(/whole-tool/)
    expect(() => face({ rules: ['Bash(git *)'] })).toThrow(/wildcard/)
    expect(() => face({ rules: ['Bash(git push:*)'] })).toThrow(/colon-prefix/)
    expect(() => face({ rules: ['Bash(git -c user.name=x commit)'] })).toThrow(/overrides git config/)
    expect(() => face({ rules: ['Bash(git --config-env=a=b commit)'] })).toThrow(/overrides git config/)
  })

  it('tools accept exact names and prefix.* but reject bare wildcards', () => {
    expect(face({ tools: ['mcp__argument__review', 'argument.*'] }).tools).toEqual(['mcp__argument__review', 'argument.*'])
    expect(() => face({ tools: ['argument*'] })).toThrow(/exact tool name or "prefix\.\*"/)
  })

  it('descriptorFromJson rejects host-derived and unknown keys', () => {
    expect(() => descriptorFromJson({ rules: [], tools: [], writePaths: [], sandboxEscalation: true, root: '/evil' }))
      .toThrow(/host-derived/)
  })

  it('a descriptor-declared danger-full-access ceiling and explicit any contentScope survive validation', () => {
    const built = face({ modeCeiling: 'danger-full-access', contentScope: 'any' })
    expect(built.modeCeiling).toBe('danger-full-access')
    expect(built.contentScope).toBe('any')
  })
})

describe('task grant storage + lifecycle (§3.2/§3.3)', () => {
  it('folds created grants and drops exactly the revoked grantId (never a wipe-all)', async () => {
    const sess = await session()
    const first = grant()
    const second = grant()
    appendTaskGrantEvent(sess, { grant: first, timestamp: Date.now() })
    appendTaskGrantEvent(sess, { grant: second, timestamp: Date.now() })
    appendTaskGrantEvent(sess, { cleared: first.grantId, reason: 'manual', timestamp: Date.now() })
    expect(foldTaskGrants(sess.snapshotEvents()).map(entry => entry.grantId)).toEqual([second.grantId])
  })

  it('the store seeds once from the session log (resume folding) and is session-scoped', async () => {
    const sess = await session()
    const built = grant()
    appendTaskGrantEvent(sess, { grant: built, timestamp: Date.now() })
    const store = new TaskGrantStore()
    const id = String(sess.id)
    expect(store.of(id, () => sess.snapshotEvents()).map(entry => entry.grantId)).toEqual([built.grantId])
    expect(store.byId(id, () => sess.snapshotEvents(), built.grantId)?.root).toBe('/work')
    expect(store.anyActive('another-session')).toBe(false)
    expect(store.of('another-session', () => [])).toHaveLength(0)
  })

  it('add/remove maintain the live set and report whether a revoke hit', async () => {
    const sess = await session()
    const built = grant()
    const store = new TaskGrantStore()
    const id = String(sess.id)
    store.add(id, () => sess.snapshotEvents(), built)
    expect(store.anyActive(id)).toBe(true)
    expect(store.remove(id, () => sess.snapshotEvents(), 'grant_missing')).toBe(false)
    expect(store.remove(id, () => sess.snapshotEvents(), built.grantId)).toBe(true)
    expect(store.anyActive(id)).toBe(false)
  })

  it('a cleared record never resurrects grants folded before it (replay idempotence)', async () => {
    const sess = await session()
    const built = grant()
    appendTaskGrantEvent(sess, { grant: built, timestamp: 1 })
    appendTaskGrantEvent(sess, { cleared: built.grantId, reason: 'manual', timestamp: 2 })
    appendTaskGrantEvent(sess, { cleared: built.grantId, reason: 'manual', timestamp: 3 })
    expect(foldTaskGrants(sess.snapshotEvents())).toHaveLength(0)
  })

  /**
   * F-11: grants persist a canonical root (hostFacts normalizes at creation),
   * so a resumed session re-folding its log still matches when `workspaceOf`
   * returns a canonicalized path while the session header carries the raw
   * spelling (macOS `/var` vs `/private/var`).
   */
  it('a resumed grant matches a canonicalized workspace over a raw header spelling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grant-resume-'))
    try {
      const canonical = realpathSync(dir)
      const dataCtx = new Context()
      await dataCtx.plugin(MemorySessionDataService)
      const sess = await createUnpublishedSession(dataCtx, { id: SessionId('grant-resume'), meta: { cwd: dir } })
      const persisted = grant({ root: canonical })
      appendTaskGrantEvent(sess, { grant: persisted, timestamp: Date.now() })
      // A fresh instance: nothing carried in memory, the log is the only source.
      const grants = new TaskGrants({
        bashToolName: 'Bash',
        fileEditTools: new Set(),
        workspaceOf: () => dir,
        activeGoalIdOfSession: () => null,
      })
      const agent = { id: 'agent', session: sess } as unknown as Agent
      const exec = {
        token: Symbol(), name: 'Bash', callId: 'c', agent,
        signal: new AbortController().signal,
        arguments: { command: 'git add a.md' },
      } as unknown as ToolExecution
      const decided = { decision: { kind: 'passthrough' }, risk: { level: 'LOW', reasons: [] }, mode: 'auto', isReadOnly: false } as const
      expect(grants.match(decided, exec)?.grantId).toBe(persisted.grantId)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** A well-formed `prj_<uuid>` segment: the drafts carve-out is keyed on it (§3.2). */
const DRAFT_PROJECT = 'prj_11111111-1111-4111-8111-111111111111'
const OTHER_PROJECT = 'prj_22222222-2222-4222-8222-222222222222'

describe('§3.2/§3.3 writePaths drafts carve-out (descriptor validation)', () => {
  it('accepts a drafts prefix whose project segment is a well-formed prj_<uuid>', () => {
    expect(face({ writePaths: [`.dsh/vwa/${DRAFT_PROJECT}/drafts`] }).writePaths)
      .toEqual([`.dsh/vwa/${DRAFT_PROJECT}/drafts`])
    // Trailing slash is normalized away, exactly like every other writePath.
    expect(face({ writePaths: [`.dsh/vwa/${DRAFT_PROJECT}/drafts/`] }).writePaths)
      .toEqual([`.dsh/vwa/${DRAFT_PROJECT}/drafts`])
    expect(face({ writePaths: [`.dsh/vwa/${OTHER_PROJECT}/drafts`] }).writePaths)
      .toEqual([`.dsh/vwa/${OTHER_PROJECT}/drafts`])
  })

  it('still rejects the ancestor prefixes .dsh/vwa and .dsh/vwa/<projectId>', () => {
    // `.dsh` itself is not state-shaped lexically; the proposal gate rejects it
    // for COVERING the state root (task-grant-descriptor-path.spec.ts).
    for (const ancestor of ['.dsh/vwa', '.dsh/vwa/', `.dsh/vwa/${DRAFT_PROJECT}`, `.dsh/vwa/${DRAFT_PROJECT}/`]) {
      expect(() => face({ writePaths: [ancestor] }), ancestor).toThrow(/authoritative VWA state/)
    }
    expect(face({ writePaths: ['.dsh'] }).writePaths).toEqual(['.dsh'])
  })

  it('rejects drafts-looking prefixes whose project segment is not prj_<uuid>', () => {
    for (const bad of [
      '.dsh/vwa/prj_1/drafts',
      '.dsh/vwa/prj_x/drafts',
      `.dsh/vwa/${DRAFT_PROJECT}/drafts-evil`,
      `.dsh/vwa/${DRAFT_PROJECT}/reports`,
      '.dsh/vwa/drafts',
    ]) {
      expect(() => face({ writePaths: [bad] }), bad).toThrow(/authoritative VWA state/)
    }
  })

  it('the rejection message names both carve-outs', () => {
    expect(() => face({ writePaths: ['.dsh/vwa'] })).toThrow(/\.dsh\/vwa\/batches\/\*\*/)
    expect(() => face({ writePaths: ['.dsh/vwa'] })).toThrow(/drafts/)
  })
})
