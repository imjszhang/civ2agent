"""The pipe schema, the DLL, the command line and protocol.md name the same fields."""

import importlib.util
import inspect
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = json.loads((ROOT / "protocol" / "schema.json").read_text(encoding="utf-8"))
SERVER = (ROOT / "dll" / "server.cpp").read_text(encoding="utf-8")
DLL = "\n".join(path.read_text(encoding="utf-8") for path in (ROOT / "dll").glob("*.cpp"))
DOC = (ROOT / "protocol.md").read_text(encoding="utf-8")
GAME_H = (ROOT / "dll" / "game.h").read_text(encoding="utf-8")

spec = importlib.util.spec_from_file_location("civ2ctl", ROOT / "cli" / "civ2ctl.py")
civ2ctl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(civ2ctl)


def quoted(name):
    return f'\\"{name}\\":' in DLL or f'"{name}":' in DLL


def spellings(name):
    return {name, name.replace("_", "-"), name.replace("-", "_")}


class Schema(unittest.TestCase):
    def test_parser_keys_match_the_schema(self):
        keys = set(re.findall(r'key == "([a-z0-9_]+)"', SERVER))
        fields = set(SCHEMA["common"])
        for op in SCHEMA["ops"].values():
            fields.update(op["fields"])
        self.assertEqual(keys, fields)

    def test_ops_and_writes_match_the_server(self):
        ops = set(re.findall(r'op == "([a-z0-9_-]+)"', SERVER))
        self.assertEqual(ops, set(SCHEMA["ops"]))
        write = set(re.findall(r'job->op == "([a-z0-9_-]+)"', re.search(r"const bool write =.+;", SERVER).group(0)))
        self.assertEqual(write, {name for name, op in SCHEMA["ops"].items() if op["write"]})

    def test_response_fields_are_written_by_the_dll(self):
        missing = [name for op in ("hello", "player_status", "menu", "desktop") for name in SCHEMA["responses"][op] if not quoted(name)]
        snap = SCHEMA["responses"]["snapshot"]
        metrics = (ROOT / "dll" / "national_reports.h").read_text().split("kMetrics[] = {")[1].split("};")[0]
        from civ2lib.reports import METRICS
        self.assertEqual(list(METRICS), snap["demographics"])
        self.assertEqual(re.findall(r'"([a-z_]+)"', metrics), list(METRICS))
        for section, names in snap.items():
            if section == "demographics":
                continue
            missing += [f"{section}.{name}" for name in names if not quoted(name)]
        self.assertEqual(missing, [])

    def test_order_bindings_match_the_native_menu_and_cli(self):
        from civ2lib.commands import ORDERS
        bindings = json.loads((ROOT / "cli/civ2lib/turn_commands.json").read_text(encoding="utf-8"))
        source = (ROOT / "dll/turn_controls.h").read_text(encoding="utf-8")
        self.assertEqual(bindings, [list(m) for m in re.findall(r'\{"([^"]+)", "([^"]+)", "([^"]+)"\}', source)])
        self.assertEqual({action for _, _, action in bindings}, set(ORDERS) | {"found_city"})

    def test_desktop_control_stays_internal_and_omits_the_pause_key(self):
        self.assertNotIn("desktop", {c.name for c in civ2ctl.COMMANDS})
        self.assertIn("switch_id", SCHEMA["ops"]["desktop"]["fields"])
        self.assertNotIn("switch_id", SCHEMA["responses"]["desktop"])
        self.assertNotIn("lease", SCHEMA["responses"]["desktop"])
        for fields in (SCHEMA["responses"]["hello"], SCHEMA["responses"]["snapshot"]["top"]):
            self.assertTrue({"background", "desktop_paused", "game_pid"} <= set(fields))

    def test_commands_speak_this_schema(self):
        allowed = set(SCHEMA["common"])
        for op in SCHEMA["ops"].values():
            allowed.update(op["fields"])
        allowed.update(SCHEMA["local_fields"])
        known_ops = set(SCHEMA["ops"]) | set(SCHEMA["local_ops"])
        for command in civ2ctl.COMMANDS:
            if command.build:
                req = command.build(command, sample(command))
                self.assertIn(req["op"], SCHEMA["ops"], command.name)
                if "name" in req:
                    self.assertIn(req["name"], SCHEMA["acts"], command.name)
                self.assertTrue(set(req) <= allowed | {"op"}, command.name)
            else:
                source = inspect.getsource(command.local)
                for op in re.findall(r'"op": "([a-z0-9_]+)"', source):
                    self.assertIn(op, known_ops, command.name)
        self.assertEqual(civ2ctl.PROTOCOL, SCHEMA["protocol"])
        version = re.search(r"kProtocolVersion = (\d+)", GAME_H)
        self.assertEqual(int(version.group(1)), SCHEMA["protocol"])

    def test_guard_fields_and_cli_receipts(self):
        from civ2lib import commands, receipts
        schema = SCHEMA["cli_receipt"]
        self.assertEqual(receipts.TRACKED, set(schema["commands"]))
        self.assertEqual(receipts.TRACKED, {name.replace("_", "-") for name in SCHEMA["acts"]} | {"end-turn"})
        for op in ("act", "end_turn"):
            self.assertTrue({"expected_pid", "expected_turn"} <= set(SCHEMA["ops"][op]["fields"]))
        self.assertIn("dialog_id", SCHEMA["ops"]["act"]["fields"])
        protected = {cmd.name for cmd in commands.COMMANDS if any(p.name == "dialog_id" for p in cmd.params)}
        self.assertEqual(protected, {"respond", "produce", "close-city", "rates"})
        self.assertTrue({"dialog_id", "game_pid"} <= set(commands.STATE_ALWAYS))
        for outcome in schema["effects"]:
            result = receipts.receipt("move", {"ok": True}, {}, {}, outcome, True)
            self.assertTrue(set(schema["fields"]) <= set(result))
            self.assertIn(f"`{outcome}`", DOC)
        for field in schema["fields"] + ["expected_pid", "expected_turn", "dialog_id", "game_pid"]:
            self.assertIn(f"`{field}`", DOC)

    def test_names_are_in_the_document(self):
        for name in list(SCHEMA["ops"]) + SCHEMA["acts"]:
            self.assertTrue(any(spelling in DOC for spelling in spellings(name)), name)


def sample(command):
    import argparse
    values = {}
    for param in command.params:
        if param.name in ("option", "item_id", "only", "out"):
            values[param.name] = None
            continue
        if param.kind == "integer":
            values[param.name] = 1
        elif param.kind == "boolean":
            values[param.name] = True
        elif param.kind == "strings":
            values[param.name] = ["a"]
        elif param.choices:
            values[param.name] = param.choices[0]
        else:
            values[param.name] = "x"
    if command.name == "respond":
        values["text"] = "确定"
    return argparse.Namespace(**values)


if __name__ == "__main__":
    unittest.main()
