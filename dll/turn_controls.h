#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace civ2::detail {

// MGE 5.4.0f TGame.GraphicAndGameOptions, bit 14. This option is
// save-specific. Never substitute the machine's CIV2.DAT defaults.
constexpr bool WaitAtTurnEnd(std::int32_t options) {
  return (options & 0x4000) != 0;
}

// id is local to the game thread. Only the visible caption, key, availability
// and an optional exact mapping to an existing action leave this boundary.
struct UnitCommand {
  unsigned id;
  std::string caption;
  std::string shortcut;
  bool enabled;

  std::string Action() const {
    // Both fortress/fortify and pollution/paradrop share shortcuts. B, R, I
    // and M also change meaning as the unit moves. Never match a prefix.
    static constexpr struct { const char* key; const char* label; const char* action; } known[] = {
      {"b", "建立新城市(B)", "found_city"},
      {"r", "修路(R)", "road"}, {"r", "铺设道路(R)", "road"},
      {"i", "灌溉(I)", "irrigate"}, {"i", "开垦灌溉(I)", "irrigate"},
      {"m", "采矿(M)", "mine"}, {"m", "建立矿场(M)", "mine"},
      {"f", "设防(F)", "fortify"}, {"s", "睡眠(S)", "sleep"},
      {"p", "清除污染(P)", "clean"}, {"w", "等待(W)", "wait"},
      {"h", "设定所属城市(H)", "home"},
      {"Shift+D", "部队解散(D)", "disband"},
      {"SPACE", "结束本回合(S)", "skip"}
    };
    for (const auto& entry : known)
      if (shortcut == entry.key && caption == entry.label) return entry.action;
    return {};
  }
};

// Duplicate bindings cannot be attested, even if one of the rows is grey.
inline bool UniqueCommands(const std::vector<UnitCommand>& rows) {
  if (rows.empty() || rows.size() > 64) return false;
  for (auto i = rows.begin(); i != rows.end(); ++i) {
    if (!i->id || i->id > 0xffff || i->caption.empty() || i->shortcut.empty()) return false;
    const auto action = i->Action();
    for (auto j = rows.begin(); j != i; ++j)
      if (i->id == j->id || (!action.empty() && action == j->Action())) return false;
  }
  return true;
}

inline unsigned EnabledCommand(const std::vector<UnitCommand>& rows, const std::string& action) {
  if (action.empty() || !UniqueCommands(rows)) return 0;
  for (const auto& row : rows)
    if (row.enabled && row.Action() == action) return row.id;
  return 0;
}

}  // namespace civ2::detail
