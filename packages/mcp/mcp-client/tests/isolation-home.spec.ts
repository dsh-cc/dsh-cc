/**
 * The one home builder (Design §3 + §4 rules 1–4): normalization, staged
 * build/commit/discard, staging GC, homeLinks, sentinel expansion, and the
 * home-key derivation.
 */

import { existsSync, readFileSync, lstatSync, writeFileSync, mkdirSync } from 'node:fs'
import { readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ISOLATION_BOOTSTRAP_KEY,
  STAGING_PREFIX,
  commitStagedHome,
  discardStagedHome,
  dshHome,
  expandSentinels,
  isolationBootstrapProjectDir,
  isolationHomeKey,
  isolationHomeRoot,
  normalizeIsolatedConfigText,
  prepareStagedHome,
} from '../src/isolation-home.ts'
import { subdir, tempDir, useDshHome } from './isolation-rig.ts'

let dsh: ReturnType<typeof useDshHome> | undefined
afterEach(() => {
  dsh?.restore()
  dsh = undefined
})

describe('normalizeIsolatedConfigText (§4 rules 1–4)', () => {
  const operatorConfig = [
    '# whether to open a graphical window',
    'gui_log_window: false',
    '',
    '# registered projects — every listed path would be loaded and REWRITTEN',
    'projects:',
    '- /Users/anna/work',
    '- /opt/dev/projects/my_project',
    '',
    'log_level: 20',
    '# trust patterns (operator: trust everything)',
    'trusted_project_path_patterns:',
    "- '**'",
    '',
    'project_serena_folder_location: /var/serena-meta/$projectFolderName',
    'language_backend: JetBrains',
    '',
  ].join('\n')

  it('rewrites all four pinned keys in place and preserves everything else verbatim', () => {
    const normalized = normalizeIsolatedConfigText(operatorConfig)
    expect(normalized).toContain('projects: []')
    expect(normalized).toContain("trusted_project_path_patterns: []")
    expect(normalized).toContain('project_serena_folder_location: $projectDir/.serena')
    expect(normalized).toContain('language_backend: LSP')
    // Untouched keys and comments survive verbatim.
    expect(normalized).toContain('gui_log_window: false')
    expect(normalized).toContain('log_level: 20')
    expect(normalized).toContain('# trust patterns (operator: trust everything)')
    // Replaced block contents are gone.
    expect(normalized).not.toContain('- /Users/anna/work')
    expect(normalized).not.toContain("- '**'")
    expect(normalized).not.toContain('/var/serena-meta/$projectFolderName')
    expect(normalized).not.toContain('JetBrains')
  })

  it('pins absent keys (trusted patterns default to [\'**\'] upstream, so the pin must not trust presence)', () => {
    const normalized = normalizeIsolatedConfigText('log_level: 20\n')
    expect(normalized).toContain('trusted_project_path_patterns: []')
    expect(normalized).toContain('projects: []')
    expect(normalized).toContain('language_backend: LSP')
    expect(normalized).toContain('project_serena_folder_location: $projectDir/.serena')
    expect(normalized).toContain('log_level: 20')
  })

  it('handles inline values and column-0 block sequences on the same keys', () => {
    const text = [
      'projects: [/a, /b]',
      'trusted_project_path_patterns:',
      '  - "**"',
      '  - "/opt/*"',
      'web_dashboard: true',
    ].join('\n')
    const normalized = normalizeIsolatedConfigText(text)
    expect(normalized).toContain('projects: []')
    expect(normalized).not.toContain('[/a, /b]')
    expect(normalized).not.toContain('"/opt/*"')
    expect(normalized).toContain('web_dashboard: true')
  })

  it('leaves non-target keys with similar names untouched', () => {
    const text = 'some_projects: [1]\nmy_language_backend: X\n'
    const normalized = normalizeIsolatedConfigText(text)
    expect(normalized).toContain('some_projects: [1]')
    expect(normalized).toContain('my_language_backend: X')
  })
})

