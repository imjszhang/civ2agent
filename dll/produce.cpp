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

std::string FinishProduce(const std::string& response) {
  g_pending = {};
  g_produce.stage = ProduceStage::Idle;
  RefreshShadow();
  return response;
}

// A popup the player would have to answer came up mid-way (a shield-loss
// confirmation, advice). Report it as it stands; nothing is answered for the
// agent and the city window is left as it is.
std::string HandOffProduce() {
  g_pending = {};
  g_produce.stage = ProduceStage::Idle;
  return std::string("{\"ok\":false,\"error\":\"modal_open\",\"reason\":\"游戏弹出了对话框，先 respond\",\"city_window\":") +
         CityWindowJson() + ",\"dialog\":" + DialogJson() + "}";
}

void CloseCityWindowIfOpened() {
  if (!g_produce.was_open && !CityWindowLocked() && OpenCityWindow() >= 0) SehCityWindowExit();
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

struct CityPick {
  HWND only = nullptr;
  int count = 0;
};
static BOOL CALLBACK PickLaborWindow(HWND window, LPARAM param) {
  char cls[64]{};
  RECT r{};
  if (GetWindowThreadProcessId(window, nullptr) != GetCurrentThreadId() || !IsWindowVisible(window) ||
      !IsWindowEnabled(window) || !GetClassNameA(window, cls, sizeof cls) || strcmp(cls, "MSWindowClass") ||
      !GetWindowRect(window, &r) || r.right - r.left != 976 || r.bottom - r.top != 680) return TRUE;
  auto& pick = *reinterpret_cast<CityPick*>(param);
  ++pick.count;
  pick.only = window;
  return TRUE;
}

static bool PostLabor(const LaborTarget& target) {
  const auto& city = Cities()[g_produce.city];
  if (city.id != target.city_id || !!(city.workers & target.bit) != target.release ||
      !BackgroundDesktop() || CityWindowLocked() || GameModalScreenOpen() || GameTaxWindowOpen()) return false;
  CityPick pick;
  HWND main = MainWindow();
  if (!main) return false;
  EnumChildWindows(main, PickLaborWindow, reinterpret_cast<LPARAM>(&pick));
  RECT r{};
  if (pick.count != 1 || !GetWindowRect(pick.only, &r)) return false;
  POINT pt{r.left + target.x, r.top + target.y};
  if (!ScreenToClient(pick.only, &pt) || !GetClientRect(pick.only, &r) || !PtInRect(&r, pt) ||
      ChildWindowFromPointEx(pick.only, pt, CWP_SKIPINVISIBLE) != pick.only) return false;
  // Both messages are delivered only to this same-thread child. No cursor
  // movement, foreground activation, desktop input or keyboard fallback.
  const auto point = MAKELPARAM(pt.x, pt.y);
  if (!PostMessageA(pick.only, WM_LBUTTONDOWN, MK_LBUTTON, point)) return false;
  g_produce.input_sent = true;
  return PostMessageA(pick.only, WM_LBUTTONUP, 0, point) != FALSE;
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
  g_produce.labor = labor;
  g_produce.item = a.item;
  g_produce.item_id = a.item_id;
  g_produce.was_open = open == a.city;
  g_produce.at = GetTickCount();
  if (open != a.city) {
    g_produce.stage = ProduceStage::Showing;
    int run = g_produce.run;
    if (SehCityWindowShow(a.city)) return FinishProduce(ErrJson("game_fault", "打开城市窗口时出错"));
    // A popup during Show (tutorial help) may have taken the command over.
    if (g_pending.kind != PendingKind::Produce || g_produce.run != run) return {};
    if (OpenCityWindow() != a.city) return FinishProduce(ErrJson("game_fault", "城市窗口没有打开"));
  }
  g_produce.stage = ProduceStage::Opened;
  g_produce.at = GetTickCount();
  return {};
}

std::string PollProduce() {
  // A message loop may have run between steps. Never inspect the contents
  // of a slot once the player has lost the city.
  if (!MatchLive() || !OwnCitySlot(Cities(), G()->total_cities, Human(), g_produce.city))
    return FinishProduce(UnconfirmedJson("城市状态已变化，请重新核对"));
  DWORD now = GetTickCount();
  void* dlg = DialogPtr();
  switch (g_produce.stage) {
    case ProduceStage::Showing:
      if (dlg) return HandOffProduce();
      break;
    case ProduceStage::Opened: {
      if (dlg) return HandOffProduce();
      if (now - g_produce.at < kProduceStepMs) break;
      if (OpenCityWindow() != g_produce.city) return FinishProduce(ErrJson("game_fault", "城市窗口已经关了"));
      if (g_produce.labor.bit) {
        if (!PostLabor(g_produce.labor)) {
          if (g_produce.input_sent) return FinishProduce(UnconfirmedJson("工作格点击未完整投递"));
          g_produce.stage = ProduceStage::ClosingLabor;
          CloseCityWindowIfOpened();
          return FinishProduce(ErrJson("game_fault", "无法核对资源图或工作格已变化"));
        }
        g_produce.stage = ProduceStage::Assigned;
        g_produce.at = now;
        break;
      }
      // Change runs the list's own loop; PollProduce answers it from there
      // (Picking, Picked) and the call returns once the list has closed.
      g_produce.stage = ProduceStage::Picking;
      int run = g_produce.run;
      int fault = SehCityChange();
      if (g_pending.kind != PendingKind::Produce || g_produce.run != run) return {};  // handed off or cancelled
      if (fault) return FinishProduce(ErrJson("game_fault", "「更改」处理函数异常"));
      if (g_produce.stage == ProduceStage::Picking) {
        CloseCityWindowIfOpened();
        return FinishProduce(ErrJson("game_fault", "游戏没有打开生产列表"));
      }
      g_produce.stage = ProduceStage::Changed;
      g_produce.at = now;
      break;
    }
    case ProduceStage::Assigned: {
      if (dlg || GameModalScreenOpen()) return HandOffProduce();
      if (now - g_produce.at < kProduceStepMs) break;
      if (OpenCityWindow() != g_produce.city || Cities()[g_produce.city].id != g_produce.labor.city_id ||
          CityWindowLocked()) return FinishProduce(UnconfirmedJson("工作格窗口已变化"));
      // The Exit handler pumps messages while hiding the window. Keep a
      // nested poll from handling the just-closed window a second time.
      g_produce.stage = ProduceStage::ClosingLabor;
      const int run = g_produce.run;
      CloseCityWindowIfOpened();
      if (g_pending.kind != PendingKind::Produce || g_produce.run != run) return {};
      if (OpenCityWindow() >= 0) return FinishProduce(UnconfirmedJson("工作格调整后窗口仍在"));
      return FinishProduce(OkJson("\"city\":" + std::to_string(g_produce.city)));
    }
    case ProduceStage::ClosingLabor:
      if (dlg || GameModalScreenOpen()) return HandOffProduce();
      return {};
    case ProduceStage::Picking: {
      if (GameModalScreenOpen()) return HandOffProduce();
      if (!dlg) break;
      if (!IsProductionList(dlg, g_produce.city)) return HandOffProduce();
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
      std::string answered = AnswerNative(dlg, choices[pick], "\"index\":" + std::to_string(pick));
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
      CloseCityWindowIfOpened();
      return FinishProduce(response);
    }
    default:
      return FinishProduce(ErrJson("game_fault", "生产命令状态异常"));
  }
  KeepPumping(now);
  return {};
}
}  // namespace detail
}  // namespace civ2
