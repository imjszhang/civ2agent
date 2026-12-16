"""Validate the per-game decision chain identically on the writing and reading hosts."""
import hashlib
import json
import re


PREFIX = "agent/decisions/"
HEAD = PREFIX + "head.json"


def check(condition, message):
    if not condition:
        raise ValueError(message)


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


def ordered_rows(files, gid):
    """Return validated rows, including new-turn prompts preceding the first safe save."""
    rows = []
    for name, data in files.items():
        if not name.casefold().startswith(PREFIX) or name == HEAD:
            continue
        match = re.fullmatch(r"agent/decisions/T([0-9]{4})\.jsonl", name)
        check(match and data.endswith(b"\n") and b"\r" not in data, "invalid decision file")
        turn = int(match.group(1))
        last = 0
        for line in data.splitlines():
            row = _parse(line)
            check(type(row.get("v")) is int and row["v"] == 1 and row.get("id") == gid
                  and _text(row.get("instance_id")) and _text(row.get("at"))
                  and row.get("source") in ("mcp", "page", "cli")
                  and type(row.get("turn")) is int and row["turn"] == turn > 0
                  and type(row.get("seq")) is int and row["seq"] > last, "invalid decision identity or order")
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
    if rows or HEAD in files:
        check(HEAD in files, "missing decision head")
        head = _parse(files[HEAD])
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


def validate(files, gid):
    rows = ordered_rows(files, gid)
    pending = sum(row["kind"] == "intent" for row in rows) - sum(row["kind"] == "result" for row in rows)
    return {"seq": len(rows), "hash": rows[-1]["hash"] if rows else "", "pending": pending}
