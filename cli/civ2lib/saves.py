"""Back up the install, put it back, and checkpoint through the game menu."""
import gzip
import json
import os
import re
import hashlib
import struct
import uuid

from civ2lib import turn_records
from civ2lib.board import complete_snapshot, continuation_state, without_lease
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
    board = {k: state.get(k) for k in ("turn", "year", "human", "difficulty", "civ", "diplomacy", "tiles",
                                       "active_unit", "move_unit")}
    for k in ("cities", "units", "foreign_cities", "foreign_units"):
        board[k] = [{key: value for key, value in row.items() if key != "id"} for row in state.get(k, [])]
    return hashlib.sha256(json.dumps(board, sort_keys=True).encode()).hexdigest()


def save_pause(path, session, state, head):
    """Keep pause evidence separate from the immutable first board of the turn."""
    path = path.resolve()
    folder = path / "pauses"
    folder.mkdir(exist_ok=True)
    if folder.resolve() != folder:
        raise SessionError("game_fault", "暂停目录不符")
    target = folder / (uuid.uuid4().hex + ".json.gz")
    data = gzip.compress(json.dumps(without_lease(state), ensure_ascii=False, separators=(",", ":")).encode(),
                         compresslevel=3)
    with target.open("xb") as stream:
        stream.write(data)
    if target.read_bytes() != data:
        raise SessionError("game_fault", "暂停现场写入后核对失败")
    return dict(save=session["latest_save"], turn=state["turn"], instance_id=session["instance_id"], **head,
                snapshot=target.relative_to(path).as_posix(), sha256=hashlib.sha256(data).hexdigest())


def paused_board(path, session):
    """Check the exact native file, last decision and player evidence before starting a new instance."""
    latest = latest_file(path, session)
    if "pause" not in session and session.get("lifecycle") != 1:
        return None  # Legacy games and imports lack a pause receipt.
    pause = session.get("pause")
    turn = session.get("saved_turn")
    try:
        if (not isinstance(pause, dict) or pause["save"] != latest.name or pause["turn"] != turn
                or pause["instance_id"] != session["instance_id"] or turn != session["turn"]
                or session.get("turn_records") not in (1, 2) or "saved_seq" not in session or "saved_hash" not in session
                or not session.get("saves") or session["saves"][-1] != latest.name
                or not session.get("save_receipts", {}).get(latest.name)
                or not re.fullmatch(r"pauses/[a-f0-9]{32}\.json\.gz", pause["snapshot"])):
            raise ValueError("wrong pause receipt")
        _check_history(path, session, turn)
        original = f"T{turn:04d}.SAV"
        validate_native(path / "saves" / original, turn, session["save_receipts"][original])
        head, changed, pending = turn_records.position(path, session, turn)
        if pending or changed or head != {"seq": pause["seq"], "hash": pause["hash"]}:
            raise ValueError("wrong decision position")
        target = path.resolve() / pause["snapshot"]
        if target.resolve() != target or not target.is_file():
            raise ValueError("invalid pause snapshot path")
        data = target.read_bytes()
        if hashlib.sha256(data).hexdigest() != pause["sha256"]:
            raise ValueError("pause snapshot changed")
        state = json.loads(gzip.decompress(data))
        if (not complete_snapshot(state) or state["turn"] != turn or state != without_lease(state)
                or progress(state) != session["saved_progress"]):
            raise ValueError("wrong pause board")
        check_same_game(session, state)
        return continuation_state(state)
    except (OSError, KeyError, TypeError, EOFError, ValueError) as exc:
        raise SessionError("game_fault", "暂停现场、最新档与决策位置无法核实，未尝试其他文件") from exc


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
    return {"time": now(), "player_view": state.get("player_view"), "turn": state.get("turn"), "year": state.get("year"), "gold": civ.get("gold"),
            "tax": civ.get("tax_rate"), "science": civ.get("science_rate"), "lux": civ.get("lux_rate"),
            "government": civ.get("government"), "research": civ.get("research_name"),
            "beakers": civ.get("beakers"), "cost": civ.get("research_cost"),
            "techs": len(civ["techs"]) if isinstance(civ.get("techs"), list) else None, "units": len(state.get("units") or []),
            "cities": [{"name": c.get("name"), "size": c.get("size"), "building": c.get("building_name")}
                       for c in state.get("cities") or []],
            "foreign_cities": len(state.get("foreign_cities") or []), "diplomacy": state.get("diplomacy")}


