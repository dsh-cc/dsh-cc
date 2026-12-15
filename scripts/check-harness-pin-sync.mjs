#!/usr/bin/env node
/**
 * Guard: `DSH_HARNESS_REF` must be byte-identical in presubmit.yml and
 * formal-design.yml. The pin is hand-copied in two places with only a comment
 * for protection; it has silently drifted twice (PR #354; the 0.2.3-alpha.3
 * bump landed in presubmit only and formal-design caught up a day later in
 * 963e21e4). This gate makes the mismatch a static-check failure instead.
 *
 * Exits 1 with a diff message on mismatch or a missing/unparseable value;
 * silent on success (static-gate style: no output on green).
 * @module check-harness-pin-sync
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORKFLOWS = ['.github/workflows/presubmit.yml', '.github/workflows/formal-design.yml']

/** Extract the single DSH_HARNESS_REF value from one workflow file. */
function pinOf(workflow) {
  const text = readFileSync(join(repoRoot, workflow), 'utf8')
  const lines = text.split('\n').map(line => line.trim()).filter(
    line => line.startsWith('DSH_HARNESS_REF:'),
  )
  if (lines.length !== 1) {
    throw new Error(`${workflow}: expected exactly 1 DSH_HARNESS_REF assignment, found ${lines.length}`)
  }
  const value = /^DSH_HARNESS_REF:\s*([0-9a-f]{40})\b/.exec(lines[0])
  if (value === null) {
    throw new Error(`${workflow}: DSH_HARNESS_REF is not a bare 40-hex commit: ${lines[0].slice(0, 80)}`)
  }
  return value[1]
}

const pins = new Map(WORKFLOWS.map(workflow => [workflow, pinOf(workflow)]))
const unique = new Set(pins.values())
if (unique.size !== 1) {
  const detail = [...pins.entries()].map(([workflow, pin]) => `  ${workflow}: ${pin}`).join('\n')
  console.error(`check:harness-pin-sync — DSH_HARNESS_REF differs between workflows:\n${detail}`)
  process.exit(1)
}
