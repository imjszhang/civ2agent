import assert from "node:assert/strict";
import test from "node:test";
import { runCli } from "../src/cli.js";

test("gateway preserves multibyte names split between stdout reads", async () => {
  const text = "图书馆神殿来福枪兵".repeat(8192);
  const result = await runCli(process.execPath, "-e", [`
    const line = Buffer.from(JSON.stringify({ok:true,name:"图书馆神殿来福枪兵".repeat(8192)}));
    const split = line.indexOf(Buffer.from("书"))+1;
    process.stdout.write(line.subarray(0,split), () => {
      setTimeout(() => process.stdout.write(line.subarray(split)), 60);
    });
  `], 5000);
  assert.equal(result.ok, true);
  assert.ok(result.name === text);
});

test("invalid UTF-8 cannot masquerade as a valid observation", async () => {
  const result = await runCli(process.execPath, "-e", [`
    process.stdout.write(Buffer.concat([Buffer.from('{"ok":true,"name":"'), Buffer.of(0xe4), Buffer.from('"}')]));
  `], 5000);
  assert.equal(result.ok, false);
  assert.equal(result.error, "cli_fault");
});
