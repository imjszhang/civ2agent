#include "internal.h"
#include "jsonutil.h"

#include <algorithm>

namespace civ2 {
namespace detail {

void* ValidDialog(void* dlg) {
  if (!Readable(dlg, 0x2F4)) return nullptr;
  int buttons = *reinterpret_cast<int*>(static_cast<char*>(dlg) + kDlgNumButtons);
  if (buttons < 0 || buttons > 8) return nullptr;
  return dlg;
}

// The popup on top of the game's popup stack, which the dialog handlers act on.
void* TopPopup() {
  auto** slot = At<void*>(kVaPopup);
  if (!Readable(slot, sizeof(void*))) return nullptr;
  return ValidDialog(*slot);
}

bool NoWait(void* dlg) {
  return (*reinterpret_cast<std::uint32_t*>(static_cast<char*>(dlg) + kDlgFlags) & kDlgNoWait) != 0;
}

// The dialog the game waits on: the topmost popup that runs its own loop.
// Advice popups (no-wait) can sit above it without holding the game.
void* DialogPtr() {
  void* top = TopPopup();
  if (!top || !NoWait(top)) return top;
  auto* count = At<int>(kVaPopupCount);
  auto** stack = At<void*>(kVaPopupStack);
  if (!Readable(count, sizeof(int)) || *count < 1 || *count > 16 || !Readable(stack, 17 * sizeof(void*)))
    return nullptr;
  for (int i = *count; i >= 1; --i) {
    void* dlg = ValidDialog(stack[i]);
    if (dlg && !NoWait(dlg)) return dlg;
  }
  return nullptr;
}

// An advice popup on top that the game does not wait on.
void* NoticePtr() {
  void* top = TopPopup();
  return top && NoWait(top) ? top : nullptr;
}

std::string DialogHeadJson(void* dlg) {
  auto* base = static_cast<char*>(dlg);
  const char* title = *reinterpret_cast<char**>(base + kDlgTitle);
  std::string body;
  auto* line = *reinterpret_cast<char**>(base + kDlgFirstText);
  int lines = 0;
  while (line && lines < 12 && Readable(line, 0x20)) {
    const char* text = *reinterpret_cast<char**>(line + 8);
    body += ReadGameText(text, 240);
    body.push_back('\n');
    line = *reinterpret_cast<char**>(line + 0x1C);
    ++lines;
  }
  return "\"title\":" + JsonString(ReadGameText(title, 120)) + ",\"text\":" + JsonString(body);
}

std::string DialogJson() {
  void* dlg = DialogPtr();
  if (dlg) {
    auto hwnd = reinterpret_cast<UINT_PTR>(DialogWindow(dlg));
    return "{" + DialogHeadJson(dlg) + ",\"window\":" + std::to_string(hwnd) +
           "," + DialogOptionsJson(dlg) + DialogEditsJson(dlg) + "}";
  }
  std::string screen = ModalScreenJson();
  if (!screen.empty()) return screen;
  std::string film = MovieJson();
  if (!film.empty()) return film;
  std::string council = CouncilJson();
  return council.empty() ? "null" : council;
}

// Advice the game shows without waiting for an answer.
std::string NoticeJson() {
  void* dlg = NoticePtr();
  return dlg ? "{" + DialogHeadJson(dlg) + "}" : "null";
}

void CollectMenuLabels(void* dlg, std::string& title, std::vector<std::string>& options) {
  auto* base = static_cast<char*>(dlg);
  const char* title_a = *reinterpret_cast<const char**>(base + kDlgTitle);
  title = ReadGameText(title_a, 120);
  const auto* block = reinterpret_cast<const unsigned char*>(*reinterpret_cast<const char**>(base + 0x25C));
  if (!Readable(block, 16)) block = reinterpret_cast<const unsigned char*>(title_a);
  if (!Readable(block, 16)) return;
  const int span = 0x180;
  if (!Readable(block, span)) return;
  for (int i = 0; i < span;) {
    if (block[i] < 0x81 || block[i] > 0xFE) {
      ++i;
      continue;
    }
    int j = i;
    int cjk = 0;
    bool ok = true;
    while (j < span && block[j] != 0) {
      if (block[j] < 0x80) {
        if (!AllowedMenuByte(block[j])) {
          ok = false;
          break;
        }
        ++j;
        continue;
      }
      if (j + 1 >= span || block[j + 1] < 0x40 || block[j + 1] > 0xFE || block[j + 1] == 0x7F) {
        ok = false;
        break;
      }
      ++cjk;
      j += 2;
    }
    if (ok && j < span && block[j] == 0 && cjk >= 2 && (j - i) <= 40) {
      std::string text = ReadGameText(reinterpret_cast<const char*>(block + i), j - i);
      if (text != title && ContainsCjk(text)) options.push_back(text);
      i = j + 1;
    } else {
      ++i;
    }
  }
}

BOOL CALLBACK FindMenuWindow(HWND hwnd, LPARAM lp) {
  auto* find = reinterpret_cast<MenuFind*>(lp);
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid != GetCurrentProcessId() || !IsWindowVisible(hwnd)) return TRUE;
  char buf[160] = {};
  GetWindowTextA(hwnd, buf, 160);
  if (strcmp(buf, find->title_a) != 0) return TRUE;
  RECT rect{};
  GetWindowRect(hwnd, &rect);
  int area = (rect.right - rect.left) * (rect.bottom - rect.top);
  if (area < 4000 || area > 900 * 700) return TRUE;
  if (!find->hwnd || area < find->best_area) {
    find->hwnd = hwnd;
    find->best_area = area;
  }
  return TRUE;
}

BOOL CALLBACK CollectMenuRows(HWND hwnd, LPARAM lp) {
  auto* rows = reinterpret_cast<MenuRows*>(lp);
  RECT rect{};
  GetWindowRect(hwnd, &rect);
  int height = rect.bottom - rect.top;
  int width = rect.right - rect.left;
  if (height >= 20 && height <= 48 && width >= 80) rows->rows.push_back({rect.top, hwnd});
  return TRUE;
}

std::vector<ListLine> ReadDialogList(void* dlg, int* selected) {
  std::vector<ListLine> lines;
  if (selected) *selected = -1;
  auto* base = static_cast<char*>(dlg);
  const char* head = *reinterpret_cast<const char**>(base + kDlgListHead);
  const char* current = *reinterpret_cast<const char**>(base + kDlgListSelected);
  const char* rec = head;
  while (rec && lines.size() < 64 && Readable(rec, kListNext + sizeof(char*))) {
    const char* text = *reinterpret_cast<const char* const*>(rec + kListText);
    std::string label = CleanListText(ReadGameText(text, 160));
    // Icon rows (the unit stack) store a unit index and draw the picture
    // instead of a caption. An empty caption is not the end of the list.
    if (!label.empty()) {
      if (selected && rec == current) *selected = static_cast<int>(lines.size());
      lines.push_back({rec, *reinterpret_cast<const int*>(rec + kListId), label});
    }
    rec = *reinterpret_cast<const char* const*>(rec + kListNext);
  }
  return lines;
}

std::vector<MenuChoice> BuildMenuChoices(void* dlg, bool* is_list) {
  std::vector<MenuChoice> choices;
  if (is_list) *is_list = false;
  std::string title;
  std::vector<std::string> labels;
  CollectMenuLabels(dlg, title, labels);
  std::vector<ListLine> list = ReadDialogList(dlg, nullptr);
  if (!list.empty()) {
    if (is_list) *is_list = true;
    for (size_t i = 0; i < list.size(); ++i) {
      MenuChoice choice;
      choice.text = list[i].text;
      choice.list_index = static_cast<int>(i);
      choice.list_id = list[i].id;
      choices.push_back(choice);
    }
    labels.clear();
  }
  auto* base = static_cast<char*>(dlg);
  int num_buttons = *reinterpret_cast<int*>(base + kDlgNumButtons);
  std::vector<std::string> button_labels;
  if (num_buttons > 0 && num_buttons <= 6) {
    auto** texts = reinterpret_cast<char**>(base + kDlgButtonTexts);
    for (int i = 0; i < num_buttons; ++i) {
      const char* t = Readable(texts + i, sizeof(char*)) ? texts[i] : nullptr;
      button_labels.push_back(ReadGameText(t, 80));
    }
  }
  std::vector<std::string> line_labels;
  for (const std::string& label : labels) {
    bool is_button = false;
    for (const std::string& button : button_labels) {
      if (label == button) is_button = true;
    }
    if (!is_button) line_labels.push_back(label);
  }
  const char* title_a = *reinterpret_cast<const char**>(base + kDlgTitle);
  MenuFind find{title_a, nullptr, 0};
  EnumWindows(FindMenuWindow, reinterpret_cast<LPARAM>(&find));
  MenuRows rows;
  if (find.hwnd) EnumChildWindows(find.hwnd, CollectMenuRows, reinterpret_cast<LPARAM>(&rows));
  std::sort(rows.rows.begin(), rows.rows.end(), [](const std::pair<int, HWND>& a, const std::pair<int, HWND>& b) {
    if (a.first != b.first) return a.first < b.first;
    RECT ra{}, rb{};
    GetWindowRect(a.second, &ra);
    GetWindowRect(b.second, &rb);
    return ra.left < rb.left;
  });
  std::vector<HWND> lines;
  std::vector<HWND> buttons;
  for (const auto& row : rows.rows) {
    RECT rect{};
    GetWindowRect(row.second, &rect);
    int height = rect.bottom - rect.top;
    if (height <= 32) lines.push_back(row.second);
    else buttons.push_back(row.second);
  }
  std::sort(buttons.begin(), buttons.end(), [](HWND a, HWND b) {
    RECT ra{}, rb{};
    GetWindowRect(a, &ra);
    GetWindowRect(b, &rb);
    return ra.left < rb.left;
  });
  if (list.empty()) {
    int line_count = static_cast<int>(lines.size());
    if (line_count > static_cast<int>(line_labels.size())) line_count = static_cast<int>(line_labels.size());
    for (int i = 0; i < line_count; ++i) {
      MenuChoice choice;
      choice.text = line_labels[i];
      choice.hwnd = lines[i];
      choice.line = true;
      choices.push_back(choice);
    }
  } else if (lines.size() == list.size()) {
    // List rows are real controls laid out column by column, in list order.
    // Posted arrow keys do not move the highlight, so rows are clicked too.
    std::sort(lines.begin(), lines.end(), [](HWND a, HWND b) {
      RECT ra{}, rb{};
      GetWindowRect(a, &ra);
      GetWindowRect(b, &rb);
      if (ra.left != rb.left) return ra.left < rb.left;
      return ra.top < rb.top;
    });
    for (size_t i = 0; i < list.size(); ++i) {
      choices[i].hwnd = lines[i];
      choices[i].line = true;
    }
  }
  // Buttons without a caption in ButtonTexts are the dialog's own OK and
  // Cancel, laid out after the captioned ones.
  static const char* const kUnnamed[] = {"确定", "取消"};
  int bottom = 0;
  for (HWND b : buttons) {
    RECT rect{};
    GetWindowRect(b, &rect);
    bottom = (std::max)(bottom, static_cast<int>(rect.top));
  }
  size_t unnamed = 0;
  for (size_t i = 0; i < buttons.size(); ++i) {
    MenuChoice choice;
    choice.hwnd = buttons[i];
    if (i < button_labels.size()) {
      choice.text = button_labels[i];
    } else {
      RECT rect{};
      GetWindowRect(buttons[i], &rect);
      if (rect.top < bottom - 4 || unnamed >= 2) continue;
      choice.text = kUnnamed[unnamed++];
    }
    choices.push_back(choice);
  }
  return choices;
}

// The city-style pictures have no text rows. Keep the current highlight
// and dispatch only the two standard buttons, without moving the cursor.
static bool CityStyleButtons(char* base, std::vector<MenuChoice>& out) {
  const char* title = *reinterpret_cast<const char**>(base + kDlgTitle);
  if (ReadGameText(title, 120) != "选择城市风格") return false;
  const int* layout = reinterpret_cast<const int*>(base + kDlgButtonLayout);
  if (!((layout[0] == kStdButtonOk && layout[2] == kStdButtonCancel) ||
        (layout[0] == kStdButtonCancel && layout[2] == kStdButtonOk))) return false;
  for (int type : {kStdButtonOk, kStdButtonCancel}) {
    MenuChoice choice;
    choice.text = type == kStdButtonOk ? "确定" : "取消";
    choice.answer = Answer::Button;
    choice.std_type = type;
    choice.control_id = kButtonIdBase + (layout[0] == type ? 0 : 1);
    out.push_back(choice);
  }
  return true;
}

// Rows and buttons straight from the dialog object, in screen order, each
// answered by the handler a click on it would run. Returns false for dialogs
// that need more than one call to answer (checkboxes, two lists) or show
// icon rows; those keep the click path.
bool BuildNativeChoices(void* dlg, std::vector<MenuChoice>& out) {
  auto* base = static_cast<char*>(dlg);
  if (!Readable(base, 0x2F4)) return false;
  auto flags = *reinterpret_cast<std::uint32_t*>(base + kDlgFlags);
  int lines = *reinterpret_cast<int*>(base + kDlgNumLines);
  int items = *reinterpret_cast<int*>(base + kDlgNumListItems);
  int std_buttons = *reinterpret_cast<int*>(base + kDlgNumButtonsStd);
  int custom_buttons = *reinterpret_cast<int*>(base + kDlgNumButtons);
  if ((flags & (kDlgCheckboxes | kDlgTwoLists)) || (lines == 0 && items > 1))
    return std_buttons == 2 && custom_buttons == 0 && CityStyleButtons(base, out);
  if (lines < 0 || std_buttons < 0 || std_buttons > 3 || custom_buttons < 0 || custom_buttons > 6) return false;

  std::vector<MenuChoice> rows;
  if (lines > 0) {
    Answer kind = !(flags & kDlgListbox)        ? Answer::Row
                  : (flags & kDlgSystemListbox) ? Answer::SysListRow
                                                : Answer::ListRow;
    // Radio rows stop at 40; the dialog's own list shows the rows of its page.
    int limit = kind == Answer::Row ? (std::min)(lines, kDlgMaxRows) : 512;
    int page = *reinterpret_cast<int*>(base + kDlgListPage);
    const char* rec = *reinterpret_cast<const char**>(base + kDlgListHead);
    for (int chain = 0; rec && chain < limit && Readable(rec, kListNext + sizeof(char*)); ++chain) {
      if (kind == Answer::Row || *reinterpret_cast<const int*>(rec + kListPage) == page) {
        MenuChoice choice;
        choice.text = CleanListText(ReadGameText(*reinterpret_cast<const char* const*>(rec + kListText), 160));
        choice.list_id = *reinterpret_cast<const int*>(rec + kListId);
        choice.answer = kind;
        choice.row = chain;
        choice.record = rec;
        // Only radio rows are disabled controls; the list box ignores the bit.
        choice.disabled = kind == Answer::Row && (*reinterpret_cast<const std::uint32_t*>(rec + kListFlags) & kListDisabled);
        if (!choice.text.empty()) rows.push_back(choice);
      }
      rec = *reinterpret_cast<const char* const*>(rec + kListNext);
    }
  }

  // Standard buttons (OK, Help, Cancel) come first, then the captioned ones;
  // control ids follow that order, the screen shows them by left edge.
  auto** captions = At<const char*>(kVaPopupCaptions);
  auto** texts = reinterpret_cast<const char**>(base + kDlgButtonTexts);
  std::vector<std::pair<int, MenuChoice>> placed;
  for (int i = 0; i < std_buttons + custom_buttons; ++i) {
    const int* layout = reinterpret_cast<const int*>(base + kDlgButtonLayout + i * 8);
    const char* caption = nullptr;
    if (i < std_buttons) {
      int type = layout[0];
      if (type >= 0 && type <= 2 && Readable(captions + type, sizeof(char*))) caption = captions[type];
    } else {
      caption = texts[i - std_buttons];
    }
    MenuChoice choice;
    choice.text = ReadGameText(caption, 80);
    choice.answer = Answer::Button;
    choice.control_id = kButtonIdBase + i;
    if (i < std_buttons) choice.std_type = layout[0];
    if (!choice.text.empty()) placed.push_back({layout[1], choice});
  }
  std::stable_sort(placed.begin(), placed.end(),
                   [](const auto& a, const auto& b) { return a.first < b.first; });
  out = rows;
  for (const auto& p : placed) out.push_back(p.second);
  return true;
}

// "选择现役部队": several units on one tile. The rows are icon pictures, so
// the caption is empty and only 确定/取消 used to be reported. 确定 then
// activates whichever row was highlighted. Each row's id is the unit index.
bool UnitStackDialog(void* dlg) {
  const char* title = *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgTitle);
  return ReadGameText(title, 120).find("选择现役部队") != std::string::npos;
}

