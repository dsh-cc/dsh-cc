import { describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { SettingsProvider } from '@dsh-cc/settings'
import type { SettingsNamespace } from '@dsh-cc/settings'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
// Harness 0.2.2: `AgentRegistry.inject` includes 'sessionProjections', so the
// registry stays PENDING (and `ctx.agents` is undefined) without this service.
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ccOutputStyles from '../src/output-styles.ts'
import { styleSectionText } from '../src/styles.ts'

/** Harness 0.3.0: live Session fixture (the store's direct create is gone). */
async function liveSession(ctx: Context, id: SessionId, meta?: { cwd?: string }): Promise<Session> {
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
  return createLiveSession(ctx, { id, ...(meta === undefined ? {} : { meta }) })
}


/** In-memory settings provider exercising the real write/commit path. */
class MemorySettings extends SettingsProvider {
  doc: Record<string, unknown> = {}

  get writable(): boolean {
    return true
  }

  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }

  protected persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc = { ...this.doc, [ns]: structuredClone(section) }
    return Promise.resolve()
  }
}

/** Build a live idle agent accepted by command dispatch and session append. */
async function stubAgent(ctx: Context, id: string): { agent: Agent; session: Session } {
  const session = await liveSession(ctx, SessionId(id))
  // Plain-object fake: upstream no longer exports an `Inbox` constructor.
  const nextStep: unknown[] = []
  const inbox = {
    nextTurn: [],
    nextStep,
    clear: () => {},
    append: (target: string, message: unknown) => { if (target === 'next-step') nextStep.push(message) },
    prepend: () => {},
    replace: () => false,
    remove: () => false,
  }
  let status: AgentStatus = 'idle'
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox,
    ctx: new Context(),
    get status() { return status },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject(input) { inbox.append('next-step', input) },
    cancel() { status = 'idle' },
    runMaintenance: task => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  }
  return { agent, session }
}

interface Harness {
  ctx: Context
  agent: Agent
  changeCount: () => number
}

async function harness(config: Record<string, unknown> = {}, withSettings = true): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(CommandRuntime)
    if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
    if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
    if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
    if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  if (withSettings) await ctx.plugin(MemorySettings)
  let count = 0
  ctx.on('system-prompt/change', () => { count += 1 })
  await ctx.plugin(ccOutputStyles, config)
  const { agent } = await stubAgent(ctx, `cc-output-styles-${Math.random()}`)
  await ctx.agents.register(agent)
  return { ctx, agent, changeCount: () => count }
}

/** The rendered text of the newer output-style system section, or undefined. */
async function styleSectionTextOf(h: Harness): Promise<string | undefined> {
  const assembly = await h.ctx.systemPrompt.assemble()
  return assembly.sections.find(section => section.name === ccOutputStyles.OUTPUT_STYLE_SECTION)?.text
}

async function runOutputStyle(h: Harness, suffix = ''): Promise<{ kind: string; text: string }> {
  const execution = await h.ctx.commands.execute(h.agent, `/output-style${suffix}`, [], new AbortController().signal)
  if (execution === undefined) throw new Error('output-style command was not registered')
  return execution.result as { kind: string; text: string }
}

describe('@dsh-cc/prompt-extras/output-styles registration', () => {
  it('is a function plugin with commands + systemPrompt injection and no default export', async () => {
    expect(ccOutputStyles.name).toBe('cc-output-styles')
    expect(ccOutputStyles.inject).toEqual(['systemPrompt', 'commands'])
    expect('default' in ccOutputStyles).toBe(false)
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(ccOutputStyles)).toBe(ccOutputStyles)

    const h = await harness()
    expect(h.ctx.commands.list(h.agent)).toContainEqual(expect.objectContaining({ name: 'output-style' }))
    await h.ctx.fiber.dispose()
  })

  it('restores the composition default when no style is configured', async () => {
    const h = await harness()
    await expect(styleSectionTextOf(h)).resolves.toBe('')
    await h.ctx.fiber.dispose()
  })
})

describe('output-style section text', () => {
  it('renders an empty section for the default style and prose for built-in styles', async () => {
    const h = await harness({ outputStyle: 'default' })
    await expect(styleSectionTextOf(h)).resolves.toBe('')

    const explanatory = await harness({ outputStyle: 'Explanatory' })
    const explanatoryText = await styleSectionTextOf(explanatory)
    expect(explanatoryText).not.toBe('')
    await explanatory.ctx.fiber.dispose()

    const learning = await harness({ outputStyle: 'Learning' })
    const learningText = await styleSectionTextOf(learning)
    expect(learningText).not.toBe('')
    expect(learningText).not.toBe(explanatoryText)
    await learning.ctx.fiber.dispose()
    await h.ctx.fiber.dispose()
  })

  it('switching through settings changes the live section and emits system-prompt/change', async () => {
    const h = await harness({ outputStyle: 'default' })
    expect(await styleSectionTextOf(h)).toBe('')
    const before = h.changeCount()

    await h.ctx.settings.update(ccOutputStyles.OUTPUT_STYLE_SETTINGS_NAMESPACE, { outputStyle: 'Learning' })
    const text = await styleSectionTextOf(h)
    expect(text).not.toBe('')
    expect(text!.toLowerCase()).toContain('todo(human)')
    expect(h.changeCount()).toBeGreaterThan(before)
    await h.ctx.fiber.dispose()
  })

  it('switching without a settings provider still takes effect in-session', async () => {
    const h = await harness({ outputStyle: 'default' }, false)
    expect(await styleSectionTextOf(h)).toBe('')

    const result = await runOutputStyle(h, ' Learning')
    expect(result.kind).toBe('success')
    expect(await styleSectionTextOf(h)).not.toBe('')
    await h.ctx.fiber.dispose()
  })

  it('keeps the default coding instructions by default but replaces them when keep-coding-instructions is false', async () => {
    expect(styleSectionText({
      name: 'concise', description: 'x', prompt: 'Be concise.', builtin: false, keepCodingInstructions: true,
    })).toBe('Be concise.')
    expect(styleSectionText({
      name: 'concise', description: 'x', prompt: 'Be concise.', builtin: false, keepCodingInstructions: false,
    })).not.toBe('Be concise.')
    expect(styleSectionText({
      name: 'concise', description: 'x', prompt: 'Be concise.', builtin: false, keepCodingInstructions: false,
    })).toContain('Be concise.')
  })
})

