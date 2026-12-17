import { describe, expect, it, vi, afterEach } from 'vitest'
import {
  mapTavilyResponse,
  normalizePublishedDate,
  searchTavily,
  TAVILY_BASE_URL,
  TAVILY_DEFAULT_RESULTS,
  TAVILY_MAX_RESULTS,
  TAVILY_PROVIDER_ID,
  TAVILY_SNIPPET_LIMIT,
  TavilySearchProvider,
  truncateSnippet,
} from '@dsh-cc/web-search-tavily'

/** A representative Tavily body: an answer, extracted text, and an RFC-1123 publication date. */
const RESPONSE = {
  answer: 'Beijing is the capital of China.',
  results: [
    {
      url: 'https://example.com/a',
      title: 'A',
      content: 'First excerpt.',
      raw_content: 'The full extracted text of A.',
      published_date: 'Wed, 02 Oct 2024 13:00:00 GMT',
    },
    { url: 'https://example.com/b', title: 'B', content: 'Second excerpt.', raw_content: null },
    { title: 'No URL', content: 'Dropped: a source without a URL is not citeable.' },
  ],
}

/** Run one search against a stubbed `fetch` and return the request it sent. */
async function runSearch(
  options: { maxResults?: number } = {},
  body: unknown = RESPONSE,
  init: { status?: number; text?: string } = {},
): Promise<{ request: RequestInit & { url: string }; sent: Record<string, unknown>; result: Awaited<ReturnType<typeof searchTavily>> }> {
  const calls: Array<{ url: string; init: RequestInit }> = []
  vi.stubGlobal('fetch', async (url: string, request: RequestInit) => {
    calls.push({ url, init: request })
    const text = init.text ?? JSON.stringify(body)
    return new Response(text, { status: init.status ?? 200, headers: { 'content-type': 'application/json' } })
  })
  const result = await searchTavily(
    { query: 'capital of china', ...options.maxResults === undefined ? {} : { maxResults: options.maxResults } },
    undefined,
    { apiKey: 'test-key', apiKeyEnv: 'TAVILY_API_KEY', baseURL: TAVILY_BASE_URL },
  )
  const [call] = calls
  return {
    request: { ...call!.init, url: call!.url },
    sent: JSON.parse(String(call!.init.body)) as Record<string, unknown>,
    result,
  }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('response mapping', () => {
  it('maps sources in order and drops entries without a URL', () => {
    const result = mapTavilyResponse(RESPONSE)
    expect(result.sources.map(source => source.url)).toEqual(['https://example.com/a', 'https://example.com/b'])
    expect(result.content).toBe('Beijing is the capital of China.')
    expect(result.truncated).toBe(false)
  })

  it('uses raw_content as the summary and falls back to content when it is null', () => {
    const [first, second] = mapTavilyResponse(RESPONSE).sources
    expect(first!.summary).toBe('The full extracted text of A.')
    expect(second!.summary).toBe('Second excerpt.')
  })

  it('normalizes an RFC-1123 publication date to ISO-8601', () => {
    expect(mapTavilyResponse(RESPONSE).sources[0]!.publishedAt).toBe('2024-10-02T13:00:00.000Z')
  })

  it('omits publishedAt when the date is absent or unparseable', () => {
    expect(normalizePublishedDate(undefined)).toBeUndefined()
    expect(normalizePublishedDate('not a date')).toBeUndefined()
    expect(mapTavilyResponse({ results: [{ url: 'https://x.test', published_date: 'later' }] }).sources[0]!.publishedAt)
      .toBeUndefined()
  })

  it('turns a null content into an empty snippet rather than inventing text', () => {
    const result = mapTavilyResponse({ results: [{ url: 'https://x.test', content: null }] })
    expect(result.sources[0]!.snippet).toBe('')
    expect(result.sources[0]!.summary).toBe('')
  })

  it('treats a non-object body as an empty response', () => {
    expect(mapTavilyResponse(null)).toEqual({ sources: [], truncated: false })
    expect(mapTavilyResponse('nope')).toEqual({ sources: [], truncated: false })
  })

  it('omits content when Tavily returns no answer', () => {
    expect(mapTavilyResponse({ results: [] }).content).toBeUndefined()
  })
})

describe('snippet truncation', () => {
  it('keeps content at the limit unchanged', () => {
    const exact = 'a'.repeat(TAVILY_SNIPPET_LIMIT)
    expect(truncateSnippet(exact)).toBe(exact)
  })

  it('cuts longer content to the limit with no ellipsis', () => {
    const long = 'b'.repeat(TAVILY_SNIPPET_LIMIT + 50)
    const cut = truncateSnippet(long)
    expect(cut).toHaveLength(TAVILY_SNIPPET_LIMIT)
    expect(cut.endsWith('…')).toBe(false)
  })

  it('never splits a surrogate pair at the boundary', () => {
    // One BMP char then pairs, so the cut lands exactly between a high and a low surrogate.
    const content = `${'x'.repeat(TAVILY_SNIPPET_LIMIT - 1)}😀${'y'.repeat(10)}`
    const cut = truncateSnippet(content)
    expect(cut).toHaveLength(TAVILY_SNIPPET_LIMIT - 1)
    expect(cut.charCodeAt(cut.length - 1)).not.toBeGreaterThanOrEqual(0xD800)
  })
})

describe('request shape', () => {
  it('asks for every optional field and defaults the count', async () => {
    const { request, sent } = await runSearch()
    expect(request.url).toBe(`${TAVILY_BASE_URL}/search`)
    expect(request.method).toBe('POST')
    expect((request.headers as Record<string, string>).authorization).toBe('Bearer test-key')
    expect(sent).toEqual({
      query: 'capital of china',
      max_results: TAVILY_DEFAULT_RESULTS,
      include_answer: true,
      include_raw_content: true,
      include_published_date: true,
    })
  })

  it('honors a smaller caller bound and clamps a larger one to the API cap', async () => {
    expect((await runSearch({ maxResults: 3 })).sent.max_results).toBe(3)
    expect((await runSearch({ maxResults: 50 })).sent.max_results).toBe(TAVILY_MAX_RESULTS)
  })
})

describe('errors', () => {
  it('rejects with WEB_ABORTED when the signal already aborted, retaining its reason', async () => {
    const reason = new Error('caller gave up')
    const error = await searchTavily(
      { query: 'q' }, AbortSignal.abort(reason),
      { apiKey: 'k', apiKeyEnv: 'TAVILY_API_KEY', baseURL: TAVILY_BASE_URL },
    ).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'WEB_ABORTED' })
    expect((error as { cause?: unknown }).cause).toBe(reason)
  })

  it('rejects with WEB_ABORTED when the signal aborts during the fetch', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', async () => {
      controller.abort(new Error('mid-flight'))
      throw new DOMException('aborted', 'AbortError')
    })
    const error = await searchTavily(
      { query: 'q' }, controller.signal,
      { apiKey: 'k', apiKeyEnv: 'TAVILY_API_KEY', baseURL: TAVILY_BASE_URL },
    ).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'WEB_ABORTED' })
  })

  it('maps 401 and 403 to a missing credential', async () => {
    for (const status of [401, 403]) {
      const error = await runSearch({}, {}, { status, text: '{"detail":"bad key"}' }).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
    }
  })

  it('maps other statuses, transport failures, and malformed JSON to WEB_PROVIDER_ERROR', async () => {
    const status = await runSearch({}, {}, { status: 500, text: 'boom' }).catch((caught: unknown) => caught)
    expect(status).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(String((status as Error).message)).toContain('500')

    vi.stubGlobal('fetch', async () => { throw new Error('socket hang up') })
    const transport = await searchTavily(
      { query: 'q' }, undefined,
      { apiKey: 'k', apiKeyEnv: 'TAVILY_API_KEY', baseURL: TAVILY_BASE_URL },
    ).catch((caught: unknown) => caught)
    expect(transport).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })

    const malformed = await runSearch({}, {}, { text: 'not json' }).catch((caught: unknown) => caught)
    expect(malformed).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })

  it('refuses to send without a credential', async () => {
    vi.stubGlobal('fetch', () => { throw new Error('must not be called') })
    vi.stubEnv('TAVILY_API_KEY', '')
    const error = await searchTavily(
      { query: 'q' }, undefined, { apiKeyEnv: 'TAVILY_API_KEY', baseURL: TAVILY_BASE_URL },
    ).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
    vi.unstubAllEnvs()
  })
})

