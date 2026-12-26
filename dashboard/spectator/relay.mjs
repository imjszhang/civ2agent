// Ownership must be proven by both the session lock and the game. Game IDs
// alone can coincide across independent installations opened in the same second.
export function identity(snapshot) {
  const s = snapshot?.session, g = snapshot?.game;
  if (s?.status !== "active" || typeof s.id !== "string" || !s.id ||
      typeof s.instance_id !== "string" || !s.instance_id ||
      !Number.isSafeInteger(s.game_pid) || s.game_pid <= 0 ||
      g?.id !== s.id || g.instance_id !== s.instance_id || g.process_id !== s.game_pid ||
      g.inGame !== true || g.running === false) return null;
  return JSON.stringify([s.id, s.instance_id, s.game_pid]);
}

function publicSession(s) {
  if (!s) return null;
  const { id, instance_id, game_pid, since, title, status, turn_records, record_mode } = s;
  return { id, instance_id, game_pid, since, title, status, turn_records, record_mode };
}

// Client names are self-reported labels. Show only the kind of lease, never
// its holder ID, last receipt, desktop visit or free-form diagnostic.
function publicGateway(g) {
  const { lan, revision, recovery_required, pending_dialog, command } = g;
  const source = ["mcp", "page"].includes(g.source) ? g.source :
    g.source === null && g.holder === null ? null : undefined;
  const player = source === "mcp" && /^civ2-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(g.holder);
  return { lan, revision, recovery_required, pending_dialog, source,
    command: typeof command === "string" && /^[a-z_-]{1,64}$/u.test(command) ? command : null,
    holder: player ? "自动玩家" : source ? "已占用" : null,
    ...(g.desktop && { desktop: { phase: g.desktop.phase } }) };
}

function update(source, event, data) {
  if (!event) {
    source.snapshot = null;
    // A wrong-slot stream can close immediately after the rejected snapshot.
    // Keep the alert until a correctly routed snapshot proves recovery.
    if (source.failure !== "denied") source.failure = data === "denied" ? "denied" : "offline";
  } else if (event === "snapshot") {
    if (data?.slot_id !== source.slotId) return update(source, null, "denied");
    if (!data?.game || !data.gateway || !Array.isArray(data.commands)) throw Error("Invalid snapshot");
    source.failure = undefined;
    source.snapshot = { session: publicSession(data.session), game: data.game, gateway: publicGateway(data.gateway),
      commands: data.session?.status === "active" ? data.commands.slice(-80) : [] };
  } else {
    const s = source.snapshot;
    if (!s) throw Error("Expected snapshot");
    switch (event) {
      case "reset": s.session = null; s.game = null; s.commands = []; break;
      case "session":
        if (s.session && (s.session.instance_id !== data?.instance_id || s.session.id !== data?.id ||
            s.session.game_pid !== data?.game_pid)) {
          s.game = null;
          s.commands = [];
        }
        s.session = publicSession(data);
        break;
      case "gateway": s.gateway = publicGateway(data); break;
      case "game": s.game = data; break;
      case "command":
        if (s.session?.status !== "active") return false;
        s.commands = [...s.commands.slice(-79), data];
        break;
      case "revision": break;
      default: return false;
    }
  }
  return true;
}

function summary({ port, slotId, snapshot, failure, active }) {
  const row = { port, ...(slotId && { slotId }) };
  if (!snapshot) return { ...row, state: failure ?? "connecting" };
  if (!active) return { ...row, state: snapshot.session ? "checking" : "idle" };
  const { session, game } = snapshot;
  return { ...row, state: game.connected && !game.busy ? "live" : "busy",
    title: String(session.title || session.id).slice(0, 80),
    turn: Number.isSafeInteger(game.turn) ? game.turn : null };
}