def prune(path, session):
    """The old thinning policy is only for games predating per-turn records."""
    # A successful local save says nothing about the client's last download.
    if session.get("turn_records") in (1, 2):
        return []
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
    """A menu, process exit, or a message about another civ does not establish an outcome."""
    if not status.get("ok") or not started(session):
        return None
    if session.get("status") == "ended":
        return session.get("end")
    pid = session.get("game_pid")
    if not pid or status.get("game_pid") != pid or game_pid() != pid:
        return None
    dialog = (current_dialog() or {}) if status.get("dialog_open") else {}
    title = (dialog.get("title") or "").strip().casefold()
    text = (dialog.get("text") or "").strip()
    outcome = None
    if title in ("游戏结束", "game over", "胜利", "victory", "失败", "defeat"):
        if re.fullmatch(r"(?:(?:你|您)(?:已|已经)?(?:取得了胜利|赢得了胜利|赢得了游戏|获得了胜利|获胜了)|you (?:have )?won(?: the game)?)[！!。.]*", text, re.I):
            outcome = "victory"
        elif re.fullmatch(r"(?:(?:你|您)(?:的文明已被消灭|被击败了|战败了|输掉了游戏)|you (?:have (?:been defeated|lost)|lost)(?: the game)?)[！!。.]*", text, re.I):
            outcome = "defeat"
    if outcome:
        if status.get("in_game"):
            state = transact({"op": "snapshot"}, connect_s=5)
            if not state or not state.get("ok") or state.get("game_pid") != pid or not state.get("in_game"):
                return None
            check_same_game(session, state)
            if state.get("dialog_id") != dialog.get("dialog_id"):
                return None
        end = {"time": now(), "turn": session.get("turn"), "year": session.get("year"),
               "reason": text, "title": dialog["title"], "outcome": outcome}
        session.update(status="ended", end=end, outcome=outcome, updated=now())
        save(path, session)
        return end
    if status.get("in_game") is False and session["status"] == "active":
        session.update(status="interrupted", progress_gap=True, interruption="menu", updated=now())
        save(path, session)
    return None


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
    board = without_lease(state)
    if turn == 1 or turn % SNAPSHOT_EVERY == 0:
        write_json(plain, board)
    else:
        raw = json.dumps(board, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        tmp = compressed.with_suffix(".gz.tmp")
        tmp.write_bytes(gzip.compress(raw, compresslevel=3))
        tmp.replace(compressed)


def _check_turn(session, state, expected_turn=None):
    if not state.get("ok") or not state.get("in_game"):
        raise SessionError(state.get("error", "not_in_game"), "读不到对局现场")
    turn = state.get("turn")
    if type(turn) is not int or turn < 0 or (expected_turn is not None and turn != expected_turn):
        raise SessionError("wrong_game", "现场回合不符，未存盘")
    if not session.get("game_pid") or state.get("game_pid") != session["game_pid"]:
        raise SessionError("wrong_game", "游戏进程不符，未存盘")
    check_same_game(session, state)
    if state.get("desktop_paused"):
        raise SessionError("desktop_paused", "前台接管或交还核验中，暂停存盘")
    return turn


def _check_ready(session, state):
    if state.get("dialog") or state.get("city_window") or state.get("tax_window"):
        raise SessionError("modal_open", "先处理对话框、城市或税率窗口，再存盘")
    if state.get("human_turn") is False:
        raise SessionError("not_your_turn", "尚未轮到玩家，暂缓存盘")
    if session.get("turn_records") in (1, 2) and state.get("human_turn") is not True:
        raise SessionError("protocol_mismatch", "游戏端未提供玩家行动阶段，请核对 DLL 版本")


def _checkpoint_state(session, expected_turn):
    # The caller's sample can omit tiles. Always request a complete map here.
    state = transact({"op": "snapshot"}, connect_s=10)
    _check_turn(session, state, expected_turn)
    _check_ready(session, state)
    if session.get("turn_records") in (1, 2) and not complete_snapshot(state):
        raise SessionError("game_fault", "局面字段不完整，不能作为本回合快照")
    return state


def _check_history(path, session, turn):
    """A later board must never fill a missing part of an earlier checkpoint."""
    tag = f"T{turn:04d}"
    recorded = tag + ".SAV" in session.get("save_receipts", {})
    snapshots = path / "snapshots"
    present = [snapshots / (tag + ext) for ext in (".json", ".json.gz") if (snapshots / (tag + ext)).exists()]
    rows = sum(row.get("turn") == turn for row in read_jsonl(path / "turns.jsonl"))
    if len(present) != int(recorded) or rows != int(recorded) or any(
            p.is_symlink() or not p.is_file() for p in present):
        raise SessionError("game_fault", "回合快照、索引与存档回执不一致，保留现场")


def auto_checkpoint(path, session, state):
    """A managed write may discover a new turn before or after dispatch.

    Never turn a failed save into a failed or replayable game action. Callers
    may handle a pending window, but must wait for a verified baseline before
    dispatching ordinary play. This function is never invoked by a read.
    """
    if session.get("turn_records") not in (1, 2):
        return None
    turn = state.get("turn")
    try:
        if session.get("status") != "active":
            raise SessionError("wrong_game", "仅在已核实的活动对局自动存盘")
        _check_turn(session, state)
        if session.get("saved_turn") == turn:
            name = f"T{turn:04d}.SAV"
            if not session.get("save_receipts", {}).get(name) or not (path / "saves" / name).is_file():
                raise SessionError("game_fault", "回合存档或回执已丢失，保留现场")
            return None
        _check_ready(session, state)
        active, current = require_active(session["id"], session["instance_id"])
        if active != path.resolve() or current.get("game_pid") != session["game_pid"] or \
                current.get("saved_turn") != session.get("saved_turn"):
            raise SessionError("wrong_game", "自动存盘前现场已改变，请重新核对")
        previous = os.environ.get("CIV2_EXPECTED_PID")
        pid = str(session["game_pid"])
        if previous is not None and previous != pid:
            raise SessionError("wrong_game", "游戏进程已变化")
        os.environ["CIV2_EXPECTED_PID"] = pid
        try:
            receipt = checkpoint(path, current, expected_turn=turn)
        finally:
            if previous is None:
                os.environ.pop("CIV2_EXPECTED_PID", None)
        session.update(current)
        return receipt
    except SessionError as exc:
        error = exc.response["error"]
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        error = "game_fault"
    return {"ok": False, "verified": False, "pending": True, "turn": turn, "error": error}


def checkpoint(path=None, session=None, *, pause=False, expected_turn=None):
    """Save this turn into saves/ through the game's menu, one line in
    turns.jsonl, a visible snapshot every turn. The first time, the save is also
    loaded back: the game then writes its own autosaves into saves/ too.
    Refused when the game holds another match or an earlier turn."""
    if path is None:
        path, session = require_active()
    if session.get("status") == "ended":
        raise ended_error(session)
    if session.get("status") != "active":
        raise SessionError("wrong_game", "对局进度待核实，不能存盘")
    status = transact({"op": "hello"}, connect_s=5)
    if not status.get("ok"):
        raise SessionError(status.get("error", "not_connected"), status.get("reason", "连不上游戏"), status=status)
    if (not status.get("in_game") or status.get("dialog_open")) and note_game_over(path, session, status):
        raise ended_error(session)
    if not status.get("in_game"):
        raise SessionError("not_in_game", "游戏不在对局中", status=status)
    if status.get("dialog_open") or status.get("city_window") or status.get("tax_window"):
        raise SessionError("modal_open", "先回答对话框、关上城市或税率窗口，再存盘点", dialog=current_dialog(),
                           city_window=status.get("city_window"), tax_window=status.get("tax_window"))
    state = _checkpoint_state(session, expected_turn)
    turn = state["turn"]
    pid = session.get("game_pid")

    def guard():
        require_active(session["id"], session["instance_id"])

    guard()
    head, changed = None, False
    if session.get("turn_records") in (1, 2):
        _check_history(path, session, turn)
        head, changed, pending = turn_records.position(path, session, turn)
        if pending:
            raise SessionError("record_error", "操作结果未核实，保留现场", pending_records=len(pending))
    result = {"ok": True, "turn": turn, "year": state.get("year"),
              "id": session["id"], "instance_id": session["instance_id"], "game_pid": pid}
    if session.get("turn_records") != 2:
        result["strategy"] = archive_strategy(path)
    if not session.get("redirected"):
        start = path / "saves" / "start.SAV"
        saved = save_game(start, overwrite=True)
        if not saved.get("ok"):
            raise SessionError(saved.get("error", "game_fault"), "开局存档失败：" + saved.get("reason", ""), save=saved)
        validate_native(start, turn)
        guard()
        loaded = load_game(start)
        if not loaded.get("ok") or loaded.get("file") != str(start):
            raise SessionError(loaded.get("error", "game_fault"), "读回开局存档失败：" + loaded.get("reason", ""),
                               load=loaded)
        # Civ2 may reassign unit/city IDs during load. The player acts on
        # the reloaded board, so its IDs must be the ones in the first file.
        guard()
        state = _checkpoint_state(session, turn)
        result["year"] = state.get("year")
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
        if pause and (changed or session.get("saved_progress") != stamp):
            target = path / "saves" / f"P{turn:04d}.SAV"
            if target.exists() or target.name in receipts:
                target = target.with_name(f"P{turn:04d}-{uuid.uuid4().hex[:8]}.SAV")
                if target.exists() or target.name in receipts:
                    raise SessionError("game_fault", "暂停档同名冲突，未覆盖")
    if not target.exists():
        receipts[target.name] = write_save(target, turn, guard, session.get("save_layout"))
        session.setdefault("saves", []).append(target.name)
        session["saved_progress"] = stamp
        if head is not None:
            session.update(saved_seq=head["seq"], saved_hash=head["hash"])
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
    if pause and head is not None:
        session["pause"] = save_pause(path, session, state, head)
        session["lifecycle"] = 1
        result.update(record_seq=head["seq"], pause_verified=True)
    result.update(latest_save=target.name, verified=True)
    save(path, session)
    return result