// Cancel, so a wrong stack can be dismissed. 确定 is left out: it commits the
// highlighted row, which is not the unit the caller asked for.
void AppendCancel(void* dlg, std::vector<MenuChoice>& out) {
  auto* base = static_cast<char*>(dlg);
  int std_buttons = *reinterpret_cast<int*>(base + kDlgNumButtonsStd);
  int custom = *reinterpret_cast<int*>(base + kDlgNumButtons);
  if (std_buttons < 0 || std_buttons > 3 || custom < 0 || custom > 6) return;
  auto** captions = At<const char*>(kVaPopupCaptions);
  auto** texts = reinterpret_cast<const char**>(base + kDlgButtonTexts);
  for (int i = 0; i < std_buttons + custom; ++i) {
    const int* layout = reinterpret_cast<const int*>(base + kDlgButtonLayout + i * 8);
    if (!Readable(layout, 8)) return;
    const char* caption = nullptr;
    int std_type = -1;
    if (i < std_buttons) {
      std_type = layout[0];
      if (std_type >= 0 && std_type <= 2 && Readable(captions + std_type, sizeof(char*))) caption = captions[std_type];
    } else if (Readable(texts + (i - std_buttons), sizeof(char*))) {
      caption = texts[i - std_buttons];
    }
    std::string text = ReadGameText(caption, 80);
    if (std_type != kStdButtonCancel && text != "取消") continue;
    MenuChoice choice;
    choice.text = text.empty() ? "取消" : text;
    choice.answer = Answer::Button;
    choice.control_id = kButtonIdBase + i;
    choice.std_type = std_type;
    out.push_back(choice);
    return;
  }
}

