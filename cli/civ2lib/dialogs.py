"""Dialogs, background controls and the menu paths for save, load and quit."""
import time
from pathlib import Path

from civ2lib import receipts, slot_process
from civ2lib.config import GamePathError, check_location, slot
from civ2lib.modal import dialog_type, palace_upgraded
from civ2lib.pipe import fail, transact


def read_menu(connect_s=5):
    screen = receipts.send(transact, {"op": "menu"}, connect_s)
    if screen["ok"] and ("dialog" not in screen or not isinstance(screen["dialog"], (dict, type(None)))
                         or (screen.get("game_pid") and screen.get("dialog") and not screen.get("dialog_id"))):
        return fail("cli_fault", "当前窗口信息不完整")
    return screen


def displayed(screen):
    dialog = screen.get("dialog")
    if dialog and screen.get("dialog_id"):
        return dict(dialog, dialog_id=screen["dialog_id"])
    return dialog


def current_dialog():
    """For read-only wait loops. None means no confirmed dialog to answer."""
    screen = read_menu()
    return displayed(screen) if screen["ok"] else None


def dialog_key(dialog):
    if not dialog:
        return None
    return (dialog.get("dialog_id"), dialog.get("window"), dialog.get("title"), dialog.get("text"),
            tuple((o.get("text"), o.get("disabled"), o.get("id"), o.get("list"), o.get("checked"))
                  for o in dialog.get("options") or []),
            dialog.get("selected"), dialog.get("film_kind"), dialog.get("page_kind"), dialog.get("scene"), dialog.get("palace"))


def _same_panel(old, new):
    """Compare the game controls independently of their volatile window identifiers."""
    def content(panel):
        return {k: v for k, v in panel.items() if k not in ("window", "dialog_id")}
    return (old.get("via") == "game" and old.get("kind") in ("controls", "list") and
            new is not None and content(old) == content(new))


def _replacement(request, shown, after, response):
    """One completed choice on an old target, followed by a different native popup."""
    old, new = shown.get("window"), after["dialog"].get("window")
    if not (type(old) is int and old > 0 and type(new) is int and new > 0 and old != new
            and request.get("dialog_id") == shown["dialog_id"] and receipts.expired_window(request, after)
            and response.get("via") == "game" and type(response.get("index")) is int
            and not response.get("error") and not response.get("selected") and "checked" not in response):
        return False
    index, text = response["index"], response.get("text")
    return (("option" in request) != ("text" in request)
            and request.get("option", index) == index and request.get("text", text) == text
            and any(o.get("index") == index and o.get("text") == text and not o.get("disabled")
                    for o in shown.get("options", [])))


def target(dialog, **fields):
    request = {"op": "act", "name": "respond", **fields}
    if dialog and dialog.get("dialog_id"):
        request["dialog_id"] = dialog["dialog_id"]
    return request


def answer_effect(response, shown, dialog, changed):
    index = response.get("index")
    row = next((o for o in (dialog or {}).get("options") or [] if o.get("index") == index), {})
    if shown.get("film_kind") == "palace":
        if not response.get("film") or dialog_type(shown) != "palace":
            return "unknown"
        if shown["scene"] == 1 and "palace_part" not in response:
            return "unknown"
        if (dialog or {}).get("film_kind") == "palace":
            if dialog_type(dialog) != "palace" or not changed:
                return "unknown"
            if shown["scene"] == 0 and not (dialog["scene"] == 1 and shown["palace"] == dialog["palace"]):
                return "unknown"
    if "palace_part" in response:
        verified = (dialog_type(shown) == dialog_type(dialog) == "palace" and
                    shown["scene"] == 1 and dialog["scene"] == 0 and
                    palace_upgraded(shown, dialog, response["palace_part"]))
        return "applied" if verified else "unknown"
    if "checked" in response or response.get("selected") or response.get("advisor"):
        if (not dialog or dialog.get("window") != shown.get("window")
                or dialog.get("title") != shown.get("title") or type(index) is not int):
            return "unknown"
    if "checked" in response:
        prior = next((o for o in shown.get("options") or [] if o.get("index") == index), {})
        verified = (type(response["checked"]) is bool and prior.get("checked") is not response["checked"]
                    and type(prior.get("checked")) is bool and row.get("checked") is response["checked"]
                    and row.get("text") == prior.get("text") and row.get("id") == prior.get("id"))
        return "partial" if verified else "unknown"
    if response.get("selected") or response.get("advisor"):
        verified = (type(dialog.get("selected")) is int and dialog["selected"] == index
                    and ("list" not in response or row.get("list") == response["list"]))
        if response.get("advisor"):
            return "applied" if verified and changed else "unknown"
        return "partial" if verified else "unknown"
    if response.get("film") and (not changed or
            (shown.get("film_kind") == "wonder" and (dialog or {}).get("window") == shown.get("window"))):
        return "unknown"
    return "applied" if changed else "unchanged"


