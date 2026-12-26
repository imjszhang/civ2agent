"""Open a match by answering the game's own start dialogs."""
import os
import re
import subprocess
import time
from pathlib import Path

from civ2lib.config import AGENT_ROOT, GamePathError, game_root as installed_game, slot
from civ2lib import slot_process
from civ2lib.dialogs import choose, current_dialog, dialog_key, to_main_menu
from civ2lib.pipe import transact, wait_ready
from civ2lib.store import SessionError

LAUNCHER = AGENT_ROOT / "build" / "bin" / "civ2agent-launch.exe"


def game_root():
    """The Civ2 install from CIV2AGENT_GAME, .env, game.json, or a parent that has civ2.exe."""
    try:
        return installed_game()
    except GamePathError as exc:
        raise SessionError("usage", str(exc)) from exc


def _pin_default(status, on_started):
    """A pre-existing default menu can only be used on the configured install."""
    if not on_started:
        return
    try:
        process = slot_process.current(None)
    except (GamePathError, OSError) as exc:
        raise SessionError("wrong_game", "无法确认默认安装的唯一游戏进程") from exc
    if (not process or status.get("game_pid") != process.pid or status.get("in_game") is not False
            or status.get("process_independent") is not True):
        raise SessionError("wrong_game", "默认安装与当前菜单进程不符")
    on_started(process)


def launch(on_started=None):
    """Start civ2.exe through the launcher (it returns once the DLL is in) and
    wait for the main menu. The DLL, not a file beside the games, is what
    refuses a second writer once the game is up."""
    if not LAUNCHER.is_file():
        raise SessionError("game_fault", f"没有 {LAUNCHER}；先编译 civ2agent")
    root = game_root()
    selected = slot()
    if selected and not on_started:
        raise SessionError("wrong_game", "实例启动需要活动局")
    # A v4 launcher ignores this new flag. Remove its fallback as well so a
    # partially upgraded installation cannot launch a game on the input desktop.
    env = {k: v for k, v in os.environ.items() if k.upper() != "CIV2AGENT_GAME"}
    # An alternate desktop isolates input, not lifetime. A terminal's job
    # can otherwise kill both the gateway and the unsaved game in one go.
    flags = (getattr(subprocess, "CREATE_NO_WINDOW", 0) |
             getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0))
    try:
        proc = subprocess.run([str(LAUNCHER), "--background-game", str(root)], cwd=str(root), env=env,
                              capture_output=True, timeout=180, creationflags=flags)
    except OSError as exc:
        # Do not retry in the gateway's job when host policy forbids separation.
        raise SessionError("game_fault", "无法独立启动游戏，请检查终端的进程限制") from exc
    if proc.returncode != 0:
        raise SessionError("game_fault", "启动器失败：" + proc.stdout.decode("mbcs", errors="replace")[:200])
    if selected:
        # Pin the launcher's exact process lifetime *before* the first lease or input.
        rows = re.findall(rb"(?m)^CIV2AGENT_STARTED ([a-f0-9]{12}) ([1-9]\d{0,9}) ([1-9]\d{0,19})\r?$",
                          proc.stdout)
        if len(rows) != 1 or rows[0][0].decode() != selected.id:
            raise SessionError("wrong_game", "实例启动回执缺失或无效")
        identity = slot_process.Process(int(rows[0][1]), rows[0][2].decode())
        if slot_process.current(selected) != identity:
            raise SessionError("wrong_game", "实例进程与启动回执不符")
        on_started(identity)
    ready = wait_ready(False, 120)
    if not ready.get("ok"):
        raise SessionError(ready.get("error", "timeout"), ready.get("reason", "游戏没有就绪"), ready=ready)
    if ready.get("process_independent") is not True:
        raise SessionError("game_fault", "无法核实游戏进程独立，保留现场，禁止停用网关")
    if not selected:
        _pin_default(ready, on_started)
    skipped = transact({"op": "skip_intro", "timeout_ms": 60000}, connect_s=10)
    if not skipped.get("ok"):
        raise SessionError(skipped.get("error", "timeout"), "没有跳过开场动画", skip=skipped)


