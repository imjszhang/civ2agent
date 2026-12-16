#pragma once

#include <windows.h>
#include <atomic>

namespace desktop {

inline constexpr wchar_t kClass[] = L"Civ2AgentDesktopControl";
enum Choice { None, Cancel, Enter, Resume, Back };
struct Panel {
  Choice choice = None;
  HWND check = nullptr;
  bool returning = false;
  bool hotkey = false;
  ULONGLONG chosenAt = 0;
};

inline LRESULT CALLBACK Procedure(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  if (msg == WM_NCCREATE) {
    const auto* create = reinterpret_cast<CREATESTRUCTW*>(lp);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
  }
  auto* panel = reinterpret_cast<Panel*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  if (panel && panel->choice != None && (msg == WM_CLOSE || msg == WM_HOTKEY || msg == WM_COMMAND)) return 0;
  if (panel && msg == WM_CLOSE) {
    panel->choice = panel->returning ? Back : Cancel;
    return 0;
  }
  if (panel && panel->returning && msg == WM_HOTKEY && wp == 1 && HIWORD(lp) == VK_F11 &&
      (LOWORD(lp) & ~MOD_NOREPEAT) == (MOD_ALT | MOD_CONTROL)) {
    panel->hotkey = true;
    panel->chosenAt = GetTickCount64();
    panel->choice = Back;
    return 0;
  }
  if (panel && msg == WM_COMMAND && HIWORD(wp) == BN_CLICKED && lp &&
      GetDlgItem(hwnd, LOWORD(wp)) == reinterpret_cast<HWND>(lp) &&
      LOWORD(wp) >= Cancel && LOWORD(wp) <= Back) {
    panel->chosenAt = GetTickCount64();
    panel->choice = static_cast<Choice>(LOWORD(wp));
    return 0;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

inline HWND Control(HWND parent, const wchar_t* text, int id, int x, int y, int width, int height, DWORD style = 0) {
  auto ctl = CreateWindowExW(0, id ? L"BUTTON" : L"STATIC", text, WS_CHILD | WS_VISIBLE | style,
                             x, y, width, height, parent, reinterpret_cast<HMENU>(id), GetModuleHandleW(nullptr), nullptr);
  if (ctl) SendMessageW(ctl, WM_SETFONT, reinterpret_cast<WPARAM>(GetStockObject(DEFAULT_GUI_FONT)), TRUE);
  return ctl;
}

inline void Pump() {
  MSG msg{};
  while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
}

struct ReturnPanel {
  std::atomic<bool> ready{false}, back{false}, hotkey{false}, stop{false};
  std::atomic<ULONGLONG> last{0}, requestedAt{0};

  void Run(HDESK target) {
    HDESK original = GetThreadDesktop(GetCurrentThreadId());
    if (!original || !SetThreadDesktop(target)) { back = true; return; }
    Panel panel;
    panel.returning = true;
    RECT area{};
    if (!SystemParametersInfoW(SPI_GETWORKAREA, 0, &area, 0) || area.right - area.left < 260 ||
        area.bottom - area.top < 56) {
      SetThreadDesktop(original);
      back = true;
      return;
    }
    HWND win = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, kClass, L"返回原桌面",
                               WS_POPUP | WS_BORDER, area.right - 254, area.bottom - 52,
                               242, 40, nullptr, nullptr, GetModuleHandleW(nullptr), &panel);
    if (!win) { SetThreadDesktop(original); back = true; return; }
    if (Control(win, L"返回原桌面    Ctrl + Alt + F11", Back, 0, 0, 240, 38) &&
        RegisterHotKey(win, 1, MOD_NOREPEAT | MOD_CONTROL | MOD_ALT, VK_F11)) {
      ShowWindow(win, SW_SHOWNOACTIVATE);
      last = GetTickCount64();
      ready = IsWindowVisible(win) != FALSE;
      while (!stop && ready && panel.choice != Back && IsWindowVisible(win)) {
        Pump();
        last = GetTickCount64();
        Sleep(15);
      }
      hotkey = panel.hotkey;
      if (panel.choice == Back) requestedAt = panel.chosenAt;
      UnregisterHotKey(win, 1);
    }
    DestroyWindow(win);
    SetThreadDesktop(original);
    back = true;
  }
};

inline bool RegisterControls() {
  WNDCLASSW cls{};
  cls.lpfnWndProc = Procedure;
  cls.hInstance = GetModuleHandleW(nullptr);
  cls.lpszClassName = kClass;
  cls.hbrBackground = GetSysColorBrush(COLOR_WINDOW);
  cls.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  return RegisterClassW(&cls) != 0;
}

}  // namespace desktop
