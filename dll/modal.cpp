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

// Bind the live top of the modal stack to its owner and window. The
// multimedia notification window can stay hidden during an entire movie.
static char* TopView() {
  if (!g_base || !MatchLive()) return nullptr;
  const int depth = ReadIntAt(kVaModalDepth);
  auto** stack = At<char*>(kVaModalStack);
  if (depth < 0 || depth > 14 || !Readable(stack, 16 * sizeof(char*))) return nullptr;
  char* modal = stack[depth];
  if (!Readable(modal, kModalHandler + sizeof(void*)) || !*reinterpret_cast<int*>(modal + kModalRunning))
    return nullptr;
  return modal;
}

static HWND ViewWindow(char* modal) {
  if (!modal) return nullptr;
  auto* win = *reinterpret_cast<char**>(modal + kModalWindowObj);
  if (!Readable(win, kWindowHwnd + sizeof(HWND))) return nullptr;
  HWND hwnd = *reinterpret_cast<HWND*>(win + kWindowHwnd);
  char cls[40]{};
  DWORD owner = 0;
  if (!GetWindowThreadProcessId(hwnd, &owner) || owner != GetCurrentProcessId() || !IsWindowVisible(hwnd) ||
      !GetClassNameA(hwnd, cls, sizeof(cls)) || strcmp(cls, "MSWindowClass") != 0) return nullptr;
  return hwnd;
}

static bool OwnedView(char* modal, std::uint32_t slot, int offset) {
  auto** owner = At<char*>(slot);
  return modal && Readable(owner, sizeof(void*)) && Readable(*owner, offset + kModalRunning + sizeof(int)) &&
         *owner + offset == modal;
}

bool ThroneWaiting() {
  return OwnedView(TopView(), kVaThroneView, kThroneModal);
}

static HWND WonderWindow() {
  auto* modal = TopView();
  if (!OwnedView(modal, kVaWonderView, kWonderModal) ||
      *reinterpret_cast<void**>(modal + kModalLeftHandler) != At<void>(kVaWonderContinue)) return nullptr;
  return ViewWindow(modal);
}

bool ClickFilmWaiting() {
  if (!g_base || !MatchLive() || DialogPtr() || CurrentModal() != ModalKind::None ||
      GameTaxWindowOpen() || GameCityWindowOpen()) return false;
  if (ThroneWaiting() || WonderWindow()) return true;
  auto* modal = TopView();
  return modal && !CouncilModal() && *reinterpret_cast<void**>(modal + kModalHandler) == At<void>(kVaClickContinue);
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
  if (!ThroneWaiting()) return -1;
  int depth = ReadIntAt(kVaModalDepth);
  if (depth < 0 || depth > 14) return -1;
  return FilmScene(At<void*>(kVaModalStack)[depth]);
}

std::string MovieJson() {
  if (CouncilModal()) return {};
  HWND wonder = WonderWindow();
  HWND hwnd = wonder ? wonder : MovieWindow();
  bool still = ClickFilmWaiting();
  if (!hwnd && !still) return {};
  std::string text = wonder ? "奇观影片" : "继续";
  int scene = CurrentFilmScene();
  if (scene >= 0) text = scene == 0 ? "皇宫" : "皇宫改建";
  if (hwnd) {
    char caption[512] = {};
    GetWindowTextA(hwnd, caption, sizeof(caption));
    std::string title = ReadGameText(caption, 400);
    if (!title.empty()) text = title + "\n" + text;
  }
  std::string evidence;
  if (hwnd) evidence = ",\"window\":" + std::to_string(reinterpret_cast<std::uintptr_t>(hwnd));
  if (wonder) evidence += ",\"film_kind\":\"wonder\"";
  if (scene >= 0) {
    const auto* throne = *At<char*>(kVaThroneView);
    const int civ = *reinterpret_cast<const int*>(throne + kThroneCiv);
    if (civ >= 0 && civ < 8) {
      auto levels = At<unsigned char>(kVaPalaceLevel) + civ * kPalaceCivStride;
      if (Readable(levels, 10)) {
        evidence += ",\"film_kind\":\"palace\",\"scene\":" + std::to_string(scene) + ",\"palace\":[";
        for (int i = 0; i < 10; ++i) {
          if (i) evidence += ',';
          evidence += std::to_string(levels[i]);
        }
        evidence += ']';
      }
    }
  }
  return "{\"title\":" + JsonString("奇观") + evidence + ",\"text\":" + JsonString(text) +
         ",\"kind\":\"controls\",\"via\":\"game\",\"options\":[{\"index\":0,\"text\":" + JsonString("继续") + "}]}";
}

