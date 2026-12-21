import React from "react"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import * as ink from "ink"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let customStdin: any = null
let customStdout: any = null

vi.mock("ink", async () => {
  const actual = await vi.importActual<typeof import("ink")>("ink")
  return {
    ...actual,
    useInput: vi.fn(),
    useStdin: () => customStdin ?? actual.useStdin(),
    useStdout: () => customStdout ?? actual.useStdout()
  }
})

describe("useMouseWheel and ConfirmModal mouse lifecycle (H20)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    customStdin = null
    customStdout = null
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("useMouseWheel does not thrash SGR mouse mode when callback identities change", async () => {
    const stdin = new EventEmitter() as any
    const writes: string[] = []
    const stdout = { write: vi.fn((s: string) => { writes.push(s); return true }) } as any
    const setRawMode = vi.fn()

    const { useMouseWheel } = await import("./useMouseWheel.js")

    function Harness({ tick }: { tick: number }) {
      useMouseWheel({
        mode: "list",
        filteredLength: 5,
        dims: { cols: 100, rows: 30 },
        stdin,
        stdout,
        setRawMode,
        isRawModeSupported: true,
        setLogScroll: () => { void tick },
        setSelectedIdx: () => { void tick }
      })
      return React.createElement(ink.Text, null, `tick:${tick}`)
    }

    const stream = new PassThrough()
    const app = ink.render(
      React.createElement(Harness, { tick: 1 }),
      { stdout: stream as any, stderr: stream as any, patchConsole: false }
    )
    await new Promise(r => setTimeout(r, 30))

    expect(writes).toEqual(["\x1b[?1000h\x1b[?1006h"])

    // Re-render with fresh callback identities (like App's setSelectedIdx)
    app.rerender(React.createElement(Harness, { tick: 2 }))
    await new Promise(r => setTimeout(r, 30))
    app.rerender(React.createElement(Harness, { tick: 3 }))
    await new Promise(r => setTimeout(r, 30))

    // Must NOT have disabled or re-enabled mouse mode
    expect(writes).toEqual(["\x1b[?1000h\x1b[?1006h"])

    app.unmount()
    expect(writes).toEqual(["\x1b[?1000h\x1b[?1006h", "\x1b[?1006l\x1b[?1000l"])
  })

  it("ConfirmModal defaults to embedded=true and does not disable parent mouse reporting on unmount", async () => {
    const stdin = new EventEmitter() as any
    const writes: string[] = []
    const stdout = { write: vi.fn((s: string) => { writes.push(s); return true }) } as any
    const setRawMode = vi.fn()
    customStdin = { stdin, setRawMode, isRawModeSupported: true }
    customStdout = { stdout }

    const { ConfirmModal } = await import("./ConfirmModal.js")

    const stream = new PassThrough()
    const app = ink.render(
      React.createElement(ConfirmModal, {
        title: "Delete foo?",
        body: ["Are you sure?"],
        onConfirm: () => {},
        onCancel: () => {}
      }),
      { stdout: stream as any, stderr: stream as any, patchConsole: false }
    )
    await new Promise(r => setTimeout(r, 30))

    // Rerender with new callback identities
    app.rerender(
      React.createElement(ConfirmModal, {
        title: "Delete foo?",
        body: ["Are you sure?"],
        onConfirm: () => {},
        onCancel: () => {}
      })
    )
    await new Promise(r => setTimeout(r, 30))

    app.unmount()
    // Embedded default must never write enable or disable mouse sequences
    expect(writes).toEqual([])
  })

  it("ConfirmModal with embedded=false enables and disables mouse reporting cleanly without thrashing", async () => {
    const stdin = new EventEmitter() as any
    const writes: string[] = []
    const stdout = { write: vi.fn((s: string) => { writes.push(s); return true }) } as any
    const setRawMode = vi.fn()
    customStdin = { stdin, setRawMode, isRawModeSupported: true }
    customStdout = { stdout }

    const { ConfirmModal } = await import("./ConfirmModal.js")

    const stream = new PassThrough()
    const app = ink.render(
      React.createElement(ConfirmModal, {
        title: "Delete foo?",
        body: ["Are you sure?"],
        embedded: false,
        onConfirm: () => {},
        onCancel: () => {}
      }),
      { stdout: stream as any, stderr: stream as any, patchConsole: false }
    )
    await new Promise(r => setTimeout(r, 30))

    app.rerender(
      React.createElement(ConfirmModal, {
        title: "Delete foo?",
        body: ["Are you sure?"],
        embedded: false,
        onConfirm: () => {},
        onCancel: () => {}
      })
    )
    await new Promise(r => setTimeout(r, 30))
    expect(writes).toEqual(["\x1b[?1000h\x1b[?1006h"])

    app.unmount()
    expect(writes).toEqual(["\x1b[?1000h\x1b[?1006h", "\x1b[?1006l\x1b[?1000l"])
  })
})
