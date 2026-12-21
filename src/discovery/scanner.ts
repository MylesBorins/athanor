import * as fs from "fs"
import * as path from "path"
import type { DiscoveredModel, MlxCapability, ModelSource, RuntimeType, ModelCapability, ReasoningEffortCapability } from "../types/index.js"
import { getModelDirs } from "../config/index.js"
import { normalizeModelPath } from "../registry/index.js"
import { ggufShardGroupKey, parseGgufShardFile } from "../registry/gguf-shards.js"

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

export function detectArchitectureFamily(modelType: string | undefined, fallbackName: string): string | undefined {
  const value = (modelType ?? fallbackName).toLowerCase()
  if (value.includes("qwen")) return "qwen"
  if (value.includes("llama")) return "llama"
  if (value.includes("gemma")) return "gemma"
  if (value.includes("mistral")) return "mistral"
  if (value.includes("phi")) return "phi"
  return undefined
}

// Known VLM model_types. HF's transformers registry is the source of
// truth; we only list the ones mlx_vlm.server supports today. The
// more reliable signal is the presence of `vision_config` in
// config.json (virtually all VLMs have one) — this list is a fallback
// for configs that omit it.
// Unambiguously-VLM model_types only. Types that also denote
// text-only variants of the same family (e.g. "gemma3", where both
// text and multimodal releases exist) are excluded: the
// `vision_config` check above already catches the multimodal case,
// and excluding them from this list prevents text-only releases
// from being mis-routed to mlx_vlm.server.
const VLM_MODEL_TYPES = new Set<string>([
  "qwen2_vl", "qwen2_5_vl",
  "llava", "llava_next", "llava_next_video", "llava_onevision",
  "mllama",
  "pixtral",
  "idefics2", "idefics3",
  "phi3_v"
])

type Model = DiscoveredModel

/**
 * The HuggingFace hub cache layout is:
 *   models--<org>--<repo>/
 *     refs/main          ← contains the current revision hash
 *     snapshots/
 *       <hash>/          ← actual model files (often symlinks into blobs/)
 *
 * We resolve the snapshot dir and use it as the model path, which is what
 * mlx_lm.server --model expects.
 */
function resolveSnapshotDir(modelDir: string): string | null {
  const snapshotsDir = path.join(modelDir, "snapshots")
  const resolvedSnapshotsDir = path.resolve(snapshotsDir)

  // Prefer the ref pointed to by refs/main
  const refsMain = path.join(modelDir, "refs", "main")
  try {
    if (fs.existsSync(refsMain)) {
      const hash = fs.readFileSync(refsMain, "utf8").trim()
      if (hash.length > 0) {
        const candidate = path.resolve(snapshotsDir, hash)
        const rel = path.relative(resolvedSnapshotsDir, candidate)
        if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
            return candidate
          }
        }
      }
    }
  } catch { /* unreadable refs/main or snapshot, fall back */ }

  // Fall back to the most-recently-modified snapshot directory
  if (!fs.existsSync(snapshotsDir)) return null

  try {
    const entries = fs.readdirSync(snapshotsDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => {
        const p = path.join(snapshotsDir, e.name)
        try {
          return { p, mtime: fs.statSync(p).mtimeMs }
        } catch {
          return null
        }
      })
      .filter((e): e is { p: string; mtime: number } => e !== null)
      .sort((a, b) => b.mtime - a.mtime)

    return entries[0]?.p ?? null
  } catch {
    return null
  }
}

function isMlxSnapshot(snapshotDir: string): boolean {
  try {
    const files = fs.readdirSync(snapshotDir)
    const hasConfig = files.includes("config.json")
    const hasSafetensors = files.some(f => f.endsWith(".safetensors"))
    const hasGguf = files.some(f => f.endsWith(".gguf"))
    const hasMlxMarker = files.includes("quantization_config.json") || /\bmlx\b/i.test(snapshotDir)
    return hasConfig && hasSafetensors && !hasGguf && hasMlxMarker
  } catch {
    return false
  }
}

// Best-effort detection of MLX capabilities advertised by config.json.
// Today the only capability is "vlm" — set when config advertises a
// vision component (either a nested `vision_config`, a known VLM
// `model_type`, or a vision marker in `architectures[]`). Returns []
// when config is unreadable or the model is text-only. Capability is a
// detected fact; the routing decision (mlx_lm vs mlx_vlm) is stored
// separately as `mlxFlavor` and only set by the user.
export function detectMlxCapabilities(snapshotDir: string): MlxCapability[] {
  try {
    const raw = fs.readFileSync(path.join(snapshotDir, "config.json"), "utf8")
    const cfg = JSON.parse(raw) as unknown
    if (!isRecord(cfg)) return []
    if (isRecord(cfg.vision_config)) return ["vlm"]
    const modelType = typeof cfg.model_type === "string" ? cfg.model_type : ""
    if (VLM_MODEL_TYPES.has(modelType)) return ["vlm"]
    const arches = Array.isArray(cfg.architectures) ? cfg.architectures : []
    // Architecture class names are CamelCase with no word boundaries
    // between runs (e.g. Qwen2VLForConditionalGeneration), so match
    // known vision markers case-insensitively.
    const archRx = /vision|vlfor|vlmodel|vlforcausallm|onevision/i
    for (const a of arches) {
      if (typeof a === "string" && archRx.test(a)) return ["vlm"]
    }
    return []
  } catch {
    return []
  }
}

