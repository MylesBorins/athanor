import { describe, it, expect, beforeEach, vi } from "vitest"
import * as fs from "fs"
import * as path from "path"
import * as os from "os"
import type { ModelEntry } from "../types/index.js"

function entry(): ModelEntry {
  return {
    id: "mlx-community/A",
    slug: "a",
    path: "/cache/a",
    runtime: "mlx",
    source: { type: "hf", repo: "mlx-community/A" },
    port: 8081,
    publish: true,
    piAlias: "a",
    addedAt: 0
  }
}

const PI_DIR = process.env.PI_HOME!
const PI_MODELS = path.join(PI_DIR, "agent", "models.json")
const PI_SETTINGS = path.join(PI_DIR, "agent", "settings.json")

function resetPiFiles(): void {
  try { fs.unlinkSync(PI_MODELS) } catch { /* not present */ }
  try { fs.unlinkSync(PI_SETTINGS) } catch { /* not present */ }
}

describe("app model service", () => {
  beforeEach(() => {
    vi.resetModules()
    resetPiFiles()
    vi.doMock("../router/lifecycle.js", () => ({
      ensureIngress: vi.fn(),
      reconcileIngressForCurrentState: vi.fn(),
      stopIngressIfIdle: vi.fn(async () => {})
    }))
    vi.doMock("../router/server.js", () => ({
      stopRouter: vi.fn(async () => {})
    }))
  })

  it("startModel starts via supervisor and syncs pi with active default", async () => {
    const start = vi.fn(async () => ({
      id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
      pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
    }))
    const list = vi.fn(() => [
      { id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
        pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log" }
    ])
    const syncPi = vi.fn()

    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry(),
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPreset: vi.fn(),
      setModelPublish: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { start, stop: vi.fn(), stopAll: vi.fn(), restart: vi.fn(), list } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))

    const mod = await import("./models.js")
    const res = await mod.startModel("a", { confirm: true })
    expect(res.entry.slug).toBe("a")
    expect(res.instance?.pid).toBe(123)
    expect(syncPi).toHaveBeenCalledWith({
      activeDefault: expect.objectContaining({ id: "mlx-community/A" }),
      instances: [expect.objectContaining({ id: "mlx-community/A" })]
    })
  })

  it("deleteModelFromDisk removes a local model file and syncs pi", async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "delete-local-"))
    const file = path.join(tmp, "a.gguf")
    fs.writeFileSync(file, "x")
    const syncPi = vi.fn()
    const removeModel = vi.fn(() => true)

    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({ ...entry(), runtime: "llama.cpp" as const, path: file, source: { type: "local" as const } }),
      removeModel,
      setModelFlavor: vi.fn(),
      setModelPreset: vi.fn(),
      setModelPublish: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { start: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), restart: vi.fn(), list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))

    const mod = await import("./models.js")
    const deleted = mod.deleteModelFromDisk("a")
    expect(deleted.path).toBe(file)
    expect(fs.existsSync(file)).toBe(false)
    expect(removeModel).toHaveBeenCalledWith("mlx-community/A")
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("deleteModelFromDisk throws when model is actively running", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry(),
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPreset: vi.fn(),
      setModelPublish: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn(),
        list: () => [{ id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081, pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log" }]
      }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))

    const mod = await import("./models.js")
    expect(() => mod.deleteModelFromDisk("a")).toThrow("cannot delete model \"a\" while it is running")
  })

  it("deleteModelFromDisk removes the entire HF model cache repo directory for MLX models", async () => {
    const hubDir = path.join(os.homedir(), ".cache", "huggingface", "hub")
    const modelRepoDir = path.join(hubDir, "models--mlx-community--A")
    const snapshotDir = path.join(modelRepoDir, "snapshots", "123456")
    const blobsDir = path.join(modelRepoDir, "blobs")
    fs.mkdirSync(snapshotDir, { recursive: true })
    fs.mkdirSync(blobsDir, { recursive: true })
    fs.writeFileSync(path.join(blobsDir, "blob1"), "weights-content")
    fs.writeFileSync(path.join(snapshotDir, "config.json"), "{}")

    const syncPi = vi.fn()
    const removeModel = vi.fn(() => true)

    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({ ...entry(), path: snapshotDir }),
      removeModel,
      setModelFlavor: vi.fn(),
      setModelPreset: vi.fn(),
      setModelPublish: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { start: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), restart: vi.fn(), list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))
    vi.doUnmock("../config/index.js")

    const mod = await import("./models.js")
    const deleted = mod.deleteModelFromDisk("a")
    expect(deleted.id).toBe("mlx-community/A")
    expect(fs.existsSync(modelRepoDir)).toBe(false)
    expect(removeModel).toHaveBeenCalledWith("mlx-community/A")
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("setPublished updates registry and syncs pi", async () => {
    const syncPi = vi.fn()
    const setModelPublish = vi.fn(() => ({ ...entry(), publish: false }))
    const list = vi.fn(() => [])

    vi.doMock("../registry/index.js", () => ({
      getModel: vi.fn(),
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPreset: vi.fn(),
      setModelPublish
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { start: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), restart: vi.fn(), list } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))

    const mod = await import("./models.js")
    const updated = mod.setPublished("a", false)
    expect(updated.publish).toBe(false)
    expect(setModelPublish).toHaveBeenCalledWith("a", false)
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("stopModel --all clears pi defaults but preserves exposed providers", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry(),
      listModels: () => [entry()],
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPreset: vi.fn(),
      setModelPublish: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(async () => {}),
        restart: vi.fn(),
        list: () => []
      }
    }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))
    vi.doUnmock("../sync/pi.js")

    const mod = await import("./models.js")
    await mod.stopModel("--all")

    const written = JSON.parse(fs.readFileSync(PI_MODELS, "utf8"))
    expect(Object.keys(written.providers)).toEqual(["athanor-mlx"])
    expect(fs.existsSync(PI_SETTINGS)).toBe(false)
  })

  it("setPublished false removes the provider from pi output", async () => {
    let published = true
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry(),
      listModels: () => published ? [entry()] : [{ ...entry(), publish: false }],
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPreset: vi.fn(),
      setModelPublish: vi.fn((_id: string, value: boolean) => {
        published = value
        return { ...entry(), publish: value }
      })
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn(),
        list: () => []
      }
    }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))
    vi.doUnmock("../sync/pi.js")

    const mod = await import("./models.js")
    mod.setPublished("a", false)

    const written = JSON.parse(fs.readFileSync(PI_MODELS, "utf8"))
    expect(written.providers).toEqual({})
  })

  it("startModel writes active default provider/model to pi settings", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry(),
      listModels: () => [entry()],
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPreset: vi.fn(),
      setModelPublish: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        start: vi.fn(async () => ({
          id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
          pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
        })),
        stop: vi.fn(),
        stopAll: vi.fn(),
        restart: vi.fn(),
        list: () => [{
          id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
          pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
        }]
      }
    }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))
    vi.doUnmock("../sync/pi.js")

    const mod = await import("./models.js")
    await mod.startModel("a", { confirm: true })

    const settings = JSON.parse(fs.readFileSync(PI_SETTINGS, "utf8"))
    expect(settings.defaultProvider).toBe("athanor-mlx")
    expect(settings.defaultModel).toBe("mlx-community/A")
  })

  it("setPreset stores balanced as an explicit preset", async () => {
    let current = entry()
    const setModelFormulaMock = vi.fn((_id: string, formula: ModelEntry["formula"]) => {
      current = { ...current, formula, preset: formula }
      return current
    })
    vi.doMock("../registry/index.js", () => ({
      getModel: () => current,
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPublish: vi.fn(),
      setModelFormula: setModelFormulaMock,
      setModelPreset: setModelFormulaMock
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { start: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), restart: vi.fn(), list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))

    const { setPreset } = await import("./models.js")
    const { findRecipe, recipeToPreset } = await import("../presets/recipes.js")
    const preset = recipeToPreset(findRecipe("balanced")!, "mlx")
    const updated = setPreset("a", preset)

    expect(updated.preset).toEqual({
      runtime: "mlx",
      mlx: {
        prefillStepSize: 2048,
        promptCacheSize: 65536,
        decodeConcurrency: 1,
        contextWindow: 65536,
        maxTokens: 4096,
        promptCacheBytes: 16 * 1024 ** 3
      }
    })
  })

  it("setPreset clear removes an existing preset", async () => {
    let current: ModelEntry = {
      ...entry(),
      preset: { runtime: "mlx", mlx: { promptCacheSize: 32768 } }
    }
    const setModelFormulaMock = vi.fn((_id: string, formula: ModelEntry["formula"]) => {
      current = { ...current, formula, preset: formula }
      return current
    })
    vi.doMock("../registry/index.js", () => ({
      getModel: () => current,
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPublish: vi.fn(),
      setModelFormula: setModelFormulaMock,
      setModelPreset: setModelFormulaMock
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { start: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), restart: vi.fn(), list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))

    const { setPreset } = await import("./models.js")
    const updated = setPreset("a", undefined)
    expect(updated.preset).toBeUndefined()
  })

  it("setPreset replaces prior recipe fields instead of leaving stale ones", async () => {
    let current: ModelEntry = {
      ...entry(),
      preset: { runtime: "mlx", mlx: { prefillStepSize: 256, promptCacheSize: 8192, decodeConcurrency: 1 } }
    }
    const setModelFormulaMock = vi.fn((_id: string, formula: ModelEntry["formula"]) => {
      current = { ...current, formula, preset: formula }
      return current
    })
    vi.doMock("../registry/index.js", () => ({
      getModel: () => current,
      removeModel: vi.fn(),
      setModelFlavor: vi.fn(),
      setModelPublish: vi.fn(),
      setModelFormula: setModelFormulaMock,
      setModelPreset: setModelFormulaMock
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { start: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), restart: vi.fn(), list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered: vi.fn() }))
    vi.doMock("../pull/hf.js", () => ({ pull: vi.fn() }))

    const { setPreset } = await import("./models.js")
    const { findRecipe, recipeToPreset } = await import("../presets/recipes.js")
    const balanced = recipeToPreset(findRecipe("balanced")!, "mlx")
    const updated = setPreset("a", balanced)

    expect(updated.preset).toEqual({
      runtime: "mlx",
      mlx: {
        prefillStepSize: 2048,
        promptCacheSize: 65536,
        decodeConcurrency: 1,
        contextWindow: 65536,
        maxTokens: 4096,
        promptCacheBytes: 16 * 1024 ** 3
      }
    })
  })

  it("removeModelEntry removes model and triggers syncPi", async () => {
    const removeModel = vi.fn(() => true)
    const syncPi = vi.fn()
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry(),
      removeModel
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))

    const { removeModelEntry } = await import("./models.js")
    removeModelEntry("a")

    expect(removeModel).toHaveBeenCalledWith("a")
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("removeModelEntry throws when model is not found in registry", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => undefined,
      removeModel: () => false
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))

    const { removeModelEntry } = await import("./models.js")
    expect(() => removeModelEntry("nonexistent")).toThrow("unknown model: nonexistent")
  })

  it("syncPiNow reconciles ingress and syncs pi with activeDefault", async () => {
    const syncPi = vi.fn()
    const reconcileIngressForCurrentState = vi.fn(async () => {})
    vi.doMock("../router/lifecycle.js", () => ({
      reconcileIngressForCurrentState,
      ensureIngress: vi.fn(),
      stopIngressIfIdle: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))

    const { syncPiNow } = await import("./models.js")
    const activeDefault = {
      id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
      pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
    }
    await syncPiNow(activeDefault)

    expect(reconcileIngressForCurrentState).toHaveBeenCalled()
    expect(syncPi).toHaveBeenCalledWith({ activeDefault, instances: [] })
  })

  it("deleteModelFromDisk throws when model is currently running", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry(),
      removeModel: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        list: () => [{
          id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
          pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
        }]
      }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))

    const { deleteModelFromDisk } = await import("./models.js")
    expect(() => deleteModelFromDisk("a")).toThrow("cannot delete model \"a\" while it is running")
  })

  it("deleteModelFromDisk cleans up orphaned registry entry when files are already missing on disk", async () => {
    const removeModel = vi.fn(() => true)
    const syncPi = vi.fn()
    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({ ...entry(), path: "/nonexistent/path/for/model" }),
      removeModel
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))

    const { deleteModelFromDisk } = await import("./models.js")
    const deleted = deleteModelFromDisk("a")
    expect(deleted.id).toBe("mlx-community/A")
    expect(removeModel).toHaveBeenCalledWith("mlx-community/A")
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("stopModel stops all instances when passed --all or undefined", async () => {
    const stopAll = vi.fn(async () => true)
    const syncPi = vi.fn()
    const stopIngressIfIdle = vi.fn(async () => {})
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { stopAll, stop: vi.fn(), list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))
    vi.doMock("../router/lifecycle.js", () => ({ stopIngressIfIdle, ensureIngress: vi.fn() }))

    const { stopModel } = await import("./models.js")
    const res = await stopModel("--all")
    expect(res.stoppedAll).toBe(true)
    expect(res.stopped).toBe(true)
    expect(stopAll).toHaveBeenCalled()
    expect(stopIngressIfIdle).toHaveBeenCalled()
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("stopModel stops a specific model and syncs pi", async () => {
    const stop = vi.fn(async () => true)
    const syncPi = vi.fn()
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { stop, stopAll: vi.fn(), list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))

    const { stopModel } = await import("./models.js")
    const res = await stopModel("a")
    expect(res.stoppedAll).toBe(false)
    expect(res.stopped).toBe(true)
    expect(stop).toHaveBeenCalledWith("mlx-community/A", undefined)
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("stopModel throws when model is unknown", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => undefined
    }))
    const { stopModel } = await import("./models.js")
    await expect(stopModel("unknown")).rejects.toThrow("unknown model: unknown")
  })

  it("restartModel throws when model is unknown", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => undefined
    }))
    const { restartModel } = await import("./models.js")
    await expect(restartModel("unknown")).rejects.toThrow("unknown model: unknown")
  })

  it("restartModel restarts via supervisor and syncs pi when confirmed", async () => {
    const restart = vi.fn(async () => ({
      id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
      pid: 456, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
    }))
    const syncPi = vi.fn()
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { restart, list: () => [] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))

    const { restartModel } = await import("./models.js")
    const res = await restartModel("a", { confirm: true })
    expect(res.entry.slug).toBe("a")
    expect(res.instance?.pid).toBe(456)
    expect(syncPi).toHaveBeenCalled()
  })

  it("restartModel discounts running instance memory in preflight", async () => {
    const restart = vi.fn(async () => ({
      id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
      pid: 456, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
    }))
    const syncPi = vi.fn()
    const buildStartPreflightMock = vi.fn(() => ({
      currentUsedGiB: 5, projectedUsedGiB: 8, machineTotalGiB: 16, estimatedFootprintGiB: 3,
      shouldWarn: false, shouldStrongWarn: false
    }))
    vi.doMock("./preflight.js", () => ({ buildStartPreflight: buildStartPreflightMock }))
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        ready: vi.fn(),
        restart,
        list: () => [{ id: "mlx-community/A", pid: 456, status: "running" }]
      }
    }))
    vi.doMock("../supervisor/metrics.js", () => ({
      sampleProcessStats: () => new Map([[456, { pid: 456, cpuPct: 0, rssBytes: 4 * 1024 ** 3 }]])
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))

    const { restartModel } = await import("./models.js")
    const res = await restartModel("a")
    expect(res.entry.slug).toBe("a")
    expect(buildStartPreflightMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { discountBytes: 4 * 1024 ** 3 }
    )
    expect(restart).toHaveBeenCalled()
  })

  it("deleteModelFromDisk refuses to remove MLX snapshot outside HF cache", async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "outside-hf-"))
    const outsideFile = path.join(tmp, "weights.safetensors")
    fs.writeFileSync(outsideFile, "data")

    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({ ...entry(), path: outsideFile, runtime: "mlx" as const }),
      removeModel: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { list: () => [] }
    }))

    const { deleteModelFromDisk } = await import("./models.js")
    expect(() => deleteModelFromDisk("a")).toThrow("refusing to remove snapshot outside HF cache")
  })

  it("deleteModelFromDisk removes single-file GGUF and cleans empty snapshot directory", async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "hf-gguf-"))
    const snapshotDir = path.join(tmp, "snapshots", "rev1")
    fs.mkdirSync(snapshotDir, { recursive: true })
    const ggufFile = path.join(snapshotDir, "model.gguf")
    fs.writeFileSync(ggufFile, "gguf-data")

    const removeModel = vi.fn(() => true)
    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          modelDirs: { ...real.DEFAULT_CONFIG.modelDirs, llama: tmp }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({
        ...entry(),
        runtime: "llama.cpp" as const,
        path: ggufFile,
        source: { type: "hf" as const, repo: "org/repo", file: "model.gguf" }
      }),
      removeModel
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { list: () => [] }
    }))

    const { deleteModelFromDisk } = await import("./models.js")
    const deleted = deleteModelFromDisk("a")
    expect(deleted.path).toBe(ggufFile)
    expect(fs.existsSync(ggufFile)).toBe(false)
    expect(fs.existsSync(snapshotDir)).toBe(false)
    expect(removeModel).toHaveBeenCalledWith("mlx-community/A")
  })

  it("scanModelsAndReport delegates to ingestDiscovered and syncs pi when models change", async () => {
    const ingestDiscovered = vi.fn(() => ({ added: [entry()], updatedPath: [], unchanged: 1 }))
    const syncPi = vi.fn()
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))
    const { scanModelsAndReport } = await import("./models.js")
    expect(scanModelsAndReport()).toEqual({ added: [entry()], updatedPath: [], unchanged: 1 })
    expect(ingestDiscovered).toHaveBeenCalled()
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("scanModelsAndReport skips syncPi when nothing was added or path-updated", async () => {
    const ingestDiscovered = vi.fn(() => ({ added: [], updatedPath: [], unchanged: 2 }))
    const syncPi = vi.fn()
    vi.doMock("../discovery/ingest.js", () => ({ ingestDiscovered }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))
    const { scanModelsAndReport } = await import("./models.js")
    expect(scanModelsAndReport()).toEqual({ added: [], updatedPath: [], unchanged: 2 })
    expect(syncPi).not.toHaveBeenCalled()
  })

  it("pullModel delegates to pull and syncs pi", async () => {
    const pull = vi.fn(async () => ({ success: true, repo: "test/repo" }))
    const syncPi = vi.fn()
    vi.doMock("../pull/hf.js", () => ({ pull }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))
    const { pullModel } = await import("./models.js")
    const res = await pullModel({ repo: "test/repo" } as any)
    expect(res).toEqual({ success: true, repo: "test/repo" })
    expect(pull).toHaveBeenCalledWith({ repo: "test/repo" })
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("startModel throws when model is unknown", async () => {
    vi.doMock("../registry/index.js", () => ({ getModel: () => undefined }))
    const { startModel } = await import("./models.js")
    await expect(startModel("missing")).rejects.toThrow("unknown model: missing")
  })

  it("startModel calculates discountBytes when policy evicts existing running models", async () => {
    const start = vi.fn(async () => ({
      id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
      pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
    }))
    const runningInst = {
      id: "mlx-community/B", slug: "b", runtime: "mlx" as const, port: 8082,
      pid: 456, startedAt: 0, status: "running" as const, logFile: "/tmp/b.log"
    }
    const buildStartPreflightMock = vi.fn(() => ({
      currentUsedGiB: 8, projectedUsedGiB: 10, machineTotalGiB: 16, estimatedFootprintGiB: 4,
      shouldWarn: false, shouldStrongWarn: false
    }))
    vi.doMock("./preflight.js", () => ({ buildStartPreflight: buildStartPreflightMock }))
    vi.doMock("../supervisor/policies.js", () => ({
      decide: () => ({ stopBeforeStart: ["mlx-community/B"], allow: true })
    }))
    vi.doMock("../supervisor/metrics.js", () => ({
      sampleProcessStats: () => new Map([[456, { pid: 456, cpuPct: 0, rssBytes: 2 * 1024 ** 3 }]])
    }))
    vi.doMock("../registry/index.js", () => ({ getModel: () => entry() }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { start, stop: vi.fn(), stopAll: vi.fn(), list: () => [runningInst] }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))

    const { startModel } = await import("./models.js")
    const res = await startModel("a")
    expect(buildStartPreflightMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { discountBytes: 2 * 1024 ** 3 }
    )
    expect(res.instance?.pid).toBe(123)
  })

  it("startModel returns warned when preflight warns and confirm is false", async () => {
    const start = vi.fn()
    vi.doMock("./preflight.js", () => ({
      buildStartPreflight: () => ({
        currentUsedGiB: 14, projectedUsedGiB: 16, machineTotalGiB: 16, estimatedFootprintGiB: 4,
        shouldWarn: true, shouldStrongWarn: false
      })
    }))
    vi.doMock("../registry/index.js", () => ({ getModel: () => entry() }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { start, list: () => [] }
    }))

    const { startModel } = await import("./models.js")
    const res = await startModel("a")
    expect(res.warned).toBe(true)
    expect(res.instance).toBeUndefined()
    expect(start).not.toHaveBeenCalled()
  })

  it("restartModel returns warned when preflight warns and confirm is false", async () => {
    const restart = vi.fn()
    vi.doMock("./preflight.js", () => ({
      buildStartPreflight: () => ({
        currentUsedGiB: 14, projectedUsedGiB: 16, machineTotalGiB: 16, estimatedFootprintGiB: 4,
        shouldWarn: true, shouldStrongWarn: false
      })
    }))
    vi.doMock("../registry/index.js", () => ({ getModel: () => entry() }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: { restart, list: () => [] }
    }))

    const { restartModel } = await import("./models.js")
    const res = await restartModel("a")
    expect(res.warned).toBe(true)
    expect(res.instance).toBeUndefined()
    expect(restart).not.toHaveBeenCalled()
  })

  it("setPublished throws when model is unknown", async () => {
    vi.doMock("../registry/index.js", () => ({ setModelPublish: () => null }))
    const { setPublished } = await import("./models.js")
    expect(() => setPublished("missing", true)).toThrow("unknown model: missing")
  })

  it("setFlavor updates flavor and syncs pi", async () => {
    const setModelFlavor = vi.fn((_id: string, flavor: any) => ({ ...entry(), mlxFlavor: flavor }))
    const syncPi = vi.fn()
    vi.doMock("../registry/index.js", () => ({ getModel: () => entry(), setModelFlavor }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi }))

    const { setFlavor } = await import("./models.js")
    const updated = setFlavor("a", "vlm")
    expect(updated.mlxFlavor).toBe("vlm")
    expect(setModelFlavor).toHaveBeenCalledWith("a", "vlm")
    expect(syncPi).toHaveBeenCalledWith({ instances: [] })
  })

  it("setFlavor throws when model is unknown", async () => {
    vi.doMock("../registry/index.js", () => ({ getModel: () => null, setModelFlavor: () => null }))
    const { setFlavor } = await import("./models.js")
    expect(() => setFlavor("missing", "lm")).toThrow("unknown model: missing")
  })

  it("setFlavor throws for non-mlx entries", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({ ...entry(), runtime: "llama.cpp" as const }),
      setModelFlavor: () => null
    }))
    const { setFlavor } = await import("./models.js")
    expect(() => setFlavor("a", "vlm")).toThrow("flavor only applies to mlx entries")
  })

  it("setFormula throws when model is unknown", async () => {
    vi.doMock("../registry/index.js", () => ({ setModelFormula: () => null }))
    const { setFormula } = await import("./models.js")
    expect(() => setFormula("missing", undefined)).toThrow("unknown model: missing")
  })

  it("deleteModelFromDisk throws when model is unknown", async () => {
    vi.doMock("../registry/index.js", () => ({ getModel: () => null }))
    const { deleteModelFromDisk } = await import("./models.js")
    expect(() => deleteModelFromDisk("missing")).toThrow("unknown model: missing")
  })

  it("deleteModelFromDisk throws when removeModel fails", async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "delete-fail-"))
    const file = path.join(tmp, "m.gguf")
    fs.writeFileSync(file, "content")
    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({ ...entry(), path: file, source: { type: "local" as const } }),
      removeModel: () => false
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    const { deleteModelFromDisk } = await import("./models.js")
    expect(() => deleteModelFromDisk("a")).toThrow("unknown model: mlx-community/A")
  })

  it("deleteModelFromDisk handles MLX path in HF hub that does not start with models--", async () => {
    const hubDir = path.join(os.homedir(), ".cache", "huggingface", "hub")
    const directDir = path.join(hubDir, "custom-mlx-dir")
    fs.mkdirSync(directDir, { recursive: true })
    fs.writeFileSync(path.join(directDir, "config.json"), "{}")

    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({ ...entry(), path: directDir }),
      removeModel: () => true
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))
    vi.doUnmock("../config/index.js")

    const { deleteModelFromDisk } = await import("./models.js")
    const deleted = deleteModelFromDisk("a")
    expect(deleted.path).toBe(directDir)
    expect(fs.existsSync(directDir)).toBe(false)
  })

  it("deleteModelFromDisk unlinks symlinked GGUF files in HF cache without deleting shared blobs", async () => {
    const hubDir = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "hf-symlink-"))
    const blobDir = path.join(hubDir, "blobs")
    const snapDir = path.join(hubDir, "test-snaps")
    fs.mkdirSync(blobDir, { recursive: true })
    fs.mkdirSync(snapDir, { recursive: true })
    const realBlob = path.join(blobDir, "blob123")
    fs.writeFileSync(realBlob, "binary-data")
    const symlinkFile = path.join(snapDir, "model.gguf")
    fs.symlinkSync(realBlob, symlinkFile)

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          modelDirs: { ...real.DEFAULT_CONFIG.modelDirs, mlx: hubDir }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({
        ...entry(),
        runtime: "llama.cpp" as const,
        path: symlinkFile,
        source: { type: "hf" as const, repo: "org/repo", file: "model.gguf" }
      }),
      removeModel: () => true
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))

    const { deleteModelFromDisk } = await import("./models.js")
    deleteModelFromDisk("a")
    expect(fs.existsSync(symlinkFile)).toBe(false)
    expect(fs.existsSync(realBlob)).toBe(true)
  })

  it("deleteModelFromDisk throws when HF entry has no file and is not MLX", async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "hf-nofile-"))
    const dummyDir = path.join(tmp, "dummy")
    fs.mkdirSync(dummyDir, { recursive: true })

    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({
        ...entry(),
        runtime: "llama.cpp" as const,
        path: dummyDir,
        source: { type: "hf" as const, repo: "org/repo" }
      }),
      removeModel: () => true
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))

    const { deleteModelFromDisk } = await import("./models.js")
    expect(() => deleteModelFromDisk("a")).toThrow("could not remove files from disk for a")
  })

  it("deleteModelFromDisk removes all sibling shards of a split GGUF model", async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "delete-shards-"))
    const shard1 = path.join(tmp, "Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf")
    const shard2 = path.join(tmp, "Qwen4-35B-A3B-UD-IQ2_S-00002-of-00002.gguf")
    fs.writeFileSync(shard1, "part1")
    fs.writeFileSync(shard2, "part2")

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          modelDirs: { ...real.DEFAULT_CONFIG.modelDirs, llama: tmp }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({
        ...entry(),
        runtime: "llama.cpp" as const,
        path: shard1,
        source: {
          type: "hf" as const,
          repo: "unsloth/Qwen4-35B-A3B-GGUF",
          file: "Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf"
        }
      }),
      removeModel: () => true
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))

    const { deleteModelFromDisk } = await import("./models.js")
    deleteModelFromDisk("a")
    expect(fs.existsSync(shard1)).toBe(false)
    expect(fs.existsSync(shard2)).toBe(false)
  })

  it("deleteModelFromDisk refuses to remove HF GGUF outside allowed model directories", async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "outside-gguf-"))
    const outsideFile = path.join(tmp, "escape.gguf")
    fs.writeFileSync(outsideFile, "data")

    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({
        ...entry(),
        runtime: "llama.cpp" as const,
        path: outsideFile,
        source: { type: "hf" as const, repo: "org/repo", file: "escape.gguf" }
      }),
      removeModel: vi.fn()
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doUnmock("../config/index.js")

    const { deleteModelFromDisk } = await import("./models.js")
    expect(() => deleteModelFromDisk("a")).toThrow("refusing to remove model outside allowed model directories")
    expect(fs.existsSync(outsideFile)).toBe(true)
  })

  it("deleteModelFromDisk unlinks local symlinks without deleting their target", async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "local-symlink-"))
    const realTarget = path.join(tmp, "precious.gguf")
    const linkPath = path.join(tmp, "link.gguf")
    fs.writeFileSync(realTarget, "keep-me")
    fs.symlinkSync(realTarget, linkPath)

    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({
        ...entry(),
        runtime: "llama.cpp" as const,
        path: linkPath,
        source: { type: "local" as const }
      }),
      removeModel: () => true
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))

    const { deleteModelFromDisk } = await import("./models.js")
    deleteModelFromDisk("a")
    expect(fs.existsSync(linkPath)).toBe(false)
    expect(fs.existsSync(realTarget)).toBe(true)
  })

  it("deleteModelFromDisk preserves sibling snapshots in an MLX models-- directory", async () => {
    const hubDir = fs.mkdtempSync(path.join(process.env.ATHANOR_HOME!, "mlx-multi-snap-"))
    const modelRepoDir = path.join(hubDir, "models--mlx-community--Multi")
    const snap1 = path.join(modelRepoDir, "snapshots", "rev1")
    const snap2 = path.join(modelRepoDir, "snapshots", "rev2")
    fs.mkdirSync(snap1, { recursive: true })
    fs.mkdirSync(snap2, { recursive: true })
    fs.writeFileSync(path.join(snap1, "config.json"), "{}")
    fs.writeFileSync(path.join(snap2, "config.json"), "{}")

    vi.doMock("../config/index.js", async () => {
      const real: any = await vi.importActual("../config/index.js")
      return {
        ...real,
        loadConfig: () => ({
          ...real.DEFAULT_CONFIG,
          modelDirs: { ...real.DEFAULT_CONFIG.modelDirs, mlx: hubDir }
        })
      }
    })
    vi.doMock("../registry/index.js", () => ({
      getModel: () => ({ ...entry(), path: snap1 }),
      removeModel: () => true
    }))
    vi.doMock("../supervisor/index.js", () => ({ supervisor: { list: () => [] } }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))

    const { deleteModelFromDisk } = await import("./models.js")
    deleteModelFromDisk("a")
    expect(fs.existsSync(snap1)).toBe(false)
    expect(fs.existsSync(snap2)).toBe(true)
    expect(fs.existsSync(modelRepoDir)).toBe(true)
  })

  it("removeModelEntry refuses to remove a currently running model", async () => {
    vi.doMock("../registry/index.js", () => ({
      getModel: () => entry(),
      removeModel: vi.fn(() => true)
    }))
    vi.doMock("../supervisor/index.js", () => ({
      supervisor: {
        list: () => [{
          id: "mlx-community/A", slug: "a", runtime: "mlx" as const, port: 8081,
          pid: 123, startedAt: 0, status: "running" as const, logFile: "/tmp/a.log"
        }]
      }
    }))
    vi.doMock("../sync/pi.js", () => ({ syncPi: vi.fn() }))

    const { removeModelEntry } = await import("./models.js")
    expect(() => removeModelEntry("a")).toThrow("cannot remove model \"a\" while it is running")
  })
})
