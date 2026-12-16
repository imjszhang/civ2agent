#!/usr/bin/env python3
"""Agent-owned games of Civilization II, each in its own folder.

A game folder (games/<id>/, not in git) keeps everything about one game: the
user's request and the settings chosen at the start, the agent's notes, every
command it ran, a line per turn, state snapshots and the saves. Any game can be
resumed from its folder.

    civ2session.py new --spec spec.json [--title T] [--request TEXT] [--guide jin-yuan]
    civ2session.py new --request TEXT [--guide jin-yuan]   # the agent writes spec.json, then: setup
    civ2session.py setup DIR
    civ2session.py checkpoint                  # verify or explicitly save the current turn
    civ2session.py resume DIR [--guide jin-yuan]
    civ2session.py close [--expected-dir DIR] [--status paused|ended] [--keep-running]
    civ2session.py recover-exited --expected-id ID --expected-instance INSTANCE
    civ2session.py status [DIR | --recovery]
    civ2session.py list

Like civ2ctl.py, every call prints one JSON line with "ok". Everything in the
game is done through civ2ctl's player actions; the settings are chosen in the
game's own start dialogs and saving goes through its menu, so the screen shows
it all. The user's files in the game folder (saves, CIV2.DAT, HALLFAME.DAT)
are backed up before a game starts and put back when it closes.
"""
import argparse
import json
import os
import shutil
import sys
from contextlib import contextmanager
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

sys.path.insert(0, str(Path(__file__).resolve().parent))

from civ2lib.board import complete_snapshot, continuation_state, without_lease
from civ2lib import record_check, turn_records
from civ2lib.config import active_session, games_dir
from civ2lib.dialogs import game_pid, game_running, load_game, quit_game, to_main_menu
from civ2lib.desktop import writer_guard
from civ2lib.pipe import exit_code, fail, transact
from civ2lib.registry import (
    GUIDE_REGISTRY, PLAYBOOK, chosen_guide, chosen_rule, identity, identity_of, guide_record, load_guides, load_rules,
    place_guide, place_rules, read_spec, rule_record, rule_state, same_identity, use_rule, write_brief,
    write_rule_text,
)
from civ2lib.saves import (
    archive_strategy, auto_checkpoint, check_same_game, checkpoint, latest_file, note_game_over, paused_board, prune,
)
from civ2lib.preservation import backup, reconcile, verify_backup
from civ2lib.screen import (
    NOTES_SEED, city_names, diplomacy_text, government_text, live_screen, rate_text,
    saved_screen_lines, screen_lines, year_text,
)
from civ2lib.setup_flow import after_start, autosave_prefix, check_spec, drive_setup, ensure_menu, pick
from civ2lib.store import (
    SessionError, append_jsonl, live_lock, load, lock_path, new_id, now, read_jsonl,
    locked_session, require_active, save, session_dir, started, take_lock, write_json,
)

def cmd_new(args):
    if args.spec is None and not args.request:
        raise SessionError("usage", "new 需要 --spec 或 --request")
    mode = args.record_mode
    if mode:
        if any(arg is not None for arg in (args.guide, args.rule, args.request)):
            raise SessionError("usage", "v2 对局只接受游戏配置，私人资料由玩家保存")
    else:
        guide = chosen_guide(args.guide)
        rule = chosen_rule(args.rule)
    spec = read_spec(args.spec) if args.spec is not None else None
    if spec is not None:
        check_spec(spec)
    active = live_lock()
    if active:
        raise SessionError("illegal", f"游戏局 {active.get('id')} 还在进行，先 close")
    title = args.title or (spec or {}).get("title") or (args.request or "")[:30] or "文明 II"
    sid = new_id(args.id or (spec or {}).get("id"))
    path = games_dir() / sid
    path.mkdir(parents=True, exist_ok=False)
    (path / "saves").mkdir()
    session = {"id": sid, "title": title, "created": now(), "updated": now(), "status": "setup",
               "spec": spec, "setup": [], "identity": None, "prefix": None,
               "redirected": False, "saves": [], "turn": None, "year": None, "latest_save": None,
               "segments": 0, "exe_hash": None, "lifecycle": 1}
    if mode:
        session.update(turn_records=2, record_mode=mode)
        (path / record_check.EXECUTIONS).mkdir()
        write_json(path / record_check.EXECUTION_HEAD, {"seq": 0, "hash": ""})
    else:
        session.update(turn_records=1, request=args.request, guide=guide, rule=rule)
        (path / "agent").mkdir()
        (path / "agent" / "notes.md").write_text(NOTES_SEED, encoding="utf-8")
    save(path, session)
    if not mode:
        write_brief(path, session)
        place_guide(path / "agent", session)
        if rule:
            shutil.copy2(rule_record(rule)["path"], path / "agent" / "rule.md")
    if spec is None:
        return {"ok": True, "dir": str(path), "id": sid, "status": "setup",
                "next": f"按用户的要求写 {path / 'spec.json'}，再运行 civ2session.py setup {path}"}
    write_json(path / "spec.json", spec)
    return setup(path)


