#!/usr/bin/env python3
"""Agent-owned games of Civilization II, each in its own folder.

A game folder (games/<id>/, not in git) keeps everything about one game: the
user's request and the settings chosen at the start, the agent's notes, every
command it ran, a line per turn, state snapshots and the saves. Any game can be
resumed from its folder.

    civ2session.py new --spec spec.json [--title T] [--request TEXT] [--guide jin-yuan]
    civ2session.py new --request TEXT [--guide jin-yuan]   # the agent writes spec.json, then: setup
    civ2session.py setup DIR
    civ2session.py checkpoint                  # once a turn, by the agent
    civ2session.py resume DIR [--guide jin-yuan]
    civ2session.py close [--expected-dir DIR] [--status paused|ended] [--keep-running]
    civ2session.py status [DIR | --recovery]
    civ2session.py list

Like civ2ctl.py, every call prints one JSON line with "ok". Everything in the
game is done through civ2ctl's player actions; the settings are chosen in the
game's own start dialogs and saving goes through its menu, so the screen shows
it all. The user's files in the game folder (saves, CIV2.DAT, HALLFAME.DAT)
are backed up before a game starts and put back when it closes.
"""
import argparse
import json
import shutil
import sys
from contextlib import contextmanager
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

sys.path.insert(0, str(Path(__file__).resolve().parent))

from civ2lib.config import active_session, games_dir
from civ2lib.dialogs import game_pid, game_running, load_game, quit_game, to_main_menu
from civ2lib.pipe import exit_code, fail, transact
from civ2lib.registry import (
    GUIDE_REGISTRY, PLAYBOOK, chosen_guide, chosen_rule, identity, identity_of, guide_record, load_guides, load_rules,
    place_guide, place_rules, read_spec, rule_record, rule_state, same_identity, use_rule, write_brief,
    write_rule_text,
)
from civ2lib.saves import archive_strategy, backup, check_same_game, checkpoint, note_game_over, prune, reconcile
from civ2lib.screen import (
    NOTES_SEED, city_names, diplomacy_text, government_text, live_screen, rate_text,
    saved_screen_lines, screen_lines, year_text,
)
from civ2lib.setup_flow import after_start, autosave_prefix, check_spec, drive_setup, ensure_menu, pick
from civ2lib.store import (
    SessionError, append_jsonl, live_lock, load, lock_path, new_id, now, read_jsonl,
    require_active, save, session_dir, started, take_lock, write_json,
)

def cmd_new(args):
    if args.spec is None and not args.request:
        raise SessionError("usage", "new 需要 --spec 或 --request")
    guide = chosen_guide(args.guide)
    rule = chosen_rule(args.rule)
    spec = read_spec(args.spec) if args.spec is not None else None
    if spec is not None:
        check_spec(spec)
    active = live_lock()
    if active:
        raise SessionError("illegal", f"游戏局 {active.get('id')} 还在进行，先 close")
    title = args.title or (spec or {}).get("title") or (args.request or "")[:30] or "文明 II"
    sid = new_id(args.id or (spec or {}).get("id"))
    path = games_dir() / sid
    path.mkdir(parents=True, exist_ok=False)
    (path / "saves").mkdir()
    (path / "agent").mkdir()
    (path / "agent" / "notes.md").write_text(NOTES_SEED, encoding="utf-8")
    session = {"id": sid, "title": title, "created": now(), "updated": now(), "status": "setup",
               "request": args.request, "spec": spec, "setup": [], "identity": None, "prefix": None,
               "redirected": False, "saves": [], "turn": None, "year": None, "latest_save": None,
               "segments": 0, "exe_hash": None, "guide": guide, "rule": rule}
    save(path, session)
    write_brief(path, session)
    place_guide(path / "agent", session)
    if rule:
        shutil.copy2(rule_record(rule)["path"], path / "agent" / "rule.md")
    if spec is None:
        return {"ok": True, "dir": str(path), "id": sid, "status": "setup",
                "next": f"按用户的要求写 {path / 'spec.json'}，再运行 civ2session.py setup {path}"}
    write_json(path / "spec.json", spec)
    return setup(path)


