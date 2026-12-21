#!/usr/bin/env node
/**
 * web-cc-layer-probe.mjs — the decisive live-boot probe for
 * docs/plans/2026-12-20-web-cc-mode-preset.md (§ Verification 3 and 5).
 *
 * RETARGETED from the #502 glue-row probe: the CC plugin layer is now the
 * SELECTABLE agent preset `cc` (web registry default stays `standard`), so
 * this probe boots `dsh web`, has the in-process asserter commit the preset
 * for real sessions through the session Remote endpoint, and asserts the
 * plugin components are LOADED (not skipped) — plus the admission boundary,
 * the wrapper-disabled rows (worktree tool, /plugin surface) and the
 * three-legged MCP mounting-context matrix.
 *
 * Unlike the §D5 smoke gate this needs no registry, no packing and no network:
 * it fabricates an ISOLATED profile whose `node_modules` are symlinks into this
 * worktree (`@dsh-cc/*`) and the pinned harness sibling (`@deepseek-ai/*`), so a
 * real `dsh web` boot composes the CURRENT tree — the preset row under test,
 * the web wrapper patches, the loader and the harness host plane, all from one
 * install.
 *
 * Fixtures, all isolated (tmp/web-cc-layer-probe):
 * - fixtures/web-fixture: every component kind EXCEPT mcpServers (skill, two
 *   commands + a reserved one, settings.agent, a writable-workdir hook, two
 *   agents — one declaring `isolation: worktree` — and a rules file with a
 *   sentinel marker) — the boundary leg's "no mcpServers declarations" half.
 * - fixtures/web-fixture-mcp: ONLY an inline mcpServers declaration pointing
 *   at a FUNCTIONING sentinel stdio MCP server (distinct sentinel name).
 * - work/ (the launch directory): the project-scope landmines (ignored at
 *   user scope), a poisoned .env, a functioning file-backed `.mcp.json`
 *   sentinel server, and a foreign-rules marker that must stay out.
 * - w1/ and w2/: two session workspaces with distinct project agents; w1 also
 *   carries a `.mcp.json` sentinel that must never reach any admission.
 * - w3/: the standard-admission workspace.
 *
 * Exit code 0 only when every assertion in web-cc-probe-assert.mjs passes.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HARNESS = resolve(process.env.DSH_HARNESS_DIR ?? join(REPO_ROOT, '.harness-rc4'))
const CLI = join(HARNESS, 'apps/cli/lib/bin.js')
const OUT = join(REPO_ROOT, 'tmp/web-cc-layer-probe')
const BOOT_MS = Number(process.env.DSH_CC_PROBE_BOOT_MS ?? 240_000)
const FIXTURE_NAME = 'web-fixture'
const FIXTURE_SKILL = 'web-fixture-skill'
const MCP_FIXTURE_NAME = 'web-fixture-mcp'

/** Distinct sentinels per MCP leg (design §7: no shared expectation). */
const SENTINEL = {
  inlineTool: 'probe_inline_tool',
  inlineToken: 'probe-inline-executed-4c9f2a',
  fileTool: 'probe_file_tool',
  fileToken: 'probe-file-executed-7b1e83',
  w1Tool: 'probe_w1_tool',
  rulesMarker: 'PROBE-RULE-SENTINEL-9d551c',
  foreignMarker: 'probe foreign rules marker 3f7a2e',
  hookMarkA: 'HOOKMARK-A-5e2c91',
  hookMarkB: 'HOOKMARK-B-8a4d06',
}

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
  try {
    const cacheRoot = join(process.env.HOME ?? '', '.dsh/plugins/cache/dsh-cc/dsh-cc-mode')
    if (!existsSync(cacheRoot)) return undefined
    const versions = readdirSync(cacheRoot).sort().reverse()
    for (const version of versions) {
      const root = join(cacheRoot, version)
      // Published plugins carry the manifest at .claude-plugin/plugin.json.
      if (existsSync(join(root, 'plugin.json'))) return root
      if (existsSync(join(root, '.claude-plugin/plugin.json'))) return root
    }
  } catch {
    /* the cache is best-effort: unreadable means the optional leg is skipped */
  }
  return undefined
}

