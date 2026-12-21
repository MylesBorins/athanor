import { describe, it, expect } from "vitest"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { parseShebang, resolvePythonFromShim, resolvePythonForHf, _resetResolvePythonCache } from "./resolve-python.js"

describe("parseShebang", () => {
  it("returns null for non-shebang input", () => {
    expect(parseShebang("")).toBeNull()
    expect(parseShebang("print('hi')")).toBeNull()
    expect(parseShebang("#")).toBeNull()
  })

  it("parses absolute-interpreter shebangs", () => {
    expect(parseShebang("#!/usr/bin/python3"))
      .toEqual({ kind: "abs", interpreter: "/usr/bin/python3" })
    expect(parseShebang("#!/Users/me/.local/share/uv/tools/huggingface-hub/bin/python3"))
      .toEqual({ kind: "abs", interpreter: "/Users/me/.local/share/uv/tools/huggingface-hub/bin/python3" })
  })

  it("recognises `#!/usr/bin/env NAME` as env indirection", () => {
    expect(parseShebang("#!/usr/bin/env python3"))
      .toEqual({ kind: "env", name: "python3" })
    expect(parseShebang("#!/usr/bin/env python"))
      .toEqual({ kind: "env", name: "python" })
  })

  it("handles leading whitespace, extra args, spaces in paths, and env -S flags", () => {
    expect(parseShebang("#!/opt/homebrew/bin/python3 -u"))
      .toEqual({ kind: "abs", interpreter: "/opt/homebrew/bin/python3" })
    expect(parseShebang("#!/Users/My User/venv/bin/python3"))
      .toEqual({ kind: "abs", interpreter: "/Users/My User/venv/bin/python3" })
    expect(parseShebang("#!/Users/My User/venv/bin/python3 -sE"))
      .toEqual({ kind: "abs", interpreter: "/Users/My User/venv/bin/python3" })
    expect(parseShebang("#!/usr/bin/env -S python3 -u"))
      .toEqual({ kind: "env", name: "python3" })
    expect(parseShebang("#!/usr/bin/env -S FOO=1 python3.12 -u"))
      .toEqual({ kind: "env", name: "python3.12" })
  })

  it("returns null for env shebang with no interpreter name", () => {
    expect(parseShebang("#!/usr/bin/env")).toBeNull()
    expect(parseShebang("#!/usr/bin/env -S")).toBeNull()
  })
})

describe("resolvePythonFromShim", () => {
  it("returns the python interpreter named in an abs-path shebang if it exists", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    try {
      const fakePy = path.join(tmp, "python3")
      fs.writeFileSync(fakePy, "#!/bin/sh\n", "utf8")
      const shim = path.join(tmp, "fake-hf")
      fs.writeFileSync(shim, `#!${fakePy}\n# rest of file\n`, "utf8")
      expect(resolvePythonFromShim(shim)).toBe(fakePy)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("handles spaces in abs-path shebangs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    try {
      const spacedDir = path.join(tmp, "My Tools", "bin")
      fs.mkdirSync(spacedDir, { recursive: true })
      const fakePy = path.join(spacedDir, "python3")
      fs.writeFileSync(fakePy, "#!/bin/sh\n", "utf8")
      const shim = path.join(tmp, "fake-hf")
      fs.writeFileSync(shim, `#!${fakePy} -u\n`, "utf8")
      expect(resolvePythonFromShim(shim)).toBe(fakePy)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("handles #!/bin/sh polyglot shims with '''exec' '/path/python'", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    try {
      const spacedDir = path.join(tmp, "uv tools", "bin")
      fs.mkdirSync(spacedDir, { recursive: true })
      const fakePy = path.join(spacedDir, "python3.12")
      fs.writeFileSync(fakePy, "#!/bin/sh\n", "utf8")
      const shim = path.join(tmp, "hf")
      fs.writeFileSync(
        shim,
        `#!/bin/sh\n'''exec' '${fakePy}' "$0" "$@"\n' '''\nimport sys\n`,
        "utf8"
      )
      expect(resolvePythonFromShim(shim)).toBe(fakePy)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("rejects non-python interpreters such as sh or node", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    try {
      const nodeShim = path.join(tmp, "node-shim")
      fs.writeFileSync(nodeShim, `#!${process.execPath}\n`, "utf8")
      expect(resolvePythonFromShim(nodeShim)).toBeNull()

      const shShim = path.join(tmp, "sh-shim")
      fs.writeFileSync(shShim, "#!/bin/sh\necho hi\n", "utf8")
      expect(resolvePythonFromShim(shShim)).toBeNull()

      const envShShim = path.join(tmp, "env-sh-shim")
      fs.writeFileSync(envShShim, "#!/usr/bin/env sh\n", "utf8")
      expect(resolvePythonFromShim(envShShim)).toBeNull()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("rejects binary files containing NUL bytes", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    try {
      const binFile = path.join(tmp, "hf-bin")
      fs.writeFileSync(binFile, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x01]))
      expect(resolvePythonFromShim(binFile)).toBeNull()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("returns null when the abs interpreter doesn't exist", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    const shim = path.join(tmp, "fake-hf")
    fs.writeFileSync(shim, "#!/nonexistent/python-does-not-exist\n", "utf8")
    expect(resolvePythonFromShim(shim)).toBeNull()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it("returns null when the shim is unreadable", () => {
    expect(resolvePythonFromShim("/nonexistent/path/to/shim")).toBeNull()
  })

  it("returns null when the shim has no shebang", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    const shim = path.join(tmp, "no-shebang")
    fs.writeFileSync(shim, "print('hi')\n", "utf8")
    expect(resolvePythonFromShim(shim)).toBeNull()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it("resolves python3 via which for env and env -S shebangs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    try {
      const shim = path.join(tmp, "env-py-shim")
      fs.writeFileSync(shim, "#!/usr/bin/env -S python3 -u\n", "utf8")
      const resolved = resolvePythonFromShim(shim)
      expect(resolved).toBeTruthy()
      expect(path.basename(resolved!)).toMatch(/^python/i)
      expect(fs.existsSync(resolved!)).toBe(true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("returns null for env shebang pointing to non-existent binary", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-shim-"))
    const shim = path.join(tmp, "env-fake-shim")
    fs.writeFileSync(shim, "#!/usr/bin/env totally-nonexistent-binary-xyz-123\n", "utf8")
    expect(resolvePythonFromShim(shim)).toBeNull()
    fs.rmSync(tmp, { recursive: true, force: true })
  })
})

describe("resolvePythonForHf", () => {
  it("resolves a python interpreter and caches the result", () => {
    _resetResolvePythonCache()
    const first = resolvePythonForHf()
    const second = resolvePythonForHf()
    expect(first).toBe(second)
    _resetResolvePythonCache()
  })
})