def ensure_menu(on_started=None):
    """The game running and on its main menu: launched when it is not running.
    Refuses when a match is going on (someone else's game)."""
    reuse = False
    if slot():
        # Never attach a stale or manually started menu to a new instance.
        launch(on_started)
        status = transact({"op": "hello"}, connect_s=10)
    else:
        status = transact({"op": "hello"}, connect_s=2)
        if status.get("error") == "not_connected":
            launch(on_started)
            status = transact({"op": "hello"}, connect_s=10)
        else:
            reuse = True
    if not status.get("ok"):
        raise SessionError(status.get("error", "game_fault"), status.get("reason", "游戏状态不对"), status=status)
    if status.get("in_game"):
        raise SessionError("illegal", "游戏里正在进行另一局；先保存并离开那一局")
    if status.get("process_independent") is not True:
        raise SessionError("game_fault", "游戏进程可能随网关退出，拒绝进入新局")
    if reuse:
        _pin_default(status, on_started)
    if not to_main_menu(30):
        raise SessionError("timeout", "没有回到游戏主菜单", dialog=current_dialog())


# --- the start dialogs ------------------------------------------------------
# A spec names what to pick in each start dialog (Game.txt @SIZEOFMAP,
# @DIFFICULTY, ...). Dialogs are recognised by title; rows are picked by the
# text the game shows. What the spec leaves out keeps the game's default.

ROW_RULES = {  # dialog title -> (spec key, {value: text the row starts with})
    "世界大小": ("map_size", {"small": "小", "medium": "中", "large": "大"}),
    "游戏难度": ("difficulty", {"chieftain": "酋长", "warlord": "军阀", "prince": "王子", "king": "国王",
                            "emperor": "皇帝", "deity": "神级"}),
    "竞争程度": ("civs", {3: "三个文明", 4: "四个文明", 5: "五个文明", 6: "六个文明", 7: "七个文明"}),
    "蛮族活动力": ("barbarians", {"villages": "只在村中", "roaming": "四处漫游", "restless": "永无宁日",
                             "raging": "猛烈出击"}),
    "游戏规则": ("rules", {"standard": "标准规则", "custom": "自定规则"}),
    "选择性别": ("gender", {"male": "男性", "female": "女性"}),
    "自定世界: 土地面积": ("world.land", {"small": "小", "normal": "中", "large": "大"}),
    "自定世界: 土地形态": ("world.form", {"archipelago": "岛屿型", "varied": "变化型", "continents": "大陆型"}),
    "自定世界: 气候形态": ("world.climate", {"arid": "乾燥", "normal": "一般", "wet": "潮湿"}),
    "自定世界: 温度设定": ("world.temperature", {"cool": "凉快", "temperate": "一般", "warm": "温暖"}),
    "自定世界: 地质年代": ("world.age", {"3": "三十亿", "4": "四十亿", "5": "五十亿"}),
}
RANDOM = "随机决定"  # the button on the competition, barbarian and world dialogs
SPEC_KEYS = {"start", "map_size", "difficulty", "civs", "barbarians", "rules", "gender", "tribe", "leader",
             "city_style", "world", "title", "id"}
WORLD_KEYS = {"land", "form", "climate", "temperature", "age"}


def spec_value(spec, key):
    if key.startswith("world."):
        return (spec.get("world") or {}).get(key[6:])
    return spec.get(key)


