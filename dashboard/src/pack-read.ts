import { lstat, open, readFile } from "node:fs/promises";
import path from "node:path";
import { rotatingSave, type Generation } from "./pack-delta.js";

// Byte counters measure archive files (not the sidecar, ZIP or HTTP headers).
// Timing and cache hints never contribute to the archive digest.
export function packMetrics() {
  return {
    server_total_ms:0, server_scan_ms:0, server_verify_ms:0, server_delta_ms:0,
    server_zip_ms:0, server_sha_ms:0, server_read_bytes:0, server_first_read_bytes:0,
    server_hashed_bytes:0, server_reused_files:0, server_cached:0, server_indexed:0,
    server_append_bytes:0,
  };
}
export type PackMetrics = ReturnType<typeof packMetrics>;

const HEAD = "executions/head.json";

/** Optional, untrusted hint published atomically by the managed writer.
 * Never use a path from the sidecar. The filesystem supplies the names and
 * the independent verification pass checks every length AND every byte. */
async function sizesAt(dir: string, names: string[], rawHead: Buffer, limit: number) {
  const id = path.basename(dir);
  const file = path.join(path.dirname(dir), ".turn-" + id + ".index");
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 512 * 1024) return;
    const index = JSON.parse((await readFile(file)).toString());
    const head = JSON.parse(rawHead.toString());
    if (index.v !== 1 || index.id !== id || index.head.seq !== head.seq ||
        index.head.hash !== head.hash || !index.sizes || typeof index.sizes !== "object") return;
    const sizes = new Map<string,number>();
    let total = 0;
    for (const name of names) {
      if (!name.startsWith("executions/") || !name.endsWith(".jsonl")) continue;
      const n = index.sizes[name];
      if (!Number.isSafeInteger(n) || n < 0 || (total += n) > limit) return;
      sizes.set(name,n);
    }
    if (Object.keys(index.sizes).length === sizes.size) return sizes;
  } catch {
    // An old writer, an interrupted publication or a stale hint cannot
    // authorize bytes. Discover append lengths directly from the originals.
  }
}

/** Stage from the verified generation. Mutable and new originals are read in
 * full. For append-only data, read just the advertised suffix. This is solely
 * the first pass: pack.ts still reopens and checks the entire directory. */
export async function incrementalRead(dir: string, names: string[], prior: Generation,
    metrics: PackMetrics, limit: number) {
  if (!names.includes(HEAD)) throw Error("历史文件缺失");
  const head = await readFile(path.join(dir, HEAD));
  metrics.server_read_bytes += head.length;
  const sizes = await sizesAt(dir,names,head,limit);
  metrics.server_indexed = Number(!!sizes);
  return async (name: string) => {
    if (name === HEAD) return head;
    const file = path.join(dir, name);
    const priorFile = prior.files.get(name);
    if (!priorFile || name === "session.json" || rotatingSave(name, prior.session)) {
      const data = await readFile(file);
      metrics.server_read_bytes += data.length;
      return data;
    }
    const previous = priorFile.data;
    if (!name.endsWith(".jsonl")) return previous;
    const length = sizes?.get(name) ?? (await lstat(file)).size;
    if (length === previous.length) return previous;
    if (length < previous.length) throw Error("历史记录被更改");
    if (length > limit) throw Error("这一局太大，打不成包");
    const stream = await open(file,"r");
    try {
      const suffix = Buffer.allocUnsafe(length-previous.length);
      for (let offset = 0; offset < suffix.length;) {
        const {bytesRead} = await stream.read(suffix, offset, suffix.length-offset, previous.length+offset);
        if (!bytesRead) throw Error("历史记录被更改");
        offset += bytesRead;
        metrics.server_read_bytes += bytesRead;
      }
      return Buffer.concat([previous,suffix]);
    } finally { await stream.close(); }
  };
}
