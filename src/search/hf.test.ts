import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { groupByRuntime, searchModels, searchModelsPage, sortByKey } from "./hf.js"

function mockFetch(bodyFor: (url: string) => unknown): void {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    return new Response(JSON.stringify(bodyFor(url)), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })
  }))
}

function mockFetchWithLink(
  fn: (url: string) => { body: unknown; next?: string }
): void {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const { body, next } = fn(url)
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (next) headers["link"] = `<${next}>; rel="next"`
    return new Response(JSON.stringify(body), { status: 200, headers })
  }))
}

describe("searchModels", () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it("sends mlx, gguf, and untagged-mlx queries when filter is 'any' with a query, dedupes by id", async () => {
    const calls: string[] = []
    mockFetch(url => {
      calls.push(url)
      if (url.includes("filter=mlx")) {
        return [
          { id: "mlx-community/A", tags: ["mlx"], downloads: 100, likes: 10 },
          { id: "mlx-community/B", tags: ["mlx"], downloads: 50 }
        ]
      }
      if (url.includes("filter=gguf")) {
        return [
          { id: "bartowski/X-GGUF", tags: ["gguf"], downloads: 80 },
          { id: "mlx-community/A", tags: ["mlx", "gguf"], downloads: 100 }
        ]
      }
      return [
        { id: "unsloth/foo-MLX-4bit", tags: ["safetensors"], downloads: 90 },
        { id: "MLXBits/foo-basalt", tags: ["basalt"], downloads: 200 }
      ]
    })
    const r = await searchModels({ query: "foo" })
    expect(calls.length).toBe(3)
    expect(calls.some(u => u.includes("filter=mlx") && u.includes("search=foo"))).toBe(true)
    expect(calls.some(u => u.includes("filter=gguf") && u.includes("search=foo"))).toBe(true)
    expect(calls.some(u => !u.includes("filter=") && u.includes("search=foo+mlx"))).toBe(true)
    const ids = r.map(x => x.id)
    expect(ids).toEqual(["mlx-community/A", "unsloth/foo-MLX-4bit", "bartowski/X-GGUF", "mlx-community/B"])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("sends a single query when the filter is 'mlx' without query or author", async () => {
    const calls: string[] = []
    mockFetch(url => { calls.push(url); return [{ id: "a/b", tags: ["mlx"] }] })
    await searchModels({ filter: "mlx" })
    expect(calls.length).toBe(1)
    expect(calls[0]).toContain("filter=mlx")
    expect(calls[0]).not.toContain("filter=gguf")
  })

  it("finds untagged MLX-named repos under filter='mlx' and avoids duplicating 'mlx' in the query", async () => {
    const calls: string[] = []
    mockFetch(url => {
      calls.push(url)
      if (url.includes("filter=mlx")) {
        return [{ id: "mlx-community/Qwen4-35B-A3B-4bit", tags: ["mlx"], downloads: 14717 }]
      }
      return [
        { id: "unsloth/Qwen4-35B-A3B-MLX-4bit", tags: ["safetensors", "4-bit"], downloads: 24693 },
        { id: "org/Qwen4_35B_MLX_4bit", tags: ["safetensors"], downloads: 5000 },
        { id: "someone/Qwen4-GGUF", tags: ["gguf"], downloads: 99999 },
        { id: "MLXBits/Qwen4-basalt", tags: ["basalt"], downloads: 3835 }
      ]
    })
    const r = await searchModels({ filter: "mlx", query: "Qwen4-35B-A3B-MLX" })
    expect(calls.length).toBe(2)
    const taggedCall = calls.find(u => u.includes("filter=mlx"))
    const untaggedCall = calls.find(u => !u.includes("filter="))
    expect(taggedCall).toBeDefined()
    expect(untaggedCall).toBeDefined()
    expect(untaggedCall).toContain("search=Qwen4-35B-A3B-MLX")
    expect(untaggedCall).not.toContain("search=Qwen4-35B-A3B-MLX+mlx")
    expect(r.map(x => x.id)).toEqual([
      "unsloth/Qwen4-35B-A3B-MLX-4bit",
      "mlx-community/Qwen4-35B-A3B-4bit",
      "org/Qwen4_35B_MLX_4bit"
    ])
    expect(r.every(x => x.runtime === "mlx")).toBe(true)
  })

  it("finds untagged MLX repos when filtering by author without a query", async () => {
    const calls: string[] = []
    mockFetch(url => {
      calls.push(url)
      if (url.includes("filter=mlx")) return []
      return [{ id: "unsloth/Qwen4-35B-A3B-MLX-4bit", tags: ["safetensors"], downloads: 24693 }]
    })
    const r = await searchModels({ filter: "mlx", author: "unsloth" })
    expect(calls.length).toBe(2)
    const untaggedCall = calls.find(u => !u.includes("filter="))
    expect(untaggedCall).toContain("author=unsloth")
    expect(untaggedCall).toContain("search=mlx")
    expect(r.map(x => x.id)).toEqual(["unsloth/Qwen4-35B-A3B-MLX-4bit"])
  })

  it("gracefully keeps primary results if the supplementary untagged MLX query fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!url.includes("filter=")) return new Response("rate limited", { status: 429 })
      return new Response(JSON.stringify([
        { id: "mlx-community/Qwen4-35B-A3B-4bit", tags: ["mlx"], downloads: 14717 }
      ]), { status: 200, headers: { "Content-Type": "application/json" } })
    }))
    const r = await searchModels({ filter: "mlx", query: "qwen4" })
    expect(r.map(x => x.id)).toEqual(["mlx-community/Qwen4-35B-A3B-4bit"])
  })

  it("supports exact owner/name lookups under filter='mlx' and excludes mismatched runtimes under filter='gguf'", async () => {
    mockFetch(url => {
      if (url.includes("/api/models/unsloth/Qwen4-35B-A3B-MLX-4bit")) {
        return {
          id: "unsloth/Qwen4-35B-A3B-MLX-4bit",
          tags: ["safetensors", "4-bit"],
          downloads: 24693
        }
      }
      return []
    })
    const mlxRes = await searchModels({ filter: "mlx", query: "unsloth/Qwen4-35B-A3B-MLX-4bit" })
    expect(mlxRes.map(x => x.id)).toEqual(["unsloth/Qwen4-35B-A3B-MLX-4bit"])
    expect(mlxRes[0].runtime).toBe("mlx")

    const ggufRes = await searchModels({ filter: "gguf", query: "unsloth/Qwen4-35B-A3B-MLX-4bit" })
    expect(ggufRes).toEqual([])
  })

  it("maps sort='trending' to trendingScore and sets direction=-1", async () => {
    const calls: string[] = []
    mockFetch(url => { calls.push(url); return [] })
    await searchModels({ filter: "mlx", sort: "trending" })
    expect(calls[0]).toContain("sort=trendingScore")
    expect(calls[0]).toContain("direction=-1")
  })

  it("does not pre-sort by size when sort='fit' so smaller popular models are not dropped before sortByFit", async () => {
    mockFetch(() => [
      { id: "mlx-community/small-popular", tags: ["mlx"], downloads: 10_000, gguf: { totalFileSize: 4_000_000_000 } },
      { id: "mlx-community/med-popular", tags: ["mlx"], downloads: 5_000, gguf: { totalFileSize: 12_000_000_000 } },
      { id: "mlx-community/huge-unpopular", tags: ["mlx"], downloads: 10, gguf: { totalFileSize: 90_000_000_000 } }
    ])
    const r = await searchModels({ filter: "mlx", sort: "fit", limit: 2 })
    expect(r.map(x => x.id)).toEqual(["mlx-community/small-popular", "mlx-community/med-popular"])
  })

  it("handles invalid lastModified dates in sortByKey('modified') without NaN corruption", () => {
    const sorted = sortByKey("modified", [
      { id: "invalid", tags: ["mlx"], lastModified: "not-a-date" },
      { id: "older", tags: ["mlx"], lastModified: "2025-01-01T00:00:00.000Z" },
      { id: "missing", tags: ["mlx"] },
      { id: "newer", tags: ["mlx"], lastModified: "2026-01-01T00:00:00.000Z" }
    ])
    expect(sorted.slice(0, 2).map(x => x.id)).toEqual(["newer", "older"])
    expect(new Set(sorted.slice(2).map(x => x.id))).toEqual(new Set(["invalid", "missing"]))
  })

  it("maps sort='size' to a server-side downloads sort and re-orders client-side desc", async () => {
    const calls: string[] = []
    mockFetch(url => {
      calls.push(url)
      return [
        { id: "small", tags: ["mlx"], gguf: { totalFileSize: 500_000_000 } },
        { id: "huge", tags: ["mlx"], gguf: { totalFileSize: 70_000_000_000 } },
        { id: "none", tags: ["mlx"] },
        { id: "med", tags: ["mlx"], gguf: { totalFileSize: 4_000_000_000 } }
      ]
    })
    const r = await searchModels({ filter: "mlx", sort: "size" })
    expect(calls[0]).toContain("sort=downloads")
    expect(r.map(x => x.id)).toEqual(["huge", "med", "small", "none"])
  })

  it("requests expand[] metadata and does not restrict pipeline_tag via query param", async () => {
    const calls: string[] = []
    mockFetch(url => { calls.push(url); return [] })
    await searchModels({ filter: "mlx" })
    const u = calls[0]
    expect(u).not.toContain("pipeline_tag=")
    expect(u).toContain("expand%5B%5D=gguf")
    expect(u).toContain("expand%5B%5D=safetensors")
    expect(u).toContain("expand%5B%5D=downloads")
    expect(u).toContain("expand%5B%5D=likes")
    expect(u).toContain("expand%5B%5D=lastModified")
    expect(u).toContain("expand%5B%5D=tags")
    expect(u).toContain("expand%5B%5D=pipeline_tag")
    expect(u).not.toContain("expand%5B%5D=usedStorage")
  })

  it("derives sizeBytes from safetensors.parameters (MLX) for both packed and unpacked U32 counts", async () => {
    mockFetch(() => [
      {
        id: "mlx-community/Q",
        tags: ["mlx"],
        safetensors: { parameters: { BF16: 1_000_000_000, U32: 500_000_000 }, total: 9_000_000_000 }
      },
      {
        id: "unsloth/Qwen4-35B-A3B-MLX-4bit",
        tags: ["mlx", "4-bit"],
        safetensors: { parameters: { U32: 55_495_313_152, BF16: 469_260_144 }, total: 55_964_571_376 }
      }
    ])
    const r = await searchModels({ filter: "mlx" })
    expect(r.find(x => x.id === "mlx-community/Q")?.sizeBytes).toBe(4_000_000_000)
    // Logical 4-bit params: 55.495B * 0.5 + 0.469B * 2 ≈ 28.69 GB (not 222 GB)
    expect(r.find(x => x.id === "unsloth/Qwen4-35B-A3B-MLX-4bit")?.sizeBytes).toBe(28_686_176_864)
  })

  it("derives sizeBytes from gguf.totalFileSize (llama.cpp)", async () => {
    mockFetch(() => [{
      id: "x/Y-GGUF",
      tags: ["gguf"],
      gguf: { totalFileSize: 807_694_112, total: 1_200_000_000 }
    }])
    const r = await searchModels({ filter: "gguf" })
    expect(r[0].sizeBytes).toBe(807_694_112)
  })

  it("leaves sizeBytes undefined when metadata is absent on a runtime-tagged result", async () => {
    mockFetch(() => [{ id: "a/b", tags: ["mlx"] }])
    const r = await searchModels({ filter: "mlx" })
    expect(r[0].sizeBytes).toBeUndefined()
  })

  it("extracts license from license:* tags and infers runtime", async () => {
    mockFetch(() => [
      { id: "mlx-community/Q", tags: ["mlx", "license:apache-2.0"], downloads: 1 },
      { id: "bartowski/G-GGUF", tags: ["gguf", "license:mit"], downloads: 1 }
    ])
    const r = await searchModels({ filter: "any" })
    const mlx = r.find(x => x.id === "mlx-community/Q")!
    const gg = r.find(x => x.id === "bartowski/G-GGUF")!
    expect(mlx.runtime).toBe("mlx")
    expect(mlx.license).toBe("apache-2.0")
    expect(gg.runtime).toBe("llama.cpp")
    expect(gg.license).toBe("mit")
  })

  it("throws when the API returns a non-OK status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })))
    await expect(searchModels({ filter: "mlx" })).rejects.toThrow(/HF search 500/)
  })

  it("filters out private, gated, and disallowed-pipeline-tag repos but passes unknown tags", async () => {
     mockFetch(() => [
      { id: "public/mlx", tags: ["mlx"] },
      { id: "private/mlx", tags: ["mlx"], private: true },
      { id: "gated/gguf", tags: ["gguf"], gated: true },
      { id: "audio/asr", tags: ["mlx"], pipeline_tag: "automatic-speech-recognition" },
      { id: "embed/mlx", tags: ["mlx", "feature-extraction"] },
      { id: "vlm/mlx", tags: ["mlx"], pipeline_tag: "image-text-to-text" },
      { id: "chat/mlx", tags: ["mlx"], pipeline_tag: "text-generation" },
      { id: "a2a/mlx", tags: ["mlx"], pipeline_tag: "any-to-any" },
      { id: "future/mlx", tags: ["mlx"], pipeline_tag: "some-future-tag" }
    ])
    const r = await searchModels({ filter: "any" })
    expect(r.map(x => x.id)).toEqual(["public/mlx", "vlm/mlx", "chat/mlx", "a2a/mlx", "future/mlx"])
  })

  it("applies the limit after merging for filter='any'", async () => {
    mockFetch(url => {
      if (url.includes("filter=mlx")) {
        return Array.from({ length: 10 }, (_, i) => ({ id: `mlx/${i}`, tags: ["mlx"] }))
      }
      return Array.from({ length: 10 }, (_, i) => ({ id: `ggu/${i}`, tags: ["gguf"] }))
    })
    const r = await searchModels({ filter: "any", limit: 5 })
    expect(r.length).toBe(5)
  })

  it("ignores raw base models without mlx/gguf runtime signals in normal list search", async () => {
    mockFetch(() => [{
      id: "meta-llama/Llama-3-8B",
      tags: [],
      safetensors: { parameters: { BF16: 8_000_000_000 }, total: 8_000_000_000 }
    }])
    const r = await searchModels({ filter: "any" })
    expect(r).toEqual([])
  })

  it("supports owner/prefix queries like 'unsloth/Q' (even when exact repo lookup returns 401) and trailing slash 'unsloth/'", async () => {
    const calls: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(url)
      if (url.includes("/api/models/unsloth/Q")) {
        return new Response(JSON.stringify({ error: "Invalid username or password." }), {
          status: 401,
          headers: { "Content-Type": "application/json" }
        })
      }
      if (url.includes("filter=mlx")) {
        return new Response(JSON.stringify([
          { id: "unsloth/Qwen3.6-35B-A3B-UD-MLX-4bit", tags: ["mlx"], downloads: 6989 },
          { id: "other/unsloth-Qwen-MLX", tags: ["mlx"], downloads: 99999 }
        ]), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (!url.includes("filter=")) {
        return new Response(JSON.stringify([
          { id: "unsloth/Qwen4-35B-A3B-MLX-4bit", tags: ["safetensors"], downloads: 24693 },
          { id: "austindixson/Qwen3.8-Unsloth-MLX", tags: ["mlx"], downloads: 2206 }
        ]), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })
    }))
    const r = await searchModels({ filter: "mlx", query: "unsloth/Q" })
    const untaggedCall = calls.find(u => u.includes("api/models?") && !u.includes("filter="))
    expect(untaggedCall).toContain("search=unsloth+Q+mlx")
    expect(untaggedCall).not.toContain("%2F")
    expect(r.map(x => x.id)).toEqual([
      "unsloth/Qwen4-35B-A3B-MLX-4bit",
      "unsloth/Qwen3.6-35B-A3B-UD-MLX-4bit"
    ])

    calls.length = 0
    const trailing = await searchModels({ filter: "mlx", query: "unsloth/" })
    const trailingUntagged = calls.find(u => u.includes("api/models?") && !u.includes("filter="))
    expect(trailingUntagged).toContain("search=unsloth+mlx")
    expect(trailing.map(x => x.id)).toEqual([
      "unsloth/Qwen4-35B-A3B-MLX-4bit",
      "unsloth/Qwen3.6-35B-A3B-UD-MLX-4bit"
    ])
  })

  it("includes an exact repo-id fallback result for owner/name queries", async () => {
    const calls: string[] = []
    mockFetch(url => {
      calls.push(url)
      if (url.includes("/api/models/Qwen/Qwen3.6-27B")) {
        return {
          id: "Qwen/Qwen3.6-27B",
          tags: ["text-generation", "license:apache-2.0"],
          downloads: 12345,
          likes: 678,
          safetensors: { parameters: { BF16: 27_000_000_000 } }
        }
      }
      return []
    })
    const r = await searchModels({ filter: "any", query: "Qwen/Qwen3.6-27B" })
    expect(calls.some(u => u.includes("/api/models/Qwen/Qwen3.6-27B"))).toBe(true)
    expect(r.map(x => x.id)).toContain("Qwen/Qwen3.6-27B")
    const exact = r.find(x => x.id === "Qwen/Qwen3.6-27B")!
    expect(exact.sourceFallback).toBe("exact-repo")
    expect(exact.runtime).toBeUndefined()
    expect(exact.sizeBytes).toBe(54_000_000_000)
  })
})