@contextmanager
def report_active_on_error(path):
    """Only failures after taking this match's lock can ask the caller to close it."""
    try:
        yield
    except Exception as exc:
        active = active_session()
        if not active or Path(active["dir"]).resolve() != path.resolve():
            raise
        if isinstance(exc, SessionError):
            exc.response.update(dir=str(path), active=True)
            raise
        raise SessionError("cli_fault", f"{type(exc).__name__}: {exc}", dir=str(path), active=True) from exc


def setup(path):
    """Start the game by spec.json. Run again after answering a start dialog
    the spec did not cover: it goes on from the dialog on screen."""
    session = load(path)
    if session["status"] not in ("setup", "starting", "failed"):
        raise SessionError("illegal", f"这局的状态是 {session['status']}，不能再开局；继续玩用 resume")
    spec_file = path / "spec.json"
    if not spec_file.is_file():
        raise SessionError("usage", f"没有 {spec_file}")
    spec = read_spec(str(spec_file))
    check_spec(spec)
    active = live_lock()
    own = bool(active and Path(active["dir"]).resolve() == path)
    if active and not own:
        raise SessionError("illegal", f"游戏局 {active.get('id')} 还在进行，先 close")
    status = transact({"op": "hello"}, connect_s=2)
    if status.get("error") == "timeout":
        status = transact({"op": "hello"}, connect_s=10)
        if status.get("error") == "timeout":
            raise SessionError("timeout", status.get("reason", "游戏在运行，但一直没有回答"), status=status)
    if not own and status.get("ok") and status.get("in_game"):
        raise SessionError("illegal", "游戏里正在进行另一局；先保存并离开那一局")
    if status.get("error") in ("version_mismatch", "unsupported_limits", "protocol_mismatch"):
        raise SessionError(status["error"], status.get("reason", "游戏和 civ2agent 不匹配"), status=status)
    steps = list(session.get("setup") or []) if own else []
    if not own:
        take_lock(path, session)
    with report_active_on_error(path):
        session.update(spec=spec, status="starting", updated=now())
        save(path, session)
        write_brief(path, session)
        try:
            files = None if own else backup(path)
            if not own or status.get("error") == "not_connected":
                ensure_menu()
                status = transact({"op": "hello"}, connect_s=10)
            if not status.get("in_game"):
                drive_setup(spec, steps)
            waiting = after_start(steps)
            who = identity()
            session.update(setup=steps, identity=who, prefix=autosave_prefix(who.get("leader")), status="active",
                           exe_hash=transact({"op": "hello"}).get("exe_hash"), game_pid=game_pid(), updated=now())
            save(path, session)
        except Exception as exc:
            reason = exc.response.get("reason") if isinstance(exc, SessionError) else f"{type(exc).__name__}: {exc}"
            session.update(status="failed", setup=steps, error=reason, updated=now())
            save(path, session)
            if isinstance(exc, SessionError):
                exc.response.update(status="failed",
                                    next=f"用 civ2py respond 回答屏幕上的对话框，再运行 setup {path} 接着开局；"
                                         "放弃这局用 civ2session.py close")
            raise
        result = {"ok": True, "dir": str(path), "id": session["id"], "status": "active", "identity": who,
                  "setup": steps, "backup": files}
        if waiting:
            result["dialog"] = waiting
            result["next"] = "回答这个对话框，再运行 civ2session.py checkpoint"
        else:
            result["checkpoint"] = checkpoint(path, session)
        return result


def cmd_setup(args):
    return setup(session_dir(args.dir))


def same_game(session):
    return same_identity(identity(), session.get("identity") or {})


