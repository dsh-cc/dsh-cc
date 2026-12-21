/**
 * `discoveryWorkspace: live'` (design 2026-12-20-web-cc-mode-preset §5):
 * - the resolution helper reads ONE non-coalescing live workspace from the
 *   session's committed `workingDirectory` projection, with `null` as
 *   authoritative absence and the header as the legacy-realm fallback —
 *   never `header.cwd ?? process.cwd()`;
 * - the AgentRegistry bounds the project layer's upward ascent at the
 *   resolved workspace root, so a NESTED workspace with no local agents and
 *   a poisoned ancestor never inherits that ancestor's definitions (a
 *   same-name test alone can pass with a nearer definition — this fixture
 *   has none, which is exactly the leak the design called out).
 */
import { describe, expect, it, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { resolveLiveDiscoveryWorkspace } from '../src/discovery-workspace.ts'
import { AgentRegistry } from '../src/registry.ts'

const tmpRoots: string[] = []
afterEach(() => {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function freshDir(...parts: string[]): string {
  const base = mkdtempSync(join(tmpdir(), 'discovery-workspace-'))
  tmpRoots.push(base)
  const dir = join(base, ...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeAgentFile(dir: string, name: string, description: string): void {
  const agents = join(dir, '.claude', 'agents')
  mkdirSync(agents, { recursive: true })
  writeFileSync(join(agents, `${name}.md`), `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}.\n`, 'utf8')
}

/** A ctx duck exposing exactly the named services. */
function ctxWith(services: Record<string, unknown>): Context {
  return { get: (key: string) => services[key] } as unknown as Context
}

describe('resolveLiveDiscoveryWorkspace', () => {
  function agentAt(cwd: string | undefined, sessionId = 's1'): Agent {
    return {
      id: 'a1',
      session: { header: { id: sessionId, ...(cwd === undefined ? {} : { cwd }) } },
    } as unknown as Agent
  }

  /** A fake projections service: the `workingDirectory` projection state per session id. */
  function projectionsWith(map: Record<string, string | null>): unknown {
    const sessions = new Map<string, unknown>(Object.entries(map))
    return {
      stateOf(session: { header: { id?: string } }, key: string) {
        if (key !== 'workingDirectory') return undefined
        const id = session.header.id
        return id !== undefined && sessions.has(id) ? sessions.get(id) : undefined
      },
    }
  }

  it('legacy mode (config absent): header cwd, then the process cwd — byte-identical to today', () => {
    expect(resolveLiveDiscoveryWorkspace(ctxWith({}), agentAt('/w1'), false)).toEqual({ cwd: '/w1', absent: false })
    const cwdless = resolveLiveDiscoveryWorkspace(ctxWith({}), agentAt(undefined), false)
    expect(cwdless.cwd).toBe(process.cwd())
    expect(cwdless.absent).toBe(false)
  })

  it('live: the projection string wins over the (stale) header — a moved session follows', () => {
    const ctx = ctxWith({
      workingDirectory: {},
      sessionProjections: projectionsWith({ s1: '/moved' }),
    })
    expect(resolveLiveDiscoveryWorkspace(ctx, agentAt('/original'), true)).toEqual({ cwd: '/moved', absent: false })
  })

  it('live: a null projection is AUTHORITATIVE absence — the header must not supersede it', () => {
    const ctx = ctxWith({
      workingDirectory: {},
      sessionProjections: projectionsWith({ s1: null }),
    })
    expect(resolveLiveDiscoveryWorkspace(ctx, agentAt('/original'), true)).toEqual({ cwd: undefined, absent: true })
  })

  it('live: an unregistered projection key falls back to the header (legacy realms keep behavior)', () => {
    const ctx = ctxWith({
      workingDirectory: {},
      // Real registry behavior for a session with no recorded fold.
      sessionProjections: projectionsWith({}),
    })
    expect(resolveLiveDiscoveryWorkspace(ctx, agentAt('/original'), true)).toEqual({ cwd: '/original', absent: false })
  })

  it('live with no workingDirectory service at all: header fallback; no header at all is absence', () => {
    expect(resolveLiveDiscoveryWorkspace(ctxWith({}), agentAt('/original'), true)).toEqual({ cwd: '/original', absent: false })
    expect(resolveLiveDiscoveryWorkspace(ctxWith({}), agentAt(undefined), true)).toEqual({ cwd: undefined, absent: true })
  })

  it('live never coalesces to the process cwd — the absent session resolves nothing', () => {
    // The header is empty AND the service says null: on web there is no
    // fourth fallback. `process.cwd()` here would be THE launch-directory
    // leak the design is fixing.
    const ctx = ctxWith({
      workingDirectory: {},
      sessionProjections: projectionsWith({ s1: null }),
    })
    const resolved = resolveLiveDiscoveryWorkspace(ctx, agentAt(undefined), true)
    expect(resolved.cwd).toBeUndefined()
    expect(resolved.absent).toBe(true)
  })
})

describe('AgentRegistry project-ascent bound (discoveryWorkspace: live)', () => {
  it('a NESTED workspace with no local agents never lists a poisoned ancestor (no nearer definition exists)', async () => {
    // ancestor/.claude/agents/poisoned-agent — the launch-dir stand-in.
    const ancestor = freshDir('ancestor')
    writeAgentFile(ancestor, 'poisoned', 'ancestor definition (launch dir)')
    // nested has NO .claude/agents of its own — the exact hole a same-name
    // fixture would mask.
    const nested = join(ancestor, 'nested', 'deeper')
    mkdirSync(nested, { recursive: true })
    const userDir = freshDir('user-home', '.claude', 'agents')
    writeAgentFile(join(userDir, '..', '..'), 'user-agent', 'user layer definition')

    const live = new AgentRegistry({ discoveryWorkspace: 'live', userDir })
    const liveList = await live.list(nested)
    expect(liveList.map(d => d.agentType)).not.toContain('poisoned')
    // The user leg keeps its own root: it is NOT bounded away.
    expect(liveList.map(d => d.agentType)).toContain('user-agent')

    // TUI control (absent config): today's walk to the filesystem root DOES
    // inherit the poisoned ancestor — the exact behavior 'live' turns off.
    const legacy = new AgentRegistry({ userDir })
    const legacyList = await legacy.list(nested)
    expect(legacyList.map(d => d.agentType)).toContain('poisoned')
  })

  it('a workspace with its OWN nearby agents still resolves them, and its parent is not walked past the bound', async () => {
    const ancestor = freshDir('ancestor')
    writeAgentFile(ancestor, 'ancestor-def', 'ancestor definition')
    writeAgentFile(ancestor, 'shadowed', 'ancestor copy')
    const nested = join(ancestor, 'nested')
    mkdirSync(nested, { recursive: true })
    writeAgentFile(nested, 'local-def', 'nested definition')
    writeAgentFile(nested, 'shadowed', 'nested copy')

    const userDir = freshDir('user-home', '.claude', 'agents')
    const live = new AgentRegistry({ discoveryWorkspace: 'live', userDir })
    const list = await live.list(nested)
    const types = list.map(d => d.agentType)
    expect(types).toContain('local-def')
    expect(types).not.toContain('ancestor-def')
    // The nearer definition wins the name (typed identical, content differs).
    expect(list.find(d => d.agentType === 'shadowed')!.whenToUse).toBe('nested copy')
  })

  it('the bound treats the workspace ROOT itself as in-scope (its own .claude/agents is read)', async () => {
    const ws = freshDir('ws')
    writeAgentFile(ws, 'root-def', 'root definition')
    const userDir = freshDir('user-home', '.claude', 'agents')
    const live = new AgentRegistry({ discoveryWorkspace: 'live', userDir })
    expect((await live.list(ws)).map(d => d.agentType)).toContain('root-def')
  })
})
