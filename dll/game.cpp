#include "background.h"
#include "city_reports.h"
#include "desktop.h"
#include "flow.h"
#include "game.h"
#include "internal.h"
#include "jsonutil.h"
#include "lease.h"
#include "slot_image.h"
#include "target_guard.h"
#include "types.h"

#include <windows.h>
#include <wincrypt.h>

#include <algorithm>
#include <cctype>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <string>
#include <vector>

using namespace civ2::detail;

void GameLog(const char* fmt, ...) {
  char buf[512];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  OutputDebugStringA(buf);
  OutputDebugStringA("\n");
  LogFile(buf);
}

void GameInit() {
  g_base = reinterpret_cast<std::uint8_t*>(GetModuleHandleA(nullptr));
  char path[MAX_PATH] = {};
  GetModuleFileNameA(nullptr, path, MAX_PATH);
  g_hash = Sha256File(path);
  const auto& slot = civ2::SlotId();
  wchar_t image[MAX_PATH]{};
  const DWORD length = GetModuleFileNameW(nullptr, image, MAX_PATH);
  g_hash_ok = civ2::SlotValid() && !g_hash.empty() &&
              (slot.empty() ? civ2::StockImageHash(g_hash)
                            : length && length < MAX_PATH && civ2::SlotImageAllowed(image, slot));
  g_limits_ok = LimitsAllowed();
  if (!g_hash_ok) g_block = "version_mismatch";
  else if (!g_limits_ok) g_block = "unsupported_limits";
  g_can = reinterpret_cast<FnCanMove>(g_base + (kVaUnitCanMove - kImageBase));
  g_square = reinterpret_cast<FnGetSq>(g_base + (kVaMapGetSquare - kImageBase));
  g_string = reinterpret_cast<FnStr>(g_base + (kVaGetString - kImageBase));
  g_year_fn = reinterpret_cast<FnYear>(g_base + (kVaTurnToYear - kImageBase));
  GameLog("civ2agent init base=%p hash=%s ok=%d limits=%d", g_base, g_hash.c_str(), g_hash_ok,
          g_limits_ok);
}

Gate GameGate() {
  Gate g;
  g.hash_ok = g_hash_ok;
  g.limits_ok = g_limits_ok;
  g.uia_loaded = GetModuleHandleA("Civ2UIA.dll") != nullptr;
  g.exe_hash = g_hash;
  g.block_error = g_block;
  g.in_game = g_hash_ok && g_limits_ok && MatchLive();
  g.multi_type = (g_hash_ok && Readable(G(), sizeof(Game))) ? G()->multi_type : -1;
  return g;
}

bool GameInMatch() { return g_hash_ok && g_limits_ok && MatchLive(); }

bool GameDialogOpen() { return DialogPtr() != nullptr; }

bool GameModalScreenOpen() { return CurrentModal() != ModalKind::None; }

bool GameMovieOpen() { return !CouncilModal() && (MovieWindow() != nullptr || ClickFilmWaiting()); }

bool GameCouncilOpen() {
  CouncilButton buttons[12];
  return CouncilButtons(buttons, 12) > 0;
}

bool GameUnregisteredLock() {
  return MatchLive() && CityWindowLocked() && LockedCityWindow() < 0 && CurrentModal() == ModalKind::None &&
         DialogPtr() == nullptr && !GameMovieOpen() && !GameCouncilOpen();
}

namespace {
std::mutex window_mu;
std::string last_window;
const auto window_seed = GetTickCount64();
auto window_generation = window_seed;

// Use both popup lifetime (even two identical consecutive prompts) and
// contents. A changed selection/disabled option also invalidates old clicks.
WindowSample ObserveWindow(const std::string& dialog, const std::string& city, const std::string& tax) {
  std::lock_guard<std::mutex> lock(window_mu);
  if (dialog == "null" && city == "null" && tax == "null") {
    last_window.clear();
  } else {
    const auto window = dialog + "\n" + city + "\n" + tax;
    if (window != last_window) {
      ++window_generation;
      last_window = window;
    }
  }
  return {GetCurrentProcessId(), window_seed, window_generation, last_window.empty()};
}
}  // namespace

void InvalidateWindowId() {
  std::lock_guard<std::mutex> lock(window_mu);
  last_window.clear();
}

std::string GameWindowId(const std::string& dialog, const std::string& city, const std::string& tax) {
  return ObserveWindow(dialog, city, tax).Id();
}

std::string GameWindowFields(const std::string& dialog, const std::string& city, const std::string& tax) {
  const auto id = GameWindowId(dialog, city, tax);
  return ",\"game_pid\":" + std::to_string(GetCurrentProcessId()) +
         ",\"dialog_id\":" + (id.empty() ? "null" : JsonString(id));
}