describe("searchModelsPage", () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it("returns a cursor when the Link header advertises rel=\"next\"", async () => {
    mockFetchWithLink(() => ({
      body: [{ id: "a/b", tags: ["mlx"] }],
      next: "https://huggingface.co/api/models?cursor=PAGE2"
    }))
    const p = await searchModelsPage({ filter: "mlx" })
    expect(p.results.map(r => r.id)).toEqual(["a/b"])
    expect(p.cursor?.one).toBe("https://huggingface.co/api/models?cursor=PAGE2")
  })

  it("follows the cursor verbatim on subsequent calls", async () => {
    const calls: string[] = []
    mockFetchWithLink(url => {
      calls.push(url)
      if (url.includes("cursor=PAGE2")) return { body: [{ id: "p2/x", tags: ["mlx"] }] }
      return {
        body: [{ id: "p1/x", tags: ["mlx"] }],
        next: "https://huggingface.co/api/models?cursor=PAGE2"
      }
    })
    const first = await searchModelsPage({ filter: "mlx" })
    const second = await searchModelsPage({ filter: "mlx" }, first.cursor)
    expect(second.results.map(r => r.id)).toEqual(["p2/x"])
    expect(second.cursor).toBeUndefined()
    expect(calls[1]).toBe("https://huggingface.co/api/models?cursor=PAGE2")
  })

  it("paginates mlx and gguf streams independently for filter='any'", async () => {
    mockFetchWithLink(url => {
      if (url.includes("filter=mlx") && !url.includes("cursor")) {
        return { body: [{ id: "m/1", tags: ["mlx"] }], next: "https://huggingface.co/api/models?cursor=MLX2" }
      }
      if (url.includes("filter=gguf") && !url.includes("cursor")) {
        return { body: [{ id: "g/1", tags: ["gguf"] }] }
      }
      if (url.includes("cursor=MLX2")) {
        return { body: [{ id: "m/2", tags: ["mlx"] }] }
      }
      return { body: [] }
    })
    const p1 = await searchModelsPage({ filter: "any" })
    expect(p1.cursor?.mlx).toBe("https://huggingface.co/api/models?cursor=MLX2")
    expect(p1.cursor?.gguf).toBeUndefined()
    const p2 = await searchModelsPage({ filter: "any" }, p1.cursor)
    expect(p2.results.map(r => r.id)).toEqual(["m/2"])
    expect(p2.cursor).toBeUndefined()
  })

  it("includes the exact repo-id fallback on the first page for owner/name queries", async () => {
    mockFetchWithLink(url => {
      if (url.includes("/api/models/Qwen/Qwen3.6-27B")) {
        return {
          body: {
            id: "Qwen/Qwen3.6-27B",
            tags: ["text-generation", "license:apache-2.0"],
            downloads: 12345,
            likes: 678,
            safetensors: { parameters: { BF16: 27_000_000_000 } }
          }
        }
      }
      if (url.includes("filter=mlx")) return { body: [] }
      if (url.includes("filter=gguf")) return { body: [] }
      return { body: [] }
    })
    const p = await searchModelsPage({ filter: "any", query: "Qwen/Qwen3.6-27B" })
    expect(p.results.map(r => r.id)).toContain("Qwen/Qwen3.6-27B")
    expect(p.results.find(r => r.id === "Qwen/Qwen3.6-27B")?.sourceFallback).toBe("exact-repo")
  })

  it("paginates tagged and untagged MLX streams together for filter='mlx' with a query", async () => {
    mockFetchWithLink(url => {
      if (url.includes("filter=mlx") && !url.includes("cursor")) {
        return {
          body: [{ id: "mlx-community/Q-4bit", tags: ["mlx"], downloads: 100 }],
          next: "https://huggingface.co/api/models?cursor=MLX2"
        }
      }
      if (!url.includes("filter=") && !url.includes("cursor")) {
        return {
          body: [{ id: "unsloth/Q-MLX-4bit", tags: ["safetensors"], downloads: 250 }],
          next: "https://huggingface.co/api/models?cursor=RAW2"
        }
      }
      if (url.includes("cursor=MLX2")) {
        return { body: [{ id: "mlx-community/Q-6bit", tags: ["mlx"], downloads: 50 }] }
      }
      if (url.includes("cursor=RAW2")) {
        return { body: [{ id: "unsloth/Q-MLX-8bit", tags: ["safetensors"], downloads: 120 }] }
      }
      return { body: [] }
    })
    const p1 = await searchModelsPage({ filter: "mlx", query: "qwen4" })
    expect(p1.results.map(r => r.id)).toEqual(["unsloth/Q-MLX-4bit", "mlx-community/Q-4bit"])
    expect(p1.cursor).toEqual({
      one: "https://huggingface.co/api/models?cursor=MLX2",
      raw: "https://huggingface.co/api/models?cursor=RAW2"
    })

    const p2 = await searchModelsPage({ filter: "mlx", query: "qwen4" }, p1.cursor)
    expect(p2.results.map(r => r.id)).toEqual(["unsloth/Q-MLX-8bit", "mlx-community/Q-6bit"])
    expect(p2.cursor).toBeUndefined()
  })

  it("includes matching exact repo-id fallback on first page when filter='mlx'", async () => {
    mockFetchWithLink(url => {
      if (url.includes("/api/models/unsloth/Qwen4-35B-A3B-MLX-4bit")) {
        return {
          body: {
            id: "unsloth/Qwen4-35B-A3B-MLX-4bit",
            tags: ["safetensors"],
            downloads: 24693
          }
        }
      }
      return { body: [] }
    })
    const p = await searchModelsPage({ filter: "mlx", query: "unsloth/Qwen4-35B-A3B-MLX-4bit" })
    expect(p.results.map(r => r.id)).toEqual(["unsloth/Qwen4-35B-A3B-MLX-4bit"])
  })

  it("ignores Link rel=next URLs outside https://huggingface.co/api/models", async () => {
    mockFetchWithLink(() => ({
      body: [{ id: "a/b", tags: ["mlx"] }],
      next: "https://evil.example/api/models?cursor=LEAK"
    }))
    const p1 = await searchModelsPage({ filter: "mlx" })
    expect(p1.cursor).toBeUndefined()

    mockFetchWithLink(() => ({
      body: [{ id: "a/b", tags: ["mlx"] }],
      next: "https://huggingface.co/api/whoami-v2"
    }))
    const p2 = await searchModelsPage({ filter: "mlx" })
    expect(p2.cursor).toBeUndefined()
  })

  it("filters non-string tags and passes AbortSignal timeout to fetch", async () => {
    let seenSignal: AbortSignal | undefined
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined
      return new Response(JSON.stringify([
        { id: "a/b", tags: ["mlx", 123, null, { bad: true }, "license:mit"] }
      ]), { status: 200, headers: { "Content-Type": "application/json" } })
    }))
    const res = await searchModels({ filter: "mlx" })
    expect(res[0]?.tags).toEqual(["mlx", "license:mit"])
    expect(res[0]?.license).toBe("mit")
    expect(seenSignal).toBeInstanceOf(AbortSignal)
  })

  it("skips exact repo lookup for invalid traversal repo ids", async () => {
    const calls: string[] = []
    mockFetch(url => { calls.push(url); return [] })
    await searchModels({ filter: "mlx", query: "../etc" })
    expect(calls.some(u => u.includes("/api/models/.."))).toBe(false)
  })
})

