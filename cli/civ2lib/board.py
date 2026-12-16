"""The same stable-turn contract is checked at capture and on the offline client."""


def without_lease(value):
    """Read responses may embed a lease view inside another command's diagnostics."""
    if isinstance(value, dict):
        return {k: without_lease(v) for k, v in value.items() if k != "lease"}
    if isinstance(value, list):
        return [without_lease(v) for v in value]
    return value


def complete_snapshot(state):
    """A field omitted by a partial read is different from an empty collection."""
    if not isinstance(state, dict):
        return False
    civ = state.get("civ")
    return (
        state.get("ok") is True and state.get("in_game") is True and state.get("human_turn") is True
        and state.get("desktop_paused") is False and type(state.get("background")) is bool
        and all(type(state.get(k)) is int for k in
                ("turn", "year", "game_pid", "human", "difficulty", "active_unit", "move_unit"))
        and state["game_pid"] > 0 and "notice" in state
        and all(k in state and state[k] is None for k in ("dialog", "dialog_id", "city_window", "tax_window"))
        and all(isinstance(state.get(k), list) for k in
                ("cities", "units", "foreign_cities", "foreign_units", "diplomacy", "tiles"))
        and isinstance(civ, dict) and isinstance(civ.get("techs"), list)
        and all(k in civ for k in ("name", "leader", "title", "gold", "tax_rate", "science_rate", "lux_rate",
                                  "government", "research", "research_name", "beakers", "research_cost", "future_techs"))
    )
