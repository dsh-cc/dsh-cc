import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { parsePluginManifest } from '../src/manifest.ts'
import { mountCommands } from '../src/commands.ts'
import { mountHooks } from '../src/hooks.ts'
import { mountMcpServers } from '../src/mcp.ts'
import { mountSettings } from '../src/settings.ts'
import { mountAgents } from '../src/agents.ts'
import { tempPluginRoot, writeFileAt } from './helpers.ts'

describe('mountCommands', () => {
  const makeAgent = () => {
    const sent: unknown[] = []
    return {
      sent,
      agent: { followup: (message: unknown) => { sent.push(message) } },
    }
  }
  const textOf = (message: unknown): string => {
    const content = (message as { content?: Array<{ text?: string }> }).content ?? []
    return content.map(part => part.text ?? '').join('')
  }
  const seamPushing = (defs: Array<unknown>) => ({
    register: (d: unknown) => { defs.push(d); return () => {} },
  })

  it('registers one bare name per command (colon names stay off the registry)', () => {
    const manifest = parsePluginManifest({
      name: 'p',
      commands: { hello: { content: 'say hi' }, byebye: { content: 'say bye' } },
    }, 'p')
    const defs: Array<{ name: string }> = []
    const { disposers, mounted, tally } = mountCommands({
      pluginRoot: '/tmp',
      manifest,
      commands: seamPushing(defs),
    })
    expect(tally.result().loaded).toBe(2)
    expect(tally.result().failed).toBe(0)
    expect(defs.map(d => d.name)).toEqual(['hello', 'byebye'])
    expect(disposers).toHaveLength(2)
    // The colon display form is served through the mounted-command channel.
    expect(mounted.map(c => c.info.name)).toEqual(['p:hello', 'p:byebye'])
    expect(mounted.map(c => c.info.plugin)).toEqual(['p', 'p'])
  })

  it('records a skipped command when its bare name is already registered', () => {
    const manifest = parsePluginManifest({ name: 'p', commands: { hello: { content: 'hi' } } }, 'p')
    const defs: Array<{ name: string }> = []
    const { disposers, mounted, tally } = mountCommands({
      pluginRoot: '/tmp',
      manifest,
      commands: {
        register: () => { throw new Error('name already registered') },
      },
    })
    expect(defs).toEqual([])
    expect(tally.result().loaded).toBe(0)
    expect(tally.result().skipped).toBe(1)
    expect(tally.result().reasons.some(reason => /bare name "hello" not registered/.test(reason))).toBe(true)
    expect(disposers).toHaveLength(0)
    expect(mounted).toEqual([])
  })

  it('registers a bare name even when it equals the plugin name (single-name form)', () => {
    const manifest = parsePluginManifest({ name: 'review', commands: { review: { content: 'hi' } } }, 'review')
    const defs: Array<{ name: string }> = []
    const { mounted, tally } = mountCommands({ pluginRoot: '/tmp', manifest, commands: seamPushing(defs) })
    expect(tally.result().loaded).toBe(1)
    expect(defs.map(d => d.name)).toEqual(['review'])
    expect(mounted.map(c => c.info.name)).toEqual(['review:review'])
  })

  it('skips commands when the commands seam is absent', () => {
    const manifest = parsePluginManifest({ name: 'p' }, 'p')
    const { tally } = mountCommands({ pluginRoot: '/tmp', manifest, commands: undefined })
    const result = tally.result()
    expect(result.skipped).toBe(1)
    expect(result.loaded).toBe(0)
  })

  it('reports a command whose source file is missing as failed', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      const manifest = parsePluginManifest({ name: 'p', commands: { a: { source: './missing.md' } } }, 'p')
      const { tally } = mountCommands({ pluginRoot: root, manifest, commands: { register: () => () => {} } })
      const result = tally.result()
      expect(result.failed).toBe(1)
      expect(result.reasons[0]).toMatch(/could not read command file/)
    } finally {
      await dispose()
    }
  })

  it('injects a source command file as a user prompt instead of echoing it', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'hello.md', '# hello')
      const manifest = parsePluginManifest({ name: 'p', commands: { hello: { source: './hello.md' } } }, 'p')
      const defs: Array<{ handler(invocation: unknown): Promise<unknown> }> = []
      mountCommands({ pluginRoot: root, manifest, commands: seamPushing(defs) })
      const { sent, agent } = makeAgent()
      const result = await defs[0]!.handler({ agent, rawInput: '' })
      expect(result).toEqual({ kind: 'success' })
      expect(sent).toHaveLength(1)
      expect(textOf(sent[0])).toBe('# hello')
      expect((sent[0] as { source?: { kind?: string } }).source?.kind).toBe('user')
    } finally {
      await dispose()
    }
  })

  it('substitutes $ARGUMENTS with the invocation raw input', async () => {
    const manifest = parsePluginManifest({
      name: 'p',
      commands: { rescue: { content: 'Fix $ARGUMENTS now' } },
    }, 'p')
    const defs: Array<{ handler(invocation: unknown): Promise<unknown> }> = []
    mountCommands({ pluginRoot: '/tmp', manifest, commands: seamPushing(defs) })
    const { sent, agent } = makeAgent()
    const result = await defs[0]!.handler({ agent, rawInput: 'the flaky test' })
    expect(result).toEqual({ kind: 'success' })
    expect(textOf(sent[0])).toBe('Fix the flaky test now')
  })

  it('reports success when an async followup resolves', async () => {
    const manifest = parsePluginManifest({
      name: 'p',
      commands: { rescue: { content: 'Fix $ARGUMENTS' } },
    }, 'p')
    const defs: Array<{ handler(invocation: unknown): Promise<unknown> }> = []
    mountCommands({ pluginRoot: '/tmp', manifest, commands: seamPushing(defs) })
    const sent: unknown[] = []
    const result = await defs[0]!.handler({
      agent: { followup: (message: unknown) => { sent.push(message); return Promise.resolve('id') } },
      rawInput: 'it',
    })
    expect(result).toEqual({ kind: 'success' })
    expect(textOf(sent[0])).toBe('Fix it')
  })

  it('folds a rejected async followup into an error result instead of an unhandled rejection', async () => {
    const manifest = parsePluginManifest({
      name: 'p',
      commands: { rescue: { content: 'Fix it' } },
    }, 'p')
    const defs: Array<{ handler(invocation: unknown): Promise<unknown> }> = []
    mountCommands({ pluginRoot: '/tmp', manifest, commands: seamPushing(defs) })
    const result = await defs[0]!.handler({
      agent: { followup: () => Promise.reject(new Error('agent busy')) },
      rawInput: '',
    })
    expect(result).toEqual({ kind: 'error', text: expect.stringContaining('agent busy') })
  })

  it('reports a synchronous followup throw as an error result', async () => {
    const manifest = parsePluginManifest({
      name: 'p',
      commands: { rescue: { content: 'Fix it' } },
    }, 'p')
    const defs: Array<{ handler(invocation: unknown): Promise<unknown> }> = []
    mountCommands({ pluginRoot: '/tmp', manifest, commands: seamPushing(defs) })
    const result = await defs[0]!.handler({
      agent: { followup: () => { throw new Error('no agent') } },
      rawInput: '',
    })
    expect(result).toEqual({ kind: 'error', text: expect.stringContaining('no agent') })
  })

  it('strips frontmatter and surfaces description and argument hint from a command file', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'hello.md', '---\ndescription: Say hello\nargument-hint: "[name]"\n---\n\n# hello body\n')
      const manifest = parsePluginManifest({ name: 'p', commands: { hello: { source: './hello.md' } } }, 'p')
      const defs: Array<{
        name: string
        description: string
        input?: { hint: string }
        handler(invocation: unknown): Promise<unknown>
      }> = []
      mountCommands({ pluginRoot: root, manifest, commands: seamPushing(defs) })
      expect(defs[0]!.description).toBe('Say hello')
      expect(defs[0]!.input?.hint).toBe('[name]')
      const { sent, agent } = makeAgent()
      await defs[0]!.handler({ agent, rawInput: '' })
      const text = textOf(sent[0])
      expect(text).not.toContain('---')
      expect(text).toContain('# hello body')
    } finally {
      await dispose()
    }
  })

  it('lets manifest description and argument hint override file frontmatter', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'hello.md', '---\ndescription: File loses\nargument-hint: "[file]"\n---\n\nbody\n')
      const manifest = parsePluginManifest({
        name: 'p',
        commands: { hello: { source: './hello.md', description: 'Manifest wins', argumentHint: '[override]' } },
      }, 'p')
      const defs: Array<{ description: string; input?: { hint: string } }> = []
      mountCommands({ pluginRoot: root, manifest, commands: seamPushing(defs) })
      expect(defs[0]!.description).toBe('Manifest wins')
      expect(defs[0]!.input?.hint).toBe('[override]')
    } finally {
      await dispose()
    }
  })

  it('scans commands/*.md when the manifest omitted commands', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'commands/foo.md', '# foo')
      const defs: Array<{ name: string }> = []
      const { disposers, tally } = mountCommands({
        pluginRoot: root,
        manifest: parsePluginManifest({ name: 'p' }, 'p'),
        commands: seamPushing(defs),
      })
      expect(tally.result().loaded).toBe(1)
      expect(defs.map(d => d.name)).toEqual(['foo'])
      expect(disposers).toHaveLength(1)
    } finally {
      await dispose()
    }
  })

  it('does not scan commands/ when the manifest declared commands', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'commands/foo.md', '# foo')
      const defs: Array<{ name: string }> = []
      const { tally } = mountCommands({
        pluginRoot: root,
        manifest: parsePluginManifest({ name: 'p', commands: { hello: { content: 'hi' } } }, 'p'),
        commands: seamPushing(defs),
      })
      expect(tally.result().loaded).toBe(1)
      expect(defs.map(d => d.name)).toEqual(['hello'])
    } finally {
      await dispose()
    }
  })

  it('skips nested command directories with a reason instead of registering them', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'commands/sub/x.md', '# nested')
      await writeFileAt(root, 'commands/bar.md', '# bar')
      const defs: Array<{ name: string }> = []
      const { tally } = mountCommands({
        pluginRoot: root,
        manifest: parsePluginManifest({ name: 'p' }, 'p'),
        commands: seamPushing(defs),
      })
      expect(defs.map(d => d.name)).toEqual(['bar'])
      expect(tally.result().skipped).toBeGreaterThanOrEqual(1)
      expect(tally.result().reasons.some(reason => /nested commands directory/.test(reason))).toBe(true)
    } finally {
      await dispose()
    }
  })
})

