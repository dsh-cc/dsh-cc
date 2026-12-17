# @dsh-cc/web-search-tavily

[English](README.md) | 中文

面向 harness `ctx.web` 接口的 Tavily 搜索 provider。它以 `tavily` 注册，因此 `web.searchProvider`
可以选中它；配置项以 volatile 字段读取，改动会作用于下一次搜索，不需要重新注册。

## 配置

| 字段 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `apiKey` | string | — | 字面 API key。不推荐；设置后优先于 `apiKeyEnv`。 |
| `apiKeyEnv` | string | `TAVILY_API_KEY` | 存放 key 的环境变量名。 |
| `baseURL` | string | `https://api.tavily.com` | 不含 `/search` 的 API 基址；可指向代理或回显服务器。 |

凭据可以放在启动环境里，也可以放在 `~/.dsh/.env`（其中的 `TAVILY_API_KEY` 行会在插件树挂载前加载）。
`DSH_` 前缀的变量只作启动期使用，不要写进 `.env`。

`available()` 只做本地检查：字面 key 或指定环境变量有值即为真，搜索真正运行前不会发起网络请求。

## 一次搜索

`POST {baseURL}/search`，头部 `Authorization: Bearer <key>`。Tavily 的三个 include 开关默认都是
false，所以本 provider 把需要的都显式打开：

- `include_answer` —— 答案字符串映射为接口的 `content`。
- `include_raw_content` —— 抽取出的正文映射为每个 source 的 `summary`。
- `include_published_date` —— Tavily 给的是 RFC-1123 措辞，这里归一化为接口要求的 ISO-8601；无法解析
  时直接省略，而不是猜一个值。

`max_results` 取调用方 `maxResults` 并夹到 Tavily 上限 20，缺省为 10。provider 自己不截断返回的
sources —— 接口会在回程按 `maxResults` 截断，所以这里的 `truncated` 恒为 false。

没有 URL 的条目会被丢弃：没有落点的引用不算引用。`snippet` 是 Tavily 的 `content` 截到 300 个
UTF-16 码元且不切断代理对，不追加省略号（呈现方式由消费方决定）。

## 取消与错误

`signal` 是唯一的时间边界，provider 不设自己的超时。取消按信号状态判别，而不是靠错误名，并保留调用方
的 `signal.reason` 作为错误的 `cause`。该检查在请求前、请求后、读完响应体后各做一次，因此任一阶段的
中止都报 `WEB_ABORTED`。

| 情形 | 错误码 |
| --- | --- |
| 未配置 key | `WEB_PROVIDER_CREDENTIAL_MISSING` |
| HTTP 401 或 403 | `WEB_PROVIDER_CREDENTIAL_MISSING` |
| 其他非 2xx、传输失败、JSON 损坏 | `WEB_PROVIDER_ERROR` |
| 调用方中止 | `WEB_ABORTED` |

## 用法

```yaml
- id: web-search-tavily
  name: '@dsh-cc/web-search-tavily'
  config:
    apiKeyEnv: TAVILY_API_KEY
```

然后选中它：通过设置桥（[`@dsh-cc/web-settings-bridge`](../web-settings-bridge/README.md)）往
`~/.dsh/settings.json` 写入 `{"web": {"searchProvider": "tavily"}}`，或对单次启动在环境里设
`DSH_WEB_SEARCH_PROVIDER=tavily`。

## API

插件入口导出 `apply`、`name`、`inject`、`Config`。模块同时导出可测的部分：`TavilySearchProvider`、
`searchTavily`、`mapTavilyResponse`、`truncateSnippet`、`normalizePublishedDate`。
