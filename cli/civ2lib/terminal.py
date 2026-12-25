"""Player-visible, positive evidence only. Never dispatch or resolve a game action."""
import json
import re

from civ2lib import record_check


def explicit_outcome(dialog):
    """Only the game's own victory/defeat messages, not adviser speculation."""
    if not isinstance(dialog, dict):
        return None
    title, text = dialog.get("title"), dialog.get("text")
    if not isinstance(title, str) or not isinstance(text, str):
        return None
    title, text = title.strip().casefold(), text.strip()
    if title in ("游戏结束", "game over", "胜利", "victory") and re.fullmatch(
            r"(?:(?:你|您)(?:已|已经)?(?:取得了胜利|赢得了胜利|赢得了游戏|获得了胜利|获胜了)|you (?:have )?won(?: the game)?)[！!。.]*",
            text, re.I):
        return "victory"
    if title in ("游戏结束", "game over", "失败", "defeat") and re.fullmatch(
            r"(?:(?:你|您)(?:的文明已被消灭|被击败了|战败了|输掉了游戏)|you (?:have )?lost(?: the game)?|you (?:have been|were) defeated)[！!。.]*",
            text, re.I):
        return "defeat"
    return None


def notice(dialog, identity):
    """The Chinese adviser shortens the victim's plural name, e.g. 中国人 → 中国."""
    if not isinstance(dialog, dict) or not isinstance(identity, dict):
        return None
    if (dialog.get("via") != "game" or dialog.get("kind") != "controls"
            or type(dialog.get("window")) is not int or dialog["window"] <= 0
            or dialog.get("edits") or dialog.get("page_kind")
            or dialog.get("options") != [{"index": 0, "text": "确定"}]):
        return None
    outcome = explicit_outcome(dialog)
    if outcome:
        return outcome, "game"
    civ = identity.get("civ")
    text = dialog.get("text")
    if (dialog.get("title") != "国防顾问" or not isinstance(text, str)
            or not isinstance(civ, str) or not re.fullmatch(r"[一-鿿]{2,16}人", civ)):
        return None
    match = re.fullmatch(r"([一-鿿]{2,16})已经被([一-鿿]{1,16}人)所灭亡[。.!！]", text.strip())
    if match and match[1] == civ[:-1] and match[2] != civ:
        return "defeat", "adviser"
    return None


def last_notice(rows, session):
    """Only a dispatched action on this instance's current turn can fence writes."""
    if len(rows) < 2:
        return None
    a, b = rows[-2:]
    pid = session.get("game_pid")
    if (a.get("kind") != "intent" or b.get("kind") != "result"
            or a.get("request_id") != b.get("request_id") or b.get("seq") != len(rows)
            or b.get("effect") not in ("unknown", "applied")
            or b.get("dispatched") is not True or b.get("turn_advanced") is not False
            or b.get("turn_before") != b.get("turn_after") or b.get("turn_after") != session.get("turn")
            or b.get("turn") != session.get("turn") or b.get("instance_id") != session.get("instance_id")
            or b.get("id") != session.get("id") or type(pid) is not int or pid <= 0
            or not re.fullmatch(fr"{pid}-[1-9][0-9]*", str(b.get("dialog_id")))
            or b.get("city_window") or b.get("tax_window")):
        return None
    return notice(b.get("dialog"), session.get("identity"))


def evidence(session, rows, files, snapshot):
    """Given a validated archive and ordered v2 chain, cross-check the tail against
    the public command log and an independent, same-instance player snapshot.
    A later blank window does not overwrite the recorded notification.
    """
    fact = last_notice(rows, session)
    if not fact:
        return None
    a, b = rows[-2:]
    gid, inst, turn, pid = (session[k] for k in ("id", "instance_id", "turn", "game_pid"))
    saved = session.get("saved_seq")
    if (type(saved) is not int or not 0 <= saved <= len(rows)-2
            or session.get("saved_hash") != (rows[saved-1]["hash"] if saved else "")
            or session.get("saved_turn") != turn or not a.get("request_id")
            or session.get("outcome", fact[0]) != fact[0]):
        return None
    board = snapshot(files, turn)
    civ = board.get("civ") or {}
    identity = session["identity"]
    if (not identity.get("leader") or not identity.get("civ") or board.get("in_game") is not True
            or board.get("player_view") != 1 or board.get("game_pid") != pid
            or board.get("turn") != turn or type(board.get("human")) is not int
            or type(board.get("difficulty")) is not int
            or (identity["civ"], identity["leader"], identity.get("human"), identity.get("difficulty"))
            != (civ.get("name"), civ.get("leader"), board["human"], board["difficulty"])):
        return None
    matches = [row for row in (json.loads(line, object_pairs_hook=record_check.archive_object)
                               for line in files["log.jsonl"].splitlines()) if row.get("request_id") == a["request_id"]]
    if len(matches) != 1:
        return None
    log = matches[0]
    request, result = log.get("request", {}), log.get("response", {})
    if (log.get("session_id") != gid or log.get("instance_id") != inst or log.get("command") != b["command"]
            or request.get("expected_pid") != pid or request.get("expected_turn") != turn
            or result.get("game_pid") != pid or result.get("turn") != turn
            or result.get("record_seq") != b["seq"]
            or any(result.get(k) != b.get(k) for k in record_check.RESULT)):
        return None
    return dict(outcome=fact[0], source=fact[1], id=gid, instance_id=inst, game_pid=pid,
                turn=turn, request_id=a["request_id"], sequence=b["seq"], hash=b["hash"],
                saved_seq=saved, effect=b["effect"], unresolved=len(record_check.unresolved(rows)))