bool BuildUnitStackChoices(void* dlg, std::vector<MenuChoice>& out) {
  if (!UnitStackDialog(dlg)) return false;
  auto* base = static_cast<char*>(dlg);
  if (!Readable(base, 0x2F4)) return false;
  int total = 0;
  if (MatchLive()) {
    total = G()->total_units;
    if (total < 0 || total > kUnitSlots) total = 0;
  }
  const char* rec = *reinterpret_cast<const char**>(base + kDlgListHead);
  for (int n = 0; rec && n < 64 && Readable(rec, kListNext + sizeof(char*)); ++n) {
    int id = *reinterpret_cast<const int*>(rec + kListId);
    MenuChoice choice;
    choice.record = rec;
    choice.list_id = id;
    choice.row = n;
    choice.answer = Answer::ListRow;
    if (id >= 0 && id < total && Units()[id].id != 0) {
      choice.text = UnitTypeName(id) + " #" + std::to_string(id);
      choice.list_id = id;
    } else {
      choice.text = CleanListText(ReadGameText(*reinterpret_cast<const char* const*>(rec + kListText), 160));
    }
    if (!choice.text.empty()) out.push_back(choice);
    rec = *reinterpret_cast<const char* const*>(rec + kListNext);
  }
  if (out.empty()) return false;
  AppendCancel(dlg, out);
  return true;
}