// The overview never receives a full board. Six bytes per explored square,
// independent of the number of viewers. Keep unknown terrain distinct from
// desert. Limit malformed or oversized maps rather than showing a partial map.
function packMap(tiles) {
  if (!Array.isArray(tiles) || tiles.length > 16384) return "";
  const bytes = Buffer.alloc(6 * tiles.length);
  let i = 0;
  for (const tile of tiles) {
    if (!point(tile)) return "";
    bytes.writeUInt16LE(tile.x, i);
    bytes.writeUInt16LE(tile.y, i + 2);
    bytes[i + 4] = Number.isInteger(tile.t) && tile.t >= 0 && tile.t < 256 ? tile.t : 255;
    bytes[i + 5] = tile.f;
    i += 6;
  }
  return bytes.toString("base64");
}
function point(p) {
  return Number.isInteger(p?.x) && Number.isInteger(p.y) &&
    p.x >= 0 && p.x < 2048 && p.y >= 0 && p.y < 2048 && (p.x + p.y) % 2 === 0;
}

function preview(source) {
  const row = summary(source);
  // Standby is a display policy, never an instruction to suppress retries,
  // select another port, or treat an unavailable source as online.
  if (source.standby && row.state === "offline") row.standby = true;
  if (!source.snapshot) return row;
  const { gateway: g, game, session } = source.snapshot;
  row.owner = g.desktop?.phase === "foreground" ? "desktop" : g.holder === "自动玩家" ? "player" : g.source;
  row.activity = g.recovery_required ? "recovery" : source.active && !game.connected ? "stale" : g.pending_dialog ? "dialog" :
    g.command ? "working" : source.active && game.dialog ? "dialog" : undefined;
  if (!source.active) return row;
  return { ...row, serial: source.serial, started: Date.parse(session.since) || undefined,
    year: Number.isSafeInteger(game.year) ? game.year : undefined,
    civ: typeof game.civ?.name === "string" ? game.civ.name.slice(0, 40) : undefined,
    gold: Number.isSafeInteger(game.civ?.gold) ? game.civ.gold : undefined,
    cities: Array.isArray(game.cities) ? game.cities.length : undefined,
    units: Array.isArray(game.units) ? game.units.length : undefined,
    explored: Array.isArray(game.tiles) ? game.tiles.length : undefined,
    markers: Array.isArray(game.cities) ? game.cities.filter(point).slice(0, 256).map(c => [c.x, c.y]) : [] };
}

function frame(event, data) {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
}

function write(client, message) {
  if (client.writableLength > 4 * 1024 * 1024) client.destroy();
  else client.write(message);
}

