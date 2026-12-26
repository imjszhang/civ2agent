"""Back up the install, put it back, and checkpoint through the game menu."""
from copy import deepcopy
import gzip
import json
import os
import re
import hashlib
import struct
import time
import uuid

from civ2lib import atomic, checkpoint_commit, record_check, terminal, turn_records
from civ2lib.board import complete_snapshot, continuation_state, without_lease
from civ2lib.config import GamePathError
from civ2lib.dialogs import current_dialog, game_pid, load_game, save_game
from civ2lib.pipe import transact
from civ2lib.registry import IDENTITY_KEYS, identity_of, same_identity
from civ2lib.preservation import fingerprint, reconcile
from civ2lib.store import (
    SessionError, check_save_path, has_checkpoint, now, require_active, require_settled, save, started,
)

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
    check_save_path(path, file)
    expected = session.get("save_receipts", {}).get(name)
    if not expected:
        raise SessionError("game_fault", "最新存档缺少写入回执")
    validate_native(file, session.get("saved_turn", session.get("turn")), expected)
    return file


def progress(state):
    # Ignore only transient entity IDs that the game regenerates on reload.
    board = {k: state.get(k) for k in ("turn", "year", "human", "difficulty", "civ", "reports", "diplomacy", "tiles",
                                       "active_unit", "move_unit")}
    # A changed match preference must not reuse the previous save. Preserve
    # historical digests when the source predates turn_controls.
    if "turn_controls" in state:
        board["turn_controls"] = state["turn_controls"]
    for k in ("cities", "units", "foreign_cities", "foreign_units"):
        board[k] = [{key: value for key, value in row.items() if key != "id"} for row in state.get(k, [])]
    return hashlib.sha256(json.dumps(board, sort_keys=True).encode()).hexdigest()


def pause_record(session, state, head):
    """The first board of the turn is immutable. Pause evidence is separate."""
    data = checkpoint_commit.compressed(state)
    return dict(save=session["latest_save"], turn=state["turn"], instance_id=session["instance_id"], **head,
                snapshot="pauses/" + uuid.uuid4().hex + ".json.gz", sha256=hashlib.sha256(data).hexdigest())


def paused_board(path, session):
    """Check the exact native file, last execution and player evidence before starting a new instance."""
    latest = latest_file(path, session)
    if (session.get("imported") is True and latest.name == "import.SAV" and session.get("turn") is None
            and not session.get("instance_id") and not session.get("identity") and not session.get("segments")
            and session.get("saves") == [latest.name] and "pause" not in session
            and not turn_records.Records(path.resolve(), session).rows):
        return None
    pause = session.get("pause")
    turn = session.get("saved_turn")
    try:
        if (not isinstance(pause, dict) or pause["save"] != latest.name or pause["turn"] != turn
                or pause["instance_id"] != session["instance_id"] or turn != session["turn"]
                or "saved_seq" not in session or "saved_hash" not in session
                or not session.get("saves") or session["saves"][-1] != latest.name
                or not session.get("save_receipts", {}).get(latest.name)
                or not re.fullmatch(r"pauses/[a-f0-9]{32}\.json\.gz", pause["snapshot"])):
            raise ValueError("wrong pause receipt")
        _check_history(path, session, turn)
        original = f"T{turn:04d}.SAV"
        validate_native(path / "saves" / original, turn, session["save_receipts"][original])
        head, changed, pending = turn_records.position(path, session, turn)
        if pending or changed or head != {"seq": pause["seq"], "hash": pause["hash"]}:
            raise ValueError("wrong execution position")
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
        raise SessionError("game_fault", "暂停现场、最新档与执行记录位置无法核实，未尝试其他文件") from exc


def mge_layout(file):
    """Compare the fixed part of one match, excluding its variable unit and city tables."""
    with file.open("rb") as stream:
        header = stream.read(13716)
    if len(header) < 13716 or header[10:12] != b"\x2c\x00":
        return None
    units, cities = struct.unpack_from("<HH", header, 58)
    return {"map": header[13702:13708].hex(), "base_bytes": file.stat().st_size - 32 * units - 88 * cities}