// The options that act respond picks from, so an index read from a report
// is valid when answering the same dialog.
DialogChoices ChoicesFor(void* dlg) {
  DialogChoices out;
  if (BuildUnitStackChoices(dlg, out.choices) || BuildNativeChoices(dlg, out.choices)) {
    out.native = true;
    const char* current = *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgListSelected);
    for (size_t i = 0; i < out.choices.size(); ++i) {
      if (out.choices[i].answer == Answer::Button) continue;
      out.is_list = true;
      if (out.choices[i].record == current) out.default_index = static_cast<int>(i);
    }
    return out;
  }
  out.choices = BuildMenuChoices(dlg, &out.is_list);
  if (out.is_list) ReadDialogList(dlg, &out.default_index);
  return out;
}

// The list box control of the dialog's current page, for system list boxes.
HWND SysListWindow(void* dlg) {
  auto* base = static_cast<char*>(dlg);
  int page = *reinterpret_cast<int*>(base + kDlgListPage);
  if (page < 0 || page > 1) return nullptr;
  const char* control = *reinterpret_cast<const char* const*>(base + kDlgSysListControls + page * 4);
  if (!Readable(control, kControlHwnd + sizeof(HWND))) return nullptr;
  HWND hwnd = *reinterpret_cast<const HWND*>(control + kControlHwnd);
  return IsWindow(hwnd) ? hwnd : nullptr;
}

