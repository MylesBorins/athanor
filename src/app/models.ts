import * as fs from "fs"
import * as path from "path"
import * as os from "os"
import type { ActiveInstance, ModelEntry } from "../types/index.js"
import { ingestDiscovered, type IngestReport } from "../discovery/ingest.js"
import { pull, type PullOptions, type PullResult } from "../pull/hf.js"
import {
  getModel,
  removeModel,
  setModelFlavor,
  setModelFormula,
  setModelPublish
} from "../registry/index.js"
import { listGgufShardPaths } from "../registry/gguf-shards.js"
import { loadConfig } from "../config/index.js"
import { supervisor } from "../supervisor/index.js"
import { sampleProcessStats } from "../supervisor/metrics.js"
import { decide } from "../supervisor/policies.js"
import { syncPi } from "../sync/pi.js"
import { ensureIngress, reconcileIngressForCurrentState, stopIngressIfIdle } from "../router/lifecycle.js"
import { stopRouter } from "../router/server.js"
import { tailLog } from "../supervisor/logs.js"
import { detectMachineProfile } from "../machine/profile.js"
import { buildStartPreflight, type StartPreflight } from "./preflight.js"

export interface StartModelResult {
  entry: ModelEntry
  instance?: ActiveInstance
  preflight?: StartPreflight
  warned?: boolean
}

export interface StopModelResult {
  stoppedAll: boolean
  entry?: ModelEntry
  stopped: boolean
}

export function scanModelsAndReport(): IngestReport {
  const report = ingestDiscovered()
  if ((report.added?.length ?? 0) > 0 || (report.updatedPath?.length ?? 0) > 0) {
    syncPi({ instances: supervisor.list() })
  }
  return report
}

export async function pullModel(opts: PullOptions): Promise<PullResult> {
  const result = await pull(opts)
  syncPi({ instances: supervisor.list() })
  return result
}

// Thin application service layer. Common operator flows should come
// through here so registry/supervisor mutations and downstream pi sync
// stay coupled in one place. This is a convention boundary rather than
// a hard transaction system, so new mutation paths should prefer this
// module over calling syncPi() ad hoc.
export async function startModel(idOrSlug: string, opts?: { confirm?: boolean }): Promise<StartModelResult> {
  const entry = getModel(idOrSlug)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)
  if (typeof supervisor.ready === "function") await supervisor.ready()
  const cfg = loadConfig()
  const decision = decide(cfg.supervisor.policy, cfg.supervisor.maxConcurrent, supervisor.list(), entry)
  let discountBytes = 0
  if (decision.stopBeforeStart.length > 0) {
    const stopping = supervisor.list().filter(i => decision.stopBeforeStart.includes(i.id))
    const stats = sampleProcessStats(stopping.map(i => i.pid))
    for (const inst of stopping) {
      discountBytes += stats.get(inst.pid)?.rssBytes ?? 0
    }
  }
  const preflight = buildStartPreflight(entry, detectMachineProfile(), { discountBytes })
  if ((preflight.shouldWarn || preflight.shouldStrongWarn) && !opts?.confirm) {
    return { entry, preflight, warned: true }
  }
  const instance = await supervisor.start(entry)
  await ensureIngress()
  syncPi({ activeDefault: instance, instances: supervisor.list() })
  return { entry, instance, preflight }
}

export async function stopModel(idOrSlug?: string, opts?: { drain?: boolean }): Promise<StopModelResult> {
  if (!idOrSlug || idOrSlug === "--all") {
    // Stopping all instances does not change publish state. Re-sync pi
    // with an empty running set, but leave provider emission driven by
    // the registry's persistent `publish` flags.
    const stopped = await supervisor.stopAll(opts)
    await stopIngressIfIdle(stopRouter)
    syncPi({ instances: [] })
    return { stoppedAll: true, stopped }
  }
  const entry = getModel(idOrSlug)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)
  const stopped = await supervisor.stop(entry.id, opts)
  await stopIngressIfIdle(stopRouter)
  syncPi({ instances: supervisor.list() })
  return { stoppedAll: false, entry, stopped }
}

export async function restartModel(idOrSlug: string, opts?: { confirm?: boolean }): Promise<StartModelResult> {
  const entry = getModel(idOrSlug)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)
  if (typeof supervisor.ready === "function") await supervisor.ready()
  let discountBytes = 0
  const running = supervisor.list().find(i => i.id === entry.id)
  if (running) {
    const stats = sampleProcessStats([running.pid])
    discountBytes = stats.get(running.pid)?.rssBytes ?? 0
  }
  const preflight = buildStartPreflight(entry, detectMachineProfile(), { discountBytes })
  if ((preflight.shouldWarn || preflight.shouldStrongWarn) && !opts?.confirm) {
    return { entry, preflight, warned: true }
  }
  const instance = await supervisor.restart(entry)
  await ensureIngress()
  syncPi({ activeDefault: instance, instances: supervisor.list() })
  return { entry, instance, preflight }
}

