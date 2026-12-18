#pragma once

#include "city_reports.h"
#include <array>
#include <set>

namespace civ2::reports {

// The screen prints only "disorder" in place of both amounts.
struct CityRevenue {
  int x, y;
  bool disorder;
  std::optional<int> gold, science;
};
struct Maintenance {
  std::string name;
  int count, cost;
};
struct Finance {
  int income = 0, science = 0, expense = 0, turns = 0;
  std::vector<CityRevenue> cities;
  std::vector<Maintenance> maintenance;
};

template <typename Fee, typename Label, typename Cost>
std::optional<Finance> TradeReport(Access access, int human, const City* cities, int count,
                                   Fee fee, Label label, Cost cost) {
  if (!access.finance || human <= 0 || human >= kCivSlots || !cities || count < 0 || count > kCitySlots)
    return {};
  Finance report;
  std::array<int, 35> buildings{};
  std::set<std::pair<int, int>> positions;
  for (int i = 0; i < count; i++) {
    const auto& c = cities[i];
    if (c.owner != human || !c.id) continue;
    if (c.size <= 0 || c.x < 0 || c.y < 0 || !positions.emplace(c.x, c.y).second) return {};
    CityRevenue row{c.x, c.y, (c.attributes & 1) != 0, {}, {}};
    if (!row.disorder) {
      if (c.tax < 0 || c.science < 0) return {};
      row.gold = c.tax;
      row.science = c.science;
      report.income += *row.gold;
      report.science += *row.science;
    }
    report.cities.push_back(row);
    for (int id = 1; id <= 34; ++id) {
      if (c.improvements[id / 8] & (1u << (id % 8))) ++buildings[id];
    }
  }
  for (int id = 1; id <= 34; ++id) {
    if (!buildings[id]) continue;
    const int rate = fee(human, id);
    const auto name = label(id);
    if (rate < 0 || rate > 255 || name.empty()) return {};
    report.maintenance.push_back({name, buildings[id], buildings[id] * rate});
    report.expense += buildings[id] * rate;
  }
  // F5 reports the interval for a whole discovery, even at zero science.
  const int required = cost(human);
  if (required < 0 || required > 65535) return {};
  const int rate = report.science ? report.science : 1;
  report.turns = ((required ? required : 1) + rate - 1) / rate;
  return report;
}

struct Score {
  int total, people, technology, peace, pollution, barbarians;
};

struct Metric { int value, rank; };
using Demographics = std::array<Metric, 13>;
inline constexpr const char* kMetrics[] = {
  "approval", "population", "gnp", "manufactured_goods", "land_area", "literacy", "disease",
  "pollution", "life_expectancy", "family_size_tenths", "military_service", "daily_income", "productivity"
};

std::optional<Score> ScoreReport(int human, const City* cities, int count);
std::optional<Demographics> DemographicReport(int human);

}  // namespace civ2::reports
