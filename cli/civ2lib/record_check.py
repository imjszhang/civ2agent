"""Validate v2 execution chains on both hosts."""
import hashlib
import json
import re
from collections.abc import Sequence
from copy import deepcopy

from civ2lib.operations import path_matches
from civ2lib.board import player_snapshot, player_windows


EXECUTIONS = "executions/"
EXECUTION_HEAD = EXECUTIONS + "head.json"
MODES = ("managed", "generic")

ARGUMENTS = ("unit", "x", "y", "city", "order", "assignment", "item", "item_id", "tax", "science",
             "dialog_id", "option", "text", "edits")
RESULT = ("ok", "error", "effect", "raw_ok", "raw_error", "dispatched", "acknowledgement",
          "action_applied", "requires_response", "window_resolved", "turn_before", "turn_after",
          "turn_advanced", "dialog_id", "dialog", "city_window", "tax_window", "observation_error",
          "expired_dialog_id", "labor_attempt", "labor_verified", "action_path")
_BASE = frozenset("v id instance_id turn seq at source kind request_id prev hash".split())
_FIELDS = {
    "intent": _BASE.union(("command", "args", "snapshot", "context", "action_digest", "turn_key")),
    "result": _BASE.union(RESULT, ("command", "confirms")),
    "arrival": _BASE.union(("from_turn", "turn_proof", "confirmed_by", "dialog_id")),
    "resolution": _BASE.union(("evidence_request_id", "effect", "observed_turn")),
}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def labor_proof(p, args):
    """Native city visit, not a claim that the player's requested change took effect."""
    return (isinstance(p, dict) and set(p) == {
        "v", "game_pid", "turn", "city", "x", "y", "assignment", "stage", "input", "closed"}
        and all(type(p[k]) is int for k in ("v", "game_pid", "turn", "city", "x", "y"))
        and p["v"] == 2 and p["game_pid"] > 0 and p["turn"] > 0 and type(p["closed"]) is bool
        and all(type(args.get(k)) is int and p[k] == args[k] >= 0 for k in ("city", "x", "y"))
        and p["assignment"] == args.get("assignment") in ("work", "entertain")
        and ((p["input"] == "none" and p["stage"] in
              ("show", "city", "workers", "desktop", "lock", "owner", "point", "ready", "close", "modal"))
             or (p["input"] == "entered" and p["stage"] in
                 ("call", "city", "close", "lock", "desktop", "modal"))
             or (p["input"] == "returned" and p["stage"] in
                 ("done", "city", "close", "lock", "desktop", "modal")))
        and (p["stage"] != "modal" or not p["closed"]))


def labor_refused(p):
    return p["input"] == "none" and p["closed"] is True and p["stage"] in ("owner", "point", "ready")


def check_labor(row, intent):
    p = row.get("labor_attempt")
    if "labor_attempt" in row or "labor_verified" in row or row.get("error") == "labor_blocked":
        check(row["command"] == "labor" and row.get("action_path") == "game_resources"
              and labor_proof(p, intent["args"]) and
              row["seq"] == intent["seq"] + 1 and p["turn"] == intent["turn"], "invalid labor attempt")
        if "labor_verified" in row or row.get("error") == "labor_blocked" or row.get("dispatched") is False:
            check(labor_refused(p) and row.get("labor_verified") is True and row.get("error") == "labor_blocked"
                  and row.get("effect") == "blocked" and row.get("raw_error") == "game_fault"
                  and row.get("turn_before") == row.get("turn_after") == p["turn"]
                  and all(row.get(k) is False for k in ("ok", "raw_ok", "action_applied", "dispatched",
                          "acknowledgement", "requires_response", "turn_advanced"))
                  and all(k in row and row[k] is None for k in ("dialog_id", "dialog", "city_window", "tax_window"))
                  and not row.get("observation_error"), "invalid labor refusal")
        elif row.get("effect") != "unknown":
            check(p["stage"] == "done" and p["input"] == "returned" and p["closed"] and
                  row.get("raw_ok") is True and row.get("dispatched") is True and
                  row.get("effect") in ("applied", "unchanged"), "invalid labor effect")
    elif row["command"] == "labor":
        check(row.get("effect") not in ("applied", "unchanged") and row.get("action_applied") is not True,
              "missing labor attempt")
        check(not (row.get("dispatched") is False and "game_fault" in (row.get("error"), row.get("raw_error"))),
              "unverified labor refusal")


