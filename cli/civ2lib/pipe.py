"""One JSON line in, one JSON line out, on the local named pipe."""
import json
import os
import re
import time
import secrets

from civ2lib.board import player_read, without_lease
from civ2lib.config import GamePathError, check_location, slot
from civ2lib import slot_process, operations

PIPE = r"\\.\pipe\civ2agent-v6-player1-reports2"
PROTOCOL = 6

EXIT_OK = 0
EXIT_REFUSED = 1
EXIT_USAGE = 2
EXIT_UNREACHABLE = 3

def fail(error, reason, **extra):
    response = {"ok": False, "error": error, "reason": reason}
    response.update(extra)
    return response


def exit_code(response):
    if response.get("ok"):
        return EXIT_OK
    if response.get("error") == "usage":
        return EXIT_USAGE
    if response.get("error") in ("not_connected", "timeout"):
        return EXIT_UNREACHABLE
    return EXIT_REFUSED

def summarize(name, response):
    """What log.jsonl keeps of a response: state only in outline."""
    if response.get("expired_dialog_id"):
        return dict(response, refusal_stage="native" if "target_guard" in response else "cli")
    if name == "state" and response.get("ok") and response.get("in_game"):
        civ = response.get("civ") or {}
        return {"ok": True, "turn": response.get("turn"), "year": response.get("year"), "gold": civ.get("gold"),
                "units": len(response.get("units") or []), "cities": len(response.get("cities") or []),
                "dialog": (response.get("dialog") or {}).get("title")}
    return response


def log_session(name, req, response):
    from civ2lib.store import SessionError, require_active
    try:
        folder, session = require_active()
    except SessionError:
        return
    entry = {"time": time.strftime("%Y-%m-%dT%H:%M:%S"), "command": name, "request": req,
             "response": summarize(name, response), "session_id": session.get("id"),
             "instance_id": session.get("instance_id")}
    request_id = os.environ.get("CIV2_REQUEST_ID", "")
    if re.fullmatch(r"[A-Za-z0-9._:-]{1,96}", request_id):
        entry["request_id"] = request_id
    try:
        with open(folder / "log.jsonl", "a", encoding="utf-8") as handle:
            handle.write(json.dumps(without_lease(entry), ensure_ascii=False) + "\n")
    except OSError:
        pass  # the log must not change the command's outcome


def with_lease(payload):
    """Attach the dashboard lease this process was started under, when it has one.

    The DLL accepts the write only from that lease. A process without the
    variable is a local caller, and sends the request unchanged.
    """
    lease = os.environ.get("CIV2AGENT_LEASE")
    if not lease or not isinstance(payload, dict) or payload.get("lease"):
        return payload
    return dict(payload, lease=lease)


def transact(payload, connect_s=10.0):
    """Send one request and return the parsed response. Only opening the pipe
    is retried; once a request is written it is never sent again, because the
    game may already be acting on it. The DLL bounds how long it takes.

    The DLL serves one client and recreates its pipe between clients, so a
    missing pipe can be a gap, and any other open error is another client.
    Only a pipe that never showed up means the game is not running."""
    if "slot_id" in payload:
        selected = slot()
        if not selected or selected.id != payload["slot_id"]:
            return fail("wrong_game", "请求与实例不匹配", dispatched=False)
    payload = with_lease(payload)
    expected = os.environ.get("CIV2_EXPECTED_PID")
    if expected and payload.get("op") in ("act", "end_turn"):
        if not expected.isascii() or not expected.isdecimal() or len(expected) > 10 or int(expected) <= 0:
            return fail("wrong_game", "预期进程标识无效，未执行操作")
        if "expected_pid" in payload and payload["expected_pid"] != int(expected):
            return fail("wrong_game", "游戏进程已变化，未执行操作")
        payload = dict(payload, expected_pid=int(expected))
    if os.environ.get("CIV2_REQUEST_ID") and payload.get("op") in ("act", "end_turn", "skip_intro"):
        # A new game may have created the DLL after the gateway granted the lease.
        # Require an explicit hold before even the first setup command.
        lease = os.environ.get("CIV2AGENT_LEASE")
        if not lease or payload.get("lease") != lease:
            return fail("lease_unsynced", "未确认网关操作权，未派发", dispatched=False)
        held = exchange({"op": "lease", "action": "hold", "lease": lease}, connect_s)
        if held.get("ok") is not True:
            return fail("lease_unsynced", "未确认游戏端操作权，未派发", dispatched=False)
    return exchange(payload, connect_s)