@contextmanager
def report_active_on_error(path, session):
    """Only failures after taking this match's lock can ask the caller to close it."""
    try:
        yield
    except Exception as exc:
        active = active_session()
        if not active or Path(active["dir"]).resolve() != path.resolve() or \
                active.get("instance_id") != session.get("instance_id"):
            raise
        owner = dict(dir=str(path), active=True, id=session["id"], instance_id=session["instance_id"],
                     game_pid=session.get("game_pid"))
        if isinstance(exc, SessionError):
            exc.response.update(owner)
            raise
        raise SessionError("cli_fault", f"{type(exc).__name__}: {exc}", **owner) from exc


def begin_instance(path, session):
    """Reserve the game before copying anything. No game command until backup is verified."""
    run = take_lock(path, session)
    session.pop("game_pid", None)
    session.pop("backup_sha256", None)
    try:
        files = backup(path, session)
        save(path, session)
        return files
    except Exception:
        # No game action has been issued. Only release our own still-unchanged reservation.
        if live_lock() == run:
            lock_path().unlink()
        raise


def bind_process(session, status, *, starting=False):
    """Use the PID reported by the live pipe, not a cached process from an earlier run."""
    pid = status.get("game_pid")
    if not status.get("ok") or type(pid) is not int or pid <= 0:
        raise SessionError("game_fault", "无法核实游戏进程")
    if not starting and pid != session.get("game_pid"):
        raise SessionError("wrong_game", "游戏进程已改变，停止操作")
    session["game_pid"] = pid
    os.environ["CIV2_EXPECTED_PID"] = str(pid)


def setup(path):
    """Start the game by spec.json. Run again after answering a start dialog
    the spec did not cover: it goes on from the dialog on screen."""
    session = load(path)
    if session["status"] not in ("setup", "starting", "failed"):
        raise SessionError("illegal", f"这局的状态是 {session['status']}，不能再开局；继续玩用 resume")
    spec_file = path / "spec.json"
    if not spec_file.is_file():
        raise SessionError("usage", f"没有 {spec_file}")
    spec = read_spec(str(spec_file))
    check_spec(spec)
    active = live_lock()
    own = bool(active and Path(active["dir"]).resolve() == path)
    if active and not own:
        raise SessionError("illegal", f"游戏局 {active.get('id')} 还在进行，先 close")
    status = transact({"op": "hello"}, connect_s=2)
    if status.get("error") == "timeout":
        status = transact({"op": "hello"}, connect_s=10)
        if status.get("error") == "timeout":
            raise SessionError("timeout", status.get("reason", "游戏在运行，但一直没有回答"), status=status, dispatched=False)
    if not own and status.get("ok") and status.get("in_game"):
        raise SessionError("illegal", "游戏里正在进行另一局；先保存并离开那一局")
    if status.get("error") in ("version_mismatch", "unsupported_limits", "protocol_mismatch"):
        raise SessionError(status["error"], status.get("reason", "游戏和 civ2agent 不匹配"), status=status)
    steps = list(session.get("setup") or []) if own else []
    if own:
        locked_session(active, path)
        verify_backup(path, session)
        bind_process(session, status)
        files = None
    else:
        if not status.get("ok") and (status.get("error") != "not_connected" or game_running() is not False):
            raise SessionError("not_connected", "无法确认进程已退出，不启动游戏", dispatched=False)
        files = begin_instance(path, session)
    with report_active_on_error(path, session):
        session.update(spec=spec, status="starting", updated=now())
        save(path, session)
        if session.get("turn_records") != 2:
            write_brief(path, session)
        try:
            if not own:
                ensure_menu()
                status = transact({"op": "hello"}, connect_s=10)
                bind_process(session, status, starting=True)
                save(path, session)
            if not status.get("in_game"):
                drive_setup(spec, steps)
            waiting = after_start(steps)
            who = identity()
            status = transact({"op": "hello"})
            bind_process(session, status)
            session.update(setup=steps, identity=who, prefix=autosave_prefix(who.get("leader")), status="active",
                           exe_hash=status.get("exe_hash"), updated=now())
            save(path, session)
        except Exception as exc:
            reason = exc.response.get("reason") if isinstance(exc, SessionError) else f"{type(exc).__name__}: {exc}"
            session.update(status="failed", setup=steps, error=reason, updated=now())
            save(path, session)
            if isinstance(exc, SessionError):
                exc.response.update(status="failed",
                                    next=f"用 civ2py respond 回答屏幕上的对话框，再运行 setup {path} 接着开局；"
                                         "放弃这局用 civ2session.py close")
            raise
        result = {"ok": True, "dir": str(path), "id": session["id"], "status": "active", "identity": who,
                  "setup": steps, "backup": files, "instance_id": session["instance_id"], "game_pid": session["game_pid"]}
        if waiting:
            result["dialog"] = waiting
            if session.get("turn_records") in (1, 2):
                state = transact({"op": "snapshot", "tiles": False})
                bind_process(session, state)
                check_same_game(session, state)
                if type(state.get("turn")) is not int or not state.get("in_game"):
                    raise SessionError("game_fault", "开局后无法核实当前回合")
                session.update(turn=state["turn"], year=state.get("year"))
                save(path, session)
                result["checkpoint"] = {"ok": False, "pending": True, "verified": False,
                                        "turn": state["turn"], "error": "modal_open"}
                result["next"] = "先核对并回答开局对话框，窗口关闭后将自动存盘"
            else:
                result["next"] = "回答这个对话框，再运行 civ2session.py checkpoint"
        else:
            result["checkpoint"] = checkpoint(path, session)
        result.update(turn=session.get("turn"), year=session.get("year"), player_view=status.get("player_view"))
        return result


