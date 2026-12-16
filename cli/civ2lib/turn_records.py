"""Append v1 decisions or v2 executions in order, independent of Gate receipt updates."""
import json
import os
import tempfile
import uuid
from contextlib import contextmanager, nullcontext

from civ2lib import receipts, record_check
from civ2lib.board import without_lease
from civ2lib.pipe import fail
from civ2lib.store import SessionError, now, require_active


def _replace(path, data, staging):
    with tempfile.NamedTemporaryFile(dir=staging, delete=False) as tmp:
        try:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        except OSError:
            tmp.close()
            os.unlink(tmp.name)
            raise
    try:
        os.replace(tmp.name, path)
    finally:
        if os.path.exists(tmp.name):
            os.unlink(tmp.name)


def _encode(row):
    return (json.dumps(row, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode()


@contextmanager
def reserve(path, session, *, closing=False):
    # The web Gate serializes MCP and page writes. A simultaneous direct CLI
    # process must not dispatch in the gap between our intent and result.
    with (path.parent / ".turn-writer").open("a+b") as handle:
        try:
            if os.name == "nt":
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise SessionError("busy", "对局记录正在写入", dispatched=False) from exc
        active, current = require_active(session["id"], session["instance_id"])
        if active != path or (not closing and current.get("status") != "active"):
            raise SessionError("wrong_game", "对局已变化", dispatched=False)
        yield current


@contextmanager
def locked(path, session, *, closing=False):
    with reserve(path, session, closing=closing) as current:
        yield Records(path, current)


class Records:
    def __init__(self, path, session):
        self.path, self.session = path, session
        self.version = record_check.version(session)
        self.prefix = record_check.EXECUTIONS if self.version == 2 else record_check.PREFIX
        self.folder = path / self.prefix
        if self.folder.resolve() != self.folder:
            raise ValueError("invalid decision directory")
        if self.version == 1:
            self.folder.mkdir(parents=True, exist_ok=True)
        self.files = {}
        for f in self.folder.iterdir():
            if f.is_symlink() or not f.is_file():
                raise ValueError("invalid decision path")
            self.files[self.prefix + f.name] = f.read_bytes()
        # A process can die between the two atomic replaces. Finish only a
        # verified extension of this game's exact prefix, never resend an action.
        self.pending = path.parent / (".turn-" + path.name + ".pending")
        if self.pending.exists():
            self._install(json.loads(self.pending.read_bytes()))
        self.rows = self._validate(self.files)

    def _validate(self, files):
        return record_check.ordered_rows(files, self.path.name, self.version, mode=self.session.get("record_mode"))

    def _install(self, row):
        tag = f"T{row['turn']:04d}.jsonl"
        key = self.prefix + tag
        head = self.prefix + "head.json"
        body = self.files.get(key, b"")
        line = _encode(row)
        if not body.endswith(line):
            body += line
        updated = {**self.files, key: body, head: _encode(dict(seq=row["seq"], hash=row["hash"]))}
        rows = self._validate(updated)
        if head in self.files:
            old = json.loads(self.files[head])
            if old not in ({"seq": row["seq"]-1, "hash": row["prev"]},
                           {"seq": row["seq"], "hash": row["hash"]}):
                raise ValueError("conflicting decision head")
        elif row["seq"] != 1:
            raise ValueError("missing decision head")
        if not self.pending.exists():
            _replace(self.pending, line, self.path.parent)
        if row["kind"] == "plan":
            # Both Markdown views are projections of this exact revision.
            # Crash recovery can finish them from the same private pending row.
            strategy = self.path / "agent" / "strategy"
            if strategy.resolve() != strategy:
                raise ValueError("invalid strategy path")
            strategy.mkdir(exist_ok=True)
            data = row["text"].encode()
            _replace(strategy / f"T{row['turn']:04d}.md", data, self.path.parent)
            _replace(strategy.parent / "strategy.md", data, self.path.parent)
        for name in (key, head):
            if updated[name] != self.files.get(name):
                _replace(self.path / name, updated[name], self.path.parent)
        self.pending.unlink()
        self.files, self.rows = updated, rows

    def add(self, kind, source, turn, rid, **payload):
        row = dict(v=self.version, id=self.path.name, instance_id=self.session["instance_id"],
                   turn=turn, seq=len(self.rows)+1, at=now(), source=source, kind=kind,
                   request_id=rid, prev=self.rows[-1]["hash"] if self.rows else "", **payload)
        row["hash"] = record_check.digest(row)
        self._install(row)

    def latest(self, kind, turn=None):
        return next((r for r in reversed(self.rows) if r["kind"] == kind and
                     (turn is None or r["turn"] == turn)), None)


def position(path, session, turn):
    return check_position(Records(path.resolve(), session).rows, session, turn)


def check_position(rows, session, turn):
    """Verify that this save covers a real prefix of this game's decisions."""
    if any(row["turn"] > turn or (type(row.get("turn_after")) is int and row["turn_after"] > turn)
           for row in rows):
        raise SessionError("wrong_game", "决策记录已超过当前回合，拒绝回退")
    seq = session.get("saved_seq", 0)
    if (type(seq) is not int or not 0 <= seq <= len(rows)
            or session.get("saved_hash", "") != (rows[seq-1]["hash"] if seq else "")):
        raise SessionError("game_fault", "上次保存时的决策记录无法核对")
    changed = any(row["kind"] == "result" and row.get("dispatched") is True and row["turn"] == turn
                  for row in rows[seq:])
    head = dict(seq=len(rows), hash=rows[-1]["hash"] if rows else "")
    return head, changed, record_check.unresolved(rows)


def finish(path, session, result, *, reserved=False):
    """Publish any interrupted append before releasing the lock. Never infer a result."""
    if session.get("turn_records") not in (1, 2):
        return
    try:
        with (nullcontext(Records(path, session)) if reserved else locked(path, session, closing=True)) as log:
            result["record_seq"] = len(log.rows)
            pending = len(record_check.unresolved(log.rows))
            if pending:
                result.update(record_error="result_unverified", pending_records=pending)
    except (SessionError, ValueError, KeyError, TypeError, OSError):
        result["record_error"] = "history_unverified"


def _phrase(s):
    if not isinstance(s, str) or not s.strip() or len(s) > 1024:
        raise ValueError("需提供简短的非空说明")
    return s


def write_plan(path, session, args):
    if session.get("turn_records") != 1:
        raise SessionError("usage", "仅 v1 对局接收主机策略", dispatched=False)
    turn, steps, rid = args.get("turn"), args.get("steps"), args.get("request_id")
    if type(turn) is not int or not isinstance(steps, list) or not 1 <= len(steps) <= 128:
        raise ValueError("结构化计划需提供 turn 和 1 至 128 个步骤")
    fields = dict(text=args["text"], steps=[_phrase(s) for s in steps], plan_id=rid)
    if "reason" in args:
        fields["reason"] = _phrase(args["reason"])
    with locked(path, session) as log:
        _, _, pending = check_position(log.rows, log.session, turn)
        if pending:
            raise SessionError("record_error", "存在待核实操作，暂停接收计划", dispatched=False)
        if turn != log.session.get("saved_turn") or turn != log.session.get("turn"):
            raise SessionError("wrong_game", "请核实当前回合及存档", dispatched=False)
        old = log.latest("plan", turn)
        if old:
            fields["replaces"] = old["plan_id"]
        seen = set()
        for key in ("skipped", "cancelled"):
            if key in args:
                values = args[key]
                if not isinstance(values, list):
                    raise ValueError("需提供步骤编号列表")
                for n in values:
                    if type(n) is not int or not old or not 1 <= n <= len(old["steps"]) or n in seen:
                        raise ValueError("上一版步骤编号无效或重复")
                    seen.add(n)
                fields[key] = values
        log.add("plan", args.get("source", "cli"), turn, rid, **fields)
        return dict(id=path.name, turn=turn, plan_id=rid, record_seq=len(log.rows))


def _intent(log, name, req, before, source):
    fields = dict(command=name, args={k: req[k] for k in record_check.ARGUMENTS if k in req})
    turn = before["turn"]
    if source == "mcp" and log.version == 2:
        if json.loads(os.environ.get("CIV2_DECISION", "{}")) != {} or not os.environ.get("CIV2_REQUEST_ID"):
            raise SessionError("usage", "v2 需要原请求编号且不接受私人策略参数", dispatched=False)
        if log.session["record_mode"] == "managed":
            # The gateway authorizes player-facing references; args contains
            # their native equivalents. Never include a private plan here.
            fields["action_digest"] = os.environ.get("CIV2_ACTION_DIGEST")
    elif source == "mcp":
        meta = json.loads(os.environ.get("CIV2_DECISION", "{}"))
        if "decision" in meta:
            fields["decision"] = _phrase(meta["decision"])
        if "plan_id" in meta or "step" in meta:
            plan = log.latest("plan", turn)
            step = meta.get("step")
            if not plan or meta.get("plan_id") != plan["plan_id"] or type(step) is not int or \
                    not 1 <= step <= len(plan["steps"]) or plan["instance_id"] != log.session["instance_id"]:
                raise SessionError("usage", "请关联本实例当前回合最新计划及有效步骤", dispatched=False)
            fields.update(plan_id=plan["plan_id"], step=step)
    if log.session.get("saved_turn") != turn:
        fields["snapshot"] = without_lease(before)
    else:
        fields["context"] = {k: before[k] for k in
                             ("dialog", "city_window", "tax_window", "notice") if before.get(k)}
    return fields


def _evidence(log, source, turn, rid, result):
    fields = without_lease({k: result[k] for k in record_check.RESULT if k in result})
    fields["command"] = result["command"]
    if result.get("acknowledgement"):
        # Never skip an intervening uncertain attempt to confirm an older advance.
        attempts = {r["request_id"]: r for r in log.rows if r["kind"] == "result"}
        for row in reversed(log.rows):
            if row["kind"] != "intent" or row["command"] != "end-turn" or row["request_id"] == rid:
                continue
            prior = attempts.get(row["request_id"], {})
            if prior.get("acknowledgement") or prior.get("dispatched") is False:
                continue
            if (prior.get("dispatched") is True and row["turn"] + 1 == turn
                    and row["instance_id"] == log.session["instance_id"]):
                fields["confirms"] = row["request_id"]
            break
    log.add("result", source, turn, rid, **fields)
    after = result.get("turn_after")
    if type(after) is int and after > turn and result.get("turn_before") == turn:
        log.add("arrival", source, after, rid, from_turn=turn)
    # Advancing or answering a prompt permits continuation. It need not
    # establish the original action's effect.
    if result.get("window_resolved") or result.get("turn_advanced") or (
            result.get("action_applied") and result.get("requires_response") is False):
        done = {r["request_id"] for r in log.rows if r["kind"] == "resolution"}
        for r in log.rows:
            if (r["kind"] == "result" and r.get("effect") == "unknown" and r["request_id"] not in done
                    and r["instance_id"] == log.session["instance_id"] and r["request_id"] != rid
                    and (r.get("requires_response") or result.get("turn_advanced"))):
                log.add("resolution", source, r["turn"], r["request_id"], evidence_request_id=rid,
                        observed_turn=after, effect="unknown")


def pending_window(rows, pending, instance):
    """Follow only proven, same-instance responses from a pending action to the current popup."""
    if not pending or not all(r.get("requires_response") and r["instance_id"] == instance for r in pending):
        return None
    start = pending[-1]
    window = start.get("dialog_id")
    intent = None
    for row in rows[start["seq"]:]:
        if row["instance_id"] != instance or not window:
            return None
        if row["kind"] == "intent":
            if intent or row["command"] not in ("respond", "close-city", "rates", "produce"):
                return None
            if row.get("args", {}).get("dialog_id") != window:
                return None
            intent = row["request_id"]
        elif row["kind"] == "result":
            if (row["request_id"] != intent or row.get("dispatched") is not True
                    or row.get("action_applied") is not True or not row.get("requires_response")):
                return None
            window = row.get("dialog_id")
            intent = None
        elif row["kind"] != "arrival":
            return None
    return None if intent else window


def act(name, req, dispatch, transact):
    """Entry for an already admitted action, inside the desktop writer guard."""
    from civ2lib import saves
    try:
        path, session = require_active(os.environ.get("CIV2_EXPECTED_ID"), os.environ.get("CIV2_EXPECTED_INSTANCE"))
    except SessionError as exc:
        return receipts.blocked(name, exc.response)
    if session.get("turn_records") not in (1, 2) or session.get("status") in ("setup", "starting", "failed"):
        return dispatch()
    source = os.environ.get("CIV2_ACTION_SOURCE", "cli")
    rid = os.environ.get("CIV2_REQUEST_ID") or uuid.uuid4().hex
    result = None
    try:
        with locked(path, session) as log:
            before = receipts.observe(transact, 5)
            bad = receipts.guard(req, before) if before.get("ok") else before
            if bad:
                return receipts.blocked(name, bad)
            turn = before["turn"]
            session = log.session
            _, _, pending = check_position(log.rows, session, turn)
            if pending and not (name in ("respond", "close-city", "rates", "produce")
                                and (before.get("dialog") or before.get("city_window") or before.get("tax_window"))
                                and before.get("dialog_id") and pending_window(
                                    log.rows, pending, session["instance_id"]) == before["dialog_id"]):
                raise SessionError("record_error", "存在待核实操作，停止派发", dispatched=False)
            if session.get("saved_turn") != turn and (
                    before.get("dialog") or before.get("city_window") or before.get("tax_window")):
                full = receipts.send(transact, {"op":"snapshot"}, 5)
                bad = receipts.guard(req, full) if full.get("ok") else full
                if bad:
                    return receipts.blocked(name, bad)
                before = full
            cp = saves.auto_checkpoint(path, session, before)
            if cp and not cp.get("verified") and not (
                    cp.get("error") == "modal_open" and name in ("respond", "close-city", "rates", "produce")):
                return receipts.blocked(name, fail(cp["error"], "回合存盘待核实，未派发", checkpoint=cp), before)
            if cp and cp.get("redirected"):
                return receipts.blocked(name, fail("wrong_game", "首盘已重载，请刷新实体后重新决策", checkpoint=cp), before)
            fields = _intent(log, name, req, before, source)
            log.add("intent", source, turn, rid, **fields)
            try:
                result = dispatch()
            except Exception:
                # Once dispatch starts, never report a safe-to-retry refusal.
                result = fail("cli_fault", "派发结果未核实，请核对原请求",
                              effect="unknown", dispatched=None, turn_before=turn)
            try:
                _evidence(log, source, turn, rid, dict(result, command=name))
                result["record_seq"] = len(log.rows)
                if cp:
                    result["checkpoint"] = cp
                if result.get("effect") not in ("unknown", "blocked") and (
                        result.get("turn_advanced") or session.get("saved_turn") != turn or name == "respond"):
                    after = receipts.observe(transact, 5)
                    if after.get("ok") and after["turn"] != session.get("saved_turn"):
                        saved = saves.auto_checkpoint(path, session, after)
                        if saved:
                            result["checkpoint"] = saved
                    elif not after.get("ok"):
                        result["checkpoint"] = dict(verified=False, pending=True, error=after.get("error"))
            except (OSError, ValueError, SessionError, KeyError, TypeError):
                result["record_error"] = "result_unverified"
            return result
    except (OSError, ValueError, KeyError, TypeError, SessionError) as exc:
        if result is not None:
            return dict(result, record_error="result_unverified")
        error = exc.response if isinstance(exc, SessionError) else fail("record_error", "无法核实决策记录，未派发")
        return receipts.blocked(name, error)
