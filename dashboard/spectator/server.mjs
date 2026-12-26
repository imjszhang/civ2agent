import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createRelay } from "./relay.mjs";

class CredentialError extends Error {}

async function get(source, path, signal) {
  const token = (await readFile(source.tokenFile, "utf8").catch(() => "")).trim();
  if (!token || /[^\x21-\x7e]/u.test(token)) throw new CredentialError("Invalid dashboard credential");
  // Never forward viewer headers, cookies, arbitrary paths or redirects.
  const response = await fetch(source.origin + path, {
    signal, redirect: "error", headers: { Authorization: "Bearer " + token },
  });
  if (path !== "/events" &&
      (response.headers.get("x-civ2-slot") ?? undefined) !== source.slotId) {
    await response.body?.cancel();
    throw Error("Unexpected spectator slot");
  }
  return response;
}

async function subscribe(source, signal, emit) {
  let retry = 1000;
  while (!signal.aborted) {
    const timeout = new AbortController();
    let failure = "offline";
    let timer;
    const deadline = ms => {
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(), ms);
    };
    try {
      deadline(5000);
      const response = await get(source, "/events", AbortSignal.any([signal, timeout.signal]));
      if (response.status === 401 || response.status === 403) failure = "denied";
      if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("text/event-stream"))
        throw Error("Expected event stream");
      // Dashboard writes a single JSON data line per event, and a ping every 15 s.
      let buffer = "";
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        deadline(35000);
        buffer = (buffer + chunk).replaceAll("\r\n", "\n");
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          if (end > 16 * 1024 * 1024) throw Error("Event too large");
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (message.startsWith(":")) continue;
          const match = /^event: (\w+)\ndata: (.+)$/su.exec(message);
          if (!match) throw Error("Malformed dashboard event");
          emit(match[1], JSON.parse(match[2]));
          retry = 1000;
        }
        if (buffer.length > 16 * 1024 * 1024) throw Error("Event too large");
      }
    } catch (error) {
      if (error instanceof CredentialError) failure = "denied";
      // Disconnect only this source. In particular, never try to start a game.
    } finally {
      clearTimeout(timer);
      timeout.abort();
      emit(null, failure);
    }
    await delay(retry, null, { signal }).catch(() => {});
    retry = Math.min(15000, retry * 2);
  }
}

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

function send(res, status, data, type = "application/json") {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
  res.writeHead(status, { "Content-Type": type, "Content-Length": body.length });
  res.end(body);
}

export function spectatorServer({ sources, webDir, key }) {
  if (!key) throw Error("Missing relay credential");
  // Copy only the administrator's routing fields. A query chooses an existing
  // entry; it can never supply an origin, a credential or a path to a file.
  sources = sources.map(({ port, origin, tokenFile, slotId, standby }) => {
    const url = new URL(origin);
    if (!["https:", "http:"].includes(url.protocol) || origin !== url.origin ||
        typeof tokenFile !== "string" || !tokenFile.trim()) throw Error("Invalid spectator source");
    return { port, origin, tokenFile, slotId, standby };
  });
  const relay = createRelay(sources, subscribe);
  const byPort = new Map(sources.map(source => [String(source.port), source]));
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const fail = (code, reason) => send(res, code, { ok: false, reason });
    if (!["GET", "HEAD"].includes(req.method)) return fail(405, "仅限观战");
    if (req.url === "/healthz") return send(res, 200, { ok: true });
    if (req.headers.authorization !== "Bearer " + key) return fail(401, "请从网关进入");
    try {
      const url = new URL(req.url, "http://localhost");
      const path = url.pathname;
      const params = url.searchParams;
      if (new Set(params.keys()).size !== params.size) return fail(400, "重复观战参数");
      if (path === "/events" && req.method === "GET") {
        const overview = params.has("overview");
        if ((overview && (params.get("overview") !== "1" || params.size !== 1)) ||
            [...params.keys()].some(k => !["catalog", "port", "overview"].includes(k)) ||
            (params.has("catalog") && params.get("catalog") !== "1"))
          return fail(400, "无效观战参数");
        const source = byPort.get(params.get("port"));
        if (params.has("port") && !source) return fail(404, "无此观战来源");
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        relay.add(res, { port: source?.port, catalog: params.has("catalog"), overview });
        return;
      }
      if (path === "/" || path === "/index.html" || /^\/[\w.-]+\.(js|css)$/u.test(path)) {
        const name = path === "/" ? "index.html" : path.slice(1);
        return send(res, 200, await readFile(join(webDir, name)), types[extname(name)]);
      }
      // Bind each history request to the same source as the displayed game.
      const match = /^\/([1-9]\d{0,4})\/(record|games)$/u.exec(path);
      if (!match) return fail(404, "无此观战资源");
      const source = byPort.get(match[1]);
      if (!source) return fail(404, "无此观战来源");
      const record = match[2] === "record";
      if ((!record && params.size) || (record && (
          !["index", "turns", "snapshot"].includes(params.get("part")) ||
          [...params.keys()].some(k => !["id", "part", "turn", "offset", "limit"].includes(k)))))
        return fail(400, "无效观战参数");
      const response = await get(source, "/" + match[2] + url.search, AbortSignal.timeout(10000));
      if (!response.headers.get("content-type")?.startsWith("application/json")) {
        await response.body?.cancel();
        return fail(502, "记录暂不可用");
      }
      if (!record) {
        // The control page's catalog includes local Windows paths.
        const catalog = await response.json();
        if (!response.ok || catalog?.ok !== true || !Array.isArray(catalog.games))
          return fail(502, "对局列表暂不可用");
        const games = catalog.games.map(({ id, title, status, turn, year, civ, active, review_only, turn_records, record_mode }) =>
          ({ id, title, status, turn, year, civ, active, review_only, turn_records, record_mode }));
        return send(res, 200, { ok: true, games });
      }
      send(res, response.status, Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      if (!res.headersSent) fail(error.code === "ENOENT" ? 404 : 502, "观战数据暂不可用");
      else res.destroy();
    }
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const config = JSON.parse(await readFile(process.argv[2], "utf8"));
  const key = (await readFile(config.keyFile, "utf8")).trim();
  spectatorServer({ ...config, key }).listen(config.listen, "127.0.0.1");
}
