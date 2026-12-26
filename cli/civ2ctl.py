#!/usr/bin/env python3
"""Command line interface that agents use to observe and operate Civilization II.

Every call prints one JSON object on one line of stdout, always with "ok".
Failures add "error" (a fixed code) and "reason". Exit codes: 0 ok, 1 the game
refused or failed, 2 bad arguments, 3 the game is not reachable.

The commands, their help, `tools` (JSON Schema tool definitions) and `call`
(run a command with a JSON object of arguments) are all generated from
COMMANDS, so they cannot disagree. Each action is one thing a player can do in
the game's own interface; the DLL refuses what the interface would not allow.
save-game, load-game and quit-game are such actions too, made of the clicks a
player makes in the game's menu, Windows' file dialog and the game's replies.

While a game session is active (civ2session.py), every call is also appended
to that session's log.jsonl.
"""
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

sys.path.insert(0, str(Path(__file__).resolve().parent))

from civ2lib.desktop import writer_guard
from civ2lib.store import SessionError
from civ2lib.commands import (
    BY_NAME, COMMANDS, UsageError, build_parser, call_args, emit, keep_fields, local_config,
    manifest, quote_trap, renamed_hint, replay, run,
)
from civ2lib.dialogs import overwrite_choice
from civ2lib.config import AGENT_ROOT, GAME_FILE, GamePathError, check_location, game_root, load_dotenv, validate_environment
from civ2lib.pipe import PIPE, PROTOCOL, fail, summarize, with_lease

def main(argv):
    name = None
    try:
        hint = renamed_hint(argv) or quote_trap(argv)
        if hint:
            raise UsageError(hint)
        args = build_parser().parse_args(argv)
        selected = validate_environment()
        record, timeout = args.record, args.timeout
        if selected and (args.cmd == "replay" or record is not None):
            return emit(fail("illegal", "实例模式不支持调试录制或回放", dispatched=False))
        for path in (record, getattr(args, "out", None), getattr(args, "file", None)):
            if path:
                check_location(path)
        if args.cmd == "tools":
            tools = manifest()
            if selected:
                from civ2lib.slot_process import require_profile
                from civ2lib.slot_profile import PROFILE
                require_profile(selected)
                tools["slot_id"] = selected.id
                tools["profile"] = PROFILE
            return emit(tools)
        if args.cmd == "replay":
            with writer_guard():
                return replay(args.file, record, timeout or 10.0)
        if args.cmd == "call":
            command, args = call_args(args.tool, args.arguments)
        else:
            command = BY_NAME[args.cmd]
        name = command.name
        with writer_guard(command.kind == "act" or name in ("skip-intro", "events")):
            req, response = run(command, args, timeout or command.connect_s)
        return emit(response, record, req, name)
    except SessionError as exc:
        return emit(exc.response)
    except (UsageError, GamePathError) as exc:
        return emit(fail("usage", str(exc)))
    except Exception as exc:  # report, never a bare traceback
        return emit(fail("cli_fault", f"{type(exc).__name__}: {exc}"), name=name)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
