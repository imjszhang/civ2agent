"""Deterministic managed v2 fixture. Contains no playable game or private data."""
from datetime import datetime, timedelta
import gzip
from hashlib import sha256, shake_256
import json


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()


def digest(data):
    return sha256(data).hexdigest()


def board(turn):
    units = [dict(id=i+1, index=i, x=2*i, y=0, type=0, name="unit", role=None,
                  moves_left=1, orders=0, hp_lost=None, veteran=False, att=0,
                  home=None, **{"def":1}) for i in range(1+turn//10)]
    tiles = [dict(x=2*(i%40)+(i//40)%2, y=i//40, t=i%11, f=(i*6)%254)
             for i in range(48+3*turn)]
    return dict(ok=True, in_game=True, player_view=1, game_pid=4242, turn=turn,
                year=turn*10-4000, human=1, difficulty=5, human_turn=True, active_unit=0,
                desktop_paused=False, background=True, move_unit=3, dialog=None, dialog_id=None,
                city_window=None, tax_window=None, notice=None, cities=[], units=units,
                foreign_units=[], foreign_cities=[], diplomacy=[], tiles=tiles,
                reports=dict(score=None, demographics=None, finance=None, city_management=None),
                civ=dict(name="Example", leader="Synthetic", title="Test", gold=10, tax_rate=4,
                         science_rate=6, lux_rate=0, government=1, research=0, research_name="test",
                         beakers=0, research_cost=10, future_techs=0, techs=[], tech_names=[]))


class Fixture:
    def __init__(self, root, turn, actions):
        self.root = root
        self.files = {}
        self.changed = set()
        self.seq = self.actions = 0
        self.head = ""
        self.turn = 1
        self.game = dict(id="sample", title="Synthetic", instance_id="run", game_pid=4242,
                         created=self.now(), status="active", turn_records=2, lifecycle=1,
                         record_mode="managed", save_receipts={})
        self.put("spec.json", encode(dict(start="new")))
        self.checkpoint()
        if actions < turn-1 or turn < 1 or (turn == 1 and actions):
            raise ValueError("not enough actions for timeline")
        # Exactly 'actions' requests through the last arrival, distributed
        # across the preceding turns. Each advancement is itself one request.
        for n in range(1, turn):
            while self.actions+1 < actions*n//(turn-1):
                self.act()
            self.act(advance=True)
        self.flush()

    def now(self):
        return (datetime(2026,1,1)+timedelta(seconds=self.actions)).isoformat()

    def put(self, path, data, *, append=False):
        self.files[path] = (self.files.get(path, b"") if append else b"")+data
        self.changed.add(path)

    def flush(self):
        self.game.update(updated=self.now())
        self.put("session.json", encode(self.game))
        self.put("executions/head.json", encode(dict(seq=self.seq, hash=self.head)))
        for name in sorted(self.changed):
            path = self.root/name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(self.files[name])
        self.changed.clear()

    def checkpoint(self, *, pause=False):
        # 96 KiB per simulated save, with 16 KiB of distinct high-entropy
        # bytes and 80 KiB of sparse/repetitive storage. Not a native SAV.
        t = self.turn
        tag = ("P" if pause else "T")+f"{t:04}"
        name = tag+".SAV"
        save = shake_256(tag.encode()).digest(16*1024)+bytes(80*1024)
        self.put("saves/"+name, save)
        self.game["save_receipts"][name] = dict(bytes=len(save), sha256=digest(save))
        self.game.update(turn=t, saved_turn=t, saved_seq=self.seq, saved_hash=self.head, latest_save=name)
        frame = encode(board(t))
        packed = gzip.compress(frame, mtime=0)
        if pause:
            path = "pauses/"+"a"*32+".json.gz"
            self.put(path, packed)
            self.game.update(status="paused", restored_instance="run",
                pause=dict(turn=t, seq=self.seq, hash=self.head, instance_id="run",
                           save=name, snapshot=path, sha256=digest(packed)))
        else:
            self.put("turns.jsonl", encode(dict(turn=t, save=name))+b"\n", append=True)
            if t == 1 or t%10 == 0:
                self.put(f"snapshots/{tag}.json", frame)
            else:
                self.put(f"snapshots/{tag}.json.gz", packed)

    def row(self, kind, **fields):
        self.seq += 1
        row = dict(id="sample", instance_id="run", v=2, turn=self.turn, seq=self.seq,
                   kind=kind, request_id=f"action-{self.actions}", at=self.now(),
                   source="mcp", prev=self.head, **fields)
        row["hash"] = self.head = digest(json.dumps(row, sort_keys=True, separators=(",", ":")).encode())
        self.put(f"executions/T{self.turn:04}.jsonl", encode(row)+b"\n", append=True)

    def act(self, *, advance=False):
        self.actions += 1
        rid = f"action-{self.actions}"
        command = "end-turn" if advance else "move"
        args = {} if advance else dict(unit=0, x=self.actions%10*2, y=0)
        key = digest(("run:"+rid).encode())[:32]
        payload = dict(args, id="sample", instance_id="run", turn=self.turn)
        self.row("intent", command=command, args=args, context={},
                 action_digest=digest(encode(["mcp", command, dict(sorted(payload.items()))])),
                 **({"turn_key":key} if advance else {}))
        result = dict(command=command, ok=True, raw_ok=True, dispatched=True, effect="applied",
                      action_applied=True, acknowledgement=False, turn_before=self.turn,
                      turn_after=self.turn+int(advance), turn_advanced=advance,
                      requires_response=False, dialog_id=None)
        self.row("result", **result)
        if advance:
            self.turn += 1
            proof = dict(origin=rid, turn_key=key, game_pid=4242, from_turn=self.turn-1,
                         turn=self.turn, arrived=True, ready=True, input="enter", confirmations=0)
            self.row("arrival", from_turn=self.turn-1, turn_proof=proof)
            self.checkpoint()
        entry = dict(session_id="sample", instance_id="run", request_id=rid, command=command,
                     at=self.now(), request=args, response=dict(result, record_seq=self.seq))
        self.put("log.jsonl", encode(entry)+b"\n", append=True)

    def payload(self, phase):
        return dict(id="sample", record_mode="managed", phase=phase, title="Synthetic",
                    turn=self.turn, sequence=self.seq)
