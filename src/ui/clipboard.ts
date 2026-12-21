import { execFileSync } from "child_process"
import type { ModelEntry } from "../types/index.js"
import { listKeys } from "../presets/edit.js"

const EXEC_OPTS = { timeout: 2000, stdio: ["pipe", "ignore", "ignore"] as ["pipe", "ignore", "ignore"] }

export function copyToClipboard(text: string): boolean {
  try {
    if (process.platform === "darwin") {
      execFileSync("pbcopy", [], { ...EXEC_OPTS, input: text })
      return true
    }
    if (process.platform === "win32") {
      execFileSync("clip", [], { ...EXEC_OPTS, input: text })
      return true
    }
    try {
      execFileSync("wl-copy", [], { ...EXEC_OPTS, input: text })
      return true
    } catch {
      try {
        execFileSync("xclip", ["-selection", "clipboard"], { ...EXEC_OPTS, input: text })
        return true
      } catch {
        execFileSync("xsel", ["-b"], { ...EXEC_OPTS, input: text })
        return true
      }
    }
  } catch {
    return false
  }
}

function shellQuote(token: string): string {
  if (/^[a-zA-Z0-9._/:=@+-]+$/.test(token)) return token
  return `'${token.replace(/'/g, "'\\''")}'`
}

export function formatPresetCopyText(
  entry: ModelEntry,
  effective: Record<string, string | number>
): string {
  const isMlx = entry.runtime === "mlx"
  const runtimeLabel = isMlx ? `mlx-${entry.mlxFlavor ?? "lm"}` : entry.runtime
  const specs = listKeys(entry.runtime)

  const lines: string[] = [
    `Model: ${entry.slug}`,
    `Runtime: ${runtimeLabel} (Port ${entry.port})`,
    ``,
    `Effective Settings:`
  ]

  let bag: Record<string, unknown> | undefined
  const active = entry.formula ?? entry.preset
  if (active) {
    if (active.runtime === "mlx" && entry.runtime === "mlx") {
      bag = active.mlx
    } else if (active.runtime === "llama.cpp" && entry.runtime === "llama.cpp") {
      bag = active.llama
    }
  }

  for (const spec of specs) {
    const val = effective[spec.jsonName]
    if (val !== undefined && val !== "") {
      const keyName = spec.aliases.find(a => a.includes("-")) ?? spec.aliases[0]!
      const isOverride = bag && bag[spec.jsonName] !== undefined
      lines.push(`  ${keyName}: ${val}${isOverride ? " (*)" : ""}`)
    }
  }

  if (bag && Object.keys(bag).length > 0) {
    const setTokens: string[] = []
    for (const [jsonName, val] of Object.entries(bag)) {
      if (val === undefined) continue
      const spec = specs.find(s => s.jsonName === jsonName)
      const keyName = spec ? (spec.aliases.find(a => a.includes("-")) ?? spec.aliases[0]!) : jsonName
      setTokens.push(shellQuote(`${keyName}=${val}`))
    }
    if (setTokens.length > 0) {
      lines.push(``)
      lines.push(`Recreate Formula:`)
      lines.push(`  athanor formula ${shellQuote(entry.slug)} set ${setTokens.join(" ")}`)
    }
  }

  return lines.join("\n")
}
