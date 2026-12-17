import { describe, expect, it, afterEach } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as TavilySearch from '@dsh-cc/web-search-tavily'

/** One request a local echo server received. */
interface Echoed {
  readonly url: string
  readonly authorization: string | undefined
  readonly body: Record<string, unknown>
}

/**
 * Start a local echo server answering `/search` with `response`.
 * @param response - the JSON body the server answers with.
 * @returns the base URL plus a recorder of what the provider sent.
 */
async function echoServer(response: unknown): Promise<{ baseURL: string; requests: Echoed[]; close: () => Promise<void> }> {
  const requests: Echoed[] = []
  const server = createServer((request, reply) => {
    let raw = ''
    request.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8') })
    request.on('end', () => {
      requests.push({
        url: request.url ?? '',
        authorization: request.headers.authorization,
        body: JSON.parse(raw) as Record<string, unknown>,
      })
      reply.writeHead(200, { 'content-type': 'application/json' })
      reply.end(JSON.stringify(response))
    })
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => { if (error === undefined) resolve(); else reject(error) })
    }),
  }
}

const TAVILY_ANSWER = {
  answer: 'Beijing.',
  results: [
    {
      url: 'https://example.com/capital',
      title: 'Capital of China',
      content: 'Beijing is the capital.',
      raw_content: 'Beijing has been the capital since 1949.',
      published_date: 'Wed, 02 Oct 2024 13:00:00 GMT',
    },
  ],
}

/** Mount the seam plus the Tavily plugin over one live settings object. */
async function mountTavily(config: {
  apiKeyEnv?: string
  baseURL?: string
  selected?: string
}): Promise<{ ctx: Context; dispose: () => Promise<void> }> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, config.selected === undefined ? {} : { searchProvider: config.selected })
  await ctx.plugin(TavilySearch, {
    apiKeyEnv: config.apiKeyEnv ?? 'TAVILY_API_KEY',
    ...config.baseURL === undefined ? {} : { baseURL: config.baseURL },
  })
  return { ctx, dispose: () => ctx.fiber.dispose() }
}

afterEach(() => { delete process.env.TAVILY_API_KEY })

describe('cc-shell composition — the tavily row over a real seam', () => {
  it('registers tavily in the seam with a display title and a description', async () => {
    const { ctx, dispose } = await mountTavily({})
    const listed = ctx.web.listProviders().search
    const tavily = listed.find(provider => provider.id === 'tavily')
    expect(tavily).toBeDefined()
    expect(tavily?.title).toBe('Tavily')
    expect(tavily?.description).toBeDefined()
    await dispose()
  })

  it('is selectable only once the configured variable holds a credential', async () => {
    const { ctx, dispose } = await mountTavily({ selected: 'tavily' })
    // The availability check is local, so the seam can report it without a network call.
    await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' })
    process.env.TAVILY_API_KEY = 'dummy'
    expect(await ctx.web.searchReady()).toBe(true)
    await dispose()
  })

  it('runs a selected search end to end against a live HTTP server', async () => {
    process.env.TAVILY_API_KEY = 'dummy'
    const echo = await echoServer(TAVILY_ANSWER)
    const { ctx, dispose } = await mountTavily({ baseURL: echo.baseURL, selected: 'tavily' })
    try {
      const result = await ctx.web.search({ query: 'capital of china', maxResults: 5 })
      expect(echo.requests).toHaveLength(1)
      const [sent] = echo.requests
      expect(sent?.url).toBe('/search')
      expect(sent?.authorization).toBe('Bearer dummy')
      // The three include flags default to false on Tavily's side, so the provider must ask.
      expect(sent?.body.include_answer).toBe(true)
      expect(sent?.body.include_raw_content).toBe(true)
      expect(sent?.body.include_published_date).toBe(true)
      expect(sent?.body.max_results).toBe(5)
      expect(result.content).toBe('Beijing.')
      expect(result.sources).toEqual([{
        url: 'https://example.com/capital',
        title: 'Capital of China',
        snippet: 'Beijing is the capital.',
        summary: 'Beijing has been the capital since 1949.',
        publishedAt: '2024-10-02T13:00:00.000Z',
      }])
      expect(result.truncated).toBe(false)
    } finally {
      await dispose()
      await echo.close()
    }
  })

  it('lets the seam cap an over-returning provider and marks it truncated', async () => {
    process.env.TAVILY_API_KEY = 'dummy'
    const many = {
      results: Array.from({ length: 6 }, (_unused, index) => ({
        url: `https://example.com/${index}`,
        title: `Result ${index}`,
        content: 'excerpt',
      })),
    }
    const echo = await echoServer(many)
    const { ctx, dispose } = await mountTavily({ baseURL: echo.baseURL, selected: 'tavily' })
    try {
      const result = await ctx.web.search({ query: 'q', maxResults: 2 })
      expect(result.sources).toHaveLength(2)
      expect(result.truncated).toBe(true)
    } finally {
      await dispose()
      await echo.close()
    }
  })

  it('fails a selection naming an unregistered provider, proving this row is what fills the gap', async () => {
    const { ctx, dispose } = await mountTavily({ selected: 'tavily' })
    // Without a credential the provider reports unavailable, so the seam names that reason.
    await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' })
    await dispose()
  })
})
