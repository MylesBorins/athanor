# Contributing & Extension Guide

Reference for extending athanor, locating on-disk state, and following repo conventions. Consult `context/ARCH_MAP.md` first for module boundaries and data flows.

## How to add things

- **New adapter (runtime):** Add a file in `src/adapters/`, export `buildCommand(entry, config): { cmd, args }` and a health probe. Register it in `src/adapters/index.ts`. Add a fixture to `src/adapters/__fixtures.ts` and a test alongside.
- **New CLI command:** Implement it in the relevant CLI module (`src/cli/model-commands.ts`, `preset-commands.ts`, `system-commands.ts`, or a new focused module) and wire it in `src/cli/index.ts`'s dispatcher. Keep output going through `src/cli/format.ts` / `style.ts` so colors respect `NO_COLOR`.
- **New TUI key:** Bind it in `src/ui/useAppInput.ts` (or the relevant modal's `useInput` handler), surface it in `src/ui/App.tsx`'s footer string, and update both `README.md` and `docs/tui.md`.
- **New registry field:** Add it to `ModelEntry` in `src/types/index.ts`, teach `src/registry/materialize.ts` / `ingestDiscovered` how to populate or refresh it, add a migration-safe default (optional field, never required of older entries), and surface it in `athanor show` if user-relevant.
- **New tunable runtime flag:** Add to `KEYS` in `src/presets/edit.ts` (exposed via `listKeys`) with both kebab-case CLI aliases and camelCase `jsonName`, sanitize it in `src/config/index.ts`, then reference it in the relevant adapter's `buildCommand`.

## Where state lives

| Path | Purpose |
|---|---|
| `~/.athanor/config.json` | user config: scan roots, port range, supervisor policy, router, control API |
| `~/.athanor/models.json` | registry — storage for slugs, ports, formulas, publish state |
| `~/.athanor/formulas.json` | optional user formulas; overrides built-ins of the same name (auto-migrated from legacy `recipes.json`) |
| `~/.athanor/telemetry.json` | persistent generation telemetry history (tok/s, prompt eval, latency) |
| `~/.athanor/logs/<slug>-<pid>.log` | per-run supervisor log |
| `~/.athanor/logs/router.log` | ingress request log when `router.verbose` or `--verbose` is set |
| `~/.athanor/state.json` | running PIDs / ports for reattach (see `src/supervisor/state.ts`) |
| `~/.pi/agent/models.json` | pi-agent providers; `athanor-*` namespace only |
| `~/.pi/agent/settings.json` | pi-agent settings; only `defaultProvider` / `defaultModel` touched |
| `~/.cache/huggingface/hub` | HF snapshots scanned by `src/discovery/scanner.ts` |

## Conventions

- TypeScript strict; no `any` unless unavoidable. Prefer `unknown` at boundaries and narrow.
- Functions named after what they do, not how. Side-effecting helpers end in verbs (`ingestDiscovered`, `updateModel`, `syncPi`).
- Keep comments concise. Do not annotate obvious code or explain the rationale for a change inside a comment — that belongs in the PR.
- No new files unless necessary. Prefer editing an existing module. Do not create new top-level docs (`*.md`) without being asked.
- Format command output clearly. Tables go through `src/cli/format.ts`. Errors exit non-zero with a one-line message plus, when useful, a hint on the next line.

## Context discipline

- Consult `context/ARCH_MAP.md` first for normal coding tasks.
- Avoid re-reading the entire repository unless the task is cross-cutting, the map is stale, or the user asks for a fresh architectural review.
- Prefer incremental context: changed files, directly related modules, and affected invariants.
- After meaningful architectural refactors, update the relevant file(s) under `context/`.
- When completing a task tracked in `context/plans/`, move the plan into `context/plans/done/`, update its status to `Completed`, and update the remaining backlog in `context/ARCH_REVIEW.md`.