def cmd_setup(args):
    return setup(session_dir(args.dir))


def same_game(session):
    return same_identity(identity(), session.get("identity") or {})


def load_latest(path):
    target = latest_file(path, load(path))
    result = load_game(target)
    if not result.get("ok") or result.get("file") != str(target):
        raise SessionError("game_fault", "最新存档读取失败，保留现场，未尝试其他文件", last=result)
    return result


def cmd_resume(args):
    path = session_dir(args.dir)
    session = load(path)
    if session.get("turn_records") == 2 and (args.guide or args.rule):
        raise SessionError("usage", "v2 续玩不接收攻略和法则")
    if args.guide:
        chosen_guide(args.guide)
    if args.rule:
        chosen_rule(args.rule)
    if session.get("review_only"):
        raise SessionError("illegal", "复盘包无法续玩")
    if session["status"] in ("setup", "starting", "failed"):
        raise SessionError("illegal", "这局还没开局成功；用 setup")
    if session["status"] == "ended":
        reason = (session.get("end") or {}).get("reason")
        raise SessionError("illegal", "这局已经结束" + (f"：{reason}" if reason else ""))
    if session.get("progress_gap") or session["status"] not in ("active", "paused"):
        raise SessionError("illegal", "对局进度待核实，不能自动接续", progress_gap=True)
    active = live_lock()
    if active and Path(active["dir"]).resolve() != path:
        raise SessionError("illegal", f"游戏局 {active.get('id')} 还在进行，先 close")
    status = transact({"op": "hello"}, connect_s=2)
    attached = bool(status.get("ok") and status.get("in_game"))
    if attached and (not active or not session.get("identity") or not same_game(session)):
        raise SessionError("illegal", "无法确认当前游戏归属，先保存并离开那一局")
    expected_board = None
    if active:
        locked_session(active, path)
        if not attached or session["status"] != "active":
            raise SessionError("illegal", "仍有活动锁，先核实并收尾，不能直接重载")
        bind_process(session, status)
    else:
        if session.get("turn_records") in (1, 2) and session["status"] != "paused":
            raise SessionError("illegal", "活动局缺少对应的锁，不能回退到存档")
        expected_board = paused_board(path, session)
        if not status.get("ok") and (status.get("error") != "not_connected" or game_running() is not False):
            raise SessionError("not_connected", "无法确认进程已退出，不启动游戏", dispatched=False)
    if args.guide:
        shutil.copy2(guide_record(args.guide)["path"], path / "agent" / "guide.md")
        session.update(guide=args.guide, updated=now())
        save(path, session)
        write_brief(path, session)
    if args.rule:
        use_rule(path, session, args.rule)
        session = load(path)
    files = None if active else begin_instance(path, session)
    with report_active_on_error(path, session):
        session.update(status="resuming" if expected_board is not None else "active", updated=now())
        save(path, session)
        loaded = None
        if not attached:
            ensure_menu()
            bind_process(session, transact({"op": "hello"}), starting=True)
            save(path, session)
            loaded = load_latest(path)
            if not same_game(session):
                raise SessionError("game_fault", "读进来的不是这一局", identity=identity())
        state = transact({"op": "snapshot"}, connect_s=10)
        if not state.get("ok"):
            raise SessionError(state.get("error", "game_fault"), state.get("reason", "续玩时读不到局面"))
        if not state.get("in_game"):
            raise SessionError("not_in_game", "续玩时游戏不在对局中")
        turn = state.get("turn")
        if type(turn) is not int or turn < 0:
            raise SessionError("game_fault", "续玩时无法确认当前回合")
        if not session.get("identity") and not attached:
            session["identity"] = identity_of(state)
            session["prefix"] = autosave_prefix(session["identity"].get("leader"))
        bind_process(session, state)
        check_same_game(session, state)
        if loaded and session.get("turn") is not None and session["turn"] != turn:
            raise SessionError("wrong_game", "重载回合与存档不符")
        if session.get("turn_records") in (1, 2):
            head, _, pending = turn_records.position(path, session, turn)
            if pending:
                raise SessionError("record_error", "操作未核实，禁止重新接手", pending_records=len(pending))
        if expected_board is not None:
            latest_file(path, session)
            try:
                matches = (complete_snapshot(state) and continuation_state(state) == expected_board
                           and head == {k: session["pause"][k] for k in ("seq", "hash")})
            except (ValueError, KeyError, TypeError):
                matches = False
            if not matches:
                raise SessionError("wrong_game", "重读局面与暂停时不一致，保留现场，停止派发", pause_verified=False)
            session.update(status="active", updated=now())
            save(path, session)
        if attached and session.get("latest_save"):
            session.setdefault("saved_turn", session.get("turn"))
            session.setdefault("saved_year", session.get("year"))
        result = {"ok": True, "dir": str(path), "id": session["id"], "turn": turn, "year": state.get("year"),
                  "game_pid": session["game_pid"], "instance_id": session["instance_id"],
                  "player_view": state.get("player_view"), "attached": attached, "loaded": (loaded or {}).get("file"), "backup": files, "dialog": state.get("dialog")}
        if session.get("turn_records") in (1, 2):
            result["record_seq"] = head["seq"]
        if expected_board is not None:
            result.update(pause_verified=True, latest_save=session["latest_save"])
        receipt = auto_checkpoint(path, session, state)
        if receipt:
            # Until a blocked turn is saved, leave the durable turn pointing
            # to the last verified save. The response reports the live turn.
            result["checkpoint"] = receipt
        else:
            session.update(turn=turn, year=state.get("year"), updated=now())
            save(path, session)
        return result


