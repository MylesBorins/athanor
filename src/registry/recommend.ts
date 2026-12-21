/**
 * Mathematical equations, constants, and VRAM estimation heuristics are adapted
 * from whichllm under the MIT License:
 * Copyright (c) 2026 Andyyyy64
 * https://github.com/Andyyyy64/whichllm
 */

import type { MetadataSource, ModelEntry } from "../types/index.js"
import type { MachineProfile } from "../machine/profile.js"
import { loadConfig } from "../config/index.js"

export type FitBand = "comfortable" | "tight" | "risky"
export type RecommendationConfidence = "high" | "medium" | "low"

export interface Recommendation {
  fitBand: FitBand
  estimatedFootprintGiB: number
  recommendedContext: number
  recommendedContextNote: string
  confidence: RecommendationConfidence
  explanation: string
  presetHint?: "fast" | "balanced" | "long-context"
  presetHintReason?: string
}

// Empirical KV-cache coefficient: bytes per B-active-param per K-context-token
// for FP16 K/V tensors.
const KV_BYTES_PER_BPARAM_PER_KCTX = 3.5 * 1024 * 1024 // 3.5 MB
const FRAMEWORK_OVERHEAD_BYTES = 500 * 1024 * 1024 // 500 MB

/**
 * Minimum system and macOS memory buffer reserved to prevent memory pressure
 * and paging/swap on Apple Silicon unified memory architectures.
 */
export function minOsHeadroomGiB(totalMemoryGiB: number): number {
  if (totalMemoryGiB <= 8) return 3.0
  if (totalMemoryGiB <= 16) return 4.0
  if (totalMemoryGiB <= 36) return 6.0
  if (totalMemoryGiB <= 64) return 8.0
  return 10.0
}

/**
 * Effective Grouped-Query Attention (GQA) head ratio (kvHeads / queryHeads).
 * Standard Multi-Head Attention (MHA) has a ratio of 1.0. Modern architectures
 * frequently use 4:1 (0.25) or 8:1 (0.125), reducing the KV-cache by 4x to 8x.
 */
export function effectiveGqaRatio(entry: ModelEntry): number {
  if (entry.gqaRatio !== undefined && entry.gqaRatio > 0 && entry.gqaRatio <= 1.0) {
    return entry.gqaRatio
  }
  if (entry.headCount && entry.kvHeadCount && entry.headCount > 0 && entry.kvHeadCount > 0) {
    return Math.min(1.0, entry.kvHeadCount / entry.headCount)
  }
  // Architecture-family heuristics when head counts are not explicitly stored
  const arch = entry.architectureFamily?.toLowerCase()
  if (arch) {
    if (arch.includes("llama")) return 0.25
    if (arch.includes("qwen")) return 0.20
    if (arch.includes("mistral") || arch.includes("mixtral")) return 0.25
    if (arch.includes("gemma")) return 0.50
    if (arch.includes("deepseek")) return 0.15
  }
  return 1.0
}

export function normalizeParamCount(val: number | undefined): number | undefined {
  if (val === undefined || val <= 0) return undefined
  // If count is less than 1000, caller passed count in billions (e.g. 7, 30, or 70)
  return val < 1000 ? val * 1e9 : val
}

