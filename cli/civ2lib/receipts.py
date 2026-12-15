"""Observable effects for agent actions. Never retry a game command here."""

TRACKED = frozenset(("end-turn", "found-city", "move", "goto", "close-city"))


def observe(transact):
    # Bound extra pipe work. An unavailable sample must not replace the
    # original action result or make a caller believe it is safe to retry.
    try:
        state = transact({"op": "snapshot", "tiles": False, "timeout_ms": 1200}, connect_s=0.3)
        if state.get("ok") and state.get("in_game") and type(state.get("turn")) is int:
            return state
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return {}


def unit_at(state, index):
    return next((u for u in state.get("units", []) if u.get("index") == index), None)


def effect(name, request, reply, before, after, advanced):
    if reply.get("error") in ("illegal", "not_your_turn", "usage", "busy", "wrong_game"):
        return False
    if not reply.get("ok") and reply.get("error") != "modal_open":
        return None
    if name == "end-turn":
        if advanced or reply.get("ok"):
            return advanced
        return None
    if name == "close-city":
        if before.get("city_window") and "city_window" in after and after["city_window"] is None:
            return True
        return None
    if name in ("move", "goto") and type(reply.get("changed")) is bool:
        return reply["changed"]
    unit = unit_at(before, request.get("unit"))
    if not unit or not after:
        return None
    if name == "found-city":
        def occupied(state):
            return any(c["x"] == unit["x"] and c["y"] == unit["y"] for c in state["cities"])
        if "cities" in before and "cities" in after and not occupied(before) and occupied(after):
            return True
    else:
        current = unit_at(after, request.get("unit"))
        if current and current.get("id") == unit.get("id") and any(
                current.get(k) != unit.get(k) for k in ("x", "y", "moves_left", "hp_lost")):
            return True
    return None


def execute(name, request, connect_s, transact):
    before = observe(transact)
    reply = transact(request, connect_s=connect_s)
    modal = reply.get("error") == "modal_open"
    after = observe(transact) if reply.get("ok") or modal else {}
    start = before.get("turn")
    end = after.get("turn", reply.get("turn"))
    advanced = end > start if type(end) is int and start is not None else None
    try:
        applied = effect(name, request, reply, before, after, advanced)
    except (KeyError, TypeError, AttributeError):
        applied = None
    window = after.get("city_window") or {}
    interaction = bool(after.get("dialog") or after.get("tax_window") or
                       (isinstance(window, dict) and window.get("modal")))
    return dict(reply, turn_before=start, turn_after=end, turn_advanced=advanced,
                action_applied=applied, requires_response=modal or interaction,
                pending_action=name if modal and applied is None else None)