export function detectMlxMetadata(snapshotDir: string, fallbackName?: string): Pick<DiscoveredModel,
  "architectureFamily" |
  "trainedContextLength" |
  "quantization" |
  "paramCount" |
  "isMoe" |
  "expertCount" |
  "expertUsedCount" |
  "metadataSource" |
  "headCount" |
  "kvHeadCount" |
  "gqaRatio"
> {
  try {
    const raw = fs.readFileSync(path.join(snapshotDir, "config.json"), "utf8")
    const cfg = JSON.parse(raw) as Record<string, unknown>
    const textCfg = isRecord(cfg.text_config) ? cfg.text_config : undefined
    const readNum = (key: string): number | undefined => {
      if (typeof cfg[key] === "number") return cfg[key] as number
      if (textCfg && typeof textCfg[key] === "number") return textCfg[key] as number
      return undefined
    }
    const modelType = typeof cfg.model_type === "string"
      ? cfg.model_type
      : (textCfg && typeof textCfg.model_type === "string" ? textCfg.model_type : undefined)
    const maxPos = readNum("max_position_embeddings")
    const numExperts = readNum("num_local_experts") ?? readNum("num_experts")
    const numExpertsPerTok = readNum("num_experts_per_tok")
    const numHeads = readNum("num_attention_heads")
    const numKvHeads = readNum("num_key_value_heads") ?? (numHeads !== undefined ? numHeads : undefined)
    const gqaRatio = numHeads && numKvHeads && numHeads > 0 ? numKvHeads / numHeads : undefined
    const paramCount = readNum("num_parameters")

    let quantization: string | undefined
    try {
      const qraw = fs.readFileSync(path.join(snapshotDir, "quantization_config.json"), "utf8")
      const qcfg = JSON.parse(qraw) as unknown
      if (isRecord(qcfg) && typeof qcfg.group_size === "number" && typeof qcfg.bits === "number") {
        quantization = `${qcfg.bits}-bit`
      }
    } catch { /* optional */ }
    if (!quantization) {
      const inlineQ = isRecord(cfg.quantization)
        ? cfg.quantization
        : (isRecord(cfg.quantization_config) ? cfg.quantization_config : undefined)
      if (inlineQ && typeof inlineQ.bits === "number") {
        quantization = `${inlineQ.bits}-bit`
      }
    }
    return {
      architectureFamily: detectArchitectureFamily(modelType, fallbackName ?? path.basename(snapshotDir)),
      trainedContextLength: maxPos,
      quantization,
      isMoe: (numExperts ?? 0) > 1,
      ...(numExperts !== undefined ? { expertCount: numExperts } : {}),
      ...(numExpertsPerTok !== undefined ? { expertUsedCount: numExpertsPerTok } : {}),
      metadataSource: "mlx_config",
      ...(numHeads !== undefined ? { headCount: numHeads } : {}),
      ...(numKvHeads !== undefined ? { kvHeadCount: numKvHeads } : {}),
      ...(gqaRatio !== undefined ? { gqaRatio } : {}),
      ...(paramCount !== undefined ? { paramCount } : {})
    }
  } catch {
    return { metadataSource: "file_size_only" }
  }
}

export function isMmprojGguf(filePathOrName: string): boolean {
  const base = path.basename(filePathOrName)
  return base.toLowerCase().endsWith(".gguf") && /^mmproj[-_.]/i.test(base)
}

export function isMtpSidecarGguf(filePathOrName: string): boolean {
  const base = path.basename(filePathOrName)
  return base.toLowerCase().endsWith(".gguf") && /^mtp[-_.]/i.test(base)
}

export function pickBestMmproj(files: string[]): string | undefined {
  const mmprojs = files.filter(isMmprojGguf)
  if (mmprojs.length === 0) return undefined
  const rank = (name: string): number => {
    const upper = path.basename(name).toUpperCase()
    if (upper.includes("BF16")) return 300
    if (upper.includes("F16")) return 200
    if (upper.includes("F32")) return 150
    return 100
  }
  return [...mmprojs].sort((a, b) => {
    const r = rank(b) - rank(a)
    return r !== 0 ? r : a.localeCompare(b)
  })[0]
}

