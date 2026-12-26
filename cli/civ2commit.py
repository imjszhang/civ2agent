#!/usr/bin/env python3
"""Local operator only. Finish the named journal under its original live lock.

This standalone entry point is intentionally absent from session, ctl, the
gateway and MCP. The only native request is a read-only player snapshot.
There is no fallback to a new checkpoint, save, pause, quit or unlock.
"""
import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from civ2lib import atomic, checkpoint_commit, pipe, record_check, saves, store, turn_records
from civ2lib.board import complete_snapshot
from civ2lib.config import GamePathError, private_path, validate_environment
from civ2lib.desktop import writer_guard


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise store.SessionError("usage", message)


def require(ok, reason):
    if not ok:
        raise store.SessionError("commit_refused", reason)


def journal(path, sha256):
    require(store.has_checkpoint(path), "无原始存盘提交记录")
    file = store.checkpoint_path(path)
    private_path(file)
    raw = atomic.read(file)
    require(hashlib.sha256(raw).hexdigest() == sha256, "原提交记录文件与授权摘要不符")
    digest, sep, body = raw.partition(b"\n")
    require(sep and hashlib.sha256(body).hexdigest().encode() == digest, "仅有意向或提交记录损坏")
    return json.loads(body, object_pairs_hook=record_check.archive_object)


def position(path, session, turn):
    # Records can finalize an interrupted execution append. Never do so here.
    try:
        (path.parent / ".lease").lstat()
    except FileNotFoundError:
        pass
    else:
        raise store.SessionError("commit_refused", "操作权文件仍在，不能提交")
    pending = path.parent / (".turn-" + path.name + ".pending")
    try:
        pending.lstat()
    except FileNotFoundError:
        pass
    else:
        raise store.SessionError("record_error", "另有未完成的执行记录")
    folder = path / record_check.EXECUTIONS
    private_path(folder, directory=True)
    files = {}
    for file in folder.iterdir():
        private_path(file)
        files[record_check.EXECUTIONS + file.name] = atomic.read(file)
    rows = record_check.ordered_rows(files, path.name, record_check.version(session), mode=session["record_mode"])
    head, _, unresolved = turn_records.check_position(rows, session, turn)
    require(not unresolved, "尚有未核实操作")
    return head


def commit(args):
    require(args.authorize_file_commit and not any(k in os.environ for k in
            ("CIV2_REQUEST_ID", "CIV2AGENT_LEASE", "CIV2_ACTION_SOURCE", "CIV2_ACTION_DIGEST", "CIV2_WINDOW_PROOF")),
            "仅允许另获授权的本地文件提交，拒绝网关、租约或操作请求")
    require(args.expected_id and re.fullmatch("[0-9a-f]{32}", args.expected_instance) and args.expected_turn > 0
            and re.fullmatch("[0-9a-f]{64}", args.journal_sha256), "须指定原局、实例、回合与完整文件摘要")
    selected = validate_environment()
    require(selected, "须明确选择独立副本，不能使用默认环境")
    path, owner = store.require_active(args.expected_id, args.expected_instance)
    private_path(path.parent / ".turn-writer")
    with writer_guard(), turn_records.reserve(path, owner) as current:
        require(current == owner and current["slot_id"] == selected.id and current["game_created"]
                and not current.get("progress_gap"), "原实例或进程不一致")
        data = journal(path, args.journal_sha256)
        turn = args.expected_turn
        require(data["id"] == path.name and data["instance"] == current["instance_id"] and data["turn"] == turn
                and data["pid"] == current["game_pid"] and checkpoint_commit._guard(path, data) == current,
                "提交记录与原锁、进程或回合不符")
        head = position(path, current, turn)
        require(head == data["head"], "执行账本与提交记录不一致")
        live = pipe.transact({"op": "snapshot"}, connect_s=3)
        saves._check_turn(current, live, turn)
        require(complete_snapshot(live) and live["background"] == data["board"]["background"]
                and not live.get("lease"), "原局现场未就绪或仍有操作租约")
        require(journal(path, args.journal_sha256) == data and position(path, current, turn) == head,
                "核实期间提交记录或执行账本发生变化")
        checkpoint_commit.publish(path, data, head, live, recovering=True)
        require(not store.has_checkpoint(path) and
                store.require_active(args.expected_id, args.expected_instance) == (path, data["session"]),
                "提交后读回未通过，保留原锁")
        return dict(ok=True, verified=True, file_commit=True, active=True, id=path.name,
                    instance_id=current["instance_id"], slot_id=selected.id, game_pid=current["game_pid"],
                    turn=turn, latest_save=data["session"]["latest_save"], journal_sha256=args.journal_sha256,
                    record_seq=head["seq"], record_hash=head["hash"])


def run(argv):
    parser = Parser(allow_abbrev=False)
    parser.add_argument("--expected-id", required=True)
    parser.add_argument("--expected-instance", required=True)
    parser.add_argument("--expected-turn", type=int, required=True)
    parser.add_argument("--journal-sha256", type=str.lower, required=True)
    parser.add_argument("--authorize-file-commit", action="store_true", required=True)
    try:
        return commit(parser.parse_args(argv))
    except store.SessionError as exc:
        return pipe.fail(exc.response["error"], exc.response["reason"])
    except (GamePathError, ValueError, KeyError, TypeError, IndexError, AttributeError, RecursionError):
        return pipe.fail("commit_refused", "无法核实原副本、提交记录或执行账本")
    except OSError as exc:
        return pipe.fail("io_error", "文件或管道核实失败，保留原锁", errno=exc.errno,
                         winerror=getattr(exc, "winerror", None))


if __name__ == "__main__":
    response = run(sys.argv[1:])
    print(json.dumps(response))
    sys.exit(pipe.exit_code(response))