void* CouncilModal() {
  if (!g_base || !MatchLive()) return nullptr;
  if (DialogPtr() || CurrentModal() != ModalKind::None) return nullptr;
  if (GameTaxWindowOpen() || GameCityWindowOpen()) return nullptr;
  auto* modal = TopView();
  if (!OwnedView(modal, kVaCouncilView, kCouncilModal) ||
      !Readable(modal - kCouncilModal, kCouncilButtons[5] + 0x3C) || !ViewWindow(modal)) return nullptr;
  return modal;
}

HWND CouncilHwnd(void* modal) {
  return ViewWindow(static_cast<char*>(modal));
}

BOOL CALLBACK CollectCouncilChild(HWND hwnd, LPARAM lp) {
  auto* pick = reinterpret_cast<CouncilPick*>(lp);
  if (!IsWindowVisible(hwnd)) return TRUE;
  char cls[40] = {};
  GetClassNameA(hwnd, cls, sizeof(cls));
  if (strcmp(cls, "MSControlClass") != 0) return TRUE;
  RECT rect{};
  if (!GetWindowRect(hwnd, &rect)) return TRUE;
  int width = rect.right - rect.left;
  int height = rect.bottom - rect.top;
  if (width < 8 || height < 8) return TRUE;
  if (pick->count >= pick->cap) {
    pick->overflow = true;
    return FALSE;
  }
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
  // Match the actual controls installed by the game. The painted captions
  // aren't window text, and the member offsets aren't in visual order.
  static const char* names[] = {"军事", "科技", "贸易", "外交", "态度", "取消"};
  auto* view = static_cast<char*>(modal) - kCouncilModal;
  if (pick.overflow || pick.count != 6) return 0;
  bool seen[6]{};
  for (int i = 0; i < pick.count; ++i) {
    for (int n = 0; n < 6; ++n) {
      auto* control = view + kCouncilButtons[n];
      if (*reinterpret_cast<HWND*>(control + kControlHwnd) != out[i].hwnd) continue;
      if (seen[n] || *reinterpret_cast<void**>(control + 0x30) != At<void>(kVaCouncilAnswer)) return 0;
      seen[n] = true;
      out[i].control_id = n == 5 ? kCouncilCancel : n;
      if (out[i].text.empty()) out[i].text = names[n];
      break;
    }
    if (out[i].control_id < 0) return 0;
  }
  return pick.count;
}

static int Speaker(char* view) {
  const int line = *reinterpret_cast<int*>(view + kCouncilLine);
  const int speaker = *reinterpret_cast<int*>(view + kCouncilSpeaker);
  return line >= 1 && line <= 3 && speaker >= 0 && speaker < 5 ? speaker : -1;
}

std::string CouncilJson() {
  CouncilButton buttons[6];
  int count = CouncilButtons(buttons, 6);
  if (!count) return {};
  auto* view = *At<char*>(kVaCouncilView);
  const bool muted = *reinterpret_cast<int*>(view + kCouncilMuted) != 0;
  const int speaker = Speaker(view);
  std::string options = ",\"kind\":\"controls\",\"via\":\"game\",\"options\":[";
  int selected = -1;
  for (int i = 0; i < count; ++i) {
    if (i) options += ',';
    const auto& b = buttons[i];
    if (speaker == b.control_id) selected = i;
    options += "{\"index\":" + std::to_string(i) + ",\"text\":" + JsonString(b.text);
    if (!IsWindowEnabled(b.hwnd) || (muted && b.control_id != kCouncilCancel)) options += ",\"disabled\":true";
    options += '}';
  }
  options += "]";
  if (selected >= 0) options += ",\"selected\":" + std::to_string(selected);
  const auto hwnd = reinterpret_cast<UINT_PTR>(CouncilHwnd(CouncilModal()));
  return "{\"title\":" + JsonString("最高议会") + ",\"window\":" + std::to_string(hwnd) +
         ",\"text\":\"\"" + options + "}";
}

static bool CouncilPress(int id) {
  __try {
    GameFn<FnDlgId>(kVaCouncilAnswer)(id);
    return true;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return false;
  }
}