export function detectGgufEngram(filePath: string): boolean {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, "r")
    const smallBuffer = Buffer.alloc(64 * 1024)
    const read1 = fs.readSync(fd, smallBuffer, 0, smallBuffer.length, 0)
    const smallStr = smallBuffer.toString("binary", 0, read1)
    if (
      smallStr.includes("per_layer_token_embd") ||
      smallStr.includes("qwen4_moe") ||
      smallStr.includes("qwen4moe") ||
      smallStr.includes("qwen4exp")
    ) {
      return true
    }

    const largeBuffer = Buffer.alloc(8 * 1024 * 1024)
    const read2 = fs.readSync(fd, largeBuffer, 0, largeBuffer.length, 0)
    const largeStr = largeBuffer.toString("binary", 0, read2)
    if (largeStr.includes("per_layer_token_embd")) {
      return true
    }
  } catch {
    // ignore
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
  }
  return false
}

export function detectGgufMtp(filePath: string): boolean {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, "r")
    const smallBuffer = Buffer.alloc(64 * 1024)
    const read1 = fs.readSync(fd, smallBuffer, 0, smallBuffer.length, 0)
    const smallStr = smallBuffer.toString("binary", 0, read1)
    if (smallStr.includes("nextn_predict_layers") || smallStr.includes("mtp_attn") || smallStr.includes("output_mtp")) {
      return true
    }

    const largeBuffer = Buffer.alloc(8 * 1024 * 1024)
    const read2 = fs.readSync(fd, largeBuffer, 0, largeBuffer.length, 0)
    const largeStr = largeBuffer.toString("binary", 0, read2)
    if (largeStr.includes("mtp_attn") || largeStr.includes("output_mtp") || largeStr.includes("mtp.weight")) {
      return true
    }
  } catch {
    // ignore
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
  return false
}

export function extractReasoningEffortFromTemplate(templateStr: string): ReasoningEffortCapability | undefined {
  if (!templateStr.includes("reasoning_effort")) return undefined

  // Match enum list like: reasoning_effort not in ['xhigh', 'medium', 'low'] or in ['xhigh', 'medium', 'low']
  const listMatch = templateStr.match(/reasoning_effort\s*(?:not\s+in|in)\s*\[([^\]]+)\]/i)
  let enumValues: string[] = []

  if (listMatch && listMatch[1]) {
    enumValues = Array.from(listMatch[1].matchAll(/['"]([a-zA-Z0-9_-]+)['"]/g)).map(m => m[1]!)
  } else {
    // Collect equality checks like: reasoning_effort == 'xhigh'
    const eqMatches = Array.from(templateStr.matchAll(/reasoning_effort\s*==\s*['"]([a-zA-Z0-9_-]+)['"]/g)).map(m => m[1]!)
    if (eqMatches.length > 0) {
      enumValues = Array.from(new Set(eqMatches))
    }
  }

  if (enumValues.length === 0) {
    // If reasoning_effort is referenced without an explicit list, use standard fallback
    enumValues = ["xhigh", "medium", "low"]
  }

  // Extract template default: reasoning_effort | default('xhigh') or reasoning_effort = 'xhigh'
  const defMatch = templateStr.match(/reasoning_effort\s*\|\s*default\(\s*['"]([^'"]+)['"]\s*\)/i)
    || templateStr.match(/set\s+reasoning_effort\s*=\s*['"]([^'"]+)['"]/i)
  const templateDefault = defMatch ? defMatch[1]! : (enumValues[0] || "xhigh")

  // Determine opinionated safe default: if template defaults to xhigh, recommend medium
  let athanorDefault = templateDefault
  if (templateDefault === "xhigh" && enumValues.includes("medium")) {
    athanorDefault = "medium"
  } else if (!enumValues.includes(athanorDefault)) {
    athanorDefault = enumValues.includes("medium") ? "medium" : enumValues[0]!
  }

  return {
    enum: enumValues,
    templateDefault,
    athanorDefault
  }
}

export function detectReasoningEffort(filePath: string, fallbackName?: string): ReasoningEffortCapability | undefined {
  // 1. Check if filePath is a GGUF file and scan its header for chat_template / reasoning_effort
  if (filePath.endsWith(".gguf") && fs.existsSync(filePath)) {
    let fd: number | null = null
    try {
      fd = fs.openSync(filePath, "r")
      const buffer = Buffer.alloc(1024 * 1024) // 1MB header read
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0)
      const headerStr = buffer.toString("utf8", 0, bytesRead)
      if (headerStr.includes("reasoning_effort")) {
        const fromTemplate = extractReasoningEffortFromTemplate(headerStr)
        if (fromTemplate) return fromTemplate
      }
    } catch {
      // ignore
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd) } catch {}
      }
    }
  }

  // 2. Check tokenizer_config.json and standalone chat_template.jinja in directory
  try {
    const dir = fs.statSync(filePath).isDirectory()
      ? filePath
      : path.dirname(filePath)
    const configPath = path.join(dir, "tokenizer_config.json")
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>
      const chatTemplate = typeof data.chat_template === "string" ? data.chat_template : ""
      if (chatTemplate.includes("reasoning_effort")) {
        const fromTemplate = extractReasoningEffortFromTemplate(chatTemplate)
        if (fromTemplate) return fromTemplate
      }
    }
    const jinjaPath = path.join(dir, "chat_template.jinja")
    if (fs.existsSync(jinjaPath)) {
      const jinjaTemplate = fs.readFileSync(jinjaPath, "utf8")
      if (jinjaTemplate.includes("reasoning_effort")) {
        const fromTemplate = extractReasoningEffortFromTemplate(jinjaTemplate)
        if (fromTemplate) return fromTemplate
      }
    }
  } catch {
    // ignore
  }

  // 3. Fallback: Known model pattern check (Qwen3.8, Qwen4)
  const nameToCheck = `${filePath} ${fallbackName ?? ""}`.toLowerCase()
  if (/qwen[-_]?3\.?8/i.test(nameToCheck)) {
    return {
      enum: ["xhigh", "medium", "low"],
      templateDefault: "xhigh",
      athanorDefault: "medium"
    }
  }
  if (/qwen[-_]?4(?:[^0-9]|$)/i.test(nameToCheck)) {
    return {
      enum: ["xhigh", "high", "low", "off"],
      templateDefault: "high",
      athanorDefault: "high"
    }
  }

  return undefined
}

