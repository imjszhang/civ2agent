import type { IncomingMessage } from "node:http";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

function hostName(host: string): string {
  const bracket = /^\[([^\]]+)\](?::\d+)?$/u.exec(host);
  if (bracket) return (bracket[1] ?? "").toLowerCase();
  return host.replace(/:\d+$/u, "").toLowerCase();
}

/**
 * Why a request is refused before any route, or null. Without a token the
 * server listens on loopback only, so another Host name is a page that
 * rebinds its own name to this machine. A change must come from this page:
 * a browser names any other page in Origin. Clients outside a browser send
 * no Origin.
 */
export function refusedOrigin(req: IncomingMessage, token: string): string | null {
  const host = typeof req.headers.host === "string" ? req.headers.host : "";
  if (!token && host && !LOOPBACK.has(hostName(host))) return "没有令牌时只接受用本机地址打开";
  const origin = req.headers.origin;
  if (READS.has(req.method ?? "GET") || origin === undefined) return null;
  if (origin !== `http://${host}`) return "只接受来自本页的修改";
  return null;
}

/** A body of this type cannot be sent by another page without the browser asking first. */
export function contentTypeIs(req: IncomingMessage, ...types: string[]): boolean {
  const given = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return types.includes(given);
}