def _wire_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate field")
    return obj


def exchange(payload, connect_s):
    write = payload.get("op") in ("act", "end_turn", "skip_intro")
    if write and "id" not in payload:
        payload = dict(payload, id=1 + secrets.randbelow(2147483647))
    selected = slot()
    if payload.get("file") and not selected:
        check_location(payload["file"])
    if "slot_id" in payload and (not selected or payload["slot_id"] != selected.id):
        return fail("wrong_game", "请求与实例不匹配", dispatched=False)
    if selected:
        payload = dict(payload, slot_id=selected.id)
    data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    deadline = time.monotonic() + connect_s
    seen_busy = False
    while True:
        try:
            pipe = open(PIPE + "-" + selected.id if selected else PIPE, "r+b", buffering=0)
            break
        except OSError as exc:
            if not isinstance(exc, FileNotFoundError):
                seen_busy = True
            if time.monotonic() >= deadline:
                if seen_busy:
                    return fail("timeout", "游戏在运行，但管道一直被别的客户端占着（观察页或另一条命令）")
                return fail("not_connected", "连不上游戏：civ2.exe 没有运行，或 civ2agent 没有注入")
            time.sleep(0.25)
    buf = b""
    try:
        with pipe:
            from civ2lib.store import SessionError
            try:
                pid = slot_process.verify(selected, pipe, payload)
            except (OSError, SessionError, GamePathError, ValueError, TypeError):
                return fail("wrong_game", "无法核实管道归属、实例进程或存档路径", dispatched=False)
            pipe.write(data)
            while b"\n" not in buf:
                chunk = pipe.read(65536)
                if not chunk:
                    break
                buf += chunk
    except OSError as exc:
        return fail("not_connected", f"与游戏的连接中断：{exc}")
    line = buf.split(b"\n", 1)[0].decode("utf-8", errors="replace")
    if not line:
        return fail("not_connected", "游戏没有响应就断开了连接")
    try:
        response = json.loads(line, object_pairs_hook=_wire_object)
    except (ValueError, RecursionError):
        return fail("cli_fault", "游戏返回的不是 JSON")
    if not isinstance(response, dict):
        return fail("cli_fault", "游戏响应格式异常")
    if selected:
        # Consume transport identity here. Do not add it to player snapshots.
        if response.pop("slot_id", None) != selected.id or response.get("game_pid", pid) != pid:
            return fail("wrong_game", "管道响应与实例进程不符")
        if payload.get("op") == "hello" and response.get("ok") and (
                response.get("game_pid") != pid or response.get("background") is not True):
            return fail("wrong_game", "无法确认后台实例")
    elif "slot_id" in response or response.get("game_pid", pid) != pid:
        return fail("wrong_game", "默认游戏管道返回了另一个实例")
    if write and not operations.bound_reply(payload, response):
        return fail("cli_fault", "游戏返回的操作入口或请求标识不匹配，须复核执行结果")
    if not write and "action_path" in response:
        return fail("cli_fault", "只读请求返回了写入凭据")
    # The final target check must be correlated to this exact pipe call.
    # receipts.send verifies its echo before trusting any of the proof.
    if "target_guard" not in response and "labor_attempt" not in response:
        response.pop("id", None)
    if not player_read(payload.get("op"), response):
        return fail("protocol_mismatch", "无法确认玩家视角，请配套更新 DLL")
    if selected and payload.get("op") == "hello":
        response["slot_id"] = selected.id
    return response

def wait_ready(in_game, wait_s):
    deadline = time.time() + wait_s
    last = None
    while True:
        response = transact({"op": "hello"}, connect_s=min(5.0, max(0.5, deadline - time.time())))
        if response.get("error") not in ("not_connected", "timeout"):
            if response.get("protocol") != PROTOCOL:
                return fail("protocol_mismatch",
                            f"游戏里的 civ2agent 是协议 {response.get('protocol')}，命令行是协议 {PROTOCOL}，重新编译并注入 DLL",
                            protocol=response.get("protocol"))
            if not response.get("ok"):
                return response
            if not in_game or response.get("in_game"):
                return response
        last = response
        if time.time() >= deadline:
            break
        time.sleep(0.5)
    if last and last.get("error") == "not_connected":
        return last
    return fail("timeout", "等到时限也没有进入对局" if in_game else "等到时限游戏也没有就绪", last=last)

