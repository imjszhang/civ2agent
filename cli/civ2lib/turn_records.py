"""Append public executions in order, independent of Gate receipt updates."""
import json
import os
import uuid
from contextlib import contextmanager, nullcontext

from civ2lib import atomic, modal, receipts, record_check, terminal
from civ2lib.atomic import replace as _replace
from civ2lib.board import without_lease
from civ2lib.pipe import fail
from civ2lib.store import SessionError, now, require_active, require_settled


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
        require_settled(path)
        log = Records(path, current)
        before = log.files[record_check.EXECUTION_HEAD]
        yield log
        # One hint per completed transaction, not one per intent/result. The
        # complete length vector also covers late appends to earlier turns.
        # It is outside the game, contains no action data and is never a
        # recovery input. A missing/stale hint costs the exporter extra stats.
        head = log.files[record_check.EXECUTION_HEAD]
        if before != head and current.get("record_mode") == "managed":
            sizes = {k: len(v) for k, v in log.files.items() if k.endswith(".jsonl")}
            hint = dict(v=1, id=path.name, head=json.loads(head), sizes=sizes)
            try:
                atomic.replace(path.parent / (".turn-" + path.name + ".index"), _encode(hint))
            except OSError:
                # A failed optimization cannot invalidate a committed action.
                pass


class Records:
    def __init__(self, path, session):
        self.path, self.session = path, session
        self.version = record_check.version(session)
        self.prefix = record_check.EXECUTIONS
        self.folder = path / self.prefix
        if self.folder.resolve() != self.folder:
            raise ValueError("invalid execution directory")
        self.files = {}
        for f in self.folder.iterdir():
            if f.is_symlink() or not f.is_file():
                raise ValueError("invalid execution path")
            self.files[self.prefix + f.name] = atomic.read(f)
        # A process can die between the two atomic replaces. Finish only a
        # verified extension of this game's exact prefix, never resend an action.
        self.pending = path.parent / (".turn-" + path.name + ".pending")
        self._verified = None
        if self.pending.exists():
            require_settled(path)
            self._install(json.loads(atomic.read(self.pending)))
        else:
            self._verified = self._validate(self.files)

    @property
    def rows(self):
        return self._verified.rows

    def _validate(self, files):
        # Reopening a writer (including crash recovery) always starts from
        # verified disk bytes. Never restore indices from an on-disk cache.
        verify = self._verified.extend if self._verified is not None else record_check.ExecutionPrefix
        return verify(files, self.path.name, self.version, mode=self.session.get("record_mode"))

    def _install(self, row):
        tag = f"T{row['turn']:04d}.jsonl"
        key = self.prefix + tag
        head = self.prefix + "head.json"
        body = self.files.get(key, b"")
        line = _encode(row)
        if not body.endswith(line):
            body += line
        updated = {**self.files, key: body, head: _encode(dict(seq=row["seq"], hash=row["hash"]))}
        verified = self._validate(updated)
        if head in self.files:
            old = json.loads(self.files[head])
            if old not in ({"seq": row["seq"]-1, "hash": row["prev"]},
                           {"seq": row["seq"], "hash": row["hash"]}):
                raise ValueError("conflicting execution head")
        else:
            raise ValueError("missing execution head")
        if not self.pending.exists():
            _replace(self.pending, line, self.path.parent)
        for name in (key, head):
            if updated[name] != self.files.get(name):
                _replace(self.path / name, updated[name], self.path.parent)
        atomic.retry(self.pending.unlink)
        self.files, self._verified = updated, verified

    def add(self, kind, source, turn, rid, **payload):
        row = dict(v=self.version, id=self.path.name, instance_id=self.session["instance_id"],
                   turn=turn, seq=len(self.rows)+1, at=now(), source=source, kind=kind,
                   request_id=rid, prev=self.rows.hash_at(len(self.rows)), **payload)
        row["hash"] = record_check.digest(row)
        self._install(row)