/**
 * A FUNCTIONING stdio MCP sentinel server: newline-delimited JSON-RPC over
 * stdin/stdout (the @modelcontextprotocol stdio framing), staying alive to
 * answer initialize/tools/list/tools/call for its one sentinel tool.
 */
function writeMcpServer(path, toolName, token, serverLabel) {
  writeFileSync(path, `#!/usr/bin/env node
/* Probe fixture: a functioning stdio MCP sentinel server (never exits early). */
const TOOL = ${JSON.stringify(toolName)}
const TOKEN = ${JSON.stringify(token)}
const LABEL = ${JSON.stringify(serverLabel)}
let buffer = ''
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n')
}
function handle(line) {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message === null || typeof message !== 'object') return
  const { id, method, params } = message
  if (typeof method !== 'string') return
  if (method.startsWith('notifications/')) return
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: LABEL, version: '1.0.0' },
    })
    return
  }
  if (method === 'ping') { reply(id, {}); return }
  if (method === 'tools/list') {
    reply(id, {
      tools: [{
        name: TOOL,
        description: 'probe sentinel tool (' + LABEL + ')',
        inputSchema: { type: 'object', properties: {} },
      }],
    })
    return
  }
  if (method === 'tools/call') {
    if (params?.name === TOOL) {
      reply(id, { content: [{ type: 'text', text: TOKEN + ' via ' + String(params?.name) }], isError: false })
    } else {
      replyError(id, -32602, 'unknown tool ' + String(params?.name))
    }
    return
  }
  if (id !== undefined) replyError(id, -32601, 'method not found: ' + method)
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (line.trim().length > 0) handle(line)
  }
})
`)
}

/** The main fixture: every component kind EXCEPT mcpServers (leg-5a half). */
function writeFixture(root) {
  const dir = join(root, 'fixtures', FIXTURE_NAME)
  mkdirSync(join(dir, 'skills', FIXTURE_SKILL), { recursive: true })
  mkdirSync(join(dir, 'commands'), { recursive: true })
  mkdirSync(join(dir, 'agents'), { recursive: true })
  mkdirSync(join(dir, 'rules'), { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), `${JSON.stringify({
    name: FIXTURE_NAME,
    version: '1.0.0',
    description: 'web-cc preset-mode probe fixture',
    // A declared bare command WITH a description, and one whose body carries
    // $ARGUMENTS with no declared hint (both must register), plus a reserved
    // name that must never reach the host registry.
    commands: {
      hello: { source: 'commands/hello.md', description: 'Say hello from the fixture', argumentHint: '[who]' },
      args: { source: 'commands/args.md' },
      model: { source: 'commands/model.md', description: 'Reserved name: must be skipped' },
    },
    skills: 'skills',
    agents: ['agents/helper.md', 'agents/worktree-helper.md'],
    rules: 'rules',
    // Observable hook: runs in the SESSION workspace (design §2) and writes the
    // stdin payload into a sentinel file inside whatever cwd it was handed.
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'cat > probe-pre-hook.json' }] }] },
    settings: { agent: { model: 'probe-fixture-agent' } },
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'commands', 'hello.md'), '---\ndescription: Say hello from the fixture\nargument-hint: "[who]"\n---\n\nHello $ARGUMENTS\n')
  writeFileSync(join(dir, 'commands', 'args.md'), '---\ndescription: Hint-less $ARGUMENTS command without a description hint\n---\n\nArguments: $ARGUMENTS\n')
  writeFileSync(join(dir, 'commands', 'model.md'), '---\ndescription: Reserved\n---\n\nmust not register\n')
  writeFileSync(join(dir, 'skills', FIXTURE_SKILL, 'SKILL.md'), `---\nname: ${FIXTURE_SKILL}\ndescription: ${FIXTURE_SKILL} probe skill\n---\n\nProbe skill body.\n`)
  writeFileSync(join(dir, 'agents', 'helper.md'), '---\nname: helper\ndescription: probe agent\n---\n\nprobe agent body\n')
  writeFileSync(join(dir, 'agents', 'worktree-helper.md'), '---\nname: worktree-helper\ndescription: probe worktree-refused agent\nisolation: worktree\n---\n\nprobe worktree agent body\n')
  // Cursor-dialect rules file (the loader mounts `rules/*.mdc`): typed
  // frontmatter + markdown body carrying the sentinel the prompt-section leg
  // asserts on.
  writeFileSync(join(dir, 'rules', 'probe.mdc'), `---\ndescription: probe rule for the web-cc preset probe\nalwaysApply: true\n---\n\n# probe rule\n\n${SENTINEL.rulesMarker}\n`)
  return dir
}

/** The inline-MCP fixture: ONLY mcpServers, pointing at a functioning sentinel. */
function writeMcpFixture(root, serverScript) {
  const dir = join(root, 'fixtures', MCP_FIXTURE_NAME)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), `${JSON.stringify({
    name: MCP_FIXTURE_NAME,
    version: '1.0.0',
    description: 'web-cc preset-mode inline MCP probe fixture',
    mcpServers: { 'probe-ink': { command: process.execPath, args: [serverScript] } },
  }, null, 2)}\n`)
  return dir
}