describe('provider', () => {
  it('reports availability from the literal key or the configured variable', () => {
    vi.stubEnv('TAVILY_API_KEY', '')
    const options = { apiKeyEnv: 'TAVILY_API_KEY', baseURL: TAVILY_BASE_URL }
    expect(new TavilySearchProvider(() => options).available()).toBe(false)
    expect(new TavilySearchProvider(() => ({ ...options, apiKey: 'literal' })).available()).toBe(true)
    vi.stubEnv('TAVILY_API_KEY', 'from-env')
    expect(new TavilySearchProvider(() => options).available()).toBe(true)
    vi.unstubAllEnvs()
  })

  it('takes exactly one options snapshot per call', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(RESPONSE), { status: 200 }))
    const resolve = vi.fn(() => ({ apiKey: 'k', apiKeyEnv: 'TAVILY_API_KEY', baseURL: TAVILY_BASE_URL }))
    const provider = new TavilySearchProvider(resolve)
    provider.available()
    expect(resolve).toHaveBeenCalledTimes(1)
    await provider.search({ query: 'q' })
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('exposes the registry id the settings key selects', () => {
    expect(new TavilySearchProvider(() => ({ apiKeyEnv: 'TAVILY_API_KEY', baseURL: TAVILY_BASE_URL })).id)
      .toBe(TAVILY_PROVIDER_ID)
  })
})
