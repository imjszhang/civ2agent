#include "flow.h"
#include "background.h"
#include "internal.h"
#include "jsonutil.h"

namespace civ2 {
namespace detail {

// The city window as the player sees it: which city is open (-1 for none),
// and whether the game holds the turn until it is closed.
int CityWindowIndex() {
  auto* win = At<char>(kVaCityWindow);
  if (!Readable(win + kCityWinCityIndex, sizeof(int))) return -1;
  int city = *reinterpret_cast<int*>(win + kCityWinCityIndex);
  return city >= 0 && city < kCitySlots ? city : -1;
}

int OpenCityWindow() {
  auto* win = At<char>(kVaCityWindow);
  if (!Readable(win + kCityWinHidden, sizeof(int))) return -1;
  if (*reinterpret_cast<int*>(win + kCityWinHidden)) return -1;
  return CityWindowIndex();
}

bool CityWindowLocked() {
  auto* lock = At<int>(kVaLockCityWindow);
  return Readable(lock, sizeof(int)) && *lock != 0;
}

// Founding a city sets the lock, then shows the window. For a moment the
// hidden flag is still set while the lock is the city window's own wait.
// The city index is already the new city. That is not some other page.
int LockedCityWindow() {
  if (!CityWindowLocked()) return -1;
  int shown = OpenCityWindow();
  return shown >= 0 ? shown : CityWindowIndex();
}

std::string CityWindowJson() {
  int city = OpenCityWindow();
  if (city < 0 || !OwnCitySlot(Cities(), G()->total_cities, Human(), city)) {
    // The lock can precede the visible window. Keep the blocker for
    // recovery/close, without treating its hidden slot as a visible city.
    if (city >= 0 || CityWindowLocked())
      return std::string("{\"city\":null,\"name\":null,\"modal\":") + (CityWindowLocked() ? "true}" : "false}");
    return "null";
  }
  return std::string("{\"city\":") + std::to_string(city) + ",\"name\":" + JsonString(CityName(Cities()[city])) +
         ",\"modal\":" + (CityWindowLocked() ? "true" : "false") + "}";
}

// @PRODUCTION record id to TCity::building.
int BuildingOfRecord(int id) { return id < kProductionImprovementBase ? id : -(id - kProductionImprovementBase); }

std::string ProductionOptionsJson(const std::vector<MenuChoice>& choices) {
  std::string out = "[";
  bool first = true;
  for (const MenuChoice& c : choices) {
    if (c.answer == Answer::Button) continue;
    int building = BuildingOfRecord(c.list_id);
    if (!first) out += ',';
    first = false;
    out += "{\"id\":" + std::to_string(c.list_id) + ",\"building\":" + std::to_string(building) +
           ",\"name\":" + JsonString(ProductionName(building)) + ",\"text\":" + JsonString(c.text) +
           (c.disabled ? ",\"disabled\":true" : "") + "}";
  }
  return out + "]";
}

// The Change list of this city, and not an advice or other popup.
bool IsProductionList(void* dlg, int city) {
  auto* base = static_cast<char*>(dlg);
  auto flags = *reinterpret_cast<std::uint32_t*>(base + kDlgFlags);
  if (!(flags & kDlgListbox) || (flags & (kDlgSystemListbox | kDlgTwoLists))) return false;
  const char* rec = *reinterpret_cast<const char**>(base + kDlgListHead);
  int rows = 0;
  for (; rec && rows < 512 && Readable(rec, kListNext + sizeof(char*)); ++rows) {
    int id = *reinterpret_cast<const int*>(rec + kListId);
    if (id < 0 || id > kProductionImprovementBase + 66) return false;
    rec = *reinterpret_cast<const char* const*>(rec + kListNext);
  }
  if (rows == 0) return false;
  std::string title = ReadGameText(*reinterpret_cast<const char**>(base + kDlgTitle), 120);
  return title.find(CityName(Cities()[city])) != std::string::npos;
}

static bool SameVisit() {
  const int city = g_produce.city;
  return MatchLive() && HumansTurn() && OwnCitySlot(Cities(), G()->total_cities, Human(), city) &&
         g_produce.visit.Matches(G()->turn, Cities()[city]);
}

static bool SameRun(int run) {
  return g_pending.kind == PendingKind::Produce && g_produce.run == run;
}

static std::string ProduceResult(std::string result, const char* stage, bool closed = false) {
  const auto& p = g_produce;
  if (p.labor.bit) {
    const char* input = p.input == LaborInput::None ? "none" : p.input == LaborInput::Entered ? "entered" : "returned";
    result.insert(1, R"("labor_attempt":{"v":2,"city":)" + std::to_string(p.city) +
                         R"(,"game_pid":)" + std::to_string(GetCurrentProcessId()) +
                         R"(,"turn":)" + std::to_string(MatchLive() ? G()->turn : -1) +
                         R"(,"x":)" + std::to_string(p.tile_x) + R"(,"y":)" + std::to_string(p.tile_y) +
                         R"(,"assignment":)" + JsonString(p.labor.release ? "entertain" : "work") +
                         R"(,"input":)" + JsonString(input) + R"(,"stage":)" + JsonString(stage) +
                         R"(,"closed":)" + (closed ? "true}," : "false},"));
  }
  g_pending = {};
  g_produce.stage = ProduceStage::Idle;
  return result;
}

static std::string FinishProduce(const std::string& response, const char* stage = "city", bool closed = false) {
  auto result = ProduceResult(response, stage, closed);
  RefreshShadow();
  return result;
}

// A popup the player would have to answer came up mid-way (a shield-loss
// confirmation, advice). Report it as it stands; nothing is answered for the
// agent and the city window is left as it is.
static std::string HandOffProduce() {
  return ProduceResult(std::string(R"({"ok":false,"error":"modal_open","reason":"游戏弹出了对话框，先 respond","city_window":)") +
                       CityWindowJson() + ",\"dialog\":" + DialogJson() + "}", "modal");
}

// Only close the same city we opened. Exit pumps the game's message loop:
// a nested poll can hand off a popup or even start a different request.
static std::string CloseAndFinish(const std::string& response, const char* stage = "done") {
  if (!SameVisit() || OpenCityWindow() != g_produce.city)
    return FinishProduce(UnconfirmedJson("城市窗口已变化，未关闭"));
  if (DialogPtr() || GameModalScreenOpen() || GameMovieOpen() || GameCouncilOpen()) return HandOffProduce();
  if (g_produce.was_open) return FinishProduce(response, stage);
  if (CityWindowLocked() || GameTaxWindowOpen())
    return FinishProduce(UnconfirmedJson("城市窗口被锁定，未关闭"), "lock");
  if (!BackgroundDesktop()) return FinishProduce(UnconfirmedJson("游戏已不在后台，未关闭"), "desktop");
  g_produce.stage = ProduceStage::Closing;
  const int run = g_produce.run;
  const int fault = SehCityWindowExit();
  if (!SameRun(run)) return {};
  if (!SameVisit()) return FinishProduce(UnconfirmedJson("关窗时城市状态已变化"));
  if (DialogPtr() || GameModalScreenOpen() || GameMovieOpen() || GameCouncilOpen()) return HandOffProduce();
  const auto* hidden = At<int>(kVaCityWindow + kCityWinHidden);
  if (fault || !Readable(hidden, sizeof(int)) || !*hidden || CityWindowLocked() || GameTaxWindowOpen() ||
      !BackgroundDesktop())
    return FinishProduce(UnconfirmedJson("未确认城市窗口已关闭"), "close");
  if (g_produce.labor.bit && g_produce.input == LaborInput::None &&
      !g_produce.visit.SameWorkers(Cities()[g_produce.city]))
    return FinishProduce(ErrJson("game_fault", "城市窗口刷新时工作分配已变化"), "workers", true);
  return FinishProduce(response, stage, true);
}

// Use the same attested, player-visible report as observe. Never open a
// city to probe availability. Its normal refresh can change assignments.
static LaborTarget PrepareLabor(const ActArgs& a) {
#if CIV2_REPORT_WORKED && CIV2_REPORT_CITIZENS
  if (a.assignment != "entertain" && a.assignment != "work") return {};
  const auto& city = Cities()[a.city];
  const bool release = a.assignment == "entertain";
  const auto access = reports::CurrentAccess();
  if (!access.worked || !access.citizens || !BackgroundDesktop()) return {};
  const auto rows = reports::ManagementReport(access, Human(), Cities(), G()->total_cities);
  if (!rows) return {};
  const auto& map = *MapH();
  if (map.size_x <= 0) return {};
  for (const auto& row : *rows) {
    if (row.x != city.x || row.y != city.y || !Assignable(row, a.x, a.y, release)) continue;
    for (int j = 0; j < 21; ++j) {
      const int dx = At<const signed char>(0x628370)[j];
      const int dy = At<const signed char>(0x6283a0)[j];
      const int x = map.flat ? city.x + dx : (city.x + dx + map.size_x) % map.size_x;
      if (x == a.x && city.y + dy == a.y)
        return ResourceDiamond(dx, dy, j, city.id, release);
    }
  }
#else
  (void)a;
#endif
  return {};
}

// The original city resource action, including the game's own occupied
// tile and specialist rules. Never call SetWorker/SetSpecialist or click a
// different target after an uncertain return.
static std::string AssignLabor(const LaborTarget& target) {
  const auto& city = Cities()[g_produce.city];
  if (!g_produce.visit.SameWorkers(city) || !!(city.workers & target.bit) != target.release)
    return CloseAndFinish(ErrJson("game_fault", "打开城市后工作分配与预期不符"), "workers");
  if (CityWindowLocked() || GameTaxWindowOpen())
    return FinishProduce(UnconfirmedJson("城市窗口被锁定，未调工"), "lock");
  if (!BackgroundDesktop()) return FinishProduce(UnconfirmedJson("游戏已不在后台"), "desktop");
  auto* window = At<char>(kVaCityWindow);
  const HWND owned = CityWindow();
  if (!owned || !Readable(window, kCityWinResourceMap + sizeof(RECT))) {
    if (GetTickCount() - g_produce.at < 1200) {
      KeepPumping(GetTickCount());
      return {};
    }
    return CloseAndFinish(ErrJson("game_fault", "无法核实本城窗口身份"), "owner");
  }
  const int size = *reinterpret_cast<int*>(window + kCityWinSize);
  const int zoom = *reinterpret_cast<int*>(window + kCityWinZoom);
  const auto area = *reinterpret_cast<RECT*>(window + kCityWinResources);
  const auto map = *reinterpret_cast<RECT*>(window + kCityWinResourceMap);
  ResourceLayout layout{int(area.left), int(area.top), int(area.right), int(area.bottom)};
  int x = 0, y = 0;
  if (size < 1 || size > 3 || zoom < -7 || zoom > 8 ||
      SehCityScale(zoom, &layout.width, &layout.height, &layout.inset_x, &layout.inset_y) ||
      !layout.Center(target, x, y) || !PtInRect(&map, POINT{x,y}))
    return CloseAndFinish(ErrJson("game_fault", "未核实资源图与工作格"), "point");
  if (DialogPtr() || GameModalScreenOpen() || GameMovieOpen() || GameCouncilOpen()) return HandOffProduce();
  if (!SameVisit() || !g_produce.visit.SameWorkers(Cities()[g_produce.city]) ||
      OpenCityWindow() != g_produce.city || CityWindow() != owned || CityWindowLocked() ||
      GameTaxWindowOpen() || !BackgroundDesktop())
    return FinishProduce(UnconfirmedJson("调工目标城市已发生变化"), "city");
#if defined(CIV2_TEST_LABOR_REFUSE_ONCE) || defined(CIV2_TEST_LABOR_LOST_RETURN_ONCE)
  static bool injected = false;
  const bool inject = !injected;
  injected = true;
#ifdef CIV2_TEST_LABOR_REFUSE_ONCE
  if (inject) return CloseAndFinish(ErrJson("game_fault", "测试调工未派发"), "ready");
#endif
#endif
  // Set the phase before a re-entrant handler. A nested popup takes over
  // the original request and must never dispatch the worker change again.
  const int run = g_produce.run;
  g_produce.stage = ProduceStage::Assigning;
  g_produce.input = LaborInput::Entered;
  int fault = SehCityResources(x, y);
#ifdef CIV2_TEST_LABOR_LOST_RETURN_ONCE
  if (inject) fault = 1;  // disposable fixture, simulate a lost return
#endif
  if (!SameRun(run)) return {};
  if (fault) return CloseAndFinish(UnconfirmedJson("调工处理未确认返回"), "call");
  g_produce.input = LaborInput::Returned;
  g_produce.stage = ProduceStage::Assigned;
  g_produce.at = GetTickCount();
  KeepPumping(g_produce.at);
  return {};
}

// Opens the city window the way a click on the city does. Empty while the
// command goes on; PollProduce finishes it.
std::string BeginProduce(const ActArgs& a) {
  if (!HumansTurn()) return ErrJson("not_your_turn", "当前不是人类玩家的行动阶段");
  auto* game = G();
  if (!OwnCitySlot(Cities(), game->total_cities, Human(), a.city))
    return ErrJson("illegal", "该城市不可用").insert(1, "\"dispatched\":false,");
  int open = OpenCityWindow();
  LaborTarget labor;
  if (a.name == "labor") {
    if (open >= 0 || CityWindowLocked() || GameTaxWindowOpen() || !(labor = PrepareLabor(a)).bit)
      return ErrJson("illegal", "请先核实城市与可调整的工作格、娱乐人员及窗口").insert(1, "\"dispatched\":false,");
  }
  int locked = LockedCityWindow();
  if (CityWindowLocked() && locked < 0 && !GameModalScreenOpen() && !GameMovieOpen() && !GameCouncilOpen()) {
    return std::string("{\"ok\":false,\"error\":\"modal_open\",\"reason\":") +
           JsonString("有一扇还没登记的窗口挡着") + ",\"city_window\":null,\"dialog\":" + DialogJson() + "}";
  }
  if (CityWindowLocked() && open < 0)
    return std::string("{\"ok\":false,\"error\":\"modal_open\",\"reason\":") +
           JsonString("城市窗口打开着，游戏等它关上；用 produce 或 close-city") + ",\"city_window\":" + CityWindowJson() +
           ",\"dialog\":" + DialogJson() + "}";
  if (CityWindowLocked() && open != a.city) return ErrJson("illegal", "另一座城市的窗口正等着关闭，先 close-city");
  g_pending = {};
  g_pending.kind = PendingKind::Produce;
  g_pending.posted = GetTickCount();
  AttachPending();
  g_produce = {};
  g_produce.run = ++g_produce_runs;
  g_produce.city = a.city;
  g_produce.visit = CityVisit::Capture(game->turn, Cities()[a.city]);
  g_produce.labor = labor;
  g_produce.tile_x = a.x;
  g_produce.tile_y = a.y;
  g_produce.item = a.item;
  g_produce.item_id = a.item_id;
  g_produce.was_open = open == a.city;
  g_produce.at = GetTickCount();
  if (open != a.city) {
    g_produce.stage = ProduceStage::Showing;
    int run = g_produce.run;
    const int fault = SehCityWindowShow(a.city);
    // A popup during Show (tutorial help) may have taken the command over.
    if (!SameRun(run)) return {};
    if (!SameVisit() || OpenCityWindow() != a.city)
      return FinishProduce(ErrJson("game_fault", "未核实目标城市窗口"), "show");
    if (fault) return CloseAndFinish(ErrJson("game_fault", "打开城市窗口时出错"), "show");
  }
  g_produce.stage = ProduceStage::Opened;
  g_produce.at = GetTickCount();
  return {};
}

std::string PollProduce() {
  // A message loop may have run between steps. Never inspect the contents
  // of a slot once the player has lost the city.
  if (!SameVisit())
    return FinishProduce(UnconfirmedJson("城市状态已变化，请重新核对"));
  DWORD now = GetTickCount();
  void* dlg = DialogPtr();
  switch (g_produce.stage) {
    case ProduceStage::Showing:
      if (dlg) return HandOffProduce();
      break;
    case ProduceStage::Opened: {
      if (dlg) return HandOffProduce();
      if (OpenCityWindow() != g_produce.city) return FinishProduce(ErrJson("game_fault", "城市窗口已经关了"));
      if (GameModalScreenOpen() || GameMovieOpen() || GameCouncilOpen()) return HandOffProduce();
      if (g_produce.labor.bit) return AssignLabor(g_produce.labor);
      // Change runs the list's own loop; PollProduce answers it from there
      // (Picking, Picked) and the call returns once the list has closed.
      g_produce.stage = ProduceStage::Picking;
      int run = g_produce.run;
      int fault = SehCityChange();
      if (!SameRun(run)) return {};  // handed off or cancelled
      if (fault) return CloseAndFinish(ErrJson("game_fault", "「更改」处理函数异常"));
      if (g_produce.stage == ProduceStage::Picking)
        return CloseAndFinish(ErrJson("game_fault", "游戏没有打开生产列表"));
      g_produce.stage = ProduceStage::Changed;
      g_produce.at = now;
      break;
    }
    case ProduceStage::Assigning:
      if (dlg || GameModalScreenOpen()) return HandOffProduce();
      return {};
    case ProduceStage::Assigned: {
      if (dlg || GameModalScreenOpen()) return HandOffProduce();
      return CloseAndFinish(OkJson("\"city\":" + std::to_string(g_produce.city)));
    }
    case ProduceStage::Closing:
      if (dlg || GameModalScreenOpen()) return HandOffProduce();
      return {};
    case ProduceStage::Picking: {
      if (GameModalScreenOpen()) return HandOffProduce();
      if (!dlg) break;
      if (OpenCityWindow() != g_produce.city || !IsProductionList(dlg, g_produce.city)) return HandOffProduce();
      DialogChoices listed = ChoicesFor(dlg);
      std::vector<MenuChoice>& choices = listed.choices;
      int target = -1, cancel = -1, ok = -1, help = -1;
      for (size_t i = 0; i < choices.size(); ++i) {
        const MenuChoice& c = choices[i];
        if (c.answer == Answer::Button) {
          if (c.std_type == kStdButtonCancel || (cancel < 0 && c.text == "取消")) cancel = static_cast<int>(i);
          if (c.std_type == kStdButtonOk || (ok < 0 && c.text == "确定")) ok = static_cast<int>(i);
          if (c.text == "说明") help = static_cast<int>(i);
          continue;
        }
        bool hit = g_produce.item_id >= 0 ? c.list_id == g_produce.item_id
                                          : !g_produce.item.empty() &&
                                                (c.text == g_produce.item ||
                                                 ProductionName(BuildingOfRecord(c.list_id)) == g_produce.item);
        if (hit && !c.disabled) target = static_cast<int>(i);
      }
      std::string options = ProductionOptionsJson(choices);
      const City& city = Cities()[g_produce.city];
      bool looking = g_produce.item.empty() && g_produce.item_id < 0;
      int pick = -1;
      // The list's 说明 button opens the encyclopedia for the highlighted row.
      if (g_produce.item == "说明" && help >= 0) {
        pick = help;
        g_produce.answer = "";
      } else if (target >= 0 && BuildingOfRecord(choices[target].list_id) != city.building) {
        pick = target;
      } else {
        // Leave the production as it is. This list has no Cancel in some
        // versions; then a player presses OK on the row the game highlighted,
        // which is what the city builds now.
        pick = cancel;
        int highlighted = listed.default_index;
        if (pick < 0 && ok >= 0 && highlighted >= 0 &&
            BuildingOfRecord(choices[highlighted].list_id) == city.building)
          pick = ok;
        std::string head = std::string("\"city\":") + std::to_string(g_produce.city) +
                           ",\"building\":" + std::to_string(city.building) +
                           ",\"building_name\":" + JsonString(ProductionName(city.building));
        if (looking || target >= 0)
          g_produce.answer = OkJson(head + ",\"changed\":false,\"options\":" + options);
        else
          g_produce.answer = std::string("{\"ok\":false,\"error\":\"illegal\",\"reason\":\"生产列表里没有这一项\",") +
                             head + ",\"options\":" + options + "}";
      }
      if (pick < 0) return HandOffProduce();  // no way out of the list a player would use
      const int run = g_produce.run;
      std::string answered = AnswerNative(dlg, choices[pick], "\"index\":" + std::to_string(pick));
      if (!SameRun(run)) return {};
      if (answered.find("\"error\":\"no_dialog\"") != std::string::npos) break;  // not drawn yet
      if (answered.find("\"ok\":true") == std::string::npos) return HandOffProduce();
      g_produce.list = dlg;
      g_produce.stage = ProduceStage::Picked;
      break;
    }
    case ProduceStage::Picked:
      // 说明 opens the encyclopedia on top of the list and returns.
      if (GameModalScreenOpen()) return HandOffProduce();
      // The list is closing; a different popup now is the game's confirmation.
      if (dlg && dlg != g_produce.list) return HandOffProduce();
      break;
    case ProduceStage::Changed: {
      if (dlg) return HandOffProduce();
      if (now - g_produce.at < kProduceStepMs) break;
      std::string response = g_produce.answer;
      if (response.empty()) {
        const City& city = Cities()[g_produce.city];
        response = OkJson(std::string("\"city\":") + std::to_string(g_produce.city) +
                          ",\"building\":" + std::to_string(city.building) +
                          ",\"building_name\":" + JsonString(ProductionName(city.building)) +
                          ",\"shields\":null,\"changed\":true");
      }
      return CloseAndFinish(response);
    }
    default:
      return FinishProduce(ErrJson("game_fault", "生产命令状态异常"));
  }
  KeepPumping(now);
  return {};
}
}  // namespace detail
}  // namespace civ2
