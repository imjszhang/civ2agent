#pragma once

#include "city_management.h"
#include <cstdlib>

namespace civ2::detail {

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
