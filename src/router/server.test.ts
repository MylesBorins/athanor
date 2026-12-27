import * as http from "http"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import type { AddressInfo } from "net"
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

async function startUpstream(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "mlx-community/A" }] }))
      return
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  }
}

describe("startRouter", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
    vi.doUnmock("../config/index.js")
    vi.doUnmock("../registry/index.js")
    vi.doUnmock("../supervisor/index.js")
    vi.doUnmock("../supervisor/telemetry.js")
  })

  it("is a no-op when router.enabled is false", async () => {
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: false, host: "127.0.0.1", port: 0 }
        })
      }
    })
    const { startRouter } = await import("./server.js")
    expect(startRouter()).toBeNull()
  })

  it("starts a server when enabled and stops cleanly", async () => {
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter()
    expect(server).not.toBeNull()
    await new Promise<void>(resolve => server!.once("listening", () => resolve()))
    await stopRouter()
    await stopRouter()
  })

  it("reconciles a live target before rejecting the request", async () => {
    const upstream = await startUpstream()
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/A",
        slug: "a",
        path: "/cache/a",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/A" },
        port: upstream.port,
        publish: true,
        addedAt: 0
      }]
    }))
    const start = vi.fn(async () => {
      throw new Error("should not start when a live target is already serving")
    })
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => undefined,
        list: () => [],
        start,
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter()
    await new Promise<void>(resolve => server!.once("listening", () => resolve()))
    const address = server!.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/A", messages: [{ role: "user", content: "hi" }] })
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(start).not.toHaveBeenCalled()
    await stopRouter()
    await upstream.close()
  })

  it("counts tokens from an SSE stream during a proxy request", async () => {
    const upstream = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
      const server = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ data: [{ id: "mlx-community/A" }] }))
          return
        }
        if (req.url === "/v1/chat/completions") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            "connection": "keep-alive"
          })
          res.write("data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n")
          res.write("data: {\"choices\":[{\"delta\":{\"content\":\" world\"}}]}\n\n")
          res.write("data: [DONE]\n\n")
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      })
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port
        resolve({
          port,
          close: () => new Promise<void>((resClose, rej) => server.close(err => err ? rej(err) : resClose()))
        })
      })
    })

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/A",
        slug: "a",
        path: "/cache/a",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/A" },
        port: upstream.port,
        publish: true,
        addedAt: 0
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({ port: upstream.port }),
        list: () => [],
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { getLiveRouterStats } = await import("../supervisor/metrics.js")
    const { startRouter, stopRouter } = await import("./server.js")
    const { clearTelemetryHistory, loadTelemetryHistory } = await import("../supervisor/telemetry.js")
    clearTelemetryHistory()

    const server = startRouter()
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/A", messages: [{ role: "user", content: "hi" }], stream: true })
    })

    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain("hello")
    expect(text).toContain("world")

    const stats = getLiveRouterStats("mlx-community/A")
    expect(stats).not.toBeNull()
    expect(stats!.tokens).toBe(2)

    // Wait for the asynchronous telemetry record to be saved
    await new Promise(r => setTimeout(r, 200))
    const history = loadTelemetryHistory()
    const rec = history.find(r => r.modelId === "mlx-community/A" && r.generatedTokens === 2)!
    expect(rec).toBeDefined()
    expect(rec.modelId).toBe("mlx-community/A")
    expect(rec.generatedTokens).toBe(2)

    await stopRouter()
    await upstream.close()
  })

  it("handles reasoning_effort in proxy: validates, injects default, and strips for unsupported", async () => {
    let lastUpstreamBody: any = null
    const upstream = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
      const server = http.createServer((req, res) => {
        let body = ""
        req.on("data", chunk => { body += chunk })
        req.on("end", () => {
          try { lastUpstreamBody = JSON.parse(body) } catch {}
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
        })
      })
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port
        resolve({
          port,
          close: () => new Promise<void>((resClose, rej) => server.close(err => err ? rej(err) : resClose()))
        })
      })
    })

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [
        {
          id: "unsloth/Qwen3.8-27B-GGUF:Qwen3.8-27B-Q4_K_M.gguf",
          slug: "qwen3.8",
          path: "/models/qwen3.8.gguf",
          runtime: "llama.cpp",
          source: { type: "hf", repo: "unsloth/Qwen3.8-27B-GGUF" },
          port: upstream.port,
          publish: true,
          addedAt: 0,
          capabilities: ["reasoning_effort"],
          reasoningEffort: {
            enum: ["xhigh", "medium", "low"],
            templateDefault: "xhigh",
            athanorDefault: "medium"
          },
          formula: {
            runtime: "llama.cpp",
            llama: { reasoningEffort: "medium" }
          }
        },
        {
          id: "plain-llama",
          slug: "plain-llama",
          path: "/models/plain.gguf",
          runtime: "llama.cpp",
          source: { type: "local" },
          port: upstream.port,
          publish: true,
          addedAt: 0
        }
      ]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({ port: upstream.port }),
        list: () => [],
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter()
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    // 1. Unknown/garbage reasoning_effort on Qwen3.8 should return 400 Bad Request
    const resInvalid = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen3.8",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "turbo"
      })
    })
    expect(resInvalid.status).toBe(400)
    const errBody = await resInvalid.json() as { error: string }
    expect(errBody.error).toMatch(/invalid reasoning_effort "turbo"/)

    // 1b. Known standard reasoning_effort ("high") not in Qwen3.8 enum ["xhigh", "medium", "low"]
    //     maps cleanly to the nearest supported level ("medium" on tie, preferring lower rank)
    lastUpstreamBody = null
    const resMapped = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen3.8",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "high"
      })
    })
    expect(resMapped.status).toBe(200)
    expect(lastUpstreamBody?.reasoning_effort).toBe("medium")

    // 2. Omitted reasoning_effort on Qwen3.8 should have formula default injected
    lastUpstreamBody = null
    const resOmitted = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen3.8",
        messages: [{ role: "user", content: "hi" }]
      })
    })
    expect(resOmitted.status).toBe(200)
    expect(lastUpstreamBody?.reasoning_effort).toBe("medium")

    // 3. Valid reasoning_effort on Qwen3.8 should be forwarded
    lastUpstreamBody = null
    const resValid = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen3.8",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "low"
      })
    })
    expect(resValid.status).toBe(200)
    expect(lastUpstreamBody?.reasoning_effort).toBe("low")

    // 4. Unsupported model: client reasoning_effort is stripped
    lastUpstreamBody = null
    const resStrip = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "plain-llama",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "medium"
      })
    })
    expect(resStrip.status).toBe(200)
    expect(lastUpstreamBody?.reasoning_effort).toBeUndefined()

    await stopRouter()
    await upstream.close()
  })

  it("maps standard reasoning_effort levels to nearest supported model enum value", async () => {
    const { resolveReasoningEffort } = await import("./server.js")
    const qwen4 = ["xhigh", "high", "low", "off"]
    expect(resolveReasoningEffort("off", qwen4)).toBe("off")
    expect(resolveReasoningEffort("none", qwen4)).toBe("off")
    expect(resolveReasoningEffort("minimal", qwen4)).toBe("low")
    expect(resolveReasoningEffort("low", qwen4)).toBe("low")
    expect(resolveReasoningEffort("medium", qwen4)).toBe("low")
    expect(resolveReasoningEffort("high", qwen4)).toBe("high")
    expect(resolveReasoningEffort("xhigh", qwen4)).toBe("xhigh")
    expect(resolveReasoningEffort("max", qwen4)).toBe("xhigh")
    expect(resolveReasoningEffort("invalid-level", qwen4)).toBeUndefined()
  })

  it("handles /health and unknown 404 routes correctly", async () => {
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter({ silent: true })
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    // GET /health
    const resHealth = await fetch(`http://127.0.0.1:${address.port}/health`)
    expect(resHealth.status).toBe(200)
    expect(resHealth.headers.get("x-athanor-router")).toBe("1")
    expect(await resHealth.text()).toBe("ok")

    // GET /unknown -> 404
    const resNotFound = await fetch(`http://127.0.0.1:${address.port}/unknown`)
    expect(resNotFound.status).toBe(404)

    // POST /v1/chat/completions with empty body -> 400
    const resEmpty = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: ""
    })
    expect(resEmpty.status).toBe(400)

    // POST /v1/chat/completions with missing model -> 400
    const resNoModel = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] })
    })
    expect(resNoModel.status).toBe(400)

    // POST /v1/chat/completions with unknown model -> 404
    const resUnknownModel = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "non-existent-model" })
    })
    expect(resUnknownModel.status).toBe(404)

    await stopRouter()
  })

  it("handles upstream failure retry returning 503 when target resolution fails", async () => {
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0, verbose: true }
        })
      }
    })

    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/FailModel",
        slug: "fail-model",
        path: "/cache/fail",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/FailModel" },
        port: 18999,
        publish: true,
        addedAt: 0
      }]
    }))

    let started = false
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => {
          if (!started) return { port: 18999 }
          return undefined
        },
        list: () => [],
        start: vi.fn(async () => {
          started = true
          throw new Error("retry start failed")
        }),
        stop: vi.fn(async () => {
          started = true
        }),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter({ silent: true, verbose: true })
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mlx-community/FailModel",
        messages: [{ role: "user", content: "hello" }],
        temperature: 0.7
      })
    })

    // Expect 502 or 503 error returned to client
    expect([502, 503]).toContain(res.status)

    await stopRouter()
  })

  it("handles router lifecycle options, disabled config, and verbose logging", async () => {
    vi.resetModules()
    vi.doMock("../config/index.js", async () => {
      const actual: any = await vi.importActual("../config/index.js")
      return {
        ...actual,
        loadConfig: () => ({
          ...actual.loadConfig(),
          router: {
            enabled: false,
            host: "127.0.0.1",
            port: 0,
            verbose: false,
            drainTimeoutMs: 100
          }
        })
      }
    })

    const { startRouter, stopRouter } = await import("./server.js")

    // When disabled and not forced, returns null
    const sNull = startRouter({ force: false })
    expect(sNull).toBeNull()

    // Stop when not running resolves cleanly
    await expect(stopRouter()).resolves.toBeUndefined()

    // Start with force: true and verbose: true, silent: false
    const s1 = startRouter({ force: true, port: 0, verbose: true, silent: false })
    expect(s1).not.toBeNull()
    await new Promise<void>(resListen => s1!.once("listening", resListen))
    const address = s1!.address() as AddressInfo

    // Calling startRouter again returns same server instance
    const s2 = startRouter({ force: true })
    expect(s2).toBe(s1)

    // GET /health with verbose: true
    const resHealth = await fetch(`http://127.0.0.1:${address.port}/health`)
    expect(resHealth.status).toBe(200)

    // GET /models alias with verbose: true
    const resModels = await fetch(`http://127.0.0.1:${address.port}/models`)
    expect(resModels.status).toBe(200)

    // POST /v1/invalid with non-JSON body to trigger summarizeRequestBody catch branch
    const resBadBody = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "text/plain", "x-custom-test": "header-val" },
      body: "this is not json at all"
    })
    expect(resBadBody.status).toBe(400)

    // GET /not-found with verbose: true
    const res404 = await fetch(`http://127.0.0.1:${address.port}/unhandled/path`)
    expect(res404.status).toBe(404)

    await stopRouter()
  })

  it("records rich telemetry for non-streaming completions including logs, process stats, and llama speculative metrics", async () => {
    const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-router-test-"))
    const logFile = path.join(tmpLogDir, "test-llama.log")
    fs.writeFileSync(logFile, "", "utf8")

    const upstream = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
      const server = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ data: [{ id: "test-org/llama-model" }] }))
          return
        }
        if (req.url === "/v1/chat/completions") {
          fs.appendFileSync(
            logFile,
            [
              "prompt eval time = 100.0 ms / 40 tokens (400.0 tokens per second)",
              "eval time = 400.0 ms / 20 tokens (50.0 tokens per second)",
              "spec acceptance = 80.0%"
            ].join("\n") + "\n",
            "utf8"
          )
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({
            id: "cmpl-123",
            object: "chat.completion",
            choices: [{ message: { role: "assistant", content: "Hello there!" } }],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 20,
              total_tokens: 60
            }
          }))
          return
        }
        res.writeHead(404)
        res.end()
      })
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port
        resolve({
          port,
          close: () => new Promise<void>((resClose, rej) => server.close(err => err ? rej(err) : resClose()))
        })
      })
    })

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0, verbose: true }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "test-org/llama-model",
        slug: "test-llama",
        path: "/cache/test-llama",
        runtime: "llama.cpp",
        source: { type: "hf", repo: "test-org/llama-model" },
        port: upstream.port,
        publish: true,
        addedAt: 0,
        capabilities: ["mtp"],
        formula: {
          runtime: "llama.cpp",
          name: "spec-fast",
          llama: {
            speculativeMode: "enabled",
            specDraftNMax: 5,
            ctxSize: 4096
          }
        }
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({
          id: "test-org/llama-model",
          port: upstream.port,
          pid: process.pid,
          logFile
        }),
        list: () => [],
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const { clearTelemetryHistory, loadTelemetryHistory } = await import("../supervisor/telemetry.js")
    clearTelemetryHistory()

    const server = startRouter({ verbose: true })
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "test-org/llama-model",
        messages: [{ role: "user", content: "hi" }],
        stream: false
      })
    })

    expect(res.status).toBe(200)
    const data = await res.json() as any
    expect(data.id).toBe("cmpl-123")

    // Wait for async telemetry record to be saved
    await new Promise(r => setTimeout(r, 250))
    const history = loadTelemetryHistory()
    const rec = history.find(r => r.modelId === "test-org/llama-model")!
    expect(rec).toBeDefined()
    expect(rec.modelId).toBe("test-org/llama-model")
    expect(rec.promptTokens).toBe(40)
    expect(rec.generatedTokens).toBe(20)
    expect(rec.promptThroughput).toBe(400)
    expect(rec.generationThroughput).toBe(50)
    expect(rec.contextSize).toBe(4096)
    expect(rec.contextUtilization).toBeCloseTo(60 / 4096)
    expect(rec.presetName).toBe("spec-fast")
    expect(rec.runtimeSpecific?.llama?.speculativeEnabled).toBe(true)
    expect(rec.runtimeSpecific?.llama?.mtpEnabled).toBe(true)
    expect(rec.runtimeSpecific?.llama?.speculativeAcceptanceRate).toBe(80)
    expect(rec.runtimeSpecific?.llama?.meanDraftLength).toBe(4)
    expect(typeof rec.peakMemoryBytes).toBe("number")

    await stopRouter()
    await upstream.close()
    fs.rmSync(tmpLogDir, { recursive: true, force: true })
  })

  it("records MLX compilation time in telemetry from supervisor log", async () => {
    const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-router-mlx-"))
    const logFile = path.join(tmpLogDir, "mlx-model.log")
    fs.writeFileSync(logFile, "", "utf8")

    const upstream = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
      const server = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ data: [{ id: "mlx-community/ModelB" }] }))
          return
        }
        if (req.url === "/v1/chat/completions") {
          fs.appendFileSync(
            logFile,
            "compiler compile time = 85.5 ms\nGeneration: 12 tokens 24.0 tokens-per-sec\n",
            "utf8"
          )
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({
            choices: [{ message: { role: "assistant", content: "MLX response" } }],
            usage: { prompt_tokens: 10, completion_tokens: 12 }
          }))
          return
        }
        res.writeHead(404)
        res.end()
      })
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port
        resolve({
          port,
          close: () => new Promise<void>((resClose, rej) => server.close(err => err ? rej(err) : resClose()))
        })
      })
    })

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/ModelB",
        slug: "model-b",
        path: "/cache/model-b",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/ModelB" },
        port: upstream.port,
        publish: true,
        addedAt: 0,
        preset: { recipe: "balanced-recipe" }
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({
          id: "mlx-community/ModelB",
          port: upstream.port,
          pid: process.pid,
          logFile
        }),
        list: () => [],
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const { clearTelemetryHistory, loadTelemetryHistory } = await import("../supervisor/telemetry.js")
    clearTelemetryHistory()

    const server = startRouter()
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mlx-community/ModelB",
        messages: [{ role: "user", content: "hi" }]
      })
    })

    expect(res.status).toBe(200)
    await new Promise(r => setTimeout(r, 250))
    const history = loadTelemetryHistory()
    const rec = history.find(r => r.modelId === "mlx-community/ModelB")
    expect(rec).toBeDefined()
    expect(rec!.runtimeSpecific?.mlx?.compilationTimeMs).toBe(85.5)
    expect(rec!.presetName).toBe("balanced-recipe")

    await stopRouter()
    await upstream.close()
    fs.rmSync(tmpLogDir, { recursive: true, force: true })
  })

  it("handles upstream empty body and error status codes", async () => {
    let returnStatus = 204
    const upstream = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
      const server = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ data: [{ id: "mlx-community/StatusModel" }] }))
          return
        }
        if (req.url === "/v1/chat/completions") {
          if (returnStatus === 204) {
            res.writeHead(204)
            res.end()
            return
          }
          res.writeHead(returnStatus, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: { message: "upstream error" } }))
          return
        }
        res.writeHead(404)
        res.end()
      })
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port
        resolve({
          port,
          close: () => new Promise<void>((resClose, rej) => server.close(err => err ? rej(err) : resClose()))
        })
      })
    })

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/StatusModel",
        slug: "status-model",
        path: "/cache/status-model",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/StatusModel" },
        port: upstream.port,
        publish: true,
        addedAt: 0
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({ port: upstream.port }),
        list: () => [],
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter()
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    // Test 204 No Content
    returnStatus = 204
    const res204 = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/StatusModel", messages: [{ role: "user", content: "hi" }] })
    })
    expect(res204.status).toBe(204)

    // Test 500 Internal Error from upstream
    returnStatus = 500
    const res500 = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/StatusModel", messages: [{ role: "user", content: "hi" }] })
    })
    expect(res500.status).toBe(500)
    const errBody = await res500.json() as any
    expect(errBody.error.message).toBe("upstream error")

    await stopRouter()
    await upstream.close()
  })

  it("handles failure to start target or empty target in ensureRequestTarget", async () => {
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/FailStart",
        slug: "fail-start",
        path: "/cache/fail",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/FailStart" },
        port: 19999,
        publish: true,
        addedAt: 0
      }]
    }))

    let throwInStart = true
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => undefined,
        list: () => [],
        start: vi.fn(async () => {
          if (throwInStart) {
            throw new Error("spawn failed: ENOENT")
          }
          return undefined as any
        }),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter()
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    // 1. supervisor.start throws
    throwInStart = true
    const resThrow = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/FailStart", messages: [{ role: "user", content: "hi" }] })
    })
    expect(resThrow.status).toBe(503)
    const bodyThrow = await resThrow.json() as any
    expect(bodyThrow.error).toContain("failed to start fail-start")

    // 2. supervisor.start returns undefined
    throwInStart = false
    const resEmpty = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/FailStart", messages: [{ role: "user", content: "hi" }] })
    })
    expect(resEmpty.status).toBe(503)
    const bodyEmpty = await resEmpty.json() as any
    expect(bodyEmpty.error).toContain("failed to resolve active target for fail-start")

    await stopRouter()
  })

  it("handles retry returning 503 when retry target cannot be resolved after upstream failure", async () => {
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0, verbose: true }
        })
      }
    })

    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/FailModelRetry",
        slug: "fail-model-retry",
        path: "/cache/fail",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/FailModelRetry" },
        port: 18998,
        publish: true,
        addedAt: 0
      }]
    }))

    let started = false
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => {
          if (!started) return { port: 18998 }
          return undefined
        },
        list: () => [],
        start: vi.fn(async () => {
          started = true
          return undefined as any
        }),
        stop: vi.fn(async () => {
          started = true
        }),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter({ silent: true, verbose: true })
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mlx-community/FailModelRetry",
        messages: [{ role: "user", content: "hello" }]
      })
    })

    expect(res.status).toBe(503)
    const body = await res.json() as any
    expect(body.error).toContain("failed to resolve active target for fail-model-retry after upstream failure")

    await stopRouter()
  })

  it("catches and logs telemetry recording errors cleanly without throwing", async () => {
    const upstream = await startUpstream()
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/A",
        slug: "a",
        path: "/cache/a",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/A" },
        port: upstream.port,
        publish: true,
        addedAt: 0
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({ port: upstream.port }),
        list: () => [],
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))
    vi.doMock("../supervisor/telemetry.js", () => ({
      saveTelemetryRecord: () => {
        throw new Error("simulated telemetry disk error")
      },
      clearTelemetryHistory: vi.fn(),
      loadTelemetryHistory: vi.fn(() => []),
      parseLogTelemetry: vi.fn(() => ({}))
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter()
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/A", messages: [{ role: "user", content: "hi" }] })
    })
    expect(res.status).toBe(200)
    // Wait for the async telemetry timeout to run and catch
    await new Promise(r => setTimeout(r, 250))

    await stopRouter()
    await upstream.close()
  })

  it("coalesces onto supervisor.start when target is currently starting instead of stopping it", async () => {
    const upstream = await startUpstream()
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/ColdModel",
        slug: "cold-model",
        path: "/cache/cold",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/ColdModel" },
        port: upstream.port,
        publish: true,
        addedAt: 0
      }]
    }))
    const stopMock = vi.fn(async () => true)
    const startMock = vi.fn(async () => ({
      id: "mlx-community/ColdModel",
      slug: "cold-model",
      runtime: "mlx" as const,
      port: upstream.port,
      pid: process.pid,
      startedAt: Date.now(),
      status: "running" as const,
      logFile: ""
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({
          id: "mlx-community/ColdModel",
          slug: "cold-model",
          runtime: "mlx",
          port: 1, // not listening yet while starting
          pid: process.pid,
          startedAt: Date.now(),
          status: "starting",
          logFile: ""
        }),
        list: () => [],
        start: startMock,
        stop: stopMock,
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter()
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/ColdModel", messages: [{ role: "user", content: "hi" }] })
    })
    expect(res.status).toBe(200)
    expect(startMock).toHaveBeenCalledTimes(1)
    expect(stopMock).not.toHaveBeenCalled()

    await stopRouter()
    await upstream.close()
  })

  it("aborts upstream prefill request when client disconnects before response headers", async () => {
    let upstreamAborted = false
    let releaseUpstream!: () => void
    const upstreamStarted = new Promise<void>(resolve => {
      releaseUpstream = resolve
    })
    const slowUpstream = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ data: [{ id: "mlx-community/SlowPrefill" }] }))
        return
      }
      req.on("close", () => {
        if (!res.writableEnded) upstreamAborted = true
      })
      releaseUpstream()
      // Hold response open to simulate long prefill
    })
    await new Promise<void>(resolve => slowUpstream.listen(0, "127.0.0.1", resolve))
    const slowPort = (slowUpstream.address() as AddressInfo).port

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/SlowPrefill",
        slug: "slow-prefill",
        path: "/cache/slow",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/SlowPrefill" },
        port: slowPort,
        publish: true,
        addedAt: 0
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({ port: slowPort }),
        list: () => [],
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter()
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const clientAbort = new AbortController()
    const fetchPromise = fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/SlowPrefill", messages: [{ role: "user", content: "long prompt" }] }),
      signal: clientAbort.signal
    }).catch(() => null)

    await upstreamStarted
    clientAbort.abort()
    await fetchPromise

    const deadline = Date.now() + 2000
    while (!upstreamAborted && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25))
    }
    expect(upstreamAborted).toBe(true)

    slowUpstream.closeAllConnections()
    await new Promise<void>(resolve => slowUpstream.close(() => resolve()))
    await stopRouter()
  })

  it("rewrites model field to runtimeModelId(entry) when resolved via slug fallback (Invariant #5)", async () => {
    const captured: { body?: Record<string, unknown> } = {}
    const upstream = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
      const server = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ data: [{ id: "mlx-community/RewriteTarget" }] }))
          return
        }
        let body = ""
        req.on("data", chunk => { body += chunk })
        req.on("end", () => {
          captured.body = JSON.parse(body) as Record<string, unknown>
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
        })
      })
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port
        resolve({
          port,
          close: () => new Promise<void>((resClose, rej) => server.close(err => err ? rej(err) : resClose()))
        })
      })
    })

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/RewriteTarget",
        slug: "rewrite-target",
        path: "/cache/rewrite-target",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/RewriteTarget" },
        port: upstream.port,
        publish: true,
        addedAt: 0
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({ port: upstream.port, status: "running", pid: process.pid }),
        list: () => [],
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter({ silent: true })
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "rewrite-target", messages: [{ role: "user", content: "hi" }] })
    })
    expect(res.status).toBe(200)
    expect(captured.body?.model).toBe("mlx-community/RewriteTarget")

    await stopRouter()
    await upstream.close()
  })

  it("rejects non-loopback Origin and Host headers with 403 and oversized bodies with 413", async () => {
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter({ silent: true })
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const badOrigin = await fetch(`http://127.0.0.1:${address.port}/health`, {
      headers: { origin: "https://evil.example" }
    })
    expect(badOrigin.status).toBe(403)

    const okOrigin = await fetch(`http://127.0.0.1:${address.port}/health`, {
      headers: { origin: "http://localhost:3000" }
    })
    expect(okOrigin.status).toBe(200)

    // Send raw HTTP request with spoofed Host header (DNS rebinding)
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: address.port,
        path: "/health",
        method: "GET",
        headers: { Host: "evil.example:40879" }
      }, res => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on("error", reject)
      req.end()
    })
    expect(badHostStatus).toBe(403)

    // Oversized Content-Length (> 50 MiB) -> 413
    const tooLargeStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: address.port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(51 * 1024 * 1024)
        }
      }, res => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on("error", reject)
      req.end()
    })
    expect(tooLargeStatus).toBe(413)

    await stopRouter()
  })

  it("handles EADDRINUSE without crashing and clears current server", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const blocker = http.createServer()
    await new Promise<void>(resolve => blocker.listen(0, "127.0.0.1", resolve))
    const occupiedPort = (blocker.address() as AddressInfo).port

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: occupiedPort }
        })
      }
    })

    const { startRouter, stopRouter } = await import("./server.js")
    const s1 = startRouter({ silent: true })
    await new Promise<void>(resolve => s1!.once("error", () => resolve()))
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("EADDRINUSE"))

    // After error clears current, startRouter on a free port succeeds
    const s2 = startRouter({ silent: true, port: 0 })
    expect(s2).not.toBe(s1)
    await new Promise<void>(resolve => s2!.once("listening", resolve))

    await stopRouter()
    await new Promise<void>(resolve => blocker.close(() => resolve()))
  })

  it("strips hop-by-hop headers including transfer-encoding when forwarding buffered POSTs", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {}
    const upstream = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
      const server = http.createServer((req, res) => {
        seenHeaders = req.headers
        req.resume()
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
        })
      })
      server.listen(0, "127.0.0.1", () => {
        resolve({
          port: (server.address() as AddressInfo).port,
          close: () => new Promise<void>((resClose, rej) => server.close(err => err ? rej(err) : resClose()))
        })
      })
    })

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/HopModel",
        slug: "hop-model",
        path: "/cache/hop",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/HopModel" },
        port: upstream.port,
        publish: true,
        addedAt: 0
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({ port: upstream.port, status: "running", pid: process.pid }),
        list: () => [],
        touch: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const server = startRouter({ silent: true })
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: address.port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "transfer-encoding": "chunked",
          "keep-alive": "timeout=5",
          "te": "trailers",
          "proxy-connection": "keep-alive",
          "x-custom": "kept"
        }
      }, res => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on("error", reject)
      req.end(JSON.stringify({ model: "mlx-community/HopModel", messages: [{ role: "user", content: "hi" }] }))
    })

    expect(status).toBe(200)
    expect(seenHeaders["content-length"]).toBeDefined()
    expect(seenHeaders["transfer-encoding"]).toBeUndefined()
    expect(seenHeaders["keep-alive"]).toBeUndefined()
    expect(seenHeaders["te"]).toBeUndefined()
    expect(seenHeaders["proxy-connection"]).toBeUndefined()
    expect(seenHeaders["x-custom"]).toBe("kept")

    await stopRouter()
    await upstream.close()
  })

  it("skips telemetry on 5xx responses and ignores stale pre-request log lines", async () => {
    const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-router-stale-"))
    const logFile = path.join(tmpLogDir, "stale.log")
    fs.writeFileSync(
      logFile,
      "eval time = 400.0 ms / 999 tokens (99.0 tokens per second)\n",
      "utf8"
    )
    let statusToSend = 500
    const upstream = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
      const server = http.createServer((_req, res) => {
        res.writeHead(statusToSend, { "content-type": "application/json" })
        res.end(JSON.stringify(statusToSend >= 400 ? { error: "boom" } : { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } }))
      })
      server.listen(0, "127.0.0.1", () => {
        resolve({
          port: (server.address() as AddressInfo).port,
          close: () => new Promise<void>((resClose, rej) => server.close(err => err ? rej(err) : resClose()))
        })
      })
    })

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          router: { enabled: true, host: "127.0.0.1", port: 0 }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      listModels: () => [{
        id: "mlx-community/StaleModel",
        slug: "stale-model",
        path: "/cache/stale",
        runtime: "mlx",
        source: { type: "hf", repo: "mlx-community/StaleModel" },
        port: upstream.port,
        publish: true,
        addedAt: 0
      }]
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(async () => {}),
        get: () => ({ id: "mlx-community/StaleModel", port: upstream.port, pid: process.pid, logFile, status: "running" }),
        list: () => [],
        touch: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn()
      }
    }))

    const { startRouter, stopRouter } = await import("./server.js")
    const { clearTelemetryHistory, loadTelemetryHistory } = await import("../supervisor/telemetry.js")
    clearTelemetryHistory()

    const server = startRouter({ silent: true })
    await new Promise<void>(resListen => server!.once("listening", resListen))
    const address = server!.address() as AddressInfo

    // 1. 500 error should not record telemetry at all
    statusToSend = 500
    const resErr = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/StaleModel", messages: [{ role: "user", content: "hi" }] })
    })
    expect(resErr.status).toBe(500)
    await new Promise(r => setTimeout(r, 250))
    expect(loadTelemetryHistory().filter(r => r.modelId === "mlx-community/StaleModel")).toHaveLength(0)

    // 2. 200 response with no new log bytes must NOT attribute the pre-existing 999 tokens
    statusToSend = 200
    const resOk = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mlx-community/StaleModel", messages: [{ role: "user", content: "hi" }] })
    })
    expect(resOk.status).toBe(200)
    const deadline = Date.now() + 2000
    let records = loadTelemetryHistory().filter(r => r.modelId === "mlx-community/StaleModel")
    while (records.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50))
      records = loadTelemetryHistory().filter(r => r.modelId === "mlx-community/StaleModel")
    }
    expect(records).toHaveLength(1)
    expect(records[0].generatedTokens).toBe(3)

    await stopRouter()
    await upstream.close()
    fs.rmSync(tmpLogDir, { recursive: true, force: true })
  })
})


