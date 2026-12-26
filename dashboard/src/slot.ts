import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { lstatSync } from "node:fs";

export const SLOT_PROFILE = "slot-ini-v1";

// Cheap admission check only. The launcher rechecks the actual file and
// independently proves the path in the copy before starting UIA.
export function privateProfileReady(gamesDir: string, slotId: string) {
  try {
    const home = path.dirname(gamesDir);
    if (!lstatSync(home).isDirectory()) return false;
    const file = lstatSync(path.join(home, slotId + ".ini"));
    return file.isFile() && file.nlink === 1;
  } catch { return false; }
}

/** The process environment selects the one slot served by this gateway.
 * civ2ctl tools verifies the local disk, private files and executable digest
 * before the gateway touches this directory or connects to the game.
 */
export function selectedSlot(env: NodeJS.ProcessEnv = process.env) {
  const root = env.CIV2AGENT_SLOT_DIR;
  if (root === undefined) return;
  const id = path.basename(root);
  if (!path.isAbsolute(root) || !/^[0-9a-f]{12}$/.test(id)) {
    throw Error("CIV2AGENT_SLOT_DIR 需要绝对路径和 12 位小写十六进制实例号");
  }
  const home = path.join(root, "home");
  const gamesDir = path.join(home, "games");
  for (const [key, expected] of Object.entries({
    CIV2AGENT_GAME: path.join(root, "game"), CIV2AGENT_HOME: home, CIV2AGENT_GAMES_DIR: gamesDir,
  })) {
    const value = env[key];
    if (value !== undefined && (!path.isAbsolute(value) || path.relative(expected, value))) {
      throw Error(`${key} 与实例目录不一致`);
    }
  }
  return { id, gamesDir };
}

/** Ownership outlives the supervisor while this gateway drains. A port is
 * not a lock: a second gateway could have been configured on another port.
 * Never auto-steal a stale marker on crash or PID reuse. */
export async function ownSlot(gamesDir: string) {
  const file = path.join(gamesDir, ".gateway-owner");
  const proof = JSON.stringify({ pid: process.pid, owner: randomUUID() });
  await writeFile(file, proof, { flag: "wx", mode: 0o600, flush: true });
  let released = false;
  return async () => {
    if (released) return;
    if (await readFile(file, "utf8") !== proof) throw Error("实例网关归属已改变，保留现场");
    await unlink(file);
    released = true;
  };
}