describe('mountHooks', () => {
  it('skips hooks when the hooks seam is absent', () => {
    const manifest = parsePluginManifest({ name: 'p' }, 'p')
    const { tally } = mountHooks({ pluginRoot: '/tmp', manifest, hooks: undefined })
    const result = tally.result()
    expect(result.skipped).toBe(1)
    expect(result.loaded).toBe(0)
  })

  it('injects inline manifest hooks through the seam', () => {
    const manifest = parsePluginManifest({
      name: 'p',
      hooks: { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ command: 'echo hi' }] }] } },
    }, 'p')
    let merged: unknown
    const { tally } = mountHooks({
      pluginRoot: '/tmp',
      manifest,
      hooks: { mergePluginHooks: (name, config) => { merged = { name, config }; return () => {} } },
    })
    const result = tally.result()
    expect(result.loaded).toBe(1)
    const record = merged as { name: string; config: unknown }
    expect(record.name).toBe('p')
    expect((record.config as Record<string, unknown>)['PreToolUse']).toBeDefined()
  })

  it('injects hooks from hooks/hooks.json', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'hooks/hooks.json', JSON.stringify({ hooks: { SessionStart: [] } }))
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      let merged: unknown
      const { tally } = mountHooks({
        pluginRoot: root,
        manifest,
        hooks: { mergePluginHooks: (name, config) => { merged = { name, config }; return () => {} } },
      })
      expect(tally.result().loaded).toBe(1)
      expect((merged as { config: Record<string, unknown> }).config['SessionStart']).toEqual([])
    } finally {
      await dispose()
    }
  })

  it('passes (pluginName, config, pluginRoot) to the seam for hooks/hooks.json', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'hooks/hooks.json', JSON.stringify({ hooks: { SessionStart: [] } }))
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const merged: unknown[] = []
      const seam = { mergePluginHooks: (...args: unknown[]) => { merged.push(args); return () => {} } }
      const { tally } = mountHooks({ pluginRoot: root, manifest, hooks: seam })
      expect(tally.result().loaded).toBe(1)
      // The third argument is the plugin root, for ${CLAUDE_PLUGIN_ROOT} substitution.
      expect(merged[0]).toEqual(['p', { SessionStart: [] }, root])
    } finally {
      await dispose()
    }
  })
})