export interface ParsedGgufHeader {
  architecture?: string
  contextLength?: number
  headCount?: number
  kvHeadCount?: number
  gqaRatio?: number
  paramCount?: number
  expertCount?: number
  expertUsedCount?: number
  isMoe?: boolean
}

const GGUF_FIXED_ITEM_SIZES: Record<number, number> = {
  0: 1, // UINT8
  1: 1, // INT8
  2: 2, // UINT16
  3: 2, // INT16
  4: 4, // UINT32
  5: 4, // INT32
  6: 4, // FLOAT32
  7: 1, // BOOL
  10: 8, // UINT64
  11: 8, // INT64
  12: 8 // FLOAT64
}

class GgufCursor {
  private readonly buf = Buffer.alloc(64 * 1024)
  private bufStart = 0
  private bufLen = 0
  private offset = 0

  constructor(
    private readonly fd: number,
    private readonly fileSize: number
  ) {}

  get position(): number {
    return this.offset
  }

  private ensure(n: number): number | null {
    if (n < 0 || !Number.isSafeInteger(n) || this.offset + n > this.fileSize) return null
    if (this.offset >= this.bufStart && this.offset + n <= this.bufStart + this.bufLen) {
      return this.offset - this.bufStart
    }
    if (n > this.buf.length) return null
    const read = fs.readSync(this.fd, this.buf, 0, this.buf.length, this.offset)
    this.bufStart = this.offset
    this.bufLen = read
    if (read < n) return null
    return 0
  }

  skip(n: number): boolean {
    if (n < 0 || !Number.isSafeInteger(n) || this.offset + n > this.fileSize) return false
    this.offset += n
    return true
  }

  readBytes(n: number): Buffer | null {
    if (n < 0 || !Number.isSafeInteger(n) || this.offset + n > this.fileSize) return null
    if (n === 0) return Buffer.alloc(0)
    if (this.offset >= this.bufStart && this.offset + n <= this.bufStart + this.bufLen) {
      const start = this.offset - this.bufStart
      this.offset += n
      return Buffer.from(this.buf.subarray(start, start + n))
    }
    if (n <= this.buf.length) {
      const start = this.ensure(n)
      if (start === null) return null
      this.offset += n
      return Buffer.from(this.buf.subarray(start, start + n))
    }
    const out = Buffer.alloc(n)
    const read = fs.readSync(this.fd, out, 0, n, this.offset)
    if (read < n) return null
    this.offset += n
    return out
  }

  readUInt8(): number | null {
    const pos = this.ensure(1)
    if (pos === null) return null
    this.offset += 1
    return this.buf.readUInt8(pos)
  }

  readInt8(): number | null {
    const pos = this.ensure(1)
    if (pos === null) return null
    this.offset += 1
    return this.buf.readInt8(pos)
  }

  readUInt16LE(): number | null {
    const pos = this.ensure(2)
    if (pos === null) return null
    this.offset += 2
    return this.buf.readUInt16LE(pos)
  }

  readInt16LE(): number | null {
    const pos = this.ensure(2)
    if (pos === null) return null
    this.offset += 2
    return this.buf.readInt16LE(pos)
  }

  readUInt32LE(): number | null {
    const pos = this.ensure(4)
    if (pos === null) return null
    this.offset += 4
    return this.buf.readUInt32LE(pos)
  }

