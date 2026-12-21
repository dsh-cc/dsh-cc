#!/usr/bin/env node
/**
 * web-cc-layer-probe.mjs — the decisive live-boot probe for
 * docs/plans/2026-12-20-web-cc-plugin-layer.md (§ Verification 3, 4 and 10).
 *
 * Unlike the §D5 smoke gate this needs no registry, no packing and no network:
 * it fabricates an ISOLATED profile whose `node_modules` are symlinks into this
 * worktree (`@dsh-cc/*`) and the pinned harness sibling (`@deepseek-ai/*`), so a
 * real `dsh web` boot composes the CURRENT tree — the glue row under test, the
 * overlay provider, the loader and the harness host plane, all from one install.
 *
 * Fixtures, all isolated: HOME, DSH_HOME, CLAUDE_CONFIG_DIR and cwd live under
 * tmp/web-cc-layer-probe; the fixture plugin declares every component kind
 * (skill, two commands, settings.agent, hooks, MCP, rules, subagent), so the
 * forced skips are proven by their absence, not by an empty manifest.
 *
 * Exit code 0 only when every assertion in web-cc-probe-assert.mjs passes.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HARNESS = resolve(process.env.DSH_HARNESS_DIR ?? join(REPO_ROOT, '.harness-rc4'))
const CLI = join(HARNESS, 'apps/cli/lib/bin.js')
const OUT = join(REPO_ROOT, 'tmp/web-cc-layer-probe')
const BOOT_MS = Number(process.env.DSH_CC_PROBE_BOOT_MS ?? 180_000)
const FIXTURE_NAME = 'web-fixture'
const FIXTURE_SKILL = 'web-fixture-skill'

const say = line => process.stdout.write(`[web-cc-layer-probe] ${line}\n`)

function fail(message) {
  process.stderr.write(`[web-cc-layer-probe] FAIL: ${message}\n`)
  process.exit(1)
}

/** Symlink every workspace package under <dir>/@scope/<name>. */
function linkPackages(scope, dir, sourceRoots) {
  mkdirSync(dir, { recursive: true })
  let linked = 0
  for (const sourceRoot of sourceRoots) {
    if (!existsSync(sourceRoot)) continue
    for (const group of readdirSync(sourceRoot)) {
      const groupDir = join(sourceRoot, group)
      let entries
      try {
        entries = readdirSync(groupDir)
      } catch {
        continue
      }
      for (const name of entries) {
        const pkgDir = join(groupDir, name)
        const manifest = join(pkgDir, 'package.json')
        if (!existsSync(manifest)) continue
        let parsed
        try {
          parsed = JSON.parse(readFileSync(manifest, 'utf8'))
        } catch {
          continue
        }
        if (typeof parsed.name !== 'string' || !parsed.name.startsWith(`${scope}/`)) continue
        if (parsed.private === true && parsed.name !== '@dsh-cc/bundle-web') continue
        const target = join(dir, parsed.name.slice(scope.length + 1))
        if (existsSync(target)) continue
        mkdirSync(dirname(target), { recursive: true })
        symlinkSync(pkgDir, target, 'dir')
        linked += 1
      }
    }
  }
  return linked
}

/** The shipped `dsh-cc-mode` plugin root from the local plugin cache, newest first. */
function shippedModePlugin() {
  const cacheRoot = join(process.env.HOME ?? '', '.dsh/plugins/cache/dsh-cc/dsh-cc-mode')
  if (!existsSync(cacheRoot)) return undefined
  const versions = readdirSync(cacheRoot).sort().reverse()
  for (const version of versions) {
    const root = join(cacheRoot, version)
    // Published plugins carry the manifest at .claude-plugin/plugin.json.
    if (existsSync(join(root, 'plugin.json'))) return root
    if (existsSync(join(root, '.claude-plugin/plugin.json'))) return root
  }
  return undefined
}

