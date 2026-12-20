#pragma once

#include "types.h"

#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace civ2::reports {

struct Access {
  bool output = false;
  bool improvements = false;
  bool techs = false;
  bool progress = false;
  bool score = false;
  bool demographics = false;
  bool finance = false;
  bool economy = false;
  bool citizens = false;
  bool stocks = false;
  bool worked = false;
  bool wonders = false;

  bool management() const { return economy || citizens || stocks || worked || wonders; }
};

struct Resources {
  std::string exe, rules, labels, uia;
};

// A report can only be queried while the human player could consult
// the advisors. Avoid even opening resource files in a blocked state.
template <typename ReadResources>
Access Allowed(Access approved, const Resources& expected, bool stable, ReadResources read) {
  if (!stable || !(approved.output || approved.improvements || approved.techs || approved.progress ||
                   approved.score || approved.demographics || approved.finance || approved.management())) return {};
  if (expected.exe.empty() || expected.rules.empty() || expected.labels.empty() || expected.uia.empty()) return {};
  const auto actual = read();
  if (actual.exe != expected.exe || actual.rules != expected.rules ||
      actual.labels != expected.labels || actual.uia != expected.uia) return {};
  return approved;
}

using Names = std::optional<std::vector<std::string>>;

struct Progress {
  int beakers, cost;
};

// F6 must show *both* numbers. Approval for its technology names alone
// never allows the counter read or a call into the game's cost routine.
template <typename Row, typename Cost>
std::optional<Progress> ResearchProgress(Access allowed, int human, const Row& civ, Cost costFor) {
  if (!allowed.progress || human < 1 || human >= kCivSlots ||
      civ.researching < 0 || civ.researching >= 100) return {};
  const int cost = costFor(human);
  if (cost <= 0) return {};
  const int beakers = civ.beakers;
  if (beakers < 0 || beakers > cost) return {};
  return Progress{beakers, cost};
}

template <typename Lookup>
Names TechNames(Access allowed, const std::vector<int>& discovered, Lookup lookup) {
  if (!allowed.techs) return {};
  std::vector<std::string> result;
  for (int id : discovered) {
    // A malformed roster invalidates the whole list. Never shift names
    // down by one if a label couldn't be read.
    if (id < 0 || id >= 100) return {};
    auto name = lookup(id);
    if (name.empty()) return {};
    result.push_back(name);
  }
  return result;
}

struct Output {
  int food, shields, trade;
};

struct Details {
  std::optional<Output> output;
  Names improvements;
};

// The city status report gives current production, not accumulated
// storage. The installation must have independent evidence for these
// exact three columns. No recalculation or city-window operation here.
template <typename Row, typename Lookup>
Details OwnCity(Access allowed, int human, const Row& city, Lookup improvementName) {
  Details result;
  if (!(allowed.output || allowed.improvements) || human < 1 || human >= kCivSlots ||
      city.owner != human || !city.id || city.size <= 0) return result;
  if (allowed.output && city.trade >= 0) {
    result.output = Output{city.total_food, city.total_shield, city.trade};
  }
  if (allowed.improvements) {
    std::vector<std::string> names;
    // Slots 1..34 are city improvements. Spacecraft, capitalization,
    // wonders and the current production order are not built facilities.
    for (int id = 1; id <= 34; ++id) {
      if (!(city.improvements[id / 8] & (1u << (id % 8)))) continue;
      auto name = improvementName(id);
      if (name.empty()) return result;
      names.push_back(name);
    }
    result.improvements = std::move(names);
  }
  return result;
}

Access CurrentAccess();
std::string ProgressJson(Access allowed, int human, const CivHead& civ);
std::string TechNamesJson(Access allowed, const std::vector<int>& discovered);
std::string CityFieldsJson(Access allowed, int human, const City& city);
std::string ReportsJson(Access allowed, int human, const City* cities, int count);

}  // namespace civ2::reports