def cmd_checkpoint(args):
    path, session = require_active(args.expected_id, args.expected_instance)
    if session.get("game_pid"):
        os.environ["CIV2_EXPECTED_PID"] = str(session["game_pid"])
    if session.get("turn_records") in (1, 2):
        with turn_records.reserve(path, session) as current:
            return dict(checkpoint(path, current, expected_turn=args.expected_turn), dir=str(path))
    return dict(checkpoint(path, session, expected_turn=args.expected_turn), dir=str(path))


def recovery_status():
    """Never infer process exit from a missing game pipe."""
    active = live_lock()
    session = locked_session(active, Path(active["dir"]).resolve()) if active else {}
    hello = transact({"op": "hello"}, connect_s=2)
    if active and hello.get("ok") and isinstance(hello.get("in_game"), bool):
        bind_process(session, hello)
        game = {"running": True, "in_game": hello["in_game"], "dialog_open": hello.get("dialog_open")}
    elif hello.get("error") == "not_connected" and game_running() is False:
        game = {"running": False, "in_game": False, "process_exited": True}
    else:
        raise SessionError("not_connected", "游戏仍在运行或无法确认现场，保持暂停")
    if live_lock() != active:
        raise SessionError("wrong_game", "核对时游戏局的锁已变更")
    keys = ("id", "instance_id", "game_pid", "turn", "identity", "status")
    return {"ok": True, "active": bool(active), "game": game,
            "session": {key: session.get(key) for key in keys} if active else None}