std::string CheckGameTarget(int turn, const std::string& dialog_id, int request_id,
                            int expected_pid, const std::string& action) {
  if (turn < 0 && dialog_id.empty()) return {};
  std::string err;
  if (Blocked(err)) return err;
  const bool live = MatchLive();
  if (turn >= 0 && (!live || G()->turn != turn))
    return ErrJson("wrong_game", "回合已变化，请重新核对");
  if (dialog_id.empty()) return {};
  const auto sample = ObserveWindow(DialogJson(), live ? CityWindowJson() : "null", live ? TaxWindowJson() : "null");
  if (sample.Id() != dialog_id) {
    err = ErrJson("stale_dialog", "窗口已变化，请重新读取");
    if (live && !GameUnregisteredLock())
      err.insert(err.size() - 1, TargetGuardFields(sample, request_id, expected_pid, turn, dialog_id, action));
    return err;
  }
  return {};
}

void GameObserveDialog() {
  CheckObservationScope();
  if (g_turn.Active()) {
    if (!GameInMatch() || civ2::desktopPaused) g_turn = {};
    else g_turn.Observe(G()->turn, Human());
  }
  void* now = DialogPtr();
  if (now && now != g_last_dialog) {
    InvalidateWindowId();
    g_last_dialog = now;
    g_dialog_announced = true;
    PushEvent(std::string("{\"type\":\"dialog\",\"dialog\":") + DialogJson() + "}");
  } else if (!now && g_last_dialog) {
    InvalidateWindowId();
    g_last_dialog = nullptr;
    g_dialog_announced = false;
    PushEvent("{\"type\":\"dialog_closed\"}");
  }
  static ModalKind last_screen = ModalKind::None;
  ModalKind screen = now ? ModalKind::None : CurrentModal();
  if (screen != last_screen) {
    InvalidateWindowId();
    if (screen != ModalKind::None && !now)
      PushEvent(std::string("{\"type\":\"dialog\",\"dialog\":") + DialogJson() + "}");
    else if (screen == ModalKind::None && last_screen != ModalKind::None && !now)
      PushEvent("{\"type\":\"dialog_closed\"}");
    last_screen = screen;
  }
  static bool last_movie = false;
  bool movie = now == nullptr && screen == ModalKind::None && GameMovieOpen();
  if (movie != last_movie) {
    InvalidateWindowId();
    if (movie) PushEvent(std::string("{\"type\":\"dialog\",\"dialog\":") + DialogJson() + "}");
    else if (!now) PushEvent("{\"type\":\"dialog_closed\"}");
    last_movie = movie;
  }
  static bool last_council = false;
  bool council = now == nullptr && screen == ModalKind::None && !movie && GameCouncilOpen();
  if (council != last_council) {
    InvalidateWindowId();
    if (council) PushEvent(std::string("{\"type\":\"dialog\",\"dialog\":") + DialogJson() + "}");
    else if (!now && !movie) PushEvent("{\"type\":\"dialog_closed\"}");
    last_council = council;
  }
  void* notice = NoticePtr();
  if (notice && notice != g_last_notice) PushEvent(std::string("{\"type\":\"notice\",\"notice\":") + NoticeJson() + "}");
  g_last_notice = notice;
}

bool GameTakeModalAbort(std::string& response_json) {
  bool dialog = DialogPtr() != nullptr;
  bool screen = !dialog && GameModalScreenOpen();
  bool film = !dialog && !screen && GameMovieOpen();
  bool council = !dialog && !screen && !film && GameCouncilOpen();
  bool tax = !dialog && !screen && !film && !council && GameTaxWindowOpen();
  bool city = !dialog && !screen && !film && !council && !tax && GameCityWindowModal();
  bool unknown = !dialog && !screen && !film && !council && !tax && !city && GameUnregisteredLock();
  if (!dialog && !screen && !film && !council && !tax && !city && !unknown) return false;
  std::string turn;
  if (MatchLive()) {
    turn = std::string("\"turn\":") + std::to_string(G()->turn) + ",\"year\":" + std::to_string(GameYear()) + ",";
    if (g_turn.Active() && !g_turn.invalid) {
      bool ended = G()->turn == g_turn.from + 1;
      turn += std::string("\"turn_ended\":") + (ended ? "true" : "false") + ",";
    }
  }
  const char* reason = dialog ? "出现对话框"
                       : screen ? "画面上有一页窗口，用 respond 关闭"
                       : film   ? "奇观画面等待应答，用 respond 继续"
                       : council ? "最高议会开着，用 respond 点一个按钮或取消"
                       : tax    ? "税率窗口打开着，游戏等它关上；用 rates 设好比例并确定"
                       : city   ? "城市窗口打开着，游戏等它关上；用 produce 或 close-city"
                                : "有一扇还没登记的窗口挡着";
  response_json = std::string("{\"ok\":false,\"error\":\"modal_open\",\"reason\":") + JsonString(reason) + "," + turn +
                  "\"city_window\":" + CityWindowJson() + ",\"tax_window\":" + TaxWindowJson() +
                  ",\"dialog\":" + DialogJson() + "}";
  return true;
}

