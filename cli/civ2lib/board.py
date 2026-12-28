"""The same stable-turn contract is checked at capture and on the offline client."""
import json
from pathlib import Path

from .reports import REPORTS, consistent_reports


def without_lease(value):
    """Read responses may embed a lease view inside another command's diagnostics."""
    if isinstance(value, dict):
        return {k: without_lease(v) for k, v in value.items() if k != "lease"}
    if isinstance(value, list):
        return [without_lease(v) for v in value]
    return value


def continuation_state(state):
    """Compare the player board through Civ2's compacting of deleted slots.

    Tables are emitted in slot order. Bind each own entity and all references
    to its ordinal in that order. Recycled IDs are never interaction handles.
    The notice is a transient UI message, preserved in the raw pause snapshot.
    """
    board = {k: v for k, v in state.items() if k not in ("game_pid", "lease", "background", "notice")}
    slots = {}
    for table in ("cities", "units"):
        rows = state[table]
        slots[table] = {row["index"]: i for i, row in enumerate(rows)}
        if (len(slots[table]) != len(rows) or list(slots[table]) != sorted(slots[table])
                or len({row["id"] for row in rows}) != len(rows)
                or any(index < 0 for index in slots[table])):
            raise ValueError("invalid player slots")
        board[table] = [{k: v for k, v in row.items() if k not in ("index", "id")} for row in rows]
    for unit in board["units"]:
        if unit.get("home") is not None:
            unit["home"] = slots["cities"][unit["home"]]
    # move_unit is the movement-point divisor, not a reference to an entity.
    if state["active_unit"] != -1:
        board["active_unit"] = slots["units"][state["active_unit"]]
    return board


# A marker on the envelope cannot vouch for an arbitrary object nested under
# e.g. a city name. Keep the wire contract closed at every level. A version
# bump must explicitly opt new fields in before they can enter a replay.
_NULL = type(None)


def _shape(value, expected):
    if isinstance(expected, dict):
        return (isinstance(value, dict) and value.keys() == expected.keys()
                and all(_shape(value[k], rule) for k, rule in expected.items()))
    if isinstance(expected, list):
        return isinstance(value, list) and all(_shape(item, expected[0]) for item in value)
    if isinstance(expected, tuple):
        return any(_shape(value, rule) for rule in expected)
    return type(value) is expected  # bool is not an integer in JSON


def _fields(row, required, optional):
    return (isinstance(row, dict) and required.keys() <= row.keys()
            and all(_shape(value, required.get(key, optional.get(key))) for key, value in row.items()))


_DIALOG = dict(title=str, text=str, kind=str, via=str, options=list)
# dialogs.displayed adds the current dialog_id to a follow-up prompt in
# respond receipts. The same prompt read directly from the DLL omits it.
_DIALOG_OPTIONAL = dict(window=int, dialog_id=str, default=int, selected=int, file=str, film_kind=str, page_kind=str, scene=int,
                        palace=[int], buttons=[str], edits=[dict(index=int, text=str)])
_OPTION = dict(index=int, text=str)
_OPTION_OPT = dict(id=int, checked=bool, icon=bool, list=int, disabled=bool, button=int)
_WINDOWS = dict(city_window=(_NULL, dict(city=int, name=str, modal=bool),
                             dict(city=_NULL, name=_NULL, modal=bool)),
                tax_window=(_NULL, dict(max_rate=int, tax_rate=int, science_rate=int, lux_rate=int)),
                notice=(_NULL, dict(title=str, text=str)), dialog=(_NULL, dict))
_LEASE = (_NULL, dict(client=str, idle_s=int))
_MENU = dict(ok=bool, in_game=bool, game_pid=int, dialog_id=(_NULL, str), **_WINDOWS)
_HELLO = dict(protocol=int, player_view=int, action_paths=int, desktop_paused=bool, background=bool, game_pid=int, process_independent=bool,
              exe_hash=str, uia_loaded=bool, in_game=bool, limits_ok=bool, multi_type=int,
              dialog_open=bool, lease=_LEASE, city_window=_WINDOWS["city_window"], tax_window=_WINDOWS["tax_window"])
