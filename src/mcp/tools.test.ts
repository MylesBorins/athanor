import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { upsertModel, getModel } from "../registry/index.js"
import { PATHS, DEFAULT_CONFIG } from "../config/index.js"
import { registerTools, defaultDeps, type McpDeps } from "./tools.js"
import type { ActiveInstance, ModelEntry } from "../types/index.js"

const PI_DIR = process.env.PI_HOME!
const PI_MODELS = path.join(PI_DIR, "agent", "models.json")
const PI_SETTINGS = path.join(PI_DIR, "agent", "settings.json")

const EXPECTED_TOOLS = [
  "models_list",
  "model_get",
  "status",
  "config_get",
  "scan",
  "model_start",
  "model_stop",
  "model_restart",
  "model_set_publish",
  "formula_set",
  "formula_unset",
  "formula_clear",
  "formula_apply",
  "formulas_list",
  "flavor_set",
  "model_logs",
  "sync_pi"
]

function entry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    id: "mlx-community/Test-7B",
    slug: "test-7b",
    path: "/cache/test",
    runtime: "mlx",
    source: { type: "hf", repo: "mlx-community/Test-7B" },
    port: 8081,
    publish: true,
    piAlias: "test-7b",
    addedAt: 1,
    ...overrides
  }
}

function instance(overrides: Partial<ActiveInstance> = {}): ActiveInstance {
  return {
    id: "mlx-community/Test-7B",
    slug: "test-7b",
    runtime: "mlx",
    port: 8081,
    pid: 4242,
    startedAt: 1,
    status: "running",
    logFile: "/tmp/test.log",
    ...overrides
  }
}

function textOf(res: unknown): string {
  const { content } = res as { content?: Array<{ text?: string }> }
  return (content ?? []).map(c => c.text ?? "").join("")
}

function jsonOf<T>(res: unknown): T {
  return JSON.parse(textOf(res)) as T
}

async function connect(deps?: McpDeps): Promise<Client> {
  const server = new McpServer({ name: "athanor-test", version: "0.0.0" })
  registerTools(server, deps ?? defaultDeps())
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "mcp-test", version: "0.0.0" })
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
  return client
}

function fakeDeps(overrides: Partial<McpDeps> = {}): McpDeps {
  return {
    listModels: () => [],
    getModel: () => undefined,
    supervisorReady: async () => {},
    supervisorList: () => [],
    scan: () => ({ added: [], updatedPath: [], unchanged: 0 }),
    startModel: async () => ({ entry: entry() }),
    stopModel: async () => ({ stoppedAll: false, stopped: true }),
    restartModel: async () => ({ entry: entry() }),
    setPublished: (_id, publish) => entry({ publish }),
    setFlavor: (_id, flavor) => entry({ mlxFlavor: flavor }),
    setFormula: (_id, formula) => entry({ formula: formula ?? undefined }),
    syncPiNow: async () => {},
    readModelLogTail: () => ({ running: false, lines: [] }),
    getPersistedRouter: () => undefined,
    routerHealthy: async () => true,
    loadConfig: () => structuredClone(DEFAULT_CONFIG),
    listFormulas: () => [],
    listKeys: () => [],
    findFormula: () => undefined,
    formulaToRuntime: () => undefined,
    setFormulaFields: () => undefined,
    unsetFormulaFields: () => undefined,
    mergedConfigFor: () => ({}),
    detectMachineProfile: () => ({ totalMemoryGiB: 16 } as never),
    buildRecommendation: () => ({ fitBand: "good" } as never),
    ...overrides
  }
}

function resetRegistry(): void {
  try { fs.unlinkSync(PATHS.registry) } catch { /* not present */ }
}

function emptyDirsConfig(): void {
  const mlx = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-mcp-mlx-"))
  const llama = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-mcp-llama-"))
  fs.writeFileSync(PATHS.config, JSON.stringify({ modelDirs: { mlx, llama } }), "utf8")
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  resetRegistry()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("athanor MCP tool registration", () => {
  it("registers the full tool inventory", async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    expect(tools.map(t => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort())
    expect(tools).toHaveLength(17)
  })

  it("every tool has a description and input schema", async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    for (const tool of tools) {
      expect(tool.description).toBeTruthy()
      expect(tool.inputSchema).toBeDefined()
    }
  })
})

