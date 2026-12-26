#include <windows.h>
#include <tlhelp32.h>

#include "../dll/background.h"
#include "../dll/slot_image.h"
#include <cstdio>
#include <filesystem>
#include <string>
#include <vector>

namespace {

struct Handle {
  HANDLE value = nullptr;
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};

// The game itself runs without this lock. Only the brief UIA startup phase
// competes for a single launcher in the interactive session.
struct StartupLock {
  Handle mutex;
  bool owned = false;
  bool Acquire() {
    mutex.value = CreateMutexW(nullptr, FALSE, L"Local\\Civ2Agent-UIA-Startup");
    if (!mutex.value) return false;
    const DWORD wait = WaitForSingleObject(mutex.value, 60000);
    owned = wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED;
    return owned;
  }
  ~StartupLock() { if (owned) ReleaseMutex(mutex.value); }
};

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

bool DefaultInstall(const std::wstring& game) {
  namespace fs = std::filesystem;
  auto reserved = [](const fs::path& image) {
    const auto directory = image.parent_path();
    const auto root = directory.parent_path();
    const auto manifest = root / L"slot.json";
    const bool present = GetFileAttributesW(manifest.c_str()) != INVALID_FILE_ATTRIBUTES ||
                         GetLastError() != ERROR_FILE_NOT_FOUND;
    return civ2::ReservedSlotGame(directory.filename().native(), root.filename().native(), present);
  };
  std::error_code ec;
  const auto path = fs::absolute(fs::path(game) / L"civ2.exe", ec);
  if (ec || reserved(path.lexically_normal())) return false;
  // Also resolve a junction, short name or symlink pointing into a slot.
  const auto actual = fs::canonical(path, ec);
  return !ec && !reserved(actual);
}

// Keep the already verified handle. Reopening by PID could select another
// process if this one exited in the meantime.
bool Inject(HANDLE process, const std::wstring& dll) {
  SIZE_T bytes = (dll.size() + 1) * sizeof(wchar_t);
  void* remote = VirtualAllocEx(process, nullptr, bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!remote) return false;
  if (!WriteProcessMemory(process, remote, dll.c_str(), bytes, nullptr)) {
    VirtualFreeEx(process, remote, 0, MEM_RELEASE);
    return false;
  }
  auto load = reinterpret_cast<LPTHREAD_START_ROUTINE>(GetProcAddress(GetModuleHandleW(L"kernel32.dll"),
                                                                      "LoadLibraryW"));
  HANDLE thread = CreateRemoteThread(process, nullptr, 0, load, remote, 0, nullptr);
  if (!thread) {
    wprintf(L"CreateRemoteThread failed %lu\n", GetLastError());
    VirtualFreeEx(process, remote, 0, MEM_RELEASE);
    return false;
  }
  const bool finished = WaitForSingleObject(thread, 20000) == WAIT_OBJECT_0;
  DWORD code = 0;
  if (finished) GetExitCodeThread(thread, &code);
  CloseHandle(thread);
  if (finished) VirtualFreeEx(process, remote, 0, MEM_RELEASE);
  if (!code) wprintf(L"LoadLibraryW returned NULL\n");
  return code != 0;
}

bool LaunchUia(const std::wstring& game, std::wstring& desktop, Handle& launcherProcess) {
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
  if (!CreateProcessW(launcher.c_str(), mutable_cmd.data(), nullptr, nullptr, FALSE, 0, nullptr, game.c_str(), &si,
                      &pi)) {
    wprintf(L"启动 Civ2UIALauncher 失败 %lu\n", GetLastError());
    return false;
  }
  CloseHandle(pi.hThread);
  launcherProcess.value = pi.hProcess;
  return true;
}

struct GameWindow {
  DWORD pid = 0;
  bool uncertain = false;
};

BOOL CALLBACK CheckWindow(HWND hwnd, LPARAM data) {
  auto& game = *reinterpret_cast<GameWindow*>(data);
  DWORD owner = 0;
  if (!GetWindowThreadProcessId(hwnd, &owner)) return TRUE;
  if (owner == game.pid) return TRUE;
  Handle proc;
  proc.value = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, owner);
  wchar_t image[32768]{};
  DWORD size = _countof(image);
  if (!proc.value || !QueryFullProcessImageNameW(proc.value, 0, image, &size)) {
    game.uncertain = true;
    return FALSE;
  }
  const auto file = wcsrchr(image, L'\\');
  if (!file || _wcsicmp(file, L"\\civ2.exe")) return TRUE;
  if (game.pid) {
    game.uncertain = true;
    return FALSE;
  }
  game.pid = owner;
  return TRUE;
}

