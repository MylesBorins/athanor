import * as fs from "fs"
import * as path from "path"
import type { ModelEntry } from "../types/index.js"
import {
  materializeRegistryEntry,
  pullToMaterializeInput
} from "../registry/materialize.js"
import { getModelDirs } from "../config/index.js"
import {
  fetchRepoInfo,
  inferRuntimeFromRepo,
  listGgufFiles,
  repoToDirName,
  validateRelativeFilePath,
  validateRepoId
} from "./api.js"
import { runHfDownload, resolveMlxSnapshot, type ProgressEvent } from "./download.js"
import {
  detectGgufEngram,
  detectMlxCapabilities,
  isMmprojGguf,
  isMtpSidecarGguf,
  pickBestMmproj
} from "../discovery/scanner.js"
import {
  ggufShardGroupKey,
  parseGgufShardFile,
  type GgufShardInfo
} from "../registry/gguf-shards.js"

export { fetchRepoInfo, inferRuntimeFromRepo, listGgufFiles } from "./api.js"

export interface PullOptions {
  repo: string
  file?: string
  revision?: string
  mmproj?: boolean
  onLine?: (line: string) => void
  // Structured progress stream from the huggingface_hub sidecar.
  // Consumers render their own progress UI from these events.
  onEvent?: (event: ProgressEvent) => void
  // See DownloadOptions.signal — aborting SIGTERM/SIGKILLs the
  // sidecar and rejects with PullAbortedError. No registry entry
  // is written on abort.
  signal?: AbortSignal
}

export interface PullResult {
  entry: ModelEntry
}

function selectableGgufFiles(ggufs: Array<{ rfilename: string }>): string[] {
  const names = ggufs.map(g => g.rfilename).filter(name => !isMmprojGguf(name) && !isMtpSidecarGguf(name))
  const shardGroups = new Map<string, Array<{ name: string; index: number; total: number }>>()
  const standalone: string[] = []
  for (const name of names) {
    const shard = parseGgufShardFile(name)
    if (shard) {
      const key = ggufShardGroupKey(shard)
      const list = shardGroups.get(key) ?? []
      list.push({ name, index: shard.index, total: shard.total })
      shardGroups.set(key, list)
    } else {
      standalone.push(name)
    }
  }
  const primaries: string[] = []
  for (const shards of shardGroups.values()) {
    const first = shards.find(s => s.index === 1)
    if (first && shards.length === first.total) primaries.push(first.name)
  }
  return [...standalone, ...primaries]
}

function resolveGgufPullPatterns(
  selectedFile: string,
  allGgufs: Array<{ rfilename: string }>,
  includeMmproj?: boolean
): { primaryFile: string; shardFiles: string[]; allowPatterns?: string[]; mmprojFile?: string } {
  const names = allGgufs.map(g => g.rfilename)
  let primaryFile = selectedFile
  let shardFiles = [selectedFile]

  const shard = parseGgufShardFile(selectedFile)
  if (shard) {
    const groupKey = ggufShardGroupKey(shard)
    const siblings = names
      .map(name => ({ name, parsed: parseGgufShardFile(name) }))
      .filter((x): x is { name: string; parsed: GgufShardInfo } =>
        x.parsed !== null && ggufShardGroupKey(x.parsed) === groupKey
      )
      .sort((a, b) => a.parsed.index - b.parsed.index)
    if (siblings.length > 0) {
      shardFiles = siblings.map(s => s.name)
      const first = siblings.find(s => s.parsed.index === 1)
      if (first) primaryFile = first.name
    }
  }

  const mmprojFile = includeMmproj ? pickBestMmproj(names) : undefined
  const patterns = mmprojFile ? [...shardFiles, mmprojFile] : shardFiles
  return {
    primaryFile,
    shardFiles,
    allowPatterns: patterns.length > 1 ? patterns : undefined,
    mmprojFile
  }
}

