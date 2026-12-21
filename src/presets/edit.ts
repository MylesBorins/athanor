import type {
  LlamaConfig,
  MlxConfig,
  ModelEntry,
  RuntimePreset,
  RuntimeType
} from "../types/index.js"
import { parsePromptCacheBytes } from "../config/promptCacheBytes.js"

export interface KeySpec {
  runtime: RuntimeType
  jsonName: keyof MlxConfig | keyof LlamaConfig
  aliases: string[]
  type: "string" | "number"
  parse: (raw: string) => string | number
  help: string
}

function parseFiniteNumber(raw: string): number {
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new Error(`expected a number, got "${raw}"`)
  const n = Number(trimmed)
  if (!Number.isFinite(n)) throw new Error(`expected a number, got "${raw}"`)
  return n
}

function positiveInt(raw: string): number {
  const n = parseFiniteNumber(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`expected a positive integer, got "${raw}"`)
  return n
}

function nonNegativeInt(raw: string): number {
  const n = parseFiniteNumber(raw)
  if (!Number.isInteger(n) || n < 0) throw new Error(`expected a non-negative integer, got "${raw}"`)
  return n
}

function intMin(min: number): (raw: string) => number {
  return (raw: string) => {
    const n = parseFiniteNumber(raw)
    if (!Number.isInteger(n) || n < min) throw new Error(`expected an integer >= ${min}, got "${raw}"`)
    return n
  }
}

function nonNegativeFloat(raw: string): number {
  const n = parseFiniteNumber(raw)
  if (n < 0) throw new Error(`expected a non-negative number, got "${raw}"`)
  return n
}

function kvBitsParser(raw: string): number {
  const n = nonNegativeInt(raw)
  if (n !== 0 && n !== 4 && n !== 8) {
    throw new Error(`expected 0, 4, or 8, got "${raw}"`)
  }
  return n
}

function promptCacheBytesParser(raw: string): number {
  const parsed = parsePromptCacheBytes(raw)
  if (parsed === undefined) throw new Error(`expected a non-negative byte count or unit string, got "${raw}"`)
  return parsed
}

function nonEmptyStr(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new Error("expected a non-empty value")
  return trimmed
}

const VALID_CACHE_TYPES = new Set(["f32", "f16", "bf16", "q8_0", "q4_0", "q4_1", "iq4_nl", "q5_0", "q5_1"])
function cacheType(raw: string): string {
  const val = raw.toLowerCase().trim()
  if (!VALID_CACHE_TYPES.has(val)) {
    throw new Error(`expected one of: ${Array.from(VALID_CACHE_TYPES).join(", ")}, got "${raw}"`)
  }
  return val
}

function loadMode(raw: string): string {
  const val = raw.toLowerCase().trim()
  if (val === "auto" || val === "mmap" || val === "none") return val
  throw new Error(`expected auto, mmap, or none, got "${raw}"`)
}

function lazyMode(raw: string): string {
  const val = raw.toLowerCase().trim()
  if (val === "on" || val === "true" || val === "1" || val === "enabled") return "on"
  if (val === "off" || val === "false" || val === "0" || val === "disabled") return "off"
  if (val === "auto") return "auto"
  throw new Error(`expected on, off, or auto, got "${raw}"`)
}

function triStateMode(raw: string): string {
  const val = raw.toLowerCase().trim()
  if (val === "auto" || val === "enabled" || val === "disabled") return val
  throw new Error("expected auto, enabled, or disabled")
}

function flashAttn(raw: string): string {
  const val = raw.toLowerCase().trim()
  if (val === "on" || val === "true" || val === "1" || val === "enabled") return "on"
  if (val === "off" || val === "false" || val === "0" || val === "disabled") return "off"
  if (val === "auto") return "auto"
  throw new Error(`expected on, off, or auto, got "${raw}"`)
}