def load_latest(path):
    """The newest save of this game that the game reads back."""
    saves = sorted((p for p in (path / "saves").glob("*.SAV") if not p.name.startswith("root-")),
                   key=lambda p: p.stat().st_mtime, reverse=True)
    # Archive extraction times do not represent game progress.
    latest = load(path).get("latest_save")
    saves.sort(key=lambda candidate: candidate.name != latest)
    last = None
    for candidate in saves[:3]:
        last = load_game(candidate)
        if last.get("ok"):
            return last
        to_main_menu(20)
    raise SessionError("game_fault", "这局没有读得进来的存档", last=last)

def cmd_resume(args):
    if args.guide:
        chosen_guide(args.guide)
    if args.rule:
        chosen_rule(args.rule)
    path = session_dir(args.dir)
    session = load(path)
    if session.get("review_only"):
        raise SessionError("illegal", "复盘包无法续玩")
    if session["status"] in ("setup", "starting", "failed"):
        raise SessionError("illegal", "这局还没开局成功；用 setup")
    if session["status"] == "ended":
        reason = (session.get("end") or {}).get("reason")
        raise SessionError("illegal", "这局已经结束" + (f"：{reason}" if reason else ""))
    active = live_lock()
    if active and Path(active["dir"]).resolve() != path:
        raise SessionError("illegal", f"游戏局 {active.get('id')} 还在进行，先 close")
    if args.guide:
        shutil.copy2(guide_record(args.guide)["path"], path / "agent" / "guide.md")
        session.update(guide=args.guide, updated=now())
        save(path, session)
        write_brief(path, session)
    if args.rule:
        use_rule(path, session, args.rule)
        session = load(path)
    status = transact({"op": "hello"}, connect_s=2)
    attached = bool(status.get("ok") and status.get("in_game"))
    if attached and (not session.get("identity") or not same_game(session)):
        raise SessionError("illegal", "游戏里正在进行另一局；先保存并离开那一局")
    files = None if active else backup(path)  # still locked: the files were never put back
    take_lock(path, session)
    with report_active_on_error(path):
        session.update(status="active", updated=now())
        save(path, session)
        loaded = None
        if not attached:
            ensure_menu()
            loaded = load_latest(path)
            if not same_game(session):
                raise SessionError("game_fault", "读进来的不是这一局", identity=identity())
        state = transact({"op": "snapshot"}, connect_s=10)
        if not state.get("ok"):
            raise SessionError(state.get("error", "game_fault"), state.get("reason", "续玩时读不到局面"))
        if not state.get("in_game"):
            raise SessionError("not_in_game", "续玩时游戏不在对局中")
        turn = state.get("turn")
        if type(turn) is not int or turn < 0:
            raise SessionError("game_fault", "续玩时无法确认当前回合")
        if not session.get("identity") and not attached:
            session["identity"] = identity_of(state)
            session["prefix"] = autosave_prefix(session["identity"].get("leader"))
        check_same_game(session, state)
        session.update(turn=turn, year=state.get("year"), game_pid=game_pid() or session.get("game_pid"),
                       updated=now())
        save(path, session)
        return {"ok": True, "dir": str(path), "id": session["id"], "turn": turn, "year": state.get("year"),
                "attached": attached, "loaded": (loaded or {}).get("file"), "backup": files, "dialog": state.get("dialog")}


def cmd_checkpoint(args):
    path, session = require_active()
    return dict(checkpoint(path, session), dir=str(path))


def locked_session(active, path):
    """Do not use a misplaced or mismatched lock to authorize a file restore."""
    if path.parent != games_dir().resolve() or path.name != active.get("id"):
        raise SessionError("wrong_game", "进行中的游戏局与锁定目录不符")
    session = load(path)
    if session.get("id") != active["id"]:
        raise SessionError("wrong_game", "游戏局记录与锁不符")
    return session