export async function pull(opts: PullOptions): Promise<PullResult> {
  validateRepoId(opts.repo)
  if (opts.file !== undefined) {
    validateRelativeFilePath(opts.file)
  }

  const info = await fetchRepoInfo(opts.repo, opts.revision)
  const runtime = inferRuntimeFromRepo(info)
    ?? (opts.file?.toLowerCase().endsWith(".gguf") ? "llama.cpp" : null)
  if (!runtime) {
    throw new Error(
      `Could not infer runtime for ${opts.repo}; specify --file <name.gguf> for llama.cpp`
    )
  }

  let file = opts.file
  if (file && Array.isArray(info.siblings) && !info.siblings.some(s => s.rfilename === file)) {
    throw new Error(`File "${file}" was not found in ${opts.repo}`)
  }
  let ggufPullPlan: ReturnType<typeof resolveGgufPullPatterns> | undefined
  if (runtime === "llama.cpp") {
    const ggufs = listGgufFiles(info) ?? []
    if (!file) {
      const selectable = selectableGgufFiles(ggufs)
      if (selectable.length === 1) file = selectable[0]!
      else {
        const available = selectable.length > 0 ? selectable : ggufs.map(g => g.rfilename)
        throw new Error(
          `Multiple GGUF files in ${opts.repo}; specify --file <name.gguf>. Available: ${available.join(", ")}`
        )
      }
    }
    ggufPullPlan = resolveGgufPullPatterns(file, ggufs, opts.mmproj)
    file = ggufPullPlan.primaryFile
  }

  const dirs = getModelDirs()
  const localDir = runtime === "mlx"
    ? dirs.mlx
    : path.join(dirs.llama, repoToDirName(opts.repo))

  if (runtime === "llama.cpp") {
    validateRelativeFilePath(file!, localDir)
    if (ggufPullPlan) {
      for (const f of ggufPullPlan.shardFiles) validateRelativeFilePath(f, localDir)
      if (ggufPullPlan.mmprojFile) validateRelativeFilePath(ggufPullPlan.mmprojFile, localDir)
    }
  }

  const downloadedPath = await runHfDownload({
    repo: opts.repo,
    localDir,
    file,
    allowPatterns: ggufPullPlan?.allowPatterns,
    revision: opts.revision,
    onLine: opts.onLine,
    onEvent: opts.onEvent,
    signal: opts.signal
  })

  const resolvedPath = runtime === "llama.cpp"
    ? path.join(localDir, file!)
    : downloadedPath ?? resolveMlxSnapshot(localDir, opts.repo, opts.revision)

  if (runtime === "mlx" && !resolvedPath) {
    throw new Error(`Downloaded ${opts.repo}, but could not resolve its local HF snapshot path`)
  }
  const materializedPath = resolvedPath!
  if (!fs.existsSync(materializedPath)) {
    throw new Error(
      `Downloaded ${opts.repo}, but expected path does not exist on disk: ${materializedPath}`
    )
  }

  // resolvedPath for MLX points at snapshots/<hash>/ — that's where
  // config.json lives and what detectMlxCapabilities expects.
  const mlxCapabilities = runtime === "mlx" ? detectMlxCapabilities(materializedPath) : undefined

  if (runtime === "llama.cpp" && ggufPullPlan) {
    const shardPaths = ggufPullPlan.shardFiles.map(f => path.join(localDir, f))
    let totalSize = 0
    let countedAny = false
    for (const sp of shardPaths) {
      try {
        totalSize += fs.statSync(sp).size
        countedAny = true
      } catch { /* file may not exist in mocked tests */ }
    }
    let mmprojPath: string | undefined
    const primaryDir = path.dirname(materializedPath)
    if (ggufPullPlan.mmprojFile) {
      const candidate = path.join(localDir, ggufPullPlan.mmprojFile)
      if (fs.existsSync(candidate)) mmprojPath = candidate
    } else {
      for (const searchDir of [primaryDir, localDir]) {
        if (!fs.existsSync(searchDir)) continue
        try {
          const siblingMmproj = pickBestMmproj(fs.readdirSync(searchDir))
          if (siblingMmproj) {
            mmprojPath = path.join(searchDir, siblingMmproj)
            break
          }
        } catch { /* ignore */ }
      }
    }
    const baseInput = pullToMaterializeInput(
      opts.repo,
      file,
      opts.revision,
      runtime,
      materializedPath,
      mlxCapabilities,
      {
        ...(countedAny ? { sizeBytes: totalSize } : {}),
        ...(mmprojPath ? { mmprojPath } : {})
      }
    )
    if (!baseInput.capabilities?.includes("engram") && shardPaths.length > 1) {
      for (const extraShard of shardPaths.slice(1)) {
        if (detectGgufEngram(extraShard)) {
          baseInput.capabilities = [...(baseInput.capabilities ?? []), "engram"]
          break
        }
      }
    }
    return {
      entry: materializeRegistryEntry(baseInput).entry
    }
  }

  return {
    entry: materializeRegistryEntry(
      pullToMaterializeInput(opts.repo, file, opts.revision, runtime, materializedPath, mlxCapabilities)
    ).entry
  }
}
