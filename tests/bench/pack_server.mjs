/** Loopback only, with a single temporary synthetic game. No game server or MCP. */
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dir = process.argv[2];
const api = await import(pathToFileURL(path.resolve("src/pack.ts")).href);
const reports = [];
const send = data => process.stdout.write(JSON.stringify(data) + "\n");
const server = createServer(async (req, res) => {
  const delta = req.method === "POST" && req.url === "/pack/sample/delta";
  if (req.headers.authorization !== "Bearer synthetic-sync" ||
      !(delta || (req.method === "GET" && req.url === "/pack/sample"))) {
    res.writeHead(403).end();
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const start = performance.now();
    const result = delta ? await api.packDelta(dir, JSON.parse(body.toString())) : await api.packGame(dir);
    reports.push({...result.metrics, delta_request:delta, delta_response:delta && result.delta===true,
      upload_bytes:body.length, download_bytes:result.zip.length, pack_ms:performance.now()-start});
    const headers = {"Content-Type":"application/zip", "Content-Length":result.zip.length,
      ETag:'"'+result.sha256+'"'};
    if (result.delta === true) headers["X-Civ2-Delta"] = "1";
    if (result.metrics) headers["X-Civ2-Pack-Ms"] = result.metrics.server_total_ms.toFixed(3);
    res.writeHead(200, headers).end(result.zip);
  } catch (e) {
    console.error(e);
    res.writeHead(400).end();
  }
});
server.listen(0, "127.0.0.1", () => send({port:server.address().port}));
const commands = createInterface({ input:process.stdin });
commands.on("line", () => send(reports.splice(0)));
commands.on("close", () => server.close());
