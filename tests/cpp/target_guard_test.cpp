#include "target_guard.h"

#include <iostream>

namespace {
int failures = 0;

void Expect(bool ok, const char* message) {
  if (!ok) {
    std::cerr << "FAIL " << message << '\n';
    ++failures;
  }
}
}  // namespace

int main() {
  using namespace civ2::detail;
  const WindowSample cleared{6512, 81168876, 81168877, true};
  const WindowSample newer{6512, 81168876, 81168878, false};
  const std::string old = "6512-81168877";
  for (const std::string name : {"respond", "close_city", "produce", "rates"}) {
    const std::string prefix = R"(,"dispatched":false,"target_guard":{"v":1,"stage":"before_action","name":")" +
        name + R"(","game_pid":6512,"turn":67,"target_id":"6512-81168877","dialog_id":)";
    Expect(TargetGuardFields(cleared, 1, 6512, 67, old, name) == prefix + "null}", "cleared target");
    Expect(TargetGuardFields(newer, 2147483647, 6512, 67, old, name) == prefix + R"("6512-81168878"})",
           "strictly newer target");
  }
  for (auto name : {"", "close-city", "move", "end_turn", "respond\""})
    Expect(TargetGuardFields(cleared, 10, 6512, 67, old, name).empty(), "unrelated action");
  for (int missing : {-1, 0}) {
    Expect(TargetGuardFields(cleared, missing, 6512, 67, old, "respond").empty(), "missing pipe id");
    Expect(TargetGuardFields(cleared, 10, 6512, missing, old, "respond").empty(), "unbound turn");
    Expect(TargetGuardFields(cleared, 10, missing, 67, old, "respond").empty(), "unbound process");
  }
  Expect(TargetGuardFields(cleared, 10, 6513, 67, old, "respond").empty(), "changed process");
  for (auto token : {"", "6512", "6512-", "6513-81168877", "06512-81168877", "6512-081168877", "6512-0",
                     "6512-81168877x", "6512--81168877", "6512-81168876", "6512-81168878", "6512-81168879",
                     "6512-18446744073709551616", "6512-81168877\""}) {
    Expect(!cleared.Retired(token), "clear screen cannot prove an unissued target");
    Expect(!newer.Retired(token), "window cannot retire itself, a future generation or an invalid id");
  }
  Expect(!WindowSample{6512, 81168876, 9007199254740992ULL, false}.Retired(old), "unsafe generation");
  return failures ? 1 : 0;
}