DWORD GameOnDesktop(HDESK desktop) {
  GameWindow window;
  if (!EnumDesktopWindows(desktop, CheckWindow, reinterpret_cast<LPARAM>(&window)) || window.uncertain) return 0;
  return window.pid;
}

bool MatchesInstall(HANDLE proc, const std::wstring& game) {
  if (!civ2::SlotId().empty()) return civ2::MatchesSlotImage(proc);
  wchar_t image[32768]{};
  DWORD size = _countof(image);
  const bool known = QueryFullProcessImageNameW(proc, 0, image, &size) != FALSE;
  std::error_code ec;
  return known && std::filesystem::equivalent(image, game + L"\\civ2.exe", ec);
}

// An unfamiliar directory name alone never exempts a live process from the
// stock singleton check. Verify its slot-specific image, including the mutex.
bool VerifiedSibling(HANDLE proc) {
  namespace fs = std::filesystem;
  wchar_t image[32768]{};
  DWORD size = _countof(image);
  if (!QueryFullProcessImageNameW(proc, 0, image, &size)) return false;
  std::error_code ec;
  const auto exe = fs::canonical(image, ec);
  if (ec || _wcsicmp(exe.filename().c_str(), L"civ2.exe")) return false;
  const auto root = exe.parent_path().parent_path();
  auto name = root.native();
  // Some filesystem implementations retain the extended prefix on canonical
  // local paths; the selector itself only accepts ordinary drive paths.
  if (name.rfind(L"\\\\?\\", 0) == 0) name.erase(0, 4);
  const auto slot = civ2::ParseSlotDirectory(name);
  if (!slot.valid || _wcsicmp(exe.parent_path().filename().c_str(), L"game")) return false;
  const DWORD attrs = GetFileAttributesW((root / L"slot.json").c_str());
  return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) &&
         civ2::SlotImageAllowed(exe.c_str(), slot.id);
}

enum class Admission { Ready, Starting, Refuse };

Admission CheckLaunch(const std::wstring& game, DWORD existing = 0) {
  // Discovery runs only at launch. The normal control path goes directly to
  // the per-slot pipe and verifies its actual process rather than scanning.
  Handle snap;
  snap.value = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap.value == INVALID_HANDLE_VALUE) return Admission::Refuse;
  PROCESSENTRY32W pe{};
  pe.dwSize = sizeof(pe);
  if (!Process32FirstW(snap.value, &pe)) return Admission::Refuse;
  bool found = false;
  do {
    // Civ2UIA startup remains a shared operation across installations.
    if (!_wcsicmp(pe.szExeFile, L"Civ2UIALauncher.exe")) return Admission::Starting;
    if (!civ2::SlotId().empty() || _wcsicmp(pe.szExeFile, L"civ2.exe")) continue;
    Handle process;
    process.value = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
    if (!process.value) return Admission::Refuse;
    if (pe.th32ProcessID == existing) {
      if (found || !MatchesInstall(process.value, game)) return Admission::Refuse;
      found = true;
    } else if (!VerifiedSibling(process.value)) {
      return Admission::Refuse;
    }
  } while (Process32NextW(snap.value, &pe));
  if (GetLastError() != ERROR_NO_MORE_FILES || (existing && !found)) return Admission::Refuse;
  return Admission::Ready;
}

bool ReadyDefault(const std::wstring& game) {
  ULONG pid = 0;
  Handle server;
  {
    // Release the single-client pipe before inspecting any siblings.
    Handle pipe;
    pipe.value = CreateFileW(civ2::kPipeName, GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (pipe.value == INVALID_HANDLE_VALUE || !GetNamedPipeServerProcessId(pipe.value, &pid) || !pid) return false;
    server.value = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!server.value || !MatchesInstall(server.value, game)) return false;
  }
  return CheckLaunch(game, pid) == Admission::Ready && WaitForSingleObject(server.value, 0) == WAIT_TIMEOUT;
}

ULONGLONG Created(HANDLE process) {
  FILETIME birth{}, exit{}, kernel{}, user{};
  if (!GetProcessTimes(process, &birth, &exit, &kernel, &user)) return 0;
  return (static_cast<ULONGLONG>(birth.dwHighDateTime) << 32) | birth.dwLowDateTime;
}

// Keep the checked inputs stable through UIA startup. The preferences file
// itself is deliberately writable, and never inspected on a live-game exit.
struct SlotInputs {
  Handle game, launcher, uia, home;
};

bool IndependentFile(Handle& file, const std::wstring& path, bool writable = false) {
  file.value = CreateFileW(path.c_str(), writable ? FILE_READ_ATTRIBUTES : GENERIC_READ,
                           FILE_SHARE_READ | (writable ? FILE_SHARE_WRITE : 0), nullptr,
                           OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  BY_HANDLE_FILE_INFORMATION info{};
  return file.value != INVALID_HANDLE_VALUE && GetFileInformationByHandle(file.value, &info) &&
         info.nNumberOfLinks == 1 && !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT |
             FILE_ATTRIBUTE_DIRECTORY | (writable ? FILE_ATTRIBUTE_READONLY : 0)));
}