const KEYS: KeySpec[] = [
  { runtime: "mlx", jsonName: "prefillStepSize", type: "number",
    aliases: ["prefillStepSize", "prefill-step-size"],
    parse: positiveInt, help: "mlx: prefill step size" },
  { runtime: "mlx", jsonName: "promptCacheSize", type: "number",
    aliases: ["promptCacheSize", "prompt-cache-size"],
    parse: positiveInt, help: "mlx: prompt cache size (tokens)" },
  { runtime: "mlx", jsonName: "contextWindow", type: "number",
    aliases: ["contextWindow", "context-window"],
    parse: positiveInt, help: "mlx: advertised context window for pi-agent (tokens); not passed to mlx_lm.server" },
  { runtime: "mlx", jsonName: "maxTokens", type: "number",
    aliases: ["maxTokens", "max-tokens"],
    parse: positiveInt, help: "mlx: per-response output token cap passed as --max-tokens (mlx_lm.server default: 512)" },
  { runtime: "mlx", jsonName: "decodeConcurrency", type: "number",
    aliases: ["decodeConcurrency", "decode-concurrency"],
    parse: positiveInt, help: "mlx: parallel decode slots" },
  { runtime: "mlx", jsonName: "promptCacheBytes", type: "number",
    aliases: ["promptCacheBytes", "prompt-cache-bytes"],
    parse: promptCacheBytesParser, help: "mlx: prompt cache memory cap (bytes or unit string like 8gb, 512mb)" },
  { runtime: "mlx", jsonName: "temp", type: "number",
    aliases: ["temp", "temperature"],
    parse: nonNegativeFloat, help: "mlx: sampling temperature (0 = greedy, default 0)" },
  { runtime: "mlx", jsonName: "topP", type: "number",
    aliases: ["topP", "top-p"],
    parse: nonNegativeFloat, help: "mlx: nucleus sampling threshold (default 1; omitting 1.0 is harmless since it matches mlx-lm's default)" },
  { runtime: "mlx", jsonName: "topK", type: "number",
    aliases: ["topK", "top-k"],
    parse: nonNegativeInt, help: "mlx: top-k sampling (0 = disabled, default 0)" },
  { runtime: "mlx", jsonName: "minP", type: "number",
    aliases: ["minP", "min-p"],
    parse: nonNegativeFloat, help: "mlx: minimum probability for top-p sampling (default 0)" },
  { runtime: "mlx", jsonName: "promptConcurrency", type: "number",
    aliases: ["promptConcurrency", "prompt-concurrency"],
    parse: positiveInt, help: "mlx: parallel prompt prefill slots (default 8)" },
  { runtime: "mlx", jsonName: "kvBits", type: "number",
    aliases: ["kvBits", "kv-bits"],
    parse: kvBitsParser, help: "mlx: KV cache quantization bit-width (8 or 4; 0 = unquantized)" },
  { runtime: "mlx", jsonName: "draftModel", type: "string",
    aliases: ["draftModel", "draft-model", "specDraftModel", "spec-draft-model"],
    parse: nonEmptyStr, help: "mlx: path or HF repo of draft model for speculative decoding" },
  { runtime: "mlx", jsonName: "repeatPenalty", type: "number",
    aliases: ["repeatPenalty", "repeat-penalty", "repetitionPenalty", "repetition-penalty"],
    parse: nonNegativeFloat, help: "mlx: penalty for repeating token sequences (1.0 = disabled)" },
  { runtime: "mlx", jsonName: "presencePenalty", type: "number",
    aliases: ["presencePenalty", "presence-penalty"],
    parse: nonNegativeFloat, help: "mlx: presence penalty (0.0 = disabled)" },
  { runtime: "mlx", jsonName: "frequencyPenalty", type: "number",
    aliases: ["frequencyPenalty", "frequency-penalty"],
    parse: nonNegativeFloat, help: "mlx: frequency penalty (0.0 = disabled)" },
  { runtime: "mlx", jsonName: "reasoningEffort", type: "string",
    aliases: ["reasoningEffort", "reasoning-effort", "reasoning_effort", "effort"],
    parse: nonEmptyStr, help: "mlx: reasoning effort for models with reasoning templates (e.g. low, medium, xhigh)" },

  { runtime: "llama.cpp", jsonName: "ctxSize", type: "number",
    aliases: ["ctxSize", "ctx-size", "n-ctx"],
    parse: nonNegativeInt, help: "llama: context window (tokens)" },
  { runtime: "llama.cpp", jsonName: "nGpuLayers", type: "number",
    aliases: ["nGpuLayers", "n-gpu-layers", "ngl"],
    parse: nonNegativeInt, help: "llama: layers offloaded to GPU (999 = all)" },
  { runtime: "llama.cpp", jsonName: "temp", type: "number",
    aliases: ["temp", "temperature"],
    parse: nonNegativeFloat, help: "llama: sampling temperature" },
  { runtime: "llama.cpp", jsonName: "topP", type: "number",
    aliases: ["topP", "top-p"],
    parse: nonNegativeFloat, help: "llama: nucleus sampling threshold" },
  { runtime: "llama.cpp", jsonName: "topK", type: "number",
    aliases: ["topK", "top-k"],
    parse: nonNegativeInt, help: "llama: top-k sampling (0 = disabled)" },
  { runtime: "llama.cpp", jsonName: "minP", type: "number",
    aliases: ["minP", "min-p"],
    parse: nonNegativeFloat, help: "llama: minimum probability threshold" },
  { runtime: "llama.cpp", jsonName: "presencePenalty", type: "number",
    aliases: ["presencePenalty", "presence-penalty"],
    parse: nonNegativeFloat, help: "llama: presence penalty (0.0 = disabled)" },
  { runtime: "llama.cpp", jsonName: "repeatPenalty", type: "number",
    aliases: ["repeatPenalty", "repeat-penalty", "repetition-penalty", "repetitionPenalty"],
    parse: nonNegativeFloat, help: "llama: penalty for repeating token sequences (1.0 = disabled)" },
  { runtime: "llama.cpp", jsonName: "frequencyPenalty", type: "number",
    aliases: ["frequencyPenalty", "frequency-penalty"],
    parse: nonNegativeFloat, help: "llama: frequency penalty (0.0 = disabled)" },
  { runtime: "llama.cpp", jsonName: "batchSize", type: "number",
    aliases: ["batchSize", "batch-size"],
    parse: positiveInt, help: "llama: prompt batch size" },
  { runtime: "llama.cpp", jsonName: "ubatchSize", type: "number",
    aliases: ["ubatchSize", "ubatch-size"],
    parse: positiveInt, help: "llama: physical micro-batch size" },
  { runtime: "llama.cpp", jsonName: "parallel", type: "number",
    aliases: ["parallel", "n-parallel"],
    parse: positiveInt, help: "llama: parallel decoding slots" },
  { runtime: "llama.cpp", jsonName: "repeatLastN", type: "number",
    aliases: ["repeatLastN", "repeat-last-n"],
    parse: intMin(-1), help: "llama: last n tokens to consider for repeat penalty (64 = default, 0 = disabled, -1 = context size)" },
  { runtime: "llama.cpp", jsonName: "specType", type: "string",
    aliases: ["specType", "spec-type"],
    parse: nonEmptyStr, help: "llama: type of speculative decoding (e.g. draft-mtp, draft-simple, ngram-simple)" },
  { runtime: "llama.cpp", jsonName: "specDraftNMax", type: "number",
    aliases: ["specDraftNMax", "spec-draft-n-max"],
    parse: positiveInt, help: "llama: maximum draft tokens to predict" },
  { runtime: "llama.cpp", jsonName: "specDraftNMin", type: "number",
    aliases: ["specDraftNMin", "spec-draft-n-min"],
    parse: positiveInt, help: "llama: minimum draft tokens to predict" },
  { runtime: "llama.cpp", jsonName: "specDraftPSplit", type: "number",
    aliases: ["specDraftPSplit", "spec-draft-p-split"],
    parse: nonNegativeFloat, help: "llama: speculative decoding split probability" },
  { runtime: "llama.cpp", jsonName: "specDraftPMin", type: "number",
    aliases: ["specDraftPMin", "spec-draft-p-min"],
    parse: nonNegativeFloat, help: "llama: minimum speculative decoding probability" },
  { runtime: "llama.cpp", jsonName: "specDraftModel", type: "string",
    aliases: ["specDraftModel", "spec-draft-model"],
    parse: nonEmptyStr, help: "llama: path/repo/file of draft model for speculative decoding" },
  { runtime: "llama.cpp", jsonName: "specDraftNgl", type: "number",
    aliases: ["specDraftNgl", "spec-draft-ngl", "ngl-draft"],
    parse: nonNegativeInt, help: "llama: layers offloaded to GPU for draft model" },
  { runtime: "llama.cpp", jsonName: "speculativeMode", type: "string",
    aliases: ["speculativeMode", "speculative-mode"],
    parse: triStateMode, help: "llama: speculative decoding mode (auto, enabled, disabled)" },
  { runtime: "llama.cpp", jsonName: "cacheTypeK", type: "string",
    aliases: ["cacheTypeK", "cache-type-k", "ctk"],
    parse: cacheType, help: "llama: KV cache key data type (f16, q8_0, q4_0, etc.)" },
  { runtime: "llama.cpp", jsonName: "cacheTypeV", type: "string",
    aliases: ["cacheTypeV", "cache-type-v", "ctv"],
    parse: cacheType, help: "llama: KV cache value data type (f16, q8_0, q4_0, etc.)" },
  { runtime: "llama.cpp", jsonName: "cacheRam", type: "number",
    aliases: ["cacheRam", "cache-ram", "cram"],
    parse: intMin(-1), help: "llama: maximum prompt cache size in MiB (default: 8192, 0 = disabled, -1 = unlimited)" },
  { runtime: "llama.cpp", jsonName: "flashAttn", type: "string",
    aliases: ["flashAttn", "flash-attn", "fa"],
    parse: flashAttn, help: "llama: Flash Attention use (on, off, auto)" },
  { runtime: "llama.cpp", jsonName: "loadMode", type: "string",
    aliases: ["loadMode", "load-mode", "lm"],
    parse: loadMode, help: "llama: model loading mode (auto, mmap, none)" },
  { runtime: "llama.cpp", jsonName: "lazyMode", type: "string",
    aliases: ["lazyMode", "lazy-mode", "lzm"],
    parse: lazyMode, help: "llama: lazy tensor reading for Engram/PLE tables (on, off, auto)" },
  { runtime: "llama.cpp", jsonName: "overrideTensor", type: "string",
    aliases: ["overrideTensor", "override-tensor", "ot"],
    parse: nonEmptyStr, help: "llama: tensor buffer override pattern (e.g. per_layer_token_embd=CPU)" },
  { runtime: "llama.cpp", jsonName: "pleFile", type: "string",
    aliases: ["pleFile", "ple-file", "ple"],
    parse: nonEmptyStr, help: "llama: path to external Per-Layer Embedding / Engram GGUF file" },
  { runtime: "llama.cpp", jsonName: "mmproj", type: "string",
    aliases: ["mmproj", "mmproj-file"],
    parse: nonEmptyStr, help: "llama: multimodal projector path, 'auto' (use detected sibling), or 'off'" },
  { runtime: "llama.cpp", jsonName: "engramOffload", type: "string",
    aliases: ["engramOffload", "engram-offload"],
    parse: triStateMode, help: "llama: Engram/PLE SSD mmap offload mode (auto, enabled, disabled)" },
  { runtime: "llama.cpp", jsonName: "specDraftCacheTypeK", type: "string",
    aliases: ["specDraftCacheTypeK", "spec-draft-type-k", "cache-type-k-draft", "ctkd"],
    parse: cacheType, help: "llama: KV cache key data type for draft model" },
  { runtime: "llama.cpp", jsonName: "specDraftCacheTypeV", type: "string",
    aliases: ["specDraftCacheTypeV", "spec-draft-type-v", "cache-type-v-draft", "ctvd"],
    parse: cacheType, help: "llama: KV cache value data type for draft model" },
  { runtime: "llama.cpp", jsonName: "reasoningEffort", type: "string",
    aliases: ["reasoningEffort", "reasoning-effort", "reasoning_effort", "effort"],
    parse: nonEmptyStr, help: "llama: reasoning effort for models with reasoning templates (e.g. low, medium, xhigh)" }
]

