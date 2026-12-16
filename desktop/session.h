#pragma once

#include "../dll/background.h"
#include <wtsapi32.h>

#include <cstdio>
#include <cstdint>
#include <string>

namespace desktop {

enum class Input { Home, Game, Unknown };

struct Handles {
  HANDLE game = nullptr, gateway = nullptr;
  HDESK home = nullptr, target = nullptr;
  HWND window = nullptr;
  DWORD pid = 0, session = 0, windowThread = 0;
  std::wstring original, name;

  Handles() = default;
  Handles(const Handles&) = delete;
  Handles& operator=(const Handles&) = delete;
  ~Handles() {
    if (home) CloseDesktop(home);
    if (target) CloseDesktop(target);
    if (game) CloseHandle(game);
    if (gateway) CloseHandle(gateway);
  }
};

inline bool Alive(HANDLE process) {
  return process && WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
}

inline bool SameSession(DWORD pid, DWORD expected) {
  DWORD session = 0;
  return expected && ProcessIdToSessionId(pid, &session) && session == expected;
}

// OpenInputDesktop alone can name a future desktop in a disconnected session.
// Only the original, unlocked logon session is eligible for either direction.
inline bool Interactive(DWORD session) {
  LPWSTR data = nullptr;
  DWORD bytes = 0;
  if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSSessionInfoEx, &data, &bytes)) return false;
  const auto* info = reinterpret_cast<WTSINFOEXW*>(data);
  bool active = data && bytes >= sizeof(*info) && info->Level == 1 &&
                info->Data.WTSInfoExLevel1.SessionId == session &&
                info->Data.WTSInfoExLevel1.SessionState == WTSActive &&
                info->Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_UNLOCK;
  WTSFreeMemory(data);
  return active;
}

inline Input Current(const Handles& h) {
  if (!Interactive(h.session)) return Input::Unknown;
  HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS | DESKTOP_SWITCHDESKTOP);
  if (!input) return Input::Unknown;
  const auto name = civ2::DesktopName(input);
  CloseDesktop(input);
  if (!name.empty() && name == h.original) return Input::Home;
  if (!name.empty() && name == h.name) return Input::Game;
  return Input::Unknown;
}

inline bool OpenHome(Handles& h, DWORD gateway, DWORD session) {
  h.session = session;
  if (!SameSession(GetCurrentProcessId(), session) || !SameSession(gateway, session)) return false;
  h.gateway = OpenProcess(SYNCHRONIZE, FALSE, gateway);
  if (!Alive(h.gateway)) return false;
  h.original = civ2::DesktopName(GetThreadDesktop(GetCurrentThreadId()));
  if (h.original.empty() || h.original.rfind(civ2::kDesktopPrefix, 0) == 0 ||
      Current(h) != Input::Home) return false;
  h.home = OpenDesktopW(h.original.c_str(), 0, FALSE, DESKTOP_READOBJECTS | DESKTOP_SWITCHDESKTOP);
  return h.home && civ2::DesktopName(h.home) == h.original;
}

// A durable marker binds a restarted coordinator to the original logon and
// desktop. This value never goes to the page. It is never used as a handle.
inline std::string Origin(const Handles& h) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return {};
  TOKEN_STATISTICS stats{};
  DWORD size = 0;
  const bool ok = GetTokenInformation(token, TokenStatistics, &stats, sizeof(stats), &size) != FALSE;
  CloseHandle(token);
  if (!ok) return {};
  std::string key = std::to_string(static_cast<DWORD>(stats.AuthenticationId.HighPart)) + "-" +
                    std::to_string(stats.AuthenticationId.LowPart) + "-";
  for (auto c : h.original) {
    char hex[5]{};
    sprintf_s(hex, "%04x", static_cast<unsigned>(c));
    key += hex;
  }
  return key;
}

// Enumerating this exact retained HDESK proves membership. Windows may
// deny querying a different process's thread desktop, even in our session.
struct Lookup {
  const Handles& h;
  HWND found = nullptr;
  DWORD thread = 0;
};

inline BOOL CALLBACK FindGame(HWND window, LPARAM param) {
  auto& search = *reinterpret_cast<Lookup*>(param);
  DWORD owner = 0;
  const DWORD tid = GetWindowThreadProcessId(window, &owner);
  const auto& h = search.h;
  if (!tid || owner != h.pid || !IsWindowVisible(window) || !GetMenu(window) ||
      (h.window && (window != h.window || tid != h.windowThread))) return TRUE;
  search.found = window;
  search.thread = tid;
  return FALSE;
}

inline bool VerifyWindow(Handles& h) {
  if (!Alive(h.game) || !h.target || civ2::DesktopName(h.target) != h.name) return false;
  Lookup search{h};
  EnumDesktopWindows(h.target, FindGame, reinterpret_cast<LPARAM>(&search));
  if (!search.found || !Alive(h.game)) return false;
  h.window = search.found;
  h.windowThread = search.thread;
  return true;
}

inline bool OpenGame(Handles& h, DWORD pid, const std::wstring& birth, const std::wstring& desktop) {
  if (!SameSession(pid, h.session) || desktop.rfind(civ2::kDesktopPrefix, 0) != 0 ||
      desktop.find_first_not_of(L"0123456789-", wcslen(civ2::kDesktopPrefix)) != std::wstring::npos ||
      h.original == desktop) return false;
  h.game = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!Alive(h.game)) return false;
  FILETIME created{}, exit{}, kernel{}, user{};
  wchar_t exe[32768]{};
  DWORD count = _countof(exe);
  if (!GetProcessTimes(h.game, &created, &exit, &kernel, &user) ||
      std::to_wstring((static_cast<ULONGLONG>(created.dwHighDateTime) << 32) | created.dwLowDateTime) != birth ||
      !QueryFullProcessImageNameW(h.game, 0, exe, &count) ||
      !wcsrchr(exe, L'\\') || _wcsicmp(wcsrchr(exe, L'\\'), L"\\civ2.exe") != 0) return false;
  h.pid = pid;
  h.name = desktop;
  h.target = OpenDesktopW(h.name.c_str(), 0, FALSE, DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS |
                          DESKTOP_ENUMERATE | DESKTOP_SWITCHDESKTOP | DESKTOP_CREATEWINDOW);
  return VerifyWindow(h);
}

inline bool ReturnHome(const Handles& h) {
  auto input = Current(h);
  if (input == Input::Home) return true;
  if (input != Input::Game || !h.home || civ2::DesktopName(h.home) != h.original) return false;
  return SwitchDesktop(h.home) && Current(h) == Input::Home;
}

}  // namespace desktop
