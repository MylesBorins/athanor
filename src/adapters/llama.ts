import type {
  LlamaConfig,
  ModelEntry,
  RuntimeAdapter,
  RuntimeType
} from "../types/index.js"
import { healthUrl } from "./health.js"
import { runtimeModelId } from "./model-id.js"

export function resolveMmprojPath(entry: ModelEntry, merged: LlamaConfig): string | undefined {
  const configured = merged.mmproj?.trim()
  if (configured === "off") return undefined
  if (configured && configured !== "auto") return configured
  return entry.mmprojPath?.trim() || undefined
}

export class LlamaAdapter implements RuntimeAdapter {
  type: RuntimeType = "llama.cpp"

  buildCommand(entry: ModelEntry, merged: LlamaConfig): { cmd: string; args: string[] } {
    const alias = runtimeModelId(entry)
    const args = [
      "-m", entry.path,
      // Sets the `id` llama-server advertises at GET /v1/models and
      // the one callers should put in request `model` fields.
      "--alias", alias,
      "--port", String(entry.port),
      "--host", "127.0.0.1",
      "--n-gpu-layers", String(merged.nGpuLayers),
      "--ctx-size", String(merged.ctxSize),
      "--batch-size", String(merged.batchSize),
      "--ubatch-size", String(merged.ubatchSize),
      "--parallel", String(merged.parallel)
    ]

    if (merged.temp !== undefined) {
      args.push("--temp", String(merged.temp))
    }
    if (merged.topP !== undefined) {
      args.push("--top-p", String(merged.topP))
    }
    if (merged.topK !== undefined) {
      args.push("--top-k", String(merged.topK))
    }
    if (merged.minP !== undefined) {
      args.push("--min-p", String(merged.minP))
    }
    if (merged.repeatPenalty !== undefined) {
      args.push("--repeat-penalty", String(merged.repeatPenalty))
    }
    if (merged.presencePenalty !== undefined) {
      args.push("--presence-penalty", String(merged.presencePenalty))
    }
    if (merged.frequencyPenalty !== undefined) {
      args.push("--frequency-penalty", String(merged.frequencyPenalty))
    }
    if (merged.repeatLastN !== undefined) {
      args.push("--repeat-last-n", String(merged.repeatLastN))
    }
    if (merged.cacheTypeK !== undefined) {
      args.push("--cache-type-k", String(merged.cacheTypeK))
    }
    if (merged.cacheTypeV !== undefined) {
      args.push("--cache-type-v", String(merged.cacheTypeV))
    }
    if (merged.cacheRam !== undefined) {
      args.push("--cache-ram", String(merged.cacheRam))
    }
    if (merged.flashAttn !== undefined) {
      args.push("--flash-attn", String(merged.flashAttn))
    }

    const isEngramCapable = entry.capabilities?.includes("engram") || false
    const engramMode = merged.engramOffload ?? "auto"
    const engramAutoActive =
      (engramMode === "enabled") ||
      (engramMode === "auto" && isEngramCapable)

    const effectiveLoadMode = merged.loadMode ?? (engramAutoActive ? "mmap" : undefined)
    const effectiveLazyMode = merged.lazyMode ?? (engramAutoActive ? "on" : undefined)
    const effectiveOverrideTensor = merged.overrideTensor ?? (engramAutoActive ? "per_layer_token_embd=CPU" : undefined)

    if (effectiveLoadMode !== undefined) {
      args.push("--load-mode", String(effectiveLoadMode))
    }
    if (effectiveLazyMode !== undefined) {
      args.push("--lazy-mode", String(effectiveLazyMode))
    }
    if (effectiveOverrideTensor !== undefined && effectiveOverrideTensor.trim().length > 0) {
      args.push("-ot", effectiveOverrideTensor)
    }
    if (merged.pleFile !== undefined && merged.pleFile.trim().length > 0) {
      args.push("--ple", merged.pleFile)
    }

    const effectiveMmproj = resolveMmprojPath(entry, merged)
    if (merged.mmproj === "off") {
      args.push("--no-mmproj")
    } else if (effectiveMmproj) {
      args.push("--mmproj", effectiveMmproj)
    }

    if (merged.reasoningEffort !== undefined || entry.reasoningEffort !== undefined) {
      if (!args.includes("--jinja")) {
        args.push("--jinja")
      }
    }
    if (merged.reasoningEffort !== undefined) {
      if (merged.reasoningEffort === "off") {
        args.push("--reasoning", "off")
      } else {
        args.push("--reasoning-effort", String(merged.reasoningEffort))
      }
    }

    const isMtpCapable = entry.capabilities?.includes("mtp") || false
    const specMode = merged.speculativeMode || "auto"
    const mtpActive = (specMode === "enabled") || (specMode === "auto" && isMtpCapable)

    let effectiveSpecType = merged.specType
    let effectiveSpecDraftNgl = merged.specDraftNgl
    let effectiveSpecDraftNMax = merged.specDraftNMax

    if (mtpActive && !effectiveSpecType) {
      effectiveSpecType = "draft-mtp"
      if (effectiveSpecDraftNgl === undefined) {
        effectiveSpecDraftNgl = 999
      }
      // Unsloth benchmarks show draft depth 2 outperforms llama-server's default
      // depth 3 on Apple Silicon for Qwen 4 / Engram MTP models.
      if (effectiveSpecDraftNMax === undefined && isEngramCapable) {
        effectiveSpecDraftNMax = 2
      }
    }

    if (effectiveSpecType !== undefined) {
      args.push("--spec-type", effectiveSpecType)
    }
    if (effectiveSpecDraftNMax !== undefined) {
      args.push("--spec-draft-n-max", String(effectiveSpecDraftNMax))
    }
    if (merged.specDraftNMin !== undefined) {
      args.push("--spec-draft-n-min", String(merged.specDraftNMin))
    }
    if (merged.specDraftPSplit !== undefined) {
      args.push("--spec-draft-p-split", String(merged.specDraftPSplit))
    }
    if (merged.specDraftPMin !== undefined) {
      args.push("--spec-draft-p-min", String(merged.specDraftPMin))
    }
    if (merged.specDraftModel !== undefined) {
      args.push("--spec-draft-model", merged.specDraftModel)
    }
    if (effectiveSpecDraftNgl !== undefined) {
      args.push("--spec-draft-ngl", String(effectiveSpecDraftNgl))
    }
    if (merged.specDraftCacheTypeK !== undefined) {
      args.push("--spec-draft-type-k", String(merged.specDraftCacheTypeK))
    }
    if (merged.specDraftCacheTypeV !== undefined) {
      args.push("--spec-draft-type-v", String(merged.specDraftCacheTypeV))
    }

    return {
      cmd: "llama-server",
      args
    }
  }

  healthUrl(port: number): string {
    return healthUrl("llama.cpp", port)
  }
}
