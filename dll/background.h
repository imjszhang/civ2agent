#pragma once

#include <windows.h>
#include <string>
#include "slot.h"

namespace civ2 {

// An older server can still click the desktop even when it reports via=game.
// Give the new interface its own pipe. Never negotiate down on a write.
inline constexpr wchar_t kPipeName[] = L"\\\\.\\pipe\\civ2agent-v6-player1-reports2";

inline SlotConfig ReadSlot() {
  wchar_t root[32768]{};
  SetLastError(ERROR_SUCCESS);
  const DWORD n = GetEnvironmentVariableW(L"CIV2AGENT_SLOT_DIR", root, _countof(root));
  if (!n) return {GetLastError() == ERROR_ENVVAR_NOT_FOUND, {}, {}};
  if (n >= _countof(root)) return {};
  auto slot = ParseSlotDirectory(root);
  if (!slot.valid) return {};
  const auto drive = GetDriveTypeW(slot.root.substr(0, 3).c_str());
  if (drive != DRIVE_FIXED) return {};
  // Reject aliases to another installation, including a junction higher up.
  const auto game = slot.GameDir();
  for (size_t i = 3; i <= game.size(); ++i) {
    if (i != game.size() && game[i] != L'\\') continue;
    const auto attr = GetFileAttributesW(game.substr(0, i).c_str());
    if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY) ||
        (attr & FILE_ATTRIBUTE_REPARSE_POINT)) return {};
  }
  return slot;
}

inline const SlotConfig& Slot() {
  static const SlotConfig config = ReadSlot();
  return config;
}

inline bool SlotValid() { return Slot().valid; }
inline const std::string& SlotId() { return Slot().id; }

inline std::wstring PipeName() {
  if (!SlotValid()) return {};
  if (SlotId().empty()) return kPipeName;
  return std::wstring(kPipeName) + L"-" + Slot().Suffix();
}

inline bool MatchesSlotImage(HANDLE process) {
  wchar_t image[32768]{};
  DWORD size = _countof(image);
  return SlotValid() && !SlotId().empty() && QueryFullProcessImageNameW(process, 0, image, &size) &&
         !_wcsicmp(image, (Slot().GameDir() + L"\\civ2.exe").c_str());
}

inline std::wstring DesktopName(HDESK desktop) {
  wchar_t name[128]{};
  DWORD bytes = 0;
  if (!desktop || !GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &bytes)) return {};
  return name;
}

// Automation must stop when a human is using the game desktop. A
// manually started game on Default is not a valid automation target.
inline bool BackgroundDesktop(const SlotConfig& slot, HDESK desktop) {
  const auto name = DesktopName(desktop);
  if (!MatchesDesktop(slot, name)) return false;
  if (!slot.id.empty()) {
    // A slot never switches desktops. Query this exact desktop's input
    // status even when Windows won't let us open the interactive desktop.
    // A failed query (or an incomplete BOOL) is never evidence of isolation.
    BOOL receiving = TRUE;
    DWORD bytes = 0;
    return GetUserObjectInformationW(desktop, UOI_IO, &receiving, sizeof(receiving), &bytes) &&
           bytes == sizeof(receiving) && receiving == FALSE;
  }
  HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  if (!input) return false;
  const auto current = DesktopName(input);
  CloseDesktop(input);
  return !current.empty() && _wcsicmp(current.c_str(), name.c_str()) != 0;
}

inline bool BackgroundDesktop() {
  return BackgroundDesktop(Slot(), GetThreadDesktop(GetCurrentThreadId()));
}

}  // namespace civ2
