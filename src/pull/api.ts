import * as path from "path"
import type { RuntimeType } from "../types/index.js"
import { hfHeaders } from "./hf-token.js"

const REPO_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

export function validateRepoId(repo: string): { owner: string; name: string } {
  if (typeof repo !== "string" || !REPO_ID_RE.test(repo)) {
    throw new Error(`Invalid Hugging Face repo id: ${repo}`)
  }
  const [owner, name] = repo.split("/") as [string, string]
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    throw new Error(`Invalid Hugging Face repo id: ${repo}`)
  }
  return { owner, name }
}

export function encodeRepoId(repo: string): string {
  const { owner, name } = validateRepoId(repo)
  return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
}

export function repoToDirName(repo: string): string {
  validateRepoId(repo)
  return repo.replace(/\//g, "--")
}

export function validateRelativeFilePath(file: string, localDir?: string): string {
  if (typeof file !== "string" || file.length === 0 || file.includes("\0")) {
    throw new Error(`Invalid file path: ${file}`)
  }
  if (
    path.isAbsolute(file) ||
    file.startsWith("/") ||
    file.startsWith("\\") ||
    /^[A-Za-z]:/.test(file)
  ) {
    throw new Error(`Invalid file path (must be relative): ${file}`)
  }
  const segments = file.split(/[/\\]/)
  if (segments.some(seg => seg === ".." || seg === "." || seg.length === 0)) {
    throw new Error(`Invalid file path (disallowed segment): ${file}`)
  }
  if (localDir !== undefined) {
    const base = path.resolve(localDir)
    const resolved = path.resolve(base, file)
    const rel = path.relative(base, resolved)
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`Invalid file path (escapes target directory): ${file}`)
    }
  }
  return file
}

export interface HfSibling {
  rfilename: string
  size?: number
}

export interface HfRepoInfo {
  id: string
  tags?: string[]
  siblings: HfSibling[]
  cardData?: {
    license?: string
    baseModel?: string
  }
  gguf?: {
    architecture?: string
    contextLength?: number
    totalFileSize?: number
  }
}

export interface HfTreeEntry {
  path: string
  type: "file" | "directory"
  size?: number
  lfs?: { size?: number }
}

export async function fetchRepoInfo(repo: string, revision?: string): Promise<HfRepoInfo> {
  const encodedRepo = encodeRepoId(repo)
  const rev = revision ? `/revision/${encodeURIComponent(revision)}` : ""
  const url = `https://huggingface.co/api/models/${encodedRepo}${rev}`
  const res = await fetch(url, { headers: hfHeaders() })
  if (!res.ok) throw new Error(`HF API ${res.status} for ${repo}`)
  const body = await res.json() as Record<string, unknown>
  const siblings = Array.isArray(body.siblings)
    ? body.siblings
        .filter((raw): raw is Record<string, unknown> => Boolean(raw) && typeof raw === "object")
        .map(raw => ({
          rfilename: typeof raw.rfilename === "string" ? raw.rfilename : "",
          size: typeof raw.size === "number" ? raw.size : undefined
        }))
        .filter(s => s.rfilename.length > 0)
    : []
  const cardDataRaw = body.cardData && typeof body.cardData === "object"
    ? body.cardData as Record<string, unknown>
    : undefined
  const ggufRaw = body.gguf && typeof body.gguf === "object"
    ? body.gguf as Record<string, unknown>
    : undefined
  return {
    id: typeof body.id === "string" ? body.id : repo,
    tags: Array.isArray(body.tags) ? body.tags as string[] : [],
    siblings,
    cardData: cardDataRaw
      ? {
          license: typeof cardDataRaw.license === "string" ? cardDataRaw.license : undefined,
          baseModel: typeof cardDataRaw.base_model === "string" ? cardDataRaw.base_model : undefined
        }
      : undefined,
    gguf: ggufRaw
      ? {
          architecture: typeof ggufRaw.architecture === "string" ? ggufRaw.architecture : undefined,
          contextLength: typeof ggufRaw.context_length === "number" ? ggufRaw.context_length : undefined,
          totalFileSize: typeof ggufRaw.totalFileSize === "number"
            ? ggufRaw.totalFileSize
            : typeof ggufRaw.total === "number"
              ? ggufRaw.total
              : undefined
        }
      : undefined
  }
}

export function inferRuntimeFromRepo(info: HfRepoInfo): RuntimeType | undefined {
  const names = info.siblings.map(s => s.rfilename.toLowerCase())
  if (names.some(n => n.endsWith(".gguf"))) return "llama.cpp"
  if (info.tags?.includes("mlx")) return "mlx"
  if (/\bmlx\b/i.test(info.id)) return "mlx"
  if (names.some(n => n.endsWith(".safetensors"))) return "mlx"
  return undefined
}

export async function fetchRepoTree(
  repo: string,
  revision = "main",
  treePath = "",
  recursive = false
): Promise<HfTreeEntry[]> {
  const encodedRepo = encodeRepoId(repo)
  const trimmed = treePath.replace(/^\/+|\/+$/g, "")
  const encodedPath = trimmed
    ? `/${trimmed.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`
    : "/"
  const query = recursive ? "?recursive=true" : ""
  const url = `https://huggingface.co/api/models/${encodedRepo}/tree/${encodeURIComponent(revision)}${encodedPath}${query}`
  const res = await fetch(url, { headers: hfHeaders() })
  if (!res.ok) throw new Error(`HF tree ${res.status} for ${repo}`)
  const body = await res.json() as unknown
  if (!Array.isArray(body)) return []
  return body
    .filter((raw): raw is Record<string, unknown> => Boolean(raw) && typeof raw === "object")
    .map((raw): HfTreeEntry => ({
      path: typeof raw.path === "string" ? raw.path : "",
      type: raw.type === "directory" ? "directory" : "file",
      size: typeof raw.size === "number" ? raw.size : undefined,
      lfs: raw.lfs && typeof raw.lfs === "object"
        ? { size: typeof (raw.lfs as { size?: unknown }).size === "number" ? (raw.lfs as { size?: number }).size : undefined }
        : undefined
    }))
    .filter(entry => entry.path.length > 0)
}

export function listGgufFiles(info: HfRepoInfo): HfSibling[] {
  return info.siblings.filter(s => s.rfilename.toLowerCase().endsWith(".gguf"))
}