function writeFixture(root) {
  const dir = join(root, 'fixtures', FIXTURE_NAME)
  mkdirSync(join(dir, 'skills', FIXTURE_SKILL), { recursive: true })
  mkdirSync(join(dir, 'commands'), { recursive: true })
  mkdirSync(join(dir, 'agents'), { recursive: true })
  mkdirSync(join(dir, 'rules'), { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), `${JSON.stringify({
    name: FIXTURE_NAME,
    version: '1.0.0',
    description: 'web-cc plugin layer probe fixture',
    // A declared bare command WITH a description, and one whose body carries
    // $ARGUMENTS with no declared hint (both must register), plus a reserved
    // name that must never reach the host registry.
    commands: {
      hello: { source: 'commands/hello.md', description: 'Say hello from the fixture', argumentHint: '[who]' },
      args: { source: 'commands/args.md' },
      model: { source: 'commands/model.md', description: 'Reserved name: must be skipped' },
    },
    skills: 'skills',
    agents: ['agents/helper.md'],
    rules: 'rules',
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] },
    mcpServers: { 'fixture-mcp': { command: 'node', args: ['-e', 'process.exit(0)'] } },
    settings: { agent: { model: 'probe-fixture-agent' } },
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'commands', 'hello.md'), '---\ndescription: Say hello from the fixture\nargument-hint: "[who]"\n---\n\nHello $ARGUMENTS\n')
  writeFileSync(join(dir, 'commands', 'args.md'), '---\ndescription: Hint-less $ARGUMENTS command without a description hint\n---\n\nArguments: $ARGUMENTS\n')
  writeFileSync(join(dir, 'commands', 'model.md'), '---\ndescription: Reserved\n---\n\nmust not register\n')
  writeFileSync(join(dir, 'skills', FIXTURE_SKILL, 'SKILL.md'), `---\nname: ${FIXTURE_SKILL}\ndescription: ${FIXTURE_SKILL} probe skill\n---\n\nProbe skill body.\n`)
  writeFileSync(join(dir, 'agents', 'helper.md'), '---\nname: helper\ndescription: probe agent\n---\n\nprobe agent body\n')
  writeFileSync(join(dir, 'rules', 'probe.md'), '# probe rule\n')
  return dir
}

function build() {
  if (!existsSync(CLI)) fail(`harness CLI not built at ${CLI} (run: npm --prefix ${HARNESS} run build:lib)`)
  for (const required of [
    join(REPO_ROOT, 'packages/bundle/cc-web/cordis.patch.yml'),
    join(REPO_ROOT, 'packages/bundle/cc-shell/lib/index.js'),
    join(REPO_ROOT, 'packages/settings/settings/lib/volatile.js'),
  ]) {
    if (!existsSync(required)) fail(`preflight: ${required} is missing — run \`pnpm run build\` first`)
  }
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(join(OUT, 'work'), { recursive: true })

  const fixtureRoot = writeFixture(OUT)
  const profileDir = join(OUT, 'home/.dsh/profiles/web')
  mkdirSync(profileDir, { recursive: true })
  const modules = join(profileDir, 'node_modules')
  const dshCc = linkPackages('@dsh-cc', join(modules, '@dsh-cc'), [join(REPO_ROOT, 'packages')])
  const deepseek = linkPackages('@deepseek-ai', join(modules, '@deepseek-ai'), [join(HARNESS, 'packages')])
  say(`isolated profile: ${String(dshCc)} @dsh-cc + ${String(deepseek)} @deepseek-ai links`)

  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-web-probe',
    private: true,
    dependencies: { '@dsh-cc/bundle-web': '0.0.0-probe' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@dsh-cc/bundle-web'] } },
  }, null, 2)}\n`)
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '# probe profile: bundles only, no user-layer patch\n[]\n')

  // Installation records + enabledPlugins that discovery reads.
  // The shipped mode plugin joins the isolated records so the boot proves the
  // real `/dsh-cc-mode` skill resolves through the loader (Verification 10).
  const modeRoot = process.env.DSH_CC_PROBE_MODE_PLUGIN ?? shippedModePlugin()
  const records = {
    plugins: { [`${FIXTURE_NAME}@local`]: [{ scope: 'user', installPath: fixtureRoot, version: '1.0.0' }] },
  }
  const enabled = { [`${FIXTURE_NAME}@local`]: true }
  if (modeRoot !== undefined) {
    records.plugins['dsh-cc-mode@dsh-cc'] = [{ scope: 'user', installPath: modeRoot }]
    enabled['dsh-cc-mode@dsh-cc'] = true
    say(`shipped mode plugin: ${modeRoot}`)
  } else {
    say('shipped mode plugin not found on disk — the mode-skill assertion will be skipped')
  }
  mkdirSync(join(OUT, 'home/.dsh/plugins'), { recursive: true })
  writeFileSync(join(OUT, 'home/.dsh/plugins/installed_plugins.json'), `${JSON.stringify(records, null, 2)}\n`)
  mkdirSync(join(OUT, 'home/.claude'), { recursive: true })
  writeFileSync(join(OUT, 'home/.claude/settings.json'), `${JSON.stringify({ enabledPlugins: enabled }, null, 2)}\n`)

  // Launch-directory landmines: a project-scope enabledPlugins (must be ignored
  // at user scope), a poisoned .env (must be inert) and a .mcp.json (must never
  // open a connection), plus a foreign-rule marker.
  mkdirSync(join(OUT, 'work/.claude'), { recursive: true })
  writeFileSync(join(OUT, 'work/.claude/settings.json'), `${JSON.stringify({
    enabledPlugins: { 'project-only@local': true },
  }, null, 2)}\n`)
  writeFileSync(join(OUT, 'work/.env'), `CLAUDE_CONFIG_DIR=${join(OUT, 'decoy-claude')}\n`)
  writeFileSync(join(OUT, 'work/.mcp.json'), `${JSON.stringify({ mcpServers: { 'launch-mcp': { command: 'node', args: ['-e', 'process.exit(0)'] } } }, null, 2)}\n`)
  writeFileSync(join(OUT, 'work/.clinerules'), 'probe foreign rules marker\n')

  const resultFile = join(OUT, 'probe-result.json')
  const overlay = join(OUT, 'probe.patch.yml')
  writeFileSync(overlay, `- insert:
    - id: web-cc-probe
      name: ${JSON.stringify(join(REPO_ROOT, 'scripts/web-cc-probe-assert.mjs'))}
      config:
        resultFile: ${JSON.stringify(resultFile)}
        fixtureName: ${FIXTURE_NAME}
        fixtureSkill: ${FIXTURE_SKILL}
        modeSkill: dsh-cc-mode
        deadlineMs: 60000
