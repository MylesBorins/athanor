const GGUF_SHARD_RE = /^(.+)-(\d{4,5})-of-(\d{4,5})(\.gguf)$/i

export interface GgufShardInfo {
  prefix: string
  index: number
  total: number
  width: number
  ext: string
  firstShardPath: string
}

function joinPreservingStyle(filePath: string, name: string): string {
  const slashIdx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"))
  if (slashIdx < 0) return name
  return filePath.slice(0, slashIdx + 1) + name
}

export function parseGgufShardFile(filePathOrName: string): GgufShardInfo | null {
  const slashIdx = Math.max(filePathOrName.lastIndexOf("/"), filePathOrName.lastIndexOf("\\"))
  const base = slashIdx >= 0 ? filePathOrName.slice(slashIdx + 1) : filePathOrName
  const match = base.match(GGUF_SHARD_RE)
  if (!match) return null

  const prefix = match[1]!
  const rawIndex = match[2]!
  const rawTotal = match[3]!
  const ext = match[4]!
  if (rawIndex.length !== rawTotal.length) return null

  const index = Number.parseInt(rawIndex, 10)
  const total = Number.parseInt(rawTotal, 10)
  if (!Number.isFinite(index) || !Number.isFinite(total) || total < 1 || index < 1 || index > total) {
    return null
  }

  const width = rawIndex.length
  const firstName = `${prefix}-${String(1).padStart(width, "0")}-of-${rawTotal}${ext}`
  return {
    prefix,
    index,
    total,
    width,
    ext,
    firstShardPath: joinPreservingStyle(filePathOrName, firstName)
  }
}

export function isSecondaryGgufShard(filePathOrName: string): boolean {
  const info = parseGgufShardFile(filePathOrName)
  return info !== null && info.index > 1
}

export function listGgufShardPaths(filePathOrName: string): string[] {
  const info = parseGgufShardFile(filePathOrName)
  if (!info) return [filePathOrName]
  const totalStr = String(info.total).padStart(info.width, "0")
  const out: string[] = []
  for (let i = 1; i <= info.total; i++) {
    const idxStr = String(i).padStart(info.width, "0")
    const name = `${info.prefix}-${idxStr}-of-${totalStr}${info.ext}`
    out.push(joinPreservingStyle(filePathOrName, name))
  }
  return out
}

export function ggufShardGroupKey(info: GgufShardInfo): string {
  const slashIdx = Math.max(info.firstShardPath.lastIndexOf("/"), info.firstShardPath.lastIndexOf("\\"))
  const dir = slashIdx >= 0 ? info.firstShardPath.slice(0, slashIdx + 1) : ""
  return `${dir}${info.prefix}\0${info.total}\0${info.width}`
}
