"""One bounded, identity-checked exit from a positively identified final notice.

Only the lifecycle owner may request this after revocation. Never fall through
to a generic menu walker or send input to a new process, dialog or match.
"""
import re
import time

from civ2lib import dialogs, record_check, terminal, turn_records
from civ2lib.store import SessionError, save


def require(condition):
    if not condition:
        raise SessionError("terminal_unconfirmed", "未核实终局、进程或当前窗口，停止收尾")


def read(pid):
    require(dialogs.game_pid() == pid)
    screen = dialogs.read_menu()
    require(screen.get("ok") is True and screen.get("game_pid") == pid)
    return dialogs.displayed(screen)


def menu_exit(dialog, pid, session):
    """A bare Cancel, an option list or an unbound menu must not receive input."""
    initial = (session.get("setup") or [{}])[0]
    require(dialog and initial.get("chosen") in ("开始新游戏", "自定世界") and initial.get("title")
            and dialog.get("title") == initial["title"] and dialog.get("via") == "game"
            and dialog.get("kind") in ("controls", "list")
            and type(dialog.get("window")) is int and dialog["window"] > 0
            and re.fullmatch(fr"{pid}-[1-9][0-9]*", str(dialog.get("dialog_id")))
            and not dialog.get("edits") and not dialog.get("page_kind")
            and dialogs.option_with(dialog, "开始新游戏") and dialogs.option_with(dialog, "取消")
            and sum(o.get("text") == "取消" for o in dialog["options"]) == 1)
    return dialogs.target(dialog, text="取消", expected_pid=pid)


def close(path, session, guard):
    guard()
    rows = turn_records.Records(path, session).rows
    turn_records.check_position(rows, session, session["turn"])
    fact = terminal.last_notice(rows, session)
    require(fact and session.get("status") == "ended" and session.get("outcome") == fact[0]
            and (session.get("end") or {}).get("outcome") == fact[0]
            and session.get("saved_turn") == session["turn"] and not session.get("progress_gap")
            and not session.get("terminal_close") and not record_check.unresolved(rows))
    last = rows[-1]
    require(last.get("effect") == "applied" and last.get("action_applied") is True)
    pid = session["game_pid"]
    original = dict(last["dialog"], dialog_id=last["dialog_id"])
    require(read(pid) == original)
    # The persisted reservation survives a lost response or a crash. No retries.
    session["terminal_close"] = dict(sequence=last["seq"], hash=last["hash"],
                                     notice=last["dialog_id"], request_id=last["request_id"])
    save(path, session)
    guard()
    require(read(pid) == original)
    response = dialogs.transact(dialogs.target(original, option=0, expected_pid=pid,
                                              expected_turn=session["turn"]), connect_s=10)
    # AnswerNative returns the chosen index, text and transport. PID and
    # turn are enforced on dispatch, and checked independently on reads.
    require(response.get("ok") is True and response.get("via") == "game"
            and type(response.get("index")) is int and response["index"] == 0
            and response.get("text") == "确定" and response.get("game_pid", pid) == pid)
    deadline = time.monotonic() + 20
    sent = False
    while time.monotonic() < deadline:
        guard()
        running = dialogs.game_running()
        if running is False:
            return dict(ok=True, exited=True, terminal=True, menu_cancel=sent)
        require(running is True and dialogs.game_pid() == pid)
        if not sent:
            shown = read(pid)
            if shown and shown != original:
                req = menu_exit(shown, pid, session)
                status = dialogs.transact({"op": "hello"}, connect_s=3)
                require(status.get("ok") is True and status.get("in_game") is False
                        and status.get("game_pid") == pid and read(pid) == shown)
                guard()
                sent = True
                # The pipe may disappear during this command. Only a process
                # check can establish exit. Never send another menu response.
                dialogs.transact(req, connect_s=5)
        time.sleep(.2)
    raise SessionError("timeout", "终局退出未确认，保留备份和锁")