def stage_save(target, turn, guard, reference=None):
    """Require the original game receipt before preparing a publication."""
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
    return temp.name, info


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


def ended_error(session):
    end = session.get("end") or {}
    return SessionError("game_over", "这局已经结束：" + (end.get("reason") or "状态是 ended"), end=end,
                        next="不要在游戏里开新局或读档，请停止操作")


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
    text = (dialog.get("text") or "").strip()
    outcome = terminal.explicit_outcome(dialog)
    if outcome and session.get("record_mode") == "managed":
        if record_check.unresolved(turn_records.Records(path, session).rows):
            raise SessionError("record_error", "明确的游戏结局不能替代未决操作的回执")
    if not outcome and status.get("in_game") and terminal.notice(dialog, session.get("identity")):
        # A notification is evidence of loss, not permission to skip an
        # unresolved write or to click through the next interface.
        rows = turn_records.Records(path, session).rows
        fact = terminal.last_notice(rows, session)
        if not fact or rows[-1]["dialog_id"] != dialog.get("dialog_id") or (
                rows[-1]["dialog"] != {k: v for k, v in dialog.items() if k != "dialog_id"}):
            return None
        if record_check.unresolved(rows):
            raise SessionError("record_error", "终局通知已有记录，原操作仍未核实，保留现场")
        outcome = fact[0]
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
    (path / "snapshots").mkdir(exist_ok=True)
    if any((path / file).exists() for file in checkpoint_commit.snapshot_files(state["turn"])):
        return
    name, blob = checkpoint_commit.snapshot(state, SNAPSHOT_EVERY)
    atomic.replace(path / name, blob)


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
    if state.get("human_turn") is not True:
        raise SessionError("protocol_mismatch", "游戏端未提供玩家行动阶段，请核对 DLL 版本")


def _checkpoint_state(session, expected_turn, *, connect_s=10):
    # The caller's sample can omit tiles. Always request a complete map here.
    state = transact({"op": "snapshot"}, connect_s=connect_s)
    _check_turn(session, state, expected_turn)
    _check_ready(session, state)
    if not complete_snapshot(state):
        raise SessionError("game_fault", "局面字段不完整，不能作为本回合快照")
    return state


def _check_history(path, session, turn):
    """A later board must never fill a missing part of an earlier checkpoint."""
    tag = f"T{turn:04d}"
    recorded = tag + ".SAV" in session.get("save_receipts", {})
    snapshots = path / "snapshots"
    present = [snapshots / (tag + ext) for ext in (".json", ".json.gz") if (snapshots / (tag + ext)).exists()]
    try:
        data = atomic.read(path / "turns.jsonl")
    except FileNotFoundError:
        data = b""
    try:
        rows = [json.loads(line, object_pairs_hook=record_check.archive_object)["turn"] for line in data.splitlines()]
    except (ValueError, KeyError, TypeError) as exc:
        raise SessionError("game_fault", "回合索引损坏，保留现场") from exc
    names = [name for name in session["saves"] if name.startswith("T")]
    if ((data and not data.endswith(b"\n")) or not all(type(t) is int for t in rows)
            or rows != sorted(set(rows)) or names != [f"T{t:04d}.SAV" for t in rows]
            or any(not session["save_receipts"].get(name) for name in names)):
        raise SessionError("game_fault", "回合索引与存档顺序不一致，保留现场")
    if len(present) != int(recorded) or rows.count(turn) != int(recorded) or any(
            p.is_symlink() or not p.is_file() for p in present):
        raise SessionError("game_fault", "回合快照、索引与存档回执不一致，保留现场")
    return data


