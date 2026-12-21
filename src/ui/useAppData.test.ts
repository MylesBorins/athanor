import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const reconcileIngressForCurrentState = vi.fn()
const stopWatcher = vi.fn()
let capturedWatcherCb: ((added: Array<{ slug: string }>) => void) | undefined
const startCacheWatcher = vi.fn((cb: (added: Array<{ slug: string }>) => void) => {
  capturedWatcherCb = cb
  return { stop: stopWatcher }
})

let stateSlots: unknown[] = []
let stateCursor = 0
let refSlots: Array<{ current: unknown }> = []
let refCursor = 0
let effectSlots: Array<{ deps?: unknown[]; cleanup?: () => void }> = []
let effectCursor = 0
let rerenderFn: (() => void) | null = null
let rendering = false
let pendingRerender = false

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  return next.some((v, i) => !Object.is(v, prev[i]))
}

function runRender(fn: () => void): void {
  if (rendering) {
    pendingRerender = true
    return
  }
  do {
    pendingRerender = false
    rendering = true
    stateCursor = 0
    refCursor = 0
    effectCursor = 0
    fn()
    rendering = false
  } while (pendingRerender)
}

vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const idx = stateCursor++
    if (!(idx in stateSlots)) {
      stateSlots[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial
    }
    const setter = (val: unknown) => {
      const next = typeof val === "function" ? (val as (p: unknown) => unknown)(stateSlots[idx]) : val
      if (!Object.is(stateSlots[idx], next)) {
        stateSlots[idx] = next
        if (rerenderFn) runRender(rerenderFn)
      }
    }
    return [stateSlots[idx], setter]
  },
  useMemo: (fn: () => unknown) => fn(),
  useRef: (initial: unknown) => {
    const idx = refCursor++
    if (!(idx in refSlots)) refSlots[idx] = { current: initial }
    return refSlots[idx]
  },
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = effectCursor++
    const prev = effectSlots[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      prev?.cleanup?.()
      const slot: { deps?: unknown[]; cleanup?: () => void } = { deps }
      effectSlots[idx] = slot
      const cleanup = fn()
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined
    }
  }
}))

vi.mock("../registry/index.js", () => ({
  listModels: vi.fn(() => [])
}))

vi.mock("../supervisor/state.js", () => ({
  loadPersistedInstances: vi.fn(() => []),
  pidAlive: vi.fn(() => false)
}))

vi.mock("../discovery/watcher.js", () => ({
  startCacheWatcher
}))

vi.mock("../router/lifecycle.js", () => ({
  reconcileIngressForCurrentState
}))

vi.mock("../supervisor/metrics.js", () => ({
  parseCompletionStats: vi.fn(() => undefined),
  sampleProcessStats: vi.fn(() => new Map()),
  sampleSystemStats: vi.fn(() => undefined),
  getLiveRouterStats: vi.fn(() => undefined)
}))

vi.mock("../supervisor/logs.js", () => ({
  tailLog: vi.fn(() => "")
}))

describe("useAppData", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    stateSlots = []
    stateCursor = 0
    refSlots = []
    refCursor = 0
    effectSlots = []
    effectCursor = 0
    rerenderFn = null
    capturedWatcherCb = undefined
    reconcileIngressForCurrentState.mockReset()
    reconcileIngressForCurrentState.mockResolvedValue(undefined)
    startCacheWatcher.mockClear()
    stopWatcher.mockClear()
  })

  afterEach(() => {
    for (const slot of effectSlots) slot?.cleanup?.()
    effectSlots = []
    rerenderFn = null
    vi.useRealTimers()
  })

  it("serializes ingress reconciliation across 1s ticks and catches rejections", async () => {
    let rejectFirst!: (err: Error) => void
    reconcileIngressForCurrentState
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject }))
      .mockResolvedValueOnce(undefined)

    const setMessage = vi.fn()
    const { useAppData } = await import("./useAppData.js")
    const render = () => { useAppData({ setMessage }) }
    rerenderFn = render
    runRender(render)

    // Initial tick kicks off one reconcile
    expect(reconcileIngressForCurrentState).toHaveBeenCalledTimes(1)

    // Subsequent 1s ticks must not spawn overlapping reconciles while the first is in flight
    await vi.advanceTimersByTimeAsync(3000)
    expect(reconcileIngressForCurrentState).toHaveBeenCalledTimes(1)

    // Rejecting the first reconcile must not produce an unhandled rejection; it surfaces via setMessage
    rejectFirst(new Error("router port busy"))
    await Promise.resolve()
    await Promise.resolve()
    expect(setMessage).toHaveBeenCalledWith("ingress error: router port busy")

    // Once settled, the next 1s tick reconciles again
    await vi.advanceTimersByTimeAsync(1000)
    expect(reconcileIngressForCurrentState).toHaveBeenCalledTimes(2)
  })

  it("starts cache watcher only once across the 4s initial-burst mark", async () => {
    const setMessage = vi.fn()
    const { useAppData } = await import("./useAppData.js")
    const render = () => { useAppData({ setMessage }) }
    rerenderFn = render
    runRender(render)

    expect(startCacheWatcher).toHaveBeenCalledTimes(1)
    expect(stopWatcher).toHaveBeenCalledTimes(0)

    // Events during initial 4s burst are suppressed
    capturedWatcherCb?.([{ slug: "early-model" }])
    expect(setMessage).not.toHaveBeenCalled()

    // Crossing the 4s mark sets watcherReady=true and re-renders,
    // but must NOT tear down or restart startCacheWatcher.
    await vi.advanceTimersByTimeAsync(4100)
    expect(startCacheWatcher).toHaveBeenCalledTimes(1)
    expect(stopWatcher).toHaveBeenCalledTimes(0)

    // Events after 4s emit the toast immediately (no doubled 8s suppression)
    capturedWatcherCb?.([{ slug: "late-model" }])
    expect(setMessage).toHaveBeenCalledWith("+1 new: late-model")
  })
})
