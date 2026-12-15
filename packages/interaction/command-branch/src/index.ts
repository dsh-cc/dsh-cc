/**
 * Human-facing `/branch [note]` command: fork the current session into a new
 * child branch and report the child id. Session switching is host-owned, so
 * the command lists the resume entry point (`dsh --resume <childId>`) but does
 * not switch. Accepts an optional note rendered back to the user; the note
 * is not persisted by this command.
 * @module @dsh-cc/command-branch
 */

import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { SessionForkError, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionStore } from '@deepseek-ai/dsh-session-store'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { helpable } from '@dsh-cc/command-usage'
import { formatBranchError, formatBranchSuccess } from './branch.ts'

export const name = 'command-branch'
export const inject = ['commands']

/** Resolve the session store, or undefined when not composed. */
function store(ctx: Context): SessionStore | undefined {
  return ctx.get('sessions') as SessionStore | undefined
}

/**
 * Execute `/branch [note]`: fork the current session through the source data's
 * fork cut, then prepare, enter, and announce the child in the store — the
 * 0.3.0 successor of the removed `SessionStore.fork`.
 */
async function executeBranch(ctx: Context, invocation: CommandInvocation): Promise<CommandResult> {
  const sessions = store(ctx)
  if (sessions === undefined) {
    return { kind: 'success', text: 'No session store is mounted in this composition.' }
  }
  const note = invocation.rawInput.trim()
  let childId: string
  let detach: (() => void) | undefined
  try {
    const source = invocation.agent.session
    const view = source.readonlyView()
    const events = await view.readEvents()
    const last = events.at(-1)
    if (last === undefined) {
      throw new SessionForkError(
        `session "${String(source.id)}" has no events to fork`,
        'INVALID_BOUNDARY',
      )
    }
    childId = `session-${randomUUID()}`
    const data = await view.fork(SessionId(childId), { at: last.seq })
    const child = sessions.prepare(data, { mode: 'create' })
    detach = sessions.enter(child)
    sessions.announce(child)
    detach = undefined
  } catch (error) {
    detach?.()
    return { kind: 'success', text: formatBranchError(String(error)) }
  }
  return { kind: 'success', text: formatBranchSuccess(childId, note) }
}

/**
 * Register the `/branch` command for every composed command adapter.
 * @param ctx - context carrying the command registry.
 */
export function apply(ctx: Context): void {
  ctx.commands.register(helpable({
    name: 'branch',
    description: 'fork the current session into a new child branch',
    input: { hint: '[note]' },
    handler: (invocation: CommandInvocation) => executeBranch(ctx, invocation),
  }))
}