// Runs on the game thread inside the dialog's own loop, so the handler does
// what a click would and the game closes the dialog itself.
std::string AnswerNative(void* dlg, const MenuChoice& choice, const std::string& head) {
  // The handlers act on the top popup; an advice popup above would take it.
  if (TopPopup() != dlg) return ErrJson("no_dialog", "对话框上面盖着建议框，稍后再试");
  auto* base = static_cast<char*>(dlg);
  auto flags = *reinterpret_cast<std::uint32_t*>(base + kDlgFlags);
  if ((flags & (kDlgCreated | kDlgCreatedParts)) != (kDlgCreated | kDlgCreatedParts) ||
      !Readable(*reinterpret_cast<void**>(base), 0xD8))
    return ErrJson("no_dialog", "对话框还没画出来，稍后再试");
  if (flags & kDlgClosing) return ErrJson("no_dialog", "对话框正在关闭");
  if (choice.disabled) return ErrJson("illegal", "这一行不可选");
  int fault = 0;
  switch (choice.answer) {
    case Answer::Button:
      fault = SehDlgButton(choice.control_id);
      break;
    case Answer::Row:
      fault = SehDlgChooseRow(choice.row);
      break;
    case Answer::ListRow:
      fault = SehDlgSelectRow(dlg, choice.record);
      break;
    case Answer::SysListRow: {
      HWND list = SysListWindow(dlg);
      if (!list) return ErrJson("no_dialog", "找不到列表控件");
      const char* text = *reinterpret_cast<const char* const*>(choice.record + kListText);
      LRESULT at = SendMessageA(list, LB_FINDSTRINGEXACT, static_cast<WPARAM>(-1), reinterpret_cast<LPARAM>(text));
      if (at == LB_ERR) return ErrJson("illegal", "列表里没有这一行");
      SendMessageA(list, LB_SETCURSEL, static_cast<WPARAM>(at), 0);
      fault = SehDlgSysListDone();
      break;
    }
    default:
      return ErrJson("illegal", "这个选项不能直接应答");
  }
  if (fault) return ErrJson("game_fault", "对话框处理函数异常");
  return OkJson(head + ",\"via\":\"game\"");
}