namespace {

// What the game thread last saw, for the pipe thread while a Windows dialog
// holds the game thread.
std::mutex g_gate_mu;
Gate g_gate_cache;
bool g_gate_cached = false;

std::string HelloJson(const Gate& g, bool dialog_open, const std::string& city, const std::string& tax) {
  BOOL grouped = TRUE;
  const bool independent = IsProcessInJob(GetCurrentProcess(), nullptr, &grouped) && !grouped;
  std::string body = std::string("\"protocol\":") + std::to_string(kProtocolVersion) +
                     ",\"player_view\":1,\"action_paths\":1" +
                     ",\"process_independent\":" + (independent ? "true" : "false") +
                     ",\"desktop_paused\":" + (civ2::desktopPaused ? "true" : "false") +
                     ",\"background\":" + (civ2::BackgroundDesktop() ? "true" : "false") +
                     ",\"game_pid\":" + std::to_string(GetCurrentProcessId()) +
                     ",\"exe_hash\":" + JsonString(g.exe_hash) +
                     ",\"uia_loaded\":" + (g.uia_loaded ? "true" : "false") +
                     ",\"in_game\":" + (g.in_game ? "true" : "false") +
                     ",\"limits_ok\":" + (g.limits_ok ? "true" : "false") +
                     ",\"multi_type\":" + std::to_string(g.multi_type) +
                     ",\"dialog_open\":" + (dialog_open ? "true" : "false") + ",\"city_window\":" + city +
                     ",\"tax_window\":" + tax + ",\"lease\":" + LeaseJson();
  if (!g.block_error.empty()) {
    return std::string("{\"ok\":false,\"error\":") + JsonString(g.block_error) + "," + body +
           ",\"reason\":" +
           JsonString(g.block_error == "version_mismatch" ? "civ2.exe 哈希不在允许列表"
                                                          : "单位上限补丁已打开") +
           "}";
  }
  return OkJson(body);
}

Gate CachedGate() {
  std::lock_guard<std::mutex> lock(g_gate_mu);
  if (g_gate_cached) return g_gate_cache;
  Gate g;  // set once at init, before the pipe thread starts
  g.hash_ok = g_hash_ok;
  g.limits_ok = g_limits_ok;
  g.exe_hash = g_hash;
  g.block_error = g_block;
  return g;
}

}  // namespace

std::string GameHelloJson() {
  Gate g = GameGate();
  return HelloJson(g, g.hash_ok && (DialogPtr() != nullptr || GameModalScreenOpen() || GameMovieOpen() || GameCouncilOpen()), g.in_game ? CityWindowJson() : std::string("null"),
                   g.in_game ? TaxWindowJson() : std::string("null"));
}

// One game-thread sample. Do not enumerate windows, touch the observation
// cache or serialize a map just to find out if the player can proceed.
std::string GamePlayerStatusJson(int expected_pid) {
  std::string err;
  if (Blocked(err)) return err;
  if (expected_pid <= 0 || static_cast<DWORD>(expected_pid) != GetCurrentProcessId())
    return ErrJson("wrong_game", "游戏进程已变化");
  if (!MatchLive()) return ErrJson("not_in_game", "当前不在对局中");
  return OkJson("\"protocol\":" + std::to_string(kProtocolVersion) + ",\"player_view\":1,\"in_game\":true" +
                ",\"game_pid\":" + std::to_string(expected_pid) + ",\"turn\":" + std::to_string(G()->turn) +
                ",\"background\":" + (civ2::BackgroundDesktop() ? "true" : "false") +
                ",\"desktop_paused\":" + (civ2::desktopPaused ? "true" : "false"));
}

void GameCacheGate() {
  static DWORD last = 0;
  DWORD now = GetTickCount();
  if (civ2::desktopPaused && !MatchLive()) civ2::desktopUnsafe = true;
  if (g_gate_cached && now - last < 250) return;
  last = now;
  Gate g = GameGate();
  std::lock_guard<std::mutex> lock(g_gate_mu);
  g_gate_cache = g;
  g_gate_cached = true;
}

std::string GameHelloDuringSysDialog() { return HelloJson(CachedGate(), true, "null", "null"); }

std::string GameDialogDuringSysDialog(const std::string& sys_dialog_json) {
  Gate g = CachedGate();
  return OkJson(std::string("\"in_game\":") + (g.in_game ? "true" : "false") +
                ",\"city_window\":null,\"tax_window\":null,\"notice\":null,\"dialog\":" + sys_dialog_json +
                GameWindowFields(sys_dialog_json, "null", "null"));
}

// Blocked reads only what GameInit fixed, so the pipe thread may use it.
bool GameBlockedCached(std::string& err) { return Blocked(err); }

