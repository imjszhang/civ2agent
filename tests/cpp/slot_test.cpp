#include "slot.h"
#include <iostream>

int main() {
  using namespace civ2;
  int failures = 0;
  auto expect = [&](bool ok, const char* msg) {
    if (!ok) { std::cerr << "FAIL " << msg << '\n'; ++failures; }
  };
  const SlotConfig legacy{true, {}, {}};
  expect(ReservedSlotGame(L"game", L"abcdef012345", true) &&
         ReservedSlotGame(L"GAME", L"ABCDEF012345", false) &&
         ReservedSlotGame(L"game", L"moved", true) &&
         ReservedSlotGame(L"renamed", L"123456789012", true), "do not start a slot copy as default");
  expect(!ReservedSlotGame(L"game", L"Games", false) &&
         !ReservedSlotGame(L"Civ2", L"Games", true), "ordinary default installations remain available");
  auto a = ParseSlotDirectory(L"C:\\Games A\\abcdef012345");
  auto b = ParseSlotDirectory(L"d:/slots/123456789012");
  expect(a.valid && a.id == "abcdef012345" && a.GameDir() == L"C:\\Games A\\abcdef012345\\game",
         "slot path and installation");
  expect(b.valid && b.id == "123456789012" && b.root == L"d:\\slots\\123456789012",
         "numeric slot, forward slashes");
  for (auto bad : {L"", L" ", L"C:abcdef012345", L"C:\\abcdef012345\\", L"\\\\srv\\path\\abcdef012345",
                   L"\\\\?\\C:\\abcdef012345", L"C:\\a\\..\\abcdef012345", L"C:\\.\\abcdef012345",
                   L"C:\\path.\\abcdef012345", L"C:\\a \\\\abcdef012345", L"C:\\..\\abcdef012345",
                   L"C:\\a:b\\abcdef012345", L"C:\\a\\\\abcdef012345", L"\\abcdef012345",
                   L"C:\\abcdef01234", L"C:\\abcdef0123456", L"C:\\ABCDEF012345", L"C:\\abcdefg12345"}) {
    const auto invalid = ParseSlotDirectory(bad);
    expect(!invalid.valid && !invalid.Accepts("") && !MatchesDesktop(invalid, L"Civ2Agent-1-2"),
           "malformed explicit selector must never become legacy");
  }
  expect(legacy.Accepts("") && !legacy.Accepts(a.id) && !a.Accepts("") && a.Accepts(a.id) &&
         !a.Accepts(b.id) && !b.Accepts(a.id), "both ends must agree on routing");
  const std::wstring plain = L"Civ2Agent-12-34";
  const std::wstring named = L"Civ2Agent-abcdef012345-12-34";
  const std::wstring numeric = L"Civ2Agent-123456789012-12-34";
  expect(MatchesDesktop(legacy, plain) && MatchesDesktop(a, named) && MatchesDesktop(b, numeric),
         "accept this game's background desktop");
  expect(!MatchesDesktop(legacy, named) && !MatchesDesktop(legacy, numeric) &&
         !MatchesDesktop(a, numeric) && !MatchesDesktop(b, named) && !MatchesDesktop(a, plain),
         "missing or swapped environment cannot select another desktop");
  for (auto bad : {L"Default", L"Civ2Agent-abcdef012345-", L"Civ2Agent-abcdef012345-1-",
                   L"Civ2Agent-abcdef012345--2", L"Civ2Agent-abcdef012345-1-2-3",
                   L"Civ2Agent-abcdef012345-1-a", L"Civ2Agent-abcdef012345-1-2 "})
    expect(!MatchesDesktop(a, bad), "reject incomplete or malformed desktop identity");
  return failures ? 1 : 0;
}