def check_spec(spec):
    """Names of keys and values, before the game is touched."""
    if not isinstance(spec, dict):
        raise SessionError("usage", "spec 必须是 JSON 对象")
    unknown = sorted(set(spec) - SPEC_KEYS)
    if unknown:
        raise SessionError("usage", f"spec 没有这些键：{', '.join(unknown)}")
    if spec.get("start", "new") not in ("new", "custom"):
        raise SessionError("usage", "start 只能是 new（开始新游戏）或 custom（自定世界）")
    world = spec.get("world") or {}
    if not isinstance(world, dict) or set(world) - WORLD_KEYS:
        raise SessionError("usage", f"world 只能有 {', '.join(sorted(WORLD_KEYS))}")
    if world and spec.get("start") != "custom":
        raise SessionError("usage", "world 只在 start 为 custom 时有用")
    size = spec.get("map_size")
    if isinstance(size, dict):
        if set(size) != {"width", "height"} or not all(isinstance(v, int) for v in size.values()):
            raise SessionError("usage", "自定地图尺寸写成 {\"width\": 60, \"height\": 80}")
    for title, (key, values) in ROW_RULES.items():
        value = spec_value(spec, key)
        if value is None or (key == "map_size" and isinstance(value, dict)):
            continue
        if value != "random" and value not in values:
            raise SessionError("usage", f"{key} 只能是 {', '.join(map(str, values))}" +
                               ("、random" if title in ("竞争程度", "蛮族活动力") or key.startswith("world.") else ""))
    for key in ("tribe", "leader", "city_style"):
        if spec.get(key) is not None and not isinstance(spec[key], str):
            raise SessionError("usage", f"{key} 应为字符串")


STANDARD_BUTTONS = ("确定", "取消", "说明", "自定", RANDOM)


def is_row(dialog, option):
    """Native rows carry a record id. Older read-only captures may lack it."""
    if dialog.get("via") == "game":
        return "id" in option
    return option.get("text") not in STANDARD_BUTTONS


def rows(dialog):
    """The dialog's selectable rows, not its buttons."""
    return [o for o in dialog.get("options") or [] if is_row(dialog, o) and not o.get("disabled")]


def button(dialog, text):
    return next((o for o in dialog.get("options") or [] if not is_row(dialog, o) and o.get("text") == text), None)


def answer(option, edits=None, why=""):
    req = {"op": "act", "name": "respond", "option": option["index"]}
    if edits:
        req["edits"] = edits
    return req, why or option.get("text")


def default_row(dialog):
    found = rows(dialog)
    default = dialog.get("default", -1)
    return next((o for o in found if o["index"] == default), found[0] if found else None)


def pick(dialog, spec):
    """(request, what was chosen) for one start dialog, or (None, reason) when
    the agent has to answer it itself."""
    title = (dialog.get("title") or "").strip()
    ok = button(dialog, "确定")
    if any((o.get("text") or "").strip() == "开始新游戏" for o in rows(dialog)):
        want = "自定世界" if spec.get("start") == "custom" else "开始新游戏"
        row = next((o for o in rows(dialog) if (o.get("text") or "").strip() == want), None)
        return answer(row) if row else (None, f"主菜单上没有 {want}")
    if title == "地图尺寸":
        size = spec.get("map_size")
        if not isinstance(size, dict) or not ok:
            return None, "自定地图尺寸需要 map_size: {width, height}"
        return answer(ok, [str(size["width"]), str(size["height"])], f"{size['width']}x{size['height']}")
    if title in ROW_RULES:
        key, values = ROW_RULES[title]
        value = spec_value(spec, key)
        if key == "map_size" and isinstance(value, dict):
            custom = button(dialog, "自定")
            return answer(custom) if custom else (None, "世界大小对话框没有「自定」")
        if value == "random":
            random = button(dialog, RANDOM)
            return answer(random) if random else (None, f"{title} 没有「{RANDOM}」")
        if value is not None:
            row = next((o for o in rows(dialog) if (o.get("text") or "").startswith(values[value])), None)
            return answer(row) if row else (None, f"{title} 里没有 {values[value]}")
        row = default_row(dialog)
        return answer(row, why=f"{row['text']}（默认）") if row else (None, f"{title} 没有可选的行")
    if title == "选择您的种族":
        tribe = spec.get("tribe")
        if tribe is None:
            row = default_row(dialog)
            return answer(row, why=f"{row['text']}（默认）") if row else (None, "种族列表是空的")
        found = rows(dialog)
        exact = [o for o in found if o.get("text") in (tribe, tribe + "人")]
        near = exact or [o for o in found if tribe in (o.get("text") or "")]
        if len(near) == 1:
            return answer(near[0])
        return None, f"种族 {tribe} 对不上：可选 {'、'.join(o['text'] for o in found)}"
    if title.startswith("请输入您的姓名") and dialog.get("edits") and ok:
        leader = spec.get("leader")
        return answer(ok, [leader] if leader else None, leader or f"{dialog['edits'][0]['text']}（默认）")
    if title == "选择城市风格":
        style = spec.get("city_style")
        icons = [o for o in rows(dialog) if o.get("icon")]
        if icons:
            if style:
                target = next((o for o in icons if style == o.get("text")), None)
                if not target:
                    return None, "城市风格里没有指定的图标"
                if target["index"] != dialog.get("selected"):
                    return answer(target)
            return answer(ok) if ok else (None, "城市风格没有确定按钮")
        if style and not rows(dialog):
            return None, "无法核实指定的城市风格"
        row = next((o for o in rows(dialog) if style and style in (o.get("text") or "")), None) or default_row(dialog)
        if row:
            return answer(row)
        return answer(ok) if ok else (None, "城市风格对话框没有可选项")
    # Anything else with nothing to choose (a warning, a message): OK.
    if ok and not rows(dialog):
        return answer(ok, why=f"{title}：确定")
    return None, f"开局时出现了 spec 没有写到的对话框「{title}」"