def close_locked(args, path, active, session, result):
    recover = args.cmd == "recover-exited"

    def guard():
        if live_lock() != active:
            raise SessionError("wrong_game", "收尾时活动锁已更换，停止收尾")
        locked_session(active, path)

    def exited_guard():
        guard()
        if game_running() is not False:
            raise SessionError("game_fault", "无法确认进程已退出，保留备份和锁")

    # Check identity, lock and backup *before* any operation that could discard progress.
    guard()
    running = game_running()
    if running is None:
        raise SessionError("game_fault", "无法确认游戏进程，停止收尾")
    if args.keep_running and not running:
        raise SessionError("illegal", "进程已退出，无法保留运行，请单独核对并恢复文件")
    if recover and running:
        raise SessionError("illegal", "游戏仍在运行，不恢复文件")
    interrupted = "process_exited"
    if running:
        status = transact({"op": "hello"}, connect_s=3)
        if not status.get("ok") or not isinstance(status.get("in_game"), bool):
            raise SessionError("game_fault", "无法确认游戏里的对局，停止收尾")
        bind_process(session, status)
        if status["in_game"]:
            if not session.get("identity"):
                raise SessionError("illegal", "这局尚未记录文明和领袖，不退出未知对局")
            state = transact({"op": "snapshot"}, connect_s=3)
            if not state.get("ok") or not state.get("in_game"):
                raise SessionError("game_fault", "无法核实收尾前的游戏现场")
            bind_process(session, state)
            check_same_game(session, state)
            if args.expected_turn is not None and state.get("turn") != args.expected_turn:
                raise SessionError("wrong_game", "现场回合与预期不符，停止收尾")
        elif args.expected_turn is not None:
            raise SessionError("wrong_game", "未在预期回合中，停止收尾")
        else:
            interrupted = "menu"
        verify_backup(path, session)
        if status.get("dialog_open"):
            note_game_over(path, session, status)
        if status["in_game"] and session["status"] != "ended":
            guard()
            if session["status"] != "active":
                raise SessionError("wrong_game", "进度尚未确认，保留现场")
            if session.get("turn_records") in (1, 2):
                _, _, pending = turn_records.position(path, session, state["turn"])
                if pending:
                    raise SessionError("record_error", "操作未核实，保留现场", pending_records=len(pending))
            else:
                # Managed games must answer prompts explicitly via a recorded action.
                dismissed = []
                after_start(dismissed, settle_s=10)
                if dismissed:
                    result["dismissed"] = dismissed
            guard()
            receipt = checkpoint(path, session, pause=True, expected_turn=state["turn"])
            if not receipt.get("verified"):
                raise SessionError("game_fault", "尚未确认暂停存盘")
            result.update(checkpoint=receipt, saved=True, latest_save=receipt["latest_save"], turn=receipt["turn"])
            if session.get("turn_records") in (1, 2):
                paused_board(path, session)
                result.update(pause_verified=True, record_seq=session["pause"]["seq"])
        if args.keep_running:
            # The installation still belongs to this live game, including its DAT backups.
            guard()
            turn_records.finish(path, session, result, reserved=True)
            result.update(ok=True, active=True)
            return result
        guard()
        if result.get("pause_verified"):
            # A crash between process exit and restoring the install may be
            # recovered only against this exact pause, never an older receipt.
            session.update(status="closing", updated=now())
            save(path, session)
        result["quit"] = quit_game(exit_program=True)
        if not result["quit"].get("ok") and game_running() is not False:
            raise SessionError("illegal", "游戏没有退出，保留备份和锁")
    else:
        if args.expected_turn is not None and session.get("turn") != args.expected_turn:
            raise SessionError("wrong_game", "最后记录的回合与预期不符")
        status = transact({"op": "hello"}, connect_s=2)
        if status.get("error") != "not_connected":
            raise SessionError("game_fault", "进程与管道状态不一致，停止恢复")

    exited_guard()
    result["exited"] = True
    completed = session["status"] == "paused" and session.get("restored_instance") == active["instance_id"]
    if (session["status"] == "closing" or completed) and session.get("turn_records") in (1, 2):
        try:
            paused_board(path, session)
            result.update(saved=True, pause_verified=True, record_seq=session["pause"]["seq"])
        except SessionError:
            if not recover:
                raise
            result.update(saved=False, record_error="pause_unverified")
    if session.get("latest_save"):
        try:
            latest_file(path, session)
            result["latest_save"] = session["latest_save"]
        except SessionError:
            if not recover:
                raise
            result.update(saved=False, record_error="save_unverified")
        # Attaching can observe a turn past the last completed save. A crashed game
        # may only promise that verified file, never the last in-memory observation.
        if result["latest_save"] and session.get("saved_turn") is not None:
            if session["turn"] != session["saved_turn"]:
                session["observed_turn"] = session["turn"]
                result["observed_turn"] = session["turn"]
            session.update(turn=session["saved_turn"], year=session.get("saved_year"))
            result["turn"] = session["turn"]
    result["files"] = reconcile(path, session, restore_dat=True, guard=exited_guard)
    if not result["files"].get("verified"):
        raise SessionError("game_fault", "未确认文件恢复完成")
    result["restored"] = True
    exited_guard()
    turn_records.finish(path, session, result, reserved=True)
    got_going = session["status"] not in ("setup", "starting", "failed")
    final = "ended" if session["status"] == "ended" else args.status if got_going else "failed"
    if got_going and session["status"] != "ended" and (not result["saved"] or result.get("record_error")):
        final = "interrupted"
        reason = result.get("record_error") or session.get("interruption") or interrupted
        session.update(progress_gap=True, interruption=reason)
        result.update(progress_gap=True, interruption=reason)
    if session.get("outcome"):
        result["outcome"] = session["outcome"]
    session.update(status=final, closed=now(), updated=now(), restored_instance=active["instance_id"])
    save(path, session)
    exited_guard()
    lock_path().unlink()
    result.update(ok=True, active=False, unlocked=True, status=final)
    return result


def cmd_close(args):
    active = live_lock()
    if not active:
        if args.cmd == "recover-exited":
            path = (games_dir() / args.expected_id).resolve()
            if path.parent == games_dir().resolve() and path.name == args.expected_id and (path / "session.json").is_file():
                session = load(path)
                if args.expected_instance and session.get("restored_instance") == session.get("instance_id") == args.expected_instance:
                    latest = session.get("latest_save")
                    if latest and session.get("interruption") == "save_unverified":
                        latest = None
                    elif latest:
                        latest_file(path, session)
                    return dict(ok=True, id=args.expected_id, instance_id=args.expected_instance, already_recovered=True,
                                saved=False, exited=True, restored=True, unlocked=True, latest_save=latest,
                                status=session["status"], progress_gap=bool(session.get("progress_gap")))
        raise SessionError("illegal", "没有进行中的游戏局")
    path = Path(active["dir"]).resolve()
    if args.expected_dir is not None and path != Path(args.expected_dir).resolve():
        raise SessionError("illegal", "进行中的游戏局不是指定的这一局，拒绝收尾")
    _, session = require_active(args.expected_id, args.expected_instance)
    if active != live_lock():
        raise SessionError("wrong_game", "核实时活动锁已更换")
    result = dict(id=session["id"], instance_id=session["instance_id"], game_pid=session.get("game_pid"),
                  turn=session.get("turn"), dir=str(path), saved=False, exited=False, restored=False,
                  unlocked=False, latest_save=None)
    try:
        if session.get("turn_records") in (1, 2):
            with turn_records.reserve(path, session, closing=True) as current:
                return close_locked(args, path, active, current, result)
        return close_locked(args, path, active, session, result)
    except SessionError as exc:
        exc.response.update(result)
        raise
    except (OSError, ValueError) as exc:
        raise SessionError("game_fault", "文件操作失败，保留锁和恢复依据", **result) from exc