def cmd_close(args):
    active = active_session()
    if not active:
        raise SessionError("illegal", "没有进行中的游戏局")
    path = Path(active["dir"]).resolve()
    if args.expected_dir is not None and path != Path(args.expected_dir).resolve():
        raise SessionError("illegal", "进行中的游戏局不是指定的这一局，拒绝收尾")

    def check_lock():
        if active_session() != active:
            raise SessionError("illegal", "收尾时游戏局的锁已变更，停止收尾")

    def running():
        state = game_running()
        if state is None:
            raise SessionError("game_fault", "无法确认游戏进程，停止收尾")
        return state

    session = locked_session(active, path)
    result = {"ok": True, "id": session["id"], "dir": str(path)}
    if running():
        status = transact({"op": "hello"}, connect_s=3)
        if not status.get("ok") or not isinstance(status.get("in_game"), bool):
            raise SessionError("game_fault", "无法确认游戏里的对局，停止收尾")
        if args.expected_dir is not None and status["in_game"] and not session.get("identity"):
            raise SessionError("illegal", "这局尚未记录文明和领袖，无法确认游戏中的对局，停止收尾")
        if status.get("ok") and status.get("in_game") and session.get("identity") and not same_game(session):
            raise SessionError("illegal", "游戏里正在进行的不是这一局，不会存它也不会退出它；先离开那一局再 close")
        if status.get("ok") and status.get("in_game"):
            # Messages with only OK (a beginner's tip after loading) are read
            # and closed, as a player leaving would; a choice stops close.
            check_lock()
            dismissed = []
            after_start(dismissed, settle_s=10)
            if dismissed:
                result["dismissed"] = dismissed
            check_lock()
            try:
                result["checkpoint"] = checkpoint(path, session)
                session = load(path)
            except SessionError as exc:
                if exc.response["error"] == "wrong_game":
                    raise
                result["warning"] = "这回合没有存上：" + exc.response.get("reason", "")
        if not args.keep_running:
            check_lock()
            result["quit"] = quit_game(exit_program=True)
    if not args.keep_running and running():
        raise SessionError("illegal", "游戏没有退出，用户的文件没有恢复，锁也还在；回答游戏里的对话框后再 close",
                           result=result)
    check_lock()
    locked_session(active, path)
    result["files"] = reconcile(path, session, restore_dat=not args.keep_running)
    check_lock()
    # A game that never got going stays as it was, so setup can start it later.
    # One that is over stays ended.
    got_going = session["status"] not in ("setup", "starting", "failed")
    final = "ended" if session["status"] == "ended" else args.status if got_going else "failed"
    session.update(status=final, closed=now(), updated=now())
    save(path, session)
    check_lock()
    lock_path().unlink()
    return result