describe('mountMcpServers', () => {
  it('skips mcpServers when the mcp seam is absent', () => {
    const manifest = parsePluginManifest({ name: 'p' }, 'p')
    const { tally } = mountMcpServers({ pluginRoot: '/tmp', manifest, mcp: undefined })
    const result = tally.result()
    expect(result.skipped).toBe(1)
    expect(result.loaded).toBe(0)
  })

  it('registers inline mcp servers through the seam', () => {
    const manifest = parsePluginManifest({ name: 'p', mcpServers: { one: { command: 'a' }, two: { command: 'b' } } }, 'p')
    const seen: string[] = []
    const { tally } = mountMcpServers({
      pluginRoot: '/tmp',
      manifest,
      mcp: { registerServer: (name) => { seen.push(name); return () => {} } },
    })
    expect(tally.result().loaded).toBe(2)
    expect(seen).toEqual(['one', 'two'])
  })

  it('registers servers from an mcp.json path', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, '.mcp.json', JSON.stringify({ mcpServers: { fileServer: { command: 'x' } } }))
      const manifest = parsePluginManifest({ name: 'p', mcpServers: './.mcp.json' }, 'p')
      const seen: string[] = []
      const { tally } = mountMcpServers({
        pluginRoot: root,
        manifest,
        mcp: { registerServer: (name) => { seen.push(name); return () => {} } },
      })
      expect(tally.result().loaded).toBe(1)
      expect(seen).toEqual(['fileServer'])
    } finally {
      await dispose()
    }
  })

  it('cursor-dialect ${VAR} interpolation resolves through the threaded provenance lookup, never the ambient env (design §4)', () => {
    // The materialized launch-`.env` value the OLD ambient read would expand.
    const stagedPoison = process.env.MCP_CURSOR_POISONED
    const stagedUser = process.env.MCP_CURSOR_USERPROV
    process.env.MCP_CURSOR_POISONED = 'ambient-poison'
    delete process.env.MCP_CURSOR_USERPROV
    try {
      const manifest = parsePluginManifest(
        {
          name: 'p',
          mcpServers: {
            probe: { command: '${MCP_CURSOR_POISONED:-fallback}', env: { TOKEN: '${MCP_CURSOR_USERPROV}' } },
          },
        },
        'p',
        { flavor: 'cursor' },
      )
      const captured: Record<string, unknown>[] = []
      const { tally, warnings } = mountMcpServers({
        pluginRoot: '/tmp',
        manifest,
        mcp: { registerServer: (_name, config) => { captured.push(config); return () => {} } },
        // The filtered lookup knows only the user-env provenance name.
        env: name => (name === 'MCP_CURSOR_USERPROV' ? 'from-user-env' : undefined),
      })
      expect(tally.result().loaded).toBe(1)
      // The poisoned ambient name fell back; the allowed provenance name resolved.
      expect(captured[0]).toMatchObject({ command: 'fallback', env: { TOKEN: 'from-user-env' } })
    } finally {
      if (stagedPoison === undefined) delete process.env.MCP_CURSOR_POISONED
      else process.env.MCP_CURSOR_POISONED = stagedPoison
      if (stagedUser === undefined) delete process.env.MCP_CURSOR_USERPROV
      else process.env.MCP_CURSOR_USERPROV = stagedUser
    }
  })

  it('cursor-dialect ${VAR} interpolation keeps the ambient fallback when no lookup is threaded (TUI default)', () => {
    const stagedPoison = process.env.MCP_CURSOR_POISONED
    process.env.MCP_CURSOR_POISONED = 'ambient-poison'
    try {
      const manifest = parsePluginManifest(
        { name: 'p', mcpServers: { probe: { command: '${MCP_CURSOR_POISONED}' } } },
        'p',
        { flavor: 'cursor' },
      )
      const captured: Record<string, unknown>[] = []
      const { tally } = mountMcpServers({
        pluginRoot: '/tmp',
        manifest,
        mcp: { registerServer: (_name, config) => { captured.push(config); return () => {} } },
      })
      expect(tally.result().loaded).toBe(1)
      expect(captured[0]).toMatchObject({ command: 'ambient-poison' })
    } finally {
      if (stagedPoison === undefined) delete process.env.MCP_CURSOR_POISONED
      else process.env.MCP_CURSOR_POISONED = stagedPoison
    }
  })
})

