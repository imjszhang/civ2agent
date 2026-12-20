"""Public advisor and own-city display fields only. Used on the live read and offline archives."""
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
_AMOUNTS = ("food", "food_consumed", "shields", "support_shields", "trade", "corruption",
            "effective_trade", "tax", "luxuries", "science")
_ECONOMY = dict(dict.fromkeys(_AMOUNTS, int), food_surplus=int, net_shields=int, disorder=bool)
_PEOPLE = dict(happy=int, content=int, unhappy=int, very_unhappy=int, entertainers=int, taxmen=int, scientists=int)
_STOCK = dict(icons=(_NULL, int), full=bool)
_WORKED = dict(x=int, y=int, center=bool, food=int, shields=int, trade=int)
_MANAGEMENT = dict(x=int, y=int, size=int, economy=(_NULL, _ECONOMY), citizens=(_NULL, _PEOPLE),
                   grain=(_NULL, _STOCK), production=(_NULL, _STOCK), worked_tiles=(_NULL, [_WORKED]),
                   unworked_tiles=(_NULL, [dict(x=int, y=int, outlined=bool)]), wonders=(_NULL, [str]))
REPORTS = dict(score=(_NULL, _SCORE), demographics=(_NULL, {k: dict(value=int, rank=int) for k in METRICS}),
               finance=(_NULL, _FINANCE), city_management=(_NULL, dict(turn=int, cities=[_MANAGEMENT])))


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


def _economy(e, ledger):
    return (all(0 <= e[k] <= 32767 for k in _AMOUNTS)
            and (ledger is None or e["disorder"] == ledger["disorder"])
            and e["food_surplus"] == e["food"] - e["food_consumed"]
            and e["net_shields"] == e["shields"] - e["support_shields"]
            and e["effective_trade"] == e["trade"] - e["corruption"])


def _stock(s):
    return s is None or s["icons"] is None or (not s["full"] and 0 <= s["icons"] <= 99)


def _position(x, y):
    return 0 <= x <= 32767 and 0 <= y <= 32767 and (x + y) % 2 == 0


def _worked(row, explored):
    tiles, people = row["worked_tiles"], row["citizens"]
    rest = row["unworked_tiles"]
    if tiles is None:
        return rest is None
    if rest is None or len(tiles) + len(rest) > 21:
        return False
    if not 1 <= len(tiles) <= min(21, row["size"] + 1):
        return False
    if people and len(tiles) != 1 + sum(people[k] for k in ("happy", "content", "unhappy", "very_unhappy")):
        return False
    center = row["x"], row["y"]
    seen = set()
    for i, tile in enumerate(tiles + rest):
        pos = x, y = tile["x"], tile["y"]
        if not _position(x, y) or pos in seen or pos not in explored or tile.get("center", False) != (pos == center):
            return False
        # Horizontal wrap is possible. The board does not disclose world width.
        dy = abs(row["y"] - y)
        dx = min(abs(row["x"] - x), 1 + min(row["x"], x))
        if (dy > 3 or dx > min(3, 4-dy)
                or (i < len(tiles) and any(not 0 <= tile[k] <= 255 for k in ("food", "shields", "trade")))):
            return False
        seen.add(pos)
    return center in seen


def _management(m, state):
    cities = state["cities"]
    ledger = state["reports"]["finance"]
    if m["turn"] != state["turn"] or len(cities) > 256 or len(m["cities"]) != len(cities):
        return False
    explored = {(t["x"], t["y"]) for t in state["tiles"]}
    seen = set()
    for i, (r, city) in enumerate(zip(m["cities"], cities)):
        pos = r["x"], r["y"]
        if (not _position(*pos) or pos in seen or pos != (city["x"], city["y"])
                or r["size"] != city["size"] or not 1 <= r["size"] <= 127):
            return False
        seen.add(pos)
        e, p, w = r["economy"], r["citizens"], r["wonders"]
        if e is not None and not _economy(e, ledger and ledger["cities"][i]):
            return False
        if p is not None and (min(p.values()) < 0 or sum(p.values()) != r["size"]):
            return False
        if not _stock(r["grain"]) or not _stock(r["production"]) or not _worked(r, explored):
            return False
        if w is not None and (len(w) > 28 or any(not s.strip() or "\ufffd" in s for s in w)):
            return False
    return True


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
    if f is not None and not _finance(f, state["cities"], state["civ"]["research_cost"]):
        return False
    return r["city_management"] is None or _management(r["city_management"], state)