def choose(request, connect_s=10.0, settle_s=2.0, *, window_action=False):
    """Answer one observed dialog. Only a successful re-read proves a change."""
    before = read_menu(connect_s)
    if not before["ok"]:
        return receipts.blocked("respond", before)
    refused = receipts.guard(request, before)
    if refused:
        # A failed confirmation inside save/load/quit does not describe
        # the effect of that enclosing operation.
        if not window_action and refused.get("error") == "stale_dialog":
            return fail("stale_dialog", "确认窗口已变化，须核实操作结果")
        return receipts.blocked("respond", refused, before)
    shown = displayed(before)
    if not shown:
        return receipts.blocked("respond", fail("no_dialog", "没有可回答的对话框"), before)
    if shown.get("via") not in ("game", "windows"):
        return receipts.blocked("respond", fail("unsupported", "未识别可后台操作的控件，未执行操作"), before)
    if window_action and before.get("in_game") is True and shown.get("via") == "game" and not dialog_type(shown):
        return receipts.blocked("respond", fail("unsupported_interface", "当前界面类型未核实，未派发"), before)
    if shown.get("via") == "windows":
        request["windows"] = True
    response = receipts.send(transact, request, connect_s, window_action=window_action)
    if "target_guard" in response:
        return receipts.recheck_target("respond", request, before, response, transact, connect_s)
    if "click" in response or ("via" in response and response["via"] not in ("game", "windows")):
        return receipts.receipt("respond", fail("protocol_mismatch", "旧版点击请求已拒绝，请核实当前窗口"),
                                before, {}, "unknown", response.get("dispatched"), changed=None)
    if response.get("error") == "stale_dialog":
        return receipts.receipt("respond", response, before, {}, "unknown", response.get("dispatched"), changed=None)
    if receipts.refused(response):
        stale = response.get("error") in ("wrong_game", "no_dialog")
        return receipts.blocked("respond", response, None if stale else before)
    if not response["ok"]:
        return receipts.receipt("respond", response, before, {}, "unknown", response.get("dispatched"),
                                changed=None)

    key = dialog_key(shown)
    deadline = time.monotonic() + settle_s
    closing = False
    while True:
        after = read_menu()
        # During creation of a Windows file dialog the DLL knows a window
        # is present, but cannot list its buttons yet. Only poll this read.
        opening = after.get("error") == "modal_open" and after.get("dialog") is None
        if opening and time.monotonic() < deadline:
            time.sleep(0.2)
            continue
        if not after["ok"] or not receipts.same_process(before, after):
            return receipts.receipt("respond", response, before, {}, "unknown", True, changed=None,
                                    requires_response=True if opening else None,
                                    observation_error=after.get("error", "wrong_game"))
        dialog = displayed(after)
        changed = dialog_key(dialog) != key
        replaced = False
        if (changed and before.get("in_game") is True and type(before.get("turn")) is int
                and before["turn"] > 0 and before["turn"] == after.get("turn") and _same_panel(shown, dialog)):
            # A redraw can change the generation without completing the interaction.
            replaced = changed = _replacement(request, shown, after, response)
        if not dialog and not closing and settle_s > 0:
            # A new prompt may open just after the previous one disappears.
            closing = True
            time.sleep(0.4)
            continue
        if changed or response.get("selected") or time.monotonic() >= deadline:
            break
        time.sleep(0.2)
    outcome = answer_effect(response, shown, dialog, changed)
    if window_action and replaced and outcome == "applied":
        response = dict(response, replaced_dialog_id=shown["dialog_id"])
    return receipts.receipt("respond", response, before, after, outcome, True, changed=changed, dialog=dialog)