def position(path, session, turn):
    return check_position(Records(path.resolve(), session).rows, session, turn)


def check_position(rows, session, turn):
    """Verify that this save covers a real prefix of this game's executions."""
    indexed = type(rows) is record_check.ExecutionRows
    if (rows.beyond(turn) if indexed else any(
            row["turn"] > turn or (type(row.get("turn_after")) is int and row["turn_after"] > turn)
            for row in rows)):
        raise SessionError("wrong_game", "执行记录已超过当前回合，拒绝回退")
    hash_at = rows.hash_at if indexed else lambda n: rows[n-1]["hash"] if n else ""
    seq = session.get("saved_seq", 0)
    if (type(seq) is not int or not 0 <= seq <= len(rows)
            or session.get("saved_hash", "") != hash_at(seq)):
        raise SessionError("game_fault", "上次保存时的执行记录无法核对")
    changed = rows.changed(turn, seq) if indexed else any(
        row["kind"] == "result" and row.get("dispatched") is True and row["turn"] == turn for row in rows[seq:])
    head = dict(seq=len(rows), hash=hash_at(len(rows)))
    return head, changed, record_check.unresolved(rows)


def finish(path, session, result, *, reserved=False):
    """Publish any interrupted append before releasing the lock. Never infer a result."""
    try:
        with (nullcontext(Records(path, session)) if reserved else locked(path, session, closing=True)) as log:
            result["record_seq"] = len(log.rows)
            pending = len(record_check.unresolved(log.rows))
            if pending:
                result.update(record_error="result_unverified", pending_records=pending)
    except (SessionError, ValueError, KeyError, TypeError, OSError):
        result["record_error"] = "history_unverified"


def _intent(log, name, req, before, source):
    fields = dict(command=name, args={k: req[k] for k in record_check.ARGUMENTS if k in req})
    turn = before["turn"]
    if source == "mcp" and log.session["record_mode"] == "managed":
        # The gateway authorizes player-facing references, args contains
        # their native equivalents.
        fields["action_digest"] = os.environ.get("CIV2_ACTION_DIGEST")
    if log.session.get("saved_turn") != turn:
        fields["snapshot"] = without_lease(before)
    else:
        fields["context"] = {k: before[k] for k in
                             ("dialog", "city_window", "tax_window", "notice") if before.get(k)}
    return fields


def _progress(transact, intent, pid):
    from civ2lib.board import player_read
    body = receipts.send(transact, dict(op="turn_status", turn_key=intent["turn_key"],
                                        expected_pid=pid, expected_turn=intent["turn"]), 3)
    record_check.check(body.get("ok") is True and player_read("turn_status", body), "missing native progress")
    proof = {k: v for k, v in body.items() if k != "ok"}
    proof["origin"] = intent["request_id"]
    record_check.check_progress(proof, intent, pid)
    return proof


def _arrival(log, source, turn, rid, after, proof=None, **late):
    record_check.check(type(after) is int and after == turn + 1, "invalid turn increment")
    fields = dict(turn_proof=proof) if proof else {}
    log.add("arrival", source, after, rid, from_turn=turn, **fields, **late)


