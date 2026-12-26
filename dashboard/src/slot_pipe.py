"""Gateway observations or leases. Reopen and verify the pipe for every call."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "cli"))
from civ2lib import slot_process
from civ2lib.config import slot
from civ2lib.pipe import exchange


def request(data):
    selected = slot()
    payload = data["payload"]
    if (not selected or payload.get("slot_id") != selected.id or
            payload.get("op") not in ("hello", "snapshot", "menu", "player_status", "lease")):
        return {}
    # exchange verifies the server before the first byte, then checks the
    # response's slot and player-view contract before consuming wire IDs.
    response = exchange(payload, data["connectMs"] / 1000)
    result = {"slot_id": selected.id, "response": response}
    # Observation hint only. The executable can still be starting, and no
    # lifecycle decision or release may infer exit from a missing pipe.
    if response.get("error") == "not_connected" and slot_process.absence_hint(selected):
        result["absent"] = True
    return result


def stream(source, sink):
    for line in source:
        try:
            data = json.loads(line)
            value = request(data)
            result = {"id": data["id"], "value": value}
        except Exception:
            # A broken frame or installation is terminal for this worker.
            # Do not leak the payload, lease or exception to stderr.
            return
        print(json.dumps(result, separators=(",", ":")), file=sink, flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--stream"]:
        stream(sys.stdin.buffer, sys.stdout)
    else:
        print(json.dumps(request(json.load(sys.stdin.buffer))))
