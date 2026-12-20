#pragma once

#include "city_reports.h"

#include <array>
#include <cstdint>

namespace civ2::reports {

// The city display can refresh the workforce. Keep its values together,
// separate from the last F1 columns and the F5 ledger stored by the game.
struct Economy {
  int food, consumed, shields, support, trade, corruption, tax, luxuries, science;
  bool disorder;
};
struct Citizens {
  int happy, content, unhappy, very_unhappy, entertainers, taxmen, scientists;
};
struct Stock {
  // Only countable icons and the visible state of the box. No hidden overflow.
  std::optional<int> icons;
  bool full;
};
struct UnworkedTile { int x, y; bool outlined; };
struct WorkedTile {
  int x, y, food, shields, trade;
};
struct CityManagement {
  int x, y, size;
  std::optional<Economy> economy;
  std::optional<Citizens> citizens;
  std::optional<Stock> grain, production;
  std::optional<std::vector<WorkedTile>> worked;
  std::optional<std::vector<UnworkedTile>> unworked;
  Names wonders;
};
using Management = std::optional<std::vector<CityManagement>>;

inline std::optional<Economy> CityEconomy(Economy e) {
  for (const int n : {e.food, e.consumed, e.shields, e.support, e.trade, e.corruption,
                      e.tax, e.luxuries, e.science}) {
    if (n < 0 || n > 32767) return {};
  }
  if (e.corruption > e.trade) return {};
  return e;
}

// Portraits are disjoint. The game's unhappy count includes the darker
// portraits. Specialists replace workers and are never counted twice.
inline std::optional<Citizens> Portraits(int size, int happy, int unhappy, int angry,
                                         int specialists, std::uint32_t jobs) {
  if (size <= 0 || size > 127 || specialists < 0 || specialists > size ||
      happy < 0 || happy > size || angry < 0 || angry > unhappy || unhappy > size ||
      happy + unhappy + specialists > size) return {};
  int counts[4]{};
  for (int i = 0; i < specialists; ++i) {
    // Civ2 draws entertainers after the last individually selectable slot.
    const unsigned role = i < 16 ? (jobs >> (i * 2)) & 3u : 1u;
    if (!role) return {};
    ++counts[role];
  }
  return Citizens{happy, size - happy - unhappy - specialists, unhappy - angry, angry,
                  counts[1], counts[2], counts[3]};
}

inline std::optional<Stock> DisplayedStock(int stored, int cols, int rows) {
  if (stored < 0 || cols < 1 || cols > 255 || rows < 1 || rows > 255) return {};
  const bool full = stored >= cols * rows;
  // Large trays compress icons. Do not publish a precise counter for a
  // compressed or overfilled box, or infer a cost from the frame width.
  const bool countable = !full && (stored == 0 || (cols <= 10 && rows <= 10));
  return Stock{countable ? std::optional<int>{stored} : std::nullopt, full};
}

template <typename Match, typename Lookup>
Names CityWonders(int slot, Match shown, Lookup name) {
  std::vector<std::string> names;
  // Only names in this city's own building list, including obsolete wonders.
  for (int id = 39; id <= 66; ++id) {
    if (!shown(id, slot)) continue;
    auto label = name(id);
    if (label.empty()) return {};
    names.push_back(std::move(label));
  }
  return names;
}

Management ManagementReport(Access allowed, int human, const City* cities, int count);
std::string ManagementJson(int turn, const Management& report);

}  // namespace civ2::reports
