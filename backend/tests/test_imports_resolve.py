"""Every import in the app package resolves, including the ones inside functions (code review 2026-10-29: a lazy
`from .gcp.llm import ...` moved into app/routes/ pointed at app.routes.gcp, so every real Gemini answer failed while
the tests, which replace the answerer, passed)."""
import ast
import importlib.util
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "app"


def _module_name(path: Path) -> str:
    rel = path.relative_to(APP.parent).with_suffix("")
    parts = list(rel.parts)
    if parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def test_every_relative_import_points_at_a_real_module():
    missing = []
    for path in APP.rglob("*.py"):
        if "__pycache__" in path.parts:
            continue
        mod = _module_name(path)
        package = mod if path.name == "__init__.py" else mod.rsplit(".", 1)[0]
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ImportFrom) and node.level:
                base = "." * node.level + (node.module or "")
                try:
                    target = importlib.util.resolve_name(base, package)
                except ImportError:
                    missing.append(f"{path.relative_to(APP.parent)}:{node.lineno} {base}")
                    continue
                if node.module is None:   # from . import x: x is a submodule or a name in the package
                    continue
                try:
                    found = importlib.util.find_spec(target) is not None
                except ModuleNotFoundError:   # a parent package that does not exist
                    found = False
                if not found:
                    missing.append(f"{path.relative_to(APP.parent)}:{node.lineno} {base} -> {target}")
    assert not missing, "imports that point nowhere:\n" + "\n".join(missing)


def _exists(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ModuleNotFoundError, ValueError):
        return False


def _package_names(package: str) -> set[str]:
    """Names a package's __init__.py defines or imports (so `from package import name` works without a submodule)."""
    spec = importlib.util.find_spec(package)
    if spec is None or not spec.origin or not spec.origin.endswith("__init__.py"):
        return set()
    names: set[str] = set()
    for node in ast.parse(Path(spec.origin).read_text(encoding="utf-8")).body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names.update((a.asname or a.name).split(".")[0] for a in node.names)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            names.update(t.id for t in targets if isinstance(t, ast.Name))
    return names


def test_every_from_package_import_name_exists():
    """`from . import a, b` and `from .. import a`: each name is a submodule or a name of that package."""
    missing = []
    for path in APP.rglob("*.py"):
        if "__pycache__" in path.parts:
            continue
        mod = _module_name(path)
        package = mod if path.name == "__init__.py" else mod.rsplit(".", 1)[0]
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ImportFrom) and node.level and node.module is None:
                target = importlib.util.resolve_name("." * node.level, package)
                known = _package_names(target)
                for a in node.names:
                    if not _exists(f"{target}.{a.name}") and a.name not in known:
                        missing.append(f"{path.relative_to(APP.parent)}:{node.lineno} from {'.' * node.level} import {a.name}")
    assert not missing, "names that are not in the package:\n" + "\n".join(missing)


def test_scripts_import_real_app_modules():
    """scripts/ and preprocess/ have no tests of their own: an `app` import that points nowhere would only fail when
    someone runs the script."""
    repo = APP.parents[1]
    missing = []
    for folder in ("scripts", "preprocess"):
        for path in sorted((repo / folder).rglob("*.py")):
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                where = f"{path.relative_to(repo)}:{getattr(node, 'lineno', 0)}"
                if isinstance(node, ast.Import):
                    missing += [f"{where} import {a.name}" for a in node.names
                                if (a.name == "app" or a.name.startswith("app.")) and not _exists(a.name)]
                elif isinstance(node, ast.ImportFrom) and not node.level and node.module \
                        and (node.module == "app" or node.module.startswith("app.")):
                    if not _exists(node.module):
                        missing.append(f"{where} from {node.module}")
                    elif node.module == "app" or importlib.util.find_spec(node.module).origin.endswith("__init__.py"):
                        known = _package_names(node.module)
                        missing += [f"{where} from {node.module} import {a.name}" for a in node.names
                                    if not _exists(f"{node.module}.{a.name}") and a.name not in known]
    assert not missing, "script imports that point nowhere:\n" + "\n".join(missing)
