#pragma once
#include <atomic>
#include <string>

// The one pipe thread serializes control commands with admission. A timed-out
// action can still be on the game thread's stack. Its Job owns a ticket until
// the very last reference disappears, including nested message loops.
namespace civ2 {
inline std::atomic<unsigned> desktopWriters{0};
inline std::atomic<bool> desktopPaused{false};
inline std::atomic<bool> desktopUnsafe{false};
inline std::atomic<bool> desktopGuardReady{false};

struct WriteTicket {
  bool admitted = false;
  void Start() {
    ++desktopWriters;
    admitted = true;
  }
  ~WriteTicket() {
    if (admitted) --desktopWriters;
  }
};
}  // namespace civ2
