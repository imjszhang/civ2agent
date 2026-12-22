"""Verify a changing dialog without changing the outcome of its triggering command."""
import hashlib
import json
import re

from civ2lib.record_check import ARGUMENTS, check

ORIGINS = ("end-turn", "activate", "produce", "found-city", "move", "goto", "order", "revolt")


def prompt(view, pid):
    """Match windowSample(..., true) on the native dialog, including options and handle."""
    key, box = view["dialog_id"], view["dialog"]
    check(type(pid) is int and pid > 0 and isinstance(key, str)
          and re.fullmatch(rf"{pid}-[1-9][0-9]{{0,15}}", key)
          and not view.get("unidentified_modal") and not view.get("desktop_paused"), "invalid dialog")
    serial = int(key.split("-")[1])
    city = view.get("city_window")
    check(serial <= 2**53-1 and isinstance(box, dict) and box.get("dialog_id", key) == key
          and box.get("via") == "game" and box.get("kind") in ("controls", "list")
          and type(box.get("window")) is int and 0 < box["window"] < 2**53
          and view.get("tax_window") is None and (city is None or isinstance(city, dict)
          and city.get("modal") is True and city["city"] is None and city["name"] is None), "ambiguous dialog")
    opts = box["options"]
    check(isinstance(opts, list) and all(isinstance(o, dict) and type(o["index"]) is int
          and 0 <= o["index"] < 2**53 and isinstance(o["text"], str) and o["text"].strip() for o in opts)
          and len({o["index"] for o in opts}) == len(opts) and any(not o.get("disabled") for o in opts),
          "invalid dialog options")
    data = [key, dict(box, dialog_id=key), city, None]
    sig = hashlib.sha256(json.dumps(data, ensure_ascii=False, allow_nan=False,
                                    separators=(",", ":"), sort_keys=True).encode()).hexdigest()
    return dict(id=key, serial=serial, action="respond", signature=sig, handle=box["window"])


def follows(old, target):
    return old == target or (old["serial"] < target["serial"] and old["handle"] != target["handle"]
                             and old["id"].split("-")[0] == target["id"].split("-")[0])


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
    return (box["kind"] == "controls" and len(opts) == 1 and opts[0]["text"] == "确定"
            and not opts[0].get("disabled") and not box.get("edits") and not box.get("input")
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
        check(intent["kind"] == "intent" and row["kind"] == "result" and row["command"] == "respond"
              and row["turn"] == row["turn_before"] == turn and row["turn_after"] == (final_turn if final else turn)
              and row["instance_id"] == proof["instance_id"] and intent["request_id"] == row["request_id"]
              and row["turn_advanced"] is (final and turn != final_turn) and row["acknowledgement"] is False
              and row["requires_response"] is (not final or arrival_prompt) and not row.get("observation_error")
              and (src == "page" or not page and src == "mcp"), "unverified response")
        last = row["request_id"]
        page = src == "page"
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
            if arrival_prompt:
                check(final_turn == turn+1 and row["dialog_id"], "unverified arrival prompt")
            else:
                check(all(row[k] is None for k in ("dialog_id", "dialog", "city_window", "tax_window")), "window remains")
        else:
            target = prompt(row, pid)
            selected = (row["effect"] == "partial" and row["raw_ok"] is True and row["dialog"]["kind"] == "list"
                        and target["handle"] == before["handle"]
                        and (target == before or target["serial"] > before["serial"]))
            check(selected or target != before and follows(before, target), "window did not change")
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
    live = prompt(before, pid)
    check(proof["latest"] == latest and follows(floor, target) and (not page or source == "page")
          and (not bad and target == live or source == "mcp" and bad and bad.get("expired_dialog_id") == target["id"]
               and follows(target, live) and target != live), "dialog changed")
    if source == "page":
        args = {k: request[k] for k in ARGUMENTS if k in request}
        check(only_confirmation(before, args) and args["option"] == proof["option"], "choice needs strategy")
