import type { RuntimeType } from "../types/index.js"
import { encodeRepoId, fetchRepoInfo, fetchRepoTree, type HfSibling } from "../pull/api.js"
import { hfHeaders } from "../pull/hf-token.js"
import { ggufShardGroupKey, parseGgufShardFile } from "../registry/gguf-shards.js"

// Hub model search. Reference:
// https://huggingface.co/docs/hub/api#get-apimodels
// Relevant query parameters: search, author, filter (tag), sort,
// direction, limit. The `filter` parameter is tag-based: "mlx" and
// "gguf" are both widely-applied tags on the Hub.

export type SearchFilter = "mlx" | "gguf" | "any"
// "size" has no server-side equivalent on the Hub API; we ask the
// server for popularity-ranked candidates and re-sort client-side.
export type SearchSort = "downloads" | "likes" | "trending" | "modified" | "size" | "fit"

export interface SearchOpts {
  query?: string
  filter?: SearchFilter
  author?: string
  sort?: SearchSort
  limit?: number
  signal?: AbortSignal
}

export interface SearchResult {
  id: string
  downloads?: number
  likes?: number
  lastModified?: string
  // Hub-computed trending score; returned when the caller requests
  // it via expand[] or sort=trendingScore. Used by client-side sort
  // when merging mlx + gguf streams under filter="any".
  trendingScore?: number
  tags: string[]
  runtime?: RuntimeType
  license?: string
  pipelineTag?: string
  // On-disk size of the model weights in bytes. For GGUF we take
  // gguf.totalFileSize (when the Hub has indexed it); for MLX/
  // safetensors we sum parameters dict × bytes-per-dtype. Undefined
  // for repos the Hub hasn't parsed.
  sizeBytes?: number
  // Result came from an exact repo-id fallback rather than the normal
  // runtime-tag search, so callers can label it differently if needed.
  sourceFallback?: "exact-repo"
}

export interface SearchSelectionHint {
  runtime?: RuntimeType
  defaultFile?: string
  defaultFileSizeBytes?: number
  ggufFileCount?: number
  ggufSelectableCount?: number
  ggufCandidates?: Array<{ name: string; sizeBytes?: number }>
  ggufArchitecture?: string
  ggufContextLength?: number
  ggufTotalSizeBytes?: number
  baseModel?: string
  cardLicense?: string
}

export class HfSearchRateLimitError extends Error {
  readonly status = 429
  readonly url: string

  constructor(url: string) {
    super(`HF search 429 for ${url}`)
    this.name = "HfSearchRateLimitError"
    this.url = url
  }
}

const API = "https://huggingface.co/api/models"
const HF_ORIGIN = "https://huggingface.co"
const FETCH_TIMEOUT_MS = 15_000

function fetchSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
}

function sortParam(sort: SearchSort): string {
  switch (sort) {
    case "downloads": return "downloads"
    case "likes":     return "likes"
    case "trending":  return "trendingScore"
    case "modified":  return "lastModified"
    // No server-side fit/size sort. Use downloads to bias toward results
    // that actually carry useful metadata, then re-sort client-side.
    case "size":      return "downloads"
    case "fit":       return "downloads"
  }
}

// Numeric value for the active sort key. Missing fields return -1 so
// entries the Hub hasn't indexed sink to the bottom instead of being
// hoisted to the top (which would happen with a `?? 0` default when
// counts are non-negative).
function sortValue(sort: SearchSort, r: SearchResult): number {
  switch (sort) {
    case "downloads": return r.downloads ?? -1
    case "likes":     return r.likes ?? -1
    case "trending":  return r.trendingScore ?? -1
    case "modified": {
      if (!r.lastModified) return -1
      const ts = Date.parse(r.lastModified)
      return Number.isNaN(ts) ? -1 : ts
    }
    case "size":      return r.sizeBytes ?? -1
    case "fit":       return r.downloads ?? -1
  }
}

// Client-side sort used to globally merge the mlx + gguf streams when
// filter="any" (each stream is server-sorted independently, so a
// simple interleave leaves the union out of order on the active key).
// Also used by the TUI to re-sort across paginated page boundaries
// for the same reason. Descending in all cases.
export function sortByKey(sort: SearchSort, rs: SearchResult[]): SearchResult[] {
  return [...rs].sort((a, b) => sortValue(sort, b) - sortValue(sort, a))
}

