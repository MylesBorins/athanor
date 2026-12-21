#!/usr/bin/env python3
# athanor pull sidecar.
#
# Drives huggingface_hub.snapshot_download (or hf_hub_download for the
# single-file GGUF case) and emits structured NDJSON progress events
# on stdout instead of tqdm bars. The parent Node process parses the
# NDJSON and renders its own UI (Ink TUI or CLI carriage-return bar).
#
# Stdout is reserved for NDJSON. Any free-form output from
# huggingface_hub goes to stderr and the parent surfaces it as log
# lines. Exit 0 on success, 1 on download error, 2 on import error.
import glob
import json
import math
import os
import sys
import threading
import time

_EMIT_LOCK = threading.Lock()
_PROGRESS_INTERVAL_S = 0.1


def _sanitize_json(value):
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: _sanitize_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_sanitize_json(v) for v in value]
    return value


def emit(**kw):
    line = json.dumps(_sanitize_json(kw), allow_nan=False) + "\n"
    with _EMIT_LOCK:
        sys.stdout.write(line)
        sys.stdout.flush()


def _install_tqdm_class():
    from tqdm import tqdm as std_tqdm

    class NDJSONTqdm(std_tqdm):
        # huggingface_hub constructs one tqdm per file with unit="B",
        # plus (sometimes) an outer tqdm over files with unit="files".
        # We emit both; the parent filters on `unit` to decide what to
        # render.
        def __init__(self, *a, **kw):
            self._last_progress_emit = 0.0
            super().__init__(*a, **kw)
            if not self.disable:
                emit(
                    type="begin",
                    file=self.desc or "",
                    total=self.total,
                    unit=self.unit,
                )

        def update(self, n=1):
            res = super().update(n)
            if not self.disable:
                self._emit_progress()
            return res

        def refresh(self, *a, **kw):
            res = super().refresh(*a, **kw)
            if not self.disable:
                self._emit_progress()
            return res

        def _emit_progress(self, force=False):
            now = time.monotonic()
            completed = self.total is not None and self.n >= self.total
            if not force and not completed and (now - self._last_progress_emit) < _PROGRESS_INTERVAL_S:
                return
            self._last_progress_emit = now
            fd = self.format_dict
            emit(
                type="progress",
                file=self.desc or "",
                done=self.n,
                total=self.total,
                rate=fd.get("rate"),
                elapsed=fd.get("elapsed"),
                unit=self.unit,
            )

        def close(self):
            if not self.disable:
                emit(
                    type="end",
                    file=self.desc or "",
                    total=self.total,
                    done=self.n,
                    unit=self.unit,
                )
            super().close()

        # Suppress the actual bar render. We own the UI.
        def display(self, *a, **kw):
            return

    return NDJSONTqdm


def main():
    if len(sys.argv) < 2:
        emit(type="error", message="missing payload argument")
        sys.exit(2)
    try:
        args = json.loads(sys.argv[1])
    except json.JSONDecodeError as e:
        emit(type="error", message=f"invalid payload json: {e}")
        sys.exit(2)

    try:
        from huggingface_hub import snapshot_download
    except ImportError as e:
        emit(
            type="error",
            message=(
                f"huggingface_hub not importable from {sys.executable}: {e}. "
                "Install with: uv tool install huggingface_hub"
            ),
        )
        sys.exit(2)

    NDJSONTqdm = _install_tqdm_class()

    repo = args.get("repo")
    revision = args.get("revision")
    local_dir = args.get("local_dir")
    one_file = args.get("file")
    allow_patterns = args.get("allow_patterns")

    # Single-file pull (GGUF): use snapshot_download with a restrictive
    # allow_patterns so it only fetches the one file we asked for,
    # writing into local_dir directly. This avoids needing a separate
    # code path for hf_hub_download and keeps the tqdm_class wiring
    # uniform.
    if one_file and not allow_patterns:
        allow_patterns = [glob.escape(one_file)]
    elif allow_patterns:
        allow_patterns = [glob.escape(p) for p in allow_patterns]

    try:
        emit(type="resolving", repo=repo, revision=revision)
        kwargs = {
            "repo_id": repo,
            "tqdm_class": NDJSONTqdm,
        }
        if revision:
            kwargs["revision"] = revision
        if local_dir:
            kwargs["local_dir"] = local_dir
        if allow_patterns:
            kwargs["allow_patterns"] = allow_patterns
        token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN")
        if token:
            kwargs["token"] = token
        path = snapshot_download(**kwargs)
        emit(type="done", path=path)
    except KeyboardInterrupt:
        emit(type="error", message="interrupted")
        sys.exit(130)
    except Exception as e:
        emit(type="error", message=f"{type(e).__name__}: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
