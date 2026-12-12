# civ2agent

[中文](README.zh-CN.md)

Updated 2026-12-12. Version 0.3.1.

civ2agent lets a program play *Sid Meier's Civilization II* Multiplayer Gold Edition the way a person does: through the game's own menus, keys, and dialogs. A small DLL is injected into `civ2.exe`. It runs each command on the game's interface thread and answers a local named pipe. The command line never reads process memory and never writes game data except by asking the game to do what a click or a key would do.

Every call prints one JSON object on one line, always with `"ok"`. The full command contract is [protocol.md](protocol.md) (written in Chinese). This file is how to build, point the project at an install, and run a match.

## Rules

1. **Actions** are only what a player can do in the interface. The DLL calls the game's own handlers. Whether an action is legal, and what it does, is the game's decision.
2. **Information** is only what the player can see on the map, in a city window, or in a dialog. Hidden memory is not reported.
3. **The screen** after a command matches the screen after the same action done by hand.

## Requirements

- Windows. The pipe, the launcher, and the mouse path are Windows-only.
- *Civilization II* MGE **5.4.0f**, the Chinese interface this tree was written against. Dialog and menu text the agent answers is Chinese (`确定`, `王国`, and so on). `civ2.exe` must be one of the builds the DLL allow-lists; any other hash returns `version_mismatch` and commands fail. The game itself still runs.
- [Civ2UIA](https://github.com/FoxAhead/Civ2-UI-Additions) in the game directory: `Civ2UIALauncher.exe` and `Civ2UIA.dll`. In `Civ2UIALauncher.ini`, leave `bUnitsLimit` at 0. If it is on, commands return `unsupported_limits`.
- Python 3 on `PATH` (or `CIV2AGENT_PYTHON`).
- Node.js 20 or newer, only for the runner and the dashboard.
- To compile: CMake 3.15 or newer and a 32-bit MSVC toolset. The game is 32-bit, so the DLL and the launcher must be built with `cmake -A Win32`.

Memory layouts follow [FoxAhead/Civ2-UI-Additions](https://github.com/FoxAhead/Civ2-UI-Additions) (MIT). Those Pascal sources are not copied into this tree.

## Version

The product version is **0.3.1**. Changes are recorded in [CHANGELOG.md](CHANGELOG.md). Numbers follow Semantic Versioning; during 0.x, an incompatible change increments the minor version. A release is the git tag `vX.Y.Z` and the GitHub Release of the same name.

This number is not the DLL/CLI protocol. The current protocol is 4. `cli/civ2ctl.py` and the injected DLL change together.

## Layout

| Path | Role |
| --- | --- |
| `cli/civ2ctl.py` | One player action or one observation per call. |
| `cli/civ2session.py` | One match in its own folder: start, checkpoint, resume, close. |
| `cli/civ2lib/` | Code shared by the two scripts above: config, pipe, dialogs, command table, saves. |
| `dll/` | `civ2agent.dll`, injected into the game. |
| `launch/main.cpp` | `civ2agent-launch.exe`. Starts the game through Civ2UIA, or injects into a game that is already running. |
| `protocol.md` | Command reference: arguments, the state object, dialogs, errors. |
| `protocol/schema.json` | Op and field names of the protocol. Tests check the DLL, the CLI and the dashboard against it. |
| `runner/` | Plays a stretch of turns by starting an agent CLI in the match folder. |
| `runner/guides/` | Optional strategy texts and `registry.json`. |
| `dashboard/` | Local observation page and an MCP gateway on `/mcp`. |
| `games/` | Match folders. Not in git. Override with `CIV2AGENT_GAMES_DIR`. |
| `game.example.json` | Template for the install path. Copy to `game.json` (not in git). |
| `.env.example` | Template for local environment variables. Copy to `.env` (not in git). |

## Point it at the game

The project does not have to sit inside the game directory. The install is the directory that contains `civ2.exe`, chosen in this order:

1. `CIV2AGENT_GAME` already set in the process environment.
2. `.env` in the project root. It fills only variables that are not already set, so it does not win over step 1. Copy `.env.example`. A relative path is relative to the project root.
3. `game.json` in the project root. Copy `game.example.json` and set `game` to that directory. A relative path is relative to the project root.
4. The parent of this project, when that directory already contains `civ2.exe`. A checkout that still lives inside the install needs no setting.

If none of these yields a directory with `civ2.exe`, startup stops and says so.

```json
{ "game": "D:\\Games\\Civilization II" }
```

`civ2session.py` passes the chosen directory to the launcher as `--game`. Running the launcher by itself, with no `--game`, uses only the `CIV2AGENT_GAME` environment variable. It does not read `.env` or `game.json`, and it does not search upward for `civ2.exe`. `python cli\civ2ctl.py config` prints the directory the command line resolved, and the directory where matches are stored.

## Build

From the project root, with a 32-bit generator:

```text
cmake -S . -B build -A Win32
cmake --build build --config Release
```

Outputs, both under `build/bin/`:

- `civ2agent.dll`
- `civ2agent-launch.exe`

`build/` is not in git. After a protocol change, rebuild and inject again. A DLL and a command line on different protocol versions return `protocol_mismatch`. The current protocol is 4.

## Start the game

```text
build\bin\civ2agent-launch.exe --game <directory with civ2.exe>
python cli\civ2ctl.py wait-ready
python cli\civ2ctl.py skip-intro
```

If `civ2.exe` is already running, the launcher only injects. If the pipe `\\.\pipe\civ2agent` is already up, it exits without starting a second game. The pipe accepts any local process. There is no authentication.

## Drive a game by hand

`civ2ctl.py` is the whole tool surface. `tools` prints a JSON Schema for every command. `call` runs one command from a JSON object. Each call's exit code is 0 on success, 1 when the game refuses, 2 on bad arguments (`usage`), and 3 when the game cannot be reached (`not_connected`, `timeout`).

```text
python cli\civ2ctl.py tools
python cli\civ2ctl.py status
python cli\civ2ctl.py state --only civ,cities,units
python cli\civ2ctl.py dialog
python cli\civ2ctl.py respond --text 确定
python cli\civ2ctl.py move --unit 0 --x 12 --y 8
python cli\civ2ctl.py end-turn
```

While a dialog is open, every other action returns `modal_open` and does not run. Answer it with `respond`. A few dialogs (`via` `mouse`) are clicked with the real cursor: leave the game window in front and do not touch the mouse. Wonder stills, palace stills, and the council are reported as dialogs and answered in place.

`state` is large when `tiles` is included. Ask for `tiles` only when the map itself matters.

During a match owned by `civ2session.py`, `load-game` and `quit-game` return `session_policy`. `save-game` may write only into that match's `saves/`. Starting, loading, and quitting belong to the session.

## One match

A match is a directory under `games/`. It holds the request, the start settings, notes, a log of every call, one line per turn, snapshots, and saves. Close it and resume it later from that directory.

```text
python cli\civ2session.py guides
python cli\civ2session.py new --spec spec.json --title "Romans" --guide jin-yuan
python cli\civ2session.py new --request "罗马人，国王，大地图"
python cli\civ2session.py setup games\<id>
python cli\civ2session.py checkpoint
python cli\civ2session.py resume games\<id> --guide jin-yuan
python cli\civ2session.py close --status paused
python cli\civ2session.py list
```

`new --spec` backs up the user's `.SAV` files, `CIV2.DAT`, and `HALLFAME.DAT`, starts the game, and answers the opening dialogs. The first dialog that is a real choice (usually research) is left for the player. `new --request` only creates the folder; the next step is to write `spec.json` and run `setup`.

`checkpoint` runs once at the start of a turn, with no dialog and no city window open. It saves `saves/T0042.SAV` through the game menu, appends `turns.jsonl`, and records the visible board in `snapshots/` each turn. The same turn saved again is a no-op. The first checkpoint also saves `saves/start.SAV` and reloads it, so later autosaves land in `saves/` instead of the install directory. On `close`, `CIV2.DAT` and `HALLFAME.DAT` are put back, so the agent's match does not change the user's preferences or hall of fame.

Only one match is active (`games/.active`). `new`, `setup`, and `resume` refuse while another match holds the lock.

`spec.json` uses the game's defaults for any key you omit. When the user did not ask for a map size, write `"map_size": "large"` (75×120). Keys:

| Key | Values |
| --- | --- |
| `start` | `new` (default) or `custom` |
| `map_size` | `small`, `medium`, `large`, or `{"width": 60, "height": 80}` |
| `difficulty` | `chieftain`, `warlord`, `prince`, `king`, `emperor`, `deity` |
| `civs` | 3–7, or `random` |
| `barbarians` | `villages`, `roaming`, `restless`, `raging`, or `random` |
| `rules` | `standard` |
| `gender` | `male`, `female` |
| `tribe`, `leader` | As shown in the dialog. `tribe` may be a substring (`罗马` matches `罗马人`). |
| `world` | For `custom`: `land`, `form`, `climate`, `temperature`, `age`, each a named size or `random` |
| `title`, `id` | Display name and the ASCII slug in the folder name |

Inside a match folder:

| Path | Contents |
| --- | --- |
| `session.json` | Status, spec, identity, turn, save list. |
| `brief.md`, `spec.json` | The request and the settings. |
| `agent/` | Where the agent works. `notes.md` and `strategy.md` are the agent's. Each stretch refreshes `playbook.md`, `context.md` and the selected `guide.md`. Edits to `rule.md` persist. |
| `agent/strategy/T####.md` | The previous turn's strategy, archived by `checkpoint`. An existing file for that turn is kept. |
| `snapshots/` | Visible state, excluding the lease. Turn 1 and every tenth turn use `T####.json`. Other turns use `T####.json.gz`. |
| `saves/` | Only `.SAV` files. The game treats a save's directory as a scenario folder when `GAME.TXT` is present, so nothing else goes here. |
| `turns.jsonl`, `log.jsonl`, `runs.jsonl` | One turn, every command, every agent stretch. |
| `backup/` | The user's files from before the match, with SHA-256 hashes. |

## Standalone CLI runner

Start the runner in a terminal on the game host. The dashboard can show its recorded segments but cannot start or stop it. To automate a game through the gateway, [connect an MCP client](#dashboard-and-mcp). That path requires no runner setup.

`runner/civ2-play.mjs` starts an agent CLI in the match's `agent/` directory for a few turns at a time, then checkpoints and records the run. The agent uses the same two command lines a person uses. Harnesses: Codex, Claude Code, DeepSeek Harness, OpenCode, Cursor Agent, through [js-agent-runtime](https://github.com/imjszhang/js-agent-runtime).

```text
cd runner
npm ci
copy targets.example.json targets.json
node civ2-play.mjs targets
node civ2-play.mjs probe --target claude
node civ2-play.mjs new --request "罗马人，国王，大地图" --guide jin-yuan --turns 20 --target claude
node civ2-play.mjs resume ..\games\<id> --guide jin-yuan --turns 30
```

`targets.json` is not in git. `default` is the target used when `--target` is omitted. Each stretch can name a different one. `harness.executable` must be a real executable, not an npm `.cmd` shim. On Windows, Claude Code has no sandbox: set `permission` to `bypass`. For Cursor Agent, point `executable` at the `node.exe` in the version directory, not at `agent.cmd`, and set `useCurrentUserHomeForLogin` on the cursor-login backend.

The runner validates the target and arguments before starting or resuming a game. Each stretch aims for `--segment-turns` turns (default 5) within `--segment-minutes` minutes (default 60). The overall goal stays fixed at the starting turn plus `--turns` (default 10). Starting at turn 10 with five turns requested means reaching turn 15 or a confirmed end of the match. Partial progress can continue in another stretch. A failed stretch, a stalled or decreasing turn, or an unknown turn after play stops the run with a reason.

Press Ctrl+C in the runner's terminal to cancel the agent. The runner waits for the current session operation, then tries to save, quit and restore files. The CLI flag `--keep-open` leaves the game and lock in place. If saving or cleanup is uncertain, check the game window and `civ2session.py status` before taking over. Leave the lock file in place.

With `--request` and no spec, the first stretch writes `spec.json` and runs `setup`, then plays. Each turn the agent rewrites `strategy.md` and checks it against this game's `rule.md` before giving orders. A new game starts from the selected rule, `basic` unless `--rule` names another. The person can edit that file from the dashboard; the previous text stays in the game's `agent/rules/`. The agent does not edit it. `--rule none` skips the file.

`--python` or `CIV2AGENT_PYTHON` selects the Python that runs the command lines.

Keep the game window on screen. Do not move the mouse while a `mouse` dialog is being answered.

## Optional guides

A guide is a Markdown file next to `runner/guides/registry.json`. Register it there; do not hard-code the name.

```json
{
  "jin-yuan": { "title": "金元帝国", "file": "jin-yuan.md" },
  "jin-yuan-rush": { "title": "金元帝国·神级快攻", "file": "jin-yuan-rush.md" }
}
```

`runner/rules/basic.md` is the only rule text in git. Copy `registry.example.json` to `registry.json` and add other markdown files beside it; those stay on this machine. The same is true of guides: `runner/guides/*.md` and `registry.json` are local. The example registry shows the shape.

## Dashboard and MCP

Start the gateway on the Windows computer running the game. **An MCP client initiates automated play and decides each move.** It can run on the game host or another computer. The gateway executes game commands through `civ2session.py` and `civ2ctl.py`. The dashboard lets you watch, review and intervene manually. It never launches an agent.

```text
cd dashboard
npm ci
npm start
```

`npm start` builds the Vue UI with Vite before starting the server. Run `npm ci` once after upgrading. [Open the dashboard](http://127.0.0.1:4732/) to wait for a live match or explore the [read-only demo](http://127.0.0.1:4732/#demo).

| Page | What to try |
| --- | --- |
| 观战 · Watch | Pan and zoom, click a city, unit or square and change the map layers. Open the controls at top right to inspect the lease or take over. On a phone, drag the top of the journal to resize it. |
| 复盘 · Review | Scrub the timeline and hold Space or the comparison button for the earlier map. Pin a plan to compare it to the latest turn. Sparse archives identify the actual map turn. Play a highlight film and export it in browsers with recording support. |
| 法则 · Rules | Edit the live rules, preview changes and load an old version as a draft. Match rule text to the hash recorded at the start of each agent segment. Archived games are read-only. |
| 对局比较 · Compare | Compare up to four games by cities, population, treasury, technologies, units and token usage. |

In the demo, select T40 and choose 对照 T48 的结果. The journal distinguishes agent reports from observations and derived estimates. City silhouettes illustrate the year, population and building count. Foreign markers use the same colors as the roster. The map never infers borders. With the map focused, `G` toggles the grid and `Home` resets the view. The arrow keys step between turns. When you leave a live game, the browser stores the last viewed turn locally for a recap on return.

The page is `http://127.0.0.1:4732`. MCP is `http://127.0.0.1:4732/mcp`. `GET /tools` lists every MCP tool that is registered now: name, description, whether it needs a lease, and its parameters. It accepts the same login as the page. Set `DASHBOARD_PORT` to change the port. The default bind is `127.0.0.1`, and a local client needs no token. To listen on the LAN, set `DASHBOARD_HOST=0.0.0.0` and `DASHBOARD_TOKEN`. Without a token the process refuses to bind beyond loopback. Startup then prints each LAN address. Allow that port in Windows Firewall yourself; the program does not add a rule.

With a token configured, send `Authorization: Bearer <token>` on MCP requests. In the browser, enter the same token at `/login`. A `?token=` query also logs you in and redirects to the address without that parameter. The dashboard and `/events` use an `HttpOnly` login cookie that lasts 180 days. `/logout` clears it.

The page lists past games under 复盘. `GET /pack/<id>` downloads that game's zip, and `POST /pack` uploads one in the same shape. The user's pre-game backup is left out. An existing game, and the game in progress, are not overwritten.

### Automate a game with an MCP client

1. Connect to `/mcp` on the game host. Call `claim` with a unique `client` name. Include the returned `lease` in every call that changes the game.
2. Call `start_game` with a `spec` using the `spec.json` fields above. To resume, find the match in `list_games` and pass its `id` to `resume_game`. This attaches to the same live match or loads the latest save. The client manages the agent’s conversation history.
3. Read `state` and `dialog`, decide what to do and call tools such as `respond`, `move` and `end-turn`. Repeat each turn. Call `checkpoint` once at the start of each turn with dialogs and city windows closed.
4. To pause or finish, call `close_game` and then `release`. To hand off a live match, just call `release`.

`list_games`, `game_status`, and `read_game` need no lease. `status`, `state`, and `dialog` need no lease either. While a command is changing the game they return `busy` and the last snapshot instead of sending another command. Play commands such as `respond` and `move` need the lease. `save-game`, `load-game`, and `quit-game` are not on the gateway. Use `checkpoint`, `resume_game`, and `close_game`.

### Take manual control

The controls at top right show who holds the lease and whether it came from the dashboard or MCP. Claim control when the lease is free. If an MCP client or another browser has it, wait for any command to finish and confirm the takeover. This invalidates the old lease without stopping the MCP client process. After you release control, the client must call `claim` again and read the latest state before continuing.

You can answer a dialog, end a turn, checkpoint, move a unit, change production or set taxes. A dialog whose `via` is `mouse` moves the game host's mouse. Keep the game window visible there.

The gateway accepts one change at a time. A conflicting call returns `busy` immediately without disclosing the lease. The gateway checks the source of every lease. An MCP client can renew or release its lease by name. The browser needs its original lease even if the names match. Disconnecting does not transfer control. An idle lease expires after 10 minutes by default (`GATE_LEASE_IDLE_MS`).

The gateway syncs the lease to the game's DLL, which checks writes and allows reads. Before the game starts, the DLL cannot prevent a separate process from launching a match. See the [gateway protocol](protocol.md#局域网网关) for details.

## Tests

Unit tests do not need the game:

```text
python -m unittest discover -s tests -p "test_*.py"
cd runner && npm test
cd dashboard && npm run check && npm test
ctest --test-dir build -C Release
```

From `dashboard/`, use `npx playwright install chromium` then `npm run test:ui` for browser tests. Set `ATLAS_BROWSER_CHANNEL=chrome` to use an existing Chrome installation. The tests use temporary game directories and a simulated pipe.

`tests/smoke_hello.py` and `tests/session_check.py` start the real game. Run them only when you mean to, with no other match active. `session_check.py` quits the game itself and checks that the install's saves and `.DAT` files are unchanged.

## Environment

`.env` in the project root fills variables that are not already set. `CIV2AGENT_LEASE` is set by the gateway for each call and ignored in `.env`.

| Variable | Meaning |
| --- | --- |
| `CIV2AGENT_GAME` | Directory that contains `civ2.exe`. The process value wins, then `.env`, then `game.json`. |
| `CIV2AGENT_GAMES_DIR` | Where match folders live. Default `games/`. |
| `CIV2AGENT_PYTHON` | Python used by the runner and the dashboard. |
| `CIV2AGENT_LEASE` | Set by the gateway on its own commands. The command line sends it on each pipe request, and the DLL allows writes that carry it. |
| `DASHBOARD_HOST` | Bind address. Default `127.0.0.1`. |
| `DASHBOARD_PORT` | Default `4732`. |
| `DASHBOARD_TOKEN` | Required when the bind is not loopback. |
| `GATE_LEASE_IDLE_MS` | How long the gateway keeps an idle lease, in milliseconds. Default 600000. |
