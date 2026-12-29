import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"

import { getModel, listModels } from "../registry/index.js"
import {
  readModelLogTail,
  restartModel,
  scanModelsAndReport,
  setFlavor,
  setFormula,
  setPublished,
  startModel,
  stopModel,
  syncPiNow,
  type ModelLogTail,
  type StartModelResult,
  type StopModelResult
} from "../app/models.js"
import { supervisor } from "../supervisor/index.js"
import { getPersistedRouter, type PersistedRouter } from "../supervisor/state.js"
import { routerHealthy } from "../router/lifecycle.js"
import { loadConfig, PATHS, type Config } from "../config/index.js"
import { findFormula, formulaToRuntime, listFormulas, type Formula } from "../presets/recipes.js"
import {
  listKeys,
  setFormulaFields,
  unsetFormulaFields,
  validateLlamaReasoningConfig,
  validateLlamaSpeculativeConfig,
  type KeySpec
} from "../presets/edit.js"
import { mergedConfigFor } from "../adapters/index.js"
import { detectMachineProfile, type MachineProfile } from "../machine/profile.js"
import { buildRecommendation, type Recommendation } from "../registry/recommend.js"
import type { IngestReport } from "../discovery/ingest.js"
import {
  type ActiveInstance,
  type LlamaConfig,
  type ModelEntry,
  type RuntimeFormula,
  type RuntimeType
} from "../types/index.js"

// ---------------------------------------------------------------------------
// Injectable dependencies
//
// Every handler closes over `deps`, so tests can substitute fakes without
// touching the registry, supervisor, or pi sync. Defaults wire the real
// app-layer functions (invariant #10: mutations go through helpers only).
// ---------------------------------------------------------------------------

export interface McpDeps {
  listModels: () => ModelEntry[]
  getModel: (idOrSlug: string) => ModelEntry | undefined
  supervisorReady: () => Promise<void>
  supervisorList: () => ActiveInstance[]
  scan: () => IngestReport
  startModel: (id: string, opts: { confirm?: boolean }) => Promise<StartModelResult>
  stopModel: (id: string | undefined, opts: { drain?: boolean }) => Promise<StopModelResult>
  restartModel: (id: string, opts: { confirm?: boolean }) => Promise<StartModelResult>
  setPublished: (id: string, publish: boolean) => ModelEntry
  setFlavor: (id: string, flavor: "lm" | "vlm") => ModelEntry
  setFormula: (id: string, formula: ModelEntry["formula"]) => ModelEntry
  syncPiNow: () => Promise<void>
  readModelLogTail: (idOrSlug: string, maxLines?: number) => ModelLogTail
  getPersistedRouter: () => PersistedRouter | undefined
  routerHealthy: (host: string, port: number) => Promise<boolean>
  loadConfig: () => Config
  listFormulas: () => Formula[]
  listKeys: (runtime: RuntimeType) => KeySpec[]
  findFormula: (name: string) => Formula | undefined
  formulaToRuntime: (formula: Formula, runtime: RuntimeType) => RuntimeFormula | undefined
  setFormulaFields: (entry: ModelEntry, kvs: Array<[string, string]>) => RuntimeFormula | undefined
  unsetFormulaFields: (entry: ModelEntry, keys: string[]) => RuntimeFormula | undefined
  mergedConfigFor: (entry: ModelEntry) => unknown
  detectMachineProfile: () => MachineProfile
  buildRecommendation: (entry: ModelEntry, machine: MachineProfile) => Recommendation
}

export function defaultDeps(): McpDeps {
  return {
    listModels,
    getModel,
    supervisorReady: () => supervisor.ready(),
    supervisorList: () => supervisor.list(),
    scan: scanModelsAndReport,
    startModel,
    stopModel,
    restartModel,
    setPublished,
    setFlavor,
    setFormula,
    syncPiNow,
    readModelLogTail,
    getPersistedRouter,
    routerHealthy,
    loadConfig,
    listFormulas,
    listKeys,
    findFormula,
    formulaToRuntime,
    setFormulaFields,
    unsetFormulaFields,
    mergedConfigFor,
    detectMachineProfile,
    buildRecommendation
  }
}

