#pragma once

#include "game.h"

#include <memory>
#include <string>

// One command in progress. Begin posts the game's own action and returns an
// empty string while it is still running. Poll runs on the game thread.

namespace civ2 {
namespace detail {

struct Flow {
  virtual ~Flow() = default;
  virtual std::string Poll(int depth) = 0;
  virtual void Cancel() {}
  virtual bool HandlesDialogs() const { return false; }
};

// Shared, so a poll that runs a nested game loop keeps its flow alive even
// when the inner loop finishes it.
extern std::shared_ptr<Flow> g_flow;

// The pending record was just filled in. Install the one flow that owns it.
void AttachPending();

// Drops the flow if the begin call finished instead of leaving a pending command.
struct BeginGuard {
  ~BeginGuard();
};

}  // namespace detail
}  // namespace civ2