def version(session):
    """Refuse missing, mixed and unsupported formats before accepting any record."""
    check(isinstance(session, dict), "invalid execution session")
    v = session.get("turn_records")
    check(type(v) is int and v == 2, "unsupported execution format")
    check(session.get("record_mode") in MODES, "invalid execution mode")
    check(type(session.get("lifecycle")) is int and session["lifecycle"] == 1, "invalid execution lifecycle")
    check(not {"review_only", "review_format", "request", "guide", "rule", "notes", "strategy",
               "last_run", "decisions", "decision", "plan", "plan_id"}.intersection(session),
          "mixed execution session")
    if "imported" in session:
        check(session["imported"] is True and session["record_mode"] == "generic", "invalid native import")
    return v


def _execution(row, mode):
    kind = row.get("kind")
    check(isinstance(kind, str) and kind in _FIELDS and row.keys() <= _FIELDS[kind], "invalid execution fields")
    if kind == "intent":
        check(isinstance(row.get("args"), dict) and row["args"].keys() <= set(ARGUMENTS),
              "invalid execution arguments")
        if "snapshot" in row:
            check(player_snapshot(row["snapshot"]), "invalid player snapshot")
        if "context" in row:
            context = row["context"]
            check(isinstance(context, dict) and context.keys() <= {"dialog", "city_window", "tax_window", "notice"}
                  and player_windows(context), "invalid execution context")
        if "action_digest" in row:
            check(row["source"] == "mcp" and mode == "managed" and isinstance(row["action_digest"], str)
                  and re.fullmatch("[a-f0-9]{64}", row["action_digest"]), "invalid action digest")
        elif mode == "managed" and row["source"] == "mcp":
            raise ValueError("missing managed action digest")
    elif kind == "result":
        check(player_windows(row), "invalid execution result")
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
        raise ValueError("invalid execution JSON") from exc
    check(isinstance(row, dict), "invalid execution object")
    return row


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def turn_key(instance, request):
    return hashlib.sha256((instance + ":" + request).encode("utf-8")).hexdigest()[:32]


def check_progress(proof, intent, pid):
    """One native observation contract for direct, answered and delayed arrivals."""
    check(isinstance(proof, dict) and set(proof) == {
        "origin", "turn_key", "game_pid", "from_turn", "turn", "arrived", "ready", "input", "confirmations"
    }, "invalid native progress")
    check(intent.get("command") == "end-turn" and proof["origin"] == intent["request_id"]
          and proof["turn_key"] == intent.get("turn_key") == turn_key(intent["instance_id"], proof["origin"])
          and type(pid) is int and type(proof["game_pid"]) is int and proof["game_pid"] == pid > 0
          and type(proof["from_turn"]) is int and proof["from_turn"] == intent["turn"]
          and type(proof["turn"]) is int and proof["turn"] == proof["from_turn"] + 1
          and proof["arrived"] is True and type(proof["ready"]) is bool
          and proof["input"] in ("menu", "enter") and type(proof["confirmations"]) is int
          and 0 <= proof["confirmations"] <= int(proof["input"] == "menu"), "unverified turn progress")


def _confirmed(rows, row, intent, result, proof):
    # A delayed arrival is one atomic append, never a made-up response action.
    # Replay the full suffix, not just the latest pair or its dialog title.
    from civ2lib import modal
    prefix = rows[:row["seq"]-1]
    check(row["source"] == "mcp" and intent.get("action_digest") and result is not None and
          row["request_id"] == proof["origin"] and unresolved(prefix) == [result],
          "wrong pending turn")
    anchor = dict(id=row["id"], instance_id=row["instance_id"], request=row["request_id"],
                  game_pid=proof["game_pid"], turn=row["from_turn"], action=intent["action_digest"],
                  seq=result["seq"], hash=result["hash"])
    target, _, page = modal.replay(prefix, anchor)
    check(not page and modal.can_leave(target) and "dialog_id" in row, "unverified turn interface")
    window = row["dialog_id"]
    check((window is None and proof["ready"]) or
          (isinstance(window, str) and re.fullmatch(str(proof["game_pid"])+r"-[1-9][0-9]{0,15}", window)
           and target["serial"] < int(window.split("-")[1]) < 2**53 and not proof["ready"]),
          "unverified next turn window")