// A glimpse is not permission to keep refreshing live data. Return only
// supported player fields and the game's own last-seen map memory.
std::string GameSnapshotJson(bool tiles, bool omit_reports) {
  std::string err;
  if (Blocked(err)) return err;
  if (!MatchLive()) {
    if (DialogPtr()) return DialogStateJson().insert(1, "\"player_view\":1,");
    return ErrJson("not_in_game", "当前不在对局中");
  }
  auto* game = G();
  auto* map = MapH();
  int human = Human();
  auto* civ = CivAt(human);
  if (!Readable(civ, sizeof(CivHead))) return ErrJson("game_fault", "文明数据不可读");

  std::string out;
  out.reserve(1 << 18);
  out += "\"in_game\":true,\"player_view\":1,\"turn\":" + std::to_string(game->turn);
  out += ",\"year\":" + std::to_string(GameYear());
  out += ",\"human\":" + std::to_string(human);
  out += std::string(",\"human_turn\":") + (HumansTurn() ? "true" : "false");
  out += ",\"difficulty\":" + std::to_string(game->difficulty);
  const int active = ActiveOwnUnit();
  out += ",\"active_unit\":" + std::to_string(active);
  out += ",\"move_unit\":" + std::to_string(MoveUnit());
  out += ",\"civ\":{\"name\":" + JsonString(CivText(kVaCivName, human));
  out += ",\"leader\":" + JsonString(CivText(kVaCivLeaderName, human));
  out += ",\"title\":" + JsonString(CivText(kVaCivLeaderTitle, human));
  out += ",\"gold\":" + std::to_string(civ->gold);
  out += ",\"tax_rate\":" + std::to_string(civ->tax_rate);
  out += ",\"science_rate\":" + std::to_string(civ->science_rate);
  out += ",\"lux_rate\":" + std::to_string(10 - civ->tax_rate - civ->science_rate);
  out += ",\"government\":" + std::to_string(civ->government);
  out += ",\"research\":" + std::to_string(civ->researching);
  out += ",\"research_name\":" + JsonString(TechName(civ->researching));
  const auto reports = civ2::reports::CurrentAccess();
  out += civ2::reports::ProgressJson(reports, human, *civ);
  out += ",\"future_techs\":" + std::to_string(civ->future_techs);
  out += ",\"techs\":[";
  std::vector<int> discovered;
  bool first = true;
  for (int i = 0; i < 100; ++i) {
    if (game->techs_discovered[i] & (1u << human)) {
      if (reports.techs) discovered.push_back(i);
      if (!first) out += ',';
      first = false;
      out += std::to_string(i);
    }
  }
  out += "],\"tech_names\":" + civ2::reports::TechNamesJson(reports, discovered) + "}";

  out += ",\"units\":[";
  first = true;
  const int nu = game->total_units, nc = game->total_cities;
  auto* units = Units();
  auto* cities = Cities();
  auto* types = Types();
  LocalSight sight(*map, HumansTurn());
  for (int i = 0; i < nc; ++i) {
    if (OwnCitySlot(cities, nc, human, i)) sight.Observe(cities[i].x, cities[i].y);
  }
  for (int i = 0; i < nu; ++i) {
    if (!OwnUnitSlot(units, nu, human, i)) continue;
    auto& u = units[i];
    sight.Observe(u.x, u.y);
    const bool has_home = u.home_city != 255 && OwnCitySlot(cities, nc, human, u.home_city);
    int att = 0, def = 0;
    std::string uname;
    if (u.type < 62 && Readable(types + u.type, sizeof(UnitType))) {
      att = types[u.type].att;
      def = types[u.type].def;
      uname = ReadGameText(SehString(types[u.type].string_index), 40);
    }
    std::string common = ",\"x\":" + std::to_string(u.x) + ",\"y\":" + std::to_string(u.y) +
                         ",\"type\":" + std::to_string(u.type) + ",\"name\":" + JsonString(uname);
    if (!first) out += ',';
    first = false;
    out += std::string("{\"index\":") + std::to_string(i) + ",\"id\":" + std::to_string(u.id) + common +
           ",\"role\":null,\"moves_left\":" + std::to_string(MovesLeft(i)) +
           ",\"orders\":" + std::to_string(u.orders) + ",\"hp_lost\":null" +
           ",\"veteran\":" + ((u.attributes & kUnitVeteran) ? "true" : "false") + ",\"att\":" + std::to_string(att) +
           ",\"def\":" + std::to_string(def) + ",\"home\":" + (has_home ? std::to_string(u.home_city) : "null") + "}";
  }
  const std::string foreign = ForeignUnitsJson(human, sight);
  if (foreign == "!") return ErrJson("game_fault", "读取地图失败");
  out += "],\"foreign_units\":[" + foreign;
  out += "],\"cities\":[";
  first = true;
  std::map<std::pair<int, int>, std::string> known_cities;
  for (int i = 0; i < nc; ++i) {
    auto& c = cities[i];
    if (c.owner != human) {
      // Only a remembered marker with a revealed size can identify an
      // old city. The name and flag fields are live, not historical.
      if (!CityKnownTo(c, human) || !c.id) continue;
      int fault = 0;
      MapSquare* sq = SehSquare(c.x, c.y, &fault);
      if (fault) return ErrJson("game_fault", "读取地图失败");
      if (!sq || !TileExploredBy(*sq, human)) continue;
      const int features = KnownFeatures(c.x, c.y, human);
      if (features < 0) return ErrJson("game_fault", "读取已知地形失败");
      const auto record = VisibleCity(sight, c, human, *sq, features, [&] { return CityName(c); });
      if (!record) continue;
      known_cities[{c.x, c.y}] = "{\"x\":" + std::to_string(c.x) + ",\"y\":" + std::to_string(c.y) +
          ",\"owner\":" + (record->owner ? std::to_string(*record->owner) : "null") +
          ",\"name\":" + (record->name ? JsonString(*record->name) : "null") +
          ",\"size\":" + std::to_string(record->size) + "}";
      continue;
    }
    if (!c.id) continue;
    std::string where = ",\"name\":" + JsonString(CityName(c)) + ",\"x\":" + std::to_string(c.x) +
                        ",\"y\":" + std::to_string(c.y);
    if (!first) out += ',';
    first = false;
    out += std::string("{\"index\":") + std::to_string(i) + ",\"id\":" + std::to_string(c.id) + where +
           ",\"size\":" + std::to_string(c.size) + ",\"building\":" + std::to_string(c.building) +
           ",\"building_name\":" + JsonString(ProductionName(c.building)) +
           civ2::reports::CityFieldsJson(reports, human, c) + "}";
  }
  out += "],\"reports\":" + civ2::reports::ReportsJson(
      tiles && !omit_reports ? reports : civ2::reports::Access{}, human, cities, nc);
  out += ",\"foreign_cities\":[";
  first = true;
  for (const auto& city : known_cities) {
    if (!first) out += ',';
    first = false;
    out += city.second;
  }
  out += "],\"tiles\":[";
  first = true;
  // The map is most of the payload. A poll that already has it asks to skip.
  if (tiles) {
  for (int y = 0; y < map->size_y; ++y) {
    // Squares sit where x + y is even; MapGetSquare maps the odd ones onto a
    // neighbour, so they would repeat it.
    for (int x = y & 1; x < map->size_x; x += 2) {
      int fault = 0;
      MapSquare* sq = SehSquare(x, y, &fault);
      if (fault) return ErrJson("game_fault", "读取地图失败");
      if (!sq || !TileExploredBy(*sq, human)) continue;
      int features = KnownFeatures(x, y, human);
      if (features < 0) return ErrJson("game_fault", "读取已知地形失败");
      const int terrain = VisibleTerrain(sight, *sq, human, x, y, [&] { return sq->terrain; });
      if (!first) out += ',';
      first = false;
      out += std::string("{\"x\":") + std::to_string(x) + ",\"y\":" + std::to_string(y) +
             ",\"t\":" + (terrain >= 0 ? std::to_string(terrain) : "null") + ",\"f\":" + std::to_string(features) + "}";
    }
  }
  }
  out += "],\"diplomacy\":[";
  first = true;
  for (int i = 1; i < kCivSlots; ++i) {
    if (i == human) continue;
    std::int32_t t = civ->treaties[i];
    const char* status = TreatyStatus(t);
    if (!status || !(game->active_players & (1u << i))) continue;
    if (!first) out += ',';
    first = false;
    out += std::string("{\"civ\":") + std::to_string(i) + ",\"name\":" + JsonString(CivText(kVaCivName, i)) +
           ",\"status\":" + JsonString(status) +
           ",\"embassy\":" + ((t & kTreatyEmbassy) ? "true" : "false") + "}";
  }
  const auto city = CityWindowJson(), tax = TaxWindowJson(), dialog = DialogJson();
  out += "],\"city_window\":" + city;
  out += ",\"tax_window\":" + tax;
  out += ",\"notice\":" + NoticeJson();
  out += ",\"dialog\":" + dialog;
  const bool selected = active >= 0 && !civ2::desktopPaused && city == "null" && tax == "null" &&
                        dialog == "null" && !GameUnregisteredLock() && Moving(active);
  const bool free_map = !civ2::desktopPaused && HumansTurn() && city == "null" && tax == "null" &&
                        dialog == "null" && !GameUnregisteredLock();
  const auto revolution = free_map ? RevolutionCommand() : MenuCommand{};
  out += std::string(",\"turn_controls\":{\"wait_at_turn_end\":") +
         (WaitAtTurnEnd(game->graphic_options) ? "true" : "false") +
         ",\"revolt\":" + (!revolution.id ? "null" : (civ->government && revolution.enabled ? "true" : "false")) +
         ",\"commands\":" + (selected ? UnitCommandsJson() : "null") + "}";
  out += GameWindowFields(dialog, city, tax);
  out += std::string(",\"desktop_paused\":") + (civ2::desktopPaused ? "true" : "false") +
         ",\"background\":" + (civ2::BackgroundDesktop() ? "true" : "false") + ",\"lease\":" + LeaseJson();
  RefreshShadow();
  return OkJson(out);
}

