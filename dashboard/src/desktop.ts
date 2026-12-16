import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CliResult } from "./cli.js";
import type { DesktopHost, Companion, Match, Target } from "./desktop-host.js";
import type { DesktopView, Gate } from "./gate.js";

type Pause = { target: Target; origin: string; switchId: string };
type Board = { turn: number; parts: string[] };
const labels = ["回合", "文明", "城市", "单位", "地图与外交", "弹窗", "其他状态"];
const groups = [["turn", "year"], ["civ", "human", "difficulty"], ["cities"], ["units", "active_unit", "move_unit"],
  ["tiles", "diplomacy", "foreign_units", "foreign_cities"], ["dialog", "dialog_id", "city_window", "tax_window"]];
const originPattern = /^\d+-\d+-[a-f0-9]{4,508}$/;
const interrupted = "桌面交还尚未核实，写入暂停。请在 Windows 本机重新确认";
const refused = { ok: false, error: "desktop_unverified", reason: "对局、进程或桌面未核实，未切换" };

function equalMatch(a: Match, b: Match) {
  return a.id === b.id && a.instance_id === b.instance_id && a.game_pid === b.game_pid;
}

function targetOf(match: Match, result: CliResult): Target {
  if (result.ok !== true || result.game_pid !== match.game_pid || !Number.isSafeInteger(result.session) ||
      Number(result.session) <= 0 || typeof result.desktop !== "string" || !/^Civ2Agent-\d+-\d+$/.test(result.desktop) ||
      typeof result.created !== "string" || !/^\d{1,20}$/.test(result.created)) throw Error(interrupted);
  return { ...match, session: Number(result.session), created: result.created, desktop: result.desktop };
}

function sameTarget(target: Target, result: CliResult) {
  const verified = targetOf(target, result);
  return verified.created === target.created && verified.session === target.session && verified.desktop === target.desktop;
}

function verify(target: Target, info: CliResult, paused: boolean) {
  if (!sameTarget(target, info) || info.background !== true || info.paused !== paused ||
      info.matches !== paused) throw Error(interrupted);
}

// Compare the complete visible position, including the modal generation. Never
// persist a board, a lease, dialog contents or the player's desktop image.
function summarize(target: Target, board: CliResult): Board {
  if (board.ok !== true || board.in_game !== true || board.game_pid !== target.game_pid ||
      board.desktop_paused !== true || board.background !== true ||
      !Number.isSafeInteger(board.turn) || !board.civ || !["cities","units","tiles","diplomacy","foreign_units","foreign_cities"]
        .every(key => Array.isArray(board[key])) || !groups.flat().every(key => key in board)) throw Error(interrupted);
  const { lease, ...rest } = board;
  const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const parts = groups.map(group => hash(group.map(key => {
    const value = rest[key];
    delete rest[key];
    return value;
  })));
  return { turn: Number(board.turn), parts: [...parts, hash(rest)] };
}

function difference(before: Board | undefined, after: Board) {
  if (!before) return 128; // Restart. There is no reference board to compare.
  return after.parts.reduce((mask, value, i) => before.parts[i] === value ? mask : mask | (1 << i), 0);
}

export class Desktop {
  private readonly file: string;
  private pending = false;
  private closed = false;
  private child?: Companion;
  private pause?: Pause;
  private before?: Board;
  private visitTime?: DesktopView["visit"];
  private invalid = false;

