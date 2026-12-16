#pragma once

#include "types.h"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

// Pure read gates. Check membership, ownership and the player's display flags
// before looking up any content. No global list of positions or enemy IDs.
namespace civ2::detail {

inline bool OwnUnitSlot(const Unit* units, int count, int human, int index) {
  return human >= 0 && human < kCivSlots && index >= 0 && index < count && index < kUnitSlots &&
         units[index].civ == human && units[index].id != 0;
}

inline bool OwnCitySlot(const City* cities, int count, int human, int index) {
  return human >= 0 && human < kCivSlots && index >= 0 && index < count && index < kCitySlots &&
         cities[index].owner == human && cities[index].id != 0;
}

inline bool TileExploredBy(const MapSquare& square, int human) {
  return (square.visibility & (1u << human)) != 0;
}

inline bool CityKnownTo(const City& city, int human) {
  return (city.known_to & (1u << human)) && city.revealed_size[human] > 0;
}

// Conservative inner bound, not an attempt to reconstruct the whole sight
// algorithm. Omit bonus sight, treaties, transient reveals and all AI turns.
// The eight adjacent cells in the game's staggered grid have |dx|+|dy|=2.
class LocalSight {
 public:
  LocalSight(const MapHeader& map, bool human_turn)
      : width_(map.size_x), height_(map.size_y), wrap_(!map.flat),
        cells_(human_turn ? static_cast<std::size_t>(width_) * height_ : 0) {}

  void Observe(int x, int y) {
    if (cells_.empty() || !Inside(x, y)) return;
    Mark(x, y);
    for (int dx = -2; dx <= 2; ++dx) {
      int dy = 2 - (dx < 0 ? -dx : dx);
      Mark(x + dx, y + dy);
      if (dy) Mark(x + dx, y - dy);
    }
  }

  bool Has(int x, int y) const {
    return !cells_.empty() && Inside(x, y) && cells_[y * width_ + x];
  }

 private:
  bool Inside(int x, int y) const {
    return x >= 0 && x < width_ && y >= 0 && y < height_ && (x + y) % 2 == 0;
  }

  void Mark(int x, int y) {
    if (wrap_) x = (x + width_) % width_;
    if (Inside(x, y)) cells_[y * width_ + x] = 1;
  }

  int width_, height_;
  bool wrap_;
  std::vector<std::uint8_t> cells_;
};

// Terrain is live, unlike the map's per-player memory of improvements.
// Never read it off screen to refresh an old observation. A missing value
// means unknown, not desert. Internal bonus/suppression flags are not icons.
template <class ReadTerrain>
int VisibleTerrain(const LocalSight& sight, const MapSquare& sq, int human, int x, int y, ReadTerrain read) {
  if (!TileExploredBy(sq, human) || !sight.Has(x, y)) return -1;
  int terrain = read();
  return (terrain & 15) <= 10 ? terrain & 0x8f : -1;
}

inline bool CityMarker(int features) {
  // An airbase shares the city bit. Neither a lone map marker nor the
  // combination of two flags is evidence that a city record exists.
  return features >= 0 && (features & kFeatureAirbase) == kFeatureCity;
}

struct KnownCity {
  int size;
  std::optional<int> owner;
  std::optional<std::string> name;
};

template <class ReadName>
std::optional<KnownCity> VisibleCity(const LocalSight& sight, const City& c, int human,
                                     const MapSquare& sq, int features, ReadName read_name) {
  if (!CityKnownTo(c, human) || !TileExploredBy(sq, human) || !CityMarker(features)) return {};
  KnownCity record{c.revealed_size[human], {}, {}};
  if (sight.Has(c.x, c.y)) {
    record.owner = c.owner;
    record.name = read_name();
  }
  return record;
}

inline int StackLink(std::uint16_t link) { return static_cast<std::int16_t>(link); }

inline bool Spotted(const Unit& unit, int human) {
  return (unit.visibility & (1u << human)) && unit.civ != human && unit.civ >= 0 &&
         unit.civ < kCivSlots && unit.id != 0;
}

// A spotted stack head does not authorize reading any other member's type.
// Exclude a stack if we cannot establish which sprite the player would see.
// On ordinary tiles the game's order is air/sea before ground, first of
// equals (0x56B96E). Treat an ambiguous city/airbase marker as unavailable.
template <class ReadDomain>
int SpottedSprite(const Unit* units, int count, int human, int head, int features, ReadDomain domain) {
  if (features < 0 || (features & kFeatureCity) || head < 0 || head >= count || count > kUnitSlots) return -1;
  const Unit& h = units[head];
  if (!Spotted(h, human) || StackLink(h.prev_stack) != -1) return -1;
  int best = -1, best_score = -1, previous = -1;
  for (int index = head; index != -1; ) {
    if (index < 0 || index >= count) return -1;
    const Unit& u = units[index];
    if (!Spotted(u, human) || StackLink(u.prev_stack) != previous || u.civ != h.civ ||
        u.x != h.x || u.y != h.y) return -1;
    int kind = domain(index);
    if (kind < 0 || kind > 2) return -1;
    int score = kind != 0 ? 2 : 1;
    if (score > best_score) {
      best_score = score;
      best = index;
    }
    previous = index;
    index = StackLink(u.next_stack);
  }
  return best;
}

}  // namespace civ2::detail