def cmd_status(args):
    if args.recovery:
        return recovery_status()
    active = live_lock()
    if args.dir:
        path = session_dir(args.dir)
    elif active:
        path = Path(active["dir"]).resolve()
    else:
        raise SessionError("illegal", "没有进行中的游戏局；给出目录")
    is_active = bool(active and Path(active["dir"]).resolve() == path)
    result = {"ok": True, "dir": str(path), "active": is_active, "session": load(path),
              "recent_turns": read_jsonl(path / "turns.jsonl")[-5:]}
    if is_active:
        live = recovery_status()
        if live["session"] is None or live["session"]["instance_id"] != result["session"].get("instance_id"):
            raise SessionError("wrong_game", "核对时活动局已变更")
        result["game"] = live["game"]
    return result


def cmd_list(args):
    active = active_session()
    root = games_dir()
    games = []
    for folder in sorted(root.iterdir()) if root.is_dir() else []:
        try:
            s = load(folder)
        except (OSError, ValueError):
            continue
        games.append({"review_only": bool(s.get("review_only")), "id": s.get("id"), "title": s.get("title"), "status": s.get("status"), "turn": s.get("turn"),
                      "year": s.get("year"), "civ": (s.get("identity") or {}).get("civ"), "dir": str(folder),
                      "active": bool(active and Path(active["dir"]).resolve() == folder.resolve())})
        if s.get("turn_records") == 2:
            games[-1].update(turn_records=2, record_mode=s["record_mode"])
    return {"ok": True, "games": games}


def cmd_context(args):
    """The agent's folder for one stretch of play: the playbook, the
    brief, and context.md with where the game stands and this stretch's goal."""
    path = session_dir(args.dir)
    session = load(path)
    if session.get("turn_records") == 2:
        return dict(ok=True, **{k: session.get(k) for k in ("id", "status", "turn", "year", "latest_save")})
    lock = active_session()
    status = None
    if lock and Path(lock["dir"]).resolve() == path and started(session) and session["status"] != "ended":
        status = transact({"op": "hello"}, connect_s=2)
        note_game_over(path, session, status)
    agent = path / "agent"
    agent.mkdir(exist_ok=True)
    if PLAYBOOK.is_file():
        shutil.copy2(PLAYBOOK, agent / "playbook.md")
    place_guide(agent, session)
    place_rules(agent, session)
    shutil.copy2(path / "brief.md", agent / "brief.md")
    if not (agent / "notes.md").exists():
        (agent / "notes.md").write_text(NOTES_SEED, encoding="utf-8")
    who = session.get("identity") or {}
    lines = ["# 这一段", "", args.goal or "继续玩。", "", "# 这一局", "",
             f"- 目录：{path}", f"- 状态：{session['status']}",
             f"- 文明：{who.get('civ') or '-'}，领袖：{who.get('leader') or '-'}，难度：{who.get('difficulty', '-')}",
             f"- 现在：第 {session.get('turn') or '-'} 回合，{year_text(session.get('year'))}",
             f"- 最近的存档：{session.get('latest_save') or '-'}", ""]
    if session["status"] == "failed" and session.get("error"):
        lines[-1:-1] = [f"- 开局停在：{session['error']}"]
    if session["status"] == "ended" and session.get("end"):
        lines[-1:-1] = [f"- 结局：{session['end'].get('reason')}"]
    recent = read_jsonl(path / "turns.jsonl")[-8:]
    shown = live_screen(status)
    lines += screen_lines(shown) if shown else saved_screen_lines(recent[-1] if recent else None)
    if recent:
        lines += ["# 最近几回合", "",
                  "| 回合 | 年份 | 金币 | 税/科/奢 | 政体 | 研究 | 单位 | 城市 |",
                  "|---|---|---|---|---|---|---|---|"]
        for t in recent:
            rates = f"{rate_text(t.get('tax'))}/{rate_text(t.get('science'))}/{rate_text(t.get('lux'))}"
            lines.append(f"| {t.get('turn')} | {year_text(t.get('year'))} | {t.get('gold')} | {rates} | "
                         f"{government_text(t.get('government'))} | {t.get('research') or '-'} | "
                         f"{t.get('units') if t.get('units') is not None else '-'} | {city_names(t.get('cities'))} |")
        lines.append("")
        if shown and recent[-1].get("diplomacy"):
            lines += ["存档时外交：" + "；".join(diplomacy_text(row) for row in recent[-1]["diplomacy"]), ""]
    runs = read_jsonl(path / "runs.jsonl")[-3:]
    if runs:
        lines += ["# 前几段", ""]
        for r in runs:
            lines.append(f"- 第 {r.get('segment')} 段（{r.get('target')}）：{r.get('status')}，"
                         f"回合 {r.get('turn_before')} → {r.get('turn_after')}。{(r.get('summary') or '').strip()[:200]}")
        lines.append("")
    (agent / "context.md").write_text("\n".join(lines), encoding="utf-8")
    return {"ok": True, "dir": str(path), "workspace": str(agent), "status": session["status"],
            "turn": session.get("turn"), "year": session.get("year"), "segments": session.get("segments", 0)}


