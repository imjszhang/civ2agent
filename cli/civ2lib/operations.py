"""Execution routes, not action effects. Match the supported game-thread table."""
import json
from pathlib import Path


# Shared with the packaged player transport. Windows file dialogs are a
# separate lifecycle-only capability, never advertised as player actions.
PATHS = json.loads(Path(__file__).with_name("action_paths.json").read_text(encoding="ascii"))
PATHS["respond"].append("windows_dialog")
LIFECYCLE = ("save-game", "load-game", "quit-game")


def path_matches(name, path):
    return isinstance(name, str) and isinstance(path, str) and (
        path == "game_menu" if name in LIFECYCLE else path in PATHS.get(name, ()))


def bound_reply(request, result):
    """An answer to a write must belong to this call, even for a pre-flight refusal."""
    if type(result.get("id")) is not int or result["id"] != request["id"]:
        return False
    if "action_path" not in result:
        return result.get("ok") is False and "labor_attempt" not in result and result.get("dispatched") is not True
    if request["op"] == "skip_intro":
        return result["action_path"] == "game_intro"
    name = "end-turn" if request["op"] == "end_turn" else request.get("name")
    if not isinstance(name, str) or not path_matches(name.replace("_", "-"), result["action_path"]):
        return False
    return (result["action_path"] == "windows_dialog") == (request.get("windows") is True)
