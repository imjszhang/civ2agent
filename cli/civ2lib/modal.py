"""Verify a changing dialog without changing the outcome of its triggering command."""
import hashlib
import json
import re

from civ2lib.record_check import ARGUMENTS, check

ORIGINS = ("end-turn", "activate", "produce", "found-city", "move", "goto", "order", "labor", "revolt")


def _number(value, low=0):
    return type(value) is int and low <= value < 2**53


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def dialog_type(box):
    """Native game pages. Do not synthesize or require a HWND on a tagged in-game page."""
    if not isinstance(box, dict) or box.get("via") != "game" or box.get("kind") not in ("controls", "list"):
        return
    opts = box.get("options")
    if (("window" in box and not _number(box["window"], 1)) or not isinstance(opts, list)
            or not all(isinstance(o, dict) and _number(o.get("index")) and _text(o.get("text"))
                       and type(o.get("disabled", False)) is bool for o in opts)
            or len({o["index"] for o in opts}) != len(opts) or not any(not o.get("disabled") for o in opts)):
        return
    if not {"film_kind", "page_kind"}.intersection(box):
        if "window" in box and "scene" not in box and "palace" not in box:
            return box["kind"]
        return
    if (box["kind"] != "controls" or len(opts) != 1 or opts[0]["index"] != 0 or set(opts[0]) != {"index", "text"}
            or set(box) - {"title", "text", "via", "kind", "window", "options", "dialog_id",
                           "film_kind", "page_kind", "scene", "palace"}
            or not _text(box.get("title")) or not isinstance(box.get("text"), str)):
        return
    if "page_kind" in box:
        if (opts[0]["text"] == "关闭" and not {"window", "film_kind", "scene", "palace"}.intersection(box)
                and (box["page_kind"] == "pedia" or box["page_kind"] == "intelligence" and not box["text"])):
            return box["page_kind"]
        return
    if opts[0]["text"] != "继续" or not _text(box["text"]):
        return
    film = box["film_kind"]
    if film == "palace":
        levels = box.get("palace")
        if (type(box.get("scene")) is int and box["scene"] in (0, 1) and isinstance(levels, list)
                and len(levels) == 10 and all(_number(x) and x <= 255 for x in levels)):
            return film
    elif film in ("wonder", "movie") and "window" in box and "scene" not in box and "palace" not in box:
        return film


def prompt(view, pid):
    """Match windowSample(..., true) on native observations and the pre-dispatch v2 context."""
    key, box = view["dialog_id"], view["dialog"]
    check(_number(pid, 1) and isinstance(key, str) and re.fullmatch(rf"{pid}-[1-9][0-9]{{0,15}}", key)
          and not view.get("unidentified_modal") and not view.get("desktop_paused"), "invalid dialog")
    serial = int(key.split("-")[1])
    city = view.get("city_window")
    surface = dialog_type(box)
    check(surface and _number(serial) and box.get("dialog_id", key) == key and view.get("tax_window") is None
          and (city is None or isinstance(city, dict) and
               (city.get("modal") is True and city["city"] is None and city["name"] is None
                or city.get("modal") is False and _number(city.get("city")) and _text(city.get("name")))),
          "unsupported interface")
    data = [key, dict(box, dialog_id=key), city, None]
    sig = hashlib.sha256(json.dumps(data, ensure_ascii=False, allow_nan=False,
                                    separators=(",", ":"), sort_keys=True).encode()).hexdigest()
    target = dict(id=key, serial=serial, action="respond", signature=sig, surface=surface)
    if city is not None and city["modal"] is False:
        target["under"] = dict(city=city["city"], name=city["name"])
    if "window" in box:
        target["handle"] = box["window"]
    if surface == "list":
        content = {k: v for k, v in box.items() if k not in ("dialog_id", "selected", "default")}
        target["list_hash"] = hashlib.sha256(json.dumps(content, ensure_ascii=False, allow_nan=False,
                                                        separators=(",", ":"), sort_keys=True).encode()).hexdigest()
    if surface == "palace":
        target.update(scene=box["scene"], palace=box["palace"])
    return target


def can_leave(target):
    return target["surface"] != "palace" or target["scene"] == 0


def prompt_ended(before, view, pid, advanced):
    if (not can_leave(before) or view["dialog"] is not None or view["tax_window"] is not None
            or view["requires_response"] is not False or view.get("unidentified_modal") or view.get("desktop_paused")):
        return False
    city, key = view["city_window"], view["dialog_id"]
    if city is None:
        return key is None
    return (not advanced and "under" in before and isinstance(city, dict) and city.get("modal") is False
            and _number(city.get("city")) and city == dict(before["under"], modal=False) and isinstance(key, str)
            and re.fullmatch(rf"{pid}-[1-9][0-9]{{0,15}}", key) and before["serial"] < int(key.split("-")[1]) < 2**53)


