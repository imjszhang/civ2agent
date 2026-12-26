"""Bind MGE's CIV.INI filename constants to a single private absolute path.

Only civ2slot.prepare calls the writer, after verifying the stock digest.
No extra code, sections, imports or run-time hooks. The tiny reverse index
allows the launcher and DLL to reconstruct the exact original for hashing
without trusting the installation manifest or requiring the source drive.
"""
import os
import struct
from typing import NamedTuple

PROFILE = "slot-ini-v1"
MAGIC = b"C2INI1!"
BARE = b"civ.ini"
MASK = b"civ?ini"
WIDE = "civ.ini".encode("utf-16le")
BASE = 0x400000
READ, DISCARD, EXECUTE, WRITE = 0x40000000, 0x02000000, 0x20000000, 0x80000000


class ProfileError(ValueError):
    """Safe diagnostic for the operator. Never include paths or file contents."""


def check(ok, reason="不支持的 CIV.INI 数据布局"):
    if not ok:
        raise ProfileError(reason)


def filename(root):
    # Also avoid the shared CIV.INI basename used by Windows IniFileMapping.
    return root / "home" / (root.name + ".ini")


def encoded(root):
    path = filename(root)
    check(path.is_absolute() and str(path).isascii() and len(str(path)) < 260 and
          BARE not in str(path).lower().encode("ascii") and "?" not in str(path),
          "实例配置需使用可无损表示的短 ASCII 绝对路径")
    return str(path).encode("ascii")


def check_mapping(root):
    if os.name != "nt":
        return
    import winreg
    key = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\IniFileMapping" + "\\" + filename(root).name
    for view in {winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY}:
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key, 0, winreg.KEY_READ | view):
                raise ProfileError("配置文件名存在 Windows 注册表映射")
        except FileNotFoundError:
            continue


def check_uia(game):
    # UIA has a separate launcher INI. Do not silently accept a different
    # add-on that also names the shared profile, even before the game starts.
    from civ2lib.config import private_path
    for name in ("Civ2UIALauncher.exe", "Civ2UIA.dll"):
        file = game / name
        private_path(file)
        check(0 < file.stat().st_size <= 64 * 1024 * 1024, "Civ2UIA 组件大小不受支持")
        raw = file.read_bytes().lower()
        check(BARE + b"\0" not in raw and WIDE + b"\0\0" not in raw,
              "Civ2UIA 组件含有独立的 CIV.INI 文件名，无法确认隔离")


def launch_check(root):
    from civ2lib.config import private_path
    encoded(root)
    private_path(root / "home", directory=True)
    private_path(filename(root))
    check_mapping(root)
    check_uia(root / "game")


def occurrences(data, part):
    i = data.find(part)
    while i >= 0:
        yield i
        i = data.find(part, i + 1)


class Section(NamedTuple):
    header: int
    size: int
    rva: int
    length: int
    start: int
    flags: int

    def contains(self, pos, length):
        return self.start <= pos and pos + length <= self.start + min(self.size, self.length)

    def address(self, pos):
        return BASE + self.rva + pos - self.start


def sections(data):
    check(len(data) >= 64 and data[:2] == b"MZ")
    pe, = struct.unpack_from("<I", data, 60)
    check(64 <= pe <= len(data)-120 and data[pe:pe+6] == b"PE\0\0\x4c\x01")
    count, = struct.unpack_from("<H", data, pe+6)
    opt, = struct.unpack_from("<H", data, pe+20)
    start = pe + 24 + opt
    check(1 <= count <= 96 and opt >= 96 and start + 40*count <= len(data))
    check(data[pe+24:pe+26] == b"\x0b\x01" and struct.unpack_from("<I", data, pe+52)[0] == BASE)
    limit, = struct.unpack_from("<I", data, pe+80)
    result = []
    for h in range(start, start+40*count, 40):
        s = Section(h, *struct.unpack_from("<IIII12xI", data, h+8))
        check(s.rva and s.rva + max(s.size, s.length) <= limit <= 2**32 - BASE)
        check(not s.length or start+40*count <= s.start <= len(data)-s.length)
        for other in result:
            check(not s.length or not other.length or s.start >= other.start+other.length or
                  other.start >= s.start+s.length)
            check(s.rva >= other.rva+max(other.size, other.length) or
                  other.rva >= s.rva+max(s.size, s.length))
        result.append(s)
    return result


