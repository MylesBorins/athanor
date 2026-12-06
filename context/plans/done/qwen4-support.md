# Plan: qwen4-support

## Status
Completed

## Context
Qwen 4 (`Qwen4-35B-A3B`) introduces a hybrid MoE architecture with a 20B Engram (per-layer n-gram embedding / PLE) table, built-in 2B MTP head, adjustable reasoning effort, native vision, split 2-shard GGUF distributions (`00001-of-00002` + `00002-of-00002` + `mmproj-BF16.gguf`), and standalone `chat_template.jinja` files in MLX snapshots.

## Completed Changes
- **Split GGUFs & sidecars (`src/search/hf.ts`, `src/pull/hf.ts`, `src/pull/download.ts`, `src/pull/hf_pull.py`, `src/discovery/scanner.ts`, `src/registry/materialize.ts`, `src/cli/index.ts`, `src/cli/pull-commands.ts`):**
  - Grouped complete split GGUF shard sets under shard `00001-of-NNNNN.gguf` with summed sizes in search, pull, and scan.
  - Filtered non-primary shards and `mmproj*.gguf` files from registering as standalone models; attached detected sibling `mmprojPath` to `ModelEntry` and added opt-in `--mmproj` flag to `athanor pull`.
  - Added Unsloth dynamic & I-quant recognition (`UD-*`, `IQ*`, `Q4_K_XL`) and Engram (`per_layer_token_embd` / `qwen4_moe`) capability detection across shards.
- **`llama.cpp` Engram / PLE offloading & vision (`src/types/index.ts`, `src/config/index.ts`, `src/adapters/llama.ts`, `src/presets/edit.ts`, `src/presets/recipes.ts`, `src/presets/compound.ts`, `src/sync/pi.ts`):**
  - Added `engramOffload`, `loadMode`, `lazyMode`, `overrideTensor`, `pleFile`, and `mmproj` flags + config sanitization + tunable keys + built-in `ssd-offload` formula.
  - Auto-enabled lazy mmap SSD offloading (`--load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU`) when `engram` capability is detected and `engramOffload` is `auto` or `enabled`.
  - Added `high` to `reasoningEffort` compound knob and advertised `input: ["text", "image"]` in pi sync for `llama.cpp` models with an active `mmproj`.
- **MLX reasoning effort & metadata (`src/adapters/mlx.ts`, `src/discovery/scanner.ts`, `src/registry/materialize.ts`):**
  - Wired `MlxAdapter` `reasoningEffort` to `--chat-template-args` JSON (`reasoning_effort` or `enable_thinking: false` for `"off"`).
  - Extended `detectReasoningEffort()` to read standalone `chat_template.jinja` and added Qwen 4 fallback enum (`xhigh`, `high`, `low`, `off`).
  - Extended `detectMlxMetadata()` to fall back to nested `text_config` and inline `quantization_config` / `quantization`, and aligned `pullToMaterializeInput()` MLX/GGUF metadata propagation with scanner parity.
- **Fit calibration & search size accuracy (`src/search/hf.ts`, `src/registry/recommend.ts`):**
  - Handled HF's unpacked `U32` safetensors parameter counts for quantized MLX repos (and `usedStorage` on exact-repo lookups) so search sizes aren't inflated.
  - Discounted SSD-offloaded Engram weight share in `estimateFootprintGiB()` when lazy mmap offload is active.
- **Doctor & docs (`src/cli/doctor.ts`, `README.md`, `docs/formulas.md`):**
  - Surfaced `llama-server` build number (`bNNNNN`) alongside Homebrew semver in `athanor doctor`.
  - Updated CLI and formula documentation.
