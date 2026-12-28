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

// The checkbox array is allocated by the popup builder. The game reads
// each live value here when OK is pressed, not from the original row flags.
static char* CheckControl(char* base, int row) {
  if (row < 0 || row >= *reinterpret_cast<int*>(base + kDlgNumLines) || row >= kDlgMaxRows) return nullptr;
  char* controls = *reinterpret_cast<char**>(base + kDlgCheckControls);
  if (!Readable(controls, (row + 1) * kCheckStride)) return nullptr;
  return controls + row * kCheckStride;
}

static bool BuildIcons(char* base, int count, std::vector<MenuChoice>& out) {
  if (count < 2 || count > kDlgMaxRows) return false;
  const char* icon = *reinterpret_cast<const char**>(base + kDlgIconHead);
  std::vector<MenuChoice> icons;
  for (int n = 0; n < count; ++n) {
    if (!Readable(icon, kListNext + sizeof(char*))) return false;
    MenuChoice choice;
    choice.answer = Answer::Icon;
    choice.record = icon;
    choice.control_id = kDlgIconIdBase + n;
    choice.list_id = *reinterpret_cast<const int*>(icon);
    choice.text = "图标 " + std::to_string(n + 1);
    icons.push_back(choice);
    icon = *reinterpret_cast<const char* const*>(icon + kListNext);
  }
  if (icon) return false;
  out.insert(out.end(), icons.begin(), icons.end());
  return true;
}

// Keep the two existing indices on the city-style page. Confirming the
// highlighted style must also work while picture controls are being created.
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

// Collect only controls whose records and handlers can be identified.
bool BuildNativeChoices(void* dlg, std::vector<MenuChoice>& out) {
  auto* base = static_cast<char*>(dlg);
  if (!Readable(base, 0x2F4)) return false;
  auto flags = *reinterpret_cast<std::uint32_t*>(base + kDlgFlags);
  int lines = *reinterpret_cast<int*>(base + kDlgNumLines);
  int items = *reinterpret_cast<int*>(base + kDlgNumListItems);
  int std_buttons = *reinterpret_cast<int*>(base + kDlgNumButtonsStd);
  int custom_buttons = *reinterpret_cast<int*>(base + kDlgNumButtons);
  if (lines < 0 || items < 0 || std_buttons < 0 || std_buttons > 3 || custom_buttons < 0 || custom_buttons > 6) return false;
  const bool checks = (flags & kDlgCheckboxes) != 0;
  const bool dual = (flags & kDlgTwoLists) != 0;
  if ((checks && (lines > kDlgMaxRows || dual || (flags & kDlgListbox))) ||
      (dual && !(flags & kDlgListbox))) return false;
  std::vector<MenuChoice> rows;
  if (lines == 0 && items > 1) {
    if (std_buttons == 2 && custom_buttons == 0 && CityStyleButtons(base, out)) {
      BuildIcons(base, items, out);
      return true;
    }
    if (!BuildIcons(base, items, rows)) return false;
  }
  if (lines > 0) {
    Answer kind = Answer::Row;
    if (checks) kind = Answer::Check;
    else if (dual) kind = Answer::DualRow;
    else if (flags & kDlgListbox) kind = flags & kDlgSystemListbox ? Answer::SysListRow : Answer::ListRow;
    // Radio rows stop at 40; the dialog's own list shows the rows of its page.
    int limit = kind == Answer::Row ? (std::min)(lines, kDlgMaxRows) : 512;
    int page = *reinterpret_cast<int*>(base + kDlgListPage);
    const char* rec = *reinterpret_cast<const char**>(base + kDlgListHead);
    for (int chain = 0; rec && chain < limit && Readable(rec, kListNext + sizeof(char*)); ++chain) {
      const int group = *reinterpret_cast<const int*>(rec + kListPage);
      if (dual && (group < 0 || group > 1)) return false;
      if (checks || dual || kind == Answer::Row || group == page) {
        MenuChoice choice;
        choice.text = CleanListText(ReadGameText(*reinterpret_cast<const char* const*>(rec + kListText), 160));
        choice.list_id = *reinterpret_cast<const int*>(rec + kListId);
        choice.answer = kind;
        choice.row = chain;
        choice.record = rec;
        if (dual) choice.page = group;
        if (checks) {
          auto* control = CheckControl(base, chain);
          if (!control) return false;
          choice.checked = *reinterpret_cast<const int*>(control + kCheckValue) != 0;
        }
        choice.disabled = (checks || kind == Answer::Row) &&
                          (*reinterpret_cast<const std::uint32_t*>(rec + kListFlags) & kListDisabled);
        if (!choice.text.empty()) rows.push_back(choice);
      }
      rec = *reinterpret_cast<const char* const*>(rec + kListNext);
    }
  }

  if ((checks || dual) && static_cast<int>(rows.size()) != lines) return false;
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
  return !out.empty();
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
    choice.row = n;
    choice.answer = Answer::ListRow;
    if (OwnUnitSlot(Units(), total, Human(), id)) {
      // Option numbers are local to this dialog. The native slot is
      // separate routing metadata, never embedded in the display string.
      choice.text = UnitTypeName(id) + " (" + std::to_string(n + 1) + ")";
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
      const char* selected = out.choices[i].answer == Answer::Icon
          ? *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgIconSelected) : current;
      if (out.choices[i].record == selected) out.default_index = static_cast<int>(i);
    }
    return out;
  }
  out.choices.clear();
  return out;
}

