#include "internal.h"
#include "background.h"

#include <iostream>
#include <cstring>
#include <string>
#include <thread>

namespace {

int g_failed = 0;

void Expect(bool ok, const char* what) {
  if (ok) return;
  std::cerr << "FAIL " << what << "\n";
  ++g_failed;
}

// Only a hidden test window. Never enumerate or interact with a real match.
void TestOrderMenu() {
  using namespace civ2::detail;
  HMENU bar = CreateMenu(), orders = CreatePopupMenu();
  AppendMenuW(orders, MF_STRING, 10, L"建立要塞(F)\tf");
  AppendMenuW(orders, MF_STRING | MF_GRAYED, 11, L"设防(F)\tf");
  AppendMenuW(orders, MF_STRING, 12, L"铺设道路(&R)\tr");
  AppendMenuW(orders, MF_STRING, 13, L"结束全部回合(N)\tCtrl+N");
  AppendMenuW(bar, MF_POPUP, reinterpret_cast<UINT_PTR>(orders), L"命令(O)");
  HWND window = CreateWindowW(L"STATIC", L"test", WS_OVERLAPPEDWINDOW, 0, 0, 1, 1,
                              nullptr, bar, GetModuleHandleW(nullptr), nullptr);
  auto rows = UnitCommands(window);
  Expect(rows.size() == 3 && !EnabledCommand(rows, "fortify") && EnabledCommand(rows, "road") == 12,
         "Win32 disabled state and mnemonic in displayed caption");
  EnableMenuItem(orders, 11, MF_BYCOMMAND | MF_ENABLED);
  ModifyMenuW(orders, 12, MF_BYCOMMAND | MF_STRING, 12, L"建筑铁路(&R)\tr");
  rows = UnitCommands(window);
  Expect(!EnabledCommand(rows, "road") && EnabledCommand(rows, "fortify") == 11,
         "live re-read detects same shortcut and changed meaning");
  if (window) DestroyWindow(window);
  else DestroyMenu(bar);
}

void TestDirectionImage() {
  using namespace civ2::detail;
  Expect(!g_base && !At<std::int8_t>(kVaPfdx) && !MapH() && !GameFn<FnCanMove>(kVaPfdx),
         "an unloaded image never produces an address");
  Expect(DirectionTo(0, 0, 1, 0) == -1, "direction needs the game's table");
  Expect(StepToward(0, 0, 2, 0) == -1, "a step needs the game's table");

  // Make only the tables readable. The map must be checked independently.
  const auto size = kVaMapHeader - kImageBase + sizeof(MapHeader);
  auto* image = static_cast<std::uint8_t*>(VirtualAlloc(nullptr, size, MEM_RESERVE, PAGE_NOACCESS));
  Expect(image != nullptr, "reserve a private image");
  if (!image) return;
  g_base = image;
  auto* dx = At<std::int8_t>(kVaPfdx);
  if (VirtualAlloc(dx, kVaPfdy - kVaPfdx + 8, MEM_COMMIT, PAGE_READWRITE)) {
    dx[0] = 2;
    dx[1] = -2;
    Expect(DirectionTo(0, 0, 1, 0) == -1 && StepToward(0, 0, 2, 0) == -1,
           "readable direction tables alone cannot authorize a map read");
    if (VirtualAlloc(MapH(), sizeof(MapHeader), MEM_COMMIT, PAGE_READWRITE)) {
      MapH()->size_x = MapH()->size_y = 10;
      Expect(DirectionTo(0, 0, 2, 0) == 0 && StepToward(0, 0, 2, 0) == 0,
             "a readable image supplies the expected direction and step");
      Expect(DirectionTo(0, 0, 8, 0) == 1 && StepToward(0, 0, 8, 0) == 1,
             "move and goto use the same seam on a round map");
      Expect(DirectionTo(0, 0, 12, 0) == -1 && StepToward(0, 0, 1, 0) == -1,
             "out of map and invalid parity are never movement targets");
      MapH()->flat = 1;
      Expect(DirectionTo(0, 0, 8, 0) == -1 && StepToward(0, 0, 8, 0) == 0,
             "flat maps cannot cross the seam");
    } else Expect(false, "commit the map header");
  } else Expect(false, "commit the direction tables");
  g_base = nullptr;
  VirtualFree(image, 0, MEM_RELEASE);
}

// Data-only game image. None of these paths needs an executable Civ2
// function or a running game. Exercise the same entry points as the DLL.
void TestPlayerGates() {
  using namespace civ2::detail;
  // The final target check also inspects the movie-window slot.
  std::vector<std::uint8_t> image(kVaMovieWindow - kImageBase + 4096, 0);
  g_base = image.data();
  g_hash_ok = g_limits_ok = true;
  auto* game = G();
  game->turn = 10;
  game->total_units = game->total_cities = 3;
  game->active_unit = 1;
  game->some_civ = 2;
  *At<int>(kVaHumanCiv) = 2;
  MapH()->size_x = MapH()->size_y = 10;
  for (int i = 0; i < 2; ++i) {
    Units()[i].id = Cities()[i].id = 10 + i;
    Units()[i].civ = Cities()[i].owner = static_cast<std::uint8_t>(i + 2);
  }
  std::memcpy(Cities()[0].name, "Allowed", 8);
  std::memcpy(Cities()[1].name, "Forbidden", 10);
  Expect(OwnCityCount() == 1 && ActiveOwnUnit() == -1, "never count or select a foreign slot");
  game->active_unit = 0;
  Expect(ActiveOwnUnit() == 0, "owned active unit available");
  game->some_civ = 3;
  Expect(ActiveOwnUnit() == -1, "selection hidden outside the player's turn");
  game->some_civ = 2;
  // All unit commands and the explicit turn command must fail before any
  // input when this particular game would auto-advance.
  for (const auto* name : {"activate", "move", "goto", "order", "found_city"}) {
    ActArgs args;
    args.name = name;
    args.unit = 0;
    args.order = "wait";
    const char* method = nullptr;
    const auto refusal = GameActJson(args, method, [] { return true; });
    Expect(refusal.find("未启用提示回合结束") != std::string::npos &&
           refusal.find("\"dispatched\":false") != std::string::npos && !GamePendingActive(),
           "wait disabled prevents input before activation");
  }
  const auto turn = GameBeginEndTurnJson("", "", 10);
  Expect(turn.find("\"dispatched\":false") != std::string::npos &&
         turn.find("未启用提示回合结束") != std::string::npos && !GamePendingActive(),
         "wait disabled prevents end-turn");
  game->graphic_options = 0x4000;
  ActArgs order;
  order.name = "order";
  order.unit = 0;
  order.order = "road";
  const char* path = nullptr;
  const auto select = GameActJson(order, path, [] { return true; });
  Expect(select.find("先选中") != std::string::npos && select.find("\"dispatched\":false") != std::string::npos,
         "orders do not auto-select an unverified target");
  std::string first_unit, first_city;
  for (int i : {1, 2, 3, -1}) {
    std::string err;
    Expect(!OwnUnit(i, err), "non-owned unit refused");
    ActArgs args;
    args.city = i;
    const auto refused = BeginProduce(args);
    if (first_unit.empty()) first_unit = err;
    if (first_city.empty()) first_city = refused;
    Expect(err == first_unit && refused == first_city &&
           err.find("\"dispatched\":false") != std::string::npos &&
           refused.find("\"dispatched\":false") != std::string::npos,
           "unavailable targets have indistinguishable failures");
  }

  *At<int>(kVaCityWindow + kCityWinCityIndex) = 0;
  *At<int>(kVaLockCityWindow) = 1;
  *At<int>(kVaCityWindow + kCityWinHidden) = 1;
  const auto hidden = CityWindowJson();
  Expect(hidden.find("\"city\":null") != std::string::npos && hidden.find("Allowed") == std::string::npos,
         "a lock is not proof the city is visible");
  *At<int>(kVaCityWindow + kCityWinHidden) = 0;
  Expect(CityWindowJson().find("Allowed") != std::string::npos, "visible own city name");
  {
    const int pid = static_cast<int>(GetCurrentProcessId());
    const auto city = GameWindowId("null", CityWindowJson(), "null");
    const auto status = GamePlayerStatusJson(pid);
    Expect(status.find("\"ok\":true") != std::string::npos && status.find("\"turn\":10") != std::string::npos &&
           status.find("\"player_view\":1") != std::string::npos && status.find("\"background\":false") != std::string::npos &&
           status.find("Allowed") == std::string::npos && status.find("lease") == std::string::npos &&
           GameWindowId("null", CityWindowJson(), "null") == city,
           "player status is a minimal read even inside a modal, preserving the window generation");
    Expect(GamePlayerStatusJson(pid + 1).find("wrong_game") != std::string::npos &&
           GamePlayerStatusJson(-1).find("wrong_game") != std::string::npos, "player status requires the current PID");
    auto check = [&](int turn, int id) { return CheckGameTarget(turn, city, id, pid, "close_city"); };
    Expect(check(10, 1).empty(), "current window passes the final guard");
    *At<int>(kVaCityWindow + kCityWinHidden) = 1;
    *At<int>(kVaLockCityWindow) = 0;
    Expect(check(9, 1).find("wrong_game") != std::string::npos, "turn mismatch precedes window check");
    const auto unbound = check(10, 0);
    Expect(unbound.find("stale_dialog") != std::string::npos && unbound.find("target_guard") == std::string::npos,
           "an uncorrelated refusal stays unproven");
    const auto clear = check(10, 1);
    Expect(clear.find("\"target_id\":\"" + city + "\",\"dialog_id\":null") != std::string::npos &&
           clear.find("\"dispatched\":false") != std::string::npos && clear.find("expired_dialog_id") == std::string::npos,
           "the game thread attests only to its own refusal before dispatch");
    *At<int>(kVaCityWindow + kCityWinHidden) = 0;
    *At<int>(kVaLockCityWindow) = 1;
    const auto replaced = check(10, 2);
    const auto reopened = GameWindowId("null", CityWindowJson(), "null");
    Expect(reopened != city && replaced.find("\"dialog_id\":\"" + reopened + "\"") != std::string::npos,
           "even an identical city window has a new generation after closing");
  }
  *At<int>(kVaCityWindow + kCityWinCityIndex) = 1;
  Expect(CityWindowJson() == hidden, "no foreign city via window");
  {
    // A replaced window must never be closed, even during error cleanup.
    // This image has no executable handlers. Run the actual poll paths.
    g_pending.kind = PendingKind::Produce;
    g_produce = {};
    g_produce.visit = CityVisit::Capture(10, Cities()[0]);
    g_produce.city = 0;
    g_produce.stage = ProduceStage::Closing;
    Expect(PollProduce().empty() && g_pending.kind == PendingKind::Produce,
           "nested close poll cannot finish an in-flight exit");
    g_produce.stage = ProduceStage::Changed;
    g_produce.at = GetTickCount() - kProduceStepMs;
    g_produce.answer = R"({"ok":true})";
    Expect(PollProduce().find("game_fault") != std::string::npos && OpenCityWindow() == 1 &&
           g_pending.kind == PendingKind::None, "production success cannot hide a replacement");
    g_pending.kind = PendingKind::Produce;
    g_produce.labor = ResourceDiamond(2, 0, 1, 10, true);
    g_produce.tile_x = 2;
    g_produce.tile_y = 0;
    g_produce.input = LaborInput::Returned;
    g_produce.stage = ProduceStage::Assigned;
    const auto result = PollProduce();
    Expect(result.find(R"("labor_attempt":{"v":2,"city":0,)") != std::string::npos &&
           result.find(R"("turn":10,"x":2,"y":0,"assignment":"entertain")") != std::string::npos &&
           result.find(R"("input":"returned","stage":"city","closed":false)") != std::string::npos &&
           OpenCityWindow() == 1 && g_pending.kind == PendingKind::None,
           "a returned handler with a replaced window is not a verified assignment");
    g_produce = {};
  }
  auto report = ViewJson();
  CivAt(2)->treaties[3] = kTreatyContact | kTreatyEmbassy;
  CivAt(3)->gold = 777777;
  CivAt(3)->researching = 5;
  Expect(report == ViewJson() && report.find("\"text\":\"\"") != std::string::npos,
         "viewer is close-only even with an embassy");

  RefreshShadow();
  Expect(g_own_cities.size() == 1 && g_own_cities.count(10) &&
         g_own_units.size() == 1 && g_own_units.count(10), "only owned entities cached");
  Cities()[1].owner = 4;
  Units()[1].hp_lost = 3;
  Units()[0].hp_lost = 2;
  RefreshShadow();
  Expect(g_events.empty(), "no off-screen transfers or exact damage events");
  Cities()[0].owner = 3;
  std::memcpy(Cities()[0].name, "Forbidden", 10);
  RefreshShadow();
  Expect(g_events.size() == 1 && g_events[0].find("Allowed") != std::string::npos &&
         g_events[0].find("Forbidden") == std::string::npos && g_events[0].find("owner") == std::string::npos,
         "lost event uses only previously visible facts");
  *At<int>(kVaHumanCiv) = 4;
  RefreshShadow();
  Expect(g_events.empty() && !g_own_units.count(10), "observer switch drops old events and roster");
  PushEvent("{}");
  game->turn = 9;
  RefreshShadow();
  Expect(g_events.empty(), "older turn clears newer observations");
  g_base = nullptr;
  g_hash_ok = g_limits_ok = false;
  CheckObservationScope();
  Expect(!g_shadow_ready && g_own_cities.empty() && g_events.empty(), "match exit clears player information");
}

// Only this worker changes its own desktop association. Never switch the
// interactive desktop or create any windows on it.
void TestBackgroundDesktop() {
  const std::wstring suffix = std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64());
  const auto slot = civ2::ParseSlotDirectory(L"D:\\slots\\abcdef012345");
  const auto other = civ2::ParseSlotDirectory(L"D:\\slots\\abcdef012346");
  const auto privateName = civ2::DesktopPrefix(slot) + suffix;
  HDESK owned = CreateDesktopW(privateName.c_str(), nullptr, nullptr, 0,
                              DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS, nullptr);
  Expect(owned && civ2::BackgroundDesktop(slot, owned), "verify private desktop without opening the input desktop");
  Expect(!civ2::BackgroundDesktop(other, owned) && !civ2::BackgroundDesktop(slot, nullptr),
         "reject another slot or an unverifiable desktop");
  if (owned) Expect(CloseDesktop(owned) != FALSE, "release private test desktop");

  HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  if (!input) {
    Expect(!civ2::BackgroundDesktop(), "an unverifiable input desktop cannot accept writes");
    return;
  }
  const auto original = civ2::DesktopName(input);
  CloseDesktop(input);
  if (original == civ2::DesktopName(GetThreadDesktop(GetCurrentThreadId())))
    Expect(!civ2::BackgroundDesktop(), "never write on the input desktop");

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
  TestDirectionImage();
  TestOrderMenu();
  TestPlayerGates();
  if (g_failed) {
    std::cerr << g_failed << " failed\n";
    return 1;
  }
  return 0;
}
