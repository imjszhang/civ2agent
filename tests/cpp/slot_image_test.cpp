#include "slot_image.h"
#include <iostream>
#ifdef _WIN32
#include <fstream>
#include <iterator>
#endif

int main(int argc, char** argv) {
#ifdef _WIN32
  std::string data = "old";
  if (!civ2::SlotImageSource(nullptr, "0123456789ab", &data).empty() || !data.empty()) return 5;
  // Optional integration check on a prepared local slot. Neither file
  // enters the repository. Never launch or modify the game for this test.
  if (argc == 4) {
    std::ifstream stock(argv[3], std::ios::binary);
    std::string expected{std::istreambuf_iterator<char>(stock), std::istreambuf_iterator<char>()};
    const std::string name = argv[1], slot = argv[2];
    const std::wstring file(name.begin(), name.end());
    const auto hash = civ2::SlotImageSource(file.c_str(), slot, &data);
    if (!civ2::StockImageHash(hash) || data.empty() || data != expected) return 6;
    auto wrong = slot;
    wrong[0] = wrong[0] == '0' ? '1' : '0';
    if (!civ2::SlotImageSource(file.c_str(), wrong, &data).empty() || !data.empty()) return 7;
  } else if (argc != 1) return 8;
#else
  (void)argc;
  (void)argv;
#endif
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
