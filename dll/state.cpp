#include "internal.h"

namespace civ2 {
namespace detail {

std::uint8_t* g_base = nullptr;
std::string g_hash;
std::string g_block;
bool g_hash_ok = false;
bool g_limits_ok = false;
void* g_last_dialog = nullptr;
void* g_last_notice = nullptr;
bool g_dialog_announced = false;
std::map<int, ShadowUnit> g_own_units;
std::map<int, ShadowCity> g_cities;
int g_shadow_research = -1;
bool g_shadow_ready = false;
std::vector<std::string> g_events;
FnCanMove g_can = nullptr;
FnGetSq g_square = nullptr;
FnStr g_string = nullptr;
FnYear g_year_fn = nullptr;
Pending g_pending;
bool g_turn_inflight = false;
int g_inflight_turn = 0;
int g_inflight_year = 0;
bool g_movie_button_down = false;
ProduceRun g_produce;
int g_produce_runs = 0;
RatesRun g_rates;
int g_rates_runs = 0;

}  // namespace detail
}  // namespace civ2
