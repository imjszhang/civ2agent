import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { bearerOk } from "../src/mcp.js";
import { packDelta, packGame, unzipFiles } from "../src/pack.js";
import { createRouter, type RouteDeps } from "../src/routes.js";

const id = "sample";
const HEAD = "executions/head.json";
const T1 = "executions/T0001.jsonl";
const T2 = "executions/T0002.jsonl";
const pause = "pauses/" + "a".repeat(32) + ".json.gz";
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const line = (row: unknown) => JSON.stringify(row) + "\n";
const head = (seq: number) => ({seq, hash: seq ? digest(String(seq)) : ""});
const row = (turn: number, seq: number) => line({id, v:2, turn, ...head(seq), prev:head(seq - 1).hash});
const session = {id, turn:1, record_mode:"managed", lifecycle:1, turn_records:2, status:"active",
  game_created:"private", game_pid:2, instance_id:"run"};
const unpack = (zip: Buffer) => Object.fromEntries(unzipFiles(zip).map(f => [f.name, f.data]));
const inventory = (files: Record<string, Buffer>) => Object.fromEntries(Object.entries(files)
  .map(([name,data]) => [name, [data.length, digest(data)] as [number,string]] as const));
const base = (files: ReturnType<typeof inventory>) => digest(JSON.stringify(
  Object.fromEntries(Object.entries(files).sort(([a],[b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))))));
function request(raw: Record<string, Buffer>) {
  const files = inventory(raw);
  return {v:1, id, base:base(files), head:JSON.parse(raw[HEAD].toString()), files};
}

async function fixture(t: TestContext, seq = 1) {
  const root = await mkdtemp(path.join(tmpdir(), "civ2-delta-"));
  t.after(() => rm(root, { recursive:true, force:true }));
  const dir = path.join(root, id);
  const put = async (name:string, data:string | Buffer) => {
    const dest = path.join(dir, name);
    await mkdir(path.dirname(dest), { recursive:true });
    await writeFile(dest, data);
  };
  await put("session.json", line(session));
  await put("spec.json", "{}");
  await put("saves/T0001.SAV", "original");
  await put("saves/测试.SAV", "test");
  await put("snapshots/T0001.json", line({player_view:1, turn:1}));
  await put(pause, "paused");
  await put("turns.jsonl", line({player_view:1, turn:1}));
  await put("log.jsonl", "{}\r\n");
  if (seq) await put(T1, row(1,1));
  await put(HEAD, seq ? line(head(seq)) : JSON.stringify(head(0), null, 2) + "\n");
  const packed = await packGame(dir);
  assert.equal(packed.delta, true);
  const raw = unpack(packed.zip);
  return { root, dir, put, raw, req:request(raw) };
}

test("only new bytes and a complete manifest round-trip, including late earlier-turn evidence", async t => {
  const {dir, put, raw, req} = await fixture(t);
  assert.equal(JSON.parse(raw["session.json"].toString()).game_created, undefined);
  assert.equal(JSON.parse(raw["session.json"].toString()).game_pid, 2);
  const unchanged = unpack((await packDelta(dir, req)).zip);
  assert.deepEqual(Object.keys(unchanged), ["__delta__.json"]);
  await put("session.json", line({...session, turn:2}));
  await put("saves/T0002.SAV", "second");
  await put("snapshots/T0002.json", line({turn:2, player_view:1}));
  await appendFile(path.join(dir,"turns.jsonl"), line({turn:2, player_view:1}));
  await appendFile(path.join(dir,"log.jsonl"), '{"step":2}\r\n');
  await put(T2, row(2,2));
  await appendFile(path.join(dir,T1), row(1,3));
  await put(HEAD, line(head(3)));
  const diff = await packDelta(dir, req);
  assert.equal(diff.delta, true);
  assert.equal(diff.sha256, digest(diff.zip));
  assert.deepEqual(diff.zip, (await packDelta(dir, req)).zip);
  const patch = unpack(diff.zip);
  const meta = JSON.parse(patch["__delta__.json"].toString());
  delete patch["__delta__.json"];
  assert.deepEqual(Object.keys(patch).sort(), [HEAD,T1,T2,"log.jsonl","turns.jsonl","session.json",
    "saves/T0002.SAV","snapshots/T0002.json"].sort());
  assert.deepEqual(meta.append.sort(), [T1,"log.jsonl","turns.jsonl"].sort());
  assert.equal(patch[T1].toString(), row(1,3));
  assert.equal(patch["log.jsonl"].toString(), '{"step":2}\r\n');
  for (const name of meta.append) patch[name] = Buffer.concat([raw[name], patch[name]]);
  const current = unpack((await packGame(dir)).zip);
  assert.deepEqual({...raw,...patch}, current);
  assert.deepEqual(meta, {v:1,id,base:req.base,files:inventory(current),append:[T1,"log.jsonl","turns.jsonl"].sort()});
});