static bool OwnedControl(void* dlg, HWND hwnd) {
  HWND parent = DialogWindow(dlg);
  DWORD owner = 0;
  return parent && hwnd && IsChild(parent, hwnd) && GetWindowThreadProcessId(hwnd, &owner) == GetCurrentThreadId() &&
         owner == GetCurrentProcessId();
}

static bool SamePopup(void* dlg) {
  return TopPopup() == dlg && DialogPtr() == dlg && Readable(dlg, kDlgFlags + sizeof(std::uint32_t)) &&
         !(*reinterpret_cast<std::uint32_t*>(static_cast<char*>(dlg) + kDlgFlags) & kDlgClosing);
}

static bool SelectedRow(void* dlg, const MenuChoice& choice) {
  return SamePopup(dlg) && Readable(dlg, kDlgListSelected + sizeof(char*)) &&
         *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgListSelected) == choice.record;
}

// Resolve and validate a system row before changing the active page. The
// game reads this control by caption, so repeated labels in the same list
// cannot be disambiguated safely, even when given a protocol index.
static std::string PickSystemRow(void* dlg, const MenuChoice& choice, const std::string& head) {
  auto* base = static_cast<char*>(dlg);
  const bool dual = choice.answer == Answer::DualRow;
  const int page = dual ? choice.page : *reinterpret_cast<int*>(base + kDlgListPage);
  if (page < 0 || page > 1) return ErrJson("unsupported", "无法确认系统列表");
  const char* control = *reinterpret_cast<const char* const*>(base + kDlgSysListControls + page * 4);
  if (!Readable(control, kControlHwnd + sizeof(HWND))) return ErrJson("no_dialog", "找不到列表控件");
  HWND list = *reinterpret_cast<const HWND*>(control + kControlHwnd);
  if (!OwnedControl(dlg, list) || !IsWindowEnabled(list)) return ErrJson("no_dialog", "列表控件不可操作");
  const char* text = *reinterpret_cast<const char* const*>(choice.record + kListText);
  const LPARAM label = reinterpret_cast<LPARAM>(text);
  LRESULT at = SendMessageA(list, LB_FINDSTRINGEXACT, static_cast<WPARAM>(-1), label);
  if (at == LB_ERR || SendMessageA(list, LB_FINDSTRINGEXACT, static_cast<WPARAM>(at), label) != at)
    return ErrJson("unsupported", "系统列表无法唯一定位这一行");
  const auto same_list = [&] {
    return SamePopup(dlg) && OwnedControl(dlg, list) && IsWindowEnabled(list) &&
           *reinterpret_cast<const char* const*>(base + kDlgSysListControls + page * 4) == control &&
           Readable(control, kControlHwnd + sizeof(HWND)) &&
           *reinterpret_cast<const HWND*>(control + kControlHwnd) == list;
  };
  if (!same_list()) return ErrJson("stale_dialog", "列表控件已变化");
  if (dual && SehDlgPickList(dlg, page)) return UnconfirmedJson("列表切换未确认");
  if (!same_list() || *reinterpret_cast<int*>(base + kDlgListPage) != page ||
      SendMessageA(list, LB_FINDSTRINGEXACT, static_cast<WPARAM>(-1), label) != at ||
      !same_list() || SendMessageA(list, LB_SETCURSEL, static_cast<WPARAM>(at), 0) != at ||
      !same_list() || SendMessageA(list, LB_GETCURSEL, 0, 0) != at || !same_list() || SehDlgSysListDone())
    return UnconfirmedJson("系统列表选择未确认");
  return OkJson(head + ",\"via\":\"game\"");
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
    case Answer::Check: {
      auto* control = CheckControl(base, choice.row);
      if (!control) return ErrJson("no_dialog", "找不到复选框");
      HWND box = *reinterpret_cast<HWND*>(control + kControlHwnd);
      if (!OwnedControl(dlg, box) || !IsWindowEnabled(box))
        return ErrJson("illegal", "复选框未就绪或不可选");
      const bool checked = *reinterpret_cast<int*>(control + kCheckValue) != 0;
      if (checked != choice.checked) return ErrJson("stale_dialog", "复选框状态已变");
      if (SehDlgSetCheck(control, !checked)) return UnconfirmedJson("复选框切换未确认");
      InvalidateRect(box, nullptr, FALSE);
      return OkJson(head + ",\"via\":\"game\",\"checked\":" + (checked ? "false" : "true"));
    }
    case Answer::Icon:
      if (SehDlgIcon(choice.control_id)) return UnconfirmedJson("图标选择未确认");
      if (DialogPtr() == dlg && !(*reinterpret_cast<std::uint32_t*>(base + kDlgFlags) & kDlgClosing))
        return OkJson(head + ",\"via\":\"game\",\"selected\":true");
      break;
    case Answer::DualRow: {
      if (choice.page < 0 || choice.page > 1) return ErrJson("unsupported", "无法确认列表");
      if (!Readable(choice.record, kListNext + sizeof(char*)) ||
          *reinterpret_cast<const int*>(choice.record + kListPage) != choice.page)
        return ErrJson("stale_dialog", "选项所在列表已变化");
      if (flags & kDlgSystemListbox) return PickSystemRow(dlg, choice, head);
      if (SehDlgPickList(dlg, choice.page)) return UnconfirmedJson("列表切换未确认");
      if (!SamePopup(dlg) || *reinterpret_cast<int*>(base + kDlgListPage) != choice.page ||
          SehDlgHighlight(dlg, choice.record) || !SelectedRow(dlg, choice)) return UnconfirmedJson("列表选择未确认");
      return OkJson(head + ",\"via\":\"game\",\"selected\":true,\"list\":" + std::to_string(choice.page));
    }
    case Answer::Button:
      fault = SehDlgButton(choice.control_id);
      break;
    case Answer::Row:
      fault = SehDlgChooseRow(choice.row);
      break;
    case Answer::ListRow:
      fault = SehDlgSelectRow(dlg, choice.record);
      break;
    case Answer::SysListRow:
      return PickSystemRow(dlg, choice, head);
    default:
      return ErrJson("unsupported", "这个选项不能直接应答");
  }
  if (fault) return UnconfirmedJson("对话框处理函数异常");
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
    if (OwnedControl(dlg, hwnd)) GetWindowTextA(hwnd, buf, sizeof(buf));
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
  const bool stack = UnitStackDialog(dlg);
  std::string out = std::string("\"kind\":") + JsonString(dc.is_list ? "list" : "controls");
  // The row highlighted when the dialog opened. On the research chooser this
  // is the row index among technologies, and selected follows later choices.
  if (dc.is_list) out += ",\"default\":" + std::to_string(dc.default_index);
  if (research || std::any_of(dc.choices.begin(), dc.choices.end(), [](const MenuChoice& c) {
        return c.answer == Answer::Icon || c.answer == Answer::DualRow;
      })) out += ",\"selected\":" + std::to_string(dc.default_index);
  out += std::string(",\"via\":") + JsonString(dc.native ? "game" : "unsupported");
  out += ",\"options\":[";
  bool first = true;
  int shown = 0;
  for (const MenuChoice& c : dc.choices) {
    if (research && c.answer == Answer::Button) continue;
    if (!first) out += ',';
    first = false;
    out += std::string("{\"index\":") + std::to_string(shown++) + ",\"text\":" + JsonString(c.text);
    if ((c.record || c.list_id >= 0) &&
        (!stack || (MatchLive() && OwnUnitSlot(Units(), G()->total_units, Human(), c.list_id))))
      out += ",\"id\":" + std::to_string(c.list_id);
    if (c.answer == Answer::Check) out += std::string(",\"checked\":") + (c.checked ? "true" : "false");
    if (c.answer == Answer::Icon) out += ",\"icon\":true";
    if (c.page >= 0) out += ",\"list\":" + std::to_string(c.page);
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
    if (!SamePopup(dlg) || !OwnedControl(dlg, hwnd) || !IsWindowEnabled(hwnd)) return ErrJson("no_dialog", "输入框还没画出来，稍后再试");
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
  for (size_t i = 0; i < typed.size(); ++i) {
    HWND hwnd = typed[i].first;
    const auto& text = typed[i].second;
    auto same_edit = [&] {
      return SamePopup(dlg) && OwnedControl(dlg, hwnd) && IsWindowEnabled(hwnd) &&
             *reinterpret_cast<const char* const*>(base + kDlgEditControls) == controls &&
             Readable(controls, (i + 1) * kEditControlStride) &&
             *reinterpret_cast<const HWND*>(controls + i * kEditControlStride + kControlHwnd) == hwnd;
    };
    if (!same_edit() || !SendMessageA(hwnd, WM_SETTEXT, 0, reinterpret_cast<LPARAM>(text.c_str())) || !same_edit())
      return UnconfirmedJson("输入控件发生变化，未继续提交");
    char back[256] = {};
    GetWindowTextA(hwnd, back, sizeof(back));
    if (text != back || !same_edit()) return UnconfirmedJson("输入内容未确认，请检查当前窗口");
  }
  return {};
}

