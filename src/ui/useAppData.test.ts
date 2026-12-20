import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const reconcileIngressForCurrentState = vi.fn()
const startCacheWatcher = vi.fn(() => ({ stop: vi.fn() }))

let effectCleanups: Array<() => void> = []

vi.mock("react", () => ({
  useState: (initial: unknown) => [typeof initial === "function" ? (initial as () => unknown)() : initial, vi.fn()],
  useMemo: (fn: () => unknown) => fn(),
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: (fn: () => void | (() => void)) => {
    const cleanup = fn()
    if (typeof cleanup === "function") effectCleanups.push(cleanup)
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
    effectCleanups = []
    reconcileIngressForCurrentState.mockReset()
    startCacheWatcher.mockClear()
  })

  afterEach(() => {
    for (const cleanup of effectCleanups) cleanup()
    effectCleanups = []
    vi.useRealTimers()
  })

  it("serializes ingress reconciliation across 1s ticks and catches rejections", async () => {
    let rejectFirst!: (err: Error) => void
    reconcileIngressForCurrentState
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject }))
      .mockResolvedValueOnce(undefined)

    const setMessage = vi.fn()
    const { useAppData } = await import("./useAppData.js")
    useAppData({ setMessage })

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
})
