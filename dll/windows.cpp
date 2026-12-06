#include "internal.h"
#include "jsonutil.h"

namespace civ2 {
namespace detail {

HWND DialogWindow(void* dlg) {
  const char* title_a = *reinterpret_cast<const char**>(static_cast<char*>(dlg) + kDlgTitle);
  if (!title_a || !Readable(title_a, 1)) return nullptr;
  MenuFind find{title_a, nullptr, 0};
  EnumWindows(FindMenuWindow, reinterpret_cast<LPARAM>(&find));
  return find.hwnd;
}

void PostKey(HWND hwnd, UINT vk) {
  UINT scan = MapVirtualKeyA(vk, MAPVK_VK_TO_VSC);
  LPARAM down = 1 | (static_cast<LPARAM>(scan) << 16);
  LPARAM up = down | (1u << 30) | (1u << 31);
  PostMessageA(hwnd, WM_KEYDOWN, vk, down);
  if (vk == VK_RETURN || vk == VK_SPACE) PostMessageA(hwnd, WM_CHAR, vk, down);
  PostMessageA(hwnd, WM_KEYUP, vk, up);
}

BOOL CALLBACK PickMainWindow(HWND hwnd, LPARAM lp) {
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid != GetCurrentProcessId() || !IsWindowVisible(hwnd) || !GetMenu(hwnd)) return TRUE;
  RECT rect{};
  GetWindowRect(hwnd, &rect);
  int area = (rect.right - rect.left) * (rect.bottom - rect.top);
  auto* pick = reinterpret_cast<TopPick*>(lp);
  if (area > pick->area) {
    pick->hwnd = hwnd;
    pick->area = area;
  }
  return TRUE;
}

BOOL CALLBACK PickMapChild(HWND hwnd, LPARAM lp) {
  char cls[40] = {};
  GetClassNameA(hwnd, cls, sizeof(cls));
  if (strcmp(cls, "MSWindowClass") != 0 || !IsWindowVisible(hwnd)) return TRUE;
  RECT rect{};
  GetWindowRect(hwnd, &rect);
  int area = (rect.right - rect.left) * (rect.bottom - rect.top);
  auto* pick = reinterpret_cast<TopPick*>(lp);
  if (area > pick->area) {
    pick->hwnd = hwnd;
    pick->area = area;
  }
  return TRUE;
}

HWND MainWindow() {
  TopPick pick;
  EnumWindows(PickMainWindow, reinterpret_cast<LPARAM>(&pick));
  return pick.hwnd;
}

HWND MapWindow() {
  HWND main = MainWindow();
  if (!main) return nullptr;
  TopPick pick;
  EnumChildWindows(main, PickMapChild, reinterpret_cast<LPARAM>(&pick));
  return pick.hwnd;
}

BOOL CALLBACK PickPicture(HWND hwnd, LPARAM lp) {
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid != GetCurrentProcessId() || !IsWindowVisible(hwnd)) return TRUE;
  char cls[40] = {};
  GetClassNameA(hwnd, cls, sizeof(cls));
  if (strcmp(cls, "MSWindowClass") != 0) return TRUE;
  RECT client{};
  if (!GetClientRect(hwnd, &client)) return TRUE;
  int width = client.right - client.left;
  int height = client.bottom - client.top;
  if (width < 320 || height < 240) return TRUE;
  int dw = width - 640;
  int dh = height - 480;
  int distance = dw * dw + dh * dh;
  auto* pick = reinterpret_cast<PicturePick*>(lp);
  if (!pick->hwnd || distance < pick->distance) {
    pick->hwnd = hwnd;
    pick->distance = distance;
  }
  return TRUE;
}

HWND PictureWindow() {
  PicturePick pick;
  EnumWindows(PickPicture, reinterpret_cast<LPARAM>(&pick));
  if (pick.hwnd) return pick.hwnd;
  return MapWindow();
}

// The film window created for a wonder. Stale after the window is destroyed.
// The startup handle stays hidden, so visibility is required. Its procedure
// does not handle mouse buttons.
HWND MovieWindow() {
  auto** slot = At<HWND>(kVaMovieWindow);
  if (!Readable(slot, sizeof(HWND))) return nullptr;
  HWND hwnd = *slot;
  if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return nullptr;
  wchar_t cls[32] = {};
  if (GetClassNameW(hwnd, cls, 32) == 0 || wcscmp(cls, L"MSMMWindow") != 0) return nullptr;
  return hwnd;
}

