#include "internal.h"
#include "jsonutil.h"

namespace civ2 {
namespace detail {

void PushEvent(const std::string& json_object) { g_events.push_back(json_object); }

void RefreshShadow() {
  if (!MatchLive()) {
    g_shadow_ready = false;
    return;
  }
  auto* game = G();
  int human = Human();
  auto* units = Units();
  auto* cities = Cities();
  int nu = (std::min)(static_cast<int>(game->total_units), kUnitSlots);
  int nc = (std::min)(static_cast<int>(game->total_cities), kCitySlots);
  std::map<int, ShadowUnit> own;
  for (int i = 0; i < nu; ++i) {
    if (units[i].id != 0 && units[i].civ == human) own[units[i].id] = {i, units[i].hp_lost};
  }
  std::map<int, ShadowCity> seen;
  for (int i = 0; i < nc; ++i) {
    if (cities[i].id != 0) seen[cities[i].id] = {cities[i].owner};
  }
  int research = CivAt(human)->researching;
  if (g_shadow_ready) {
    for (const auto& [id, before] : g_own_units) {
      auto now = own.find(id);
      if (now == own.end()) {
        PushEvent(std::string("{\"type\":\"unit_lost\",\"index\":") + std::to_string(before.index) +
                  ",\"id\":" + std::to_string(id) + "}");
      } else if (now->second.hp > before.hp) {
        PushEvent(std::string("{\"type\":\"unit_damaged\",\"index\":") + std::to_string(now->second.index) +
                  ",\"id\":" + std::to_string(id) + ",\"hp_lost\":" + std::to_string(now->second.hp) + "}");
      }
    }
    // Only changes of hands the player is part of; the rest happen out of view.
    for (int i = 0; i < nc; ++i) {
      const City& c = cities[i];
      auto before = c.id ? g_cities.find(c.id) : g_cities.end();
      if (before == g_cities.end() || before->second.owner == c.owner) continue;
      std::string where = ",\"name\":" + JsonString(CityName(c)) + ",\"x\":" + std::to_string(c.x) +
                          ",\"y\":" + std::to_string(c.y);
      if (c.owner == human) {
        PushEvent(std::string("{\"type\":\"city_captured\",\"index\":") + std::to_string(i) + ",\"id\":" +
                  std::to_string(c.id) + where + ",\"previous_owner\":" + std::to_string(before->second.owner) + "}");
      } else if (before->second.owner == human) {
        PushEvent(std::string("{\"type\":\"city_lost\"") + where + ",\"owner\":" + std::to_string(c.owner) + "}");
      }
    }
    if (research != g_shadow_research) {
      PushEvent(std::string("{\"type\":\"research\",\"tech\":") + std::to_string(research) +
                ",\"name\":" + JsonString(TechName(research)) + "}");
    }
  }
  g_own_units.swap(own);
  g_cities.swap(seen);
  g_shadow_research = research;
  g_shadow_ready = true;
}

std::string UnitBrief(int index) {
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

// What the player sees of other civs, decided the way the map draws it
// (tile 0x47C103: city gate 0x47BA1D, unit gate 0x47BE63).
bool TileExploredBy(const MapSquare& sq, int civ) { return (sq.visibility & (1u << civ)) != 0; }

bool CityKnownTo(const City& c, int civ) {
  return (c.known_to & (1u << civ)) != 0 && c.revealed_size[civ] != 0;
}

int StackLink(std::uint16_t link) { return static_cast<std::int16_t>(link); }

// Other civs' units as the map shows them: one per tile, the one drawn, and
// only what its picture shows. A tile counts when the player has explored it
// and the stack's head carries the player's spotted bit; units in cities are
// not drawn. "!" when the map cannot be read.
std::string ForeignUnitsJson(int human) {
  auto* game = G();
  auto* units = Units();
  auto* types = Types();
  int nu = (std::min)(static_cast<int>(game->total_units), kUnitSlots);
  std::map<std::pair<int, int>, int> tiles;  // tile -> lowest unit on it
  for (int i = 0; i < nu; ++i) {
    if (units[i].id == 0) continue;
    tiles.emplace(std::make_pair(static_cast<int>(units[i].x), static_cast<int>(units[i].y)), i);
  }
  bool damage_shown = (game->custom_features & kFeatureDamage) != 0;
  std::string out;
  for (const auto& [pos, any] : tiles) {
    int head = StackHead(any);
    const Unit& h = units[head];
    if (h.civ == human || !(h.visibility & (1u << human))) continue;
    int fault = 0;
    MapSquare* sq = SehSquare(pos.first, pos.second, &fault);
    if (fault) return "!";
    if (!sq || !TileExploredBy(*sq, human) || (sq->features & kFeatureCity)) continue;
    bool airbase = (sq->features & kFeatureAirbase) == kFeatureAirbase;
    int drawn = DrawnUnit(head, airbase);
    if (drawn < 0) continue;
    const Unit& u = units[drawn];
    std::string uname;
    int hp = 0;
    if (u.type < 62 && Readable(types + u.type, sizeof(UnitType))) {
      uname = ReadGameText(SehString(types[u.type].string_index), 40);
      hp = types[u.type].hp;
    }
    // The shield shows the order letter for orders 1-10, "-" otherwise.
    int orders = u.orders >= 1 && u.orders <= 10 ? u.orders : -1;
    bool stacked = StackLink(u.prev_stack) >= 0 || StackLink(u.next_stack) >= 0;
    if (!out.empty()) out += ',';
    out += "{\"civ\":" + std::to_string(u.civ) + ",\"x\":" + std::to_string(u.x) + ",\"y\":" + std::to_string(u.y) +
           ",\"type\":" + std::to_string(u.type) + ",\"name\":" + JsonString(uname) +
           ",\"orders\":" + std::to_string(orders) +
           ",\"automated\":" + ((u.attributes & kUnitAutomated) ? "true" : "false") +
           ",\"stacked\":" + (stacked ? "true" : "false");
    if (damage_shown && hp > 0) {
      // The health bar, in tenths, as precise as the picture.
      int left = (std::max)(0, hp - static_cast<int>(u.hp_lost));
      out += ",\"health\":" + std::to_string((left * 10 + hp / 2) / hp * 10);
    }
    out += "}";
  }
  return out;
}

// The unit a tile's stack is judged by: walk PrevInStack to its head.
int StackHead(int unit) {
  auto* units = Units();
  for (int steps = 0; steps < kUnitSlots; ++steps) {
    int prev = StackLink(units[unit].prev_stack);
    if (prev < 0 || prev == unit || prev >= kUnitSlots) return unit;
    unit = prev;
  }
  return unit;
}

// The unit the map draws for a stack (0x56B96E): air and sea units over
// ground units, air units on an airbase hidden, the first of equals wins.
int DrawnUnit(int head, bool airbase) {
  auto* units = Units();
  auto* types = Types();
  int best = -1, best_score = -1;
  for (int u = head, steps = 0; u >= 0 && u < kUnitSlots && steps < kUnitSlots;
       u = StackLink(units[u].next_stack), ++steps) {
    int type = units[u].type;
    int domain = type < 62 && Readable(types + type, sizeof(UnitType)) ? types[type].domain : 0;
    int score = domain != 0 ? 2 : 1;
    if (domain == 1 && airbase) score = -1;
    if (score > best_score) {
      best_score = score;
      best = u;
    }
  }
  return best;
}
}  // namespace detail
}  // namespace civ2
