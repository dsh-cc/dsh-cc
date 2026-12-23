/**
 * Isolation session-workspace resolution (Design §2 + the DESIGN-NOTE
 * AMENDMENT: structural reach mirroring hooks-claude-code's
 * session-workspace.ts semantics EXACTLY — projection-first, null ⇒ absent
 * (fail closed), service/key absent ⇒ committed header cwd, NEVER
 * process.cwd()).
 */

import { describe, expect, it } from 'vitest'
import { resolveIsolationWorkspace } from '../src/isolation-session-workspace.ts'
import { makeAgent } from './isolation-rig.ts'

describe('resolveIsolationWorkspace (session-workspace mirror semantics)', () => {
  it('prefers the live workingDirectory projection (mid-flight moves followed)', () => {
    const agent = makeAgent({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => '/live/projected' },
    }, '/committed/header')
    expect(resolveIsolationWorkspace(agent)).toEqual({ workspace: '/live/projected', absent: false })
  })

  it('treats a registered projection state of null as genuinely absent (fail closed)', () => {
    const agent = makeAgent({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => null },
    }, '/committed/header')
    // The header must NOT supersede authoritative absence.
    expect(resolveIsolationWorkspace(agent)).toEqual({ workspace: undefined, absent: true })
  })

  it('falls back to the committed header cwd when the projection key is unregistered (undefined)', () => {
    const agent = makeAgent({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => undefined },
    }, '/committed/header')
    expect(resolveIsolationWorkspace(agent)).toEqual({ workspace: '/committed/header', absent: false })
  })

  it('falls back to the committed header cwd when no workingDirectory service is mounted', () => {
    const agent = makeAgent({}, '/committed/header')
    expect(resolveIsolationWorkspace(agent)).toEqual({ workspace: '/committed/header', absent: false })
  })

  it('falls back to the committed header cwd when the projections service is absent but the directory service is mounted', () => {
    const agent = makeAgent({ workingDirectory: {} }, '/committed/header')
    expect(resolveIsolationWorkspace(agent)).toEqual({ workspace: '/committed/header', absent: false })
  })

  it('falls back to the committed header cwd when service access throws (un-injected realm)', () => {
    const agent = makeAgent({
      get 'workingDirectory'(): never { throw new Error('un-injected') },
    } as never, '/committed/header')
    expect(resolveIsolationWorkspace(agent)).toEqual({ workspace: '/committed/header', absent: false })
  })

  it('is unresolvable (not absent) when nothing records a cwd', () => {
    const agent = makeAgent({}, undefined)
    expect(resolveIsolationWorkspace(agent)).toEqual({ workspace: undefined, absent: false })
  })

  it('never reads process.cwd()', () => {
    // The resolver's only sources are the projection and the header; with
    // neither, the outcome is "unresolvable", never the process directory.
    const agent = makeAgent({}, undefined)
    expect(resolveIsolationWorkspace(agent).workspace).toBeUndefined()
    expect(resolveIsolationWorkspace(agent).workspace).not.toBe(process.cwd())
  })
})
