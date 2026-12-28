"""Describe what a single command actually did. Never resend a write to collect evidence."""

import re
import secrets
import time

from civ2lib import modal, record_check
from civ2lib.board import complete_snapshot, player_read
from civ2lib.pipe import fail

TRACKED = frozenset(("end-turn", "found-city", "move", "goto", "close-city", "respond",
                     "activate", "order", "produce", "rates", "labor", "revolt"))
REFUSALS = frozenset(("illegal", "not_your_turn", "usage", "busy", "wrong_game", "stale_dialog",
                      "no_dialog", "session_policy", "unsupported", "version_mismatch",
                      "unsupported_limits", "not_in_game", "window_covered"))


def _bound_refusal(value, request, nonce):
    proof = value["target_guard"]
    return (nonce is not None and set(value) == {"ok", "error", "reason", "dispatched", "id", "target_guard"}
            and type(value["id"]) is int and value["id"] == nonce
            and value["ok"] is False and value["error"] == "stale_dialog"
            and value["dispatched"] is False and isinstance(value["reason"], str)
            and isinstance(proof, dict) and type(proof.get("v")) is int
            and type(proof.get("game_pid")) is int and type(proof.get("turn")) is int
            and proof == dict(v=1, stage="before_action", name=request["name"],
                              game_pid=request.get("expected_pid"), turn=request.get("expected_turn"),
                              target_id=request["dialog_id"], dialog_id=proof.get("dialog_id")))


def send(transact, request, connect_s, *, window_action=False):
    try:
        nonce = None
        labor = window_action and request.get("op") == "act" and request.get("name") == "labor"
        if labor or (window_action and request.get("op") == "act" and request.get("dialog_id") and not request.get("windows")
                and request.get("name") in ("respond", "close_city", "rates", "produce")):
            nonce = 1 + secrets.randbelow(2147483647)
        wire = dict(request, id=nonce) if nonce else request
        value = transact(wire, connect_s=connect_s)
        if isinstance(value, dict) and type(value.get("ok")) is bool:
            # Only the CLI may normalize a refusal into a recoverable outcome.
            if ({"expired_dialog_id", "replaced_dialog_id", "refusal_stage", "turn_readback",
                 "labor_verified"}.intersection(value) or value.get("error") == "labor_blocked"):
                return fail("cli_fault", "游戏回执包含保留字段，须复核执行结果")
            if "labor_attempt" in value:
                p = value["labor_attempt"]
                if not (labor and type(value.get("id")) is int and value["id"] == nonce
                        and record_check.labor_proof(p, request)
                        and p["game_pid"] == request.get("expected_pid") and p["turn"] == request.get("expected_turn")
                        and not {"target_guard", "effect", "action_applied", "raw_error"}.intersection(value)
                        and value.get("dispatched") is not False and not refused(value)
                        and (not value["ok"] or (p["stage"] == "done" and p["input"] == "paired"
                                                and p["closed"] and type(value.get("city")) is int
                                                and value["city"] == p["city"]))):
                    return fail("cli_fault", "调工凭据与请求不符，须复核执行结果")
                value.pop("id")
            elif labor and (value["ok"] or (value.get("error") == "game_fault" and value.get("dispatched") is False)):
                return fail("cli_fault", "缺少原生调工凭据，须复核执行结果")
            if "target_guard" in value:
                if not _bound_refusal(value, request, nonce):
                    return fail("cli_fault", "游戏线程拒绝凭据不匹配，须复核执行结果")
                value.pop("id")
            elif value.get("error") == "stale_dialog":
                # A later refusal cannot establish dispatch or close an earlier
                # pending action. Ignore turn/receipt fields in this reply.
                return fail("stale_dialog", "窗口已变化，操作结果未核实",
                            dispatched=True if value.get("dispatched") is True else None)
            return value
    except OSError:
        return fail("not_connected", "与游戏的连接中断")
    except (ValueError, TypeError, AttributeError):
        pass
    return fail("cli_fault", "没有读到有效的游戏回执")


def observe(transact, connect_s, *, management=False):
    # The DLL only evaluates city resource charts on full public observations.
    state = send(transact, {"op": "snapshot", "tiles": management,
                            "timeout_ms": 5000 if management else 1200}, connect_s)
    if not state["ok"]:
        return state
    if not state.get("in_game") or type(state.get("turn")) is not int:
        return fail("wrong_game", "无法核实当前对局和回合")
    return state


