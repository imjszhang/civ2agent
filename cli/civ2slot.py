#!/usr/bin/env python3
"""Build a fresh independent Civ2 installation for one background controller."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import stat
import sys

from civ2lib.config import GamePathError, private_path
from civ2lib import slot_profile

# Keep in sync with dll/slot_image.h. The launcher and DLL independently
# normalize the mutex and profile in a private buffer and verify the stock digest.
STOCK = frozenset({
    "1516bd707462413bcacab0b00007474311532676379a16c29effc70e62838ad2",
    "b4d05d8755ab4e8813bbc00157b2b8a4604abe8b44955c3c4f325acffdcd3763",
})
SIZE = 2489344
MUTEX = b"Civilization II Once Only\0"
# MGE's one-time herald prompt blocks startup before the main menu. Set
# just its acknowledgement in each new private INI, using ANSI-safe CRLF.
INITIAL_PROFILE = b"[Civilization Gold]\r\nHerald Warning Shown=1\r\n"
ASSETS = {"kings", "library", "pedia", "sound", "video", "audiocd"}
ROOT_TYPES = {".txt", ".dll", ".gif", ".dat", ".ini", ".obj", ".avi"}


def local_dir(path):
    if not path.is_absolute() or str(path).startswith(("//", "\\\\")) or ".." in path.parts:
        raise ValueError("请指定本地绝对路径")
    if os.name == "nt":
        import ctypes
        if (ctypes.windll.kernel32.GetDriveTypeW(path.anchor) != 3 or
                any(part.endswith((" ", ".")) or ":" in part for part in path.parts[1:])):
            raise ValueError("请使用本地固定磁盘的普通目录")
        for parent in path.parents:
            private_path(parent, directory=True)
    private_path(path, directory=True)
    return path.resolve(strict=True)


def assets(src, top=True):
    for item in src.iterdir():
        name, ext = item.name.lower(), item.suffix.lower()
        if name.startswith(".") or name == "civ.ini" or ext in {".sav", ".hot", ".mp", ".log"}:
            continue
        info = item.lstat()
        if top and name not in ASSETS and name != "civ2uialauncher.exe" and ext not in ROOT_TYPES:
            continue
        if stat.S_ISDIR(info.st_mode):
            if top and name not in ASSETS:
                continue
            private_path(item, directory=True)
            yield item, None
            yield from assets(item, False)
        else:
            private_path(item)
            yield item, info.st_size


def copy_assets(src, dst):
    for item, size in assets(src):
        target = dst / item.relative_to(src)
        if size is None:
            target.mkdir()
        else:
            with item.open("rb") as inp, target.open("xb") as out:
                shutil.copyfileobj(inp, out)


def prepare(source, parent):
    source, parent = local_dir(source), local_dir(parent)
    if parent == source or source in parent.parents:
        raise ValueError("实例父目录必须在源游戏目录之外")
    exe = source / "civ2.exe"
    for item in (exe, source / "Civ2UIALauncher.exe", source / "Civ2UIA.dll", source / "CIV2.DAT"):
        private_path(item)
    if exe.stat().st_size != SIZE:
        raise ValueError("不支持的游戏文件大小")
    original = exe.read_bytes()
    digest = hashlib.sha256(original).hexdigest()
    if digest not in STOCK:
        raise ValueError("不支持的原版游戏文件")
    slot = secrets.token_hex(6)
    name = b"Civ2AgentP1-" + slot.encode("ascii") + b"_\0"
    if len(name) != len(MUTEX) or original.count(MUTEX) != 1 or name in original:
        raise ValueError("无法唯一确定游戏单实例互斥量")
    image = original.replace(MUTEX, name)
    if image.count(name) != 1 or image.replace(name, MUTEX) != original:
        raise ValueError("副本核验失败")

    root = parent / slot
    game = root / "game"
    image = slot_profile.bind_profile(image, root)
    # Never overwrite an existing slot. Publish the manifest last so an
    # interrupted copy cannot be selected by a controller.
    root.mkdir()
    try:
        (root / "home" / "games").mkdir(parents=True)
        (game / "SAVE").mkdir(parents=True)
        copy_assets(source, game)
        # Never import machine preferences or reset a slot on later launches.
        profile = slot_profile.filename(root)
        with profile.open("xb") as out:
            out.write(INITIAL_PROFILE)
        slot_profile.launch_check(root)
        if profile.read_bytes() != INITIAL_PROFILE:
            raise ValueError("实例初始配置写入核验失败")
        target = game / "civ2.exe"
        with target.open("xb") as out:
            out.write(image)
        if target.read_bytes() != image or exe.read_bytes() != original:
            raise ValueError("核验时游戏文件发生变化")
        manifest = dict(version=2, profile=slot_profile.PROFILE, slot=slot, source_sha256=digest,
                        exe_sha256=hashlib.sha256(image).hexdigest())
        with (root / "slot.json").open("x", encoding="utf-8") as out:
            json.dump(manifest, out)
    except Exception:
        shutil.rmtree(root)
        raise
    return dict(manifest, slot_dir=str(root))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path, help="已安装的原版游戏目录")
    parser.add_argument("--parent", required=True, type=Path, help="独立测试目录，必须已存在")
    args = parser.parse_args()
    try:
        print(json.dumps(prepare(args.source, args.parent)))
    except (GamePathError, OSError, ValueError) as exc:
        print(json.dumps(dict(error=str(exc))), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