def _indices():
    return {}, {}, set(), set(), set(), {}, set()


def _links(rows, *, start=0, indices=None):
    # Exactly the same state machine checks full chains and extensions. Keep
    # the whole sequence available for the exceptional delayed modal replay.
    intents, results, arrivals, transitions, confirmations, tracked, confirmed = (
        _indices() if indices is None else indices)
    for row in rows[start:] if start else rows:
        kind, rid = row.get("kind"), row.get("request_id")
        check(isinstance(rid, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,96}", rid),
              "invalid execution request")
        if kind == "intent":
            check(rid not in intents and rid not in confirmations, "duplicate execution request")
            if "turn_key" in row:
                check(row.get("command") == "end-turn" and row["turn_key"] == turn_key(row["instance_id"], rid),
                      "wrong turn key")
                key = (row["instance_id"], row["turn"])
                prior = tracked.get(key)
                check(not prior or results.get(prior, {}).get("dispatched") is False,
                      "repeated end-turn after possible dispatch")
                tracked[key] = rid
            check(_text(row.get("command")) and isinstance(row.get("args"), dict), "invalid action intent")
            if "snapshot" in row:
                check(isinstance(row["snapshot"], dict) and row["snapshot"].get("turn") == row["turn"],
                      "wrong intent snapshot")
            intents[rid] = row
        elif kind in ("result", "resolution", "arrival"):
            intent = intents.get(rid)
            check(intent is not None, "execution without intent")
            if kind == "arrival":
                transition = (row["instance_id"], row["turn"])
                check(rid not in arrivals and transition not in transitions and type(row.get("from_turn")) is int
                      and row["instance_id"] == intent["instance_id"] and row["from_turn"] == intent["turn"]
                      and row["turn"] == row["from_turn"] + 1, "invalid turn arrival")
                arrivals.add(rid)
                transitions.add(transition)
                proof = row.get("turn_proof")
                tracker = tracked.get((row["instance_id"], row["from_turn"]))
                if tracker or "turn_proof" in row or "confirmed_by" in row:
                    check(isinstance(proof, dict) and _text(proof.get("origin")) and proof["origin"] == tracker,
                          "missing progress origin")
                    origin = intents[proof["origin"]]
                    check_progress(proof, origin, proof.get("game_pid"))
                    original = results.get(proof["origin"])
                    check(origin["instance_id"] == row["instance_id"] and origin["turn"] == row["from_turn"]
                          and original and original.get("dispatched") is True, "unbound progress")
                    if "confirmed_by" in row:
                        key = row["confirmed_by"]
                        check(_text(key) and re.fullmatch(r"[a-zA-Z0-9._:-]{1,96}", key) and key not in intents
                              and key not in confirmations, "invalid confirmation request")
                        confirmations.add(key)
                        confirmed.add(rid)
                        _confirmed(rows, row, origin, original, proof)
                    else:
                        r = results.get(rid)
                        check(r and r["seq"] + 1 == row["seq"] and r.get("turn_after") == row["turn"]
                              and r.get("turn_advanced") is True and r.get("dispatched") is True
                              and r.get("action_applied") is True and r.get("ok") is True
                              and (r is original or original["effect"] == "unknown" and r["command"] == "respond"),
                              "unverified advance result")
                check("dialog_id" not in row or "confirmed_by" in row, "extra arrival data")
            elif kind == "result":
                check(rid not in results and all(row.get(k) == intent[k] for k in
                      ("turn", "command", "instance_id", "source")), "invalid action result")
                check(not row.get("acknowledgement") or row.get("dispatched") is False,
                      "acknowledgement marked dispatched")
                if "action_path" in row:
                    check(path_matches(row["command"], row["action_path"]), "wrong action path")
                check_labor(row, intent)
                if "expired_dialog_id" in row:
                    old = row["expired_dialog_id"]
                    check(_text(old) and re.fullmatch(r"[1-9][0-9]*-[1-9][0-9]*", old)
                          and row["command"] in ("respond", "close-city", "rates", "produce")
                          and row["seq"] == intent["seq"] + 1 and intent["args"].get("dialog_id") == old
                          and "dialog_id" in row and row["dialog_id"] != old
                          and row.get("error") == row.get("raw_error") == "stale_dialog"
                          and row.get("effect") == "blocked" and not row.get("window_resolved")
                          and row.get("turn_before") == row.get("turn_after") == row["turn"]
                          and all(row.get(k) is False for k in ("ok", "raw_ok", "dispatched",
                                  "action_applied", "acknowledgement", "turn_advanced")),
                          "invalid pre-dispatch window refusal")
                if "confirms" in row:
                    ref = row["confirms"]
                    check(row.get("acknowledgement") is True and _text(ref) and ref in results
                          and results[ref].get("dispatched") is True
                          and results[ref]["command"] == row["command"] == "end-turn"
                          and results[ref]["instance_id"] == row["instance_id"], "invalid confirmation")
                results[rid] = row
            elif rid in confirmed:
                check(False, "duplicated late resolution")
            elif "evidence_request_id" in row:
                ref = row["evidence_request_id"]
                check(_text(ref) and ref in results and ref != rid, "invalid resolution reference")
        else:
            raise ValueError("invalid execution kind")