export function listKeys(runtime: RuntimeType): KeySpec[] {
  return KEYS.filter(k => k.runtime === runtime)
}

function findKey(runtime: RuntimeType, raw: string): KeySpec {
  const spec = KEYS.find(k => k.runtime === runtime && k.aliases.includes(raw))
  if (!spec) {
    const allowed = listKeys(runtime).map(k => k.aliases[0]).join(", ")
    throw new Error(`unknown ${runtime} preset key "${raw}". Known: ${allowed}`)
  }
  return spec
}

// Parses tokens like "ctx-size=32768" or space-separated pairs like "ctx-size", "32768".
export function parseKvTokens(tokens: string[]): Array<[string, string]> {
  const out: Array<[string, string]> = []
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    const eqIdx = t.indexOf("=")
    if (eqIdx >= 0) {
      out.push([t.slice(0, eqIdx).trim(), t.slice(eqIdx + 1).trim()])
      i++
    } else {
      const next = tokens[i + 1]
      if (next === undefined) {
        throw new Error(`expected value after "${t}" (use key=value or key value)`)
      }
      out.push([t.trim(), next.trim()])
      i += 2
    }
  }
  return out
}

// Produces a new preset for an entry with the given kv pairs applied.
// Non-specified keys are preserved. A preset's runtime always matches
// the entry's runtime.
export function setFormulaFields(
  entry: ModelEntry,
  kvs: Array<[string, string]>
): RuntimePreset {
  const runtime = entry.runtime
  const active = entry.formula ?? entry.preset
  const existing = (active && active.runtime === runtime)
    ? active
    : undefined

  const patch: Record<string, string | number> = {}
  for (const [k, v] of kvs) {
    const spec = findKey(runtime, k)
    if (spec.jsonName === "reasoningEffort") {
      if (!entry.reasoningEffort || !entry.reasoningEffort.enum || entry.reasoningEffort.enum.length === 0) {
        throw new Error(`model "${entry.slug}" has no known reasoning_effort support`)
      }
      const parsedVal = String(spec.parse(v))
      if (!entry.reasoningEffort.enum.includes(parsedVal)) {
        throw new Error(`invalid reasoningEffort "${parsedVal}" for model "${entry.slug}". Supported values: ${entry.reasoningEffort.enum.join(", ")}`)
      }
      patch[spec.jsonName] = parsedVal
    } else {
      patch[spec.jsonName] = spec.parse(v)
    }
  }
  if (runtime === "mlx") {
    const base = existing && existing.runtime === "mlx" ? existing.mlx : {}
    return { runtime: "mlx", mlx: { ...base, ...patch } as Partial<MlxConfig> }
  }
  const base = existing && existing.runtime === "llama.cpp" ? existing.llama : {}
  return {
    runtime: "llama.cpp",
    llama: { ...base, ...patch } as Partial<LlamaConfig>
  }
}