def _serial(pid, key):
    if isinstance(key, str) and re.fullmatch(rf"{pid}-[1-9][0-9]{{0,15}}", key):
        value = int(key.split("-")[1])
        if value < 2**53:
            return value
    return 0


def expired_window(request, screen):
    """Prove a clear screen or a newer window in the bound process and turn."""
    pid, turn = request.get("expected_pid"), request.get("expected_turn")
    old, new = request.get("dialog_id"), screen.get("dialog_id")
    if not (type(pid) is int and pid > 0 and type(turn) is int and turn > 0 and
            screen.get("ok") is True and screen.get("in_game") is True and
            type(screen.get("game_pid")) is int and screen["game_pid"] == pid and
            type(screen.get("turn")) is int and screen["turn"] == turn and
            not screen.get("desktop_paused") and not screen.get("unidentified_modal") and
            _serial(pid, old) and
            {"dialog_id", "dialog", "city_window", "tax_window"} <= screen.keys()):
        return False
    windows = [screen[k] for k in ("dialog", "city_window", "tax_window")]
    if new is None:
        return all(w is None for w in windows) and not screen.get("dialog_open")
    return (_serial(pid, old) < _serial(pid, new)
            and any(isinstance(w, dict) and w for w in windows))


def recheck_target(name, request, before, reply, transact, connect_s):
    """The action handler never ran. Confirm the same replacement on a fresh read."""
    proof = reply["target_guard"]
    if (proof["name"] == name.replace("-", "_") and before.get("dialog_id") == proof["target_id"]
            and before.get("turn") == proof["turn"] and before.get("game_pid") == proof["game_pid"]
            and not before.get("desktop_paused") and not before.get("unidentified_modal")):
        after = observe(transact, connect_s)
        if (after.get("background") is True and after.get("desktop_paused") is False
                and after.get("dialog_id") == proof["dialog_id"] and expired_window(request, after)):
            return blocked(name, dict(reply, expired_dialog_id=proof["target_id"]), after)
    # An unstable or unreadable screen cannot retire a registered window.
    return blocked(name, reply)


def guard(request, screen):
    """Bind a command to the inspected process, turn and (where applicable) window."""
    for field, actual in (("expected_pid", "game_pid"), ("expected_turn", "turn")):
        if field in request and (type(screen.get(actual)) is not int or screen[actual] != request[field]):
            return fail("wrong_game", "游戏进程或回合已变化，未执行操作")
    if "dialog_id" in request and (not request["dialog_id"] or request["dialog_id"] != screen.get("dialog_id")):
        refusal = fail("stale_dialog", "待回答窗口已变化，未执行操作")
        if expired_window(request, screen):
            refusal["expired_dialog_id"] = request["dialog_id"]
        return refusal
    if screen.get("game_pid"):
        request["expected_pid"] = screen["game_pid"]
        if type(screen.get("turn")) is int:
            request["expected_turn"] = screen["turn"]
    if request.get("name") in ("respond", "rates", "close_city", "produce") and screen.get("dialog_id"):
        request["dialog_id"] = screen["dialog_id"]
    return None


def same_process(before, after):
    return not before.get("game_pid") or before["game_pid"] == after.get("game_pid")


def interaction(screen):
    return bool(screen.get("dialog") or screen.get("tax_window") or (screen.get("city_window") or {}).get("modal"))