def mapped(layout, pos, n):
    selected = next((s for s in layout if s.contains(pos, n)), None)
    check(selected and selected.flags & READ and not selected.flags & DISCARD)
    return selected


def literals(data, layout, key):
    lower = data.lower()
    check(WIDE not in lower and (MASK if key == BARE else BARE) not in lower)
    names = list(occurrences(lower, key))
    check(0 < len(names) <= 255, "无法唯一核实原版 CIV.INI 文件名集合")
    result = []
    for i in names:
        section = mapped(layout, i, 8)
        check(data[i+7] == 0 and (i == section.start or data[i-1] in (0, 0xcc, 0xff)),
              "CIV.INI 不是独立文件名")
        result.append((i, struct.pack("<I", section.address(i))))
    return result


def checked_positions(layout, names, positions, extra):
    spans = [(i, 8) for i, _ in names] + [extra]
    for pos in positions:
        mapped(layout, pos, 4)
        spans.append((pos, 4))
    end = 0
    for pos, n in sorted(spans):
        check(pos >= end)
        end = pos + n


def bind_profile(data, root):
    path = encoded(root)
    layout = sections(data)
    names = literals(data, layout, BARE)
    check(MAGIC not in data and path not in data)
    refs = []
    for idx, (_, va) in enumerate(names):
        positions = list(occurrences(data, va))
        check(positions, "存在未能定位引用的 CIV.INI 文件名")
        refs.extend((pos, idx) for pos in positions)
    refs.sort()
    check(0 < len(refs) <= 255)
    prefix = MAGIC + bytes([len(refs)]) + bytes(idx for _, idx in refs)
    record = prefix + path + b"\0"
    # Use only zero file-alignment padding in a readable, resident section.
    # The file size, section offsets, load addresses and all flags stay fixed.
    for s in sorted(layout, key=lambda x: (bool(x.flags & EXECUTE), bool(x.flags & WRITE))):
        off = s.start + s.size
        if (not s.flags & READ or s.flags & DISCARD or not s.size or
                s.size + len(record) > s.length or any(data[off:off+len(record)])):
            continue
        address = struct.pack("<I", s.address(off + len(prefix)))
        if address in data:
            continue
        checked_positions(layout, names, [p for p, _ in refs], (off, len(record)))
        out = bytearray(data)
        for i, _ in names:
            out[i+3] = ord("?")  # an unaccounted use cannot open the shared name
        for pos, _ in refs:
            out[pos:pos+4] = address
        out[off:off+len(record)] = record
        struct.pack_into("<I", out, s.header+8, s.size+len(record))
        image = bytes(out)
        check(restore_profile(image, root) == data, "实例配置路径还原核验失败")
        return image
    raise ProfileError("没有足够的配置路径对齐空间，请使用较短实例目录或核实版本")


def restore_profile(image, root):
    path = encoded(root)
    layout = sections(image)
    names = literals(image, layout, MASK)
    off = image.find(MAGIC)
    check(off >= 0 and image.count(MAGIC) == 1 and off+8 <= len(image))
    n = image[off+7]
    start = off + 8 + n
    end = start + len(path) + 1
    s = mapped(layout, off, end-off)
    check(n and off > s.start and end == s.start+s.size and image[start:end] == path+b"\0")
    indices = image[off+8:start]
    check(set(indices) == set(range(len(names))))
    check(all(old not in image for _, old in names))
    refs = list(occurrences(image, struct.pack("<I", s.address(start))))
    check(len(refs) == n)
    checked_positions(layout, names, refs, (off, end-off))
    out = bytearray(image)
    for pos, idx in zip(refs, indices):
        out[pos:pos+4] = names[idx][1]
    for i, _ in names:
        out[i+3] = ord(".")
    out[off:end] = bytes(end-off)
    struct.pack_into("<I", out, s.header+8, off-s.start)
    return bytes(out)