BOOL CALLBACK KickChild(HWND hwnd, LPARAM flags) {
  PostMessageA(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, 0);
  PostMessageA(hwnd, WM_LBUTTONUP, 0, 0);
  if (flags & kKickEnter) PostKey(hwnd, VK_RETURN);
  if (flags & kKickEscape) {
    PostKey(hwnd, VK_ESCAPE);
    PostKey(hwnd, VK_SPACE);
  }
  return TRUE;
}

BOOL CALLBACK KickWindow(HWND hwnd, LPARAM flags) {
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid != GetCurrentProcessId() || !IsWindowVisible(hwnd)) return TRUE;
  PostMessageA(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, 0);
  PostMessageA(hwnd, WM_LBUTTONUP, 0, 0);
  if (flags & kKickEnter) PostKey(hwnd, VK_RETURN);
  if (flags & kKickEscape) {
    PostKey(hwnd, VK_ESCAPE);
    PostKey(hwnd, VK_SPACE);
  }
  PostMessageA(hwnd, WM_NULL, 0, 0);
  EnumChildWindows(hwnd, KickChild, flags);
  return TRUE;
}

// Menu items are found by the shortcut shown after the tab, e.g. "b" for
// 建立新城市 or "Ctrl+N" for 结束全部回合. Item captions change with the active
// unit and terrain, the shortcuts do not.
MenuCommand FindCommand(const wchar_t* shortcut) {
  MenuCommand found;
  HWND main = MainWindow();
  HMENU bar = main ? GetMenu(main) : nullptr;
  if (!bar) return found;
  int top = GetMenuItemCount(bar);
  for (int i = 0; i < top; ++i) {
    HMENU sub = GetSubMenu(bar, i);
    if (!sub) continue;
    int count = GetMenuItemCount(sub);
    for (int j = 0; j < count; ++j) {
      wchar_t caption[128] = {};
      if (!GetMenuStringW(sub, j, caption, 128, MF_BYPOSITION)) continue;
      const wchar_t* tab = wcschr(caption, L'\t');
      if (!tab || wcscmp(tab + 1, shortcut) != 0) continue;
      found.id = GetMenuItemID(sub, j);
      UINT state = GetMenuState(sub, j, MF_BYPOSITION);
      found.enabled = (state & (MF_GRAYED | MF_DISABLED)) == 0;
      return found;
    }
  }
  return found;
}

// A menu item whose caption starts with prefix, ignoring the shortcut after the tab.
// Kingdom is not Win32 submenu 2; tax rate uses that number only as MenuExec's menu.
MenuCommand FindCaption(const wchar_t* prefix) {
  MenuCommand found;
  HWND main = MainWindow();
  HMENU bar = main ? GetMenu(main) : nullptr;
  if (!bar || !prefix) return found;
  size_t n = wcslen(prefix);
  int top = GetMenuItemCount(bar);
  for (int i = 0; i < top; ++i) {
    HMENU sub = GetSubMenu(bar, i);
    if (!sub) continue;
    int count = GetMenuItemCount(sub);
    for (int j = 0; j < count; ++j) {
      wchar_t caption[128] = {};
      if (!GetMenuStringW(sub, j, caption, 128, MF_BYPOSITION)) continue;
      const wchar_t* tab = wcschr(caption, L'\t');
      size_t len = tab ? static_cast<size_t>(tab - caption) : wcslen(caption);
      if (len < n || wcsncmp(caption, prefix, n) != 0) continue;
      UINT id = GetMenuItemID(sub, j);
      if (id == 0 || id == static_cast<UINT>(-1)) continue;
      found.id = id;
      UINT state = GetMenuState(sub, j, MF_BYPOSITION);
      found.enabled = (state & (MF_GRAYED | MF_DISABLED)) == 0;
      return found;
    }
  }
  return found;
}

const wchar_t* OrderShortcut(const std::string& order) {
  if (order == "fortify") return L"f";
  if (order == "sleep") return L"s";
  if (order == "road") return L"r";
  if (order == "irrigate") return L"i";
  if (order == "mine") return L"m";
  if (order == "clean") return L"p";
  if (order == "wait") return L"w";
  if (order == "skip") return L"SPACE";
  return nullptr;
}

UINT DirectionKey(int dir) {
  static const UINT kKeys[8] = {VK_NUMPAD9, VK_NUMPAD6, VK_NUMPAD3, VK_NUMPAD2,
                                VK_NUMPAD1, VK_NUMPAD4, VK_NUMPAD7, VK_NUMPAD8};
  return dir >= 0 && dir < 8 ? kKeys[dir] : 0;
}
}  // namespace detail
}  // namespace civ2
