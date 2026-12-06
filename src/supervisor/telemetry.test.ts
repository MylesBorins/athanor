import { describe, it, expect, beforeEach } from "vitest"
import {
  parseLogTelemetry,
  loadTelemetryHistory,
  saveTelemetryRecord,
  saveTelemetryRecords,
  clearTelemetryHistory
} from "./telemetry.js"
import type { TelemetryRecord } from "../types/index.js"

describe("parseLogTelemetry", () => {
  it("parses llama.cpp prefill and generation timing blocks", () => {
    const chunk = [
      "llama_print_timings: prompt eval time =     432.21 ms /    15 tokens (   28.81 ms per token,    34.71 tokens per second)",
      "llama_print_timings:        eval time =   18341.23 ms /   412 tokens (   44.52 ms per token,    22.47 tokens per second)",
      "llama_print_timings:       total time =   18773.44 ms /   427 tokens",
      "llama_print_timings:  spec acceptance =    32.5% ( 130/ 400)"
    ].join("\n")

    const s = parseLogTelemetry(chunk)
    expect(s.promptTokens).toBe(15)
    expect(s.promptThroughput).toBe(34.71)
    expect(s.generatedTokens).toBe(412)
    expect(s.generationThroughput).toBe(22.47)
    expect(s.speculativeAcceptanceRate).toBe(32.5)
  })

  it("parses newer llama.cpp real-time timing format", () => {
    const chunk = [
      "0.28.345.080 I slot print_timing: id  0 | task 0 | prompt processing, n_tokens =  21980, progress = 1.00, t =  26.29 s / 835.99 tokens per second",
      "0.31.553.653 I slot print_timing: id  0 | task 0 | n_decoded =    198, tg =  65.07 t/s, tg_3s =  65.07 t/s"
    ].join("\n")

    const s = parseLogTelemetry(chunk)
    expect(s.promptTokens).toBe(21980)
    expect(s.promptThroughput).toBe(835.99)
    expect(s.generatedTokens).toBe(198)
    expect(s.generationThroughput).toBe(65.07)
  })

  it("parses llama-server 1.1+ n_gen, prefixed eval time, and decimal MTP draft acceptance", () => {
    const chunk = [
      "0.54.452.967 I slot print_timing: id  0 | task 747 | n_gen =    256, tg =  84.50 t/s, tg_3s =  84.83 t/s",
      "1.06.147.815 I slot print_timing: id  0 | task 747 | prompt eval time =     156.60 ms /    17 tokens (    9.21 ms per token,   108.55 tokens per second)",
      "1.06.147.818 I slot print_timing: id  0 | task 747 |        eval time =   14712.75 ms /  1283 tokens (   11.48 ms per token,    87.14 tokens per second)",
      "1.06.147.822 I slot print_timing: id  0 | task 747 | draft acceptance = 0.71402 (  754 accepted /  1056 generated), mean len =  2.43"
    ].join("\n")

    const s = parseLogTelemetry(chunk)
    expect(s.promptTokens).toBe(17)
    expect(s.promptThroughput).toBe(108.55)
    expect(s.generatedTokens).toBe(1283)
    expect(s.generationThroughput).toBe(87.14)
    expect(s.speculativeAcceptanceRate).toBe(71.4)
    expect(s.meanDraftLength).toBe(2.43)
  })

  it("does not populate generatedTokens from prompt eval time alone", () => {
    const chunk = "1.06.147.815 I slot print_timing: id  0 | task 747 | prompt eval time =     156.60 ms /    17 tokens (    9.21 ms per token,   108.55 tokens per second)"
    const s = parseLogTelemetry(chunk)
    expect(s.promptTokens).toBe(17)
    expect(s.promptThroughput).toBe(108.55)
    expect(s.generatedTokens).toBeUndefined()
    expect(s.generationThroughput).toBeUndefined()
  })

  it("parses MLX generation timing summaries and compile times", () => {
    const chunk = [
      "Compiler compile time: 1420.5 ms",
      "Generation: 412 tokens, 22.47 tokens-per-sec"
    ].join("\n")

    const s = parseLogTelemetry(chunk)
    expect(s.generatedTokens).toBe(412)
    expect(s.generationThroughput).toBe(22.47)
    expect(s.compilationTimeMs).toBe(1420.5)
  })

  it("returns empty object for unrelated log lines", () => {
    const s = parseLogTelemetry("loading weights...\nlistening on 127.0.0.1:8080")
    expect(s).toEqual({})
  })
})

describe("telemetry persistence", () => {
  beforeEach(() => {
    clearTelemetryHistory()
  })

  it("saves and loads telemetry records successfully", () => {
    expect(loadTelemetryHistory()).toEqual([])

    const record: TelemetryRecord = {
      id: "run-1",
      modelId: "llama-3-8b-mlx",
      slug: "llama-3-8b",
      runtime: "mlx",
      timestamp: Date.now(),
      promptTokens: 10,
      generatedTokens: 20,
      generationThroughput: 25.0,
      totalDurationMs: 800,
      effectiveThroughput: 37.5
    }

    saveTelemetryRecord(record)
    const history = loadTelemetryHistory()
    expect(history.length).toBe(1)
    expect(history[0]).toEqual(record)
  })

  it("caps history at MAX_HISTORY_ITEMS", () => {
    const records: TelemetryRecord[] = []
    for (let i = 0; i < 1010; i++) {
      records.push({
        id: `run-${i}`,
        modelId: "llama-3-8b-mlx",
        slug: "llama-3-8b",
        runtime: "mlx",
        timestamp: Date.now() + i,
        promptTokens: 10,
        generatedTokens: 20,
        generationThroughput: 25.0,
        totalDurationMs: 800,
        effectiveThroughput: 37.5
      })
    }
    // Reverse so run-1009 is added first into history.unshift
    saveTelemetryRecords(records.reverse())

    const history = loadTelemetryHistory()
    expect(history.length).toBe(1000)
    // First item in history should be the last one inserted (run-1009)
    expect(history[0]?.id).toBe("run-1009")
  })
})
