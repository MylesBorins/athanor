import { describe, it, expect } from "vitest"
import { spawn } from "node:child_process"

const LATEST_PROTOCOL = "2025-11-25"

// MCP stdio is newline-delimited JSON-RPC: every message must be terminated
// with "\n" or the SDK buffers it forever.
function write(stdin: NodeJS.WritableStream, message: Record<string, unknown>): void {
  stdin.write(JSON.stringify(message) + "\n")
}

function waitFor(
  predicate: () => boolean,
  stderr: string[],
  timeoutMs = 20000
): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`timed out waiting for stdio response. stderr:\n${stderr.join("")}`))
      }
      setTimeout(tick, 50)
    }
    tick()
  })
}

describe("athanor mcp stdio smoke", () => {
  it("completes an initialize handshake, lists tools, and exits cleanly on stdin close", async () => {
    const child = spawn(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", "src/index.tsx", "mcp"],
      { cwd: process.cwd(), env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] }
    )
    const lines: string[] = []
    const stderr: string[] = []
    child.stdout.on("data", (d: Buffer) => {
      for (const part of d.toString().split("\n")) if (part.trim()) lines.push(part)
    })
    child.stderr.on("data", (d: Buffer) => stderr.push(d.toString()))

    write(child.stdin, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LATEST_PROTOCOL,
        capabilities: {},
        clientInfo: { name: "smoke", version: "0.0.0" }
      }
    })

    try {
      await waitFor(() => lines.some(l => l.includes('"serverInfo"')), stderr)
    } catch (err) {
      throw new Error(`${String(err)}\nexitCode: ${child.exitCode}`)
    }
    const init = JSON.parse(lines.find(l => l.includes('"serverInfo"'))!)
    expect(init.result.serverInfo.name).toBe("athanor")
    expect(init.result.protocolVersion).toBe(LATEST_PROTOCOL)

    write(child.stdin, { jsonrpc: "2.0", method: "notifications/initialized" })
    write(child.stdin, { jsonrpc: "2.0", id: 2, method: "tools/list" })
    await waitFor(() => lines.some(l => l.includes('"models_list"')), stderr)
    const list = JSON.parse(lines.find(l => l.includes('"models_list"'))!)
    expect(list.result.tools).toHaveLength(17)

    write(child.stdin, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "models_list", arguments: {} }
    })
    await waitFor(() => lines.some(l => l.includes('"id":3')), stderr)
    const call = JSON.parse(lines.find(l => l.includes('"id":3'))!)
    expect(call.result.isError).toBeFalsy()
    const payload = JSON.parse(call.result.content[0].text) as { models: unknown[]; active: unknown[] }
    expect(Array.isArray(payload.models)).toBe(true)
    expect(Array.isArray(payload.active)).toBe(true)

    // Stdio hygiene: every single stdout line must be valid JSON-RPC (zero pollution).
    for (const line of lines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string }
      expect(parsed.jsonrpc).toBe("2.0")
    }

    child.stdin.end()
    const code = await new Promise<number>(resolve => child.on("exit", c => resolve(c ?? -1)))
    expect(code).toBe(0)
  }, 40000)
})