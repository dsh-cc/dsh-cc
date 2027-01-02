import { describe, expect, it } from 'vitest'
import { belowMinimumMessage, belowMinimumVersion, compareSemver, extractDshVersion, KNOWN_BAD_NODE_MAJOR, MIN_DSH_VERSION, nodeRuntimeNotice } from '../bootstrap.mjs'

describe('extractDshVersion', () => {
  it('extracts a plain release version from dsh --version output', () => {
    expect(extractDshVersion('0.1.2\n')).toBe('0.1.2')
    expect(extractDshVersion('dsh 1.2.3 (node v22)')).toBe('1.2.3')
  })

  it('extracts prerelease versions including rc, alpha, and build metadata', () => {
    expect(extractDshVersion('0.1.2-rc.1')).toBe('0.1.2-rc.1')
    expect(extractDshVersion('0.1.2-alpha.5')).toBe('0.1.2-alpha.5')
    expect(extractDshVersion('0.2.0-beta.1+build.7')).toBe('0.2.0-beta.1+build.7')
  })

  it('returns null for garbage output (fail-open path)', () => {
    expect(extractDshVersion('')).toBe(null)
    expect(extractDshVersion('command not found')).toBe(null)
    expect(extractDshVersion(undefined)).toBe(null)
  })
})

describe('compareSemver', () => {
  it('compares core numbers numerically', () => {
    expect(compareSemver('0.1.1', '0.1.2')).toBeLessThan(0)
    expect(compareSemver('0.2.0', '0.1.99')).toBeGreaterThan(0)
    expect(compareSemver('0.1.2', '0.1.2')).toBe(0)
  })

  it('absence of prerelease outranks any prerelease', () => {
    expect(compareSemver('0.1.2', '0.1.2-rc.1')).toBeGreaterThan(0)
    expect(compareSemver('0.1.2-rc.1', '0.1.2')).toBeLessThan(0)
  })

  it('orders prerelease tags: alpha < rc', () => {
    expect(compareSemver('0.1.2-alpha.5', '0.1.2-rc.1')).toBeLessThan(0)
    expect(compareSemver('0.1.2-rc.1', '0.1.2-rc.2')).toBeLessThan(0)
  })

  it('compares numeric prerelease identifiers numerically, not lexically', () => {
    expect(compareSemver('0.1.2-rc.9', '0.1.2-rc.10')).toBeLessThan(0)
    expect(compareSemver('0.1.2-rc.2', '0.1.2-rc.2')).toBe(0)
  })
})

describe('belowMinimumVersion gate table', () => {
  it('minimum is 0.4.0-rc.2', () => {
    expect(MIN_DSH_VERSION).toBe('0.4.0-rc.2')
  })

  // 0.4.0-rc.1 is the PREVIOUS floor: below the new minimum, so it moved
  // from the passing table into the failing one — the 0.4.0 prereleases
  // (alpha.1-alpha.3) are also below the rc.2 minimum (prerelease of the same
  // 0.4.0 line ranks below rc.2 in this comparison; see compareSemver).
  const failing = ['0.1.2', '0.1.5-rc.1', '0.1.5', '0.1.6', '0.1.7-rc.1', '0.1.7-rc.2', '0.1.7', '0.2.0-alpha.1', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.0', '0.2.1-alpha.1', '0.2.1-rc.1', '0.2.1-rc.4', '0.2.1-rc.5', '0.2.1', '0.2.2-alpha.1', '0.2.2-rc.1', '0.2.2-rc.4', '0.2.2-rc.5', '0.2.2', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1']
  const passing = ['0.4.0-rc.2', '0.4.0']

  it.each(failing)('fails below-minimum %s', (version) => {
    expect(belowMinimumVersion(version)).toBe(true)
  })

  it.each(passing)('passes at-or-above-minimum %s', (version) => {
    expect(belowMinimumVersion(version)).toBe(false)
  })
})

describe('belowMinimumMessage', () => {
  it('names the found version, the minimum, and the fix command', () => {
    const message = belowMinimumMessage('0.1.1-rc.2')
    expect(message).toContain('0.1.1-rc.2')
    expect(message).toContain('0.4.0-rc.2')
    expect(message).toContain('npm install -g @deepseek-ai/dsh@next')
  })
})

describe('nodeRuntimeNotice (known-bad runtime, warn-only)', () => {
  it('known bad major is 26', () => {
    expect(KNOWN_BAD_NODE_MAJOR).toBe(26)
  })

  it.each(['v26.15.1', 'v26.0.0', 'v26'])('warns on %s', (version) => {
    const notice = nodeRuntimeNotice(version)
    expect(notice.knownBad).toBe(true)
    expect(notice.message).toBeDefined()
  })

  it.each(['v24.22.2', 'v22.19.0', 'v27.0.0'])('passes on %s (future majors fail open, warn on evidence not speculation)', (version) => {
    expect(nodeRuntimeNotice(version).knownBad).toBe(false)
  })

  it('fails open on garbage and empty input', () => {
    expect(nodeRuntimeNotice('garbage').knownBad).toBe(false)
    expect(nodeRuntimeNotice('').knownBad).toBe(false)
  })

  it('message names the found version, the breakage, and the fix', () => {
    const message = nodeRuntimeNotice('v26.15.1').message ?? ''
    expect(message).toContain('v26.15.1')
    expect(message).toContain('node 26')
    expect(message).toContain('nvm use 24')
  })
})