describe("delegation to app layer", () => {
  it("model_start defaults to confirm:false and forwards force:true", async () => {
    const startModel = vi.fn(async () => ({ entry: entry() }))
    const client = await connect(fakeDeps({ startModel }))

    await client.callTool({ name: "model_start", arguments: { id_or_slug: "test-7b" } })
    expect(startModel).toHaveBeenCalledWith("test-7b", { confirm: false })

    await client.callTool({ name: "model_start", arguments: { id_or_slug: "test-7b", force: true } })
    expect(startModel).toHaveBeenCalledWith("test-7b", { confirm: true })
  })

  it("model_start passes through warned and preflight", async () => {
    const preflight = { ok: false, reason: "tight memory" }
    const client = await connect(
      fakeDeps({ startModel: async () => ({ entry: entry(), warned: true, preflight: preflight as never }) })
    )
    const res = await client.callTool({ name: "model_start", arguments: { id_or_slug: "test-7b" } })
    const out = jsonOf<{ warned: boolean; preflight: unknown; instance: unknown }>(res)
    expect(out.warned).toBe(true)
    expect(out.preflight).toEqual(preflight)
    expect(out.instance).toBeNull()
  })

  it("model_restart defaults to confirm:false and forwards force:true", async () => {
    const restartModel = vi.fn(async () => ({ entry: entry() }))
    const client = await connect(fakeDeps({ restartModel }))

    await client.callTool({ name: "model_restart", arguments: { id_or_slug: "test-7b" } })
    expect(restartModel).toHaveBeenCalledWith("test-7b", { confirm: false })

    await client.callTool({ name: "model_restart", arguments: { id_or_slug: "test-7b", force: true } })
    expect(restartModel).toHaveBeenCalledWith("test-7b", { confirm: true })
  })

  it("model_stop defaults to drain:true and omits id for stop-all", async () => {
    const stopModel = vi.fn(async () => ({ stoppedAll: false, stopped: true, entry: entry() }))
    const client = await connect(fakeDeps({ stopModel }))

    await client.callTool({ name: "model_stop", arguments: { id_or_slug: "test-7b" } })
    expect(stopModel).toHaveBeenCalledWith("test-7b", { drain: true })

    await client.callTool({ name: "model_stop", arguments: { id_or_slug: "test-7b", drain: false } })
    expect(stopModel).toHaveBeenCalledWith("test-7b", { drain: false })

    await client.callTool({ name: "model_stop", arguments: {} })
    expect(stopModel).toHaveBeenCalledWith(undefined, { drain: true })
  })

  it("model_set_publish forwards the publish flag", async () => {
    const setPublished = vi.fn(() => entry({ publish: false }))
    const client = await connect(fakeDeps({ setPublished }))
    const res = await client.callTool({ name: "model_set_publish", arguments: { id_or_slug: "test-7b", publish: false } })
    expect(setPublished).toHaveBeenCalledWith("test-7b", false)
    expect(jsonOf<{ entry: { publish: boolean } }>(res).entry.publish).toBe(false)
  })

  it("formula_set stringifies values before parsing", async () => {
    const setFormulaFields = vi.fn(() => ({ runtime: "mlx" as const, mlx: { temp: 0.7 } }))
    const setFormula = vi.fn(() => entry())
    const client = await connect(
      fakeDeps({ getModel: () => entry(), setFormulaFields, setFormula })
    )
    const res = await client.callTool({
      name: "formula_set",
      arguments: { id_or_slug: "test-7b", fields: { temperature: 0.7, top_p: true } }
    })
    expect(res.isError).toBeFalsy()
    expect(setFormulaFields).toHaveBeenCalledWith(expect.objectContaining({ slug: "test-7b" }), [["temperature", "0.7"], ["top_p", "true"]])
    expect(setFormula).toHaveBeenCalledWith("mlx-community/Test-7B", { runtime: "mlx", mlx: { temp: 0.7 } })
  })

  it("formula_apply resolves a named formula for the model's runtime", async () => {
    const named = { name: "balanced", mlx: { temp: 0.7 } }
    const runtime = { runtime: "mlx" as const, mlx: { temp: 0.7 } }
    const findFormula = vi.fn(() => named as never)
    const formulaToRuntime = vi.fn(() => runtime)
    const setFormula = vi.fn(() => entry({ formula: runtime }))
    const client = await connect(
      fakeDeps({ getModel: () => entry(), findFormula, formulaToRuntime, setFormula })
    )
    const res = await client.callTool({ name: "formula_apply", arguments: { id_or_slug: "test-7b", name: "balanced" } })
    expect(findFormula).toHaveBeenCalledWith("balanced")
    expect(formulaToRuntime).toHaveBeenCalledWith(named, "mlx")
    expect(setFormula).toHaveBeenCalledWith(entry().id, runtime)
    expect(jsonOf<{ applied: boolean }>(res).applied).toBe(true)
  })

  it("formula_apply rejects unknown formulas", async () => {
    const client = await connect(fakeDeps({ getModel: () => entry() }))
    const res = await client.callTool({ name: "formula_apply", arguments: { id_or_slug: "test-7b", name: "nope" } })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toMatch(/unknown formula/)
  })

  it("formulas_list keys by runtime, defaulting to both", async () => {
    const listKeys = vi.fn(() => [{ alias: "temperature" } as never])
    const client = await connect(fakeDeps({ listFormulas: () => [{ name: "balanced" } as never], listKeys }))

    const one = jsonOf<{ keys: Record<string, unknown> }>(
      await client.callTool({ name: "formulas_list", arguments: { runtime: "mlx" } })
    )
    expect(listKeys).toHaveBeenCalledWith("mlx")
    expect(Object.keys(one.keys)).toEqual(["mlx"])

    const all = jsonOf<{ keys: Record<string, unknown> }>(await client.callTool({ name: "formulas_list", arguments: {} }))
    expect(Object.keys(all.keys).sort()).toEqual(["llama.cpp", "mlx"])
  })

  it("flavor_set warns when no vision tower is detected", async () => {
    const client = await connect(fakeDeps({ getModel: () => entry() }))
    const res = await client.callTool({ name: "flavor_set", arguments: { id_or_slug: "test-7b", flavor: "vlm" } })
    const out = jsonOf<{ warning: string | null; entry: { flavor: string } }>(res)
    expect(out.warning).toMatch(/vision tower/)
    expect(out.entry.flavor).toBe("vlm")
  })

  it("flavor_set stays silent when the model has a vision tower", async () => {
    const client = await connect(
      fakeDeps({ getModel: () => entry({ mlxCapabilities: ["vlm"] }) })
    )
    const res = await client.callTool({ name: "flavor_set", arguments: { id_or_slug: "test-7b", flavor: "vlm" } })
    expect(jsonOf<{ warning: string | null }>(res).warning).toBeNull()
  })

  it("status reports router health from the persisted router", async () => {
    const persisted = { pid: 99, host: "127.0.0.1", port: 8090, startedAt: 1 }
    const routerHealthy = vi.fn(async () => false)
    const client = await connect(
      fakeDeps({
        getPersistedRouter: () => persisted,
        routerHealthy,
        supervisorList: () => [instance()]
      })
    )
    const out = jsonOf<{
      router: { host: string; port: number; pid: number; healthy: boolean } | null
      instances: Array<{ pid: number }>
    }>(await client.callTool({ name: "status", arguments: {} }))
    expect(routerHealthy).toHaveBeenCalledWith("127.0.0.1", 8090)
    expect(out.router).toEqual({ host: "127.0.0.1", port: 8090, pid: 99, healthy: false })
    expect(out.instances[0].pid).toBe(4242)
  })

  it("status reports no router when none is persisted", async () => {
    const client = await connect(fakeDeps())
    const out = jsonOf<{ router: unknown }>(await client.callTool({ name: "status", arguments: {} }))
    expect(out.router).toBeNull()
  })

  it("model_logs returns the running flag and lines", async () => {
    const readModelLogTail = vi.fn(() => ({ running: true, lines: ["l1", "l2"] }))
    const client = await connect(fakeDeps({ readModelLogTail }))
    const out = jsonOf<{ running: boolean; lines: string[] }>(
      await client.callTool({ name: "model_logs", arguments: { id_or_slug: "test-7b" } })
    )
    expect(readModelLogTail).toHaveBeenCalledWith("test-7b", 200)
    expect(out).toEqual({ running: true, lines: ["l1", "l2"] })
  })

  it("model_logs notes when there is no running instance", async () => {
    const client = await connect(fakeDeps())
    const out = jsonOf<{ running: boolean; note: string }>(
      await client.callTool({ name: "model_logs", arguments: { id_or_slug: "test-7b" } })
    )
    expect(out.running).toBe(false)
    expect(out.note).toMatch(/no running instance/)
  })

  it("scan maps the ingest report to ids and slugs", async () => {
    const a = entry({ id: "org/A", slug: "a" })
    const b = entry({ id: "org/B", slug: "b" })
    const client = await connect(fakeDeps({ scan: () => ({ added: [a], updatedPath: [b], unchanged: 3 }) }))
    const out = jsonOf<{ added: Array<{ id: string; slug: string }>; updatedPath: Array<{ id: string }>; unchanged: number }>(
      await client.callTool({ name: "scan", arguments: {} })
    )
    expect(out.added).toEqual([{ id: "org/A", slug: "a" }])
    expect(out.updatedPath).toEqual([{ id: "org/B", slug: "b" }])
    expect(out.unchanged).toBe(3)
  })

  it("sync_pi delegates to syncPiNow", async () => {
    const syncPiNow = vi.fn(async () => {})
    const client = await connect(fakeDeps({ syncPiNow }))
    const res = await client.callTool({ name: "sync_pi", arguments: {} })
    expect(syncPiNow).toHaveBeenCalled()
    expect(jsonOf<{ ok: boolean }>(res).ok).toBe(true)
  })

  it("unknown models surface as isError, not protocol errors", async () => {
    const client = await connect(fakeDeps())
    for (const name of ["model_get", "formula_set", "formula_unset", "formula_clear", "formula_apply", "flavor_set"]) {
      const args = name === "formula_set"
        ? { id_or_slug: "nope", fields: { temperature: 0.7 } }
        : name === "formula_unset"
          ? { id_or_slug: "nope", keys: ["temperature"] }
          : name === "formula_apply"
            ? { id_or_slug: "nope", name: "balanced" }
            : name === "flavor_set"
              ? { id_or_slug: "nope", flavor: "lm" as const }
              : { id_or_slug: "nope" }
      const res = await client.callTool({ name, arguments: args })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toMatch(/unknown model: nope/)
    }
  })
})

