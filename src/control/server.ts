import * as http from "http"
import type { Server } from "http"
import { loadConfig } from "../config/index.js"
import { getModel, listModels } from "../registry/index.js"
import { supervisor } from "../supervisor/index.js"
import { startModel, stopModel } from "../app/models.js"

const MAX_CONTROL_BODY_BYTES = 64 * 1024

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PayloadTooLargeError"
  }
}

class InvalidJsonError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidJsonError"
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

function hasJsonContentType(req: http.IncomingMessage): boolean {
  const raw = req.headers["content-type"]
  const header = Array.isArray(raw) ? raw[0] ?? "" : raw ?? ""
  const mediaType = header.split(";")[0]?.trim().toLowerCase()
  return mediaType === "application/json"
}

async function readJson(req: http.IncomingMessage, maxBytes = MAX_CONTROL_BODY_BYTES): Promise<Record<string, unknown>> {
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
  if (total === 0) {
    throw new InvalidJsonError("request body must be a JSON object")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks, total).toString("utf8"))
  } catch {
    throw new InvalidJsonError("invalid JSON body")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidJsonError("request body must be a JSON object")
  }
  return parsed as Record<string, unknown>
}

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(code, { "Content-Type": "application/json" })
  res.end(JSON.stringify(body))
}

export async function handleControlRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  boundHost: string = "127.0.0.1"
): Promise<void> {
  const originHeader = req.headers.origin
  if (originHeader !== undefined) {
    const origin = Array.isArray(originHeader) ? originHeader[0] ?? "" : originHeader
    if (!isLoopbackOrigin(origin)) {
      return sendJson(res, 403, { error: "forbidden origin" })
    }
  }
  if (isLoopbackBindHost(boundHost) && req.headers.host !== undefined) {
    const hostHeader = Array.isArray(req.headers.host) ? req.headers.host[0] ?? "" : req.headers.host
    if (!isLoopbackHostHeader(hostHeader)) {
      return sendJson(res, 403, { error: "forbidden host" })
    }
  }

  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  if (req.method === "GET" && url.pathname === "/status") {
    sendJson(res, 200, {
      instances: supervisor.list(),
      models: listModels().map(m => ({
        id: m.id, slug: m.slug, port: m.port, runtime: m.runtime, publish: m.publish
      }))
    })
    return
  }
  if (req.method === "POST" && (url.pathname === "/activate" || url.pathname === "/deactivate")) {
    if (!hasJsonContentType(req)) {
      return sendJson(res, 415, { error: "Content-Type must be application/json" })
    }
    let body: Record<string, unknown>
    try {
      body = await readJson(req)
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return sendJson(res, 413, { error: err.message })
      }
      if (err instanceof InvalidJsonError) {
        return sendJson(res, 400, { error: err.message })
      }
      throw err
    }
    const id = body.id
    if (typeof id !== "string" || id.trim().length === 0) {
      return sendJson(res, 400, { error: "id must be a non-empty string" })
    }
    const entry = getModel(id)
    if (!entry) return sendJson(res, 404, { error: `unknown model ${id}` })
    if (url.pathname === "/activate") {
      const { instance } = await startModel(id, { confirm: true })
      sendJson(res, 200, { instance })
      return
    }
    await stopModel(entry.id)
    sendJson(res, 200, { ok: true })
    return
  }
  sendJson(res, 404, { error: "not found" })
}

let current: Server | null = null

export interface StartControlApiOptions {
  silent?: boolean
}

export function startControlApi(opts: StartControlApiOptions = {}): Server | null {
  const cfg = loadConfig()
  if (!cfg.controlApi.enabled) return null
  if (current) return current

  const host = cfg.controlApi.host
  const port = cfg.controlApi.port
  const server = http.createServer((req, res) => {
    handleControlRequest(req, res, host).catch(err => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: String(err) })
      }
    })
  })
  server.on("error", err => {
    console.error(`athanor control API error: ${err.message}`)
    if (current === server) current = null
  })
  server.listen(port, host, () => {
    if (!opts.silent) {
      console.log(
        `athanor control API listening on http://${host}:${port}`
      )
    }
  })
  current = server
  return server
}

export function stopControlApi(graceMs = 500): Promise<void> {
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
