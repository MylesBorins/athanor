import * as http from "http"
import type { Server } from "http"
import { Readable, Transform } from "stream"
import { pipeline } from "stream/promises"
import * as fs from "fs"
import * as path from "path"
import { loadConfig, PATHS } from "../config/index.js"
import { listModels } from "../registry/index.js"
import { supervisor } from "../supervisor/index.js"
import type { TelemetryRecord, LlamaConfig } from "../types/index.js"
import { resolveByRuntimeModelId, runtimeModelId, mergedConfigFor } from "../adapters/index.js"
import { begin, end } from "../supervisor/inflight.js"
import { recoverLiveInstances } from "../supervisor/reconcile.js"
import { updateLiveRouterStats, clearLiveRouterStats, startLiveRequest, sampleProcessStatsAsync } from "../supervisor/metrics.js"
import { saveTelemetryRecord, parseLogTelemetry } from "../supervisor/telemetry.js"
import { logFilePath } from "../supervisor/logs.js"
import { pidAlive } from "../supervisor/state.js"

// OpenAI-compatible proxy fronting every exposed athanor model on a
// single port. See src/config/index.ts RouterConfig. The router
// inspects every POST /v1/** request body, reverse-looks up the
// `model` field via resolveByRuntimeModelId, asks the supervisor to
// start the target if idle (single-active policy is what makes this
// feel like magic model-switching), and streams the upstream response
// back unchanged. GET /v1/models is synthesised from the registry so
// pi-agent can enumerate exposed models without any runtime running.

// Request headers that fetch() recomputes or that would break the
// upstream connection if we forwarded them verbatim.
const STRIP_REQ = new Set([
  "host",
  "content-length",
  "connection",
  "accept-encoding",
  "transfer-encoding",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "proxy-connection"
])
// Response headers Node's http server recomputes. Forwarding these
// would produce duplicate or conflicting framing.
const STRIP_RES = new Set(["content-length", "transfer-encoding", "connection"])

let current: Server | null = null

function routerLog(line: string): void {
  const msg = `[${new Date().toISOString()}] ${line}\n`
  try {
    fs.mkdirSync(PATHS.logsDir, { recursive: true })
    fs.appendFileSync(path.join(PATHS.logsDir, "router.log"), msg, { encoding: "utf8" })
  } catch {
    // If filesystem logging fails, fall back to console.
    console.log(msg.trimEnd())
  }
}

const MAX_ROUTER_BODY_BYTES = 50 * 1024 * 1024
const MAX_CAPTURED_RESPONSE_BYTES = 1024 * 1024

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PayloadTooLargeError"
  }
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)
  )
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin)
    if (url.protocol !== "http:" && url.protocol !== "https:") return false
    if (url.username || url.password) return false
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]"
  } catch {
    return false
  }
}

function isLoopbackHostHeader(hostHeader: string): boolean {
  try {
    const url = new URL(`http://${hostHeader}`)
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      return false
    }
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]"
  } catch {
    return false
  }
}

