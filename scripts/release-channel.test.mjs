#!/usr/bin/env node
/**
 * release-channel.test.mjs — node:test coverage for the release-channel
 * resolver, including the CLI contract publish.yml depends on.
 *
 * Runs via `node scripts/release-channel.test.mjs` (the presubmit static-gates
 * step); vitest's include pattern is packages-only, so a *.spec.ts placement
 * would never execute here.
 */
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { channelOf, fieldOf } from './release-channel.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'release-channel.mjs')

/** Run the CLI; returns { status, stdout, stderr }. */
function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    return { status: error.status ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

test('stable version: latest / main / not prerelease', () => {
  assert.deepEqual(channelOf('v0.9.8'), {
    channel: 'stable', distTag: 'latest', branch: 'main', prerelease: false, version: '0.9.8',
  })
})

test('rc version: next dist-tag and NEXT ancestry branch on this line', () => {
  // The case that proves the three facts are independent: rc publishes to npm
  // `next`; on the next branch line it is also cut from and merged into next.
  assert.deepEqual(channelOf('v0.9.8-rc.1'), {
    channel: 'next', distTag: 'next', branch: 'next', prerelease: true, version: '0.9.8-rc.1',
  })
})

test('alpha version: alpha dist-tag and alpha ancestry branch', () => {
  assert.deepEqual(channelOf('v0.9.8-alpha.1'), {
    channel: 'alpha', distTag: 'alpha', branch: 'alpha', prerelease: true, version: '0.9.8-alpha.1',
  })
})

test('leading v is optional and the first identifier decides', () => {
  assert.equal(channelOf('0.9.8-alpha.1').distTag, 'alpha')
  assert.equal(channelOf('0.9.8-alpha').channel, 'alpha')
  assert.equal(channelOf('0.9.8-rc').channel, 'next')
})

test('multi-part prerelease keeps the first identifier', () => {
  assert.equal(channelOf('v1.2.3-alpha.1.2').channel, 'alpha')
  assert.equal(channelOf('v1.2.3-rc.4.5').channel, 'next')
})

test('unknown prerelease identifiers fail closed', () => {
  for (const tag of ['v0.9.8-beta.1', 'v0.9.8-canary.2', 'v0.9.8-dev']) {
    assert.throws(() => channelOf(tag), /maps to no channel/, tag)
  }
})

test('malformed tags fail closed', () => {
  for (const tag of ['v0.9', 'v0.9.8.1', 'latest', 'v1.2.3-', '']) {
    assert.throws(() => channelOf(tag), /is not a version|is not a version|must be a string|is not a version/, tag)
  }
})

test('every shipped tag classifies to the same dist-tag the old rule produced', () => {
  // Behaviour-neutrality: the pre-existing `*-*` rule sent rc to `next` and
  // everything else to `latest`. No historical tag changes dist-tag.
  const tags = [
    'v0.9.6', 'v0.9.5', 'v0.9.4', 'v0.9.0',
    'v0.9.7-rc.1', 'v0.9.7-rc.2', 'v0.9.6-rc.1', 'v0.9.6-rc.2', 'v0.9.6-rc.3', 'v0.8.0-rc.3',
  ]
  for (const tag of tags) {
    const expected = tag.includes('-') ? 'next' : 'latest'
    assert.equal(channelOf(tag).distTag, expected, tag)
  }
})

test('fieldOf renders literal true/false for shell callers', () => {
  assert.equal(fieldOf(channelOf('v0.9.8'), 'prerelease'), 'false')
  assert.equal(fieldOf(channelOf('v0.9.8-rc.1'), 'prerelease'), 'true')
  assert.equal(fieldOf(channelOf('v0.9.8-alpha.1'), 'prerelease'), 'true')
  assert.equal(fieldOf(channelOf('v0.9.8-alpha.1'), 'branch'), 'alpha')
  assert.equal(fieldOf(channelOf('v0.9.8-alpha.1'), 'dist-tag'), 'alpha')
  assert.throws(() => fieldOf(channelOf('v0.9.8'), 'nope'), /unknown field/)
})

test('CLI prints exactly one line per field', () => {
  for (const [tag, field, expected] of [
    ['v0.9.8-alpha.1', 'dist-tag', 'alpha'],
    ['v0.9.8-alpha.1', 'branch', 'alpha'],
    ['v0.9.8-alpha.1', 'prerelease', 'true'],
    ['v0.9.8-rc.1', 'dist-tag', 'next'],
    ['v0.9.8-rc.1', 'branch', 'next'],
    ['v0.9.8', 'dist-tag', 'latest'],
    ['v0.9.8', 'prerelease', 'false'],
  ]) {
    const out = run([tag, '--field', field])
    assert.equal(out.status, 0, `${tag} ${field}: ${out.stderr}`)
    assert.equal(out.stdout, `${expected}\n`)
  }
})

test('CLI defaults to dist-tag and exits 1 on an unknown tag or bad arguments', () => {
  assert.equal(run(['v0.9.8-alpha.1']).stdout, 'alpha\n')
  for (const args of [[], ['v0.9.8-beta.1'], ['v0.9.8', '--field'], ['v0.9.8', '--field', 'nope'], ['v0.9.8', 'extra']]) {
    const out = run(args)
    assert.equal(out.status, 1, `expected exit 1 for ${JSON.stringify(args)}`)
    assert.equal(out.stdout, '')
    assert.notEqual(out.stderr, '')
  }
})