  readInt32LE(): number | null {
    const pos = this.ensure(4)
    if (pos === null) return null
    this.offset += 4
    return this.buf.readInt32LE(pos)
  }

  readFloatLE(): number | null {
    const pos = this.ensure(4)
    if (pos === null) return null
    this.offset += 4
    return this.buf.readFloatLE(pos)
  }

  readUInt64LE(): number | null {
    const pos = this.ensure(8)
    if (pos === null) return null
    this.offset += 8
    const val = this.buf.readBigUInt64LE(pos)
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) return null
    return Number(val)
  }

  readInt64LE(): number | null {
    const pos = this.ensure(8)
    if (pos === null) return null
    this.offset += 8
    return Number(this.buf.readBigInt64LE(pos))
  }

  readDoubleLE(): number | null {
    const pos = this.ensure(8)
    if (pos === null) return null
    this.offset += 8
    return this.buf.readDoubleLE(pos)
  }

  readString(maxBytes = 1024 * 1024): string | null {
    const len = this.readUInt64LE()
    if (len === null || len > maxBytes) return null
    const bytes = this.readBytes(len)
    if (bytes === null) return null
    return bytes.toString("utf8")
  }

  skipString(): boolean {
    const len = this.readUInt64LE()
    if (len === null) return false
    return this.skip(len)
  }

  skipArray(depth = 0): boolean {
    if (depth > 8) return false
    const itemType = this.readUInt32LE()
    const arrLen = this.readUInt64LE()
    if (itemType === null || arrLen === null) return false

    const fixedSize = GGUF_FIXED_ITEM_SIZES[itemType]
    if (fixedSize !== undefined) {
      const totalBytes = arrLen * fixedSize
      return this.skip(totalBytes)
    }
    if (itemType === 8) {
      for (let i = 0; i < arrLen; i++) {
        if (!this.skipString()) return false
      }
      return true
    }
    if (itemType === 9) {
      for (let i = 0; i < arrLen; i++) {
        if (!this.skipArray(depth + 1)) return false
      }
      return true
    }
    return false
  }
}

export function parseGgufHeader(filePath: string): ParsedGgufHeader {
  const result: ParsedGgufHeader = {}
  let fd: number | null = null
  try {
    if (!fs.existsSync(filePath)) return result
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size < 24) return result
    fd = fs.openSync(filePath, "r")
    const cursor = new GgufCursor(fd, stat.size)

    const magic = cursor.readBytes(4)
    if (!magic || magic.toString("latin1") !== "GGUF") return result

    const version = cursor.readUInt32LE()
    if (version === null || version < 2 || version > 3) return result

    // Skip tensor_count (uint64)
    if (!cursor.skip(8)) return result

    const kvCount = cursor.readUInt64LE()
    if (kvCount === null || kvCount <= 0 || kvCount > 100000) return result

    let parsedCount = 0

    while (cursor.position < stat.size && parsedCount < kvCount) {
      const key = cursor.readString(64 * 1024)
      if (!key) break

      const valType = cursor.readUInt32LE()
      if (valType === null) break

      let numVal: number | undefined
      let strVal: string | undefined

      if (valType === 0) {
        const v = cursor.readUInt8()
        if (v === null) break
        numVal = v
      } else if (valType === 1) {
        const v = cursor.readInt8()
        if (v === null) break
        numVal = v
      } else if (valType === 7) {
        const v = cursor.readUInt8()
        if (v === null) break
        numVal = v ? 1 : 0
      } else if (valType === 2) {
        const v = cursor.readUInt16LE()
        if (v === null) break
        numVal = v
      } else if (valType === 3) {
        const v = cursor.readInt16LE()
        if (v === null) break
        numVal = v
      } else if (valType === 4) {
        const v = cursor.readUInt32LE()
        if (v === null) break
        numVal = v
      } else if (valType === 5) {
        const v = cursor.readInt32LE()
        if (v === null) break
        numVal = v
      } else if (valType === 6) {
        const v = cursor.readFloatLE()
        if (v === null) break
        numVal = v
      } else if (valType === 8) {
        if (key === "general.architecture") {
          const s = cursor.readString()
          if (s === null) break
          strVal = s
        } else if (!cursor.skipString()) {
          break
        }
      } else if (valType === 10) {
        const v = cursor.readUInt64LE()
        if (v === null) break
        numVal = v
      } else if (valType === 11) {
        const v = cursor.readInt64LE()
        if (v === null) break
        numVal = v
      } else if (valType === 12) {
        const v = cursor.readDoubleLE()
        if (v === null) break
        numVal = v
      } else if (valType === 9) {
        if (!cursor.skipArray()) break
      } else {
        break
      }

      parsedCount++

      if (key === "general.architecture" && strVal) {
        result.architecture = strVal
      } else if (key === "general.parameter_count" && numVal !== undefined) {
        result.paramCount = numVal
      } else if (key.endsWith(".context_length") && numVal !== undefined) {
        result.contextLength = numVal
      } else if (key.endsWith(".attention.head_count") && numVal !== undefined) {
        result.headCount = numVal
      } else if (key.endsWith(".attention.head_count_kv") && numVal !== undefined) {
        result.kvHeadCount = numVal
      } else if (key.endsWith(".expert_count") && numVal !== undefined) {
        result.expertCount = numVal
        result.isMoe = numVal > 1
      } else if (key.endsWith(".expert_used_count") && numVal !== undefined) {
        result.expertUsedCount = numVal
      }
    }

    if (result.headCount && result.kvHeadCount && result.headCount > 0 && result.kvHeadCount > 0) {
      result.gqaRatio = result.kvHeadCount / result.headCount
    }
  } catch {
    // Graceful ignore
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
  }
  return result
}

