import { describe, it, expect, beforeEach, vi } from "vitest"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { upsertModel } from "../registry/index.js"
import { readModelLogTail } from "../app/models.js"
import { PATHS } from "../config/index.js"
import type { ActiveInstance, ModelEntry } from "../types/index.js"

const state = vi.hoisted(() => ({ instances: [] as ActiveInstance[] }))
vi.mock("../supervisor/index.js", () => ({
  supervisor: {
    ready: async () => {},
    list: () => state.instances
  }
}))

function entry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    id: "mlx-community/Test-7B",
    slug: "test-7b",
    path: "/cache/test",
    runtime: "mlx",
    source: { type: "hf", repo: "mlx-community/Test-7B" },
    port: 8081,
    publish: true,
    piAlias: "test-7b",
    addedAt: 1,
    ...overrides
  }
}

describe("readModelLogTail", () => {
  let logFile: string

  beforeEach(() => {
    try { fs.unlinkSync(PATHS.registry) } catch { /* not present */ }
    state.instances = []
    logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "athanor-log-")), "server.log")
  })

  it("throws for unknown models", () => {
    expect(() => readModelLogTail("nope")).toThrow(/unknown model: nope/)
  })

  it("reports running:false when no instance matches", () => {
    upsertModel(entry())
    expect(readModelLogTail("test-7b")).toEqual({ running: false, lines: [] })
  })

  it("tails the log of a running instance, capped by maxLines", () => {
    upsertModel(entry())
    const all = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`)
    fs.writeFileSync(logFile, all.join("\n") + "\n", "utf8")
    state.instances = [{
      id: "mlx-community/Test-7B",
      slug: "test-7b",
      runtime: "mlx",
      port: 8081,
      pid: 1,
      startedAt: 1,
      status: "running",
      logFile
    }]
    const out = readModelLogTail("test-7b", 3)
    expect(out.running).toBe(true)
    expect(out.lines).toEqual(["line 8", "line 9", "line 10"])
  })

  it("returns all lines when the file is shorter than maxLines", () => {
    upsertModel(entry())
    fs.writeFileSync(logFile, "a\nb\nc\n", "utf8")
    state.instances = [{
      id: "mlx-community/Test-7B",
      slug: "test-7b",
      runtime: "mlx",
      port: 8081,
      pid: 1,
      startedAt: 1,
      status: "running",
      logFile
    }]
    expect(readModelLogTail("test-7b", 200).lines).toEqual(["a", "b", "c"])
  })

  it("matches instances by id or slug", () => {
    upsertModel(entry())
    fs.writeFileSync(logFile, "hello\n", "utf8")
    state.instances = [{
      id: "mlx-community/Test-7B",
      slug: "test-7b",
      runtime: "mlx",
      port: 8081,
      pid: 1,
      startedAt: 1,
      status: "running",
      logFile
    }]
    expect(readModelLogTail("mlx-community/Test-7B").lines).toEqual(["hello"])
    expect(readModelLogTail("test-7b").lines).toEqual(["hello"])
  })
})