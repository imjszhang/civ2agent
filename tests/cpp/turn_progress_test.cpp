#include "turn_progress.h"
#include <iostream>

#define CHECK(expr) do { if (!(expr)) { std::cerr << #expr << " failed at " << __LINE__ << '\n'; return 1; } } while (0)

int main() {
  using civ2::detail::TurnProgress;
  const std::string key(32, 'a'), other(32, 'b');
  TurnProgress p;
  CHECK(!p.Matches(key, "lease", 82));
  CHECK(p.MayStart(82, 82, key));
  CHECK(!p.MayStart(82, 81, key));
  CHECK(!p.MayStart(82, 82, "invalid"));
  p = {key, "lease", 82, 1, 376};
  CHECK(p.Matches(key, "lease", 82));
  CHECK(!p.Matches(key, "lease2", 82));
  CHECK(!p.Matches(other, "lease", 82));
  CHECK(!p.Matches(key, "lease", 83));
  CHECK(!p.MayStart(82, 82, other));
  CHECK(!p.MayConfirm(82, 376, true, true));
  p.Delivered(375);
  CHECK(!p.MayConfirm(82, 376, true, true));
  p.Delivered(376);
  CHECK(!p.MayConfirm(82, 0, true, true));
  CHECK(!p.MayConfirm(82, 375, true, true));
  CHECK(!p.MayConfirm(82, 376, false, true));
  CHECK(!p.MayConfirm(82, 376, true, false));
  CHECK(!p.MayConfirm(83, 376, true, true));
  CHECK(p.MayConfirm(82, 376, true, true));
  p.confirmed = true;
  CHECK(!p.MayConfirm(82, 376, true, true));
  p.Observe(82, 1);
  CHECK(!p.arrived);
  auto skip = p;
  skip.Observe(84, 1);
  CHECK(!skip.Matches(key, "lease", 82));
  auto viewer = p;
  viewer.Observe(83, 2);
  CHECK(!viewer.Matches(key, "lease", 82));
  for (int i = 0; i < 3; ++i) {
    p.Observe(83, 1);
    CHECK(p.arrived && p.Matches(key, "lease", 82));
  }
  CHECK(!p.MayStart(83, 82, other));
  CHECK(!p.MayStart(83, 83, key));
  CHECK(p.MayStart(83, 83, other));
  p.Observe(82, 1);
  CHECK(!p.Matches(key, "lease", 82));
  CHECK(!p.MayStart(82, 82, other));
  return 0;
}
