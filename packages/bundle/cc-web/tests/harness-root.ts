/**
 * The verified harness root for both cc-web composition suites (verification
 * plan 2026-12-20 item 1: "Unify the two test suites' harness URL
 * construction on one verified harness root (the branch pin)"). Resolution
 * goes through the REPO-ROOT `deepseek-harness` symlink — NOT the sibling
 * checkout the legacy five-level URL reached (which drifts off-pin).

 * The root must be the branch-pinned deepseek-harness `0.3.0-rc.4` checkout.
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'

/** The branch pin both suites drive generation and composition against. */
export const HARNESS_PIN = '0.3.0-alpha.1'

// tests/ → cc-web → bundle → packages → repo root (four levels)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

/**
 * Both supported layouts: a worktree's repo-root `deepseek-harness` symlink
 * (the branch pin), then the side-by-side checkout CI provisions one level
 * above the repository. The first candidate carrying the dialect module wins.
 */
const HARNESS_ROOT = [join(REPO_ROOT, 'deepseek-harness'), join(REPO_ROOT, '..', 'deepseek-harness')]
  .find(candidate => existsSync(join(candidate, 'vendor/include/lib/index.js')))

/** Harness root resolved as a file URL base. */
export function harnessUrl(path: string): URL {
  if (HARNESS_ROOT === undefined) {
    throw new Error(
      'cc-web suites: no deepseek-harness checkout at the repo root or beside it '
      + '(checked deepseek-harness/ and ../deepseek-harness)',
    )
  }
  return pathToFileURL(join(HARNESS_ROOT, path))
}

/** The pinned checkout's declared version, verified per suite run. */
export const HARNESS_VERSION = ((): string => {
  const text = readFileSync(harnessUrl('package.json'), 'utf8')
  const parsed = JSON.parse(text) as { version?: unknown }
  if (typeof parsed.version !== 'string') throw new Error('deepseek-harness package.json carries no version')
  return parsed.version
})()
