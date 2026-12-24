/**
 * G-fallback probe (§8 S4): a failing question server (HTTP 500) or a
 * hanging one (classification timeout) ⇒ the §4.5 fallback tier is served
 * silently with the closed-enum fallback reason recorded on BOTH the route
 * row and the serve row (`classify-failed` / `classify-timeout`).
 *
 * The classification runs through the adapter's own extracted classifier
 * against a real loopback System One endpoint (no seam injection).
 */

import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { bootProviderForm, type BootRig } from './provider-boot-rig.ts'
import { TIER_ALIASES } from '../src/tiers.ts'

const rigs: BootRig[] = []
const servers: Server[] = []
afterEach(async () => {
  for (const rig of rigs.splice(0)) rig.close()
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

/** Start a loopback System One endpoint with the given behavior. */
async function questionServer(mode: '500' | 'hang'): Promise<{ baseURL: string; requests: unknown[] }> {
  const requests: unknown[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      try {
        requests.push(JSON.parse(body))
      } catch {
        requests.push(body)
      }
      if (mode === '500') {
        res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"boom"}}')
        return
      }
      // hang: never answer (the client's own call-budget timeout fires).
    })
  })
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing loopback port')
  return { baseURL: `http://127.0.0.1:${address.port}`, requests }
}

const FALLBACK_TIER = TIER_ALIASES.indexOf('blueprint')

function fallbackSettings(callBudgetMs: number) {
  return {
    enabled: true,
    callBudgetMs,
    judgeRoute: { provider: 'mock', model: 'judge-systemone' },
  }
}

describe('G-fallback: question server failure ⇒ fallback tier + closed-enum reason', () => {
  it('HTTP 500 from the System One endpoint ⇒ blueprint fallback, classify-failed on route + serve rows', async () => {
    const server = await questionServer('500')
    const rig = await bootProviderForm({
      settings: fallbackSettings(2000),
      resolveBackend: () => ({ baseURL: server.baseURL }),
    })
    rigs.push(rig)
    const probe = rig.agent('sess-500')
    const opening = createUserMessage({ content: [{ type: 'text', text: 'classify me' }], source: { kind: 'user' } })
    await rig.moa.noteClaimed(probe.agent, opening, 1)
    await rig.run('sess-500', { messages: [opening] })

    expect(server.requests).toHaveLength(1)
    // The fallback tier is the pinned §4.5 default (blueprint).
    expect(rig.tier.requests).toHaveLength(1)
    expect(rig.tier.requests[0]?.model).toBe(`tier-${TIER_ALIASES[FALLBACK_TIER]}`)
    await rig.flush()
    const rows = await rig.ledgerRows()
    const route = rows.find((row) => row.type === 'route')
    const serve = rows.find((row) => row.type === 'serve')
    expect(route).toMatchObject({
      servedTier: FALLBACK_TIER,
      servedProvider: 'mock',
      servedModel: 'tier-blueprint',
      cache: 'claim',
      bindOk: true,
      fallbackReason: 'classify-failed',
    })
    expect(serve).toMatchObject({
      tier: FALLBACK_TIER,
      provider: 'mock',
      model: 'tier-blueprint',
      reason: 'classify-failed',
      cache: 'claim',
    })
  })

  it('a hanging System One endpoint ⇒ classification times out, blueprint fallback, classify-timeout recorded', async () => {
    const server = await questionServer('hang')
    const rig = await bootProviderForm({
      settings: fallbackSettings(150),
      resolveBackend: () => ({ baseURL: server.baseURL }),
    })
    rigs.push(rig)
    const probe = rig.agent('sess-timeout')
    const opening = createUserMessage({ content: [{ type: 'text', text: 'classify me' }], source: { kind: 'user' } })
    await rig.moa.noteClaimed(probe.agent, opening, 1)
    await rig.run('sess-timeout', { messages: [opening] })

    expect(server.requests).toHaveLength(1)
    expect(rig.tier.requests).toHaveLength(1)
    expect(rig.tier.requests[0]?.model).toBe('tier-blueprint')
    await rig.flush()
    const rows = await rig.ledgerRows()
    const route = rows.find((row) => row.type === 'route')
    const serve = rows.find((row) => row.type === 'serve')
    expect(route).toMatchObject({ servedTier: FALLBACK_TIER, fallbackReason: 'classify-timeout' })
    expect(serve).toMatchObject({ tier: FALLBACK_TIER, reason: 'classify-timeout' })
  })
})
