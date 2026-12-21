import { describe, it, expect, beforeEach, afterEach } from "vitest"
import * as fs from "fs"
import * as path from "path"
import * as os from "os"
import { PATHS } from "../config/index.js"
import {
  deduplicateByPath,
  detectArchitectureFamily,
  detectMlxCapabilities,
  detectMlxMetadata,
  detectGgufMetadata,
  detectGgufMtp,
  parseOrgRepoDir,
  scanModels
} from "./scanner.js"
import type { DiscoveredModel } from "../types/index.js"

describe("discovery scanner metadata helpers", () => {
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-scanner-"))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it("detects architecture family from model type and fallback name", () => {
    expect(detectArchitectureFamily("qwen2", "ignored")).toBe("qwen")
    expect(detectArchitectureFamily(undefined, "Llama-3.2-3B-Instruct")).toBe("llama")
    expect(detectArchitectureFamily(undefined, "mystery-model")).toBeUndefined()
  })

  it("detects MLX VLM capability from vision_config", () => {
    fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ vision_config: {} }))
    expect(detectMlxCapabilities(tmp)).toEqual(["vlm"])
  })

  it("extracts MLX metadata from config and quantization config", () => {
    fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({
      model_type: "qwen2",
      max_position_embeddings: 32768,
      num_experts: 8,
      num_experts_per_tok: 2
    }))
    fs.writeFileSync(path.join(tmp, "quantization_config.json"), JSON.stringify({ bits: 4, group_size: 64 }))

    expect(detectMlxMetadata(tmp, "Qwen-model")).toEqual({
      architectureFamily: "qwen",
      trainedContextLength: 32768,
      quantization: "4-bit",
      isMoe: true,
      expertCount: 8,
      expertUsedCount: 2,
      metadataSource: "mlx_config"
    })
  })

  it("falls back to file-size-only metadata for unreadable MLX config", () => {
    expect(detectMlxMetadata(tmp, "unknown")).toEqual({ metadataSource: "file_size_only" })
  })

  it("infers GGUF metadata from filename", () => {
    const meta = detectGgufMetadata("/models/Qwen3-4B-Instruct-Q4_K_M.gguf", "Qwen3-4B-Instruct-Q4_K_M")
    expect(meta.architectureFamily).toBe("qwen")
    expect(meta.quantization).toBe("Q4_K_M")
    expect(meta.metadataSource).toBe("gguf_header")
  })

  it("does not classify generic safetensors snapshots as MLX without an MLX marker", () => {
    const snapshotDir = path.join(tmp, "models--author--plain-transformers", "snapshots", "abc123")
    fs.mkdirSync(snapshotDir, { recursive: true })
    fs.writeFileSync(path.join(snapshotDir, "config.json"), JSON.stringify({ model_type: "llama" }))
    fs.writeFileSync(path.join(snapshotDir, "model.safetensors"), "weights")

    const prevConfig = fs.existsSync(PATHS.config)
      ? fs.readFileSync(PATHS.config, "utf8")
      : null
    fs.writeFileSync(PATHS.config, JSON.stringify({
      modelDirs: { mlx: tmp, llama: path.join(tmp, "llama-empty") }
    }))

    try {
      const models = scanModels().filter(m => m.path === snapshotDir)
      expect(models).toEqual([])
    } finally {
      if (prevConfig === null) {
        try { fs.unlinkSync(PATHS.config) } catch { /* absent */ }
      } else {
        fs.writeFileSync(PATHS.config, prevConfig)
      }
    }
  })

  it("uses file-size-only metadata when GGUF quantization is unknown", () => {
    const meta = detectGgufMetadata("/models/custom-model.gguf", "custom-model")
    expect(meta.architectureFamily).toBeUndefined()
    expect(meta.quantization).toBeUndefined()
    expect(meta.metadataSource).toBe("file_size_only")
  })

  it("detects GGUF MTP capabilities from binary keywords", () => {
    const mtpFile = path.join(tmp, "mtp.gguf")
    const normalFile = path.join(tmp, "normal.gguf")

    // Mock an MTP file containing nextn_predict_layers
    const mtpBuffer = Buffer.alloc(100)
    mtpBuffer.write("nextn_predict_layers")
    fs.writeFileSync(mtpFile, mtpBuffer)

    // Mock a normal file
    const normalBuffer = Buffer.alloc(100)
    normalBuffer.write("nothing special")
    fs.writeFileSync(normalFile, normalBuffer)

    expect(detectGgufMtp(mtpFile)).toBe(true)
    expect(detectGgufMtp(normalFile)).toBe(false)
  })

  it("parseOrgRepoDir reads athanor pull directory names", () => {
    expect(parseOrgRepoDir("unsloth--Qwen3.6-27B-GGUF")).toEqual({
      org: "unsloth",
      repo: "Qwen3.6-27B-GGUF"
    })
    expect(parseOrgRepoDir("flat-name")).toBeNull()
  })

  it("scanGgufModels keeps ordinary org--repo folders as local GGUF paths", () => {
    const repoDir = path.join(tmp, "unsloth--Qwen3.6-27B-GGUF")
    fs.mkdirSync(repoDir, { recursive: true })
    const ggufPath = path.join(repoDir, "Qwen3.6-27B-Q4_K_M.gguf")
    fs.writeFileSync(ggufPath, "gguf")

    const prevConfig = fs.existsSync(PATHS.config)
      ? fs.readFileSync(PATHS.config, "utf8")
      : null
    fs.writeFileSync(PATHS.config, JSON.stringify({
      modelDirs: { mlx: path.join(tmp, "mlx-empty"), llama: tmp }
    }))

    try {
      const models = scanModels().filter(m => m.path === ggufPath)
      expect(models).toHaveLength(1)
      expect(models[0]!.source).toEqual({ type: "local" })
      expect(models[0]!.id).toBe(ggufPath)
    } finally {
      if (prevConfig === null) {
        try { fs.unlinkSync(PATHS.config) } catch { /* absent */ }
      } else {
        fs.writeFileSync(PATHS.config, prevConfig)
      }
    }
  })

  it("deduplicateByPath keeps the hf-sourced entry when paths collide", () => {
    const modelPath = path.join(tmp, "shared.gguf")
    fs.writeFileSync(modelPath, "gguf")
    const local: DiscoveredModel = {
      id: modelPath,
      name: "shared",
      path: modelPath,
      runtime: "llama.cpp",
      source: { type: "local" },
      sizeBytes: 100
    }
    const hf: DiscoveredModel = {
      id: "author/repo:shared.gguf",
      name: "shared",
      path: modelPath,
      runtime: "llama.cpp",
      source: { type: "hf", repo: "author/repo", file: "shared.gguf" },
      sizeBytes: 100
    }
    const deduped = deduplicateByPath([local, hf])
    expect(deduped).toHaveLength(1)
    expect(deduped[0]!.source.type).toBe("hf")
    expect(deduped[0]!.id).toBe("author/repo:shared.gguf")
  })

  it("extracts reasoning effort from Jinja template with list enum and default", async () => {
    const { extractReasoningEffortFromTemplate } = await import("./scanner.js")
    const template = `
      {% set reasoning_effort = reasoning_effort | default('xhigh') %}
      {% if reasoning_effort not in ['xhigh', 'medium', 'low'] %}
        {{ raise_exception('invalid reasoning_effort') }}
      {% endif %}
    `
    const extracted = extractReasoningEffortFromTemplate(template)
    expect(extracted).toEqual({
      enum: ["xhigh", "medium", "low"],
      templateDefault: "xhigh",
      athanorDefault: "medium"
    })
  })

  it("detects reasoning effort for Qwen3.8 models from filename and assigns safe default", () => {
    const meta = detectGgufMetadata("/models/Qwen3.8-27B-Instruct-Q4_K_M.gguf", "Qwen3.8-27B-Instruct-Q4_K_M")
    expect(meta.capabilities).toContain("reasoning_effort")
    expect(meta.reasoningEffort).toEqual({
      enum: ["xhigh", "medium", "low"],
      templateDefault: "xhigh",
      athanorDefault: "medium"
    })
  })

  it("detects reasoning effort from tokenizer_config.json in snapshot directory", async () => {
    const { detectReasoningEffort } = await import("./scanner.js")
    const dir = path.join(tmp, "reasoning-model")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "tokenizer_config.json"), JSON.stringify({
      chat_template: "{% set reasoning_effort = reasoning_effort | default('high') %}{% if reasoning_effort in ['low', 'high'] %}{% endif %}"
    }))

    const detected = detectReasoningEffort(dir)
    expect(detected).toEqual({
      enum: ["low", "high"],
      templateDefault: "high",
      athanorDefault: "high"
    })

    // Sibling tokenizer_config.json for a file path
    const filePath = path.join(dir, "model.gguf")
    fs.writeFileSync(filePath, "dummy")
    const detectedFromFile = detectReasoningEffort(filePath)
    expect(detectedFromFile).toEqual({
      enum: ["low", "high"],
      templateDefault: "high",
      athanorDefault: "high"
    })
  })

  it("detects reasoning effort fallback for Qwen 3.8 models", async () => {
    const { detectReasoningEffort } = await import("./scanner.js")
    const detected = detectReasoningEffort("/tmp/qwen3.8-instruct.gguf")
    expect(detected).toEqual({
      enum: ["xhigh", "medium", "low"],
      templateDefault: "xhigh",
      athanorDefault: "medium"
    })
  })

  it("getModelByPath and getRuntimeForModel find scanned model and return its runtime", async () => {
    const { getModelByPath, getRuntimeForModel } = await import("./scanner.js")
    const fakeModel = {
      id: "test",
      name: "test",
      path: "/fake/path",
      runtime: "mlx" as const,
      sizeBytes: 100,
      source: { type: "local" as const }
    }
    expect(getRuntimeForModel(fakeModel)).toBe("mlx")

    const prevConfig = fs.existsSync(PATHS.config)
      ? fs.readFileSync(PATHS.config, "utf8")
      : null
    fs.writeFileSync(PATHS.config, JSON.stringify({
      modelDirs: { mlx: path.join(tmp, "mlx-empty"), llama: path.join(tmp, "llama-empty") }
    }))

    try {
      // getModelByPath scans configured modelDirs and searches
      const found = getModelByPath("/nonexistent/model/path")
      expect(found).toBeUndefined()
    } finally {
      if (prevConfig === null) {
        try { fs.unlinkSync(PATHS.config) } catch { /* absent */ }
      } else {
        fs.writeFileSync(PATHS.config, prevConfig)
      }
    }
  })

  it("extracts MLX GQA attention heads and calculates gqaRatio", () => {
    const mlxDir = path.join(tmp, "mlx-gqa-model")
    fs.mkdirSync(mlxDir, { recursive: true })
    fs.writeFileSync(path.join(mlxDir, "config.json"), JSON.stringify({
      model_type: "llama",
      max_position_embeddings: 131072,
      num_attention_heads: 32,
      num_key_value_heads: 8,
      num_parameters: 8000000000
    }))
    const meta = detectMlxMetadata(mlxDir, "Meta-Llama-3-8B")
    expect(meta.architectureFamily).toBe("llama")
    expect(meta.trainedContextLength).toBe(131072)
    expect(meta.headCount).toBe(32)
    expect(meta.kvHeadCount).toBe(8)
    expect(meta.gqaRatio).toBe(0.25)
    expect(meta.paramCount).toBe(8000000000)
  })

  it("parses binary GGUF header metadata including architecture, GQA heads, and MoE", async () => {
    const { parseGgufHeader } = await import("./scanner.js")
    const ggufFile = path.join(tmp, "test-model.gguf")

    // Construct valid binary GGUF v3 header
    const kvs: Array<{ key: string; type: number; value: any }> = [
      { key: "general.architecture", type: 8, value: "llama" },
      { key: "llama.context_length", type: 4, value: 131072 },
      { key: "llama.attention.head_count", type: 4, value: 64 },
      { key: "llama.attention.head_count_kv", type: 4, value: 8 },
      { key: "general.parameter_count", type: 10, value: 70000000000 },
      { key: "llama.expert_count", type: 4, value: 8 },
      { key: "llama.expert_used_count", type: 4, value: 2 }
    ]

    const parts: Buffer[] = []
    const header = Buffer.alloc(24)
    header.write("GGUF", 0, "latin1")
    header.writeUInt32LE(3, 4)
    header.writeBigUInt64LE(0n, 8)
    header.writeBigUInt64LE(BigInt(kvs.length), 16)
    parts.push(header)

    for (const { key, type, value } of kvs) {
      const keyBuf = Buffer.from(key, "utf8")
      const klenBuf = Buffer.alloc(8)
      klenBuf.writeBigUInt64LE(BigInt(keyBuf.length))
      const typeBuf = Buffer.alloc(4)
      typeBuf.writeUInt32LE(type)

      let valBuf: Buffer
      if (type === 4 || type === 5) {
        valBuf = Buffer.alloc(4)
        valBuf.writeUInt32LE(value)
      } else if (type === 10 || type === 11) {
        valBuf = Buffer.alloc(8)
        valBuf.writeBigUInt64LE(BigInt(value))
      } else if (type === 8) {
        const sBuf = Buffer.from(value, "utf8")
        valBuf = Buffer.alloc(8 + sBuf.length)
        valBuf.writeBigUInt64LE(BigInt(sBuf.length), 0)
        sBuf.copy(valBuf, 8)
      } else {
        valBuf = Buffer.alloc(1)
        valBuf.writeUInt8(value)
      }
      parts.push(klenBuf, keyBuf, typeBuf, valBuf)
    }

    fs.writeFileSync(ggufFile, Buffer.concat(parts))

    const parsed = parseGgufHeader(ggufFile)
    expect(parsed.architecture).toBe("llama")
    expect(parsed.contextLength).toBe(131072)
    expect(parsed.headCount).toBe(64)
    expect(parsed.kvHeadCount).toBe(8)
    expect(parsed.gqaRatio).toBe(0.125)
    expect(parsed.paramCount).toBe(70000000000)
    expect(parsed.expertCount).toBe(8)
    expect(parsed.expertUsedCount).toBe(2)
    expect(parsed.isMoe).toBe(true)

    const meta = detectGgufMetadata(ggufFile, "test-model-Q4_K_M")
    expect(meta.architectureFamily).toBe("llama")
    expect(meta.trainedContextLength).toBe(131072)
    expect(meta.headCount).toBe(64)
    expect(meta.kvHeadCount).toBe(8)
    expect(meta.gqaRatio).toBe(0.125)
    expect(meta.isMoe).toBe(true)
    expect(meta.paramCount).toBe(70000000000)
    expect(meta.expertCount).toBe(8)
    expect(meta.expertUsedCount).toBe(2)
    expect("activeParams" in meta).toBe(false)
    expect(meta.metadataSource).toBe("gguf_header")
  })

  it("groups split GGUF shards in quant subdirectories, inherits parent-dir mmproj, and detects Engram across shards", () => {
    const repoDir = path.join(tmp, "unsloth--Qwen4-35B-A3B-GGUF")
    const quantDir = path.join(repoDir, "UD-Q4_K_XL")
    fs.mkdirSync(quantDir, { recursive: true })
    const shard1 = path.join(quantDir, "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf")
    const shard2 = path.join(quantDir, "Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf")
    const mmproj = path.join(repoDir, "mmproj-BF16.gguf")

    fs.writeFileSync(shard1, Buffer.from("nextn_predict_layers"))
    fs.writeFileSync(shard2, Buffer.from("per_layer_token_embd"))
    fs.writeFileSync(mmproj, Buffer.from("vision"))

    const prevConfig = fs.existsSync(PATHS.config)
      ? fs.readFileSync(PATHS.config, "utf8")
      : null
    fs.writeFileSync(PATHS.config, JSON.stringify({
      modelDirs: { mlx: path.join(tmp, "mlx-empty"), llama: tmp }
    }))

    try {
      const models = scanModels()
      expect(models).toHaveLength(1)
      const m = models[0]!
      expect(m.path).toBe(shard1)
      expect(m.sizeBytes).toBe(fs.statSync(shard1).size + fs.statSync(shard2).size)
      expect(m.mmprojPath).toBe(mmproj)
      expect(m.quantization).toBe("UD-Q4_K_XL")
      expect(m.capabilities).toContain("mtp")
      expect(m.capabilities).toContain("engram")
      expect(m.capabilities).toContain("reasoning_effort")
    } finally {
      if (prevConfig === null) {
        try { fs.unlinkSync(PATHS.config) } catch { /* absent */ }
      } else {
        fs.writeFileSync(PATHS.config, prevConfig)
      }
    }
  })

  it("reads nested text_config, inline quantization_config, and standalone chat_template.jinja for MLX VLM repos", async () => {
    const { detectReasoningEffort } = await import("./scanner.js")
    const mlxDir = path.join(tmp, "Qwen4-35B-A3B-MLX-4bit")
    fs.mkdirSync(mlxDir, { recursive: true })
    fs.writeFileSync(path.join(mlxDir, "config.json"), JSON.stringify({
      model_type: "qwen4_moe",
      vision_config: {},
      quantization_config: { bits: 4 },
      text_config: {
        max_position_embeddings: 1048576,
        num_experts: 128,
        num_experts_per_tok: 8,
        num_attention_heads: 32,
        num_key_value_heads: 4
      }
    }))
    fs.writeFileSync(
      path.join(mlxDir, "chat_template.jinja"),
      "{% set reasoning_effort = reasoning_effort | default('high') %}{% if reasoning_effort in ['xhigh', 'high', 'low', 'off'] %}{% endif %}"
    )

    const meta = detectMlxMetadata(mlxDir, "Qwen4-35B-A3B-MLX-4bit")
    expect(meta.architectureFamily).toBe("qwen")
    expect(meta.trainedContextLength).toBe(1048576)
    expect(meta.quantization).toBe("4-bit")
    expect(meta.isMoe).toBe(true)
    expect(meta.headCount).toBe(32)
    expect(meta.kvHeadCount).toBe(4)
    expect(meta.gqaRatio).toBe(0.125)

    expect(detectReasoningEffort(mlxDir)).toEqual({
      enum: ["xhigh", "high", "low", "off"],
      templateDefault: "high",
      athanorDefault: "high"
    })
  })

  it("groups 4-digit GGUF shards and separates shard sets with different totals", () => {
    const repoDir = path.join(tmp, "org--FourDigit-GGUF")
    fs.mkdirSync(repoDir, { recursive: true })
    const s1 = path.join(repoDir, "Model-Q4_K_M-0001-of-0002.gguf")
    const s2 = path.join(repoDir, "Model-Q4_K_M-0002-of-0002.gguf")
    fs.writeFileSync(s1, Buffer.from("shard-one"))
    fs.writeFileSync(s2, Buffer.from("shard-two-extra"))

    const prevConfig = fs.existsSync(PATHS.config)
      ? fs.readFileSync(PATHS.config, "utf8")
      : null
    fs.writeFileSync(PATHS.config, JSON.stringify({
      modelDirs: { mlx: path.join(tmp, "mlx-empty"), llama: tmp }
    }))

    try {
      const models = scanModels()
      expect(models).toHaveLength(1)
      expect(models[0]!.path).toBe(s1)
      expect(models[0]!.sizeBytes).toBe(fs.statSync(s1).size + fs.statSync(s2).size)
    } finally {
      if (prevConfig === null) {
        try { fs.unlinkSync(PATHS.config) } catch { /* absent */ }
      } else {
        fs.writeFileSync(PATHS.config, prevConfig)
      }
    }
  })

  it("parseGgufHeader skips string arrays >256 KiB via cursor and reads signed integers accurately", async () => {
    const { parseGgufHeader } = await import("./scanner.js")
    const ggufFile = path.join(tmp, "large-header.gguf")

    const encodeKey = (key: string): Buffer => {
      const kb = Buffer.from(key, "utf8")
      const lb = Buffer.alloc(8)
      lb.writeBigUInt64LE(BigInt(kb.length))
      return Buffer.concat([lb, kb])
    }
    const encodeU32 = (v: number): Buffer => {
      const b = Buffer.alloc(4)
      b.writeUInt32LE(v)
      return b
    }
    const encodeStr = (s: string): Buffer => {
      const sb = Buffer.from(s, "utf8")
      const lb = Buffer.alloc(8)
      lb.writeBigUInt64LE(BigInt(sb.length))
      return Buffer.concat([lb, sb])
    }

    // Build a string array > 300 KiB (e.g. 2000 tokens of 160 bytes each = ~336 KiB)
    const tokenCount = 2000
    const tokenBytes = Buffer.alloc(160, 0x61) // "aaa..."
    const tokenLenBuf = Buffer.alloc(8)
    tokenLenBuf.writeBigUInt64LE(BigInt(tokenBytes.length))
    const tokenEntry = Buffer.concat([tokenLenBuf, tokenBytes])
    const arrCountBuf = Buffer.alloc(8)
    arrCountBuf.writeBigUInt64LE(BigInt(tokenCount))
    const tokensKv = Buffer.concat([
      encodeKey("tokenizer.ggml.tokens"),
      encodeU32(9), // ARRAY
      encodeU32(8), // STRING items
      arrCountBuf,
      ...Array.from({ length: tokenCount }, () => tokenEntry)
    ])

    // Negative signed values for types 1 (INT8), 3 (INT16), 5 (INT32), 11 (INT64)
    const i8Val = Buffer.alloc(1); i8Val.writeInt8(-3)
    const i16Val = Buffer.alloc(2); i16Val.writeInt16LE(-120)
    const i32Val = Buffer.alloc(4); i32Val.writeInt32LE(-4096)
    const i64Val = Buffer.alloc(8); i64Val.writeBigInt64LE(-5000000000n)

    const kvEntries: Buffer[] = [
      tokensKv,
      Buffer.concat([encodeKey("general.architecture"), encodeU32(8), encodeStr("qwen2")]),
      Buffer.concat([encodeKey("qwen2.context_length"), encodeU32(4), encodeU32(131072)]),
      Buffer.concat([encodeKey("qwen2.attention.head_count"), encodeU32(4), encodeU32(32)]),
      Buffer.concat([encodeKey("qwen2.attention.head_count_kv"), encodeU32(4), encodeU32(8)]),
      Buffer.concat([encodeKey("qwen2.expert_count"), encodeU32(1), i8Val]),
      Buffer.concat([encodeKey("qwen2.expert_used_count"), encodeU32(3), i16Val]),
      Buffer.concat([encodeKey("general.parameter_count"), encodeU32(11), i64Val]),
      // Also verify INT32 negative doesn't break cursor or wrap to unsigned
      Buffer.concat([encodeKey("custom.neg32"), encodeU32(5), i32Val])
    ]

    const header = Buffer.alloc(24)
    header.write("GGUF", 0, "latin1")
    header.writeUInt32LE(3, 4)
    header.writeBigUInt64LE(0n, 8)
    header.writeBigUInt64LE(BigInt(kvEntries.length), 16)

    fs.writeFileSync(ggufFile, Buffer.concat([header, ...kvEntries]))

    const parsed = parseGgufHeader(ggufFile)
    expect(parsed.architecture).toBe("qwen2")
    expect(parsed.contextLength).toBe(131072)
    expect(parsed.headCount).toBe(32)
    expect(parsed.kvHeadCount).toBe(8)
    expect(parsed.gqaRatio).toBe(0.25)
    expect(parsed.expertCount).toBe(-3)
    expect(parsed.isMoe).toBe(false)
    expect(parsed.expertUsedCount).toBe(-120)
    expect(parsed.paramCount).toBe(-5000000000)
  })

  it("does not flag MLX models with vision_config: null or false as VLM", () => {
    fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ model_type: "llama", vision_config: null }))
    expect(detectMlxCapabilities(tmp)).toEqual([])

    fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ model_type: "llama", vision_config: false }))
    expect(detectMlxCapabilities(tmp)).toEqual([])

    fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ model_type: "llama", vision_config: { hidden_size: 1024 } }))
    expect(detectMlxCapabilities(tmp)).toEqual(["vlm"])
  })

  it("handles empty or traversal refs/main and isolates unreadable repos during scanModels", () => {
    // 1. Repo with empty refs/main should fall back to valid snapshot dir (not return snapshots/)
    const emptyRefRepo = path.join(tmp, "models--mlx-community--EmptyRef-4bit")
    const emptyRefSnap = path.join(emptyRefRepo, "snapshots", "abc123")
    fs.mkdirSync(path.join(emptyRefRepo, "refs"), { recursive: true })
    fs.mkdirSync(emptyRefSnap, { recursive: true })
    fs.writeFileSync(path.join(emptyRefRepo, "refs", "main"), "   \n")
    fs.writeFileSync(path.join(emptyRefSnap, "config.json"), JSON.stringify({ model_type: "llama" }))
    fs.writeFileSync(path.join(emptyRefSnap, "model.safetensors"), "weights")

    // 2. Repo with path-traversal refs/main should not escape snapshots/
    const travRepo = path.join(tmp, "models--mlx-community--TravRef-4bit")
    const travSnap = path.join(travRepo, "snapshots", "def456")
    fs.mkdirSync(path.join(travRepo, "refs"), { recursive: true })
    fs.mkdirSync(travSnap, { recursive: true })
    fs.writeFileSync(path.join(travRepo, "refs", "main"), "../../etc")
    fs.writeFileSync(path.join(travSnap, "config.json"), JSON.stringify({ model_type: "llama" }))
    fs.writeFileSync(path.join(travSnap, "model.safetensors"), "weights")

    // 3. Repo whose refs/main is a directory (triggers EISDIR on readFileSync) should not abort scanning other repos
    const brokenRepo = path.join(tmp, "models--mlx-community--BrokenRef-4bit")
    fs.mkdirSync(path.join(brokenRepo, "refs", "main"), { recursive: true })

    const prevConfig = fs.existsSync(PATHS.config)
      ? fs.readFileSync(PATHS.config, "utf8")
      : null
    fs.writeFileSync(PATHS.config, JSON.stringify({
      modelDirs: { mlx: tmp, llama: path.join(tmp, "llama-empty") }
    }))

    try {
      const models = scanModels()
      const emptyModel = models.find(m => m.id === "mlx-community/EmptyRef-4bit")
      const travModel = models.find(m => m.id === "mlx-community/TravRef-4bit")
      expect(emptyModel?.path).toBe(emptyRefSnap)
      expect(travModel?.path).toBe(travSnap)
    } finally {
      if (prevConfig === null) {
        try { fs.unlinkSync(PATHS.config) } catch { /* absent */ }
      } else {
        fs.writeFileSync(PATHS.config, prevConfig)
      }
    }
  })
})
