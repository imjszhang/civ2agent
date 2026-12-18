"""Public F9/F11/F5 fields only. Used on the live read and offline archives."""
from collections import Counter

_NULL = type(None)
METRICS = ("approval", "population", "gnp", "manufactured_goods", "land_area", "literacy",
           "disease", "pollution", "life_expectancy", "family_size_tenths", "military_service",
           "daily_income", "productivity")
_SCORE = dict(total=int, people=int, technology=int, peace=(_NULL, int),
              pollution=(_NULL, int), barbarians=int)
_CITY = dict(x=int, y=int, disorder=bool, gold=(_NULL, int), science=(_NULL, int))
_FINANCE = dict(income=int, science=int, expense=int, balance=int, turns_per_advance=int,
                cities=[_CITY], maintenance=[dict(name=str, count=int, cost=int)])
REPORTS = dict(score=(_NULL, _SCORE), demographics=(_NULL, {k: dict(value=int, rank=int) for k in METRICS}),
               finance=(_NULL, _FINANCE))


def _score(s, turn):
    return (0 <= s["people"] <= 65535 and s["technology"] in range(0, 561, 20)
            and (s["peace"] is None or (turn >= 200 and 1 <= s["peace"] <= 100))
            and (s["pollution"] is None or s["pollution"] in range(-655350, 0, 10))
            and s["barbarians"] in (-50, -25, 0, 25)
            and s["total"] == max(0, sum(v or 0 for k, v in s.items() if k != "total")))


def _finance(f, cities, cost):
    if len(f["cities"]) != len(cities) or len(cities) > 256 or len(f["maintenance"]) > 34:
        return False
    seen = set()
    income = science = expense = 0
    for row, city in zip(f["cities"], cities):
        pos = row["x"], row["y"]
        if pos in seen or pos != (city["x"], city["y"]) or min(pos) < 0:
            return False
        seen.add(pos)
        if row["disorder"]:
            if row["gold"] is not None or row["science"] is not None:
                return False
        else:
            if any(row[k] is None or not 0 <= row[k] <= 32767 for k in ("gold", "science")):
                return False
            income += row["gold"]
            science += row["science"]
    counts = Counter()
    for row in f["maintenance"]:
        n, amount, name = row["count"], row["cost"], row["name"]
        if (not name.strip() or "\ufffd" in name or not 1 <= n <= len(cities)
                or not 0 <= amount <= 255 * n or amount % n):
            return False
        counts[name] += n
        expense += amount
    if all(c["improvement_names"] is not None for c in cities):
        if counts != Counter(name for c in cities for name in c["improvement_names"]):
            return False
    rate = max(1, science)
    return (f["income"] == income and f["science"] == science and f["expense"] == expense
            and f["balance"] == income - expense and 1 <= f["turns_per_advance"] <= 65535
            and (cost is None or f["turns_per_advance"] == (cost + rate - 1) // rate))


def consistent_reports(state):
    """Shape and integer types have already been checked by the closed board schema."""
    r = state["reports"]
    if any(v is not None for v in r.values()):
        if (not state["human_turn"] or state["desktop_paused"] or state["turn"] < 1
                or not 1 <= state["human"] <= 7
                or any(state[k] is not None for k in ("dialog", "dialog_id", "city_window", "tax_window"))):
            return False
    s, d, f = r["score"], r["demographics"], r["finance"]
    if s is not None and not _score(s, state["turn"]):
        return False
    if d is not None and any(not (1 <= m["rank"] <= 7 and 0 <= m["value"] <= 2147483647)
                             for m in d.values()):
        return False
    return f is None or _finance(f, state["cities"], state["civ"]["research_cost"])
