import { spawnSync } from "child_process"
import { closeSync, existsSync, openSync, readSync } from "fs"
import * as path from "path"

// Finds a Python interpreter that has huggingface_hub importable,
// by reading the shebang of the `hf` console-script shim and
// extracting the interpreter it was installed against. This works
// uniformly across uv tool install, pipx, and pip -- all of them
// produce a shim whose first line points at their venv's python.
//
// Falls back to `python3` on PATH if the shebang is `#!/usr/bin/env
// python3`-style (the interpreter is resolved through env) or if we
// can't read the shim for any reason. The caller is still
// responsible for handling "no huggingface_hub available" -- we
// return null only when no interpreter is resolvable at all.

let cached: string | null | undefined = undefined

function isPythonInterpreter(interpreterPath: string): boolean {
  return /^python/i.test(path.basename(interpreterPath))
}

function which(name: string): string | null {
  const res = spawnSync("/usr/bin/env", ["which", name], { encoding: "utf8" })
  if (res.status !== 0) return null
  const line = res.stdout.trim().split("\n")[0]
  return line && existsSync(line) ? line : null
}

function tokenizeArgs(input: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ""
      }
    } else {
      current += ch
    }
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

function readHead(filePath: string, maxBytes = 512): string | null {
  let fd: number | null = null
  try {
    fd = openSync(filePath, "r")
    const buf = Buffer.alloc(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    if (bytesRead <= 0) return null
    const slice = buf.subarray(0, bytesRead)
    if (slice.includes(0)) return null
    return slice.toString("utf8")
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function parsePolyglotExec(head: string): string | null {
  // pip / uv generate #!/bin/sh polyglot shims for long paths or paths with spaces:
  //   #!/bin/sh
  //   '''exec' '/path/with spaces/python3' "$0" "$@"
  //   ' '''
  const lines = head.split(/\r?\n/).slice(1)
  for (const line of lines) {
    const trimmed = line.trim()
    const match = trimmed.match(/^(?:'''exec'|exec)\s+(?:'([^']+)'|"([^"]+)"|(\S+))/)
    if (match) {
      const target = match[1] ?? match[2] ?? match[3]
      if (target) return target
    }
  }
  return null
}

export function parseShebang(firstLine: string): { kind: "abs"; interpreter: string } | { kind: "env"; name: string } | null {
  const clean = firstLine.replace(/\r$/, "")
  if (!clean.startsWith("#!")) return null
  const body = clean.slice(2).trim()
  if (!body) return null

  // `#!/usr/bin/env [flags] [VAR=VAL ...] NAME [args]`
  const envMatch = body.match(/^(\/usr\/bin\/env|[^\s]+\/env)(?:\s+(.*))?$/)
  if (envMatch) {
    const rest = envMatch[2]
    if (!rest) return null
    const tokens = tokenizeArgs(rest)
    let i = 0
    while (i < tokens.length) {
      const tok = tokens[i]!
      if (tok === "--") { i++; break }
      if (tok === "-u" || tok === "-C" || tok === "-P") { i += 2; continue }
      if (tok.startsWith("-")) { i++; continue }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { i++; continue }
      break
    }
    const target = tokens[i]
    if (!target) return null
    if (target.startsWith("/")) {
      return { kind: "abs", interpreter: target }
    }
    return { kind: "env", name: target }
  }

  // Direct interpreter path. Preserve spaces in directory segments while
  // stripping trailing interpreter flags (e.g. `#!/Users/My User/bin/python3 -u`).
  const lastSlash = body.lastIndexOf("/")
  if (lastSlash >= 0) {
    const dirPart = body.slice(0, lastSlash + 1)
    const restPart = body.slice(lastSlash + 1)
    const exeName = restPart.split(/\s+/)[0]
    if (!exeName) return null
    return { kind: "abs", interpreter: dirPart + exeName }
  }

  const head = body.split(/\s+/)[0]
  if (!head) return null
  return { kind: "abs", interpreter: head }
}

export function resolvePythonFromShim(shimPath: string): string | null {
  const head = readHead(shimPath, 512)
  if (!head) return null

  const first = head.split(/\r?\n/)[0] ?? ""
  const parsed = parseShebang(first)
  if (!parsed) return null

  let candidate: string | null = null
  if (parsed.kind === "abs") {
    if (path.basename(parsed.interpreter) === "sh") {
      candidate = parsePolyglotExec(head)
    } else {
      candidate = parsed.interpreter
    }
  } else if (parsed.name === "sh") {
    candidate = parsePolyglotExec(head)
  } else {
    candidate = which(parsed.name)
  }

  if (!candidate) return null
  if (!isPythonInterpreter(candidate)) return null
  return existsSync(candidate) ? candidate : null
}

export function resolvePythonForHf(): string | null {
  if (cached !== undefined) return cached
  const hfShim = which("hf")
  if (hfShim) {
    const py = resolvePythonFromShim(hfShim)
    if (py) {
      cached = py
      return py
    }
  }
  // Last-resort fallback: whatever python3 is on PATH. The caller
  // will get a clean "huggingface_hub not importable" error from the
  // sidecar if this interpreter doesn't actually have it installed.
  const py3 = which("python3")
  cached = py3
  return py3
}

// For tests.
export function _resetResolvePythonCache(): void {
  cached = undefined
}