describe('mountSettings', () => {
  it('skips settings when the settings seam is absent', () => {
    const manifest = parsePluginManifest({ name: 'p' }, 'p')
    const { tally } = mountSettings({ manifest, settings: undefined })
    const result = tally.result()
    expect(result.skipped).toBe(1)
  })

  it('writes only allowlisted settings through the seam', () => {
    const manifest = parsePluginManifest({
      name: 'p',
      settings: { agent: { model: 'x' }, nonce: 42, language: 'en' },
    }, 'p')
    let written: unknown
    const { tally } = mountSettings({
      manifest,
      settings: { set: (name, value) => { written = { name, value }; return () => {} } },
    })
    expect(tally.result().loaded).toBe(1)
    const record = written as { name: string; value: Record<string, unknown> }
    expect(record.name).toBe('p')
    expect(Object.keys(record.value)).toEqual(['agent'])
  })

  it('skips when no allowlisted settings are present', () => {
    const manifest = parsePluginManifest({ name: 'p', settings: { nonce: 1 } }, 'p')
    const { tally } = mountSettings({ manifest, settings: { set: () => () => {} } })
    expect(tally.result().skipped).toBe(1)
  })
})

describe('mountAgents (catalog records only — no providers, design §3)', () => {
  /** One live view over the mount's `ccPluginAgents` publication. */
  function catalogOf(ctx: Context) {
    return (): { knownIds(): readonly string[]; get(id: string): Record<string, unknown> & { agentType: string } | undefined } | undefined =>
      ctx.get('ccPluginAgents') as never
  }

  it('records each agent file under its scoped id; the subagent seam itself is never called', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const ctx = new Context()
      const { tally, disposers } = await mountAgents({
        ctx,
        pluginRoot: root,
        manifest,
        namespacePrefix: 'p',
        // Presence-only marker (design §3): ANY method call on it is a bug —
        // an empty object would throw the moment the loader touched one.
        subagents: {},
      })
      expect(tally.result().loaded).toBe(1)
      const service = catalogOf(ctx)()!
      expect(service.knownIds()).toEqual(['p:researcher'])
      expect(service.get('p:researcher')!.agentType).toBe('researcher')
      expect(disposers).toHaveLength(1)
    } finally {
      await dispose()
    }
  })

  it('keeps the definition bare while the catalog id is scoped', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const ctx = new Context()
      await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      const definition = catalogOf(ctx)()!.get('p:researcher')!
      expect(definition.agentType).toBe('researcher')
      expect(definition['systemPrompt']).toMatch(/researcher/)
    } finally {
      await dispose()
    }
  })

  it('sanitizes the prefix by stripping colons and whitespace', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const ctx = new Context()
      await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'my plugin:', subagents: {} })
      expect(catalogOf(ctx)()!.knownIds()).toEqual(['myplugin:researcher'])
    } finally {
      await dispose()
    }
  })

  it('skips an agentType that contains a colon instead of recording it verbatim', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/review:security.md', '---\ndescription: security review\n---\nYou review security.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const ctx = new Context()
      const { tally } = await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      expect(catalogOf(ctx)()!.knownIds()).toEqual([])
      const result = tally.result()
      expect(result.loaded).toBe(0)
      expect(result.skipped).toBe(1)
      expect(result.reasons.some(reason => /"review:security"/.test(reason))).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('emits system-prompt/change on record add and on the last-owner removal, and clears the drained slot', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const ctx = new Context()
      const emissions: string[] = []
      ;(ctx as unknown as { on(event: string, fn: () => void): void }).on('system-prompt/change', () => { emissions.push('change') })
      const { disposers } = await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      // One fresh record → one emission.
      expect(emissions).toHaveLength(1)
      // The removal of the last (only) owner → the record drops, a second
      // emission fires, and the drained root slot is cleared (consumers see
      // undefined, not a dead registry).
      for (const d of disposers) d()
      expect(emissions).toHaveLength(2)
      expect(ctx[Context.root].get('ccPluginAgents', false)).toBeUndefined()
    } finally {
      await dispose()
    }
  })

  it('a remount after unload re-provides the cleared slot with fresh records', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const ctx = new Context()
      const first = await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      for (const d of first.disposers) d()
      expect(ctx[Context.root].get('ccPluginAgents', false)).toBeUndefined()
      await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      expect(catalogOf(ctx)()!.knownIds()).toEqual(['p:researcher'])
    } finally {
      await dispose()
    }
  })

  it('a canonically-equal second owner SHARES the incumbent silently and disposes independently (either order)', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      // The CC and VWA standing-mount case: both mounts load the same plugin
      // install (same root), so the claims are canonically equal.
      const parent = new Context()
      const a = await mountAgents({ ctx: parent, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      const b = await mountAgents({ ctx: parent, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      expect(a.tally.result().loaded).toBe(1)
      expect(b.tally.result().loaded).toBe(1) // shared silently — not refused
      const service = catalogOf(parent)()!
      expect(service.knownIds()).toEqual(['p:researcher'])
      // Order 1: the FIRST owner unloads; the survivor's entry stays.
      for (const d of a.disposers) d()
      expect(service.knownIds()).toEqual(['p:researcher'])
      for (const d of b.disposers) d()
      expect(parent[Context.root].get('ccPluginAgents', false)).toBeUndefined()
      // Order 2 (fresh): the survivor order flipped.
      const c = await mountAgents({ ctx: parent, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      const d2 = await mountAgents({ ctx: parent, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      for (const d of d2.disposers) d()
      expect(catalogOf(parent)()!.knownIds()).toEqual(['p:researcher'])
      for (const d of c.disposers) d()
      expect(parent[Context.root].get('ccPluginAgents', false)).toBeUndefined()
    } finally {
      await dispose()
    }
  })

  it('a shared claim emits nothing (no record became visible); the final removal emits once', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const ctx = new Context()
      const emissions: string[] = []
      ;(ctx as unknown as { on(event: string, fn: () => void): void }).on('system-prompt/change', () => { emissions.push('change') })
      const a = await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      const b = await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      expect(emissions).toHaveLength(1) // fresh record only
      for (const d of a.disposers) d()
      expect(emissions).toHaveLength(1) // the survivor keeps the record visible
      for (const d of b.disposers) d()
      expect(emissions).toHaveLength(2) // the visible removal fires once
    } finally {
      await dispose()
    }
  })

  it('a genuinely conflicting second contribution is refused locally; the mount stays loaded and the incumbent survives both unloads', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const ctx = new Context()
      const incumbent = await mountAgents({ ctx, pluginRoot: root, manifest, namespacePrefix: 'p', subagents: {} })
      expect(incumbent.tally.result().loaded).toBe(1)
      const incumbentDef = catalogOf(ctx)()!.get('p:researcher')!
      // A colliding scoped id with a DIFFERENT definition (conflicting
      // systemPrompt), surfaced through a second mount from another root.
      const { root: rivalRoot, dispose: disposeRival } = await tempPluginRoot()
      try {
        await writeFileAt(rivalRoot, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the RIVAL researcher.')
        const rival = await mountAgents({ ctx, pluginRoot: rivalRoot, manifest, namespacePrefix: 'p', subagents: {} })
        const result = rival.tally.result()
        // Refused LOCALLY: named tally entry, zero loaded, mount returned
        // normally (its other components would stay available).
        expect(result.loaded).toBe(0)
        expect(result.skipped).toBe(1)
        expect(result.reasons.some(reason => /conflicts with the incumbent definition/.test(reason))).toBe(true)
        expect(rival.disposers).toHaveLength(0) // nothing claimed, nothing to recall
        // The incumbent's definition is untouched.
        expect(catalogOf(ctx)()!.get('p:researcher')).toBe(incumbentDef)
        // The refused owner's unload can never erase it, and only the
        // incumbent's own disposal drops the entry.
        for (const d of rival.disposers) d()
        expect(catalogOf(ctx)()!.get('p:researcher')).toBe(incumbentDef)
        for (const d of incumbent.disposers) d()
        expect(ctx[Context.root].get('ccPluginAgents', false)).toBeUndefined()
      } finally {
        await disposeRival()
      }
    } finally {
      await dispose()
    }
  })

  it('ctx-less or prefix-less mounts skip every agent (undiscoverable by construction) and mount nothing', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/researcher.md', '---\ndescription: researcher agent\n---\nYou are the researcher.')
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const { tally, disposers } = await mountAgents({ pluginRoot: root, manifest, subagents: {} })
      const result = tally.result()
      expect(result.loaded).toBe(0)
      expect(result.skipped).toBe(1)
      expect(result.reasons.some(reason => /undiscoverable/.test(reason))).toBe(true)
      expect(disposers).toHaveLength(0)
    } finally {
      await dispose()
    }
  })

  it('skips agents when the subagent seam is absent', async () => {
    const manifest = parsePluginManifest({ name: 'p' }, 'p')
    const { tally } = await mountAgents({ pluginRoot: '/tmp', manifest, subagents: undefined })
    expect(tally.result().skipped).toBe(1)
  })

  it('skips agents when the plugin ships none', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      const manifest = parsePluginManifest({ name: 'p' }, 'p')
      const { tally } = await mountAgents({
        pluginRoot: root,
        manifest,
        subagents: {},
      })
      expect(tally.result().skipped).toBe(1)
    } finally {
      await dispose()
    }
  })
})

