#include "slot_image.h"
#include <iostream>

int main() {
  const std::string id = "0123456789ab";
  const auto bytes = [](std::string name) { return std::string(32760, '\0') + name + '\0' + "tail"; };
  const std::string original = bytes("Civilization II Once Only");
  const std::string prepared = bytes("Civ2AgentP1-0123456789ab_");
  std::string valid = prepared;
  if (!civ2::RestoreMutexForHash(valid, id) || valid != original) return 1;
  for (auto candidate : {original, prepared + original, prepared + prepared,
                         bytes("Civ2AgentP1-0123456789ac_"), bytes("Civ2AgentP1-0123456789ab_X")}) {
    if (civ2::RestoreMutexForHash(candidate, id)) return 2;
  }
  for (const auto& bad : {"", "0123456789aB", "0123456789a", "0123456789ag"}) {
    std::string candidate = prepared;
    if (civ2::RestoreMutexForHash(candidate, bad)) return 3;
  }
  if (civ2::StockImageHash("") || civ2::StockImageHash(std::string(64, '0'))) return 4;
  std::cout << "slot image checks passed\n";
}
