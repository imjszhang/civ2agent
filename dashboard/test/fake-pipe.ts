import net from "node:net";
import { randomUUID } from "node:crypto";

type Req = Record<string, unknown>;

export function pipeName(): string {
  return `\\\\.\\pipe\\civ2agent-test-${randomUUID()}`;
}

export async function fakePipe(handler: (req: Req, index: number) => Record<string, unknown> | "drop") {
  const name = pipeName();
  const seen: Req[] = [];
  const server = net.createServer(socket => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as Req;
      seen.push(req);
      const body = handler(req, seen.length);
      if (body === "drop") {
        socket.destroy();
        return;
      }
      socket.end(`${JSON.stringify({ id: 7, ...body })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(name, () => resolve());
  });
  return {
    name,
    seen,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
