#pragma once
#include <string>

namespace civ2::detail {

// UI-thread state. The pipe job can end at a modal while Civ2 continues that
// very turn. Keep just its origin, independently of the temporary Flow.
// A read never consumes this record or schedules more game input.
struct TurnProgress {
  std::string key;
  std::string owner;
  int from = -1;
  int player = -1;
  unsigned menu = 0;
  bool delivered = false;
  bool confirmed = false;
  bool arrived = false;
  bool invalid = false;

  bool Active() const { return from >= 0; }
  static bool ValidKey(const std::string& id) {
    return id.size() == 32 && id.find_first_not_of("0123456789abcdef") == std::string::npos;
  }

  void Observe(int turn, int human) {
    if (!Active() || invalid) return;
    if (player != human || turn < from || turn > from + 1 || (arrived && turn == from))
      invalid = true;
    else if (turn == from + 1)
      arrived = true;
  }

  bool Matches(const std::string& id, const std::string& lease, int origin) const {
    return Active() && !invalid && from == origin && ValidKey(id) && key == id && owner == lease;
  }

  bool MayStart(int turn, int expected, const std::string& id) const {
    if (!id.empty() && (!ValidKey(id) || expected != turn)) return false;
    return !Active() || (!invalid && arrived && turn == from + 1 && expected == turn &&
                          (id.empty() || id != key));
  }

  // Ctrl+N consumes the remaining movement. The map may then wait for
  // Enter. A timer, a nested message loop or an empty board cannot prove
  // that the command was delivered and the game disabled that exact item.
  void Delivered(unsigned id) {
    if (Active() && !invalid && !arrived && id && menu == id) delivered = true;
  }
  bool MayConfirm(int turn, unsigned disabled, bool clear, bool idle) const {
    return Active() && !invalid && !arrived && delivered && menu && !confirmed && turn == from &&
           disabled == menu && clear && idle;
  }
};

}  // namespace civ2::detail
