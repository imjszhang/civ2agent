"""Validate decision (v1) and execution-only (v2) chains on both hosts."""
import hashlib
import json
import re


PREFIX = "agent/decisions/"
HEAD = PREFIX + "head.json"
EXECUTIONS = "executions/"
EXECUTION_HEAD = EXECUTIONS + "head.json"
MODES = ("managed", "generic")

ARGUMENTS = ("unit", "x", "y", "city", "order", "item", "item_id", "tax", "science",
             "dialog_id", "option", "text", "edits")
RESULT = ("ok", "error", "effect", "raw_ok", "raw_error", "dispatched", "acknowledgement",
          "action_applied", "requires_response", "window_resolved", "turn_before", "turn_after",
          "turn_advanced", "dialog_id", "dialog", "city_window", "tax_window", "observation_error")
_BASE = frozenset("v id instance_id turn seq at source kind request_id prev hash".split())
_FIELDS = {
    "intent": _BASE.union(("command", "args", "snapshot", "context", "action_digest")),
    "result": _BASE.union(RESULT, ("command", "confirms")),
    "arrival": _BASE.union(("from_turn",)),
    "resolution": _BASE.union(("evidence_request_id", "effect", "observed_turn")),
}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def version(session):
    """Only original unversioned games qualify for legacy behavior."""
    if "turn_records" not in session:
        check("record_mode" not in session, "missing record version")
        return 0
    v = session["turn_records"]
    check(type(v) is int and v in (1, 2), "unknown decision format")
    if v == 2:
        check(session.get("record_mode") in MODES, "invalid execution mode")
        check(type(session.get("lifecycle")) is int and session["lifecycle"] == 1, "invalid execution lifecycle")
        check(not {"request", "guide", "rule", "notes", "strategy", "last_run"}.intersection(session),
              "private fields in execution session")
    else:
        check("record_mode" not in session, "execution mode on legacy session")
    return v


def _execution(row, mode):
    kind = row.get("kind")
    check(isinstance(kind, str) and kind in _FIELDS and row.keys() <= _FIELDS[kind], "invalid execution fields")
    if kind == "intent":
        check(isinstance(row.get("args"), dict) and row["args"].keys() <= set(ARGUMENTS),
              "invalid execution arguments")
        if "action_digest" in row:
            check(row["source"] == "mcp" and mode != "generic" and isinstance(row["action_digest"], str)
                  and re.fullmatch("[a-f0-9]{64}", row["action_digest"]), "invalid action digest")
        elif mode == "managed" and row["source"] == "mcp":
            raise ValueError("missing managed action digest")
    elif kind == "resolution":
        check(_text(row.get("evidence_request_id")), "missing execution evidence")