def recovery_status():
    """Read the active match without dropping stale locks or assuming a broken pipe means exit."""
    def read_lock():
        try:
            lock = json.loads(lock_path().read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except (OSError, ValueError) as exc:
            raise SessionError("game_fault", "无法读取游戏局的锁") from exc
        if not isinstance(lock, dict) or not isinstance(lock.get("dir"), str) or not lock["dir"]:
            raise SessionError("game_fault", "游戏局的锁格式错误")
        return lock

    active = read_lock()
    session = locked_session(active, Path(active["dir"]).resolve()) if active else {}
    hello = transact({"op": "hello"}, connect_s=2)
    if active and hello.get("ok") and isinstance(hello.get("in_game"), bool):
        game = {"running": True, "in_game": hello["in_game"]}
    elif hello.get("error") == "not_connected" and game_running() is False:
        game = {"running": False, "in_game": False, "process_exited": True}
    else:
        raise SessionError("not_connected", "游戏仍在运行或无法确认现场，保持暂停")
    if read_lock() != active:
        raise SessionError("wrong_game", "核对时游戏局的锁已变更")
    return {"ok": True, "active": bool(active), "game": game,
            "session": {key: session.get(key) for key in ("id", "turn", "identity")} if active else None}


def cmd_status(args):
    if args.recovery:
        return recovery_status()
    active = active_session()
    if args.dir:
        path = session_dir(args.dir)
    elif active:
        path = Path(active["dir"]).resolve()
    else:
        raise SessionError("illegal", "没有进行中的游戏局；给出目录")
    is_active = bool(active and Path(active["dir"]).resolve() == path)
    result = {"ok": True, "dir": str(path), "active": is_active, "session": load(path),
              "recent_turns": read_jsonl(path / "turns.jsonl")[-5:]}
    if is_active:
        hello = transact({"op": "hello"}, connect_s=2)
        result["game"] = {"running": hello.get("error") != "not_connected", "in_game": hello.get("in_game"),
                          "dialog_open": hello.get("dialog_open")}
    return result


def cmd_list(args):
    active = active_session()
    root = games_dir()
    games = []
    for folder in sorted(root.iterdir()) if root.is_dir() else []:
        try:
            s = load(folder)
        except (OSError, ValueError):
            continue
        games.append({"review_only": bool(s.get("review_only")), "id": s.get("id"), "title": s.get("title"), "status": s.get("status"), "turn": s.get("turn"),
                      "year": s.get("year"), "civ": (s.get("identity") or {}).get("civ"), "dir": str(folder),
                      "active": bool(active and Path(active["dir"]).resolve() == folder.resolve())})
    return {"ok": True, "games": games}


def cmd_context(args):
    """The agent's folder for one stretch of play: the playbook, the
    brief, and context.md with where the game stands and this stretch's goal."""
    path = session_dir(args.dir)
    session = load(path)
    lock = active_session()
    status = None
    if lock and Path(lock["dir"]).resolve() == path and started(session) and session["status"] != "ended":
        status = transact({"op": "hello"}, connect_s=2)
        note_game_over(path, session, status)
    agent = path / "agent"
    agent.mkdir(exist_ok=True)
    if PLAYBOOK.is_file():
        shutil.copy2(PLAYBOOK, agent / "playbook.md")
    place_guide(agent, session)
    place_rules(agent, session)
    shutil.copy2(path / "brief.md", agent / "brief.md")
    if not (agent / "notes.md").exists():
        (agent / "notes.md").write_text(NOTES_SEED, encoding="utf-8")
    who = session.get("identity") or {}
    lines = ["# 这一段", "", args.goal or "继续玩。", "", "# 这一局", "",
             f"- 目录：{path}", f"- 状态：{session['status']}",
             f"- 文明：{who.get('civ') or '-'}，领袖：{who.get('leader') or '-'}，难度：{who.get('difficulty', '-')}",
             f"- 现在：第 {session.get('turn') or '-'} 回合，{year_text(session.get('year'))}",
             f"- 最近的存档：{session.get('latest_save') or '-'}", ""]
    if session["status"] == "failed" and session.get("error"):
        lines[-1:-1] = [f"- 开局停在：{session['error']}"]
    if session["status"] == "ended" and session.get("end"):
        lines[-1:-1] = [f"- 结局：{session['end'].get('reason')}"]
    recent = read_jsonl(path / "turns.jsonl")[-8:]
    shown = live_screen(status)
    lines += screen_lines(shown) if shown else saved_screen_lines(recent[-1] if recent else None)
    if recent:
        lines += ["# 最近几回合", "",
                  "| 回合 | 年份 | 金币 | 税/科/奢 | 政体 | 研究 | 单位 | 城市 |",
                  "|---|---|---|---|---|---|---|---|"]
        for t in recent:
            rates = f"{rate_text(t.get('tax'))}/{rate_text(t.get('science'))}/{rate_text(t.get('lux'))}"
            lines.append(f"| {t.get('turn')} | {year_text(t.get('year'))} | {t.get('gold')} | {rates} | "
                         f"{government_text(t.get('government'))} | {t.get('research') or '-'} | "
                         f"{t.get('units') if t.get('units') is not None else '-'} | {city_names(t.get('cities'))} |")
        lines.append("")
        if shown and recent[-1].get("diplomacy"):
            lines += ["存档时外交：" + "；".join(diplomacy_text(row) for row in recent[-1]["diplomacy"]), ""]
    runs = read_jsonl(path / "runs.jsonl")[-3:]
    if runs:
        lines += ["# 前几段", ""]
        for r in runs:
            lines.append(f"- 第 {r.get('segment')} 段（{r.get('target')}）：{r.get('status')}，"
                         f"回合 {r.get('turn_before')} → {r.get('turn_after')}。{(r.get('summary') or '').strip()[:200]}")
        lines.append("")
    (agent / "context.md").write_text("\n".join(lines), encoding="utf-8")
    return {"ok": True, "dir": str(path), "workspace": str(agent), "status": session["status"],
            "turn": session.get("turn"), "year": session.get("year"), "segments": session.get("segments", 0)}


def cmd_record_run(args):
    path = session_dir(args.dir)
    record = json.loads(args.json)
    if not isinstance(record, dict):
        raise SessionError("usage", "record-run 的参数必须是 JSON 对象")
    session = load(path)
    record.setdefault("time", now())
    append_jsonl(path / "runs.jsonl", record)
    session["segments"] = session.get("segments", 0) + 1
    session["last_run"] = {k: record.get(k) for k in ("segment", "target", "status", "turn_after")}
    session["updated"] = now()
    save(path, session)
    return {"ok": True, "segments": session["segments"]}


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise SessionError("usage", message)


def cmd_rules(_args):
    rules = load_rules()
    return {"ok": True, "rules": [
        {"name": name, "title": item["title"], "file": item["file"]} for name, item in rules.items()
    ]}


def cmd_rule(args):
    """Read or replace this game's rule.md. Replacing keeps the previous text."""
    path = session_dir(args.dir) if args.dir else None
    if path is None:
        active = active_session()
        if not active:
            raise SessionError("usage", "没有正在进行的局")
        path = Path(active["dir"])
    session = load(path)
    if args.use:
        return use_rule(path, session, args.use)
    if args.file or args.text == "-":
        text = sys.stdin.read() if args.text == "-" else Path(args.file).read_text(encoding="utf-8")
        written = write_rule_text(path, text)
        session = load(path)
        session["updated"] = now()
        save(path, session)
        state = rule_state(path, session)
        state.update(changed=written["changed"], archived=written["archived"])
        return state
    version = None
    if args.version:
        try:
            version = int(args.version)
        except ValueError:
            raise SessionError("usage", "版本须是数字")
    return rule_state(path, session, version)


def cmd_guides(_args):
    """Registered guides whose markdown is on disk; only those can be chosen."""
    guides = load_guides()
    return {"ok": True, "guides": [
        {"name": name, "title": item["title"], "file": item["file"]}
        for name, item in guides.items() if item["path"].is_file()
    ]}


def build_parser():
    parser = Parser(prog="civ2session.py", description="agent 自己的文明 II 游戏局：每局一个目录，可以接着玩。")
    sub = parser.add_subparsers(dest="cmd", metavar="命令", parser_class=Parser)
    sub.required = True
    p = sub.add_parser("new", help="建一局：目录、要求和开局设置；给了 spec 就启动游戏并开局")
    p.add_argument("--spec", help="开局设置：JSON 文件、JSON 文字或 -（stdin）")
    p.add_argument("--request", help="用户的原话，记进 brief.md")
    p.add_argument("--title", help="这局的名字")
    p.add_argument("--id", help="目录名里的英文标识，如 romans-king")
    p.add_argument("--guide", help="registry.json 里注册的攻略名，如 jin-yuan；全文写入 guide.md")
    p.add_argument("--rule", help="注册的法则，默认 basic；none 表示不用法则")
    p.set_defaults(run=cmd_new)
    p = sub.add_parser("setup", help="按目录里的 spec.json 启动游戏并开局")
    p.add_argument("dir")
    p.set_defaults(run=cmd_setup)
    p = sub.add_parser("checkpoint", help="存盘点：存这一回合、记一行、保存可见局面；每回合一次")
    p.set_defaults(run=cmd_checkpoint)
    p = sub.add_parser("resume", help="从目录接着玩：启动游戏，读最新的存档，核对是这一局")
    p.add_argument("dir")
    p.add_argument("--guide", help="给这局加上或换上 registry.json 里注册的攻略")
    p.add_argument("--rule", help="给这局换上注册的法则；none 表示去掉。上一份留在这一局")
    p.set_defaults(run=cmd_resume)
    p = sub.add_parser("guides", help="列出 registry.json 里注册的可选攻略")
    p.set_defaults(run=cmd_guides)
    p = sub.add_parser("rules", help="列出注册的法则")
    p.set_defaults(run=cmd_rules)
    p = sub.add_parser("rule", help="看或改这一局的法则；改之前的一份留在这一局")
    p.add_argument("dir", nargs="?")
    p.add_argument("--use", help="换上注册的法则，或 none")
    p.add_argument("--file", help="用这个文件替换现在的法则")
    p.add_argument("--text", help="写 - 时从 stdin 读入新的法则")
    p.add_argument("--version", help="查看归档的第几版")
    p.set_defaults(run=cmd_rule)
    p = sub.add_parser("close", help="收尾：存盘点，离开并退出游戏，恢复用户的文件，解锁")
    p.add_argument("--expected-dir", metavar="DIR", help="仅当进行中的游戏局是此目录时才收尾")
    p.add_argument("--status", choices=("paused", "ended"), default="paused")
    p.add_argument("--keep-running", action="store_true", help="不退出游戏（用户的 CIV2.DAT、HALLFAME.DAT 不恢复）")
    p.set_defaults(run=cmd_close)
    p = sub.add_parser("status", help="一局的状态；不给目录时是进行中的那局")
    target = p.add_mutually_exclusive_group()
    target.add_argument("dir", nargs="?")
    target.add_argument("--recovery", action="store_true", help="只读核对当前锁和现场，区分断管与进程已退出")
    p.set_defaults(run=cmd_status)
    p = sub.add_parser("list", help="所有游戏局")
    p.set_defaults(run=cmd_list)
    p = sub.add_parser("context", help="准备 agent 目录和 context.md")
    p.add_argument("dir")
    p.add_argument("--goal")
    p.set_defaults(run=cmd_context)
    p = sub.add_parser("record-run", help="记一段 agent 运行的结果")
    p.add_argument("dir")
    p.add_argument("json")
    p.set_defaults(run=cmd_record_run)
    return parser


def log_folder(args):
    """The game a session command acts on, found before it runs (close drops the lock)."""
    active = active_session()
    if active:
        if (args.cmd == "close" and args.expected_dir is not None and
                Path(args.expected_dir).resolve() != Path(active["dir"]).resolve()):
            return None
        return Path(active["dir"])
    return Path(args.dir) if getattr(args, "dir", None) else None


def main(argv):
    args = folder = None
    try:
        args = build_parser().parse_args(argv)
        folder = log_folder(args)
        response = args.run(args)
    except SessionError as exc:
        response = exc.response
    except Exception as exc:  # report, never a bare traceback
        response = fail("cli_fault", f"{type(exc).__name__}: {exc}")
    print(json.dumps(response, ensure_ascii=False))
    folder = folder or (Path(response["dir"]) if response.get("dir") else None)
    if args is not None and args.cmd not in ("list", "status", "context", "guides", "rules", "rule") and folder and \
            (folder / "session.json").is_file():
        try:
            append_jsonl(folder / "log.jsonl", {"time": now(), "command": f"session {args.cmd}", "response": response})
        except OSError:
            pass  # the log must not change the command's outcome
    return exit_code(response)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
