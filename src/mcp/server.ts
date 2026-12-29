import { createRequire } from "node:module"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { registerTools } from "./tools.js"
import { supervisor } from "../supervisor/index.js"

// package.json sits two levels up from this module in both dev (tsx,
// src/mcp/server.ts) and build (dist/mcp/server.js) layouts.
const require = createRequire(import.meta.url)
const pkg = require("../../package.json") as { version: string }

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "athanor", version: pkg.version })
  registerTools(server)
  return server
}

export async function runMcpServer(): Promise<void> {
  // Reattach to any surviving runtime children before serving, so the first
  // tool call sees accurate state.
  await supervisor.ready()

  const server = createMcpServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)

  const shutdown = (): void => {
    void server.close().then(
      () => process.exit(0),
      () => process.exit(0)
    )
  }
  process.stdin.on("end", shutdown)
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)
}