def _newer(old, target):
    return old["serial"] < target["serial"] and old["id"].split("-")[0] == target["id"].split("-")[0]


def follows(old, target):
    if old == target:
        return True
    if not (_newer(old, target) and can_leave(old) and can_leave(target)) or old.get("under") != target.get("under"):
        return False
    if old["surface"] == target["surface"] and old["surface"] in ("palace", "pedia", "intelligence"):
        return False
    if "handle" in old and "handle" in target:
        return old["handle"] != target["handle"]
    return old["surface"] != target["surface"]


def palace_upgraded(before, after, part):
    old, new = before.get("palace"), (after or {}).get("palace")
    if (type(part) is not int or not 0 <= part < 18 or not isinstance(old, list)
            or len(old) != 10 or any(type(x) is not int or not 0 <= x <= 255 for x in old)):
        return False
    expected = old.copy()
    if part < 10:
        expected[part] += 1
    else:
        expected[8] |= 1 << (part - 10)
    return new == expected and new != old


def response_follows(before, target, result):
    if result["effect"] == "partial":
        return (before["surface"] == target["surface"] == "list" and result["raw_ok"] is True
                and target["handle"] == before["handle"] and before["list_hash"] == target["list_hash"]
                and before.get("under") == target.get("under")
                and _number(result["dialog"].get("selected"))
                and any(o["index"] == result["dialog"]["selected"] and not o.get("disabled")
                        for o in result["dialog"]["options"]) and (_newer(before, target) or before == target))
    if result["effect"] != "applied" or not _newer(before, target):
        return False
    if before["surface"] == target["surface"] == "palace":
        if before["scene"] == 0:
            return target["scene"] == 1 and before["palace"] == target["palace"] and "palace_part" not in result
        # V2 stores the two public states. The live path additionally binds the actual part number.
        parts = [result["palace_part"]] if "palace_part" in result else range(18)
        return target["scene"] == 0 and any(palace_upgraded(before, target, p) for p in parts)
    return follows(before, target)


def arrival(before, view, pid):
    """A turn change does not authorize an unrecognized next interface."""
    key, city, tax = view["dialog_id"], view["city_window"], view["tax_window"]
    if (not isinstance(key, str) or not re.fullmatch(rf"{pid}-[1-9][0-9]{{0,15}}", key)
            or not before["serial"] < int(key.split("-")[1]) < 2**53
            or view.get("unidentified_modal") or view.get("desktop_paused")):
        return False
    if view["dialog"] is not None:
        target = prompt(view, pid)
        return follows(before, target)
    return (isinstance(city, dict) and city.get("modal") is True and _number(city.get("city"))
            and _text(city.get("name")) and tax is None or city is None and isinstance(tax, dict)
            and _number(tax.get("max_rate")) and tax["max_rate"] <= 10)


def origin(rows, proof):
    seq, turn = proof["seq"], proof["turn"]
    check(type(seq) is int and 2 <= seq <= len(rows) and type(turn) is int and turn > 0, "bad modal prefix")
    intent, row = rows[seq-2:seq]
    check(row["kind"] == "result" and intent["kind"] == "intent" and (("action_digest" not in intent) if proof.get("generic") else intent["action_digest"] == proof["action"])
          and not intent["args"].get("dialog_id") and row["source"] == intent["source"] == "mcp"
          and row["command"] == intent["command"] and row["command"] in ORIGINS
          and row["id"] == proof["id"] and row["instance_id"] == proof["instance_id"]
          and row["hash"] == proof["hash"] and row["request_id"] == intent["request_id"] == proof["request"]
          and row["turn"] == row["turn_before"] == row["turn_after"] == turn and row["turn_advanced"] is False
          and row["ok"] is False and row["raw_ok"] is False and row["raw_error"] == row["error"] == "modal_open"
          and row["effect"] == "unknown" and row["dispatched"] is True and row["action_applied"] is None
          and row["requires_response"] is True and row["acknowledgement"] is False
          and not row.get("observation_error") and not row.get("window_resolved"), "unverified modal origin")
    return prompt(row, proof["game_pid"])


def only_confirmation(view, args):
    box = view["dialog"]
    opts = box["options"]
    kind = dialog_type(box)
    return ((kind == "controls" and len(opts) == 1 and opts[0]["text"] == "确定"
             and "checked" not in opts[0] and "buttons" not in box
             or kind in ("palace", "wonder", "movie", "pedia", "intelligence"))
            and not opts[0].get("disabled") and "edits" not in box and "input" not in box
            and type(args.get("option")) is int and args["option"] == opts[0]["index"]
            and set(args) == {"option", "dialog_id"})


