import { createHash, type Hash } from "node:crypto";
import type { PackMetrics } from "./pack-read.js";
import type { Entry } from "./pack.js";

type Head = { seq: number; hash: string };
type Manifest = Record<string, [number, string]>;
export type Base = { id: string; base: string; files: Manifest; head: Head };

const HEAD = "executions/head.json";
const FILE = /^(?:session\.json|spec\.json|(?:turns|log)\.jsonl|executions\/(?:head\.json|T[0-9]{4}\.jsonl)|snapshots\/T[0-9]{4}\.json(?:\.gz)?|pauses\/[a-f0-9]{32}\.json\.gz|saves\/[^/\\:\x00-\x1f]+\.[Ss][Aa][Vv])$/u;
const hex = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s);
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

function head(x: unknown): x is Head {
  return object(x) && Object.keys(x).length === 2 && typeof x.seq === "number" &&
    Number.isSafeInteger(x.seq) && x.seq >= 0 && (x.seq ? hex(x.hash) : x.hash === "");
}

// store.create uses indent=2 for the initial head. Later replacements
// use compact JSON. Older exports may omit the final line feed.
function headBytes({ seq, hash }: Head) {
  return [JSON.stringify({ seq, hash }), JSON.stringify({ seq, hash }, null, 2)]
    .flatMap(s => [s, s + "\n"]);
}

/** exportFiles already checked the full v2 session, slot and file allowlist. */
export function canDelta(id: string, session: Record<string, unknown>, files: Entry[]) {
  const turn = session.turn;
  if (session.id !== id || session.record_mode !== "managed" || "imported" in session ||
      typeof turn !== "number" || !Number.isInteger(turn) || turn < 1 || turn > 9999 ||
      !files.every(f => FILE.test(f.name) && f.name !== "saves/import.SAV")) return false;
  // A truncated diagnostic log can still travel in a complete export,
  // but cannot serve as a line-aligned base for a later append.
  if (files.some(f => f.name.endsWith(".jsonl") && f.data.length && f.data.at(-1) !== 10)) return false;
  const index = new Map(files.map(f => [f.name, f.data]));
  // Offer the capability only for complete checkpoints. The CLI verifies
  // save receipts and the contents of each snapshot independently.
  if (!index.get("turns.jsonl")?.length || !index.has(HEAD)) return false;
  for (let t = 1; t <= turn; ++t) {
    const tag = "T" + String(t).padStart(4,"0");
    if (!index.get("saves/" + tag + ".SAV")?.length ||
        index.has("snapshots/" + tag + ".json") === index.has("snapshots/" + tag + ".json.gz")) return false;
  }
  try {
    const text = index.get(HEAD)!.toString();
    const current = JSON.parse(text);
    return head(current) && headBytes(current).includes(text);
  } catch { return false; }
}

export function readBase(id: string, request: unknown, limit: number): Base {
  if (!object(request) || Object.keys(request).length !== 5 || request.id !== id || request.v !== 1 ||
      !hex(request.base) || !object(request.files) || !head(request.head)) throw Error("增量请求不符");
  const names = Object.keys(request.files);
  if (names.length > 8001) throw Error("增量清单太大");
  const files: Manifest = Object.create(null);
  let bytes = 0;
  // UTF-8 byte order matches Python's Unicode code point order, including
  // non-BMP save names. Never open a path supplied by the requester.
  const ordered = names.map(n => Buffer.from(n)).sort(Buffer.compare);
  for (const encoded of ordered) {
    const name = encoded.toString();
    const entry = request.files[name];
    if (!FILE.test(name) || !Array.isArray(entry) || entry.length !== 2 || !Number.isSafeInteger(entry[0]) ||
        entry[0] < 0 || !hex(entry[1])) throw Error("增量文件清单不符");
    bytes += entry[0];
    if (bytes > limit) throw Error("增量清单太大");
    files[name] = [entry[0], entry[1]];
  }
  if (!files["session.json"] || !files["turns.jsonl"] || !files[HEAD] || sha(JSON.stringify(files)) !== request.base)
    throw Error("增量基线摘要不符");
  // Bind the request to the exact head bytes in the manifest.
  const [size, digest] = files[HEAD];
  if (!headBytes(request.head).some(v => Buffer.byteLength(v) === size && sha(v) === digest))
    throw Error("执行位置与增量基线不符");
  return { id, base: request.base, files, head: request.head };
}

/** Late evidence can append to an earlier turn. Merge only the new rows
 * in global sequence order. The CLI still validates every row and digest. */
