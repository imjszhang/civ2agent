"""User library and portable match memory. One JSON object on stdin and stdout."""
import argparse
import base64
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

from civ2lib.config import AGENT_ROOT, data_home, games_dir
from civ2lib.desktop import writer_guard
from civ2lib.registry import load_guides, load_rules
from civ2lib.setup_flow import check_spec
from civ2lib.store import load, now, require_active, save, SessionError

LIMIT = 500_000
KINDS = {"guides": ".md", "rules": ".md", "presets": ".json"}
OPS = ["list", "read", "put", "history", "saves", "import_save", "export_save",
       "get_context", "write_strategy", "write_notes", "migrate"]


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def key(name):
    check(isinstance(name, str) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,62}", name)
          and not re.fullmatch(r"con|nul|prn|aux|com[0-9]|lpt[0-9]", name), "请使用小写英文、数字、短横线或下划线命名")
    return name


def text(value):
    check(isinstance(value, str) and value.strip() and len(value.encode()) <= LIMIT, "需要非空 UTF-8 文本，最多 500 KB")
    return value


def write(file, content):
    file.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as tmp:
        tmp.write(content.encode())
    try:
        os.replace(tmp.name, file)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def catalog(kind, root):
    if kind == "presets":
        return {p.stem: {"title": p.stem, "path": p} for p in root.glob("*.json")}
    return load_guides() if kind == "guides" else load_rules()


def assets(op, a):
    kind = a["kind"]
    ext = KINDS[kind]
    root = data_home() / "library" / kind
    items = catalog(kind, root)
    if op == "list":
        return {"items": [{"name": k, "title": v["title"]} for k, v in items.items()
                          if v["path"].is_file() and not v["path"].is_symlink()]}
    name = a["name"]
    if op == "read" and not a.get("version"):
        file = items[name]["path"]
        check(not file.is_symlink(), "不能读取链接")
        return {"text": text(file.read_text(encoding="utf-8-sig"))}
    key(name)
    history = root / ".history" / name
    if op == "history":
        return {"versions": sorted(p.stem for p in history.glob("*" + ext))}
    if op == "read":
        return {"text": (history / (key(a["version"]) + ext)).read_text(encoding="utf-8")}
    value = text(a["text"])
    if kind == "presets":
        check_spec(json.loads(value))
    target = root / (name + ext)
    if name in items and items[name]["path"].is_file():
        target = items[name]["path"]
        check(target.resolve().parent == root.resolve() and not target.is_symlink(), "内置资料请另存为新名称")
    check(name != "none" and not target.is_symlink(), "保留名称或链接")
    root.mkdir(parents=True, exist_ok=True)
    lock = root / ("." + name + ".lock")
    lock.mkdir()
    try:
        if target.exists():
            old = target.read_text(encoding="utf-8-sig")
            check(old == a.get("previous"), "同名资料已存在或已修改，请重新读取或另存")
            history.mkdir(parents=True, exist_ok=True)
            with (history / (f"{len(list(history.glob('*' + ext))) + 1:06d}" + ext)).open("x", encoding="utf-8") as f:
                f.write(old)
        write(target, value)
    finally:
        lock.rmdir()
    return {"name": name}


def match(sid):
    root = games_dir().resolve()
    check(isinstance(sid, str) and sid and Path(sid).name == sid and ":" not in sid, "无效对局")
    path = (root / sid).resolve()
    check(path.parent == root and path.name == sid and load(path)["id"] == sid, "对局不匹配")
    return path


def memory(op, a):
    path = match(a["id"])
    session = load(path)
    if session.get("turn_records") == 2:
        check(op == "get_context", "v2 对局不接收私人笔记和策略")
        return {k: session.get(k) for k in ("id", "status", "identity", "turn", "year", "spec", "latest_save")}
    agent = path / "agent"
    if op == "get_context":
        result = {k: session.get(k) for k in ("id", "status", "identity", "turn", "year", "request", "spec")}
        for field in ("brief", "guide", "rule", "strategy", "notes"):
            file = (path if field == "brief" else agent) / (field + ".md")
            result[field] = file.read_text(encoding="utf-8") if file.is_file() else ""
        return result
    active, session = require_active(a["id"], a.get("instance_id"))
    check(active == path, "只能记录当前对局")
    if op == "write_strategy" and any(k in a for k in ("steps", "turn", "reason", "skipped", "cancelled")):
        from civ2lib.turn_records import write_plan
        check(session.get("turn_records") == 1, "旧局仅支持文本策略")
        text(a["text"])
        return write_plan(path, session, a)
    write(agent / (op.removeprefix("write_") + ".md"), text(a["text"]))
    return {"id": path.name}


def saves(op, a):
    sid = a["id"]
    if op == "import_save":
        key(sid)
        raw = base64.b64decode(a["data"], validate=True)
        check(0 < len(raw) <= 16 * 1024**2, "存档为空或超过 16 MiB")
        path = games_dir() / sid
        path.mkdir(parents=True, exist_ok=False)
        try:
            (path / "agent").mkdir()
            (path / "saves").mkdir()
            (path / "saves/import.SAV").write_bytes(raw)
            save(path, dict(id=sid, title=sid, created=now(), updated=now(), status="paused",
                            identity=None, saves=["import.SAV"], latest_save="import.SAV",
                            redirected=False, segments=0, turn=None, year=None))
        except Exception:
            shutil.rmtree(path)
            raise
        return {"id": sid}
    files = {p.name: p for p in (match(sid) / "saves").glob("*.SAV") if p.is_file() and not p.is_symlink()}
    if op == "saves":
        return {"saves": sorted(files)}
    return {"data": base64.b64encode(files[a["name"]].read_bytes()).decode()}


def migrate():
    old = AGENT_ROOT / "games"
    check(not (old / ".active").exists() and not (games_dir() / ".active").exists(), "先结束活动局")
    pairs = [(p, games_dir() / p.name) for p in old.glob("*") if (p / "session.json").is_file()]
    for kind in ("guides", "rules"):
        src = AGENT_ROOT / "runner" / kind
        if src.is_dir() and any(src.glob("*.md")):
            pairs.append((src, data_home() / "library" / kind))
    for src, dest in pairs:
        check(not dest.exists() and src.resolve() not in dest.resolve().parents, f"目标已存在或嵌套 {dest}")
        check(not src.is_symlink() and not any(p.is_symlink() for p in src.rglob("*")), "不能迁移链接")
    for src, dest in pairs:
        shutil.copytree(src, dest)
    return {"copied": len(pairs)}


def execute(op, a):
    with writer_guard(op in ("write_notes", "write_strategy", "import_save", "put", "migrate")):
        return _execute(op, a)


def _execute(op, a):
    if op == "migrate":
        return migrate()
    if op in ("list", "read", "put", "history"):
        return assets(op, a)
    if op in ("saves", "import_save", "export_save"):
        return saves(op, a)
    return memory(op, a)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=OPS)
    op = parser.parse_args().operation
    try:
        result = dict(ok=True, **execute(op, {} if op == "migrate" else json.loads(sys.stdin.buffer.read())))
    except SessionError as exc:
        result = exc.response
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        result = {"ok": False, "error": "usage", "reason": str(exc)}
    print(json.dumps(result))
    sys.exit(0 if result["ok"] else 2)