def replay(rows, proof, *, final_turn=None, arrival_prompt=False):
    """The existing v2 context is the actual pre-dispatch view, not a model assertion."""
    target = origin(rows, proof)
    pid, turn, seq = proof["game_pid"], proof["turn"], proof["seq"]
    end = len(rows) if final_turn is None else len(rows)-1-int(final_turn != turn)
    check(end >= seq and (end-seq) % 2 == 0, "incomplete response")
    last = proof["request"]
    page = False
    for i in range(seq, end, 2):
        intent, row = rows[i:i+2]
        final = final_turn is not None and i+2 == end
        src, args = intent["source"], intent["args"]
        # A pre-dispatch guard can find the board already clear while the
        # original transition is still outstanding. This closes only the
        # refused reply. Keep the last proven target as the generation floor.
        vanished = (not final and src == "mcp" and not proof.get("generic") and
                    rows[seq-2].get("turn_key") and row.get("expired_dialog_id") == target["id"] and
                    row["dispatched"] is False and row.get("dialog_id") is None and
                    prompt_ended(target, row, pid, False))
        check(intent["kind"] == "intent" and row["kind"] == "result" and row["command"] == "respond"
              and row["turn"] == row["turn_before"] == turn and row["turn_after"] == (final_turn if final else turn)
              and row["instance_id"] == proof["instance_id"] and intent["request_id"] == row["request_id"]
              and row["turn_advanced"] is (final and turn != final_turn) and row["acknowledgement"] is False
              and row["requires_response"] is (not vanished and (not final or arrival_prompt)) and not row.get("observation_error")
              and (src == "page" or not page and src == "mcp"), "unverified response")
        last = row["request_id"]
        page = src == "page"
        if vanished:
            continue
        if row.get("expired_dialog_id"):
            # record_check already proves a paired, pre-dispatch refusal.
            newer = prompt(row, pid)
            check(not final and not page and row["dispatched"] is False and follows(target, newer)
                  and newer["serial"] > int(args["dialog_id"].split("-")[1]), "unverified refusal")
            target = newer
            continue
        before = prompt(dict(intent["context"], dialog_id=args["dialog_id"]), pid)
        check(follows(target, before) and row["ok"] is True and row["dispatched"] is True
              and row["action_applied"] is True and (row["effect"] == "applied" or not final and row["effect"] == "partial")
              and (row["raw_ok"] is True and row["raw_error"] is None or row["raw_ok"] is False
                   and row["raw_error"] == "modal_open") and (not page or only_confirmation(intent["context"], args)),
              "wrong response target")
        if final:
            check(can_leave(before), "incomplete palace action")
            if arrival_prompt:
                check(final_turn == turn+1 and arrival(before, row, pid), "unverified arrival prompt")
            else:
                check(prompt_ended(before, row, pid, final_turn != turn), "unexpected window after response")
        else:
            target = prompt(row, pid)
            check(response_follows(before, target, row), "window did not change")
    return target, last, page


def permit(rows, pending, session, proof, name, request, before, source, rid, bad):
    """Under the writer lock, match the gateway observation to a fresh DLL read."""
    pid, turn, target = proof["game_pid"], proof["turn"], proof["target"]
    check(len(pending) == 1 and pending[0]["seq"] == proof["seq"] and proof["source"] == source
          and source in ("mcp", "page") and rid == proof["reply"] and name == "respond"
          and session["status"] == "active" and not session.get("progress_gap")
          and (session["record_mode"] == "generic" and source == "mcp" if proof.get("generic")
               else session["record_mode"] == "managed")
          and session["id"] == proof["id"] and session["instance_id"] == proof["instance_id"]
          and pid == session["game_pid"] == request["expected_pid"] == before["game_pid"]
          and turn == session["turn"] == session["saved_turn"] == request["expected_turn"] == before["turn"]
          and proof["head"] == len(rows) and proof["tail"] == rows[-1]["hash"]
          and target["id"] == request["dialog_id"] and before["ok"] is True and before["in_game"] is True,
          "unbound modal response")
    floor, latest, page = replay(rows, proof)
    if (source == "mcp" and not proof.get("generic") and not page and bad and
            bad.get("expired_dialog_id") == target["id"] and target == floor and
            proof["latest"] == latest and rows[proof["seq"]-2].get("turn_key") and
            before["dialog_id"] is None and prompt_ended(target, dict(before, requires_response=False), pid, False)):
        return
    live = prompt(before, pid)
    check(proof["latest"] == latest and follows(floor, target) and (not page or source == "page")
          and (not bad and target == live or source == "mcp" and bad and bad.get("expired_dialog_id") == target["id"]
               and follows(target, live) and target != live), "dialog changed")
    if source == "page":
        args = {k: request[k] for k in ARGUMENTS if k in request}
        check(only_confirmation(before, args) and args["option"] == proof["option"], "choice needs strategy")

