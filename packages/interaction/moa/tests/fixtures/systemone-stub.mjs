/**
 * Canned System One stub — the `@dsh-cc/systemone` client contract, built for
 * the moa provider-form probes (§8: "the System One stub mirrors the
 * `@dsh-cc/systemone` client contract — POST `{model, state, questions}` →
 * `{baseURL}/v1/systemone` with the strict validation shape"). Built in S3,
 * one commit before its live-probe consumers (S4/S5).
 *
 * Wire contract (packages/llm-tuning/systemone/src/client.ts + validation.ts):
 * - request:  POST {baseURL}/v1/systemone  {model, state, questions}
 * - response: 200 {model, answers{<id>: answer}, usage{input_tokens, output_tokens}}
 * - a `choice` answer {type:'choice', choice, probabilities} must carry the
 *   EXACT criteria keys, probabilities summing to 1 (4-dp quantization), and
 *   a `choice` equal to (within one quantization unit of) the probability
 *   maximum. `confidence` is optional and omitted here.
 *
 * Every question gets an answer; the `accept` question's argmax is driven by
 * `acceptProbability` (default 0.6 = reject below the judge's tau 0.7) and a
 * `route`/other choice by `routeLabel` (default 'draft'). The request log is
 * exposed for assertions (the G-fallback / G-retry probes read it).
 *
 * Usage:  node tests/fixtures/systemone-stub.mjs [--port 0] [--accept 0.6]
 *         [--route draft] [--input-tokens 100]
 * Or import:  const stub = await startSystemOneStub({ acceptProbability: 0.6 })
 *             stub.baseURL, stub.requests, await stub.close()
 */

import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const ROUTE_LABELS = ['sketch', 'draft', 'blueprint', 'masterplan']

function round4(value) {
  return Math.round(value * 10000) / 10000
}

/** A distribution over `labels` whose argmax is `winner` (sums to exactly 1 at 4 dp). */
function distribution(labels, winner, winnerProbability) {
  const out = {}
  const others = labels.filter((label) => label !== winner)
  const winnerShare = Math.min(Math.max(winnerProbability, 0.05), 0.95)
  const each = others.length === 0 ? 0 : round4((1 - winnerShare) / others.length)
  for (const label of labels) out[label] = label === winner ? round4(winnerShare) : each
  const drift = round4(1 - Object.values(out).reduce((sum, value) => sum + value, 0))
  if (drift !== 0) out[winner] = round4(out[winner] + drift)
  return out
}

/** The canned answer for one question. */
function answerFor(question, options) {
  if (question.type === 'choice') {
    const labels = Object.keys(question.criteria ?? {})
    if (labels.length === 0) return undefined
    const winner = labels.includes(options.routeLabel) ? options.routeLabel : labels[0]
    const probabilities = distribution(labels, winner, options.winnerProbability)
    return { type: 'choice', choice: winner, probabilities }
  }
  if (question.type === 'score') return { type: 'score', score: 1 }
  if (question.type === 'noul') return { type: 'noul', noul: 0.5 }
  return undefined
}

/**
 * Start the stub. Returns { baseURL, port, requests, close } where `requests`
 * holds each parsed request body in arrival order.
 */
export async function startSystemOneStub(options = {}) {
  const config = {
    acceptProbability: options.acceptProbability ?? 0.6,
    routeLabel: options.routeLabel ?? 'draft',
    inputTokens: options.inputTokens ?? 100,
    outputTokens: options.outputTokens ?? 5,
  }
  const requests = []
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (req.method !== 'POST' || req.url !== '/v1/systemone') {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"type":"not_found","message":"unknown route"}}')
      return
    }
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
          .end('{"error":{"type":"invalid_request_error","message":"invalid json"}}')
        return
      }
      requests.push(parsed)
      const questions = parsed?.questions ?? {}
      const answers = {}
      for (const [id, question] of Object.entries(questions)) {
        const answer = answerFor(question, {
          routeLabel: config.routeLabel,
          winnerProbability: id === 'accept' ? config.acceptProbability : 0.7,
        })
        if (answer !== undefined) answers[id] = answer
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: parsed?.model ?? 'canned-systemone',
        answers,
        usage: { input_tokens: config.inputTokens, output_tokens: config.outputTokens },
      }))
    })
  })
  await new Promise((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    baseURL: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

function argOf(argv, name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stub = await startSystemOneStub({
    port: Number(argOf(process.argv, 'port', '0')),
    acceptProbability: Number(argOf(process.argv, 'accept', '0.6')),
    routeLabel: argOf(process.argv, 'route', 'draft'),
    inputTokens: Number(argOf(process.argv, 'input-tokens', '100')),
  })
  console.log(`systemone-stub: ${stub.baseURL} (POST /v1/systemone)`)
}
