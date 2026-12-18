#!/usr/bin/env node
/**
 * release-channel.mjs <tag> [--field dist-tag|branch|prerelease] — resolve one
 * release tag to the three facts a publish needs, or exit 1.
 *
 * The three facts are INDEPENDENT; deriving one from another is the bug this
 * script exists to prevent:
 *
 *   - `dist-tag`   which npm dist-tag the version publishes to;
 *   - `branch`     which branch the tagged commit must be an ancestor of
 *                  (publish.yml's ancestry gate);
 *   - `prerelease` whether GitHub's release is marked prerelease.
 *
 * `rc` is the case that proves they differ: it publishes to npm `next`. On the
 * `main`/`alpha` branch lines its ancestry branch is `main` (the daily ladder
 * runs release.mjs on main and release-tag.yml tags the main merge commit); on
 * the `next` line an rc is cut FROM `next` and merged back into `next`, so its
 * ancestry branch is `next`. That constant is line-owned: this file's copy on
 * `next` carries `BRANCHES.next = 'next'`, the main/alpha copies carry `'main'`.
 *
 * Anything unrecognized fails closed. The previous behaviour sent every
 * prerelease to `next`, so an `-alpha.N` (or `-beta.N`, or a typo) silently
 * published onto the next channel; a wrong dist-tag point is corrected by
 * re-pointing, never by re-publishing, and the version can never be reused.
 *
 * @module dsh-cc/scripts/release-channel
 */
import { pathToFileURL } from 'node:url'

/** npm dist-tag per channel. */
const DIST_TAGS = { stable: 'latest', next: 'next', alpha: 'alpha' }
/** Ancestry branch per channel: on this branch line rc is cut on next, alpha on alpha. */
const BRANCHES = { stable: 'main', next: 'next', alpha: 'alpha' }
/** Whether GitHub's release is marked prerelease per channel. */
const PRERELEASES = { stable: false, next: true, alpha: true }

/** `X.Y.Z` or `X.Y.Z-<prerelease>`; the tag may carry a leading `v`. */
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*)?$/

/** Channels keyed by the FIRST prerelease identifier. */
const BY_IDENTIFIER = { rc: 'next', alpha: 'alpha' }

/**
 * Classify one tag.
 * @param {string} tag - release tag, with or without the leading `v`.
 * @returns {{ channel: 'stable'|'next'|'alpha', distTag: string, branch: string, prerelease: boolean, version: string }}
 * @throws {Error} when the tag is not a version or its prerelease identifier names no channel.
 */
export function channelOf(tag) {
  if (typeof tag !== 'string') throw new Error('release-channel: tag must be a string')
  const version = tag.startsWith('v') ? tag.slice(1) : tag
  const match = VERSION_RE.exec(version)
  if (match === null) {
    throw new Error(`release-channel: "${tag}" is not a version (expected v<major>.<minor>.<patch>[-<channel>.<n>])`)
  }
  const identifier = match[4]
  const channel = identifier === undefined
    ? 'stable'
    : BY_IDENTIFIER[identifier]
  if (channel === undefined) {
    throw new Error(
      `release-channel: "${tag}" names prerelease identifier "${identifier}", which maps to no channel; `
        + `supported: no identifier (stable), ${Object.keys(BY_IDENTIFIER).join(', ')}`,
    )
  }
  return { channel, distTag: DIST_TAGS[channel], branch: BRANCHES[channel], prerelease: PRERELEASES[channel], version }
}

/** Field selector names accepted on the CLI. */
const FIELDS = new Set(['dist-tag', 'branch', 'prerelease'])

/**
 * Render one field for a shell caller. `true`/`false` are literal strings so a
 * caller never has to distinguish "false" from "printed nothing".
 * @param {ReturnType<typeof channelOf>} resolved - classification.
 * @param {'dist-tag'|'branch'|'prerelease'} field - requested field.
 * @returns {string} one line, no newline.
 */
export function fieldOf(resolved, field) {
  if (!FIELDS.has(field)) throw new Error(`release-channel: unknown field "${field}" (expected ${[...FIELDS].join(', ')})`)
  if (field === 'dist-tag') return resolved.distTag
  if (field === 'branch') return resolved.branch
  return resolved.prerelease ? 'true' : 'false'
}

/** CLI entry: `<tag> [--field <name>]`; prints one line and exits 0, or exits 1 with a message on stderr. */
function main(argv) {
  const args = argv.slice(2)
  const fieldIndex = args.indexOf('--field')
  let field = 'dist-tag'
  if (fieldIndex !== -1) {
    field = args[fieldIndex + 1]
    if (field === undefined) {
      console.error('release-channel: --field needs a value (dist-tag, branch, prerelease)')
      process.exit(1)
    }
    args.splice(fieldIndex, 2)
  }
  const tag = args[0]
  if (tag === undefined) {
    console.error('release-channel: usage: release-channel.mjs <tag> [--field dist-tag|branch|prerelease]')
    process.exit(1)
  }
  if (args.length > 1) {
    console.error(`release-channel: unexpected argument "${args[1]}"`)
    process.exit(1)
  }
  try {
    console.log(fieldOf(channelOf(tag), field))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

// Run only as a CLI: the module is imported by tests and by release.mjs.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv)