def wait_dialog(test, timeout_s):
    """The first dialog on screen that test accepts, or None at the deadline."""
    deadline = time.time() + timeout_s
    while True:
        dialog = current_dialog()
        if dialog and test(dialog):
            return dialog
        if time.time() >= deadline:
            return None
        time.sleep(0.25)


def is_file_dialog(dialog):
    return dialog.get("via") == "windows" and dialog.get("kind") == "file"


def option_with(dialog, *texts):
    matches = [o for o in dialog.get("options") or [] if o.get("text") in texts]
    return matches[0] if len(matches) == 1 and not matches[0].get("disabled") else None


def wait_dialog_gone(title_part, timeout_s):
    """The caller already clicked once. Only observe while the message closes."""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        screen = read_menu()
        if screen["ok"] and title_part not in ((screen["dialog"] or {}).get("title") or ""):
            return True
        time.sleep(0.2)
    return False


def press_ok(dialog, expected):
    """Only acknowledge the expected completion notice. No other question."""
    opts = dialog.get("options") or []
    if (dialog.get("via") != "game" or not (dialog.get("title") or "").strip().startswith(expected)
            or len(opts) != 1 or dialog.get("edits") or opts[0].get("disabled")
            or opts[0].get("text") != "确定" or "id" in opts[0]):
        return fail("game_fault", "文件操作后的窗口未核实，未确认", dialog=dialog)
    return choose(target(dialog, option=opts[0]["index"]))


def _button_caption(option):
    return (option.get("text") or "").replace(" ", "")


def overwrite_choice(dialog, overwrite):
    """The replace-prompt button to press. Captions win over button ids, because
    the confirm box has reported id 0 for both 是 and 否."""
    options = dialog.get("options") or []
    def matches(option, words, ids):
        caption = _button_caption(option)
        return caption.startswith(words) or option.get("button") in ids
    yes = [o for o in options if matches(o, "是", (6,)) and not o.get("disabled")]
    no = [o for o in options if matches(o, "否", (7, 2)) and not o.get("disabled")]
    if len(options) != 2 or len(yes) != 1 or len(no) != 1 or yes[0] is no[0]:
        return None
    return yes[0] if overwrite else no[0]


def answer_file_dialog(path, overwrite, dialog=None):
    """Type the name into Windows' file dialog and press its button; answer
    the replace question it can ask. Returns None when the dialog is gone."""
    response = choose(target(dialog, file=str(path)))
    if not response.get("ok"):
        return response
    after = response.get("dialog")
    if after and after.get("via") == "windows" and after.get("kind") == "message":
        body = after.get("text") or ""
        if path.name.casefold() not in body.casefold() or not any(
                term in body for term in ("替换", "覆盖", "已存在", "取代")):
            return fail("game_fault", "未核实指定文件的覆盖提示，未选择", dialog=after)
        pick = overwrite_choice(after, overwrite)
        if not pick:
            return fail("illegal", "Windows 对话框问了一个不认识的问题", dialog=after)
        answered = choose(target(after, option=pick["index"]))
        if not answered.get("ok"):
            return answered
        if not overwrite:
            return fail("illegal", "文件已经存在；要覆盖就加 --overwrite", dialog=current_dialog())
    return None