def digest(row):
    contents = {key: value for key, value in row.items() if key != "hash"}
    data = json.dumps(contents, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def archive_object(pairs):
    """JSON decoder hook, including objects nested inside diagnostics or game state."""
    result = {}
    for key, value in pairs:
        check(key not in result, "duplicate archive field")
        check(key.casefold().replace("_", "").replace("-", "") not in (
            "lease", "token", "authorization", "accesstoken", "devicetoken", "password", "apikey",
        ), "credential in archive record")
        result[key] = value
    return result


def _parse(data):
    try:
        row = json.loads(data.decode("utf-8"), object_pairs_hook=archive_object)
    except (ValueError, RecursionError) as exc:
        raise ValueError("invalid decision JSON") from exc
    check(isinstance(row, dict), "invalid decision object")
    return row


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _plan(row, previous):
    steps = row.get("steps")
    check(row.get("plan_id") == row["request_id"] and _text(row.get("text")) and
          isinstance(steps, list) and steps and all(map(_text, steps)), "invalid decision plan")
    check(row.get("replaces") == (previous["plan_id"] if previous else None), "missing prior plan")
    retired = set()
    for key in ("skipped", "cancelled"):
        values = row.get(key, [])
        check(isinstance(values, list), "invalid step list")
        for step in values:
            check(previous and type(step) is int and 1 <= step <= len(previous["steps"])
                  and step not in retired, "invalid prior step")
            retired.add(step)


def _links(rows):
    latest, intents, results, arrivals, requests = {}, {}, {}, set(), set()
    for row in rows:
        kind, rid = row.get("kind"), row.get("request_id")
        check(isinstance(rid, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,96}", rid),
              "invalid decision request")
        if kind in ("plan", "intent"):
            check(rid not in requests, "duplicate decision request")
            requests.add(rid)
        if kind == "plan":
            _plan(row, latest.get(row["turn"]))
            latest[row["turn"]] = row
        elif kind == "intent":
            check(_text(row.get("command")) and isinstance(row.get("args"), dict), "invalid action intent")
            if "plan_id" in row or "step" in row:
                plan, step = latest.get(row["turn"]), row.get("step")
                check(plan and row.get("plan_id") == plan["plan_id"] and plan["instance_id"] == row["instance_id"]
                      and type(step) is int and 1 <= step <= len(plan["steps"]), "invalid step reference")
            if "snapshot" in row:
                check(isinstance(row["snapshot"], dict) and row["snapshot"].get("turn") == row["turn"],
                      "wrong intent snapshot")
            intents[rid] = row
        elif kind in ("result", "resolution", "arrival"):
            intent = intents.get(rid)
            check(intent is not None, "decision without intent")
            if kind == "arrival":
                check(rid not in arrivals and type(row.get("from_turn")) is int
                      and row["from_turn"] == intent["turn"] < row["turn"],
                      "invalid turn arrival")
                arrivals.add(rid)
            elif kind == "result":
                check(rid not in results and all(row.get(k) == intent[k] for k in
                      ("turn", "command", "instance_id", "source")), "invalid action result")
                check(not row.get("acknowledgement") or row.get("dispatched") is False,
                      "acknowledgement marked dispatched")
                if "confirms" in row:
                    ref = row["confirms"]
                    check(row.get("acknowledgement") is True and _text(ref) and ref in results
                          and results[ref].get("dispatched") is True
                          and results[ref]["command"] == row["command"] == "end-turn"
                          and results[ref]["instance_id"] == row["instance_id"], "invalid confirmation")
                results[rid] = row
            elif "evidence_request_id" in row:
                ref = row["evidence_request_id"]
                check(_text(ref) and ref in results and ref != rid, "invalid resolution reference")
        else:
            raise ValueError("invalid decision kind")


def ordered_rows(files, gid, v=1, *, mode=None):
    """Return validated rows, including new-turn prompts preceding the first safe save."""
    rows = []
    check(type(v) is int and v in (1, 2), "unknown decision format")
    prefix, head_name = (EXECUTIONS, EXECUTION_HEAD) if v == 2 else (PREFIX, HEAD)
    if v == 2:
        check(head_name in files, "missing execution head")
    for name, data in files.items():
        check(not name.casefold().startswith(PREFIX if v == 2 else EXECUTIONS), "mixed record formats")
        if not name.casefold().startswith(prefix) or name == head_name:
            continue
        match = re.fullmatch(re.escape(prefix) + r"T([0-9]{4})\.jsonl", name)
        check(match and data.endswith(b"\n") and b"\r" not in data, "invalid decision file")
        turn = int(match.group(1))
        last = 0
        for line in data.splitlines():
            row = _parse(line)
            check(type(row.get("v")) is int and row["v"] == v and row.get("id") == gid
                  and _text(row.get("instance_id")) and _text(row.get("at"))
                  and row.get("source") in ("mcp", "page", "cli")
                  and type(row.get("turn")) is int and row["turn"] == turn > 0
                  and type(row.get("seq")) is int and row["seq"] > last, "invalid decision identity or order")
            if v == 2:
                _execution(row, mode)
            last = row["seq"]
            rows.append(row)
    # Late evidence may append to an earlier turn's file. Order within each file
    # is checked above before merging all files in global sequence order.
    rows.sort(key=lambda row: row["seq"])
    previous = ""
    for seq, row in enumerate(rows, 1):
        check(row["seq"] == seq and row.get("prev") == previous and row.get("hash") == digest(row),
              "broken decision chain")
        previous = row["hash"]
    if rows or head_name in files:
        check(head_name in files, "missing decision head")
        head = _parse(files[head_name])
        check(type(head.get("seq")) is int and head == {"seq": len(rows), "hash": previous},
              "wrong decision head")
    _links(rows)
    return rows


def unresolved(rows):
    """Only recorded evidence can settle an earlier attempt. Never infer a refusal."""
    pending = {}
    for row in rows:
        kind, rid = row["kind"], row["request_id"]
        if kind == "intent":
            pending[rid] = row
        elif kind == "result":
            if row.get("dispatched") is False or (row.get("dispatched") is True
                    and row.get("effect") in ("applied", "partial", "unchanged", "blocked")):
                pending.pop(rid, None)
            else:
                pending[rid] = row
            if row.get("confirms"):
                pending.pop(row["confirms"], None)
        elif kind == "resolution":
            pending.pop(rid, None)
    return list(pending.values())


def validate(files, gid, v=1, *, mode=None):
    rows = ordered_rows(files, gid, v, mode=mode)
    pending = sum(row["kind"] == "intent" for row in rows) - sum(row["kind"] == "result" for row in rows)
    return {"seq": len(rows), "hash": rows[-1]["hash"] if rows else "", "pending": pending}
