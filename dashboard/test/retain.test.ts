import assert from "node:assert/strict";
import test from "node:test";
import { KEEP_COMMANDS, retainCommands } from "../src/retain.js";
import type { CommandView } from "../src/types.js";

test("a list keeps the newest items and drops the oldest", () => {
  const commands: CommandView[] = Array.from({ length: KEEP_COMMANDS + 5 }, (_, index) => ({
    time: `2026-10-30T12:00:${String(index).padStart(2, "0")}`,
    command: `cmd-${index}`,
    ok: true,
    error: "",
    reason: "",
  }));
  retainCommands(commands);
  assert.equal(commands.length, KEEP_COMMANDS);
  assert.equal(commands[0]?.command, "cmd-5");
  assert.equal(commands.at(-1)?.command, `cmd-${KEEP_COMMANDS + 4}`);
});
