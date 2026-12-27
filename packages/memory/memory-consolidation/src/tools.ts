/**
 * Model-facing tool restrictions for memory subagents.
 *
 * Extraction and dream forks REVIEW broadly but hold no write capability: the
 * memory directory lives outside the session workspace, so model-side writes
 * are fenced by the fs sandbox with no escalation path from a background job.
 * Instead the forks report their file set as ONE JSON object in their final
 * text message (the upstream structured-output protocol is gone — D2) and
 * the plugin parses it and performs the writes host-side (see `writeback.ts`).
 *
 * Invariants:
 * - `tools.restrict()` validates only inherited/global tool names and THROWS
 *   on unknown ones (harness core/tools, src/index.ts restrict + restrictable
 *   names construction: inherited layers only, a scope's own registrations
 *   stay visible and are deliberately excluded from restrictableNames).
 * - No reporting tool rides the child anymore: the final text message IS the
 *   report channel, so nothing outside MEMORY_AGENT_TOOLS may be named.
 *
 * `read_image` pairs with `read` to mirror Claude Code's `Read`, which covers
 * both text and images (the harness splits image reading into its own tool).
 * @module @dsh-cc/memory-consolidation/tools
 */

/** Prompt-facing tool vocabulary a memory subagent may exercise (feeds prompts.ts). */
export const MEMORY_AGENT_TOOLS: readonly string[] = [
  'read',
  'read_image',
  'grep',
  'glob',
]

/**
 * A `toolFilter` value usable as a subagent-start request restriction. The
 * former `structured_output` driver-injected tool is gone with the upstream
 * protocol (D2): the child reports through its final text message.
 */
export const MEMORY_TOOL_FILTER: { allow: readonly string[] } = {
  allow: MEMORY_AGENT_TOOLS,
}