function extension(base: Base, changed: Entry[], current: Head) {
  let { seq, hash } = base.head;
  const suffix: { seq: number; prev: string; hash: string }[] = [];
  for (const { name, data } of changed) {
    if (!name.startsWith("executions/") || !name.endsWith(".jsonl")) continue;
    const turn = Number(name.slice("executions/T".length, -".jsonl".length));
    let last = seq;
    for (const line of data.toString().slice(0, -1).split("\n")) {
      const row = JSON.parse(line);
      if (row?.v !== 2 || row.id !== base.id || row.turn !== turn || !Number.isSafeInteger(row.seq) ||
          row.seq <= last || !hex(row.hash)) throw Error("新增执行记录不符");
      last = row.seq;
      suffix.push({ seq: row.seq, prev: row.prev, hash: row.hash });
    }
  }
  for (const row of suffix.sort((a, b) => a.seq - b.seq)) {
    if (row.seq !== seq + 1 || row.prev !== hash) throw Error("执行记录未衔接增量基线");
    seq = row.seq;
    hash = row.hash;
  }
  if (seq !== current.seq || hash !== current.hash) throw Error("执行记录与当前位置不符");
}

/** Civ2 rotates these two files in the loaded save directory. Neither
 * represents a checkpoint. The receiver also checks the prior session. */
export function rotatingSave(name: string, session: Record<string, unknown>) {
  const prefix = session.prefix;
  if (typeof prefix !== "string" || !prefix || /[/\\:\x00-\x1f\x7f-\x9f]/u.test(prefix) ||
      prefix.startsWith("root-")) return false;
  if (name !== "saves/" + prefix + "_自动.SAV" && name !== "saves/" + prefix + "_自动2.SAV") return false;
  const file = name.slice("saves/".length);
  const receipts = session.save_receipts ?? {};
  return object(receipts) && !(file in receipts) && session.latest_save !== file;
}

type Verified = { data: Buffer; digest: string; stream?: Hash };
export type Generation = { dir: string; files: Map<string, Verified>; session: Record<string, unknown> };

/** Only reuse a generation that produced the exact requested archive. A client
 * manifest never seeds the cache, even if self-consistent. */
export function matches(prior: Generation, dir: string, base: Base) {
  return prior.dir === dir && prior.files.size === Object.keys(base.files).length &&
    Object.entries(base.files).every(([name, [length, digest]]) => {
      const file = prior.files.get(name);
      return file?.data.length === length && file.digest === digest;
    });
}

/** Called only after comparing every reconstructed byte with the live files.
 * Hash instances stay private to a generation. A concurrent or failed export
 * may fork a journal, but cannot advance another request's prefix. */
export function indexEntries(dir: string, entries: Entry[], session: Record<string, unknown>,
    metrics: PackMetrics, old?: Base, cached?: Generation) {
  if (cached && ["id","record_mode","instance_id","game_pid","created","title","prefix"]
      .some(k => session[k] !== cached.session[k])) throw Error("历史身份被更改");
  const next: Generation = {dir, session, files:new Map()};
  const files: Manifest = Object.create(null);
  const append: string[] = [];
  const changed: Entry[] = [];
  for (const { name, data } of entries) {
    const prior = old?.files[name];
    const known = cached?.files.get(name);
    if (known && (known.data === data || known.data.equals(data))) {
      metrics.server_reused_files++;
      next.files.set(name, known);
      files[name] = [data.length, known.digest];
      continue;
    }
    const journal = name.endsWith(".jsonl");
    if (journal && data.length && data.at(-1) !== 10) throw Error("记录未写完");
    if (journal && prior && data.length > prior[0]) {
      const n = prior[0];
      const prefix = data.subarray(0, n);
      // The first pass supplied the exact cached prefix followed by a suffix.
      // On a cold miss we instead verify the prefix against the supplied base.
      const stream = known?.stream?.copy() ?? createHash("sha256").update(prefix);
      if ((n && data[n-1] !== 10) || (known ? !known.data.equals(prefix) :
          stream.copy().digest("hex") !== prior[1])) throw Error("历史记录前缀不符");
      const tail = data.subarray(n);
      const digest = stream.update(tail).copy().digest("hex");
      metrics.server_hashed_bytes += known ? tail.length : data.length;
      metrics.server_append_bytes += tail.length;
      next.files.set(name,{data,digest,stream});
      files[name] = [data.length,digest];
      append.push(name);
      changed.push({ name, data: tail });
      continue;
    }
    const stream = journal ? createHash("sha256").update(data) : undefined;
    const digest = stream ? stream.copy().digest("hex") : sha(data);
    metrics.server_hashed_bytes += data.length;
    next.files.set(name,{data,digest,stream});
    files[name] = [data.length, digest];
    if (prior && data.length === prior[0] && digest === prior[1]) continue;
    if (prior && name !== HEAD && name !== "session.json" &&
        !(prior[0] > 0 && data.length > 0 && rotatingSave(name, session))) throw Error("历史文件被更改");
    changed.push({ name, data });
  }
  if (!old) return {payload:entries, next};
  if (Object.keys(old.files).some(name => !files[name])) throw Error("历史文件缺失");
  extension(old, changed, JSON.parse(next.files.get(HEAD)!.data.toString()));
  const meta = { v: 1, id: old.id, base: old.base, files, append };
  return {payload:[{ name: "__delta__.json", data: Buffer.from(JSON.stringify(meta)) }, ...changed], next};
}