def receipt(name, raw, before, after, effect, dispatched, *, acknowledgement=False, **fields):
    """Separate the raw outcome, business effect and current interaction."""
    start, end = before.get("turn"), after.get("turn")
    if end is None and not after and type(raw.get("turn")) is int:
        end = raw["turn"]
    advanced = end > start if type(start) is int and type(end) is int else None
    modal = raw.get("error") == "modal_open"
    needs = interaction(after) if after else None
    # An unregistered game lock has no safe dialog target. Do not suggest
    # continuing just because the snapshot has three null window fields.
    unidentified = modal and all(key in raw and raw[key] is None
                                 for key in ("dialog", "city_window", "tax_window"))
    if modal and (not after or "dialog" not in after or unidentified):
        needs = True
    applied = None if effect == "unknown" else effect in ("applied", "partial")
    result = dict(raw, raw_ok=raw.get("ok"), raw_error=raw.get("error"),
                  effect=effect, dispatched=dispatched, acknowledgement=acknowledgement,
                  turn_before=start, turn_after=end, turn_advanced=advanced, action_applied=applied,
                  requires_response=needs, pending_action=name if needs and applied is None else None)
    for key in ("game_pid", "dialog_id", "dialog", "city_window", "tax_window"):
        if key in after:
            result[key] = after[key]
    if unidentified and not result.get("dialog_id"):
        result["unidentified_modal"] = True
    if name == "respond" and effect == "unknown" and not after:
        for key in ("dialog", "dialog_id", "city_window", "tax_window"):
            result.pop(key, None)
    if modal and applied:
        result["ok"] = True
        result.pop("reason", None)
        result.pop("error", None)
    if effect == "unknown" and result.get("ok"):
        result.update(fail("unconfirmed", "已发出操作，尚未确认结果，请核查现场，勿重复操作"))
    result.update(fields)
    return result


def blocked(name, reason, screen=None):
    state = screen or {}
    return receipt(name, reason, state, state, "blocked", False)


def refused(reply):
    return reply.get("dispatched") is False or reply.get("error") in REFUSALS


def entity(state, collection, index):
    return next((obj for obj in state[collection] if obj["index"] == index), None)


def _labor_view(state, index):
    city = entity(state, "cities", index)
    report = state["reports"]["city_management"]
    if not city or report["turn"] != state["turn"]:
        return None
    matching = [r for r in report["cities"] if (r["x"], r["y"]) == (city["x"], city["y"])]
    if len(matching) != 1 or matching[0]["size"] != city["size"]:
        return None
    row = matching[0]
    people = row["citizens"]
    tiles = {(r["x"], r["y"]) for r in row["worked_tiles"] if not r["center"]}
    others = {(r["x"], r["y"]) for r in row["unworked_tiles"] if not r["outlined"]}
    if len(tiles) + 1 != len(row["worked_tiles"]) or len(tiles) + sum(
            people[k] for k in ("entertainers", "taxmen", "scientists")) != city["size"]:
        return None
    return ((city["id"], city["x"], city["y"], city["size"], people["scientists"], people["taxmen"]),
            tiles, others, people["entertainers"])


def _labor_effect(request, before, after):
    if before["turn"] != after["turn"] or interaction(after) or after.get("city_window"):
        return "unknown"
    old, new = (_labor_view(s, request["city"]) for s in (before, after))
    if not old or not new or old[0] != new[0]:
        return "unknown"
    point = (request["x"], request["y"])
    if point == old[0][1:3]:
        return "unknown"
    if request["assignment"] == "entertain":
        if point not in old[1]:
            return "unknown"
        expected, count = old[1] - {point}, old[3] + 1
    elif request["assignment"] == "work" and point in old[2] and old[3] >= 1 and old[0][4:] == (0, 0):
        expected, count = old[1] | {point}, old[3] - 1
    else:
        return "unknown"
    if expected == new[1] and count == new[3]:
        return "applied"
    return "unchanged" if old == new else "unknown"


def _labor_refusal(request, reply, before, after):
    # Opening the window alone can move workers. A failed DOWN is only
    # recoverable after a separate, complete and identical public read.
    p = reply.get("labor_attempt")
    if not (p and record_check.labor_refused(p) and reply.get("error") == "game_fault"
            and set(reply) == {"ok", "error", "reason", "labor_attempt"} and reply["ok"] is False
            and after and all(complete_snapshot(s) and s["background"] for s in (before, after))
            and _labor_effect(request, before, after) == "unchanged"):
        return False
    city = entity(before, "cities", request["city"])
    if not any((r["x"], r["y"]) == (city["x"], city["y"]) and r["economy"]
               for r in before["reports"]["city_management"]["cities"]):
        return False
    return ({k: v for k, v in before.items() if k != "lease"} ==
            {k: v for k, v in after.items() if k != "lease"} and
            (before.get("lease") or {}).get("client") == (after.get("lease") or {}).get("client"))


