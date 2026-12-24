/**
 * G-route probes (§8 S4): the provider-form `moa` route through the REAL
 * harness `LlmRuntime` (plus the S4 ledger writer/readers):
 * - single physical request, one route row (`via:'provider'`, pinned tier,
 *   canned served pair), response in the stream;
 * - DEFERRED-TOOL named case (DIRECT-PARITY standard): the inner
 *   Messages-protocol tier declares `toolUpdate: 'in-history'`; the harness's
 *   own deferred-tools request sequence arrives at the inner adapter exactly
 *   as a DIRECT call to that tier would carry it — developer update messages
 *   preserved, all-deferred shape stays deferred (`deferLoading` intact,
 *   `tool-addition` activation carrying the tool);
 * - MIXED-MODALITY named case: an image-capable canned tier receives the image
 *   block intact; a text-only canned tier receives the harness placeholder;
 * - CAPABILITY-EDIT leg: an entirely text-only ladder → a mid-session
 *   capability edit of the tier provider's settings namespace (the
 *   `modelOverrides`-style edit: no re-register, no models-updated) → a NEWLY
 *   prepared request carries the image block (fails without the outer catalog
 *   invalidation).
 */

import { afterEach, describe, expect, it } from 'vitest'
import { ToolCallId, createDeveloperMessage, createUserMessage, type GenerateOptions, type StreamChunk, type ToolSchema } from '@deepseek-ai/dsh-llm'
import { wireMoaCatalogInvalidation } from '../src/provider/catalog.ts'
import { bootProviderForm, type BootRig } from './provider-boot-rig.ts'
import { spliceMoaRows } from '../src/runtime-state.ts'

const rigs: BootRig[] = []
afterEach(() => {
  for (const rig of rigs.splice(0)) rig.close()
})

const IMAGE_REF = { attachmentId: 'sha256:0123456789abcdef', mediaType: 'image/png', bytes: 4, width: 1, height: 1 }
const imageBlock = () => ({ type: 'image', attachment: IMAGE_REF }) as never
const textBlock = (text: string) => ({ type: 'text', text }) as never

function textOfChunks(chunks: readonly StreamChunk[]): string {
  return chunks
    .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
    .map((chunk) => chunk.text)
    .join('')
}

describe('G-route: single physical request, route row, canned served pair', () => {
  it('one genuine message ⇒ exactly one physical tier request, one route row + serve row, status marker queued, response streamed', async () => {
    const rig = await bootProviderForm({ classify: () => ({ tier: 1 }) })
    rigs.push(rig)
    const probe = rig.agent('sess-route')
    const opening = createUserMessage({ content: [{ type: 'text', text: 'route me' }], source: { kind: 'user' } })
    await rig.moa.noteClaimed(probe.agent, opening, 1)

    const chunks = await rig.run('sess-route', { messages: [opening] })
    expect(textOfChunks(chunks)).toBe('canned answer')
    expect(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'stop')).toBe(true)

    // Exactly ONE physical inner request (the canned server/adapter).
    expect(rig.tier.requests).toHaveLength(1)
    expect(rig.tier.requests[0]).toMatchObject({ provider: 'mock', model: 'tier-draft', purpose: 'moa-forward' })

    await rig.flush()
    const rows = await rig.ledgerRows()
    const routeRows = rows.filter((row) => row.type === 'route')
    const serveRows = rows.filter((row) => row.type === 'serve')
    expect(routeRows).toHaveLength(1)
    expect(routeRows[0]).toMatchObject({
      type: 'route',
      sessionId: 'sess-route',
      via: 'provider',
      originTurnId: 1,
      servedTier: 1,
      servedProvider: 'mock',
      servedModel: 'tier-draft',
      cache: 'claim',
      bindOk: true,
    })
    expect(routeRows[0]?.failure).toBeUndefined()
    expect(serveRows).toHaveLength(1)
    expect(serveRows[0]).toMatchObject({
      type: 'serve',
      sessionId: 'sess-route',
      turnId: 1,
      tier: 1,
      provider: 'mock',
      model: 'tier-draft',
      bindOk: true,
      cache: 'claim',
    })
    // The status row is queued with the §4.9 marker conjunct.
    expect(spliceMoaRows('sess-route')).toEqual([
      {
        text: 'moa: routed → draft (tier-draft)',
        tier: 1,
        model: 'tier-draft',
        via: 'provider',
        originTurnId: 1,
      },
    ])
  })
})