describe("real registry", () => {
  it("models_list reflects registered models", async () => {
    upsertModel(entry())
    const client = await connect()
    const out = jsonOf<{ models: Array<Record<string, unknown>>; active: unknown[] }>(
      await client.callTool({ name: "models_list", arguments: {} })
    )
    expect(out.models).toHaveLength(1)
    expect(out.models[0]).toMatchObject({
      id: "mlx-community/Test-7B",
      slug: "test-7b",
      runtime: "mlx",
      port: 8081,
      publish: true
    })
    expect(out.active).toEqual([])
  })

  it("model_get returns effective config and a recommendation", async () => {
    upsertModel(entry({ formula: { runtime: "mlx", mlx: { temp: 0.7 } } }))
    const client = await connect()
    const out = jsonOf<{
      entry: { slug: string }
      active: unknown
      effectiveConfig: { temp: number }
      recommendation: Record<string, unknown>
      validationWarnings: string[]
    }>(await client.callTool({ name: "model_get", arguments: { id_or_slug: "test-7b" } }))
    expect(out.entry.slug).toBe("test-7b")
    expect(out.effectiveConfig.temp).toBe(0.7)
    expect(out.active).toBeNull()
    expect(out.recommendation).toBeTypeOf("object")
    expect(out.validationWarnings).toEqual([])
  })

  it("formula_set round-trips through the registry", async () => {
    upsertModel(entry())
    const client = await connect()
    const res = await client.callTool({
      name: "formula_set",
      arguments: { id_or_slug: "test-7b", fields: { temperature: 0.7 } }
    })
    expect(res.isError).toBeFalsy()
    expect(getModel("test-7b")?.formula).toMatchObject({ runtime: "mlx", mlx: { temp: 0.7 } })
  })

  it("formula_set rejects unknown fields", async () => {
    upsertModel(entry())
    const client = await connect()
    const res = await client.callTool({
      name: "formula_set",
      arguments: { id_or_slug: "test-7b", fields: { definitely_not_a_key: 1 } }
    })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toMatch(/unknown mlx preset key/)
    expect(getModel("test-7b")?.formula).toBeUndefined()
  })

  it("formula_unset removes a single field", async () => {
    upsertModel(entry({ formula: { runtime: "mlx", mlx: { temp: 0.7, topP: 0.9 } } }))
    const client = await connect()
    const res = await client.callTool({ name: "formula_unset", arguments: { id_or_slug: "test-7b", keys: ["temperature"] } })
    expect(res.isError).toBeFalsy()
    expect(jsonOf<{ cleared: boolean }>(res).cleared).toBe(false)
    const formula = getModel("test-7b")?.formula as { mlx?: Record<string, unknown> } | undefined
    expect(formula?.mlx?.temp).toBeUndefined()
    expect(formula?.mlx?.topP).toBe(0.9)
  })

  it("formula_unset clears the formula when removing the last field", async () => {
    upsertModel(entry({ formula: { runtime: "mlx", mlx: { temp: 0.7 } } }))
    const client = await connect()
    const res = await client.callTool({ name: "formula_unset", arguments: { id_or_slug: "test-7b", keys: ["temperature"] } })
    expect(res.isError).toBeFalsy()
    expect(jsonOf<{ cleared: boolean }>(res).cleared).toBe(true)
    expect(getModel("test-7b")?.formula).toBeUndefined()
  })

  it("formula_clear removes the formula entirely", async () => {
    upsertModel(entry({ formula: { runtime: "mlx", mlx: { temp: 0.7 } } }))
    const client = await connect()
    await client.callTool({ name: "formula_clear", arguments: { id_or_slug: "test-7b" } })
    expect(getModel("test-7b")?.formula).toBeUndefined()
  })

  it("formula_apply stores the built-in balanced formula", async () => {
    upsertModel(entry())
    const client = await connect()
    const res = await client.callTool({ name: "formula_apply", arguments: { id_or_slug: "test-7b", name: "balanced" } })
    expect(res.isError).toBeFalsy()
    expect(jsonOf<{ applied: boolean }>(res).applied).toBe(true)
    expect(getModel("test-7b")?.formula?.runtime).toBe("mlx")
  })

  it("scan is non-destructive: formula, alias, tags and publish survive (invariant #9)", async () => {
    emptyDirsConfig()
    const formula = { runtime: "mlx" as const, mlx: { temp: 0.5 } }
    upsertModel(entry({
      formula,
      piAlias: "custom-alias",
      tags: ["personal"],
      publish: false,
      mlxFlavor: "lm"
    }))
    const client = await connect()
    const out = jsonOf<{ added: unknown[]; updatedPath: unknown[]; unchanged: number }>(
      await client.callTool({ name: "scan", arguments: {} })
    )
    expect(out.added).toEqual([])
    expect(out.updatedPath).toEqual([])
    const after = getModel("test-7b")!
    expect(after.formula).toEqual(formula)
    expect(after.piAlias).toBe("custom-alias")
    expect(after.tags).toEqual(["personal"])
    expect(after.publish).toBe(false)
    expect(after.mlxFlavor).toBe("lm")
  })

  it("sync_pi preserves non-athanor pi providers (invariant #3)", async () => {
    fs.writeFileSync(PATHS.config, JSON.stringify({ router: { enabled: false } }), "utf8")
    fs.mkdirSync(path.dirname(PI_MODELS), { recursive: true })
    const custom = { baseUrl: "https://example.test/v1", apiKeys: [{ key: "sk-custom" }] }
    fs.writeFileSync(PI_MODELS, JSON.stringify({
      providers: {
        "my-other-provider": custom,
        "athanor-mlx-test-7b": { baseUrl: "http://stale/v1", apiKeys: [{ key: "old" }] }
      }
    }), "utf8")
    const settings = { defaultProvider: "someone-else", defaultModel: "their-model" }
    fs.writeFileSync(PI_SETTINGS, JSON.stringify(settings), "utf8")

    upsertModel(entry())
    const client = await connect()
    const res = await client.callTool({ name: "sync_pi", arguments: {} })
    expect(jsonOf<{ ok: boolean }>(res).ok).toBe(true)

    const after = JSON.parse(fs.readFileSync(PI_MODELS, "utf8")) as { providers: Record<string, unknown> }
    expect(after.providers["my-other-provider"]).toEqual(custom)
    // Router disabled → direct per-model provider shape.
    expect(after.providers["athanor-mlx-test-7b"]).toBeDefined()
    expect(after.providers["athanor-mlx-test-7b"]).not.toEqual({ baseUrl: "http://stale/v1", apiKeys: [{ key: "old" }] })
    expect(JSON.parse(fs.readFileSync(PI_SETTINGS, "utf8"))).toEqual(settings)
  })

  it("flavor_set rejects non-mlx models and leaves the registry untouched", async () => {
    upsertModel(entry({ id: "gguf/Test", slug: "test", runtime: "llama.cpp", piAlias: undefined, mlxFlavor: undefined }))
    const client = await connect()
    const res = await client.callTool({ name: "flavor_set", arguments: { id_or_slug: "test", flavor: "vlm" } })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toMatch(/only applies to mlx/)
    expect(getModel("test")?.mlxFlavor).toBeUndefined()
  })

  it("flavor_set flips an mlx entry", async () => {
    upsertModel(entry({ mlxCapabilities: ["vlm"] }))
    const client = await connect()
    const res = await client.callTool({ name: "flavor_set", arguments: { id_or_slug: "test-7b", flavor: "vlm" } })
    expect(res.isError).toBeFalsy()
    expect(getModel("test-7b")?.mlxFlavor).toBe("vlm")
    expect(jsonOf<{ warning: string | null }>(res).warning).toBeNull()
  })
})