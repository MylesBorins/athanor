import { EventEmitter } from "events"
import * as http from "http"
import { Readable } from "stream"
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import type { ActiveInstance, ModelEntry } from "../types/index.js"

interface MockResponse {
  statusCode: number
  headers: Record<string, string>
  body: string
  headersSent: boolean
  writableEnded: boolean
  writeHead: (code: number, headers?: Record<string, string>) => void
  end: (chunk?: string) => void
  json: () => unknown
}

function makeReq(opts: {
  method: string
  url: string
  headers?: Record<string, string>
  body?: string | Buffer
}): http.IncomingMessage {
  const chunks: Buffer[] = []
  if (opts.body !== undefined) {
    chunks.push(Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf8"))
  }
  const stream = Readable.from(chunks) as unknown as http.IncomingMessage
  stream.method = opts.method
  stream.url = opts.url
  stream.headers = {}
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    stream.headers[k.toLowerCase()] = v
  }
  return stream
}

function makeRes(): MockResponse {
  const res: MockResponse = {
    statusCode: 0,
    headers: {},
    body: "",
    headersSent: false,
    writableEnded: false,
    writeHead(code: number, headers?: Record<string, string>) {
      res.statusCode = code
      res.headers = headers ?? {}
      res.headersSent = true
    },
    end(chunk?: string) {
      if (chunk !== undefined) res.body += chunk
      res.headersSent = true
      res.writableEnded = true
    },
    json() {
      return JSON.parse(res.body)
    }
  }
  return res
}

function sampleModel(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    id: "mlx-community/A",
    slug: "model-a",
    path: "/cache/a",
    runtime: "mlx",
    source: { type: "hf", repo: "mlx-community/A" },
    port: 40880,
    publish: true,
    addedAt: 0,
    ...overrides
  }
}

function sampleInstance(overrides: Partial<ActiveInstance> = {}): ActiveInstance {
  return {
    id: "mlx-community/A",
    slug: "model-a",
    runtime: "mlx",
    port: 40880,
    pid: 4321,
    startedAt: 1000,
    status: "running",
    logFile: "/tmp/model-a.log",
    ...overrides
  }
}