describe("enrichSelectionHint", () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it("uses tree metadata to recover exact GGUF candidate sizes and pick the default", async () => {
    vi.doMock("../pull/api.js", () => ({
      fetchRepoInfo: vi.fn(async () => ({
        id: "owner/repo",
        tags: ["gguf"],
        siblings: [
          { rfilename: "model-Q4_K_M.gguf" },
          { rfilename: "model-Q6_K.gguf" },
          { rfilename: "mmproj-F16.gguf" }
        ],
        cardData: { license: "apache-2.0", baseModel: "base/model" },
        gguf: { architecture: "gemma4", contextLength: 131072, totalFileSize: 123456 }
      })),
      fetchRepoTree: vi.fn(async () => ([
        { path: "model-Q4_K_M.gguf", type: "file", size: 4_000_000_000 },
        { path: "model-Q6_K.gguf", type: "file", size: 6_000_000_000 },
        { path: "mmproj-F16.gguf", type: "file", size: 1_000_000_000 }
      ]))
    }))
    const mod = await import("./hf.js")
    const hint = await mod.enrichSelectionHint({ id: "owner/repo", tags: ["gguf"], runtime: "llama.cpp" })
    expect(hint.defaultFile).toBe("model-Q4_K_M.gguf")
    expect(hint.defaultFileSizeBytes).toBe(4_000_000_000)
    expect(hint.ggufCandidates).toEqual([
      { name: "model-Q4_K_M.gguf", sizeBytes: 4_000_000_000 },
      { name: "model-Q6_K.gguf", sizeBytes: 6_000_000_000 }
    ])
    expect(hint.ggufArchitecture).toBe("gemma4")
    expect(hint.ggufContextLength).toBe(131072)
    expect(hint.ggufTotalSizeBytes).toBe(123456)
    expect(hint.baseModel).toBe("base/model")
    expect(hint.cardLicense).toBe("apache-2.0")
  })

  it("falls back to sibling metadata when tree lookup fails", async () => {
    vi.doMock("../pull/api.js", () => ({
      fetchRepoInfo: vi.fn(async () => ({
        id: "owner/repo",
        tags: ["gguf"],
        siblings: [
          { rfilename: "model-Q4_K_M.gguf", size: 4_100_000_000 },
          { rfilename: "model-Q6_K.gguf", size: 6_200_000_000 }
        ]
      })),
      fetchRepoTree: vi.fn(async () => { throw new Error("boom") })
    }))
    const mod = await import("./hf.js")
    const hint = await mod.enrichSelectionHint({ id: "owner/repo", tags: ["gguf"], runtime: "llama.cpp" })
    expect(hint.defaultFile).toBe("model-Q4_K_M.gguf")
    expect(hint.defaultFileSizeBytes).toBe(4_100_000_000)
  })

  it("immediately returns runtime without fetching when runtime is not llama.cpp", async () => {
    const mod = await import("./hf.js")
    const hint = await mod.enrichSelectionHint({ id: "mlx-community/A", runtime: "mlx", tags: ["mlx"] })
    expect(hint).toEqual({ runtime: "mlx" })
  })

  it("handles empty GGUF candidates and filters mmproj and incomplete shards, while grouping complete split GGUFs", async () => {
    vi.doMock("../pull/api.js", () => ({
      fetchRepoInfo: vi.fn(async () => ({
        id: "owner/sharded-repo",
        siblings: [
          { rfilename: "incomplete-00001-of-00002.gguf", size: 4_000_000_000 },
          { rfilename: "mmproj-model.gguf", size: 500_000_000 }
        ]
      })),
      fetchRepoTree: vi.fn(async () => [])
    }))
    const mod = await import("./hf.js")
    const hint = await mod.enrichSelectionHint({ id: "owner/sharded-repo", runtime: "llama.cpp", tags: ["gguf"] })
    expect(hint.defaultFile).toBeUndefined()
    expect(hint.ggufCandidates).toEqual([])

    vi.resetModules()
    vi.doMock("../pull/api.js", () => ({
      fetchRepoInfo: vi.fn(async () => ({
        id: "unsloth/Qwen4-35B-A3B-GGUF",
        siblings: [
          { rfilename: "MTP/mtp-Qwen4-35B-A3B-Q8_0.gguf", size: 1_700_000_000 },
          { rfilename: "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf" },
          { rfilename: "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf" },
          { rfilename: "mmproj-BF16.gguf", size: 900_000_000 }
        ]
      })),
      fetchRepoTree: vi.fn(async () => [
        { path: "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf", type: "file", lfs: { size: 22_000_000_000 } },
        { path: "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf", type: "file", lfs: { size: 12_000_000_000 } }
      ])
    }))
    const mod2 = await import("./hf.js")
    const splitHint = await mod2.enrichSelectionHint({ id: "unsloth/Qwen4-35B-A3B-GGUF", runtime: "llama.cpp", tags: ["gguf"] })
    expect(splitHint.defaultFile).toBe("UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf")
    expect(splitHint.defaultFileSizeBytes).toBe(34_000_000_000)
    expect(splitHint.ggufCandidates).toEqual([
      { name: "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf", sizeBytes: 34_000_000_000 }
    ])
  })

  it("ranks quantizations across Q5_K_M, Q8_0, IQ4, IQ3, IQ2, and tie-breaks by size", async () => {
    vi.doMock("../pull/api.js", () => ({
      fetchRepoInfo: vi.fn(async () => ({
        id: "owner/quants-repo",
        siblings: [
          { rfilename: "model-IQ2_XXS.gguf", size: 2_000_000_000 },
          { rfilename: "model-IQ3_M.gguf", size: 3_000_000_000 },
          { rfilename: "model-IQ4_NL.gguf", size: 4_000_000_000 },
          { rfilename: "model-Q8_0.gguf", size: 8_000_000_000 },
          { rfilename: "model-Q4_K_S.gguf", size: 4_100_000_000 },
          { rfilename: "model-Q5_K_M.gguf", size: 5_000_000_000 }
        ]
      })),
      fetchRepoTree: vi.fn(async () => [])
    }))
    const mod = await import("./hf.js")
    const hint = await mod.enrichSelectionHint({ id: "owner/quants-repo", runtime: "llama.cpp", tags: ["gguf"] })
    expect(hint.defaultFile).toBe("model-Q5_K_M.gguf")
  })

  it("deletes from cache and re-throws if enrichSelectionHint fails", async () => {
    vi.doMock("../pull/api.js", () => ({
      fetchRepoInfo: vi.fn(async () => { throw new Error("fetch error") }),
      fetchRepoTree: vi.fn(async () => [])
    }))
    const mod = await import("./hf.js")
    await expect(mod.enrichSelectionHint({ id: "owner/error-repo", runtime: "llama.cpp", tags: ["gguf"] }))
      .rejects.toThrow("fetch error")
  })
})

describe("groupByRuntime", () => {
  it("partitions results into mlx, gguf, and other buckets", () => {
    const grouped = groupByRuntime([
      { id: "a", tags: ["mlx"], runtime: "mlx" },
      { id: "b", tags: ["gguf"], runtime: "llama.cpp" },
      { id: "c", tags: [], runtime: undefined }
    ])
    expect(grouped.mlx.map(x => x.id)).toEqual(["a"])
    expect(grouped.gguf.map(x => x.id)).toEqual(["b"])
    expect(grouped.other.map(x => x.id)).toEqual(["c"])
  })
})
