/**
 * Canned OpenAI-compatible `chat/completions` SSE server — the tier fixture
 * for the moa provider-form probes (§8: "the canned LLM tier fixture is a NEW
 * ~100-line OpenAI-compatible chat/completions SSE server built in S3 (with
 * the System One stub, one commit before their consumers)").
 *
 * Pinned against pi-ai's `openai-completions` wire expectations (the
 * `openai` SDK streaming client used by `@deepseek-ai/dsh-llm-pi-ai`):
 * - POST {baseURL}/v1/chat/completions (and /chat/completions), body
 *   {model, messages, stream?, stream_options?}
 * - streaming: `text/event-stream` of `data: <chat.completion.chunk>\n\n`
 *   objects — first chunk carries `delta:{role:'assistant'}`, then
 *   `delta:{content}` deltas, a chunk with `finish_reason:'stop'`, an optional
 *   trailing usage chunk (when `stream_options.include_usage`), then the
 *   literal `data: [DONE]`
 * - non-streaming (`stream:false`): one `chat.completion` JSON object
 *   `{id, object:'chat.completion', created, model, choices:[{index, message,
 *   finish_reason}], usage}`
 *
 * Every request is logged to `requestLog` (and the optional `--log` JSONL
 * file) so a probe can assert the physical request count and the wire route
 * (`model`, `purpose`-free body). A `?fail=1` or `--fail` switch answers 500
 * for the G-fallback row.
 *
 * Usage:  node tests/fixtures/openai-sse.mjs [--port 0] [--content "ok"]
 *         [--log /tmp/requests.jsonl] [--fail]
 * Or import:  const sse = await startOpenAiSse({ content: 'ok' })
 *             sse.baseURL (use `${sse.baseURL}/v1`), sse.requestLog, await sse.close()
 */

import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

function chunkBody(id, created, model, delta, finishReason, usage) {
  const body = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
  }
  if (usage !== undefined) body.usage = usage
  return body
}

/**
 * Start the canned SSE server. Returns { baseURL, port, requestLog, close };
 * `${baseURL}/v1` is the OpenAI-compatible base URL a provider row points at.
 */
export async function startOpenAiSse(options = {}) {
  const config = {
    content: options.content ?? 'ok',
    model: options.model ?? 'canned-tier',
    fail: options.fail ?? false,
    logPath: options.logPath,
  }
  const requestLog = []
  let counter = 0
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (req.method === 'GET' && req.url === '/__requests') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(requestLog))
      return
    }
    const path = (req.url ?? '').split('?')[0]
    if (req.method !== 'POST' || (path !== '/v1/chat/completions' && path !== '/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"unknown route"}}')
      return
    }
    let raw = ''
    req.on('data', (part) => { raw += part })
    req.on('end', () => {
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"invalid json"}}')
        return
      }
      requestLog.push(body)
      if (config.logPath !== undefined) appendFileSync(config.logPath, `${JSON.stringify(body)}\n`)
      if (config.fail || (req.url ?? '').includes('fail=1')) {
        res.writeHead(500, { 'content-type': 'application/json' })
          .end('{"error":{"message":"canned failure","type":"server_error"}}')
        return
      }
      const model = typeof body.model === 'string' ? body.model : config.model
      const id = `chatcmpl-canned-${++counter}`
      const created = Math.floor(Date.now() / 1000)
      const usage = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 }
      if (body.stream !== true) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: config.content }, finish_reason: 'stop' }],
          usage,
        }))
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const send = (payload) => res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`)
      send(chunkBody(id, created, model, { role: 'assistant' }, null))
      send(chunkBody(id, created, model, { content: config.content }, null))
      send(chunkBody(id, created, model, {}, 'stop'))
      send(chunkBody(id, created, model, {}, null, usage))
      send('[DONE]')
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    baseURL: `http://127.0.0.1:${port}`,
    port,
    requestLog,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

function argOf(argv, name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sse = await startOpenAiSse({
    port: Number(argOf(process.argv, 'port', '0')),
    content: argOf(process.argv, 'content', 'ok'),
    fail: process.argv.includes('--fail'),
    ...(argOf(process.argv, 'log', undefined) === undefined ? {} : { logPath: argOf(process.argv, 'log', undefined) }),
  })
  console.log(`openai-sse: ${sse.baseURL}/v1 (POST /chat/completions)`)
}
