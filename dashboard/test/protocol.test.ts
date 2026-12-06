import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const schema = JSON.parse(readFileSync(path.join(root, "protocol", "schema.json"), "utf8"));
const types = readFileSync(path.join(root, "dashboard", "src", "types.ts"), "utf8");
const game = readFileSync(path.join(root, "dashboard", "src", "game.ts"), "utf8");

const SECTIONS: Record<string, string> = {
  CivBrief: "civ",
  UnitBrief: "units",
  CityBrief: "cities",
  ForeignUnitBrief: "foreign_units",
  ForeignCityBrief: "foreign_cities",
  TileBrief: "tiles",
  DiplomacyBrief: "diplomacy",
  DialogBrief: "dialog",
};

function block(source: string, name: string): string {
  const start = source.indexOf(`export type ${name} = {`);
  if (start < 0) throw new Error(`没有类型 ${name}`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`类型 ${name} 没有结束`);
}

function fields(text: string): string[] {
  return [...text.matchAll(/\b([a-z][a-z0-9_]*)\??:/g)].map(match => match[1]);
}

test("page types use snapshot fields from the schema", () => {
  const snap = schema.responses.snapshot;
  for (const [type, section] of Object.entries(SECTIONS)) {
    const allowed = new Set(snap[section] as string[]);
    for (const name of fields(block(types, type))) {
      assert.ok(allowed.has(name), `${type}.${name} 不在 schema snapshot.${section}`);
    }
  }
});

test("a game read only asks for top-level snapshot fields", () => {
  const top = new Set(schema.responses.snapshot.top as string[]);
  for (const match of game.matchAll(/body\.([a-z][a-z0-9_]*)/g)) {
    assert.ok(top.has(match[1]), `body.${match[1]} 不在 schema snapshot.top`);
  }
});
