# civ2agent

[中文](README.zh-CN.md)

Updated 2026-12-30. Product 0.3.1 · Private client 2.28.0.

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

The product version is **0.3.1**. Changes are recorded in [CHANGELOG.md](CHANGELOG.md). Numbers follow Semantic Versioning. During 0.x, an incompatible change increments the minor version. A release is the git tag `vX.Y.Z` and the GitHub Release of the same name.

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
| `cli/civ2library.py` | Game presets and native saves. |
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

The standard build above clears any cached report profile. Seven groups default to `null` and require separate review against the installed game's own screens.

| Profile group | Player fields |
| --- | --- |
| `output` | `cities[].output` with the City Status food, shields and trade columns for this turn |
| `improvements` | `cities[].improvement_names` for completed facilities, excluding wonders and the current order |
| `techs` | `civ.tech_names` in the same order as the discovered IDs in `civ.techs` |
| `progress` | `civ.beakers` and `civ.research_cost` together, only where F6 shows both exact numbers |
| `score` | F9 total and displayed components under `reports.score` |
| `demographics` | F11 values and ranks for the player's own civilization under `reports.demographics` |
| `finance` | F5 own city revenue, science, upkeep and national totals under `reports.finance` |
| `economy`, `citizens`, `stocks`, `worked`, `wonders` | Own city screens under `reports.city_management`, independently verified per group |

The client requires `game_reports=2` at connection time. Each of the four fields can still be null. F9, F11 and city management require an additional, pinned 32-bit calculation engine at build time. See [report semantics and build checks](docs/national-reports.md).