// Retained as a thin alias so existing callers that specifically want
// a size sort (e.g. single-filter TUI loads where the server sort is
// popularity) read clearly at the call site.
function sortBySize(rs: SearchResult[]): SearchResult[] {
  return sortByKey("size", rs)
}

function extractLicense(tags: string[]): string | undefined {
  const t = tags.find(x => x.startsWith("license:"))
  return t ? t.slice("license:".length) : undefined
}

const MLX_NAME_RE = /(?:^|[^a-z0-9])mlx(?:$|[^a-z0-9])/i
const GGUF_NAME_RE = /(?:^|[^a-z0-9])gguf(?:$|[^a-z0-9])/i

function runtimeFromTags(id: string, tags: string[]): RuntimeType | undefined {
  if (tags.includes("gguf")) return "llama.cpp"
  if (tags.includes("mlx")) return "mlx"
  if (MLX_NAME_RE.test(id)) return "mlx"
  if (GGUF_NAME_RE.test(id)) return "llama.cpp"
  return undefined
}

// Bytes-per-element for safetensors dtype names. Missing entries
// contribute 0 to the total, which is safer than guessing for a
// dtype we don't know.
const DTYPE_BYTES: Record<string, number> = {
  F64: 8, I64: 8, U64: 8,
  F32: 4, I32: 4, U32: 4,
  BF16: 2, F16: 2, I16: 2, U16: 2,
  I8: 1, U8: 1, BOOL: 1,
  F8_E4M3: 1, F8_E5M2: 1
}

function inferQuantBits(id: string, tags: string[]): number | undefined {
  for (const tag of tags) {
    const m = tag.match(/^(\d+)-bit$/i)
    if (m) return Number(m[1])
  }
  const idMatch = id.match(/(?:^|[^a-z0-9])(\d+)bit(?:$|[^a-z0-9])/i)
  return idMatch ? Number(idMatch[1]) : undefined
}

function sizeFromSafetensors(st: unknown, id = "", tags: string[] = []): number | undefined {
  if (!st || typeof st !== "object") return undefined
  const stObj = st as { parameters?: unknown; total?: unknown }
  const params = stObj.parameters
  if (!params || typeof params !== "object") return undefined
  const entries = Object.entries(params as Record<string, unknown>)
  const paramSum = entries.reduce((sum, [, count]) => sum + (typeof count === "number" ? count : 0), 0)
  const declaredTotal = typeof stObj.total === "number" && stObj.total > 0 ? stObj.total : undefined
  const quantBits = inferQuantBits(id, tags)
  // HF's safetensors indexer sometimes reports logical (unpacked) parameter counts
  // under U32 for quantized MLX checkpoints (so sum(parameters) === total), rather
  // than packed uint32 element counts (where sum(parameters) << total).
  const u32IsUnpacked =
    quantBits !== undefined &&
    quantBits > 0 &&
    quantBits < 32 &&
    declaredTotal !== undefined &&
    paramSum >= declaredTotal * 0.9

  let total = 0
  for (const [dtype, count] of entries) {
    if (typeof count !== "number") continue
    const bytes = dtype === "U32" && u32IsUnpacked
      ? quantBits / 8
      : DTYPE_BYTES[dtype]
    if (bytes) total += bytes * count
  }
  return total > 0 ? Math.round(total) : undefined
}

function sizeFromGguf(gg: unknown): number | undefined {
  if (!gg || typeof gg !== "object") return undefined
  const n = (gg as { totalFileSize?: unknown }).totalFileSize
  return typeof n === "number" && n > 0 ? n : undefined
}

function sizeFromUsedStorage(used: unknown): number | undefined {
  return typeof used === "number" && used > 0 ? used : undefined
}