def _evidence(log, source, turn, rid, result, transact=None):
    fields = without_lease({k: result[k] for k in record_check.RESULT if k in result})
    fields["command"] = result["command"]
    if result.get("acknowledgement"):
        # Never skip an intervening uncertain attempt to confirm an older advance.
        for row in reversed(log.rows):
            if row["kind"] != "intent" or row["command"] != "end-turn" or row["request_id"] == rid:
                continue
            prior = log.rows.result(row["request_id"])
            if prior.get("acknowledgement") or prior.get("dispatched") is False:
                continue
            if (prior.get("dispatched") is True and row["turn"] + 1 == turn
                    and row["instance_id"] == log.session["instance_id"]):
                fields["confirms"] = row["request_id"]
            break
    log.add("result", source, turn, rid, **fields)
    after = result.get("turn_after")
    if type(after) is int and after > turn and result.get("turn_before") == turn:
        origin = next((r for r in reversed(log.rows) if r["turn"] == turn and "turn_key" in r), None)
        if origin is not None:
            record_check.check(result.get("action_applied") is True and result.get("ok") is True
                               and result.get("dispatched") is True and result.get("turn_advanced") is True,
                               "unconfirmed advance")
            proof = _progress(transact, origin, log.session["game_pid"])
        else:
            proof = None
        _arrival(log, source, turn, rid, after, proof)
    # Advancing or answering a prompt permits continuation. It need not
    # establish the original action's effect.
    # Closing the target and reaching a clear board are independent. Keep
    # the original unknown pending across intermediate windows, as Gate does.
    answered = (result["command"] in ("respond", "close-city", "rates")
                and result.get("dispatched") is True and not result.get("acknowledgement")
                and result.get("effect") in ("applied", "partial", "unchanged")
                and result.get("requires_response") is False
                and (result.get("action_applied") is True or result.get("window_resolved") is True))
    if result.get("turn_advanced") is True or answered:
        outstanding = record_check.unresolved(log.rows)
        if len(outstanding) > 1:
            modal.checkpoint_chain(log.rows, [r["request_id"] for r in outstanding],
                                   log.session["instance_id"], log.session["game_pid"], turn, final=True)
        for r in log.rows.unproven_results():
            if (r["instance_id"] == log.session["instance_id"] and r["request_id"] != rid
                    and (r.get("requires_response") or result.get("turn_advanced"))):
                log.add("resolution", source, r["turn"], r["request_id"], evidence_request_id=rid,
                        observed_turn=after, effect="unknown")


def confirm_turn(path, session, turn, proof, request, transact):
    """Corroborate one late arrival. Never replay the command or touch a save."""
    from civ2lib import saves
    from civ2lib.board import player_snapshot
    check = record_check.check
    with locked(path, session) as log:
        s = log.session
        pid = s["game_pid"]
        check(type(turn) is int and turn == s["saved_turn"] + 1 == s["turn"] + 1 == proof["turn"] + 1
              and proof["id"] == s["id"] and proof["instance_id"] == s["instance_id"]
              and s["record_mode"] == "managed" and pid == proof["game_pid"] and s.get("redirected")
              and s.get("status") == "active" and not s.get("progress_gap") and not s.get("review_only")
              and request and os.environ.get("CIV2AGENT_LEASE"), "wrong confirmation context")
        head, _, pending = check_position(log.rows, s, turn)
        check([r["request_id"] for r in pending] == [proof["request"]]
              and pending[0].get("command") == "end-turn" and head == {"seq": proof["head"], "hash": proof["tail"]}
              and pending[0]["seq"] == proof["seq"] and s["saved_seq"] < proof["seq"] - 1
              and not any(r["kind"] == "arrival" and r["turn"] == turn for r in log.rows)
              and f"T{turn:04d}.SAV" not in s.get("save_receipts", {})
              and not (path / "saves" / f"T{turn:04d}.SAV").exists(), "unverified confirmation prefix")
        target, latest, page = modal.replay(log.rows, proof)
        check(not page and latest == proof["latest"] and modal.can_leave(target), "wrong modal history")
        intent = log.rows[proof["seq"]-2]
        check(intent["turn_key"] == record_check.turn_key(s["instance_id"], proof["request"]), "missing tracker")
        # Bound, non-consuming native reads on either side of an independent
        # player-view read. An empty UI alone cannot close the old request.
        progress = _progress(transact, intent, pid)
        screen = receipts.observe(transact, 3)
        check(player_snapshot(screen) and screen["game_pid"] == pid and screen["turn"] == turn
              and screen["background"] and not screen["desktop_paused"]
              and progress == _progress(transact, intent, pid), "inconsistent turn observations")
        saves.check_same_game(s, screen)
        window = screen["dialog_id"]
        check(window == proof["window"] and
              (progress["ready"] and window is None and screen["human_turn"] and
               all(screen[k] is None for k in ("dialog", "city_window", "tax_window"))
               or not progress["ready"] and modal.arrival(target, screen, pid)), "unverified arrival screen")
        _arrival(log, "mcp", turn-1, proof["request"], turn, progress,
                 confirmed_by=request, dialog_id=window)
        return dict(ok=True, verified=True, dispatched=False, id=s["id"], instance_id=s["instance_id"],
                    game_pid=pid, turn=turn, turn_before=turn-1, turn_after=turn, origin_request_id=proof["request"],
                    observed_dialog_id=window, record_seq=len(log.rows), record_hash=log.rows[-1]["hash"])