For a reviewed build, keep independent UI evidence outside the checkout. Follow the [PowerShell example](protocol.md#生成报告证据清单) to write a manifest of lowercase SHA-256 digests for `civ2.exe`, `RULES.TXT`, `LABELS.TXT` and `Civ2UIA.dll`, plus one digest for each approved group. For example, a `techs` entry requires a nonempty file named `profile.txt.techs` beside `profile.txt`. Pass the manifest path as `-DCIV2_REPORT_PROFILE:FILEPATH=<path>` at configuration time. CMake checks the files. The reviewer must verify the meaning, precision and refresh timing against the game. Check the readings independently in an isolated copy before deployment.

The DLL checks the resources again at runtime. Reports stay unavailable outside a stable single-player human turn, during blocking windows or when the resource fingerprints differ. Changing profiles requires rebuilding and restarting the game. MCP cannot enable a group.

## Start the game

```text
build\bin\civ2agent-launch.exe --background-game <directory with civ2.exe>
python cli\civ2ctl.py wait-ready
python cli\civ2ctl.py skip-intro
```

The launcher reuses a ready `\\.\pipe\civ2agent-v6-player1-reports2` endpoint. If another game or launcher is already running, it refuses to attach. Check `status` for `protocol=6`, `player_view=1`, `background=true` and `desktop_paused=false`. This separation protects desktop input. The local pipe still has no authentication.

### Multiple games in one Windows session (experimental)

Use the [P3 instance pool](docs/instance-pool.md) for an explicitly sized set of isolated gateways and a queued Mac player. It reserves ports 4732 and 4733 for existing deployments. The two-copy check below is a separate, live Windows diagnostic.

Build this version on an idle test host. Create a local parent directory outside both the installed game and live data. From a clean PowerShell session, prepare two independent copies and run the live test. It starts disposable games, changes rates, saves, exits and reloads them. It leaves their records for inspection.

```powershell
$a = python cli\civ2slot.py --source D:\Civ2 --parent D:\Civ2Tests | ConvertFrom-Json
$b = python cli\civ2slot.py --source D:\Civ2 --parent D:\Civ2Tests | ConvertFrom-Json
python tests\dual_slot_check.py $a.slot_dir $b.slot_dir
```

For separate controllers, set `CIV2AGENT_SLOT_DIR` to the matching `slot_dir` in each process. Use `civ2session.py new` or `resume` to launch. Check `civ2ctl.py config` and `status` before acting. Each optional dashboard needs its own port and token. See [instance isolation](protocol.md#实例隔离).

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

For exclusive local use run `python cli/civ2session.py new --spec spec.json --record-mode generic`. Automated players use a segment grant. The host checkpoints each playable turn after required dialogs. A pause after a same-turn change can add a P save. Verify exit, file restoration and lock release.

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
| `spec.json` | Game settings |
| `executions/` | Per-turn execution records and chain head |
| `snapshots/` | Visible state, excluding the lease. Turn 1 and every tenth turn use `T####.json`. Other turns use `T####.json.gz`. |
| `pauses/` | Private player snapshots at pause time. `session.json` links the latest pause to the save, instance, snapshot hash and execution position. |
| `saves/` | Only `.SAV` files. The game treats a save's directory as a scenario folder when `GAME.TXT` is present, so nothing else goes here. |
| `backup/` | The user's files from before the match, with SHA-256 hashes. |

## Dashboard and MCP

Start the gateway on the Windows computer running the game. **The player program starts games and executes validated decisions over MCP.** It can run on the game host or another computer. The gateway executes game commands through `civ2session.py` and `civ2ctl.py`. The dashboard lets you watch, review and intervene manually. It never launches an agent.

```text
cd dashboard
npm ci
npm start
```

`npm start` builds the Vue UI with Vite before starting the server. Run `npm ci` once after upgrading. [Open the dashboard](http://127.0.0.1:4732/) to wait for a live match or explore the [read-only demo](http://127.0.0.1:4732/#demo).

### Player and administrator

Set a private `DASHBOARD_TOKEN` for administration. A trusted supervisor issues a fresh grant through `lifecycle_control` for each segment with an explicit `managed` or `generic` mode. A managed player stores decisions locally and registers each action before execution. A generic grant does not require registration. Only the temporary player credential reaches the player. The host needs no strategy library. Use the dashboard for observation, review, saves and manual control.

See the [player handbook](skills/civ2agent/SKILL.md) and [control protocol](protocol.md#跨会话管理同一局). Back up the deployment, preserve request journals and used grant hashes, and keep historical games outside the live game directory. Old packages cannot restore ownership.

### Visiting the game desktop on Windows

This experimental feature is off by default and still needs attended testing. Install protocol 6 with `build/bin/civ2agent-desktop.exe`, set `CIV2AGENT_DESKTOP=1` and restart the gateway in the signed-in Windows session. The entire input desktop will change. Finish typing or dragging first.

1. In the live dashboard, open 观战 → 操作台 → 请求切到游戏桌面. A Windows user has 30 seconds to approve. Play can continue until approval. A new operation or a change of control invalidates the request. Watching, taking over the lease and using MCP never switch desktops.
2. After local approval, automation pauses. Inspect or play the game directly. Click 返回原桌面 or press `Ctrl+Alt+F11` to return without restarting Civ2. The browser does not stream the screen.
3. Review the changes on Windows. Only an explicit opt-in, an ordinary return and an unchanged visible position can skip this second confirmation. At `recheck`, obtain a new lease, inspect the live position and make a fresh decision.

Locked sessions, an unavailable hotkey, a minimized game or an unresolved operation may prevent entry. The helper also refuses entry if Windows cannot start a watchdog independent of the host terminal's job. After an interruption, request another local review in the original Windows session. Manual saves, loads and game replacements do not support automatic continuation. For an exited process, preserve the backup and active lock until [recovery](protocol.md#人工切换游戏桌面).

### Continue a match across agent sessions

The trusted supervisor on macOS or Linux can use the packaged v2 client without a checkout. Build the private tarball in this repository with `npm pack --offline --ignore-scripts --pack-destination "$OUT"`, then run `npm install --offline "$OUT/civ2agent-client-2.28.0.tgz"` in the consuming project. Use an existing output directory, Node.js 20+ and Python 3.9+ on PATH. The client includes the operating instructions and uses only the Python standard library.

For a pinned player build, pass this checkout to the player’s offline setup command. It normalizes file permissions before packing, so a standalone tarball from a different checkout can have a different digest.

A new turn-target task may opt into `singleSession: true` with enough turn budget for its target. Segment expiry requests a pause without rotating to another player.

For managed games, client 2.28.0 uses incremental exports only after an authenticated full export advertises `X-Civ2-Delta: 1` and the local baseline matches the game. Each update verifies the reconstructed files and execution history. A failed check stops the sync. Handoff, close and final verification use full exports. Keep the entire archive root when backing up. Versions with a `storage` manifest depend on shared append-only files.

The default per-sync deadline is 125 seconds. Use `syncTimeoutMs` to shorten it. The optional `sync-timing-N.jsonl` log records diagnostic timing for segment N. A timeout leaves the action outcome to be verified from the original receipts. Never replay a game action to compensate for a missed receipt. See [archive acceptance checks](docs/acceptance.md).

The optional `turn_controls=1` capability describes the wire format. Verify `state.turn_controls.wait_at_turn_end` in the live match. For `order` and `found-city`, explicitly select the target and check its current command, caption and enabled state. A null menu or an unsupported action cannot authorize a click. See [the protocol](protocol.md#turn_controls).

The 2.28.0 client requires `action_paths=1` and `lease_timing=1`. See [action dispatch and evidence](protocol.md#action_paths) for the per-command routes and labor receipt v2. Upgrade the DLL, CLI, gateway and client together for new matches. The holder can read the remaining lease and grant times without renewing either. The client checks the restricted player capability before claiming the game. Read the current `dialog.window_actions` before each response, including changes within a turn. Discard an obsolete reply only after verifying a refusal before registration, or a matching pre-dispatch refusal in the gateway journal and the synchronized v2 execution log. The second case consumes the request and requires exactly one intent and one blocked result. Re-read the window and ownership before a new decision. Stop on missing or ambiguous evidence. If a window disappears while the new turn still awaits a save, the authorized player may use `settle_checkpoint` once for that exact arrival. Reads never save a game. After a production prompt, a named city can remain open with `modal: false`. Use the current window permissions and its bound city reference before closing it.

Pass a `verifyPrivate(task)` callback to managed `runTask` calls. Check the local decisions against the final archive and throw on a mismatch. The bundled `skillText()` describes the player API. Supply player instructions for v2. See the [protocol](protocol.md#独立执行记录-v2).

```js
import { createClient, openPlayer, inspectTask, runTask, skillText, stateDigest } from 'civ2agent-client';
const client = createClient({ url, credential, root, hostId });
const capabilities = await client.preflight({ record_mode: 'managed' });
```

For each segment, the player's `execute` opens one connection with `await openPlayer({url, token, signal, switches, onSession, onTool})` using the temporary bearer and callbacks supplied by `runTask`. Start with `await player.call('server_info')`. Await every call, including the supervisor's registration of each managed action. Verify release before exiting and call `await player.close()` in a `finally` block. The supervisor supplies `switches` and the trusted player persists its host and settings in `player.json` before the first grant.

Require `lifecycle_receipts: 1` on both connections. Before `start_game`, `resume_game` or `close_game`, the client persists a request ID, parameter digest and authorization context. If the response is lost, the supervisor can query `lifecycle_control` with `op=receipt` for that exact request without changing the host. Only a confirmed result under the same live grant, session and lease can advance the original invocation. No write is retried. Preserve the switch files and the event stream for `verifySwitches`. A later `inspectReceipt` is diagnostic only.

One execution segment can include many independent model calls. The player program prepares visible context, validates decisions and sends gameplay requests. The supervisor can independently confirm a missing lifecycle response through the trusted management channel. Keep credentials, leases and transport objects out of all model calls.

Provide a gateway origin without `/mcp`, the absolute path to a regular administrator token file, an absolute archive root and a stable source ID. The read-only preflight checks the administrator role, protocol, tools, execution records and occupancy. It does not issue a player grant. Confirm the player role separately for each segment. Keep the administrator token, client object and archive away from the model.

Pass `client.control`, `client.sync`, `stateDigest` and the player program's `execute` callback to [runTask](cli/lifecycle.mjs). Call `await skillText()` for the operating instructions. `runTask` supports `new` and `resume` with a target turn or time limit and a separate per-segment budget. `inspectTask` can check progress or request `pause` or `stop`. Both requests preserve the game for later play. Before resuming, call `await client.verifyLocal(task)` on the original task record. This checks the local archive without reading the token file or connecting to the gateway. Remote ownership and live state still need to match.

For an interrupted task use `await client.verifyInterruption(task, {events, archive})` with the original, ordered rows of `events.jsonl` and `archive.jsonl`. This reads the local archive without a credential. It checks the same-turn pause, execution chain, shutdown writes, release and the stored response to the matching revocation. The returned `status` describes the archived game. The task remains interrupted. The player separately verifies its own decision history. Every new grant for an existing game must match the generation observed before the request.

If the model stops unexpectedly, first disconnect it and drain accepted callbacks. The executor records the same fixed error code in `segment.failure` and `segment.interruption.failure`, then calls `onInterruption(code)` under the original grant. Repeat the visible dialog, state and lease checks. Only a matching, unambiguous city screen may be closed once. Managed mode still requires registration. After verifying a clear board, pause on that same turn, confirm exit and release the lease. Return `{status:'interrupted',failure:code}` only after these checks. The supervisor independently checks the pause snapshot, execution head and revocation. The remote game is paused while the local task stays `interrupted` with `pause_verified: true`. Ordinary resume refuses this task. Leave unresolved activity for inspection. Never use a new protect grant to issue a game action.

### Game pages and gateway restarts

The gateway verifies controls and lists by their native windows. Palace scenes, encyclopedia pages and intelligence reports can use a typed game view without a window handle. Read the current options again after each response. Unsupported views stop writes. A revoked session can retain a raw archive without certifying the action.

Background games launch independently of the gateway. Normal shutdown checks the live process and refuses to stop during an active grant, lease or pending operation. After a verified process exit and file restoration, explicit reconciliation reports the gap between the last save and the execution log. The interrupted task cannot resume. See [the protocol](protocol.md#网关重启与已退出的对局).

### Continuing the same game after a verified stop

Keep the original target and per-segment limits. The player holds one family lock, retains every parent and creates a fresh copy of the latest verified task under `<dir>/<name>.attempts/<positive integer>`. Use the original `dir` and `name`. Supply the new `attempt`, a `verifyContinuation(source)` callback, and no goal or time overrides. Choose the operation from the last recorded outcome.

- Use `op: 'continue-interrupted'` for a protected model interruption. Use `op: 'resume'` for a verified user pause or stop, even if earlier segments were interrupted. Only the latest eligible attempt may receive a new grant. Managed play still requires `verifyPrivate`.
- Pass the current attempt to `inspectTask`. A user request creates a pending `request.json`. The supervisor checks the matching stop reply, archive and grant revocation before consuming the request. A verified pause retains the receipt as `request-N.json` for segment N. Call `verifyStopRequests(folder,task)` to check this history offline. A pending or contradictory record blocks continuation. Preserve the files and inspect the original request rather than retrying.
- Ordinary resume without an attempt rejects interrupted history. Omitted limits inherit the task budget, segment timeout and grace period. Reaching the fixed turn target blocks another grant for the same goal even if the final reason was a user stop.

The callback receives a clone of the parent under the runner lock before editing the copy and again after remote preflight, before the grant. Return `true` or `{ok:true}` only after checking the latest eligible attempt, frozen goal, public proof and private history.

For earlier pauses use `client.verifyLocal(task, {historical:true})`. For protected interruptions use `client.verifyInterruption(task, {events, archive, historical:true})` with the original records. Both check a pinned archive version and its prefix in the current archive without moving the pointer. Only the current version can authorize play. The proof includes native save and full player view digests and a continuity digest excluding transient notices.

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
| `CIV2AGENT_DESKTOP` | Set to `1` to enable requests to visit the game desktop. Off by default. Requires local confirmation. |
| `GATE_LEASE_IDLE_MS` | How long the gateway keeps an idle lease, in milliseconds. Default 600000. |
