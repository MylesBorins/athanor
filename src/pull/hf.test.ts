import * as fs from "fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { PATHS } from "../config/index.js"
import { listModels, updateModel } from "../registry/index.js"

function reset(): void {
  try { fs.unlinkSync(PATHS.registry) } catch { /* not present */ }
}

describe("pull registry materialization", () => {
  beforeEach(() => {
    reset()
    vi.resetModules()
  })

  it("re-pull preserves slug, port, and user fields while refreshing mlx capabilities", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "mlx-community/Test-4bit" })),
      inferRuntimeFromRepo: vi.fn(() => "mlx" as const),
      listGgufFiles: vi.fn()
    }))
    vi.doMock("./download.js", () => ({
      runHfDownload: vi.fn(async () => {}),
      resolveMlxSnapshot: vi.fn(() => "/cache/mlx/snap-1")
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
      resolveMlxSnapshot: vi.fn(() => "/cache/mlx/snap-2")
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
    expect(entry.path).toBe("/cache/mlx/snap-2")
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
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "mlx-community/Test-4bit" })),
      inferRuntimeFromRepo: vi.fn(() => "mlx" as const),
      listGgufFiles: vi.fn()
    }))
    vi.doMock("./download.js", () => ({
      runHfDownload: vi.fn(async () => "/cache/mlx/revision-snap"),
      resolveMlxSnapshot: vi.fn(() => "/cache/mlx/main-snap")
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

    expect(pulled.entry.path).toBe("/cache/mlx/revision-snap")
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

  it("auto-picks single GGUF file when --file is omitted", async () => {
    vi.doMock("./api.js", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      fetchRepoInfo: vi.fn(async () => ({ id: "author/Llama-GGUF" })),
      inferRuntimeFromRepo: vi.fn(() => "llama.cpp" as const),
      listGgufFiles: vi.fn(() => [{ rfilename: "single-model.gguf" }])
    }))
    const runHfDownload = vi.fn(async () => "/cache/llama/single-model.gguf")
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
    const runHfDownload = vi.fn(async () => "/cache/llama/unsloth--Qwen4-35B-A3B-GGUF")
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
    const runHfDownload = vi.fn(async () => "/cache/llama/author--FourDigit-GGUF")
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

