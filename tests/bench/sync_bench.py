"""Offline pack/sync benchmark. Starts an ephemeral IPv4 loopback server only."""
import argparse
from collections import Counter
from contextlib import contextmanager, ExitStack
import inspect
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter
from unittest.mock import patch

from synthetic_archive import Fixture, digest, encode

HERE = Path(__file__).resolve().parent
CASES = ((6, 20), (101, 400), (101, 800))


def check(ok, message):
    if not ok:
        raise AssertionError(message)


@contextmanager
def server(repo, game):
    env = {k: os.environ[k] for k in ("PATH", "TMPDIR", "SystemRoot") if k in os.environ}
    command = ["node", "--import", "tsx", str(HERE / "pack_server.mjs"), str(game)]
    with subprocess.Popen(command, env=env, cwd=repo / "dashboard", stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as process:
        try:
            port = json.loads(process.stdout.readline())["port"]

            def drain():
                print("take", file=process.stdin, flush=True)
                return json.loads(process.stdout.readline())

            yield f"http://127.0.0.1:{port}", drain
        finally:
            process.stdin.close()
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=5)


@contextmanager
def reader(repo, lifecycle, url, local, cached, client):
    if not client:
        options = dict(cache=lifecycle.archive.SyncCache()) if cached else {}
        yield lambda payload: lifecycle.sync(url, "synthetic-sync", payload, local, "loopback", **options)
        return
    credential = local.parent / "mock-credential"
    credential.write_text("synthetic-sync")
    command = ["node", str(HERE/"client_pipe.mjs"), url, str(local), str(credential)]
    with subprocess.Popen(command, cwd=repo, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as process:
        try:
            check(process.stdout.readline() == "ready\n", "client startup failed")
            def sync(payload):
                print(json.dumps(payload), file=process.stdin, flush=True)
                return json.loads(process.stdout.readline())
            yield sync
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                raise


@contextmanager
def profile(archive):
    # Exclusive wall time within each named Python function. Server-side
    # packing is inside the fetch wait and must not be summed a second time.
    elapsed = Counter()
    stack = []

    def instrument(fn, key):
        def measured(*args, **kwargs):
            stack.append(0)
            start = perf_counter()
            try:
                return fn(*args, **kwargs)
            finally:
                cost = (perf_counter() - start) * 1000
                elapsed[key] += cost - stack.pop()
                if stack:
                    stack[-1] += cost
        return measured

    with ExitStack() as ctx:
        for key in ("fetch", "unpack", "read_version", "_inspect", "_inspect_prefix",
                    "_apply_delta", "_delta_request", "manifest", "_store_version_file"):
            if hasattr(archive, key):
                ctx.enter_context(patch.object(archive, key, instrument(getattr(archive, key), key)))
        yield elapsed


def span(values):
    return dict(median=round(median(values), 3), low=round(min(values), 3), high=round(max(values), 3))


def summarize(samples):
    keys = set().union(*(v.keys() for v in samples)) - {"delta_request", "delta_response", "digest"}
    return dict(
        n=len(samples),
        delta_requests=sum(v["delta_request"] for v in samples),
        delta_responses=sum(v["delta_response"] for v in samples),
        **{k: span([v.get(k, 0) for v in samples]) for k in sorted(keys)},
    )


def change(old_ms, new_ms, old_bytes, new_bytes):
    return dict(
        before_ms=round(old_ms, 3), after_ms=round(new_ms, 3),
        speedup=round(old_ms / new_ms, 2),
        before_bytes=old_bytes, after_bytes=new_bytes,
        reduction_pct=round((1 - new_bytes / old_bytes) * 100, 2),
    )


def compare(before, after):
    """Reject mismatched histories even when the action counts happen to match."""
    check(before["fixture"] == after["fixture"], "different fixtures")
    check(before.get("client", False) == after.get("client", False), "different client paths")
    check(("replay" in before) == ("replay" in after), "different benchmark modes")
    if "replay" in after:
        old, new = before["replay"], after["replay"]
        check(old["cold"]["digest"] == new["cold"]["digest"] and
              old["final_digest"] == new["final_digest"], "unequal replay archives")
        timelines = [[(s["action"], s["turn"], s["phase"], s["source_bytes"]) for s in c["steps"]]
                     for c in (old, new)]
        check(timelines[0] == timelines[1], "different replay timelines")
        return change(old["sync_ms"], new["sync_ms"], old["body_bytes"], new["body_bytes"])
    changes = []
    for current in after["cases"]:
        case = dict(turn=current["turn"], actions=current["actions"])
        matches = [old for old in before["cases"] if all(old[k] == v for k, v in case.items())]
        check(len(matches) == 1, "no unique matching baseline")
        original, = matches
        for phase in ("cold", "record", "checkpoint", "final"):
            first, last = [c["hot_samples"] if phase == "record" else [c[phase]]
                           for c in (original, current)]
            check([s["digest"] for s in first] == [s["digest"] for s in last],
                  f"unequal {phase} archives or sample counts")
            old_ms, new_ms = [median(r["wall_ms"] for r in samples) for samples in (first, last)]
            old_b, new_b = [median(r["body_bytes"] for r in samples) for samples in (first, last)]
            case[phase] = change(old_ms, new_ms, old_b, new_b)
        changes.append(case)
    return changes


def run_case(repo, lifecycle, turn, actions, count, cached, *, replay=False, client=False):
    archive = lifecycle.archive
    with tempfile.TemporaryDirectory(prefix="civ2-synthetic-") as tmp:
        root = Path(tmp).resolve()
        game, local = root/"games"/"sample", root/"client"
        f = Fixture(game,turn,actions)
        with (server(repo,game) as (url,drain), profile(archive) as costs,
              reader(repo, lifecycle, url, local, cached, client) as sync):
            def sample(phase, *, readback=True):
                f.flush()
                costs.clear()
                start = perf_counter()
                receipt = sync(f.payload(phase))
                total = 1000*(perf_counter()-start)
                breakdown = dict(costs, residual=total-sum(costs.values()))
                replies = drain()
                check(len(replies)==1, "unexpected fallback or retry")
                item, = replies
                check(receipt["turn"]==f.turn and receipt["executions"]["seq"]==f.seq and
                      receipt["executions"]["hash"]==f.head and receipt["files"]==len(f.files)
                      and receipt["status"]==f.game["status"], "wrong sync receipt")
                check(item["delta_response"] == (cached and phase in ("record", "checkpoint")),
                      "unexpected transfer mode")
                result = dict(wall_ms=total, body_bytes=item["upload_bytes"] + item["download_bytes"],
                              source_bytes=sum(map(len, f.files.values())), files=len(f.files), **item,
                              **{k+"_ms": v for k, v in breakdown.items()})
                if not readback:
                    return result
                # Independently reopen the entire archive, not the session
                # cache. This verification is timed outside the sync interval.
                start = perf_counter()
                meta, files = archive.read_version(local, "sample")
                verify = 1000*(perf_counter()-start)
                check(files == f.files and meta["retained"] == [], "reconstruction differs from source")
                check(meta["files"] == archive.manifest(files), "bad published inventory")
                fingerprints = {p: v[1] for p, v in sorted(meta["files"].items())}
                return dict(result, full_readback_ms=verify, digest=digest(encode(fingerprints)))

            cold = sample("start_game")
            check(not cold["delta_request"], "first sync was not a full transfer")
            records, checkpoints, steps = [], [], []
            for n in range(1, count+1):
                advance = replay and n % 8 == 0
                f.act(advance=advance)
                phase = "checkpoint" if advance else "record"
                item = sample(phase, readback=not replay)
                (checkpoints if advance else records).append(item)
                if replay:
                    steps.append(dict(item, action=n, turn=f.turn, phase=phase))
                    if n % 80 == 0:
                        print(f"{n}/{count}: {sum(s['wall_ms'] for s in steps)/1000:.2f}s sync",
                              file=sys.stderr, flush=True)
            if not replay:
                f.act(advance=True)
                cp = sample("checkpoint")
            f.checkpoint(pause=True)
            final = sample("final")
            check(not final["delta_request"], "final verification requires a full transfer")
            start = perf_counter()
            check(archive.verify(local,"sample")["executions"]["hash"]==f.head,
                  "final archive verification failed")
            final_verify_ms = 1000 * (perf_counter() - start)
            if replay:
                all_syncs = [cold, *steps, final]
                return dict(turn=f.turn, actions=count, cold=cold, record=summarize(records),
                            checkpoint=summarize(checkpoints), final=final, steps=steps,
                            sync_ms=sum(s["wall_ms"] for s in all_syncs),
                            hot_ms=sum(s["wall_ms"] for s in steps),
                            body_bytes=sum(s["body_bytes"] for s in all_syncs),
                            final_verify_ms=final_verify_ms, final_digest=final["digest"])
            return dict(turn=turn, actions=actions, cold=cold, record=summarize(records),
                        hot_samples=records, checkpoint=cp, final=final,
                        verified_phases=len(records)+3,
                        final_verify_ms=final_verify_ms, final_digest=final["digest"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=HERE.parents[1])
    parser.add_argument("--records", type=int, choices=range(1, 21), help="hot records per case (default 5)")
    parser.add_argument("--actions", type=int, choices=[a for _, a in CASES])
    parser.add_argument("--uncached", action="store_true")
    parser.add_argument("--client", action="store_true", help="measure real Node client and Python worker")
    parser.add_argument("--compare", type=Path, help="also compare matching cases from a baseline JSON")
    parser.add_argument("--replay", type=int, metavar="N", help="replay N actions (8 per turn)")
    args = parser.parse_args()
    if args.client and args.uncached:
        parser.error("--client uses the native client cache policy")
    if args.replay is not None and (args.replay not in range(8, 801, 8) or args.actions or args.records):
        parser.error("--replay requires a multiple of 8 in [8,800] without --actions or --records")
    baseline = json.loads(args.compare.read_text()) if args.compare else None
    repo = args.repo.resolve(strict=True)
    sys.path.insert(0, str(repo / "cli"))
    import civ2lifecycle as lifecycle
    cache = not args.uncached and "cache" in inspect.signature(lifecycle.sync).parameters
    report = dict(cached=cache, fixture="synthetic-v1", python=sys.version.split()[0], client=args.client)
    if args.replay:
        report["replay"] = run_case(repo, lifecycle, 1, 0, args.replay, cache, replay=True, client=args.client)
    else:
        report["cases"] = [run_case(repo, lifecycle, t, a, args.records or 5, cache, client=args.client)
                           for t, a in CASES if not args.actions or a == args.actions]
    if args.compare:
        report["comparison"] = compare(baseline, report)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
