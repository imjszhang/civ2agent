#pragma once

#include <string>

namespace civ2 {

// The directory is the only routing input. Missing and invalid are different:
// an explicitly empty value must never select the unsuffixed endpoint.
struct SlotConfig {
  bool valid = false;
  std::wstring root;
  std::string id;

  std::wstring Suffix() const { return std::wstring(id.begin(), id.end()); }
  std::wstring GameDir() const { return root + L"\\game"; }
  std::wstring Profile() const { return root + L"\\home\\" + Suffix() + L".ini"; }
  bool Accepts(const std::string& requested) const { return valid && requested == id; }
};

// Windows path aliases need not preserve case. A missing selector may not
// promote a prepared copy (even one with a missing manifest) to the default.
inline bool ReservedSlotGame(std::wstring directory, const std::wstring& parent, bool hasManifest) {
  for (auto& c : directory) if (c >= L'A' && c <= L'Z') c += L'a' - L'A';
  const bool slotName = parent.size() == 12 &&
      parent.find_first_not_of(L"0123456789abcdefABCDEF") == std::wstring::npos;
  return (directory == L"game" && slotName) || (hasManifest && (directory == L"game" || slotName));
}

inline SlotConfig ParseSlotDirectory(std::wstring root) {
  for (auto& c : root) if (c == L'/') c = L'\\';
  if (root.size() < 15 || root[1] != L':' || root[2] != L'\\' ||
      !((root[0] >= L'A' && root[0] <= L'Z') || (root[0] >= L'a' && root[0] <= L'z'))) return {};
  for (size_t i = 3; i < root.size(); ++i) {
    const auto c = root[i];
    if (c < 32 || c == L':' || c == L'"' || c == L'<' || c == L'>' || c == L'|' ||
        c == L'?' || c == L'*') return {};
    if (c == L'\\' && (root[i-1] == L'\\' || root[i-1] == L'.' || root[i-1] == L' ')) return {};
  }
  const auto id = root.substr(root.find_last_of(L'\\') + 1);
  if (id.size() != 12 || id.find_first_not_of(L"0123456789abcdef") != std::wstring::npos) return {};
  return {true, root, std::string(id.begin(), id.end())};
}

inline constexpr wchar_t kDesktopPrefix[] = L"Civ2Agent-";

inline std::wstring DesktopPrefix(const SlotConfig& slot) {
  if (!slot.valid) return {};
  if (slot.id.empty()) return kDesktopPrefix;
  return kDesktopPrefix + slot.Suffix() + L"-";
}

// Require exactly <launcher PID>-<ticks> after the prefix. A slot consisting
// entirely of digits must not be accepted by a legacy server.
inline bool MatchesDesktop(const SlotConfig& slot, const std::wstring& name) {
  const auto prefix = DesktopPrefix(slot);
  if (prefix.empty() || name.rfind(prefix, 0) != 0) return false;
  const auto dash = name.find(L'-', prefix.size());
  return dash != std::wstring::npos && dash > prefix.size() && dash + 1 < name.size() &&
         name.find_first_not_of(L"0123456789", prefix.size()) == dash &&
         name.find_first_not_of(L"0123456789", dash + 1) == std::wstring::npos;
}

}  // namespace civ2
