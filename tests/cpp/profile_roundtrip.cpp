// Invoked by test_slot_prepare.py on non-executable synthetic fixtures.
#include "slot.h"
#include "slot_image.h"
#include "slot_profile.h"
#include <fstream>
#include <iterator>
#include <string>

std::string bytes(const char* file) {
  std::ifstream stream(file, std::ios::binary);
  return {std::istreambuf_iterator<char>(stream), std::istreambuf_iterator<char>()};
}

int main(int argc, char** argv) {
  if (argc != 3) return 2;
  const auto slot = civ2::ParseSlotDirectory(L"D:\\Pools\\Test A\\0123456789ab");
  const auto name = slot.Profile();
  auto copy = bytes(argv[1]);
  const auto original = bytes(argv[2]);
  if (!slot.valid || copy.empty() || original.empty()) return 2;
  return civ2::RestoreMutexForHash(copy, slot.id) &&
         civ2::RestoreProfileForHash(copy, std::string(name.begin(), name.end())) &&
         copy == original ? 0 : 1;
}
