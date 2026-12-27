#include "slot_image.h"
#include "slot.h"
#include "slot_profile.h"

#include <windows.h>
#include <wincrypt.h>

namespace civ2 {
namespace {

// Takes ownership of the file handle.
std::string HashFile(HANDLE file, const std::string& slot, const std::string& profile = {},
                     std::string* source = nullptr) {
  if (file == INVALID_HANDLE_VALUE) return {};
  HCRYPTPROV prov = 0;
  HCRYPTHASH hash = 0;
  std::string out;
  if (!CryptAcquireContextA(&prov, nullptr, nullptr, PROV_RSA_AES, CRYPT_VERIFYCONTEXT)) {
    CloseHandle(file);
    return {};
  }
  if (!CryptCreateHash(prov, CALG_SHA_256, 0, 0, &hash)) {
    CryptReleaseContext(prov, 0);
    CloseHandle(file);
    return {};
  }
  bool ok = false;
  if (slot.empty()) {
    BYTE buf[1 << 15];
    DWORD got = 0;
    while (ReadFile(file, buf, sizeof(buf), &got, nullptr)) {
      if (!got) {
        ok = true;
        break;
      }
      if (!CryptHashData(hash, buf, got, 0)) break;
    }
  } else {
    // MGE 5.4.0f (Patch 3). Bound the read before inspecting the file.
    constexpr DWORD size = 2489344;
    std::string image(size, '\0');
    LARGE_INTEGER length{};
    DWORD got = 0;
    ok = GetFileSizeEx(file, &length) && length.QuadPart == size &&
         ReadFile(file, image.data(), size, &got, nullptr) && got == size &&
         RestoreMutexForHash(image, slot) &&
         RestoreProfileForHash(image, profile) &&
         CryptHashData(hash, reinterpret_cast<const BYTE*>(image.data()), size, 0);
    if (ok && source) source->swap(image);
  }
  if (ok) {
    BYTE dig[32];
    DWORD n = 32;
    if (CryptGetHashParam(hash, HP_HASHVAL, dig, &n, 0)) {
      static const char* hexd = "0123456789abcdef";
      out.resize(64);
      for (DWORD i = 0; i < n; ++i) {
        out[i * 2] = hexd[dig[i] >> 4];
        out[i * 2 + 1] = hexd[dig[i] & 0xF];
      }
    }
  }
  CryptDestroyHash(hash);
  CryptReleaseContext(prov, 0);
  CloseHandle(file);
  return out;
}

}  // namespace

bool SlotImageAllowed(const wchar_t* exe, const std::string& slot) {
  return !SlotImageSource(exe, slot).empty();
}

std::string SlotImageSource(const wchar_t* exe, const std::string& slot, std::string* source) {
  if (source) source->clear();
  if (!exe || slot.empty()) return {};
  // Derive from this image, even when checking a sibling process. Neither
  // slot.json nor the process environment can supply a different INI path.
  std::wstring root(exe);
  if (root.rfind(L"\\\\?\\", 0) == 0) root.erase(0, 4);
  const std::wstring tail = L"\\game\\civ2.exe";
  if (root.size() <= tail.size() || _wcsicmp(root.c_str()+root.size()-tail.size(), tail.c_str())) return {};
  root.resize(root.size()-tail.size());
  const auto selected = ParseSlotDirectory(root);
  if (!selected.valid || selected.id != slot) return {};
  const auto path = selected.Profile();
  if (path.size() >= MAX_PATH) return {};
  for (wchar_t c : path) if (c > 127) return {};
  const std::string profile(path.begin(), path.end());
  HANDLE file = CreateFileW(exe, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  std::string restored;
  const auto hash = HashFile(file, slot, profile, source ? &restored : nullptr);
  if (!StockImageHash(hash)) return {};
  if (source) source->swap(restored);
  return hash;
}

namespace detail {
std::string Sha256File(const char* path) {
  HANDLE file = CreateFileA(path, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  return HashFile(file, {});
}
}  // namespace detail
}  // namespace civ2