describe('G-route DEFERRED-TOOL named case: DIRECT-PARITY at the inner tier (Messages-protocol projection)', () => {
  const SEARCH: ToolSchema = { name: 'search', description: 'Search the web', parameters: { type: 'object' } }
  const FETCH: ToolSchema = { name: 'fetch', description: 'Fetch a page', parameters: { type: 'object' } }
  const tools: ToolSchema[] = [SEARCH, FETCH]
  const activation = createDeveloperMessage({
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-addition', toolName: 'search' }],
  })
  const secondActivation = createDeveloperMessage({
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-addition', toolName: 'fetch' }],
  })
  const messages = [
    createUserMessage({ content: [textBlock('find the answer')], source: { kind: 'user' } }),
    activation,
    secondActivation,
    createUserMessage({ content: [textBlock('please continue')], source: { kind: 'user' } }),
  ]
  // The harness's own deferred-tools shape: empty baseline declarations, the
  // additions arrive through the developer update messages (so the projection
  // marks every declaration `deferLoading: true`).
  const toolHistory = {
    tools: [],
    updates: [
      { messageId: activation.id, additions: [SEARCH] },
      { messageId: secondActivation.id, additions: [FETCH] },
    ],
  }
  // The Messages-protocol tier's own projection: `in-history` (llm-deepseek declares it).
  const messagesTierInfo = () => ({ toolUpdate: 'in-history' as const, inputModalities: ['text' as const] })

  function wire(rig: BootRig, sessionId: string): GenerateOptions {
    return { provider: 'moa', model: 'moa', messages, tools, toolHistory, sessionId: sessionId as never } as never
  }

  it('the tier receives whatever a DIRECT call sends: developer update + tool_addition activation + defer_loading intact', async () => {
    const rig = await bootProviderForm({ classify: () => ({ tier: 1 }), tierInfo: messagesTierInfo })
    rigs.push(rig)
    const probe = rig.agent('sess-defer')
    await rig.moa.noteClaimed(probe.agent, createUserMessage({ content: [textBlock('find the answer')], source: { kind: 'user' } }), 1)

    // Moa-routed: outer projection (moa catalog = in-history) → adapter → inner projection (tier = in-history).
    for await (const _chunk of rig.ctx.llm.stream(wire(rig, 'sess-defer'))) { /* drain */ }
    const routed = rig.tier.requests[0]
    expect(routed).toBeDefined()
    expect(routed?.provider).toBe('mock')
    expect(routed?.model).toBe('tier-draft')

    // DIRECT tier call with the same sequence (the parity oracle).
    for await (const _chunk of rig.ctx.llm.stream({ ...wire(rig, 'sess-direct'), provider: 'mock', model: 'tier-draft' })) { /* drain */ }
    const direct = rig.tier.requests[1]
    expect(direct).toBeDefined()

    // DIRECT-PARITY: the wire materials are identical to what the tier itself
    // would send for the same sequence.
    expect(routed?.messages).toEqual(direct?.messages)
    expect(routed?.tools).toEqual(direct?.tools)
    expect(routed?.toolHistory).toEqual(direct?.toolHistory)

    // The all-deferred-tools shape stays deferred: no stripping on the outer pass.
    expect(routed?.tools?.map((tool) => tool.deferLoading)).toEqual([true, true])
    // The activation reaches the tier as a tool-addition block carrying the tool.
    const developer = routed?.messages.find((message) => message.role === 'developer')
    expect(developer).toBeDefined()
    expect(developer?.id).toBe(activation.id)
    expect(developer?.content).toEqual([{ type: 'tool-addition', toolName: 'search' }])
  })
})