// Current text of the dialog's edit boxes (city name, leader name).
std::string DialogEditsJson(void* dlg) {
  auto* base = static_cast<char*>(dlg);
  int edits = *reinterpret_cast<int*>(base + kDlgNumEdits);
  auto flags = *reinterpret_cast<std::uint32_t*>(base + kDlgFlags);
  if (edits <= 0 || edits > 8 || !(flags & kDlgCreatedParts)) return {};
  const char* controls = *reinterpret_cast<const char* const*>(base + kDlgEditControls);
  if (!Readable(controls, edits * kEditControlStride)) return {};
  std::string out = ",\"edits\":[";
  for (int i = 0; i < edits; ++i) {
    HWND hwnd = *reinterpret_cast<const HWND*>(controls + i * kEditControlStride + kControlHwnd);
    char buf[256] = {};
    if (IsWindow(hwnd)) GetWindowTextA(hwnd, buf, sizeof(buf));
    if (i) out += ',';
    out += "{\"index\":" + std::to_string(i) + ",\"text\":" + JsonString(ReadGameText(buf, sizeof(buf) - 1)) + "}";
  }
  return out + "]";
}

// The research chooser. Its list rows are technologies; 确定 commits whichever
// row is highlighted, which starts as the first row. Reporting 确定 beside the
// technologies makes an agent lock the default by pressing it.
bool ResearchDialog(void* dlg) {
  const char* title = *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgTitle);
  return ReadGameText(title, 120).find("专心研究") != std::string::npos;
}

