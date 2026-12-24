/**
 * Canned fixture wire-contract specs (§8 S3: the System One stub mirrors the
 * `@dsh-cc/systemone` client contract — POST `{model, state, questions}` →
 * `{baseURL}/v1/systemone` with the strict validation shape; the OpenAI-SSE
 * tier fixture is pinned against pi-ai's `openai-completions` wire
 * expectations). Built HERE, one commit before their live-probe consumers.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { systemoneDecide } from '@dsh-cc/systemone'
import { startSystemOneStub } from './fixtures/systemone-stub.mjs'
import { startOpenAiSse } from './fixtures/openai-sse.mjs'

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

const ACCEPT_QUESTION = {
  type: 'choice' as const,
  instructions: 'Judge whether the answer is acceptable.',
  criteria: { acceptable: 'good', unacceptable: 'bad' },
}

const ROUTE_QUESTION = {
  type: 'choice' as const,
  instructions: 'Classify the request.',
  criteria: { sketch: 'trivial', draft: 'moderate', blueprint: 'complex', masterplan: 'very hard' },
}

describe('canned System One stub (the @dsh-cc/systemone client contract)', () => {
  it('answers the judge question with the strict validation shape', async () => {
    const stub = await startSystemOneStub({ acceptProbability: 0.6 })
    closers.push(stub.close)
    const result = await systemoneDecide({
      baseURL: stub.baseURL,
      model: 'gw/judge-model',
      state: 'User request:\nwrite a debounce function\n\nFinal answer:\nconst d = 1',
      questions: { accept: ACCEPT_QUESTION },
      timeoutMs: 2000,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.answers.accept).toMatchObject({ type: 'choice', choice: 'acceptable' })
    const probabilities = result.answers.accept?.probabilities ?? {}
    expect(probabilities.acceptable).toBeCloseTo(0.6, 4)
    expect(probabilities.unacceptable).toBeCloseTo(0.4, 4)
    expect(stub.requests).toHaveLength(1)
    expect(stub.requests[0]).toMatchObject({ model: 'gw/judge-model' })
    expect(typeof stub.requests[0].state).toBe('string')
    expect(stub.requests[0].questions.accept.type).toBe('choice')
  })

  it('answers a routing question with the configured argmax label and a summing distribution', async () => {
    const stub = await startSystemOneStub({ routeLabel: 'draft' })
    closers.push(stub.close)
    const result = await systemoneDecide({
      baseURL: stub.baseURL,
      model: 'gw/judge-model',
      state: 'CURRENT TURN TEXT',
      questions: { route: ROUTE_QUESTION },
      timeoutMs: 2000,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.answers.route).toMatchObject({ type: 'choice', choice: 'draft' })
    const probabilities = result.answers.route?.probabilities ?? {}
    expect(Object.keys(probabilities).sort()).toEqual(['blueprint', 'draft', 'masterplan', 'sketch'])
    expect(Object.values(probabilities).reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 4)
    expect(probabilities.draft).toBeGreaterThan(Math.max(probabilities.sketch!, probabilities.blueprint!, probabilities.masterplan!))
  })
})

describe('canned OpenAI-compatible chat/completions SSE server (pi-ai openai-completions wire)', () => {
  it('streams chat.completion.chunk frames with content, finish_reason and usage, terminated by [DONE]', async () => {
    const sse = await startOpenAiSse({ content: 'hello from the canned tier' })
    closers.push(sse.close)
    const response = await fetch(`${sse.baseURL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'canned-tier',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const frames = (await response.text())
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice('data: '.length))
    expect(frames.at(-1)).toBe('[DONE]')
    const chunks = frames.slice(0, -1).map((frame) => JSON.parse(frame) as {
      object: string
      model: string
      choices: { index: number; delta: { content?: string; role?: string }; finish_reason: string | null }[]
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
    })
    expect(chunks.every((chunk) => chunk.object === 'chat.completion.chunk')).toBe(true)
    expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant')
    expect(chunks.map((chunk) => chunk.choices[0]?.delta.content).filter(Boolean).join('')).toBe('hello from the canned tier')
    expect(chunks.some((chunk) => chunk.choices[0]?.finish_reason === 'stop')).toBe(true)
    expect(chunks.at(-1)?.usage).toEqual({ prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 })
    expect(chunks.every((chunk) => chunk.model === 'canned-tier')).toBe(true)
    // The request log proves the physical request count and the wire model.
    expect(sse.requestLog).toHaveLength(1)
    expect(sse.requestLog[0]).toMatchObject({ model: 'canned-tier', stream: true })
  })

  it('answers a non-streaming request with one chat.completion object and a 500 when failing', async () => {
    const sse = await startOpenAiSse({ content: 'plain' })
    closers.push(sse.close)
    const response = await fetch(`${sse.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'canned-tier', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    })
    expect(response.status).toBe(200)
    const body = await response.json() as {
      object: string
      choices: { message: { role: string; content: string }; finish_reason: string }[]
    }
    expect(body.object).toBe('chat.completion')
    expect(body.choices[0]?.message).toEqual({ role: 'assistant', content: 'plain' })
    expect(body.choices[0]?.finish_reason).toBe('stop')

    const failing = await startOpenAiSse({ fail: true })
    closers.push(failing.close)
    const failed = await fetch(`${failing.baseURL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'canned-tier', messages: [], stream: true }),
    })
    expect(failed.status).toBe(500)
    await failed.text()
  })
})