_EVENTS = dict(dialog=dict(type=str, dialog=(_NULL, dict)), dialog_closed=dict(type=str),
               notice=dict(type=str, notice=_WINDOWS["notice"]), unit_lost=dict(type=str, index=int, id=int),
               city_lost=dict(type=str, name=str, x=int, y=int),
               city_acquired=dict(type=str, index=int, id=int, name=str, x=int, y=int),
               research=dict(type=str, tech=int, name=str))


def player_windows(row):
    """Also used for partial observations in command results and execution contexts."""
    if not all(_shape(row[k], shape) for k, shape in _WINDOWS.items() if k in row):
        return False
    dialog = row.get("dialog")
    if dialog is None:
        return True
    if not _fields(dialog, _DIALOG, _DIALOG_OPTIONAL):
        return False
    if (dialog.get("page_kind") == "intelligence" or dialog["title"] == "外交部·情报报告") and dialog["text"]:
        return False
    return all(_fields(option, _OPTION, _OPTION_OPT) for option in dialog["options"])


_CIV = dict(name=str, leader=str, title=str, gold=int, tax_rate=int, science_rate=int, lux_rate=int,
            government=int, research=int, research_name=str, future_techs=int, techs=[int],
            tech_names=(_NULL, [str]), beakers=(_NULL, int), research_cost=(_NULL, int))
_UNIT = dict(index=int, id=int, x=int, y=int, type=int, name=str, role=_NULL, moves_left=int,
             orders=int, hp_lost=_NULL, veteran=bool, att=int, **{"def": int}, home=(_NULL, int))
_CITY = dict(index=int, id=int, x=int, y=int, name=str, size=int, building=int, building_name=str,
             food=_NULL, shields=_NULL, improvements=_NULL, improvement_names=(_NULL, [str]),
             output=(_NULL, dict(food=int, shields=int, trade=int)))
_FOREIGN_UNIT = dict(x=int, y=int, civ=int, type=int, name=str)
_FOREIGN_CITY = (dict(x=int, y=int, owner=int, name=str, size=int),
                 dict(x=int, y=int, owner=_NULL, name=_NULL, size=int))
_TILE = dict(x=int, y=int, t=(_NULL, int), f=int)
_DIPLOMACY = dict(civ=int, name=str, status=str, embassy=bool)
_BOARD = dict(**_MENU, player_view=int, turn=int, year=int, human=int, difficulty=int,
              active_unit=int, move_unit=int, human_turn=bool, desktop_paused=bool, background=bool,
              civ=_CIV, reports=REPORTS, cities=[_CITY], units=[_UNIT], foreign_units=[_FOREIGN_UNIT],
              foreign_cities=[_FOREIGN_CITY], tiles=[_TILE], diplomacy=[_DIPLOMACY])


_COMMAND = dict(shortcut=str, caption=str, action=(_NULL, str), enabled=bool)
_COMMANDS = dict(wait_at_turn_end=bool, commands=(_NULL, [_COMMAND]))
_CONTROLS = (_COMMANDS, dict(_COMMANDS, revolt=(_NULL, bool)))
_BINDINGS = {(key, label): action for key, label, action in
             json.loads(Path(__file__).with_name("turn_commands.json").read_text(encoding="utf-8"))}


