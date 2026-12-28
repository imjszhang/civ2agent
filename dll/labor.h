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

enum class LaborInput { None, Entered, Returned };

// Only the relative game tile lives across opening the city. Zoom, panel
// position and sprite size belong to the live city, never to the request.
struct LaborTarget {
  int dx = 0, dy = 0, city_id = 0;
  unsigned bit = 0;
  bool release = false;
};

inline LaborTarget ResourceDiamond(int dx, int dy, int slot, int city_id, bool release) {
  if (slot < 0 || slot >= 21 || (dx == 0 && dy == 0) || dx < -3 || dx > 3 ||
      dy < -3 || dy > 3 || ((dx + dy) & 1) || (std::abs(dx) + std::abs(dy) > 4)) return {};
  return {dx, dy, city_id, 1u << slot, release};
}

// Inverse of the MGE resource panel's diamond hit test (also documented
// in Civ2UIA GetResMapDXDY). Work in the handler's local coordinates.
struct ResourceLayout {
  int left, top, right, bottom;
  int width, height, inset_x, inset_y;
  bool Center(const LaborTarget& tile, int& x, int& y) const {
    if (!tile.bit || !ResourceDiamond(tile.dx,tile.dy,0,tile.city_id,tile.release).bit ||
        left < 0 || top < 0 || right <= left || bottom <= top ||
        right > 32767 || bottom > 32767 ||
        width < 8 || width > 512 || height * 1LL * 2 != width || height % 2 ||
        inset_x < 0 || inset_x > width || inset_y < 0 || inset_y > height) return false;
    const int origin_x = left + inset_x, origin_y = top + inset_y + height / 2;
    if (origin_x + 4 * width > right || origin_y + 4 * height > bottom) return false;
    x = origin_x + (4 + tile.dx) * (width / 2);
    y = origin_y + (4 + tile.dy) * (height / 2);
    return x > left && x < right && y > top && y < bottom;
  }
};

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
