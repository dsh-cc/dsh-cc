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
    const pin = /DSH_HARNESS_REF: ([0-9a-f]{40})/.exec(base)?.[1] ?? ''
    assert.ok(pin !== '', 'presubmit.yml carries a DSH_HARNESS_REF to corrupt')
    writeFileSync(join(repo, '.github/workflows/presubmit.yml'), base)
    writeFileSync(join(repo, '.github/workflows/formal-design.yml'), base.replace(pin, '1234567890abcdef1234567890abcdef12345678'))
    const result = spawnSync(process.execPath, [join(repo, 'scripts/check-harness-pin-sync.mjs')], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.ok(result.stderr.includes('differs between workflows'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
