"""Offline writer benchmark using the same T101/800-action fixture as sync_bench.

python3.14 -B tests/bench/record_bench.py --repo "$BASE" > "$BASE/writer.json"
python3.14 -B tests/bench/record_bench.py --compare "$BASE/writer.json"
"""
import argparse
import gc
import json
import os
from pathlib import Path
import platform
from statistics import median
import sys
import tempfile
from time import perf_counter
from unittest.mock import patch

from synthetic_archive import Fixture, encode


def run(root, records, count):
    game = root / "sample"
    fixture = Fixture(game, 101, 800)
    files = {k: v for k, v in fixture.files.items() if k.startswith("executions/")}
    head, turn = "executions/head.json", f"executions/T{fixture.turn:04}.jsonl"
    lock = dict(id="sample", dir=str(game), instance_id="run", since=fixture.now())
    (root / ".active").write_bytes(encode(lock))

    # Derive a deterministic pair and expected final hash independently of
    # Records. Leave the on-disk fixture at the original head until add().
    fixture.act()
    suffix = fixture.files[turn][len(files[turn]):]
    pair = [json.loads(line) for line in suffix.splitlines()]
    if [r["kind"] for r in pair] != ["intent", "result"]:
        raise AssertionError("expected one synthetic action")
    generated = set("v id instance_id turn seq at source kind request_id prev hash".split())
    payloads = [(r["kind"], r["request_id"], {k: v for k, v in r.items() if k not in generated})
                for r in pair]

    validation = []
    validate = records.Records._validate

    def observe_validation(log, files):
        start = perf_counter()
        result = validate(log, files)
        validation.append(perf_counter() - start)
        return result

    def measure():
        for key in (turn, head):
            (game / key).write_bytes(files[key])
        gc.collect()
        validation.clear()
        start = perf_counter()
        with records.locked(game, fixture.game) as log:
            opened = perf_counter()
            validation.clear()
            for kind, rid, fields in payloads:
                log.add(kind, "mcp", fixture.turn, rid, **fields)
            added = perf_counter()
        end = perf_counter()

        # Reopen independently and verify both the complete on-disk chain
        # and the writer's view outside the measured interval.
        disk = {"executions/" + p.name: p.read_bytes() for p in (game / "executions").iterdir()}
        rows = records.record_check.ordered_rows(disk, "sample", mode="managed")
        if (disk != log.files or log.pending.exists() or rows != log.rows or rows[-2:] != pair
                or len(rows) != fixture.seq or rows[-1]["hash"] != fixture.head
                or not disk[turn].startswith(files[turn])
                or any(disk[k] != data for k, data in files.items() if k not in (turn, head))):
            raise AssertionError("write or readback diverged from fixture")
        return dict(open_ms=(opened-start)*1000, append_ms=(added-opened)*1000,
                    append_validation_ms=sum(validation)*1000, total_ms=(end-start)*1000)

    # Fix only timestamps so that the independent fixture and both versions
    # generate identical chained records. Keep the real lock, fsync and replace.
    with patch.object(records, "now", lambda: pair[0]["at"]), \
         patch.object(records.Records, "_validate", observe_validation):
        measure()
        samples = [measure() for _ in range(count)]
    return dict(
        fixture=dict(turn=fixture.turn, actions=800, execution_bytes=sum(map(len, files.values())),
                     files=len(files), initial=json.loads(files[head]), final_hash=fixture.head),
        python=sys.version.split()[0], platform=platform.system(), n=count,
        median={k: round(median(s[k] for s in samples), 3) for k in samples[0]},
        samples=[{k: round(v, 3) for k, v in s.items()} for s in samples],
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--records", type=int, choices=range(1, 21), default=5)
    parser.add_argument("--compare", type=Path)
    args = parser.parse_args()
    sys.path.insert(0, str((args.repo / "cli").resolve(strict=True)))
    # Disable .env loading at import. Use only the temporary standalone game
    # directory during measurement, even in a shell configured for a slot.
    with patch.dict(os.environ, CIV2AGENT_SLOT_DIR=""):
        from civ2lib import turn_records

    with tempfile.TemporaryDirectory(prefix="civ2-writer-") as tmp:
        root = Path(tmp).resolve()
        with patch.dict(os.environ, CIV2AGENT_GAMES_DIR=str(root)):
            os.environ.pop("CIV2AGENT_SLOT_DIR", None)
            report = run(root, turn_records, args.records)
    if args.compare:
        before = json.loads(args.compare.read_text())
        if (any(before[k] != report[k] for k in ("fixture", "n", "python", "platform"))
                or before["median"].keys() != report["median"].keys()):
            parser.error("different fixtures, sample counts or environments")
        report["comparison"] = {
            k: dict(before_ms=old, after_ms=report["median"][k],
                    reduction_pct=round(100 * (1 - report["median"][k] / old), 2))
            for k, old in before["median"].items()
        }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
