/**
 * G-parity probe (§8 S4, unit-level composition assert): the TUI boot
 * composes the SAME provider-form rows as the web boot — both wrappers include
 * `packages/preset/cc/agent.shared.cordis.yml`, whose `cc-services` group
 * carries the `moa-provider` row (`@dsh-cc/moa/provider`, injects
 * `[llm, settings, ccModelRoutes]`), and both UIs consume the shared
 * `@dsh-cc/preset-cc` composition package. A live TUI profile boot is not
 * available in this slice's vitest environment; this pins the boot shape.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { inject, name } from '../src/provider/registration.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')

const read = (...parts: string[]): string => readFileSync(join(repoRoot, ...parts), 'utf8')

describe('G-parity: TUI boot shape equals the web boot shape for the moa provider row', () => {
  it('both TUI (agent.cordis.yml) and web (agent.web.cordis.yml) wrappers include the shared body', () => {
    const tui = read('packages', 'preset', 'cc', 'agent.cordis.yml')
    const web = read('packages', 'preset', 'cc', 'agent.web.cordis.yml')
    expect(tui).toContain('name: \'@deepseek-ai/cordis-plugin-include\'')
    expect(tui).toContain('path: ./agent.shared.cordis.yml')
    expect(web).toContain('name: \'@deepseek-ai/cordis-plugin-include\'')
    expect(web).toContain('path: ./agent.shared.cordis.yml')
  })

  it('the shared body carries the moa-provider row with the exact id/name/inject shape', () => {
    const shared = read('packages', 'preset', 'cc', 'agent.shared.cordis.yml')
    expect(shared).toContain(
      "- id: moa-provider\n      name: '@dsh-cc/moa/provider'\n      inject: [llm, settings, ccModelRoutes]",
    )
    // The row follows the admission-mode moa row (composition order pin).
    expect(shared.indexOf('- id: moa-provider')).toBeGreaterThan(shared.indexOf('- id: moa\n'))
    // The registration entry exports the same plugin name + injects.
    expect(name).toBe('cc-moa-provider')
    expect(inject).toEqual(['llm', 'settings', 'ccModelRoutes'])
  })

  it('the TUI and web bundles both consume the shared preset package', () => {
    expect(read('packages', 'ui', 'tui', 'package.json')).toContain('"@dsh-cc/preset-cc": "workspace:^"')
    expect(read('packages', 'bundle', 'cc-web', 'package.json')).toContain('"@dsh-cc/preset-cc": "workspace:^"')
  })
})