def save_game(path, overwrite=False, connect_s=10.0):
    """Game > 储存游戏, the file name, Save, then OK on the game's message."""
    path = Path(path)
    if slot():
        from civ2lib.store import check_save_path, require_active
        check_save_path(require_active()[0], path)
    else:
        check_location(path)
    if not path.is_absolute() or path.suffix.upper() != ".SAV":
        return fail("usage", "存档文件名要用绝对路径，扩展名 .SAV")
    if not path.parent.is_dir():
        return fail("usage", f"目录不存在：{path.parent}")
    if path.exists() and not overwrite:
        return fail("illegal", "文件已经存在；要覆盖就加 --overwrite")
    started = time.time()
    posted = transact({"op": "act", "name": "save_game"}, connect_s=connect_s)
    if not posted.get("ok"):
        return posted
    dialog = wait_dialog(lambda d: is_file_dialog(d) or d.get("via") != "windows", 15)
    if not dialog or not is_file_dialog(dialog):
        return fail("game_fault", "游戏没有打开保存文件的对话框", dialog=dialog)
    refused = answer_file_dialog(path, overwrite, dialog)
    if refused:
        return refused
    message = wait_dialog(lambda d: d.get("via") != "windows", 30)
    if not message:
        return fail("timeout", "保存后游戏没有显示消息")
    title = message.get("title") or ""
    answered = press_ok(message, "存档完毕")
    if not answered.get("ok"):
        return answered
    if not wait_dialog_gone("存档完毕", 5):
        return fail("game_fault", "「存档完毕!」还在", dialog=current_dialog())
    if "存档完毕" not in title:
        return fail("game_fault", "游戏没有存成：" + (message.get("text") or title).strip(), dialog=message)
    if not path.exists() or path.stat().st_mtime < started - 2:
        return fail("game_fault", "游戏说存好了，但文件没有写出来")
    return {"ok": True, "file": str(path), "bytes": path.stat().st_size, "message": (message.get("text") or "").strip()}


def load_game(path, connect_s=10.0):
    """Game > 载入游戏 in a match, or 读取进度 on the main menu; the file name,
    Open, then OK on the game's message (困难程度: ...)."""
    path = Path(path)
    if slot():
        from civ2lib.store import check_save_path, require_active
        check_save_path(require_active()[0], path)
    else:
        check_location(path)
    if not path.is_absolute() or not path.is_file():
        return fail("usage", "要读取的存档要用绝对路径，并且文件必须存在")
    status = transact({"op": "hello"}, connect_s=connect_s)
    if not status.get("ok"):
        return status
    if status.get("in_game"):
        posted = transact({"op": "act", "name": "load_game"}, connect_s=connect_s)
        if not posted.get("ok"):
            return posted
    else:
        menu = current_dialog() or {}
        row = next((o for o in menu.get("options") or [] if (o.get("text") or "").strip() == "读取进度"), None)
        if not row or not option_with(menu, "开始新游戏"):
            return fail("illegal", "不在主菜单，也不在对局中", dialog=menu or None)
        picked = choose(target(menu, option=row["index"]))
        if not picked.get("ok"):
            return picked
    dialog = wait_dialog(lambda d: is_file_dialog(d) or d.get("via") != "windows", 15)
    if not dialog or not is_file_dialog(dialog):
        return fail("game_fault", "游戏没有打开读取文件的对话框", dialog=dialog)
    refused = answer_file_dialog(path, False, dialog)
    if refused:
        return refused
    message = wait_dialog(lambda d: d.get("via") != "windows", 60)
    if not message:
        return fail("timeout", "读取后游戏没有显示消息")
    title = message.get("title") or ""
    answered = press_ok(message, "困难程度")
    if not answered.get("ok"):
        return answered
    if not title.startswith("困难程度"):
        return fail("game_fault", "游戏没有读进来：" + (message.get("text") or title).strip(), dialog=message)
    state = transact({"op": "snapshot"}, connect_s=connect_s)
    if not state.get("in_game"):
        return fail("game_fault", "读档后不在对局中", state=state)
    civ = state.get("civ") or {}
    return {"ok": True, "file": str(path), "turn": state.get("turn"), "year": state.get("year"),
            "civ": civ.get("name"), "leader": civ.get("leader"), "dialog": current_dialog()}


