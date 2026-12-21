import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PATHS } from "../config/index.js"
import { listModels, updateModel } from "../registry/index.js"

function reset(): void {
  try { fs.unlinkSync(PATHS.registry) } catch { /* not present */ }
  try { fs.unlinkSync(PATHS.config) } catch { /* not present */ }
}

describe("pull registry materialization", () => {
  let tmpRoot: string
  let mlxDir: string
  let llamaDir: string

  beforeEach(() => {
    reset()
    vi.resetModules()
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-pull-hf-"))
    mlxDir = path.join(tmpRoot, "mlx")
    llamaDir = path.join(tmpRoot, "llama")
    fs.mkdirSync(mlxDir, { recursive: true })
    fs.mkdirSync(llamaDir, { recursive: true })
    fs.mkdirSync(PATHS.base, { recursive: true })
    fs.writeFileSync(PATHS.config, JSON.stringify({ modelDirs: { mlx: mlxDir, llama: llamaDir } }))
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
    reset()
  })

  it("re-pull preserves slug, port, and user fields while refreshing mlx capabilities", async () => {
    const snap1 = path.join(mlxDir, "snap-1")
    const snap2 = path.join(mlxDir, "snap-2")
    fs.mkdirSync(snap1, { recursive: true })
    fs.mkdirSync(snap2, { recursive: true })

    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "mlx-community/Test-4bit" })),
      inferRuntimeFromRepo: vi.fn(() => "mlx" as const),
      listGgufFiles: vi.fn()
    }))
    vi.doMock("./download.js", () => ({
      runHfDownload: vi.fn(async () => {}),
      resolveMlxSnapshot: vi.fn(() => snap1)
    }))
    vi.doMock("../discovery/scanner.js", async (importOriginal) => {
      const actual: any = await importOriginal()
      return {
        ...actual,
        detectMlxCapabilities: vi.fn(() => [])
      }
    })

    const mod = await import("./hf.js")
    const first = await mod.pull({ repo: "mlx-community/Test-4bit" })

    updateModel(first.entry.id, {
      publish: false,
      piAlias: "custom-alias",
      tags: ["coder"],
      preset: { runtime: "mlx", mlx: { decodeConcurrency: 8 } },
      mlxFlavor: "lm"
    })

    vi.doMock("./download.js", () => ({
      runHfDownload: vi.fn(async () => {}),
      resolveMlxSnapshot: vi.fn(() => snap2)
    }))
    vi.doMock("../discovery/scanner.js", async (importOriginal) => {
      const actual: any = await importOriginal()
      return {
        ...actual,
        detectMlxCapabilities: vi.fn(() => ["vlm"])
      }
    })
    vi.resetModules()

    const mod2 = await import("./hf.js")
    const second = await mod2.pull({ repo: "mlx-community/Test-4bit" })

    expect(second.entry.slug).toBe(first.entry.slug)
    expect(second.entry.port).toBe(first.entry.port)

    const entry = listModels()[0]!
    expect(entry.path).toBe(snap2)
    expect(entry.publish).toBe(false)
    expect(entry.piAlias).toBe("custom-alias")
    expect(entry.tags).toEqual(["coder"])
    expect(entry.preset).toEqual({ runtime: "mlx", mlx: { decodeConcurrency: 8 } })
    expect(entry.mlxFlavor).toBe("lm")
    expect(entry.mlxCapabilities).toEqual(["vlm"])
  })

  it("fails instead of materializing the HF cache root when the MLX snapshot path cannot be resolved", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "mlx-community/Test-4bit" })),
      inferRuntimeFromRepo: vi.fn(() => "mlx" as const),
      listGgufFiles: vi.fn()
    }))
    vi.doMock("./download.js", () => ({
      runHfDownload: vi.fn(async () => {}),
      resolveMlxSnapshot: vi.fn(() => null)
    }))
    vi.doMock("../discovery/scanner.js", async (importOriginal) => {
      const actual: any = await importOriginal()
      return {
        ...actual,
        detectMlxCapabilities: vi.fn(() => [])
      }
    })

    const mod = await import("./hf.js")
    await expect(mod.pull({ repo: "mlx-community/Test-4bit" }))
      .rejects.toThrow("could not resolve its local HF snapshot path")
    expect(listModels()).toEqual([])
  })

  it("uses the concrete downloaded MLX snapshot path instead of falling back to refs/main", async () => {
    const revSnap = path.join(mlxDir, "revision-snap")
    const mainSnap = path.join(mlxDir, "main-snap")
    fs.mkdirSync(revSnap, { recursive: true })
    fs.mkdirSync(mainSnap, { recursive: true })

    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "mlx-community/Test-4bit" })),
      inferRuntimeFromRepo: vi.fn(() => "mlx" as const),
      listGgufFiles: vi.fn()
    }))
    vi.doMock("./download.js", () => ({
      runHfDownload: vi.fn(async () => revSnap),
      resolveMlxSnapshot: vi.fn(() => mainSnap)
    }))
    vi.doMock("../discovery/scanner.js", async (importOriginal) => {
      const actual: any = await importOriginal()
      return {
        ...actual,
        detectMlxCapabilities: vi.fn(() => [])
      }
    })

    const mod = await import("./hf.js")
    const pulled = await mod.pull({ repo: "mlx-community/Test-4bit", revision: "refs/pr/7" })

    expect(pulled.entry.path).toBe(revSnap)
  })

  it("throws error when runtime cannot be inferred", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "unknown/Repo" })),
      inferRuntimeFromRepo: vi.fn(() => null),
      listGgufFiles: vi.fn()
    }))

    const mod = await import("./hf.js")
    await expect(mod.pull({ repo: "unknown/Repo" }))
      .rejects.toThrow(/Could not infer runtime for unknown\/Repo/)
  })

  it("infers llama.cpp when --file ends with .gguf even if inferRuntimeFromRepo returns null", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({
        id: "unknown/Repo",
        siblings: [{ rfilename: "custom.gguf" }]
      })),
      inferRuntimeFromRepo: vi.fn(() => null),
      listGgufFiles: vi.fn(() => [{ rfilename: "custom.gguf" }])
    }))
    const runHfDownload = vi.fn(async (opts: { localDir: string; file?: string }) => {
      const target = path.join(opts.localDir, opts.file!)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, "gguf")
      return opts.localDir
    })
    vi.doMock("./download.js", () => ({
      runHfDownload,
      resolveMlxSnapshot: vi.fn()
    }))

    const mod = await import("./hf.js")
    const pulled = await mod.pull({ repo: "unknown/Repo", file: "custom.gguf" })
    expect(pulled.entry.runtime).toBe("llama.cpp")
    expect(pulled.entry.id).toBe("unknown/Repo:custom.gguf")
  })

  it("rejects --file when siblings list does not contain it", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({
        id: "author/Llama-GGUF",
        siblings: [{ rfilename: "real-model.gguf" }]
      })),
      inferRuntimeFromRepo: vi.fn(() => "llama.cpp" as const),
      listGgufFiles: vi.fn(() => [{ rfilename: "real-model.gguf" }])
    }))
    const runHfDownload = vi.fn()
    vi.doMock("./download.js", () => ({
      runHfDownload,
      resolveMlxSnapshot: vi.fn()
    }))

    const mod = await import("./hf.js")
    await expect(mod.pull({ repo: "author/Llama-GGUF", file: "missing.gguf" }))
      .rejects.toThrow(/File "missing\.gguf" was not found in author\/Llama-GGUF/)
    expect(runHfDownload).not.toHaveBeenCalled()
    expect(listModels()).toEqual([])
  })

  it("refuses to materialize registry entry when downloaded file does not exist on disk", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "author/Llama-GGUF" })),
      inferRuntimeFromRepo: vi.fn(() => "llama.cpp" as const),
      listGgufFiles: vi.fn(() => [{ rfilename: "ghost.gguf" }])
    }))
    vi.doMock("./download.js", () => ({
      runHfDownload: vi.fn(async () => llamaDir),
      resolveMlxSnapshot: vi.fn()
    }))

    const mod = await import("./hf.js")
    await expect(mod.pull({ repo: "author/Llama-GGUF" }))
      .rejects.toThrow(/expected path does not exist on disk/)
    expect(listModels()).toEqual([])
  })

  it("auto-picks single GGUF file when --file is omitted", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "author/Llama-GGUF" })),
      inferRuntimeFromRepo: vi.fn(() => "llama.cpp" as const),
      listGgufFiles: vi.fn(() => [{ rfilename: "single-model.gguf" }])
    }))
    const runHfDownload = vi.fn(async (opts: { localDir: string; file?: string }) => {
      const target = path.join(opts.localDir, opts.file!)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, "gguf")
      return target
    })
    vi.doMock("./download.js", () => ({
      runHfDownload,
      resolveMlxSnapshot: vi.fn()
    }))

    const mod = await import("./hf.js")
    const pulled = await mod.pull({ repo: "author/Llama-GGUF" })

    expect(pulled.entry.runtime).toBe("llama.cpp")
    expect(runHfDownload).toHaveBeenCalledWith(expect.objectContaining({
      file: "single-model.gguf"
    }))
  })

  it("throws error listing available files when multiple GGUFs exist and --file is omitted", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "author/Multi-GGUF" })),
      inferRuntimeFromRepo: vi.fn(() => "llama.cpp" as const),
      listGgufFiles: vi.fn(() => [
        { rfilename: "model-q4.gguf" },
        { rfilename: "model-q8.gguf" }
      ])
    }))

    const mod = await import("./hf.js")
    await expect(mod.pull({ repo: "author/Multi-GGUF" }))
      .rejects.toThrow(/Multiple GGUF files in author\/Multi-GGUF; specify --file <name\.gguf>\. Available: model-q4\.gguf, model-q8\.gguf/)
  })

  it("pulls all sibling shards for split GGUFs and optional mmproj when requested", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "unsloth/Qwen4-35B-A3B-GGUF" })),
      inferRuntimeFromRepo: vi.fn(() => "llama.cpp" as const),
      listGgufFiles: vi.fn(() => [
        { rfilename: "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf" },
        { rfilename: "Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf" },
        { rfilename: "mmproj-BF16.gguf" }
      ])
    }))
    const runHfDownload = vi.fn(async (opts: { localDir: string; allowPatterns?: string[] }) => {
      for (const f of opts.allowPatterns ?? []) {
        const target = path.join(opts.localDir, f)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, "gguf")
      }
      return opts.localDir
    })
    vi.doMock("./download.js", () => ({
      runHfDownload,
      resolveMlxSnapshot: vi.fn()
    }))

    const mod = await import("./hf.js")
    const pulled = await mod.pull({ repo: "unsloth/Qwen4-35B-A3B-GGUF", mmproj: true })

    expect(pulled.entry.id).toBe("unsloth/Qwen4-35B-A3B-GGUF:Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf")
    expect(runHfDownload).toHaveBeenCalledWith(expect.objectContaining({
      file: "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf",
      allowPatterns: [
        "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf",
        "Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf",
        "mmproj-BF16.gguf"
      ]
    }))
  })

  it("groups and pulls 4-digit GGUF shards without colliding different totals", async () => {
    vi.doMock("./api.js", async (importOriginal) => {
      const actual: any = await importOriginal()
      return {
        ...actual,
        fetchRepoInfo: vi.fn(async () => ({ id: "author/FourDigit-GGUF" })),
        inferRuntimeFromRepo: vi.fn(() => "llama.cpp" as const),
        listGgufFiles: vi.fn(() => [
          { rfilename: "Model-Q4_K_M-0001-of-0002.gguf" },
          { rfilename: "Model-Q4_K_M-0002-of-0002.gguf" }
        ])
      }
    })
    const runHfDownload = vi.fn(async (opts: { localDir: string; allowPatterns?: string[] }) => {
      for (const f of opts.allowPatterns ?? []) {
        const target = path.join(opts.localDir, f)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, "gguf")
      }
      return opts.localDir
    })
    vi.doMock("./download.js", () => ({
      runHfDownload,
      resolveMlxSnapshot: vi.fn()
    }))

    const mod = await import("./hf.js")
    const pulled = await mod.pull({ repo: "author/FourDigit-GGUF" })

    expect(pulled.entry.id).toBe("author/FourDigit-GGUF:Model-Q4_K_M-0001-of-0002.gguf")
    expect(runHfDownload).toHaveBeenCalledWith(expect.objectContaining({
      file: "Model-Q4_K_M-0001-of-0002.gguf",
      allowPatterns: [
        "Model-Q4_K_M-0001-of-0002.gguf",
        "Model-Q4_K_M-0002-of-0002.gguf"
      ]
    }))
  })

  it("rejects invalid repo ids and traversal file arguments before fetching", async () => {
    const fetchRepoInfo = vi.fn()
    vi.doMock("./api.js", async (importOriginal) => {
      const actual: any = await importOriginal()
      return {
        ...actual,
        fetchRepoInfo
      }
    })

    const mod = await import("./hf.js")
    await expect(mod.pull({ repo: "../escape" })).rejects.toThrow(/Invalid Hugging Face repo id/)
    await expect(mod.pull({ repo: "a/b/c" })).rejects.toThrow(/Invalid Hugging Face repo id/)
    await expect(mod.pull({ repo: "org/repo", file: "../../etc/passwd" })).rejects.toThrow(/Invalid file path/)
    expect(fetchRepoInfo).not.toHaveBeenCalled()
  })
})