function resolveRepoSizeBytes(b: Record<string, unknown>, id: string, tags: string[]): number | undefined {
  const ggufSize = sizeFromGguf(b.gguf)
  if (ggufSize !== undefined) return ggufSize
  const stSize = sizeFromSafetensors(b.safetensors, id, tags)
  const storageSize = sizeFromUsedStorage(b.usedStorage)
  if (stSize !== undefined && storageSize !== undefined) {
    return stSize > storageSize * 1.25 ? storageSize : stSize
  }
  return stSize ?? storageSize
}
// Pipeline tags that are definitively not text-generation-compatible.
// Models with these tags cannot be served by mlx_lm / llama-server so
// we filter them out of search results. Everything else (including
// unknown future tags) passes through — better to surface a model the
// user can try than to silently hide it.
const DISALLOWED_PIPELINE_TAGS = new Set([
  "automatic-speech-recognition",
  "text-to-speech",
  "audio-to-audio",
  "feature-extraction",
  "image-classification",
  "text-classification",
  "token-classification",
  "question-answering",
  "sentence-similarity",
  "object-detection",
  "image-segmentation",
  "image-to-text",
  "visual-question-answering",
  "document-question-answering",
  "text-to-image",
  "image-to-image",
  "zero-shot-image-classification",
  "depth-estimation"
])

function isLikelyAthanorSearchCandidate(tags: string[], pipelineTag?: string): boolean {
  if (pipelineTag && DISALLOWED_PIPELINE_TAGS.has(pipelineTag)) return false
  return !tags.some(tag => DISALLOWED_PIPELINE_TAGS.has(tag))
}

function parseOne(raw: unknown, sourceFallback?: "exact-repo"): SearchResult | null {
  if (!raw || typeof raw !== "object") return null
  const b = raw as Record<string, unknown>
  if (b.private === true || b.gated === true) return null
  const tags = Array.isArray(b.tags)
    ? b.tags.filter((t): t is string => typeof t === "string")
    : []
  const pipelineTag = typeof b.pipeline_tag === "string"
    ? b.pipeline_tag
    : typeof b.pipelineTag === "string"
      ? b.pipelineTag
      : undefined
  if (!isLikelyAthanorSearchCandidate(tags, pipelineTag)) return null

  const rawId = String(b.id ?? b.modelId ?? "")
  if (!rawId) return null
  const runtime = runtimeFromTags(rawId, tags)
  return {
    id: rawId,
    downloads: typeof b.downloads === "number" ? b.downloads : undefined,
    likes: typeof b.likes === "number" ? b.likes : undefined,
    lastModified: typeof b.lastModified === "string" ? b.lastModified : undefined,
    trendingScore: typeof b.trendingScore === "number" ? b.trendingScore : undefined,
    tags,
    runtime,
    license: extractLicense(tags),
    pipelineTag,
    sizeBytes: resolveRepoSizeBytes(b, rawId, tags),
    sourceFallback
  }
}

function parse(body: unknown): SearchResult[] {
  if (!Array.isArray(body)) return []
  return body.flatMap((raw): SearchResult[] => {
    const parsed = parseOne(raw)
    if (!parsed?.runtime) return []
    return [parsed]
  }).filter(r => r.id.length > 0)
}

// HF returns 50 results per page when expand[] is set; sending a
// larger limit is silently capped. Asking for the cap minimizes the
// number of round-trips needed to reach the underlying-biggest models
// the user is scrolling toward.
const PAGE_SIZE = 50

