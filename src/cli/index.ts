import {
  cmdExpose,
  cmdFlavor,
  cmdList,
  cmdLogs,
  cmdRestart,
  cmdRm,
  cmdScan,
  cmdShow,
  cmdStart,
  cmdStatus,
  cmdStop,
  cmdSync
} from "./model-commands.js"
import {
  cmdFormulaApply,
  cmdFormulaClear,
  cmdFormulaSave,
  cmdFormulaSet,
  cmdFormulaShow,
  cmdFormulaUnset,
  cmdFormulas,
  cmdFormulasDelete
} from "./preset-commands.js"
import {
  cmdConfig,
  cmdDoctor,
  cmdRouter,
  cmdSearch
} from "./system-commands.js"
import { cmdPull } from "./pull-commands.js"
import { cmdSnippet } from "./snippet-commands.js"
import { cmdTelemetry } from "./telemetry-commands.js"
import { runMcpServer } from "../mcp/server.js"
import type { SearchFilter, SearchSort } from "../search/hf.js"
import { style } from "./style.js"

function usage(): void {
  const rows: Array<[string, string, string]> = [
    ["mcp",        "",                               "run as an MCP stdio server (for MCP-capable clients)"],
    ["scan",       "",                               "re-scan model dirs and update registry"],
    ["ls",         "",                               "list registry"],
    ["status",     "",                               "list running instances"],
    ["show",       "<id|slug>",                      "inspect a model (config, command, state)"],
    ["snippet",    "<id|slug>",                      "generate integration code snippets"],
    ["start",      "<id|slug> [-y]",                 "start a model"],
    ["stop",       "[<id|slug>|--all]",              "stop one or all"],
    ["restart",    "<id|slug> [-y]",                 "stop and start a model"],
    ["logs",       "<id|slug> [-n N]",               "tail N lines (default 200)"],
    ["pull",       "<repo> [--file F] [--revision R] [--mmproj]", "download a model from HuggingFace and register it"],
    ["search",     "[q] [--mlx|--gguf] [--author A] [--sort S] [--limit N]", "find models on HuggingFace"],
    ["trending",   "[--mlx|--gguf] [--limit N]",     "top trending MLX/GGUF models"],
    ["formula",    "<slug> show|set k=v...|unset k...|clear|apply <name>|save <name>", "tune a model formula"],
    ["formulas",   "[delete <name>]",                "list or manage formulas + tunable keys"],
    ["flavor",     "<slug> lm|vlm",                  "force MLX runtime flavor (lm = mlx_lm, vlm = mlx_vlm)"],
    ["expose",     "<id|slug>",                      "include in pi-agent catalog"],
    ["hide",       "<id|slug>",                      "remove from pi-agent catalog"],
    ["rm",         "<id|slug> [-y]",                 "delete model files from disk and remove from registry (must be stopped)"],
    ["sync",       "",                               "manually rewrite pi catalog"],
    ["router",     "[--host H] [--port P] [--verbose]",   "run the athanor ingress server in the foreground"],
    ["config",     "",                               "print config and its path"],
    ["doctor",     "[--check-updates]",              "check for required binaries and versions"],
    ["telemetry",  "[<slug>|compare|clear]",         "display performance metrics and historical telemetry"],
    ["(no args)",  "",                               "launch the TUI"]
  ]
  const cw = Math.max(...rows.map(r => r[0].length))
  const aw = Math.max(...rows.map(r => r[1].length))
  console.log()
  console.log(`  ${style.bold("athanor")} ${style.gray("— local LLM workbench")}`)
  console.log()
  console.log(`  ${style.bold("Commands")}`)
  for (const [cmd, args, desc] of rows) {
    const left  = style.cyan(cmd.padEnd(cw))
    const mid   = args.padEnd(aw)
    const right = desc ? style.gray(desc) : ""
    console.log(`    ${left}  ${mid}  ${right}`.trimEnd())
  }
  console.log()
}

const VALID_SORTS: readonly SearchSort[] = ["downloads", "likes", "trending", "modified", "size", "fit"]

function getFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const val = args[i + 1]
  if (!val || val.startsWith("-")) {
    console.error(`${style.red("✗")} missing value for flag: ${style.bold(name)}`)
    process.exit(1)
  }
  return val
}

function extractPositional(args: string[], valueFlags: string[], boolFlags: string[] = []): string[] {
  const positional: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (valueFlags.includes(token)) {
      i += 1
      continue
    }
    if (boolFlags.includes(token)) {
      continue
    }
    positional.push(token)
  }
  return positional
}

