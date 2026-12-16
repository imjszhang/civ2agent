"""Game setup presets and native saves. One JSON object on stdin and stdout."""
import argparse
import base64
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

from civ2lib.config import data_home, games_dir
from civ2lib.desktop import writer_guard
from civ2lib.saves import validate_native, mge_layout
from civ2lib.setup_flow import check_spec
from civ2lib.store import create, load, now, SessionError

LIMIT = 500_000
OPS = ["list", "read", "put", "history", "saves", "import_save", "export_save"]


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


def assets(op, a):
    check(a["kind"] == "presets", "只接受游戏预设")
    ext = ".json"
    root = data_home() / "library" / "presets"
    items = {p.stem: p for p in root.glob("*.json")}
    if op == "list":
        return {"items": [{"name": k, "title": k} for k, v in items.items()
                          if v.is_file() and not v.is_symlink()]}
    name = a["name"]
    if op == "read" and not a.get("version"):
        file = items[name]
        check(not file.is_symlink(), "不能读取链接")
        return {"text": text(file.read_text(encoding="utf-8-sig"))}
    key(name)
    history = root / ".history" / name
    if op == "history":
        return {"versions": sorted(p.stem for p in history.glob("*" + ext))}
    if op == "read":
        return {"text": (history / (key(a["version"]) + ext)).read_text(encoding="utf-8")}
    value = text(a["text"])
    check_spec(json.loads(value))
    target = root / (name + ext)
    if name in items and items[name].is_file():
        target = items[name]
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


def saves(op, a):
    sid = a["id"]
    if op == "import_save":
        key(sid)
        raw = base64.b64decode(a["data"], validate=True)
        check(0 < len(raw) <= 16 * 1024**2, "存档为空或超过 16 MiB")
        path = games_dir() / sid
        path.mkdir(parents=True, exist_ok=False)
        try:
            check(a.get("record_mode") == "generic", "原生存档仅支持 generic 模式")
            (path / "saves").mkdir()
            (path / "saves/import.SAV").write_bytes(raw)
            original = path / "saves/import.SAV"
            receipt = validate_native(original)
            create(path, dict(id=sid, title=sid, created=now(), updated=now(), status="paused",
                              identity=None, saves=["import.SAV"], latest_save="import.SAV",
                              save_receipts={"import.SAV": receipt}, save_layout=mge_layout(original),
                              redirected=True, segments=0, turn=None, year=None, lifecycle=1,
                              imported=True, record_mode="generic", turn_records=2))
        except Exception:
            shutil.rmtree(path)
            raise
        return {"id": sid}
    files = {p.name: p for p in (match(sid) / "saves").glob("*.SAV") if p.is_file() and not p.is_symlink()}
    if op == "saves":
        return {"saves": sorted(files)}
    return {"data": base64.b64encode(files[a["name"]].read_bytes()).decode()}


def execute(op, a):
    check(op in OPS, "无效操作")
    with writer_guard(op in ("import_save", "put")):
        if op in ("list", "read", "put", "history"):
            return assets(op, a)
        return saves(op, a)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=OPS)
    op = parser.parse_args().operation
    try:
        result = dict(ok=True, **execute(op, json.loads(sys.stdin.buffer.read())))
    except SessionError as exc:
        result = exc.response
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        result = {"ok": False, "error": "usage", "reason": str(exc)}
    print(json.dumps(result))
    sys.exit(0 if result["ok"] else 2)