bool ProfileReady(SlotInputs& files) {
  const auto& slot = civ2::Slot();
  const auto home = slot.root + L"\\home";
  files.home.value = CreateFileW(home.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                  nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS |
                                  FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  BY_HANDLE_FILE_INFORMATION info{};
  Handle profile;
  if (!GetFileInformationByHandle(files.home.value, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
      !IndependentFile(profile, slot.Profile(), true)) return false;
  // An existing Windows INI mapping could bypass the absolute filename.
  const auto key = L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\IniFileMapping\\" + slot.Suffix() + L".ini";
  for (auto view : {KEY_WOW64_32KEY, KEY_WOW64_64KEY}) {
    HKEY mapped = nullptr;
    const auto status = RegOpenKeyExW(HKEY_LOCAL_MACHINE, key.c_str(), 0, KEY_READ | view, &mapped);
    if (status == ERROR_SUCCESS) RegCloseKey(mapped);
    if (status != ERROR_FILE_NOT_FOUND) return false;
  }
  return true;
}

bool NoSharedProfile(HANDLE file) {
  // The supported UIA pair uses its own launcher INI. A build that
  // independently names the game profile must be reviewed before use.
  LARGE_INTEGER length{};
  if (!GetFileSizeEx(file, &length) || length.QuadPart <= 0 || length.QuadPart > 64 * 1024 * 1024) return false;
  std::string data(static_cast<size_t>(length.QuadPart), '\0');
  DWORD got = 0;
  if (!ReadFile(file, data.data(), static_cast<DWORD>(data.size()), &got, nullptr) || got != data.size()) return false;
  for (auto& c : data) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
  return data.find("civ.ini", 0, 8) == std::string::npos &&
         data.find("c\0i\0v\0.\0i\0n\0i\0\0", 0, 16) == std::string::npos;
}

bool SlotAvailable(const std::wstring& game, SlotInputs& files) {
  const auto pipe = civ2::PipeName();
  if (WaitNamedPipeW(pipe.c_str(), 1) || GetLastError() != ERROR_FILE_NOT_FOUND) return false;
  const auto key = L"Civ2AgentP1-" + civ2::Slot().Suffix() + L"_";
  Handle running;
  running.value = OpenMutexW(SYNCHRONIZE, FALSE, key.c_str());
  if (running.value || GetLastError() != ERROR_FILE_NOT_FOUND) return false;
  return ProfileReady(files) && IndependentFile(files.game, game + L"\\civ2.exe") &&
         IndependentFile(files.launcher, game + L"\\Civ2UIALauncher.exe") &&
         IndependentFile(files.uia, game + L"\\Civ2UIA.dll") &&
         NoSharedProfile(files.launcher.value) && NoSharedProfile(files.uia.value) &&
         civ2::SlotImageAllowed((game + L"\\civ2.exe").c_str(), civ2::SlotId());
}

}  // namespace

// The install directory comes from --game or CIV2AGENT_GAME. civ2session.py
// resolves .env and game.json, then passes --background-game so a stale launcher cannot start on Default.
int wmain(int argc, wchar_t** argv) {
  if (!civ2::SlotValid()) {
    wprintf(L"CIV2AGENT_SLOT_DIR 无效，拒绝启动\n");
    return 1;
  }
  const bool scoped = !civ2::SlotId().empty();
  std::wstring game;
  for (int i = 1; i < argc; ++i) {
    if (wcscmp(argv[i], L"--game") == 0 || wcscmp(argv[i], L"--background-game") == 0) {
      if (i + 1 >= argc || (scoped && (!game.empty() || !argv[i+1][0]))) return 1;
      game = argv[++i];
    }
  }
  if (scoped) {
    for (auto& c : game) if (c == L'/') c = L'\\';
    const auto expected = civ2::Slot().GameDir();
    wchar_t env[32768]{};
    SetLastError(ERROR_SUCCESS);
    const auto n = GetEnvironmentVariableW(L"CIV2AGENT_GAME", env, _countof(env));
    if (n >= _countof(env) || (!n && GetLastError() != ERROR_ENVVAR_NOT_FOUND)) return 1;
    for (DWORD i = 0; i < n; ++i) if (env[i] == L'/') env[i] = L'\\';
    if ((!game.empty() && _wcsicmp(game.c_str(), expected.c_str())) || (n && _wcsicmp(env, expected.c_str()))) {
      wprintf(L"游戏目录不属于指定槽位\n");
      return 1;
    }
    game = expected;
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
  if (!scoped && !DefaultInstall(game)) {
    wprintf(L"无法确认是独立的默认安装，槽位副本必须指定 CIV2AGENT_SLOT_DIR\n");
    return 1;
  }
  if (!scoped && WaitNamedPipeW(civ2::kPipeName, 300)) {
    if (!ReadyDefault(game)) {
      wprintf(L"默认游戏的运行目录或管道进程不符，拒绝复用\n");
      return 1;
    }
    wprintf(L"civ2agent 管道已在运行\n");
    return 0;
  }
  std::wstring dll = ExeDir() + L"\\civ2agent.dll";
  if (!Exists(dll)) {
    wprintf(L"找不到 %ls\n", dll.c_str());
    return 1;
  }
  // The CLI probes this object to distinguish "not started" from "starting".
  // Its lifetime covers the entire attempt, including the UIA startup queue.
  Handle attempt;
  {
    const std::wstring key = L"Global\\Civ2Agent-Launch-" +
                             (scoped ? civ2::Slot().Suffix() : std::wstring(L"default"));
    SetLastError(ERROR_SUCCESS);
    attempt.value = CreateMutexW(nullptr, FALSE, key.c_str());
    if (!attempt.value || GetLastError() == ERROR_ALREADY_EXISTS) {
      wprintf(L"此槽位已有启动任务，或无法核实启动锁\n");
      return 1;
    }
  }
  StartupLock startup;
  if (!startup.Acquire()) {
    wprintf(L"未能独占 Civ2UIA 启动阶段\n");
    return 1;
  }
  SlotInputs files;
  if (scoped && !SlotAvailable(game, files)) {
    wprintf(L"槽位已占用或独立配置与游戏副本校验失败，未启动\n");
    return 1;
  }
  auto admission = CheckLaunch(game);
  for (int i = 0; i < 40 && admission == Admission::Starting; ++i) {
    Sleep(250);
    admission = CheckLaunch(game);
  }
  if (admission != Admission::Ready) {
    wprintf(L"游戏或启动器仍占用此安装，或无法核实其他进程归属\n");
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
  std::wstring name = civ2::DesktopPrefix(civ2::Slot()) + std::to_wstring(GetCurrentProcessId()) + L"-" +
                      std::to_wstring(GetTickCount64());
  SetLastError(ERROR_SUCCESS);
  HDESK desktop = CreateDesktopW(name.c_str(), nullptr, nullptr, 0,
                                DESKTOP_CREATEWINDOW | DESKTOP_ENUMERATE | DESKTOP_READOBJECTS, nullptr);
  if (!desktop || GetLastError() == ERROR_ALREADY_EXISTS) {
    wprintf(L"无法创建游戏专用桌面 %lu\n", GetLastError());
    if (desktop) CloseDesktop(desktop);
    return 1;
  }
  Handle launcher;
  if (civ2::DesktopName(desktop) != name || !LaunchUia(game, name, launcher)) {
    CloseDesktop(desktop);
    return 1;
  }
  DWORD pid = 0;
  for (int i = 0; i < 120 && !pid; ++i) {
    Sleep(500);
    pid = GameOnDesktop(desktop);
  }
  Handle process;
  if (pid) process.value = OpenProcess(SYNCHRONIZE | PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION |
                                      PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ, FALSE, pid);
  const auto started = Created(launcher.value);
  const auto birth = process.value ? Created(process.value) : 0;
  DWORD session = 0, owner = 0;
  if (process.value) Sleep(800);
  const bool verified = process.value && GetProcessId(process.value) == pid && started && birth >= started &&
      ProcessIdToSessionId(GetCurrentProcessId(), &session) && ProcessIdToSessionId(pid, &owner) &&
      session == owner && MatchesInstall(process.value, game) && GameOnDesktop(desktop) == pid &&
      WaitForSingleObject(process.value, 0) == WAIT_TIMEOUT;
  CloseDesktop(desktop);
  if (!verified) {
    wprintf(L"未在游戏专用桌面找到指定目录的 civ2.exe\n");
    return 1;
  }
  if (!Inject(process.value, dll)) {
    wprintf(L"注入失败\n");
    return 1;
  }
  if (scoped) {
    if (WaitForSingleObject(launcher.value, 10000) != WAIT_OBJECT_0 ||
        WaitForSingleObject(process.value, 0) != WAIT_TIMEOUT) {
      wprintf(L"无法核实启动器退出和游戏存活状态\n");
      return 1;
    }
    wprintf(L"CIV2AGENT_STARTED %ls %lu %llu\n", civ2::Slot().Suffix().c_str(), pid, birth);
    return 0;
  }
  wprintf(L"已注入 pid=%lu\n", pid);
  return 0;
}