export function detectGgufMetadata(filePath: string, fallbackName?: string): Pick<DiscoveredModel,
  "architectureFamily" |
  "quantization" |
  "capabilities" |
  "reasoningEffort" |
  "metadataSource" |
  "headCount" |
  "kvHeadCount" |
  "gqaRatio" |
  "trainedContextLength" |
  "isMoe" |
  "paramCount" |
  "expertCount" |
  "expertUsedCount"
> {
  const name = path.basename(filePath, ".gguf")
  const upper = name.toUpperCase()
  const known = [
    "UD-Q8_K_XL", "UD-Q8_0", "UD-Q6_K_XL", "UD-Q6_K", "UD-Q5_K_XL", "UD-Q5_K_M",
    "UD-Q4_K_XL", "UD-Q4_K_M", "UD-Q4_K_S", "UD-Q3_K_XL", "UD-Q2_K_XL",
    "UD-IQ4_XS", "UD-IQ4_NL", "UD-IQ3_XXS", "UD-IQ2_XXS", "UD-IQ2_XS",
    "UD-IQ1_M", "UD-IQ1_S",
    "Q8_0", "Q6_K", "Q5_K_M", "Q5_K_S",
    "Q4_K_XL", "Q4_K_M", "Q4_K_S", "Q4_0",
    "IQ4_NL", "IQ4_XS",
    "Q3_K_XL", "Q3_K_M", "Q3_K_S", "IQ3_M", "IQ3_XS", "IQ3_XXS",
    "Q2_K_XL", "Q2_K", "IQ2_XXS", "IQ2_XS", "IQ1_M", "IQ1_S",
    "BF16", "F16"
  ]
  const quantization = known.find(q => upper.includes(q))
  const header = parseGgufHeader(filePath)
  const capabilities: ModelCapability[] = []
  if (detectGgufMtp(filePath)) {
    capabilities.push("mtp")
  }
  if (
    detectGgufEngram(filePath) ||
    (header.architecture !== undefined && /qwen4/i.test(header.architecture))
  ) {
    capabilities.push("engram")
  }
  const reasoningEffort = detectReasoningEffort(filePath, fallbackName ?? name)
  if (reasoningEffort) {
    capabilities.push("reasoning_effort")
  }

  return {
    architectureFamily: detectArchitectureFamily(header.architecture, fallbackName ?? name),
    quantization,
    capabilities,
    reasoningEffort,
    metadataSource: (quantization || header.architecture) ? "gguf_header" : "file_size_only",
    ...(header.contextLength ? { trainedContextLength: header.contextLength } : {}),
    ...(header.headCount ? { headCount: header.headCount } : {}),
    ...(header.kvHeadCount ? { kvHeadCount: header.kvHeadCount } : {}),
    ...(header.gqaRatio ? { gqaRatio: header.gqaRatio } : {}),
    ...(header.isMoe !== undefined ? { isMoe: header.isMoe } : {}),
    ...(header.paramCount ? { paramCount: header.paramCount } : {}),
    ...(header.expertCount ? { expertCount: header.expertCount } : {}),
    ...(header.expertUsedCount ? { expertUsedCount: header.expertUsedCount } : {})
  }
}

export function snapshotSizeBytes(snapshotDir: string): number {
  try {
    return fs.readdirSync(snapshotDir).reduce((sum, name) => {
      try {
        // statSync follows symlinks, giving the real blob size
        return sum + fs.statSync(path.join(snapshotDir, name)).size
      } catch {
        return sum
      }
    }, 0)
  } catch {
    return 0
  }
}

/** org--repo dir names from athanor pull (`author/repo` → `author--repo`). */
export function parseOrgRepoDir(dirName: string): { org: string; repo: string } | null {
  const firstSep = dirName.indexOf("--")
  if (firstSep < 0) return null
  const org = dirName.slice(0, firstSep)
  const repo = dirName.slice(firstSep + 2)
  if (!org || !repo) return null
  return { org, repo }
}

