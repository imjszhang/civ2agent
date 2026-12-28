#include "internal.h"
#include "jsonutil.h"

namespace civ2 {
namespace detail {

// Resolve from the game's live owner (TCityWindow, TMapWindow, or
// TDialogWindow.GraphicsInfo). No title matching, HWND caching or area ranking.
static HWND OwnedWindow(const void* info) {
  if (!g_hash_ok || !info || !Readable(info, kWindowStructure + sizeof(void*))) return nullptr;
  auto* object = *reinterpret_cast<char* const*>(static_cast<const char*>(info) + kWindowStructure);
  if (!Readable(object, kWindowHwnd + sizeof(HWND))) return nullptr;
  HWND window = *reinterpret_cast<HWND*>(object + kWindowHwnd);
  DWORD pid = 0;
  if (!window || GetWindowThreadProcessId(window, &pid) != GetCurrentThreadId() ||
      pid != GetCurrentProcessId() || !IsWindowVisible(window)) return nullptr;
  return window;
}

HWND PediaWindow() {
  return OwnedWindow(At<char>(kVaPediaWindow) + kGraphicsWindowInfo);
}

HWND DialogWindow(void* dlg) {
  if (!Readable(dlg, sizeof(void*))) return nullptr;
  auto* graphics = *static_cast<char**>(dlg);
  return Readable(graphics, kGraphicsWindowInfo + sizeof(void*)) ?
      OwnedWindow(graphics + kGraphicsWindowInfo) : nullptr;
}

bool PostKey(HWND hwnd, UINT vk) {
  UINT scan = MapVirtualKeyA(vk, MAPVK_VK_TO_VSC);
  LPARAM down = 1 | (static_cast<LPARAM>(scan) << 16);
  LPARAM up = down | (1u << 30) | (1u << 31);
  if (!PostMessageA(hwnd, WM_KEYDOWN, vk, down)) return false;
  const bool written = (vk != VK_RETURN && vk != VK_SPACE) || PostMessageA(hwnd, WM_CHAR, vk, down);
  return PostMessageA(hwnd, WM_KEYUP, vk, up) && written;
}

HWND MainWindow() {
  auto main = OwnedWindow(At<char>(kVaMainWindowInfo));
  return main && GetMenu(main) ? main : nullptr;
}

static HWND GameChild(std::uint32_t address) {
  auto main = MainWindow();
  auto window = OwnedWindow(At<char>(address + kGraphicsWindowInfo));
  return main && window && IsChild(main, window) && IsWindowEnabled(window) ? window : nullptr;
}

HWND CityWindow() { return GameChild(kVaCityWindow); }

HWND MapWindow() { return GameChild(kVaMapWindow); }

// The film window created for a wonder. Stale after the window is destroyed.
// The startup handle stays hidden, so visibility is required. Its procedure
// does not handle mouse buttons.
HWND MovieWindow() {
  auto** slot = At<HWND>(kVaMovieWindow);
  if (!Readable(slot, sizeof(HWND))) return nullptr;
  HWND hwnd = *slot;
  DWORD pid = 0;
  if (!hwnd || GetWindowThreadProcessId(hwnd, &pid) != GetCurrentThreadId() ||
      pid != GetCurrentProcessId() || !IsWindowVisible(hwnd)) return nullptr;
  wchar_t cls[32] = {};
  if (GetClassNameW(hwnd, cls, 32) == 0 || wcscmp(cls, L"MSMMWindow") != 0) return nullptr;
  return hwnd;
}

MenuCommand FindCommand(const wchar_t* shortcut) {
  MenuCommand found;
  HWND main = MainWindow();
  HMENU bar = main ? GetMenu(main) : nullptr;
  if (!bar || !IsWindowEnabled(main)) return {};
  const int top = GetMenuItemCount(bar);
  for (int i = 0; i < top; ++i) {
    HMENU sub = GetSubMenu(bar, i);
    if (!sub) continue;
    const UINT parent = GetMenuState(bar, i, MF_BYPOSITION);
    if (parent == UINT(-1)) return {};
    const int count = GetMenuItemCount(sub);
    for (int j = 0; j < count; ++j) {
      wchar_t caption[128] = {};
      const int n = GetMenuStringW(sub, j, caption, 128, MF_BYPOSITION);
      if (n <= 0 || n >= 127) continue;
      const wchar_t* tab = wcschr(caption, L'\t');
      if (!tab || wcscmp(tab + 1, shortcut) != 0) continue;
      const UINT id = GetMenuItemID(sub, j);
      const UINT state = GetMenuState(sub, j, MF_BYPOSITION);
      if (found.id || !id || id > 0xffff || state == UINT(-1) || (state & (MF_POPUP | MF_SEPARATOR)) ||
          (parent & (MF_GRAYED | MF_DISABLED))) return {};
      found = {id, (state & (MF_GRAYED | MF_DISABLED)) == 0};
    }
  }
  return found;
}

// Refuse ambiguous, renamed or disabled commands. Reading the menu never
// invokes the game's update handler or opens it on the user's desktop.
MenuCommand RevolutionCommand() {
  MenuCommand found;
  HWND main = MainWindow();
  HMENU bar = main ? GetMenu(main) : nullptr;
  if (!bar || !IsWindowEnabled(main)) return {};
  for (int i = 0; i < GetMenuItemCount(bar); ++i) {
    HMENU sub = GetSubMenu(bar, i);
    const UINT parent = GetMenuState(bar, i, MF_BYPOSITION);
    if (!sub || parent == UINT(-1) || (parent & (MF_GRAYED | MF_DISABLED))) continue;
    for (int j = 0; j < GetMenuItemCount(sub); ++j) {
      wchar_t raw[128] = {};
      const int n = GetMenuStringW(sub, j, raw, 128, MF_BYPOSITION);
      if (n < 1 || n >= 127) continue;
      std::wstring line;
      for (int k = 0; k < n; ++k) if (raw[k] != L'&') line += raw[k];
      if (line != L"革命(R)\tShift+R") continue;
      const UINT id = GetMenuItemID(sub, j);
      const UINT state = GetMenuState(sub, j, MF_BYPOSITION);
      // The ID is regenerated when the unit selection changes.
      if (!id || id > 0xffff || state == UINT(-1) || (state & (MF_POPUP | MF_SEPARATOR)) || found.id) return {};
      found = {id, (state & (MF_GRAYED | MF_DISABLED)) == 0};
    }
  }
  return found;
}

// Read the already rendered orders menu. Do not select a unit, open the
// menu, send WM_INITMENU or pump messages while observing the board.
std::vector<UnitCommand> UnitCommands(HWND main) {
  HMENU bar = main ? GetMenu(main) : nullptr;
  if (!bar || !IsWindowEnabled(main)) return {};
  std::vector<UnitCommand> found;
  const int count = GetMenuItemCount(bar);
  for (int i = 0; i < count; ++i) {
    HMENU menu = GetSubMenu(bar, i);
    const UINT parent = GetMenuState(bar, i, MF_BYPOSITION);
    if (!menu || parent == UINT(-1) || (parent & (MF_DISABLED | MF_GRAYED))) continue;
    const int n = GetMenuItemCount(menu);
    if (n < 1 || n > 64) continue;
    std::vector<UnitCommand> rows;
    bool orders = false;
    for (int j = 0; j < n; ++j) {
      const UINT state = GetMenuState(menu, j, MF_BYPOSITION);
      if (state == UINT(-1)) return {};
      if (state & (MF_POPUP | MF_SEPARATOR)) continue;
      wchar_t wide[128] = {};
      const int len = GetMenuStringW(menu, j, wide, 128, MF_BYPOSITION);
      if (len <= 0 || len >= 127 || !wcschr(wide, L'\t')) continue;
      char text[512] = {};
      if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide, -1, text, sizeof(text), nullptr, nullptr))
        return {};
      std::string line(text);
      auto tab = line.find('\t');
      if (tab == std::string::npos) continue;
      std::string caption;
      for (size_t k = 0; k < tab; ++k) {
        if (line[k] != '&') caption += line[k];
        else if (k + 1 < tab && line[k+1] == '&') { caption += '&'; ++k; }
      }
      auto shortcut = line.substr(tab + 1);
      if (shortcut == "Ctrl+N" && caption == "结束全部回合(N)") {
        if (orders || !found.empty()) return {};
        orders = true;
      } else {
        rows.push_back({GetMenuItemID(menu, j), caption, shortcut, !(state & (MF_DISABLED | MF_GRAYED))});
      }
    }
    if (orders) {
      if (!UniqueCommands(rows)) return {};
      found = std::move(rows);
    }
  }
  return found;
}

std::string UnitCommandsJson() {
  const auto rows = UnitCommands(MainWindow());
  if (rows.empty()) return "null";
  std::string out = "[";
  for (const auto& row : rows) {
    if (out.size() > 1) out += ',';
    const auto action = row.Action();
    out += "{\"caption\":" + JsonString(row.caption) + ",\"shortcut\":" + JsonString(row.shortcut) +
           ",\"action\":" + (action.empty() ? "null" : JsonString(action)) +
           ",\"enabled\":" + (row.enabled ? "true" : "false") + "}";
  }
  return out + "]";
}

}  // namespace detail
}  // namespace civ2