test("an initial pretty head is bound by length and SHA, and new rows must connect through the current head", async t => {
  const {dir,put,req} = await fixture(t,0);
  await put(T1, row(1,1));
  await put(HEAD, line(head(1)));
  assert.equal(unpack((await packDelta(dir,req)).zip)[T1].toString(), row(1,1));
  for (const bad of [{head:head(1)}, {id:"other"}, {v:2}, {head:{...head(0),pending:0}}, {base:"a".repeat(64)}])
    await assert.rejects(packDelta(dir, {...req,...bad}));
  for (const change of [[3,req.files[HEAD][1]], [req.files[HEAD][0], digest("bad")]] as [number,string][]) {
    const files = {...req.files, [HEAD]:change};
    await assert.rejects(packDelta(dir, {...req, files, base:base(files)}), /执行位置/);
  }
  await put(T1, row(1,2));
  await assert.rejects(packDelta(dir,req), /衔接/);
  await put(T1, line({...JSON.parse(row(1,1)),prev:"wrong"}));
  await assert.rejects(packDelta(dir,req), /衔接/);
  await put(T1, row(1,1));
  await put(HEAD, line(head(2)));
  await assert.rejects(packDelta(dir,req), /当前位置/);
});

test("writer index stages only suffixes and matches a cold two-pass v1 delta byte for byte", async t => {
  const {root,dir,put} = await fixture(t);
  const save = Buffer.alloc(1_000_000, 7);
  await put("saves/T0001.SAV",save);
  const full = await packGame(dir);
  const prior = unpack(full.zip);
  const req = request(prior);
  const oldBytes = full.bytes - prior["session.json"].length + Buffer.byteLength(line(session));
  assert.equal(full.metrics.server_read_bytes,oldBytes*2);
  const hint = path.join(root,".turn-"+id+".index");
  const append = row(1,2);
  await appendFile(path.join(dir,T1),append);
  await put(HEAD,line(head(2)));
  await writeFile(hint,line({v:1,id,head:head(2),sizes:{[T1]:prior[T1].length+append.length}}));
  const [warm,parallel] = await Promise.all([packDelta(dir,req),packDelta(dir,req)]);
  const m = warm.metrics;
  assert.equal(m.server_cached,1);
  assert.equal(m.server_indexed,1);
  assert.equal(m.server_first_read_bytes,Buffer.byteLength(line(session)+line(head(2))+append));
  assert.equal(m.server_read_bytes-m.server_first_read_bytes,oldBytes+append.length);
  assert.equal(m.server_hashed_bytes,Buffer.byteLength(line(head(2))+append));
  assert.equal(m.server_append_bytes,append.length);
  assert.equal(m.server_reused_files,full.files-2);
  assert.ok(Object.values(m).every(n=>Number.isFinite(n) && n>=0));
  assert.deepEqual(warm.zip,parallel.zip);
  // The active generation now has a different digest. A replay of the old
  // request must re-verify all prefixes, not regenerate a patch from hints.
  const cold = await packDelta(dir,req);
  assert.equal(cold.metrics.server_cached,0);
  assert.equal(cold.metrics.server_read_bytes,2*(oldBytes+append.length));
  assert.deepEqual(warm.zip,cold.zip);
  const next = request({...prior,[T1]:Buffer.concat([prior[T1],Buffer.from(append)]),
    [HEAD]:Buffer.from(line(head(2)))});
  const same = await packDelta(dir,next);
  assert.equal(same.metrics.server_cached,1);
  assert.equal(same.metrics.server_hashed_bytes,0);
  assert.deepEqual(Object.keys(unpack(same.zip)),["__delta__.json"]);
});

