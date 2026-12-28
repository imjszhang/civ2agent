#include "flow.h"
#include "internal.h"
#include "jsonutil.h"

namespace civ2 {
namespace detail {

bool HumansTurn() {
  auto* game = G();
  return !(game->some_civ >= 0 && game->some_civ <= 7 && game->some_civ != Human());
}

bool OwnUnit(int index, std::string& err) {
  if (!OwnUnitSlot(Units(), G()->total_units, Human(), index)) {
    err = ErrJson("illegal", "该单位不可用").insert(1, "\"dispatched\":false,");
    return false;
  }
  if (!HumansTurn()) {
    err = ErrJson("not_your_turn", "当前不是人类玩家的行动阶段");
    return false;
  }
  return true;
}

int ActiveOwnUnit() {
  auto* game = G();
  if (!HumansTurn() || !OwnUnitSlot(Units(), game->total_units, Human(), game->active_unit)) return -1;
  return game->active_unit;
}

int OwnCityCount() {
  int count = 0;
  const int n = G()->total_cities, human = Human();
  for (int i = 0; i < n && i < kCitySlots; ++i)
    if (OwnCitySlot(Cities(), n, human, i)) ++count;
  return count;
}

bool MenuHasStartGame() {
  void* dlg = DialogPtr();
  if (!dlg) return false;
  for (const auto& choice : ChoicesFor(dlg).choices) {
    if (choice.text == "开始新游戏") return true;
  }
  return false;
}

std::string SkipIntroJson(bool skipped) {
  return OkJson(std::string("\"skipped\":") + (skipped ? "true" : "false") +
                ",\"at_menu\":" + (MenuHasStartGame() ? "true" : "false") +
                ",\"in_game\":" + (MatchLive() ? "true" : "false"));
}

int StepToward(int ux, int uy, int tx, int ty) {
  auto* dxs = At<std::int8_t>(kVaPfdx);
  auto* dys = At<std::int8_t>(kVaPfdy);
  if (!Readable(dxs, 8) || !Readable(dys, 8)) return -1;
  auto* map = MapH();
  if (!Readable(map, sizeof(*map))) return -1;
  int width = map->size_x * 2;
  auto distance = [&](int x, int y) {
    int dx = map->flat ? (tx - x) : NormalizeDelta(tx - x, width);
    int dy = ty - y;
    return (std::max)(std::abs(dx + dy), std::abs(dx - dy)) / 2;
  };
  int best = -1;
  int best_dist = distance(ux, uy);
  for (int dir = 0; dir < 8; ++dir) {
    int d = distance(ux + dxs[dir], uy + dys[dir]);
    if (d < best_dist) {
      best = dir;
      best_dist = d;
    }
  }
  return best;
}

void SnapshotUnit() {
  g_pending.active = ActiveOwnUnit();
  g_pending.cities = OwnCityCount();
  int unit = g_pending.unit;
  if (!OwnUnitSlot(Units(), G()->total_units, Human(), unit)) return;
  auto& u = Units()[unit];
  g_pending.unit_id = u.id;
  g_pending.x = u.x;
  g_pending.y = u.y;
  g_pending.spent = u.move_points;
  g_pending.home = u.home_city;
  g_pending.orders = u.orders;
  g_pending.posted = GetTickCount();
}

void BeginUnitPending(PendingKind kind, int unit, int tx, int ty) {
  g_pending = {};
  g_pending.kind = kind;
  g_pending.turn = G()->turn;
  g_pending.unit = unit;
  g_pending.target_x = tx;
  g_pending.target_y = ty;
  SnapshotUnit();
  AttachPending();
}

bool UnitAlive() {
  int unit = g_pending.unit;
  return OwnUnitSlot(Units(), G()->total_units, Human(), unit) && Units()[unit].id == g_pending.unit_id;
}

bool UnitChanged() {
  if (!UnitAlive()) return true;
  if (OwnCityCount() != g_pending.cities) return true;
  if (ActiveOwnUnit() != g_pending.active) return true;
  auto& u = Units()[g_pending.unit];
  return u.x != g_pending.x || u.y != g_pending.y || u.move_points != g_pending.spent ||
         u.orders != g_pending.orders || u.home_city != g_pending.home;
}

void KeepPumping(DWORD now) {
  if (now - g_pending.last_wake < 30) return;
  g_pending.last_wake = now;
  HWND main = MainWindow();
  if (main) PostMessageA(main, WM_NULL, 0, 0);
}

// Mid-turn the game ends the turn from 结束全部回合 (Ctrl+N). Once every unit has
// moved that item is greyed and the game waits for Enter on the map instead.
bool PostEndTurn(UINT& menu) {
  MenuCommand cmd = FindCommand(L"Ctrl+N");
  if (!cmd.id) return false;
  if (cmd.enabled) {
    HWND main = MainWindow();
    if (!main) return false;
    menu = cmd.id;
    return PostMessageA(main, WM_COMMAND, cmd.id, 0) != FALSE;
  }
  HWND map = MapWindow();
  if (!map) return false;
  menu = 0;
  return PostKey(map, VK_RETURN);
}

bool InStack(int unit) {
  const Unit& u = Units()[unit];
  return StackLink(u.prev_stack) >= 0 || StackLink(u.next_stack) >= 0;
}

// The unit is selected and keys move it (the game is in moving mode).
bool Moving(int unit) {
  auto* selected = At<int>(kVaUnitSelected);
  return G()->active_unit == unit && Readable(selected, sizeof(int)) && *selected != 0;
}

// Selects the unit for a move or an order the way a player does, by clicking
// it. On a stack a click opens the units-list popup, so these ask for
// activate first.
std::string SelectForCommand(int unit) {
  if (Moving(unit)) return {};
  // A click would wake a fortified unit and still fail to select it.
  if (MovesLeft(unit) <= 0) return ErrJson("illegal", "这个单位这回合已经没有移动力");
  if (InStack(unit)) return ErrJson("illegal", "这个单位和别的单位在同一格，先用 activate 选中它");
  const Unit& u = Units()[unit];
  if (SehClickUnit(u.x, u.y)) return ErrJson("game_fault", "选中单位时出错");
  if (!Moving(unit)) return ErrJson("illegal", "点了这个单位也选不中它，它这回合已经不能行动");
  return {};
}
}  // namespace detail
}  // namespace civ2
