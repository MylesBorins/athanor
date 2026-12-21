import * as fs from "fs"
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { cmdFlavor } from "./model-commands.js"
import { getModel, upsertModel } from "../registry/index.js"
import { PATHS } from "../config/index.js"
import type { ModelEntry } from "../types/index.js"

function mlxEntry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    id: "x/y",
    slug: "y",
    path: "/m/y",
    runtime: "mlx",
    source: { type: "hf", repo: "x/y" },
    port: 8081,
    publish: true,
    piAlias: "y",
    addedAt: 1,
    mlxFlavor: "lm",
    ...overrides
  }
}

describe("cmdFlavor", () => {
  beforeEach(() => {
    try { fs.unlinkSync(PATHS.registry) } catch { /* not present */ }
    vi.spyOn(console, "log").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("flips mlxFlavor on an mlx entry", async () => {
    upsertModel(mlxEntry())
    await cmdFlavor("y", "vlm")
    expect(getModel("y")!.mlxFlavor).toBe("vlm")
  })

  it("accepts id and slug", async () => {
    upsertModel(mlxEntry({ mlxFlavor: "vlm" }))
    await cmdFlavor("x/y", "lm")
    expect(getModel("y")!.mlxFlavor).toBe("lm")
  })

  it("rejects unknown values", async () => {
    upsertModel(mlxEntry())
    await expect(cmdFlavor("y", "bogus")).rejects.toThrow(/lm or vlm/)
    expect(getModel("y")!.mlxFlavor).toBe("lm")
  })

  it("rejects non-mlx entries", async () => {
    upsertModel(mlxEntry({
      id: "g",
      slug: "g",
      runtime: "llama.cpp",
      mlxFlavor: undefined
    }))
    await expect(cmdFlavor("g", "vlm")).rejects.toThrow(/only applies to mlx/)
    expect(getModel("g")!.mlxFlavor).toBeUndefined()
  })

  it("throws on unknown slug", async () => {
    await expect(cmdFlavor("nope", "lm")).rejects.toThrow(/unknown model/)
  })
})
