#include "national_reports.h"
#include "city_management.h"

#include <iostream>

using namespace civ2::reports;

namespace {
int failed = 0;

void Check(bool ok, const char* message) {
  if (!ok) {
    ++failed;
    std::cerr << "FAIL " << message << "\n";
  }
}

void TestManagement() {
  auto full = DisplayedStock(50, 5, 10), overflow = DisplayedStock(70, 5, 10);
  auto small = DisplayedStock(26, 10, 4), compressed = DisplayedStock(117, 20, 10);
  Check(full && full->full && !full->icons && overflow && overflow->full && !overflow->icons,
        "a full frame cannot disclose overflow");
  Check(small && small->icons == 26 && !small->full && compressed && !compressed->full && !compressed->icons,
        "icon precision");
  Check(!DisplayedStock(1, 0, 10) && DisplayedStock(0, 20, 10)->icons == 0,
        "unknown stock is distinct from an empty tray");
  auto workers = Portraits(9, 2, 3, 1, 3, 1 | (2 << 2) | (3 << 4));
  Check(workers && workers->content == 1 && workers->unhappy == 2 && workers->very_unhappy == 1 &&
        workers->taxmen == 1 && workers->scientists == 1 && workers->entertainers == 1,
        "disjoint faces and three occupations");
  Check(!Portraits(1, 1, 1, 0, 0, 0) && !Portraits(2, 0, 0, 0, 1, 0) &&
        !Portraits(4, 0, 1, 2, 0, 0), "unrenderable population");
  auto e = CityEconomy({4, 5, 3, 4, 7, 3, 2, 0, 6, true});
  Check(e && e->consumed > e->food && e->shields < e->support && e->disorder &&
        e->trade - e->corruption == 4, "negative balances and corruption are independent of F5");
  Check(!CityEconomy({4, 5, 3, 1, 2, 3, 0, 0, 0, false}), "impossible corruption");
  int reads = 0;
  auto wonders = CityWonders(5, [](int id, int slot) {return slot == 5 && id == 65;},
      [&](int id) { ++reads; return std::to_string(id); });
  Check(reads == 1 && wonders && *wonders == std::vector<std::string>{"65"},
        "never resolve names outside the owned list");
}

void TestAccess() {
  Resources files{"exe", "rules", "labels", "uia"};
  const auto expected = files;
  int reads = 0;
  auto inspect = [&] { ++reads; return files; };
  auto disabled = [](Access a) { return !a.output && !a.improvements && !a.techs && !a.progress && !a.finance && !a.score && !a.demographics && !a.management(); };
  const Access all{true, true, true, true, true, true, true, true, true, true, true, true};
  Check(disabled(Allowed({}, expected, true, inspect)), "no approval");
  Check(disabled(Allowed(all, expected, false, inspect)), "unstable view");
  Check(disabled(Allowed(all, {}, true, inspect)) && !reads, "no probing before approval");
  for (auto& field : {&files.exe, &files.rules, &files.labels, &files.uia}) {
    const auto original = *field;
    *field = "different";
    Check(disabled(Allowed(all, expected, true, inspect)), "resources changed");
    *field = original;
  }
  auto one = Allowed({false, true, false}, expected, true, inspect);
  Check(one.improvements && !one.techs && !one.output && !one.progress, "independent approvals");
  auto science = Allowed({false, false, false, true}, expected, true, inspect);
  Check(science.progress && !science.techs && !science.output && !science.improvements, "progress only");
}

void TestAdvances() {
  const Access techs{false, false, true};
  std::vector<int> ids;
  auto lookup = [&](int id) {
    ids.push_back(id);
    return id == 7 ? std::string() : std::to_string(id);
  };
  Check(!TechNames({}, {1}, lookup) && ids.empty(), "unapproved label lookup");
  Check(TechNames(techs, {}, lookup)->empty(), "no discoveries");
  auto names = TechNames(techs, {1, 9, 99}, lookup);
  Check(names && *names == std::vector<std::string>{"1", "9", "99"} &&
        ids == std::vector<int>{1, 9, 99}, "only discovered techs in ID order");
  Check(!TechNames(techs, {1, 7, 9}, lookup), "missing text must not shift labels");
  Check(!TechNames(techs, {100}, lookup), "out of bounds");
}

// Instrument actual field access. Merely returning an empty list after
// reading the row is not enough to satisfy the player-view policy.
struct Counter {
  mutable int reads = 0;
  operator int() const { ++reads; return 0; }
};
void TestProgress() {
  const Access approved{false, false, false, true};
  int calls = 0;
  auto cost = [&](int civ) { ++calls; return civ == 5 ? 2479 : -1; };
  struct { int researching; Counter beakers; } spy{3, {}};
  Check(!ResearchProgress({true, true, true}, 5, spy, cost) && !calls && !spy.beakers.reads,
        "advisor names are not evidence for precise progress");
  spy.researching = -1;
  Check(!ResearchProgress(approved, 5, spy, cost) && !calls && !spy.beakers.reads, "no current research");
  spy.researching = 3;
  Check(!ResearchProgress(approved, 0, spy, cost) && !calls, "invalid player");
  Check(!ResearchProgress(approved, 1, spy, cost) && !spy.beakers.reads, "failed cost query");
  auto zero = ResearchProgress(approved, 5, spy, cost);
  Check(zero && zero->beakers == 0 && zero->cost == 2479, "true zero research progress");
  CivHead civ{};
  civ.researching = 3;
  civ.beakers = 2135;
  auto progress = ResearchProgress(approved, 5, civ, cost);
  Check(progress && progress->beakers == 2135 && progress->cost == 2479, "exact F6 fraction");
  civ.beakers = 2480;
  Check(!ResearchProgress(approved, 5, civ, cost), "inconsistent counters");
}
struct Row {
  int owner = 5, id = 1, size = 3;
  Counter trade, total_food, total_shield, improvements[5];
  int reads() const {
    int n = trade.reads + total_food.reads + total_shield.reads;
    for (auto& part : improvements) n += part.reads;
    return n;
  }
};
void TestCities() {
  const Access all{true, true, true};
  const Access production{true, false, false};
  const Access facilities{false, true, false};
  int lookups = 0;
  auto name = [&](int id) { ++lookups; return std::to_string(id); };
  Row spy;
  auto denied = OwnCity({}, 5, spy, name);
  auto foreign = OwnCity(all, 4, spy, name);
  Check(!spy.reads() && !lookups && !denied.output && !denied.improvements &&
        !foreign.output && !foreign.improvements, "no foreign or unapproved reads");
  auto zero = OwnCity(production, 5, spy, name);
  Check(zero.output && !zero.output->food && !zero.output->trade && !zero.improvements &&
        !spy.improvements[0].reads && !lookups, "known zero vs unavailable");
  Row empty;
  auto none = OwnCity(facilities, 5, empty, name);
  Check(none.improvements && none.improvements->empty() && !none.output &&
        !empty.trade.reads && !empty.total_shield.reads && !empty.total_food.reads, "empty roster");

  City city{};
  city.owner = 5;
  city.id = 9;
  city.size = 3;
  city.food_storage = -6;
  city.build_progress = 40;
  city.total_food = 10;
  city.total_shield = 5;
  city.trade = 4;
  city.building = -15;
  city.improvements[0] = 0x03;
  city.improvements[1] = 0x01;
  city.improvements[4] = 0xfc;
  auto result = OwnCity(all, 5, city, name);
  Check(result.output && result.output->food == 10 && result.output->shields == 5 &&
        result.output->trade == 4, "current production separate from storage");
  Check(result.improvements && *result.improvements == std::vector<std::string>{"1", "8", "34"} &&
        lookups == 3, "exclude special slots, wonders and current production");
  city.trade = -1;
  auto damaged = OwnCity(all, 5, city, [](int id) -> std::string { return id == 8 ? "" : "built"; });
  Check(!damaged.output && !damaged.improvements, "no incomplete field groups");
}

void TestTrade() {
  Access allow{};
  allow.finance = true;
  City rows[4]{};
  rows[0].owner = 5; rows[0].id = 1; rows[0].size = 1;
  rows[0].tax = 4; rows[0].science = 3;
  rows[0].improvements[0] = 6;
  rows[1] = rows[0]; rows[1].owner = 4; rows[1].tax = 30000;
  rows[2] = rows[0]; rows[2].id = 2; rows[2].x = 2;
  rows[2].attributes = 1; rows[2].tax = -1; rows[2].science = -1;
  rows[3] = rows[0]; rows[3].id = 0;
  int fees = 0, costs = 0;
  auto read = [&](Access a, int human) {
    return TradeReport(a, human, rows, 4, [&](int who, int id) {
      ++fees;
      Check(who == 5 && (id == 1 || id == 2), "fee only for own facilities");
      return id == 1 ? 0 : 3;
    }, [](int id) { return std::to_string(id); }, [&](int who) {
      ++costs;
      Check(who == 5, "own advance interval");
      return 10;
    });
  };
  Check(!read({}, 5) && !read(allow, 0) && !fees && !costs, "no read when denied");
  auto f = read(allow, 5);
  Check(f && f->cities.size() == 2 && f->income == 4 && f->science == 3 &&
        f->expense == 6 && f->turns == 4 && fees == 2 && costs == 1, "F5 totals");
  Check(f && f->cities[1].disorder && !f->cities[1].gold && !f->cities[1].science &&
        f->maintenance.size() == 2 && f->maintenance[0].count == 2 && !f->maintenance[0].cost,
        "unprinted values stay absent, zero fees stay present");
  rows[0].science = 0;
  f = read(allow, 5);
  Check(f && f->turns == 10, "zero research rate");
  rows[2].x = 0;
  Check(!read(allow, 5), "ambiguous city");
  rows[2].x = 2; rows[2].attributes = 0;
  Check(!read(allow, 5), "invalid revenue");
}
}  // namespace

int main() {
  TestAccess();
  TestManagement();
  TestAdvances();
  TestProgress();
  TestCities();
  TestTrade();
  return failed != 0;
}