function parseOwnerQuery(opts: SearchOpts): { owner?: string; listQuery?: string } {
  const trimmed = opts.query?.trim()
  if (!trimmed) return {}
  if (!opts.author) {
    const match = trimmed.match(/^([^\s/]+)\/([^/]*)$/)
    if (match) {
      const owner = match[1]!
      const rest = match[2]!.trim()
      return {
        owner,
        listQuery: rest ? `${owner} ${rest}` : owner
      }
    }
  }
  return {
    listQuery: trimmed.replace(/\//g, " ").replace(/\s+/g, " ").trim() || undefined
  }
}

function buildSearchUrl(filterTag: string | null, opts: SearchOpts): string {
  const params = new URLSearchParams()
  const { listQuery } = parseOwnerQuery(opts)
  if (listQuery)   params.set("search", listQuery)
  if (opts.author) params.set("author", opts.author)
  if (filterTag)   params.set("filter", filterTag)
  params.set("sort", sortParam(opts.sort ?? "downloads"))
  params.set("direction", "-1")
  params.set("limit", String(opts.limit ?? PAGE_SIZE))
  // expand[] surfaces per-repo size info: gguf.totalFileSize for
  // llama.cpp repos, safetensors.parameters for MLX/transformers.
  // When any expand[] is set, the API switches to an opt-in shape,
  // so we must also re-request the default fields we rely on.
  for (const field of [
    "gguf", "safetensors",
    "downloads", "likes", "lastModified", "tags", "trendingScore", "pipeline_tag"
  ]) params.append("expand[]", field)
  return `${API}?${params.toString()}`
}

// Pulls the rel="next" target out of a Link header. The Hub uses the
// RFC 5988 form `<url>; rel="next", <url>; rel="prev"`.
// Strictly validates that the URL stays on https://huggingface.co/api/models
// so an untrusted Link header can never exfiltrate HF_TOKEN elsewhere.
function parseLinkNext(link: string | null): string | undefined {
  if (!link) return undefined
  for (const part of link.split(",")) {
    const m = part.trim().match(/^<([^>]+)>\s*;\s*rel="?next"?$/)
    if (!m) continue
    try {
      const parsed = new URL(m[1]!)
      if (parsed.origin !== HF_ORIGIN) continue
      if (parsed.pathname !== "/api/models" && !parsed.pathname.startsWith("/api/models/")) continue
      return parsed.toString()
    } catch {
      continue
    }
  }
  return undefined
}

async function fetchPage(url: string, signal?: AbortSignal): Promise<{ results: SearchResult[]; next?: string }> {
  const res = await fetch(url, { headers: hfHeaders(), signal: fetchSignal(signal) })
  if (res.status === 429) throw new HfSearchRateLimitError(url)
  if (!res.ok) throw new Error(`HF search ${res.status} for ${url}`)
  const results = parse(await res.json())
  const next = parseLinkNext(res.headers.get("link"))
  return { next, results }
}

async function queryOne(filterTag: string | null, opts: SearchOpts): Promise<SearchResult[]> {
  const { results } = await fetchPage(buildSearchUrl(filterTag, opts), opts.signal)
  return results
}

function looksLikeRepoId(query: string | undefined): boolean {
  if (!query) return false
  const q = query.trim()
  if (!q || q.includes(" ")) return false
  const parts = q.split("/")
  return parts.length === 2 && parts.every(Boolean)
}

async function queryExactRepo(repo: string, signal?: AbortSignal): Promise<SearchResult[]> {
  let encodedRepo: string
  try {
    encodedRepo = encodeRepoId(repo)
  } catch {
    return []
  }
  const url = `${API}/${encodedRepo}`
  const res = await fetch(url, { headers: hfHeaders(), signal: fetchSignal(signal) })
  // HF returns 401 (not 404) for unauthenticated requests to nonexistent or
  // private repo paths like partial prefixes ("unsloth/Q"), and 403 for
  // forbidden/gated ones. Treat those as a miss so prefix searches still work.
  if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) return []
  if (res.status === 429) throw new HfSearchRateLimitError(url)
  if (!res.ok) throw new Error(`HF search ${res.status} for ${url}`)
  const parsed = parseOne(await res.json(), "exact-repo")
  return parsed ? [parsed] : []
}

function withMlxKeyword(query: string | undefined): string {
  const trimmed = query?.trim() ?? ""
  if (!trimmed) return "mlx"
  return MLX_NAME_RE.test(trimmed) ? trimmed : `${trimmed} mlx`
}

function shouldSearchUntaggedMlx(opts: SearchOpts, filter: SearchFilter): boolean {
  if (filter !== "mlx" && filter !== "any") return false
  return Boolean(opts.query?.trim() || opts.author?.trim())
}

function matchesFilter(result: SearchResult, filter: SearchFilter): boolean {
  if (filter === "mlx") return result.runtime === "mlx"
  if (filter === "gguf") return result.runtime === "llama.cpp"
  return true
}

function matchesOwner(result: SearchResult, owner: string | undefined): boolean {
  if (!owner) return true
  return result.id.toLowerCase().startsWith(`${owner.toLowerCase()}/`)
}

