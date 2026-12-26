#!/usr/bin/env python3
"""Live Windows acceptance test. Only accepts two newly prepared, empty slots.

Runs two disposable generic matches. Stops on an ambiguous response, preserving
the affected games for inspection. It never retries a write or kills a process.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import ctypes
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from threading import Lock
import time

CLI = Path(__file__).resolve().parents[1] / "cli"
PRINT = Lock()


def check(value, message):
    if not value:
        raise RuntimeError(str(message))


def emit(step, **data):
    with PRINT:
        print(json.dumps(dict(at=datetime.now().astimezone().isoformat(timespec="milliseconds"),
                              step=step, **data)), flush=True)


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def restored_board(board):
    # Civ2 regenerates entity IDs on load. Check every other field, including
    # positions and movement, in addition to session.resume's full pause check.
    return (*board[:3], *[[{k: v for k, v in row.items() if k != "id"} for row in rows]
                          for rows in board[3:]])


def windows_session(pid):
    sid = ctypes.c_uint32()
    check(ctypes.windll.kernel32.ProcessIdToSessionId(pid, ctypes.byref(sid)), "missing process")
    return sid.value


def parallel(a, b):
    def timed(fn):
        start = time.monotonic()
        result = fn()
        return start, time.monotonic(), result
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(timed, fn) for fn in (a, b)]
        x, y = [job.result() for job in jobs]
    overlap = min(x[1], y[1]) - max(x[0], y[0])
    check(overlap > 0, "commands did not overlap")
    emit("overlap", ms=round(1000 * overlap))
    return x[2], y[2]


class Match:
    def __init__(self, label, root):
        self.label, self.root = label, root
        self.games = root / "home" / "games"
        self.leader = "Alpha" if label == "A" else "Bravo"
        self.env = dict(os.environ, CIV2AGENT_SLOT_DIR=str(root), PYTHONUTF8="1")
        self.manifest = json.loads((root / "slot.json").read_text(encoding="utf-8"))
        self.dat = {p: digest(p) for p in (root / "game").iterdir() if p.suffix.lower() == ".dat"}
        info = self.call("config")
        self.pipe = info["pipe"]
        check(info["slot_id"] == root.name and self.pipe == r"\\.\pipe\civ2agent-v6-player1-reports2-" + root.name
              and Path(info["games_dir"]) == self.games and Path(info["game"]) == root / "game", info)
        check(not any(self.games.iterdir()), "slot already used")

    def call(self, command, *args, reject=False):
        session = command in ("new", "close", "resume", "checkpoint")
        script = CLI / ("civ2session.py" if session else "civ2ctl.py")
        start = time.monotonic()
        proc = subprocess.run([sys.executable, "-B", str(script), command, *map(str, args)],
                              env=self.env, capture_output=True, encoding="utf-8", timeout=600)
        if command in ("rates", "close") and not reject:
            self.interval = start, time.monotonic()
        check(proc.stdout, proc.stderr[:500])
        reply = json.loads(proc.stdout)
        if reject:
            check(proc.returncode and reply.get("error") == "wrong_game", reply)
        else:
            check(proc.returncode == 0 and reply.get("ok") is True, (self.label, command, str(reply)[:900]))
        return reply

    def bind(self, response):
        check(response["turn"] == 1 and Path(response["dir"]).parent == self.games, response)
        self.folder = Path(response["dir"])
        self.instance, self.pid = response["instance_id"], response["game_pid"]
        self.sid = windows_session(self.pid)
        info = self.call("status")
        check(info["slot_id"] == self.root.name and info["game_pid"] == self.pid and info["background"]
              and info["exe_hash"] == self.manifest["exe_sha256"] and info["in_game"], info)
        check(self.read()[0] == self.leader, "unexpected leader")
        emit("bound", match=self.label, slot=self.root.name, pid=self.pid, sid=self.sid, background=True,
             instance=self.instance, game=self.folder.name, leader=self.leader, turn=1)

    def start(self):
        spec = dict(map_size="medium" if self.label == "A" else "small", difficulty="chieftain",
                    civs=3, barbarians="villages", rules="standard", gender="male", tribe="罗马", leader=self.leader)
        r = self.call("new", "--spec", json.dumps(spec), "--record-mode", "generic", "--id", "dual-" + self.label.lower())
        check(r["checkpoint"].get("verified"), r["checkpoint"])
        self.bind(r)
        self.initial = self.folder / "saves" / "T0001.SAV"
        self.baseline = digest(self.initial)
        emit("new", match=self.label, map=spec["map_size"], file=self.initial.name, sha256=self.baseline)

    def read(self):
        state = self.call("state", "--only", "civ,units,cities")
        check(state["game_pid"] == self.pid and state["turn"] == 1 and state["human_turn"], "wrong process/turn")
        c = state["civ"]
        return c["leader"], c["tax_rate"], c["science_rate"], state["units"], state["cities"]

    def set_rates(self, tax, science):
        before = self.read()
        check(before[0] == self.leader and before[1:3] != (tax, science), "unchanged test input")
        self.call("rates", "--tax", tax, "--science", science)
        after = self.read()
        check(after[:3] == (self.leader, tax, science), after[:3])
        emit("rates", match=self.label, pid=self.pid, before=before[1:3], after=after[1:3])

    def wrong_target(self, other):
        # Probe only our own disposable pipe with a side-effect-free request.
        for extra in ({}, {"slot_id": other.root.name}, {"slot_id": self.root.name, "expected_pid": other.pid}):
            with open(self.pipe, "r+b", buffering=0) as pipe:
                pipe.write((json.dumps(dict(op="hello", **extra)) + "\n").encode())
                result = json.loads(pipe.readline())
            check(result.get("error") == "wrong_game" and result.get("slot_id") == self.root.name, result)
            time.sleep(0.05)
        self.call("close", "--expected-dir", other.folder, reject=True)
        emit("rejected", match=self.label, probes=["missing_slot", "foreign_slot", "foreign_pid", "foreign_dir"])

    def close(self):
        self.paused = self.read()
        r = self.call("close", "--expected-id", self.folder.name, "--expected-dir", self.folder,
                      "--expected-instance", self.instance, "--expected-turn", 1)
        check(all(r.get(k) is True for k in ("saved", "pause_verified", "exited", "restored", "unlocked")), r)
        check(not (self.games / ".active").exists() and r["status"] == "paused", "lock or status")
        check(self.dat == {p: digest(p) for p in self.dat}, "DAT mismatch")
        check(digest(self.initial) == self.baseline, "original T1 changed")
        self.save = self.folder / "saves" / r["latest_save"]
        check(self.save.name.startswith("P0001") and digest(self.save) != self.baseline, "missing pause save")
        self.saved_hash = digest(self.save)
        emit("closed", match=self.label, pid=self.pid, file=self.save.name, sha256=self.saved_hash,
             exited=True, unlocked=True, restored=True, pause_verified=True)

    def resume(self):
        old = self.instance
        check(digest(self.save) == self.saved_hash, "changed while closed")
        r = self.call("resume", self.folder)
        check(r.get("pause_verified") and Path(r["loaded"]) == self.save and not r["attached"], r)
        self.bind(r)
        check(self.instance != old and restored_board(self.read()) == restored_board(self.paused),
              "restored wrong board")
        emit("resumed", match=self.label, file=self.save.name, rates=self.paused[1:3], pause_verified=True)


def check_overlap(command, a, b):
    overlap = min(a.interval[1], b.interval[1]) - max(a.interval[0], b.interval[0])
    check(overlap > 0, f"{command} did not overlap")
    emit("command_overlap", command=command, ms=round(1000 * overlap))


def exercise(a, b):
    check(a.sid == b.sid and a.pid != b.pid and a.instance != b.instance and a.baseline != b.baseline, "identity")
    initial_a, initial_b = a.read(), b.read()
    a.wrong_target(b)
    check((a.read(), b.read()) == (initial_a, initial_b), "misrouted call changed games")
    a.set_rates(*((5, 5) if initial_a[1:3] != (5, 5) else (4, 6)))
    check(b.read() == initial_b, "A changed B")
    left = a.read()
    b.set_rates(*((4, 6) if initial_b[1:3] != (4, 6) else (5, 5)))
    check(a.read() == left, "B changed A")
    emit("independent")
    parallel(lambda: a.set_rates(6, 4), lambda: b.set_rates(4, 5))
    check_overlap("rates", a, b)
    check(a.read()[1:3] == (6, 4) and b.read()[1:3] == (4, 5), "concurrent actions")
    survivor = b.read()
    a.close()
    check(b.read() == survivor, "closing A changed B")
    b.set_rates(5, 4)
    a.resume()
    check(b.read()[1:3] == (5, 4), "resuming A changed B")
    survivor = a.read()
    b.close()
    check(a.read() == survivor, "closing B changed A")
    a.set_rates(4, 6)
    b.resume()
    check(a.read()[1:3] == (4, 6), "resuming B changed A")
    b.set_rates(6, 4)
    parallel(a.close, b.close)
    check_overlap("close", a, b)
    check(a.saved_hash != b.saved_hash, "identical saves")
    emit("passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("slot_a", type=Path)
    parser.add_argument("slot_b", type=Path)
    args = parser.parse_args()
    check(os.name == "nt" and args.slot_a.name != args.slot_b.name, "need two different Windows slots")
    check(not any(key.startswith(("CIV2_", "CIV2AGENT_")) for key in os.environ), "use a clean process environment")
    a, b = Match("A", args.slot_a), Match("B", args.slot_b)
    a.start()
    b.start()
    exercise(a, b)


if __name__ == "__main__":
    main()
