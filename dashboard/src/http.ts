import type { IncomingMessage, ServerResponse } from "node:http";

export const FILE_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

export function count(value: unknown, max: number): number | null {
  if (value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) return null;
  return n;
}

export function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { reject(new Error("请求太大")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function readRaw(req: IncomingMessage): Promise<string> {
  return readBytes(req, 1_000_000).then(body => body.toString("utf8"));
}

/** Same path and query, without the login token. A login URL returns to the page. */
export function withoutToken(url: URL): string {
  const next = new URL(url);
  next.searchParams.delete("token");
  if (next.pathname === "/login") next.pathname = "/";
  const query = next.searchParams.toString();
  return `${next.pathname}${query ? `?${query}` : ""}`;
}

export function loginToken(type: string | undefined, text: string): string {
  if ((type ?? "").includes("application/json")) {
    try {
      const value = JSON.parse(text) as { token?: unknown };
      return typeof value.token === "string" ? value.token : "";
    } catch { return ""; }
  }
  return new URLSearchParams(text).get("token") ?? "";
}

export function loginPage(wrong: boolean): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>civ2agent 登录</title>
<link rel="stylesheet" href="app.css">
</head>
<body>
<header><h1>civ2agent</h1></header>
<main>
<form method="post" action="/login" class="panel">
<p>${wrong ? "口令不对。" : "输入一次令牌，或在网址上带 ?token=。这台浏览器会记住，下次打开直接进入。"}</p>
<label>令牌 <input type="password" name="token" autofocus></label>
<button type="submit">进入</button>
</form>
</main>
</body>
</html>`;
}

export function sendJson(res: ServerResponse, status: number, body: unknown, extra?: Record<string, string | string[]>) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...extra });
  res.end(JSON.stringify(body));
}

export function sendHtml(res: ServerResponse, status: number, html: string, extra?: Record<string, string | string[]>) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...extra });
  res.end(html);
}
