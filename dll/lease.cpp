#include "lease.h"

#include <mutex>

namespace {

std::mutex g_mu;

LeaseDecision Ok() { return {}; }

LeaseDecision Illegal(const std::string& reason) {
  return {false, "illegal", reason, ""};
}

LeaseDecision Busy(const std::string& client) {
  const std::string holder = client.empty() ? "别人" : client;
  return {false, "busy", "租约在 " + holder + " 手里", holder};
}

}  // namespace

int LeaseTable::IdleOf(int idle_ms) { return idle_ms > 0 ? idle_ms : kDefaultIdleMs; }

void LeaseTable::Expire(std::int64_t now) {
  if (!held_) return;
  if (now - held_->touched >= held_->idle_ms) held_ = nullptr;
}

LeaseDecision LeaseTable::Hold(const std::string& id, const std::string& client, int idle_ms, std::int64_t now) {
  std::lock_guard<std::mutex> lock(g_mu);
  Expire(now);
  if (id.empty()) return Illegal("lease 需要租约号");
  if (held_ && held_->id != id) return Busy(held_->client);
  if (!held_) {
    storage_ = Held{id, client, IdleOf(idle_ms), now};
    held_ = &storage_;
    return Ok();
  }
  if (!client.empty()) held_->client = client;
  if (idle_ms > 0) held_->idle_ms = idle_ms;
  held_->touched = now;
  return Ok();
}

LeaseDecision LeaseTable::Release(const std::string& id, std::int64_t now) {
  std::lock_guard<std::mutex> lock(g_mu);
  Expire(now);
  if (!held_ || held_->id != id) return Illegal("没有这张租约");
  held_ = nullptr;
  return Ok();
}

LeaseDecision LeaseTable::Check(const std::string& id, bool is_write, std::int64_t now) {
  std::lock_guard<std::mutex> lock(g_mu);
  Expire(now);
  if (!is_write) {
    if (held_ && held_->id == id) held_->touched = now;
    return Ok();
  }
  if (!held_) {
    if (!id.empty()) {
      storage_ = Held{id, "", IdleOf(0), now};
      held_ = &storage_;
    }
    return Ok();
  }
  if (id == held_->id) {
    held_->touched = now;
    return Ok();
  }
  return Busy(held_->client);
}

LeaseView LeaseTable::View(std::int64_t now) {
  std::lock_guard<std::mutex> lock(g_mu);
  Expire(now);
  if (!held_) return {};
  LeaseView view;
  view.held = true;
  view.client = held_->client;
  const std::int64_t idle = now - held_->touched;
  view.idle_s = idle > 0 ? static_cast<int>(idle / 1000) : 0;
  return view;
}

LeaseTable& TheLease() {
  static LeaseTable table;
  return table;
}
