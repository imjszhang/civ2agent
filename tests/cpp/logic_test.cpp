#include "internal.h"

#include <iostream>
#include <string>

namespace {

int g_failed = 0;

void Expect(bool ok, const char* what) {
  if (ok) return;
  std::cerr << "FAIL " << what << "\n";
  ++g_failed;
}

}  // namespace

int main() {
  using namespace civ2::detail;
  Expect(NormalizeDelta(3, 0) == 3, "a zero width is left alone");
  Expect(NormalizeDelta(5, 10) == 5, "half the width stays");
  Expect(NormalizeDelta(6, 10) == -4, "past half the width wraps");
  Expect(NormalizeDelta(-6, 10) == 4, "the other way wraps");
  Expect(CleanListText("弓箭手|3") == "弓箭手 3", "a bar becomes a space");
  Expect(CleanListText("甲#644F00:3#乙") == "甲乙", "icon markup is dropped");
  Expect(!ContainsCjk("abc"), "ascii is not cjk");
  Expect(ContainsCjk("罗马"), "a character in the cjk block is cjk");
  std::string game;
  Expect(ToGameText("ABC", game) && game == "ABC", "ascii survives the code page");
  // The game uses the system code page. GBK keeps the character; a page that
  // cannot hold it must refuse rather than substitute.
  if (ToGameText("罗马", game))
    Expect(!game.empty(), "chinese has a code page form");
  else
    Expect(game.empty(), "a code page without chinese refuses it");
  Expect(!ToGameText("\xff", game), "invalid utf-8 is refused");
  Expect(DirectionTo(0, 0, 1, 0) == -1, "direction needs the game's table");
  Expect(StepToward(0, 0, 2, 0) == -1, "a step needs the game's table");
  if (g_failed) {
    std::cerr << g_failed << " failed\n";
    return 1;
  }
  return 0;
}