def cmd_record_run(args):
    path = session_dir(args.dir)
    record = json.loads(args.json)
    if not isinstance(record, dict):
        raise SessionError("usage", "record-run 的参数必须是 JSON 对象")
    session = load(path)
    if session.get("turn_records") == 2:
        raise SessionError("usage", "v2 对局的运行笔记由玩家保存")
    record.setdefault("time", now())
    append_jsonl(path / "runs.jsonl", record)
    session["segments"] = session.get("segments", 0) + 1
    session["last_run"] = {k: record.get(k) for k in ("segment", "target", "status", "turn_after")}
    session["updated"] = now()
    save(path, session)
    return {"ok": True, "segments": session["segments"]}


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise SessionError("usage", message)


def cmd_rules(_args):
    rules = load_rules()
    return {"ok": True, "rules": [
        {"name": name, "title": item["title"], "file": item["file"]} for name, item in rules.items()
    ]}


def cmd_rule(args):
    """Read or replace this game's rule.md. Replacing keeps the previous text."""
    path = session_dir(args.dir) if args.dir else None
    if path is None:
        active = active_session()
        if not active:
            raise SessionError("usage", "没有正在进行的局")
        path = Path(active["dir"])
    session = load(path)
    if session.get("turn_records") == 2:
        raise SessionError("usage", "v2 对局的策略法则由玩家保存")
    if args.use:
        return use_rule(path, session, args.use)
    if args.file or args.text == "-":
        text = sys.stdin.read() if args.text == "-" else Path(args.file).read_text(encoding="utf-8")
        written = write_rule_text(path, text)
        session = load(path)
        session["updated"] = now()
        save(path, session)
        state = rule_state(path, session)
        state.update(changed=written["changed"], archived=written["archived"])
        return state
    version = None
    if args.version:
        try:
            version = int(args.version)
        except ValueError:
            raise SessionError("usage", "版本须是数字")
    return rule_state(path, session, version)


def cmd_guides(_args):
    """Registered guides whose markdown is on disk; only those can be chosen."""
    guides = load_guides()
    return {"ok": True, "guides": [
        {"name": name, "title": item["title"], "file": item["file"]}
        for name, item in guides.items() if item["path"].is_file()
    ]}


def expect(parser, required=False):
    parser.add_argument("--expected-id", required=required)
    parser.add_argument("--expected-instance", required=required)
    parser.add_argument("--expected-turn", type=int)


