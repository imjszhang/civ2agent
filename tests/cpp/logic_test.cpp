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
  if (ToGameText("选择城市风格", game)) {
    alignas(int) char dialog[0x2F4]{};
    *reinterpret_cast<const char**>(dialog + kDlgTitle) = game.c_str();
    *reinterpret_cast<int*>(dialog + kDlgNumListItems) = 4;
    *reinterpret_cast<int*>(dialog + kDlgNumButtonsStd) = 2;
    int* layout = reinterpret_cast<int*>(dialog + kDlgButtonLayout);
    layout[0] = kStdButtonCancel;
    layout[2] = kStdButtonOk;
    std::vector<MenuChoice> choices;
    Expect(BuildNativeChoices(dialog, choices) && choices.size() == 2 &&
           choices[0].text == "确定" && choices[0].answer == Answer::Button &&
           choices[0].control_id == kButtonIdBase + 1 &&
           choices[1].text == "取消" && choices[1].control_id == kButtonIdBase,
           "city style uses the actual button ids, not picture indices");
    choices.clear();
    layout[2] = kStdButtonCancel;
    Expect(!BuildNativeChoices(dialog, choices) && choices.empty(), "unknown layout falls back");
    layout[2] = kStdButtonOk;
    *reinterpret_cast<const char**>(dialog + kDlgTitle) = "Other";
    Expect(!BuildNativeChoices(dialog, choices) && choices.empty(), "other icon dialogs unchanged");
  }
  Expect(DirectionTo(0, 0, 1, 0) == -1, "direction needs the game's table");
  Expect(StepToward(0, 0, 2, 0) == -1, "a step needs the game's table");
  if (g_failed) {
    std::cerr << g_failed << " failed\n";
    return 1;
  }
  return 0;
}
