#include <windows.h>
#include <tlhelp32.h>

#include "../dll/background.h"
#include <cstdio>
#include <filesystem>
#include <string>
#include <vector>

namespace {

std::wstring ExeDir() {
  wchar_t path[MAX_PATH] = {};
  GetModuleFileNameW(nullptr, path, MAX_PATH);
  std::wstring dir = path;
  auto slash = dir.find_last_of(L"\\/");
  if (slash != std::wstring::npos) dir.resize(slash);
  return dir;
}

bool Exists(const std::wstring& path) {
  DWORD attr = GetFileAttributesW(path.c_str());
  return attr != INVALID_FILE_ATTRIBUTES;
}

DWORD FindPid(const wchar_t* name) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return 0;
  PROCESSENTRY32W pe{};
  pe.dwSize = sizeof(pe);
  DWORD pid = 0;
  if (Process32FirstW(snap, &pe)) {
    do {
      if (_wcsicmp(pe.szExeFile, name) == 0) {
        pid = pe.th32ProcessID;
        break;
      }
    } while (Process32NextW(snap, &pe));
  }
  CloseHandle(snap);
  return pid;
}

bool Inject(DWORD pid, const std::wstring& dll) {
  HANDLE process = OpenProcess(PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION |
                                   PROCESS_VM_WRITE | PROCESS_VM_READ,
                               FALSE, pid);
  if (!process) {
    wprintf(L"OpenProcess failed %lu\n", GetLastError());
    return false;
  }
  SIZE_T bytes = (dll.size() + 1) * sizeof(wchar_t);
  void* remote = VirtualAllocEx(process, nullptr, bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!remote) {
    CloseHandle(process);
    return false;
  }
  if (!WriteProcessMemory(process, remote, dll.c_str(), bytes, nullptr)) {
    VirtualFreeEx(process, remote, 0, MEM_RELEASE);
    CloseHandle(process);
    return false;
  }
  auto load = reinterpret_cast<LPTHREAD_START_ROUTINE>(GetProcAddress(GetModuleHandleW(L"kernel32.dll"),
                                                                      "LoadLibraryW"));
  HANDLE thread = CreateRemoteThread(process, nullptr, 0, load, remote, 0, nullptr);
  if (!thread) {
    wprintf(L"CreateRemoteThread failed %lu\n", GetLastError());
    VirtualFreeEx(process, remote, 0, MEM_RELEASE);
    CloseHandle(process);
    return false;
  }
  WaitForSingleObject(thread, 20000);
  DWORD code = 0;
  GetExitCodeThread(thread, &code);
  CloseHandle(thread);
  VirtualFreeEx(process, remote, 0, MEM_RELEASE);
  CloseHandle(process);
  if (!code) wprintf(L"LoadLibraryW returned NULL\n");
  return code != 0;
}

bool LaunchUia(const std::wstring& game, std::wstring& desktop) {
  std::wstring launcher = game + L"\\Civ2UIALauncher.exe";
  std::wstring exe = game + L"\\civ2.exe";
  std::wstring uia = game + L"\\Civ2UIA.dll";
  if (!Exists(launcher) || !Exists(uia)) {
    wprintf(L"缺少 Civ2UIALauncher.exe 或 Civ2UIA.dll\n");
    return false;
  }
  std::wstring cmd = L"\"" + launcher + L"\" -play -exe \"" + exe + L"\" -dll \"" + uia + L"\"";
  std::vector<wchar_t> mutable_cmd(cmd.begin(), cmd.end());
  mutable_cmd.push_back(0);
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.lpDesktop = desktop.data();
  PROCESS_INFORMATION pi{};
  if (!CreateProcessW(nullptr, mutable_cmd.data(), nullptr, nullptr, FALSE, 0, nullptr, game.c_str(), &si,
                      &pi)) {
    wprintf(L"启动 Civ2UIALauncher 失败 %lu\n", GetLastError());
    return false;
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return true;
}

struct GameWindow {
  DWORD pid;
  bool found;
};

BOOL CALLBACK CheckWindow(HWND hwnd, LPARAM data) {
  auto& game = *reinterpret_cast<GameWindow*>(data);
  DWORD owner = 0;
  GetWindowThreadProcessId(hwnd, &owner);
  if (owner != game.pid) return TRUE;
  game.found = true;
  return FALSE;
}

bool MatchesInstall(DWORD pid, const std::wstring& game) {
  HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!proc) return false;
  wchar_t image[32768]{};
  DWORD size = _countof(image);
  const bool known = QueryFullProcessImageNameW(proc, 0, image, &size) != FALSE;
  CloseHandle(proc);
  std::error_code ec;
  return known && std::filesystem::equivalent(image, game + L"\\civ2.exe", ec);
}

}  // namespace

