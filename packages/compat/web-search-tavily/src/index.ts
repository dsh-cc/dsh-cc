/**
 * Register Tavily in `ctx.web` as the `tavily` search provider, so that
 * `~/.dsh/settings.json`'s `web.searchProvider` can select it after a normal
 * dsh-cc install. Options are volatile: a settings change reaches the next
 * operation without re-registering the provider.
 * @module @dsh-cc/web-search-tavily
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { TAVILY_API_KEY_ENV, TAVILY_BASE_URL, TavilySearchProvider } from './provider.ts'

export {
  mapTavilyResponse,
  normalizePublishedDate,
  searchTavily,
  TAVILY_API_KEY_ENV,
  TAVILY_BASE_URL,
  TAVILY_DEFAULT_RESULTS,
  TAVILY_MAX_RESULTS,
  TAVILY_PROVIDER_ID,
  TAVILY_SNIPPET_LIMIT,
  TavilySearchProvider,
  truncateSnippet,
} from './provider.ts'
export type { TavilySearchOptions } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-tavily'

/** The web seam this plugin registers into. */
export const inject = ['web']

/**
 * Live settings of the provider. Each field is read once per operation, so a
 * change applies to the next search without re-registering anything.
 */
export interface Config {
  /** Literal API key; discouraged in favor of {@link apiKeyEnv}, and it wins when set. */
  apiKey: Volatile<string | undefined>
  /** Environment variable holding the API key. Defaults to `TAVILY_API_KEY`. */
  apiKeyEnv: Volatile<string>
  /** API base without `/search`; point it at a proxy or a local echo server. Defaults to the official base. */
  baseURL: Volatile<string | undefined>
}

export const Config = z.object({
  apiKey: z.string().volatile(),
  apiKeyEnv: z.string().default(TAVILY_API_KEY_ENV).volatile(),
  baseURL: z.string().volatile(),
})

/**
 * Register the provider. One options snapshot is taken per `available()` and per
 * `search()`, so the registration itself never reads settings.
 * @param ctx - plugin context owning the registration; disposal unregisters the provider.
 * @param config - live settings, read through the fields' `.get()`.
 */
export function apply(ctx: Context, config: Config): void {
  const provider = new TavilySearchProvider(() => ({
    apiKey: config.apiKey.get(),
    apiKeyEnv: config.apiKeyEnv.get(),
    baseURL: config.baseURL.get() ?? TAVILY_BASE_URL,
  }))
  ctx.web.registerSearchProvider({
    id: provider.id,
    title: provider.title,
    description: provider.description,
    available: () => provider.available(),
    search: (request, signal) => provider.search(request, signal),
  })
}
