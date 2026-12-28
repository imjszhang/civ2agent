#pragma once

// Layouts follow FoxAhead/Civ2-UI-Additions (MIT) src/Civ2Types.pas for
// Civilization II MGE 5.4.0f. Addresses below are virtual addresses at the
// preferred image base 0x400000. Reimplemented here; the Pascal sources are
// not copied.

#include <cstdint>
#include <cstddef>

constexpr std::uint32_t kImageBase = 0x00400000;
constexpr std::uint32_t kVaGame = 0x00655AE8;
constexpr std::uint32_t kVaUnits = 0x006560F0;
constexpr std::uint32_t kVaCities = 0x0064F340;
constexpr std::uint32_t kVaCivs = 0x0064C6A0;
constexpr std::uint32_t kVaMapHeader = 0x006D1160;
constexpr std::uint32_t kVaHumanCiv = 0x006D1DA0;
constexpr std::uint32_t kVaUnitSelected = 0x006D1DA8;
constexpr std::uint32_t kVaUnitTypes = 0x0064B1B8;
constexpr std::uint32_t kVaRules = 0x00627680;
constexpr std::uint32_t kVaPopup = 0x006CEC84;       // top of the popup stack
constexpr std::uint32_t kVaPopupStack = 0x00635A58;  // popups at [1..count] (control builder 0x5A211C)
constexpr std::uint32_t kVaPopupCount = 0x00635A9C;
constexpr std::uint32_t kVaPfdx = 0x00628350;
constexpr std::uint32_t kVaPfdy = 0x00628360;
constexpr std::uint32_t kVaUnitCanMove = 0x0040273E;
constexpr std::uint32_t kVaMapGetSquare = 0x00401BB3;
constexpr std::uint32_t kVaGetString = 0x00403387;
constexpr std::uint32_t kVaTurnToYear = 0x00403418;
constexpr std::uint32_t kVaMapGetCivData = 0x00403823;   // cdecl (x, y, civ) -> known features byte
// cdecl (unit) -> movement left this turn, the game's own number (UnitCanMove
// uses it). Unit::move_points is movement already spent.
constexpr std::uint32_t kVaUnitMovesLeft = 0x005B2C3D;
constexpr std::uint32_t kVaCosmic = 0x0064BCC8;  // byte 0: road movement multiplier

constexpr std::uint16_t kUnitVeteran = 0x2000;
constexpr std::uint16_t kUnitAutomated = 0x8000;
constexpr std::uint16_t kFeatureDamage = 0x10;  // Game::custom_features: HP bars and damaged movement
constexpr std::uint8_t kFeatureUnit = 0x01;
constexpr std::uint8_t kFeatureCity = 0x02;
constexpr std::uint8_t kFeatureAirbase = 0x42;
constexpr std::int32_t kTreatyContact = 0x01;
constexpr std::int32_t kTreatyCeaseFire = 0x02;
constexpr std::int32_t kTreatyPeace = 0x04;
constexpr std::int32_t kTreatyAlliance = 0x08;
constexpr std::int32_t kTreatyEmbassy = 0x80;
constexpr std::int32_t kTreatyWar = 0x2000;
constexpr int kUnitSlots = 2048;
constexpr int kCitySlots = 256;
constexpr int kCivSlots = 8;
constexpr int kCivStride = 0x594;

#pragma pack(push, 1)

struct Game {
  std::uint16_t custom_features;
  std::int32_t graphic_options;
  std::uint16_t word_flags;
  std::uint16_t map_flags;
  std::uint16_t word_af2;
  std::uint16_t tutorials;
  std::uint16_t word_af6;
  std::int16_t turn;
  std::uint16_t year;
  std::uint16_t word_afc;
  std::int16_t active_unit;
  std::uint16_t word_b00;
  std::uint8_t multi_type;
  std::uint8_t human_civ_byte;
  std::uint8_t byte_b04;
  std::int8_t some_civ;
  std::uint8_t byte_b06;
  std::uint8_t reveal_map;
  std::uint8_t difficulty;
  std::uint8_t barbarian;
  std::uint8_t active_players;
  std::uint8_t human_players;
  std::uint8_t active_players_start;
  std::uint8_t enemies;
  std::uint8_t byte_b0e;
  std::uint8_t byte_b0f;
  std::uint16_t word_b10;
  std::uint16_t word_b12;
  std::uint16_t peace_turns;
  std::int16_t total_units;
  std::uint16_t total_cities;
  std::uint16_t word_b1a;
  std::uint16_t word_b1c;
  std::uint8_t techs_first[100];
  std::uint8_t techs_discovered[100];
  std::uint8_t rest[0x4C];
};

