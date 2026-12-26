"""Small, offline invariants. No Windows processes, services or installations."""
from argparse import Namespace
import asyncio
from contextlib import ExitStack, redirect_stderr
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import civ2pool as pool
from civ2lib import store


class Pool(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve() / "new"
        self.args = Namespace(source=self.root.parent / "source", root=self.root, host="127.0.0.1",
                              first_port=4731, size=5, max_cpu=85, reserve_mb=128, disk_mb=512)

    def test_pressure_is_fail_closed_without_reading_host_settings(self):
        self.stack.enter_context(patch.object(Path, "read_bytes", side_effect=AssertionError("host file read")))
        self.stack.enter_context(patch.object(pool, "cpu_ticks", side_effect=[
            (0, 0), (30, 100), (31, 200), (61, 300), (91, 400), OSError(), (121, 500)]))
        mem = self.stack.enter_context(patch.object(pool, "available_ram", return_value=2048*pool.MIB))
        disk = self.stack.enter_context(patch.object(pool.shutil, "disk_usage", return_value=Namespace(free=4096*pool.MIB)))
        guard = pool.ResourceGuard(self.args)
        self.assertEqual(guard.sample(), "starting")
        self.assertIsNone(guard.sample())
        self.assertEqual(guard.sample(), "resource_pressure")
        mem.return_value = 0
        self.assertEqual(guard.sample(), "resource_pressure")
        mem.return_value = 2048*pool.MIB
        disk.return_value.free = 1
        self.assertEqual(guard.sample(), "resource_pressure")
        self.assertEqual(guard.sample(), "offline")
        disk.return_value.free = 4096*pool.MIB
        self.assertIsNone(guard.sample())

    def test_stalled_sample_does_not_revive_cached_capacity(self):
        guard = pool.ResourceGuard(self.args)
        with patch.object(pool.time, "monotonic", side_effect=[0, 2, 10, 12]), \
                patch.object(pool, "cpu_ticks", side_effect=[(0, 0), (30, 100), (60, 200), (90, 300)]), \
                patch.object(pool, "available_ram", return_value=2048*pool.MIB), \
                patch.object(pool.shutil, "disk_usage", return_value=Namespace(free=4096*pool.MIB)):
            self.assertEqual(guard.sample(), "starting")
            self.assertIsNone(guard.sample())
            self.assertEqual(guard.sample(), "starting")
            self.assertIsNone(guard.sample())

    def test_polls_share_only_the_next_sample_and_reject_replays(self):
        async def run():
            waiting = asyncio.Event()

            class Samples(pool.HostSamples):
                async def next(self):
                    waiting.set()
                    return await super().next()

            samples = Samples()
            stop = asyncio.Event()
            samples.publish(pool.time.monotonic(), None)
            async def exchange(polls):
                proc = Mock(returncode=None, stdout=asyncio.StreamReader())
                proc.stdin.drain = AsyncMock()
                for poll in polls:
                    proc.stdout.feed_data(pool.line(dict(poll=poll)))
                proc.stdout.feed_eof()
                waiting.clear()
                task = asyncio.create_task(pool.answer_polls(proc, samples, stop))
                await asyncio.wait_for(waiting.wait(), 1)
                return task, proc.stdin.write
            a, sent = await exchange([1, 1])
            b, other = await exchange([1])
            c, cancelled = await exchange([1])
            sent.assert_not_called()
            c.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await c
            samples.publish(pool.time.monotonic(), "resource_pressure")
            with self.assertRaisesRegex(ValueError, "序号"):
                await asyncio.wait_for(a, 1)
            await asyncio.wait_for(b, 1)
            for write in [sent, other]:
                write.assert_called_once_with(pool.line(dict(poll=1, reason="resource_pressure")))
            cancelled.assert_not_called()
            d, late = await exchange([1])
            samples.publish(pool.time.monotonic() - pool.MAX_AGE, None)
            await asyncio.wait_for(d, 1)
            late.assert_called_once_with(pool.line(dict(poll=1, reason="offline")))
            e, closing = await exchange([1])
            stop.set()
            samples.publish(pool.time.monotonic(), "offline")
            await asyncio.wait_for(e, 1)
            closing.assert_not_called()
        asyncio.run(run())

    def test_port_allocation_skips_reserved_and_busy_ports(self):
        def bind(addr):
            if addr[1] == 4735:
                raise OSError(10048, "port in use")
        with patch.object(pool.socket, "socket") as socket:
            socket.return_value.__enter__.return_value.bind.side_effect = bind
            self.assertEqual(pool.ports("127.0.0.1", 4731, 5), [4731, 4734, 4736, 4737, 4738])
            with self.assertRaises(ValueError):
                pool.ports("127.0.0.1", 65535, 2)

    def test_shutdown_wakes_pressure_wait_without_creating_processes(self):
        async def run():
            handlers = {}
            def sample():
                handlers[pool.signal.SIGINT]()
                return "resource_pressure"
            with patch.object(pool.signal, "signal", side_effect=handlers.__setitem__), \
                    patch.object(pool.ResourceGuard, "sample", side_effect=sample), \
                    patch.object(pool, "serve_slot") as start:
                await asyncio.wait_for(pool.supervise(self.args, dict(slots=[{}])), 1)
                start.assert_not_called()
        asyncio.run(run())

    def test_each_process_requires_a_fresh_clear_sample(self):
        async def run():
            samples = iter(["starting", None, "resource_pressure", None])
            called, starts = [], []
            entered = asyncio.Event()
            def sample():
                called.append(next(samples))
                return called[-1]
            async def gateway(args, manifest, item, stop, pressure, ready):
                starts.append((item, len(called)))
                ready.set()
                entered.set()
                if item == 2:
                    stop.set()
                await stop.wait()
            sleep = asyncio.sleep
            async def tick(_):
                if called[-1] is None:
                    await entered.wait()
                    entered.clear()
                else:
                    await sleep(0)
            with patch.object(pool.signal, "signal"), patch.object(pool.asyncio, "sleep", tick), \
                    patch.object(pool.ResourceGuard, "sample", side_effect=sample), \
                    patch.object(pool, "serve_slot", gateway):
                await asyncio.wait_for(pool.supervise(self.args, dict(slots=[1,2,3])), 1)
            self.assertEqual(starts, [(1, 2), (2, 4)])
        asyncio.run(run())

    def test_no_dynamic_routing_ambiguity(self):
        m = dict(schema=pool.SCHEMA, poolId="a"*12, host="100.70.0.1", profile="slot-ini-v1",
                 slots=[dict(id=f"{n:012x}",port=5100+n,tokenSha256=f"{n:064x}") for n in range(64)])
        self.assertIs(pool.validate(m), m)
        legacy = {**m, "ini":[None, None]}
        legacy.pop("profile")
        for invalid in (legacy, {**legacy, "profile":pool.PROFILE}, {**m, "profile":"unknown"}):
            with self.assertRaisesRegex(ValueError, "独立配置"):
                pool.validate(invalid)
        for slot in (m["slots"][0], dict(id="f"*12,port=6000,tokenSha256="0"*64),
                     dict(id="z"*12,port=6000),dict(id="b"*12,port=5102),
                     dict(id="b"*12,port=4732),dict(id="c"*12,port=4733)):
            with self.assertRaises(ValueError):
                pool.validate({**m, "slots": m["slots"]+[slot]})
        for host in ("0.0.0.0", "127.0.0.1:8080", "8.8.8.8", "host.test"):
            with self.assertRaises(ValueError):
                pool.address(host)

    def test_insufficient_capacity_refuses_entire_batch_before_creating_root(self):
        self.args.source.mkdir()
        (self.args.source / "small.dat").write_bytes(b"offline")
        with patch.object(pool, "ports", return_value=list(range(4900, 4905))), \
                patch.object(pool.shutil, "disk_usage", return_value=Namespace(free=520*pool.MIB)):
            with self.assertRaisesRegex(ValueError, "磁盘"):
                pool.provision(self.args)
        self.assertFalse(self.root.exists())

    def test_old_copy_never_gets_a_credential_or_pairing_bundle(self):
        import civ2slot
        self.args.source.mkdir()
        with patch.object(pool, "ports", return_value=[4900]), patch.object(pool, "restrict"), \
                patch.object(civ2slot, "prepare", return_value=dict(version=1, slot="a"*12)):
            with self.assertRaisesRegex(ValueError, "独立配置"):
                pool.provision(self.args)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_reopening_checks_each_slot_before_creating_gateway(self):
        sid, token = "a"*12, "b"*64
        folder = self.root / sid
        (folder / "home/games").mkdir(parents=True)
        (folder / "game").mkdir()
        (self.root / (sid + ".token")).write_text(token)
        item = dict(id=sid, port=4900, tokenSha256=hashlib.sha256(token.encode()).hexdigest())
        manifest = dict(schema=pool.SCHEMA, poolId="c"*12, host="127.0.0.1", slots=[item], profile=pool.PROFILE)
        valid = dict(version=2, slot=sid, profile="slot-ini-v1")
        async def run():
            stop, ready = asyncio.Event(), asyncio.Event()
            async def handshake():
                stop.set()
                return pool.line(dict(ready=sid, port=4900, admission=pool.ADMISSION))
            proc = Mock(returncode=0, wait=AsyncMock())
            proc.stdout.readline = handshake
            with patch.object(pool.subprocess, "CREATE_NEW_PROCESS_GROUP", 0, create=True), \
                    patch.object(pool.asyncio, "create_subprocess_exec", return_value=proc) as spawn, \
                    redirect_stderr(io.StringIO()):
                for row in (dict(version=1, slot=sid), dict(version=2, slot=sid),
                            {**valid, "version":2.0}, {**valid, "slot":"d"*12}, {**valid, "profile":"other"}, valid):
                    ready.clear()
                    (folder / "slot.json").write_text(json.dumps(row))
                    await pool.serve_slot(self.args, manifest, item, stop, {}, ready)
                    self.assertTrue(ready.is_set())
                    if row is not valid:
                        spawn.assert_not_called()
                        self.assertFalse(stop.is_set())
                spawn.assert_awaited_once()
                self.assertTrue(stop.is_set())
        asyncio.run(run())

    def test_fresh_manifest_only_private_environment_and_same_second_ids(self):
        import civ2slot
        self.args.source.mkdir()
        def copy(source, parent):
            sid = f"{len(list(parent.glob('*.token'))):012x}"
            (parent / sid / "home").mkdir(parents=True)
            return dict(slot=sid, version=2, profile="slot-ini-v1")
        self.stack.enter_context(patch.object(civ2slot, "prepare", side_effect=copy))
        self.stack.enter_context(patch.object(pool, "restrict"))
        self.stack.enter_context(patch.object(pool, "ports", return_value=list(range(4900, 4905))))
        pool.provision(self.args)
        with self.assertRaises(FileExistsError):
            pool.provision(self.args)
        manifest = pool.validate(pool.read(self.root / "pool.json"))
        pairing = pool.read(self.root / "bundle.json")
        sources = pool.read(self.root / "spectator-sources.json")["sources"]
        self.assertEqual(manifest["profile"], "slot-ini-v1")
        self.assertNotIn("ini", manifest)
        self.assertEqual(set(pairing), {"schema", "poolId", "slots"})
        self.assertEqual(pairing["schema"], "civ2-pool-v1")
        self.assertTrue(all(set(c) == {"id", "url", "token"} for c in pairing["slots"]))
        self.assertEqual(len({x["token"] for x in pairing["slots"]}), 5)
        self.assertEqual(manifest["poolId"],pairing["poolId"])
        ids = set()
        for s,c,v in zip(manifest["slots"],pairing["slots"],sources):
            self.assertEqual(c["id"],s["id"])
            self.assertEqual(c["url"],v["origin"])
            self.assertEqual(c["token"],Path(v["tokenFile"]).read_text())
            self.assertNotIn(c["token"],json.dumps([manifest,sources]))
            with patch.dict(os.environ, {"CIV2AGENT_GAME":"prod","DASHBOARD_TOKEN":"secret","CIV2_REQUEST_ID":"old"}):
                env = pool.clean_env(self.root, s["id"])
                self.assertEqual(env["CIV2AGENT_SLOT_DIR"],str(self.root/s["id"]))
                self.assertFalse(set(env) & {"CIV2AGENT_GAME","DASHBOARD_TOKEN","CIV2_REQUEST_ID"})
            with patch.object(store,"slot",return_value=Namespace(id=c["id"])), patch.object(store.time,"strftime",return_value="20260101-120000"):
                ids.add(store.new_id("same"))
                ids.add(store.new_id("same"))
        self.assertEqual(len(ids),10)