  constructor(private gate: Gate, root: string, private host: DesktopHost | undefined,
              private publish: () => void, private sync: () => Promise<void>, private now = Date.now) {
    this.file = path.join(root, ".desktop.json");
    try {
      const entry: Pause = JSON.parse(readFileSync(this.file, "utf8"));
      if (!originPattern.test(entry.origin) || !/^[a-f0-9]{32}$/.test(entry.switchId) ||
          !/^[a-f0-9]{32}$/.test(entry.target.instance_id) || !Number.isSafeInteger(entry.target.game_pid) ||
          entry.target.game_pid < 1 || !sameTarget(entry.target, { ...entry.target, ok: true })) throw Error(interrupted);
      this.pause = entry;
      this.gate.desktopState({ phase: "blocked", reason: host ? interrupted :
        "尚未交还桌面。请在原 Windows 会话启用本机助手并重启网关，完成本机复核" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.invalid = true;
        gate.desktopState({ phase: "blocked", reason: "桌面交接记录损坏，保留现场并停止操作" });
      } else if (host) gate.desktopState({ phase: "background", reason: "后台运行" });
    }
  }

  close() {
    this.closed = true;
    this.child?.stop();
  }

  private show(phase: DesktopView["phase"], reason: string, extra: Partial<DesktopView> = {}) {
    this.gate.desktopState({ phase, reason, ...(this.visitTime && { visit:this.visitTime }), ...extra });
    this.publish();
  }

  private persist(entry: Pause) {
    this.pause = entry;
    const fd = openSync(this.file, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(entry));
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }

  private checkMarker(entry: Pause) {
    if (this.closed || this.pause !== entry || readFileSync(this.file, "utf8") !== JSON.stringify(entry))
      throw Error(interrupted);
  }

  private clear(entry: Pause, reason: string) {
    this.checkMarker(entry);
    unlinkSync(this.file);
    this.pause = undefined;
    this.before = undefined;
    this.show("background", reason);
  }

  private async check(entry: Pause) {
    this.checkMarker(entry);
    if (!equalMatch(entry.target, await this.host!.active())) throw Error(interrupted);
    const info = await this.host!.inspect(entry.target, entry.switchId);
    verify(entry.target, info, true);
    this.checkMarker(entry);
    return info;
  }

  private async board(entry: Pause) {
    const result = summarize(entry.target, await this.host!.board(entry.target));
    const info = await this.check(entry);
    if (info.unsafe !== false || info.busy !== false) throw Error(interrupted);
    return result;
  }

  async request(body: CliResult): Promise<CliResult> {
    if (!this.host || this.closed || this.invalid) return refused;
    if (this.pending) return { ok: false, error: "busy", reason: "已有本机切换请求" };
    const epoch = this.gate.epoch();
    const revision = this.gate.view().revision;
    if (Object.keys(body).some(k => !["op","id","instance_id","revision"].includes(k)) ||
        body.revision !== revision || !this.gate.canSwitch(epoch) ||
        (this.gate.desktopPaused && this.gate.view().desktop?.phase !== "blocked")) return refused;
    this.pending = true;
    try {
      const match = await this.host.active();
      if (body.id !== match.id || body.instance_id !== match.instance_id || !this.gate.canSwitch(epoch) ||
          this.closed || (this.pause && !equalMatch(match, this.pause.target))) throw Error(interrupted);
      const expires = this.now() + 30000;
      let target: Target;
      if (this.pause) {
        // A failed post-claim readback must never leave a reusable grant.
        if (!this.gate.freeze(epoch)) throw Error(interrupted);
        target = this.pause.target;
      }
      else {
        const info = await this.host.inspect(match);
        target = targetOf(match, info);
        verify(target, info, false);
        if (info.busy !== false || info.unsafe !== false || !this.gate.canSwitch(epoch)) throw Error(interrupted);
      }
      if (this.closed) throw Error(interrupted);
      if (!this.pause) this.visitTime = undefined;
      this.show(this.pause ? "review" : "requested", "等待 Windows 本机确认，30 秒内有效", { expires });
      void this.run(target, epoch, expires).catch(() => {
        if (!this.closed) this.show(this.pause ? "blocked" : "background",
          this.pause ? interrupted : "未取得本机确认或返回控件不可用，未切换");
      }).finally(() => {
        this.child?.stop();
        this.child = undefined;
        this.pending = false;
      });
      return { ok: true, reason: "已请求 Windows 本机确认", expires };
    } catch {
      this.pending = false;
      return refused;
    }
  }

  private async open(target: Target) {
    if (this.closed) throw Error(interrupted);
    this.child?.stop();
    const child = this.child = this.host!.open(target);
    const line = await child.next(2000);
    const origin = line.slice(5);
    if (!line.startsWith("home ") || !originPattern.test(origin) || (this.pause && this.pause.origin !== origin))
      throw Error(interrupted);
    return { child, origin };
  }

  private async run(target: Target, epoch: string, expires: number) {
    if (this.pause) return this.review(this.pause, false, expires);
    const { child, origin } = await this.open(target);
    if (!this.gate.canSwitch(epoch) || this.closed || this.now() >= expires) throw Error(interrupted);
    child.send("prompt");
    const answer = await child.next(expires - this.now());
    if (!["accept", "auto"].includes(answer) || this.now() >= expires || this.closed || !this.gate.freeze(epoch))
      throw Error(interrupted);
    this.publish();
    const entry = { target, origin, switchId: randomBytes(16).toString("hex") };
    this.persist(entry);
    await this.visit(child, entry, answer === "auto", true);
  }

  private async visit(child: Companion, entry: Pause, automatic: boolean, first: boolean) {
    // Before the first freeze is sent a failed preflight is known not to
    // have switched. After an ambiguous pipe result keep the durable pause.
    try {
      this.checkMarker(entry);
      child.send("arm");
      await Promise.all([this.sync(), child.next(1800).then(line => {
        if (line !== "ready") throw Error(interrupted);
      })]);
      if (!equalMatch(entry.target, await this.host!.active())) throw Error(interrupted);
    } catch {
      if (first) return this.clear(entry, "返回控件或看护未就绪，未切换");
      throw Error(interrupted);
    }
    if (first) {
      const result = await this.host!.control(entry.target, "freeze", entry.switchId);
      if (result.ok === false && result.error === "busy") {
        this.clear(entry, "游戏正在操作，未切换");
        return;
      }
      verify(entry.target, result, true);
      this.before = await this.board(entry);
    } else await this.check(entry);
    this.checkMarker(entry);
    child.send("enter");
    // Only the native helper can measure time from a local gesture to a
    // verified input desktop. A synthetic companion reports no measurements.
    const arrived = /^entered(?: (\d{1,10}))?$/.exec(await child.next(3000));
    if (!arrived) throw Error(interrupted);
    const { id, instance_id, game_pid } = entry.target;
    this.visitTime = arrived[1] ? { id, instance_id, game_pid, enter_ms: Number(arrived[1]) } : undefined;
    this.show("foreground", "Windows 人工操作中，按 Ctrl + Alt + F11 返回原桌面");
    const outcome = await child.next();
    const back = /^returned(?: (button|hotkey) (\d{1,10}))?$/.exec(outcome);
    if (!back && outcome !== "forced_return") throw Error(interrupted);
    if (this.visitTime) {
      if (back && !back[1]) throw Error(interrupted);
      this.visitTime = back ? { ...this.visitTime, via:back[1] === "button" ? "button" : "hotkey", return_ms:Number(back[2]) }
        : { ...this.visitTime, via:"forced" };
    }
    this.show("checking", "已返回原桌面，正在核对对局");
    await this.review(entry, automatic && !!back);
  }

  private async review(entry: Pause, automatic: boolean, deadline?: number): Promise<void> {
    this.checkMarker(entry);
    const { child } = await this.open(entry.target);
    let board: Board | undefined;
    let exited = false;
    try {
      const info = await this.host!.inspect(entry.target, entry.switchId);
      if (!sameTarget(entry.target, info) || info.background !== true) throw Error(interrupted);
      // A gateway can stop after the marker was synced but before freeze,
      // or after a verified resume and before the marker was removed.
      if (info.paused === false) {
        verify(entry.target, await this.host!.control(entry.target, "freeze", entry.switchId), true);
        automatic = false;
      }
      const status = await this.check(entry);
      if (status.unsafe === false && status.busy === false) {
        try {
          board = await this.board(entry);
        } catch {
          // Returning to the main menu or changing the game can invalidate
          // the board. Only permit a manual visit to the same paused process.
          await this.check(entry);
        }
      }
    } catch {
      exited = await this.host!.exited(entry.target);
      if (!exited) throw Error(interrupted);
    }
    const mask = board ? difference(this.before, board) : 0;
    const changes = !board ? [] : this.before ? labels.filter((_, i) => mask & (1 << i)) : ["重启后须人工复核"];
    if (!automatic || mask !== 0 || !board) {
      const reason = exited ? "游戏已退出，等待本机确认转入恢复流程" :
        !board ? "可能已存读档、换局或仍有系统窗口，保持暂停" :
        "请在 Windows 核对变化并决定是否接续";
      const expires = deadline ?? this.now() + 30000;
      if (expires <= this.now()) throw Error(interrupted);
      this.show("review", reason, { changes, expires });
      child.send(exited ? "exited" : board ? "review " + mask : "manual");
      const answer = await child.next(expires - this.now());
      this.checkMarker(entry);
      if (this.now() >= expires) throw Error(interrupted);
      if (answer === "accept" && !exited) {
        this.show("freezing", "正在重新核对返回通道");
        return this.visit(child, entry, false, false);
      }
      if (answer !== "approve" || (!board && !exited)) throw Error(interrupted);
    }
    this.checkMarker(entry);
    this.gate.desktopState({ phase: "recheck", changes, ...(this.visitTime && { visit:this.visitTime }),
      reason: "已返回。请重新领权并核对现场，按最新局面重新决策" }, async (live, lease, client) => {
      try {
        this.checkMarker(entry);
        const target = entry.target;
        if (live.id !== target.id || live.instance_id !== target.instance_id || live.active !== true ||
            !equalMatch(target, await this.host!.active())) throw Error(interrupted);
        if (exited) {
          if (live.running !== false || !await this.host!.exited(target)) throw Error(interrupted);
          this.clear(entry, "已确认游戏退出，请单独执行退出恢复");
          return;
        }
        if (!board || live.running !== true || live.game_pid !== target.game_pid || !live.in_game ||
            live.turn !== board.turn || difference(board, await this.board(entry)) !== 0) throw Error(interrupted);
        const result = await this.host!.control(target, "resume", entry.switchId, lease, client);
        verify(target, result, false);
        this.clear(entry, "核验通过，已恢复后台操作");
      } catch {
        this.show("blocked", interrupted);
        throw Error(interrupted);
      }
    });
    this.publish();
  }
}
