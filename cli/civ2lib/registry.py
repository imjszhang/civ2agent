"""Game settings and player identity from the visible board."""
import json
import sys
from pathlib import Path

from civ2lib.pipe import transact
from civ2lib.store import SessionError


def read_spec(text):
    if text == "-":
        text = sys.stdin.read()
    elif not text.lstrip().startswith("{"):
        text = Path(text).read_text(encoding="utf-8")
    try:
        return json.loads(text)
    except ValueError as exc:
        raise SessionError("usage", f"spec 不是合法 JSON：{exc}")


# The title changes with the government, so it does not tell two games apart.
IDENTITY_KEYS = ("civ", "leader", "human", "difficulty")


def identity_of(state):
    civ = state.get("civ") or {}
    return {"civ": civ.get("name"), "leader": civ.get("leader"), "title": civ.get("title"),
            "human": state.get("human"), "difficulty": state.get("difficulty")}


def identity():
    state = transact({"op": "snapshot", "omit_reports": True}, connect_s=10)
    if not state.get("in_game"):
        raise SessionError("not_in_game", "不在对局中", state=state)
    return identity_of(state)


def same_identity(who, want):
    """A key the session never recorded is not compared."""
    return all(who.get(k) == want.get(k) for k in IDENTITY_KEYS if want.get(k) is not None)

