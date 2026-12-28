#include "background.h"
#include "flow.h"
#include "internal.h"
#include "jsonutil.h"

#include <algorithm>

namespace civ2 {
namespace detail {

char* TaxWindow() {
  auto* open = At<int>(kVaTaxWindowOpen);
  auto** ptr = At<char*>(kVaTaxWindowPtr);
  if (!Readable(open, sizeof(int)) || !*open || !Readable(ptr, sizeof(char*))) return nullptr;
  char* w = *ptr;
  return Readable(w, kTaxWinScienceBar + sizeof(HWND)) ? w : nullptr;
}

int TaxField(char* w, int offset) { return *reinterpret_cast<int*>(w + offset); }

std::string TaxWindowJson() {
  char* w = TaxWindow();
  if (!w || TaxField(w, kTaxWinCiv) != Human()) return "null";
  return "{\"max_rate\":" + std::to_string(TaxField(w, kTaxWinMaxRate)) + ",\"tax_rate\":" +
         std::to_string(TaxField(w, kTaxWinTax)) + ",\"science_rate\":" + std::to_string(TaxField(w, kTaxWinScience)) +
         ",\"lux_rate\":" + std::to_string(TaxField(w, kTaxWinLux)) + "}";
}

// Bind all three controls to a single live player panel. A reused handle
// or a control from another dialog cannot complete a partially entered split.
static bool TaxControls(char* w, bool bind) {
  if (!w || w != TaxWindow() || !MatchLive() || !BackgroundDesktop() ||
      G()->turn != g_rates.turn || Human() != g_rates.human ||
      TaxField(w, kTaxWinCiv) != g_rates.human || TaxField(w, kTaxWinMaxRate) != g_rates.max_rate ||
      (!bind && w != g_rates.panel)) return false;
  const int offsets[] = {kTaxWinTaxBar, kTaxWinScienceBar, kTaxWinLuxBar};
  HWND bars[3] = {}, parent = nullptr;
  for (int i = 0; i < 3; ++i) {
    HWND bar = bars[i] = *reinterpret_cast<HWND*>(w + offsets[i]);
    if (!bar || !IsWindowVisible(bar) || GetWindowThreadProcessId(bar, nullptr) != GetCurrentThreadId() ||
        (i && bar == bars[0]) || (i == 2 && bar == bars[1])) return false;
    wchar_t cls[48]{};
    if (!GetClassNameW(bar, cls, 48) || wcscmp(cls, L"MSScrollBarClass")) return false;
    if (!parent) parent = GetParent(bar);
    if (!parent || GetParent(bar) != parent || !IsChild(parent, bar) ||
        (!bind && g_rates.bars[i] != bar)) return false;
  }
  if (!IsWindowEnabled(parent) || GetWindowThreadProcessId(parent, nullptr) != GetCurrentThreadId() ||
      (!bind && parent != g_rates.parent)) return false;
  if (bind) {
    g_rates.panel = w;
    g_rates.parent = parent;
    for (int i = 0; i < 3; ++i) g_rates.bars[i] = bars[i];
  }
  return true;
}

std::string FinishRates(const std::string& response) {
  g_pending = {};
  g_rates.stage = RatesStage::Idle;
  RefreshShadow();
  return response;
}

std::string HandOffRates() {
  // A mandatory split can already equal the requested split. Only a handoff
  // after the game's OK handler started can attest that acceptance.
  const bool accepted = g_rates.stage == RatesStage::Closing && g_rates.refused.empty() && !TaxWindow();
  g_pending = {};
  g_rates.stage = RatesStage::Idle;
  return std::string("{\"ok\":false,\"error\":\"modal_open\",\"reason\":\"游戏弹出了对话框，先 respond\",\"tax_window\":") +
         TaxWindowJson() + (accepted ? ",\"tax_accepted\":true" : "") + ",\"dialog\":" + DialogJson() + "}";
}

// The window has no Cancel: OK, Enter and Esc all keep what it shows.
static std::string PressTaxOk(char* w) {
  if (!TaxControls(w, false)) return FinishRates(UnconfirmedJson("税率界面发生变化，未确认"));
  const int run = g_rates.run;
  g_rates.stage = RatesStage::Closing;
  g_rates.at = GetTickCount();
  const int fault = SehTaxOk();
  if (g_pending.kind != PendingKind::Rates || g_rates.run != run) return {};
  if (fault) return FinishRates(UnconfirmedJson("税率确认未返回"));
  KeepPumping(GetTickCount());
  return {};
}

// Empty while the command goes on; PollRates finishes it.
std::string BeginRates(const ActArgs& a) {
  if (!HumansTurn()) return ErrJson("not_your_turn", "当前不是人类玩家的行动阶段");
  if (a.tax < 0 || a.science < 0 || a.tax > 10 || a.science > 10 || a.tax + a.science > 10)
    return ErrJson("illegal", "税收和科学比例各 0 到 10，合计不超过 10");
  if (auto* w = TaxWindow()) {
    if (TaxField(w, kTaxWinCiv) != Human() ||
        (std::max)({a.tax, a.science, 10 - a.tax - a.science}) > TaxField(w, kTaxWinMaxRate))
      return ErrJson("illegal", "当前税率界面不允许此比例").insert(1, "\"dispatched\":false,");
  }
  g_pending = {};
  g_pending.kind = PendingKind::Rates;
  g_pending.posted = GetTickCount();
  AttachPending();
  g_rates = {};
  g_rates.run = ++g_rates_runs;
  g_rates.human = Human();
  g_rates.turn = G()->turn;
  g_rates.want[0] = a.tax;
  g_rates.want[1] = a.science;
  g_rates.want[2] = 10 - a.tax - a.science;
  g_rates.stage = RatesStage::Opening;
  g_rates.at = GetTickCount();
  if (TaxWindow()) return {};  // the game opened it (government change): drive it in its own loop
  // Kingdom > Tax Rate. ShowTaxRate runs the window's loop, where PollRates
  // moves the sliders, and returns once OK has closed it.
  int run = g_rates.run;
  const int fault = SehMenuExec(kMenuKingdom, kMenuTaxRate);
  if (g_pending.kind != PendingKind::Rates || g_rates.run != run) return {};
  if (fault) return FinishRates(UnconfirmedJson("打开税率窗口时出错"));
  if (g_rates.stage == RatesStage::Opening) return FinishRates(ErrJson("game_fault", "税率窗口没有打开"));
  return {};
}

std::string PollRates() {
  DWORD now = GetTickCount();
  if (DialogPtr() || GameMovieOpen() || GameModalScreenOpen() || GameCouncilOpen()) return HandOffRates();
  char* w = TaxWindow();
  switch (g_rates.stage) {
    case RatesStage::Opening: {
      if (!w) break;
      if (TaxField(w, kTaxWinCiv) != Human()) return FinishRates(ErrJson("unsupported", "税率窗口不是玩家文明的"));
      g_rates.max_rate = TaxField(w, kTaxWinMaxRate);
      if (!TaxControls(w, true)) {
        if (now - g_rates.at < 1200) break;
        return FinishRates(UnconfirmedJson("未核实税率界面与控件"));
      }
      g_rates.start[0] = TaxField(w, kTaxWinTax);
      g_rates.start[1] = TaxField(w, kTaxWinScience);
      g_rates.start[2] = TaxField(w, kTaxWinLux);
      if ((std::max)({g_rates.want[0], g_rates.want[1], g_rates.want[2]}) > g_rates.max_rate) {
        g_rates.refused = "超过了现在政体允许的上限";
        return PressTaxOk(w);
      }
      g_rates.stage = RatesStage::Sliding;
      g_rates.at = now;
      break;
    }
    case RatesStage::Sliding: {
      if (!TaxControls(w, false)) return FinishRates(UnconfirmedJson("税率界面或控件已经变化"));
      if (now - g_rates.at < kRatesStepMs) break;
      g_rates.at = now;
      const int* target = g_rates.restoring ? g_rates.start : g_rates.want;
      int live[3] = {TaxField(w, kTaxWinTax), TaxField(w, kTaxWinScience), TaxField(w, kTaxWinLux)};
      if (live[0] == target[0] && live[1] == target[1] && live[2] == target[2]) {
        return PressTaxOk(w);
      }
      if (g_rates.moves >= kRatesMaxMoves) {
        if (g_rates.restoring) return FinishRates(UnconfirmedJson("税率未恢复原值，未代为确认"));
        // Locked sliders can make a split unreachable; put the old one back.
        g_rates.refused = "滑块锁定，设不出这组比例";
        g_rates.restoring = true;
        g_rates.moves = 0;
        break;
      }
      // One slider per step, in the order tax, science, lux.
      for (int k = 0; k < 3; ++k) {
        int slot = (g_rates.moves + k) % 3;
        if (live[slot] == target[slot]) continue;
        HWND bar = g_rates.bars[slot];
        if (!IsWindowEnabled(bar)) continue;
        // Advance before SendMessage, which can enter a nested message loop.
        const int run = g_rates.run;
        g_rates.moves += k + 1;
        SendMessageA(g_rates.parent, WM_HSCROLL, MAKEWPARAM(SB_THUMBPOSITION, target[slot]),
                     reinterpret_cast<LPARAM>(bar));
        if (g_pending.kind != PendingKind::Rates || g_rates.run != run) return {};
        KeepPumping(now);
        return {};
      }
      g_rates.moves = kRatesMaxMoves;
      break;
    }
    case RatesStage::Closing: {
      // OK only clears the window's flag; the game then commits the rates and
      // recalculates the cities. Read them a moment later.
      if ((w && w != g_rates.panel) || !MatchLive() || Human() != g_rates.human || G()->turn != g_rates.turn)
        return FinishRates(UnconfirmedJson("税率提交后目标已变化"));
      if (w || now - g_rates.at < 300) break;
      auto* civ = CivAt(Human());
      std::string body = "\"tax_rate\":" + std::to_string(civ->tax_rate) +
                         ",\"science_rate\":" + std::to_string(civ->science_rate) +
                         ",\"lux_rate\":" + std::to_string(10 - civ->tax_rate - civ->science_rate) +
                         ",\"max_rate\":" + std::to_string(g_rates.max_rate);
      if (!g_rates.refused.empty())
        return FinishRates("{\"ok\":false,\"error\":\"illegal\",\"reason\":" + JsonString(g_rates.refused) + "," + body +
                           "}");
      bool changed = civ->tax_rate != g_rates.start[0] || civ->science_rate != g_rates.start[1];
      return FinishRates(OkJson(body + ",\"changed\":" + (changed ? "true" : "false")));
    }
    default:
      return FinishRates(ErrJson("game_fault", "税率命令状态异常"));
  }
  KeepPumping(now);
  return {};
}
}  // namespace detail
}  // namespace civ2
