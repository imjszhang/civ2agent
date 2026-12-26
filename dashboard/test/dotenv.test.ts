import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadDotenv } from "../../dotenv.mjs";

const cases = JSON.parse(readFileSync(path.join(
  path.dirname(fileURLToPath(import.meta.url)), "..", "..", "tests", "fixtures", "dotenv_cases.json",
), "utf8"));

test("dotenv cannot select an instance, including case-insensitive Windows keys", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "civ2-dotenv-"));
  const file = path.join(dir, ".env");
  const original = process.env;
  process.env = {};
  try {
    writeFileSync(file, "CIV2AGENT_SLOT_DIR=one\nciv2agent_slot_dir=two");
    assert.deepEqual(loadDotenv(file), []);
  } finally {
    process.env = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a .env file fills only unset keys and keeps quotes", () => {
  const saved = Object.fromEntries(cases.keys.map((key: string) => [key, process.env[key]]));
  for (const key of cases.keys) delete process.env[key];
  Object.assign(process.env, cases.preset);
  const dir = mkdtempSync(path.join(tmpdir(), "civ2-dotenv-"));
  const file = path.join(dir, ".env");
  try {
    writeFileSync(file, cases.lines.join("\n"));
    assert.deepEqual(loadDotenv(file), cases.applied);
    for (const [key, value] of Object.entries(cases.values)) assert.equal(process.env[key], value);
    for (const key of cases.absent) assert.equal(process.env[key], undefined);
    assert.deepEqual(loadDotenv(file), []);
    assert.deepEqual(loadDotenv(path.join(dir, "missing")), []);
  } finally {
    for (const key of cases.keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
