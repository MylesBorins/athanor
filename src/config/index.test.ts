import * as fs from "fs"
import * as os from "os"
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { DEFAULT_CONFIG, expandHome, loadConfig, saveConfig, PATHS, type Config } from "./index.js"

describe("Config", () => {
  let stashed: string | null = null

  beforeEach(() => {
    if (fs.existsSync(PATHS.config)) {
      stashed = fs.readFileSync(PATHS.config, "utf8")
      fs.unlinkSync(PATHS.config)
    }
  })

  afterEach(() => {
    try { fs.unlinkSync(PATHS.config) } catch { /* not present */ }
    if (stashed !== null) {
      fs.writeFileSync(PATHS.config, stashed, "utf8")
      stashed = null
    }
  })

  describe("loadConfig defaults", () => {
    it("returns default port range", () => {
      const c = loadConfig()
      expect(c.portRange.min).toBe(40880)
      expect(c.portRange.max).toBe(40979)
    })

    it("enables pi sync by default", () => {
      expect(loadConfig().enablePiSync).toBe(true)
    })

    it("defaults supervisor policy to single-active", () => {
      expect(loadConfig().supervisor.policy).toBe("single-active")
    })

    it("defaults control api to disabled", () => {
      expect(loadConfig().controlApi.enabled).toBe(false)
    })

    it("defaults router to enabled, bound to 127.0.0.1:40879", () => {
      const r = loadConfig().router
      expect(r.enabled).toBe(true)
      expect(r.host).toBe("127.0.0.1")
      expect(r.port).toBe(40879)
      expect(r.drainTimeoutMs).toBe(30_000)
    })

    it("exposes default mlx and llama knobs", () => {
      const c = loadConfig()
      expect(c.mlx.prefillStepSize).toBe(2048)
      expect(c.mlx.promptCacheSize).toBe(65536)
      expect(c.mlx.contextWindow).toBe(65536)
      expect(c.mlx.maxTokens).toBe(4096)
      expect(c.llama.nGpuLayers).toBe(999)
      expect(c.llama.ctxSize).toBe(65536)
      expect(c.llama.batchSize).toBe(2048)
      expect(c.llama.ubatchSize).toBe(512)
    })
  })

  describe("saveConfig / round-trip", () => {
    it("persists custom values", () => {
      const custom: Config = {
        ...DEFAULT_CONFIG,
        enablePiSync: false,
        portRange: { min: 9000, max: 9010 },
        mlx: { ...DEFAULT_CONFIG.mlx, prefillStepSize: 512 },
        llama: { ...DEFAULT_CONFIG.llama, ctxSize: 8192 }
      }
      saveConfig(custom)
      const loaded = loadConfig()
      expect(loaded.enablePiSync).toBe(false)
      expect(loaded.portRange).toEqual({ min: 9000, max: 9010 })
      expect(loaded.mlx.prefillStepSize).toBe(512)
      expect(loaded.llama.ctxSize).toBe(8192)
    })

    it("merges partial user config over defaults", () => {
      fs.writeFileSync(
        PATHS.config,
        JSON.stringify({ enablePiSync: false }),
        "utf8"
      )
      const loaded = loadConfig()
      expect(loaded.enablePiSync).toBe(false)
      expect(loaded.portRange).toEqual(DEFAULT_CONFIG.portRange)
      expect(loaded.supervisor.policy).toBe("single-active")
    })

    it("does not overwrite a malformed config file with defaults", () => {
      const original = "{not-json"
      const spy = vi.spyOn(console, "error").mockImplementation(() => {})
      fs.writeFileSync(PATHS.config, original, "utf8")

      const loaded = loadConfig()

      expect(loaded).toEqual(DEFAULT_CONFIG)
      expect(fs.readFileSync(PATHS.config, "utf8")).toBe(original)
      expect(spy).toHaveBeenCalled()
      spy.mockRestore()
    })

    it("falls back per-section when nested config objects are malformed", () => {
      fs.writeFileSync(
        PATHS.config,
        JSON.stringify({
          mlx: "oops",
          router: { port: 9090 },
          enablePiSync: false
        }),
        "utf8"
      )

      const loaded = loadConfig()

      expect(loaded.enablePiSync).toBe(false)
      expect(loaded.router.port).toBe(9090)
      expect(loaded.mlx).toEqual(DEFAULT_CONFIG.mlx)
    })

    it("sanitizes invalid numeric config values back to defaults", () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {})
      fs.writeFileSync(
        PATHS.config,
        JSON.stringify({
          portRange: { min: 9005, max: 9000 },
          mlx: { promptCacheSize: -1, decodeConcurrency: 0 },
          llama: {
            ctxSize: -10,
            threads: 0,
            nGpuLayers: -1,
            parallel: 0,
            batchSize: -1,
            ubatchSize: -1,
            temp: -1,
            topP: -0.5,
            topK: -5,
            minP: -0.1,
            repeatPenalty: -1,
            presencePenalty: -1,
            frequencyPenalty: -1,
            repeatLastN: -5,
            specType: 123 as any,
            specDraftNMax: 0,
            specDraftNMin: -1,
            specDraftPSplit: -0.5,
            specDraftPMin: -0.1,
            specDraftModel: 456 as any,
            specDraftNgl: -1,
            speculativeMode: "invalid-mode" as any,
            reasoningEffort: "   "
          },
          supervisor: { maxConcurrent: 0, startupTimeoutMs: -1, healthPollIntervalMs: 0 },
          controlApi: { port: 70000 },
          router: { port: 0, drainTimeoutMs: -5 }
        }),
        "utf8"
      )
      const loaded = loadConfig()
      expect(loaded.portRange).toEqual(DEFAULT_CONFIG.portRange)
      expect(loaded.mlx.promptCacheSize).toBe(DEFAULT_CONFIG.mlx.promptCacheSize)
      expect(loaded.mlx.decodeConcurrency).toBe(DEFAULT_CONFIG.mlx.decodeConcurrency)
      expect(loaded.llama.ctxSize).toBe(DEFAULT_CONFIG.llama.ctxSize)
      expect(loaded.llama.parallel).toBe(DEFAULT_CONFIG.llama.parallel)
      expect(loaded.llama.nGpuLayers).toBe(DEFAULT_CONFIG.llama.nGpuLayers)
      expect(loaded.llama.temp).toBeUndefined()
      expect(loaded.llama.topP).toBeUndefined()
      expect(loaded.llama.topK).toBeUndefined()
      expect(loaded.llama.minP).toBeUndefined()
      expect(loaded.llama.repeatPenalty).toBeUndefined()
      expect(loaded.llama.presencePenalty).toBeUndefined()
      expect(loaded.llama.frequencyPenalty).toBeUndefined()
      expect(loaded.llama.repeatLastN).toBeUndefined()
      expect(loaded.llama.specType).toBeUndefined()
      expect(loaded.llama.specDraftNMax).toBeUndefined()
      expect(loaded.llama.specDraftNMin).toBeUndefined()
      expect(loaded.llama.specDraftPSplit).toBeUndefined()
      expect(loaded.llama.specDraftPMin).toBeUndefined()
      expect(loaded.llama.specDraftModel).toBeUndefined()
      expect(loaded.llama.specDraftNgl).toBeUndefined()
      expect(loaded.llama.speculativeMode).toBe(DEFAULT_CONFIG.llama.speculativeMode)
      expect(loaded.llama.reasoningEffort).toBeUndefined()
      expect(loaded.supervisor.maxConcurrent).toBe(DEFAULT_CONFIG.supervisor.maxConcurrent)
      expect(loaded.supervisor.startupTimeoutMs).toBe(DEFAULT_CONFIG.supervisor.startupTimeoutMs)
      expect(loaded.supervisor.healthPollIntervalMs).toBe(DEFAULT_CONFIG.supervisor.healthPollIntervalMs)
      expect(loaded.controlApi.port).toBe(DEFAULT_CONFIG.controlApi.port)
      expect(loaded.router.port).toBe(DEFAULT_CONFIG.router.port)
      expect(loaded.router.drainTimeoutMs).toBe(DEFAULT_CONFIG.router.drainTimeoutMs)
      expect(spy).toHaveBeenCalled()
      spy.mockRestore()
    })

    it("sanitizes invalid enum/string fields back to defaults", () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {})
      fs.writeFileSync(
        PATHS.config,
        JSON.stringify({
          supervisor: { policy: "bogus" },
          controlApi: { host: "" },
          router: { host: "" },
          modelDirs: { mlx: "", llama: "" },
          enablePiSync: "yes"
        }),
        "utf8"
      )
      const loaded = loadConfig()
      expect(loaded.supervisor.policy).toBe(DEFAULT_CONFIG.supervisor.policy)
      expect(loaded.controlApi.host).toBe(DEFAULT_CONFIG.controlApi.host)
      expect(loaded.router.host).toBe(DEFAULT_CONFIG.router.host)
      expect(loaded.modelDirs).toEqual(DEFAULT_CONFIG.modelDirs)
      expect(loaded.enablePiSync).toBe(DEFAULT_CONFIG.enablePiSync)
      expect(spy).toHaveBeenCalledWith("Invalid config.supervisor.policy; using default")
      expect(spy).toHaveBeenCalledWith("Invalid config.controlApi.host; using default")
      expect(spy).toHaveBeenCalledWith("Invalid config.router.host; using default")
      spy.mockRestore()
    })

    it("parses human-readable mlx.promptCacheBytes strings like '8gb' and '512mb'", () => {
      fs.writeFileSync(
        PATHS.config,
        JSON.stringify({ mlx: { promptCacheBytes: "8gb" } }),
        "utf8"
      )
      expect(loadConfig().mlx.promptCacheBytes).toBe(8 * 1024 ** 3)

      fs.writeFileSync(
        PATHS.config,
        JSON.stringify({ mlx: { promptCacheBytes: "512mb" } }),
        "utf8"
      )
      expect(loadConfig().mlx.promptCacheBytes).toBe(512 * 1024 ** 2)
    })

    it("returns a fresh clone of DEFAULT_CONFIG rather than a shared mutable reference", () => {
      const first = loadConfig()
      first.mlx.maxTokens = 1234
      first.router.port = 55555
      expect(DEFAULT_CONFIG.mlx.maxTokens).toBe(4096)
      expect(DEFAULT_CONFIG.router.port).toBe(40879)

      const spy = vi.spyOn(console, "error").mockImplementation(() => {})
      fs.writeFileSync(PATHS.config, "{bad-json", "utf8")
      const fallback = loadConfig()
      fallback.llama.ctxSize = 9999
      expect(DEFAULT_CONFIG.llama.ctxSize).toBe(65536)
      spy.mockRestore()
    })

    it("sanitizes llama cache types, cacheRam, flashAttn, and trimmed specType/specDraftModel", () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {})
      fs.writeFileSync(
        PATHS.config,
        JSON.stringify({
          llama: {
            cacheTypeK: "bogus",
            cacheTypeV: "Q8_0",
            cacheRam: -5,
            flashAttn: "maybe",
            specDraftCacheTypeK: "invalid",
            specDraftCacheTypeV: "q4_0",
            specType: "   ",
            specDraftModel: "  "
          }
        }),
        "utf8"
      )
      const loaded = loadConfig()
      expect(loaded.llama.cacheTypeK).toBeUndefined()
      expect(loaded.llama.cacheTypeV).toBe("q8_0")
      expect(loaded.llama.cacheRam).toBeUndefined()
      expect(loaded.llama.flashAttn).toBeUndefined()
      expect(loaded.llama.specDraftCacheTypeK).toBeUndefined()
      expect(loaded.llama.specDraftCacheTypeV).toBe("q4_0")
      expect(loaded.llama.specType).toBeUndefined()
      expect(loaded.llama.specDraftModel).toBeUndefined()
      spy.mockRestore()
    })

    it("expandHome only expands leading ~ or ~/ and leaves ~otheruser untouched", () => {
      expect(expandHome("~")).toBe(os.homedir())
      expect(expandHome("~/.models")).toBe(`${os.homedir()}/.models`)
      expect(expandHome("~otheruser/.models")).toBe("~otheruser/.models")
      expect(expandHome("/abs/path")).toBe("/abs/path")
    })
  })
})