function parseHfCacheDir(dirName: string): { org: string; repo: string } | null {
  // models--<org>--<repo-with-dashes-preserved>
  if (!dirName.startsWith("models--")) return null
  return parseOrgRepoDir(dirName.slice("models--".length))
}

function scanMlxModels(baseDir: string): Model[] {
  const models: Model[] = []
  if (!fs.existsSync(baseDir)) return models

  try {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true })

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const parsed = parseHfCacheDir(entry.name)
      if (!parsed) continue

      const modelDir = path.join(baseDir, entry.name)
      let snapshotDir: string | null = null
      try {
        snapshotDir = resolveSnapshotDir(modelDir)
      } catch { continue }
      if (!snapshotDir || !isMlxSnapshot(snapshotDir)) continue

      const repo = `${parsed.org}/${parsed.repo}`
      const metadata = detectMlxMetadata(snapshotDir, parsed.repo)
      const mlxCaps = detectMlxCapabilities(snapshotDir)
      const capabilities: ModelCapability[] = []
      if (mlxCaps.includes("vlm")) {
        capabilities.push("vlm")
      }
      const reasoningEffort = detectReasoningEffort(snapshotDir, parsed.repo)
      if (reasoningEffort) {
        capabilities.push("reasoning_effort")
      }
      models.push({
        id: repo,
        name: parsed.repo,
        path: snapshotDir,
        runtime: "mlx",
        source: { type: "hf", repo },
        sizeBytes: snapshotSizeBytes(snapshotDir),
        mlxCapabilities: mlxCaps,
        capabilities,
        reasoningEffort,
        ...metadata
      })
    }
  } catch (err) {
    console.error(`Error scanning MLX models: ${err}`)
  }

  return models
}

function safeFileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size
  } catch {
    return 0
  }
}

interface GroupedGgufEntry {
  primaryFile: string
  primaryPath: string
  shardPaths: string[]
  sizeBytes: number
  mmprojPath?: string
}

function groupDirectoryGgufs(dir: string, fileNames: string[], fallbackMmprojPath?: string): GroupedGgufEntry[] {
  const ggufs = fileNames.filter(f => f.toLowerCase().endsWith(".gguf"))
  const bestMmprojName = pickBestMmproj(ggufs)
  const mmprojPath = bestMmprojName ? path.join(dir, bestMmprojName) : fallbackMmprojPath

  const shardGroups = new Map<string, Array<{ file: string; index: number }>>()
  const standalone: string[] = []

  for (const file of ggufs) {
    if (isMmprojGguf(file) || isMtpSidecarGguf(file)) continue
    const shard = parseGgufShardFile(file)
    if (shard) {
      const key = ggufShardGroupKey(shard)
      const list = shardGroups.get(key) ?? []
      list.push({ file, index: shard.index })
      shardGroups.set(key, list)
    } else {
      standalone.push(file)
    }
  }

  const out: GroupedGgufEntry[] = []

  for (const file of standalone) {
    const fullPath = path.join(dir, file)
    out.push({
      primaryFile: file,
      primaryPath: fullPath,
      shardPaths: [fullPath],
      sizeBytes: safeFileSize(fullPath),
      mmprojPath
    })
  }

  for (const shards of shardGroups.values()) {
    shards.sort((a, b) => a.index - b.index)
    const primary = shards.find(s => s.index === 1)
    if (!primary) continue
    const shardPaths = shards.map(s => path.join(dir, s.file))
    const sizeBytes = shardPaths.reduce((sum, p) => sum + safeFileSize(p), 0)
    out.push({
      primaryFile: primary.file,
      primaryPath: path.join(dir, primary.file),
      shardPaths,
      sizeBytes,
      mmprojPath
    })
  }

  return out
}

function detectGroupedGgufMetadata(group: GroupedGgufEntry, fallbackName: string) {
  const meta = detectGgufMetadata(group.primaryPath, fallbackName)
  if (!meta.capabilities?.includes("engram") && group.shardPaths.length > 1) {
    for (const extraShard of group.shardPaths.slice(1)) {
      if (detectGgufEngram(extraShard)) {
        meta.capabilities = [...(meta.capabilities ?? []), "engram"]
        break
      }
    }
  }
  return meta
}

