// One consent window per request, on the Windows host only. Its stdin/stdout
// are private pipes to the gateway. No listener, screen capture or input relay.
#include "session.h"

#include "controls.h"
#include "watch.h"
#include <thread>

namespace {
using namespace desktop;

bool Report(const std::string& line) {
  const auto data = line + "\n";
  DWORD n = 0;
  return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), data.data(), static_cast<DWORD>(data.size()), &n, nullptr)
         && n == data.size();
}

// Never block the local return path waiting for a browser or the gateway.
std::string Receive() {
  static std::string buf;
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  DWORD bytes = 0;
  if (!PeekNamedPipe(in, nullptr, 0, nullptr, &bytes, nullptr)) return "stop";
  if (bytes) {
    char data[128];
    DWORD n = 0;
    if (bytes > sizeof(data) || !ReadFile(in, data, bytes, &n, nullptr) || !n) return "stop";
    buf.append(data, n);
  }
  if (buf.size() > 128) return "stop";
  const auto end = buf.find('\n');
  if (end == std::string::npos) return {};
  const auto command = buf.substr(0, end);
  buf.erase(0, end + 1);
  return command;
}

std::string WaitCommand(const Handles& h, DWORD timeout) {
  const auto until = GetTickCount64() + timeout;
  while (GetTickCount64() < until && Alive(h.gateway)) {
    auto command = Receive();
    if (!command.empty()) return command;
    Sleep(15);
  }
  return "stop";
}

std::wstring Differences(unsigned mask) {
  if (mask == 128) return L"网关重启前的对照已丢失，请人工复核当前局面。";
  const wchar_t* labels[] = {L"回合", L"文明", L"城市", L"单位", L"地图与外交", L"弹窗", L"其他状态"};
  std::wstring text;
  for (int i = 0; i < 7; ++i) {
    if (mask & (1u << i)) {
      if (!text.empty()) text += L"、";
      text += labels[i];
    }
  }
  return text.empty() ? L"可见局面未变化" : L"变化项　" + text;
}

std::string Ask(const Handles& h, const std::string& command, ULONGLONG& acceptedAt) {
  const bool review = command.rfind("review ", 0) == 0;
  const bool exited = command == "exited";
  const bool manual = command == "manual";
  const bool prompt = command == "prompt";
  if ((!prompt && !review && !exited && !manual) || Current(h) != Input::Home) return "cancel";
  Panel panel;
  RECT work{};
  if (!SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0)) return "cancel";
  const auto title = L"Civ2Agent · 本机确认 · 进程 " + std::to_wstring(h.pid);
  HWND win = CreateWindowExW(WS_EX_APPWINDOW, kClass, title.c_str(), WS_CAPTION | WS_SYSMENU,
                             work.right - 478, work.bottom - 246, 462, 230,
                             nullptr, nullptr, GetModuleHandleW(nullptr), &panel);
  if (!win) return "cancel";
  std::wstring text;
  if (review) {
    text = Differences(strtoul(command.c_str() + 7, nullptr, 10)) +
           L"\n允许新玩家重新核对并接续这局游戏？\n如果手工存读档或换了对局，请保持暂停。";
  } else if (exited) {
    text = L"游戏进程已退出。允许核对并转入退出恢复流程？\n这不会自动恢复文件或解除活动锁。";
  } else if (manual) {
    text = L"可能已手动存读档、换局或打开系统窗口，自动操作保持暂停。\n可返回游戏处理窗口或手动退出。";
  } else {
    text = L"观察页请求切换整个 Windows 桌面。确认后将暂停自动操作。\n"
           L"按 Ctrl + Alt + F11 或点「返回原桌面」即可回来。\n请先完成正在进行的输入或拖动。";
  }
  bool valid = Control(win, text.c_str(), 0, 18, 16, 408, 72) != nullptr;
  if (prompt) {
    panel.check = Control(win, L"只查看且局面未变时，允许重新领权核对后接续", 10, 18, 90, 406, 28, BS_AUTOCHECKBOX);
    valid = valid && panel.check;
  }
  valid = valid && Control(win, prompt ? L"取消" : L"保持暂停", Cancel, 18, 136, 104, 34);
  if (!exited) valid = valid && Control(win, L"切到游戏桌面", Enter, 140, 136, 132, 34);
  if (review || exited) valid = valid && Control(win, L"允许重新核对", Resume, 290, 136, 132, 34);
  // Never activate the confirmation over a user's current work. No default
  // button or generic Enter key can authorize a desktop change.
  ShowWindow(win, SW_SHOWNOACTIVATE);
  const auto until = GetTickCount64() + 30000;
  while (valid && panel.choice == None && GetTickCount64() < until && Alive(h.gateway) &&
         Current(h) == Input::Home && Receive().empty()) {
    Pump();
    Sleep(25);
  }
  bool automatic = panel.check && SendMessageW(panel.check, BM_GETCHECK, 0, 0) == BST_CHECKED;
  DestroyWindow(win);
  if (Current(h) != Input::Home || GetTickCount64() >= until) return "cancel";
  if (panel.choice == Enter && !exited && panel.chosenAt) {
    acceptedAt = panel.chosenAt;
    return automatic ? "auto" : "accept";
  }
  if (panel.choice == Resume && (review || exited)) return "approve";
  return "cancel";
}