def _read(files, gid, v, mode, *, prior, count, previous):
    """Validate file boundaries and the global chain from a proven byte prefix."""
    rows = []
    bodies = {}
    check(type(v) is int and v == 2 and mode in MODES, "unsupported execution format or mode")
    prefix, head_name = EXECUTIONS, EXECUTION_HEAD
    check(head_name in files, "missing execution head")
    for name, data in files.items():
        check(name.casefold().split("/")[0] not in ("agent", "brief.md", "runs", "runs.jsonl"),
              "mixed record formats")
        if not name.casefold().startswith(prefix) or name == head_name:
            continue
        check(isinstance(data, (bytes, bytearray)), "invalid execution file")
        data = bytes(data)
        bodies[name] = data
        old = prior.get(name)
        if old is not None:
            if data is old:
                continue
            check(data.startswith(old), "changed execution prefix")
            data = data[len(old):]
            if not data:
                continue
        match = re.fullmatch(re.escape(prefix) + r"T([0-9]{4})\.jsonl", name)
        check(match and data.endswith(b"\n") and b"\r" not in data, "invalid execution file")
        turn = int(match.group(1))
        # Every historical per-file tail was <= count. An append must follow
        # the global tail even if it adds evidence to a much older turn.
        last = count
        for line in data.splitlines():
            row = _parse(line)
            check(type(row.get("v")) is int and row["v"] == v and row.get("id") == gid
                  and _text(row.get("instance_id")) and _text(row.get("at"))
                  and row.get("source") in ("mcp", "page", "cli")
                  and type(row.get("turn")) is int and row["turn"] == turn > 0
                  and type(row.get("seq")) is int and row["seq"] > last, "invalid execution identity or order")
            _execution(row, mode)
            last = row["seq"]
            rows.append(row)
    # Late evidence may append to an earlier turn's file. Order within each file
    # is checked above before merging all files in global sequence order.
    rows.sort(key=lambda row: row["seq"])
    check(prior.keys() <= bodies.keys(), "missing execution prefix")
    for seq, row in enumerate(rows, count + 1):
        check(row["seq"] == seq and row.get("prev") == previous and row.get("hash") == digest(row),
              "broken execution chain")
        previous = row["hash"]
    head = _parse(files[head_name])
    check(type(head.get("seq")) is int and head == {"seq": count + len(rows), "hash": previous},
          "wrong execution head")
    return rows, bodies


def ordered_rows(files, gid, v=2, *, mode):
    """Return validated rows, including new-turn prompts preceding the first safe save."""
    rows, _ = _read(files, gid, v, mode, prior={}, count=0, previous="")
    _links(rows)
    return rows


def _update_pending(pending, rows):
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
        elif kind == "resolution" or kind == "arrival" and "confirmed_by" in row:
            pending.pop(rid, None)


def unresolved(rows):
    """Only recorded evidence can settle an earlier attempt. Never infer a refusal."""
    if type(rows) is ExecutionRows:
        return rows.unresolved()
    pending = {}
    _update_pending(pending, rows)
    return list(pending.values())


