#!/usr/bin/env node
// smoke-tui-assemble-probe.mjs — J3 assembly gate for the shipped TUI profile.
//
// Boot B–style in-process `runProfile` on a STAGED tui-profile DSH_HOME
// (same dsh-home + package pool `smoke-profile-boot.sh` materializes, then
// syncs with this repo's @dsh-cc/* build), so the gate exercises exactly the
// composition a user's TUI session would mount — bundle-shell's frozen
// `system-prompt.toolOrder` included.
//
// Why this gate exists (codex r1 #1): the incident it guards shipped green
// (`smoke:profile-boot` passed) because `orderTools()` only runs at
// `SystemPrompt.assemble()`, NOT at boot. The PTY first-frame check by
// construction cannot see the toolOrder-mismatch crash; this probe fixes
// that by driving a real `agents.create()` → preset mount →
// `systemPrompt.assemble({ toolStep })` on BOTH `cc` and `vwa`, mirroring
// §D5's established Boot-B shape (scripts/web-probe-plugin.mjs).
//
// Contract:
//  - picks up the staged TUI profile (dsh-base + @dsh-cc/bundle-permissions
//    + @dsh-cc/bundle-shell + @dsh-cc/bundle-tui) produced by
//    scripts/sync-local-profile.sh;
//  - mounts cc & vwa, runs assemble();
//  - json-staged verdict to <resultFile> (rewritten after each leg);
//  - GREEN on fixed build; RED on un-patched base (names `ralph`).
//
// Usage:
//   node scripts/smoke-tui-assemble-probe.mjs \
//     --home <staged dsh_home> \
//     --result-file <abs path> \
//     --workspace <abs path> \
//     [--cli-bin <path to apps/cli/lib/bin.js>] \
//     [--deadline-ms 60000]
//
// Exit 0 when both legs assemble; exit 1 with the harness diagnostic on
// stderr otherwise. Designed to be invoked from scripts/smoke-profile-boot.sh
// after the PTY marker check, so the two gates share one staging cost.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const HELP = `usage: node smoke-tui-assemble-probe.mjs --home <dsh_home> --result-file <abs> --workspace <abs> [--cli-bin <abs>] [--deadline-ms 60000]`

function fail(msg) {
  process.stderr.write(`smoke-tui-assemble: ${msg}\n`)
  process.exit(2)
}

function parseArgs(argv) {
  const out = {}
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--home') out.home = argv[++i]
    else if (a === '--result-file') out.resultFile = argv[++i]
    else if (a === '--workspace') out.workspace = argv[++i]
    else if (a === '--cli-bin') out.cliBin = argv[++i]
    else if (a === '--deadline-ms') out.deadlineMs = Number(argv[++i])
    else if (a === '--profile') out.profile = argv[++i]
    else if (a === '--help' || a === '-h') { process.stdout.write(HELP + '\n'); process.exit(0) }
    else fail(`unknown flag: ${a}\n${HELP}`)
  }
  for (const key of ['home', 'resultFile', 'workspace']) {
    if (!out[key]) fail(`--${key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())} is required\n${HELP}`)
  }
  out.home = resolve(out.home)
  out.resultFile = resolve(out.resultFile)
  out.workspace = resolve(out.workspace)
  out.deadlineMs = out.deadlineMs ?? 60000
  return out
}

const args = parseArgs(process.argv)
const profileName = args.profile ?? 'tui'
const stagedProfile = join(args.home, 'profiles', profileName)
if (!existsSync(stagedProfile)) {
  fail(`staged profile not found at ${stagedProfile} — run scripts/sync-local-profile.sh ${profileName} first`)
}

// -- Resolve the harness CLI pool the same way scripts/smoke-web-boot.mjs does.
// We need profile-boot.js (runProfile) and app-boot/lib (loadLayeredEnv)
// beside the bin, and we resolve ToolStep through the SAME install anchor so
// module identity lines up with the booted tree.

