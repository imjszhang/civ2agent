import type { IncomingMessage, ServerResponse } from "node:http";

export const FILE_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

export function count(value: unknown, max: number): number | null {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/u.test(value))) return null;
  const n = Number(value);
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
<style>
*{box-sizing:border-box}body{margin:0;display:grid;min-height:100vh;place-content:center;background:radial-gradient(ellipse at 36% 24%,#23565b,#0a252b 75%);font:15px/1.7 system-ui,sans-serif;color:#123338}
main{width:min(90vw,410px);background:#f8f4e9;border-top:4px solid #d9b476;padding:36px;border-radius:7px;box-shadow:0 16px 40px #001d2344}
h1{font:700 27px Georgia,serif;margin:0}h2{font:700 24px "Songti SC",SimSun,serif;margin:24px 0 12px}p{color:#5c6e69;font-size:14px}
input,button{display:block;width:100%;padding:12px;border-radius:5px;font:inherit;border:1px solid #c9bea3;background:#fffdf7;margin-top:6px}
button{cursor:pointer;margin-top:22px;background:#183e42;color:#fff6df;border:0}button:hover{background:#116e65}input:focus{outline:2px solid #bb8c43}
</style>
</head>
<body>
<main>
<h1>civ2agent</h1>
<h2>登录文明观测台</h2>
<form method="post" action="/login" class="panel">
<p>${wrong ? "口令不对。" : "输入游戏主机设置的访问令牌。这台浏览器将在 180 天内保持登录。"}</p>
<label>令牌 <input type="password" name="token" autocomplete="current-password" required autofocus></label>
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
