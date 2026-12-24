/**
 * Layer B binding proof, workspace-key canonicalization, and per-tool schema
 * fingerprinting for workspace-isolated MCP servers
 * (docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §3 Layer B, §5).
 *
 * The binding proof is the affirmative check that closes "handshake + tool
 * list looks fine while the binding is wrong": a child's `initial_instructions`
 * tool must return an `<active-project>` element whose path, realpath-resolved,
 * equals the (realpath-canonicalized) workspace key. Serena prints realpaths
 * (anchor 17), so the comparison basis is wsKey-realpath by construction.
 *
 * Error classes are distinct so the operator sees the config change to make
 * (round-9 critic P2): "proof tool excluded" (an operator `excluded_tools`
 * entry hid `initial_instructions`), "proof failed" (no/invalid receipt, lost
 * single-project mode), "proof mismatch" (receipt bound to another root).
 *
 * @module
 */

import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fingerprintTools } from './tools.ts'

/** The proof tool every isolated child must expose (Design §3 Layer B). */
export const BINDING_PROOF_TOOL = 'initial_instructions'

/**
 * Failure classes for the binding proof. `kind` values are the stable,
 * test-asserted discriminators.
 */
export class BindingProofError extends Error {
  constructor(
    readonly kind: 'proof tool excluded' | 'proof failed' | 'proof mismatch',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'BindingProofError'
  }
}

/**
 * Canonicalize a committed workspace path into the pool key (Design §3 Layer
 * B: absolute, symlink-resolved — the same realpath basis the proof compares
 * against, since the server prints realpaths; macOS `/tmp/x` → `/private/tmp/x`).
 * @param workspace - the committed workspace (raw or already-resolved).
 * @returns the canonical workspace key.
 * @throws when the path cannot be realpath-resolved (deleted workspace, EPERM).
 */
export async function canonicalizeWorkspaceKey(workspace: string): Promise<string> {
  return await realpath(resolve(workspace))
}

/**
 * Extract the `<active-project>` path from a binding-proof reply.
 *
 * Tolerant parse (implementation plan hazard 4): find the tag, extract the
 * path from serena's receipt shape (`<active-project>The project with name
 * 'X' at <path> is activated. …</active-project>`, anchor 17), compare later
 * on realpath. Missing tag, unparseable content, or an empty path all return
 * `undefined` (the caller fails the proof with the "proof failed" class).
 * @param text - the proof tool's text output.
 * @returns the raw receipt path as printed, or `undefined`.
 */
export function parseActiveProjectPath(text: string): string | undefined {
  const tag = /<active-project>([\s\S]*?)<\/active-project>/.exec(text)
  if (tag === null) return undefined
  const body = tag[1]!
  // Receipt shapes (both verified against serena 2.1.0
  // `get_project_activation_message`): the returning-project form
  // `… at /private/tmp/… is activated.` (anchor 17) and the FIRST-activation
  // form `Created and activated a new project with name 'X' at /path.` —
  // fresh workspaces (and always the bootstrap scratch) print the latter.
  const returning = /\bat\s+(.+?)\s+is activated\./.exec(body)
  const created = /Created and activated a new project with name\s+'[^']*'\s+at\s+(.+?)\.(?:\s|$)/.exec(body)
  const receipt = returning ?? created
  if (receipt === null) return undefined
  const path = receipt[1]!.trim()
  return path === '' ? undefined : path
}

/**
 * Fingerprint one raw `tools/list` entry for the §5 surface-divergence guard.
 * Shares the whole-payload fingerprint's stable serialization (ordered keys,
 * array order preserved) so a fingerprint from the surface generation and one
 * from a child's list are comparable directly.
 * @param serverName - namespace used by the underlying fingerprint ordering.
 * @param tool - one raw entry exactly as returned by `tools/list`.
 * @returns a hex digest of the entry.
 */
export function fingerprintToolEntry(serverName: string, tool: unknown): string {
  return fingerprintTools(serverName, [tool])
}

/** Capture per-rawName fingerprints from a child's raw `tools/list` payload. */
export function captureToolFingerprints(serverName: string, rawTools: readonly unknown[]): Map<string, string> {
  const fingerprints = new Map<string, string>()
  for (const tool of rawTools) {
    const name = (tool as { name?: unknown } | null)?.name
    if (typeof name !== 'string') continue
    fingerprints.set(name, fingerprintToolEntry(serverName, tool))
  }
  return fingerprints
}

/**
 * Verify the binding proof against one connected child: `initial_instructions`
 * must be listed, callable, and return an `<active-project>` receipt whose
 * realpath-resolved path equals `wsKey` (Design §3 Layer B).
 * @param callProof - issue the proof call (text output); throws on MCP failure.
 * @param toolsListed - raw names the child listed at connect.
 * @param label - log/error prefix naming the server.
 * @param wsKey - the canonical workspace key the child must be bound to.
 * @throws {@link BindingProofError} with the distinct failure class.
 */
export async function verifyBindingProof(
  callProof: () => Promise<string>,
  toolsListed: ReadonlySet<string>,
  label: string,
  wsKey: string,
): Promise<void> {
  if (!toolsListed.has(BINDING_PROOF_TOOL)) {
    throw new BindingProofError(
      'proof tool excluded',
      `${label}: binding proof tool "${BINDING_PROOF_TOOL}" is not exposed by the child (proof tool excluded) — an operator "excluded_tools" entry naming it prevents isolated mounts; remove it so the workspace binding can be proven`,
    )
  }
  let text: string
  try {
    text = await callProof()
  } catch (error) {
    throw new BindingProofError(
      'proof failed',
      `${label}: binding proof call "${BINDING_PROOF_TOOL}" failed: ${String(error)}`,
      { cause: error },
    )
  }
  const receipt = parseActiveProjectPath(text)
  if (receipt === undefined) {
    throw new BindingProofError(
      'proof failed',
      `${label}: binding proof found no <active-project> activation receipt — the server did not activate the pinned project (lost single-project mode?) — expected workspace "${wsKey}"; proof text: ${summarize(text)}`,
    )
  }
  let receiptReal: string
  try {
    receiptReal = await canonicalizeWorkspaceKey(receipt)
  } catch (error) {
    throw new BindingProofError(
      'proof failed',
      `${label}: binding proof receipt path "${receipt}" cannot be realpath-resolved: ${String(error)} — expected workspace "${wsKey}"`,
      { cause: error },
    )
  }
  if (receiptReal !== wsKey) {
    throw new BindingProofError(
      'proof mismatch',
      `${label}: binding proof mismatch — the active project resolved to "${receiptReal}" but the workspace key is "${wsKey}" (the server activated a different project than the pinned one)`,
    )
  }
}

/** One bounded line of proof text for diagnostics. */
function summarize(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim()
  return flat.length <= 240 ? flat : `${flat.slice(0, 237)}…`
}