function buildUntaggedMlxUrl(opts: SearchOpts): string {
  const { listQuery } = parseOwnerQuery(opts)
  return buildSearchUrl(null, { ...opts, query: withMlxKeyword(listQuery) })
}

async function fetchUntaggedMlxPage(url: string, signal?: AbortSignal): Promise<{ results: SearchResult[]; next?: string }> {
  try {
    const page = await fetchPage(url, signal)
    return {
      results: page.results.filter(r => r.runtime === "mlx"),
      next: page.next
    }
  } catch {
    return { results: [], next: undefined }
  }
}

async function queryExactRepoForFilter(
  query: string | undefined,
  filter: SearchFilter,
  signal?: AbortSignal
): Promise<SearchResult[]> {
  if (!looksLikeRepoId(query)) return []
  const exact = await queryExactRepo(query!.trim(), signal)
  return exact.filter(r => matchesFilter(r, filter))
}

function dedupe(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>()
  const out: SearchResult[] = []
  for (const r of results) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    out.push(r)
  }
  return out
}

// Runs runtime-tagged HF Hub queries, plus a name-based MLX fallback when a
// query or author is set (HF only auto-tags `.gguf` repos; MLX repos use
// `.safetensors` and may omit the `mlx` tag). For exact `owner/name` queries,
// fetches the repo directly. Results are deduped and ordered descending on the
// active sort key.
export async function searchModels(opts: SearchOpts = {}): Promise<SearchResult[]> {
  const filter = opts.filter ?? "any"
  const sort   = opts.sort   ?? "downloads"
  const { owner } = parseOwnerQuery(opts)
  const exactPromise = queryExactRepoForFilter(opts.query, filter, opts.signal)
  const untaggedMlxPromise = shouldSearchUntaggedMlx(opts, filter)
    ? fetchUntaggedMlxPage(buildUntaggedMlxUrl(opts), opts.signal).then(p => p.results)
    : Promise.resolve([] as SearchResult[])

  let merged: SearchResult[]
  if (filter === "mlx" || filter === "gguf") {
    const hasSecondary = looksLikeRepoId(opts.query) || shouldSearchUntaggedMlx(opts, filter)
    const [primary, untaggedMlx, exact] = await Promise.all([
      queryOne(filter, opts),
      untaggedMlxPromise,
      exactPromise
    ])
    const combined = dedupe([...primary, ...untaggedMlx, ...exact]).filter(r => matchesOwner(r, owner))
    merged = hasSecondary ? sortByKey(sort, combined) : combined
  } else {
    const [mlx, gguf, untaggedMlx, exact] = await Promise.all([
      queryOne("mlx", opts),
      queryOne("gguf", opts),
      untaggedMlxPromise,
      exactPromise
    ])
    merged = sortByKey(sort, dedupe([...mlx, ...gguf, ...untaggedMlx, ...exact]).filter(r => matchesOwner(r, owner)))
  }
  if (filter !== "any" && sort === "size") merged = sortBySize(merged)
  return merged.slice(0, opts.limit ?? 20)
}

// Opaque cursor passed back to searchModelsPage to fetch the next
// page. Streams paginate independently; any side may exhaust before the others.
export interface SearchCursor {
  one?:  string
  mlx?:  string
  gguf?: string
  raw?:  string
}

export interface SearchPage {
  results: SearchResult[]
  // When undefined, all underlying streams are exhausted.
  cursor?: SearchCursor
}