// Unknown layouts fail before edits or dispatch. No desktop input fallback.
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
  auto listed = ChoicesFor(dlg);
  if (!listed.native) return ErrJson("unsupported", "无法确认当前对话框的控件，未执行操作");
  const auto& choices = listed.choices;
  if (!text.empty()) {
    index = -1;
    for (size_t i = 0; i < choices.size(); ++i) {
      if (choices[i].text == text) {
        if (index >= 0) return ErrJson("illegal", "选项名称重复，请指定选项编号");
        index = static_cast<int>(i);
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
    if (!SamePopup(dlg)) return ErrJson("no_dialog", "科研选择窗口已变化");
    if (SehDlgHighlight(dlg, choice.record) || !SelectedRow(dlg, choice))
      return UnconfirmedJson("科研选项高亮未确认");
    return OkJson(head + ",\"via\":\"game\",\"selected\":true");
  }
  if (ResearchDialog(dlg) && choice.answer == Answer::Button && choice.std_type == kStdButtonOk) {
    const char* rec = *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgListSelected);
    bool selectable = false;
    for (const auto& row : choices)
      if (row.answer == Answer::ListRow && rec && row.record == rec && !row.disabled) selectable = true;
    if (!SamePopup(dlg) || !selectable || choice.disabled)
      return ErrJson("illegal", "还没有选中可用科技，先点科技名再确定");
    if (SehDlgSelectRow(dlg, rec)) return UnconfirmedJson("对话框处理函数异常");
    return OkJson(head + ",\"via\":\"game\"");
  }
  if (edits) {
    if (choice.disabled) return ErrJson("illegal", "这一行不可选");
    std::string refused = SetDialogEdits(dlg, *edits);
    if (!refused.empty()) return refused;
  }
  return AnswerNative(dlg, choice, head);
}
}  // namespace detail
}  // namespace civ2
