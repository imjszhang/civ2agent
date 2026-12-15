"""Back up the install, put it back, and checkpoint through the game menu."""
import gzip
import json
import re
import hashlib
import struct
import uuid

from civ2lib.dialogs import current_dialog, game_pid, load_game, save_game
from civ2lib.pipe import transact
from civ2lib.registry import IDENTITY_KEYS, identity_of, same_identity
from civ2lib.preservation import fingerprint, reconcile
from civ2lib.store import (
    SessionError, append_jsonl, now, read_jsonl, require_active, save, started, write_json,
)

KEEP_RECENT = 10  # turn saves kept besides every tenth turn
SNAPSHOT_EVERY = 10

def validate_native(path, turn=None, expected=None):
    """Check the native header, MGE record extents, and the original digest on reuse."""
    if not path.is_file() or path.is_symlink():
        raise SessionError("game_fault", "缺少已记录的存档，未回退到其他文件")
    info = fingerprint(path)
    with path.open("rb") as stream:
        header = stream.read(13716)
    if len(header) < 32 or not header.startswith(b"CIVILIZE\x00\x1a"):
        raise SessionError("game_fault", "存档为空或文件头无效")
    actual = struct.unpack_from("<H", header, 28)[0]
    if turn is not None and actual != turn:
        raise SessionError("wrong_game", "存档回合与记录不符")
    if header[10:12] == b"\x2c\x00":  # MGE version 44
        if len(header) < 13716:
            raise SessionError("game_fault", "存档头部不完整")
        units, cities = struct.unpack_from("<HH", header, 58)
        width, height, tiles = struct.unpack_from("<HHH", header, 13702)
        minimum = 13716 + 13 * tiles + 32 * units + 88 * cities
        if not tiles or width * height != tiles * 2 or info["bytes"] < minimum:
            raise SessionError("game_fault", "存档地图或记录不完整")
    if expected is not None and expected != info:
        raise SessionError("game_fault", "存档与上次写入的校验值不符")
    return info


def latest_file(path, session):
    """Never substitute an older save or an autosave for the requested progress."""
    name = session.get("latest_save") or ""
    if not re.fullmatch(r"(?:[TP]\d{4}(?:-[0-9a-f]{8})?|import)\.SAV", name):
        raise SessionError("game_fault", "没有可核实的最新存档")
    file = path / "saves" / name
    expected = session.get("save_receipts", {}).get(name)
    if "save_receipts" in session and not expected:
        raise SessionError("game_fault", "最新存档缺少写入回执")
    validate_native(file, session.get("saved_turn", session.get("turn")), expected)
    return file


def progress(state):
    # Ignore only transient entity IDs that the game regenerates on reload.
    board = {k: state.get(k) for k in ("turn", "year", "human", "difficulty", "civ", "diplomacy", "tiles")}
    for k in ("cities", "units", "foreign_cities", "foreign_units"):
        board[k] = [{key: value for key, value in row.items() if key != "id"} for row in state.get(k, [])]
    return hashlib.sha256(json.dumps(board, sort_keys=True).encode()).hexdigest()


def mge_layout(file):
    """Compare the fixed part of one match, excluding its variable unit and city tables."""
    with file.open("rb") as stream:
        header = stream.read(13716)
    if len(header) < 13716 or header[10:12] != b"\x2c\x00":
        return None
    units, cities = struct.unpack_from("<HH", header, 58)
    return {"map": header[13702:13708].hex(), "base_bytes": file.stat().st_size - 32 * units - 88 * cities}


