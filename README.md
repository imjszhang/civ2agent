# civ2agent

[中文](README.zh-CN.md)

Updated 2026-12-16. Version 0.3.1.

civ2agent lets a program play *Sid Meier's Civilization II* Multiplayer Gold Edition the way a person does: through the game's own menus, keys, and dialogs. A small DLL is injected into `civ2.exe`. It runs each command on the game's interface thread and answers a local named pipe. The command line never reads process memory and never writes game data except by asking the game to do what a click or a key would do.

Every call prints one JSON object on one line, always with `"ok"`. The full command contract is [protocol.md](protocol.md) (written in Chinese). This file is how to build, point the project at an install, and run a match.

## Rules

1. **Actions** are only what a player can do in the interface. The DLL calls the game's own handlers. Whether an action is legal, and what it does, is the game's decision.
2. **Information** is only what the player can see on the map, in a city window, or in a dialog. Hidden memory is not reported.
3. **The screen** after a command matches the screen after the same action done by hand.

## Requirements

- A signed-in Windows session. The launcher creates a separate Win32 desktop for Civ2UIA, Civ2 and their dialogs. Use the dashboard or CLI to follow the game. The game window stays off the input desktop during automation.
- *Civilization II* MGE **5.4.0f**, the Chinese interface this tree was written against. Dialog and menu text the agent answers is Chinese (`确定`, `王国`, and so on). `civ2.exe` must be one of the builds the DLL allow-lists; any other hash returns `version_mismatch` and commands fail. The game itself still runs.
- [Civ2UIA](https://github.com/FoxAhead/Civ2-UI-Additions) in the game directory: `Civ2UIALauncher.exe` and `Civ2UIA.dll`. In `Civ2UIALauncher.ini`, leave `bUnitsLimit` at 0. If it is on, commands return `unsupported_limits`.
- Python 3 on `PATH` (or `CIV2AGENT_PYTHON`).
- Node.js 20 or newer, only for the dashboard.
- To compile: CMake 3.15 or newer and a 32-bit MSVC toolset. The game is 32-bit, so the DLL and the launcher must be built with `cmake -A Win32`.

Memory layouts follow [FoxAhead/Civ2-UI-Additions](https://github.com/FoxAhead/Civ2-UI-Additions) (MIT). Those Pascal sources are not copied into this tree.

## Version

The product version is **0.3.1**. Changes are recorded in [CHANGELOG.md](CHANGELOG.md). Numbers follow Semantic Versioning; during 0.x, an incompatible change increments the minor version. A release is the git tag `vX.Y.Z` and the GitHub Release of the same name.

The DLL and CLI use **protocol 6** with **`player_view=1`**. Update the launcher, DLL, CLI and dashboard together. A protocol number alone does not establish player visibility.

## Layout

| Path | Role |
| --- | --- |
| `cli/civ2ctl.py` | One player action or one observation per call. |
| `cli/civ2session.py` | One match in its own folder: start, checkpoint, resume, close. |
| `cli/civ2lib/` | Code shared by the two scripts above: config, pipe, dialogs, command table, saves. |
| `dll/` | `civ2agent.dll`, injected into the game. |
| `launch/main.cpp` | `civ2agent-launch.exe` starts Civ2UIA on a private desktop and verifies the game path and desktop before injection. |
| `desktop/` | `civ2agent-desktop.exe` handles local consent, desktop switching and the independent return watchdog. |
| `protocol.md` | Command reference: arguments, the state object, dialogs, errors. |
| `protocol/schema.json` | Op and field names of the protocol. Tests check the DLL, the CLI and the dashboard against it. |
| `skills/civ2agent/` | Portable agent skill. |
| `cli/civ2library.py` | User library and match memory. |
| `dashboard/` | Local observation page and an MCP gateway on `/mcp`. |
| `~/.civ2agent/games/` | Match folders. Not in git. Override with `CIV2AGENT_GAMES_DIR`. |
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

`civ2session.py` passes the chosen directory to the launcher as `--background-game`. The current launcher also accepts `--game`. Without either option the launcher uses only the `CIV2AGENT_GAME` environment variable. It does not read `.env` or `game.json`, and it does not search upward for `civ2.exe`. `python cli\civ2ctl.py config` prints the directory the command line resolved, and the directory where matches are stored.

## Build

From the project root, with a 32-bit generator:

```text
cmake -S . -B build -A Win32 -DCIV2_REPORT_PROFILE:FILEPATH=
cmake --build build --config Release
```

The Win32 build puts the following runtime files in `build/bin/`.

- `civ2agent.dll`
- `civ2agent-launch.exe`
- `civ2agent-desktop.exe` for optional desktop switching

`build/` is ignored by git. Finish or pause and close any existing game before upgrading. Rebuild the Win32 binaries and the dashboard, restart the gateway, then launch a new game process. Version 6 does not use the old pipe. A mixed installation can report `not_connected` or `protocol_mismatch`.

### Optional reports

The standard build above clears any cached report profile. Four groups default to `null` and require separate review against the installed game's own screens.

| Profile group | Player fields |
| --- | --- |
| `output` | `cities[].output` with the City Status food, shields and trade columns for this turn |
| `improvements` | `cities[].improvement_names` for completed facilities, excluding wonders and the current order |
| `techs` | `civ.tech_names` in the same order as the discovered IDs in `civ.techs` |
| `progress` | `civ.beakers` and `civ.research_cost` together, only where F6 shows both exact numbers |

For a reviewed build, keep independent UI evidence outside the checkout. Follow the [PowerShell example](protocol.md#生成报告证据清单) to write a manifest of lowercase SHA-256 digests for `civ2.exe`, `RULES.TXT`, `LABELS.TXT` and `Civ2UIA.dll`, plus one digest for each approved group. For example, a `techs` entry requires a nonempty file named `profile.txt.techs` beside `profile.txt`. Pass the manifest path as `-DCIV2_REPORT_PROFILE:FILEPATH=<path>` at configuration time. CMake checks the files. The reviewer must verify the meaning, precision and refresh timing against the game. Check the readings independently in an isolated copy before deployment.

The DLL checks the resources again at runtime. Reports stay unavailable outside a stable single-player human turn, during blocking windows or when the resource fingerprints differ. Changing profiles requires rebuilding and restarting the game. MCP cannot enable a group.

## Start the game

```text
build\bin\civ2agent-launch.exe --background-game <directory with civ2.exe>
python cli\civ2ctl.py wait-ready
python cli\civ2ctl.py skip-intro
```

The launcher reuses a ready `\\.\pipe\civ2agent-v6-player1` endpoint. If another game or launcher is already running, it refuses to attach. Check `status` for `protocol=6`, `player_view=1`, `background=true` and `desktop_paused=false`. This separation protects desktop input. The local pipe still has no authentication.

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

When `modal_open` appears, check the action effect and current dialog before continuing. A command may have taken effect and opened a new prompt. Answer each dialog with `respond` and its latest `dialog_id`. For checkboxes, icon rows and two lists, read back the selection before confirming. A film or palace response advances one step. Unknown controls are refused without switching to desktop input.

`state` and grouped reads such as `state --only civ,cities,units` use the same visibility rules. A missing group was omitted, `null` means unknown or unavailable, and zero or an empty list is an observed value. The old city stock and bitmap fields, unit `role` and exact `hp_lost` stay null. Only combine readings from the same turn and point of view.

Request `tiles` only for the map. Explored terrain outside confirmed local sight has `t=null`. Known improvements can remain in `f`. A bit alone cannot establish a resource, city or airbase. Foreign cities can retain their last seen size while their names and owners are unknown. The game reports at most one confirmed foreign unit per square, without orders, stack details or health. An embassy does not unlock hidden information. The intelligence dialog offers only its title and a close option. See [map visibility](protocol.md#地图与外方).

During a match owned by `civ2session.py`, `load-game` and `quit-game` return `session_policy`. `save-game` may write only into that match's `saves/`. Starting, loading, and quitting belong to the session.

## One match

A match is a directory under `~/.civ2agent/games/`. It holds the request, the start settings, notes, a log of every call, one line per turn, snapshots, and saves. Close it and resume it later from that directory.

```text
python cli\civ2session.py guides
python cli\civ2session.py new --spec spec.json --title "Romans"
python cli\civ2session.py new --request "罗马人，国王，大地图"
python cli\civ2session.py setup <match-directory>
python cli\civ2session.py checkpoint
python cli\civ2session.py resume <match-directory>
python cli\civ2session.py close --status paused
python cli\civ2session.py list
```

`new --spec` backs up the user's `.SAV` files, `CIV2.DAT`, and `HALLFAME.DAT`, starts the game, and answers the opening dialogs. The first dialog that is a real choice (usually research) is left for the player. `new --request` only creates the folder; the next step is to write `spec.json` and run `setup`.

New managed games run `checkpoint` automatically at the first playable point of each turn, after mandatory dialogs. Older games still use explicit checkpoints. It saves `saves/T0042.SAV` through the game menu, appends `turns.jsonl`, and records the visible board in `snapshots/` each turn. A second checkpoint preserves the first save and snapshot. The first checkpoint also saves `saves/start.SAV` and reloads it, so later autosaves land in `saves/` instead of the install directory. On `close`, `CIV2.DAT` and `HALLFAME.DAT` are put back, so the agent's match does not change the user's preferences or hall of fame.

Pausing after a same-turn dispatch can create `P0042.SAV` even if the visible board looks unchanged. Further changes get a unique suffix. Resume checks the exact `latest_save`, the decision history and the player board. Missing or corrupt evidence stops play without loading an older save.

Only one match is active (`~/.civ2agent/games/.active`). `new`, `setup`, and `resume` refuse while another match holds the lock.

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
| `agent/strategy/T####.md` | Latest structured plan for that turn. Legacy games retain their original behavior. |
| `agent/decisions/T####.jsonl` | Ordered plans, revisions, actions, outcomes and turn transitions. Only full private packs include these files. |
| `snapshots/` | Visible state, excluding the lease. Turn 1 and every tenth turn use `T####.json`. Other turns use `T####.json.gz`. |
| `pauses/` | Private player snapshots at pause time. `session.json` links the latest pause to the save, instance, snapshot hash and decision position. |
| `saves/` | Only `.SAV` files. The game treats a save's directory as a scenario folder when `GAME.TXT` is present, so nothing else goes here. |
| `turns.jsonl`, `log.jsonl`, `runs.jsonl` | One turn, every command, every agent stretch. |
| `backup/` | The user's files from before the match, with SHA-256 hashes. |

## Portable skill and user data

Copy the entire [skills/civ2agent](skills/civ2agent) directory into your agent's skill search path, for example `.agents/skills/civ2agent` in a Codex project. Use the host's Streamable HTTP `/mcp` endpoint and a dedicated static or short-lived player credential for an external agent. The trusted launcher must [check the role](#choose-the-right-credential) before connecting the model. Never give the model `DASHBOARD_TOKEN`, a browser login or host file access. No checkout is needed on the client.

Data defaults to `%USERPROFILE%/.civ2agent`. Set an absolute `CIV2AGENT_HOME` to move it. Environment variables take priority, followed by the repository .env and the user data .env. To upgrade, close active games, stop the server and run `python cli/civ2library.py migrate` in the old checkout. This copies old games and user guides and rules without replacing existing destinations. The former runner and model configuration are no longer required.

Use 资料库 to edit, version, copy and exchange Markdown guides, rules and JSON presets. A match keeps the selected texts. Administrators can import a trusted SAV under a fresh ID and resume to establish identity. Full ZIPs include private logs and saves but omit backups. Keep them with trusted archive and recovery tools. A review ZIP contains filtered summaries, turn rows and snapshots and cannot be resumed. Check names and titles before sharing.

Review snapshots use frame-local references. Older snapshots without `player_view=1` are labeled `visibility="legacy-limited"`. They omit terrain, foreign cities and units, precise research progress and unverified reports. Original files stay unchanged and may contain private data. Never pass them directly to a playing model. See [review and legacy data](protocol.md#复盘与旧记录).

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
| 对局比较 · Compare | Compare up to four games by city count, total city size, treasury, technologies, units and token usage. |

In the demo, select T40 and choose 对照 T48 的结果. The journal distinguishes agent reports from observations and derived estimates. City silhouettes illustrate the year, city size and available facility count. Foreign markers use the same colors as the roster. The map never infers borders. With the map focused, `G` toggles the grid and `Home` resets the view. The arrow keys step between turns. When you leave a live game, the browser stores the last viewed turn locally for a recap on return.

### Choose the right credential

The default gateway listens on `127.0.0.1:4732`. Set `DASHBOARD_PORT` to change the port. For LAN access, set `DASHBOARD_HOST=0.0.0.0` and `DASHBOARD_TOKEN`. The gateway refuses to listen off loopback without an admin token. It does not change Windows Firewall. Without tokens, local clients have admin access.

- **Administrator** — Use `DASHBOARD_TOKEN` for the [dashboard](http://127.0.0.1:4732/), management MCP, imports and a separate archive process. The browser accepts it at `/login` and sets a 180-day HttpOnly cookie. `/logout` clears it. The administrator can inspect `GET /tools`, download `GET /pack/<id>`, upload `POST /pack` and recover games. Uploads cannot replace existing matches.
- **Static player** — Set a distinct `DASHBOARD_PLAYER_TOKEN` alongside the admin token and restart the gateway. Neither token may have surrounding spaces. All connections using that token share one new match until the gateway restarts. After a restart an administrator must handle that match.
- **Player for one segment** — A trusted controller uses the admin-only `lifecycle_control` tool to issue a fresh player credential for each segment. This mode requires `DASHBOARD_TOKEN`. The static player token is optional. The task binding survives a gateway restart. Verify the original task and issue a new grant before reconnecting.

**Preflight** — Before starting the model, the trusted client sends `HEAD /mcp` with the candidate player Bearer token and no `Mcp-Session-Id`. Require HTTP 204 and `X-Civ2-Access: player`. Stop on `admin`, a missing header, or any other response. This check does not open an MCP session or touch the game. Never pass the admin credential to the model.

For either player mode, send `Authorization: Bearer <player-token>` to `http://127.0.0.1:4732/mcp` or its LAN equivalent. Only put that player credential in the model’s MCP client. Confirm `access="player"`, `player_view=1`, `protocol=6` and `turn_records=1` in `server_info`. Inspect this session’s tool list. Player credentials cannot access dashboard pages, private packs, raw saves or administrator sessions. Keep game files, admin credentials, browser logins and archive tools out of the model’s environment. See [role restrictions](protocol.md#玩家与管理员).

### Visiting the game desktop on Windows

This experimental feature is off by default and still needs attended testing. Install protocol 6 with `build/bin/civ2agent-desktop.exe`, set `CIV2AGENT_DESKTOP=1` and restart the gateway in the signed-in Windows session. The entire input desktop will change. Finish typing or dragging first.

1. In the live dashboard, open 观战 → 操作台 → 请求切到游戏桌面. A Windows user has 30 seconds to approve. Play can continue until approval. A new operation or a change of control invalidates the request. Watching, taking over the lease and using MCP never switch desktops.
2. After local approval, automation pauses. Inspect or play the game directly. Click 返回原桌面 or press `Ctrl+Alt+F11` to return without restarting Civ2. The browser does not stream the screen.
3. Review the changes on Windows. Only an explicit opt-in, an ordinary return and an unchanged visible position can skip this second confirmation. At `recheck`, obtain a new lease, inspect the live position and make a fresh decision.

Locked sessions, an unavailable hotkey, a minimized game or an unresolved operation may prevent entry. The helper also refuses entry if Windows cannot start a watchdog independent of the host terminal's job. After an interruption, request another local review in the original Windows session. Manual saves, loads and game replacements do not support automatic continuation. For an exited process, preserve the backup and active lock until [recovery](protocol.md#人工切换游戏桌面).

### Automate a game with an MCP client

1. Preflight the assigned player credential with `HEAD /mcp` and require HTTP 204 with `X-Civ2-Access: player`. Connect using that player credential, inspect `server_info`, `read_game` and `list_games`, then `claim` with a unique `client` name when authorized. Keep the lease private. Supply it and a globally unique `request_id` for each business write.
2. Use `start_game` with a `spec` as above. Omit `id` both in the request and in the spec. For a live handoff of the same game, check the instance and call `recover_game` after claiming. Only use `resume_game` for the authorized match’s verified pause.
3. Verify `id`, `instance_id`, `game_pid` and `turn`. Read `status`, `state` and `dialog`. Actions require the match and instance IDs and the current turn. Use the latest `dialog_id` for responses. Read the current owned units and cities to bind their `index` references. Refresh them after every reload or change of player segment. Only use dialog option indices inside that dialog.
4. Check `checkpoint.verified` and its turn in the start or action response. The host handles checkpoints. Submit `write_strategy` with `turn`, `text` and ordered `steps`. Link actions with `plan_id` and a one-based `step`. A static player can give a short `decision` for an unplanned choice. A segment grant requires a current plan except for `respond` and `close-city` with a matching `dialog_id` and a `decision`.
5. To pause, use `close_game(status="paused")`, check `saved`, `exited`, `restored`, `unlocked` and `latest_save`, then `release`. To hand off a running game, write updated notes, `release` and verify the game is still live and unclaimed. Ending a game or recovering an exited process requires the administrator.

Player `read_game` is a restricted status summary. Read the current board with `state`. Only verified notes and strategies submitted through this player scope are available via `read_record`. A busy, stale or mismatched response is a reason to stop and check. Do not retry with administrator credentials.

### Continue a match across agent sessions

The trusted supervisor on macOS or Linux can use the packaged v1/v2 client without a checkout. Build the private tarball in this repository with `npm pack --pack-destination "$OUT"`, then run `npm install --offline "$OUT/civ2agent-client-1.1.0.tgz"` in the consuming project. Use an existing output directory, Node.js 20+ and Python 3.9+ on PATH. The client includes the operating instructions and uses only the Python standard library.

### Independent executions (v2)

Choose `recordMode: 'managed'` or `'generic'` in the trusted supervisor for a new task. Pass `record_mode` to preflight and require `execution_records: 2`. Keep the same mode when resuming. Omission retains the v1 protocol. The original game rules, access checks, grant deadlines and per-turn budget apply to all modes.

In v2 the host records game facts in `executions/`. It needs no strategy library. Private plans, justifications and handoff notes belong to the player. For managed actions, persist the decision locally before invoking the supplied `register` callback. Bind the same action request ID, player-visible parameters, game, instance and turn on the player MCP. A registration is single-use and does not execute anything. Generic grants skip registration. Keep uncertain outcomes pending and check the original request before taking further action.

Pass a `verifyPrivate(task)` callback to managed `runTask` calls. Check the local decisions against the final archive and throw on a mismatch. The bundled `skillText()` describes v1. Supply player instructions for v2. See the [protocol](protocol.md#独立执行记录-v2).

```js
import { createClient, inspectTask, runTask, skillText, stateDigest } from 'civ2agent-client';
const client = createClient({ url, credential, root, hostId });
const capabilities = await client.preflight({ record_mode: 'managed' });
```

Provide a gateway origin without `/mcp`, the absolute path to a regular administrator token file, an absolute archive root and a stable source ID. The read-only preflight checks the administrator role, protocol, tools, optional library entries and occupancy. It does not issue a player grant. Confirm the player role separately for each segment. Keep the administrator token, client object and archive away from the model.

Pass `client.control`, `client.sync`, `stateDigest` and your runtime's `execute` callback to [runTask](cli/lifecycle.mjs). For v1, call `await skillText()` for the operating instructions. `runTask` supports `new` and `resume` with a target turn or time limit and a separate per-segment budget. `inspectTask` can check progress or request `pause` or `stop`. Both requests preserve the game for later play. Before resuming, call `await client.verifyLocal(task)` on the original task record. This checks the local archive without reading the token file or connecting to the gateway. Remote ownership and live state still need to match.

1. Issue one grant per segment. On a live handoff keep the same process and instance. The next agent claims a new lease, calls `recover_game` and reads a full `state` without `only`. Check `game_status`, `dialog`, compact context, notes and strategy. Get fresh entity references and submit a plan for the remaining steps.
2. To pause, verify the save, exit, file restoration and lock release. On `resume_game` require a new instance, the same match, `pause_verified=true`, the exact filename and the expected `record_seq`. Finish pausing A before explicitly starting B. Select A’s original task to return to it.
3. Verify the private archive on the client computer before starting another segment. A missing reply, network outage or full disk can leave a task in `recovery_required`. Use `reconcile` to verify prior evidence or `protect` to attempt a safe pause without advancing. A later download preserves the original failure report. A return to the menu or a process exit alone cannot establish victory or defeat.

See the [control API](protocol.md#跨会话管理同一局) and [Mac task and archive guide](protocol.md#mac-任务与归档回执).

### Take manual control

The controls at top right show who holds the lease and whether it came from the dashboard or MCP. Claim control when the lease is free. If an MCP client or another browser has it, wait for any command to finish and confirm the takeover. This invalidates the old lease without stopping the MCP client process. After you release control, the client must call `claim` again and read the latest state before continuing.

After a lost reply the dashboard queries the receipt by its original request ID. You can look it up again after a page refresh. MCP clients can call `read_game(request_id)`. If the result is uncertain, pause and check `recovery_required` in the `recover_game` response. Never replay a command to check its effect.

You can answer a dialog, close a city window, end a turn, checkpoint, move a unit, change production or set taxes. These use the same background actions as MCP. If a control cannot be identified, inspect the latest game state before continuing.

The gateway accepts one change at a time. A conflicting call returns `busy` immediately without disclosing the lease. The gateway checks the source of every lease. Both MCP clients and browsers need their original lease to renew or release it, even if the names match. Disconnecting does not transfer control. An idle lease expires after 10 minutes by default (`GATE_LEASE_IDLE_MS`).

The gateway syncs the lease to the game's DLL, which checks writes and allows reads. Before the game starts, the DLL cannot prevent a separate process from launching a match. See the [gateway protocol](protocol.md#局域网网关) for details.

## Tests

Unit tests do not need the game:

```text
python -m unittest discover -s tests -p "test_*.py"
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
| `CIV2AGENT_GAMES_DIR` | Where match folders live. Default `~/.civ2agent/games/`. |
| `CIV2AGENT_PYTHON` | Python used by the dashboard. |
| `CIV2AGENT_LEASE` | Set by the gateway on its own commands. The command line sends it on each pipe request, and the DLL allows writes that carry it. |
| `DASHBOARD_HOST` | Bind address. Default `127.0.0.1`. |
| `DASHBOARD_PORT` | Default `4732`. |
| `DASHBOARD_TOKEN` | Administrator credential. Required off loopback and whenever the player role is enabled. |
| `DASHBOARD_PLAYER_TOKEN` | Optional static MCP player credential for one new game per gateway process. |
| `CIV2AGENT_DESKTOP` | Set to `1` to enable requests to visit the game desktop. Off by default. Requires local confirmation. |
| `GATE_LEASE_IDLE_MS` | How long the gateway keeps an idle lease, in milliseconds. Default 600000. |
