#pragma once

#include <cstdint>
#include <string>
#include <unordered_set>

// Who may change the game. Time is passed in so the rules can be tested
// without a clock. The pipe thread is the only caller in the DLL.

struct LeaseView {
  bool held = false;
  std::string client;
  int idle_s = 0;
};

struct LeaseDecision {
  bool ok = true;
  std::string error;
  std::string reason;
  std::string holder;
};

class LeaseTable {
 public:
  static constexpr int kDefaultIdleMs = 600000;

  LeaseDecision Hold(const std::string& id, const std::string& client, int idle_ms, std::int64_t now);
  LeaseDecision Release(const std::string& id, std::int64_t now);
  // A write with no current holder adopts id when id is set. A read never blocks.
  // A matching write refreshes the idle timer.
  LeaseDecision Check(const std::string& id, bool is_write, std::int64_t now);
  // A progress read must not adopt, refresh or resurrect a lease.
  bool Current(const std::string& id, std::int64_t now);
  void Retire();
  LeaseView View(std::int64_t now);

 private:
  struct Held {
    std::string id;
    std::string client;
    int idle_ms = kDefaultIdleMs;
    std::int64_t touched = 0;
  };

  void Expire(std::int64_t now);
  static int IdleOf(int idle_ms);

  // Never adopt a delayed write or old hold after human control.
  bool registered_only_ = false;
  std::unordered_set<std::string> seen_, retired_;
  Held* held_ = nullptr;
  Held storage_;
};

LeaseTable& TheLease();
