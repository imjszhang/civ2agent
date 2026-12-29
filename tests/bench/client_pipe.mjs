// Exercise the actual Node lifecycle client, including Python worker startup.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import path from "node:path";

const [url, root, credential] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error("expected loopback");
const {createClient} = await import(pathToFileURL(path.resolve("cli/client.mjs")).href);
const client = createClient({url, root, credential, hostId: "loopback"});
console.log("ready");
for await (const line of createInterface({input:process.stdin})) {
  console.log(JSON.stringify(await client.sync(JSON.parse(line))));
}