def pending_window(rows, pending, instance):
    """Follow only proven, same-instance responses from a pending action to the current popup."""
    if not pending or not all(r.get("requires_response") and r["instance_id"] == instance for r in pending):
        return None
    if len(pending) != 1:
        return None  # Overlapping closes require the full checkpoint proof in act().
    start = pending[0]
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


def act(name, req, dispatch, transact, *, refused=None):
    """Entry for an already admitted action, inside the desktop writer guard."""
    from civ2lib import saves
    try:
        path, session = require_active(os.environ.get("CIV2_EXPECTED_ID"), os.environ.get("CIV2_EXPECTED_INSTANCE"))
    except SessionError as exc:
        return receipts.blocked(name, exc.response)
    if os.environ.get("CIV2_DECISION") is not None:
        return receipts.blocked(name, fail("usage", "不接受私人策略参数"))
    source = os.environ.get("CIV2_ACTION_SOURCE", "cli")
    if source == "mcp" and not os.environ.get("CIV2_REQUEST_ID"):
        return receipts.blocked(name, fail("usage", "缺少请求编号"))
    if session.get("status") in ("setup", "starting", "failed"):
        if refused:
            return receipts.blocked(name, refused)
        return dispatch()
    rid = os.environ.get("CIV2_REQUEST_ID") or uuid.uuid4().hex
    result = None
    try:
        with locked(path, session) as log:
            before = receipts.observe(transact, 5)
            bad = receipts.guard(req, before) if before.get("ok") else before
            if bad and (source != "mcp" or not bad.get("expired_dialog_id")):
                return receipts.blocked(name, bad)
            if refused and not bad:
                return receipts.blocked(name, fail("stale_dialog", "已拒绝的窗口再次出现，须复核"))
            turn = before["turn"]
            session = log.session
            _, _, pending = check_position(log.rows, session, turn)
            if terminal.last_notice(log.rows, session):
                return receipts.blocked(name, fail("game_over", "已记录己方终局通知，停止操作待核验"))
            witness = os.environ.get("CIV2_WINDOW_PROOF")
            if witness is not None:
                modal.permit(log.rows, pending, session, json.loads(witness), name, req, before, source, rid, bad)
            elif len(pending) > 1:
                # The newest unknown alone cannot authorize answering the rest.
                target = modal.checkpoint_chain(log.rows, [r["request_id"] for r in pending],
                                                session["instance_id"], session["game_pid"], turn)
                if (bad or source != "mcp" or session["saved_turn"] != turn-1 or name != target["action"]
                        or name not in ("respond", "close-city") or req.get("dialog_id") != target["id"]
                        or not modal.matches_checkpoint(target, before, session["game_pid"])):
                    raise SessionError("record_error", "连续窗口证据不一致，停止派发", dispatched=False)
            elif pending and (bad or not (name in ("respond", "close-city", "rates", "produce")
                                and (before.get("dialog") or before.get("city_window") or before.get("tax_window"))
                                and before.get("dialog_id") and pending_window(
                                    log.rows, pending, session["instance_id"]) == before["dialog_id"])):
                raise SessionError("record_error", "存在待核实操作，停止派发", dispatched=False)
            if session.get("saved_turn") != turn and (
                    bad or before.get("dialog") or before.get("city_window") or before.get("tax_window")):
                full = receipts.send(transact, {"op":"snapshot"}, 5)
                previous = bad
                bad = receipts.guard(req, full) if full.get("ok") else full
                if bad and (source != "mcp" or pending or not bad.get("expired_dialog_id")):
                    return receipts.blocked(name, bad)
                if previous and not bad:
                    return receipts.blocked(name, fail("stale_dialog", "已拒绝的窗口再次出现，须复核"))
                if len(pending) > 1 and not modal.matches_checkpoint(target, full, session["game_pid"]):
                    raise SessionError("record_error", "当前窗口发生变化，停止派发", dispatched=False)
                before = full
            # A rejected answer must not trigger a save. The original arrival
            # can only be settled separately, after a new, authorized read.
            cp = None if bad else saves.auto_checkpoint(path, session, before)
            if cp and not cp.get("verified") and not (
                    cp.get("error") == "modal_open" and cp.get("stage") != "save_attempt"
                    and name in ("respond", "close-city", "rates", "produce")):
                return receipts.blocked(name, fail(cp["error"], "回合存盘待核实，未派发", checkpoint=cp), before)
            if cp and cp.get("redirected"):
                return receipts.blocked(name, fail("wrong_game", "首盘已重载，请刷新实体后重新决策", checkpoint=cp), before)
            fields = _intent(log, name, req, before, source)
            if name == "end-turn" and req.get("op") in ("end_turn", "end-turn"):
                if log.rows.end_requested(session["instance_id"], turn):
                    return receipts.blocked(name, fail("record_error", "本回合已发出结束请求，禁止重发"))
                req["turn_key"] = fields["turn_key"] = record_check.turn_key(session["instance_id"], rid)
            log.add("intent", source, turn, rid, **fields)
            try:
                result = receipts.blocked(name, bad, before) if bad else dispatch()
            except Exception:
                # Once dispatch starts, never report a safe-to-retry refusal.
                result = fail("cli_fault", "派发结果未核实，请核对原请求",
                              effect="unknown", dispatched=None, turn_before=turn)
            try:
                if result.get("expired_dialog_id") and (
                        source != "mcp" or (pending and witness is None) or name not in ("respond", "close-city", "rates", "produce") or
                        req.get("expected_pid") != session.get("game_pid") or
                        result.get("game_pid") != session.get("game_pid") or
                        result.get("expired_dialog_id") != fields["args"].get("dialog_id")):
                    result.pop("expired_dialog_id")
                _evidence(log, source, turn, rid, dict(result, command=name), transact)
                result["record_seq"] = len(log.rows)
                if cp:
                    # A pre-action blocker is never a post-action read receipt.
                    result["checkpoint"] = {k: v for k, v in cp.items() if k not in ("stage", "save_dispatched")}
                if result.get("effect") not in ("unknown", "blocked") and (
                        result.get("turn_advanced") or session.get("saved_turn") != turn or name == "respond"):
                    after = receipts.observe(transact, 5)
                    target = result.get("turn_after")
                    if not after.get("ok"):
                        # The operation is already journaled. Only its post-action
                        # read failed. Never infer an advance from that failure.
                        result["checkpoint"] = saves.pending_read(session, target, after.get("error"))
                    elif type(target) is not int or after["turn"] != target:
                        result["checkpoint"] = dict(ok=False, verified=False, pending=True, error="wrong_game")
                    elif after["turn"] != session.get("saved_turn"):
                        saved = saves.auto_checkpoint(path, session, after)
                        if saved:
                            result["checkpoint"] = saved
            except (OSError, ValueError, SessionError, KeyError, TypeError):
                result["record_error"] = "result_unverified"
            return result
    except (OSError, ValueError, KeyError, TypeError, SessionError) as exc:
        if result is not None:
            return dict(result, record_error="result_unverified")
        error = exc.response if isinstance(exc, SessionError) else fail("record_error", "无法核实执行记录，未派发")
        return receipts.blocked(name, error)
