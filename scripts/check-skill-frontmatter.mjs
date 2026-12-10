#!/usr/bin/env node
/**
 * check-skill-frontmatter.mjs — every shipped SKILL.md must survive the real
 * Claude Code frontmatter parser.
 *
 * Why: an unparseable skill does not fail alone. `mountSkills` calls
 * `parseCcFrontmatter` unguarded, so the throw unwinds that plugin's component
 * mount; `mountCcPlugin` recalls everything the mount had already registered
 * and rethrows; `CcPluginsService.mountOne` logs one warning and continues with
 * the other plugins. The plugin ships nothing, and the only symptom is a slash
 * command that never appears (2026-12-10: dsh-cc-mode shipped
 * `description: dsh-cc operating mode: plan-first, ...` — an unquoted plain
 * scalar holding ": " — so /dsh-cc-mode never registered, while every other
 * plugin's skills loaded fine).
 *
 * The check calls the mount path's own parser instead of re-deriving "valid
 * YAML" locally, so the gate cannot drift from what the loader accepts; the
 * parse throw is the fatal, whole-plugin class. A name the registry rejects is
 * deliberately out of scope — the loader skips that one skill with a tally
 * warning and keeps mounting, so it never takes a plugin down with it.
 *
 * Scope: every packages/**\/SKILL.md, node_modules/lib/dist skipped.
 *
 * Usage: node scripts/check-skill-frontmatter.mjs [repo-root]
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCcFrontmatter } from '../packages/skill/skill-claude-code/src/frontmatter.ts'

/** Directories that never hold shipped skill matter. */
const SKIP_DIRS = new Set(['node_modules', 'lib', 'dist'])

/**
 * Why one SKILL.md cannot register, or undefined when it is fine.
 * @param text - the full SKILL.md contents.
 * @returns a one-line problem description, or undefined for a usable skill.
 */
export function skillFrontmatterProblem(text) {
  let parsed
  try {
    parsed = parseCcFrontmatter(text)
  } catch (error) {
    return `frontmatter does not parse: ${String(error.message).split('\n')[0]}`
  }
  // undefined = no leading `---` mapping (or a non-mapping YAML payload): the
  // loader skips the file, so the skill is inert either way.
  if (parsed === undefined) return 'no frontmatter mapping (a SKILL.md opens with a --- block)'
  return undefined
}

/**
 * Yield every SKILL.md under a directory, depth-first.
 * @param dir - directory to walk.
 * @returns the SKILL.md paths, in directory order.
 */
export function* walkSkillFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* walkSkillFiles(path)
    else if (entry.name === 'SKILL.md') yield path
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const root = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..')
  const problems = []
  let files = 0
  for (const f of walkSkillFiles(join(root, 'packages'))) {
    files++
    const problem = skillFrontmatterProblem(readFileSync(f, 'utf8'))
    if (problem !== undefined) problems.push(`${relative(root, f).split(sep).join('/')}: ${problem}`)
  }
  for (const p of problems) console.error(`check-skill-frontmatter: ${p}`)
  if (problems.length) {
    console.error('  an unparseable SKILL.md unregisters its whole plugin — quote the value or drop the ": ".')
    process.exit(1)
  }
  console.log(`check-skill-frontmatter: OK (${files} SKILL.md files parse)`)
}