def effect(name, request, reply, before, after):
    if not after or after["turn"] < before["turn"]:
        return "unknown"
    modal = reply.get("error") == "modal_open"
    if not reply.get("ok") and not modal and not (reply.get("error") == "illegal" and
                                                 ("tax_rate" in reply or "options" in reply)):
        return "unknown"
    no_change = "unknown" if modal else "unchanged"
    if name == "end-turn":
        return "applied" if after["turn"] > before["turn"] else no_change
    if name == "close-city":
        if before["city_window"] and after["city_window"] is None:
            return "applied"
        return no_change if before["city_window"] == after["city_window"] else "unknown"
    if name == "labor":
        return _labor_effect(request, before, after) if reply.get("ok") else "unknown"
    if name == "produce":
        old = entity(before, "cities", request["city"])
        new = entity(after, "cities", request["city"])
        if not new or not old or new["id"] != old["id"]:
            return "unknown"
        if new["building"] == old["building"]:
            return no_change
        # List record IDs 62 and up are improvements (see BuildingOfRecord).
        if "item_id" in request:
            item = request["item_id"]
            hit = new["building"] == (item if item < 62 else 62 - item)
        else:
            hit = new["building_name"] == request.get("item") or (
                reply.get("changed") is True and reply.get("building") == new["building"])
        return "applied" if hit else "unknown"
    if name in ("rates", "revolt"):
        old, new = before["civ"], after["civ"]
        if name == "revolt":
            return "applied" if old["government"] != new["government"] else no_change
        rates = (new["tax_rate"], new["science_rate"])
        if rates == (old["tax_rate"], old["science_rate"]):
            if (before.get("tax_window") and "tax_window" in after and after["tax_window"] is None
                    and rates == (request["tax"], request["science"])
                    and (reply.get("ok") or (modal and reply.get("tax_accepted") is True
                         and before.get("dialog_id") and after.get("dialog_id") != before["dialog_id"]
                         and after.get("dialog") and before["turn"] == after["turn"]
                         and all(before["tax_window"].get(k) == new[k] for k in
                                 ("tax_rate", "science_rate", "lux_rate"))))):
                return "applied"  # closed the game's mandatory prompt with the current split
            return no_change
        return "applied" if rates == (request["tax"], request["science"]) else "partial"

    index = request["unit"]
    old = entity(before, "units", index)
    if not old:
        return "unknown"
    origin = (old["x"], old["y"])
    if name == "found-city":
        def occupied(state):
            return any((city["x"], city["y"]) == origin for city in state["cities"])
        if not occupied(before) and occupied(after):
            return "applied"
        return "unchanged" if not modal and reply.get("changed") is False else "unknown"
    new = entity(after, "units", index)
    if name == "order" and request.get("order") in ("home", "disband"):
        if (before["turn"] != after["turn"] or before.get("active_unit") != index or
                (new and old["id"] != new["id"])):
            return "unknown"
        if request["order"] == "disband":
            if (not new and reply.get("lost") is True and reply.get("index") == index and
                    not any(u["id"] == old["id"] for u in after["units"])):
                return "applied"
            return "unchanged" if not modal and new == old and reply.get("changed") is False else "unknown"
        if not new or origin != (new["x"], new["y"]):
            return "unknown"
        city = entity(after, "cities", new["home"]) if new["home"] is not None else None
        if (city and old["home"] != new["home"] and (city["x"], city["y"]) == origin
                and entity(before, "cities", new["home"])["id"] == city["id"]):
            return "applied"
        return "unchanged" if not modal and new == old else "unknown"
    if not new:
        return "partial" if reply.get("lost") is True and name in ("move", "goto") else "unknown"
    if old["id"] != new["id"]:
        return "unknown"
    if name in ("move", "goto"):
        # The native goto loop's changed flag only describes its final step.
        # A changed selection alone says nothing about movement.
        end = (new["x"], new["y"])
        if end != origin:
            return "applied" if end == (request["x"], request["y"]) else "partial"
        if any(k in old and k in new and old[k] != new[k] for k in ("moves_left", "hp_lost")):
            return "partial"
        return no_change
    if name == "activate":
        if after.get("active_unit") == index:
            if before.get("active_unit") != index or reply.get("changed") is True:
                return "applied"
            return no_change
        return "unknown"
    if name == "order":
        if old["orders"] != new["orders"] or old["moves_left"] != new["moves_left"]:
            return "applied"
        if request["order"] in ("wait", "skip") and before.get("active_unit") == index and after["active_unit"] != index:
            return "applied"
        return no_change
    return "unknown"


