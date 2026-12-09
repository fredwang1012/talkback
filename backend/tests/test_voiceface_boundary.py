"""app/voiceface is the voice and face layer (read aloud, lip-sync, faces, voices, realtime, live faces). It is meant to
be reused without Talkback's books, so it may import shared plumbing but no book code, directly or through another
module. These tests keep it that way."""
import ast
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
PACKAGE = BACKEND / "app" / "voiceface"
ALLOWED_OUTSIDE = {"app", "app.config", "app.users", "app.ratelimit", "app.usage"}   # shared plumbing, nothing about books

MOVED = ["boson", "tts_cache", "textnorm", "tts_lang", "delivery", "emotion", "mp3dur", "mp4join", "faces", "voices",
         "live_avatar"]
MOVED_ROUTES = ["voices", "realtime", "live", "clip", "avatar", "faces"]
MOVED_DEPS = ["boson", "token_bucket", "tts_bucket", "clone_bucket", "avatar_bucket", "clip_bucket",
              "live_avatar_bucket", "face_bucket", "boson_http_error", "rate_key", "require_access", "_SAFE_NAME",
              "_lipsync_dir"]

_PROBE = """
import importlib, json, sys
for name in json.loads(sys.argv[1]):
    importlib.import_module(name)
print(json.dumps(sorted(m for m in sys.modules if m == "app" or m.startswith("app."))))
"""


def _package_modules() -> list[str]:
    names = []
    for path in sorted(PACKAGE.rglob("*.py")):
        parts = list(path.relative_to(BACKEND).with_suffix("").parts)
        if parts[-1] == "__init__":
            parts = parts[:-1]
        names.append(".".join(parts))
    return names


def test_voiceface_imports_no_book_code():
    modules = _package_modules()
    assert len([m for m in modules if m.startswith("app.voiceface.")]) >= 15, "the package looks empty"
    # a fresh interpreter: this test process has already imported the whole app
    out = subprocess.run([sys.executable, "-c", _PROBE, json.dumps(modules)], cwd=BACKEND, capture_output=True,
                         text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    loaded = json.loads(out.stdout.strip().splitlines()[-1])
    outside = [m for m in loaded if not (m == "app.voiceface" or m.startswith("app.voiceface.")) and m not in ALLOWED_OUTSIDE]
    assert not outside, f"app.voiceface pulls in code from outside the layer: {outside}"


def _is_module(name: str) -> bool:
    base = BACKEND.joinpath(*name.split("."))
    return base.with_suffix(".py").is_file() or (base / "__init__.py").is_file()


def _imported_app_modules(path: Path) -> set[str]:
    """Every app module a file imports, at any depth: the probe above only sees imports that run at import time, so
    a `from ... import books` inside a function body would slip past it."""
    parts = list(path.relative_to(BACKEND).with_suffix("").parts)
    package = parts[:-1]   # the package a relative import starts from (the same for x.py and __init__.py)
    found = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            found |= {a.name for a in node.names}
        elif isinstance(node, ast.ImportFrom):
            base = package[:len(package) - (node.level - 1)] if node.level else []
            base = ".".join(base + (node.module.split(".") if node.module else []))
            found.add(base)
            found |= {f"{base}.{a.name}" for a in node.names if _is_module(f"{base}.{a.name}")}
    return {m for m in found if m == "app" or m.startswith("app.")}


def test_no_import_in_the_package_reaches_book_code():
    bad = {}
    for path in sorted(PACKAGE.rglob("*.py")):
        outside = sorted(m for m in _imported_app_modules(path)
                         if not (m == "app.voiceface" or m.startswith("app.voiceface.")) and m not in ALLOWED_OUTSIDE)
        if outside:
            bad[str(path.relative_to(BACKEND))] = outside
    assert not bad, f"imports from outside the layer (lazy ones count): {bad}"


def test_old_paths_are_gone():
    """Moved, not aliased: a second import path would be a second copy of each module's state."""
    def exists(name: str) -> bool:
        try:
            return importlib.util.find_spec(name) is not None
        except ModuleNotFoundError:
            return False
    old = [f"app.{m}" for m in MOVED] + [f"app.routes.{m}" for m in MOVED_ROUTES] + ["app.gcp.usage"]
    assert [m for m in old if exists(m)] == []


def test_one_boson_client():
    """The Boson client, the voice rate limits, the rate key and the access gate live only in voiceface.deps: a copy
    or re-export on app.deps would be a second place to patch, and a patch there would not reach the voice routes."""
    from app import deps
    assert [n for n in MOVED_DEPS if hasattr(deps, n)] == []