std::string GameMenuJson() {
  std::string err;
  if (Blocked(err)) return err;
  return DialogStateJson();
}

std::string GameEventsJson() {
  std::string err;
  if (Blocked(err)) return err;
  GameObserveDialog();
  RefreshShadow();
  std::string out = "\"events\":[";
  for (size_t i = 0; i < g_events.size(); ++i) {
    if (i) out += ',';
    out += g_events[i];
  }
  out += "]";
  g_events.clear();
  return OkJson(out);
}

// Kingdom > 革命. The confirm dialog is the game's; this returns as soon as
// that dialog is up (the dispatch hook answers the act with modal_open).
std::string BeginRevolt() {
  if (!HumansTurn()) return ErrJson("not_your_turn", "当前不是人类玩家的行动阶段");
  const auto* current = CivAt(Human());
  if (!Readable(current, sizeof(CivHead)) || current->government == 0 || GameWindowModal() || GameCityWindowOpen())
    return ErrJson("illegal", "政体过渡中或当前界面不可革命").insert(1, "\"dispatched\":false,");
  MenuCommand cmd = RevolutionCommand();
  if (!cmd.id) return ErrJson("illegal", "王国菜单里没有革命");
  if (!cmd.enabled) return ErrJson("illegal", "现在不能革命");
  HWND main = MainWindow();
  if (!main) return ErrJson("game_fault", "找不到游戏窗口");
  auto* civ = CivAt(Human());
  g_pending = {};
  g_pending.kind = PendingKind::Revolt;
  g_pending.orders = Readable(civ, sizeof(CivHead)) ? civ->government : -1;
  g_pending.posted = GetTickCount();
  AttachPending();
  // The same click the menu itself sends. MenuExec's menu number is not the
  // Win32 submenu index, so the item id from the live menu is what gets posted.
  if (!PostMessageA(main, WM_COMMAND, cmd.id, 0)) {
    g_pending = {};
    g_flow.reset();
    return ErrJson("game_fault", "革命命令未投递").insert(1, "\"dispatched\":false,");
  }
  return {};
}

