#pragma once

#include <windows.h>
#include <string>

namespace civ2 {

// An older server can still click the desktop even when it reports via=game.
// Give the new interface its own pipe. Never negotiate down on a write.
inline constexpr wchar_t kPipeName[] = L"\\\\.\\pipe\\civ2agent-v6-player1-reports2";
inline constexpr wchar_t kDesktopPrefix[] = L"Civ2Agent-";

inline std::wstring DesktopName(HDESK desktop) {
  wchar_t name[128]{};
  DWORD bytes = 0;
  if (!desktop || !GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &bytes)) return {};
  return name;
}

// Automation must stop when a human is using the game desktop. A
// manually started game on Default is not a valid automation target.
inline bool BackgroundDesktop() {
  const auto name = DesktopName(GetThreadDesktop(GetCurrentThreadId()));
  if (name.rfind(kDesktopPrefix, 0) != 0) return false;
  HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  if (!input) return false;
  const auto current = DesktopName(input);
  CloseDesktop(input);
  return !current.empty() && _wcsicmp(current.c_str(), name.c_str()) != 0;
}

}  // namespace civ2