export function setPublished(idOrSlug: string, publish: boolean): ModelEntry {
  const entry = setModelPublish(idOrSlug, publish)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)
  syncPi({ instances: supervisor.list() })
  return entry
}

export function setFlavor(idOrSlug: string, mlxFlavor: ModelEntry["mlxFlavor"]): ModelEntry {
  const existing = getModel(idOrSlug)
  if (!existing) throw new Error(`unknown model: ${idOrSlug}`)
  if (existing.runtime !== "mlx") {
    throw new Error(`flavor only applies to mlx entries (${existing.slug} is ${existing.runtime})`)
  }
  const entry = setModelFlavor(idOrSlug, mlxFlavor)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)
  syncPi({ instances: supervisor.list() })
  return entry
}

export interface ModelLogTail {
  running: boolean
  lines: string[]
}

// Shared by `athanor logs` and the MCP `model_logs` tool: tail the
// supervisor log for a model's running instance, returning the last
// `maxLines` lines (byte-bounded read, then line slice).
export function readModelLogTail(idOrSlug: string, maxLines = 200): ModelLogTail {
  const entry = getModel(idOrSlug)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)
  const inst = supervisor.list().find(i => i.id === entry.id || i.slug === entry.slug)
  if (!inst) return { running: false, lines: [] }
  const text = tailLog(inst.logFile, Math.max(1024, maxLines * 120))
  const lines = text.split("\n")
  // Files typically end with a newline; drop the trailing empty artifact.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  return { running: true, lines: lines.slice(-maxLines) }
}

export function setFormula(idOrSlug: string, formula: ModelEntry["formula"]): ModelEntry {
  const entry = setModelFormula(idOrSlug, formula)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)
  syncPi({ instances: supervisor.list() })
  return entry
}

export const setPreset = setFormula

function expandHome(p: string): string {
  if (p === "~") return os.homedir()
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2))
  return p
}

function realpathIfExists(p: string): string | null {
  try { return fs.realpathSync(p) } catch { return null }
}