std::string GameActJson(const ActArgs& a, const char*& path, const std::function<bool()>& current) {
  BeginGuard begin_guard;
  std::string err;
  const std::string& name = a.name;
  const int unit = a.unit;
  const int x = a.x;
  const int y = a.y;
  // Pick an entry of the dialog's options by index or by exact text.
  if (name == "respond") {
    if (Blocked(err)) return err;
    // Windows dialogs are answered from the pipe thread (server.cpp).
    if (a.windows) return ErrJson("no_dialog", "Windows 对话框已经关了，先用 dialog 看一下");
    if (a.has_file) return ErrJson("illegal", "现在打开的是游戏的对话框，file 只用于保存和打开文件的对话框");
    if (!DialogPtr() && !GameModalScreenOpen()) {
      if (GameCouncilOpen()) {
        if (a.has_edit) return ErrJson("illegal", "这个窗口没有输入框");
        path = "game_council";
        return AnswerCouncil(a.option, a.text);
      }
      if (GameMovieOpen()) {
        if (a.has_edit || (a.text.empty() ? a.option != 0 : a.text != "继续"))
          return ErrJson("illegal", "这个窗口只有「继续」");
        path = "game_film";
        return ClickFilmImpl();
      }
    }
    if (!DialogPtr() && GameModalScreenOpen()) path = "game_page";
    return ClickMenuOption(a.option, a.text, a.has_edit ? &a.edits : nullptr);
  }
  if (!RequireMatch(err)) return err;
  if (DialogPtr() || GameModalScreenOpen() || GameMovieOpen() || GameCouncilOpen() || GameUnregisteredLock()) {
    std::string held;
    if (GameTakeModalAbort(held)) return held.insert(1, "\"dispatched\":false,");
  }

  // Game menu items, as a click on them: Windows' file dialog (save, load)
  // or the game's own confirmation (quit) comes next.
  if (name == "save_game" || name == "load_game" || name == "quit_game") {
    if (!HumansTurn()) return ErrJson("not_your_turn", "当前不是人类玩家的行动阶段");
    const wchar_t* shortcut = name == "save_game" ? L"Ctrl+S" : name == "load_game" ? L"Ctrl+L" : L"Ctrl+Q";
    MenuCommand cmd = FindCommand(shortcut);
    if (!cmd.id) return ErrJson("illegal", "游戏菜单里没有这一项");
    if (!cmd.enabled) return ErrJson("illegal", "游戏菜单里这一项是灰的");
    HWND main = MainWindow();
    if (!main) return ErrJson("game_fault", "找不到游戏窗口");
    if (!PostMessageA(main, WM_COMMAND, cmd.id, 0))
      return ErrJson("game_fault", "游戏菜单命令未入队").insert(1, "\"dispatched\":false,");
    if (name == "load_game") ResetObservation();
    return OkJson("\"posted\":true");
  }

  if (name == "activate" || name == "move" || name == "goto" || name == "order" ||
      name == "found_city") {
    if (!OwnUnit(unit, err)) return err;
    if (!WaitAtTurnEnd(G()->graphic_options))
      return ErrJson("illegal", "当前局未启用提示回合结束，未操作单位").insert(1, "\"dispatched\":false,");
  }

  if (name == "activate") {
    if (Moving(unit)) return OkJson(UnitBrief(unit) + ",\"changed\":false");
    if (MovesLeft(unit) <= 0) return ErrJson("illegal", "这个单位这回合已经没有移动力");
    const Unit& u = Units()[unit];
    // On a stack, select the displayed row in 选择现役部队.
    if (SehClickUnit(u.x, u.y)) return ErrJson("game_fault", "选中单位时出错");
    RefreshShadow();
    if (!Moving(unit)) return UnconfirmedJson("选中后未核实活动单位，请核对现场");
    return OkJson(UnitBrief(unit) + ",\"changed\":true");
  }

  if (name == "move" || name == "goto") {
    auto& u = Units()[unit];
    int dir = name == "move" ? DirectionTo(u.x, u.y, x, y) : StepToward(u.x, u.y, x, y);
    if (name == "move" && dir < 0) return ErrJson("illegal", "目标不是相邻格");
    if (name == "goto" && u.x == x && u.y == y) return OkJson(UnitBrief(unit) + ",\"changed\":false");
    if (dir < 0) return ErrJson("illegal", "找不到朝目标走的一步");
    const int id = u.id, origin_x = u.x, origin_y = u.y, turn = G()->turn;
    const bool was_active = Moving(unit);
    std::string refused = SelectForCommand(unit);
    if (!refused.empty()) return refused;
    // Selection can run a nested dialog. An old request may return from
    // that loop only after the client has already been given the dialog.
    if (!current()) return UnconfirmedJson("选中后原请求已结束，未继续移动");
    if (!MatchLive() || G()->turn != turn || !OwnUnitSlot(Units(), G()->total_units, Human(), unit) ||
        Units()[unit].id != id || Units()[unit].x != origin_x || Units()[unit].y != origin_y)
      return UnconfirmedJson("激活期间目标单位已变化");
    int can = 0;
    if (SehCan(unit, &can) || !can)
      return was_active ? ErrJson("illegal", "这个单位现在不能移动")
                        : UnconfirmedJson("单位已激活，未确认可移动");
    BeginUnitPending(name == "move" ? PendingKind::Move : PendingKind::Goto, unit, x, y);
    return MoveStep(dir);
  }

  if (name == "order" || name == "found_city") {
    const bool found = name == "found_city";
    if (found) {
      const auto& u = Units()[unit];
      if (u.type >= 62 || Types()[u.type].role != 5) return ErrJson("illegal", "只有拓荒者或工程师能建城");
    } else if (a.order == "found_city") return ErrJson("illegal", "请使用 found-city 建城");
    // Auto-selection can wake a defender or stop work before we know what
    // this key currently means. Require a separate, intentional activation.
    if (!Moving(unit) || GameCityWindowOpen() || GameTaxWindowOpen())
      return ErrJson("illegal", "需先选中该单位并重读当前命令菜单").insert(1, "\"dispatched\":false,");
    HWND main = MainWindow();
    const auto id = EnabledCommand(UnitCommands(main), found ? "found_city" : a.order);
    if (!id)
      return ErrJson("illegal", "当前菜单未启用该命令或同键含义已变，请重读 state").insert(1, "\"dispatched\":false,");
    if (!found && a.order == "home") {
      const auto& u = Units()[unit];
      int target = -1;
      for (int i = 0; i < G()->total_cities; ++i) {
        if (!OwnCitySlot(Cities(), G()->total_cities, Human(), i)) continue;
        const auto& c = Cities()[i];
        if (c.x == u.x && c.y == u.y) target = i;
      }
      if (target < 0 || target == u.home_city)
        return ErrJson("illegal", "需在另一座己方城市内设定归属").insert(1, "\"dispatched\":false,");
    }
    if (!PostMessageA(main, WM_COMMAND, id, 0))
      return ErrJson("game_fault", "单位命令未投递").insert(1, "\"dispatched\":false,");
    BeginUnitPending(found ? PendingKind::FoundCity : PendingKind::Order, unit, 0, 0);
    return {};
  }

  if (name == "produce" || name == "labor") return BeginProduce(a);

  if (name == "close_city") {
    // The city window's Exit button. A locked window whose hidden flag has
    // not been cleared yet is still that window.
    if (OpenCityWindow() < 0 && LockedCityWindow() < 0) return ErrJson("illegal", "没有打开的城市窗口");
    if (SehCityWindowExit()) return ErrJson("game_fault", "关闭城市窗口时出错");
    return OkJson("");
  }

  if (name == "revolt") return BeginRevolt();

  if (name == "rates") return BeginRates(a);

  return ErrJson("illegal", "未知动作 " + name);
}

