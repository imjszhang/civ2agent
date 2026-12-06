#pragma once

#include "game.h"
#include "lease.h"
#include "types.h"

#include <windows.h>

#include <cstdint>
#include <map>
#include <string>
#include <vector>

// Shared state for the code that used to live in one anonymous namespace in
// game.cpp. The pipe thread and the game thread still meet only where they did.

namespace civ2 {
namespace detail {

// What the last refresh saw, so events report only what the player learns:
// their own units lost or hurt, cities they lost or took, their research.
// Keyed by id, not slot, so a reused slot is not mistaken for the old unit.
struct ShadowUnit {
  int index = 0;
  int hp = 0;
};

struct ShadowCity {
  int owner = -1;
};

using FnCanMove = int(__cdecl*)(int);

using FnGetSq = MapSquare*(__cdecl*)(int, int);

using FnStr = char*(__cdecl*)(int);

using FnYear = int(__cdecl*)(int);

enum class PendingKind { None, EndTurn, FoundCity, Move, Goto, Order, SkipIntro, Produce, Rates, Revolt };

struct Pending {
  PendingKind kind = PendingKind::None;
  int unit = -1;
  int unit_id = 0;
  int x = 0;
  int y = 0;
  int spent = 0;
  int orders = 0;
  int active = -1;
  int cities = 0;
  int target_x = 0;
  int target_y = 0;
  int turn = 0;
  int year = 0;
  DWORD posted = 0;
  DWORD last_wake = 0;
};

constexpr DWORD kNoEffectMs = 1500;

constexpr DWORD kRepostEndTurnMs = 2500;

// The game's own dialog answer handlers. They act on *kVaPopup and are meant
// to run inside that dialog's message loop, where a click runs them too.
using FnDlgId = void(__cdecl*)(int);

using FnDlgRow = void(__cdecl*)(int, int);

using FnDlgVoid = void(__cdecl*)();

// thiscall (ecx = dialog; record, redraw) called as fastcall with a dummy edx.
using FnDlgSelect = void(__fastcall*)(void*, int, const void*, int);

// A modal page that is not a popup. Pedia is the advance page after a
// discovery; View is the foreign-ministry report and the same viewer.
enum class ModalKind { None, Pedia, View };

struct MenuFind {
  const char* title_a;
  HWND hwnd;
  int best_area;
};

struct MenuRows {
  std::vector<std::pair<int, HWND>> rows;
};

// How act respond answers one option: through the game's own handler for that
// control (read from the dialog object), or with a real click (Legacy).
enum class Answer { Legacy, Button, Row, ListRow, SysListRow };

struct MenuChoice {
  std::string text;
  HWND hwnd = nullptr;
  int list_index = -1;
  int list_id = -1;
  bool line = false;
  Answer answer = Answer::Legacy;
  int control_id = -1;            // Button: id passed to the button handler
  int std_type = -1;              // Button: 0 OK, 1 Help, 2 Cancel; -1 for captioned buttons
  int row = -1;                   // Row: index in the dialog's row chain
  const char* record = nullptr;   // rows: the chain record
  bool disabled = false;
};

struct ListLine {
  const char* record;
  int id;
  std::string text;
};

struct DialogChoices {
  std::vector<MenuChoice> choices;
  bool native = false;
  bool is_list = false;
  int default_index = -1;  // option highlighted in the dialog, lists only
};

struct TopPick {
  HWND hwnd = nullptr;
  int area = 0;
};

// The still is drawn in the 640x480 view. Civ2UIA also creates a fullscreen
// shell of the same class; the largest window is that shell, and a click in
// its lower middle lands on the black border.
struct PicturePick {
  HWND hwnd = nullptr;
  int distance = 0;
};

// The advisors page (title painted as 「某某最高议会」) is a modal view, not a
// popup. Its wait flag is set and its click handler is empty, so it matches
// neither a dialog nor a wonder still. The window object hangs off the modal
// at +8; the HWND is at +4 of that object. Child controls are the buttons.
constexpr int kModalWindowObj = 8;

constexpr int kWindowHwnd = 4;

struct CouncilButton {
  HWND hwnd = nullptr;
  int left = 0;
  int top = 0;
  int right = 0;
  int bottom = 0;
  std::string text;
};

struct CouncilPick {
  CouncilButton* out = nullptr;
  int count = 0;
  int cap = 0;
};

constexpr LPARAM kKickEnter = 1;

constexpr LPARAM kKickEscape = 2;

struct MenuCommand {
  UINT id = 0;
  bool enabled = false;
};

// produce, step by step on the game thread: the city window opens, Change runs
// @PRODUCTION (its loop dispatches through our hook, where the row is chosen),
// then the window closes again unless the player had it open.
enum class ProduceStage { Idle, Showing, Opened, Picking, Picked, Changed };

struct ProduceRun {
  ProduceStage stage = ProduceStage::Idle;
  int run = 0;
  int city = -1;
  std::string item;
  int item_id = -1;
  bool was_open = false;
  void* list = nullptr;  // the @PRODUCTION dialog once answered
  std::string answer;    // response decided at the list, when it does not depend on the change
  DWORD at = 0;
};

constexpr DWORD kProduceStepMs = 250;  // let each step show before the next

// rates, as a player does it: open the tax window from the menu, drag each
// slider to its value, press OK. The window keeps its own rules: the
// government's maximum and the locks.
enum class RatesStage { Idle, Opening, Sliding, Closing };

struct RatesRun {
  RatesStage stage = RatesStage::Idle;
  int run = 0;
  int want[3] = {};   // tax, science, lux
  int start[3] = {};  // as the window opened
  int max_rate = -1;
  int moves = 0;
  bool restoring = false;
  std::string refused;  // reason, when the request could not be met
  DWORD at = 0;
};

constexpr DWORD kRatesStepMs = 150;

constexpr int kRatesMaxMoves = 9;  // three passes over the three sliders

extern std::uint8_t* g_base;
extern std::string g_hash;
extern std::string g_block;
extern bool g_hash_ok;
extern bool g_limits_ok;
extern void* g_last_dialog;
extern void* g_last_notice;
extern bool g_dialog_announced;
extern std::map<int, ShadowUnit> g_own_units;
extern std::map<int, ShadowCity> g_cities;
extern int g_shadow_research;
extern bool g_shadow_ready;
extern std::vector<std::string> g_events;
extern FnCanMove g_can;
extern FnGetSq g_square;
extern FnStr g_string;
extern FnYear g_year_fn;
extern Pending g_pending;
extern bool g_turn_inflight;
extern int g_inflight_turn;
extern int g_inflight_year;
extern bool g_movie_button_down;
extern ProduceRun g_produce;
extern int g_produce_runs;
extern RatesRun g_rates;
extern int g_rates_runs;

template <typename T>
T* At(std::uint32_t va) {
  return reinterpret_cast<T*>(g_base + (va - kImageBase));
}

template <typename Fn>
Fn GameFn(std::uint32_t va) {
  return reinterpret_cast<Fn>(g_base + (va - kImageBase));
}

bool Readable(const void* p, size_t n);
void LogFile(const char* line);
std::string Sha256File(const char* path);
bool HashAllowed(const std::string& h);
bool LimitsAllowed();
int SehCan(int unit, int* ret);
int SehYear(int turn, int* ret);
MapSquare* SehSquare(int x, int y, int* fault);
const char* SehString(int index);
int SehDlgButton(int id);
int SehDlgChooseRow(int row);
int SehDlgSelectRow(void* dlg, const void* record);
int SehDlgSysListDone();
Game* G();
Unit* Units();
City* Cities();
MapHeader* MapH();
UnitType* Types();
RulesCivilize* Rules();
CivHead* CivAt(int i);
int Human();
bool MatchLive();
void* ValidDialog(void* dlg);
void* TopPopup();
bool NoWait(void* dlg);
void* DialogPtr();
void* NoticePtr();
std::string ReadGameText(const char* s, int cap);
std::string DialogHeadJson(void* dlg);
std::string DialogJson();
std::string NoticeJson();
void PushEvent(const std::string& json_object);
std::string CityName(const City& c);
std::string TechName(int tech);
int ReadIntAt(std::uint32_t va);
ModalKind CurrentModal();
std::string CloseOnlyDialog(const std::string& title, const std::string& text);
const char* GovernmentName(int government);
std::string PediaText(int tech);
int PediaTech();
int PediaItemId();
const char* ImprovementRaw(int index);
std::string DescribeBody(const char* name);
std::string PediaBody(int tech);
std::string PediaJson();
std::string ViewJson();
std::string ModalScreenJson();
int SehPediaClose();
int SehPediaDismiss();
int SehViewClose();
std::string CloseModalScreen(ModalKind kind);
const char* SehCivText(std::uint32_t va, int civ);
std::string CivText(std::uint32_t va, int civ);
void RefreshShadow();
bool Blocked(std::string& err);
bool RequireMatch(std::string& err);
int NormalizeDelta(int delta, int width);
int DirectionTo(int ux, int uy, int tx, int ty);
std::string UnitBrief(int index);
bool HumansTurn();
bool OwnUnit(int index, std::string& err);
bool ContainsCjk(const std::string& utf8);
bool AllowedMenuByte(unsigned char c);
void CollectMenuLabels(void* dlg, std::string& title, std::vector<std::string>& options);
BOOL CALLBACK FindMenuWindow(HWND hwnd, LPARAM lp);
BOOL CALLBACK CollectMenuRows(HWND hwnd, LPARAM lp);
std::string CleanListText(const std::string& text);
std::vector<ListLine> ReadDialogList(void* dlg, int* selected);
std::vector<MenuChoice> BuildMenuChoices(void* dlg, bool* is_list);
bool BuildNativeChoices(void* dlg, std::vector<MenuChoice>& out);
bool UnitStackDialog(void* dlg);
std::string UnitTypeName(int unit);
void AppendCancel(void* dlg, std::vector<MenuChoice>& out);
bool BuildUnitStackChoices(void* dlg, std::vector<MenuChoice>& out);
DialogChoices ChoicesFor(void* dlg);
HWND SysListWindow(void* dlg);
std::string AnswerNative(void* dlg, const MenuChoice& choice, const std::string& head);
std::string DialogEditsJson(void* dlg);
HWND DialogWindow(void* dlg);
void PostKey(HWND hwnd, UINT vk);
bool ResearchDialog(void* dlg);
std::string DialogOptionsJson(void* dlg);
std::string LeaseJson();
std::string DialogStateJson();
bool ToGameText(const std::string& utf8, std::string& out);
bool EditAccepts(const char* control, const std::string& text);
std::string SetDialogEdits(void* dlg, const std::vector<std::string>& utf8);
std::string ClickMenuOption(int index, const std::string& text, const std::vector<std::string>* edits);
BOOL CALLBACK PickMainWindow(HWND hwnd, LPARAM lp);
BOOL CALLBACK PickMapChild(HWND hwnd, LPARAM lp);
HWND MainWindow();
HWND MapWindow();
BOOL CALLBACK PickPicture(HWND hwnd, LPARAM lp);
HWND PictureWindow();
HWND MovieWindow();
bool ThroneWaiting();
bool ClickFilmWaiting();
int FilmScene(void* modal);
int CurrentFilmScene();
std::string MovieJson();
void* CouncilModal();
HWND CouncilHwnd(void* modal);
BOOL CALLBACK CollectCouncilChild(HWND hwnd, LPARAM lp);
int CouncilButtons(CouncilButton* out, int cap);
std::string CouncilJson();
void ReleaseMovieButton();
bool PalacePartOpen(const char* throne, int partId);
int OpenPalaceParts(int* xs, int* ys, int cap);
std::string ClickFilmImpl();
BOOL CALLBACK KickChild(HWND hwnd, LPARAM flags);
BOOL CALLBACK KickWindow(HWND hwnd, LPARAM flags);
bool MenuHasStartGame();
std::string SkipIntroJson(bool skipped);
MenuCommand FindCommand(const wchar_t* shortcut);
MenuCommand FindCaption(const wchar_t* prefix);
const wchar_t* OrderShortcut(const std::string& order);
UINT DirectionKey(int dir);
int StepToward(int ux, int uy, int tx, int ty);
void SnapshotUnit();
void BeginUnitPending(PendingKind kind, int unit, int tx, int ty);
bool UnitAlive();
bool UnitChanged();
void KeepPumping(DWORD now);
bool PostEndTurn();
int GameYear();
std::string TurnJson();
bool TileExploredBy(const MapSquare& sq, int civ);
bool CityKnownTo(const City& c, int civ);
int StackLink(std::uint16_t link);
int SehClickUnit(int x, int y);
bool InStack(int unit);
bool Moving(int unit);
std::string SelectForCommand(int unit);
std::string ForeignUnitsJson(int human);
int StackHead(int unit);
int DrawnUnit(int head, bool airbase);
int KnownFeatures(int x, int y, int civ);
int MovesLeft(int unit);
int MoveUnit();
int AdvanceCost(int civ);
const char* TreatyStatus(std::int32_t t);
int CityWindowIndex();
int OpenCityWindow();
bool CityWindowLocked();
int LockedCityWindow();
std::string CityWindowJson();
int SehCityWindowShow(int city);
int SehCityChange();
int SehCityWindowExit();
std::string ProductionName(int building);
int BuildingOfRecord(int id);
std::string ProductionOptionsJson(const std::vector<MenuChoice>& choices);
bool IsProductionList(void* dlg, int city);
std::string FinishProduce(const std::string& response);
std::string HandOffProduce();
void CloseCityWindowIfOpened();
char* TaxWindow();
int TaxField(char* w, int offset);
std::string TaxWindowJson();
int SehMenuExec(int menu, int command);
int SehTaxOk();
void DragSlider(char* w, int bar_offset, int pos);
std::string FinishRates(const std::string& response);
std::string HandOffRates();
void PressTaxOk();
std::string BeginRates(const ActArgs& a);
std::string PollRates();
std::string BeginProduce(const ActArgs& a);
std::string PollProduce();

}  // namespace detail
}  // namespace civ2
