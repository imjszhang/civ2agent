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
    DWORD now = GetTickCount();
    auto* game = G();
    if (!DialogPtr() && !GameModalScreenOpen() && !GameMovieOpen() && !GameCouncilOpen() && !GameUnregisteredLock()) {
      bool advanced = game->turn != g_pending.turn || game->year != g_pending.year;
      if (advanced && depth == 1) {
        g_pending = {};
        g_turn_inflight = false;
        return TurnJson();
      }
      // After 结束全部回合 the game can stop on its end-of-turn prompt, a nested
      // loop that waits for Enter on the map.
      if (!advanced && now - g_pending.posted > kRepostEndTurnMs) {
        if (depth == 1) {
          PostEndTurn();
        } else if (HWND map = MapWindow()) {
          PostKey(map, VK_RETURN);
        }
        g_pending.posted = now;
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
                    ",\"cities_after\":" + std::to_string(game->total_cities) + ",\"changed\":true");
    }
    if (g_pending.kind == PendingKind::Goto && UnitAlive() && game->active_unit == unit) {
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
    g_pending = {};
    RefreshShadow();
    if (unit < 0 || unit >= kUnitSlots || Units()[unit].id == 0) {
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
