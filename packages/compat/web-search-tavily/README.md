# @dsh-cc/web-search-tavily

English | [中文](README.zh.md)

A Tavily search provider for the harness `ctx.web` seam. It registers as `tavily`, so
`web.searchProvider` can select it, and it reads its settings through volatile fields — a
configuration change reaches the next search without re-registering anything.

## Configuration

| key | type | default | meaning |
| --- | --- | --- | --- |
| `apiKey` | string | — | Literal API key. Discouraged; it wins over `apiKeyEnv` when set. |
| `apiKeyEnv` | string | `TAVILY_API_KEY` | Environment variable holding the key. |
| `baseURL` | string | `https://api.tavily.com` | API base without `/search`; point it at a proxy or an echo server. |

The credential may live in the launching environment or in `~/.dsh/.env` (a `TAVILY_API_KEY` line
there is loaded before the tree mounts; `DSH_`-prefixed names are bootstrap-only and must not be
put in a `.env`).

`available()` is a local check only: it reports true when a literal key or the named environment
variable holds a value. No network call happens until a search runs.

## One search

`POST {baseURL}/search` with `Authorization: Bearer <key>`. Every optional field this provider can
ask for is requested explicitly, because Tavily defaults all three include flags to false:

- `include_answer` — the answer string becomes the seam's `content`.
- `include_raw_content` — the extracted page text becomes each source's `summary`.
- `include_published_date` — normalized from Tavily's RFC-1123 wording to the ISO-8601 the seam
  documents; an unparseable value is omitted rather than guessed.

`max_results` is the caller's `maxResults` clamped to Tavily's cap of 20, defaulting to 10. The
provider never truncates the returned sources — the seam enforces `maxResults` on the way back, so
`truncated` is always false here.

A source without a URL is dropped: a citation with nowhere to go is not a citation. `snippet` is
Tavily's `content` bounded to 300 UTF-16 code units without splitting a surrogate pair, and no
ellipsis is appended (the consumer decides presentation).

## Cancellation and errors

`signal` is the only time bound; the provider sets no timeout of its own. Cancellation is
classified by the signal's state, never by an error name, and the caller's `signal.reason` is
retained as the error's `cause`. That check runs before the request, after it, and after the body
is read, so an abort during any phase reports `WEB_ABORTED`.

| condition | code |
| --- | --- |
| No key configured | `WEB_PROVIDER_CREDENTIAL_MISSING` |
| HTTP 401 or 403 | `WEB_PROVIDER_CREDENTIAL_MISSING` |
| Other non-2xx, transport failure, malformed JSON | `WEB_PROVIDER_ERROR` |
| Caller aborted | `WEB_ABORTED` |

## Usage

```yaml
- id: web-search-tavily
  name: '@dsh-cc/web-search-tavily'
  config:
    apiKeyEnv: TAVILY_API_KEY
```

Then select it, either through the settings bridge
([`@dsh-cc/web-settings-bridge`](../web-settings-bridge/README.md)) by writing
`{"web": {"searchProvider": "tavily"}}` into `~/.dsh/settings.json`, or for a single launch with
`DSH_WEB_SEARCH_PROVIDER=tavily` in the environment.

## API

The plugin entry exports `apply`, `name`, `inject`, and `Config`. The module also exports the
testable pieces: `TavilySearchProvider`, `searchTavily`, `mapTavilyResponse`, `truncateSnippet`, and
`normalizePublishedDate`.