int WatchLoop(Handles& h, DWORD helper) {
  if (!Independent(GetCurrentProcess())) return 1;
  Watch watch;
  watch.process = OpenProcess(SYNCHRONIZE, FALSE, helper);
  if (!Alive(watch.process) || !SameSession(helper, h.session) || !watch.Events(helper, false) ||
      Current(h) != Input::Home || !SetEvent(watch.ready)) return 1;
  return Monitor(watch, h.gateway, h.game, [&] { return Current(h); }, [&] { return ReturnHome(h); });
}

bool WritersIdle() {
  if (GetFileAttributesW(L".desktop.json") == INVALID_FILE_ATTRIBUTES) return false;
  HANDLE exclusive = CreateFileW(L".desktop.writers", GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS,
                                  FILE_ATTRIBUTE_NORMAL, nullptr);
  if (exclusive == INVALID_HANDLE_VALUE) return false;
  CloseHandle(exclusive);
  return true;
}

int Visit(Handles& h, ReturnPanel& panel, ULONGLONG acceptedAt) {
  Watch watch;
  if (!WritersIdle() || !watch.Start() || !Report("ready")) return 1;
  const auto until = acceptedAt + 3000;
  while (GetTickCount64() < until && Alive(h.gateway) && Alive(h.game) && Alive(watch.process) &&
         !panel.back && Current(h) == Input::Home) {
    SetEvent(watch.beat);
    auto command = Receive();
    if (command.empty()) { Sleep(15); continue; }
    if (command != "enter" || !VerifyWindow(h) || IsIconic(h.window) || !WritersIdle() ||
        !Alive(watch.process) || !Independent(watch.process) || !Alive(h.gateway) || !Alive(h.game) ||
        GetTickCount64() - panel.last > 500 || Current(h) != Input::Home || GetTickCount64() >= until) break;
    // No other code in this program can switch TO the game.
    const bool entered = SwitchDesktop(h.target) && Current(h) == Input::Game;
    bool returning = !entered || !Report("entered " + std::to_string(GetTickCount64() - acceptedAt));
    bool requested = false;
    for (;;) {
      SetEvent(watch.beat);
      if (!returning) {
        const bool fault = GetTickCount64() - panel.last > 1000 || !Alive(watch.process) ||
            !Alive(h.game) || !Alive(h.gateway) || !Receive().empty() || Current(h) != Input::Game;
        returning = fault || panel.back;
        requested = !fault && panel.requestedAt != 0;
      }
      if (returning && ReturnHome(h)) {
        SetEvent(watch.done);
        if (requested) {
          const auto elapsed = GetTickCount64() - panel.requestedAt;
          Report(std::string(panel.hotkey ? "returned hotkey " : "returned button ") + std::to_string(elapsed));
        } else Report(entered ? "forced_return" : "not_entered");
        return 0;
      }
      // The session may have locked between the input check and the switch.
      // A later recovery must ask for approval even if the position is equal.
      if (returning) requested = false;
      Sleep(35);
    }
  }
  if (Current(h) == Input::Home) SetEvent(watch.done);
  return 1;
}

DWORD Number(const wchar_t* str) {
  wchar_t* rest = nullptr;
  auto value = wcstoul(str, &rest, 10);
  return !value || *rest ? 0 : value;
}

int Main() {
  const bool watcher = __argc == 8 && !wcscmp(__wargv[1], L"--watch");
  if (!watcher && __argc != 6) return 1;
  const auto arg = __wargv + (watcher ? 3 : 1);
  Handles h;
  if (!OpenHome(h, Number(arg[0]), Number(arg[1]))) return 1;
  if (watcher) {
    if (!OpenGame(h, Number(arg[2]), arg[3], arg[4])) return 1;
    return WatchLoop(h, Number(__wargv[2]));
  }
  if (!RegisterControls()) return 1;
  const auto origin = Origin(h);
  if (origin.empty() || !Report("home " + origin)) return 1;
  const auto command = WaitCommand(h, 8000);
  if (command == "stop") return 0;
  h.pid = Number(arg[2]);
  if (command != "exited" && !OpenGame(h, Number(arg[2]), arg[3], arg[4])) return 1;
  ULONGLONG acceptedAt = 0;
  const auto answer = Ask(h, command, acceptedAt);
  if (!Report(answer)) return 1;
  if (answer != "auto" && answer != "accept") return 0;
  if (WaitCommand(h, 2500) != "arm" || Current(h) != Input::Home || IsIconic(h.window)) return 1;
  ReturnPanel panel;
  std::thread controls([&] { panel.Run(h.target); });
  const auto until = GetTickCount64() + 700;
  while (!panel.ready && !panel.back && GetTickCount64() < until) Sleep(10);
  int result = panel.ready && !panel.back ? Visit(h, panel, acceptedAt) : 1;
  panel.stop = true;
  controls.join();
  return result;
}
}  // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  return Main();
}
