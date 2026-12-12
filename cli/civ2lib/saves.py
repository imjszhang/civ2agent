"""Back up the install, put it back, and checkpoint through the game menu."""
import gzip
import json
import re
import shutil
from pathlib import Path

from civ2lib.dialogs import current_dialog, game_pid, load_game, save_game
from civ2lib.pipe import transact
from civ2lib.registry import IDENTITY_KEYS, identity_of, same_identity
from civ2lib.setup_flow import game_root
from civ2lib.store import (
    SessionError, append_jsonl, load, now, read_jsonl, require_active, save, sha256, started, write_json,
)

DAT_FILES = ("CIV2.DAT", "HALLFAME.DAT")
KEEP_RECENT = 10  # turn saves kept besides every tenth turn
SNAPSHOT_EVERY = 10

def root_saves():
    return sorted(p for p in game_root().glob("*.SAV") if p.is_file())


def backup(path):
    """Copy what a game can change in the game folder into backup/, with hashes."""
    folder = path / "backup"
    folder.mkdir(exist_ok=True)
    files = {}
    root = game_root()
    for src in [root / name for name in DAT_FILES] + root_saves():
        if src.is_file():
            shutil.copy2(src, folder / src.name)
            files[src.name] = {"sha256": sha256(src), "bytes": src.stat().st_size}
    write_json(folder / "manifest.json", {"time": now(), "root": str(root), "files": files})
    return sorted(files)


def reconcile(path, session, restore_dat):
    """Put the user's files back as they were before the game. A root save this
    game changed is kept in saves/ first; new root saves named like this game's
    autosaves move into saves/; other new files are only reported."""
    folder = path / "backup"
    try:
        files = json.loads((folder / "manifest.json").read_text(encoding="utf-8")).get("files") or {}
    except (OSError, ValueError):
        return {"note": "没有备份清单，什么也没动"}
    restored, moved, left = [], [], []
    for name, info in files.items():
        live = game_root() / name
        if (name in DAT_FILES and not restore_dat) or (live.is_file() and sha256(live) == info["sha256"]):
            continue
        if live.is_file() and name not in DAT_FILES:
            shutil.copy2(live, path / "saves" / f"root-{name}")
        shutil.copy2(folder / name, live)
        restored.append(name)
    prefix = session.get("prefix")
    for live in root_saves():
        if live.name in files:
            continue
        if prefix and live.name.startswith(prefix + "_"):
            shutil.move(str(live), str(path / "saves" / live.name))
            moved.append(live.name)
        else:
            left.append(live.name)
    return {"restored": restored, "moved": moved, "left": left}


# --- checkpoints ------------------------------------------------------------

def turn_line(state):
    civ = state.get("civ") or {}
    return {"time": now(), "turn": state.get("turn"), "year": state.get("year"), "gold": civ.get("gold"),
            "tax": civ.get("tax_rate"), "science": civ.get("science_rate"), "lux": civ.get("lux_rate"),
            "government": civ.get("government"), "research": civ.get("research_name"),
            "beakers": civ.get("beakers"), "cost": civ.get("research_cost"),
            "techs": len(civ.get("techs") or []), "units": len(state.get("units") or []),
            "cities": [{"name": c.get("name"), "size": c.get("size"), "building": c.get("building_name")}
                       for c in state.get("cities") or []],
            "foreign_cities": len(state.get("foreign_cities") or []), "diplomacy": state.get("diplomacy")}


def prune(path, session):
    """Turn saves this game made: keep the last KEEP_RECENT and every tenth turn."""
    mine = sorted(n for n in session.get("saves", []) if re.fullmatch(r"T\d{4}\.SAV", n))
    keep = set(mine[-KEEP_RECENT:]) | {n for n in mine if int(n[1:5]) % 10 == 0}
    removed = [n for n in mine if n not in keep]
    for name in removed:
        (path / "saves" / name).unlink(missing_ok=True)
    session["saves"] = [n for n in session.get("saves", []) if n not in removed]
    return removed


def archive_strategy(path):
    """Keep the strategy the agent wrote for one turn. checkpoint runs at the
    start of the next turn, while strategy.md still holds the previous turn."""
    src = path / "agent" / "strategy.md"
    if not src.is_file():
        return None
    text = src.read_text(encoding="utf-8")
    if not text.strip():
        return None
    # Never file a plan under the date of a goal ("到第 50 回合").
    first = text.strip().splitlines()[0].lstrip("\ufeff# *>_`")
    found = re.match(r"(?:第\s*(\d+)\s*回合|T\s*(\d+)\b)", first, re.IGNORECASE)
    if not found:
        return None
    name = f"T{int(found.group(1) or found.group(2)):04d}.md"
    folder = path / "agent" / "strategy"
    folder.mkdir(exist_ok=True)
    dest = folder / name
    if dest.exists():
        return None
    dest.write_text(text, encoding="utf-8")
    return name


def ended_error(session):
    end = session.get("end") or {}
    return SessionError("game_over", "这局已经结束：" + (end.get("reason") or "状态是 ended"), end=end,
                        next="不要在游戏里开新局或读档；在 notes.md 写下结局，然后停下")