struct Unit {
  std::uint16_t x;
  std::uint16_t y;
  std::uint16_t attributes;
  std::uint8_t type;
  std::int8_t civ;
  std::int8_t move_points;
  std::uint8_t visibility;
  std::uint8_t hp_lost;
  std::uint8_t move_direction;
  char debug_symbol;
  std::int8_t counter;
  std::uint8_t move_iteration;
  std::int8_t orders;
  std::uint8_t home_city;
  std::uint8_t pad11;
  std::uint16_t goto_x;
  std::uint16_t goto_y;
  std::uint16_t prev_stack;
  std::uint16_t next_stack;
  std::int32_t id;
  std::uint16_t pad1e;
};

struct City {
  std::int16_t x;
  std::int16_t y;
  std::uint32_t attributes;
  std::uint8_t owner;
  std::int8_t size;
  std::uint8_t founder;
  std::uint8_t turns_captured;
  std::uint8_t known_to;
  std::int8_t revealed_size[8];
  std::uint8_t unknown_15;
  std::uint32_t specialists;
  std::int16_t food_storage;
  std::int16_t build_progress;
  std::int16_t base_trade;
  char name[16];
  std::int32_t workers;
  std::uint8_t improvements[5];
  std::int8_t building;
  std::int8_t trade_routes;
  std::int8_t supplied[3];
  std::int8_t demanded[3];
  std::int8_t commodity[3];
  std::int16_t trade_partner[3];
  std::int16_t science;
  std::int16_t tax;
  std::int16_t trade;
  std::uint8_t total_food;
  std::uint8_t total_shield;
  std::uint8_t happy;
  std::uint8_t unhappy;
  std::int32_t id;
};

struct CivHead {
  std::uint16_t flags;
  std::int32_t gold;
  std::uint16_t leader;
  std::uint16_t beakers;
  std::int16_t researching;
  std::int16_t capital_x;
  std::int16_t turn_city;
  std::uint8_t techs_count;
  std::uint8_t future_techs;
  std::int8_t unk12;
  std::uint8_t science_rate;
  std::uint8_t tax_rate;
  std::uint8_t government;
  std::int8_t senate;
  std::uint8_t unk17[4];
  std::uint8_t unk1b;
  std::uint16_t unk1c;
  std::uint8_t reputation;
  std::uint8_t unk1f;
  std::int32_t treaties[8];
  std::uint8_t attitude[8];
};

struct MapHeader {
  std::int16_t size_x;
  std::int16_t size_y;
  std::int16_t area;
  std::int16_t flat;
  std::int16_t seed;
  std::int16_t array_w;
  std::int16_t array_h;
};

struct MapSquare {
  std::uint8_t terrain;
  std::uint8_t features;
  std::uint8_t city_radii;
  std::uint8_t mass;
  std::uint8_t visibility;
  std::uint8_t ownership;
};

struct UnitType {
  std::uint32_t string_index;
  std::uint32_t abilities;
  std::uint8_t until_;
  std::uint8_t domain;
  std::uint8_t move;
  std::uint8_t range;
  std::uint8_t att;
  std::uint8_t def;
  std::uint8_t hp;
  std::uint8_t fire;
  std::uint8_t cost;
  std::uint8_t hold;
  std::uint8_t role;
  std::uint8_t preq;
};

struct RulesCivilize {
  char name[4];
  std::int32_t text_index;
  std::int8_t unk08;
  std::int8_t preq_not_no;
  std::int8_t ai_value;
  std::int8_t modifier;
  std::int8_t category;
  std::int8_t epoch;
  std::int8_t preq[2];
};

#pragma pack(pop)