test("no hint or restored timestamp can hide changed history or authorize a different live identity", async t => {
  const {root,dir,raw,req,put} = await fixture(t);
  const hint = path.join(root,".turn-"+id+".index");
  const sizes = {[T1]:raw[T1].length};
  for (const stale of ["broken",line({v:1,id,head:head(2),sizes}),line({v:1,id,head:head(1),sizes:{}})]) {
    await writeFile(hint,stale);
    const result = await packDelta(dir,req);
    assert.equal(result.metrics.server_cached,1);
    assert.equal(result.metrics.server_indexed,0);
  }
  await writeFile(hint,line({v:1,id,head:head(1),sizes}));
  for (const name of ["saves/T0001.SAV",T1]) {
    const file = path.join(dir,name);
    const {atime,mtime} = await stat(file);
    await put(name,Buffer.alloc(raw[name].length,10));
    await utimes(file,atime,mtime);
    await assert.rejects(packDelta(dir,req),/更改/);
    await put(name,raw[name]);
  }
  await appendFile(path.join(dir,T1),row(1,2));
  await assert.rejects(packDelta(dir,req),/更改/);
  await put(T1,raw[T1]);
  for (const change of [{instance_id:"other"},{game_pid:3}]) {
    await put("session.json",line({...session,...change}));
    await assert.rejects(packDelta(dir,req),/身份/);
  }
  await put("session.json",line(session));
  assert.equal((await packDelta(dir,req)).metrics.server_indexed,1);
});

test("refuse historical replacement, deletion, partial lines, pending writes and mixed records", async t => {
  const {dir,root,req,put,raw} = await fixture(t);
  for (const name of ["spec.json","saves/T0001.SAV","snapshots/T0001.json",pause,T1,"log.jsonl","turns.jsonl"]) {
    await rm(path.join(dir,name));
    await assert.rejects(packDelta(dir,req));
    await put(name, Buffer.alloc(raw[name].length, 10));
    await assert.rejects(packDelta(dir,req), /更改/);
    await put(name,raw[name]);
  }
  for (const data of ["{}\n", "{}\n{}\n", "{}\r\npartial"]) {
    await put("log.jsonl", data);
    await assert.rejects(packDelta(dir,req));
  }
  const files = {...req.files, "log.jsonl":[2, digest("{}")] as [number,string]};
  await put("log.jsonl", raw["log.jsonl"]);
  await assert.rejects(packDelta(dir, {...req, files, base:base(files)}), /前缀/);
  for (const kind of ["turn","checkpoint"]) {
    const pending = path.join(root, "." + kind + "-" + id + ".pending");
    await writeFile(pending,"unpublished");
    await assert.rejects(packDelta(dir,req), /暂不导出/);
    await rm(pending);
  }
  await put("agent/private.md", "private");
  await assert.rejects(packDelta(dir,req), /混入/);
});

test("only the two native autosaves can rotate, as whole files with no checkpoint authority", async t => {
  const {dir, put} = await fixture(t);
  const current = {...session, prefix:"测", latest_save:"T0001.SAV", save_receipts:{}};
  await put("session.json", line(current));
  const rotating = ["saves/测_自动.SAV","saves/测_自动2.SAV"];
  const fixed = ["saves/start.SAV","saves/别_自动.SAV","saves/测_自动3.SAV","saves/root-测_自动.SAV"];
  for (const name of [...rotating,...fixed]) await put(name,"old");
  const raw = unpack((await packGame(dir)).zip);
  const req = request(raw);
  for (const name of rotating) await put(name,"old and new");
  const patch = unpack((await packDelta(dir,req)).zip);
  const meta = JSON.parse(patch["__delta__.json"].toString());
  delete patch["__delta__.json"];
  assert.deepEqual(meta.append,[]);
  assert.deepEqual(Object.keys(patch).sort(),rotating);
  assert.deepEqual({...raw,...patch}, unpack((await packGame(dir)).zip));
  const first = rotating[0].slice("saves/".length);
  for (const change of [{prefix:""}, {prefix:"别"}, {latest_save:first}, {save_receipts:{[first]:{}}}]) {
    await put("session.json",line({...current,...change}));
    await assert.rejects(packDelta(dir,req), /更改/);
  }
  await put("session.json",line(current));
  await put(rotating[0],"");
  await assert.rejects(packDelta(dir,req), /更改/);
  await rm(path.join(dir,rotating[0]));
  await assert.rejects(packDelta(dir,req), /缺失/);
  for (const name of rotating) await put(name,"old");
  for (const name of fixed) {
    if (name.startsWith("saves/root-")) await put("session.json",line({...current,prefix:"root-测"}));
    await put(name,"new");
    await assert.rejects(packDelta(dir,req), /更改/);
    await put(name,"old");
  }
});