function pathExistsOrSymlink(p: string): boolean {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

function isInside(parent: string, child: string): boolean {
  const realParent = realpathIfExists(parent) ?? path.resolve(parent)
  const realChild = realpathIfExists(child) ?? path.resolve(child)
  const rel = path.relative(realParent, realChild)
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

function isLexicallyInside(parent: string, child: string): boolean {
  const resolvedParent = path.resolve(parent)
  const resolvedChild = path.resolve(child)
  const rel = path.relative(resolvedParent, resolvedChild)
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

function isInsideAny(roots: string[], child: string): string | undefined {
  return roots.find(root => isInside(root, child) || isLexicallyInside(root, child))
}

function removePathRecursive(target: string): void {
  fs.rmSync(target, { recursive: true, force: true })
}

function removeHfSnapshotFromEntry(entry: ModelEntry): boolean {
  const targetPath = entry.path
  if (!pathExistsOrSymlink(targetPath)) return false

  const config = loadConfig()
  const hubRoot = path.join(os.homedir(), ".cache", "huggingface", "hub")
  const envHubRoot = process.env.HF_HOME ? path.join(process.env.HF_HOME, "hub") : undefined
  const configuredMlxRoot = expandHome(config.modelDirs.mlx)
  const configuredLlamaRoot = expandHome(config.modelDirs.llama)
  const mlxRoots = [configuredMlxRoot, hubRoot, ...(envHubRoot ? [envHubRoot] : [])]
  const ggufRoots = [configuredLlamaRoot, ...mlxRoots]
  const resolvedTarget = realpathIfExists(targetPath) ?? targetPath

  if (entry.runtime === "mlx") {
    const matchingRoot = isInsideAny(mlxRoots, targetPath)
    const resolvedRoot = isInsideAny(mlxRoots, resolvedTarget)
    if (!matchingRoot || !resolvedRoot) {
      throw new Error(`refusing to remove snapshot outside HF cache: ${targetPath}`)
    }
    const stat = fs.lstatSync(targetPath)
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(targetPath)
      return true
    }
    // Locate the innermost models--org--repo directory segment.
    const parsed = path.resolve(targetPath)
    const parts = parsed.split(path.sep)
    let modelDirIdx = -1
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i].startsWith("models--")) {
        modelDirIdx = i
        break
      }
    }
    if (modelDirIdx >= 0) {
      const modelRepoDir = parts.slice(0, modelDirIdx + 1).join(path.sep)
      if (isInside(matchingRoot, modelRepoDir) || path.resolve(matchingRoot) === path.dirname(modelRepoDir)) {
        const snapshotsDir = path.join(modelRepoDir, "snapshots")
        let hasOtherSnapshots = false
        if (fs.existsSync(snapshotsDir)) {
          try {
            const targetSnapName = path.basename(parsed)
            hasOtherSnapshots = fs.readdirSync(snapshotsDir).some(name => name !== targetSnapName)
          } catch {
            hasOtherSnapshots = false
          }
        }
        if (!hasOtherSnapshots) {
          removePathRecursive(modelRepoDir)
          return true
        }
        removePathRecursive(parsed)
        return true
      }
    }
    removePathRecursive(resolvedTarget)
    return true
  }

  if (entry.source.type === "hf" && entry.source.file) {
    // GGUF in HF cache or local pull dir: verify containment before deleting.
    const matchingRoot = isInsideAny(ggufRoots, targetPath)
    if (!matchingRoot) {
      throw new Error(`refusing to remove model outside allowed model directories: ${targetPath}`)
    }
    const shardPaths = listGgufShardPaths(targetPath)
    for (const shardPath of shardPaths) {
      if (!isInsideAny(ggufRoots, shardPath)) {
        throw new Error(`refusing to remove model shard outside allowed model directories: ${shardPath}`)
      }
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(shardPath)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) {
        // Never delete shared content-addressed HF blobs/<sha256> directly;
        // unlink only the snapshot symlink itself.
        fs.unlinkSync(shardPath)
        continue
      }
      removePathRecursive(shardPath)
    }
    try {
      const snapshotDir = path.dirname(targetPath)
      if (
        isInsideAny(ggufRoots, snapshotDir) &&
        fs.existsSync(snapshotDir) &&
        fs.readdirSync(snapshotDir).length === 0
      ) {
        fs.rmdirSync(snapshotDir)
      }
    } catch {
      // ignore rmdir cleanup errors
    }
    return true
  }

  return false
}

function removeLocalModelPath(entry: ModelEntry): boolean {
  const shardPaths = entry.runtime === "llama.cpp"
    ? listGgufShardPaths(entry.path)
    : [entry.path]
  let removedAny = false
  for (const shardPath of shardPaths) {
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(shardPath)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(shardPath)
      removedAny = true
      continue
    }
    removePathRecursive(shardPath)
    removedAny = true
  }
  return removedAny
}

export function deleteModelFromDisk(idOrSlug: string): ModelEntry {
  const entry = getModel(idOrSlug)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)

  const running = supervisor.list().some(i => i.id === entry.id || i.slug === entry.slug)
  if (running) {
    throw new Error(`cannot delete model "${entry.slug}" while it is running; stop it first with 'athanor stop ${entry.slug}'`)
  }

  if (pathExistsOrSymlink(entry.path)) {
    const removedPath = entry.source.type === "local"
      ? removeLocalModelPath(entry)
      : removeHfSnapshotFromEntry(entry)

    if (!removedPath) {
      throw new Error(`could not remove files from disk for ${entry.slug}; registry entry left intact`)
    }
  }

  if (!removeModel(entry.id)) throw new Error(`unknown model: ${entry.id}`)
  syncPi({ instances: supervisor.list() })
  return entry
}

export function removeModelEntry(idOrSlug: string): void {
  const entry = getModel(idOrSlug)
  if (!entry) throw new Error(`unknown model: ${idOrSlug}`)
  const running = supervisor.list().some(i => i.id === entry.id || i.slug === entry.slug)
  if (running) {
    throw new Error(`cannot remove model "${entry.slug}" while it is running; stop it first with 'athanor stop ${entry.slug}'`)
  }
  if (!removeModel(idOrSlug)) throw new Error(`unknown model: ${idOrSlug}`)
  syncPi({ instances: supervisor.list() })
}

// Escape hatch for callers that need a direct re-emit without another
// state mutation (for example after config changes that affect pi sync
// shape). Prefer the higher-level operations above for normal flows.
export async function syncPiNow(activeDefault?: ActiveInstance): Promise<void> {
  await reconcileIngressForCurrentState()
  syncPi({ activeDefault, instances: supervisor.list() })
}
