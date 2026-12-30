# Changelog

Product versions follow Semantic Versioning. During 0.x, an incompatible change
increments the minor version. A release is the git tag `vX.Y.Z` and the GitHub
Release of the same name.

This number is not the DLL/CLI protocol. That contract is protocol 6.
`cli/civ2ctl.py` and the injected DLL change together.

## [Unreleased]

- Private client 2.28.0 adds verified incremental exports for managed games. Match the Windows gateway and client to the same source revision. Archive backups must include the shared files used by intermediate versions. Handoff, close and final verification still use full exports.
- Apply one 125-second default deadline across each archive sync. Report stage timings separately from execution evidence. See [archive acceptance](docs/acceptance.md) and the [offline T100 analysis](tests/bench/T100.md).
- Route movement and city labor through game handlers. Bind modal actions to their live owners and guard nested callbacks. Verify research selection and use the actual page close handler.
- Bind each write to a call ID and a supported action path. Labor attempt v2 distinguishes no call, entered and returned. Verify no-call refusals against a complete post-close observation.

- Expose the verified revolution menu, a city labor command and two exact unit orders for rehoming and disbanding. Check the selected target, visible resource map and actual outcome.

- Keep the original outcome of each uncertain city closure during one turn transition. The client and gateway verify every new target, then reconcile the requests in order against one automatic save. A repeated city or a missing resolution stops play.

- Journal the native save and its execution head before publishing the checkpoint files. Retry Windows sharing conflicts within a bounded interval. A matching live session can finish a prepared publication without repeating native input. Incomplete checkpoints block export and slot reuse.

- Add an opt-in pool of isolated Windows games, bounded admission and per-slot credentials, saves, settings and process checks. The existing single-game gateway remains available.
- Give authorized player status checks a separate read path during slow operations. Validate ownership on both sides of the read. A status read cannot renew a lease or replay an action.
- Add a read-only spectator overview with simultaneous maps and per-game navigation.
- A verified turn advance can now stay pending across a city or mandatory tax prompt that opens a different dialog. The gateway and Mac client verify each new target and the final automatic save. The original effect stays unknown, and the player cannot repeat the unresolved command.

- Add an opt-in Windows desktop visit with local approval, a return button, Ctrl+Alt+F11 and an independent watchdog. During a visit the gateway, CLI and DLL pause game writes. Resuming requires a new lease and a live readback. The experimental feature is disabled by default until attended verification.

- The launcher runs Civ2UIA and Civ2 on a separate Win32 desktop. The DLL rejects writes if isolation cannot be verified. Upgrade the launcher, DLL, CLI and dashboard together. The v6 pipe is separate from older versions. Attaching to a manually started game is no longer supported.
- Wonder films, palace upgrades, council choices, checkboxes, icon rows and two-list dialogs now use game controls without taking over the desktop. Read the refreshed selection or scene before the next response. Replay stops on a failed write.

- MCP clients can check write receipts by request ID after reconnecting. The gateway rejects duplicate IDs in its bounded in-memory history and pauses writes after an uncertain outcome until the lease holder verifies the live game with `recover_game`. The observation page offers the same check and disables game actions while paused. A disconnected pipe alone no longer counts as proof of process exit during recovery or cleanup.
- `get_context(compact=true)` keeps game identity, strategy and notes together without lengthy reference material for clients with response limits.

- New games can select a specific city style by its icon label or confirm the default. Returning to the main menu prefers Cancel and stops if the dialog does not change.
- `cli/civ2archive.py` downloads verified, versioned game archives on macOS and Linux and supports offline verification and review. `pack_game` reports the ZIP SHA-256 and downloads support ETag and If-Match.
- CLI and MCP results for end-turn, found-city, move, goto and close-city now include observed turn changes, action effects and interaction hints. Unconfirmed effects remain unknown. The portable skill explains delayed acknowledgements and refreshing entity indexes after reload.

