#!/usr/bin/env python3
"""Test setup only: list civ2's menu bar, or post the menu item whose caption
contains the given text, as a click on it would.

python game_menu.py            # list every item with its id and state
python game_menu.py 离开游戏    # e.g. quit to the main menu after a live test

Not part of the agent interface; live checks use it to start and end a match.
"""

import ctypes
import json
from pathlib import Path
import re
import subprocess
import sys
from ctypes import wintypes

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

user32 = ctypes.windll.user32
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetMenu.restype = wintypes.HMENU
user32.GetMenu.argtypes = [wintypes.HWND]
user32.GetSubMenu.restype = wintypes.HMENU
user32.GetSubMenu.argtypes = [wintypes.HMENU, ctypes.c_int]
user32.GetMenuItemCount.argtypes = [wintypes.HMENU]
user32.GetMenuItemID.argtypes = [wintypes.HMENU, ctypes.c_int]
user32.GetMenuItemID.restype = wintypes.UINT
user32.GetMenuStringW.argtypes = [wintypes.HMENU, wintypes.UINT, wintypes.LPWSTR, ctypes.c_int, wintypes.UINT]
user32.GetMenuState.argtypes = [wintypes.HMENU, wintypes.UINT, wintypes.UINT]
user32.GetMenuState.restype = wintypes.UINT
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
MF_BYPOSITION, MF_GRAYED, MF_DISABLED, WM_COMMAND = 0x400, 0x1, 0x2, 0x0111


def game_pid():
    cli = Path(__file__).resolve().parents[1] / "cli/civ2ctl.py"
    status = json.loads(subprocess.check_output([sys.executable, str(cli), "status"], timeout=15))
    if not status["ok"] or status.get("background") is not True or status.get("protocol") != 5:
        raise SystemExit("expected the private v5 game desktop")
    return status["game_pid"]


def main_window():
    pid = game_pid()
    user32.GetProcessWindowStation.restype = user32.OpenDesktopW.restype = wintypes.HANDLE
    names = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.LPWSTR, wintypes.LPARAM)
    def add(name, _):
        if re.fullmatch(r"Civ2Agent-\d+-\d+", name):
            names.append(name)
        return True

    station = wintypes.HANDLE(user32.GetProcessWindowStation())
    if not user32.EnumDesktopsW(station, add, 0) or len(names) != 1:
        raise SystemExit("expected exactly one game desktop")
    # Associate only the helper thread. The input desktop never changes.
    desk = user32.OpenDesktopW(names[0], 0, False, 0x41)  # DESKTOP_ENUMERATE | DESKTOP_READOBJECTS
    if not desk or not user32.SetThreadDesktop(wintypes.HANDLE(desk)):
        raise SystemExit("cannot inspect the game desktop")
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and user32.IsWindowVisible(hwnd) and user32.GetMenu(hwnd):
            found.append(hwnd)
        return True

    if not user32.EnumWindows(visit, 0) or len(found) != 1:
        raise SystemExit("expected exactly one game menu")
    return pid, found[0]


def main(argv):
    pid, hwnd = main_window()
    matches = []
    bar = user32.GetMenu(hwnd)
    want = argv[0] if argv else None
    for i in range(user32.GetMenuItemCount(bar)):
        sub = user32.GetSubMenu(bar, i)
        if not sub:
            continue
        for j in range(user32.GetMenuItemCount(sub)):
            buf = ctypes.create_unicode_buffer(128)
            if not user32.GetMenuStringW(sub, j, buf, 128, MF_BYPOSITION):
                continue
            item = user32.GetMenuItemID(sub, j)
            grey = bool(user32.GetMenuState(sub, j, MF_BYPOSITION) & (MF_GRAYED | MF_DISABLED))
            if want is None:
                print(f"menu {i} item {j} id={item}{' grey' if grey else ''} {buf.value!r}")
            elif want and want in buf.value and not grey:
                matches.append((item, buf.value))
    if want is not None:
        if len(matches) != 1:
            raise SystemExit("expected one enabled menu item")
        item, caption = matches[0]
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != pid or game_pid() != pid or user32.GetMenu(hwnd) != bar:
            raise SystemExit("game window changed")
        if not user32.PostMessageW(hwnd, WM_COMMAND, item, 0):
            raise SystemExit("menu command was refused")
        print(f"posted {caption!r} (id {item})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
