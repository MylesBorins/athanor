# Onboarding a User

Runbook for when a user opens this repo with an agent and asks to "set up athanor". Work in this order. Nothing below requires edits to tracked files — it is all install, profile, pick, pull, and start.

## 1. CLI install modes

`bin/athanor` resolves `../dist/index.js` (the compiled entry), so the binary only works after a build. Pick one:

| Mode | Setup | Invocation |
|---|---|---|
| from source, no build | `npm install` | `npm start -- <cmd>` (the `--` forwards args to tsx) |
| linked global | `npm install && npm run build && npm link` | `athanor <cmd>` from anywhere |
| project-local | `npm install && npm run build` | `./bin/athanor <cmd>` or `npx athanor <cmd>` |

Linked mode does not auto-rebuild. Re-run `npm run build` after pulling changes or switch to `npm start` for the dev loop.

## 2. External binaries

Run `athanor doctor` first — it prints presence, installed versions, and paths for each dependency. When you specifically need to check staleness, run `athanor doctor --check-updates` as well:

- `mlx_lm.server` — required for MLX text models. `uv tool install mlx-lm` (or `pipx install mlx-lm`).
- `mlx_vlm.server` — optional, for vision MLX models. `uv tool install mlx-vlm --with torch --with torchvision`. The torch/torchvision extras are required: `mlx-vlm` itself doesn't depend on them, but the `transformers` VLM processors it imports do, so installing `mlx-vlm` alone passes `athanor doctor` and then fails at request time with `Qwen3VLVideoProcessor requires the PyTorch library but it was not found in your environment`. Equivalent forms: `pipx install mlx-vlm && pipx inject mlx-vlm torch torchvision`, or `pip install -U mlx-vlm torch torchvision` in an active venv.
- `llama-server` — optional, for GGUF models. `brew install llama.cpp` or build from source.
- `hf` — required for `athanor pull`. `uv tool install huggingface_hub --with hf_transfer` (or `pip install -U huggingface_hub[cli]`, `brew install hf`, or the standalone installer at `https://hf.co/cli/install.sh`).

`athanor pull` refuses when `hf` is missing; `athanor start` refuses when the target runtime binary is missing. Neither condition is a reason to edit code — surface the missing tool to the user.

## 3. Profiling the host

Before suggesting a model, confirm Apple Silicon and read the memory ceiling. Gather these signals:

| Signal | Where |
|---|---|
| CPU architecture | `uname -m` — must be `arm64` |
| Chip model | `sysctl -n machdep.cpu.brand_string` |
| Unified memory total | `sysctl -n hw.memsize` (bytes); `os.totalmem()` agrees |
| Memory actually used | `vm_stat` parsed by `parseVmStat` in `src/supervisor/metrics.ts` — `(active + wired + compressor) × pagesize`. Inactive and speculative pages are reclaimable cache, not used. |
| HF cache footprint | `du -sh ~/.cache/huggingface/hub` |
| Registry state | `athanor ls` — when empty it prints curated suggestions sized by segment |

Rule of thumb for 4-bit MLX quants: weights occupy roughly **0.6 GB per billion parameters**, KV cache and context add 1–3 GB, and macOS plus the user's other apps want 6–8 GB. Practical budget: 8 GB Macs → stop at 4B-4bit; 16 GB → 9B-4bit; 32 GB+ → 27B-4bit is comfortable. Never recommend a quant whose on-disk size exceeds `totalMemBytes − currentUsed − 8 GB`.

## 4. Finding models on Hugging Face

Three ordered sources, cheapest first:

1. **Curated suggestions** — `src/pull/suggestions.ts`. Surfaced automatically by `athanor ls` and the TUI empty state. Safe defaults for 8/16/32 GB Macs. Start here unless the user has a specific model in mind.
2. **`athanor search <query>`** — groups results into MLX / GGUF / other. `--mlx` and `--gguf` narrow the filter; `--author mlx-community`, `--sort downloads|likes|trending|modified|size|fit`, and `--limit N` refine further. `athanor trending` is shorthand for `--sort trending`. Rows carry download count, likes, license, and last-modified — weight those over raw likes when judging a repo.
3. **Direct pull** — `athanor pull <repo>` for an MLX repo, `athanor pull <repo> --file F.gguf` for a specific GGUF file (add `--mmproj` to include a sibling multimodal projector).

Quantization reading:

- **MLX:** prefer `mlx-community/*` — they carry the right conversion manifest. Suffix `-4bit` is the default; `-6bit` / `-8bit` cost ~1.5×/2× disk and memory for modest quality gains; `-bf16` is rarely worth it for serving on a Mac.
- **GGUF:** `Q4_K_M` is the balanced default, `Q5_K_M` / `Q6_K` trade size for quality, `Q8_0` is near-lossless but large. Avoid `Q2_*` and `Q3_*` except on tight memory.

After pull, `athanor show <slug>` shows detected capabilities, resolved launch command, and merged formula. For MLX entries where `caps` includes `vlm`, only flip `athanor flavor <slug> vlm` if the user actually needs image input — most VLM repos serve text fine under `mlx_lm.server` without the torch install (see `AGENTS.md` invariant #7).

## 5. Running a model

End-to-end operator flow once a model is in the registry (pulled or scanned):

| Step | Command | Notes |
|---|---|---|
| refresh cache | `athanor scan` | idempotent; picks up anything downloaded outside `athanor pull`, e.g. via `hf download` directly |
| list | `athanor ls` | empty ⇒ curated suggestions; otherwise shows slug, runtime, port, publish state, running state |
| inspect | `athanor show <slug>` | detected capabilities, resolved launch command, merged formula, current status |
| start | `athanor start <slug>` | spawns a detached child on the entry's stable port; default policy (`single-active`) stops any currently-running model first |
| tail logs | `athanor logs <slug> -n 500` | prints the last N lines from `~/.athanor/logs/<slug>-<pid>.log`; for live follow use the TUI |
| verify endpoint | `curl localhost:<port>/v1/models` | OpenAI-compatible; port is printed by `ls` / `show` / `status` |
| runtime status | `athanor status` | pid, cpu, rss, tok/s across all running instances |
| stop | `athanor stop <slug>` | graceful SIGTERM; if the router is on, any in-flight stream drains up to `config.router.drainTimeoutMs` (30s default) first |
| restart | `athanor restart <slug>` | stop + start; useful after `athanor formula set` changes |

Bare `athanor` (no args) opens the Ink TUI with the same surface. When the registry is empty, the TUI's start screen lists the curated suggestions from `src/pull/suggestions.ts`; pressing `Enter` pulls the selected one inline. Once models exist: `p` pulls, `S` searches HF, `s` scans, `Enter` toggles start/stop, `tab` hides the selector to scroll logs with `↑ ↓ / page up/down / mouse wheel`, `q` exits.

To make a running model available to `pi-agent` downstream, `athanor expose <slug>` flips its `publish` field and runs a namespaced merge into `~/.pi/agent/models.json` (see `AGENTS.md` invariants #3 and #4). `athanor hide <slug>` reverses it. `athanor sync` re-emits the namespace without changing publish state — useful after upgrading athanor or toggling `config.router.enabled`.
