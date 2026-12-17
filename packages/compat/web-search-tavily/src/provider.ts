/**
 * Tavily search provider for the `ctx.web` seam. One operation is one direct
 * `POST /search` request; no auxiliary model request and no provider-side
 * timeout (cancellation is the caller's `signal`). Response mapping is a pure
 * exported function so it can be tested without a socket.
 * @module @dsh-cc/web-search-tavily/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@deepseek-ai/dsh-web'

/** Registry id of this provider; `web.searchProvider` selects it by this string. */
export const TAVILY_PROVIDER_ID = 'tavily'

/** Official Tavily API base; {@link TavilySearchProviderOptions.baseURL} overrides it. */
export const TAVILY_BASE_URL = 'https://api.tavily.com'

/** Launch-environment variable the default credential reference names. */
export const TAVILY_API_KEY_ENV = 'TAVILY_API_KEY'

/** Tavily accepts at most this many results per search; larger requests are clamped. */
export const TAVILY_MAX_RESULTS = 20

/** Results requested when the caller sets no `maxResults` bound. */
export const TAVILY_DEFAULT_RESULTS = 10

/** Longest `snippet` this provider emits, in UTF-16 code units. */
export const TAVILY_SNIPPET_LIMIT = 300

/** The options one operation reads, snapshotted once per `available()` or `search()` call. */
export interface TavilySearchOptions {
  /** Literal API key; a set value wins over the environment variable. */
  readonly apiKey?: string | undefined
  /** Environment variable holding the API key when no literal key is set. */
  readonly apiKeyEnv: string
  /** Base URL without a trailing `/search`. */
  readonly baseURL: string
}

/** One entry of Tavily's `results` array, as far as this provider reads it. */
interface TavilyResult {
  readonly url?: unknown
  readonly title?: unknown
  readonly content?: unknown
  readonly raw_content?: unknown
  readonly published_date?: unknown
}

/** The parts of Tavily's response body this provider reads. */
interface TavilyResponse {
  readonly answer?: unknown
  readonly results?: unknown
}

/**
 * Run one search against the Tavily API.
 * @param request - the seam's search request; its `query` is sent verbatim.
 * @param signal - cancellation for this operation; the only time bound.
 * @param options - the snapshotted options of this call.
 * @returns the normalized result; `truncated` is always false because the seam enforces
 *   `maxResults` on the way back.
 * @throws {@link WebError} `WEB_ABORTED` on cancellation, `WEB_PROVIDER_CREDENTIAL_MISSING`
 *   when the request authenticates nothing, `WEB_PROVIDER_ERROR` for every other failure.
 */
