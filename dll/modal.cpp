#include "internal.h"
#include "jsonutil.h"

#include <algorithm>

namespace civ2 {
namespace detail {

ModalKind CurrentModal() {
  if (!MatchLive()) return ModalKind::None;
  if (ReadIntAt(kVaViewWindow + kViewOpen) > 0) return ModalKind::View;
  if (ReadIntAt(kVaPediaStage) != 0 || ReadIntAt(kVaPediaLive) != 0) return ModalKind::Pedia;
  return ModalKind::None;
}

std::string CloseOnlyDialog(const std::string& title, const std::string& text) {
  return "{\"title\":" + JsonString(title) + ",\"text\":" + JsonString(text) +
         ",\"kind\":\"controls\",\"via\":\"game\",\"options\":[{\"index\":0,\"text\":" + JsonString("关闭") + "}]}";
}

std::string PediaText(int tech) {
  std::string out = "允许：";
  int shown = 0;
  for (int i = 0; i < 100 && shown < 12; ++i) {
    auto* rule = Rules() + i;
    if (!Readable(rule, sizeof(RulesCivilize))) break;
    if (rule->preq[0] != tech && rule->preq[1] != tech) continue;
    std::string name = TechName(i);
    if (name.empty()) continue;
    if (shown) out += "、";
    out += name;
    ++shown;
  }
  return shown ? out : std::string{};
}

int PediaTech() {
  int page = ReadIntAt(kVaPediaWindow + kPediaPage);
  if (page >= 0 && page < 256) {
    int tech = ReadIntAt(kVaPediaWindow + kPediaEntries + static_cast<unsigned>(page) * 4);
    if (tech >= 0 && tech < 100) return tech;
  }
  int item = ReadIntAt(kVaPediaItem);
  return item >= 0 && item < 100 ? item : -1;
}

// The id on the page, including an improvement or wonder (those are not tech ids).
int PediaItemId() {
  int page = ReadIntAt(kVaPediaWindow + kPediaPage);
  if (page >= 0 && page < 256) {
    int id = ReadIntAt(kVaPediaWindow + kPediaEntries + static_cast<unsigned>(page) * 4);
    if (id >= 0 && id < 512) return id;
  }
  int item = ReadIntAt(kVaPediaItem);
  return item >= 0 && item < 512 ? item : -1;
}

const char* ImprovementRaw(int index) {
  if (index < 0 || index > 66) return nullptr;
  auto* entry = At<std::uint32_t>(kVaImprovements) + index * 2;
  if (!Readable(entry, 4)) return nullptr;
  return SehString(static_cast<int>(*entry));
}

// The paragraph under "@@名字" in Describe.txt, which is the text this page draws.
std::string DescribeBody(const char* name) {
  if (!name || !name[0]) return {};
  char path[MAX_PATH] = {};
  if (!GetModuleFileNameA(nullptr, path, MAX_PATH)) return {};
  char* slash = std::strrchr(path, '\\');
  if (!slash || slash - path + 14 >= MAX_PATH) return {};
  std::memcpy(slash + 1, "Describe.txt", 13);
  HANDLE file = CreateFileA(path, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return {};
  std::string data;
  char chunk[4096];
  DWORD got = 0;
  while (ReadFile(file, chunk, sizeof(chunk), &got, nullptr) && got) data.append(chunk, chunk + got);
  CloseHandle(file);
  const std::string key = std::string("@@") + name;
  auto pos = data.find(key);
  if (pos == std::string::npos) return {};
  pos += key.size();
  if (pos < data.size() && (data[pos] == ' ' || data[pos] == '\t')) {
    while (pos < data.size() && (data[pos] == ' ' || data[pos] == '\t')) ++pos;
  }
  if (pos >= data.size() || (data[pos] != '\r' && data[pos] != '\n')) return {};
  if (data[pos] == '\r') ++pos;
  if (pos < data.size() && data[pos] == '\n') ++pos;
  std::string raw;
  while (pos < data.size() && raw.size() < 480) {
    if (data[pos] == '@' && pos + 1 < data.size() && data[pos + 1] == '@') break;
    raw.push_back(data[pos]);
    ++pos;
  }
  while (!raw.empty() && (raw.back() == '\r' || raw.back() == '\n' || raw.back() == ' ')) raw.pop_back();
  return raw.empty() ? std::string{} : ReadGameText(raw.c_str(), static_cast<int>(raw.size()));
}

std::string PediaBody(int tech) {
  auto* rule = Rules() + tech;
  std::string text;
  if (Readable(rule, sizeof(RulesCivilize))) {
    std::string pre;
    for (int p : {static_cast<int>(rule->preq[0]), static_cast<int>(rule->preq[1])}) {
      if (p < 0) continue;
      std::string name = TechName(p);
      if (name.empty()) continue;
      if (!pre.empty()) pre += "、";
      pre += name;
    }
    if (!pre.empty()) text = "先决条件：" + pre;
  }
  std::string allows = PediaText(tech);
  if (!allows.empty()) {
    if (!text.empty()) text += "\n";
    text += allows;
  }
  return text;
}

std::string PediaJson() {
  int kind = ReadIntAt(kVaPediaKind);
  int tech = PediaTech();
  if ((kind == 1 || kind == 8) && tech >= 0) {
    std::string title = TechName(tech);
    if (title.empty()) title = "科技";
    return CloseOnlyDialog(title, PediaBody(tech));
  }
  // Improvements and wonders share one table (wonder 0 is improvement 39).
  // The production list opens that page with the improvement index, or the
  // production record id (0x3E + index). Units use the unit-type table.
  int id = PediaItemId();
  int impr = id;
  if (id >= kProductionImprovementBase) impr = id - kProductionImprovementBase;
  const char* raw = ImprovementRaw(impr);
  if (!raw && id >= 0 && id < 62) {
    auto* type = Types() + id;
    if (Readable(type, sizeof(UnitType))) raw = SehString(type->string_index);
  }
  std::string title = ReadGameText(raw, 60);
  if (title.empty()) return CloseOnlyDialog("百科", "");
  return CloseOnlyDialog(title, DescribeBody(raw));
}

std::string ViewJson() {
  int civ = ReadIntAt(kVaIntelCiv);
  if (civ < 0 || civ >= kCivSlots) return CloseOnlyDialog("窗口", "");
  auto* head = CivAt(civ);
  std::string text;
  std::string name = CivText(kVaCivName, civ);
  if (!name.empty()) text += name;
  if (Readable(head, sizeof(CivHead))) {
    const char* gov = GovernmentName(head->government);
    if (*gov) {
      if (!text.empty()) text += "\n";
      text += gov;
    }
    if (!text.empty()) text += "\n";
    text += "国库：" + std::to_string(head->gold);
    int units = 0;
    int cities = 0;
    auto* game = G();
    int nu = (std::min)(static_cast<int>(game->total_units), kUnitSlots);
    int nc = (std::min)(static_cast<int>(game->total_cities), kCitySlots);
    for (int i = 0; i < nu; ++i)
      if (Units()[i].id != 0 && Units()[i].civ == civ) ++units;
    for (int i = 0; i < nc; ++i)
      if (Cities()[i].id != 0 && Cities()[i].owner == static_cast<std::uint8_t>(civ)) ++cities;
    text += "\n军事：" + std::to_string(units);
    text += "\n城市：" + std::to_string(cities);
    std::string research = TechName(head->researching);
    if (!research.empty()) text += "\n正在研究：" + research;
  }
  return CloseOnlyDialog("外交部·情报报告", text);
}

std::string ModalScreenJson() {
  switch (CurrentModal()) {
    case ModalKind::Pedia:
      return PediaJson();
    case ModalKind::View:
      return ViewJson();
    case ModalKind::None:
      return {};
  }
  return {};
}

std::string CloseModalScreen(ModalKind kind) {
  if (kind == ModalKind::Pedia) {
    if (SehPediaClose()) return ErrJson("game_fault", "关闭科技页时出错");
    if (auto* stage = At<int>(kVaPediaStage); Readable(stage, sizeof(int))) *stage = 0;
    if (SehPediaDismiss()) return ErrJson("game_fault", "关闭科技页时出错");
    return OkJson(std::string("\"index\":0,\"text\":") + JsonString("关闭") + ",\"via\":\"game\",\"changed\":true,\"dialog\":" +
                  DialogJson());
  }
  if (kind == ModalKind::View) {
    if (SehViewClose()) return ErrJson("game_fault", "关闭情报页时出错");
    return OkJson(std::string("\"index\":0,\"text\":") + JsonString("关闭") + ",\"via\":\"game\",\"changed\":true,\"dialog\":" +
                  DialogJson());
  }
  return ErrJson("no_dialog", "没有打开的界面");
}

// Palace stills keep the view object at kVaThroneView for the whole wait.
// The click handler is installed only when a graphic option is high enough,
// so the pointer plus the wait flag is the signal on a normal game.
bool ThroneWaiting() {
  auto** slot = At<void*>(kVaThroneView);
  if (!Readable(slot, sizeof(void*))) return false;
  void* throne = *slot;
  if (!Readable(throne, kThroneModal + kModalRunning + sizeof(int))) return false;
  auto* modal = static_cast<char*>(throne) + kThroneModal;
  if (*reinterpret_cast<int*>(modal + kModalRunning) == 0) return false;
  int depth = ReadIntAt(kVaModalDepth);
  if (depth < 0 || depth > 14) return false;
  auto** stack = At<void*>(kVaModalStack);
  if (!Readable(stack, 16 * sizeof(void*))) return false;
  return stack[depth] == modal;
}

// A still that waits on a mouse click without showing MSMMWindow.
bool ClickFilmWaiting() {
  if (!g_base || !MatchLive()) return false;
  if (DialogPtr() || CurrentModal() != ModalKind::None) return false;
  if (GameTaxWindowOpen() || GameCityWindowOpen()) return false;
  if (ThroneWaiting()) return true;
  int depth = ReadIntAt(kVaModalDepth);
  if (depth < 0 || depth > 14) return false;
  auto** stack = At<void*>(kVaModalStack);
  if (!Readable(stack, 16 * sizeof(void*))) return false;
  void* modal = stack[depth];
  if (!Readable(modal, kModalHandler + sizeof(void*))) return false;
  auto* base = static_cast<char*>(modal);
  if (*reinterpret_cast<int*>(base + kModalRunning) == 0) return false;
  auto handler = *reinterpret_cast<std::uintptr_t*>(base + kModalHandler);
  auto stub = reinterpret_cast<std::uintptr_t>(g_base) + (kVaClickContinue - kImageBase);
  return handler == stub;
}

// Throne stills keep a scene number on the parent object (this+0x1924).
// Other click-to-continue views leave it unreadable; -1 means no scene.
int FilmScene(void* modal) {
  if (!modal) return -1;
  auto* scene = reinterpret_cast<char*>(modal) - kThroneModal + kThroneScene;
  if (!Readable(scene, sizeof(int))) return -1;
  int value = *reinterpret_cast<int*>(scene);
  return (value >= 0 && value <= 3) ? value : -1;
}

int CurrentFilmScene() {
  if (!ClickFilmWaiting()) return -1;
  int depth = ReadIntAt(kVaModalDepth);
  if (depth < 0 || depth > 14) return -1;
  return FilmScene(At<void*>(kVaModalStack)[depth]);
}

std::string MovieJson() {
  HWND hwnd = MovieWindow();
  bool still = ClickFilmWaiting();
  if (!hwnd && !still) return {};
  std::string text = "按鼠标键继续";
  int scene = CurrentFilmScene();
  if (scene >= 0) text += "\n" + std::to_string(scene);
  if (hwnd) {
    char caption[512] = {};
    GetWindowTextA(hwnd, caption, sizeof(caption));
    std::string title = ReadGameText(caption, 400);
    if (!title.empty()) text = title + "\n" + text;
  }
  return "{\"title\":" + JsonString("奇观") + ",\"text\":" + JsonString(text) +
         ",\"kind\":\"controls\",\"via\":\"game\",\"options\":[{\"index\":0,\"text\":" + JsonString("继续") + "}]}";
}

void* CouncilModal() {
  if (!g_base || !MatchLive()) return nullptr;
  if (DialogPtr() || CurrentModal() != ModalKind::None) return nullptr;
  if (GameTaxWindowOpen() || GameCityWindowOpen() || GameMovieOpen()) return nullptr;
  int depth = ReadIntAt(kVaModalDepth);
  if (depth < 0 || depth > 14) return nullptr;
  auto** stack = At<void*>(kVaModalStack);
  if (!Readable(stack, 16 * sizeof(void*))) return nullptr;
  void* modal = stack[depth];
  if (!Readable(modal, kModalHandler + sizeof(void*))) return nullptr;
  auto* base = static_cast<char*>(modal);
  if (*reinterpret_cast<int*>(base + kModalRunning) == 0) return nullptr;
  if (!Readable(base + kModalWindowObj, sizeof(void*))) return nullptr;
  void* win = *reinterpret_cast<void**>(base + kModalWindowObj);
  if (!Readable(static_cast<char*>(win) + kWindowHwnd, sizeof(HWND))) return nullptr;
  HWND hwnd = *reinterpret_cast<HWND*>(static_cast<char*>(win) + kWindowHwnd);
  if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return nullptr;
  char cls[40] = {};
  if (GetClassNameA(hwnd, cls, sizeof(cls)) == 0 || strcmp(cls, "MSWindowClass") != 0) return nullptr;
  return modal;
}

HWND CouncilHwnd(void* modal) {
  if (!modal) return nullptr;
  void* win = *reinterpret_cast<void**>(static_cast<char*>(modal) + kModalWindowObj);
  return *reinterpret_cast<HWND*>(static_cast<char*>(win) + kWindowHwnd);
}

BOOL CALLBACK CollectCouncilChild(HWND hwnd, LPARAM lp) {
  auto* pick = reinterpret_cast<CouncilPick*>(lp);
  if (!IsWindowVisible(hwnd) || pick->count >= pick->cap) return TRUE;
  char cls[40] = {};
  GetClassNameA(hwnd, cls, sizeof(cls));
  if (strcmp(cls, "MSControlClass") != 0) return TRUE;
  RECT rect{};
  if (!GetWindowRect(hwnd, &rect)) return TRUE;
  int width = rect.right - rect.left;
  int height = rect.bottom - rect.top;
  if (width < 8 || height < 8) return TRUE;
  CouncilButton& button = pick->out[pick->count++];
  button.hwnd = hwnd;
  button.left = rect.left;
  button.top = rect.top;
  button.right = rect.right;
  button.bottom = rect.bottom;
  char name[80] = {};
  GetWindowTextA(hwnd, name, sizeof(name));
  button.text = ReadGameText(name, 60);
  return TRUE;
}

int CouncilButtons(CouncilButton* out, int cap) {
  void* modal = CouncilModal();
  if (!modal || cap < 1) return 0;
  CouncilPick pick{out, 0, cap};
  EnumChildWindows(CouncilHwnd(modal), CollectCouncilChild, reinterpret_cast<LPARAM>(&pick));
  std::sort(out, out + pick.count, [](const CouncilButton& a, const CouncilButton& b) {
    if (a.top / 8 != b.top / 8) return a.top < b.top;
    return a.left < b.left;
  });
  // This page is five advisor buttons on one row and a wide 取消 under them.
  // The captions are painted, not stored on the window.
  static const char* kNames[] = {"军事", "科技", "贸易", "外交", "态度", "取消"};
  bool named = pick.count == 6;
  if (named) {
    int narrow = out[0].right - out[0].left;
    int wide = out[5].right - out[5].left;
    if (narrow < 8 || wide < narrow * 3) named = false;
  }
  for (int i = 0; i < pick.count; ++i) {
    if (!out[i].text.empty()) continue;
    out[i].text = named ? kNames[i] : "按钮" + std::to_string(i + 1);
  }
  return pick.count;
}

std::string CouncilJson() {
  CouncilButton buttons[12];
  int count = CouncilButtons(buttons, 12);
  if (!count) return {};
  std::string options = ",\"kind\":\"controls\",\"via\":\"game\",\"options\":[";
  for (int i = 0; i < count; ++i) {
    if (i) options += ',';
    options += "{\"index\":" + std::to_string(i) + ",\"text\":" + JsonString(buttons[i].text) + "}";
  }
  options += "]}";
  return "{\"title\":" + JsonString("最高议会") + ",\"text\":\"\"" + options;
}

void ReleaseMovieButton() {
  if (!g_movie_button_down) return;
  g_movie_button_down = false;
  INPUT up{};
  up.type = INPUT_MOUSE;
  up.mi.dwFlags = MOUSEEVENTF_LEFTUP;
  SendInput(1, &up, sizeof(up));
}

// True when FUN_0044f4c9 would still accept this part. A finished part beeps
// and stays on the page, so it must not be clicked again.
bool PalacePartOpen(const char* throne, int partId) {
  if (!Readable(throne + kThroneCiv, sizeof(int)) || !Readable(throne + kThronePartSet, sizeof(int))) return false;
  int civ = *reinterpret_cast<const int*>(throne + kThroneCiv);
  if (civ < 0 || civ > 7) return false;
  int set = *reinterpret_cast<const int*>(throne + kThronePartSet);
  if (set == 0) {
    if (partId < 0 || partId > 9) return false;
    auto* levels = At<unsigned char>(kVaPalaceLevel);
    if (!Readable(levels + civ * kPalaceCivStride + partId, 1)) return false;
    return levels[civ * kPalaceCivStride + partId] < 4;
  }
  if (partId < 10) return false;
  int bit = partId - 10;
  if (bit > 7) return false;
  auto* flags = At<unsigned char>(kVaPalaceBits);
  if (!Readable(flags + civ * kPalaceCivStride, 1)) return false;
  unsigned char have = flags[civ * kPalaceCivStride];
  if ((bit == 4 || bit == 5) && (have & 0x10) && (have & 0x20)) return false;
  if (bit == 4 && (have & 0x10)) bit = 5;
  else if (bit == 5 && (have & 0x20)) bit = 4;
  return (have & (1u << bit)) == 0;
}

// Centers of the parts this palace page can still improve, in view coordinates.
int OpenPalaceParts(int* xs, int* ys, int cap) {
  auto** slot = At<void*>(kVaThroneView);
  if (!Readable(slot, sizeof(void*)) || !*slot) return 0;
  auto* throne = static_cast<char*>(*slot);
  if (!Readable(throne + kThronePartCount, sizeof(int))) return 0;
  int count = *reinterpret_cast<int*>(throne + kThronePartCount);
  if (count < 0 || count > 40) return 0;
  int kept = 0;
  for (int i = 0; i < count && kept < cap; ++i) {
    auto* part = throne + kThroneParts + i * kThronePartBytes;
    if (!Readable(part, kThronePartId + sizeof(int))) break;
    int left = *reinterpret_cast<int*>(part);
    int top = *reinterpret_cast<int*>(part + 4);
    int right = *reinterpret_cast<int*>(part + 8);
    int bottom = *reinterpret_cast<int*>(part + 12);
    int id = *reinterpret_cast<int*>(part + kThronePartId);
    if (right <= left || bottom <= top || left < 0 || top < 0 || right > 2000 || bottom > 2000) continue;
    if (!PalacePartOpen(throne, id)) continue;
    xs[kept] = (left + right) / 2;
    ys[kept] = (top + bottom) / 2;
    ++kept;
  }
  return kept;
}

// FUN_005c61b0 waits while *(view+0x8c) != 0. Scene 0 accepts any click.
// A later palace scene hit-tests the point against the part rectangles, so
// the middle of the window (the empty floor) does not count.
std::string ClickFilmImpl() {
  HWND movie = MovieWindow();
  bool still = ClickFilmWaiting();
  if (!movie && !still) return ErrJson("no_dialog", "没有打开的界面");
  int depth = still ? ReadIntAt(kVaModalDepth) : -1;
  void* modal = nullptr;
  int scene = -1;
  if (still && depth >= 0 && depth <= 14) {
    modal = At<void*>(kVaModalStack)[depth];
    scene = FilmScene(modal);
  }
  HWND target = PictureWindow();
  if (!target) target = movie ? movie : MainWindow();
  if (!target) return ErrJson("game_fault", "找不到影片窗口");
  RECT client{};
  if (!GetClientRect(target, &client)) return ErrJson("game_fault", "找不到影片窗口");
  int width = client.right - client.left;
  int height = client.bottom - client.top;
  if (width < 8 || height < 8) return ErrJson("game_fault", "找不到影片窗口");
  int aims[40][2];
  int aim_count = 0;
  if (scene > 0) {
    int xs[40], ys[40];
    int open = OpenPalaceParts(xs, ys, 40);
    for (int i = 0; i < open; ++i) {
      aims[aim_count][0] = xs[i];
      aims[aim_count][1] = ys[i];
      ++aim_count;
    }
  }
  if (!aim_count) {
    aims[0][0] = width / 2;
    aims[0][1] = height / 2;
    aim_count = 1;
  }
  HWND root = GetAncestor(target, GA_ROOT);
  if (!root) root = MainWindow();
  if (root) {
    ShowWindow(root, SW_RESTORE);
    SetForegroundWindow(root);
    Sleep(30);
  }
  bool changed = false;
  int used_x = aims[0][0], used_y = aims[0][1];
  for (int i = 0; i < aim_count && !changed; ++i) {
    used_x = aims[i][0];
    used_y = aims[i][1];
    LPARAM lp = MAKELPARAM(static_cast<WORD>(used_x), static_cast<WORD>(used_y));
    PostMessageA(target, WM_LBUTTONDOWN, MK_LBUTTON, lp);
    PostMessageA(target, WM_LBUTTONUP, 0, lp);
    POINT origin{used_x, used_y};
    if (ClientToScreen(target, &origin)) {
      SetCursorPos(origin.x, origin.y);
      HWND at = WindowFromPoint(origin);
      DWORD at_pid = 0;
      if (at) GetWindowThreadProcessId(at, &at_pid);
      if (at_pid == GetCurrentProcessId()) {
        INPUT down{};
        down.type = INPUT_MOUSE;
        down.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
        if (SendInput(1, &down, sizeof(down)) == 1) {
          g_movie_button_down = true;
          Sleep(40);
          ReleaseMovieButton();
        }
      }
    }
    DWORD start = GetTickCount();
    DWORD wait = scene > 0 ? 400 : 2000;
    while (GetTickCount() - start < wait) {
      Sleep(15);
      bool dialog = DialogPtr() != nullptr || CurrentModal() != ModalKind::None;
      bool open = MovieWindow() != nullptr || ClickFilmWaiting();
      bool stepped = false;
      if (still && open) {
        int now_depth = ReadIntAt(kVaModalDepth);
        void* now = (now_depth >= 0 && now_depth <= 14) ? At<void*>(kVaModalStack)[now_depth] : nullptr;
        int now_scene = now ? FilmScene(now) : -1;
        bool scene_step = scene >= 0 && now_scene >= 0 && now_scene != scene;
        bool cleared = modal && Readable(modal, kModalRunning + sizeof(int)) &&
                       *reinterpret_cast<int*>(static_cast<char*>(modal) + kModalRunning) == 0;
        stepped = now_depth != depth || now != modal || scene_step || cleared;
      }
      if (movie && MovieWindow() == nullptr) stepped = true;
      if (!dialog && !stepped && open) continue;
      changed = true;
      DWORD settle = GetTickCount();
      while (GetTickCount() - settle < 500) {
        if (DialogPtr() || CurrentModal() != ModalKind::None || MovieWindow() || ClickFilmWaiting()) break;
        Sleep(20);
      }
      break;
    }
  }
  ReleaseMovieButton();
  GameLog("film click changed=%d at=%d,%d depth=%d scene=%d parts=%d", changed ? 1 : 0, used_x, used_y, depth,
          scene, aim_count);
  return OkJson(std::string("\"index\":0,\"text\":") + JsonString("继续") + ",\"via\":\"game\",\"changed\":" +
                (changed ? "true" : "false") + ",\"dialog\":" + DialogJson());
}
}  // namespace detail
}  // namespace civ2
