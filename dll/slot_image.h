#pragma once

#include <string>

namespace civ2 {

// The manifest is a routing aid. It must never extend this list of known games.
inline bool StockImageHash(const std::string& hash) {
  return hash == "1516bd707462413bcacab0b00007474311532676379a16c29effc70e62838ad2" ||
         hash == "b4d05d8755ab4e8813bbc00157b2b8a4604abe8b44955c3c4f325acffdcd3763";
}

// Normalize only a private buffer, never the game on disk or in memory.
inline bool RestoreMutexForHash(std::string& bytes, const std::string& slot) {
  if (slot.size() != 12 || slot.find_first_not_of("0123456789abcdef") != std::string::npos) return false;
  const std::string original = std::string("Civilization II Once Only") + '\0';
  const std::string name = "Civ2AgentP1-" + slot + "_" + '\0';
  const auto pos = bytes.find(name);
  if (name.size() != original.size() || pos == std::string::npos ||
      bytes.find(name, pos + 1) != std::string::npos || bytes.find(original) != std::string::npos) return false;
  bytes.replace(pos, name.size(), original);
  return true;
}

bool SlotImageAllowed(const wchar_t* exe, const std::string& slot);

// Returns the verified source digest, not the per-slot identity. If requested,
// return exactly the approved bytes we hashed, without reopening the file.
std::string SlotImageSource(const wchar_t* exe, const std::string& slot, std::string* source = nullptr);

}  // namespace civ2
