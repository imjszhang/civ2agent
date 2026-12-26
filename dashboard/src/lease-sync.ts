import type { Gate } from "./gate.js";
import { pipeRequest, type PipeTarget } from "./pipe.js";

export type LeaseHolder = { lease: string; client: string };

/** Releases go out before a new hold, and a busy pipe is tried again later. */
export function createLeaseSync(pipePath: PipeTarget, idleMs: number, gate: () => Gate, stopped: () => boolean) {
  let syncedLease: string | null = null;
  let exitedLease: string | null = null;
  const unreleased = new Set<string>();
  let syncing: Promise<void> | null = null;
  let resync = false;

  function leaseRequest(payload: Record<string, unknown>) {
    return pipeRequest(payload, { path: pipePath, connectMs: 500, timeoutMs: 2000 });
  }

  async function syncOnce() {
    for (const lease of [...unreleased]) {
      const result = await leaseRequest({ op: "lease", action: "release", lease });
      if (!result.ok || (result.response.ok !== true && !["illegal", "desktop_paused"].includes(String(result.response.error)))) return;
      // "illegal" on release means this lease has already gone. Hold must still succeed.
      unreleased.delete(lease);
    }
    const lease = gate().leaseId();
    const client = gate().holderName();
    if (stopped() || gate().desktopPaused || !lease || !client || lease === exitedLease || syncedLease === lease) return;
    const result = await leaseRequest({ op: "lease", action: "hold", lease, client, idle_ms: idleMs });
    if (result.ok && result.response.ok === true && gate().leaseId() === lease) syncedLease = lease;
  }

  function syncLease(): Promise<void> {
    if (syncing) {
      resync = true;
      return syncing;
    }
    syncing = (async () => {
      do {
        resync = false;
        await syncOnce();
      } while (resync);
    })().finally(() => { syncing = null; });
    return syncing;
  }

  return {
    pushLease(holder: LeaseHolder | null, released: string | null) {
      if (released && released !== holder?.lease && released !== exitedLease) {
        unreleased.add(released);
        if (syncedLease === released) syncedLease = null;
      }
      void syncLease();
    },
    syncLease,
    // A previous acknowledgment does not prove a restarted DLL still has our lease.
    // Renew under the gate's write lock, waiting for any older release first.
    async confirm(expected: string): Promise<boolean> {
      if (stopped() || gate().leaseId() !== expected) return false;
      syncedLease = null;
      await syncLease();
      return !stopped() && !unreleased.size && syncedLease === expected && gate().leaseId() === expected;
    },
    clearSynced() { syncedLease = null; },
    /** Only after a verified exit, restore and unlock. Never send an old
     * process's release to the next game that occupies this slot. */
    confirmedExit() {
      exitedLease = gate().leaseId();
      unreleased.clear();
      syncedLease = null;
    },
    /** Drop the lease this page still holds, then let the next sync release it. */
    queueRelease(lease: string) {
      if (lease !== exitedLease) unreleased.add(lease);
      syncedLease = null;
    },
    hasPending() { return unreleased.size > 0; },
    needsSync() {
      const lease = gate().leaseId();
      return unreleased.size > 0 || Boolean(!gate().desktopPaused && lease && lease !== exitedLease && syncedLease !== lease);
    },
  };
}