def pending_read(session, turn, error):
    """Describe a *read* failure only. This is not itself proof of an arrival."""
    result = dict(ok=False, verified=False, pending=True, turn=turn, error=error)
    saved = session.get("saved_turn")
    if (type(saved) is int and session.get("turn") == saved and type(turn) is int and turn == saved + 1
            and session.get("redirected") and session.get("status") == "active"
            and error in ("timeout", "modal_open", "not_your_turn")):
        result.update(stage="pre_save", save_dispatched=False)
    return result


def auto_checkpoint(path, session, state):
    """A managed write may discover a new turn before or after dispatch.

    Never turn a failed save into a failed or replayable game action. Callers
    may handle a pending window, but must wait for a verified baseline before
    dispatching ordinary play. This function is never invoked by a read.
    """
    turn = state.get("turn")
    attempted = False
    io_error = None
    try:
        if session.get("status") != "active":
            raise SessionError("wrong_game", "仅在已核实的活动对局自动存盘")
        _check_turn(session, state)
        require_settled(path)
        if session.get("saved_turn") == turn:
            name = f"T{turn:04d}.SAV"
            if not session.get("save_receipts", {}).get(name) or not (path / "saves" / name).is_file():
                raise SessionError("game_fault", "回合存档或回执已丢失，保留现场")
            return None
        try:
            _check_ready(session, state)
        except SessionError as exc:
            return pending_read(session, turn, exc.response["error"])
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
            attempted = True
            receipt = checkpoint(path, current, expected_turn=turn)
        finally:
            if previous is None:
                os.environ.pop("CIV2_EXPECTED_PID", None)
        session.update(current)
        return receipt
    except SessionError as exc:
        error = exc.response["error"]
        if exc.response.get("stage") == "pre_save" and exc.response.get("save_dispatched") is False:
            return pending_read(session, turn, error)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, GamePathError) as exc:
        error = "game_fault"
        if isinstance(exc, OSError):
            io_error = dict(errno=exc.errno, winerror=getattr(exc, "winerror", None))
    result = dict(ok=False, verified=False, pending=True, turn=turn, error=error)
    if attempted:
        result.update(stage="save_attempt", save_dispatched=None)
    if io_error:
        result["io_error"] = io_error
    return result


def _read_checkpoint(path, session, expected_turn):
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
    return _checkpoint_state(session, expected_turn)