def write_save(target, turn, guard, reference=None):
    """Only publish a complete file confirmed by the game and re-read from disk."""
    temp = target.parent / ("s" + uuid.uuid4().hex[:7] + ".SAV")
    guard()
    reply = save_game(temp)
    if not reply.get("ok"):
        raise SessionError(reply.get("error", "game_fault"), "存档失败：" + reply.get("reason", ""), save=reply)
    info = validate_native(temp, turn)
    if reference is not None:
        layout = mge_layout(temp)
        if not layout or layout["map"] != reference["map"] or layout["base_bytes"] < reference["base_bytes"]:
            raise SessionError("game_fault", "存档与本局已读回的地图或文件长度不符，保留现场供核查")
    if reply.get("bytes") != info["bytes"] or reply.get("file") != str(temp):
        raise SessionError("game_fault", "存档与游戏返回的文件或长度不符")
    guard()
    if target.exists():
        raise SessionError("game_fault", "存档同名冲突，停止覆盖")
    temp.rename(target)
    return validate_native(target, turn, info)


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
    if not want.get("leader") or not want.get("civ") or not same_identity(who, want):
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


def checkpoint(path=None, session=None, *, pause=False, expected_turn=None):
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
    if not state.get("ok") or not state.get("in_game"):
        raise SessionError("not_in_game", "读不到局面", state=state)
    check_same_game(session, state)
    turn = state["turn"]
    if type(turn) is not int or turn < 0 or (expected_turn is not None and turn != expected_turn):
        raise SessionError("wrong_game", "现场回合不符，未存盘")
    pid = session.get("game_pid")
    if not pid or state.get("game_pid") != pid:
        raise SessionError("wrong_game", "游戏进程不符，未存盘")

    def guard():
        require_active(session["id"], session["instance_id"])

    guard()
    result = {"ok": True, "turn": turn, "year": state.get("year"), "strategy": archive_strategy(path),
              "id": session["id"], "instance_id": session["instance_id"], "game_pid": pid}
    if not session.get("redirected"):
        start = path / "saves" / "start.SAV"
        saved = save_game(start, overwrite=True)
        if not saved.get("ok"):
            raise SessionError(saved.get("error", "game_fault"), "开局存档失败：" + saved.get("reason", ""), save=saved)
        validate_native(start, turn)
        guard()
        loaded = load_game(start)
        if not loaded.get("ok"):
            raise SessionError(loaded.get("error", "game_fault"), "读回开局存档失败：" + loaded.get("reason", ""),
                               load=loaded)
        # This file has been loaded by Civ2. Use this match's layout, not a guessed global size.
        session["save_layout"] = mge_layout(start)
        session["redirected"] = True
        session["root_files"] = reconcile(path, session, restore_dat=False, guard=guard)
        result["redirected"] = True
        result["root_files"] = session["root_files"]
    target = path / "saves" / f"T{turn:04d}.SAV"
    result["saved"] = None
    legacy = "save_receipts" not in session
    receipts = session.setdefault("save_receipts", {})
    stamp = progress(state)
    if not target.exists() and (target.name in receipts or target.name in session.get("saves", [])):
        raise SessionError("game_fault", "已记录的回合文件缺失，未覆盖")
    if target.exists():
        if target.name not in receipts and not (legacy and target.name in session.get("saves", [])):
            raise SessionError("game_fault", "已有未确认的回合文件，保留现场供核对")
        receipts[target.name] = validate_native(target, turn, receipts.get(target.name))
        if turn == session.get("turn") and session.get("latest_save"):
            target = latest_file(path, session)
        if pause and session.get("saved_progress") != stamp:
            target = path / "saves" / f"P{turn:04d}.SAV"
            if target.exists():
                target = target.with_name(f"P{turn:04d}-{uuid.uuid4().hex[:8]}.SAV")
    if not target.exists():
        receipts[target.name] = write_save(target, turn, guard, session.get("save_layout"))
        session.setdefault("saves", []).append(target.name)
        session["saved_progress"] = stamp
        result["saved"] = target.name
    guard()
    turns = path / "turns.jsonl"
    if not any(t.get("turn") == turn for t in read_jsonl(turns)[-3:]):
        append_jsonl(turns, turn_line(state))
    save_snapshot(path, state)
    result["pruned"] = prune(path, session)
    for name in result["pruned"]:
        receipts.pop(name, None)
    session.update(turn=turn, year=state.get("year"), saved_turn=turn, saved_year=state.get("year"),
                   latest_save=target.name, updated=now())
    result.update(latest_save=target.name, verified=True)
    save(path, session)
    return result
