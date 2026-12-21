#pragma once

#include <charconv>
#include <cstdint>
#include <string>

namespace civ2::detail {

// A single observation under the window lock. The generation counter is
// contiguous, including when two consecutive popups have identical controls.
struct WindowSample {
  unsigned long pid;
  std::uint64_t seed;
  std::uint64_t generation;
  bool clear;

  std::string Id() const {
    return clear ? std::string{} : std::to_string(pid) + "-" + std::to_string(generation);
  }

  bool Retired(const std::string& target) const {
    const auto prefix = std::to_string(pid) + "-";
    if (target.compare(0, prefix.size(), prefix) != 0 || target.size() <= prefix.size() ||
        target[prefix.size()] == '0' || generation > 9007199254740991ULL) return false;
    std::uint64_t old = 0;
    const auto end = target.data() + target.size();
    const auto parsed = std::from_chars(target.data() + prefix.size(), end, old);
    return parsed.ec == std::errc{} && parsed.ptr == end && old > seed &&
           (clear ? old <= generation : old < generation);
  }
};

// Only the UI-thread target check may provide this private pipe evidence.
// No action handler (including a handler returning stale_dialog) calls it.
inline std::string TargetGuardFields(const WindowSample& sample, int request_id, int expected_pid,
                                     int turn, const std::string& target, const std::string& action) {
  if (request_id <= 0 || turn <= 0 || expected_pid <= 0 || sample.pid != static_cast<unsigned long>(expected_pid) ||
      (action != "respond" && action != "close_city" && action != "produce" && action != "rates") ||
      !sample.Retired(target)) return {};
  // Every string below is a canonical numeric token or an allowlisted name.
  return ",\"dispatched\":false,\"target_guard\":{\"v\":1,\"stage\":\"before_action\",\"name\":\"" + action +
         "\",\"game_pid\":" + std::to_string(sample.pid) + ",\"turn\":" + std::to_string(turn) +
         ",\"target_id\":\"" + target + "\",\"dialog_id\":" + (sample.clear ? "null" : "\"" + sample.Id() + "\"") + "}";
}

}  // namespace civ2::detail