// Fetch one page of results. On the first call, omit `cursor`; the
// returned cursor (if any) is opaque and should be passed back on the
// next call. Multi-stream pages are globally sorted by the active key;
// callers are still responsible for re-sorting across page boundaries
// (see SearchBrowser).
export async function searchModelsPage(
  opts: SearchOpts = {},
  cursor?: SearchCursor
): Promise<SearchPage> {
  const filter = opts.filter ?? "any"
  const sort   = opts.sort   ?? "downloads"
  const { owner } = parseOwnerQuery(opts)
  const firstPage = cursor === undefined
  const exactPromise = firstPage
    ? queryExactRepoForFilter(opts.query, filter, opts.signal)
    : Promise.resolve([] as SearchResult[])
  const rawUrl = cursor?.raw ?? (firstPage && shouldSearchUntaggedMlx(opts, filter)
    ? buildUntaggedMlxUrl(opts)
    : undefined)

  if (filter === "mlx" || filter === "gguf") {
    const oneUrl = cursor?.one ?? (firstPage ? buildSearchUrl(filter, opts) : undefined)
    const hasSecondary = Boolean(rawUrl) || (firstPage && looksLikeRepoId(opts.query))
    const [primary, raw, exact] = await Promise.all([
      oneUrl ? fetchPage(oneUrl, opts.signal) : Promise.resolve({ results: [] as SearchResult[], next: undefined }),
      rawUrl ? fetchUntaggedMlxPage(rawUrl, opts.signal) : Promise.resolve({ results: [] as SearchResult[], next: undefined }),
      exactPromise
    ])
    const combined = dedupe([...primary.results, ...raw.results, ...exact]).filter(r => matchesOwner(r, owner))
    const results = hasSecondary ? sortByKey(sort, combined) : combined
    const next: SearchCursor = {}
    if (primary.next) next.one = primary.next
    if (raw.next) next.raw = raw.next
    return {
      results,
      cursor: (next.one || next.raw) ? next : undefined
    }
  }

  // filter === "any": paginate mlx, gguf, and optional untagged-mlx streams
  // independently, then globally sort the combined page by the active key.
  const mlxUrl  = cursor?.mlx  ?? (firstPage ? buildSearchUrl("mlx", opts) : undefined)
  const ggufUrl = cursor?.gguf ?? (firstPage ? buildSearchUrl("gguf", opts) : undefined)
  const [mlx, gguf, raw, extra] = await Promise.all([
    mlxUrl ? fetchPage(mlxUrl, opts.signal) : Promise.resolve({ results: [] as SearchResult[], next: undefined }),
    ggufUrl ? fetchPage(ggufUrl, opts.signal) : Promise.resolve({ results: [] as SearchResult[], next: undefined }),
    rawUrl ? fetchUntaggedMlxPage(rawUrl, opts.signal) : Promise.resolve({ results: [] as SearchResult[], next: undefined }),
    exactPromise
  ])
  const merged = sortByKey(sort, dedupe([...mlx.results, ...gguf.results, ...raw.results, ...extra]).filter(r => matchesOwner(r, owner)))
  const next: SearchCursor = {}
  if (mlx.next) next.mlx = mlx.next
  if (gguf.next) next.gguf = gguf.next
  if (raw.next) next.raw = raw.next
  return {
    results: merged,
    cursor: (next.mlx || next.gguf || next.raw) ? next : undefined
  }
}

function isMmproj(name: string): boolean {
  return /(^|\/)mmproj[-_]/i.test(name)
}

function isMtpSidecar(name: string): boolean {
  return /(^|\/)mtp[-_.]/i.test(name)
}

function quantRank(name: string): number {
  const n = name.toUpperCase()
  if (n.includes("UD-Q4_K_XL") || n.includes("Q4_K_XL")) return 1050
  if (n.includes("Q4_K_M")) return 1000
  if (n.includes("UD-IQ4_XS")) return 950
  if (n.includes("Q5_K_M")) return 900
  if (n.includes("Q6_K")) return 800
  if (n.includes("Q4_K_S")) return 700
  if (n.includes("Q8_0")) return 600
  if (/Q\d+_K_[A-Z]+/.test(n)) return 500
  if (/IQ4/.test(n)) return 400
  if (/IQ3/.test(n)) return 300
  if (/IQ2/.test(n)) return 200
  return 100
}

