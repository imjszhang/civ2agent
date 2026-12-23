#include "lease.h"

#include <mutex>

namespace {

std::mutex g_mu;

LeaseDecision Ok() { return {}; }

LeaseDecision Illegal(const std::string& reason) {
  return {false, "illegal", reason, ""};
}

LeaseDecision Busy(const std::string& client) {
  if (client.empty()) return {false, "busy", "租约被一次带着未登记租约号的写操作占着", "别人"};
  return {false, "busy", "租约在 " + client + " 手里", client};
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
  if (retired_.count(id) || (registered_only_ && client.empty() && !held_))
    return Illegal("人工接管后需要网关重新领取操作权");
  // A lease adopted from a bare write has no owner to answer for it; a named
  // hold (the gateway) takes over instead of being locked out by a stale id.
  if (held_ && held_->id != id && !(held_->client.empty() && !client.empty())) return Busy(held_->client);
  seen_.insert(id);
  if (!held_ || held_->id != id) {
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
    if (registered_only_) return Illegal("人工接管后需要网关重新领取操作权");
    if (!id.empty()) {
      seen_.insert(id);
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

bool LeaseTable::Current(const std::string& id, std::int64_t now) {
  std::lock_guard<std::mutex> lock(g_mu);
  Expire(now);
  return held_ ? held_->id == id : id.empty() && !registered_only_;
}

void LeaseTable::Retire() {
  std::lock_guard<std::mutex> lock(g_mu);
  registered_only_ = true;
  held_ = nullptr;
  retired_.insert(seen_.begin(), seen_.end());
  seen_.clear();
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
