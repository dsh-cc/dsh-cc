/**
 * Shared pin write for the two dispatch lanes (design §4.5 crash consistency:
 * the pin is written BEFORE the child creation call).
 *
 * Both lanes build the same record from the same request; only the dispatch
 * tier differs. Factoring it here keeps the workspace rule (`pinWorkspaceOf`)
 * and the write in one place, so a lane cannot silently record a different
 * workspace than it spawns in.
 *
 * @module @dsh-cc/subagent-task/pin-write
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AgentDefinition } from '@dsh-cc/claude-code-agents'
import { cwdOf } from '@dsh-cc/memory'
import { PIN_NO_WORKSPACE_SKIP, pinWorkspaceOf } from './discovery-workspace.ts'
import type { SpawnPinCapture } from './resume-capture.ts'

/** The workspace-bearing slice of a dispatch request the pin reads. */
interface PinRequest {
  readonly cwd?: string
  readonly captureWorkspace?: string | null
  readonly autoReleaseMs?: number
  readonly captureToolFilter?: unknown
  readonly composition?: { readonly persona?: unknown }
}

export interface PinWriteParams {
  readonly capture: SpawnPinCapture
  readonly parent: Agent
  readonly request: PinRequest
  readonly label: string
  readonly childId: string
  readonly definition: AgentDefinition | undefined
  readonly selector: unknown
  readonly tier: 'foreground' | 'background'
}

/**
 * Write one spawn pin.
 * @returns the capture warning, or `undefined` when the pin landed.
 */
export async function writeSpawnPin(params: PinWriteParams): Promise<string | undefined> {
  const { capture, parent, request } = params
  const pinCwd = pinWorkspaceOf(request, parent, cwdOf)
  if (pinCwd === undefined) return PIN_NO_WORKSPACE_SKIP
  const filter = request.captureToolFilter as { toolFilter?: unknown } | undefined
  return capture.write({
    parentSessionId: parent.id,
    label: params.label,
    childId: params.childId,
    definition: params.definition,
    selector: params.selector,
    parentRoute: { ...parent.options, ...(parent.model?.current?.() ?? {}) },
    ...(filter !== undefined ? { toolFilter: filter } : {}),
    ...(request.composition?.persona !== undefined ? { persona: request.composition.persona } : {}),
    cwd: pinCwd,
    dispatchTier: params.tier,
    ...(request.autoReleaseMs !== undefined ? { autoReleaseMs: request.autoReleaseMs } : {}),
  } as never)
}
