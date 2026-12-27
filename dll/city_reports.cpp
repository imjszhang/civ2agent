#include "city_reports.h"
#include "background.h"
#include "slot_image.h"
#include "city_management.h"
#include "national_reports.h"
#include "desktop.h"
#include "internal.h"
#include "jsonutil.h"

namespace civ2::reports {
using namespace civ2::detail;

static_assert(offsetof(City, improvements) == 0x34 && offsetof(City, trade) == 0x4e &&
              offsetof(City, total_food) == 0x50 && offsetof(City, total_shield) == 0x51,
              "City status columns");
static_assert(offsetof(CivHead, beakers) == 0x08 && offsetof(CivHead, researching) == 0x0a,
              "F6 science advisor");

#ifdef CIV2_REPORT_EXE
static std::string ModuleFile(HMODULE module) {
  char path[MAX_PATH]{};
  const auto n = GetModuleFileNameA(module, path, MAX_PATH);
  return n && n < MAX_PATH ? std::string(path, n) : std::string();
}

static Resources LoadedResources() {
  const auto exe = ModuleFile(nullptr);
  const auto separator = exe.find_last_of("/\\");
  const auto uia = GetModuleHandleA("Civ2UIA.dll");
  if (separator == std::string::npos || !uia) return {};
  const auto dir = exe.substr(0, separator + 1);
  if (!g_hash_ok || !SlotValid()) return {};
  auto source = g_hash;
  if (!SlotId().empty()) {
    wchar_t file[MAX_PATH]{};
    const DWORD n = GetModuleFileNameW(nullptr, file, MAX_PATH);
    if (!n || n >= MAX_PATH) return {};
    source = SlotImageSource(file, SlotId());
  }
  return {source, Sha256File((dir + "RULES.TXT").c_str()), Sha256File((dir + "LABELS.TXT").c_str()),
          Sha256File(ModuleFile(uia).c_str())};
}
#endif

Access CurrentAccess() {
#ifdef CIV2_REPORT_EXE
  const int human = Human();
  const bool stable = human > 0 && human < kCivSlots && !desktopPaused && !desktopUnsafe &&
                      !GamePendingActive() && G()->multi_type == 0 &&
                      G()->turn > 0 && HumansTurn() && !GameDialogOpen() &&
                      !GameModalScreenOpen() && !GameCityWindowOpen() && !CityWindowLocked() &&
                      !GameTaxWindowOpen() && !GameMovieOpen() && !GameCouncilOpen();
  return Allowed({CIV2_REPORT_OUTPUT, CIV2_REPORT_IMPROVEMENTS, CIV2_REPORT_TECHS, CIV2_REPORT_PROGRESS,
                  CIV2_REPORT_SCORE, CIV2_REPORT_DEMOGRAPHICS, CIV2_REPORT_FINANCE,
                  CIV2_REPORT_ECONOMY, CIV2_REPORT_CITIZENS, CIV2_REPORT_STOCKS,
                  CIV2_REPORT_WORKED, CIV2_REPORT_WONDERS},
                 {CIV2_REPORT_EXE, CIV2_REPORT_RULES, CIV2_REPORT_LABELS, CIV2_REPORT_UIA},
                 stable, LoadedResources);
#else
  return {};
#endif
}

#if CIV2_REPORT_PROGRESS || CIV2_REPORT_FINANCE
// Use Civ2's own cost for this player. Do not infer a cost from the
// advance count, known rivals, difficulty or any other hidden values.
static int AdvanceCost(int human) {
  constexpr std::uint32_t kVaGetAdvanceCost = 0x004030E9;
  __try {
    return GameFn<int(__cdecl*)(int)>(kVaGetAdvanceCost)(human);
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return -1;
  }
}
#endif

std::string ProgressJson(Access allowed, int human, const CivHead& civ) {
#if defined(CIV2_REPORT_PROGRESS) && CIV2_REPORT_PROGRESS
  if (allowed.progress && human == Human() && &civ == CivAt(human)) {
    const auto progress = ResearchProgress(allowed, human, civ, AdvanceCost);
    if (progress) return ",\"beakers\":" + std::to_string(progress->beakers) +
                         ",\"research_cost\":" + std::to_string(progress->cost);
  }
#endif
  return ",\"beakers\":null,\"research_cost\":null";
}

static std::string NamesJson(const Names& names) {
  if (!names) return "null";
  std::string json = "[";
  for (const auto& name : *names) {
    if (json.size() > 1) json += ',';
    json += JsonString(name);
  }
  return json + "]";
}

std::string TechNamesJson(Access allowed, const std::vector<int>& discovered) {
  return NamesJson(TechNames(allowed, discovered, TechName));
}

std::string CityFieldsJson(Access allowed, int human, const City& city) {
  const auto report = OwnCity(allowed, human, city, [](int id) { return ProductionName(-id); });
  // Neither the raw facility bitmap nor the old memory counters are
  // a player-visible report. Retain the keys for older readers.
  std::string fields = ",\"food\":null,\"shields\":null,\"improvements\":null,\"improvement_names\":";
  fields += NamesJson(report.improvements);
  fields += ",\"output\":";
  if (!report.output) return fields + "null";
  const auto& value = *report.output;
  return fields + "{\"food\":" + std::to_string(value.food) +
         ",\"shields\":" + std::to_string(value.shields) + ",\"trade\":" + std::to_string(value.trade) + "}";
}

#if CIV2_REPORT_FINANCE
static int FacilityFee(int human, int facility) {
  __try {
    return GameFn<int(__cdecl*)(int, int)>(0x004F00F0)(human, facility);
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return -1;
  }
}
#endif

static std::string Amount(std::optional<int> value) {
  return value ? std::to_string(*value) : "null";
}

static std::string FinanceJson(const Finance& f) {
  std::string json = R"({"income":)" + std::to_string(f.income) +
      R"(,"science":)" + std::to_string(f.science) + R"(,"expense":)" + std::to_string(f.expense) +
      R"(,"balance":)" + std::to_string(f.income - f.expense) +
      R"(,"turns_per_advance":)" + std::to_string(f.turns) + R"(,"cities":[)";
  for (const auto& row : f.cities) {
    if (json.back() != '[') json += ',';
    json += R"({"x":)" + std::to_string(row.x) + R"(,"y":)" + std::to_string(row.y) +
            R"(,"disorder":)" + (row.disorder ? "true" : "false") +
            R"(,"gold":)" + Amount(row.gold) + R"(,"science":)" + Amount(row.science) + "}";
  }
  json += R"(],"maintenance":[)";
  for (const auto& row : f.maintenance) {
    if (json.back() != '[') json += ',';
    json += R"({"name":)" + JsonString(row.name) + R"(,"count":)" + std::to_string(row.count) +
            R"(,"cost":)" + std::to_string(row.cost) + "}";
  }
  return json + "]}";
}

std::string ReportsJson(Access allowed, int human, const City* cities, int count) {
  std::string score = "null", demographics = "null", finance = "null", management = "null";
  // Scenario and cheat screens have a different presentation.
  if ((allowed.score || allowed.demographics || allowed.finance || allowed.management()) && human == Human() &&
      human > 0 && human < kCivSlots && cities == Cities() && count >= 0 && count <= kCitySlots &&
      !(G()->map_flags & 0xa0)) {
#if CIV2_REPORT_SCORE
    if (allowed.score) {
      if (const auto s = ScoreReport(human, cities, count)) {
        score = R"({"total":)" + std::to_string(s->total) + R"(,"people":)" + std::to_string(s->people) +
                R"(,"technology":)" + std::to_string(s->technology) +
                R"(,"peace":)" + (s->peace ? std::to_string(s->peace) : "null") +
                R"(,"pollution":)" + (s->pollution ? std::to_string(s->pollution) : "null") +
                R"(,"barbarians":)" + std::to_string(s->barbarians) + "}";
      }
    }
#endif
#if CIV2_REPORT_DEMOGRAPHICS
    if (allowed.demographics) {
      if (const auto d = DemographicReport(human)) {
        demographics = "{";
        for (size_t i = 0; i < d->size(); ++i) {
          const auto& row = (*d)[i];
          if (i) demographics += ',';
          demographics += JsonString(kMetrics[i]) + R"(:{"value":)" + std::to_string(row.value) +
                          R"(,"rank":)" + std::to_string(row.rank) + "}";
        }
        demographics += "}";
      }
    }
#endif
#if CIV2_REPORT_FINANCE
    static_assert(offsetof(City, tax) == 0x4c && offsetof(City, science) == 0x4a);
    if (allowed.finance) {
      if (const auto f = TradeReport(allowed, human, cities, count, FacilityFee,
                                    [](int id) { return ProductionName(-id); }, AdvanceCost))
        finance = FinanceJson(*f);
    }
#endif
#if CIV2_REPORT_ECONOMY || CIV2_REPORT_CITIZENS || CIV2_REPORT_STOCKS || CIV2_REPORT_WORKED || CIV2_REPORT_WONDERS
    if (allowed.management())
      management = ManagementJson(G()->turn, ManagementReport(allowed, human, cities, count));
#endif
  }
  return R"({"score":)" + score + R"(,"demographics":)" + demographics + R"(,"finance":)" + finance +
         R"(,"city_management":)" + management + "}";
}

}  // namespace civ2::reports