const fallbackCli = join(dirname(new URL(import.meta.url).pathname), '..', '..', 'deepseek-harness', 'apps', 'cli', 'lib', 'bin.js')
const cliBin = resolve(
  args.cliBin ?? (process.env.DSH_HARNESS_DIR
    ? join(process.env.DSH_HARNESS_DIR, 'apps', 'cli', 'lib', 'bin.js')
    : fallbackCli),
)
if (!existsSync(cliBin)) {
  fail(`harness CLI bin not found at ${cliBin} — set --cli-bin or DSH_HARNESS_DIR`)
}
const cliDir = dirname(cliBin)
const profileBoot = join(cliDir, 'profile-boot.js')
if (!existsSync(profileBoot)) fail(`profile-boot.js not found beside ${cliBin}`)
const harnessRoot = cliDir.includes('/node_modules/@deepseek-ai/dsh/lib')
  ? resolve(cliDir, '..', '..', '..') // npm-global: .../lib → package root
  : resolve(cliDir, '..', '..', '..') // sibling: <harness>/apps/cli/lib → <harness>
const appBootCandidates = [
  join(harnessRoot, 'packages', 'boot', 'app-boot', 'lib', 'index.js'),
  join(cliDir, '..', 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js'),
]
const appBoot = appBootCandidates.find(existsSync)
if (!appBoot) fail(`app-boot lib not found; tried ${appBootCandidates.join(', ')}`)

const reqCli = createRequire(pathToFileURL(cliBin).href)
function importToolsPipeline() {
  const pkg = reqCli.resolve('@deepseek-ai/dsh-tools/package.json')
  const pipelinePath = join(dirname(pkg), 'lib', 'pipeline.js')
  return import(pathToFileURL(pipelinePath).href).then(mod => mod.ToolStep)
}

mkdirSync(args.workspace, { recursive: true })

const { runProfile } = await import(pathToFileURL(profileBoot).href)
const { loadLayeredEnv } = await import(pathToFileURL(appBoot).href)
const ToolStep = await importToolsPipeline()
if (typeof ToolStep?.capture !== 'function') {
  fail(`@deepseek-ai/dsh-tools ToolStep.capture missing at resolved pipeline (module identity mismatch)`)
}

// -- Probe plugin: mounts no substitute services; only interrogates the
// settled tree and writes structured JSON. Mirrors scripts/web-probe-plugin.mjs.

const probeScript = join(args.workspace, 'tui-assemble-probe.mjs')
const resultPath = args.resultFile
const probeSource = `
// Generated by scripts/smoke-tui-assemble-probe.mjs — see fixture dir.
// Shape: default-export an async function(ctx, config) — the cordis plugin
// loader's imminent-call contract, same as scripts/web-probe-plugin.mjs.

function getService(ctx, name) {
  try { return ctx.get(name) } catch { return undefined }
}
async function waitService(ctx, name, deadlineMs) {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    const s = getService(ctx, name)
    if (s !== undefined) return s
    if (Date.now() >= deadline) throw new Error('service "' + name + '" unavailable within ' + deadlineMs + 'ms')
    await new Promise(r => setTimeout(r, 300))
  }
}

export default async function tuiAssembleProbe(ctx, config) {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  const pipelineMod = await import(config.toolStepPath)
  const ToolStep = pipelineMod.ToolStep
  const record = obj => {
    mkdirSync(dirname(config.resultFile), { recursive: true })
    writeFileSync(config.resultFile, JSON.stringify(obj, null, 2))
  }
  const result = { ok: false, steps: { assemble: { pass: true, presets: {} }, universe: {} } }
  const deadline = config.deadlineMs
  try {
    const agents = await waitService(ctx, 'agents', deadline)
    const presets = await waitService(ctx, 'agentPresets', deadline)
    const systemPrompt = await waitService(ctx, 'systemPrompt', deadline)
    const tools = await waitService(ctx, 'tools', deadline)

    // Diagnostic leg: dump the effective toolOrder + the agent-scope
    // restrictable universe + which toolOrder names resolve unknown. This is
    // the failure-drive data the incident class needs on the record.
    const probeAgent = await agents.create({
      sessionId: 'tui-probe-debug-' + Date.now().toString(36),
      setup: async agentCtx => { await presets.mount(agentCtx, 'cc') },
    })
    try {
      const toolOrder = typeof systemPrompt.toolOrder === 'function' ? systemPrompt.toolOrder() : undefined
      const restrictable = typeof tools.restrictableNames === 'function'
        ? [...tools.restrictableNames(probeAgent.agent)].sort()
        : undefined
      const schemas = typeof tools.schemas === 'function' ? tools.schemas(probeAgent.agent).map(s => s.name).sort() : undefined
      result.steps.universe = { toolOrder, restrictable, schemas }
    } finally {
      await probeAgent.dispose?.()
    }

    for (const preset of ['cc', 'vwa']) {
      try {
        const handle = await agents.create({
          sessionId: 'tui-probe-' + preset + '-' + Date.now().toString(36),
          setup: async agentCtx => { await presets.mount(agentCtx, preset) },
        })
        try {
          const assembly = await systemPrompt.assemble({
            scope: handle.agent,
            agent: handle.agent,
            toolStep: ToolStep.capture(tools, handle.agent),
          })
          result.steps.assemble.presets[preset] = {
            pass: true,
            sections: Array.isArray(assembly?.sections) ? assembly.sections.length : undefined,
          }
        } finally {
          await handle.dispose?.()
        }
      } catch (error) {
        result.steps.assemble.pass = false
        result.steps.assemble.presets[preset] = {
          pass: false,
          error: String(error instanceof Error ? error.message : error),
        }
        record(result)
      }
    }
    result.ok = result.steps.assemble.pass
  } catch (error) {
    result.steps.assemble.pass = false
    result.steps.assemble.error = String(error instanceof Error ? error.message : error)
  }
  record(result)
  if (!result.ok) {
    throw new Error('tui-assemble-probe: assemble failed (see ' + config.resultFile + ')')
  }
}
`
writeFileSync(probeScript, probeSource)

// Syntax-check the generated source before spawning the runner, so a broken
// generator cannot masquerade as a profile failure.
{
  const { spawnSync } = await import('node:child_process')
  const syntax = spawnSync(process.execPath, ['--check', probeScript], { encoding: 'utf8' })
  if (syntax.status !== 0) {
    fail(`generated probe is not valid ESM: ${syntax.stderr}\n--- source ---\n${probeSource}`)
  }
}

// The ToolStep resolution path is shared with the orchestrator so both sides
// see the exact same @deepseek-ai/dsh-tools/lib/pipeline.js instance.
const pipelinePkg = reqCli.resolve('@deepseek-ai/dsh-tools/package.json')
const toolStepPath = join(dirname(pipelinePkg), 'lib', 'pipeline.js')

const overlay = join(args.workspace, 'tui-probe.patch.yml')
const yamlScalar = value => `'${String(value).replaceAll("'", "''")}'`
writeFileSync(
  overlay,
  [
    `- insert:`,
    `    - id: tui-assemble-probe`,
    `      name: ${yamlScalar(probeScript)}`,
    `      config:`,
    `        resultFile: ${yamlScalar(resultPath)}`,
    `        toolStepPath: ${yamlScalar(resolve(toolStepPath))}`,
    `        deadlineMs: ${String(args.deadlineMs)}`,
  ].join('\n') + '\n',
)

// Point the whole runProfile resolution at the staged home. loadLayeredEnv
// reads DSH_HOME off process.env (verified 2026-12-31: env.get('DSH_HOME')
// returns process value when set), so it MUST be staged before runProfile is
// called or the probe silently boots the operator's real ~/.dsh tree.
process.env.DSH_HOME = args.home

const { shutdown } = await runProfile({
  environment: loadLayeredEnv('dsh', args.home, line => process.stderr.write(line)),
  profile: profileName,
  patchFiles: [overlay],
  args: ['--port', '0', '--no-open'],
})
process.stdout.write('tui-assemble-probe: profile settled\n')
await new Promise(resolve => setTimeout(resolve, 2000))
await shutdown.shutdown(0)
setTimeout(() => { process.exitCode = process.exitCode ?? 0; process.exit(process.exitCode) }, 10_000).unref()
