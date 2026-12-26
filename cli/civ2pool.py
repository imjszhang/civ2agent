#!/usr/bin/env python3
"""Windows pool owner. No game launch, AI credentials or remote administration here."""
import argparse
import asyncio
import contextlib
import csv
import ctypes
import errno
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
from civ2lib.slot_profile import PROFILE, ProfileError

DASHBOARD = Path(__file__).resolve().parents[1] / "dashboard"
SCHEMA = "civ2-pool-v1"
ADMISSION = "sample-poll-v1"
MAX_AGE = 8
RESERVED = {4732, 4733}
ID = re.compile(r"[0-9a-f]{12}")
PRIVATE = tuple(map(ipaddress.ip_network, ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12",
                                         "192.168.0.0/16", "100.64.0.0/10")))
MIB = 1024 ** 2


def check(condition, message):
    if not condition:
        raise ValueError(message)


def address(host):
    ip = ipaddress.IPv4Address(host)
    check(str(ip) == host and any(ip in net for net in PRIVATE), "仅允许指定本机回环、内网或 Tailscale IPv4")
    return host


def unique(pairs):
    obj = dict(pairs)
    check(len(obj) == len(pairs), "配置含重复字段")
    return obj


def read(file):
    from civ2lib.config import private_path
    private_path(file)
    return json.loads(file.read_text(encoding="utf-8"), object_pairs_hook=unique)


def create(file, value):
    # Only called in a new private directory. The manifest is written last.
    with file.open("x", encoding="utf-8") as output:
        json.dump(value, output, separators=(",", ":"))
        output.flush()
        os.fsync(output.fileno())


def restrict(root):
    # chmod(0600) alone does not create a private DACL on Windows. Apply only
    # to this freshly-created empty directory, before copying any private data.
    system = Path(os.environ["SystemRoot"]) / "System32"
    row, = csv.reader(subprocess.check_output(
        [system / "whoami.exe", "/user", "/fo", "csv", "/nh"]).decode("ascii", "replace").splitlines())
    sid = row[-1]
    check(re.fullmatch(r"S-1-(?:\d+-)+\d+", sid), "无法确认当前用户")
    subprocess.run([system / "icacls.exe", root, "/inheritance:r", "/grant:r", f"*{sid}:(OI)(CI)F"],
                   check=True, stdout=subprocess.DEVNULL)


def slot_id(item):
    # Require the same profile both when issuing credentials and when
    # reopening a slot. Relabeling the pool alone cannot upgrade old copies.
    check(isinstance(item, dict) and type(item.get("version")) is int and item["version"] == 2
          and item.get("profile") == PROFILE and isinstance(item.get("slot"), str)
          and ID.fullmatch(item["slot"]), "槽位未采用独立配置")
    return item["slot"]


def ports(host, first, size):
    check(1024 <= first <= 65535 and 0 < size <= 65536 - first, "端口或槽位数量不合规")
    selected = []
    for port in range(first, 65536):
        if port in RESERVED:
            continue
        with socket.socket() as sock:
            if os.name == "nt":
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            try:
                sock.bind((host, port))
            except OSError as e:
                if e.errno in (errno.EADDRINUSE, 10013, 10048) or isinstance(e, PermissionError):
                    continue
                raise
        selected.append(port)
        if len(selected) == size:
            return selected
    raise ValueError("可用端口不足")