def note_game_over(path, session, status):
    """A started match whose own game process left it (the main menu after the
    civilization is destroyed) is over, and is marked ended. A restarted game
    is not: its process differs, and resume reads the match back. Returns the
    end record, or None."""
    if not status.get("ok") or status.get("in_game") is not False or not started(session):
        return None
    if session.get("status") == "ended":
        return session.get("end")
    pid = session.get("game_pid")
    if not pid or game_pid() != pid:
        return None
    end = {"time": now(), "turn": session.get("turn"), "year": session.get("year"),
           "reason": "游戏离开了这一局，回到了主菜单（多半是文明已被消灭）"}
    session.update(status="ended", end=end, updated=now())
    save(path, session)
    return end


def check_same_game(session, state):
    """The match in memory is this one, and not behind the turn already kept."""
    want = session.get("identity") or {}
    who = identity_of(state)
    if want and not same_identity(who, want):
        raise SessionError("wrong_game", "游戏里的对局不是这一局（文明、领袖或难度对不上），这一回合不存",
                           identity=who, expected={k: want.get(k) for k in IDENTITY_KEYS})
    turn, last = state.get("turn"), session.get("turn")
    if isinstance(turn, int) and isinstance(last, int) and turn < last:
        raise SessionError("wrong_game", f"游戏里是第 {turn} 回合，这局已经存到第 {last} 回合："
                           "多半是另一局或更早的存档，这一回合不存", turn=turn, expected_turn=last)


def save_snapshot(path, state):
    """Keep the first visible board of each turn. Older readers still get the
    original full JSON at T1 and every tenth turn. Never persist a lease."""
    turn = state["turn"]
    folder = path / "snapshots"
    folder.mkdir(exist_ok=True)
    plain = folder / f"T{turn:04d}.json"
    compressed = plain.with_suffix(".json.gz")
    if plain.exists() or compressed.exists():
        return
    board = {k: v for k, v in state.items() if k != "lease"}
    if turn == 1 or turn % SNAPSHOT_EVERY == 0:
        write_json(plain, board)
    else:
        raw = json.dumps(board, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        tmp = compressed.with_suffix(".gz.tmp")
        tmp.write_bytes(gzip.compress(raw, compresslevel=3))
        tmp.replace(compressed)


def checkpoint(path=None, session=None):
    """Save this turn into saves/ through the game's menu, one line in
    turns.jsonl, a visible snapshot every turn. The first time, the save is also
    loaded back: the game then writes its own autosaves into saves/ too.
    Refused when the game holds another match or an earlier turn; a match its
    own game process left is marked ended."""
    if path is None:
        path, session = require_active()
    if session.get("status") == "ended":
        raise ended_error(session)
    status = transact({"op": "hello"}, connect_s=5)
    if not status.get("ok"):
        raise SessionError(status.get("error", "not_connected"), status.get("reason", "连不上游戏"), status=status)
    if not status.get("in_game"):
        if note_game_over(path, session, status):
            raise ended_error(session)
        raise SessionError("not_in_game", "游戏不在对局中", status=status)
    if status.get("dialog_open") or status.get("city_window") or status.get("tax_window"):
        raise SessionError("modal_open", "先回答对话框、关上城市或税率窗口，再存盘点", dialog=current_dialog(),
                           city_window=status.get("city_window"), tax_window=status.get("tax_window"))
    state = transact({"op": "snapshot"}, connect_s=10)
    if not state.get("in_game"):
        raise SessionError("not_in_game", "读不到局面", state=state)
    check_same_game(session, state)
    turn = state["turn"]
    result = {"ok": True, "turn": turn, "year": state.get("year"), "strategy": archive_strategy(path)}
    if not session.get("redirected"):
        start = path / "saves" / "start.SAV"
        saved = save_game(start, overwrite=True)
        if not saved.get("ok"):
            raise SessionError(saved.get("error", "game_fault"), "开局存档失败：" + saved.get("reason", ""), save=saved)
        loaded = load_game(start)
        if not loaded.get("ok"):
            raise SessionError(loaded.get("error", "game_fault"), "读回开局存档失败：" + loaded.get("reason", ""),
                               load=loaded)
        session["redirected"] = True
        session["root_files"] = reconcile(path, session, restore_dat=False)
        result["redirected"] = True
        result["root_files"] = session["root_files"]
    target = path / "saves" / f"T{turn:04d}.SAV"
    result["saved"] = None
    if not target.exists():
        saved = save_game(target)
        if not saved.get("ok"):
            raise SessionError(saved.get("error", "game_fault"), "存档失败：" + saved.get("reason", ""), save=saved)
        session.setdefault("saves", []).append(target.name)
        result["saved"] = target.name
    turns = path / "turns.jsonl"
    if not any(t.get("turn") == turn for t in read_jsonl(turns)[-3:]):
        append_jsonl(turns, turn_line(state))
    save_snapshot(path, state)
    result["pruned"] = prune(path, session)
    session.update(turn=turn, year=state.get("year"), latest_save=target.name,
                   game_pid=game_pid() or session.get("game_pid"), updated=now())
    save(path, session)
    return result