export async function searchTavily(
  request: WebSearchRequest,
  signal: AbortSignal | undefined,
  options: TavilySearchOptions,
): Promise<WebSearchResult> {
  throwIfAborted(signal)
  const apiKey = options.apiKey !== undefined && options.apiKey.length > 0
    ? options.apiKey
    : process.env[options.apiKeyEnv]
  if (apiKey === undefined || apiKey.length === 0) {
    throw new WebError(
      `Tavily search has no API key for "${options.apiKeyEnv}"; export it in the launching`
      + ' environment, store it in ~/.dsh/.env, or set a literal "apiKey" in the'
      + ' web-search-tavily config',
      'WEB_PROVIDER_CREDENTIAL_MISSING',
    )
  }
  const body = {
    query: request.query,
    max_results: Math.min(request.maxResults ?? TAVILY_DEFAULT_RESULTS, TAVILY_MAX_RESULTS),
    include_answer: true,
    include_raw_content: true,
    include_published_date: true,
  }
  let response: Response
  let text: string
  try {
    response = await fetch(`${options.baseURL.replace(/\/+$/u, '')}/search`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'authorization': `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'accept': 'application/json',
      },
      body: JSON.stringify(body),
      ...signal === undefined ? {} : { signal },
    })
    throwIfAborted(signal)
    text = await response.text()
    throwIfAborted(signal)
  } catch (error) {
    // Cancellation is the caller's abort, not the transport's own failure: classify by state.
    if (signal?.aborted === true) throw abortedError(signal, error)
    if (error instanceof WebError) throw error
    throw new WebError(`Tavily search request failed: ${describe(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
  if (!response.ok) {
    const status = response.status
    if (status === 401 || status === 403) {
      throw new WebError(
        `Tavily rejected the API key from "${options.apiKeyEnv}" (HTTP ${status})`,
        'WEB_PROVIDER_CREDENTIAL_MISSING',
      )
    }
    throw new WebError(
      `Tavily search failed with HTTP ${status}${text.length === 0 ? '' : `: ${excerpt(text)}`}`,
      'WEB_PROVIDER_ERROR',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new WebError(`Tavily search returned malformed JSON: ${describe(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
  return mapTavilyResponse(parsed)
}

/**
 * Map a parsed Tavily response body to the seam's normalized result.
 * @param parsed - any parsed JSON value; a non-object is treated as an empty response.
 * @returns the sources Tavily returned, in its order, with snippets bounded and dates normalized.
 */
export function mapTavilyResponse(parsed: unknown): WebSearchResult {
  const response = (parsed ?? {}) as TavilyResponse
  const results = Array.isArray(response.results) ? response.results : []
  const sources: WebSearchSource[] = []
  for (const entry of results) {
    if (entry === null || typeof entry !== 'object') continue
    const result = entry as TavilyResult
    const url = typeof result.url === 'string' ? result.url : undefined
    // A source always has a URL; an entry without one is not citeable.
    if (url === undefined || url.length === 0) continue
    const content = typeof result.content === 'string' ? result.content : ''
    const rawContent = typeof result.raw_content === 'string' ? result.raw_content : undefined
    const publishedAt = normalizePublishedDate(result.published_date)
    sources.push({
      url,
      ...typeof result.title === 'string' ? { title: result.title } : {},
      snippet: truncateSnippet(content),
      // `raw_content` is the extracted page text; `content` is Tavily's own excerpt of it.
      summary: rawContent ?? content,
      ...publishedAt === undefined ? {} : { publishedAt },
    })
  }
  const answer = typeof response.answer === 'string' && response.answer.length > 0 ? response.answer : undefined
  return {
    ...answer === undefined ? {} : { content: answer },
    sources,
    // The seam truncates `sources` to the request's `maxResults`; this provider never cuts it.
    truncated: false,
  }
}

/**
 * Bound a snippet to {@link TAVILY_SNIPPET_LIMIT} UTF-16 code units without splitting a surrogate pair.
 * @param content - the provider's excerpt; empty stays empty.
 * @returns at most {@link TAVILY_SNIPPET_LIMIT} code units, with no ellipsis appended.
 */
export function truncateSnippet(content: string): string {
  if (content.length <= TAVILY_SNIPPET_LIMIT) return content
  const last = content.charCodeAt(TAVILY_SNIPPET_LIMIT - 1)
  // A high surrogate at the cut would be separated from its low half; keep one fewer unit.
  const isHighSurrogate = last >= 0xD800 && last <= 0xDBFF
  return content.slice(0, isHighSurrogate ? TAVILY_SNIPPET_LIMIT - 1 : TAVILY_SNIPPET_LIMIT)
}

/**
 * Normalize a provider timestamp to the ISO-8601 string the seam documents. Tavily sends
 * RFC-1123 wording ("Wed, 02 Oct 2024 13:00:00 GMT"), not ISO-8601.
 * @param value - the raw `published_date` field.
 * @returns an ISO-8601 timestamp, or undefined when the field is absent or unparseable.
 */
export function normalizePublishedDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = new Date(value)
  const time = parsed.getTime()
  if (Number.isNaN(time)) return undefined
  return parsed.toISOString()
}

/** Throw the seam's cancellation error when the caller already aborted. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortedError(signal)
}

/**
 * Build the seam's cancellation error while retaining the caller's own reason.
 * @param signal - the aborted signal.
 * @param fallback - what the interrupted fetch or body read threw, when there was one.
 * @returns the error to reject with.
 */
function abortedError(signal: AbortSignal | undefined, fallback?: unknown): WebError {
  return new WebError('Tavily search aborted', 'WEB_ABORTED', {
    cause: signal?.aborted === true ? signal.reason : fallback,
  })
}

/** Render a caught value for an error message. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Bound an error body echoed into a message. */
function excerpt(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length <= 200 ? flat : `${flat.slice(0, 200)}…`
}

/**
 * The provider as `ctx.web.registerSearchProvider` takes it. Options are read through the
 * caller's resolver so a volatile settings change reaches the next operation without
 * re-registering; each call resolves exactly one snapshot.
 */
export class TavilySearchProvider implements WebSearchProvider {
  readonly id = TAVILY_PROVIDER_ID
  readonly title = 'Tavily'
  readonly description = {
    en: 'Tavily search: one credit per search, returns an answer plus extracted page text,'
      + ' works on any model route, needs TAVILY_API_KEY',
    zh: 'Tavily 搜索：每次搜索消耗一个配额，返回答案与正文抽取，可用于任意模型线路，需配置 TAVILY_API_KEY',
  }

  /**
   * @param resolveOptions - reads one options snapshot; called once per `available()` and
   *   once per `search()`.
   */
  constructor(private readonly resolveOptions: () => TavilySearchOptions) {}

  /** Local usability check: a literal key or the configured environment variable. */
  available(): boolean {
    const options = this.resolveOptions()
    const apiKey = options.apiKey !== undefined && options.apiKey.length > 0
      ? options.apiKey
      : process.env[options.apiKeyEnv]
    return apiKey !== undefined && apiKey.length > 0
  }

  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    return searchTavily(request, signal, this.resolveOptions())
  }
}