def build_parser():
    parser = Parser(prog="civ2session.py", description="agent 自己的文明 II 游戏局：每局一个目录，可以接着玩。")
    sub = parser.add_subparsers(dest="cmd", metavar="命令", parser_class=Parser)
    sub.required = True
    p = sub.add_parser("new", help="建一局：目录、要求和开局设置；给了 spec 就启动游戏并开局")
    p.add_argument("--spec", help="开局设置：JSON 文件、JSON 文字或 -（stdin）")
    p.add_argument("--record-mode", choices=record_check.MODES, help="只保存游戏执行流水的 v2 新局，省略沿用 v1")
    p.add_argument("--request", help="用户的原话，记进 brief.md")
    p.add_argument("--title", help="这局的名字")
    p.add_argument("--id", help="目录名里的英文标识，如 romans-king")
    p.add_argument("--guide", help="registry.json 里注册的攻略名，如 jin-yuan；全文写入 guide.md")
    p.add_argument("--rule", help="注册的法则，默认 basic；none 表示不用法则")
    p.set_defaults(run=cmd_new)
    p = sub.add_parser("setup", help="按目录里的 spec.json 启动游戏并开局")
    p.add_argument("dir")
    p.set_defaults(run=cmd_setup)
    p = sub.add_parser("checkpoint", help="存盘点：存这一回合、记一行、保存可见局面；每回合一次")
    expect(p)
    p.set_defaults(run=cmd_checkpoint)
    p = sub.add_parser("resume", help="从目录接着玩：启动游戏，读最新的存档，核对是这一局")
    p.add_argument("dir")
    p.add_argument("--guide", help="给这局加上或换上 registry.json 里注册的攻略")
    p.add_argument("--rule", help="给这局换上注册的法则；none 表示去掉。上一份留在这一局")
    p.set_defaults(run=cmd_resume)
    p = sub.add_parser("guides", help="列出 registry.json 里注册的可选攻略")
    p.set_defaults(run=cmd_guides)
    p = sub.add_parser("rules", help="列出注册的法则")
    p.set_defaults(run=cmd_rules)
    p = sub.add_parser("rule", help="看或改这一局的法则；改之前的一份留在这一局")
    p.add_argument("dir", nargs="?")
    p.add_argument("--use", help="换上注册的法则，或 none")
    p.add_argument("--file", help="用这个文件替换现在的法则")
    p.add_argument("--text", help="写 - 时从 stdin 读入新的法则")
    p.add_argument("--version", help="查看归档的第几版")
    p.set_defaults(run=cmd_rule)
    p = sub.add_parser("close", help="收尾：存盘点，离开并退出游戏，恢复用户的文件，解锁")
    p.add_argument("--expected-dir", metavar="DIR", help="仅当进行中的游戏局是此目录时才收尾")
    p.add_argument("--status", choices=("paused", "ended"), default="paused")
    p.add_argument("--keep-running", action="store_true", help="不退出游戏（用户的 CIV2.DAT、HALLFAME.DAT 不恢复）")
    expect(p)
    p.set_defaults(run=cmd_close)
    p = sub.add_parser("recover-exited", help="进程异常退出后仅恢复指定实例的文件并解锁")
    expect(p, required=True)
    p.set_defaults(run=cmd_close, expected_dir=None, keep_running=False, status="paused")
    p = sub.add_parser("status", help="一局的状态；不给目录时是进行中的那局")
    target = p.add_mutually_exclusive_group()
    target.add_argument("dir", nargs="?")
    target.add_argument("--recovery", action="store_true", help="只读核对当前锁和现场，区分断管与进程已退出")
    p.set_defaults(run=cmd_status)
    p = sub.add_parser("list", help="所有游戏局")
    p.set_defaults(run=cmd_list)
    p = sub.add_parser("context", help="准备 agent 目录和 context.md")
    p.add_argument("dir")
    p.add_argument("--goal")
    p.set_defaults(run=cmd_context)
    p = sub.add_parser("record-run", help="记一段 agent 运行的结果")
    p.add_argument("dir")
    p.add_argument("json")
    p.set_defaults(run=cmd_record_run)
    return parser


def log_folder(args):
    """The game a session command acts on, found before it runs (close drops the lock)."""
    if args.cmd == "new":
        return None
    active = active_session()
    if active:
        if args.cmd in ("checkpoint", "recover-exited", "close", "setup", "resume"):
            try:
                path, _ = require_active(active.get("id"), active.get("instance_id"))
            except SessionError:
                return None
            if path != Path(active["dir"]).resolve() or (getattr(args, "dir", None) and
                                                       path != Path(args.dir).resolve()):
                return None
        if any(getattr(args, arg, None) not in (None, active.get(key))
               for arg, key in (("expected_id", "id"), ("expected_instance", "instance_id"))):
            return None
        if (args.cmd == "close" and args.expected_dir is not None and
                Path(args.expected_dir).resolve() != Path(active["dir"]).resolve()):
            return None
        return Path(active["dir"])
    return Path(args.dir) if getattr(args, "dir", None) else None


def main(argv):
    previous = os.environ.pop("CIV2_EXPECTED_PID", None)
    try:
        return execute(argv)
    finally:
        os.environ.pop("CIV2_EXPECTED_PID", None)
        if previous is not None:
            os.environ["CIV2_EXPECTED_PID"] = previous


def execute(argv):
    args = folder = None
    try:
        args = build_parser().parse_args(argv)
        writing = args.cmd not in ("list", "status", "guides", "rules", "rule")
        if args.cmd == "rule":
            writing = bool(args.file or args.use or args.text == "-")
        with writer_guard(writing):
            folder = log_folder(args)
            response = args.run(args)
    except SessionError as exc:
        response = exc.response
    except Exception as exc:  # report, never a bare traceback
        response = fail("cli_fault", f"{type(exc).__name__}: {exc}")
    print(json.dumps(response, ensure_ascii=False))
    folder = folder or (Path(response["dir"]) if response.get("dir") else None)
    if args is not None and args.cmd not in ("list", "status", "context", "guides", "rules", "rule") and folder and \
            (folder / "session.json").is_file():
        try:
            row = {"time": now(), "command": f"session {args.cmd}", "response": response}
            if os.environ.get("CIV2_REQUEST_ID"):
                row.update(request_id=os.environ["CIV2_REQUEST_ID"], session_id=folder.name,
                           instance_id=response.get("instance_id") or getattr(args, "expected_instance", None))
            append_jsonl(folder / "log.jsonl", without_lease(row))
        except OSError:
            pass  # the log must not change the command's outcome
    return exit_code(response)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
