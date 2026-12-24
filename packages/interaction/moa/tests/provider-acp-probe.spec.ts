/**
 * G-acp probe (§8 S5, §8 G-acp): the ACP lane mounts the SAME preset tree as
 * the TUI/web lanes — its profile composition points the agent-preset
 * registry at `@dsh-cc/preset-cc/agent.cordis.yml` with default preset id
 * `cc`, whose shared body carries the `moa-provider` row. So the ACP lane's
 * preset composition lists the `moa` route: the row's
 * `@dsh-cc/moa/provider` specifier resolves to the package's `./provider`
 * subpath export, and the entry's name/injects match the row verbatim.
 *
 * A live ACP stdio boot is not available in this slice's vitest environment;
 * this pins the composition chain the lane boots from.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { inject, name } from '../src/provider/registration.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')

const read = (...parts: string[]): string => readFileSync(join(repoRoot, ...parts), 'utf8')
const readJson = (...parts: string[]): Record<string, unknown> =>
  JSON.parse(read(...parts)) as Record<string, unknown>

describe('G-acp: the ACP lane composition lists the moa provider route', () => {
  it('the ACP profile wires the cc preset tree from @dsh-cc/preset-cc', () => {
    const patch = read('packages', 'bundle', 'cc-acp', 'cordis.patch.yml')
    // The agent-preset registry row + the cc preset file its loader composes.
    expect(patch).toContain('@deepseek-ai/dsh-agent-preset-registry')
    expect(patch).toContain('@deepseek-ai/dsh-agent-preset')
    expect(patch).toContain('node_modules/@dsh-cc/preset-cc/agent.cordis.yml')
    expect(patch).toContain("presetId: 'cc'")
    // The ACP bridge's own default preset id is the same `cc` tree.
    expect(read('packages', 'acp', 'cc-acp', 'src', 'index.ts')).toContain("default('cc')")
  })

  it('the ACP preset tree carries the moa-provider row (agent.cordis.yml → agent.shared.cordis.yml)', () => {
    const cordis = read('packages', 'preset', 'cc', 'agent.cordis.yml')
    expect(cordis).toContain('path: ./agent.shared.cordis.yml')
    const shared = read('packages', 'preset', 'cc', 'agent.shared.cordis.yml')
    expect(shared).toContain(
      "- id: moa-provider\n      name: '@dsh-cc/moa/provider'\n      inject: [llm, settings, ccModelRoutes]",
    )
  })

  it('the @dsh-cc/moa/provider specifier resolves through the package exports and its entry matches the row', () => {
    const pkg = readJson('packages', 'interaction', 'moa', 'package.json')
    const exportsField = pkg.exports as Record<string, unknown>
    expect(exportsField['./provider']).toEqual({
      types: './lib/provider/registration.d.ts',
      default: './lib/provider/registration.js',
    })
    // The exported plugin entry declares the row's exact name/injects.
    expect(name).toBe('cc-moa-provider')
    expect(inject).toEqual(['llm', 'settings', 'ccModelRoutes'])
  })
})
