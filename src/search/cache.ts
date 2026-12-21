import * as crypto from "crypto"
import * as fs from "fs"
import * as path from "path"
import { PATHS } from "../config/index.js"
import type { SearchSelectionHint } from "./hf.js"

const CACHE_DIR = path.join(PATHS.base, "cache")
const REPO_HINTS_PATH = path.join(CACHE_DIR, "search-repo-hints.json")
const CACHE_VERSION = 2
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

interface CachedHintEntry {
  hint: SearchSelectionHint
  updatedAt: number
}

interface RepoHintCacheFile {
  version: number
  repos: Record<string, CachedHintEntry>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function validateHint(raw: unknown): SearchSelectionHint | null {
  if (!isPlainObject(raw)) return null
  const hint: SearchSelectionHint = {}

  if (raw.runtime !== undefined) {
    if (raw.runtime !== "mlx" && raw.runtime !== "llama.cpp") return null
    hint.runtime = raw.runtime
  }
  if (raw.defaultFile !== undefined) {
    if (typeof raw.defaultFile !== "string") return null
    hint.defaultFile = raw.defaultFile
  }
  if (raw.defaultFileSizeBytes !== undefined) {
    if (!isFiniteNumber(raw.defaultFileSizeBytes)) return null
    hint.defaultFileSizeBytes = raw.defaultFileSizeBytes
  }
  if (raw.ggufFileCount !== undefined) {
    if (!isFiniteNumber(raw.ggufFileCount)) return null
    hint.ggufFileCount = raw.ggufFileCount
  }
  if (raw.ggufSelectableCount !== undefined) {
    if (!isFiniteNumber(raw.ggufSelectableCount)) return null
    hint.ggufSelectableCount = raw.ggufSelectableCount
  }
  if (raw.ggufCandidates !== undefined) {
    if (!Array.isArray(raw.ggufCandidates)) return null
    const candidates: Array<{ name: string; sizeBytes?: number }> = []
    for (const item of raw.ggufCandidates) {
      if (!isPlainObject(item) || typeof item.name !== "string") return null
      if (item.sizeBytes !== undefined && !isFiniteNumber(item.sizeBytes)) return null
      candidates.push(item.sizeBytes !== undefined ? { name: item.name, sizeBytes: item.sizeBytes } : { name: item.name })
    }
    hint.ggufCandidates = candidates
  }
  if (raw.ggufArchitecture !== undefined) {
    if (typeof raw.ggufArchitecture !== "string") return null
    hint.ggufArchitecture = raw.ggufArchitecture
  }
  if (raw.ggufContextLength !== undefined) {
    if (!isFiniteNumber(raw.ggufContextLength)) return null
    hint.ggufContextLength = raw.ggufContextLength
  }
  if (raw.ggufTotalSizeBytes !== undefined) {
    if (!isFiniteNumber(raw.ggufTotalSizeBytes)) return null
    hint.ggufTotalSizeBytes = raw.ggufTotalSizeBytes
  }
  if (raw.baseModel !== undefined) {
    if (typeof raw.baseModel !== "string") return null
    hint.baseModel = raw.baseModel
  }
  if (raw.cardLicense !== undefined) {
    if (typeof raw.cardLicense !== "string") return null
    hint.cardLicense = raw.cardLicense
  }

  return hint
}

function atomicWrite(filepath: string, data: string): void {
  const tmp = `${filepath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`
  try {
    fs.writeFileSync(tmp, data, "utf8")
    fs.renameSync(tmp, filepath)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

function loadCacheFile(): RepoHintCacheFile {
  const emptyRepos = Object.create(null) as Record<string, CachedHintEntry>
  try {
    if (!fs.existsSync(REPO_HINTS_PATH)) return { version: CACHE_VERSION, repos: emptyRepos }
    const raw = JSON.parse(fs.readFileSync(REPO_HINTS_PATH, "utf8")) as unknown
    if (
      !isPlainObject(raw) ||
      raw.version !== CACHE_VERSION ||
      !isPlainObject(raw.repos)
    ) {
      return { version: CACHE_VERSION, repos: emptyRepos }
    }
    const repos = Object.create(null) as Record<string, CachedHintEntry>
    for (const [repo, entry] of Object.entries(raw.repos)) {
      if (FORBIDDEN_KEYS.has(repo)) continue
      if (!isPlainObject(entry)) continue
      if (!isFiniteNumber(entry.updatedAt)) continue
      const hint = validateHint(entry.hint)
      if (!hint) continue
      repos[repo] = { hint, updatedAt: entry.updatedAt }
    }
    return { version: CACHE_VERSION, repos }
  } catch {
    return { version: CACHE_VERSION, repos: emptyRepos }
  }
}

function saveCacheFile(cache: RepoHintCacheFile): void {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  atomicWrite(REPO_HINTS_PATH, JSON.stringify(cache, null, 2))
}

export function loadRepoHintCache(): Record<string, SearchSelectionHint> {
  const now = Date.now()
  const cache = loadCacheFile()
  const out: Record<string, SearchSelectionHint> = {}
  for (const [repo, entry] of Object.entries(cache.repos)) {
    if (FORBIDDEN_KEYS.has(repo)) continue
    if (now - entry.updatedAt > MAX_AGE_MS) continue
    out[repo] = entry.hint
  }
  return out
}

export function saveRepoHint(repo: string, hint: SearchSelectionHint): void {
  if (!repo || FORBIDDEN_KEYS.has(repo)) return
  const validated = validateHint(hint)
  if (!validated) return
  const now = Date.now()
  const cache = loadCacheFile()
  const pruned = Object.create(null) as Record<string, CachedHintEntry>
  for (const [key, entry] of Object.entries(cache.repos)) {
    if (FORBIDDEN_KEYS.has(key)) continue
    if (now - entry.updatedAt > MAX_AGE_MS) continue
    pruned[key] = entry
  }
  pruned[repo] = { hint: validated, updatedAt: now }
  saveCacheFile({ version: CACHE_VERSION, repos: pruned })
}
