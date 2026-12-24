/**
 * The legacy (v1) admission classifier, split out of `router.ts` (size gate).
 * The implementation now lives in `classify.ts` (shared with the provider-form
 * adapter's claim-time classification); this module keeps the legacy names —
 * byte-for-byte the pre-split admission path.
 *
 * @module
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import {
  createOpeningClassifier,
  type OpeningClassification,
  type OpeningClassifierDeps,
} from './classify.ts'

/** Injected seams of the legacy classify (all host facts, no routing state). */
export type LegacyClassifierDeps = OpeningClassifierDeps

/** One classification: the (collapsed) applied tier and the turnId-less row. */
export type LegacyClassification = OpeningClassification

/**
 * Create the legacy classifier. The returned function never throws for a
 * classification miss: every failure is a fail-open `{ tier: undefined, row }`
 * (design §3.2/P3b — the failure tag, never try/catch semantics alone).
 */
export function createLegacyClassifier(
  deps: LegacyClassifierDeps,
): (signal: AbortSignal, opening: UserMessage) => Promise<LegacyClassification> {
  return createOpeningClassifier(deps)
}