async function readBody(req: http.IncomingMessage, maxBytes = MAX_ROUTER_BODY_BYTES): Promise<Buffer> {
  const contentLengthHeader = req.headers["content-length"]
  if (contentLengthHeader !== undefined) {
    const declared = Number(Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(`request body exceeds limit of ${maxBytes} bytes`)
    }
  }
  let total = 0
  const chunks: Buffer[] = []
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
    total += buf.byteLength
    if (total > maxBytes) {
      throw new PayloadTooLargeError(`request body exceeds limit of ${maxBytes} bytes`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(code, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

function synthesizeModelList(): unknown {
  const now = Math.floor(Date.now() / 1000)
  return {
    object: "list",
    data: listModels().filter(e => e.publish).map(e => ({
      id: runtimeModelId(e),
      object: "model",
      created: now,
      owned_by: "athanor"
    }))
  }
}

async function ensureRequestTarget(entry: ReturnType<typeof resolveByRuntimeModelId>): Promise<ReturnType<typeof supervisor.get> | { port: number } | undefined> {
  if (!entry) return undefined
  await supervisor.ready()
  const current = supervisor.get(entry.id)
  if (current) {
    const status = (current as { status?: string }).status
    const pid = (current as { pid?: number }).pid
    if (status === "starting") {
      const started = await supervisor.start(entry)
      return await waitForUpstreamModelList(entry, started)
    }
    const isAlive = pid === undefined || pidAlive(pid)
    if ((status === undefined || status === "running") && isAlive) {
      return current
    }
  }

  const recovered = await recoverLiveInstances([entry], supervisor.list())
  const revived = recovered.find(inst => inst.id === entry.id)
  if (revived) return await waitForUpstreamModelList(entry, revived)

  const started = await supervisor.start(entry)
  return await waitForUpstreamModelList(entry, started)
}

async function waitForUpstreamModelList(
  entry: ReturnType<typeof resolveByRuntimeModelId>,
  inst: ReturnType<typeof supervisor.get> | { port: number }
): Promise<ReturnType<typeof supervisor.get> | { port: number }> {
  if (!inst) return inst

  // Router can receive the request immediately after supervisor.start().
  // For some backends (esp. MLX), there can be a short warmup window where
  // the TCP port is not yet accepting connections or /v1/models isn’t ready.
  // We avoid proxying too early by polling until the upstream responds.
  const timeoutMs = 20_000
  // A minimal extra buffer for very slow startups.
  // Note: this is only used when we just started/recovered an instance.
  const startedAt = Date.now()
  let lastErr: unknown

  const slug = entry?.slug ?? "(unknown)"

  while (Date.now() - startedAt < timeoutMs) {
    const remainingMs = timeoutMs - (Date.now() - startedAt)
    if (remainingMs <= 0) break
    try {
      const resp = await fetch(`http://127.0.0.1:${inst.port}/v1/models`, {
        method: "GET",
        signal: AbortSignal.timeout(Math.min(1500, remainingMs))
      })
      if (resp.ok) return inst
    } catch (err) {
      lastErr = err
    }
    await new Promise(r => setTimeout(r, 250))
  }

  routerLog(`[router] upstream readiness timeout ${JSON.stringify({ slug, port: inst.port, timeoutMs, lastErr: String(lastErr) })}`)
  throw new Error(`upstream not ready for ${slug} after ${timeoutMs}ms: ${String(lastErr)}`)
}

class SSETokenCounter extends Transform {
  private buffer = ""
  public tokenCount = 0
  private startTime = 0
  public timeToFirstTokenMs?: number
  public promptTokens?: number
  private requestStartMs: number
  private onTokenCountUpdate: (tokens: number, elapsedMs: number) => void

  constructor(requestStartMs: number, onTokenCountUpdate: (tokens: number, elapsedMs: number) => void) {
    super()
    this.requestStartMs = requestStartMs
    this.onTokenCountUpdate = onTokenCountUpdate
  }

  private processLine(line: string): void {
    if (line.startsWith("data: ")) {
      const dataStr = line.slice(6).trim()
      if (dataStr && dataStr !== "[DONE]") {
        if (this.startTime === 0) {
          this.startTime = Date.now()
          this.timeToFirstTokenMs = this.startTime - this.requestStartMs
        }
        this.tokenCount++

        try {
          const parsed = JSON.parse(dataStr)
          if (parsed && typeof parsed === "object") {
            if (parsed.usage && typeof parsed.usage === "object") {
              if (typeof parsed.usage.prompt_tokens === "number") {
                this.promptTokens = parsed.usage.prompt_tokens
              }
              if (typeof parsed.usage.completion_tokens === "number") {
                this.tokenCount = parsed.usage.completion_tokens
              }
            }
          }
        } catch {
          // ignore parsing error
        }

        const elapsed = Date.now() - this.startTime
        this.onTokenCountUpdate(this.tokenCount, elapsed)
      }
    }
  }

  override _transform(chunk: Buffer | string, _encoding: string, callback: (error?: Error | null, data?: unknown) => void) {
    const text = chunk.toString()
    this.buffer += text
    
    let boundary: number
    while ((boundary = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, boundary).trim()
      this.buffer = this.buffer.slice(boundary + 1)
      this.processLine(line)
    }
    this.push(chunk)
    callback()
  }

  override _flush(callback: (error?: Error | null, data?: unknown) => void) {
    const line = this.buffer.trim()
    if (line) {
      this.processLine(line)
    }
    callback()
  }
}


function readLogFromOffset(filepath: string, offset: number, maxBytes = 4096): string {
  try {
    const st = fs.statSync(filepath)
    if (st.size <= offset) return ""
    const start = Math.max(offset, st.size - maxBytes)
    const length = st.size - start
    if (length <= 0) return ""
    const buf = Buffer.alloc(length)
    const fd = fs.openSync(filepath, "r")
    try {
      fs.readSync(fd, buf, 0, length, start)
    } finally {
      fs.closeSync(fd)
    }
    return buf.toString("utf8")
  } catch {
    return ""
  }
}

// Pull out the OpenAI chat-completion parameters the client actually sent,
// so the model-resolution log line shows the effective generation config.
function extractFlags(parsed: Record<string, unknown>): Record<string, unknown> {
  const keys = [
    "temperature", "top_p", "top_k", "max_tokens", "max_completion_tokens",
    "stream", "stream_options", "seed", "echo", "n",
    "frequency_penalty", "presence_penalty", "repetition_penalty",
    "logit_bias", "logprobs", "top_logprobs", "response_format",
    "reasoning_effort", "reasoningEffort",
    "stop", "tools", "tool_choice", "parallel_tool_calls",
    "function_call", "functions",
  ]
  const flags: Record<string, unknown> = {}
  for (const k of keys) {
    if (k in parsed) flags[k] = parsed[k]
  }
  // Keep any other non-empty fields that aren't the message payload.
  const skip = new Set([...keys, "messages", "model", "user"])
  for (const k of Object.keys(parsed)) {
    if (!skip.has(k) && parsed[k] !== undefined && parsed[k] !== "" && parsed[k] !== null) {
      flags[k] = parsed[k]
    }
  }
  return flags
}

const REASONING_EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1.5,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 5
}

export function resolveReasoningEffort(requested: string, supported: string[]): string | undefined {
  if (supported.includes(requested)) return requested
  const normalized = requested.trim().toLowerCase()
  if (supported.includes(normalized)) return normalized
  const targetRank = REASONING_EFFORT_RANK[normalized]
  if (targetRank === undefined) return undefined

  let best: string | undefined
  let bestDist = Infinity
  let bestRank = Infinity
  for (const candidate of supported) {
    const rank = REASONING_EFFORT_RANK[candidate.trim().toLowerCase()]
    if (rank === undefined) continue
    const dist = Math.abs(rank - targetRank)
    if (dist < bestDist || (dist === bestDist && rank < bestRank)) {
      best = candidate
      bestDist = dist
      bestRank = rank
    }
  }
  return best
}

async function proxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: Buffer,
  verbose: boolean = false,
  startMs: number = Date.now()
): Promise<void> {
  let parsed: { model?: unknown }
  try {
    parsed = body.length === 0 ? {} : JSON.parse(body.toString("utf8"))
  } catch {
    routerLog(`[router] ${req.method} ${req.url ?? ""} invalid JSON body`)
    return sendJson(res, 400, { error: "invalid JSON body" })
  }
  if (typeof parsed.model !== "string" || !parsed.model) {
    routerLog(`[router] ${req.method} ${req.url ?? ""} missing/invalid model field ${JSON.stringify({ model: parsed.model })}`)
    return sendJson(res, 400, { error: "request body must include a string 'model' field" })
  }

  const entry = resolveByRuntimeModelId(listModels(), parsed.model)
  if (!entry) {
    routerLog(`[router] ${req.method} ${req.url ?? ""} unknown model ${JSON.stringify({ model: parsed.model })}`)
    return sendJson(res, 404, { error: `unknown model '${parsed.model}'` })
  }

  const parsedRecord = parsed as Record<string, unknown>
  const requestedModel = parsed.model
  const targetModelId = runtimeModelId(entry)
  let bodyModified = false
  if (requestedModel !== targetModelId) {
    parsedRecord.model = targetModelId
    bodyModified = true
  }

  const clientEffort = parsedRecord.reasoning_effort ?? parsedRecord.reasoningEffort

  if (clientEffort !== undefined) {
    const effortStr = String(clientEffort)
    if (entry.reasoningEffort && entry.reasoningEffort.enum && entry.reasoningEffort.enum.length > 0) {
      const resolved = resolveReasoningEffort(effortStr, entry.reasoningEffort.enum)
      if (!resolved) {
        routerLog(`[router] ${req.method} ${req.url ?? ""} invalid reasoning_effort '${effortStr}' for ${entry.slug}`)
        return sendJson(res, 400, {
          error: `invalid reasoning_effort "${effortStr}" for ${entry.slug}. Supported values: ${entry.reasoningEffort.enum.join(", ")}`
        })
      }
      if (resolved !== effortStr) {
        routerLog(`[router] ${req.method} ${req.url ?? ""} mapped reasoning_effort '${effortStr}' -> '${resolved}' for ${entry.slug}`)
      }
      parsedRecord.reasoning_effort = resolved
      delete parsedRecord.reasoningEffort
      bodyModified = true
    } else if (!entry.reasoningEffort) {
      delete parsedRecord.reasoning_effort
      delete parsedRecord.reasoningEffort
      bodyModified = true
    }
  } else {
    const mergedConfig = mergedConfigFor(entry)
    if (entry.runtime === "llama.cpp") {
      const lcfg = mergedConfig as LlamaConfig
      if (lcfg.reasoningEffort !== undefined) {
        parsedRecord.reasoning_effort = lcfg.reasoningEffort
        bodyModified = true
      }
    }
  }

  if (bodyModified) {
    body = Buffer.from(JSON.stringify(parsedRecord), "utf8")
  }

  clearLiveRouterStats(entry.id)
  startLiveRequest(entry.id)


  routerLog(`[router] ${req.method} ${req.url ?? ""} model resolved ${JSON.stringify({ model: requestedModel, runtimeId: entry.id, slug: entry.slug, flags: extractFlags(parsed) })}`)

  let inst: Awaited<ReturnType<typeof ensureRequestTarget>>
  try {
    inst = await ensureRequestTarget(entry)
  } catch (err) {
    routerLog(`[router] ensureRequestTarget failed ${JSON.stringify({ slug: entry.slug, error: String(err) })}`)
    return sendJson(res, 503, { error: `failed to start ${entry.slug}: ${String(err)}` })
  }
  if (!inst) {
    routerLog(`[router] ensureRequestTarget returned empty ${JSON.stringify({ slug: entry.slug })}`)
    return sendJson(res, 503, { error: `failed to resolve active target for ${entry.slug}` })
  }

  routerLog(`[router] using upstream ${JSON.stringify({ slug: entry.slug, port: inst.port })}`)
  supervisor.touch?.(entry.id)

  const getLogOffset = (target: typeof inst): number => {
    if (!target) return 0
    const pid = "pid" in target ? target.pid : undefined
    const file = (target as { logFile?: string }).logFile || (pid !== undefined ? logFilePath(entry.slug, pid) : "")
    if (!file) return 0
    try {
      return fs.statSync(file).size
    } catch {
      return 0
    }
  }
  let logStartOffset = getLogOffset(inst)
  let completed2xx = false

  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (!v) continue
    const name = k.toLowerCase()
    if (STRIP_REQ.has(name)) continue
    headers[name] = Array.isArray(v) ? v.join(",") : v
  }
  if (body.length > 0) {
    headers["content-length"] = String(body.byteLength)
  }

  const clientAbortCtrl = new AbortController()
  const onClientClose = (): void => {
    if (!res.writableEnded) {
      clientAbortCtrl.abort()
    }
  }
  res.on("close", onClientClose)

  // Ref-count the upstream round-trip so supervisor.stop() can drain
  // before SIGTERM. begin() lives outside the try to pair cleanly with
  // the finally; fetch/pipeline errors still decrement.
  begin(entry.id)
  const isStream = Boolean(parsed && (parsed as { stream?: boolean }).stream === true)
  let tokenCounter: SSETokenCounter | null = null
  let responseBody = ""
  let responseBodyBytes = 0
  let responseBodyTruncated = false
  try {
    const upstreamUrl = `http://127.0.0.1:${inst.port}${req.url ?? "/"}`
    let upstream: Response
    try {
      upstream = await fetch(upstreamUrl, { method: req.method, headers, body, signal: clientAbortCtrl.signal })
    } catch (err) {
      if (clientAbortCtrl.signal.aborted) {
        throw err
      }
      routerLog(`[router] upstream fetch failed ${JSON.stringify({ slug: entry.slug, port: inst.port, url: upstreamUrl, error: String(err) })}`)

      // If the backend died after the readiness probe but before/while proxying,
      // try to start/switch again and retry once.
      try {
        // If the backend died, supervisor bookkeeping can lag behind.
        // Force-clear the instance for this model so ensureRequestTarget()
        // can't keep returning a stale (unreachable) port.
        try {
          end(entry.id)
          if (supervisor.get(entry.id)?.status !== "starting") {
            await supervisor.stop(entry.id, { drain: false })
          }
        } catch {
          /* best effort */
        } finally {
          begin(entry.id)
        }

        const retryInst = await ensureRequestTarget(entry)
        if (!retryInst) {
          return sendJson(res, 503, { error: `failed to resolve active target for ${entry.slug} after upstream failure` })
        }
        inst = retryInst
        supervisor.touch?.(entry.id)
        logStartOffset = getLogOffset(inst)
        const retryUrl = `http://127.0.0.1:${inst.port}${req.url ?? "/"}`
        routerLog(`[router] retrying upstream after failure ${JSON.stringify({ slug: entry.slug, port: inst.port, url: retryUrl })}`)
        upstream = await fetch(retryUrl, { method: req.method, headers, body, signal: clientAbortCtrl.signal })
      } catch (retryErr) {
        return sendJson(res, 502, { error: `upstream fetch failed: ${String(retryErr)}` })
      }
    }

    const outHeaders: Record<string, string> = {}
    upstream.headers.forEach((v, k) => {
      if (!STRIP_RES.has(k.toLowerCase())) outHeaders[k] = v
    })
    res.writeHead(upstream.status, outHeaders)
    const is2xx = upstream.status >= 200 && upstream.status < 300
    if (!upstream.body) {
      if (is2xx && !clientAbortCtrl.signal.aborted) completed2xx = true
      res.end()
      return
    }

    tokenCounter = new SSETokenCounter(startMs, (tokens, elapsedMs) => {
      updateLiveRouterStats(entry.id, tokens, elapsedMs, "generating")
    })
    const interceptor = new Transform({
      transform(chunk, _encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (!responseBodyTruncated) {
          if (responseBodyBytes + buf.byteLength <= MAX_CAPTURED_RESPONSE_BYTES) {
            responseBody += buf.toString("utf8")
            responseBodyBytes += buf.byteLength
          } else {
            const remaining = MAX_CAPTURED_RESPONSE_BYTES - responseBodyBytes
            if (remaining > 0) {
              responseBody += buf.subarray(0, remaining).toString("utf8")
              responseBodyBytes += remaining
            }
            responseBodyTruncated = true
          }
        }
        this.push(chunk)
        callback()
      }
    })
    const activeCounter = isStream ? tokenCounter : interceptor

    try {
      // Web ReadableStream -> Node Readable -> chunked http response.
      // Preserves SSE framing because we never buffer to a string.
      await pipeline(
        Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]),
        activeCounter,
        res
      )
      if (is2xx && !clientAbortCtrl.signal.aborted) completed2xx = true
    } catch {
      // Client disconnected or upstream errored mid-stream; both ends
      // are closed by pipeline on rejection.
    }
    if (verbose) {
      const elapsed = Date.now() - startMs
      routerLog(`[res] ${req.method} ${req.url ?? ""} ${upstream.status} ${elapsed}ms model=${parsed.model} slug=${entry.slug}`)
    }
  } finally {
    res.off("close", onClientClose)
    end(entry.id)

    if (completed2xx) {
      // Schedule telemetry recording asynchronously
      const duration = Date.now() - startMs
      const modelEntry = entry
      const requestBody = parsed
      const instPid = inst && "pid" in inst ? inst.pid : undefined
      const instLogFile = (inst as { logFile?: string })?.logFile
      const offsetAtStart = logStartOffset

      const telemetryTimer = setTimeout(async () => {
      try {
        const logFile = instLogFile || (instPid !== undefined ? logFilePath(modelEntry.slug, instPid) : "")

        let routerPromptTokens: number | undefined
        let routerGeneratedTokens: number | undefined
        let timeToFirstTokenMs: number | undefined

        if (isStream && tokenCounter) {
          routerPromptTokens = tokenCounter.promptTokens
          routerGeneratedTokens = tokenCounter.tokenCount
          timeToFirstTokenMs = tokenCounter.timeToFirstTokenMs
        } else {
          try {
            const resObj = JSON.parse(responseBody) as { usage?: { prompt_tokens?: number; completion_tokens?: number } }
            if (resObj && resObj.usage) {
              if (typeof resObj.usage.prompt_tokens === "number") {
                routerPromptTokens = resObj.usage.prompt_tokens
              }
              if (typeof resObj.usage.completion_tokens === "number") {
                routerGeneratedTokens = resObj.usage.completion_tokens
              }
            }
          } catch {
            // ignore
          }
        }

        // Try to read log timings from newly appended bytes only
        let logStats: Record<string, unknown> = {}
        if (instPid) {
          let attempts = 0
          while (attempts < 4) {
            if (fs.existsSync(logFile)) {
              const content = readLogFromOffset(logFile, offsetAtStart, 4096)
              if (content) {
                logStats = parseLogTelemetry(content) as unknown as Record<string, unknown>
                if (logStats.generatedTokens !== undefined) {
                  break
                }
              }
            }
            await new Promise(resolve => setTimeout(resolve, 80))
            attempts++
          }
        }

        const reqObj = requestBody as { messages?: unknown; prompt?: unknown } | null
        const estPromptTokens = reqObj && (reqObj.messages || reqObj.prompt) ? Math.ceil(JSON.stringify(requestBody).length / 4) : 0

        const promptTokens = (logStats.promptTokens as number | undefined) ?? routerPromptTokens ?? estPromptTokens
        const generatedTokens = (logStats.generatedTokens as number | undefined) ?? routerGeneratedTokens ?? 0
        const promptThroughput = logStats.promptThroughput as number | undefined
        const generationThroughput = (logStats.generationThroughput as number | undefined) ?? (duration > 0 ? (generatedTokens / (duration / 1000)) : 0)
        const specAcceptRate = logStats.speculativeAcceptanceRate as number | undefined
        const compilationTimeMs = logStats.compilationTimeMs as number | undefined

        // Calculate context utilization
        const mergedConfig = mergedConfigFor(modelEntry)
        const isLlama = modelEntry.runtime === "llama.cpp"
        let speculativeEnabled = false
        let mtpEnabled = false
        let meanDraftLength = logStats.meanDraftLength as number | undefined

        if (isLlama) {
          const lcfg = mergedConfig as LlamaConfig
          const isMtpCapable = modelEntry.capabilities?.includes("mtp") || false
          const specMode = lcfg.speculativeMode || "auto"
          mtpEnabled = (specMode === "enabled") || (specMode === "auto" && isMtpCapable)
          speculativeEnabled = mtpEnabled || (lcfg.specType !== undefined && lcfg.specType !== "none")

          if (speculativeEnabled && meanDraftLength === undefined && specAcceptRate !== undefined) {
            const maxDraft = lcfg.specDraftNMax || 4
            meanDraftLength = Number(((specAcceptRate / 100) * maxDraft).toFixed(2))
          }
        }

        const mcfg = mergedConfig as { ctxSize?: number; contextWindow?: number }
        const contextSize = mcfg.ctxSize || mcfg.contextWindow || 2048
        const contextUtilization = contextSize > 0 ? (promptTokens + generatedTokens) / contextSize : 0
        
        // Sample memory usage asynchronously so active SSE streams are not stalled
        let peakMemoryBytes: number | undefined
        if (instPid) {
          const procStats = await sampleProcessStatsAsync([instPid])
          peakMemoryBytes = procStats?.get(instPid)?.rssBytes
        }

        const telemetryRecord: TelemetryRecord = {
          id: Math.random().toString(36).substring(2, 15) + Date.now().toString(36),
          modelId: modelEntry.id,
          slug: modelEntry.slug,
          runtime: modelEntry.runtime,
          quantization: modelEntry.quantization,
          presetName: (() => {
            const active = (modelEntry.formula ?? modelEntry.preset) as Record<string, unknown> | undefined
            if (!active) return undefined
            if (typeof active.name === "string") return active.name
            if (typeof active.recipe === "string") return active.recipe
            return "custom"
          })(),
          timestamp: Date.now(),
          promptTokens,
          generatedTokens,
          promptThroughput,
          generationThroughput,
          timeToFirstTokenMs,
          totalDurationMs: duration,
          effectiveThroughput: duration > 0 ? ((promptTokens + generatedTokens) / (duration / 1000)) : 0,
          contextSize,
          contextUtilization,
          peakMemoryBytes,
          runtimeSpecific: {
            llama: isLlama ? {
              speculativeAcceptanceRate: specAcceptRate,
              speculativeEnabled,
              mtpEnabled,
              meanDraftLength
            } : undefined,
            mlx: compilationTimeMs !== undefined ? { compilationTimeMs } : undefined
          }
        }

        saveTelemetryRecord(telemetryRecord)
      } catch (err) {
        routerLog(`[router] failed to record telemetry: ${String(err)}`)
      }
      }, 150)
      telemetryTimer.unref?.()
    }
  }
}