def _consistent_controls(state):
    controls = state.get("turn_controls", {})
    if controls.get("revolt") is not None and (
            not state["human_turn"] or state["desktop_paused"] or
            any(state[k] is not None for k in ("dialog", "dialog_id", "city_window", "tax_window"))
            or controls["revolt"] and state["civ"]["government"] == 0):
        return False
    rows = controls.get("commands")
    if rows is None:
        return True
    active = state["active_unit"]
    if (not 0 < len(rows) <= 64 or not state["human_turn"] or state["desktop_paused"] or active < 0
            or sum(unit["index"] == active for unit in state["units"]) != 1
            or any(state[k] is not None for k in ("dialog", "dialog_id", "city_window", "tax_window"))):
        return False
    seen = set()
    for row in rows:
        key = row["shortcut"], row["caption"]
        if any(not 0 < len(s) < 127 or any(ord(c) < 32 for c in s) for s in key):
            return False
        action = row["action"]
        if _BINDINGS.get(key) != action or action in seen:
            return False
        if action is not None:
            seen.add(action)
    return True


def _progress(civ):
    current, total = civ.get("beakers"), civ.get("research_cost")
    return ((current is None and total is None) or
            (type(current) is int and type(total) is int and total > 0 and 0 <= current <= total))


def player_snapshot(state):
    """Validate an in-game v1 read, including reads between stable saves."""
    if not _fields(state, _BOARD, {"lease": _LEASE, "turn_controls": _CONTROLS}) or not player_windows(state):
        return False
    if not state["ok"] or not state["in_game"] or state["player_view"] != 1 or state["game_pid"] <= 0:
        return False
    civ = state["civ"]
    if not _consistent_controls(state) or not consistent_reports(state):
        return False
    if not _progress(civ) or (civ["tech_names"] is not None and len(civ["tech_names"]) != len(civ["techs"])):
        return False
    for tile in state["tiles"]:
        terrain = tile["t"]
        if (tile["x"] + tile["y"]) % 2 or not 0 <= tile["f"] <= 254 or tile["f"] & 1:
            return False
        if terrain is not None and (terrain & ~0x8f or (terrain & 15) > 10):
            return False
    return True


def player_read(op, response):
    """Check the complete wire read before any --only filtering, logs or saves."""
    if not player_windows(response) or type(response.get("ok")) is not bool:
        return False
    if op == "player_status":
        if not response["ok"]:
            return _fields(response, dict(ok=bool, error=str, reason=str), {"dispatched": bool, "dialog": _NULL})
        return (_shape(response, dict(ok=bool, protocol=int, player_view=int, in_game=bool,
                                      game_pid=int, turn=int, background=bool, desktop_paused=bool))
                and response["player_view"] == 1 and response["in_game"])
    if op == "turn_status":
        if not response["ok"]:
            return _fields(response, dict(ok=bool, error=str, reason=str), {"dispatched": bool})
        return _shape(response, dict(ok=bool, turn_key=str, game_pid=int, from_turn=int, turn=int,
                                     arrived=bool, ready=bool, input=str, confirmations=int))
    if op not in ("hello", "snapshot", "menu", "events"):
        return True
    if not response["ok"]:
        opt = dict(dispatched=bool, turn=int, **_WINDOWS)
        if op == "hello":
            opt.update(_HELLO)
        return _fields(response, dict(ok=bool, error=str, reason=str), opt)
    if op in ("hello", "snapshot") and (
            type(response.get("player_view")) is not int or response["player_view"] != 1):
        return False
    if op == "hello":
        return response.get("action_paths") == 1 and _fields(response, dict(ok=bool, protocol=int, player_view=int), _HELLO)
    if op == "events":
        return (_shape(response, dict(ok=bool, events=[dict])) and
                all(isinstance(e.get("type"), str) and _shape(e, _EVENTS.get(e["type"])) and
                    player_windows(e) for e in response["events"]))
    if op == "snapshot" and response.get("in_game") is not False:
        return player_snapshot(response)
    opt = {"turn": int, "lease": _LEASE}
    if op == "snapshot":
        opt["player_view"] = int
    return _fields(response, _MENU, opt)


def complete_snapshot(state):
    """A checkpoint requires a validated player view and an unobstructed turn."""
    return (player_snapshot(state) and state["human_turn"] and not state["desktop_paused"]
            and all(state[key] is None for key in ("dialog", "dialog_id", "city_window", "tax_window")))
