import * as fs from "fs"
import * as path from "path"
import { beforeEach, describe, expect, it } from "vitest"
import { PATHS } from "../config/index.js"
import { loadRepoHintCache, saveRepoHint } from "./cache.js"

const CACHE_FILE = path.join(PATHS.base, "cache", "search-repo-hints.json")

function clearCache(): void {
  fs.rmSync(path.dirname(CACHE_FILE), { recursive: true, force: true })
}

describe("search repo hint cache", () => {
  beforeEach(() => {
    clearCache()
  })

  it("loads empty cache when no file exists", () => {
    expect(loadRepoHintCache()).toEqual({})
  })

  it("saves and reloads repo hints", () => {
    saveRepoHint("foo/bar", {
      runtime: "llama.cpp",
      defaultFile: "model-Q4_K_M.gguf",
      defaultFileSizeBytes: 1234,
      ggufSelectableCount: 2
    })

    expect(loadRepoHintCache()).toEqual({
      "foo/bar": {
        runtime: "llama.cpp",
        defaultFile: "model-Q4_K_M.gguf",
        defaultFileSizeBytes: 1234,
        ggufSelectableCount: 2
      }
    })
  })

  it("evicts stale repo hints and ignores older cache schema versions on load", () => {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
    fs.writeFileSync(CACHE_FILE, JSON.stringify({
      version: 1,
      repos: {
        "old-version/repo": {
          hint: { runtime: "llama.cpp", defaultFile: "MTP/mtp-Q8_0.gguf" },
          updatedAt: Date.now()
        }
      }
    }, null, 2), "utf8")
    expect(loadRepoHintCache()).toEqual({})

    fs.writeFileSync(CACHE_FILE, JSON.stringify({
      version: 2,
      repos: {
        "fresh/repo": {
          hint: { runtime: "mlx", ggufTotalSizeBytes: 42 },
          updatedAt: Date.now()
        },
        "stale/repo": {
          hint: { runtime: "llama.cpp", defaultFile: "old.gguf" },
          updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000
        }
      }
    }, null, 2), "utf8")

    expect(loadRepoHintCache()).toEqual({
      "fresh/repo": {
        runtime: "mlx",
        ggufTotalSizeBytes: 42
      }
    })
  })

  it("rejects prototype-pollution keys and malformed hint shapes on load and save", () => {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
    const rawJson = `{
      "version": 2,
      "repos": {
        "__proto__": { "hint": { "runtime": "mlx" }, "updatedAt": ${Date.now()} },
        "constructor": { "hint": { "runtime": "mlx" }, "updatedAt": ${Date.now()} },
        "prototype": { "hint": { "runtime": "mlx" }, "updatedAt": ${Date.now()} },
        "bad-runtime/repo": { "hint": { "runtime": "evil" }, "updatedAt": ${Date.now()} },
        "bad-candidates/repo": { "hint": { "runtime": "llama.cpp", "ggufCandidates": ["not-an-obj"] }, "updatedAt": ${Date.now()} },
        "good/repo": { "hint": { "runtime": "mlx", "baseModel": "org/base" }, "updatedAt": ${Date.now()} }
      }
    }`
    fs.writeFileSync(CACHE_FILE, rawJson, "utf8")

    const loaded = loadRepoHintCache()
    expect(Object.keys(loaded)).toEqual(["good/repo"])
    expect(loaded["good/repo"]).toEqual({ runtime: "mlx", baseModel: "org/base" })

    saveRepoHint("__proto__", { runtime: "mlx" })
    saveRepoHint("constructor", { runtime: "mlx" })
    saveRepoHint("prototype", { runtime: "mlx" })
    saveRepoHint("clean/repo", { runtime: "mlx" })
    const onDisk = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")) as { repos: Record<string, unknown> }
    expect(Object.prototype.hasOwnProperty.call(onDisk.repos, "__proto__")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(onDisk.repos, "constructor")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(onDisk.repos, "prototype")).toBe(false)
    expect(Object.keys(onDisk.repos).sort()).toEqual(["clean/repo", "good/repo"])
  })

  it("prunes expired entries from disk on saveRepoHint", () => {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
    fs.writeFileSync(CACHE_FILE, JSON.stringify({
      version: 2,
      repos: {
        "expired/repo": {
          hint: { runtime: "mlx" },
          updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000
        },
        "active/repo": {
          hint: { runtime: "llama.cpp", defaultFile: "m.gguf" },
          updatedAt: Date.now()
        }
      }
    }, null, 2), "utf8")

    saveRepoHint("new/repo", { runtime: "mlx" })

    const onDisk = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")) as { repos: Record<string, unknown> }
    expect(Object.keys(onDisk.repos).sort()).toEqual(["active/repo", "new/repo"])
  })
})