function summarizeRequestBody(body: Buffer): string {
  try {
    const parsed = body.length === 0 ? {} : JSON.parse(body.toString("utf8"))
    // Replace messages array with a summary to avoid logging huge prompts.
    // Keep everything else (temperature, max_tokens, top_p, stream, etc.)
    // so the user can see exactly what flags the client is sending.
    if (Array.isArray(parsed.messages)) {
      const roles = parsed.messages.map((m: { role?: string }) => m.role ?? "?")
      parsed.messages = `[${parsed.messages.length} messages: ${roles.join(", ")}]`
    }
    return JSON.stringify(parsed)
  } catch {
    return body.toString("utf8").slice(0, 500)
  }
}

function summarizeHeaders(req: http.IncomingMessage): string {
  const h: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (!v) continue
    // Skip noisy headers that don't help with debugging client behavior.
    if (k === "host" || k === "connection" || k === "accept-encoding") continue
    h[k] = Array.isArray(v) ? v.join(",") : v
  }
  return JSON.stringify(h)
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  verbose: boolean,
  boundHost: string = "127.0.0.1"
): Promise<void> {
  const startMs = Date.now()
  const url = new URL(req.url ?? "/", "http://127.0.0.1")

  if (verbose) {
    routerLog(`[req] ${req.method} ${req.url ?? ""}`)
  }

  const originHeader = req.headers.origin
  if (originHeader !== undefined) {
    const origin = Array.isArray(originHeader) ? originHeader[0] ?? "" : originHeader
    if (!isLoopbackOrigin(origin)) {
      sendJson(res, 403, { error: "forbidden origin" })
      return
    }
  }
  if (isLoopbackBindHost(boundHost) && req.headers.host !== undefined) {
    const hostHeader = Array.isArray(req.headers.host) ? req.headers.host[0] ?? "" : req.headers.host
    if (!isLoopbackHostHeader(hostHeader)) {
      sendJson(res, 403, { error: "forbidden host" })
      return
    }
  }

  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "text/plain", "x-athanor-router": "1" }); res.end("ok")
    if (verbose) routerLog(`[res] ${req.method} ${req.url ?? ""} 200 ${Date.now() - startMs}ms`)
    return
  }
  if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
    sendJson(res, 200, synthesizeModelList())
    if (verbose) routerLog(`[res] ${req.method} ${req.url ?? ""} 200 ${Date.now() - startMs}ms`)
    return
  }
  if (req.method === "POST" && url.pathname.startsWith("/v1/")) {
    let body: Buffer
    try {
      body = await readBody(req)
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: err.message })
        return
      }
      throw err
    }
    if (verbose) {
      routerLog(`[req] ${req.method} ${req.url ?? ""} headers=${summarizeHeaders(req)}`)
      routerLog(`[req] ${req.method} ${req.url ?? ""} body=${summarizeRequestBody(body)}`)
    }
    await proxy(req, res, body, verbose, startMs)
    return
  }
  sendJson(res, 404, { error: `not found: ${req.method} ${url.pathname}` })
  if (verbose) routerLog(`[res] ${req.method} ${req.url ?? ""} 404 ${Date.now() - startMs}ms`)
}