static_assert(sizeof(Game) == 0x14A, "TGame");
static_assert(offsetof(Game, graphic_options) == 0x02, "graphic and game options");
static_assert(offsetof(Game, turn) == 0x10, "turn");
static_assert(offsetof(Game, year) == 0x12, "year");
static_assert(offsetof(Game, active_unit) == 0x16, "active unit");
static_assert(offsetof(Game, multi_type) == 0x1A, "multi");
static_assert(offsetof(Game, total_units) == 0x2E, "units");
static_assert(offsetof(Game, total_cities) == 0x30, "cities");
static_assert(offsetof(Game, techs_discovered) == 0x9A, "techs");

static_assert(sizeof(Unit) == 0x20, "TUnit");
static_assert(offsetof(Unit, orders) == 0x0F, "orders");
static_assert(offsetof(Unit, id) == 0x1A, "unit id");

static_assert(sizeof(City) == 0x58, "TCity");
static_assert(offsetof(City, name) == 0x20, "city name");
static_assert(offsetof(City, building) == 0x39, "building");
static_assert(offsetof(City, id) == 0x54, "city id");

static_assert(sizeof(CivHead) == 0x48, "civ head");
static_assert(offsetof(CivHead, gold) == 0x02, "gold");
static_assert(offsetof(CivHead, researching) == 0x0A, "research");
static_assert(offsetof(CivHead, science_rate) == 0x13, "science");
static_assert(offsetof(CivHead, tax_rate) == 0x14, "tax");
static_assert(offsetof(CivHead, treaties) == 0x20, "treaties");

static_assert(sizeof(MapSquare) == 6, "square");
static_assert(sizeof(UnitType) == 0x14, "unit type");
static_assert(offsetof(UnitType, role) == 0x12, "role");
static_assert(sizeof(RulesCivilize) == 0x10, "rules");

// Dialog object (*kVaPopup). Offsets and flags are from the control builder
// 0x5A211C and the run body 0x5A5F34; names follow Civ2UIA's TDialogWindow.
constexpr int kDlgNumEdits = 0x24;
constexpr int kDlgNumLines = 0x28;
constexpr int kDlgNumListItems = 0x2C;
constexpr int kDlgNumButtonsStd = 0x30;
constexpr int kDlgNumButtons = 0x34;
constexpr int kDlgFlags = 0x3C;
constexpr int kDlgListPage = 0x48;
constexpr int kDlgTitle = 0x134;
constexpr int kDlgFirstText = 0x230;
constexpr int kDlgListSelected = 0x220;
constexpr int kDlgListHead = 0x228;
constexpr int kDlgIconHead = 0x234;
constexpr int kDlgIconSelected = 0x224;
constexpr int kDlgIconIdBase = 0x12C;
constexpr int kDlgCheckControls = 0x26C;
constexpr int kCheckStride = 0x3C;
constexpr int kCheckValue = 0x30;
constexpr int kDlgEditControls = 0x270;
constexpr int kDlgSysListControls = 0x278;
constexpr int kDlgButtonTexts = 0x294;
constexpr int kDlgButtonLayout = 0x2AC;  // {std type, left x} per button
constexpr int kListFlags = 0x00;
constexpr int kListId = 0x04;
constexpr int kListText = 0x08;
constexpr int kListPage = 0x0C;
constexpr int kListNext = 0x10;
constexpr int kEditControlStride = 0x48;
constexpr int kControlHwnd = 0x1C;
constexpr int kEditFilter = 0x34;  // optional cdecl (control +4, char) -> accept

constexpr std::uint32_t kDlgCheckboxes = 0x4;
constexpr std::uint32_t kDlgNoWait = 0x8;  // runs no loop of its own: advice that stays up without holding the game
constexpr std::uint32_t kDlgCreated = 0x20;
constexpr std::uint32_t kDlgCreatedParts = 0x200;
constexpr std::uint32_t kDlgClosing = 0x400;
constexpr std::uint32_t kDlgListbox = 0x1000;
constexpr std::uint32_t kDlgChoose = 0x2000;
constexpr std::uint32_t kDlgSystemListbox = 0x40000;
constexpr std::uint32_t kDlgTwoLists = 0x400000;
constexpr std::uint32_t kListDisabled = 0x1;
constexpr int kDlgMaxRows = 40;
constexpr int kButtonIdBase = 0x64;