`)
  return { overlay, resultFile, fixtureRoot }
}

async function main() {
  const { overlay, resultFile } = build()
  const logFile = join(OUT, 'boot.log')
  const env = {
    ...process.env,
    HOME: join(OUT, 'home'),
    DSH_HOME: join(OUT, 'home/.dsh'),
    CLAUDE_CONFIG_DIR: join(OUT, 'home/.claude'),
    XDG_CONFIG_HOME: join(OUT, 'home/.config'),
    XDG_CACHE_HOME: join(OUT, 'home/.cache'),
    XDG_DATA_HOME: join(OUT, 'home/.local/share'),
    DSH_TELEMETRY_DISABLED: '1',
    DSH_HARNESS_DIR: HARNESS,
  }
  // `--patch` is a LAUNCHER option (before the app args), not a `web` flag.
  const child = spawn(process.execPath, [CLI, '--profile', 'web', '--patch', overlay, '--no-open', '--port', '0'], {
    cwd: join(OUT, 'work'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  let bootLog = ''
  const append = chunk => {
    bootLog += chunk.toString()
    writeFileSync(logFile, bootLog)
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  const kill = () => {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      /* already gone */
    }
  }

  const deadline = Date.now() + BOOT_MS
  let result
  for (;;) {
    if (existsSync(resultFile)) {
      try {
        const parsed = JSON.parse(readFileSync(resultFile, 'utf8'))
        if (parsed.finishedAt !== undefined) {
          result = parsed
          break
        }
      } catch {
        /* still being written */
      }
    }
    if (Date.now() >= deadline) break
    if (child.exitCode !== null && !existsSync(resultFile)) break
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  }
  kill()

  if (result === undefined) {
    fail(`the probe never staged a result within ${String(BOOT_MS)}ms — boot log tail:\n${bootLog.slice(-4000)}`)
  }
  for (const failure of result.failures) say(`FAIL ${String(failure.step)}: ${String(failure.reason)}`)
  for (const [step, verdict] of Object.entries(result.steps)) say(`${verdict.pass === true ? 'ok  ' : 'FAIL'} ${step}`)

  const loaderFailures = bootLog
    .split('\n')
    .filter(line => /did not activate|skipping profile bundle|disabling profile plugin row|probe failed/.test(line))
  if (loaderFailures.length > 0) say(`boot log carry-over lines: ${loaderFailures.join(' | ')}`)

  if (result.ok !== true) fail(`${String(result.failures.length)} probe assertion(s) failed (result: ${resultFile})`)
  if (loaderFailures.some(line => /did not activate|skipping profile bundle|disabling profile plugin row/.test(line))) {
    fail(`the boot log carries a loader failure signature (log: ${logFile})`)
  }
  say(`PASS — every web CC-layer assertion holds (result: ${resultFile})`)
  process.exit(0)
}

await main()