class ExecutionRows(Sequence):
    """Expose ordinary JSON values without lending mutable records to callers."""
    __slots__ = ("__rows", "__pending", "__latest", "__writes", "__sent", "__unknown", "__results")

    def __init__(self, rows, added, prior, results):
        self.__rows = rows
        self.__results = results
        self.__pending = prior.__pending.copy() if prior is not None else {}
        self.__writes = prior.__writes.copy() if prior is not None else {}
        self.__sent = prior.__sent.copy() if prior is not None else set()
        self.__unknown = prior.__unknown.copy() if prior is not None else {}
        self.__latest = prior.__latest if prior is not None else None
        _update_pending(self.__pending, added)
        for row in added:
            self.__latest = max(self.__latest or 0, row["turn"])
            if type(row.get("turn_after")) is int:
                self.__latest = max(self.__latest, row["turn_after"])
            if row["kind"] == "result":
                if row.get("dispatched") is True:
                    self.__writes[row["turn"]] = row["seq"]
                if row["command"] == "end-turn" and row.get("dispatched") is not False:
                    self.__sent.add((row["instance_id"], row["turn"]))
                # Acknowledgement can permit continuation without proving
                # the original effect. Keep that distinct from pending.
                if row.get("effect") == "unknown":
                    self.__unknown.setdefault(row["request_id"], row)
            elif row["kind"] == "resolution" or "confirmed_by" in row:
                self.__unknown[row["request_id"]] = None

    def __len__(self):
        return len(self.__rows)

    def __getitem__(self, key):
        if isinstance(key, slice):
            return deepcopy(list(self.__rows[key]))
        return deepcopy(self.__rows[key])

    def __eq__(self, other):
        if type(other) is ExecutionRows:
            return self.__rows == other.__rows
        if not isinstance(other, (list, ExecutionRows)):
            return NotImplemented
        return len(self) == len(other) and all(a == b for a, b in zip(self, other))

    def hash_at(self, seq):
        return self.__rows[seq-1]["hash"] if seq else ""

    def unresolved(self):
        return deepcopy(list(self.__pending.values()))

    def unproven_results(self):
        return deepcopy([r for r in self.__unknown.values() if r is not None])

    def result(self, rid):
        return deepcopy(self.__results.get(rid, {}))

    def end_requested(self, instance, turn):
        return (instance, turn) in self.__sent

    def beyond(self, turn):
        return self.__latest is not None and self.__latest > turn

    def changed(self, turn, seq):
        return self.__writes.get(turn, 0) > seq


class ExecutionPrefix:
    """An in-memory proof of an exact set of v2 execution file prefixes.

    The first read must be complete. Never seed from caller-supplied row
    objects, file metadata, or an unverified head. Each extension is a branch:
    an invalid append or a later failure to install it leaves its parent valid.
    """
    __slots__ = ("__identity", "__bodies", "__rows", "__indices", "__view")

    def __init__(self, files, gid, v=2, *, mode):
        self.__identity = (gid, v, mode)
        rows, self.__bodies = _read(files, gid, v, mode, prior={}, count=0, previous="")
        self.__rows = tuple(rows)
        self.__indices = _indices()
        _links(self.__rows, indices=self.__indices)
        self.__view = ExecutionRows(self.__rows, rows, None, self.__indices[1])

    @property
    def rows(self):
        return self.__view

    def unresolved(self):
        return self.__view.unresolved()

    def summary(self):
        intents, results = self.__indices[:2]
        return {"seq": len(self.__rows), "hash": self.__rows[-1]["hash"] if self.__rows else "",
                "pending": len(intents) - len(results)}

    def extend(self, files, gid, v=2, *, mode):
        check(self.__identity == (gid, v, mode), "different execution identity")
        count = len(self.__rows)
        added, bodies = _read(files, gid, v, mode, prior=self.__bodies, count=count,
                              previous=self.__rows[-1]["hash"] if count else "")
        if not added:
            return self
        result = object.__new__(ExecutionPrefix)
        result.__identity = self.__identity
        result.__bodies = bodies
        result.__rows = self.__rows + tuple(added)
        # Shallow copies isolate index mutations without reparsing, copying
        # nested snapshots or rehashing any previous record.
        result.__indices = tuple(index.copy() for index in self.__indices)
        _links(result.__rows, start=count, indices=result.__indices)
        result.__view = ExecutionRows(result.__rows, added, self.__view, result.__indices[1])
        return result


def validate(files, gid, v=2, *, mode):
    rows = ordered_rows(files, gid, v, mode=mode)
    pending = sum(row["kind"] == "intent" for row in rows) - sum(row["kind"] == "result" for row in rows)
    return {"seq": len(rows), "hash": rows[-1]["hash"] if rows else "", "pending": pending}
