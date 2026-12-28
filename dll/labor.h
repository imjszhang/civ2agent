#pragma once

#include "city_management.h"
#include <cstdlib>

namespace civ2::detail {

// An open city can refresh its workforce before the player clicks anything.
// Keep the guards on the game thread; never publish internal slot data.
struct CityVisit {
  int turn, id, owner, x, y, size, workers;
  std::uint32_t specialists;

  static CityVisit Capture(int turn, const City& c) {
    return {turn, c.id, c.owner, c.x, c.y, c.size, c.workers, c.specialists};
  }
  bool Matches(int current, const City& c) const {
    return turn == current && id == c.id && owner == c.owner && x == c.x && y == c.y && size == c.size;
  }
  bool SameWorkers(const City& c) const {
    return workers == c.workers && specialists == c.specialists;
  }
};

enum class LaborInput { None, Down, Paired };

// "paired" means both messages were accepted, not that the game applied
// the order. Only a fresh management report can establish its effect.
template <typename Post>
inline LaborInput PostLaborPair(Post post) {
  if (!post(true)) return LaborInput::None;
  return post(false) ? LaborInput::Paired : LaborInput::Down;
}

// Relative to the outside of the 976 x 680 MGE city window. Accept only
// a resource diamond, excluding the city, its four corners and all buttons.
struct LaborTarget {
  int x = 0, y = 0, city_id = 0;
  unsigned bit = 0;
  bool release = false;
};

inline LaborTarget ResourceDiamond(int dx, int dy, int slot, int city_id, bool release) {
  if (slot < 0 || slot >= 21 || (dx == 0 && dy == 0) || dx < -3 || dx > 3 ||
      dy < -3 || dy > 3 || ((dx + dy) & 1) || (std::abs(dx) + std::abs(dy) > 4)) return {};
  return {162 + dx * 36, 237 + dy * 18, city_id, 1u << slot, release};
}

// A missing outline alone is insufficient evidence. No selection by raw
// pixel, hidden terrain, foreign assignment or inferred yields.
inline bool Assignable(const reports::CityManagement& row, int x, int y, bool release) {
  if (!row.worked || !row.unworked || !row.citizens || (x == row.x && y == row.y)) return false;
  int matches = 0;
  for (const auto& t : *row.worked)
    if (t.x == x && t.y == y) {
      if (!release) return false;
      ++matches;
    }
  for (const auto& t : *row.unworked)
    if (t.x == x && t.y == y) {
      if (release || t.outlined || row.citizens->entertainers < 1 ||
          row.citizens->taxmen || row.citizens->scientists) return false;
      ++matches;
    }
  return matches == 1;
}

}  // namespace civ2::detail
