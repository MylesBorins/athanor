# AGENTS.md

Orientation and non-negotiable invariants for contributors and AI agents working on athanor. Read this before making changes.

## What athanor is

Athanor — personal LLM alchemy on Apple Silicon. It scans the Hugging Face cache and local GGUF roots, registers MLX and `llama.cpp` (GGUF) models in `~/.athanor/models.json`, assigns each one a **stable port**, supervises detached child processes, and exposes models to [pi-agent](https://github.com/badlogic/pi-mono). By default pi sees ingress-backed `athanor-mlx` / `athanor-llama` aggregators; direct per-model providers are available when `router.enabled` is false. Surfaces are an Ink TUI (`athanor`) and a hand-rolled CLI (`athanor <cmd>`).

Not a library. Not a daemon. No network listeners except the runtime children themselves, the companion ingress proxy while models are active, and an optional local control API (off by default).

## Reference Guides

Load these on demand instead of scanning the whole repo:

| Guide | When to read |
|---|---|
| [`context/ARCH_MAP.md`](context/ARCH_MAP.md) | **Start here for coding tasks.** Module map, key files, dependency graph, data flows, risk areas. |
| [`agents.d/contributing.md`](agents.d/contributing.md) | Adding adapters, CLI commands, TUI keys, registry fields, tunable flags; state paths; coding & context conventions. |
| [`agents.d/onboarding.md`](agents.d/onboarding.md) | When a user asks to "set up athanor" — install modes, external binaries, Apple Silicon host profiling, HF search, running models. |
| [`context/ARCH_REVIEW.md`](context/ARCH_REVIEW.md) | Completed refactor history and remaining architectural backlog. |
| [`context/plans/README.md`](context/plans/README.md) | Active and archived (`context/plans/done/`) task plans. |
| [`docs/README.md`](docs/README.md) | User-facing guides (`setup.md`, `formulas.md`, `architecture.md`, `tui.md`, `troubleshooting.md`). |

## Invariants

Mandatory. Do not change without an explicit user decision.

1. **Stable port per model.** Ports are allocated on first discovery from `config.portRange` and persisted on the registry entry. A model's port does not change after allocation; pi-agent provider URLs must remain stable across restarts.
2. **Atomic registry writes.** `~/.athanor/models.json` is always written via temp-file + rename in `src/registry/index.ts`. Never partial-write it, never keep it open across awaits.
3. **Preserve non-athanor pi entries.** `src/sync/pi.ts` rewrites only providers whose name starts with `athanor-`. Everything else in `~/.pi/agent/models.json` must round-trip untouched. Same for `~/.pi/agent/settings.json` — only `defaultProvider` / `defaultModel` are touched, and only when a model is started as the active default.
4. **Pi sync shape follows `config.router.enabled`.** Default (`router.enabled: true`): up to two aggregator providers — `athanor-mlx` and `athanor-llama` — pointing at the ingress `baseUrl`, each carrying runtime-specific compat flags (MLX sets `supportsDeveloperRole: false`; llama-server doesn't). Providers with zero exposed members are suppressed. When `router.enabled` is false: each exposed model becomes `athanor-<runtime>-<slug>` with its own `baseUrl`. Never emit both shapes. CLI verbs are `expose` / `hide`; storage field is `publish: boolean`.
5. **Runtime model id matches launch argument literally.** `mlx_lm.server` compares the request `model` field to `--model` and falls back to a Hugging Face lookup on mismatch. The pi model `id` must equal the adapter's `--model` (MLX) or `--alias` (llama-server). Hub GGUF defaults to registry `id` (`author/repo:file.gguf`) unless a custom `piAlias` differs from `slug`. See `src/adapters/model-id.ts`, `src/sync/pi.ts`, and `src/adapters/*.ts`.
6. **Pi context metadata reflects effective served context.** `src/sync/pi.ts` must advertise effective runtime context from `mergedConfigFor(entry)`, not only explicit formula fields and not the model's theoretical maximum.
7. **MLX capability detection and flavor routing are separate axes.** `mlxCapabilities: ("vlm")[]` is a detected *fact* refreshed by `detectMlxCapabilities()` in `src/discovery/scanner.ts` (the sole VLM detection function). `mlxFlavor: "lm" | "vlm"` is user *intent* (`"vlm"` → `mlx_vlm.server`, `"lm"`/absent → `mlx_lm.server`), set only via `athanor flavor` (`cmdFlavor`). Discovery and ingest must never touch `mlxFlavor`.
8. **Supervisor default policy is `single-active`.** Starting model B stops model A unless the user opts into `multi-active-lru` or `manual` in `config.json`. Policies live in `src/supervisor/policies.ts`.
9. **Formulas are additive, scans are non-destructive.** `athanor scan` refreshes `path`, `sizeBytes`, and `mlxCapabilities`. `formula`, `publish`, `piAlias`, `tags`, `port`, `slug`, and `mlxFlavor` must survive re-scans. Built-in formulas are explicit; `balanced` is not shorthand for clearing a formula (`formula clear` removes it).
10. **All mutations go through helpers.** Use `setFormulaFields` / `unsetFormulaFields` (`src/presets/edit.ts`), `formulaToRuntime` (`src/presets/recipes.ts`), and `updateModel` / `setModelFormula` (`src/registry/index.ts`) / `src/app/models.ts`. Do not hand-edit registry objects in commands or UI components.

## Development & Verification

Requires Node.js ≥ 22 on Apple Silicon (macOS 13.5+).

```bash
npm install
npx tsc --noEmit      # typecheck — must be clean
npm test              # lint + vitest run, one shot
npm run test:watch    # vitest in watch mode
npm run build         # tsc -> dist/
```

Tests redirect `ATHANOR_HOME` and `PI_HOME` to a per-run temp directory via `test/setup.ts` and never touch user config. New tests must rely on these env vars, not hardcoded paths.

Before sending a change:

1. `npx tsc --noEmit` clean and `npm test` green.
2. If you added or changed a CLI command, TUI key, or config option, update `README.md` and the relevant `docs/*.md` guide in the same change.
3. If you touched an invariant above, flag it explicitly in the PR description.
4. If completing a planned task, move the plan to `context/plans/done/` and update `context/ARCH_REVIEW.md`.

## License

Apache License 2.0 (Copyright 2026 Myles Borins; see `LICENSE`). Contributions follow Apache 2.0 Section 5 (inbound = outbound). Do not add code under an incompatible license (e.g. GPL, AGPL, SSPL, or proprietary code) without flagging it explicitly.