def to_main_menu(timeout_s=60):
    """Answer what comes between a match and the main menu the plain way."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        dialog = current_dialog()
        if dialog and option_with(dialog, "开始新游戏"):
            return dialog
        if dialog:
            # Setup lists put OK first. Accepting it would advance setup again.
            choices = dialog.get("options") or []
            # A game row, an OS confirmation or a new strategy prompt must
            # never be treated as the default answer to an earlier step.
            buttons = [o for o in choices if not o.get("disabled") and "id" not in o]
            cancel = [o for o in buttons if o.get("text") == "取消"]
            choice = cancel[0] if len(cancel) == 1 else None
            if len(choices) == len(buttons) == 1 and buttons[0].get("text") == "确定":
                choice = buttons[0]
            if not choice or dialog.get("via") != "game":
                return None
            if choice:
                result = choose(target(dialog, option=choice["index"]))
                if not result.get("ok") or result.get("changed") is False:
                    return None
                continue
        time.sleep(0.4)
    return None


def game_pids():
    """Only a complete snapshot can confirm that this installation is idle."""
    try:
        process = slot_process.current(slot())
        return [process.pid] if process else []
    except (OSError, GamePathError):
        return None


def game_pid():
    """The one verified civ2.exe for this installation, or None when uncertain."""
    from civ2lib.store import SessionError
    try:
        return slot_process.active_pid(slot())
    except (OSError, GamePathError, SessionError):
        return None


def game_running():
    pids = game_pids()
    return None if pids is None or len(pids) > 1 else bool(pids)


def quit_confirmation(dialog):
    """The list may also expose an OK button. Never count it as a choice."""
    if (not dialog or dialog.get("via") != "game" or dialog.get("kind") != "list"
            or not dialog.get("dialog_id") or dialog.get("edits")
            or (dialog.get("title") or "").strip() != "确认"
            or (dialog.get("text") or "").strip() not in ("您确定要放弃了吗?", "您确定要放弃了吗？")):
        return False
    options = dialog.get("options") or []
    rows = [o for o in options if "id" in o]
    buttons = [o for o in options if "id" not in o]
    return (len(rows) == 2 and {o.get("text") for o in rows} == {"是", "否"}
            and all(type(o.get("id")) is int for o in rows)
            and len({o["id"] for o in rows}) == 2
            and [o.get("text") for o in buttons] in ([], ["确定"])
            and all(o.get("index") == i and not o.get("disabled") for i, o in enumerate(options)))


def quit_game(exit_program=False, connect_s=10.0):
    """Game > 离开游戏 and 是 at 确认; with exit_program, then 取消 on the main
    menu, which closes the game."""
    status = transact({"op": "hello"}, connect_s=connect_s)
    if not status.get("ok"):
        return status
    if status.get("in_game"):
        posted = transact({"op": "act", "name": "quit_game"}, connect_s=connect_s)
        if not posted.get("ok"):
            return posted
        confirm = wait_dialog(lambda d: d.get("via") == "game", 15)
        if not quit_confirmation(confirm):
            return fail("game_fault", "游戏没有问是否离开")
        answered = choose(target(confirm, text="是"))
        if not answered.get("ok"):
            return answered
    menu = to_main_menu()
    if not menu:
        return fail("timeout", "没有回到主菜单", dialog=current_dialog())
    if not exit_program:
        return {"ok": True, "at_menu": True, "exited": False}
    # The pipe may close before this final response. The process probe below
    # is the evidence of exit. The DLL still checks the exact main menu.
    result = transact(target(menu, text="取消"), connect_s=connect_s)
    if receipts.refused(result):
        return result
    # During concurrent exits Windows can still list a process that no
    # longer has a queryable image. Unknown is neither running nor exited.
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        running = game_running()
        if running is False:
            break
        time.sleep(0.5)
    if game_running() is not False:
        return fail("timeout", "按了取消，仍未确认游戏已退出")
    return {"ok": True, "at_menu": False, "exited": True}
