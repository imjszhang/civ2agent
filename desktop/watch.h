#pragma once

#include "session.h"

namespace desktop {

// A terminal can close its entire job at once, including the gateway and
// helper. A watcher in that job would vanish at precisely the wrong time.
inline bool Independent(HANDLE process) {
  BOOL grouped = TRUE;
  return IsProcessInJob(process, nullptr, &grouped) && !grouped;
}

struct Watch {
  HANDLE ready = nullptr, beat = nullptr, done = nullptr, process = nullptr;
  bool restricted = false;
  ~Watch() {
    if (ready) CloseHandle(ready);
    if (beat) CloseHandle(beat);
    if (done) CloseHandle(done);
    if (process) CloseHandle(process);
  }
  bool Events(DWORD helper, bool create) {
    auto get = [&](const wchar_t* key, BOOL manual) -> HANDLE {
      auto name = L"Local\\Civ2Agent-Return-" + std::to_wstring(helper) + key;
      if (!create) return OpenEventW(SYNCHRONIZE | EVENT_MODIFY_STATE, FALSE, name.c_str());
      HANDLE ev = CreateEventW(nullptr, manual, FALSE, name.c_str());
      if (ev && GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(ev);
        return nullptr;
      }
      return ev;
    };
    ready = get(L"-ready", TRUE);
    beat = get(L"-beat", FALSE);
    done = get(L"-done", TRUE);
    return ready && beat && done;
  }

  bool Start() {
    if (!Events(GetCurrentProcessId(), true)) return false;
    wchar_t path[32768]{};
    DWORD count = GetModuleFileNameW(nullptr, path, _countof(path));
    if (!count || count >= _countof(path)) return false;
    std::wstring cmd = L"\"" + std::wstring(path) + L"\" --watch " + std::to_wstring(GetCurrentProcessId());
    for (int i = 1; i < __argc; ++i) cmd += L" " + std::wstring(__wargv[i]);
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    // Windows permits an independent child only when the enclosing job's
    // policy allows it. Otherwise decline entry. Never alter the host job.
    if (!CreateProcessW(path, cmd.data(), nullptr, nullptr, FALSE,
                        CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB, nullptr, nullptr, &si, &pi)) {
      restricted = GetLastError() == ERROR_ACCESS_DENIED && !Independent(GetCurrentProcess());
      return false;
    }
    CloseHandle(pi.hThread);
    process = pi.hProcess;
    if (!Independent(process)) {
      restricted = true;
      SetEvent(done);
      return false;
    }
    HANDLE wait[]{ready, process};
    return WaitForMultipleObjects(2, wait, FALSE, 1200) == WAIT_OBJECT_0 && Alive(process);
  }
};

// The watchdog has no connection to the browser. Unknown input includes
// a lock screen, a disconnected session or an unrecognized desktop. Hold
// the original handles across that interval and re-validate before returning.
template <typename ReadInput, typename Return>
int Monitor(Watch& watch, HANDLE gateway, HANDLE game, ReadInput input, Return goHome) {
  auto last = GetTickCount64();
  bool returning = false;
  for (;;) {
    if (WaitForSingleObject(watch.beat, 60) == WAIT_OBJECT_0) last = GetTickCount64();
    const auto current = input();
    if (!Alive(watch.process) || !Alive(gateway) || !Alive(game) || GetTickCount64() - last > 1600 ||
        current == Input::Unknown) returning = true;
    if (current == Input::Home && (returning || WaitForSingleObject(watch.done, 0) == WAIT_OBJECT_0)) return 0;
    if (returning && current == Input::Game && goHome()) return 0;
  }
}

}  // namespace desktop