def provision(args):
    from civ2slot import SIZE, assets, local_dir, prepare
    host = address(args.host)
    source = local_dir(args.source)
    root = args.root
    check(root.is_absolute() and root.name and local_dir(root.parent) == root.parent and
          source not in root.parents and DASHBOARD.parent not in root.parents, "需要仓库和游戏目录之外的全新绝对路径")
    chosen = ports(host, args.first_port, args.size)
    check(args.disk_mb > 0, "磁盘保留量必须为正")
    # Count precisely the same tree that prepare will copy. Allow for file
    # allocation rounding, directories, metadata and a private profile.
    budget = SIZE + MIB + 65536 + sum((size or 0) + 65536 for _, size in assets(source))
    def space(remaining):
        check(shutil.disk_usage(root.parent).free >= budget * remaining + args.disk_mb * MIB,
              "复制实例后磁盘余量不足")
    space(len(chosen))
    root.mkdir(mode=0o700)
    restrict(root)
    root = local_dir(root)
    pool_id = secrets.token_hex(6)
    slots, clients, sources = [], [], []
    for index, port in enumerate(chosen):
        space(len(chosen) - index)
        sid = slot_id(prepare(source, root))
        token = secrets.token_hex(32)
        token_file = root / (sid + ".token")
        with token_file.open("x", encoding="ascii") as f:
            f.write(token)
        url = f"http://{host}:{port}"
        slots.append(dict(id=sid, port=port, tokenSha256=hashlib.sha256(token.encode("ascii")).hexdigest()))
        clients.append(dict(id=sid, url=url, token=token))
        sources.append(dict(slotId=sid, port=port, origin=url, tokenFile=str(token_file)))
    space(0)
    manifest = validate(dict(schema=SCHEMA, poolId=pool_id, host=host, slots=slots, profile=PROFILE))
    create(root / "spectator-sources.json", dict(sources=sources))
    create(root / "bundle.json", dict(schema=SCHEMA, poolId=pool_id, slots=clients))
    create(root / "pool.json", manifest)
    print(f"已准备实例池 {pool_id}，共 {len(slots)} 个独立槽位。配对文件为私密的 bundle.json。")


def validate(manifest):
    check(manifest.get("schema") == SCHEMA and ID.fullmatch(manifest["poolId"]), "实例池版本或标识错误")
    address(manifest["host"])
    slots = manifest["slots"]
    check(manifest.get("profile") == PROFILE and "ini" not in manifest, "需要采用独立配置的新实例池")
    check(isinstance(slots, list) and slots, "缺少槽位")
    ids, used, hashes = set(), set(RESERVED), set()
    for item in slots:
        sid, port = item["id"], item["port"]
        check(ID.fullmatch(sid) and sid not in ids and type(port) is int and 1024 <= port <= 65535
              and port not in used, "重复或无效槽位、端口")
        ids.add(sid)
        used.add(port)
        digest = item.get("tokenSha256", "")
        check(re.fullmatch("[0-9a-f]{64}", digest) and digest not in hashes, "重复或无效凭据")
        hashes.add(digest)
    return manifest


def clean_env(root, sid):
    # No production overrides, auth tokens, Python paths, or inherited request IDs.
    keep = {"PATH", "SYSTEMROOT", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "COMSPEC",
            "PATHEXT", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "PROCESSOR_ARCHITECTURE",
            "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN", "SYSTEMDRIVE", "NUMBER_OF_PROCESSORS"}
    env = {k: v for k, v in os.environ.items() if k.upper() in keep}
    home = root / sid / "home"
    temp = home / "tmp"
    temp.mkdir(exist_ok=True)
    from civ2lib.config import private_path
    private_path(temp, directory=True)
    env.update(CIV2AGENT_SLOT_DIR=str(root / sid), PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1",
               TMP=str(temp), TEMP=str(temp), TSX_DISABLE_CACHE="1")
    return env


def cpu_ticks():
    dll = ctypes.WinDLL("kernel32", use_last_error=True)
    idle, kernel, user = [ctypes.c_uint64() for _ in range(3)]
    if not dll.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
        raise ctypes.WinError(ctypes.get_last_error())
    return idle.value, kernel.value + user.value


def available_ram():
    class Memory(ctypes.Structure):
        _fields_ = [("length", ctypes.c_uint32), ("load", ctypes.c_uint32),
                    ("total", ctypes.c_uint64), ("free", ctypes.c_uint64), ("rest", ctypes.c_uint64 * 5)]
    m = Memory()
    m.length = ctypes.sizeof(m)
    if not ctypes.WinDLL("kernel32", use_last_error=True).GlobalMemoryStatusEx(ctypes.byref(m)):
        raise ctypes.WinError(ctypes.get_last_error())
    return m.free