function estimateParamCount(entry: ModelEntry, _weightGiB: number): number {
  const norm = normalizeParamCount(entry.paramCount)
  if (norm !== undefined) return norm

  // Estimate parameter count based on quantization and file size.
  // 4-bit quants use roughly 0.5 bytes per parameter.
  // 8-bit quants use roughly 1.0 byte per parameter.
  // FP16/BF16 models use roughly 2.0 bytes per parameter.
  let bytesPerWeight = 2.0
  const q = entry.quantization?.toUpperCase()
  if (q) {
    if (q.includes("IQ1")) {
      bytesPerWeight = 0.2
    } else if (q.includes("Q2") || q.includes("IQ2") || q.includes("2-BIT") || q.includes("2BIT")) {
      bytesPerWeight = 0.3
    } else if (q.includes("Q3") || q.includes("IQ3") || q.includes("3-BIT") || q.includes("3BIT")) {
      bytesPerWeight = 0.4
    } else if (q.includes("Q4") || q.includes("IQ4") || q.includes("AWQ") || q.includes("GPTQ") || q.includes("4-BIT") || q.includes("4BIT")) {
      bytesPerWeight = 0.5
    } else if (q.includes("Q5") || q.includes("5-BIT") || q.includes("5BIT")) {
      bytesPerWeight = 0.65
    } else if (q.includes("Q6") || q.includes("6-BIT") || q.includes("6BIT")) {
      bytesPerWeight = 0.75
    } else if (q.includes("Q8") || q.includes("8-BIT") || q.includes("8BIT") || q.includes("INT8") || q.includes("FP8")) {
      bytesPerWeight = 1.0
    }
  } else {
    // Check if repo name or ID implies quantization
    const idLower = entry.id.toLowerCase()
    if (idLower.includes("iq1")) {
      bytesPerWeight = 0.2
    } else if (idLower.includes("2bit") || idLower.includes("q2") || idLower.includes("iq2")) {
      bytesPerWeight = 0.3
    } else if (idLower.includes("3bit") || idLower.includes("q3") || idLower.includes("iq3")) {
      bytesPerWeight = 0.4
    } else if (idLower.includes("4bit") || idLower.includes("awq") || idLower.includes("gptq") || idLower.includes("q4") || idLower.includes("iq4")) {
      bytesPerWeight = 0.5
    } else if (idLower.includes("5bit") || idLower.includes("5-bit") || idLower.includes("q5")) {
      bytesPerWeight = 0.65
    } else if (idLower.includes("6bit") || idLower.includes("q6")) {
      bytesPerWeight = 0.75
    } else if (idLower.includes("8bit") || idLower.includes("int8") || idLower.includes("fp8") || idLower.includes("q8")) {
      bytesPerWeight = 1.0
    }
  }

  const weightBytes = entry.sizeBytes ?? 0
  return weightBytes / bytesPerWeight
}

function estimateActiveParams(entry: ModelEntry, totalParams: number): number {
  if (entry.activeParams !== undefined && entry.activeParams > 0) {
    const norm = normalizeParamCount(entry.activeParams)
    if (norm !== undefined) return norm
  }
  if (entry.isMoe) {
    if (
      entry.expertCount !== undefined &&
      entry.expertUsedCount !== undefined &&
      entry.expertCount > 0 &&
      entry.expertUsedCount > 0 &&
      entry.expertUsedCount <= entry.expertCount
    ) {
      return totalParams * (entry.expertUsedCount / entry.expertCount)
    }
    // For Mixture of Experts without expert counts, typically 20-25% of parameters are active per token.
    return totalParams * 0.25
  }
  return totalParams
}

// Fraction of total on-disk weights resident in RAM when an Engram / PLE table
// is lazily mmap'd from SSD (e.g. Qwen4-35B-A3B: ~37B MoE+MTP resident out of ~57B total).
const ENGRAM_RESIDENT_WEIGHT_RATIO = 0.65

function isEngramOffloadActive(entry: ModelEntry): boolean {
  if (!entry.capabilities?.includes("engram")) return false
  if (entry.runtime !== "llama.cpp") return false
  const activeFormula = entry.formula ?? entry.preset
  if (activeFormula?.runtime === "llama.cpp") {
    const llama = activeFormula.llama
    if (llama.engramOffload === "disabled" || llama.lazyMode === "off" || llama.loadMode === "none") {
      return false
    }
  }
  return true
}

function llamaCacheTypeFactor(cacheType: string | undefined): number {
  const norm = cacheType?.toLowerCase().trim()
  if (!norm || norm === "f16" || norm === "bf16") return 1.0
  if (norm === "f32") return 2.0
  if (norm === "q8_0") return 0.5
  if (norm === "q5_0" || norm === "q5_1") return 0.35
  if (norm === "q4_0" || norm === "q4_1" || norm === "iq4_nl") return 0.25
  return 1.0
}