describe('/output-style human command', () => {
  it('lists the available styles and the current selection without arguments', async () => {
    const h = await harness()
    const result = await runOutputStyle(h)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Explanatory')
    expect(result.text).toContain('Learning')
    expect(result.text).toContain('default')
    await h.ctx.fiber.dispose()
  })

  it('switches the saved style through the settings provider', async () => {
    const h = await harness()
    const result = await runOutputStyle(h, ' Learning')
    expect(result.kind).toBe('success')
    expect(h.ctx.settings.get(ccOutputStyles.OUTPUT_STYLE_SETTINGS_NAMESPACE)).toMatchObject({ outputStyle: 'Learning' })
    await h.ctx.fiber.dispose()
  })

  it('reports an unknown style and lists the available styles', async () => {
    const h = await harness()
    const result = await runOutputStyle(h, ' no-such-style')
    expect(result.kind).toBe('error')
    expect(result.text.toLowerCase()).toContain('no-such-style')
    expect(result.text).toContain('Explanatory')
    expect(result.text).toContain('Learning')
    await h.ctx.fiber.dispose()
  })
})

describe('projectDiscovery: user-only (the web configuration)', () => {
  /** A launch directory and a harness home that each hold one custom style. */
  async function twoLegs(): Promise<{ projectRoot: string; harnessHome: string }> {
    const root = await mkdtemp(join(tmpdir(), 'cc-output-styles-discovery-'))
    const projectRoot = join(root, 'project')
    const harnessHome = join(root, 'home')
    await mkdir(join(projectRoot, '.claude', 'output-styles'), { recursive: true })
    await mkdir(join(harnessHome, 'output-styles'), { recursive: true })
    await writeFile(
      join(projectRoot, '.claude', 'output-styles', 'launch-style.md'),
      '---\ndescription: Launch directory style.\n---\nBe terse.',
    )
    await writeFile(
      join(harnessHome, 'output-styles', 'user-style.md'),
      '---\ndescription: User style.\n---\nBe thorough.',
    )
    return { projectRoot, harnessHome }
  }

  it('keeps the default project-first discovery (TUI/VWA unchanged)', async () => {
    const { projectRoot, harnessHome } = await twoLegs()
    const h = await harness({ projectRoot, harnessHome })
    const result = await runOutputStyle(h)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('launch-style')
    expect(result.text).toContain('user-style')
    await h.ctx.fiber.dispose()
  })

  it('hides a launch-directory style while user-level styles stay selectable', async () => {
    const { projectRoot, harnessHome } = await twoLegs()
    const h = await harness({ projectRoot, harnessHome, projectDiscovery: 'user-only' })
    const listed = await runOutputStyle(h)
    expect(listed.kind).toBe('success')
    expect(listed.text).toContain('user-style')
    expect(listed.text).not.toContain('launch-style')
    // Selecting the launch-directory style is refused: it is not in the library.
    const selected = await runOutputStyle(h, ' launch-style')
    expect(selected.kind).toBe('error')
    expect(selected.text).toContain('Unknown output style "launch-style"')
    // The user-level style still selects and renders.
    const userSelected = await runOutputStyle(h, ' user-style')
    expect(userSelected.kind).toBe('success')
    expect(await styleSectionTextOf(h)).toContain('Be thorough.')
    await h.ctx.fiber.dispose()
  })
})

describe('custom style loading over the composition', () => {
  it('loads custom styles from configured directories and renders the selected one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-output-styles-lib-'))
    const dir = join(root, 'styles')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'concise.md'), '---\ndescription: Short.\nkeep-coding-instructions: false\n---\nBe concise and skip the usual coding preamble.')

    const h = await harness({ outputStyle: 'concise', dirs: [dir] })
    const text = await styleSectionTextOf(h)
    expect(text).toBeDefined()
    expect(text!.toLowerCase()).toContain('concise')
    expect(text!.toLowerCase()).toContain('replaces')
    await h.ctx.fiber.dispose()
  })

  it('fails loud when a custom frontmatter is malformed at load', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-output-styles-bad-'))
    const dir = join(root, 'styles')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'bad.md'), '---\n[unclosed\n---\nbody')

    await expect(harness({ dirs: [dir] })).rejects.toThrow(/frontmatter/i)
  })
})