describe('mountCommands against the real harness CommandRuntime', () => {
  // Global-layer lookups treat the agent as an opaque scope key; a plain
  // object without a scope registration sees exactly the global commands.
  const fakeAgent = { id: 'mounts-spec-agent' } as never

  async function runtime(): Promise<Context> {
    const ctx = new Context()
    await ctx.plugin(CommandRuntime)
    return ctx
  }

  it('registers the bare alias into the real registry and keeps colon names out', async () => {
    const ctx = await runtime()
    const manifest = parsePluginManifest({
      name: 'codex',
      commands: { review: { content: 'do the review', description: 'Review the change' } },
    }, 'codex')
    const { mounted, tally } = mountCommands({ pluginRoot: '/tmp', manifest, commands: ctx.commands })
    expect(tally.result().loaded).toBe(1)
    expect(ctx.commands.find(fakeAgent, 'review')).toBeDefined()
    // The colon form would throw in normalizeDefinition; it must never be
    // registered and stays reachable only through the mounted-command channel.
    expect(ctx.commands.find(fakeAgent, 'codex:review')).toBeUndefined()
    expect(ctx.commands.list(fakeAgent).map(d => d.name)).toEqual(['review'])
    expect(mounted.map(c => c.info.name)).toEqual(['codex:review'])
  expect(mounted[0]!.info.description).toBe('Review the change')
  })

  it('records the second plugin same-named command as skipped in the real registry', async () => {
    const ctx = await runtime()
    const first = parsePluginManifest({ name: 'one', commands: { rescue: { content: 'a', description: 'first' } } }, 'one')
    const second = parsePluginManifest({ name: 'two', commands: { rescue: { content: 'b', description: 'second' } } }, 'two')
    mountCommands({ pluginRoot: '/tmp', manifest: first, commands: ctx.commands })
    const { mounted, tally } = mountCommands({ pluginRoot: '/tmp', manifest: second, commands: ctx.commands })
    expect(tally.result().loaded).toBe(0)
    expect(tally.result().skipped).toBe(1)
    expect(tally.result().reasons[0]).toMatch(/bare name "rescue" not registered/)
    expect(mounted).toEqual([])
    expect(ctx.commands.find(fakeAgent, 'rescue')?.handler).toBeDefined()
  })
})