export function estimateFootprintGiB(entry: ModelEntry, contextLength: number): number {
  const weightGiB = (entry.sizeBytes ?? 0) / (1024 ** 3)
  const totalParams = estimateParamCount(entry, weightGiB)
  const activeParams = estimateActiveParams(entry, totalParams)

  // 1. Weight Size GiB (discount SSD-offloaded Engram table when lazy mmap is active)
  const weightsGiB = isEngramOffloadActive(entry)
    ? weightGiB * ENGRAM_RESIDENT_WEIGHT_RATIO
    : weightGiB

  // 2. KV Cache Size GiB
  let kvQuantFactor = 1.0
  const cfg = loadConfig()
  const activeFormula = entry.formula ?? entry.preset
  if (entry.runtime === "mlx") {
    const kvBits = (activeFormula?.runtime === "mlx" ? activeFormula.mlx.kvBits : undefined)
      ?? cfg.mlx.kvBits
    if (kvBits === 8) kvQuantFactor = 0.5
    else if (kvBits === 4) kvQuantFactor = 0.25
  } else if (entry.runtime === "llama.cpp") {
    const k = (activeFormula?.runtime === "llama.cpp" ? activeFormula.llama.cacheTypeK : undefined)
      ?? cfg.llama.cacheTypeK
    const v = (activeFormula?.runtime === "llama.cpp" ? activeFormula.llama.cacheTypeV : undefined)
      ?? cfg.llama.cacheTypeV
    kvQuantFactor = (llamaCacheTypeFactor(k) + llamaCacheTypeFactor(v)) / 2
  }

  const gqa = effectiveGqaRatio(entry)
  // Attention KV-cache scales with active attention dimension and GQA ratio
  const paramsB = activeParams / 1e9
  const ctxK = contextLength / 1024
  const kvBytes = paramsB * ctxK * KV_BYTES_PER_BPARAM_PER_KCTX * kvQuantFactor * gqa
  const kvGiB = kvBytes / (1024 ** 3)

  // 3. Activation Memory GiB
  const activationBase = 400 * 1024 * 1024 // 400 MB floor
  const activationParamTerm = activeParams * 0.08
  const activationCtxTerm = (contextLength / 4096) * 150 * 1024 * 1024
  const activationGiB = (activationBase + activationParamTerm + activationCtxTerm) / (1024 ** 3)

  // 4. Framework Overhead GiB
  const frameworkGiB = FRAMEWORK_OVERHEAD_BYTES / (1024 ** 3)

  return weightsGiB + kvGiB + activationGiB + frameworkGiB
}

function computeFitBand(estimatedFootprintGiB: number, totalMemoryGiB: number): FitBand {
  if (!Number.isFinite(totalMemoryGiB) || totalMemoryGiB <= 0) return "risky"
  const ratio = estimatedFootprintGiB / totalMemoryGiB
  const headroomGiB = totalMemoryGiB - estimatedFootprintGiB
  const minHeadroom = minOsHeadroomGiB(totalMemoryGiB)

  if (ratio <= 0.65 && headroomGiB >= minHeadroom) return "comfortable"
  if (ratio <= 0.80 && headroomGiB >= minHeadroom * 0.5) return "tight"
  return "risky"
}

function recommendContext(entry: ModelEntry, fitBand: FitBand, totalMemoryGiB: number): {
  value: number
  note: string
} {
  const base = entry.trainedContextLength ?? 131072
  const isMoeHighMem = entry.isMoe && totalMemoryGiB >= 32
  const maxContextTarget = isMoeHighMem
    ? 131072
    : (totalMemoryGiB > 48 ? 131072 : totalMemoryGiB >= 32 ? 65536 : 32768)

  const fitCap = fitBand === "comfortable"
    ? Math.min(base, maxContextTarget)
    : fitBand === "tight"
      ? (isMoeHighMem ? Math.min(base, maxContextTarget) : Math.min(base, 16384))
      : Math.min(base, 4096)

  const machineCap = totalMemoryGiB <= 8
    ? 4096
    : totalMemoryGiB <= 16
      ? 8192
      : totalMemoryGiB <= 32
        ? (isMoeHighMem ? 131072 : 32768)
        : totalMemoryGiB <= 48
          ? (isMoeHighMem ? 131072 : 65536)
          : 131072

  return {
    value: Math.min(fitCap, machineCap),
    note: entry.trainedContextLength
      ? `trained max: ${entry.trainedContextLength}`
      : "trained context unknown; recommended based on memory capacity"
  }
}

function confidenceFor(source: MetadataSource | undefined): RecommendationConfidence {
  if (source === "gguf_header" || source === "mlx_config") return "high"
  if (source === "file_size_only") return "low"
  return "medium"
}

const QUANT_NOTES: Record<string, string> = {
  "Q4_K_M": "4-bit balanced quant — good default for most use cases",
  "Q8_0": "8-bit quant — higher fidelity; uses more memory",
  "Q2_K": "2-bit quant — lowest memory use; quality tradeoff"
}

