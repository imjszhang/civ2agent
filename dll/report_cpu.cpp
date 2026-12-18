// Optional observer for two single-player advisor pages in the reviewed MGE build.
// Only the game's own calculations run. The presentation code, Windows imports,
// live game methods and any writes back into the game are outside this machine.
#include "national_reports.h"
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
  void SelectHuman(uc_engine* cpu, int human) {
    Require(base_ == kGlobals);
    Write(cpu, 0x63ef6c - kGlobals, 4, human, this);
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
  // Use pristine, approved instructions. No runtime patches, imported
  // function table, host callbacks from the game or user-provided program.
  void LoadCode() {
    char file[MAX_PATH]{};
    const DWORD n = GetModuleFileNameA(nullptr, file, MAX_PATH);
    Require(n && n < MAX_PATH && g_hash == kMge && reinterpret_cast<Address>(g_base) == kImageBase);
    HANDLE h = CreateFileA(file, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    Require(h != INVALID_HANDLE_VALUE);
    std::unique_ptr<void, decltype(&CloseHandle)> lock(h, CloseHandle);
    Require(Sha256File(file) == kMge);
    constexpr DWORD size = 0x219000;
    std::vector<unsigned char> code(size);
    DWORD count = 0;
    Require(SetFilePointer(h, 0x400, nullptr, FILE_BEGIN) == 0x400 &&
            ReadFile(h, code.data(), size, &count, nullptr) && count == size);
    Check(uc_mem_map(cpu_, 0x401000, size, UC_PROT_READ | UC_PROT_EXEC));
    Check(uc_mem_write(cpu_, 0x401000, code.data(), size));
    Check(uc_mem_map(cpu_, 0x61c000, 0x8000, UC_PROT_READ));
    Check(uc_mem_write(cpu_, 0x61c000, At<const void>(0x61c000), 0x8000));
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
    Check(uc_emu_start(cpu_, start, stop, budget, 0));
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
}  // namespace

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