class ResourceGuard:
    """One host sample per interval, independent of the number of slots."""
    def __init__(self, args):
        self.args = args
        self.previous = None
        self.started = None

    def sample(self):
        start = time.monotonic()
        try:
            old = self.previous
            idle, total = self.previous = cpu_ticks()
            last, self.started = self.started, start
            if not old or total <= old[1] or last is None or not 0 <= start - last < MAX_AGE:
                return "starting"
            busy = 100 * (1 - (idle - old[0]) / (total - old[1]))
            if (not 0 <= busy <= self.args.max_cpu or available_ram() < self.args.reserve_mb * MIB
                    or shutil.disk_usage(self.args.root).free < self.args.disk_mb * MIB):
                return "resource_pressure"
            return None
        except OSError:
            return "offline"


@contextlib.contextmanager
def ownership(root):
    # Kernel-released on exit. A second supervisor never steals a lock.
    import msvcrt
    from civ2lib.config import private_path
    path = root / ".owner"
    private_path(path, optional=True)
    with path.open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        yield


def line(value):
    return (json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n").encode("ascii")


class HostSamples:
    """One broadcast per host tick. Never satisfy a new poll from the cache."""

    def __init__(self):
        self.changed = asyncio.Event()

    def publish(self, start, reason):
        self.start, self.reason = start, reason
        self.changed.set()
        self.changed = asyncio.Event()

    async def next(self):
        await self.changed.wait()
        return self.reason if 0 <= time.monotonic() - self.start < MAX_AGE else "offline"


async def answer_polls(proc, samples, stop):
    sequence = 0
    while not stop.is_set() and proc.returncode is None:
        try:
            data = await asyncio.wait_for(proc.stdout.readline(), 2)
        except asyncio.TimeoutError:
            continue  # Recheck shutdown even if the worker has stalled.
        if not data:
            break
        poll = json.loads(data)
        sequence += 1
        check(isinstance(poll, dict) and type(poll.get("poll")) is int and poll == {"poll": sequence},
              "网关采样序号无效")
        if stop.is_set():
            break
        reason = await samples.next()
        if stop.is_set():
            break
        proc.stdin.write(line(dict(poll=sequence, reason=reason)))
        await asyncio.wait_for(proc.stdin.drain(), 3)


async def serve_slot(args, manifest, item, stop, samples, ready):
    sid, port, root = item["id"], item["port"], args.root
    proc = None
    try:
        from civ2lib.config import private_path
        for directory in (root / sid, root / sid / "home", root / sid / "home/games", root / sid / "game"):
            private_path(directory, directory=True)
        check(slot_id(read(root / sid / "slot.json")) == sid, "槽位清单不符")
        token_file = root / (sid + ".token")
        private_path(token_file)
        token = token_file.read_text(encoding="ascii")
        check(re.fullmatch(r"[a-f0-9]{64}", token) and
              hashlib.sha256(token.encode("ascii")).hexdigest() == item["tokenSha256"], "槽位凭据不匹配")
        if stop.is_set():
            return
        proc = await asyncio.create_subprocess_exec(
            "node", "--import", "tsx", "src/pool-worker.ts", cwd=DASHBOARD,
            env=clean_env(root, sid), creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        proc.stdin.write(line(dict(admission=ADMISSION, poolId=manifest["poolId"], id=sid, host=manifest["host"],
                                   port=port, token=token, python=sys.executable)))
        message = await asyncio.wait_for(proc.stdout.readline(), 30)
        check(json.loads(message) == dict(ready=sid, port=port, admission=ADMISSION), "网关握手失败")
        ready.set()
        print(f"{sid} 已就绪，端口 {port}", flush=True)
        await answer_polls(proc, samples, stop)
    except Exception as exc:
        # Never include argv, credentials, or protocol frames in diagnostics.
        print(f"{sid} 已隔离，{type(exc).__name__}", file=sys.stderr, flush=True)
    finally:
        ready.set()
        if proc is not None:
            proc.stdin.close()
            # The worker drains only after the verified lifecycle has finished.
            # Do not terminate games or start replacement processes here.
            await proc.wait()
            if proc.returncode or not stop.is_set():
                print(f"{sid} 网关离线，需单独核对", file=sys.stderr, flush=True)


async def supervise(args, manifest):
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    samples = HostSamples()

    def wake_shutdown():
        stop.set()
        samples.publish(time.monotonic(), "offline")
    def drain(*_):
        loop.call_soon_threadsafe(wake_shutdown)
    signal.signal(signal.SIGINT, drain)
    signal.signal(signal.SIGTERM, drain)
    guard = ResourceGuard(args)
    workers = []

    async def monitor():
        last = object()
        while not stop.is_set():
            start = time.monotonic()
            reason = guard.sample()
            if not 0 <= time.monotonic() - start < MAX_AGE:
                reason = "offline"
            samples.publish(start, reason)
            if reason != last:
                print("新局准入", reason or "ready", flush=True)
                last = reason
            await asyncio.sleep(2)

    watcher = asyncio.create_task(monitor())
    watcher.add_done_callback(lambda _: wake_shutdown())
    try:
        # Charge a fresh host sample after every gateway handshake. A stale
        # green light must never authorize all remaining processes at once.
        for item in manifest["slots"]:
            while not stop.is_set():
                if await samples.next() is None:
                    break
            if stop.is_set():
                break
            ready = asyncio.Event()
            workers.append(asyncio.create_task(serve_slot(args, manifest, item, stop, samples, ready)))
            await ready.wait()
        while not stop.is_set() and any(not task.done() for task in workers):
            await asyncio.sleep(1)
        check(stop.is_set(), "没有可用的实例网关")
    finally:
        wake_shutdown()
        watcher.cancel()
        print("停止接收新局，等待各局自行完成收尾", flush=True)
        await asyncio.gather(*workers)
        with contextlib.suppress(asyncio.CancelledError):
            await watcher


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    sub = parser.add_subparsers(required=True, dest="command")
    init = sub.add_parser("init", allow_abbrev=False)
    init.add_argument("--root", required=True, type=Path)
    init.add_argument("--source", required=True, type=Path)
    init.add_argument("--size", required=True, type=int)
    init.add_argument("--host", default="127.0.0.1")
    init.add_argument("--first-port", type=int, default=4800)
    init.add_argument("--disk-mb", type=int, default=4096)
    serve = sub.add_parser("serve", allow_abbrev=False)
    serve.add_argument("--root", required=True, type=Path)
    serve.add_argument("--max-cpu", type=int, default=85)
    serve.add_argument("--reserve-mb", type=int, default=2048)
    serve.add_argument("--disk-mb", type=int, default=4096)
    args = parser.parse_args()
    check(os.name == "nt", "需要在 Windows 主机上运行")
    check("CIV2AGENT_SLOT_DIR" not in os.environ, "请在未选中任何实例的独立进程运行")
    # Do not read the production project's or user's .env on config import.
    os.environ["CIV2AGENT_SLOT_DIR"] = ""
    from civ2slot import local_dir
    if args.command == "init":
        provision(args)
    else:
        check(1 <= args.max_cpu <= 100 and min(args.reserve_mb, args.disk_mb) > 0, "资源阈值错误")
        args.root = local_dir(args.root)
        manifest = validate(read(args.root / "pool.json"))
        with ownership(args.root):
            asyncio.run(supervise(args, manifest))


if __name__ == "__main__":
    try:
        main()
    except ProfileError as exc:
        print(f"实例配置隔离失败，{exc}。未发布实例池。", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"实例池未完成，{type(exc).__name__}，请核实参数、权限、目录与各实例状态", file=sys.stderr)
        sys.exit(1)