std::string DialogOptionsJson(void* dlg) {
  DialogChoices dc = ChoicesFor(dlg);
  bool research = ResearchDialog(dlg);
  std::string out = std::string("\"kind\":") + JsonString(dc.is_list ? "list" : "controls");
  // The row highlighted when the dialog opened. On the research chooser this
  // is the row index among technologies, and selected follows later choices.
  if (dc.is_list) out += ",\"default\":" + std::to_string(dc.default_index);
  if (research) out += ",\"selected\":" + std::to_string(dc.default_index);
  // game: respond calls the dialog's own handler; mouse: it clicks.
  out += std::string(",\"via\":") + JsonString(dc.native ? "game" : "mouse");
  out += ",\"options\":[";
  bool first = true;
  int shown = 0;
  for (const MenuChoice& c : dc.choices) {
    if (research && c.answer == Answer::Button) continue;
    if (!first) out += ',';
    first = false;
    out += std::string("{\"index\":") + std::to_string(shown++) + ",\"text\":" + JsonString(c.text);
    if (c.record || c.list_id >= 0) out += ",\"id\":" + std::to_string(c.list_id);
    if (c.disabled) out += ",\"disabled\":true";
    out += "}";
  }
  out += "]";
  if (research) {
    out += ",\"buttons\":[";
    bool button = true;
    for (const MenuChoice& c : dc.choices) {
      if (c.answer != Answer::Button) continue;
      if (!button) out += ',';
      button = false;
      out += JsonString(c.text);
    }
    out += "]";
  }
  return out;
}

std::string LeaseJson() {
  LeaseView view = TheLease().View(static_cast<std::int64_t>(GetTickCount64()));
  if (!view.held) return "null";
  return std::string("{\"client\":") + JsonString(view.client) + ",\"idle_s\":" + std::to_string(view.idle_s) + "}";
}

// The dialog on screen (null when there is none), in a match or not, and the
// city and tax windows and advice when shown.
std::string DialogStateJson() {
  bool live = MatchLive();
  const auto city = live ? CityWindowJson() : "null", tax = live ? TaxWindowJson() : "null";
  const auto dialog = DialogJson();
  return OkJson(std::string("\"in_game\":") + (live ? "true" : "false") +
                (live ? ",\"turn\":" + std::to_string(G()->turn) : "") +
                ",\"city_window\":" + city + ",\"tax_window\":" + tax + ",\"notice\":" + NoticeJson() +
                ",\"dialog\":" + dialog + ",\"lease\":" + LeaseJson() + GameWindowFields(dialog, city, tax));
}

// Types into the dialog's edit boxes, in order, as a player would before
// pressing OK. Every text is checked first, so a refusal leaves all boxes as
// they were. Each box keeps its own length limit; a mismatch on read-back is
// refused.
std::string SetDialogEdits(void* dlg, const std::vector<std::string>& utf8) {
  auto* base = static_cast<char*>(dlg);
  int edits = *reinterpret_cast<int*>(base + kDlgNumEdits);
  auto flags = *reinterpret_cast<std::uint32_t*>(base + kDlgFlags);
  if (edits <= 0 || edits > 8 || !(flags & kDlgCreatedParts)) return ErrJson("illegal", "这个对话框没有输入框");
  if (utf8.empty() || static_cast<int>(utf8.size()) > edits)
    return ErrJson("illegal", "这个对话框只有 " + std::to_string(edits) + " 个输入框");
  const char* controls = *reinterpret_cast<const char* const*>(base + kDlgEditControls);
  if (!Readable(controls, static_cast<int>(utf8.size()) * kEditControlStride))
    return ErrJson("no_dialog", "输入框还没画出来，稍后再试");
  std::vector<std::pair<HWND, std::string>> typed;
  for (size_t i = 0; i < utf8.size(); ++i) {
    const char* control = controls + i * kEditControlStride;
    HWND hwnd = *reinterpret_cast<const HWND*>(control + kControlHwnd);
    if (!IsWindow(hwnd)) return ErrJson("no_dialog", "输入框还没画出来，稍后再试");
    std::string text;
    if (!ToGameText(utf8[i], text)) return ErrJson("illegal", "输入的文字里有游戏不支持的字符");
    // Typing stops at the box's limit (15 bytes for a city name), but
    // WM_SETTEXT does not, and the game copies the text unbounded into its
    // own buffer. Hold it to what a player could type.
    auto limit = static_cast<size_t>(SendMessageA(hwnd, EM_GETLIMITTEXT, 0, 0));
    if (text.size() > limit)
      return ErrJson("illegal", "输入框最多 " + std::to_string(limit) + " 字节（一个汉字 2 字节）");
    for (unsigned char c : text) {
      if (c < 0x20) return ErrJson("illegal", "输入框不接受控制字符");
    }
    if (!EditAccepts(control, text)) return ErrJson("illegal", "输入框不接受其中的字符");
    typed.push_back({hwnd, text});
  }
  for (const auto& [hwnd, text] : typed) {
    SendMessageA(hwnd, WM_SETTEXT, 0, reinterpret_cast<LPARAM>(text.c_str()));
    char back[256] = {};
    GetWindowTextA(hwnd, back, sizeof(back));
    if (text != back) return ErrJson("illegal", "输入框放不下这段文字");
  }
  return {};
}