export const setPresetFields = setFormulaFields

export function unsetFormulaFields(
  entry: ModelEntry,
  keys: string[]
): RuntimePreset | undefined {
  const active = entry.formula ?? entry.preset
  if (!active || active.runtime !== entry.runtime) return undefined
  const runtime = entry.runtime
  const drop = new Set(keys.map(k => findKey(runtime, k).jsonName))
  if (runtime === "mlx" && active.runtime === "mlx") {
    const next = { ...active.mlx } as Record<string, unknown>
    for (const k of drop) delete next[k]
    if (Object.keys(next).length === 0) return undefined
    return { runtime: "mlx", mlx: next as Partial<MlxConfig> }
  }
  if (active.runtime !== "llama.cpp") return undefined
  const next = { ...active.llama } as Record<string, unknown>
  for (const k of drop) delete next[k]
  if (Object.keys(next).length === 0) return undefined
  return { runtime: "llama.cpp", llama: next as Partial<LlamaConfig> }
}

export const unsetPresetFields = unsetFormulaFields

export function validateLlamaSpeculativeConfig(merged: LlamaConfig, entry: ModelEntry): string[] {
  const warnings: string[] = []
  const { specType, specDraftModel, speculativeMode } = merged
  const isMtpCapable = entry.capabilities?.includes("mtp") || false

  if (speculativeMode === "enabled" && !isMtpCapable) {
    warnings.push("speculative-mode is set to 'enabled' but the model has no detected Multi-Token Prediction (MTP) capability.")
  }

  const mtpActive = (speculativeMode === "enabled") || (speculativeMode === "auto" && isMtpCapable)

  if (speculativeMode === "disabled" && isMtpCapable) {
    warnings.push("Model has Multi-Token Prediction (MTP) capability, but speculative-mode is set to 'disabled'. MTP will not be enabled.")
  }

  if (mtpActive) {
    if (specType && specType !== "draft-mtp" && specType !== "none") {
      warnings.push(`speculative-mode has active MTP, but spec-type is overridden to "${specType}".`)
    }
  } else {
    if (specType === undefined || specType === "none") {
      const hasSpecParams =
        merged.specDraftNMax !== undefined ||
        merged.specDraftNMin !== undefined ||
        merged.specDraftPSplit !== undefined ||
        merged.specDraftPMin !== undefined ||
        merged.specDraftModel !== undefined ||
        merged.specDraftNgl !== undefined

      if (hasSpecParams) {
        warnings.push(`spec-draft parameters are configured but speculative-mode is not enabled and spec-type is not set (or is "none"). Speculative decoding will not be active.`)
      }
    } else {
      if (specType === "draft" || specType === "draft-simple" || specType === "draft-eagle3" || specType === "draft-dflash") {
        if (!specDraftModel) {
          warnings.push(`spec-type "${specType}" requires a speculative draft model path set via spec-draft-model.`)
        }
      } else if (specType === "draft-mtp") {
        if (specDraftModel) {
          warnings.push(`spec-type "draft-mtp" (Multi-Token Prediction) does not require a separate spec-draft-model (draft heads are built-in). The specified model "${specDraftModel}" might be ignored.`)
        }
      }
    }
  }

  return warnings
}

export function validateLlamaReasoningConfig(merged: LlamaConfig, entry: ModelEntry): string[] {
  const warnings: string[] = []
  if (merged.reasoningEffort !== undefined) {
    if (!entry.reasoningEffort || !entry.reasoningEffort.enum || entry.reasoningEffort.enum.length === 0) {
      warnings.push(`reasoningEffort "${merged.reasoningEffort}" is configured, but model "${entry.slug}" has no detected reasoning effort support.`)
    } else if (!entry.reasoningEffort.enum.includes(merged.reasoningEffort)) {
      warnings.push(`reasoningEffort "${merged.reasoningEffort}" is not supported by model "${entry.slug}" (allowed: ${entry.reasoningEffort.enum.join(", ")}).`)
    }
  }
  return warnings
}