function parseIntFlag(raw: string, flag: string, min: number, max?: number): number {
  const n = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) {
    const range = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`
    console.error(`${style.red("✗")} ${flag} must be an integer ${range}, got ${style.bold(raw)}`)
    process.exit(1)
  }
  return n
}

export async function runCli(argv: string[]): Promise<boolean> {
  const [cmd, ...rest] = argv
  switch (cmd) {
    case undefined:
      return false
    case "mcp":         await runMcpServer(); return true
    case "scan":        await cmdScan(); return true
    case "ls":          await cmdList(); return true
    case "status":      await cmdStatus(); return true
    case "start": {
      const yes = rest.includes("-y") || rest.includes("--yes")
      const target = rest.find(a => a !== "-y" && a !== "--yes")
      await cmdStart(required(target, "id|slug"), { yes })
      return true
    }
    case "stop":        await cmdStop(rest[0]); return true
    case "restart": {
      const yes = rest.includes("-y") || rest.includes("--yes")
      const target = rest.find(a => a !== "-y" && a !== "--yes")
      await cmdRestart(required(target, "id|slug"), { yes })
      return true
    }
    case "logs": {
      const nRaw = getFlag(rest, "-n")
      const n = nRaw !== undefined ? parseIntFlag(nRaw, "-n", 1) : 200
      const positional = extractPositional(rest, ["-n"])
      const id = required(positional[0], "id|slug")
      await cmdLogs(id, n)
      return true
    }
    case "pull": {
      const file = getFlag(rest, "--file")
      const revision = getFlag(rest, "--revision")
      const mmproj = rest.includes("--mmproj")
      const positional = extractPositional(rest, ["--file", "--revision"], ["--mmproj"])
      const repo = required(positional[0], "repo")
      if (mmproj) {
        await cmdPull(repo, file, revision, true)
      } else {
        await cmdPull(repo, file, revision)
      }
      return true
    }
    case "search":
      await cmdSearch(parseSearchOpts(rest)); return true
    case "trending":
      await cmdSearch({ ...parseSearchOpts(rest), sort: "trending" }); return true
    case "show":        await cmdShow(required(rest[0], "id|slug")); return true
    case "snippet":     cmdSnippet(required(rest[0], "id|slug")); return true
    case "formulas":
    case "recipes": {
      if (rest[0] === "delete" || rest[0] === "rm") {
        cmdFormulasDelete(required(rest[1], "formula-name"))
        return true
      }
      cmdFormulas()
      return true
    }
    case "formula":
    case "preset": {
      const knownSubcommands = new Set(["show", "set", "unset", "clear", "apply", "save", "save-formula", "save-recipe"])
      let slug: string
      let sub: string
      let tail: string[]

      if (knownSubcommands.has(rest[0] ?? "")) {
        sub = rest[0]!
        slug = required(rest[1], "id|slug")
        tail = rest.slice(2)
      } else {
        slug = required(rest[0], "id|slug")
        sub = required(rest[1], "show|set|unset|clear|apply|save")
        tail = rest.slice(2)
      }

      switch (sub) {
        case "show":   cmdFormulaShow(slug); return true
        case "set":    cmdFormulaSet(slug, tail); return true
        case "unset":  cmdFormulaUnset(slug, tail); return true
        case "clear":  cmdFormulaClear(slug); return true
        case "apply":  cmdFormulaApply(slug, required(tail[0], "formula")); return true
        case "save":
        case "save-formula":
        case "save-recipe": {
          const desc = tail.length > 1 ? tail.slice(1).join(" ") : undefined
          cmdFormulaSave(slug, required(tail[0], "formula-name"), desc)
          return true
        }
        default:
          console.error(`${style.red("✗")} unknown formula subcommand: ${style.bold(sub)}`)
          process.exit(1)
      }
      return true
    }
    case "expose":      cmdExpose(required(rest[0], "id|slug"), true); return true
    case "hide":        cmdExpose(required(rest[0], "id|slug"), false); return true
    case "flavor":      await cmdFlavor(required(rest[0], "id|slug"), required(rest[1], "lm|vlm")); return true
    case "rm": {
      const yes = rest.includes("-y") || rest.includes("--yes")
      const target = rest.find(a => a !== "-y" && a !== "--yes")
      await cmdRm(required(target, "id|slug"), { yes })
      return true
    }
    case "sync":        await cmdSync(); return true
    case "router": {
      const host = getFlag(rest, "--host")
      const portRaw = getFlag(rest, "--port")
      const port = portRaw !== undefined ? parseIntFlag(portRaw, "--port", 1, 65535) : undefined
      await cmdRouter({ host, port, verbose: rest.includes("--verbose") })
      return true
    }
    case "config":      cmdConfig(); return true
    case "doctor":      await cmdDoctor({ checkUpdates: rest.includes("--check-updates") }); return true
    case "telemetry":   await cmdTelemetry(rest); return true
    case "help":
    case "--help":
    case "-h":
      usage(); return true
    default:
      console.error(`${style.red("✗")} unknown command: ${style.bold(cmd)}`)
      usage()
      process.exit(1)
  }
}

function required(v: string | undefined, name: string): string {
  if (!v) {
    console.error(`${style.red("✗")} missing required argument: ${style.bold(name)}`)
    process.exit(1)
  }
  return v
}

function parseSearchOpts(rest: string[]): {
  query?: string
  filter?: SearchFilter
  author?: string
  sort?: SearchSort
  limit?: number
} {
  const args = rest.slice()
  let filter: SearchFilter | undefined
  if (args.includes("--mlx"))  { filter = "mlx";  args.splice(args.indexOf("--mlx"), 1) }
  if (args.includes("--gguf")) { filter = "gguf"; args.splice(args.indexOf("--gguf"), 1) }
  if (args.includes("--any"))  { filter = "any";  args.splice(args.indexOf("--any"), 1) }
  const author = getFlag(args, "--author")
  const sortRaw = getFlag(args, "--sort")
  const limitRaw = getFlag(args, "--limit")
  let sort: SearchSort | undefined
  if (sortRaw !== undefined) {
    sort = VALID_SORTS.find(s => s === sortRaw)
    if (!sort) {
      console.error(`${style.red("✗")} --sort must be one of ${VALID_SORTS.join("|")}, got ${style.bold(sortRaw)}`)
      process.exit(1)
    }
  }
  const limit = limitRaw !== undefined ? parseIntFlag(limitRaw, "--limit", 1) : undefined
  const positional = extractPositional(args, ["--author", "--sort", "--limit"])
    .filter(a => !a.startsWith("--"))
  const query = positional.join(" ").trim() || undefined
  return {
    query,
    filter,
    author,
    sort,
    limit
  }
}