function ggufCandidates(siblings: HfSibling[], treeSizes?: Map<string, number>): HfSibling[] {
  const standalone: HfSibling[] = []
  const shardGroups = new Map<string, Array<{ sibling: HfSibling; index: number; total: number }>>()

  for (const s of siblings) {
    const name = s.rfilename
    if (!name.toLowerCase().endsWith(".gguf") || isMmproj(name) || isMtpSidecar(name)) continue
    const size = treeSizes?.get(name) ?? s.size
    const withSize: HfSibling = { ...s, size }
    const shard = parseGgufShardFile(name)
    if (shard) {
      const key = ggufShardGroupKey(shard)
      const list = shardGroups.get(key) ?? []
      list.push({ sibling: withSize, index: shard.index, total: shard.total })
      shardGroups.set(key, list)
    } else {
      standalone.push(withSize)
    }
  }

  for (const shards of shardGroups.values()) {
    const first = shards.find(s => s.index === 1)
    if (!first || shards.length !== first.total) continue
    const knownSizes = shards.map(s => s.sibling.size).filter((v): v is number => typeof v === "number" && v > 0)
    const totalSize = knownSizes.length === shards.length
      ? knownSizes.reduce((sum, n) => sum + n, 0)
      : first.sibling.size
    standalone.push({ rfilename: first.sibling.rfilename, size: totalSize })
  }

  return standalone
}

function pickDefaultGgufCandidate(candidates: HfSibling[]): HfSibling | undefined {
  if (candidates.length === 0) return undefined
  return [...candidates].sort((a, b) => {
    const rank = quantRank(b.rfilename) - quantRank(a.rfilename)
    if (rank !== 0) return rank
    const sizeA = a.size ?? Number.POSITIVE_INFINITY
    const sizeB = b.size ?? Number.POSITIVE_INFINITY
    if (sizeA !== sizeB) return sizeA - sizeB
    return a.rfilename.localeCompare(b.rfilename)
  })[0]
}

const selectionHintCache = new Map<string, Promise<SearchSelectionHint> | SearchSelectionHint>()

export async function enrichSelectionHint(result: SearchResult): Promise<SearchSelectionHint> {
  const cached = selectionHintCache.get(result.id)
  if (cached) return await cached
  const pending = (async (): Promise<SearchSelectionHint> => {
    if (result.runtime !== "llama.cpp") return { runtime: result.runtime }
    const info = await fetchRepoInfo(result.id)
    let treeSizes = new Map<string, number>()
    try {
      const tree = await fetchRepoTree(result.id, "main", "", true)
      treeSizes = new Map<string, number>(
        tree
          .filter(entry => entry.type === "file" && entry.path.toLowerCase().endsWith(".gguf"))
          .map((entry): [string, number] => [entry.path, entry.lfs?.size ?? entry.size ?? 0])
          .filter((entry): entry is [string, number] => entry[1] > 0)
      )
    } catch {
      // Fall back to sibling metadata when tree lookup fails.
    }
    const candidatesWithSizes = ggufCandidates(info.siblings, treeSizes)
    const chosen = pickDefaultGgufCandidate(candidatesWithSizes)
    return {
      runtime: "llama.cpp",
      defaultFile: chosen?.rfilename,
      defaultFileSizeBytes: chosen?.size,
      ggufFileCount: info.siblings.filter(s => s.rfilename.toLowerCase().endsWith(".gguf")).length,
      ggufSelectableCount: candidatesWithSizes.length,
      ggufCandidates: candidatesWithSizes.map(c => ({ name: c.rfilename, sizeBytes: c.size })),
      ggufArchitecture: info.gguf?.architecture,
      ggufContextLength: info.gguf?.contextLength,
      ggufTotalSizeBytes: info.gguf?.totalFileSize,
      baseModel: info.cardData?.baseModel,
      cardLicense: info.cardData?.license
    }
  })()
  selectionHintCache.set(result.id, pending)
  try {
    const resolved = await pending
    selectionHintCache.set(result.id, resolved)
    return resolved
  } catch (error) {
    selectionHintCache.delete(result.id)
    throw error
  }
}

export function groupByRuntime(results: SearchResult[]): {
  mlx: SearchResult[]
  gguf: SearchResult[]
  other: SearchResult[]
} {
  const mlx: SearchResult[] = []
  const gguf: SearchResult[] = []
  const other: SearchResult[] = []
  for (const r of results) {
    if (r.runtime === "mlx") mlx.push(r)
    else if (r.runtime === "llama.cpp") gguf.push(r)
    else other.push(r)
  }
  return { mlx, gguf, other }
}