def _checkpoint_target(view, pid):
    """Identify the surface, including native slots hidden by the player projection."""
    if view["dialog"] is not None:
        return prompt(view, pid)
    key, city, tax = view["dialog_id"], view["city_window"], view["tax_window"]
    check(_number(pid, 1) and isinstance(key, str) and re.fullmatch(rf"{pid}-[1-9][0-9]{{0,15}}", key)
          and not view.get("desktop_paused") and not view.get("unidentified_modal"), "missing window")
    serial = int(key.split("-")[1])
    check(_number(serial), "invalid generation")
    if isinstance(city, dict) and city.get("modal") is True and _number(city["city"]) and _text(city["name"]) and tax is None:
        return dict(id=key, serial=serial, action="close-city", city=city)
    check(city is None and isinstance(tax, dict) and _number(tax["max_rate"]) and tax["max_rate"] <= 10,
          "unidentified window")
    return dict(id=key, serial=serial, action="rates", tax=tax)


def checkpoint_chain(rows, requests, instance, pid, turn, *, final=False):
    """Prove every link, not just the suffix after the most recent unknown.
    Rows end at the current result, before any terminal resolutions."""
    from civ2lib.record_check import unresolved
    check(isinstance(requests, list) and requests and all(_text(key) for key in requests)
          and [r["request_id"] for r in unresolved(rows)] == requests, "unrelated pending action")
    first = next(r for r in rows if r["request_id"] == requests[0])
    start = first["seq"] - 1
    check(start > 0 and first["kind"] == "intent" and (len(rows)-start) % 2 == 0 and
          any(r["kind"] == "arrival" and r["instance_id"] == instance and r["turn"] == turn
              and r["source"] == "mcp" and r["from_turn"] == turn-1 for r in rows[:start]),
          "missing pending arrival")
    expected = None
    unknown, names, slots, seen = [], set(), set(), set()
    for i in range(start, len(rows), 2):
        intent, result = rows[i:i+2]
        key, action, snap = intent["request_id"], intent["command"], intent["snapshot"]
        last = final and i+2 == len(rows)
        check(intent["kind"] == "intent" and result["kind"] == "result" and key not in seen
              and result["request_id"] == key and result["command"] == action
              and all(r["instance_id"] == instance and r["source"] == "mcp" and r["turn"] == turn for r in (intent,result))
              and snap["game_pid"] == pid and snap["turn"] == turn and snap["in_game"] is True and snap["ok"] is True
              and intent["args"]["dialog_id"] == snap["dialog_id"]
              and result["turn_before"] == result["turn_after"] == turn and result["turn_advanced"] is False
              and result["dispatched"] is True and result["acknowledgement"] is False
              and result["requires_response"] is (not last) and not result.get("expired_dialog_id")
              and not result.get("observation_error"), "unverified window write")
        seen.add(key)
        before = _checkpoint_target(snap, pid)
        check(before["action"] == action and (i == start or before == expected), "changed window target")
        if action == "close-city":
            names.add(before["city"]["name"])
            slots.add(before["city"]["city"])
        if result["effect"] == "unknown":
            check(not last and action in ("close-city", "rates") and result["ok"] is result["raw_ok"] is False
                  and result["error"] == result["raw_error"] == "modal_open" and result["action_applied"] is None
                  and result["window_resolved"] is (action == "rates")
                  and (len(requests) == 1 or action == "close-city"
                       and result["city_window"] == dict(city=None, name=None, modal=True)),
                  "invalid unknown window effect")
            unknown.append(key)
        else:
            check(i > start and action in ("respond", "close-city") and result["ok"] is True
                  and result["action_applied"] is True and not result.get("error") and
                  (result["raw_ok"] is True and result["raw_error"] is None or
                   result["raw_ok"] is False and result["raw_error"] == "modal_open")
                  and (action != "close-city" or result["window_resolved"] is True)
                  and (result["effect"] == "applied" or
                       result["effect"] == "partial" and action == "respond" and result["dialog"] is not None),
                  "unverified window answer")
        if last:
            check(all(result[k] is None for k in ("dialog", "dialog_id", "city_window", "tax_window"))
                  and (action != "respond" or can_leave(before)), "uncleared window")
            expected = None
            continue
        expected = _checkpoint_target(result, pid)
        if action == expected["action"] == "respond":
            check(response_follows(before, expected, result), "invalid dialog succession")
        else:
            check(before["serial"] < expected["serial"] and (action != "respond" or can_leave(before)) and
                  (expected["action"] == "respond" and can_leave(expected) or
                   expected["action"] == "close-city" and action == "respond"
                   and expected["city"]["name"] not in names and expected["city"]["city"] not in slots),
                  "unverified next window")
    check(unknown == requests, "incomplete window requests")
    return expected


def matches_checkpoint(target, view, pid):
    return view.get("game_pid") == pid and _checkpoint_target(view, pid) == target
