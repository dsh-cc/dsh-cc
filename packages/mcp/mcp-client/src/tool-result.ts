/**
 * MCP result → harness tool-result mapping, shared by the classic
 * client-bound executor (tools.ts) and the workspace-isolated routing
 * executor (isolation-routing.ts): legacy `toolResult` normalization, text
 * extraction for the Native projection, `structuredContent` passthrough, and
 * MCP `isError: true` as a throw (so ToolRuntime produces an `isError`
 * result for the model). Behavior is identical on either path.
 *
 * Trust boundary: the result arrives from an external MCP server over
 * JSON-RPC; validation happens here, not at transport.
 *
 * @module
 */

import type { JsonValue } from '@dsh-cc/tools'

/** Content-block faces (looser than the SDK's: network trust boundary). */
interface McpContentBlock {
  type: string
  text?: string
  mimeType?: string
}

/**
 * Map one settled raw MCP result record to the harness tool-result shape the
 * executor contract expects. Extracted from the classic executor verbatim
 * when the isolation routing executor began sharing it.
 */
export function mcpResultToToolResult(result: Record<string, unknown>, rawName: string): { content: JsonValue[]; structuredContent?: JsonValue } {
  // The SDK may return a legacy `toolResult` shape; normalize to content array.
  if (!Array.isArray(result.content)) {
    const rendered: unknown = 'toolResult' in result
      ? JSON.stringify(result.toolResult)
      : '(no output)'
    const text = typeof rendered === 'string' ? rendered : '(no output)'
    if (result.isError === true) throw new Error(text)
    return {
      content: [{ type: 'text', text }],
      ...result.structuredContent !== undefined
        ? { structuredContent: result.structuredContent as JsonValue }
        : {},
    }
  }

  // Trust boundary: the SDK's return type erases to `any[]` due to the
  // union of CallToolResult | CompatibilityCallToolResult; extractText
  // validates each element.
  const content = result.content as unknown as JsonValue[]
  const text = extractText(content, rawName)

  // MCP isError → throw so ToolRuntime produces an isError result for the model.
  if (result.isError === true) {
    throw new Error(text)
  }

  return {
    content,
    ...result.structuredContent !== undefined
      ? { structuredContent: result.structuredContent as JsonValue }
      : {},
  }
}

/**
 * Extract text from an MCP content array into a single string.
 * - text blocks: join with '\n'
 * - image/audio/resource blocks: replaced with a placeholder
 *
 * Defensive: fields that the MCP spec declares required (mimeType, text) are
 * guarded with fallbacks because this is a network trust boundary.
 */
export function extractText(mcpContent: JsonValue[], toolName: string): string {
  const parts: string[] = []

  for (const value of mcpContent) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      parts.push('[unsupported content type: unknown]')
      continue
    }
    const block = value as unknown as McpContentBlock
    switch (block.type) {
      case 'text':
        if (block.text !== undefined) parts.push(block.text)
        break
      case 'image':
        parts.push(`[image: ${block.mimeType ?? 'unknown'}, content discarded]`)
        break
      case 'audio':
        parts.push(`[audio: ${block.mimeType ?? 'unknown'}, content discarded]`)
        break
      case 'resource':
      case 'resource_link':
        parts.push('[resource: content discarded]')
        break
      default:
        parts.push(`[unsupported content type: ${block.type}]`)
    }
  }

  return parts.join('\n') || `(${toolName} returned no text content)`
}