void GameObserveTurnCommand(void* window, unsigned id) {
  if (g_pending.kind == PendingKind::EndTurn && window && window == MainWindow()) g_turn.Delivered(id);
}

std::string GameTurnStatusJson(const std::string& key, const std::string& lease, int origin, int pid, int depth) {
  if (!GameInMatch() || civ2::desktopPaused || pid <= 0 || static_cast<DWORD>(pid) != GetCurrentProcessId() ||
      !g_turn.Matches(key, lease, origin) || g_turn.player != Human())
    return ErrJson("wrong_game", "无法核实原结束回合请求");
  const auto turn = G()->turn;
  const bool ready = depth == 1 && HumansTurn() && !GameWindowModal() && !GameCityWindowOpen() &&
                     !GameDialogOpen() && !GameModalScreenOpen() && !GameMovieOpen() && !GameCouncilOpen() &&
                     !GameUnregisteredLock();
  return OkJson("\"turn_key\":" + JsonString(key) + ",\"game_pid\":" + std::to_string(pid) +
                ",\"from_turn\":" + std::to_string(origin) + ",\"turn\":" + std::to_string(turn) +
                ",\"arrived\":" + (g_turn.arrived ? "true" : "false") +
                ",\"ready\":" + (ready ? "true" : "false") +
                ",\"input\":" + (g_turn.menu ? "\"menu\"" : "\"enter\"") +
                ",\"confirmations\":" + (g_turn.confirmed ? "1" : "0"));
}

