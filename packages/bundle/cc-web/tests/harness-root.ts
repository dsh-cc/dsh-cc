/**
 * The verified harness root for both cc-web composition suites (verification
 * plan 2026-12-20 item 1: "Unify the two test suites' harness URL
 * construction on one verified harness root (the branch pin)"). Resolution
 * goes through the REPO-ROOT `deepseek-harness` symlink — NOT the sibling
 * checkout the legacy five-level URL reached (which drifts off-pin).

 * The root must be the branch-pinned deepseek-harness `0.3.0-rc.4` checkout.
 */
import { readFileSync } from 'node:fs'

/** The branch pin both suites drive generation and composition against. */
export const HARNESS_PIN = '0.3.0-rc.4'

/** Repo-root harness symlink target, as a file URL base. */
export function harnessUrl(path: string): URL {
  return new URL(`../../../../deepseek-harness/${path}`, import.meta.url)
}

/** The pinned checkout's declared version, verified per suite run. */
export const HARNESS_VERSION = ((): string => {
  const text = readFileSync(harnessUrl('package.json'), 'utf8')
  const parsed = JSON.parse(text) as { version?: unknown }
  if (typeof parsed.version !== 'string') throw new Error('deepseek-harness package.json carries no version')
  return parsed.version
})()
