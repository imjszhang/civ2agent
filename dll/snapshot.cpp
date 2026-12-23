#include "internal.h"
#include "jsonutil.h"

namespace civ2 {
namespace detail {

void PushEvent(const std::string& json_object) { g_events.push_back(json_object); }

void ResetObservation() {
  g_turn = {};
  g_own_units.clear();
  g_own_cities.clear();
  g_shadow_ready = false;
  g_shadow_research = -1;
  g_events.clear();
  g_last_dialog = g_last_notice = nullptr;
  InvalidateWindowId();
}

// No diff or queued alert can cross an observed change of game or viewer.
// An explicit load resets even if the same player reloads the same turn.
void CheckObservationScope() {
  static int last_human = -1;
  static int last_turn = -1;
  const bool live = GameInMatch();
  const int human = live ? Human() : -1;
  const int turn = live ? G()->turn : -1;
  if (last_human != human || turn < last_turn) ResetObservation();
  last_human = human;
  last_turn = turn;
}

void RefreshShadow() {
  CheckObservationScope();
  if (!GameInMatch()) return;
  auto* game = G();
  const int human = Human();
  auto* units = Units();
  auto* cities = Cities();
  std::map<int, ShadowUnit> own;
  for (int i = 0; i < game->total_units; ++i) {
    if (OwnUnitSlot(units, game->total_units, human, i)) own[units[i].id] = {i};
  }
  std::map<int, ShadowCity> seen;
  for (int i = 0; i < game->total_cities; ++i) {
    if (!OwnCitySlot(cities, game->total_cities, human, i)) continue;
    const auto& c = cities[i];
    seen[c.id] = {i, c.x, c.y, CityName(c)};
  }
  int research = CivAt(human)->researching;
  if (g_shadow_ready) {
    for (const auto& [id, before] : g_own_units) {
      if (!own.count(id)) {
        PushEvent(std::string("{\"type\":\"unit_lost\",\"index\":") + std::to_string(before.index) +
                  ",\"id\":" + std::to_string(id) + "}");
      }
    }
    // Only compare rosters the player actually owned. A city may have
    // disappeared entirely. Never look up its new owner or current name.
    auto where = [](const ShadowCity& c) {
      return ",\"name\":" + JsonString(c.name) + ",\"x\":" + std::to_string(c.x) + ",\"y\":" + std::to_string(c.y);
    };
    for (const auto& [id, before] : g_own_cities) {
      if (!seen.count(id)) PushEvent("{\"type\":\"city_lost\"" + where(before) + "}");
    }
    for (const auto& [id, city] : seen) {
      if (!g_own_cities.count(id)) {
        PushEvent("{\"type\":\"city_acquired\",\"index\":" + std::to_string(city.index) +
                  ",\"id\":" + std::to_string(id) + where(city) + "}");
      }
    }
    if (research != g_shadow_research) {
      PushEvent(std::string("{\"type\":\"research\",\"tech\":") + std::to_string(research) +
                ",\"name\":" + JsonString(TechName(research)) + "}");
    }
  }
  g_own_units.swap(own);
  g_own_cities.swap(seen);
  g_shadow_research = research;
  g_shadow_ready = true;
}

std::string UnitBrief(int index) {
  if (!OwnUnitSlot(Units(), G()->total_units, Human(), index)) return "\"lost\":true";
  auto& u = Units()[index];
  return std::string("\"index\":") + std::to_string(index) + ",\"x\":" + std::to_string(u.x) +
         ",\"y\":" + std::to_string(u.y) + ",\"orders\":" + std::to_string(u.orders) +
         ",\"moves_left\":" + std::to_string(MovesLeft(index));
}

// The year as the status bar shows it: negative is BC.
int GameYear() { return static_cast<std::int16_t>(G()->year); }

std::string TurnJson() {
  auto* game = G();
  RefreshShadow();
  auto* civ = CivAt(Human());
  return OkJson(std::string("\"turn\":") + std::to_string(game->turn) + ",\"year\":" + std::to_string(GameYear()) +
                ",\"gold\":" + std::to_string(civ->gold));
}

// Collect only confirmed sprites. Sort by visible coordinates, independent
// of slot allocation and hidden units. No orders, AI flags or exact health.
std::string ForeignUnitsJson(int human, const LocalSight& sight) {
  auto* units = Units();
  auto* types = Types();
  const int count = G()->total_units;
  std::map<std::pair<int, int>, std::string> shown;
  for (int i = 0; i < count; ++i) {
    const Unit& head = units[i];
    if (!Spotted(head, human) || StackLink(head.prev_stack) != -1 || !sight.Has(head.x, head.y)) continue;
    int fault = 0;
    const auto* sq = SehSquare(head.x, head.y, &fault);
    if (fault) return "!";
    if (!sq || !TileExploredBy(*sq, human)) continue;
    const int features = KnownFeatures(head.x, head.y, human);
    if (features < 0) return "!";
    int drawn = SpottedSprite(units, count, human, i, features, [&](int index) -> int {
      int type = units[index].type;
      return type < 62 && Readable(types + type, sizeof(UnitType)) ? types[type].domain : -1;
    });
    if (drawn < 0) continue;
    const Unit& u = units[drawn];
    auto& entry = shown[{u.x, u.y}];
    if (!entry.empty()) return "!";  // ambiguous sprite, not two visible units
    entry = "{\"civ\":" + std::to_string(u.civ) + ",\"x\":" + std::to_string(u.x) + ",\"y\":" + std::to_string(u.y) +
            ",\"type\":" + std::to_string(u.type) + ",\"name\":" + JsonString(UnitTypeName(drawn)) + "}";
  }
  std::string out;
  for (const auto& item : shown) {
    if (!out.empty()) out += ',';
    out += item.second;
  }
  return out;
}

}  // namespace detail
}  // namespace civ2