// The install directory comes from --game or CIV2AGENT_GAME. civ2session.py
// resolves .env and game.json, then passes --background-game so a stale launcher cannot start on Default.
int wmain(int argc, wchar_t** argv) {
  std::wstring game;
  for (int i = 1; i < argc; ++i) {
    if ((wcscmp(argv[i], L"--game") == 0 || wcscmp(argv[i], L"--background-game") == 0) && i + 1 < argc)
      game = argv[++i];
  }
  if (game.empty()) {
    wchar_t env[32768] = {};
    DWORD n = GetEnvironmentVariableW(L"CIV2AGENT_GAME", env, 32768);
    if (n > 0 && n < 32768) game = env;
  }
  if (game.empty()) {
    wprintf(L"没有游戏目录。用 --game 指定，或设置 CIV2AGENT_GAME；civ2session.py 会自动传。\n");
    return 1;
  }
  if (!Exists(game + L"\\civ2.exe")) {
    wprintf(L"目录里没有 civ2.exe：%ls\n", game.c_str());
    return 1;
  }
  if (WaitNamedPipeW(civ2::kPipeName, 300)) {
    wprintf(L"civ2agent 管道已在运行\n");
    return 0;
  }
  std::wstring dll = ExeDir() + L"\\civ2agent.dll";
  if (!Exists(dll)) {
    wprintf(L"找不到 %ls\n", dll.c_str());
    return 1;
  }
  if (FindPid(L"civ2.exe") || FindPid(L"Civ2UIALauncher.exe")) {
    wprintf(L"已有游戏或启动器运行，不能接管其他桌面上的游戏\n");
    return 1;
  }
  // The session starts this launcher outside the gateway's Windows job.
  // Fail before creating the game if the host did not allow that.
  BOOL grouped = TRUE;
  if (!IsProcessInJob(GetCurrentProcess(), nullptr, &grouped) || grouped) {
    wprintf(L"启动器仍在受控进程组内或无法确认，未启动游戏\n");
    return 1;
  }
  // Keep this handle open until the child has created its own window. Civ2UIA
  // and the game's own file dialogs then share the same non-input desktop.
  std::wstring name = civ2::kDesktopPrefix + std::to_wstring(GetCurrentProcessId()) + L"-" +
                      std::to_wstring(GetTickCount64());
  HDESK desktop = CreateDesktopW(name.c_str(), nullptr, nullptr, 0,
                                DESKTOP_CREATEWINDOW | DESKTOP_ENUMERATE | DESKTOP_READOBJECTS, nullptr);
  if (!desktop) {
    wprintf(L"无法创建游戏专用桌面 %lu\n", GetLastError());
    return 1;
  }
  if (!LaunchUia(game, name)) {
    CloseDesktop(desktop);
    return 1;
  }
  GameWindow window{};
  for (int i = 0; i < 120 && !window.found; ++i) {
    Sleep(500);
    window.pid = FindPid(L"civ2.exe");
    if (window.pid) EnumDesktopWindows(desktop, CheckWindow, reinterpret_cast<LPARAM>(&window));
  }
  CloseDesktop(desktop);
  const DWORD pid = window.pid;
  if (!window.found || !MatchesInstall(pid, game)) {
    wprintf(L"未在游戏专用桌面找到指定目录的 civ2.exe\n");
    return 1;
  }
  Sleep(800);
  if (!Inject(pid, dll)) {
    wprintf(L"注入失败\n");
    return 1;
  }
  wprintf(L"已注入 pid=%lu\n", pid);
  return 0;
}