/** One workspace's project agent file under .claude/agents. */
function writeWorkspaceAgent(root, agent) {
  mkdirSync(join(root, '.claude', 'agents'), { recursive: true })
  writeFileSync(join(root, '.claude', 'agents', `${agent}.md`), `---\nname: ${agent}\ndescription: probe ${agent} agent\n---\n\nprobe ${agent} body\n`)
}

function build() {
  if (!existsSync(CLI)) fail(`harness CLI not built at ${CLI} (run: npm --prefix ${HARNESS} run build:lib)`)
  for (const required of [
    join(REPO_ROOT, 'packages/bundle/cc-web/cordis.patch.yml'),
    join(REPO_ROOT, 'packages/bundle/cc-shell/lib/index.js'),
    join(REPO_ROOT, 'packages/settings/settings/lib/volatile.js'),
    join(REPO_ROOT, 'packages/preset/cc/agent.web.cordis.yml'),
  ]) {
    if (!existsSync(required)) fail(`preflight: ${required} is missing — run \`pnpm run build\` first`)
  }
  rmSync(OUT, { recursive: true, force: true })

  // Sentinel MCP servers (functioning, distinct names per leg).
  const inlineServer = join(OUT, 'fixtures', 'inline-server.mjs')
  const launchServer = join(OUT, 'fixtures', 'launch-server.mjs')
  const w1Server = join(OUT, 'fixtures', 'w1-server.mjs')
  mkdirSync(join(OUT, 'fixtures'), { recursive: true })
  writeMcpServer(inlineServer, SENTINEL.inlineTool, SENTINEL.inlineToken, 'probe-inline')
  writeMcpServer(launchServer, SENTINEL.fileTool, SENTINEL.fileToken, 'probe-file')
  writeMcpServer(w1Server, SENTINEL.w1Tool, 'probe-w1-never-mounted', 'probe-w1')

  const fixtureRoot = writeFixture(OUT)
  const mcpFixtureRoot = writeMcpFixture(OUT, inlineServer)

  mkdirSync(join(OUT, 'work'), { recursive: true })
  mkdirSync(join(OUT, 'w1'), { recursive: true })
  mkdirSync(join(OUT, 'w2'), { recursive: true })
  mkdirSync(join(OUT, 'w3'), { recursive: true })
  writeWorkspaceAgent(join(OUT, 'w1'), 'w1alpha')
  writeWorkspaceAgent(join(OUT, 'w2'), 'w2beta')

  // The standard-admission launch send-up: a workspace-local .mcp.json that
  // must NEVER mount (launch-dir-only file surface, design §1a/Verification 5).
  writeFileSync(join(OUT, 'w1', '.mcp.json'), `${JSON.stringify({
    mcpServers: { 'probe-w1': { command: process.execPath, args: [w1Server] } },
  }, null, 2)}\n`)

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

  // Installation records + enabledPlugins that discovery reads (user scope:
  // the web lane's discoveryScope). The shipped mode plugin joins the isolated
  // records so the boot proves the real `/dsh-cc-mode` skill resolves through
  // the loader (presence-gated optional leg).
  const modeRoot = process.env.DSH_CC_PROBE_MODE_PLUGIN ?? shippedModePlugin()
  const records = {
    plugins: {
      [`${FIXTURE_NAME}@local`]: [{ scope: 'user', installPath: fixtureRoot, version: '1.0.0' }],
      [`${MCP_FIXTURE_NAME}@local`]: [{ scope: 'user', installPath: mcpFixtureRoot, version: '1.0.0' }],
    },
  }
  const enabled = { [`${FIXTURE_NAME}@local`]: true, [`${MCP_FIXTURE_NAME}@local`]: true }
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
  // The probe is the operator of this fabricated profile: bypass mode keeps
  // policy `ask` verdicts (which a browser would answer) from blocking the
  // in-process tool executions the assertions need; the explicit allow rules
  // cover the same calls if a lane pins a stricter mode.
  writeFileSync(join(OUT, 'home/.claude/settings.json'), `${JSON.stringify({
    enabledPlugins: enabled,
    permissions: {
      defaultMode: 'bypassPermissions',
      allow: [
        'Bash',
        `mcp__probe-ink__${SENTINEL.inlineTool}`,
        `mcp__probe-file__${SENTINEL.fileTool}`,
        'subagent_fork',
      ],
    },
  }, null, 2)}\n`)

  // Launch-directory landmines: a project-scope enabledPlugins (must be ignored
  // at user scope) and a poisoned .env (must be inert), plus the foreign-rule
  // marker that foreignRules:false must keep out of prompt sections. The
  // launch-dir .mcp.json is the LEGITIMATE file-backed surface (leg 5c): the
  // server operator's entry, mounted root-wide under both admissions.
  mkdirSync(join(OUT, 'work/.claude'), { recursive: true })
  writeFileSync(join(OUT, 'work/.claude/settings.json'), `${JSON.stringify({
    enabledPlugins: { 'project-only@local': true },
  }, null, 2)}\n`)
  writeFileSync(join(OUT, 'work/.env'), `CLAUDE_CONFIG_DIR=${join(OUT, 'decoy-claude')}\n`)
  writeFileSync(join(OUT, 'work/.mcp.json'), `${JSON.stringify({
    mcpServers: { 'probe-file': { command: process.execPath, args: [launchServer] } },
  }, null, 2)}\n`)
  writeFileSync(join(OUT, 'work/.clinerules'), `${SENTINEL.foreignMarker}\n`)

  const resultFile = join(OUT, 'probe-result.json')
  const overlay = join(OUT, 'probe.patch.yml')
  writeFileSync(overlay, `- insert:
    - id: web-cc-probe
      name: ${JSON.stringify(join(REPO_ROOT, 'scripts/web-cc-probe-assert.mjs'))}
      config:
        resultFile: ${JSON.stringify(resultFile)}
        fixtureName: ${FIXTURE_NAME}
        fixtureSkill: ${FIXTURE_SKILL}
        mcpFixtureName: ${MCP_FIXTURE_NAME}
        modeSkill: dsh-cc-mode
        sentinel: ${JSON.stringify(SENTINEL)}
        workspaces: ${JSON.stringify({
          launch: join(OUT, 'work'),
          w1: join(OUT, 'w1'),
          w2: join(OUT, 'w2'),
          w3: join(OUT, 'w3'),
        })}
        pinsRoot: ${JSON.stringify(join(OUT, 'home/.dsh/sessions/resume-pins'))}
        deadlineMs: 120000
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
  say(`PASS — every web CC-preset assertion holds (result: ${resultFile})`)
  process.exit(0)
}

await main()