// ---------------------------------------------------------------------------
// Result helpers
//
// Domain errors come back as `isError: true` tool results with a one-line
// message — never as protocol-level errors, so agents can read and react to
// them. Unexpected exceptions are logged to stderr (stdout is the JSON-RPC
// channel and must stay clean) and surfaced the same way.
// ---------------------------------------------------------------------------

function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

function fail(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true }
}

async function guard(run: () => CallToolResult | Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[athanor-mcp] tool error: ${message}`)
    return fail(message)
  }
}

function modelSummary(entry: ModelEntry) {
  return {
    id: entry.id,
    slug: entry.slug,
    runtime: entry.runtime,
    port: entry.port,
    publish: entry.publish,
    flavor: entry.mlxFlavor,
    formula: entry.formula ?? entry.preset,
    capabilities: entry.capabilities ?? [],
    sizeBytes: entry.sizeBytes,
    lastUsedAt: entry.lastUsedAt,
    path: entry.path
  }
}

function activeSummary(inst: ActiveInstance) {
  return { id: inst.id, slug: inst.slug, port: inst.port, pid: inst.pid, status: inst.status }
}

function activeDetail(inst: ActiveInstance) {
  return {
    id: inst.id,
    slug: inst.slug,
    runtime: inst.runtime,
    port: inst.port,
    pid: inst.pid,
    status: inst.status,
    startedAt: inst.startedAt,
    lastUsedAt: inst.lastUsedAt ?? null
  }
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

const idShape = { id_or_slug: z.string().min(1) }

export function registerTools(server: McpServer, deps: McpDeps = defaultDeps()): void {
  server.registerTool(
    "models_list",
    {
      title: "List models",
      description: "List every model registered with athanor, plus which models are currently running.",
      inputSchema: {}
    },
    async () =>
      guard(async () => {
        await deps.supervisorReady()
        const models = deps.listModels().map(modelSummary)
        const active = deps.supervisorList().map(activeSummary)
        return ok({ models, active })
      })
  )

  server.registerTool(
    "model_get",
    {
      title: "Get model details",
      description:
        "Full detail for one model: registry entry, effective runtime config, running state, a fit recommendation for this machine, and any config validation warnings.",
      inputSchema: idShape
    },
    async ({ id_or_slug }) =>
      guard(async () => {
        await deps.supervisorReady()
        const entry = deps.getModel(id_or_slug)
        if (!entry) return fail(`unknown model: ${id_or_slug}`)
        const inst = deps.supervisorList().find(i => i.id === entry.id)
        const effectiveConfig = deps.mergedConfigFor(entry)
        const machine = deps.detectMachineProfile()
        const recommendation = deps.buildRecommendation(entry, machine)
        const validationWarnings =
          entry.runtime === "llama.cpp"
            ? [
                ...validateLlamaSpeculativeConfig(effectiveConfig as LlamaConfig, entry),
                ...validateLlamaReasoningConfig(effectiveConfig as LlamaConfig, entry)
              ]
            : []
        return ok({
          entry,
          active: inst ? activeDetail(inst) : null,
          effectiveConfig,
          recommendation,
          validationWarnings
        })
      })
  )

  server.registerTool(
    "status",
    {
      title: "Supervisor status",
      description: "Running model instances, ingress router state (pid, port, health), and the supervisor policy.",
      inputSchema: {}
    },
    async () =>
      guard(async () => {
        await deps.supervisorReady()
        const persisted = deps.getPersistedRouter()
        let router: { host: string; port: number; pid: number; healthy: boolean } | null = null
        if (persisted) {
          const healthy = await deps.routerHealthy(persisted.host, persisted.port).catch(() => false)
          router = { host: persisted.host, port: persisted.port, pid: persisted.pid, healthy }
        }
        const cfg = deps.loadConfig()
        return ok({
          instances: deps.supervisorList().map(activeDetail),
          router,
          policy: cfg.supervisor.policy,
          maxConcurrent: cfg.supervisor.maxConcurrent
        })
      })
  )

  server.registerTool(
    "config_get",
    {
      title: "Get config",
      description: "The full athanor config.json, plus its path on disk.",
      inputSchema: {}
    },
    async () => guard(async () => ok({ path: PATHS.config, config: deps.loadConfig() }))
  )

  server.registerTool(
    "scan",
    {
      title: "Scan for models",
      description:
        "Rescan the Hugging Face cache and local GGUF roots. Reports models added or path-changed; existing registry fields (formula, publish, alias, tags, port, slug, flavor) are preserved.",
      inputSchema: {}
    },
    async () =>
      guard(async () => {
        const report = deps.scan()
        return ok({
          added: report.added.map(e => ({ id: e.id, slug: e.slug })),
          updatedPath: report.updatedPath.map(e => ({ id: e.id, slug: e.slug })),
          unchanged: report.unchanged
        })
      })
  )

  server.registerTool(
    "model_start",
    {
      title: "Start a model",
      description:
        "Start a model. Under the default single-active policy this stops any other running model first. If memory preflight warns and force is false, nothing starts and the result carries warned: true plus preflight details — review them, then retry with force: true if appropriate. May take tens of seconds.",
      inputSchema: { ...idShape, force: z.boolean().default(false) }
    },
    async ({ id_or_slug, force }) =>
      guard(async () => {
        const result = await deps.startModel(id_or_slug, { confirm: force })
        return ok({
          warned: result.warned ?? false,
          entry: modelSummary(result.entry),
          instance: result.instance ? activeSummary(result.instance) : null,
          preflight: result.preflight ?? null
        })
      })
  )

  server.registerTool(
    "model_stop",
    {
      title: "Stop a model",
      description:
        "Stop a running model, or all running models when id_or_slug is omitted. drain defaults to true: in-flight requests are allowed to finish before shutdown.",
      inputSchema: { id_or_slug: z.string().optional(), drain: z.boolean().default(true) }
    },
    async ({ id_or_slug, drain }) =>
      guard(async () => {
        const result = await deps.stopModel(id_or_slug, { drain })
        return ok({
          stoppedAll: result.stoppedAll,
          stopped: result.stopped,
          entry: result.entry ? modelSummary(result.entry) : null
        })
      })
  )

  server.registerTool(
    "model_restart",
    {
      title: "Restart a model",
      description:
        "Stop then start a model (applies config/formula changes). Same preflight gate as model_start: warned: true with force unset means nothing was restarted — retry with force: true if appropriate.",
      inputSchema: { ...idShape, force: z.boolean().default(false) }
    },
    async ({ id_or_slug, force }) =>
      guard(async () => {
        const result = await deps.restartModel(id_or_slug, { confirm: force })
        return ok({
          warned: result.warned ?? false,
          entry: modelSummary(result.entry),
          instance: result.instance ? activeSummary(result.instance) : null,
          preflight: result.preflight ?? null
        })
      })
  )

  server.registerTool(
    "model_set_publish",
    {
      title: "Expose or hide a model",
      description: "Set whether a model is exposed to pi-agent (publish: true) or hidden (false).",
      inputSchema: { ...idShape, publish: z.boolean() }
    },
    async ({ id_or_slug, publish }) =>
      guard(async () => {
        const entry = deps.setPublished(id_or_slug, publish)
        return ok({ entry: modelSummary(entry) })
      })
  )

  server.registerTool(
    "formula_set",
    {
      title: "Set a formula field",
      description:
        "Set one or more runtime config fields on a model's formula (e.g. temp, topP, maxTokens — see formulas_list for valid keys). Values are stringified before parsing. Invalid fields or reasoning_effort values are rejected. Restart required to apply.",
      inputSchema: {
        ...idShape,
        fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      }
    },
    async ({ id_or_slug, fields }) =>
      guard(async () => {
        const entry = deps.getModel(id_or_slug)
        if (!entry) return fail(`unknown model: ${id_or_slug}`)
        const kvs = Object.entries(fields).map(([k, v]) => [k, String(v)] as [string, string])
        if (kvs.length === 0) return fail("expected one or more fields")
        const formula = deps.setFormulaFields(entry, kvs)
        if (!formula) return fail(`no fields applied for ${id_or_slug}`)
        const updated = deps.setFormula(entry.id, formula)
        return ok({ entry: modelSummary(updated) })
      })
  )

  server.registerTool(
    "formula_unset",
    {
      title: "Unset formula fields",
      description:
        "Remove specific fields from a model's formula (keys as listed by formulas_list). Clears the formula entirely if no fields remain. Restart required to apply.",
      inputSchema: { ...idShape, keys: z.array(z.string().min(1)).min(1) }
    },
    async ({ id_or_slug, keys }) =>
      guard(async () => {
        const entry = deps.getModel(id_or_slug)
        if (!entry) return fail(`unknown model: ${id_or_slug}`)
        const formula = deps.unsetFormulaFields(entry, keys)
        const updated = deps.setFormula(entry.id, formula)
        return ok({ entry: modelSummary(updated), cleared: !formula })
      })
  )

  server.registerTool(
    "formula_clear",
    {
      title: "Clear formula",
      description: "Remove the model's custom formula entirely (falls back to global defaults). Restart required to apply.",
      inputSchema: idShape
    },
    async ({ id_or_slug }) =>
      guard(async () => {
        const entry = deps.getModel(id_or_slug)
        if (!entry) return fail(`unknown model: ${id_or_slug}`)
        const updated = deps.setFormula(id_or_slug, undefined)
        return ok({ entry: modelSummary(updated) })
      })
  )

  server.registerTool(
    "formula_apply",
    {
      title: "Apply a named formula",
      description:
        "Apply a saved formula by name (built-ins like balanced, or user-saved ones). Formulas with no fields for the model's runtime are no-ops. Restart required to apply.",
      inputSchema: { ...idShape, name: z.string().min(1) }
    },
    async ({ id_or_slug, name }) =>
      guard(async () => {
        const entry = deps.getModel(id_or_slug)
        if (!entry) return fail(`unknown model: ${id_or_slug}`)
        const formula = deps.findFormula(name)
        if (!formula) return fail(`unknown formula: ${name} — see formulas_list`)
        const runtimeFormula = deps.formulaToRuntime(formula, entry.runtime)
        const updated = deps.setFormula(entry.id, runtimeFormula)
        return ok({ entry: modelSummary(updated), applied: Boolean(runtimeFormula) })
      })
  )

  server.registerTool(
    "formulas_list",
    {
      title: "List formulas and tunable keys",
      description:
        "Saved formulas, plus the tunable config keys and their types for a runtime (defaults to both runtimes). Use with formula_set / formula_unset.",
      inputSchema: { runtime: z.enum(["mlx", "llama.cpp"]).optional() }
    },
    async ({ runtime }) =>
      guard(async () => {
        const keys = runtime
          ? { [runtime]: deps.listKeys(runtime) }
          : { mlx: deps.listKeys("mlx"), "llama.cpp": deps.listKeys("llama.cpp") }
        return ok({ formulas: deps.listFormulas(), keys })
      })
  )

  server.registerTool(
    "flavor_set",
    {
      title: "Set MLX runtime flavor",
      description:
        "Set the MLX runtime flavor: lm (mlx_lm.server) or vlm (mlx_vlm.server). Only applies to mlx models. Restart required to take effect.",
      inputSchema: { ...idShape, flavor: z.enum(["lm", "vlm"]) }
    },
    async ({ id_or_slug, flavor }) =>
      guard(async () => {
        await deps.supervisorReady()
        const entry = deps.getModel(id_or_slug)
        if (!entry) return fail(`unknown model: ${id_or_slug}`)
        let warning: string | null = null
        if (flavor === "vlm" && !(entry.mlxCapabilities ?? []).includes("vlm")) {
          warning = `${entry.slug} has no detected vision tower — mlx_vlm.server will likely fail at load`
        }
        const updated = deps.setFlavor(id_or_slug, flavor)
        const running = deps.supervisorList().some(i => i.id === updated.id)
        return ok({ entry: modelSummary(updated), warning, restartToApply: running })
      })
  )

  server.registerTool(
    "model_logs",
    {
      title: "Tail model logs",
      description: "Return the last N lines of a running model's supervisor log (default 200).",
      inputSchema: { ...idShape, lines: z.number().int().min(1).max(2000).default(200) }
    },
    async ({ id_or_slug, lines }) =>
      guard(async () => {
        await deps.supervisorReady()
        const { running, lines: tail } = deps.readModelLogTail(id_or_slug, lines)
        if (!running) return ok({ running: false, lines: [], note: "no running instance; no log available" })
        return ok({ running: true, lines: tail })
      })
  )

  server.registerTool(
    "sync_pi",
    {
      title: "Sync pi-agent config",
      description:
        "Rewrite the athanor-managed providers in ~/.pi/agent/models.json from the current registry state. Non-athanor entries are preserved.",
      inputSchema: {}
    },
    async () =>
      guard(async () => {
        await deps.syncPiNow()
        return ok({ ok: true })
      })
  )
}