describe("control API server", () => {
  const getModelMock = vi.fn()
  const listModelsMock = vi.fn()
  const supervisorListMock = vi.fn()
  const startModelMock = vi.fn()
  const stopModelMock = vi.fn()

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    getModelMock.mockReturnValue(sampleModel())
    listModelsMock.mockReturnValue([sampleModel()])
    supervisorListMock.mockReturnValue([sampleInstance()])
    startModelMock.mockResolvedValue({ entry: sampleModel(), instance: sampleInstance() })
    stopModelMock.mockResolvedValue({ stoppedAll: false, entry: sampleModel(), stopped: true })

    vi.doMock("../registry/index.js", () => ({
      getModel: getModelMock,
      listModels: listModelsMock
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        list: supervisorListMock
      }
    }))
    vi.doMock("../app/models.js", () => ({
      startModel: startModelMock,
      stopModel: stopModelMock
    }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.doUnmock("../registry/index.js")
    vi.doUnmock("../supervisor/index.js")
    vi.doUnmock("../app/models.js")
    vi.doUnmock("../config/index.js")
    vi.doUnmock("http")
  })

  it("GET /status returns active instances and registered models", async () => {
    const { handleControlRequest } = await import("./server.js")
    const req = makeReq({ method: "GET", url: "/status", headers: { host: "127.0.0.1:40878" } })
    const res = makeRes()

    await handleControlRequest(req, res as unknown as http.ServerResponse)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      instances: [sampleInstance()],
      models: [{
        id: "mlx-community/A",
        slug: "model-a",
        port: 40880,
        runtime: "mlx",
        publish: true
      }]
    })
  })

  it("POST /activate starts the requested model with confirm: true", async () => {
    const { handleControlRequest } = await import("./server.js")
    const req = makeReq({
      method: "POST",
      url: "/activate",
      headers: { "content-type": "application/json; charset=utf-8", host: "localhost:40878" },
      body: JSON.stringify({ id: "model-a" })
    })
    const res = makeRes()

    await handleControlRequest(req, res as unknown as http.ServerResponse)
    expect(res.statusCode).toBe(200)
    expect(startModelMock).toHaveBeenCalledWith("model-a", { confirm: true })
    expect(res.json()).toEqual({ instance: sampleInstance() })
  })

  it("POST /deactivate stops the requested model", async () => {
    const { handleControlRequest } = await import("./server.js")
    const req = makeReq({
      method: "POST",
      url: "/deactivate",
      headers: { "content-type": "application/json", host: "[::1]:40878" },
      body: JSON.stringify({ id: "model-a" })
    })
    const res = makeRes()

    await handleControlRequest(req, res as unknown as http.ServerResponse)
    expect(res.statusCode).toBe(200)
    expect(stopModelMock).toHaveBeenCalledWith("mlx-community/A")
    expect(res.json()).toEqual({ ok: true })
  })

  it("returns 404 for unknown model on /activate and /deactivate and unknown routes", async () => {
    getModelMock.mockReturnValue(undefined)
    const { handleControlRequest } = await import("./server.js")

    const reqActivate = makeReq({
      method: "POST",
      url: "/activate",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "missing" })
    })
    const resActivate = makeRes()
    await handleControlRequest(reqActivate, resActivate as unknown as http.ServerResponse)
    expect(resActivate.statusCode).toBe(404)

    const reqUnknown = makeReq({ method: "GET", url: "/nope" })
    const resUnknown = makeRes()
    await handleControlRequest(reqUnknown, resUnknown as unknown as http.ServerResponse)
    expect(resUnknown.statusCode).toBe(404)
  })

  it("rejects POST without application/json Content-Type with 415", async () => {
    const { handleControlRequest } = await import("./server.js")

    for (const ct of ["text/plain", "application/x-www-form-urlencoded", undefined]) {
      const headers: Record<string, string> = ct ? { "content-type": ct } : {}
      const req = makeReq({
        method: "POST",
        url: "/activate",
        headers,
        body: JSON.stringify({ id: "model-a" })
      })
      const res = makeRes()
      await handleControlRequest(req, res as unknown as http.ServerResponse)
      expect(res.statusCode).toBe(415)
    }
    expect(startModelMock).not.toHaveBeenCalled()
  })

  it("rejects malformed JSON, empty body, and non-object JSON with 400", async () => {
    const { handleControlRequest } = await import("./server.js")

    for (const body of ["{not json", "", "[]", "\"str\""]) {
      const req = makeReq({
        method: "POST",
        url: "/activate",
        headers: { "content-type": "application/json" },
        body
      })
      const res = makeRes()
      await handleControlRequest(req, res as unknown as http.ServerResponse)
      expect(res.statusCode).toBe(400)
    }
  })

  it("rejects missing, empty, or non-string id with 400", async () => {
    const { handleControlRequest } = await import("./server.js")

    for (const payload of [{}, { id: 123 }, { id: null }, { id: ["a"] }, { id: "   " }]) {
      const req = makeReq({
        method: "POST",
        url: "/deactivate",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      })
      const res = makeRes()
      await handleControlRequest(req, res as unknown as http.ServerResponse)
      expect(res.statusCode).toBe(400)
    }
    expect(stopModelMock).not.toHaveBeenCalled()
  })

  it("rejects non-loopback Origin with 403 and accepts loopback Origins", async () => {
    const { handleControlRequest } = await import("./server.js")

    for (const origin of ["https://evil.example", "http://192.168.1.5:3000", "null", "file:///"]) {
      const req = makeReq({ method: "GET", url: "/status", headers: { origin } })
      const res = makeRes()
      await handleControlRequest(req, res as unknown as http.ServerResponse)
      expect(res.statusCode).toBe(403)
    }

    for (const origin of ["http://127.0.0.1:3000", "http://localhost:5173", "https://[::1]:8443"]) {
      const req = makeReq({ method: "GET", url: "/status", headers: { origin } })
      const res = makeRes()
      await handleControlRequest(req, res as unknown as http.ServerResponse)
      expect(res.statusCode).toBe(200)
    }
  })

  it("rejects non-loopback Host header when bound to loopback (DNS rebinding protection)", async () => {
    const { handleControlRequest } = await import("./server.js")

    for (const host of ["evil.example:40878", "127.0.0.1.evil.com", "localhost@evil.com"]) {
      const req = makeReq({ method: "GET", url: "/status", headers: { host } })
      const res = makeRes()
      await handleControlRequest(req, res as unknown as http.ServerResponse, "127.0.0.1")
      expect(res.statusCode).toBe(403)
    }

    // Non-loopback bind host allows non-loopback Host header
    const reqLan = makeReq({ method: "GET", url: "/status", headers: { host: "my-mac.local:40878" } })
    const resLan = makeRes()
    await handleControlRequest(reqLan, resLan as unknown as http.ServerResponse, "0.0.0.0")
    expect(resLan.statusCode).toBe(200)
  })

  it("rejects bodies larger than 64 KiB with 413", async () => {
    const { handleControlRequest } = await import("./server.js")
    const huge = JSON.stringify({ id: "x".repeat(65 * 1024) })

    // Streamed overflow without content-length
    const reqStream = makeReq({
      method: "POST",
      url: "/activate",
      headers: { "content-type": "application/json" },
      body: huge
    })
    const resStream = makeRes()
    await handleControlRequest(reqStream, resStream as unknown as http.ServerResponse)
    expect(resStream.statusCode).toBe(413)

    // Content-Length overflow
    const reqCl = makeReq({
      method: "POST",
      url: "/activate",
      headers: { "content-type": "application/json", "content-length": String(70 * 1024) },
      body: "{}"
    })
    const resCl = makeRes()
    await handleControlRequest(reqCl, resCl as unknown as http.ServerResponse)
    expect(resCl.statusCode).toBe(413)
  })

  it("handles EADDRINUSE on startControlApi without crashing and clears current", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const createdServers: Array<EventEmitter & {
      listen: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      closeIdleConnections: ReturnType<typeof vi.fn>
      closeAllConnections: ReturnType<typeof vi.fn>
    }> = []

    vi.doMock("http", async () => {
      const actual = await vi.importActual<typeof import("http")>("http")
      return {
        ...actual,
        createServer: vi.fn(() => {
          const fake = Object.assign(new EventEmitter(), {
            listen: vi.fn(),
            close: vi.fn((cb?: () => void) => cb?.()),
            closeIdleConnections: vi.fn(),
            closeAllConnections: vi.fn()
          })
          createdServers.push(fake)
          return fake
        })
      }
    })
    vi.doMock("../config/index.js", async () => {
      const actual = await vi.importActual<typeof import("../config/index.js")>("../config/index.js")
      return {
        ...actual,
        loadConfig: () => ({
          ...actual.DEFAULT_CONFIG,
          controlApi: { enabled: true, host: "127.0.0.1", port: 40878 }
        })
      }
    })

    const { startControlApi, stopControlApi } = await import("./server.js")
    const s1 = startControlApi({ silent: true })
    expect(s1).not.toBeNull()
    expect(createdServers).toHaveLength(1)

    // Emit EADDRINUSE — must not throw and must clear `current`
    const err = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" })
    expect(() => createdServers[0]!.emit("error", err)).not.toThrow()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("EADDRINUSE"))

    // Because current was cleared, a subsequent startControlApi creates a fresh server
    const s2 = startControlApi({ silent: true })
    expect(s2).not.toBeNull()
    expect(s2).not.toBe(s1)
    expect(createdServers).toHaveLength(2)

    await stopControlApi(10)
    expect(createdServers[1]!.closeIdleConnections).toHaveBeenCalled()
  })

  it("stopControlApi force-closes hanging connections after grace timeout", async () => {
    const createdServers: Array<EventEmitter & {
      listen: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      closeIdleConnections: ReturnType<typeof vi.fn>
      closeAllConnections: ReturnType<typeof vi.fn>
    }> = []

    vi.doMock("http", async () => {
      const actual = await vi.importActual<typeof import("http")>("http")
      return {
        ...actual,
        createServer: vi.fn(() => {
          const fake = Object.assign(new EventEmitter(), {
            listen: vi.fn(),
            // Never invokes close callback on its own (simulating active keep-alive)
            close: vi.fn(),
            closeIdleConnections: vi.fn(),
            closeAllConnections: vi.fn()
          })
          createdServers.push(fake)
          return fake
        })
      }
    })
    vi.doMock("../config/index.js", async () => {
      const actual = await vi.importActual<typeof import("../config/index.js")>("../config/index.js")
      return {
        ...actual,
        loadConfig: () => ({
          ...actual.DEFAULT_CONFIG,
          controlApi: { enabled: true, host: "127.0.0.1", port: 40878 }
        })
      }
    })

    const { startControlApi, stopControlApi } = await import("./server.js")
    startControlApi({ silent: true })
    await stopControlApi(20)
    expect(createdServers[0]!.closeIdleConnections).toHaveBeenCalled()
    expect(createdServers[0]!.closeAllConnections).toHaveBeenCalled()
  })
})
