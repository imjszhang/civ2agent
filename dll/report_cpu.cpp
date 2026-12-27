// Optional observer for advisor and own-city pages in the reviewed MGE build.
// Only the game's own calculations run. The presentation code, Windows imports,
// live game methods and any writes back into the game are outside this machine.
#include "national_reports.h"
#include "background.h"
#include "slot_image.h"
#include "city_management.h"
#include "internal.h"

#include <unicorn/unicorn.h>
#include <climits>
#include <cstring>
#include <memory>

namespace civ2::reports {
namespace {
using namespace civ2::detail;
using Address = std::uint32_t;
constexpr Address kGlobals = 0x624000, kDataSize = 0xc3000;
constexpr Address kStack = 0x71000000, kFrame = kStack + 0x3f000;
constexpr Address kReturn = 0x401001;
constexpr char kMge[] = "1516bd707462413bcacab0b00007474311532676379a16c29effc70e62838ad2";

struct Unavailable {};
void Require(bool ok) { if (!ok) throw Unavailable{}; }
void Check(uc_err e) { Require(e == UC_ERR_OK); }

// Guest reads go to the precise requested byte. Only guest writes occupy
// scratch storage. Never pass a writable host game pointer to the emulator.
class Overlay {
  Address base_ = 0, size_ = 0, padding_ = 0;
  std::vector<unsigned char> bytes_, written_;
  bool Contains(uint64_t at, unsigned n) const {
    return n > 0 && n <= 8 && at >= padding_ && at + n <= size_ + padding_;
  }
  static uint64_t Read(uc_engine* cpu, uint64_t offset, unsigned n, void* context) {
    const auto& data = *static_cast<Overlay*>(context);
    if (!data.Contains(offset, n)) {
      uc_emu_stop(cpu);
      return 0;
    }
    uint64_t v = 0;
    const auto* source = reinterpret_cast<const unsigned char*>(data.base_);
    for (unsigned i = 0; i < n; i++) {
      const auto at = static_cast<Address>(offset) - data.padding_ + i;
      const auto b = data.written_[at] ? data.bytes_[at] : source[at];
      v |= uint64_t(b) << (8 * i);
    }
    return v;
  }
  static void Write(uc_engine* cpu, uint64_t offset, unsigned n, uint64_t value, void* context) {
    auto& data = *static_cast<Overlay*>(context);
    if (!data.Contains(offset, n)) {
      uc_emu_stop(cpu);
      return;
    }
    for (unsigned i = 0; i < n; i++) {
      const auto at = static_cast<Address>(offset) - data.padding_ + i;
      data.bytes_[at] = static_cast<unsigned char>(value >> (8 * i));
      data.written_[at] = 1;
    }
  }
 public:
  void Map(uc_engine* cpu, Address base, Address size) {
    base_ = base;
    size_ = size;
    padding_ = base & 4095;
    bytes_.resize(size);
    written_.resize(size);
    const auto length = (padding_ + size + 4095) & ~4095u;
    Check(uc_mmio_map(cpu, base - padding_, length, Read, this, Write, this));
  }
  void Reset() { std::memset(written_.data(), 0, written_.size()); }
  void Invalidate(Address va, unsigned n) {
    Require(base_ == kGlobals && va >= base_ && n <= size_ && va - base_ <= size_ - n);
    std::memset(written_.data() + (va - base_), 0, n);
  }
  // A city refresh sometimes reassigns workers or converts specialists.
  // Read precisely the fields the isolated renderer would see, including
  // partially overwritten words. The underlying city stays untouched.
  template <typename T>
  T Field(int slot, unsigned offset) const {
    Require(base_ == kGlobals && slot >= 0 && slot < kCitySlots && offset + sizeof(T) <= sizeof(City));
    const auto start = kVaCities + slot * sizeof(City) + offset - base_;
    Require(start + sizeof(T) <= size_);
    auto* source = reinterpret_cast<const unsigned char*>(base_);
    T result{};
    for (unsigned j = 0; j < sizeof(T); ++j) {
      const auto at = start + j;
      reinterpret_cast<unsigned char*>(&result)[j] = written_[at] ? bytes_[at] : source[at];
    }
    return result;
  }
  void SelectHuman(uc_engine* cpu, int human) {
    Require(base_ == kGlobals);
    Write(cpu, 0x63ef6c - kGlobals, 4, human, this);
  }
  unsigned char Marker(int j) const {
    const auto at = 0x6a6530 - kGlobals + j;
    Require(base_ == kGlobals && j >= 0 && j < 21 && written_[at]);
    return bytes_[at];
  }
  int Counter(Address va) const {
    int value;
    const auto at = va - kGlobals;
    Require(base_ == kGlobals && at <= kDataSize - 4 && written_[at] && written_[at+1] &&
            written_[at+2] && written_[at+3]);
    std::memcpy(&value, bytes_.data() + at, 4);
    return value;
  }
};

class Advisor {
  uc_engine* cpu_ = nullptr;
  Overlay globals_;
  Overlay map_;
  ULONGLONG expires_ = 0;
  uc_hook watchdog_ = 0;
  unsigned blocks_ = 0;
  static void Budget(uc_engine* cpu, uint64_t, uint32_t, void* user) {
    auto& a = *static_cast<Advisor*>(user);
    if ((++a.blocks_ & 4095u) == 0 && GetTickCount64() >= a.expires_) uc_emu_stop(cpu);
  }
  // Use pristine, approved instructions. No runtime patches, imported
  // function table, host callbacks from the game or user-provided program.
  void LoadCode() {
    Require(g_hash_ok && SlotValid() && reinterpret_cast<Address>(g_base) == kImageBase);
    constexpr DWORD size = 0x219000;
    std::string source;
    if (!SlotId().empty()) {
      wchar_t file[MAX_PATH]{};
      const DWORD n = GetModuleFileNameW(nullptr, file, MAX_PATH);
      Require(n && n < MAX_PATH && SlotImageSource(file, SlotId(), &source) == kMge);
      Require(source.size() >= size + 0x400);
      // Both the per-slot INI references and the instance name have been
      // restored in this private, whole-file-verified copy.
      Check(uc_mem_map(cpu_, 0x401000, size, UC_PROT_READ | UC_PROT_EXEC));
      Check(uc_mem_write(cpu_, 0x401000, source.data() + 0x400, size));
    } else {
      LoadOriginalCode(size);
    }
    Check(uc_mem_map(cpu_, 0x61c000, 0x8000, UC_PROT_READ));
    Check(uc_mem_write(cpu_, 0x61c000, At<const void>(0x61c000), 0x8000));
  }
  void LoadOriginalCode(DWORD size) {
    char file[MAX_PATH]{};
    const DWORD n = GetModuleFileNameA(nullptr, file, MAX_PATH);
    Require(n && n < MAX_PATH && g_hash == kMge);
    HANDLE h = CreateFileA(file, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    Require(h != INVALID_HANDLE_VALUE);
    std::unique_ptr<void, decltype(&CloseHandle)> lock(h, CloseHandle);
    Require(Sha256File(file) == kMge);
    std::vector<unsigned char> code(size);
    DWORD count = 0;
    Require(SetFilePointer(h, 0x400, nullptr, FILE_BEGIN) == 0x400 &&
            ReadFile(h, code.data(), size, &count, nullptr) && count == size);
    Check(uc_mem_map(cpu_, 0x401000, size, UC_PROT_READ | UC_PROT_EXEC));
    Check(uc_mem_write(cpu_, 0x401000, code.data(), size));
  }

 public:
  Advisor() = default;
  Advisor(const Advisor&) = delete;
  Advisor& operator=(const Advisor&) = delete;
  ~Advisor() { if (cpu_) uc_close(cpu_); }
  void Init(int human) {
    Check(uc_open(UC_ARCH_X86, UC_MODE_32, &cpu_));
    LoadCode();
    Check(uc_mem_map(cpu_, kStack, 0x40000, UC_PROT_READ | UC_PROT_WRITE));
    globals_.Map(cpu_, kGlobals, kDataSize);
    const auto base = *At<Address>(0x636598);
    const auto& m = *MapH();
    Require(m.area > 0 && m.size_x * m.size_y == 2 * m.area);
    const auto size = m.area * sizeof(MapSquare);
    Require(base >= 0x10000 && base < 0xfff00000 && Readable(reinterpret_cast<const void*>(base), size));
    map_.Map(cpu_, base, size);
    globals_.SelectHuman(cpu_, human);
    expires_ = GetTickCount64() + 3000;
    Set(UC_X86_REG_ESP, kFrame + 4);
  }
  // Avoid spawning a timer thread per worked tile. One bounded budget
  // covers the whole city table, including secondary resource-map calls.
  void WatchCities() {
    Check(uc_hook_add(cpu_, &watchdog_, UC_HOOK_BLOCK, reinterpret_cast<void*>(Budget), this, 1, 0));
  }
  void Refresh(int human, int slot) {
    globals_.Reset();
    map_.Reset();
    globals_.SelectHuman(cpu_, human);
    Call(0x4eb4ed, kReturn, slot, 1);
  }
  template <typename T>
  T Field(int slot, unsigned offset) const { return globals_.Field<T>(slot, offset); }
  unsigned char Marker(int j) const { return globals_.Marker(j); }
  void Tile(int slot, int position) {
    globals_.Invalidate(0x6a65b8, 12);
    Call(0x4e8e4d, kReturn, slot, position, 0);
  }
  void Set(int reg, Address value) { Check(uc_reg_write(cpu_, reg, &value)); }
  Address Get(int reg) {
    Address v;
    Check(uc_reg_read(cpu_, reg, &v));
    return v;
  }
  void Run(Address start, Address stop) {
    const auto now = GetTickCount64();
    Require(now < expires_);
    const auto budget = (expires_ - now) * 1000;
    Check(uc_emu_start(cpu_, start, stop, watchdog_ ? 0 : budget, 0));
    Require(Get(UC_X86_REG_EIP) == stop && GetTickCount64() <= expires_);
  }
  void Call(Address entry, Address stop, int a, int b = 0, int c = 0) {
    const int args[] = {kReturn, a, b, c};
    Check(uc_mem_write(cpu_, kFrame - 0x300, args, sizeof(args)));
    Set(UC_X86_REG_ESP, kFrame - 0x300);
    Set(UC_X86_REG_EBP, kFrame);
    Run(entry, stop);
  }
  int Stack(Address va) {
    Require(va >= kStack && va <= kFrame);
    int v;
    Check(uc_mem_read(cpu_, va, &v, sizeof(v)));
    return v;
  }
  int Counter(Address va) const { return globals_.Counter(va); }
};

// At the city resource bar, the left food number is capped at available
// food in a shortage. Keep the full demand and the signed balance. The
// city's post-waste shields and pre-corruption arrows are independent of F1.
std::optional<Economy> ResourcesFor(const Advisor& game, const City& c) {
  const int settlers = game.Counter(0x6a65d8), ration = game.Counter(0x6a6608);
  if (settlers < 0 || settlers > kUnitSlots || ration < 0 || ration > 255) return {};
  // Caravan food transfers have a separate +/- annotation in this build.
  // They need independent evidence before interpreting those numbers.
  if (game.Counter(0x6a65b0) || game.Counter(0x6a6558)) return {};
  const int demand = c.size * *At<const unsigned char>(kVaCosmic + 2) + settlers * ration;
  return CityEconomy({game.Counter(0x6a65c8), demand, game.Counter(0x6a65cc),
                      game.Counter(0x6a6568), game.Counter(0x6a65d0), game.Counter(0x6a6580),
                      game.Counter(0x6a6554), game.Counter(0x6a65fc), game.Counter(0x6a6578),
                      (c.attributes & 1) != 0});
}

std::optional<std::vector<WorkedTile>> Worked(Advisor& game, int human, int i,
                                               const City& city, int specialists, CityManagement& row) {
  const auto mask = game.Field<unsigned>(i, offsetof(City, workers));
  const auto& map = *MapH();
  std::vector<WorkedTile> tiles;
  std::vector<UnworkedTile> unworked;
  bool center = false;
  // The first 21 entries are the city resource map. Its drawing pass
  // evaluates yields only for occupied cells. Skip unexplored cells,
  // including any flags or yields that could give away their contents.
  for (int j = 0; j < 21; ++j) {
    const bool worked = (mask & (1u << j)) != 0;
    const auto mark = game.Marker(j);
    if (!worked && (mark & 1)) continue;
    int x = city.x + At<const signed char>(0x628370)[j];
    int y = city.y + At<const signed char>(0x6283a0)[j];
    if (!map.flat) x = (x + map.size_x) % map.size_x;
    if (x < 0 || x >= map.size_x || y < 0 || y >= map.size_y || ((x + y) & 1)) return {};
    int fault = 0;
    const auto* square = SehSquare(x, y, &fault);
    if (fault) return {};
    if (!square || !TileExploredBy(*square, human) || (mark & 1)) {
      if (worked) return {};
      continue;
    }
    if (!worked) {
      // The map draws an outline on an overlapping assignment. A missing
      // outline is not proof the city can use the tile. No reason or owner.
      unworked.push_back({x, y, (mark & 0x10) && !(mark & 9)});
      continue;
    }
    if (x == city.x && y == city.y) center = true;
    for (const auto& w : tiles) if (w.x == x && w.y == y) return {};
    game.Tile(i, j);
    WorkedTile tile{x, y, game.Counter(0x6a65b8), game.Counter(0x6a65bc), game.Counter(0x6a65c0)};
    for (const int value : {tile.food, tile.shields, tile.trade})
      if (value < 0 || value > 255) return {};
    tiles.push_back(tile);
  }
  if (!center || static_cast<int>(tiles.size()) != city.size + 1 - specialists) return {};
  row.unworked = std::move(unworked);
  return tiles;
}

void Stocks(const Advisor& game, int i, const City& c, CityManagement& r) {
  // A starving city can have a negative internal balance. The screen
  // shows an empty tray and a separate shortage, never negative icons.
  const int grain = game.Field<short>(i, offsetof(City, food_storage));
  r.grain = DisplayedStock(grain > 0 ? grain : 0, c.size + 1, game.Counter(0x6a6560));
  // Exclude spacecraft and capitalization, which use different displays.
  int rows = 0;
  if (c.building >= 0 && c.building < 62) rows = Types()[c.building].cost;
  else if ((c.building <= -1 && c.building >= -34) || (c.building <= -39 && c.building >= -66))
    rows = *At<const unsigned char>(kVaImprovements + (-c.building) * 8 + 4);
  if (rows) r.production = DisplayedStock(game.Field<short>(i, offsetof(City, build_progress)),
                                          game.Counter(0x6a657c), rows);
}
}  // namespace

Management ManagementReport(Access allowed, int human, const City* cities, int count) {
  if (!allowed.management() || human != Human() || human <= 0 || human >= kCivSlots ||
      cities != Cities() || count < 0 || count > kCitySlots) return {};
  try {
    std::vector<CityManagement> rows;
    Advisor game;
    bool started = false;
    for (int i = 0; i < count; ++i) {
      if (!OwnCitySlot(cities, count, human, i)) continue;
      const auto& c = cities[i];
      if (c.size <= 0) return {};
      CityManagement r{c.x, c.y, c.size};
      if (allowed.wonders) {
        r.wonders = CityWonders(i, [](int id, int slot) {
          return At<const short>(0x655be6)[id - 39] == slot;
        }, [](int id) { return ProductionName(-id); });
      }
      if (allowed.economy || allowed.citizens || allowed.stocks || allowed.worked) {
        if (!started) {
          game.Init(human);
          game.WatchCities();
          started = true;
        }
        // Start each city from the same live board. Never chain the
        // changes opening another city would have made to its neighbours.
        game.Refresh(human, i);
        if (allowed.economy) r.economy = ResourcesFor(game, c);
        if (allowed.stocks) Stocks(game, i, c, r);
        if (allowed.citizens || allowed.worked) {
          const int n = game.Counter(0x6a6604);
          if (n < 0 || n > c.size) return {};
          if (allowed.citizens)
            r.citizens = Portraits(c.size, game.Counter(0x6a6550), game.Counter(0x6a65a8),
                                   game.Counter(0x6a659c), n, game.Field<unsigned>(i, offsetof(City, specialists)));
          if (allowed.worked) r.worked = Worked(game, human, i, c, n, r);
        }
      }
      rows.push_back(std::move(r));
    }
    return rows;
  } catch (...) { return {}; }
}

std::optional<Score> ScoreReport(int human, const City* cities, int count) {
  try {
    Advisor game;
    game.Init(human);
    // Same order as the F9 population strip. Stop before any drawing.
    // The verified 622px window stops at the end of the seventh portrait
    // row (29,28 alternating). The final city is refreshed in full.
    int remaining = 4 * 29 + 3 * 28;
    for (int i = 0; i < count && remaining > 0; ++i) {
      if (cities[i].owner != human || !cities[i].id) continue;
      game.Call(0x4eb4ed, kReturn, i, 1);
      remaining -= cities[i].size;
    }
    game.Call(0x4a28b0, 0x4a2c22, human);
    // Alternate scoring, spaceships and future technologies have separate
    // lines. Withhold the group until their presentation has been verified.
    if (game.Counter(0x673f7c) || game.Counter(0x673f60) || game.Counter(0x673f84) ||
        game.Counter(0x673f6c)) return {};
    Score s{game.Counter(0x673f88), game.Counter(0x673f78), game.Counter(0x673f5c),
            game.Counter(0x673f8c), game.Counter(0x673f58), game.Counter(0x673f74)};
    const int64_t sum = int64_t(s.people) + s.technology + s.peace + s.pollution + s.barbarians;
    Require(s.total == (sum > 0 ? sum : 0) && s.people >= 0 && s.technology >= 0 &&
            s.peace >= 0 && s.peace <= 100 && s.pollution <= 0);
    return s;
  } catch (...) { return {}; }
}

std::optional<Demographics> DemographicReport(int human) {
  // Each slice ends at the player's formatter. Resume past it to finish
  // the native ranking input. Family size is displayed before truncation.
  struct Line { Address start, display, resume, end; int scale, order; };
  constexpr Line lines[] = {
    {0x433a74,0x433ae5,0x433b20,0x433b25,1,1},
    {0x433bc2,0x433c12,0x433c43,0x433c48,10000,1},
    {0x433ce5,0x433d33,0x433d8d,0x433d92,1,1},
    {0x433e2f,0x433e7d,0x433ec5,0x433eca,1,1},
    {0x433f8c,0x433fda,0x43402a,0x43402f,1000,1},
    {0x4340cc,0x4341f3,0x43422e,0x434233,1,1},
    {0x4342d0,0x4343ce,0x434409,0x43440e,1,-1},
    {0x4344ad,0x434528,0x434578,0x43457d,10,-1},
    {0x434655,0x4346ad,0x4346f5,0x4346fa,1,1},
    {0x4347bc,0x43481e,0x434899,0x4348c0,1,1},
    {0x43495d,0x4349ca,0x434a12,0x434a17,1,1},
    {0x434ab6,0x434bb2,0x434c02,0x434c07,1,1},
    {0x434ca4,0x434d02,0x434d38,0x434d3d,1,1},
  };
  Demographics result{};
  static_assert(sizeof(lines) / sizeof(Line) == result.size());
  try {
    Advisor game;
    game.Init(human);
    game.Run(0x433434, 0x4338a4);
    const auto sp = game.Get(UC_X86_REG_ESP);
    constexpr Address column = kFrame - 0xe0;
    for (size_t i = 0; i < result.size(); ++i) {
      const auto& line = lines[i];
      game.Set(UC_X86_REG_EBP, kFrame);
      game.Set(UC_X86_REG_ESP, sp);
      game.Run(line.start, line.display);
      Require(game.Stack(kFrame - 0xe4) == human);
      const int64_t value = int64_t(game.Stack(column + human * 4)) * line.scale;
      game.Run(line.resume, line.end);
      game.Call(0x4331d1, 0x4332e1, column, human, line.order);
      const int rank = game.Stack(game.Get(UC_X86_REG_EBP) - 12);
      Require(rank >= 1 && rank < kCivSlots && value >= 0 && value <= INT_MAX);
      result[i] = {static_cast<int>(value), rank};
    }
    return result;
  } catch (...) { return {}; }
}
}  // namespace civ2::reports
