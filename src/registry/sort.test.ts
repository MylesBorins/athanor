import { describe, expect, it } from "vitest"
import type { ActiveInstance, ModelEntry } from "../types/index.js"
import {
  compareModelsByRecentUse,
  compareModelsByRunningThenSlug,
  sortModelsByRecentUse,
  sortModelsByRunningThenSlug
} from "./sort.js"

function makeModel(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    id: "test/model",
    slug: "model",
    path: "/models/model",
    runtime: "mlx",
    source: { type: "hf", repo: "test/model" },
    port: 8080,
    publish: false,
    addedAt: 100,
    ...overrides
  }
}

function makeInstance(id: string): ActiveInstance {
  return {
    id,
    slug: id.split("/").pop() ?? id,
    runtime: "mlx",
    port: 8080,
    pid: 1234,
    startedAt: 1000,
    status: "running",
    logFile: "/tmp/log"
  }
}

describe("compareModelsByRunningThenSlug", () => {
  it("prioritizes running models over non-running models", () => {
    const running = makeModel({ id: "running-id", slug: "z-model" })
    const stopped = makeModel({ id: "stopped-id", slug: "a-model" })
    const runningIds = new Set(["running-id"])

    expect(compareModelsByRunningThenSlug(running, stopped, runningIds)).toBeLessThan(0)
    expect(compareModelsByRunningThenSlug(stopped, running, runningIds)).toBeGreaterThan(0)
  })

  it("sorts by slug alphabetically when running status is identical", () => {
    const a = makeModel({ id: "id-a", slug: "alpha" })
    const b = makeModel({ id: "id-b", slug: "beta" })

    expect(compareModelsByRunningThenSlug(a, b)).toBeLessThan(0)
    expect(compareModelsByRunningThenSlug(b, a)).toBeGreaterThan(0)
    expect(compareModelsByRunningThenSlug(a, a)).toBe(0)
  })
})

describe("sortModelsByRunningThenSlug", () => {
  it("sorts a list with running instances placed first followed by alphabetical slugs", () => {
    const m1 = makeModel({ id: "m1", slug: "zebra" })
    const m2 = makeModel({ id: "m2", slug: "apple" })
    const m3 = makeModel({ id: "m3", slug: "banana" })

    const sorted = sortModelsByRunningThenSlug([m1, m2, m3], [makeInstance("m1")])
    expect(sorted.map(m => m.slug)).toEqual(["zebra", "apple", "banana"])
  })

  it("handles empty instances list by defaulting to empty array", () => {
    const m1 = makeModel({ id: "m1", slug: "zebra" })
    const m2 = makeModel({ id: "m2", slug: "apple" })

    const sorted = sortModelsByRunningThenSlug([m1, m2])
    expect(sorted.map(m => m.slug)).toEqual(["apple", "zebra"])
  })
})

describe("compareModelsByRecentUse", () => {
  it("prioritizes running models first regardless of lastUsedAt or slug", () => {
    const running = makeModel({ id: "run", slug: "z-running", lastUsedAt: 10 })
    const stopped = makeModel({ id: "stop", slug: "a-stopped", lastUsedAt: 500 })
    const runningIds = new Set(["run"])

    expect(compareModelsByRecentUse(running, stopped, runningIds)).toBeLessThan(0)
    expect(compareModelsByRecentUse(stopped, running, runningIds)).toBeGreaterThan(0)
  })

  it("sorts by lastUsedAt descending even when slugs are distinct and reverse-alphabetical", () => {
    const mRecent = makeModel({ id: "recent-id", slug: "z-recent", lastUsedAt: 200 })
    const mOlder = makeModel({ id: "older-id", slug: "a-older", lastUsedAt: 100 })

    expect(compareModelsByRecentUse(mRecent, mOlder)).toBeLessThan(0)
    expect(compareModelsByRecentUse(mOlder, mRecent)).toBeGreaterThan(0)
  })

  it("treats undefined lastUsedAt as 0 with distinct slugs", () => {
    const mUsed = makeModel({ id: "used-id", slug: "z-used", lastUsedAt: 50 })
    const mNeverUsed = makeModel({ id: "never-id", slug: "a-never", lastUsedAt: undefined })

    expect(compareModelsByRecentUse(mUsed, mNeverUsed)).toBeLessThan(0)
    expect(compareModelsByRecentUse(mNeverUsed, mUsed)).toBeGreaterThan(0)
  })

  it("falls back to addedAt descending when lastUsedAt matches with distinct slugs", () => {
    const mNewer = makeModel({ id: "newer-id", slug: "z-newer", lastUsedAt: 100, addedAt: 50 })
    const mOlder = makeModel({ id: "older-id", slug: "a-older", lastUsedAt: 100, addedAt: 10 })

    expect(compareModelsByRecentUse(mNewer, mOlder)).toBeLessThan(0)
    expect(compareModelsByRecentUse(mOlder, mNewer)).toBeGreaterThan(0)
  })

  it("falls back to slug ascending when running, lastUsedAt, and addedAt all match", () => {
    const mAlpha = makeModel({ id: "id-a", slug: "alpha", lastUsedAt: 100, addedAt: undefined })
    const mBeta = makeModel({ id: "id-b", slug: "beta", lastUsedAt: 100, addedAt: 0 })

    expect(compareModelsByRecentUse(mAlpha, mBeta)).toBeLessThan(0)
    expect(compareModelsByRecentUse(mBeta, mAlpha)).toBeGreaterThan(0)
    expect(compareModelsByRecentUse(mAlpha, mAlpha)).toBe(0)
  })
})

describe("sortModelsByRecentUse", () => {
  it("sorts models by running status, then lastUsedAt desc, then addedAt desc, then slug asc", () => {
    const r1 = makeModel({ id: "r1", slug: "z-running-recent", lastUsedAt: 900, addedAt: 10 })
    const r2 = makeModel({ id: "r2", slug: "a-running-older", lastUsedAt: 100, addedAt: 50 })
    const s1 = makeModel({ id: "s1", slug: "z-most-recent", lastUsedAt: 500, addedAt: 10 })
    const s2 = makeModel({ id: "s2", slug: "a-older-use", lastUsedAt: 300, addedAt: 100 })
    const s3 = makeModel({ id: "s3", slug: "m-added-newer", lastUsedAt: undefined, addedAt: 200 })
    const s4 = makeModel({ id: "s4", slug: "b-added-older", lastUsedAt: undefined, addedAt: 100 })

    const sorted = sortModelsByRecentUse([s4, s2, r2, s1, r1, s3], [makeInstance("r1"), makeInstance("r2")])
    expect(sorted.map(m => m.slug)).toEqual([
      "z-running-recent",
      "a-running-older",
      "z-most-recent",
      "a-older-use",
      "m-added-newer",
      "b-added-older"
    ])
  })

  it("does not mutate the original array", () => {
    const m1 = makeModel({ id: "m1", slug: "b" })
    const m2 = makeModel({ id: "m2", slug: "a" })
    const orig = [m1, m2]

    const sorted = sortModelsByRecentUse(orig)
    expect(sorted).not.toBe(orig)
    expect(orig[0]?.slug).toBe("b")
  })
})