export interface StartRouterOptions {
  // Override config.router.host / config.router.port at runtime. Used
  // by the `athanor router` subcommand so users can one-shot a daemon
  // without editing config.json.
  host?: string
  port?: number
  // Bypass the config.router.enabled gate. Lets `athanor router` run
  // the server even when the long-lived TUI has it disabled.
  force?: boolean
  // Suppress the "listening on ..." log. The headless command prints
  // its own banner; the TUI-embedded start path opts into silence.
  silent?: boolean
  // Override config.router.verbose for per-invocation control.
  verbose?: boolean
}

export function startRouter(opts: StartRouterOptions = {}): Server | null {
  const cfg = loadConfig()
  if (!opts.force && !cfg.router.enabled) return null
  if (current) return current
  const host = opts.host ?? cfg.router.host
  const port = opts.port ?? cfg.router.port
  const verbose = opts.verbose ?? cfg.router.verbose
  const server = http.createServer((req, res) => {
    handle(req, res, verbose, host).catch(err => {
      if (!res.headersSent) {
        try { sendJson(res, 500, { error: String(err) }) } catch { /* already sent */ }
      }
    })
  })
  server.on("error", err => {
    routerLog(`[router] server error: ${String(err)}`)
    console.error(`athanor router error: ${err.message}`)
    if (current === server) current = null
  })
  server.listen(port, host, () => {
    if (!opts.silent) console.log(`athanor router listening on http://${host}:${port}`)
  })
  current = server
  return server
}

export function stopRouter(graceMs = 500): Promise<void> {
  return new Promise(resolve => {
    const server = current
    if (!server) return resolve()
    current = null
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(forceTimer)
      resolve()
    }
    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.()
      finish()
    }, graceMs)
    forceTimer.unref?.()
    server.close(() => finish())
    server.closeIdleConnections?.()
  })
}
