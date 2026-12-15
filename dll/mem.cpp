#include "internal.h"
#include "jsonutil.h"

namespace civ2 {
namespace detail {

bool Readable(const void* p, size_t n) {
  if (!p || n == 0) return false;
  MEMORY_BASIC_INFORMATION mbi{};
  if (!VirtualQuery(p, &mbi, sizeof(mbi))) return false;
  if (mbi.State != MEM_COMMIT) return false;
  DWORD prot = mbi.Protect & 0xFF;
  if (prot == PAGE_NOACCESS || prot == PAGE_EXECUTE) return false;
  if (mbi.Protect & PAGE_GUARD) return false;
  auto start = reinterpret_cast<std::uintptr_t>(p);
  auto end = start + n;
  auto region_end = reinterpret_cast<std::uintptr_t>(mbi.BaseAddress) + mbi.RegionSize;
  return end <= region_end;
}

void LogFile(const char* line) {
  char path[MAX_PATH] = {};
  GetModuleFileNameA(nullptr, path, MAX_PATH);
  std::string dir = path;
  auto slash = dir.find_last_of("\\/");
  if (slash != std::string::npos) dir.resize(slash + 1);
  dir += "civ2agent.log";
  FILE* f = nullptr;
  fopen_s(&f, dir.c_str(), "a");
  if (!f) return;
  fputs(line, f);
  fputc('\n', f);
  fclose(f);
}

std::string Sha256File(const char* path) {
  HANDLE file = CreateFileA(path, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return {};
  HCRYPTPROV prov = 0;
  HCRYPTHASH hash = 0;
  std::string out;
  if (!CryptAcquireContextA(&prov, nullptr, nullptr, PROV_RSA_AES, CRYPT_VERIFYCONTEXT)) {
    CloseHandle(file);
    return {};
  }
  if (!CryptCreateHash(prov, CALG_SHA_256, 0, 0, &hash)) {
    CryptReleaseContext(prov, 0);
    CloseHandle(file);
    return {};
  }
  BYTE buf[1 << 15];
  DWORD got = 0;
  BOOL ok = TRUE;
  while (ReadFile(file, buf, sizeof(buf), &got, nullptr) && got) {
    if (!CryptHashData(hash, buf, got, 0)) {
      ok = FALSE;
      break;
    }
  }
  if (ok) {
    BYTE dig[32];
    DWORD n = 32;
    if (CryptGetHashParam(hash, HP_HASHVAL, dig, &n, 0)) {
      static const char* hexd = "0123456789abcdef";
      out.resize(64);
      for (DWORD i = 0; i < n; ++i) {
        out[i * 2] = hexd[dig[i] >> 4];
        out[i * 2 + 1] = hexd[dig[i] & 0xF];
      }
    }
  }
  CryptDestroyHash(hash);
  CryptReleaseContext(prov, 0);
  CloseHandle(file);
  return out;
}

bool HashAllowed(const std::string& h) {
  return h == "1516bd707462413bcacab0b00007474311532676379a16c29effc70e62838ad2" ||
         h == "b4d05d8755ab4e8813bbc00157b2b8a4604abe8b44955c3c4f325acffdcd3763";
}

bool LimitsAllowed() {
  char path[MAX_PATH] = {};
  GetModuleFileNameA(nullptr, path, MAX_PATH);
  std::string ini = path;
  auto slash = ini.find_last_of("\\/");
  if (slash != std::string::npos) ini.resize(slash + 1);
  ini += "Civ2UIALauncher.ini";
  FILE* f = nullptr;
  fopen_s(&f, ini.c_str(), "r");
  if (!f) return true;
  char line[256];
  bool experimental = false;
  bool ok = true;
  while (fgets(line, sizeof(line), f)) {
    if (strstr(line, "[Experimental]")) experimental = true;
    else if (line[0] == '[') experimental = false;
    if (experimental && strncmp(line, "bUnitsLimit=", 12) == 0) {
      int v = atoi(line + 12);
      if (v != 0) ok = false;
    }
  }
  fclose(f);
  return ok;
}

int SehCan(int unit, int* ret) {
  __try {
    *ret = g_can(unit);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehYear(int turn, int* ret) {
  __try {
    *ret = g_year_fn(turn);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

MapSquare* SehSquare(int x, int y, int* fault) {
  __try {
    return g_square(x, y);
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    *fault = 1;
    return nullptr;
  }
}

const char* SehString(int index) {
  __try {
    return g_string(index);
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return nullptr;
  }
}

int SehDlgButton(int id) {
  __try {
    GameFn<FnDlgId>(kVaDlgButton)(id);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehDlgIcon(int id) {
  __try {
    GameFn<FnDlgId>(kVaDlgIcon)(id);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehDlgSetCheck(void* control, bool checked) {
  using SetCheck = void(__fastcall*)(void*, int, int);
  __try {
    GameFn<SetCheck>(kVaDlgSetCheck)(control, 0, checked ? 1 : 0);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

// Page selection and row selection are separate game operations. Use the
// page setter, not hit testing: the two list rectangles can overlap.
int SehDlgPickList(void* dlg, int page) {
  using Pick = void(__fastcall*)(void*, int, int);
  __try {
    GameFn<Pick>(kVaDlgPickList)(dlg, 0, page);
    return *reinterpret_cast<int*>(static_cast<char*>(dlg) + kDlgListPage) == page ? 0 : 1;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehDlgHighlight(void* dlg, const void* record) {
  __try {
    GameFn<FnDlgSelect>(kVaDlgSelectRow)(dlg, 0, record, 1);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehDlgChooseRow(int row) {
  __try {
    GameFn<FnDlgRow>(kVaDlgChooseRow)(0, row);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

// What a double click on a row of the dialog's own list box does (0x5A53B8),
// minus the mouse tracking.
int SehDlgSelectRow(void* dlg, const void* record) {
  __try {
    GameFn<FnDlgSelect>(kVaDlgSelectRow)(dlg, 0, record, 1);
    *reinterpret_cast<std::uint32_t*>(static_cast<char*>(dlg) + kDlgFlags) |= kDlgChoose;
    GameFn<FnDlgVoid>(kVaDlgClose)();
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehDlgSysListDone() {
  __try {
    GameFn<FnDlgVoid>(kVaDlgSysListDone)();
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

Game* G() { return At<Game>(kVaGame); }

Unit* Units() { return At<Unit>(kVaUnits); }

City* Cities() { return At<City>(kVaCities); }

MapHeader* MapH() { return At<MapHeader>(kVaMapHeader); }

UnitType* Types() { return At<UnitType>(kVaUnitTypes); }

RulesCivilize* Rules() { return At<RulesCivilize>(kVaRules); }

CivHead* CivAt(int i) {
  return reinterpret_cast<CivHead*>(g_base + (kVaCivs - kImageBase) + i * kCivStride);
}

int Human() {
  auto* p = At<int>(kVaHumanCiv);
  if (!Readable(p, sizeof(int))) return -1;
  return *p;
}

bool MatchLive() {
  auto* map = MapH();
  auto* game = G();
  if (!Readable(map, sizeof(MapHeader)) || !Readable(game, sizeof(Game))) return false;
  if (map->size_x < 1 || map->size_y < 1 || map->size_x > 512 || map->size_y > 512) return false;
  int human = Human();
  if (human < 0 || human > 7) return false;
  if (game->total_units < 0 || game->total_units > kUnitSlots) return false;
  if (game->total_cities > kCitySlots) return false;
  if (game->turn < 0) return false;
  if (game->total_units == 0 && game->total_cities == 0) return false;
  return true;
}

int ReadIntAt(std::uint32_t va) {
  auto* p = At<int>(va);
  return Readable(p, sizeof(int)) ? *p : 0;
}

int SehPediaClose() {
  __try {
    GameFn<void(__cdecl*)()>(kVaPediaClose)();
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehPediaDismiss() {
  __try {
    GameFn<void(__cdecl*)()>(kVaPediaDismiss)();
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehViewClose() {
  __try {
    GameFn<void(__cdecl*)()>(kVaViewButtonClose)();
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

const char* SehCivText(std::uint32_t va, int civ) {
  __try {
    return GameFn<const char*(__cdecl*)(int)>(va)(civ);
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return nullptr;
  }
}

bool Blocked(std::string& err) {
  if (!g_hash_ok) {
    err = ErrJson("version_mismatch", "civ2.exe 哈希不在允许列表");
    return true;
  }
  if (!g_limits_ok) {
    err = ErrJson("unsupported_limits", "bUnitsLimit 已打开，单位表长度不是 2048");
    return true;
  }
  return false;
}

bool RequireMatch(std::string& err) {
  if (Blocked(err)) return false;
  if (!MatchLive()) {
    err = ErrJson("not_in_game", "当前不在对局中");
    return false;
  }
  auto* game = G();
  if (game->multi_type != 0) {
    err = ErrJson("unsupported", "v1 只处理单人游戏");
    return false;
  }
  return true;
}

// A left click on the unit's tile, as the map's click handler 0x410F77 does
// it. Clicking wakes a sleeping or fortified unit; on a stack it opens the
// units-list popup and returns once that is answered.
int SehClickUnit(int x, int y) {
  __try {
    GameFn<void(__cdecl*)(int)>(kVaLeaveMovingMode)(0);
    GameFn<int(__cdecl*)(int, int)>(kVaSetCursor)(x, y);
    GameFn<void(__cdecl*)()>(kVaActivateAtCursor)();
    // thiscall (map window; x, y) called as fastcall with a dummy edx.
    GameFn<void(__fastcall*)(void*, int, int, int)>(kVaCenterView)(At<char>(kVaMapWindow), 0, x, y);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

// Tile features as the civ last saw them; others' changes out of sight stay
// unseen. Units are reported from the unit list, so their bit is dropped.
int KnownFeatures(int x, int y, int civ) {
  auto fn = GameFn<std::uint8_t*(__cdecl*)(int, int, int)>(kVaMapGetCivData);
  std::uint8_t* known = nullptr;
  __try {
    known = fn(x, y, civ);
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return -1;
  }
  if (!Readable(known, 1)) return -1;
  return *known & ~kFeatureUnit;
}

int MovesLeft(int unit) {
  __try {
    return GameFn<int(__cdecl*)(int)>(kVaUnitMovesLeft)(unit);
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return -1;
  }
}

// Movement points per whole move, as the unit panel divides them.
int MoveUnit() {
  auto* cosmic = At<std::uint8_t>(kVaCosmic);
  return Readable(cosmic, 1) && *cosmic ? *cosmic : 3;
}

int AdvanceCost(int civ) {
  __try {
    return GameFn<int(__cdecl*)(int)>(kVaGetAdvanceCost)(civ);
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return -1;
  }
}

int SehCityWindowShow(int city) {
  __try {
    // thiscall (window; city) called as fastcall with a dummy edx.
    GameFn<void(__fastcall*)(void*, int, int)>(kVaCityWindowShow)(At<char>(kVaCityWindow), 0, city);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehCityChange() {
  __try {
    GameFn<void(__cdecl*)(int)>(kVaCityChange)(0);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehCityWindowExit() {
  __try {
    GameFn<void(__cdecl*)()>(kVaCityWindowExit)();
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehMenuExec(int menu, int command) {
  __try {
    GameFn<void(__cdecl*)(int, int)>(kVaMenuExec)(menu, command);
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}

int SehTaxOk() {
  __try {
    GameFn<void(__cdecl*)()>(kVaTaxWindowOk)();
    return 0;
  } __except (EXCEPTION_EXECUTE_HANDLER) {
    return 1;
  }
}
}  // namespace detail
}  // namespace civ2
