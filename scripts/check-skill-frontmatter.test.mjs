// Paired self-test for check-skill-frontmatter.mjs.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { skillFrontmatterProblem, walkSkillFiles } from './check-skill-frontmatter.mjs'

const GOOD = '---\nname: bulk-reader\ndescription: Reads files for you.\ndisable-model-invocation: true\n---\n\nBody.\n'
assert.equal(skillFrontmatterProblem(GOOD), undefined)

// The 2026-12-10 dsh-cc-mode shape: an unquoted plain scalar holding ": ".
assert.match(
  skillFrontmatterProblem('---\nname: dsh-cc-mode\ndescription: dsh-cc operating mode: plan-first.\n---\n\nBody.\n'),
  /does not parse/,
)
// A colon NOT followed by a space stays legal YAML (the dsh-cc-agents:critic style).
assert.equal(skillFrontmatterProblem('---\nname: x\ndescription: Use dsh-cc-agents:critic here.\n---\n\nBody.\n'), undefined)
// Quoting fixes it without changing the rendered text.
assert.equal(skillFrontmatterProblem('---\nname: x\ndescription: "an operating mode: plan-first."\n---\n\nBody.\n'), undefined)
// No frontmatter mapping at all: the loader skips the file, so it never registers.
assert.match(skillFrontmatterProblem('Just a body.\n'), /no frontmatter mapping/)
assert.match(skillFrontmatterProblem('---\n- a\n- b\n---\n\nBody.\n'), /no frontmatter mapping/)

// The walker finds SKILL.md, in a tree that also holds node_modules and lib.
const tree = mkdtempSync(join(tmpdir(), 'check-skill-frontmatter-'))
try {
  for (const dir of ['packages/g/p/skills/a', 'packages/g/p/node_modules/x', 'packages/g/p/lib/skills/y']) {
    mkdirSync(join(tree, dir), { recursive: true })
    writeFileSync(join(tree, dir, 'SKILL.md'), GOOD)
  }
  assert.deepEqual(
    [...walkSkillFiles(join(tree, 'packages'))].map((f) => f.slice(tree.length + 1)),
    [join('packages/g/p/skills/a', 'SKILL.md')],
  )
} finally {
  rmSync(tree, { recursive: true, force: true })
}

console.log('check-skill-frontmatter self-test: OK')