- `checkpoint` checks that the game is this match before saving: the same civ, leader, human player and difficulty, and a turn no earlier than the one recorded. Otherwise it returns `wrong_game` and writes nothing.
- A match records its game process. When that process leaves the match for the main menu, `checkpoint` and `context` mark the match `ended` with the reason. `checkpoint` then returns `game_over`, `resume` refuses the match, and the runner stops starting segments. A restarted game only gets `not_in_game`.
- Once a match has started, `respond` refuses the main menu and the start dialogs with `session_policy`. A run of `respond` no longer starts a new game over a lost one.
- The dashboard refuses, with 403 `forbidden`, a write whose `Origin` is another page, and any request whose `Host` is not loopback when there is no token. `/play`, `/rule` and `/pack` POSTs need a JSON or zip `Content-Type` (415 otherwise).
- An uploaded pack entry cannot inflate past its declared size. At most 32 MCP sessions stay open; one idle for 30 minutes is closed, and the least recently used goes when the limit is reached.
- Automated play through the gateway now starts in the MCP client. The dashboard supports watching, reviewing and manual intervention. It no longer launches agents or batches. Removed `/play` operations `run` and `stop`, `GET /targets` and `GET /guides`. The bundled runner has been removed. Install the portable skill from `skills/civ2agent` in the client.
- Browser and MCP leases are checked separately. A conflicting claim no longer reveals the lease or takes over when the game disconnects. A confirmed dashboard takeover uses the displayed lease revision and invalidates the previous lease between commands.
- User data defaults to ~/.civ2agent. Use `python cli/civ2library.py migrate` before resuming old games. Added a versioned asset library, SAV transfer, review-only archives and MCP handoff records.
- Tests use temporary guides instead of the local ones. GitHub Actions runs the Python and dashboard tests and the Win32 MSVC build with `ctest`.

## [0.3.1] - 2026-12-06

- The runner passes `CIV2AGENT_LEASE`, `CIV2AGENT_GAMES_DIR`, and `CIV2AGENT_PYTHON` into the agent. The dashboard token is not passed.
- A lease stays pinned for the whole dashboard play run. The agent's own writes never touch the dashboard, so idle time was dropping the lease about ten minutes in.
- A named `hold` takes over a lease the DLL adopted from a write that named no client. An unnamed holder is no longer reported as "别人".
- The dashboard retries a missing pipe for the connect window. The DLL closes its one instance before opening the next, and that gap was shown as "游戏没有开" while the match was running. A pipe that stays missing clears the old picture.
- The command line reports `timeout` when another client holds the pipe, and `not_connected` only when the pipe never appears. A busy pipe no longer starts a second game or looks like a protocol mismatch.

## [0.3.0] - 2026-12-06

- The launcher takes the game directory only from `--game` or the `CIV2AGENT_GAME` environment variable. `python cli/civ2ctl.py config` prints the directory the command line resolved.
- Pipe fields are listed in `protocol/schema.json`. Tests check that list against the DLL, the command line, the dashboard types, and this protocol.
- The command line and the dashboard are split into smaller modules. The commands, the page, and the pipe protocol are unchanged.

## [0.2.0] - 2026-12-06

- The dashboard reads the game over the named pipe. It asks for the map again when the turn changes, a write has just finished, or the last map is five seconds old. A read no longer makes a write wait.
- Leases live in the injected DLL. A write carries `lease`; a read does not. The dashboard tells the DLL when a lease is taken or given back, releases the previous lease before taking a new one, and retries a hand-back the pipe was too busy to accept. `games/.active` is created so two matches cannot take it at once, and a lock whose directory is gone is dropped.
- One command runs at a time. A command that finishes inside a nested game loop no longer clears the next command.

## [0.1.0] - 2026-12-06

- First numbered release. This tree is the baseline: the injected DLL and launcher,
  the Python command line, the agent runner, and the local dashboard.
- The runner depends on js-agent-runtime 0.3.2.