def drive_setup(spec, steps, deadline_s=420):
    """Answer the start dialogs until the match is on; each answer goes to steps."""
    deadline = time.time() + deadline_s
    last = None
    while time.time() < deadline:
        status = transact({"op": "hello"}, connect_s=5)
        if status.get("error") in ("not_connected", "timeout"):
            time.sleep(1)  # building the world keeps the game thread busy
            continue
        if status.get("in_game"):
            return
        dialog = current_dialog()
        if not dialog:
            time.sleep(0.5)
            continue
        key = dialog_key(dialog)
        if last == key:
            raise SessionError("unconfirmed", "开局窗口应答后未变化，已停止重复操作", dialog=dialog)
        last = key
        req, chosen = pick(dialog, spec)
        if req is None:
            raise SessionError("modal_open", chosen, dialog=dialog)
        if dialog.get("dialog_id"):
            req["dialog_id"] = dialog["dialog_id"]
        response = choose(req)
        if not response.get("ok") and response.get("error") not in ("timeout", "not_connected", "unconfirmed"):
            raise SessionError(response.get("error", "game_fault"), response.get("reason", "回答开局对话框失败"),
                               dialog=dialog, response=response)
        steps.append({"title": dialog.get("title"), "chosen": chosen})
    raise SessionError("timeout", "开局对话框没有答完")


def after_start(steps, settle_s=30):
    """The messages the game shows as the match begins get OK, their text kept
    in steps; the first dialog that asks for a choice (research) is the
    agent's, and is returned."""
    deadline = time.time() + settle_s
    quiet = 0
    while time.time() < deadline and quiet < 3:
        dialog = current_dialog()
        if not dialog:
            quiet += 1
            time.sleep(0.7)
            continue
        quiet = 0
        ok = button(dialog, "确定")
        if rows(dialog) or not ok or dialog.get("edits") or dialog.get("via") != "game":
            return dialog
        steps.append({"title": dialog.get("title"), "text": dialog.get("text"), "chosen": "确定"})
        req = answer(ok)[0]
        if dialog.get("dialog_id"):
            req["dialog_id"] = dialog["dialog_id"]
        result = choose(req)
        if not result.get("ok") or result.get("changed") is False:
            return current_dialog()
    return current_dialog()


def autosave_prefix(leader):
    """How the game's autosave name starts: the leader name's first two bytes
    (one Chinese character or two letters), as 0x488937 builds it."""
    return (leader or "").encode("mbcs", errors="replace")[:2].decode("mbcs", errors="replace")