// One subscription per registered gateway, shared by all viewers. Pinning a
// port affects only this browser's stream. An idle pin never follows a sibling.
export function createRelay(sources, subscribe) {
  const byPort = new Map(), slots = new Set();
  for (const source of sources) {
    const { port, slotId } = source;
    if (source.standby !== undefined && typeof source.standby !== "boolean")
      throw Error("Invalid spectator standby flag");
    if (!Number.isInteger(port) || port < 1 || port > 65535 || byPort.has(port))
      throw Error("Invalid or duplicate source port");
    if (slotId !== undefined) {
      if (typeof slotId !== "string" || !/^[0-9a-f]{12}$/u.test(slotId) || slots.has(slotId))
        throw Error("Invalid or duplicate spectator slot");
      slots.add(slotId);
    }
    byPort.set(port, source);
  }
  const clients = new Map();
  let overviews = 0, serial = 0;
  const previews = new Map();
  // Reuse the projection across subscribers. Changes of lease, turn or
  // ownership need no terrain retransmission within a verified instance.
  function project(source, force = false) {
    const cached = previews.get(source);
    const row = preview(source);
    const game = source.active ? source.snapshot.game : null;
    const map = game === cached?.game ? cached.map : packMap(game?.tiles);
    const digest = JSON.stringify(row);
    const changed = map !== cached?.map || row.serial !== cached?.row.serial;
    if (game !== cached?.game || digest !== cached?.digest)
      previews.set(source, { row, digest, game, map });
    if (force || changed) return game ? { ...row, map } : row;
    return digest !== cached?.digest ? row : null;
  }
  let current, scope, heartbeat;
  const catalog = () => sources.map(summary);
  const initial = source => source?.active
    ? frame("snapshot", { ...source.snapshot, port: source.port, slotId: source.slotId })
    : frame("standby", catalog());
  const live = s => s?.active && s.snapshot.game.connected === true;
  const since = s => Date.parse(s.snapshot.session.since) || 0;
  function choose(changed) {
    // Constant work per normal board update. Scan only when the automatic
    // selection was lost, not for every tick on every gateway.
    if (live(current)) {
      if (changed !== current && live(changed) && since(changed) > since(current)) return changed;
      return current;
    }
    if (live(changed)) return changed;
    if (changed !== current) return current;
    let next;
    for (const candidate of sources) {
      if (live(candidate) && (!next || since(candidate) > since(next))) next = candidate;
    }
    return next || (current?.active ? current : undefined);
  }
  function change(source, event, data) {
    const oldSummary = JSON.stringify(summary(source));
    const oldId = source.active;
    if (!update(source, event, data)) return;
    const id = identity(source.snapshot);
    const game = source.snapshot?.game;
    // A transient busy frame may retain, but cannot establish, identity.
    source.active = id && (game.connected === true ||
      (event !== "snapshot" && oldId === id && game.busy)) ? id : null;
    if (source.active && oldId !== source.active) source.serial = ++serial;
    const before = current;
    current = choose(source);
    const row = summary(source);
    const status = oldSummary !== JSON.stringify(row) ? frame("source", row) : null;
    const overview = overviews && event !== "command" && event !== "revision" && project(source);
    const projected = overview && frame("source", overview);
    let full, fullSource, delta, standby;
    for (const [client, viewer] of clients) {
      if (viewer.overview) {
        if (projected) write(client, projected);
        continue;
      }
      if (status && viewer.catalog) write(client, status);
      const selected = viewer.pin ?? current;
      const switched = !viewer.pin && current !== before;
      if (!selected?.active) {
        if (switched || (viewer.pin === source && oldId) || (!viewer.catalog && status))
          write(client, standby ??= initial(null));
      } else if (switched || (selected === source && (event === "snapshot" || oldId !== id))) {
        // Automatic failover may select a different source than the event.
        if (fullSource !== selected) {
          full = initial(selected);
          fullSource = selected;
        }
        write(client, full);
      } else if (selected === source) {
        write(client, delta ??= frame(event, event === "session" || event === "gateway" ? source.snapshot[event] : data));
      }
    }
  }
  return {
    add(res, { port, catalog: wantsCatalog = false, overview = false } = {}) {
      const pin = byPort.get(port);
      if (port !== undefined && !pin) throw Error("Unknown spectator port");
      if (overview && (pin || wantsCatalog)) throw Error("Conflicting spectator modes");
      clients.set(res, { pin, catalog: wantsCatalog, overview });
      if (overview) {
        ++overviews;
        write(res, frame("sources", sources.map(s => project(s, true))));
      } else {
        if (wantsCatalog) write(res, frame("sources", catalog()));
        write(res, initial(pin ?? current));
      }
      if (clients.size === 1) {
        scope = new AbortController();
        heartbeat = setInterval(() => {
          for (const client of clients.keys()) write(client, ": ping\n\n");
        }, 12000);
        const { signal } = scope;
        for (const source of sources) {
          subscribe(source, signal, (event, data) => {
            if (!signal.aborted) change(source, event, data);
          });
        }
      }
      res.once("close", () => {
        if (!clients.delete(res)) return;
        if (overview) {
          overviews--;
          if (!overviews) previews.clear();
        }
        if (clients.size) return;
        clearInterval(heartbeat);
        scope.abort();
        for (const source of sources) {
          source.snapshot = source.active = null;
          source.failure = undefined;
        }
        current = undefined;
      });
    },
  };
}