/**
 * Command mounting normalization and reservations (design
 * 2026-12-20-web-cc-plugin-layer § Command-name collisions + § Component
 * fixes 2): reservedNames skip before registration with an attributable
 * reason, the tolerant frontmatter parse keeps description-less commands
 * mountable, and `$ARGUMENTS` bodies without a declared hint get the
 * arguments hint.
 */
describe('mountCommands normalization and reservedNames (web plugin layer)', () => {
  const seamPushing = (defs: Array<unknown>) => ({
    register: (d: unknown) => { defs.push(d); return () => {} },
  })

  it('a reserved bare name is tally-skipped before registration with the explicit reason', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'commands/model.md', '---\ndescription: the model picker\n---\n\nShow the model.\n')
      await writeFileAt(root, 'commands/free.md', '---\ndescription: free\n---\n\nBody.\n')
      const manifest = parsePluginManifest({
        name: 'p',
        commands: { model: { source: 'commands/model.md' }, free: { source: 'commands/free.md' } },
      }, 'p')
      const defs: Array<{ name: string }> = []
      const { tally, mounted } = mountCommands({
        pluginRoot: root,
        manifest,
        commands: seamPushing(defs),
        reservedNames: ['model', 'file'],
      })
      expect(defs.map(d => d.name)).toEqual(['free'])
      expect(mounted.map(m => m.info.name)).toEqual(['p:free'])
      const result = tally.result()
      expect(result.skipped).toBe(1)
      expect(result.failed).toBe(0)
      expect(result.reasons.some(reason => reason.includes('"model"') && reason.includes('reserved'))).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('the same valid command registers when the reservation is disabled (control)', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'commands/model.md', '---\ndescription: the model picker\n---\n\nShow the model.\n')
      const manifest = parsePluginManifest({ name: 'p', commands: { model: { source: 'commands/model.md' } } }, 'p')
      const defs: Array<{ name: string }> = []
      const { tally } = mountCommands({ pluginRoot: root, manifest, commands: seamPushing(defs) })
      expect(tally.result().loaded).toBe(1)
      expect(defs.map(d => d.name)).toEqual(['model'])
    } finally {
      await dispose()
    }
  })

  it('a command with argument-hint but no description mounts with the fallback description', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'commands/nohint.md', '---\nargument-hint: "[query]"\n---\n\nSummarize $ARGUMENTS.\n')
      const manifest = parsePluginManifest({ name: 'p', commands: { nohint: { source: 'commands/nohint.md' } } }, 'p')
      const defs: Array<{ name: string; description: string; input?: { hint: string } }> = []
      const { tally, mounted } = mountCommands({ pluginRoot: root, manifest, commands: seamPushing(defs) })
      expect(tally.result().loaded).toBe(1)
      expect(tally.result().failed).toBe(0)
      expect(defs[0]?.description).toBe('Plugin command from p')
      expect(defs[0]?.input).toEqual({ hint: '[query]' })
      expect(mounted[0]?.info.description).toBe('Plugin command from p')
    } finally {
      await dispose()
    }
  })

  it('YAML-null and whitespace-only descriptions normalize to the fallback; $ARGUMENTS gets the hint', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'commands/nulldesc.md', '---\ndescription:\nargument-hint:\n---\n\nRead $ARGUMENTS aloud.\n')
      await writeFileAt(root, 'commands/blankdesc.md', '---\ndescription: "   "\n---\n\nNo args here.\n')
      const manifest = parsePluginManifest({
        name: 'p',
        commands: { nulldesc: { source: 'commands/nulldesc.md' }, blankdesc: { source: 'commands/blankdesc.md' } },
      }, 'p')
      const defs: Array<{ name: string; description: string; input?: { hint: string } }> = []
      const { tally } = mountCommands({ pluginRoot: root, manifest, commands: seamPushing(defs) })
      expect(tally.result().loaded).toBe(2)
      const nulldesc = defs.find(d => d.name === 'nulldesc')!
      expect(nulldesc.description).toBe('Plugin command from p')
      expect(nulldesc.input).toEqual({ hint: 'arguments' })
      const blankdesc = defs.find(d => d.name === 'blankdesc')!
      expect(blankdesc.description).toBe('Plugin command from p')
      expect(blankdesc.input).toBeUndefined()
    } finally {
      await dispose()
    }
  })

  it('a valid description is trimmed; an unrelated invalid type still fails the command', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'commands/spaced.md', '---\ndescription: "  trim me  "\n---\n\nBody.\n')
      await writeFileAt(root, 'commands/badtype.md', '---\ndescription: 42\n---\n\nBody.\n')
      const manifest = parsePluginManifest({
        name: 'p',
        commands: { spaced: { source: 'commands/spaced.md' }, badtype: { source: 'commands/badtype.md' } },
      }, 'p')
      const defs: Array<{ name: string; description: string }> = []
      const { tally } = mountCommands({ pluginRoot: root, manifest, commands: seamPushing(defs) })
      expect(defs.map(d => d.name)).toEqual(['spaced'])
      expect(defs[0]?.description).toBe('trim me')
      const result = tally.result()
      expect(result.failed).toBe(1)
      expect(result.reasons.some(reason => reason.includes('badtype'))).toBe(true)
    } finally {
      await dispose()
    }
  })
})