describe('G-route MIXED-MODALITY named case: image-capable tier intact, text-only tier placeholder', () => {
  it('the image-capable canned tier receives the image block; the text-only canned tier receives the harness placeholder', async () => {
    const rig = await bootProviderForm({
      classify: (_signal, opening) => ({
        tier: (opening.content[0] as { text?: string } | undefined)?.text === 'image tier' ? 1 : 2,
      }),
      tierInfo: (_provider, model) => model === 'tier-draft'
        ? { inputModalities: ['text', 'image'] }
        : { inputModalities: ['text'] },
    })
    rigs.push(rig)

    const imageOpening = createUserMessage({ content: [textBlock('describe'), imageBlock()], source: { kind: 'user' } })

    // Image-capable tier (draft = tier 1): the image block is intact.
    const a = rig.agent('sess-image')
    await rig.moa.noteClaimed(a.agent, createUserMessage({ content: [textBlock('image tier')], source: { kind: 'user' } }), 1)
    await rig.run('sess-image', { messages: [imageOpening] })
    const imageTierRequest = rig.tier.requests[0]
    expect(imageTierRequest?.model).toBe('tier-draft')
    expect(JSON.stringify(imageTierRequest?.messages)).toContain('"type":"image"')

    // Text-only tier (blueprint = tier 2): the harness placeholder replaces the image.
    const b = rig.agent('sess-text')
    await rig.moa.noteClaimed(b.agent, createUserMessage({ content: [textBlock('text tier')], source: { kind: 'user' } }), 1)
    await rig.run('sess-text', { messages: [imageOpening] })
    const textTierRequest = rig.tier.requests[1]
    expect(textTierRequest?.model).toBe('tier-blueprint')
    expect(JSON.stringify(textTierRequest?.messages)).not.toContain('"type":"image"')
    expect(JSON.stringify(textTierRequest?.messages)).toContain('image omitted because this model accepts text only')
  })
})

describe('G-route CAPABILITY-EDIT leg: text-only ladder → live tier capability edit → newly prepared request carries image', () => {
  it('the served wire changes from the placeholder to the image block after the tier settings edit (outer catalog invalidation)', async () => {
    let imageCapable = false
    const rig = await bootProviderForm({
      classify: () => ({ tier: 1 }),
      tierInfo: () => (imageCapable ? { inputModalities: ['text', 'image'] } : { inputModalities: ['text'] }),
      settings: {},
    })
    rigs.push(rig)

    // The invalidation wiring exactly as registration wires it: tier provider
    // settings namespace + models-updated (never moa's own emit).
    const listeners = new Map<string, ((arg: string) => void)[]>()
    const disposeInvalidation = wireMoaCatalogInvalidation({
      routes: () => rig.routes,
      directory: () => [{ provider: 'mock', settingsNs: 'llm-pi-ai' }] as never,
      invalidate: () => rig.moa.catalog.invalidate(),
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => undefined
      },
    })
    const emitSettingsUpdated = (namespace: string): void => {
      for (const listener of listeners.get('settings/updated') ?? []) listener(namespace)
    }

    const opening = createUserMessage({ content: [textBlock('look')], source: { kind: 'user' } })
    const imageMessage = createUserMessage({ content: [textBlock('describe'), imageBlock()], source: { kind: 'user' } })
    const a = rig.agent('sess-cap')
    await rig.moa.noteClaimed(a.agent, opening, 1)

    // 1) Entirely text-only ladder: the outer catalog union is text-only, so
    // the outer projection replaces the image with the placeholder BEFORE the
    // moa adapter. The prepared call freezes that text-only metadata.
    const before = await rig.ctx.llm.prepareCall({ provider: 'moa', model: 'moa' })
    for await (const _chunk of before.stream({ ...before.config, messages: [imageMessage], sessionId: 'sess-cap' as never })) { /* drain */ }
    const firstRequest = rig.tier.requests[0]
    expect(firstRequest?.model).toBe('tier-draft')
    expect(JSON.stringify(firstRequest?.messages)).not.toContain('"type":"image"')
    expect(JSON.stringify(firstRequest?.messages)).toContain('image omitted because this model accepts text only')

    // 2) Mid-session capability edit: the tier provider now accepts images
    // (the llm-pi-ai modelOverrides shape — no re-register, no models-updated).
    imageCapable = true
    emitSettingsUpdated('llm-pi-ai')
    // Let the async catalog recompute land before the new preparation.
    await rig.moa.catalog.recompute()
    await new Promise((resolve) => setTimeout(resolve, 10))

    // 3) A NEWLY prepared request carries the image block all the way to the tier.
    const after = await rig.ctx.llm.prepareCall({ provider: 'moa', model: 'moa' })
    for await (const _chunk of after.stream({ ...after.config, messages: [imageMessage], sessionId: 'sess-cap' as never })) { /* drain */ }
    const secondRequest = rig.tier.requests[1]
    expect(secondRequest?.model).toBe('tier-draft')
    expect(JSON.stringify(secondRequest?.messages)).toContain('"type":"image"')
    expect(JSON.stringify(secondRequest?.messages)).not.toContain('image omitted because this model accepts text only')
    disposeInvalidation()
  })
})

/** A tool-call id keeper (keeps the import surface honest for future sequence legs). */
export const PROBE_TOOL_CALL_ID = ToolCallId('probe-call')