// Most dialogs are answered through the game's own handler for the chosen
// control. The rest (checkboxes, icon rows) have real controls that ignore
// posted mouse messages; for those the caller gets screen coordinates and
// clicks with the real cursor. Rows take a double click, which selects and
// confirms.
std::string ClickMenuOption(int index, const std::string& text, const std::vector<std::string>* edits) {
  void* dlg = DialogPtr();
  if (!dlg) {
    ModalKind screen = CurrentModal();
    if (screen == ModalKind::None) return ErrJson("no_dialog", "没有打开的界面");
    if (edits && !edits->empty()) return ErrJson("illegal", "这个窗口没有输入框");
    bool close = text.empty() ? index == 0 : text == "关闭";
    if (!close) return ErrJson("illegal", "这个窗口只有「关闭」");
    return CloseModalScreen(screen);
  }
  std::vector<MenuChoice> choices = ChoicesFor(dlg).choices;
  if (!text.empty()) {
    index = -1;
    for (size_t i = 0; i < choices.size(); ++i) {
      if (choices[i].text == text) {
        index = static_cast<int>(i);
        break;
      }
    }
    if (index < 0) return ErrJson("illegal", "界面上没有这个选项");
  }
  if (index < 0 || index >= static_cast<int>(choices.size())) return ErrJson("illegal", "选项下标超出范围");
  const MenuChoice& choice = choices[index];
  std::string head = std::string("\"index\":") + std::to_string(index) + ",\"text\":" + JsonString(choice.text);
  // Research: a technology only moves the highlight. 确定 commits that row.
  // Pressing 确定 by itself still commits whatever was already highlighted.
  if (ResearchDialog(dlg) && choice.answer == Answer::ListRow) {
    if (choice.disabled) return ErrJson("illegal", "这一行不可选");
    *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgListSelected) = choice.record;
    return OkJson(head + ",\"via\":\"game\",\"selected\":true");
  }
  if (ResearchDialog(dlg) && choice.answer == Answer::Button && choice.std_type == kStdButtonOk) {
    const char* rec = *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgListSelected);
    if (!rec) return ErrJson("illegal", "还没有选中科技，先点科技名再确定");
    if (SehDlgSelectRow(dlg, rec)) return ErrJson("game_fault", "对话框处理函数异常");
    return OkJson(head + ",\"via\":\"game\"");
  }
  if (edits) {
    if (choice.disabled) return ErrJson("illegal", "这一行不可选");
    std::string refused = SetDialogEdits(dlg, *edits);
    if (!refused.empty()) return refused;
  }
  if (choice.answer != Answer::Legacy) return AnswerNative(dlg, choice, head);
  if (choice.list_index >= 0 && !choice.hwnd) {
    // Without row controls (not drawn yet, or a scrolling list) only the row
    // highlighted at open can be confirmed: Enter takes the live highlight,
    // and the list's recorded row is where it started.
    HWND hwnd = DialogWindow(dlg);
    if (!hwnd) return ErrJson("no_dialog", "找不到对话框窗口");
    int start = -1;
    ReadDialogList(dlg, &start);
    if (choice.list_index != (start < 0 ? 0 : start))
      return ErrJson("illegal", "找不到这一行的控件，只能确认默认行；稍后重新读取 menu 再试");
    PostKey(hwnd, VK_RETURN);
    return OkJson(head + ",\"via\":\"keys\"");
  }
  if (!choice.hwnd || !IsWindow(choice.hwnd)) return ErrJson("no_dialog", "找不到选项控件");
  RECT rect{};
  GetWindowRect(choice.hwnd, &rect);
  HWND top = GetAncestor(choice.hwnd, GA_ROOT);
  return OkJson(head + ",\"click\":{\"x\":" + std::to_string((rect.left + rect.right) / 2) +
                ",\"y\":" + std::to_string((rect.top + rect.bottom) / 2) +
                ",\"hwnd\":" + std::to_string(reinterpret_cast<std::uintptr_t>(top)) +
                ",\"repeats\":" + (choice.line ? "2" : "1") + "}");
}
}  // namespace detail
}  // namespace civ2