// The game's own handlers for one dialog answer; each acts on *kVaPopup.
constexpr std::uint32_t kVaDlgButton = 0x005A3E56;      // cdecl (control id)
constexpr std::uint32_t kVaDlgChooseRow = 0x005A3BAE;   // cdecl (unused, row index)
constexpr std::uint32_t kVaDlgSelectRow = 0x005A17E9;   // thiscall (dlg; record, redraw)
constexpr std::uint32_t kVaDlgIcon = 0x005A3CCA;        // cdecl (300 + picture index)
constexpr std::uint32_t kVaDlgSetCheck = 0x00402F04;    // thiscall (checkbox; value)
constexpr std::uint32_t kVaDlgPickList = 0x004035DA;    // thiscall (dlg; list number)
constexpr std::uint32_t kVaDlgClose = 0x005A3C58;       // cdecl ()
constexpr std::uint32_t kVaDlgSysListDone = 0x005A3C83; // cdecl ()
constexpr std::uint32_t kVaPopupCaptions = 0x00635A48;  // OK, Help, Cancel
constexpr int kStdButtonOk = 0;      // standard button types at kDlgButtonLayout
constexpr int kStdButtonCancel = 2;

// MGE 5.4.0f, Civ2UIA Civ2Types, Civ2ProcImplF and UiaPatchMapWindow.
// Only handlers on the normal player path, never unit or city setters.
constexpr std::uint32_t kVaMoveUnit = 0x00402829;
constexpr std::uint32_t kVaMainWindowInfo = 0x006553D8;
constexpr int kGraphicsWindowInfo = 0x48;
constexpr int kWindowStructure = 0x08;
constexpr int kCityWinSize = 0x15D4;
constexpr int kCityWinZoom = 0x15D8;
constexpr int kCityWinResources = 0x15EC;
constexpr int kCityWinResourceMap = 0x165C;
constexpr std::uint32_t kVaCityScale = 0x004016BD;
constexpr std::uint32_t kVaScaleByZoom = 0x00401E83;
constexpr std::uint32_t kVaCityResourcesClicked = 0x004014C9; // cdecl (city-local x, y)

// City window (TCityWindow at 0x6A91B8). Static analysis of 0x509590,
// 0x50A473 and 0x50BC4F. Open means Hidden == 0 and CityIndex != -1.
constexpr std::uint32_t kVaCityWindow = 0x006A91B8;
constexpr int kCityWinCityIndex = 0x159C;
constexpr int kCityWinHidden = 0x15A4;
constexpr int kCityWinModalMode = 0x15AC;
// Non-zero while the game shows the city window modally (after founding or
// taking a city, from a turn report) and waits for it to close.
constexpr std::uint32_t kVaLockCityWindow = 0x0062EDF8;
constexpr std::uint32_t kVaCityWindowShow = 0x00402E78;  // thiscall (window; city), returns at once when unlocked
constexpr std::uint32_t kVaCityChange = 0x004021D5;      // cdecl (unused): the Change button, runs @PRODUCTION
constexpr std::uint32_t kVaCityWindowExit = 0x004034E5;  // cdecl (): the Exit button
constexpr std::uint32_t kVaImprovements = 0x0064C488;    // 67 x 8 bytes, string index at +0

// Civilopedia, including the advance page opened after "科技进展".
// State machine 0x4F5F23 (thunk 0x40196F). Stage 0x6A6784 is 0 on the list,
// 1 on the detail page, 2 on the description. Live 0x6A678C is 1 while the
// window's document is up. Close is 0x4F5DD1 (thunk 0x401DCF): it raises the
// done flag 0x6A677C, and 0x4F8D04 then drops the document.
// Page history survives the view. Only the current graphics owner proves that the page exists.
constexpr std::uint32_t kVaPediaKind = 0x006A6780;   // 1 and 8 are advances; other kinds are the encyclopedia
constexpr std::uint32_t kVaPediaItem = 0x006A85A0;   // the advance (or other item) on the page
// The page object passed to the advance draw (0x564E6D, ecx = 0x6A6668).
// +0x120 is the page index; +0x7EC is the table of item ids the page shows.
constexpr std::uint32_t kVaPediaWindow = 0x006A6668;
constexpr int kPediaPage = 0x120;
constexpr int kPediaEntries = 0x7EC;
// Registered close button (common to each page layout), not the document
// destructor. The game releases the document and finishes the modal loop.
constexpr std::uint32_t kVaPediaClose = 0x004F5B24;  // cdecl ()

