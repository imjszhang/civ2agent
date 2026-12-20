#include "city_management.h"
#include "jsonutil.h"

namespace civ2::reports {
namespace {
using std::to_string;

std::string ResourcesJson(const std::optional<Economy>& row) {
  if (!row) return "null";
  const auto& r = *row;
  return R"({"food":)" + to_string(r.food) +
         R"(,"food_consumed":)" + to_string(r.consumed) +
         R"(,"food_surplus":)" + to_string(r.food - r.consumed) +
         R"(,"shields":)" + to_string(r.shields) +
         R"(,"support_shields":)" + to_string(r.support) +
         R"(,"net_shields":)" + to_string(r.shields - r.support) +
         R"(,"trade":)" + to_string(r.trade) +
         R"(,"corruption":)" + to_string(r.corruption) +
         R"(,"effective_trade":)" + to_string(r.trade - r.corruption) +
         R"(,"tax":)" + to_string(r.tax) +
         R"(,"luxuries":)" + to_string(r.luxuries) +
         R"(,"science":)" + to_string(r.science) +
         R"(,"disorder":)" + (r.disorder ? "true}" : "false}");
}

std::string CitizensJson(const std::optional<Citizens>& row) {
  if (!row) return "null";
  const auto& r = *row;
  return R"({"happy":)" + to_string(r.happy) +
         R"(,"content":)" + to_string(r.content) +
         R"(,"unhappy":)" + to_string(r.unhappy) +
         R"(,"very_unhappy":)" + to_string(r.very_unhappy) +
         R"(,"entertainers":)" + to_string(r.entertainers) +
         R"(,"taxmen":)" + to_string(r.taxmen) +
         R"(,"scientists":)" + to_string(r.scientists) + "}";
}

std::string StockJson(const std::optional<Stock>& s) {
  if (!s) return "null";
  return R"({"icons":)" + (s->icons ? to_string(*s->icons) : "null") +
         R"(,"full":)" + (s->full ? "true}" : "false}");
}

std::string TilesJson(const CityManagement& city) {
  if (!city.worked) return "null";
  std::string out = "[";
  for (const auto& w : *city.worked) {
    if (out.size() > 1) out += ',';
    out += R"({"x":)" + to_string(w.x) + R"(,"y":)" + to_string(w.y) +
           R"(,"center":)" + (w.x == city.x && w.y == city.y ? "true" : "false") +
           R"(,"food":)" + to_string(w.food) + R"(,"shields":)" + to_string(w.shields) +
           R"(,"trade":)" + to_string(w.trade) + "}";
  }
  return out + "]";
}

std::string UnworkedJson(const CityManagement& city) {
  if (!city.unworked) return "null";
  std::string out = "[";
  for (const auto& t : *city.unworked) {
    if (out.size() > 1) out += ',';
    out += R"({"x":)" + to_string(t.x) + R"(,"y":)" + to_string(t.y) +
           R"(,"outlined":)" + (t.outlined ? "true}" : "false}");
  }
  return out + "]";
}

std::string WondersJson(const Names& names) {
  if (!names) return "null";
  std::string out = "[";
  for (const auto& s : *names) {
    if (out.size() > 1) out += ',';
    out += JsonString(s);
  }
  return out + "]";
}
}  // namespace

std::string ManagementJson(int turn, const Management& report) {
  if (!report) return "null";
  std::string out = R"({"turn":)" + std::to_string(turn) + R"(,"cities":[)";
  for (const auto& city : *report) {
    if (out.back() != '[') out += ',';
    out += R"({"x":)" + std::to_string(city.x) +
           R"(,"y":)" + std::to_string(city.y) +
           R"(,"size":)" + std::to_string(city.size) +
           R"(,"economy":)" + ResourcesJson(city.economy) +
           R"(,"citizens":)" + CitizensJson(city.citizens) +
           R"(,"grain":)" + StockJson(city.grain) +
           R"(,"production":)" + StockJson(city.production) +
           R"(,"worked_tiles":)" + TilesJson(city) +
           R"(,"unworked_tiles":)" + UnworkedJson(city) +
           R"(,"wonders":)" + WondersJson(city.wonders) + "}";
  }
  return out + "]}";
}
}  // namespace civ2::reports
