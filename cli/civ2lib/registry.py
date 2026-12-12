"""Guides and rules kept beside a match, and the brief the agent reads."""
import hashlib
import json
import shutil
import sys
from pathlib import Path

from civ2lib.config import AGENT_ROOT, data_home
from civ2lib.pipe import transact
from civ2lib.store import SessionError, append_jsonl, load, now, read_jsonl, save, write_json

PLAYBOOK = AGENT_ROOT / "resources" / "playbook.md"
GUIDE_REGISTRY = data_home() / "library" / "guides" / "registry.json"
GUIDE_EXAMPLE = AGENT_ROOT / "resources" / "guides" / "registry.example.json"
RULE_REGISTRY = data_home() / "library" / "rules" / "registry.json"
RULE_EXAMPLE = AGENT_ROOT / "resources" / "rules" / "registry.example.json"
DEFAULT_RULE = "basic"

def load_named_markdown(primary, example, registry=None):
    """Optional texts. Register one by adding its name to registry.json and
    putting the markdown file in the same directory. A missing local registry
    falls back to the example."""
    registry = Path(registry) if registry is not None else (primary if primary.is_file() else example)
    try:
        raw = json.loads(registry.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SessionError("usage", f"注册表读不了：{exc}")
    if not isinstance(raw, dict):
        raise SessionError("usage", "注册表须是对象：名字到 {title, file}")
    root = registry.parent.resolve()
    items = {}
    for name, item in raw.items():
        if not isinstance(name, str) or not name or not isinstance(item, dict):
            raise SessionError("usage", "注册表的每一项须是名字到 {title, file}")
        title, file = item.get("title"), item.get("file")
        if not isinstance(title, str) or not title.strip() or not isinstance(file, str) or not file.strip():
            raise SessionError("usage", f"{name} 须有 title 和 file")
        path = (registry.parent / file).resolve()
        try:
            path.relative_to(root)
        except ValueError:
            raise SessionError("usage", f"{name} 的文件须在注册表同一目录")
        if path == root or path.suffix.lower() != ".md":
            raise SessionError("usage", f"{name} 须指向同目录的 md 文件")
        items[name] = {"title": title, "file": file, "path": path}
    return items


def catalog(primary, example, registry):
    if registry is not None:
        return load_named_markdown(primary, example, registry)
    result = load_named_markdown(primary, example)
    if primary == RULE_REGISTRY:
        result.setdefault(DEFAULT_RULE, load_named_markdown(example, example)[DEFAULT_RULE])
    for file in primary.parent.glob("*.md"):
        if file.is_file() and not file.is_symlink() and (file.stem not in result or not result[file.stem]["path"].is_file()):
            result[file.stem] = {"file": file.name, "title": file.stem, "path": file}
    return result


def load_guides(registry=None):
    return catalog(GUIDE_REGISTRY, GUIDE_EXAMPLE, registry)


def load_rules(registry=None):
    return catalog(RULE_REGISTRY, RULE_EXAMPLE, registry)


def guide_record(name, registry=None):
    """One registered guide whose markdown is on disk."""
    guides = load_guides(registry)
    item = guides.get(name)
    if item is None or not item["path"].is_file():
        known = "、".join(guides) or "无"
        raise SessionError("usage", f"没有攻略 {name}，可选：{known}")
    return item


def chosen_guide(name, registry=None):
    """A registered guide name, or None. An unknown name is refused before a
    folder is created or a save is loaded."""
    if not name:
        return None
    guide_record(name, registry)
    return name


def place_guide(agent, session):
    """Copy the whole guide into the agent folder, or remove a leftover.
    strategy.md belongs to the agent and is left untouched."""
    target = agent / "guide.md"
    name = session.get("guide")
    if not name:
        if target.exists():
            target.unlink()
        return
    if not target.exists():
        shutil.copy2(guide_record(name)["path"], target)


def rule_record(name, registry=None):
    rules = load_rules(registry)
    item = rules.get(name)
    if item is None or not item["path"].is_file():
        known = "、".join(rules) or "无"
        raise SessionError("usage", f"没有法则 {name}，可选：{known}，或 none")
    return item


def chosen_rule(name, registry=None):
    """A registered rule name. None means the caller did not choose, so the
    basic rule is used. The name none means this game has no rule.md."""
    if name == "none":
        return None
    return rule_record(name or DEFAULT_RULE, registry)["title"] and (name or DEFAULT_RULE)


def rule_versions(path):
    log = path / "agent" / "rules" / "log.jsonl"
    rows = []
    if not log.is_file():
        return rows
    for line in log.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict):
            rows.append(item)
    return rows