// The picture viewer used by the foreign-ministry report (0x43060B) and the
// same family of modal pages. Object at 0x63EB10; +0x450 is the open id
// (positive while open, -1 after 0x42A768, 0 before any page). The report's
// own loop (0x43060B) exits when 0x625EC4 becomes non-zero. Close of a
// non-modal viewer is thiscall 0x42A768.
constexpr std::uint32_t kVaViewWindow = 0x0063EB10;
constexpr int kViewOpen = 0x450;
constexpr std::uint32_t kVaViewClose = 0x0042A768;  // thiscall (window): after the report loop returns
// The report's 关闭 button (0x43060B registers it). It does not set 0x625EC4:
// that flag means "draw the page again". The button returns to the loop,
// the loop ends, and 0x42A768 runs afterwards.
constexpr std::uint32_t kVaViewButtonClose = 0x0042AC4E;  // cdecl ()

// A left click on one of the player's units (map click handler 0x410F77):
// leave moving mode, put the cursor on the tile, activate the top unit there
// (a stack opens the units-list popup), centre the map on the tile.
constexpr std::uint32_t kVaLeaveMovingMode = 0x004897FA;  // cdecl (0)
constexpr std::uint32_t kVaSetCursor = 0x00410D98;        // cdecl (x, y)
constexpr std::uint32_t kVaActivateAtCursor = 0x0058D442; // cdecl (): clears orders, AfterActiveUnitChanged
constexpr std::uint32_t kVaCenterView = 0x00403404;       // thiscall (map window; x, y)
constexpr std::uint32_t kVaMapWindow = 0x0066C7A8;

// Tax rate window (TTaxWindow, on ShowTaxRate's stack while open). Static
// analysis of 0x40CD64, 0x40BDAC and 0x5CD149.
constexpr std::uint32_t kVaTaxWindowOpen = 0x0063CBB0;  // int, non-zero while open
constexpr std::uint32_t kVaTaxWindowPtr = 0x0063CBB4;   // TTaxWindow*, stale after close
constexpr int kTaxWinCiv = 0x2D8;
constexpr int kTaxWinMaxRate = 0x2DC;
constexpr int kTaxWinTax = 0x2E0;      // live values, tenths
constexpr int kTaxWinLux = 0x2E4;
constexpr int kTaxWinScience = 0x2E8;
constexpr int kTaxWinTaxBar = 0x374;   // scroll bar HWNDs (MSScrollBarClass, range 0..10)
constexpr int kTaxWinLuxBar = 0x3B4;
constexpr int kTaxWinScienceBar = 0x3F4;
constexpr std::uint32_t kVaTaxWindowOk = 0x0040C3A5;  // cdecl (): the OK button; Enter and Esc do the same
constexpr std::uint32_t kVaMenuExec = 0x0040385A;     // cdecl (menu, command), what a menu click runs
constexpr int kMenuKingdom = 2;
constexpr int kMenuTaxRate = 0x201;

