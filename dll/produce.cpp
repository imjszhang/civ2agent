#include "flow.h"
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

// Opens the city window the way a click on the city does. Empty while the
// command goes on; PollProduce finishes it.
std::string BeginProduce(const ActArgs& a) {
  if (!HumansTurn()) return ErrJson("not_your_turn", "当前不是人类玩家的行动阶段");
  auto* game = G();
  if (!OwnCitySlot(Cities(), game->total_cities, Human(), a.city))
    return ErrJson("illegal", "该城市不可用").insert(1, "\"dispatched\":false,");
  int open = OpenCityWindow();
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