def archive_rule(path):
    """Keep the current rule.md of this game before it is replaced."""
    src = path / "agent" / "rule.md"
    if not src.is_file():
        return None
    # Match the recorded hash even when the rule was written on another OS.
    raw = src.read_bytes()
    if not raw.decode("utf-8").strip():
        return None
    folder = path / "agent" / "rules"
    folder.mkdir(parents=True, exist_ok=True)
    previous = rule_versions(path)
    number = (previous[-1].get("version") or 0) + 1 if previous else 1
    name = f"v{number:04d}.md"
    (folder / name).write_bytes(raw)
    record = {"version": number, "time": now(), "file": name,
              "hash": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
    append_jsonl(folder / "log.jsonl", record)
    return record


def write_rule_text(path, text):
    """Replace this game's rule.md. The previous text stays in agent/rules/."""
    if not isinstance(text, str):
        raise SessionError("usage", "法则须是文字")
    if len(text.encode("utf-8")) > 500_000:
        raise SessionError("usage", "法则太长")
    agent = path / "agent"
    agent.mkdir(exist_ok=True)
    target = agent / "rule.md"
    if target.is_file() and target.read_text(encoding="utf-8") == text:
        return {"changed": False, "archived": None}
    archived = archive_rule(path) if target.is_file() else None
    target.write_text(text, encoding="utf-8")
    return {"changed": True, "archived": archived}


def rule_state(path, session, version=None):
    versions = rule_versions(path)
    target = path / "agent" / "rule.md"
    if version is not None:
        found = next((row for row in versions if row.get("version") == version), None)
        if found is None:
            raise SessionError("usage", f"没有第 {version} 版")
        target = path / "agent" / "rules" / f"v{version:04d}.md"
    raw = target.read_bytes() if version is not None or target.is_file() else None
    # Bind an edit to the exact bytes that provided its text. Keep read_text's
    # newline convention for the editor and existing CLI consumers.
    text = (raw or b"").decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
    return {"ok": True, "dir": str(path), "rule": session.get("rule"), "text": text,
            "id": session.get("id"), "hash": None if raw is None else hashlib.sha256(raw).hexdigest(),
            "version": version, "versions": versions}


def use_rule(path, session, name):
    """Switch this game to a registered rule, or none. The previous text is kept."""
    if name == "none":
        target = path / "agent" / "rule.md"
        archived = archive_rule(path) if target.is_file() else None
        if target.is_file():
            target.unlink()
        session.update(rule=None, updated=now())
        save(path, session)
        write_brief(path, session)
        return {"ok": True, "dir": str(path), "rule": None, "archived": archived, "text": "",
                "versions": rule_versions(path)}
    record = rule_record(name)
    written = write_rule_text(path, record["path"].read_text(encoding="utf-8"))
    session = load(path)
    session.update(rule=name, updated=now())
    save(path, session)
    write_brief(path, session)
    state = rule_state(path, session)
    state.update(archived=written["archived"], changed=written["changed"])
    return state


def place_rules(agent, session):
    """Copy the chosen rule in only when this game does not have one yet.
    Later edits stay, and the previous text is kept under agent/rules/."""
    target = agent / "rule.md"
    name = session.get("rule")
    if target.is_file() or not name:
        return
    shutil.copy2(rule_record(name)["path"], target)


def write_brief(path, session):
    lines = [f"# {session['title']}", "", f"游戏局 {session['id']}，{session['created']} 建立。", ""]
    if session.get("guide"):
        lines += [f"攻略：{load_guides().get(session['guide'], {}).get('title', session['guide'])}", ""]
    if session.get("rule"):
        lines += [f"法则：{load_rules().get(session['rule'], {}).get('title', session['rule'])}", ""]
    if session.get("request"):
        lines += ["## 用户的要求", "", session["request"], ""]
    if session.get("spec"):
        lines += ["## 开局设置", "", "```json", json.dumps(session["spec"], ensure_ascii=False, indent=2), "```", ""]
    (path / "brief.md").write_text("\n".join(lines), encoding="utf-8")


def read_spec(text):
    if text == "-":
        text = sys.stdin.read()
    elif not text.lstrip().startswith("{"):
        text = Path(text).read_text(encoding="utf-8")
    try:
        return json.loads(text)
    except ValueError as exc:
        raise SessionError("usage", f"spec 不是合法 JSON：{exc}")


# The title changes with the government, so it does not tell two games apart.
IDENTITY_KEYS = ("civ", "leader", "human", "difficulty")


def identity_of(state):
    civ = state.get("civ") or {}
    return {"civ": civ.get("name"), "leader": civ.get("leader"), "title": civ.get("title"),
            "human": state.get("human"), "difficulty": state.get("difficulty")}


def identity():
    state = transact({"op": "snapshot"}, connect_s=10)
    if not state.get("in_game"):
        raise SessionError("not_in_game", "不在对局中", state=state)
    return identity_of(state)


def same_identity(who, want):
    """A key the session never recorded is not compared."""
    return all(who.get(k) == want.get(k) for k in IDENTITY_KEYS if want.get(k) is not None)

