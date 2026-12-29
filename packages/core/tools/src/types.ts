/**
 * Durable Tool event vocabulary shared with type-only consumers.
 *
 * `cc-executor.ts` appends `tool/code-dispatch-start` / `tool/code-dispatch`
 * rows into the session log. The jsonl persistence backend refuses to reopen
 * any session that contains an event type outside `KNOWN_SESSION_EVENT_TYPES`
 * (SessionFormatUnsupportedError on open(read|write)), so both types MUST be
 * registered into the live set at module load — the same idiom as
 * `@dsh-cc/session-cwd` / `@dsh-cc/completion-gate`. Without this, any session
 * that ran a `run_code` program with a nested dispatch becomes permanently
 * unresumable. The registration is an unconditional module-load side effect,
 * and the type strings must never be renamed.
 *
 * @module @dsh-cc/tools/types
 */

import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** One sub-dispatch STARTING inside a `run_code` program. */
export const CODE_DISPATCH_START_EVENT = 'tool/code-dispatch-start'

/** One sub-dispatch SETTLING inside a `run_code` program. */
export const CODE_DISPATCH_EVENT = 'tool/code-dispatch'

/** Payload recorded when one nested Code Mode Tool dispatch starts. */
export interface CodeDispatchStartEventData {
  rootCallId: ToolCallId
  parentCallId: ToolCallId
  subCallId: ToolCallId
  name: string
  arguments: unknown
}

/** Payload recorded when one nested Code Mode Tool dispatch settles. */
export interface CodeDispatchEventData extends CodeDispatchStartEventData {
  isError: boolean
  content: ContentBlock[]
  /** Replayable tool-owned presentation metadata, separate from model content. */
  meta?: JsonValue
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One sub-dispatch STARTING inside a `run_code` program: the parent
     * `run_code` call id, the deterministic sub-call id (`<parent>:code:<n>`,
     * numbered in submission order), and the tool `name` with its
     * JSON-normalized `arguments` — the exact value dispatched, normalized
     * BEFORE dispatch, so this append can never fail on payload shape.
     * Appended when the scheduler actually starts the call (not at
     * submission), so a start means the tool body pipeline was entered; a
     * call abandoned in the queue logs nothing. Log-only: `deriveMessages()`
     * ignores it; UIs use it for live per-sub-call running state and pair it
     * with `tool/code-dispatch` by `subCallId` (timing = the two events'
     * `time` fields).
     */
    'tool/code-dispatch-start': CodeDispatchStartEventData
    /**
     * One bridged sub-dispatch SETTLING: the pairing ids (matching the
     * `tool/code-dispatch-start` with the same `subCallId`), the tool `name`
     * with the same JSON-normalized `arguments`, and the sub-call's complete
     * model-facing outcome in `tool/result`'s own vocabulary
     * (`content` + `isError`), so UIs render a sub-call through the exact
     * code path that renders a native call. Every started sub-call settles
     * with exactly one of these (abort included: the aborted pipeline result
     * is an `isError` outcome).
     * Log-only: `deriveMessages()` ignores it, so sub-calls never re-enter
     * model context; persistence and UIs get every call. Appended inside the
     * parent `run_code`'s execution (the bridge drains in-flight dispatches
     * before returning), so its execution-enclosure relation holds by
     * construction.
     */
    'tool/code-dispatch': CodeDispatchEventData
  }
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /** Tool availability changes supplied by the tool registry. */
    'tool-registry': { kind: 'tool-registry' }
  }
}

// The set is typed ReadonlySet but is a live Set — same registration idiom as
// session-cwd; see the module doc for why this must stay unconditional.
for (const type of [CODE_DISPATCH_START_EVENT, CODE_DISPATCH_EVENT]) {
  ;(KNOWN_SESSION_EVENT_TYPES as Set<string>).add(type)
}