describe('prepare/commit/discard staged home (§3 builder, §3a.8a commit points)', () => {
  beforeEach(() => {
    dsh = useDshHome()
  })

  it('mkdirs the home, stages a normalized copy, and commits atomically', async () => {
    const dir = tempDir()
    const source = join(dir, 'serena_config.yml')
    writeFileSync(source, 'projects:\n- /foreign\nlog_level: 20\n')
    const wsKey = '/private/tmp/ws-a'
    const build = await prepareStagedHome({
      serverName: 'srv',
      key: wsKey,
      generation: 3,
      configSource: source,
    })
    const homeDir = join(isolationHomeRoot('srv'), isolationHomeKey(wsKey))
    expect(build.homeDir).toBe(homeDir)
    expect(build.stagingPath).toBe(join(homeDir, `${STAGING_PREFIX}3`))
    expect(build.configName).toBe('serena_config.yml')
    // Staged content is normalized; nothing committed yet.
    expect(existsSync(build.stagingPath!)).toBe(true)
    expect(readFileSync(build.stagingPath!, 'utf8')).toContain('projects: []')
    expect(existsSync(join(homeDir, 'serena_config.yml'))).toBe(false)
    commitStagedHome(build)
    expect(existsSync(build.stagingPath!)).toBe(false)
    const committed = readFileSync(join(homeDir, 'serena_config.yml'), 'utf8')
    expect(committed).toContain('projects: []')
    expect(committed).toContain('log_level: 20')
  })

  it('GCs stale staging files by prefix at build time', async () => {
    const wsKey = '/private/tmp/ws-b'
    const homeDir = join(isolationHomeRoot('srv'), isolationHomeKey(wsKey))
    mkdirSync(homeDir, { recursive: true })
    writeFileSync(join(homeDir, `${STAGING_PREFIX}1`), 'stale')
    writeFileSync(join(homeDir, `${STAGING_PREFIX}2-old`), 'stale')
    writeFileSync(join(homeDir, 'memories-keep.txt'), 'keep')
    await prepareStagedHome({ serverName: 'srv', key: wsKey, generation: 5 })
    expect(existsSync(join(homeDir, `${STAGING_PREFIX}1`))).toBe(false)
    expect(existsSync(join(homeDir, `${STAGING_PREFIX}2-old`))).toBe(false)
    expect(readFileSync(join(homeDir, 'memories-keep.txt'), 'utf8')).toBe('keep')
  })

  it('discard removes the staged artifact so a fence hit leaves nothing behind', async () => {
    const dir = tempDir()
    const source = join(dir, 'config.yml')
    writeFileSync(source, 'projects:\n- /x\n')
    const build = await prepareStagedHome({ serverName: 'srv', key: '/ws/c', generation: 1, configSource: source })
    expect(existsSync(build.stagingPath!)).toBe(true)
    discardStagedHome(build)
    expect(existsSync(build.stagingPath!)).toBe(false)
    expect(existsSync(join(build.homeDir, 'config.yml'))).toBe(false)
  })

  it('creates homeLinks symlinks and leaves pre-existing entries alone', async () => {
    const dir = tempDir()
    const modes = subdir(dir, 'modes-target')
    const wsKey = '/private/tmp/ws-links'
    const homeDir = join(isolationHomeRoot('srv'), isolationHomeKey(wsKey))
    mkdirSync(homeDir, { recursive: true })
    writeFileSync(join(homeDir, 'prompt_templates'), 'a regular file that must win')
    await prepareStagedHome({
      serverName: 'srv',
      key: wsKey,
      generation: 1,
      homeLinks: { modes, prompt_templates: join(dir, 'elsewhere') },
    })
    expect(lstatSync(join(homeDir, 'modes')).isSymbolicLink()).toBe(true)
    expect(await readlink(join(homeDir, 'modes'))).toBe(modes)
    // Pre-existing regular entry is never replaced by a link.
    expect(lstatSync(join(homeDir, 'prompt_templates')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(homeDir, 'prompt_templates'), 'utf8')).toBe('a regular file that must win')
  })

  it('skips the copy entirely when no configSource resolves (mount-time warn is the caller\'s job)', async () => {
    const build = await prepareStagedHome({ serverName: 'srv', key: '/ws/none', generation: 1 })
    expect(build.stagingPath).toBeUndefined()
    expect(build.configName).toBeUndefined()
    commitStagedHome(build) // a no-op commit
    expect(existsSync(build.homeDir)).toBe(true) // the persistent home exists for memories/logs
  })
})

describe('paths, keys, and sentinel expansion (Design §1)', () => {
  it('derives the _bootstrap home key verbatim and hashes workspace keys', () => {
    expect(isolationHomeKey(ISOLATION_BOOTSTRAP_KEY)).toBe('_bootstrap')
    const a = isolationHomeKey('/private/tmp/ws-a')
    expect(a).toMatch(/^[0-9a-f]{16}$/)
    expect(isolationHomeKey('/private/tmp/ws-a')).toBe(a)
    expect(isolationHomeKey('/private/tmp/ws-b')).not.toBe(a)
  })

  it('roots homes under $DSH_HOME and the bootstrap scratch under mcp-bootstrap', () => {
    dsh = useDshHome()
    expect(isolationHomeRoot('srv')).toBe(join(dshHome(), 'mcp-homes', 'srv'))
    expect(isolationBootstrapProjectDir('srv')).toBe(join(dshHome(), 'mcp-bootstrap', 'srv'))
  })

  it('expands ${USER_HOME}/${DSH_HOME} everywhere and ${workspace} only when given', () => {
    dsh = useDshHome()
    const home = process.env.HOME!
    expect(expandSentinels('${USER_HOME}/.serena/serena_config.yml')).toBe(`${home}/.serena/serena_config.yml`)
    expect(expandSentinels('${DSH_HOME}/things')).toBe(join(dshHome(), 'things'))
    expect(expandSentinels('--project')).toBe('--project')
    expect(expandSentinels('${workspace}')).toBe('${workspace}')
    expect(expandSentinels('${workspace}', '/ws/x')).toBe('/ws/x')
  })
})
