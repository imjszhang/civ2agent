"""Verified, per-instance backups. An interrupted restore can continue from the same source."""
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

from civ2lib.setup_flow import game_root
from civ2lib.config import GamePathError, private_path, slot
from civ2lib.store import SessionError, check_match_dir, now, sha256, write_json

DAT_FILES = ("CIV2.DAT", "HALLFAME.DAT")


def root_saves(root):
    return sorted(p for p in root.glob("*.SAV") if p.is_file())


def check(ok, reason):
    if not ok:
        raise SessionError("game_fault", reason)


def fingerprint(path):
    check(not path.is_symlink() and path.is_file(), "备份源不是普通文件")
    return {"sha256": sha256(path), "bytes": path.stat().st_size}


def backup(path, session):
    """Keep earlier generations intact, even if a new copy is interrupted."""
    check_match_dir(path)
    root = game_root().resolve()
    folder = path / "backup"
    folder.mkdir(exist_ok=True)
    check(folder.resolve() == path.resolve() / "backup", "备份路径不符")
    run = session["instance_id"]
    check(re.fullmatch("[0-9a-f]{32}", run), "缺少有效的实例标识")
    source = folder / run
    source.mkdir()
    files = {}
    for src in [root / name for name in DAT_FILES] + root_saves(root):
        if slot():
            private_path(src, optional=True)
        if src.is_file():
            entry = fingerprint(src)
            shutil.copy2(src, source / src.name)
            check(fingerprint(source / src.name) == entry == fingerprint(src), "备份与原件不一致")
            files[src.name] = entry
    record = {"time": now(), "root": str(root), "files": files, "id": path.name, "instance_id": run}
    manifest = folder / "manifest.json"
    write_json(manifest, record)
    session["backup_sha256"] = sha256(manifest)
    verify_backup(path, session)
    return sorted(files)


def verify_backup(path, session):
    """Validate every source and destination before changing even the first file."""
    check_match_dir(path)
    root = game_root().resolve()
    folder = path / "backup"
    manifest = folder / "manifest.json"
    try:
        check(not manifest.is_symlink() and folder.resolve() == path.resolve() / "backup"
              and sha256(manifest) == session.get("backup_sha256"), "备份清单校验失败")
        record = json.loads(manifest.read_bytes())
        run = session.get("instance_id") or ""
        check(isinstance(record, dict) and record.get("id") == session.get("id") == path.name
              and record.get("root") == str(root) and record.get("instance_id") == run
              and re.fullmatch("[0-9a-f]{32}", run), "游戏目录或备份归属不符")
        source = folder / run
        if slot():
            private_path(source, directory=True)
            private_path(manifest)
            for item in [root / name for name in DAT_FILES] + root_saves(root):
                private_path(item, optional=True)
        files = record.get("files")
        check(source.resolve() == folder.resolve() / run and isinstance(files, dict)
              and set(files) == {p.name for p in source.iterdir()}, "备份清单不完整")
        for name, entry in files.items():
            check(name in DAT_FILES or Path(name).suffix.upper() == ".SAV", "备份文件名不符")
            check(not (root / name).is_symlink() and fingerprint(source / name) == entry, "备份文件校验失败")
        return root, source, files
    except (OSError, ValueError, TypeError, GamePathError) as exc:
        raise SessionError("game_fault", "无法验证备份，未恢复或解锁") from exc


def copy_verified(src, dest, expected, guard):
    """Never truncate the destination on a failed copy, including a full disk."""
    fd, name = tempfile.mkstemp(dir=dest.parent, prefix=".restore-")
    os.close(fd)
    tmp = Path(name)
    try:
        shutil.copy2(src, tmp)
        check(fingerprint(tmp) == expected, "复制文件校验失败")
        guard()
        os.replace(tmp, dest)
        check(fingerprint(dest) == expected, "写回文件校验失败")
    finally:
        tmp.unlink(missing_ok=True)


def keep_save(live, target, guard):
    info = fingerprint(live)
    if target.exists() and fingerprint(target) != info:
        target = target.with_name("root-" + info["sha256"] + ".SAV")
    if not target.exists():
        copy_verified(live, target, info, guard)
    check(fingerprint(target) == info == fingerprint(live), "保留自动存档失败")


def reconcile(path, session, restore_dat, guard=lambda: None):
    root, source, files = verify_backup(path, session)
    restored, moved, left = [], [], []
    for name, info in files.items():
        live = root / name
        if (name in DAT_FILES and not restore_dat) or (live.is_file() and fingerprint(live) == info):
            continue
        if live.is_file() and name not in DAT_FILES:
            keep_save(live, path / "saves" / f"root-{name}", guard)
        copy_verified(source / name, live, info, guard)
        restored.append(name)
    prefix = session.get("prefix")
    for live in root_saves(root):
        if live.name in files:
            continue
        if prefix and live.name.startswith(prefix + "_"):
            keep_save(live, path / "saves" / live.name, guard)
            guard()
            live.unlink()
            moved.append(live.name)
        else:
            left.append(live.name)
    checked = [name for name in files if restore_dat or name not in DAT_FILES]
    check(all(fingerprint(root / name) == files[name] for name in checked), "恢复后校验失败")
    return {"restored": restored, "moved": moved, "left": left, "verified": restore_dat,
            "checked": len(checked), "total": len(files)}
