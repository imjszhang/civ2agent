#pragma once

#include <string_view>

namespace civ2::detail {

// On the game thread only. This names a path, never evidence of delivery or
// of the effect. A route is selected once per job, never retried through UI.
struct Operation {
  std::string_view name;
  const char* path;
  bool handles_dialogs;
};

inline constexpr Operation kOperations[] = {
  {"activate", "game_select", false},
  {"move", "game_move", false},
  {"goto", "game_move", false},
  {"order", "unit_menu", false},
  {"found_city", "unit_menu", false},
  {"revolt", "kingdom_menu", false},
  {"labor", "game_resources", true},
  {"produce", "game_production", true},
  {"close_city", "game_city_exit", false},
  {"rates", "tax_controls", true},
  {"respond", "game_dialog", true},
  {"end_turn", "turn_controls", false},
  {"save_game", "game_menu", false},
  {"load_game", "game_menu", false},
  {"quit_game", "game_menu", false},
};

inline const Operation* OperationFor(std::string_view name) {
  for (const auto& op : kOperations)
    if (op.name == name) return &op;
  return nullptr;
}

}  // namespace civ2::detail
