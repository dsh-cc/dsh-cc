/**
 * Single-name tool resolution across the scope layer chain (upstream's
 * `getRegistration(name, scope)` walk): the deciding candidate only — own
 * layer first, then every chain restriction's `admits` gate, ancestors
 * nearest-first, then the global layer — without the whole-view enumeration
 * `deriveView` performs.
 * @module @dsh-cc/tools/single-name
 */

import type { ToolDefinition } from './contracts.ts'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import { resolveCandidate } from './registry.ts'

/** Minimal layer surface the walk needs (the ToolsService layer type). */
export interface SingleNameLayers<L> {
  chainLayers(scope: ScopeKey | undefined): readonly L[]
  peek(scope: ScopeKey | undefined): L | undefined
  readonly global: L
}

/** Minimal layer contract: registrations plus inclusion sources for one scope. */
export interface SingleNameLayer {
  readonly tools: { get(name: string): { definition: ToolDefinition } | undefined }
  readonly includes: { values(): Iterable<{ getAll(scope?: ScopeKey): readonly ToolDefinition[] }> }
  admits(name: string): boolean
}

/** Resolve the deciding candidate for one tool name in a scope. */
export function resolveSingleName(
  layers: SingleNameLayers<SingleNameLayer>,
  name: string,
  scope?: ScopeKey,
): ToolDefinition | undefined {
  return resolveCandidate(name, candidateOf(layers, name, scope))
}

function candidateOf(
  layers: SingleNameLayers<SingleNameLayer>,
  name: string,
  scope?: ScopeKey,
): ToolDefinition | undefined {
  const chain = layers.chainLayers(scope)
  const own = layers.peek(scope)
  const owned = candidateInLayer(name, own, scope)
  if (owned !== undefined) return owned
  if (!chain.every(layer => layer.admits(name))) return undefined
  for (const layer of [...chain].reverse()) {
    if (layer === own) continue
    const inherited = candidateInLayer(name, layer, scope)
    if (inherited !== undefined) return inherited
  }
  return candidateInLayer(name, layers.global, scope)
}

function candidateInLayer(name: string, layer: SingleNameLayer | undefined, scope?: ScopeKey): ToolDefinition | undefined {
  if (layer === undefined) return undefined
  const registered = layer.tools.get(name)
  if (registered !== undefined) return registered.definition
  for (const source of layer.includes.values()) {
    const found = (source.getAll(scope) as readonly ToolDefinition[]).find(definition => definition.name === name)
    if (found !== undefined) return found
  }
  return undefined
}
