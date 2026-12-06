#include "internal.h"
#include "jsonutil.h"

namespace civ2 {
namespace detail {

std::string ReadGameText(const char* s, int cap) {
  if (!s || !Readable(s, 1)) return {};
  int n = 0;
  while (n < cap && Readable(s + n, 1) && s[n]) ++n;
  if (!n) return {};
  int wlen = MultiByteToWideChar(CP_ACP, 0, s, n, nullptr, 0);
  if (wlen <= 0) return std::string(s, s + n);
  std::wstring w(wlen, 0);
  MultiByteToWideChar(CP_ACP, 0, s, n, w.data(), wlen);
  int ulen = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), wlen, nullptr, 0, nullptr, nullptr);
  std::string out(ulen, 0);
  WideCharToMultiByte(CP_UTF8, 0, w.c_str(), wlen, out.data(), ulen, nullptr, nullptr);
  return out;
}

std::string CityName(const City& c) {
  char buf[17] = {};
  memcpy(buf, c.name, 16);
  return ReadGameText(buf, 16);
}

std::string TechName(int tech) {
  if (tech < 0 || tech >= 100) return {};
  auto* rule = Rules() + tech;
  if (!Readable(rule, sizeof(RulesCivilize))) return {};
  return ReadGameText(SehString(rule->text_index), 80);
}

const char* GovernmentName(int government) {
  static const char* names[] = {"无政府", "专制", "君主", "共产", "原教旨", "共和", "民主"};
  if (government < 0 || government >= 7) return "";
  return names[government];
}

// A name the game shows for the civ: its name, its leader's, the title.
std::string CivText(std::uint32_t va, int civ) { return ReadGameText(SehCivText(va, civ), 60); }

int NormalizeDelta(int delta, int width) {
  if (width <= 0) return delta;
  while (delta > width / 2) delta -= width;
  while (delta < -(width / 2)) delta += width;
  return delta;
}

int DirectionTo(int ux, int uy, int tx, int ty) {
  auto* dxs = At<std::int8_t>(kVaPfdx);
  auto* dys = At<std::int8_t>(kVaPfdy);
  if (!Readable(dxs, 8) || !Readable(dys, 8)) return -1;
  auto* map = MapH();
  int widths[2] = {map->size_x, map->size_x * 2};
  int nwidth = map->flat ? 1 : 2;
  for (int w = 0; w < nwidth; ++w) {
    int dx = map->flat ? (tx - ux) : NormalizeDelta(tx - ux, widths[w]);
    int dy = ty - uy;
    for (int dir = 0; dir < 8; ++dir) {
      if (dxs[dir] == dx && dys[dir] == dy) return dir;
    }
  }
  return -1;
}

bool ContainsCjk(const std::string& utf8) {
  const auto* s = reinterpret_cast<const unsigned char*>(utf8.data());
  for (size_t i = 0; i < utf8.size();) {
    if (s[i] < 0x80) {
      ++i;
      continue;
    }
    if ((s[i] & 0xF0) == 0xE0 && i + 2 < utf8.size()) {
      unsigned cp = ((s[i] & 0x0F) << 12) | ((s[i + 1] & 0x3F) << 6) | (s[i + 2] & 0x3F);
      if (cp >= 0x4E00 && cp <= 0x9FFF) return true;
      i += 3;
      continue;
    }
    ++i;
  }
  return false;
}

bool AllowedMenuByte(unsigned char c) {
  if (c < 0x80) {
    return c == ' ' || c == '.' || c == '(' || c == ')' || c == ',' || (c >= '0' && c <= '9') ||
         (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
  }
  return false;
}

// Civ2UIA draws icons inside list rows from markup like "10#644F00:3#"
// and right-aligns what follows '|'. Report the text a player reads.
std::string CleanListText(const std::string& text) {
  std::string out;
  for (size_t i = 0; i < text.size(); ++i) {
    if (text[i] == '|') {
      out += ' ';
      continue;
    }
    if (text[i] == '#') {
      size_t j = i + 1;
      while (j < text.size() && isxdigit(static_cast<unsigned char>(text[j]))) ++j;
      size_t colon = j;
      if (colon > i + 1 && colon < text.size() && text[colon] == ':') {
        size_t k = colon + 1;
        while (k < text.size() && isdigit(static_cast<unsigned char>(text[k]))) ++k;
        if (k > colon + 1 && k < text.size() && text[k] == '#') {
          i = k;
          continue;
        }
      }
    }
    out += text[i];
  }
  return out;
}

std::string UnitTypeName(int unit) {
  auto* types = Types();
  int type = Units()[unit].type;
  if (type < 0 || type >= 62 || !Readable(types + type, sizeof(UnitType))) return "单位";
  std::string name = ReadGameText(SehString(types[type].string_index), 40);
  return name.empty() ? "单位" : name;
}

// UTF-8 to the game's code page. False when a character has no equivalent.
bool ToGameText(const std::string& utf8, std::string& out) {
  out.clear();
  if (utf8.empty()) return true;
  int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), static_cast<int>(utf8.size()),
                                 nullptr, 0);
  if (wlen <= 0) return false;
  std::wstring w(wlen, 0);
  MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), w.data(), wlen);
  BOOL lossy = FALSE;
  int alen = WideCharToMultiByte(CP_ACP, 0, w.c_str(), wlen, nullptr, 0, nullptr, &lossy);
  if (alen <= 0 || lossy) return false;
  out.resize(alen);
  WideCharToMultiByte(CP_ACP, 0, w.c_str(), wlen, out.data(), alen, nullptr, nullptr);
  return true;
}

// The edit control's own per-character filter (MSEditBox +0x34, consulted for
// typed characters by 0x5D30E0). Double-byte characters arrive through the
// IME, so only single-byte ones are checked.
bool EditAccepts(const char* control, const std::string& text) {
  if (!Readable(control, kEditFilter + sizeof(void*))) return true;
  using Filter = int(__cdecl*)(int, int);
  auto filter = *reinterpret_cast<Filter const*>(control + kEditFilter);
  int arg = *reinterpret_cast<const int*>(control + 4);
  if (!filter) return true;
  for (unsigned char c : text) {
    if (c >= 0x80) continue;
    int ok = 1;
    __try {
      ok = filter(arg, c);
    } __except (EXCEPTION_EXECUTE_HANDLER) {
      return false;
    }
    if (!ok) return false;
  }
  return true;
}

// The relation the Foreign Minister shows; null before contact.
const char* TreatyStatus(std::int32_t t) {
  if (!(t & kTreatyContact)) return nullptr;
  if (t & kTreatyAlliance) return "alliance";
  if (t & kTreatyPeace) return "peace";
  if (t & kTreatyCeaseFire) return "ceasefire";
  if (t & kTreatyWar) return "war";
  return "none";
}

// What a city is building, by the name the game shows.
std::string ProductionName(int building) {
  if (building >= 0) {
    auto* type = Types() + building;
    if (building >= 62 || !Readable(type, sizeof(UnitType))) return {};
    return ReadGameText(SehString(type->string_index), 60);
  }
  int improvement = -building;
  auto* entry = At<std::uint32_t>(kVaImprovements) + improvement * 2;
  if (improvement > 66 || !Readable(entry, 4)) return {};
  return ReadGameText(SehString(static_cast<int>(*entry)), 60);
}
}  // namespace detail
}  // namespace civ2
