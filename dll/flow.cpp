#include "flow.h"

#include "internal.h"
#include "jsonutil.h"

#include <memory>

namespace civ2 {
namespace detail {

std::shared_ptr<Flow> g_flow;

struct RevoltFlow : Flow {
  std::string Poll(int depth) override {
    (void)depth;
    if (DialogPtr() || GameModalScreenOpen() || GameMovieOpen() || GameCouncilOpen() || GameUnregisteredLock()) {
      g_pending = {};
      std::string held;
      if (GameTakeModalAbort(held)) return held;
      return ErrJson("modal_open", "出现对话框");
    }
    auto* civ = CivAt(Human());
    int government = Readable(civ, sizeof(CivHead)) ? civ->government : -1;
    if (government != g_pending.orders) {
      g_pending = {};
      return OkJson(std::string("\"government\":") + std::to_string(government));
    }
    if (GetTickCount() - g_pending.posted > 1500) {
      g_pending = {};
      return ErrJson("game_fault", "革命没有打开确认框");
    }
    KeepPumping(GetTickCount());
    return {};
  }
};

struct ProduceFlow : Flow {
  bool HandlesDialogs() const override { return true; }
  std::string Poll(int depth) override {
    (void)depth;
    return PollProduce();
  }
  void Cancel() override { g_produce.stage = ProduceStage::Idle; }
};

struct RatesFlow : Flow {
  bool HandlesDialogs() const override { return true; }
  std::string Poll(int depth) override {
    (void)depth;
    return PollRates();
  }
  void Cancel() override { g_rates.stage = RatesStage::Idle; }
};

struct SkipIntroFlow : Flow {
  std::string Poll(int depth) override {
    (void)depth;
    DWORD now = GetTickCount();
    if (MatchLive() || MenuHasStartGame()) {
      g_pending = {};
      return SkipIntroJson(true);
    }
    if (now - g_pending.posted > 400) {
      EnumWindows(KickWindow, kKickEscape);
      g_pending.posted = now;
    }
    KeepPumping(now);
    return {};
  }
};

struct EndTurnFlow : Flow {
  std::string Poll(int depth) override {
    const DWORD now = GetTickCount();
    auto* game = G();
    if (!g_turn.Active() || g_turn.invalid || g_turn.from != g_pending.turn)
      return ErrJson("game_fault", "结束回合跟踪已失效");
    const bool clear = !DialogPtr() && !GameModalScreenOpen() && !GameMovieOpen() && !GameCouncilOpen() &&
                       !GameWindowModal() && !GameCityWindowOpen() && !GameUnregisteredLock();
    if (clear && g_turn.arrived && depth == 1 && HumansTurn()) {
      g_pending = {};
      return TurnJson();
    }
    if (clear && g_turn.delivered && !g_turn.confirmed && !g_turn.arrived) {
      const auto cmd = FindCommand(L"Ctrl+N");
      const bool idle = HumansTurn() && ActiveOwnUnit() < 0;
      const HWND map = MapWindow();
      if (map && g_turn.MayConfirm(game->turn, cmd.enabled ? 0 : cmd.id, clear, idle)) {
        GameLog("turn prompt verified turn=%d depth=%d command=%u", game->turn, depth, cmd.id);
        g_turn.confirmed = true;
        if (!PostKey(map, VK_RETURN)) {
          g_turn.invalid = true;
          return ErrJson("game_fault", "未核实结束回合确认消息");
        }
      }
    }
    KeepPumping(now);
    return {};
  }
};

struct UnitFlow : Flow {
  std::string Poll(int depth) override {
    DWORD now = GetTickCount();
    // The game only returns to its outermost message loop once it is waiting
    // for the player again, so results are read there.
    if (depth != 1 || DialogPtr()) {
      KeepPumping(now);
      return {};
    }
    auto* game = G();
    if (!UnitChanged()) {
      if (now - g_pending.posted < kNoEffectMs) {
        KeepPumping(now);
        return {};
      }
      int unit = g_pending.unit;
      g_pending = {};
      RefreshShadow();
      return OkJson(UnitBrief(unit) + ",\"changed\":false");
    }
    int unit = g_pending.unit;
    if (g_pending.kind == PendingKind::FoundCity) {
      int before = g_pending.cities;
      g_pending = {};
      RefreshShadow();
      return OkJson(std::string("\"cities_before\":") + std::to_string(before) +
                    ",\"cities_after\":" + std::to_string(OwnCityCount()) + ",\"changed\":true");
    }
    if (g_pending.kind == PendingKind::Goto && UnitAlive() && HumansTurn() && Moving(unit) &&
        game->turn == g_pending.turn && WaitAtTurnEnd(game->graphic_options)) {
      auto& u = Units()[unit];
      bool moved = u.x != g_pending.x || u.y != g_pending.y;
      int can = 0;
      if (moved && !(u.x == g_pending.target_x && u.y == g_pending.target_y) && !SehCan(unit, &can) && can) {
        int dir = StepToward(u.x, u.y, g_pending.target_x, g_pending.target_y);
        HWND map = MapWindow();
        if (dir >= 0 && map) {
          SnapshotUnit();
          PostKey(map, DirectionKey(dir));
          KeepPumping(now);
          return {};
        }
      }
    }
    const bool still_owned = UnitAlive();
    g_pending = {};
    RefreshShadow();
    if (!still_owned) {
      return OkJson(std::string("\"index\":") + std::to_string(unit) + ",\"lost\":true,\"changed\":true");
    }
    return OkJson(UnitBrief(unit) + ",\"changed\":true");
  }
};

BeginGuard::~BeginGuard() {
  if (g_pending.kind == PendingKind::None) g_flow.reset();
}

void AttachPending() {
  g_flow.reset();
  switch (g_pending.kind) {
    case PendingKind::Revolt: g_flow = std::make_shared<RevoltFlow>(); break;
    case PendingKind::Produce: g_flow = std::make_shared<ProduceFlow>(); break;
    case PendingKind::Rates: g_flow = std::make_shared<RatesFlow>(); break;
    case PendingKind::SkipIntro: g_flow = std::make_shared<SkipIntroFlow>(); break;
    case PendingKind::EndTurn: g_flow = std::make_shared<EndTurnFlow>(); break;
    case PendingKind::Move:
    case PendingKind::Goto:
    case PendingKind::Order:
    case PendingKind::FoundCity: g_flow = std::make_shared<UnitFlow>(); break;
    case PendingKind::None: break;
  }
}

}  // namespace detail
}  // namespace civ2