std::string AnswerCouncil(int index, const std::string& text) {
  CouncilButton buttons[6];
  const int count = CouncilButtons(buttons, 6);
  if (!count) return ErrJson("no_dialog", "最高议会已经关了");
  if (!text.empty()) {
    index = -1;
    for (int i = 0; i < count; ++i) {
      if (buttons[i].text == text) index = i;
    }
  }
  if (index < 0 || index >= count) return ErrJson("illegal", "最高议会没有这个选项");
  const auto& button = buttons[index];
  auto* view = *At<char*>(kVaCouncilView);
  const bool cancel = button.control_id == kCouncilCancel;
  if (!IsWindowEnabled(button.hwnd) || (!cancel && *reinterpret_cast<int*>(view + kCouncilMuted)))
    return ErrJson("illegal", "顾问按钮当前不可用");
  if (!CouncilPress(button.control_id))
    return UnconfirmedJson("顾问应答时发生异常，请核实议会现场");
  return OkJson("\"via\":\"game\",\"index\":" + std::to_string(index) + ",\"text\":" +
                JsonString(button.text) + (cancel ? "" : ",\"advisor\":true"));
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

// Choose just one eligible part. Never advance another page on a slow reply.
bool PalaceTarget(const char* throne, int& x, int& y) {
  if (!Readable(throne, kThronePartSet + sizeof(int))) return false;
  const int count = *reinterpret_cast<const int*>(throne + kThronePartCount);
  if (count <= 0 || count > 40) return false;
  for (int i = 0; i < count; ++i) {
    const auto* part = throne + kThroneParts + i * kThronePartBytes;
    const auto& rect = *reinterpret_cast<const RECT*>(part);
    int candidate = *reinterpret_cast<const int*>(part + kThronePartId);
    if (rect.left < 0 || rect.top < 0 || rect.right <= rect.left || rect.bottom <= rect.top ||
        rect.right > 2000 || rect.bottom > 2000 || !PalacePartOpen(throne, candidate)) continue;
    x = (rect.left + rect.right) / 2;
    y = (rect.top + rect.bottom) / 2;
    return true;
  }
  return false;
}

static bool PressFilm(std::uint32_t handler, int x, int y) {
  __try {
    GameFn<void(__cdecl*)(int, int)>(handler)(x, y);
    return true;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return false;
  }
}

// Called inside the game's own message loop. Return to the loop immediately:
// the next scene and the actual palace upgrade happen *after* the callback.
std::string ClickFilmImpl() {
  if (!GameMovieOpen()) return ErrJson("no_dialog", "没有打开的影片");
  std::string head = "\"index\":0,\"text\":" + JsonString("继续") + ",\"via\":\"game\",\"film\":true";
  if (ThroneWaiting()) {
    auto* throne = *At<char*>(kVaThroneView);
    if (!Readable(throne, kThroneSelectedPart + sizeof(int)) ||
        *reinterpret_cast<void**>(throne + kThroneModal + kModalLeftHandler) != At<void>(kVaThroneClick))
      return ErrJson("unsupported", "未识别皇宫操作，未派发");
    const int scene = FilmScene(throne + kThroneModal);
    int x = 320, y = 240;
    if (scene < 0 || (scene > 0 && !PalaceTarget(throne, x, y)))
      return ErrJson("unsupported", "没有可核实的皇宫部件，未派发");
    if (!PressFilm(kVaThroneClick, x, y)) return UnconfirmedJson("皇宫应答异常，请核实当前页面");
    if (scene > 0) {
      const int part = *reinterpret_cast<int*>(throne + kThroneSelectedPart);
      const int set = *reinterpret_cast<int*>(throne + kThronePartSet);
      head += ",\"palace_part\":" + std::to_string(part + (set ? 10 : 0));
    }
    return OkJson(head);
  }
  if (WonderWindow()) {
    if (!PressFilm(kVaWonderContinue, 0, 0)) return UnconfirmedJson("影片应答未确认，请核实当前页面");
    return OkJson(head);
  }
  // Other animated views consume one message on their own picture surface.
  // The multimedia playback child itself does not handle mouse input.
  auto* modal = TopView();
  HWND picture = ViewWindow(modal);
  if (!picture || !ClickFilmWaiting() || !*reinterpret_cast<void**>(modal + kModalLeftHandler) || GetMenu(picture))
    return ErrJson("unsupported", "没有可核实的影片控件，未派发");
  RECT client{};
  DWORD owner{};
  if (!picture || !GetWindowThreadProcessId(picture, &owner) || owner != GetCurrentProcessId() ||
      !GetClientRect(picture, &client) || client.right < 8 || client.bottom < 8)
    return ErrJson("unsupported", "未识别影片窗口，未派发");
  const LPARAM point = MAKELPARAM(client.right / 2, client.bottom / 2);
  if (!PostMessageA(picture, WM_LBUTTONDOWN, MK_LBUTTON, point))
    return ErrJson("unsupported", "影片已关闭，未派发");
  if (!PostMessageA(picture, WM_LBUTTONUP, 0, point))
    return UnconfirmedJson("影片应答未确认，请核实当前页面");
  return OkJson(head);
}
}  // namespace detail
}  // namespace civ2
