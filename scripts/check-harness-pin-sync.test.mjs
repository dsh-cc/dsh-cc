import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The guard's own contract: identical pins pass, mismatch fails, malformed input fails. */
test('identical pins: exits 0 silently', () => {
  const result = spawnSync(process.execPath, ['scripts/check-harness-pin-sync.mjs'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
})

test('mismatch: exit 1 + named files (self-verified 2026-12-12)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'pin-sync-test-'))
  try {
    mkdirSync(join(repo, 'scripts'), { recursive: true })
    mkdirSync(join(repo, '.github/workflows'), { recursive: true })
    cpSync('scripts/check-harness-pin-sync.mjs', join(repo, 'scripts/check-harness-pin-sync.mjs'))
    const base = readFileSync('.github/workflows/presubmit.yml', 'utf8')
    writeFileSync(join(repo, '.github/workflows/presubmit.yml'), base)
    // Derive the negative fixture from the CURRENT pin (a literal sha goes stale
    // on the next bump and silently turns this into a matching-pins fixture).
    const current = /DSH_HARNESS_REF:\s*([0-9a-f]{40})/.exec(base)
    assert.ok(current, 'presubmit.yml carries a bare 40-hex DSH_HARNESS_REF')
    const distinct = current[1] === '1234567890abcdef1234567890abcdef12345678'
      ? '89abcdef0123456789abcdef0123456789abcdef'
      : '1234567890abcdef1234567890abcdef12345678'
    writeFileSync(join(repo, '.github/workflows/formal-design.yml'), base.replace(current[1], distinct))
    const result = spawnSync(process.execPath, [join(repo, 'scripts/check-harness-pin-sync.mjs')], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.ok(result.stderr.includes('differs between workflows'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
