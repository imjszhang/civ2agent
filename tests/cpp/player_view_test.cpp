#include "player_view.h"

#include <iostream>

namespace {
using namespace civ2::detail;
constexpr int viewer = 2;
constexpr auto seen = 1 << viewer;
int failures = 0;

void Check(bool ok, const char* label) {
  if (!ok) {
    std::cerr << "FAIL " << label << '\n';
    ++failures;
  }
}

void MapMemory() {
  MapHeader map{};
  map.size_x = 12;
  map.size_y = 8;
  LocalSight sight(map, true);
  sight.Observe(0, 2);
  Check(sight.Has(0, 2) && sight.Has(0, 0) && sight.Has(1, 3) && sight.Has(10, 2), "adjacency and wrap");
  Check(!sight.Has(2, 1) && !sight.Has(0, -2) && !sight.Has(8, 2), "no invalid or remote cells");
  map.flat = 1;
  LocalSight flat(map, true);
  flat.Observe(0, 2);
  Check(!flat.Has(10, 2), "no wrapping vision on flat maps");
  LocalSight between(map, false);
  between.Observe(0, 2);
  Check(!between.Has(0, 2), "no live refresh between player turns");

  MapSquare sq{};
  int reads = 0;
  auto terrain = [&] { ++reads; return sq.terrain; };
  Check(VisibleTerrain(sight, sq, viewer, 0, 2, terrain) == -1 && !reads, "unexplored tile");
  sq.visibility = seen;
  City c{};
  c.x = 8;
  c.y = 2;
  c.revealed_size[viewer] = 5;
  auto name = [&] { ++reads; return std::string(c.name); };
  auto observe = [&] { return VisibleCity(sight, c, viewer, sq, kFeatureCity, name); };
  Check(!observe(), "undiscovered city");
  c.known_to = seen;
  for (int i : {1, 3}) {
    c.name[0] = static_cast<char>('A' + i);
    c.owner = static_cast<std::uint8_t>(i);
    c.size = static_cast<std::int8_t>(i + 5);
    sq.terrain = static_cast<std::uint8_t>(i);
    auto city = observe();
    Check(city && !city->owner && !city->name && city->size == 5, "only retained knowledge after sight lost");
    Check(VisibleTerrain(sight, sq, viewer, 8, 2, terrain) == -1, "no remote terrain update");
  }
  Check(!reads, "hidden names and terrain were never read");
  sight.Observe(8, 4);
  sq.visibility = 0;
  Check(!observe() && !reads, "exploration flag gates the city even at close range");
  sq.visibility = seen;
  Check(!VisibleCity(sight, c, viewer, sq, kFeatureAirbase, name) && !reads, "airbase is not a city");
  auto city = observe();
  Check(city && city->owner == 3 && city->name == "D" && reads == 1, "local visible city");
  sq.terrain = 0xc3;
  Check(VisibleTerrain(sight, sq, viewer, 8, 2, terrain) == 0x83 && reads == 2, "river without hidden absence flag");
  sq.terrain = 0;
  Check(VisibleTerrain(sight, sq, viewer, 8, 2, terrain) == 0, "visible desert is distinct from unknown");
}

void ForeignSprites() {
  Unit units[2]{};
  for (auto& unit : units) {
    unit.civ = 3;
    unit.visibility = seen;
    unit.id = 1;
    unit.prev_stack = unit.next_stack = 0xffff;
  }
  int domains[] = {0, 1};
  int reads[2]{};
  auto draw = [&](int features = 0) {
    return SpottedSprite(units, 2, viewer, 0, features, [&](int index) {
      ++reads[index];
      return domains[index];
    });
  };
  units[0].visibility = 0;
  Check(draw() == -1 && !reads[0], "never inspect a hidden head");
  units[0].visibility = seen;
  Check(draw(kFeatureCity) == -1 && !reads[0], "nothing drawn in a city");
  Check(draw() == 0, "single visible unit");
  units[0].next_stack = 1;
  units[1].prev_stack = 0;
  units[1].visibility = 0;
  for (int d : {0, 1, 2}) {
    domains[1] = d;
    Check(draw() == -1 && !reads[1], "no type read through a spotted stack head");
  }
  units[1].visibility = seen;
  domains[1] = 1;
  Check(draw() == 1 && reads[1] == 1, "one sprite per visible stack");
  const int read_before = reads[0] + reads[1];
  Check(draw(kFeatureAirbase) == -1 && reads[0] + reads[1] == read_before,
        "no unit lookup on ambiguous airbase marker");
  units[1].next_stack = 0;
  Check(draw() == -1, "reject cycle");
  units[1].next_stack = 23;
  Check(draw() == -1, "reject bad link");
}

void Targets() {
  Unit units[3]{};
  City cities[3]{};
  units[0].id = cities[0].id = 9;
  units[0].civ = cities[0].owner = viewer;
  units[1].id = cities[1].id = 15;
  units[1].civ = cities[1].owner = 3;
  units[2].civ = cities[2].owner = viewer;
  for (int i : {-1, 1, 2, 3, 9999}) {
    Check(!OwnUnitSlot(units, 3, viewer, i), "invalid, empty, and foreign units all unavailable");
    Check(!OwnCitySlot(cities, 3, viewer, i), "invalid, empty, and foreign cities all unavailable");
  }
  Check(OwnUnitSlot(units, 3, viewer, 0) && OwnCitySlot(cities, 3, viewer, 0), "owned targets allowed");
}
}  // namespace

int main() {
  MapMemory();
  ForeignSprites();
  Targets();
  return failures == 0 ? 0 : 1;
}
