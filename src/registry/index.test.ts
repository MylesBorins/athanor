import * as fs from "fs"
import { beforeEach, describe, expect, it } from "vitest"
import { PATHS } from "../config/index.js"
import { deduplicateRegistry, listModels, loadRegistry } from "./index.js"
import {
  isSecondaryGgufShard,
  listGgufShardPaths,
  parseGgufShardFile
} from "./gguf-shards.js"
import type { ModelEntry } from "../types/index.js"

function reset(): void {
  try { fs.unlinkSync(PATHS.registry) } catch { /* not present */ }
}

function writeRegistry(models: ModelEntry[]): void {
  fs.mkdirSync(PATHS.base, { recursive: true })
  fs.writeFileSync(PATHS.registry, JSON.stringify({ version: 1, models }, null, 2))
}

describe("deduplicateRegistry", () => {
  beforeEach(reset)

  it("merges entries sharing a path, preferring hf source and preserving user fields", () => {
    writeRegistry([
      {
        id: "unsloth/Qwen3.6-27B-GGUF:Qwen3.6-27B-Q4_K_M.gguf",
        slug: "qwen3-6-27b-gguf-qwen3-6-27b-q4-k-m",
        path: "/models/unsloth--Qwen3.6-27B-GGUF/Qwen3.6-27B-Q4_K_M.gguf",
        runtime: "llama.cpp",
        source: { type: "hf", repo: "unsloth/Qwen3.6-27B-GGUF", file: "Qwen3.6-27B-Q4_K_M.gguf" },
        port: 8081,
        publish: true,
        piAlias: "qwen3-6-27b-gguf-qwen3-6-27b-q4-k-m",
        addedAt: 1
      },
      {
        id: "/models/unsloth--Qwen3.6-27B-GGUF/Qwen3.6-27B-Q4_K_M.gguf",
        slug: "qwen3-6-27b-q4-k-m",
        path: "/models/unsloth--Qwen3.6-27B-GGUF/Qwen3.6-27B-Q4_K_M.gguf",
        runtime: "llama.cpp",
        source: { type: "local" },
        port: 8082,
        publish: false,
        piAlias: "custom-alias",
        tags: ["coder"],
        preset: { runtime: "llama.cpp", llama: { ctxSize: 8192 } },
        sizeBytes: 15_000_000_000,
        quantization: "Q4_K_M",
        addedAt: 2
      }
    ])

    deduplicateRegistry()
    const models = listModels()
    expect(models).toHaveLength(1)
    const entry = models[0]!
    expect(entry.port).toBe(8081)
    expect(entry.slug).toBe("qwen3-6-27b-gguf-qwen3-6-27b-q4-k-m")
    expect(entry.source.type).toBe("hf")
    expect(entry.publish).toBe(false)
    expect(entry.piAlias).toBe("custom-alias")
    expect(entry.tags).toEqual(["coder"])
    expect(entry.preset).toEqual({ runtime: "llama.cpp", llama: { ctxSize: 8192 } })
    expect(entry.sizeBytes).toBe(15_000_000_000)
    expect(entry.quantization).toBe("Q4_K_M")
  })

  it("upgrades only true HF cache GGUF paths to hf source on load", () => {
    writeRegistry([
      {
        id: "/Users/me/.cache/huggingface/hub/models--unsloth--Qwen3.6-27B-GGUF/snapshots/abc123/Qwen3.6-27B-Q4_K_M.gguf",
        slug: "qwen3-6-27b-q4-k-m",
        path: "/Users/me/.cache/huggingface/hub/models--unsloth--Qwen3.6-27B-GGUF/snapshots/abc123/Qwen3.6-27B-Q4_K_M.gguf",
        runtime: "llama.cpp",
        source: { type: "local" },
        port: 8081,
        publish: true,
        addedAt: 1
      }
    ])

    deduplicateRegistry()
    const entry = listModels()[0]!
    expect(entry.source.type).toBe("hf")
    expect((entry.source as { type: "hf"; repo: string }).repo).toBe("unsloth/Qwen3.6-27B-GGUF")
    expect(entry.id).toBe("unsloth/Qwen3.6-27B-GGUF:Qwen3.6-27B-Q4_K_M.gguf")
  })

  it("does not upgrade ordinary org--repo local folders to hf source", () => {
    writeRegistry([
      {
        id: "/models/unsloth--Qwen3.6-27B-GGUF/Qwen3.6-27B-Q4_K_M.gguf",
        slug: "qwen3-6-27b-q4-k-m",
        path: "/models/unsloth--Qwen3.6-27B-GGUF/Qwen3.6-27B-Q4_K_M.gguf",
        runtime: "llama.cpp",
        source: { type: "local" },
        port: 8081,
        publish: true,
        addedAt: 1
      }
    ])

    deduplicateRegistry()
    const entry = listModels()[0]!
    expect(entry.source.type).toBe("local")
    expect(entry.id).toBe("/models/unsloth--Qwen3.6-27B-GGUF/Qwen3.6-27B-Q4_K_M.gguf")
  })

  it("prunes secondary split-GGUF shard entries while keeping the primary shard intact", () => {
    writeRegistry([
      {
        id: "unsloth/Qwen4-35B-A3B-GGUF:Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf",
        slug: "qwen4-35b-a3b-gguf-qwen4-35b-a3b-ud-iq2-s-00001-of-00002",
        path: "/models/unsloth--Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf",
        runtime: "llama.cpp",
        source: {
          type: "hf",
          repo: "unsloth/Qwen4-35B-A3B-GGUF",
          file: "Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf"
        },
        port: 40880,
        publish: true,
        addedAt: 1
      },
      {
        id: "/models/unsloth--Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-IQ2_S-00002-of-00002.gguf",
        slug: "qwen4-35b-a3b-ud-iq2-s-00002-of-00002",
        path: "/models/unsloth--Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-IQ2_S-00002-of-00002.gguf",
        runtime: "llama.cpp",
        source: { type: "local" },
        port: 40881,
        publish: true,
        addedAt: 2
      }
    ])

    deduplicateRegistry()
    const models = listModels()
    expect(models).toHaveLength(1)
    expect(models[0]!.id).toBe("unsloth/Qwen4-35B-A3B-GGUF:Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf")
    expect(models[0]!.port).toBe(40880)
  })

  it("upgrades nested HF cache GGUF paths to hf source on load", () => {
    writeRegistry([
      {
        id: "/Users/me/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/abc123/UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf",
        slug: "qwen4-35b-a3b-ud-iq2-s-00001-of-00002",
        path: "/Users/me/.cache/huggingface/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/abc123/UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf",
        runtime: "llama.cpp",
        source: { type: "local" },
        port: 40880,
        publish: true,
        addedAt: 1
      }
    ])

    deduplicateRegistry()
    const entry = listModels()[0]!
    expect(entry.source).toEqual({
      type: "hf",
      repo: "unsloth/Qwen4-35B-A3B-GGUF",
      file: "UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf"
    })
    expect(entry.id).toBe("unsloth/Qwen4-35B-A3B-GGUF:UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf")
  })

  it("merges mmprojPath, attention head metadata, and max lastUsedAt across duplicate entries", () => {
    writeRegistry([
      {
        id: "unsloth/Qwen4-35B-GGUF:model.gguf",
        slug: "qwen4-35b",
        path: "/models/unsloth--Qwen4-35B-GGUF/model.gguf",
        runtime: "llama.cpp",
        source: { type: "hf", repo: "unsloth/Qwen4-35B-GGUF", file: "model.gguf" },
        port: 40880,
        publish: true,
        addedAt: 1,
        lastUsedAt: 100
      },
      {
        id: "/models/unsloth--Qwen4-35B-GGUF/model.gguf",
        slug: "qwen4-35b-local",
        path: "/models/unsloth--Qwen4-35B-GGUF/model.gguf",
        runtime: "llama.cpp",
        source: { type: "local" },
        port: 40881,
        publish: true,
        addedAt: 2,
        mmprojPath: "/models/unsloth--Qwen4-35B-GGUF/mmproj-BF16.gguf",
        headCount: 40,
        kvHeadCount: 8,
        gqaRatio: 0.2,
        lastUsedAt: 500
      }
    ])

    deduplicateRegistry()
    const entry = listModels()[0]!
    expect(entry.mmprojPath).toBe("/models/unsloth--Qwen4-35B-GGUF/mmproj-BF16.gguf")
    expect(entry.headCount).toBe(40)
    expect(entry.kvHeadCount).toBe(8)
    expect(entry.gqaRatio).toBe(0.2)
    expect(entry.lastUsedAt).toBe(500)
  })

  it("does not crash loadRegistry when deduplication write-back fails on a read-only filesystem", () => {
    writeRegistry([
      {
        id: "unsloth/Model:m.gguf",
        slug: "m1",
        path: "/models/m.gguf",
        runtime: "llama.cpp",
        source: { type: "hf", repo: "unsloth/Model", file: "m.gguf" },
        port: 40880,
        publish: true,
        addedAt: 1
      },
      {
        id: "/models/m.gguf",
        slug: "m2",
        path: "/models/m.gguf",
        runtime: "llama.cpp",
        source: { type: "local" },
        port: 40881,
        publish: true,
        addedAt: 2
      }
    ])

    fs.chmodSync(PATHS.base, 0o555)
    try {
      const reg = loadRegistry()
      expect(reg.models).toHaveLength(1)
      expect(reg.models[0]!.id).toBe("unsloth/Model:m.gguf")
    } finally {
      fs.chmodSync(PATHS.base, 0o755)
    }
  })
})

describe("gguf shard helpers", () => {
  it("parses primary and secondary shards and preserves path style", () => {
    const first = parseGgufShardFile("UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf")
    expect(first).toEqual({
      prefix: "Qwen4-35B-A3B-UD-IQ2_S",
      index: 1,
      total: 2,
      width: 5,
      ext: ".gguf",
      firstShardPath: "UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf"
    })
    expect(isSecondaryGgufShard("UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf")).toBe(false)
    expect(isSecondaryGgufShard("UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00002-of-00002.gguf")).toBe(true)
    expect(isSecondaryGgufShard("Qwen4-35B-A3B-Q4_K_M.gguf")).toBe(false)
    expect(parseGgufShardFile("model-00003-of-00002.gguf")).toBeNull()
    expect(listGgufShardPaths("UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00002-of-00002.gguf")).toEqual([
      "UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf",
      "UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00002-of-00002.gguf"
    ])
  })
})