test("a partial JSONL never advertises delta or authorizes a partial-prefix append", async t => {
  const {dir,put,req,raw} = await fixture(t);
  for (const name of ["log.jsonl","turns.jsonl",T1]) {
    const truncated = raw[name].subarray(0,-1);
    await put(name,truncated);
    const full = await packGame(dir);
    assert.equal(full.delta,false);
    assert.deepEqual(unpack(full.zip)[name],truncated);
    await assert.rejects(packDelta(dir,req));
    await put(name,raw[name]);
    await assert.rejects(packDelta(dir,request(unpack(full.zip))), /前缀/);
  }
  assert.equal((await packGame(dir)).delta,true);
});

test("delta is an authenticated JSON read, even on a supervised slot, with the ZIP ETag", async t => {
  const {root,req,put} = await fixture(t);
  const admin = "Bearer admin";
  async function call({auth=admin, token="admin", pool=true, method="POST", type="application/json",
                       suffix="", cookie=""} = {}) {
    const route = createRouter({ options:{ host:"127.0.0.1", gamesDir:root, pool, token },
      mcp:{ isPlayerBearer:(a?:string) => !!a && !bearerOk(a,token) } } as unknown as RouteDeps);
    const input = Object.assign(Readable.from([Buffer.from(JSON.stringify(req))]), {
      method, url:"/pack/"+id+(method === "POST" ? "/delta" : "")+suffix,
      headers:{"content-type":type, authorization:auth, cookie}
    }) as unknown as IncomingMessage;
    let status = 0, headers:Record<string,string> = {}, body:Buffer | undefined;
    const out = {
      writeHead(code:number,h:Record<string,string>){ status=code; headers=h; },
      end(data:Buffer){ body=data; }
    } as unknown as ServerResponse;
    await route(input, out);
    return {status, headers, body};
  }
  for (const method of ["GET","POST"]) {
    const response = await call({method});
    assert.equal(response.status,200);
    assert.equal(response.headers["X-Civ2-Delta"],"1");
    assert.match(String(response.headers["X-Civ2-Pack-Ms"]),/^\d+\.\d{3}$/);
    assert.equal(response.headers.etag, '"'+digest(response.body!)+'"');
    assert.equal(response.headers["content-type"], "application/zip");
    assert.equal("__delta__.json" in unpack(response.body!), method === "POST");
    assert.equal((await call({auth:"Bearer player",cookie:"civ2agent=admin",method})).status,403);
  }
  assert.equal((await call({pool:false,auth:""})).status,401);
  assert.equal((await call({pool:false,auth:"",token:""})).status,403);
  assert.equal((await call({pool:false,auth:"",token:"",method:"GET"})).headers["X-Civ2-Delta"],undefined);
  assert.equal((await call({suffix:"?mode=review"})).status,400);
  const review = await call({method:"GET",suffix:"?mode=review"});
  assert.equal(review.status,200);
  assert.equal(review.headers["X-Civ2-Delta"],undefined);
  assert.equal((await call({type:"text/plain"})).status,415);
  for (const patch of [{record_mode:"generic"}, {record_mode:"generic",imported:true}, {id:"other"}, {turn:2}]) {
    await put("session.json",line({...session, ...patch}));
    assert.equal((await call({method:"GET"})).headers["X-Civ2-Delta"],undefined);
    assert.equal((await call()).status,400);
  }
});