function buildExplanation(entry: ModelEntry, fitBand: FitBand, estimatedFootprintGiB: number, machine: MachineProfile): string {
  const clauses: string[] = []
  if (fitBand === "comfortable") {
    clauses.push(`fits comfortably — ~${estimatedFootprintGiB.toFixed(1)} GiB estimated / ${machine.totalMemoryGiB.toFixed(0)} GiB available`)
  } else if (fitBand === "tight") {
    clauses.push(`fits but with limited headroom — ~${estimatedFootprintGiB.toFixed(1)} GiB estimated / ${machine.totalMemoryGiB.toFixed(0)} GiB; constrain context`)
  } else {
    clauses.push(`tight fit — ~${estimatedFootprintGiB.toFixed(1)} GiB estimated / ${machine.totalMemoryGiB.toFixed(0)} GiB; swap risk likely`)
  }

  if (entry.quantization) clauses.push(QUANT_NOTES[entry.quantization] ?? `${entry.quantization} quant`)
  if (entry.isMoe) {
    const weightGiB = (entry.sizeBytes ?? 0) / (1024 ** 3)
    const totalParams = estimateParamCount(entry, weightGiB)
    const activeParams = estimateActiveParams(entry, totalParams)
    const activeB = Math.round(activeParams / 1e9)
    const totalB = Math.round(totalParams / 1e9)
    clauses.push(
      activeB && totalB
        ? `MoE: ~${activeB}B active params per token (${totalB}B stored)`
        : "MoE architecture — total params stored, fewer active per token"
    )
  }
  if (isEngramOffloadActive(entry)) {
    clauses.push("Engram table SSD-offloaded via lazy mmap")
  }
  if (entry.metadataSource === "file_size_only") {
    clauses.push("note: metadata unavailable — estimates from file size only")
  }

  return clauses.join("; ")
}

function recommendPresetHint(entry: ModelEntry, fitBand: FitBand, recommendedContext: number): Pick<Recommendation, "presetHint" | "presetHintReason"> {
  if (fitBand === "risky") {
    return {
      presetHint: "fast",
      presetHintReason: "use a smaller starting context and lower memory pressure first"
    }
  }
  if (recommendedContext >= 32768) {
    return {
      presetHint: "long-context",
      presetHintReason: "you have enough headroom to start with a larger working context"
    }
  }
  return {
    presetHint: "balanced",
    presetHintReason: "start with the default tuning profile, then adjust only if you need more context or lower latency"
  }
}

const CONTEXT_STEP_DOWN_TIERS = [131072, 65536, 32768, 16384, 8192, 4096]

export function buildRecommendation(entry: ModelEntry, machine: MachineProfile): Recommendation {
  // 1. Calculate provisional footprint at a baseline 4096 context length
  const provisionalFootprint = estimateFootprintGiB(entry, 4096)
  const provisionalFitBand = computeFitBand(provisionalFootprint, machine.totalMemoryGiB)

  // 2. Determine recommended context length
  const context = recommendContext(entry, provisionalFitBand, machine.totalMemoryGiB)

  // 3. Calculate final footprint at the recommended context length, stepping down if it degrades fitBand to risky
  let recommendedContext = context.value
  let estimatedFootprintGiB = estimateFootprintGiB(entry, recommendedContext)
  let fitBand = computeFitBand(estimatedFootprintGiB, machine.totalMemoryGiB)

  if (fitBand === "risky" && provisionalFitBand !== "risky") {
    for (const tier of CONTEXT_STEP_DOWN_TIERS) {
      if (tier >= recommendedContext) continue
      const candidateFootprint = estimateFootprintGiB(entry, tier)
      const candidateFitBand = computeFitBand(candidateFootprint, machine.totalMemoryGiB)
      recommendedContext = tier
      estimatedFootprintGiB = candidateFootprint
      fitBand = candidateFitBand
      if (fitBand !== "risky") break
    }
  }

  // 4. Determine final preset hint
  const preset = recommendPresetHint(entry, fitBand, recommendedContext)

  let explanation = buildExplanation(entry, fitBand, estimatedFootprintGiB, machine)
  const hasMtp = entry.capabilities?.includes("mtp")
    || (entry.capabilities === undefined && (
      /\bmtp\b/i.test(entry.id) || /\bmtp\b/i.test(entry.slug) || /\bmtp\b/i.test(entry.path)
    ))
  if (entry.runtime === "llama.cpp" && hasMtp) {
    explanation += "; model appears to support Multi-Token Prediction (MTP) — we recommend setting spec-type=draft-mtp and spec-draft-ngl=999"
  }

  return {
    fitBand,
    estimatedFootprintGiB,
    recommendedContext,
    recommendedContextNote: context.note,
    confidence: confidenceFor(entry.metadataSource),
    explanation,
    ...preset
  }
}