// The Wonder video player owns a modal at +0x48. Its picture and the
// surrounding frame both register the same end-of-film callback (0x4BBED0).
constexpr std::uint32_t kVaWonderView = 0x006A1864;
constexpr int kWonderModal = 0x48;
constexpr std::uint32_t kVaWonderContinue = 0x004025BD;
// Separate multimedia notification window. 0x5DD8A0 creates an MSMMWindow at
// startup (style 0, so it stays hidden) and stores it here. Only a visible
// window is a film. Its window procedure (0x5DD93F) handles MM_MCINOTIFY and
// ignores mouse buttons.
constexpr std::uint32_t kVaMovieWindow = 0x006E4FF8;
// Click-to-continue stills. FUN_005c61b0 pushes the view and loops while
// *(view+0x8c) != 0, dispatching one queued message per pass. The handler
// stored at view+0xa4 is the jmp stub 0x403585 (to 0x59C301), and only when
// the graphics byte at 0x655B02 is above 2. A dialog, the tax window or the
// city window can sit on this stack too; those keep their own detectors.
constexpr std::uint32_t kVaModalDepth = 0x00637EA8;  // int, -1 idle, else 0..14
constexpr std::uint32_t kVaModalStack = 0x00637EB0;  // void*[16], index == depth
constexpr int kModalRunning = 0x8C;
constexpr int kModalHandler = 0xA4;
constexpr std::uint32_t kVaIntroClick = 0x0046DEA1;
constexpr std::uint32_t kVaClickContinue = 0x00403585;
// The throne view object while a palace still is on screen. FUN_0044ce16
// stores it; the wait object is this + 0x54C. The scene number is at +0x1924.
constexpr std::uint32_t kVaThroneView = 0x00626810;
constexpr int kThroneModal = 0x54C;
constexpr int kThroneScene = 0x1924;
// The left button callback registered by the palace view. The modal's
// idle handler at +0xa4 is unrelated to clicks.
constexpr std::uint32_t kVaThroneClick = 0x004034BD;  // cdecl (view x, view y)
constexpr int kModalLeftHandler = 0x1C;
constexpr int kThroneSelectedPart = 0x192C;
// High Council control builder (0x517675), handler (0x5181D8). The
// object lives only as long as the council, which owns its modal at +48.
constexpr std::uint32_t kVaCouncilView = 0x00631ACC;
constexpr std::uint32_t kVaCouncilAnswer = 0x00401B22;  // cdecl (button id)
constexpr int kCouncilModal = 0x48;
constexpr int kCouncilMuted = 0xE70;
constexpr int kCouncilSpeaker = 0xE84;
constexpr int kCouncilLine = 0x11A8;
constexpr int kCouncilCancel = 0xCA;
constexpr int kCouncilButtons[] = {0x12B0, 0x11C0, 0x1274, 0x1238, 0x11FC, 0x12EC};
// Palace parts for the "which part" page. FUN_0044f4c9 hit-tests the click
// against rectangles at throne+0x660 (0x18 bytes each: left, top, right,
// bottom). The count is at throne+0x1920. Scene 0 accepts any click; a later
// scene only accepts a point inside one of these rectangles.
constexpr int kThroneParts = 0x660;
constexpr int kThronePartBytes = 0x18;
constexpr int kThronePartCount = 0x1920;
constexpr int kThronePartId = 0x10;     // which part this rectangle is
constexpr int kThroneCiv = 0x500;       // index into the per-civ upgrade bytes
constexpr int kThronePartSet = 0x1928;  // 0: parts 0..9, otherwise parts 10+
// FUN_0044f4c9 refuses a part the palace already has. Parts 0..9 are a level
// byte (full at 4). Parts 10+ are bits in one byte. Stride is 0x594 per civ.
constexpr std::uint32_t kVaPalaceLevel = 0x0064CA93;
constexpr std::uint32_t kVaPalaceBits = 0x0064CA9B;
constexpr int kPalaceCivStride = 0x594;
// @PRODUCTION record ids: unit type, 0x3E + improvement, 0x65 + wonder (= 0x3E + 39 + wonder).
constexpr int kProductionImprovementBase = 0x3E;

// Names the game shows for a civ (the status bar, the save and load
// messages "%2 的 %0 %1"). cdecl (civ) -> game string, no side effects.
constexpr std::uint32_t kVaCivLeaderName = 0x00493B10;   // 尤利乌斯·恺撒, or the name typed at the start
constexpr std::uint32_t kVaCivLeaderTitle = 0x00493BA6;  // by government and gender: 皇帝
constexpr std::uint32_t kVaCivName = 0x00493C7D;         // as in the tribe list: 罗马人

// Saving and loading (static analysis of 0x47758C and 0x477D8C). Both ask
// for the file with GetSaveFileNameA / GetOpenFileNameA (0x4731D2: flags
// 0x80E, open adds FILEMUSTEXIST; no hook; a 256-byte name buffer). That
// dialog runs Windows' own loop, which does not dispatch through civ2.exe's
// import, so the pump below does not run while it is open (sysdlg.h).
// The loader 0x475666 keeps the folder of the loaded save (0x64BB08), and the
// end-of-turn autosave 0x488937 writes <2 bytes of leader name>_自动.SAV
// there; a new game sets it to the game folder (0x51D9A0).