def checkpoint(path=None, session=None, *, pause=False, expected_turn=None):
    """Save this turn into saves/ through the game's menu, one line in
    turns.jsonl, a visible snapshot every turn. The first time, the save is also
    loaded back: the game then writes its own autosaves into saves/ too.
    Refused when the game holds another match or an earlier turn."""
    since = time.monotonic()
    if path is None:
        path, session = require_active()
    if session.get("status") == "ended":
        raise ended_error(session)
    if session.get("status") != "active":
        raise SessionError("wrong_game", "对局进度待核实，不能存盘")
    path = path.resolve()
    pending_commit = has_checkpoint(path)
    if pending_commit and expected_turn is None:
        raise SessionError("game_fault", "存盘待核实，须指定原局、实例和回合")
    try:
        state = _read_checkpoint(path, session, expected_turn)
    except SessionError as exc:
        # An older writer may have dispatched already, even if this read fails.
        if not pending_commit:
            exc.response.update(stage="pre_save", save_dispatched=False)
        raise
    turn = state["turn"]
    pid = session.get("game_pid")

    def guard():
        active, current = require_active(session["id"], session["instance_id"])
        if active != path or current != session:
            raise SessionError("wrong_game", "存盘期间活动记录变化，停止提交")

    guard()
    if pending_commit and (path.parent / (".turn-" + path.name + ".pending")).exists():
        raise SessionError("record_error", "执行记录与存盘均待核实，停止提交")
    head, changed, pending = turn_records.position(path, session, turn)
    if pending:
        raise SessionError("record_error", "操作结果未核实，保留现场", pending_records=len(pending))
    if pending_commit:
        data = checkpoint_commit.prepared(path)
        if data["pause"] and not pause:
            raise SessionError("game_fault", "上次暂停尚未完成，须核对原收尾请求")
        checkpoint_commit.publish(path, data, head, state, recovering=True)
        session.update(data["session"])
        if data["pause"] or not pause:
            return data["result"]
        # A confirmed turn save may be used by a separately authorized close.
        # Recompute the position so it cannot trigger a duplicate pause SAV.
        head, changed, pending = turn_records.position(path, session, turn)
        if pending or changed or session.get("saved_progress") != progress(state):
            raise SessionError("record_error", "核实已有存档后现场已变化，停止收尾")
    prior = _check_history(path, session, turn)
    result = {"ok": True, "turn": turn, "year": state.get("year"),
              "id": session["id"], "instance_id": session["instance_id"], "game_pid": pid}
    candidate = deepcopy(session)
    target = path / "saves" / f"T{turn:04d}.SAV"
    result["saved"] = None
    receipts = candidate.setdefault("save_receipts", {})
    new_turn = target.name not in receipts
    if not target.exists() and (not new_turn or target.name in candidate.get("saves", [])):
        raise SessionError("game_fault", "已记录的回合文件缺失，未覆盖")
    if target.exists():
        if not receipts.get(target.name):
            raise SessionError("game_fault", "已有未确认的回合文件，保留现场供核对")
        validate_native(target, turn, receipts[target.name])
        if turn == session.get("turn") and session.get("latest_save"):
            target = latest_file(path, session)
        if pause and (changed or session.get("saved_progress") != progress(state)):
            target = path / "saves" / f"P{turn:04d}.SAV"
            if target.exists() or target.name in receipts:
                target = target.with_name(f"P{turn:04d}-{uuid.uuid4().hex[:8]}.SAV")
                if target.exists() or target.name in receipts:
                    raise SessionError("game_fault", "暂停档同名冲突，未覆盖")
        if not pause:
            return dict(result, latest_save=target.name, verified=True)

    intent = checkpoint_commit.begin(path, session, turn, head, pause, prior)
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
        # Civ2 may reassign unit/city IDs during load.
        guard()
        state = _checkpoint_state(session, turn)
        result["year"] = state.get("year")
        candidate["save_layout"] = mge_layout(start)
        candidate["redirected"] = True
        candidate["root_files"] = reconcile(path, candidate, restore_dat=False, guard=guard)
        result.update(redirected=True, root_files=candidate["root_files"])
    staged = None
    if new_turn or target.name not in receipts:
        staged, receipts[target.name] = stage_save(target, turn, guard, candidate.get("save_layout"))
        candidate.setdefault("saves", []).append(target.name)
        candidate.update(saved_progress=progress(state), saved_seq=head["seq"], saved_hash=head["hash"])
        result["saved"] = target.name
    guard()
    candidate.update(turn=turn, year=state.get("year"), saved_turn=turn, saved_year=state.get("year"),
                     latest_save=target.name, updated=now())
    if pause:
        candidate["pause"] = pause_record(candidate, state, head)
        result.update(record_seq=head["seq"], pause_verified=True)
    result.update(latest_save=target.name, verified=True)
    row = turn_line(state) if new_turn else None
    data = checkpoint_commit.prepare(path, intent, candidate, state, staged, row, result)
    try:
        checkpoint_commit.publish(path, data, head, state)
    except OSError as exc:
        # One bounded second chance while the original writer still owns the
        # turn. Leave ample room inside the gateway's 120s checkpoint budget.
        # Never recurse into checkpoint or issue another save, load or action.
        if not atomic.sharing_error(exc) or time.monotonic() - since >= 90:
            raise
        if (checkpoint_commit.prepared(path) != data or
                (path.parent / (".turn-" + path.name + ".pending")).exists()):
            raise
        live = _checkpoint_state(session, turn, connect_s=1)
        current, _, pending = turn_records.position(path, session, turn)
        if current != head or pending:
            raise
        checkpoint_commit.publish(path, data, current, live, recovering=True)
    session.update(candidate)
    return result
