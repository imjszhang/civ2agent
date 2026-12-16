// Run the real controls on a throwaway, non-input desktop. These are local
// window messages, never simulated system keystrokes or pointer movement.
#include "controls.h"
#include "session.h"
#include "watch.h"

#include <iostream>
#include <fstream>
#include <thread>

using namespace desktop;

namespace {
int failures = 0;

void Check(bool ok, const char* label) {
  if (!ok) {
    std::cerr << "FAIL " << label << " error=" << GetLastError() << "\n";
    ++failures;
  }
}

BOOL CALLBACK FindPanel(HWND window, LPARAM ptr) {
  wchar_t cls[80]{};
  DWORD pid = 0;
  GetWindowThreadProcessId(window, &pid);
  if (pid != GetCurrentProcessId() || !GetClassNameW(window, cls, _countof(cls)) || wcscmp(cls, kClass)) return TRUE;
  *reinterpret_cast<HWND*>(ptr) = window;
  return FALSE;
}

void Exercise(HDESK test, bool button) {
  ReturnPanel panel;
  std::thread worker([&] { panel.Run(test); });
  auto end = GetTickCount64() + 1500;
  while (!panel.ready && !panel.back && GetTickCount64() < end) Sleep(10);
  Check(panel.ready && !panel.back, "button and hotkey ready");
  HWND window = nullptr;
  EnumDesktopWindows(test, FindPanel, reinterpret_cast<LPARAM>(&window));
  Check(window != nullptr, "control runs on the test desktop");
  if (window) {
    if (button) {
      HWND item = GetDlgItem(window, Back);
      // BM_CLICK can be ignored for an inactive window. Exercise the
      // notification the button sends to the real console instead.
      Check(item && PostMessageW(window, WM_COMMAND, MAKEWPARAM(Back, BN_CLICKED),
                                 reinterpret_cast<LPARAM>(item)), "button notification");
    } else {
      Check(PostMessageW(window, WM_HOTKEY, 1, MAKELPARAM(MOD_ALT | MOD_CONTROL, VK_F11)), "hotkey notification");
    }
  }
  end = GetTickCount64() + 1500;
  while (!panel.back && GetTickCount64() < end) Sleep(10);
  Check(panel.back && panel.requestedAt > 0 && panel.hotkey != button && panel.requestedAt <= GetTickCount64(),
        button ? "button return signal" : "hotkey return signal");
  panel.stop = true;
  worker.join();
}

void CheckConflict(HDESK test) {
  std::thread owner([&] {
    HDESK original = GetThreadDesktop(GetCurrentThreadId());
    if (!SetThreadDesktop(test) || !RegisterHotKey(nullptr, 2, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_F11)) {
      Check(false, "reserve hotkey");
      return;
    }
    ReturnPanel panel;
    std::thread worker([&] { panel.Run(test); });
    auto end = GetTickCount64() + 1500;
    while (!panel.back && !panel.ready && GetTickCount64() < end) Sleep(10);
    Check(panel.back && !panel.ready, "fail closed on hotkey conflict");
    panel.stop = true;
    worker.join();
    UnregisterHotKey(nullptr, 2);
    Check(SetThreadDesktop(original) != 0, "reset test owner");
  });
  owner.join();
}

// Use the production child process and heartbeat protocol with a simulated
// input/return port. This binary never calls SwitchDesktop, even on failure.
int MonitorChild(DWORD parent, bool lifetime = false) {
  if (!Independent(GetCurrentProcess())) return 1;
  Watch watch;
  watch.process = OpenProcess(SYNCHRONIZE, FALSE, parent);
  if (!Alive(watch.process) || !watch.Events(parent, false) || !SetEvent(watch.ready)) return 1;
  bool returned = false;
  if (lifetime) {
    BOOL grouped = TRUE;
    Check(IsProcessInJob(GetCurrentProcess(), nullptr, &grouped) != FALSE, "read job membership");
    std::ofstream("watch.txt") << GetCurrentProcessId() << " job=" << grouped;
  }
  Monitor(watch, watch.process, watch.process, [] { return Input::Game; }, [&] {
    returned = true;
    if (lifetime) std::ofstream("return.txt") << GetTickCount64() << " lost=" << !Alive(watch.process);
    return true;
  });
  return returned ? 0 : 1;
}

// Optional host teardown drill, run from a fresh temporary directory.
// A normal test invocation never touches these files.
int Lifetime() {
  Watch watch;
  if (!watch.Start()) {
    std::ofstream("reject.txt") << GetLastError();
    return 1;
  }
  const auto until = GetTickCount64() + 30000;
  while (Alive(watch.process) && GetTickCount64() < until) {
    std::ofstream("beat.txt") << GetTickCount64();
    SetEvent(watch.beat);
    Sleep(45);
  }
  return 0;
}

void CheckWatch() {
  Watch watch;
  if (!watch.Start()) {
    // CI jobs may forbid an independent child. Rejecting entry is required.
    Check(watch.restricted && !Independent(GetCurrentProcess()), "watchdog handshake");
    if (watch.restricted) std::cout << "Restricted job: entry refused, heartbeat drill unavailable\n";
    return;
  }
  Check(Independent(watch.process), "watchdog independent of hosting terminal");
  for (int i = 0; i < 5; ++i) {
    Check(Alive(watch.process) && SetEvent(watch.beat), "watchdog heartbeat");
    Sleep(40);
  }
  auto lost = GetTickCount64();
  DWORD code = 1;
  Check(WaitForSingleObject(watch.process, 4900) == WAIT_OBJECT_0 &&
        GetExitCodeProcess(watch.process, &code) && code == 0 &&
        GetTickCount64() - lost >= 1200 && GetTickCount64() - lost < 5000, "lost heartbeat");
}

void CheckLoss() {
  for (int lost = 0; lost < 4; ++lost) {
    Watch watch;
    watch.beat = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    watch.done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HANDLE alive = GetCurrentProcess();
    HANDLE dead = CreateEventW(nullptr, TRUE, TRUE, nullptr);
    Check(watch.beat && watch.done && dead, "loss events");
    watch.process = lost == 0 ? dead : alive;
    int reads = 0, attempts = 0;
    const auto start = GetTickCount64();
    Monitor(watch, lost == 1 ? dead : alive, lost == 2 ? dead : alive, [&] {
      ++reads;
      // If the logic regresses, stop the test without waiting for a desktop.
      if (reads > 15) { SetEvent(watch.done); return Input::Home; }
      if (lost == 3 && reads <= 3) return Input::Unknown;
      return Input::Game;
    }, [&] {
      Check(lost != 3 || reads > 3, "must not return while locked");
      return ++attempts == 2; // A failed return is not a completed return.
    });
    Check(attempts == 2 && GetTickCount64() - start < 5000, "process loss or unlock");
    watch.process = nullptr;
    CloseHandle(dead);
  }
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && !wcscmp(argv[1], L"--lifetime")) return Lifetime();
  if (argc == 4 && !wcscmp(argv[1], L"--watch") && !wcscmp(argv[3], L"--lifetime"))
    return MonitorChild(wcstoul(argv[2], nullptr, 10), true);
  if (argc == 3 && !wcscmp(argv[1], L"--watch")) return MonitorChild(wcstoul(argv[2], nullptr, 10));
  // Optional read-only check against an isolated live Civ2. Never opens a
  // confirmation window or changes the target desktop.
  if (argc == 5) {
    Handles h;
    Check(OpenHome(h, GetCurrentProcessId(), wcstoul(argv[1], nullptr, 10)), "verified input desktop");
    Check(!Origin(h).empty(), "bound logon");
    Check(OpenGame(h, wcstoul(argv[2], nullptr, 10), argv[3], argv[4]), "verified game desktop and main window");
    Check(VerifyWindow(h) && !IsIconic(h.window), "same non-minimized window before entry");
    Check(Current(h) == Input::Home, "still on original desktop");
    return failures ? 1 : 0;
  }
  if (argc != 1) return 1;
  const auto initial = civ2::DesktopName(GetThreadDesktop(GetCurrentThreadId()));
  Check(RegisterControls(), "registered class");
  auto name = L"Civ2Test-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64());
  HDESK test = CreateDesktopW(name.c_str(), nullptr, nullptr, 0,
      DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS | DESKTOP_ENUMERATE, nullptr);
  Check(test != nullptr, "isolated test desktop");
  if (!test) return 1;
  for (int i = 0; i < 10; ++i) Exercise(test, i % 2 == 0);
  CheckConflict(test);
  CheckLoss();
  CheckWatch();
  Check(initial == civ2::DesktopName(GetThreadDesktop(GetCurrentThreadId())), "host desktop unchanged");
  bool closed = false;
  for (int i = 0; i < 50 && !closed; ++i) {
    closed = CloseDesktop(test) != FALSE;
    if (!closed && GetLastError() != ERROR_BUSY) break;
    if (!closed) Sleep(20);
  }
  Check(closed, "test desktop released");
  return failures ? 1 : 0;
}
