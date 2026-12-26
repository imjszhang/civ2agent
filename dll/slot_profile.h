#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace civ2 {

// Undo only the slot's CIV.INI data in the private hash buffer. The caller
// supplies the expected path independently of the file. Success still
// requires a subsequent whole-file digest match against the stock game.
inline bool RestoreProfileForHash(std::string& image, const std::string& path) {
  using std::size_t;
  using std::uint32_t;
  using std::uint64_t;
  static constexpr uint32_t base = 0x400000;
  const size_t size = image.size();
  const auto* bytes = reinterpret_cast<const unsigned char*>(image.data());
  auto fits = [size](size_t offset, size_t length) {
    return offset <= size && length <= size - offset;
  };
  auto u16 = [bytes](size_t p) {
    return uint32_t(bytes[p]) | (uint32_t(bytes[p + 1]) << 8);
  };
  auto u32 = [u16](size_t p) { return u16(p) | (u16(p + 2) << 16); };

  if (size < 64 || image.compare(0, 2, "MZ") != 0) return false;
  const size_t pe = u32(0x3c);
  if (pe < 64 || !fits(pe, 24) || u32(pe) != 0x4550 || u16(pe + 4) != 0x14c) return false;
  const size_t count = u16(pe + 6), optSize = u16(pe + 20), opt = pe + 24;
  if (!count || count > 96 || optSize < 96 || !fits(opt, optSize + count * 40) ||
      u16(opt) != 0x10b || u32(opt + 28) != base) return false;
  const uint64_t limit = u32(opt + 56);
  if (base + limit > (uint64_t(1) << 32)) return false;
  const size_t table = opt + optSize, headers = table + count * 40;
  struct Section {
    size_t header, raw, disk, mapped;
    uint32_t rva, flags;
    uint64_t top() const { return uint64_t(rva) + (disk > mapped ? disk : mapped); }
  };
  std::vector<Section> sections;
  for (size_t header = table; header < headers; header += 40) {
    Section s{header, u32(header + 20), u32(header + 16), u32(header + 8),
              u32(header + 12), u32(header + 36)};
    if ((s.disk && (s.raw < headers || !fits(s.raw, s.disk))) ||
        !s.rva || s.top() > limit) return false;
    for (const auto& t : sections) {
      if (s.disk && t.disk && s.raw < t.raw + t.disk && t.raw < s.raw + s.disk) return false;
      if (s.rva < t.top() && t.rva < s.top()) return false;
    }
    sections.push_back(s);
  }
  // Only bytes with both file storage and an unambiguous mapped address.
  auto section = [&](size_t pos, size_t length) -> const Section* {
    for (const auto& s : sections) {
      if (pos < s.raw || !(s.flags & 0x40000000u) || (s.flags & 0x02000000u)) continue;
      const size_t at = pos - s.raw;
      if (at < s.disk && at < s.mapped && length <= s.disk - at && length <= s.mapped - at)
        return &s;
    }
    return nullptr;
  };
  auto address = [](const Section& s, size_t pos) {
    return base + s.rva + static_cast<uint32_t>(pos - s.raw);
  };

  const size_t record = image.find("C2INI1!");
  if (!fits(record, 8) || image.find("C2INI1!", record + 1) != std::string::npos) return false;
  const size_t refs = bytes[record + 7];
  if (!refs || !fits(record, 8 + refs) || path.empty() || path.size() >= 260) return false;
  for (unsigned char c : path) if (!c || c > 127 || c == '?') return false;
  const size_t text = record + 8 + refs;
  if (path.size() >= size - text || image.compare(text, path.size(), path) != 0 ||
      bytes[text + path.size()]) return false;
  const size_t end = text + path.size() + 1;
  const auto* holder = section(record, end - record);
  if (!holder || record == holder->raw || end - holder->raw != holder->mapped) return false;
  const auto profile = address(*holder, text);

  // Markers and their reference indices are ordered by file offset, not RVA.
  struct Name {
    size_t pos;
    uint32_t va;
    bool used;
  };
  std::vector<Name> names;
  auto lower = [bytes](size_t i) { return bytes[i] | 0x20; };
  for (size_t i = 0; i <= size - 7; ++i) {
    if (lower(i) != 'c') continue;
    if (!bytes[i + 1] && fits(i, 14)) {
      size_t k = 0;
      while (k < 7 && lower(i + 2*k) == "civ.ini"[k] && !bytes[i + 2*k + 1]) ++k;
      if (k == 7) return false;
    }
    if (lower(i + 1) != 'i' || lower(i + 2) != 'v' ||
        lower(i + 4) != 'i' || lower(i + 5) != 'n' || lower(i + 6) != 'i') continue;
    if (bytes[i + 3] == '.') return false;
    if (bytes[i + 3] != '?') continue;
    const auto* owner = section(i, 8);
    if (!owner || bytes[i + 7] || (i < end && record < i + 8) || names.size() >= refs ||
        (!names.empty() && i < names.back().pos + 8)) return false;
    if (i != owner->raw && bytes[i - 1] && bytes[i - 1] != 0xcc && bytes[i - 1] != 0xff)
      return false;
    names.push_back({i, address(*owner, i), false});
  }
  if (names.empty()) return false;

  // Check unaligned words across the entire file, including headers and
  // overlays. Reject old addresses anywhere. Only mapped non-record words
  // may reference the private path. Filter on low bits to keep one scan.
  std::vector<unsigned char> possible(65536);
  possible[profile & 0xffff] = 1;
  for (const auto& name : names) possible[name.va & 0xffff] = 1;
  std::vector<size_t> locations;
  for (size_t i = 0; i <= size - 4; ++i) {
    if (!possible[u16(i)]) continue;
    const auto word = u32(i);
    if (word != profile) {
      for (const auto& name : names) if (word == name.va) return false;
      continue;
    }
    if (locations.size() >= refs || !section(i, 4) || (i < end && record < i + 4) ||
        (!locations.empty() && i < locations.back() + 4)) return false;
    for (const auto& name : names) if (i < name.pos + 8 && name.pos < i + 4) return false;
    const size_t index = bytes[record + 8 + locations.size()];
    if (index >= names.size()) return false;
    names[index].used = true;
    locations.push_back(i);
  }
  if (locations.size() != refs) return false;
  for (const auto& name : names) if (!name.used) return false;

  auto restore = [&](size_t pos, uint32_t value) {
    for (unsigned i = 0; i < 4; ++i) image[pos + i] = static_cast<char>((value >> (8 * i)) & 255);
  };
  for (size_t i = 0; i < refs; ++i)
    restore(locations[i], names[bytes[record + 8 + i]].va);
  for (const auto& name : names) image[name.pos + 3] = '.';
  for (size_t i = record; i < end; ++i) image[i] = '\0';
  restore(holder->header + 8, static_cast<uint32_t>(record - holder->raw));
  return true;
}

}  // namespace civ2