def refusal_effect(name, request, reply, before):
    """Final values embedded in the DLL's refusal can prove a no-op even
    if the optional follow-up sample timed out."""
    if name == "rates":
        old = before.get("civ") or {}
        if all(type(reply.get(k)) is int and type(old.get(k)) is int for k in ("tax_rate", "science_rate")):
            return "unchanged" if all(old[k] == reply[k] for k in ("tax_rate", "science_rate")) else "partial"
    if name == "produce" and request.get("city") == reply.get("city"):
        old = entity(before, "cities", request["city"])
        if old and type(reply.get("building")) is int and old.get("building") == reply["building"]:
            return "unchanged"
    return "unknown"


def _arrival_menu(before, reply, transact, connect_s):
    """Corroborate a native turn increment after a snapshot timeout, before sealing the result."""
    pid = before.get("game_pid")
    if (type(pid) is not int or pid <= 0 or before.get("desktop_paused") or before.get("unidentified_modal")
            or reply.get("error") is not None or reply.get("dispatched", True) is not True
            or reply.get("acknowledgement", False) is not False
            or type(reply.get("game_pid", pid)) is not int or reply.get("game_pid", pid) != pid):
        return None
    view = send(transact, {"op": "menu", "timeout_ms": 1200}, connect_s)
    if (not view["ok"] or not player_read("menu", view) or view["in_game"] is not True
            or view["game_pid"] != pid or view.get("turn") != reply["turn"]):
        return None
    city, tax = view["city_window"], view["tax_window"]
    if view["dialog"] is city is tax is None:
        return view if view["dialog_id"] is None else None
    old = before.get("dialog_id")
    if ((old is not None and not _serial(pid, old))
            or _serial(pid, view["dialog_id"]) <= _serial(pid, old)):
        return None
    if view["dialog"] is not None:
        try:
            if not modal.can_leave(modal.prompt(view, pid)):
                return None
        except (KeyError, TypeError, ValueError):
            return None
    elif city is not None:
        if (tax is not None or not city["modal"] or type(city["city"]) is not int or city["city"] < 0
                or not city["name"] or not city["name"].strip()):
            return None
    elif not 0 <= tax["max_rate"] <= 10:
        return None
    return view


def _after_notice(before, reply, first, transact):
    """A titleless popup can age into a typed page before any response.

    Never answer a zero-handle control or infer that the turn advanced.
    Only replace the observation with a later, authenticated game dialog
    on the same turn. Any conflict leaves the original blockage intact.
    """
    pid, turn = before.get("game_pid"), before.get("turn")
    box = first.get("dialog")
    old = _serial(pid, first.get("dialog_id"))
    if not (type(pid) is int and pid > 0 and type(turn) is int and turn > 0 and old and
            reply.get("error") == "modal_open" and reply.get("ok") is False and
            reply.get("turn") == turn and reply.get("turn_ended") is False and
            reply.get("dispatched") is True and reply.get("game_pid", pid) == pid and
            not reply.get("acknowledgement") and not before.get("desktop_paused") and
            not before.get("unidentified_modal") and before.get("dialog_id") is None and
            isinstance(box, dict) and isinstance(box.get("text"), str) and box["text"].strip() and
            type(box.get("window")) is int and
            box == dict(title="", text=box["text"], window=0, via="game", kind="controls",
                        options=[dict(index=0, text="确定")]) and type(box["options"][0]["index"]) is int):
        return first

    def bound(view):
        return (view.get("ok") is True and view.get("in_game") is True and
                view.get("game_pid") == pid and type(view.get("turn")) is int and view["turn"] == turn and
                not view.get("desktop_paused") and not view.get("unidentified_modal") and
                view.get("city_window", False) is None and view.get("tax_window", False) is None)

    if not bound(first):
        return first
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        time.sleep(0.25)
        view = observe(transact, 0.3)
        if not bound(view):
            break
        if view.get("dialog_id") == first["dialog_id"] and view.get("dialog") == box:
            continue
        if _serial(pid, view.get("dialog_id")) > old and modal.dialog_type(view.get("dialog")):
            try:
                if modal.can_leave(modal.prompt(view, pid)):
                    return view
            except (KeyError, ValueError, TypeError):
                pass
        break
    return first