std::string GameBeginEndTurnJson(const std::string& key, const std::string& lease, int expected) {
  BeginGuard begin_guard;
  std::string err;
  if (!RequireMatch(err)) return err;
  if (DialogPtr() || GameModalScreenOpen() || GameMovieOpen() || GameCouncilOpen() || GameUnregisteredLock()) {
    std::string held;
    if (GameTakeModalAbort(held)) return held.insert(1, "\"dispatched\":false,");
  }
  auto* game = G();
  // No read or retry may start another input for the same player turn.
  if (!g_turn.MayStart(game->turn, expected, key))
    return ErrJson("wrong_game", "上次结束回合尚未核实或请求已过期").insert(1, "\"dispatched\":false,");
  if (!HumansTurn()) return ErrJson("not_your_turn", "尚未轮到玩家").insert(1, "\"dispatched\":false,");
  if (!WaitAtTurnEnd(game->graphic_options))
    return ErrJson("illegal", "当前局未启用提示回合结束，未推进").insert(1, "\"dispatched\":false,");
  g_turn = {key, lease, game->turn, Human()};
  if (!PostEndTurn(g_turn.menu)) {
    // Partial keyboard delivery cannot be declared safe to retry.
    g_turn.invalid = true;
    return ErrJson("game_fault", "未核实结束回合消息");
  }
  g_pending = {};
  g_pending.kind = PendingKind::EndTurn;
  g_pending.turn = game->turn;
  g_pending.year = game->year;
  g_pending.posted = GetTickCount();
  AttachPending();
  return {};
}

std::string GameBeginSkipIntroJson() {
  BeginGuard begin_guard;
  std::string err;
  if (Blocked(err)) return err;
  if (MatchLive()) return SkipIntroJson(false);
  if (MenuHasStartGame()) return SkipIntroJson(false);
  g_pending = {};
  g_pending.kind = PendingKind::SkipIntro;
  g_pending.posted = GetTickCount();
  AttachPending();
  if (!SkipOpeningMovie()) {
    g_pending = {};
    return UnconfirmedJson("开场影片跳过请求未核实");
  }
  return {};
}

bool GamePendingActive() { return static_cast<bool>(g_flow); }

std::string GamePollPending(int depth) {
  std::shared_ptr<Flow> flow = g_flow;
  if (!flow) return {};
  std::string result = flow->Poll(depth);
  // A nested loop inside Poll may have finished this flow and started the next.
  if (!result.empty() && g_flow == flow) g_flow.reset();
  return result;
}

void GameCancelPending() {
  if (g_flow) g_flow->Cancel();
  g_flow.reset();
  g_pending = {};
  g_produce.stage = ProduceStage::Idle;
  g_rates.stage = RatesStage::Idle;
}

bool GameTaxWindowOpen() { return g_hash_ok && MatchLive() && TaxWindow() != nullptr; }

bool GameWindowModal() { return GameCityWindowModal() || GameTaxWindowOpen(); }

bool GameCityWindowOpen() { return g_hash_ok && MatchLive() && OpenCityWindow() >= 0; }

bool GameCityWindowModal() { return LockedCityWindow() >= 0; }
