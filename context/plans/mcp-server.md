# Plan: mcp-server

## Status
Proposed

## Summary

Add an MCP server to athanor so MCP-capable clients (PyAgent, pi, Claude Code, …) can manage
models as structured tool calls instead of shelling out to the CLI or parsing stdout.

Shape: **`athanor mcp`** — a stdio MCP server spawned by the client as a subprocess. No daemon,
no network listener, no new process model. It reuses the exact same app-layer code paths the CLI
uses, so every invariant that protects the CLI protects the MCP surface for free.

The ingress router stays data-plane only. This server is deliberately *not* persistent: management
operations must work when nothing is running (scan, expose, formula, config reshuffling), which is
precisely when the router does not exist. A short-lived process driven by the registry, the
detached runtimes, and the supervisor library is sufficient — the CLI already proves this.

## Goals

- Expose the CLI's management verbs as MCP tools with typed schemas and JSON results.
- Zero new daemon, zero listeners: stdio transport only, process exits when the client disconnects.
- Thin wrapper: every mutation delegates to existing app-layer helpers (invariant #10).
- Work headless: dispatch before the TTY check in `src/index.tsx`, never render UI.

### Non-goals (v1)

- No persistent control plane. (If "always-on management" becomes a real requirement, that is a
  separate plan: a dedicated detached control service, and an explicit Zero-Daemon invariant call.)
- No `pull`, `search`/`trending` (long-running, progress-heavy UX).
- No `rm` (destructive disk deletion; revisit separately with confirmation semantics).
- No `config_set` (config is read-only from MCP in v1).
- No MCP resources or prompts in v1 — tools only. (Resources deferred: `athanor://models`,
  `athanor://config`, `athanor://status` are natural later additions.)
- No auth. See Security.

## Architecture

### Entry point and lifecycle

- New CLI subcommand `athanor mcp`, dispatched in `src/cli/index.ts` (before the TTY check, which
  `runCli` already guarantees). Help table gets a row: `["mcp", "", "run as an MCP stdio server"]`.
- Implementation lives in a new `src/mcp/` module (parallel to `src/control/`):
  - `src/mcp/server.ts` — server factory, stdio transport, shutdown on stdin close / SIGTERM.
  - `src/mcp/tools.ts` — tool registration, schemas, handlers.
- `athanor mcp` must NOT: render the TUI, start the control API, set `ATHANOR_TUI_ACTIVE`, or call
  `reconcileIngressForCurrentState()`. It inherits nothing from the TUI's lifecycle.
- Supervisor lifecycle: `new Supervisor()` kicks off `reattach()` asynchronously in the
  constructor, so the MCP server must `await supervisor.ready()` on startup (and before read/stop/
  sync handlers as needed) before querying `supervisor.list()`. Once ready, `status`/`start`/`stop`
  behave identically to a fresh CLI invocation against running detached runtimes. Single-active
  switching is enforced by `supervisor.decide()` inside `startModel` — MCP inherits it, never
  reimplements it.

### Stdio hygiene (critical)

stdout is the JSON-RPC channel. Nothing else may write to it:

- No `console.log` anywhere reachable from the mcp dispatch path; diagnostics go to stderr.
- Do not use `src/cli/format.ts` / `style.ts` output helpers in MCP handlers — tool results are
  serialized JSON-RPC payloads, not terminal output. (`routerLog` writes to a file; `devLog` is
  file-only when `ATHANOR_DEV_TUI=1` — both safe.)
- A test asserts stdout contains only valid JSON-RPC framing during a smoke session.

### Dependency

- `@modelcontextprotocol/sdk` (official TypeScript SDK, MIT — compatible with Apache-2.0 §5) plus
  its `zod` peer/schema dependency (not currently in `package.json`). Pin latest 1.x at
  implementation time. These are athanor's first non-UI runtime dependencies.
- Fallback if the dep is rejected: hand-rolled JSON-RPC over stdio (~150 lines, no deps). The SDK
  is strongly preferred — it handles framing, protocol negotiation, schema validation, and
  lifecycle for us.

## Tool inventory (v1)

All tools accept `id_or_slug` where the CLI accepts `id|slug` (resolved via `getModel`). Tool
descriptions must state side effects explicitly — especially that `model_start` stops other models
under the default `single-active` policy.

| Tool | Args | CLI equivalent | Delegates to |
|---|---|---|---|
| `models_list` | — | `athanor ls` | `supervisor.ready()` + `listModels()` + `supervisor.list()` overlay |
| `model_get` | `id_or_slug` | `athanor show` | `getModel()` + `mergedConfigFor()` + `buildRecommendation()` + active state + validation warnings |
| `model_logs` | `id_or_slug`, `lines?` (default `200`) | `athanor logs` | `supervisor.list()` + shared log-tail helper — extract `cmdLogs` logic: byte-budget `tailLog(inst.logFile, max(1024, lines * 120))`, then slice the last `lines` lines (`tailLog` itself is byte-based) |
| `status` | — | `athanor status` | `supervisor.list()`, `getPersistedRouter()`, exported `routerHealthy()`, `loadConfig().supervisor.policy` |
| `config_get` | — | `athanor config` | `loadConfig()` + config path |
| `scan` | — | `athanor scan` | `scanModelsAndReport()` |
| `model_start` | `id_or_slug`, `force?` (default `false`) | `athanor start` | `startModel(id, { confirm: force })` (returns `{ warned: true, preflight }` on memory warning unless `force: true`) |
| `model_stop` | `id_or_slug?`, `drain?` (default `true`) | `athanor stop` | `stopModel(id, { drain })` |
| `model_restart` | `id_or_slug`, `force?` (default `false`) | `athanor restart` | `restartModel(id, { confirm: force })` |
| `model_set_publish` | `id_or_slug`, `publish: boolean` | `athanor expose` / `hide` | `setPublished(id, publish)` |
| `formula_set` | `id_or_slug`, `fields: Record<string, string \| number \| boolean>` | `athanor formula set k=v…` | stringify values → `setFormulaFields(entry, kv)` + `setFormula()` |
| `formula_unset` | `id_or_slug`, `keys: string[]` | `athanor formula unset …` | `unsetFormulaFields()` + `setFormula()` |
| `formula_clear` | `id_or_slug` | `athanor formula clear` | `setFormula(id, undefined)` |
| `formula_apply` | `id_or_slug`, `name` | `athanor formula apply` | `findFormula()` + `formulaToRuntime()` + `setFormula()` |
| `formulas_list` | `runtime?: "mlx" \| "llama.cpp"` | `athanor formulas` | `listFormulas()` + `listKeys()` |
| `flavor_set` | `id_or_slug`, `flavor: "lm" \| "vlm"` | `athanor flavor` | `setFlavor()` — move the `entry.runtime === "mlx"` guard into `setFlavor()` (throw on non-MLX) but keep its `ModelEntry` return shape; the vision-tower warning stays a read-only capability check in the tool, so `cmdFlavor`, `PresetEditor`, and `flavor.test.ts` are untouched |
| `sync_pi` | — | `athanor sync` | `syncPiNow()` |

Naming: snake_case (SDK convention). Each handler is 3–10 lines.

### Output conventions

- Success: `content: [{ type: "text", text: JSON.stringify(result) }]`.
- Domain errors (unknown model, invalid formula/key, non-MLX flavor, etc.): return an MCP tool
  error (`isError: true`, `content: [{ type: "text", text: "unknown model '<x>'" }]`) rather than
  throwing a raw JSON-RPC protocol error — never a silent empty result.
- `model_start` / `model_restart`: when `buildStartPreflight()` flags a memory warning and
  `force` is `false`, return `{ warned: true, preflight }` so the agent can warn the user or
  explicitly retry with `force: true`. Typical load durations (tens of seconds) are documented in
  the tool description; clients should raise their tool timeout. Progress notifications are a v1.1
  consideration, not v1.

### `models_list` result shape (agents depend on this)

```ts
{
  models: Array<{
    id: string; slug: string; runtime: "mlx" | "llama.cpp"; port: number
    publish: boolean; flavor?: "lm" | "vlm"
    formula?: Record<string, unknown>; capabilities?: string[] // from entry.capabilities (vlm, mtp, ...)
    sizeBytes?: number; lastUsedAt?: number; path: string
  }>
  active: Array<{ id: string; slug: string; port: number; pid: number; status: string }>
}
```

## Invariant compliance

| # | Invariant | How this plan respects it |
|---|---|---|
| 1 | Stable ports | MCP never allocates ports; ports come from the registry via existing helpers |
| 2 | Atomic registry writes | All writes go through `src/registry/index.ts` helpers |
| 3 | Preserve non-athanor pi entries | `sync_pi` → `syncPiNow()`, unmodified |
| 4 | Pi sync shape follows `router.enabled` | `syncPiNow()`, unmodified |
| 5 | Runtime model id matches launch arg | `startModel()`, unmodified |
| 6 | Pi context = effective served context | Pi sync handles advertised context; `model_get` returns `effectiveConfig` from `mergedConfigFor(entry)` alongside the raw entry so agents see effective served context directly |
| 7 | Capability vs. flavor are separate axes | `flavor_set` is the only flavor mutation path; scan tool never touches it |
| 8 | Supervisor default `single-active` | Enforced inside `startModel`; stated in the tool description |
| 9 | Scans non-destructive | `scan` → `scanModelsAndReport()`, unmodified |
| 10 | All mutations through helpers | Every mutating tool delegates to `src/app/models.ts` / `src/presets/edit.ts` helpers |

## Security

- stdio only: the server inherits the client's trust boundary. There is no listener, so the
  control API's loopback/origin checks are irrelevant here.
- No tool accepts a filesystem path. The only tool that touches disk destructively (`rm`) is out of
  scope, which keeps the surface path-free in v1.
- Document in `docs/architecture.md`: exposing athanor's MCP to a remote/untrusted agent is
  equivalent to giving it shell access to the model registry and runtimes. Same posture as the CLI.

## Testing

All tests use `ATHANOR_HOME` / `PI_HOME` redirection per `test/setup.ts`; no user config touched.
Athanor's suite runs at high coverage; new code must match that bar — `src/mcp/*` should be at or
above the repo baseline under `npm run test:coverage` (vitest.config.ts reports but sets no
thresholds; consider a coverage floor for `src/mcp` if the baseline demands it).

1. **Registration & schemas**
   - All 17 tools register with the expected names; `tools/list` returns exactly 17.
   - Zod schemas reject bad args: missing `id_or_slug`, invalid `flavor`, invalid `runtime`,
     non-boolean `publish`, negative `lines`.
   - Every tool description is non-empty and states side effects — especially the single-active
     note on `model_start` and the drain default on `model_stop`.

2. **Handler delegation (injectable fake deps)**
   - `model_start` / `model_restart`: `confirm: false` by default, `confirm: true` when
     `force: true`.
   - `model_stop`: `drain` defaults to `true`, passed through when set explicitly.
   - `model_set_publish`: `publish: true|false` → `setPublished(id, publish)`.
   - `formula_set`: values stringified before `setFormulaFields`; `formula_unset`,
     `formula_clear`, `formula_apply` delegate as tabled.
   - `flavor_set`: `"lm"`/`"vlm"` → `setFlavor`; `sync_pi` → `syncPiNow`; `scan` →
     `scanModelsAndReport`.
   - Read-only tools (`models_list`, `model_get`, `status`, `config_get`, `formulas_list`,
     `model_logs`) never call a mutation dep.

3. **Real-registry cases (fixture registry under `ATHANOR_HOME`)**
   - Unknown model → MCP tool error (`isError: true`, one-line message) for every `id_or_slug`
     tool.
   - `model_set_publish` round-trip: expose → `publish: true`; hide → `false`.
   - Formula set/unset/clear round-trips against a fixture entry.
   - `flavor_set` succeeds on an MLX fixture; on a llama.cpp fixture the relocated guard throws.
   - Preflight two-step: with a preflight-warned entry, `force: false` returns
     `{ warned: true, preflight }` and starts nothing; `force: true` proceeds.
   - **Invariant #9 regression:** set `formula` + `publish` + `piAlias` + `port` on a fixture,
     run `scan` (fixture scan roots), assert all four survive.
   - **Invariant #3 regression:** `PI_HOME` fixture containing non-athanor providers; run
     `sync_pi`; assert foreign entries round-trip untouched and only `athanor-*` providers are
     rewritten.

4. **New helper tests**
   - `setFlavor` guard: throws on non-MLX entries, leaves MLX entries untouched (CLI behavior in
     `flavor.test.ts` is unchanged by construction).
   - Log-tail helper: byte-budget + line slice; missing/empty log file returns empty; `lines`
     default (200) and bounds.
   - `status`: instances + persisted router + policy; router probe is best-effort — unreachable
     or unhealthy router reports down within the 1s timeout, never hangs.

5. **Stdio smoke (integration)**
   - Spawn the server (`tsx src/index.tsx mcp` in dev, `dist` in CI if fast enough) with a fixture
     home; `initialize` → `tools/list` (assert 17) → `tools/call models_list` over the pipe;
     assert valid JSON-RPC framing and **zero stdout pollution**.
   - Graceful shutdown when stdin closes.

6. **Gate**
   - `npx tsc --noEmit` clean; `npm test` (lint + vitest) green.
   - `npm run test:coverage`: `src/mcp/*` at or above the repo baseline.

7. **Manual** — wire into a real client (pi `mcp` config or Claude Desktop) and exercise
   list/start/stop/formula against a real model.

## Docs (same change, per contributing rules)

- `README.md`: command-table row + short "MCP" section with a generic client config snippet:
  ```json
  { "mcpServers": { "athanor": { "command": "athanor", "args": ["mcp"] } } }
  ```
- `docs/architecture.md`: add the MCP surface to the surfaces description + the security note.
- No new top-level `*.md` (convention); fold client wiring into `docs/setup.md` if it grows.
- Version: minor bump (3.9.0). On completion: move plan to `done/`, update `context/ARCH_REVIEW.md`.

## Task checklist

- [ ] Add `@modelcontextprotocol/sdk` (+ `zod`) dependency; confirm MIT license + pin version
- [ ] Move `entry.runtime === "mlx"` guard into `setFlavor()` in `src/app/models.ts` (throw; keep `ModelEntry` return shape); export `routerHealthy()` from `src/router/lifecycle.ts`
- [ ] Extract `cmdLogs` tail logic into a shared app-layer helper used by both the CLI and `model_logs`
- [ ] `src/mcp/server.ts` — factory, `await supervisor.ready()`, stdio transport, shutdown on stdin close/SIGTERM
- [ ] `src/mcp/tools.ts` — `registerTools(server, deps?)`, 17 tools per inventory above
- [ ] Wire `mcp` into `src/cli/index.ts` dispatcher + help table
- [ ] Stdio hygiene audit: no stdout writes reachable from the mcp path
- [ ] Schema tests: 17 tools registered, bad args rejected, side-effect descriptions
- [ ] Delegation tests (fake deps): every tool, confirm/force + drain defaults
- [ ] Real-registry tests: unknown-model errors, publish/formula round-trips, preflight two-step
- [ ] Invariant regression tests: scan non-destructive (#9), pi foreign-entry preservation (#3)
- [ ] Helper tests: setFlavor guard, log-tail helper, status router probe
- [ ] Stdio smoke test: spawn + initialize/tools-list/tools-call, clean stdout, stdin-close shutdown
- [ ] `npx tsc --noEmit` + `npm test` green
- [ ] README + `docs/architecture.md` updates (+ `docs/setup.md` if needed)
- [ ] Manual verification with a real MCP client
- [ ] Version bump; move plan to `done/`; update `ARCH_REVIEW.md`

## Changed files (expected)

- `src/mcp/server.ts`, `src/mcp/tools.ts` (new)
- `src/mcp/server.test.ts`, `src/mcp/tools.test.ts`, stdio smoke test (new)
- `src/app/models.ts` (`setFlavor` MLX runtime guard; shared log-tail helper)
- `src/cli/model-commands.ts` (`cmdLogs` adopts the shared helper; `cmdFlavor` keeps its pre-check for styled UX)
- `src/router/lifecycle.ts` (export `routerHealthy`)
- `src/cli/index.ts` (dispatch + help)
- `package.json` / `package-lock.json` (SDK + zod deps)
- `README.md`, `docs/architecture.md`, possibly `docs/setup.md`

## Open questions (all resolved)

1. **SDK vs. hand-rolled JSON-RPC** — **Decided:** use `@modelcontextprotocol/sdk` (+ `zod`).
2. **`model_rm` in v1?** — **Decided:** no; destructive disk deletion stays out of v1.
3. **`status` router probe** — **Decided:** export and reuse `routerHealthy()` from
   `src/router/lifecycle.ts` (checks `/health` + `x-athanor-router: 1`).
4. **`model_stop` drain default** — **Decided:** `drain: true` in MCP (safer for agents),
   documented in the tool description.
5. **`formula_set` field types** — **Decided:** accept `Record<string, string | number | boolean>`
   and stringify values before passing to `setFormulaFields`.
6. **Preflight gate threshold** — **Decided:** block on both `shouldWarn` and `shouldStrongWarn`.
   That is exactly what `startModel`'s own gate does (`src/app/models.ts:72`); blocking only on
   strong would make MCP second-guess the app layer, and the `warned → force` two-step is the
   escalation path.
