import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CliResult } from "./cli.js";

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Exclude transport credentials, but include the source, game, turn and every semantic argument. */
export function fingerprint(source: string, command: string, args: CliResult): string {
  const { lease, request_id, ...payload } = args;
  return hash(JSON.stringify([source, command, payload], (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
}

/** The game host has one gateway. Keep one immutable reservation per ID, even after restart.
 * Replace the running record atomically. A crash leaves either an unresolved write or its outcome.
 */
export class Journal<T extends { request_id: string | null }> {
  private readonly dir: string;
  private readonly index: string;
  private indexBytes = 0;
  private sequence = 0;

  constructor(root: string) {
    this.dir = path.join(root, ".operations");
    // Outside the receipt directory so losing that directory is detectable.
    this.index = path.join(root, ".operations.index");
  }

  /** Corroborate an in-memory terminal receipt without running load(), which
   * may initialize a new journal or change reservation counters. */
  matches(expected: T): boolean {
    if (!expected.request_id || !lstatSync(this.dir).isDirectory() || !lstatSync(this.index).isFile()) return false;
    const key = hash(expected.request_id), file = path.join(this.dir, key + ".json");
    const index = readFileSync(this.index, "utf8");
    if (index.length !== this.indexBytes || !index.endsWith("\n") || !lstatSync(file).isFile()) return false;
    const keys = index.slice(0, -1).split("\n");
    if (keys.some(k => !/^[a-f0-9]{64}$/.test(k)) || !keys.includes(key) || new Set(keys).size !== keys.length)
      return false;
    const { seq, receipt, checksum } = JSON.parse(readFileSync(file, "utf8"));
    return Number.isSafeInteger(seq) && seq > 0 && checksum === hash(JSON.stringify([seq, receipt])) &&
      JSON.stringify(expected) === JSON.stringify(receipt);
  }

  load(): T[] {
    mkdirSync(this.dir, { recursive: true });
    const files = readdirSync(this.dir).filter(file => !file.endsWith(".tmp"));
    if (!files.length && !existsSync(this.index)) {
      const fd = openSync(this.index, "wx", 0o600);
      try { fsyncSync(fd); } finally { closeSync(fd); }
      syncDirectory(path.dirname(this.index));
    }
    const index = readFileSync(this.index, "utf8");
    const expected = new Set<string>();
    for (const line of index.split("\n").slice(0, -1)) {
      if (!/^[a-f0-9]{64}$/.test(line)) throw Error("写入索引损坏");
      expected.add(line + ".json");
    }
    // Exactly one SHA-256 and LF per reservation. Reject partial lines,
    // duplicate entries, and missing or unindexed receipts in either direction.
    if (index.length !== expected.size * 65 || files.length !== expected.size ||
        files.some(file => !expected.has(file))) throw Error("写入索引与回执不一致");
    this.indexBytes = index.length;
    const rows = [];
    // Updating the earlier unknown with a resolution is not a new write.
    // The append-only reservation index retains the actual dispatch order.
    for (const file of expected) {
      const { seq, receipt, checksum } = JSON.parse(readFileSync(path.join(this.dir, file), "utf8"));
      if (!Number.isSafeInteger(seq) || !receipt?.request_id || file !== hash(receipt.request_id) + ".json"
          || checksum !== hash(JSON.stringify([seq, receipt]))) throw Error("无法核实写入历史");
      this.sequence = Math.max(seq, this.sequence);
      rows.push({ seq, receipt });
    }
    return rows.map(row => row.receipt);
  }

  save(receipt: T, reserve = false): void {
    const key = hash(receipt.request_id!);
    const file = path.join(this.dir, key + ".json");
    const staging = reserve ? file : file + "." + randomUUID() + ".tmp";
    const seq = ++this.sequence;
    const checksum = hash(JSON.stringify([seq, receipt]));
    const fd = openSync(staging, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ seq, receipt, checksum }));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (!reserve) renameSync(staging, file);
    syncDirectory(this.dir);
    if (reserve) {
      // Gate does not dispatch until both files are durable. A crash between
      // the two writes leaves a mismatch, which must pause writes on restart.
      const fd = openSync(this.index, "a", 0o600);
      try {
        if (fstatSync(fd).size !== this.indexBytes) throw Error("写入索引已变化");
        writeFileSync(fd, key + "\n");
        fsyncSync(fd);
        this.indexBytes += 65;
      } finally { closeSync(fd); }
    }
  }
}