function scanGgufModels(baseDir: string): Model[] {
  const models: Model[] = []

  if (!fs.existsSync(baseDir)) {
    return models
  }

  function scanDir(dir: string, inheritedMmproj?: string): void {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      const fileNames: string[] = []
      const subdirs: string[] = []

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          subdirs.push(fullPath)
        } else {
          fileNames.push(entry.name)
        }
      }

      // Repo-root mmproj (e.g. unsloth--Qwen4-35B-A3B-GGUF/mmproj-BF16.gguf)
      // applies to quant subdirectories like UD-Q4_K_XL/*-00001-of-00002.gguf,
      // but never bleed a loose mmproj from the top-level baseDir itself.
      const dirMmprojName = dir !== baseDir ? pickBestMmproj(fileNames) : undefined
      const dirMmproj = dirMmprojName ? path.join(dir, dirMmprojName) : inheritedMmproj

      for (const group of groupDirectoryGgufs(dir, fileNames, dirMmproj)) {
        const name = path.basename(group.primaryFile, ".gguf")
        models.push({
          id: group.primaryPath,
          name,
          path: group.primaryPath,
          runtime: "llama.cpp",
          source: { type: "local" },
          sizeBytes: group.sizeBytes,
          ...(group.mmprojPath ? { mmprojPath: group.mmprojPath } : {}),
          ...detectGroupedGgufMetadata(group, name)
        })
      }

      for (const sub of subdirs) {
        scanDir(sub, dirMmproj)
      }
    } catch (err) {
      console.error(`Error scanning directory ${dir}: ${err}`)
    }
  }

  scanDir(baseDir)
  return models
}

/**
 * Scan the HuggingFace hub cache for GGUF models from non-mlx-community orgs.
 * Handles the same models--<org>--<repo>/snapshots/<hash>/ layout as the MLX scanner
 * but looks for .gguf files instead of safetensors.
 */
function scanHFCacheGgufModels(hubDir: string): Model[] {
  const models: Model[] = []
  if (!fs.existsSync(hubDir)) return models

  try {
    const entries = fs.readdirSync(hubDir, { withFileTypes: true })

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const parsed = parseHfCacheDir(entry.name)
      if (!parsed) continue

      const modelDir = path.join(hubDir, entry.name)
      let snapshotDir: string | null = null
      try {
        snapshotDir = resolveSnapshotDir(modelDir)
      } catch { continue }
      if (!snapshotDir) continue

      try {
        const hfRepo = `${parsed.org}/${parsed.repo}`
        const scanSnapshotDir = (dir: string, relPrefix: string, inheritedMmproj?: string): void => {
          const dirEntries = fs.readdirSync(dir, { withFileTypes: true })
          const fileNames: string[] = []
          const subdirs: Array<{ full: string; rel: string }> = []
          for (const e of dirEntries) {
            if (e.isDirectory()) {
              subdirs.push({ full: path.join(dir, e.name), rel: relPrefix ? `${relPrefix}/${e.name}` : e.name })
            } else {
              fileNames.push(e.name)
            }
          }
          const dirMmprojName = pickBestMmproj(fileNames)
          const dirMmproj = dirMmprojName ? path.join(dir, dirMmprojName) : inheritedMmproj
          for (const group of groupDirectoryGgufs(dir, fileNames, dirMmproj)) {
            const relFile = relPrefix ? `${relPrefix}/${group.primaryFile}` : group.primaryFile
            const name = path.basename(group.primaryFile, ".gguf")
            models.push({
              id: `${hfRepo}:${relFile}`,
              name,
              path: group.primaryPath,
              runtime: "llama.cpp",
              source: { type: "hf", repo: hfRepo, file: relFile },
              sizeBytes: group.sizeBytes,
              ...(group.mmprojPath ? { mmprojPath: group.mmprojPath } : {}),
              ...detectGroupedGgufMetadata(group, name)
            })
          }
          for (const sub of subdirs) {
            scanSnapshotDir(sub.full, sub.rel, dirMmproj)
          }
        }
        scanSnapshotDir(snapshotDir, "")
      } catch { /* unreadable snapshot, skip */ }
    }
  } catch (err) {
    console.error(`Error scanning HF cache for GGUF models: ${err}`)
  }

  return models
}

function sourceRank(source: ModelSource): number {
  return source.type === "hf" ? 1 : 0
}

export function deduplicateByPath(models: DiscoveredModel[]): DiscoveredModel[] {
  const byPath = new Map<string, DiscoveredModel>()
  for (const model of models) {
    const key = normalizeModelPath(model.path)
    const existing = byPath.get(key)
    if (!existing) {
      byPath.set(key, model)
      continue
    }
    const keep = sourceRank(model.source) > sourceRank(existing.source) ? model : existing
    byPath.set(key, keep)
  }
  return [...byPath.values()]
}

export function scanModels(): Model[] {
  const dirs = getModelDirs()

  const mlxModels      = scanMlxModels(dirs.mlx)
  const ggufModels     = scanGgufModels(dirs.llama)
  const hfGgufModels   = scanHFCacheGgufModels(dirs.mlx)  // reuses HF hub cache dir

  return deduplicateByPath([...mlxModels, ...ggufModels, ...hfGgufModels])
}

export function getModelByPath(modelPath: string): Model | undefined {
  const models = scanModels()
  return models.find(m => m.path === modelPath)
}

export function getRuntimeForModel(model: Model): RuntimeType {
  return model.runtime
}

export type { DiscoveredModel, RuntimeType } from "../types/index.js"
