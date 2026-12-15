#include "internal.h"
#include "background.h"

#include <iostream>
#include <string>
#include <thread>

namespace {

int g_failed = 0;

void Expect(bool ok, const char* what) {
  if (ok) return;
  std::cerr << "FAIL " << what << "\n";
  ++g_failed;
}

// Only this worker changes its own desktop association. Never switch the
// interactive desktop or create any windows on it.
void TestBackgroundDesktop() {
  HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  if (!input) {
    Expect(!civ2::BackgroundDesktop(), "an unverifiable input desktop cannot accept writes");
    return;
  }
  const auto original = civ2::DesktopName(input);
  CloseDesktop(input);
  if (original == civ2::DesktopName(GetThreadDesktop(GetCurrentThreadId())))
    Expect(!civ2::BackgroundDesktop(), "never write on the input desktop");

  const std::wstring suffix = std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64());
  for (const bool game : {false, true}) {
    const std::wstring name = (game ? civ2::kDesktopPrefix : L"Civ2Test-") + suffix;
    HDESK desktop = CreateDesktopW(name.c_str(), nullptr, nullptr, 0,
                                  DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS, nullptr);
    Expect(desktop != nullptr, "create a non-interactive test desktop");
    if (!desktop) continue;
    bool attached = false, accepted = false;
    std::thread worker([&] {
      attached = SetThreadDesktop(desktop) != FALSE;
      accepted = civ2::BackgroundDesktop();
    });
    worker.join();
    Expect(attached && accepted == game, "accept only the private game desktop");
    Expect(CloseDesktop(desktop) != FALSE, "release the test desktop");
  }
}

}  // namespace

int main() {
  using namespace civ2::detail;
  TestBackgroundDesktop();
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
    Expect(!BuildNativeChoices(dialog, choices) && choices.empty(), "unknown layout refused");
    layout[2] = kStdButtonOk;
    *reinterpret_cast<const char**>(dialog + kDlgTitle) = "Other";
    Expect(!BuildNativeChoices(dialog, choices) && choices.empty(), "other icon dialogs unchanged");
  }
  {
    alignas(int) char dialog[0x2F4]{};
    alignas(int) char records[2][0x20]{};
    alignas(int) char boxes[2][kCheckStride]{};
    auto& flags = *reinterpret_cast<unsigned*>(dialog + kDlgFlags);
    auto& lines = *reinterpret_cast<int*>(dialog + kDlgNumLines);
    auto& items = *reinterpret_cast<int*>(dialog + kDlgNumListItems);
    *reinterpret_cast<const char**>(dialog + kDlgTitle) = "Control test";
    std::vector<MenuChoice> choices;
    Expect(!BuildNativeChoices(dialog, choices), "empty dialog has no safe action");
    *reinterpret_cast<char**>(dialog + kDlgListHead) = records[0];
    *reinterpret_cast<char**>(records[0] + kListNext) = records[1];
    for (int i = 0; i < 2; ++i) {
      *reinterpret_cast<const char**>(records[i] + kListText) = "same";
      *reinterpret_cast<int*>(records[i] + kListId) = 10 + i;
    }
    lines = 2;
    flags = kDlgCheckboxes;
    Expect(!BuildNativeChoices(dialog, choices), "do not guess missing checkboxes");
    *reinterpret_cast<char**>(dialog + kDlgCheckControls) = boxes[0];
    *reinterpret_cast<int*>(boxes[1] + kCheckValue) = 4;
    Expect(BuildNativeChoices(dialog, choices) && choices.size() == 2 && !choices[0].checked &&
           choices[1].checked && choices[1].answer == Answer::Check, "checks use live state");
    flags |= kDlgListbox | kDlgTwoLists;
    choices.clear();
    Expect(!BuildNativeChoices(dialog, choices), "incompatible control families rejected");
    flags = kDlgTwoLists | kDlgListbox;
    auto& page = *reinterpret_cast<int*>(records[1] + kListPage);
    page = 2;
    Expect(!BuildNativeChoices(dialog, choices), "reject an unknown list before a write");
    page = 1;
    *reinterpret_cast<char**>(dialog + kDlgListSelected) = records[1];
    auto dual = ChoicesFor(dialog);
    Expect(dual.native && dual.default_index == 1 && dual.choices.size() == 2 &&
           dual.choices[1].answer == Answer::DualRow && dual.choices[0].page == 0 &&
           dual.choices[1].page == 1, "duplicate labels are distinguished by list and index");
    flags = 0;
    lines = 0;
    items = 2;
    *reinterpret_cast<char**>(dialog + kDlgIconHead) = records[0];
    *reinterpret_cast<char**>(dialog + kDlgIconSelected) = records[1];
    auto icons = ChoicesFor(dialog);
    Expect(icons.native && icons.default_index == 1 && icons.choices.size() == 2 &&
           icons.choices[1].control_id == kDlgIconIdBase + 1, "icon index follows the live selection");
    *reinterpret_cast<char**>(records[1] + kListNext) = records[0];
    Expect(!ChoicesFor(dialog).native, "cyclic icon chain has no answer");
  }
  Expect(DirectionTo(0, 0, 1, 0) == -1, "direction needs the game's table");
  Expect(StepToward(0, 0, 2, 0) == -1, "a step needs the game's table");
  if (g_failed) {
    std::cerr << g_failed << " failed\n";
    return 1;
  }
  return 0;
}