def execute(name, request, connect_s, transact):
    before = observe(transact, connect_s, management=name == "labor")
    if not before["ok"]:
        return blocked(name, before)
    refusal = guard(request, before)
    if refusal:
        return blocked(name, refusal, before)
    city = before.get("city_window") or {}
    if (before.get("dialog") or (before.get("tax_window") and name != "rates") or
            (city.get("modal") and name not in ("close-city", "produce"))):
        return blocked(name, fail("modal_open", "当前有窗口等待处理，未执行操作"), before)

    reply = send(transact, request, connect_s, window_action=True)
    if "target_guard" in reply:
        return recheck_target(name, request, before, reply, transact, connect_s)
    if reply.get("error") in ("cli_fault", "stale_dialog"):
        return receipt(name, reply, before, {}, "unknown", reply.get("dispatched"))
    ack = reply.get("acknowledgement") is True and name == "end-turn"
    # Some refusals occur after opening production or manipulating sliders.
    late_refusal = reply.get("error") == "illegal" and ("tax_rate" in reply or "options" in reply)
    if refused(reply) and not ack and not late_refusal:
        if reply.get("error") == "modal_open":
            return receipt(name, reply, before, reply, "blocked", False)
        return blocked(name, reply, {} if reply.get("error") == "wrong_game" else before)
    sample = observe(transact, 0.3, management=name == "labor")
    if name == "end-turn":
        sample = _after_notice(before, reply, sample, transact)
    readback = None
    if (name == "end-turn" and reply["ok"] and not ack and type(reply.get("turn")) is int
            and reply["turn"] > before["turn"]):
        # A contradictory turn can never be an acknowledgement inviting a second input.
        if (reply["turn"] != before["turn"] + 1 or sample["ok"] and
                (sample["turn"] != reply["turn"] or not same_process(before, sample))):
            return receipt(name, reply, before, {}, "unknown", True, observation_error="wrong_game",
                           turn_after=None, turn_advanced=None)
        # Both supported timeouts are bare failures. Never discard a
        # conflicting observation in favour of a later menu.
        elif (not sample["ok"] and sample.get("error") == "timeout"
              and sample.keys() <= {"ok", "error", "reason"}):
            menu = _arrival_menu(before, reply, transact, connect_s)
            if menu is not None:
                sample = menu
                readback = "menu_after_timeout"
    after = sample if sample["ok"] and same_process(before, sample) else {}
    try:
        if name == "labor" and _labor_refusal(request, reply, before, after):
            return receipt(name, reply, before, after, "blocked", False,
                           error="labor_blocked", labor_verified=True)
        outcome = effect(name, request, reply, before, after)
        if late_refusal and outcome == "unknown" and not sample["ok"]:
            outcome = refusal_effect(name, request, reply, before)
    except (KeyError, TypeError, AttributeError):
        outcome = "unknown"
    if name == "end-turn" and reply.get("ok") and outcome == "unchanged":
        ack = True
    sent = reply.get("dispatched")
    if ack:
        sent = False
    elif reply.get("ok") or reply.get("error") == "modal_open" or late_refusal:
        sent = True
    extra = {}
    if name in ("move", "goto"):
        arrived = outcome == "applied"
        if outcome == "unchanged":
            unit = entity(after, "units", request["unit"])
            arrived = (unit["x"], unit["y"]) == (request["x"], request["y"])
        extra = {"changed": None if outcome == "unknown" else outcome in ("partial", "applied"),
                 "raw_changed": reply.get("changed"), "arrived": None if outcome == "unknown" else arrived}
    if name in ("close-city", "rates") and request.get("dialog_id"):
        field = "tax_window" if name == "rates" else "city_window"
        extra["window_resolved"] = bool(before.get(field) and field in after and after[field] is None)
    if not after:
        extra["observation_error"] = sample.get("error", "wrong_game")
    if readback:
        extra["turn_readback"] = readback
    return receipt(name, reply, before, after, outcome, sent, acknowledgement=ack, **extra)
