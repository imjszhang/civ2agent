# civ2agent

[English](README.md)

2026-12-30 更新。产品 0.3.1 · 私有客户端 2.28.0。

civ2agent 让程序像人一样玩《席德·梅尔的文明 II》多人黄金版：只走游戏自己的菜单、按键和对话框。一个小 DLL 注入 `civ2.exe`，在游戏的界面线程里执行命令，经本机命名管道回答。命令行不读进程内存，也不改游戏数据，只请游戏去做一次点击或按键会做的事。

每次调用在 stdout 打一行 JSON，一定有 `"ok"`。命令的完整约定在 [protocol.md](protocol.md)。本文件说明怎么编译、怎么指向一份安装，以及怎么开一局。

## 规则

1. **操作**只做玩家在界面上能做的事。DLL 调用游戏自己的处理函数。能不能做、做成什么样，由游戏决定。
2. **信息**只给玩家在地图、城市窗口和对话框里看得到的。内存里有、画面上没有的，不报。
3. **画面**在命令之后，和玩家亲手做完同一件事之后一样。

## 环境

- 已登录的 Windows 会话。启动器把 Civ2UIA、Civ2 和各自的弹窗放在独立的 Win32 桌面。日常桌面上看不到游戏窗口，通过观察页或命令行查看和操作。
- 《文明 II》多人黄金版 **5.4.0f**，本仓库按中文界面编写。agent 要回答的对话框和菜单是中文（「确定」「王国」等）。`civ2.exe` 必须是 DLL 允许的那几份；其他哈希返回 `version_mismatch`，命令失败，游戏本身仍可玩。
- 游戏目录里要有 [Civ2UIA](https://github.com/FoxAhead/Civ2-UI-Additions)：`Civ2UIALauncher.exe` 和 `Civ2UIA.dll`。`Civ2UIALauncher.ini` 里的 `bUnitsLimit` 保持 0。打开后命令返回 `unsupported_limits`。
- `PATH` 上的 Python 3（或用 `CIV2AGENT_PYTHON` 指定）。
- 只要跑 观察页，才需要 Node.js 20 或更新。
- 编译需要 CMake 3.15 或更新，以及 32 位的 MSVC。游戏是 32 位的，DLL 和启动器必须用 `cmake -A Win32` 生成。

内存布局依据 [FoxAhead/Civ2-UI-Additions](https://github.com/FoxAhead/Civ2-UI-Additions)（MIT）。那些 Pascal 源码没有抄进本仓库。

## 版本

产品版本是 **0.3.1**，变更记在 [CHANGELOG.md](CHANGELOG.md)。版本号遵循语义化版本；一次发布是 git 标签 `vX.Y.Z`，以及同名的 GitHub Release。

DLL 与命令行使用 **协议 6** 和 **玩家视角 `player_view=1`**。协议号相同仍需核对玩家视角版本。升级时一起更新启动器、DLL、命令行和观察页。

## 目录

| 路径 | 作用 |
| --- | --- |
| `cli/civ2ctl.py` | 一次调用做一件玩家的事，或看一次局面。 |
| `cli/civ2session.py` | 一局一个目录：开局、存盘点、续玩、收尾。 |
| `cli/civ2lib/` | 上面两个脚本共用的代码：配置、管道、对话框、命令表、存档。 |
| `dll/` | 注入游戏的 `civ2agent.dll`。 |
| `launch/main.cpp` | `civ2agent-launch.exe` 在独立桌面启动 Civ2UIA，核实进程路径和桌面后注入。 |
| `desktop/` | `civ2agent-desktop.exe` 负责本机确认、桌面切换和独立的返回看护进程。 |
| `protocol.md` | 命令说明：参数、局面、对话框、错误码。 |
| `protocol/schema.json` | 协议的 op 和字段名清单，测试拿它核对 DLL、命令行和观察页。 |
| `skills/civ2agent/` | 可独立安装的游戏技能。 |
| `cli/civ2library.py` | 开局预设与原生存档。 |
| `dashboard/` | 本机观察页，以及 `/mcp` 上的 MCP 网关。 |
| `~/.civ2agent/games/` | 各局的目录。不进 git。可用 `CIV2AGENT_GAMES_DIR` 换地方。 |
| `game.example.json` | 安装路径的样例。复制成 `game.json`（不进 git）。 |
| `.env.example` | 本地环境变量的样例。复制成 `.env`（不进 git）。 |

## 指定游戏位置

本项目不必放在游戏目录里面。安装目录就是含有 `civ2.exe` 的那个目录，按这个顺序找：

1. 已经设在进程里的环境变量 `CIV2AGENT_GAME`。
2. 项目根目录的 `.env`。只填上还没设置的变量，所以盖不过第 1 条。从 `.env.example` 复制。相对路径相对项目根目录。
3. 项目根目录的 `game.json`。从 `game.example.json` 复制，把 `game` 写成那个目录。相对路径相对项目根目录。
4. 本项目的上一级目录，前提是那里已经有 `civ2.exe`。仓库还放在安装目录里时，不用设置。

都找不到带 `civ2.exe` 的目录，启动会停下来并说明原因。

```json
{ "game": "D:\\Games\\Civilization II" }
```

`civ2session.py` 通过 `--background-game` 把安装目录传给启动器。当前启动器也接受 `--game`。省略这两个参数时，启动器只看环境变量 `CIV2AGENT_GAME`。它不读 `.env`，不读 `game.json`，也不向上找 `civ2.exe`。`python cli\civ2ctl.py config` 打印命令行解析出的安装目录，以及各局目录。

## 编译

在项目根目录，用 32 位生成器：

```text
cmake -S . -B build -A Win32 -DCIV2_REPORT_PROFILE:FILEPATH=
cmake --build build --config Release
```

Win32 构建将以下运行文件放在 `build/bin/`。

- `civ2agent.dll`
- `civ2agent-launch.exe`
- `civ2agent-desktop.exe`（启用前后台切换时使用）

`build/` 不进 git。升级前先暂停存盘并关闭旧局，重新编译 Win32 产物和观察页，重启网关后再启动游戏。协议 6 不连接旧管道，混用版本可能返回 `not_connected` 或 `protocol_mismatch`。

### 可选报告

上面的默认编译命令会清空 CMake 缓存的报告清单。七组读数独立审核，默认值均为 `null`。

| 清单组 | 核实后可用的字段 |
| --- | --- |
| `output` | `cities[].output` 中的本回合粮食、盾牌、贸易三列，按原生城市状态表的口径读取 |
| `improvements` | `cities[].improvement_names` 列出已建设施，排除在建项目和奇观 |
| `techs` | `civ.tech_names` 与己方已掌握的 `civ.techs` 逐项对应 |
| `progress` | F6 科技顾问可直接显示精确数字时，成对提供 `civ.beakers` 和 `civ.research_cost` |
| `score` | `reports.score` 的 F9 总分及显示分项 |
| `demographics` | `reports.demographics` 的 F11 本国 13 项数值和名次 |
| `finance` | `reports.finance` 的 F5 逐城收入、科研、设施维护和全国合计 |
| `economy`、`citizens`、`stocks`、`worked`、`wonders` | `reports.city_management` 逐城经营、人口、库存图标、工作格和奇观，各组独立核验 |

连接要求 `game_reports=2`，四组仍可独立为空。启用 F9、F11 或城市经营需要额外的 32 位计算依赖。详见[字段口径和构建核验](docs/national-reports.md)。

需要启用时，先在隔离副本中取得原生游戏界面证据，核对单位、精度及刷新时点。按[证据清单示例](protocol.md#生成报告证据清单)在仓库外生成清单，包含 `civ2.exe`、`RULES.TXT`、`LABELS.TXT`、`Civ2UIA.dll` 和各已审核组的 SHA-256。例如 `techs` 还要在 `profile.txt` 旁放置非空的 `profile.txt.techs`。配置时传 `-DCIV2_REPORT_PROFILE:FILEPATH=<清单路径>`。CMake 只校验证据文件的一致性，部署前仍需逐项比对实际画面与读数。

运行时再次核对资源。仅在单人游戏进入稳定的玩家回合且没有阻挡窗口时读取。资源指纹不符、窗口阻挡或读数无法核实时保持未知。更换清单须重新编译和重启游戏。MCP 无法开启报告。

## 启动游戏

```text
build\bin\civ2agent-launch.exe --background-game <含有 civ2.exe 的目录>
python cli\civ2ctl.py wait-ready
python cli\civ2ctl.py skip-intro
```

管道 `\\.\pipe\civ2agent-v6-player1-reports2` 就绪时启动器直接返回。否则，如已有游戏或启动器在运行，就拒绝接管。用 `status` 核实 `protocol=6`、`player_view=1`、`background=true` 和 `desktop_paused=false`。专用桌面用于隔离输入，本机管道依然没有身份校验。

### 同一 Windows 会话运行多局（实验）

[P3 实例池](docs/instance-pool.md)按配置准备 N 个独立副本，由 Mac 排队调度玩家，保留既有的 4732 和 4733。下面的双副本实机检查独立于实例池。

在未运行游戏的测试机上编译本版，用两个空的独立副本验证。先准备本地测试父目录，放在原游戏和正式数据目录之外。以下 PowerShell 命令只在新副本内开局、调税、存盘、退出和重载，保留测试局供核对。

```powershell
$a = python cli\civ2slot.py --source D:\Civ2 --parent D:\Civ2Tests | ConvertFrom-Json
$b = python cli\civ2slot.py --source D:\Civ2 --parent D:\Civ2Tests | ConvertFrom-Json
python tests\dual_slot_check.py $a.slot_dir $b.slot_dir
```

日常操作时每局使用一个独立进程，将其 `CIV2AGENT_SLOT_DIR` 设为对应的 `slot_dir`。用 `civ2session.py new` 或 `resume` 启动，`civ2ctl.py config` 核对目录，`status` 核对进程。具体边界见[实例隔离](protocol.md#实例隔离)。

## 自己操作

`civ2ctl.py` 就是全部工具。`tools` 打出每个命令的 JSON Schema。`call` 用一个 JSON 对象跑一条命令。退出码：0 成功，1 游戏拒绝，2 参数错误（`usage`），3 连不上游戏或超时（`not_connected`、`timeout`）。

```text
python cli\civ2ctl.py tools
python cli\civ2ctl.py status
python cli\civ2ctl.py state --only civ,cities,units
python cli\civ2ctl.py dialog
python cli\civ2ctl.py respond --text 确定
python cli\civ2ctl.py move --unit 0 --x 12 --y 8
python cli\civ2ctl.py end-turn
```

遇到 `modal_open` 先核对动作效果和当前窗口。动作可能已生效并打开新的弹窗。每次用最新 `dialog_id` 和 `respond` 应答。复选框、图标行、双列表先核对选择再确认，奇观和皇宫每次只处理一页。控件无法识别时停止操作，不接管系统键鼠。

`state` 和 `state --only civ,cities,units` 等分组读取遵循相同的玩家视角约定。区分未请求、未知的 `null`、实际数值 0 和已核实的空列表。旧城市库存、建造进度、设施位图以及单位 `role` 和精确 `hp_lost` 固定为空。合计只使用同回合、同视角的已知值。

需要地图才取 `tiles`。已探索但当前视野无法确认的地形为 `t=null`，`f` 仍可能保留地块改造记忆。不要根据单个位推测特产、城市或基地。外城可保留上次所见规模，视野外的名称和归属未知。外方单位每格最多一个可确认图标，不提供命令、堆叠和血量。使馆不自动披露情报，外交部情报页只给标题和关闭选项。详见[地图与外方](protocol.md#地图与外方)。

一局由 `civ2session.py` 管着时，`load-game` 和 `quit-game` 返回 `session_policy`。`save-game` 只能写进这一局的 `saves/`。开局、读档和退出归会话管。

## 一局

命令行独占游戏时用 `python cli/civ2session.py new --spec spec.json --record-mode generic`。自动玩家经网关取得分段授权。每回合在需要的窗口处理后自动存档，同回合变更暂停时可另存 P 档。退出时核实游戏进程、用户文件还原和活动锁释放。

存档调用前，主机会在局目录外写入独占标记 `.checkpoint-<局号>.pending`。取得原生存档、现场快照和执行证据后再提交变更。Windows 临时文件占用仅触发有限的文件重试。若提交中断，必须在原实例、原回合核实活动锁、进程、原生存档链、执行账头和现场，才能补齐同一笔提交。不会据此重发游戏命令。只有意向、旧版临时索引、内容冲突或身份不符时保留现场。不要删除标记或手工选择一个临时索引。未提交期间禁止导出，残留标记阻止新局准入。受管局的暂停、撤权和保全仍按原授权流程执行。

独立副本若在两轮文件提交后仍中断，保留现场并先备份。仅在另获本次文件提交授权、原操作权已撤销、没有其他写入者时，由 Windows 操作员在本地核验。用 `CIV2AGENT_SLOT_DIR` 指定原槽位，按冻结证据运行 `python -B cli/civ2commit.py --expected-id <局号> --expected-instance <实例号> --expected-turn <回合> --journal-sha256 <原始pending文件的完整SHA256> --authorize-file-commit`。该命令只读游戏现场，锁内提交已准备好的文件。它不执行存盘、读档、关局、解锁或清隔离。无对应记录时直接失败。保全退出与槽位释放各自另行核准。

`spec.json` 里没写的键用游戏的默认值。用户没指定世界大小时写 `"map_size": "large"`（75×120）。

| 键 | 取值 |
| --- | --- |
| `start` | `new`（默认）或 `custom` |
| `map_size` | `small`、`medium`、`large`，或 `{"width": 60, "height": 80}` |
| `difficulty` | `chieftain`、`warlord`、`prince`、`king`、`emperor`、`deity` |
| `civs` | 3 到 7，或 `random` |
| `barbarians` | `villages`、`roaming`、`restless`、`raging` 或 `random` |
| `rules` | `standard` |
| `gender` | `male`、`female` |
| `tribe`、`leader` | 与对话框里的文字一致。`tribe` 可以是其中一段（`罗马` 对上 `罗马人`）。 |
| `world` | `custom` 时用：`land`、`form`、`climate`、`temperature`、`age`，每项是一个名字或 `random` |
| `title`、`id` | 显示名，以及目录名里的英文标识 |

一局目录里：

| 路径 | 内容 |
| --- | --- |
| `session.json` | 状态、spec、文明和领袖、回合、存档列表。 |
| `spec.json` | 开局参数 |
| `executions/` | 每回合执行流水和链头 |
| `snapshots/` | 首回合和每十回合为 `T####.json`，其余回合为 `T####.json.gz`。快照不含操作租约。 |
| `pauses/` | 暂停时的玩家快照，仅供私人归档。`session.json` 记录对应的原生档、实例、快照摘要及执行位置。 |
| `saves/` | 只放 `.SAV`。游戏会把存档所在目录当成场景目录（里面有 `GAME.TXT` 就用它），所以这里不能放别的。 |
| `backup/` | 开局前用户的文件，带 SHA-256。 |

## 观察页和 MCP

在运行游戏的 Windows 主机上启动网关。**玩家程序通过 MCP 开局并执行核验过的决定**，客户端可以运行在本机或另一台电脑上。网关通过 `civ2session.py` 和 `civ2ctl.py` 执行游戏操作。观察页用于观战、复盘和手动干预，不启动 Agent。

```text
cd dashboard
npm ci
npm start
```

`npm start` 会先用 Vite 构建前端。升级旧版后先运行一次 `npm ci`。打开[文明观测台](http://127.0.0.1:4732/)等待现场，或浏览[只读示例](http://127.0.0.1:4732/#demo)。

### 玩家与管理员

配置独立的管理凭据 `DASHBOARD_TOKEN`。可信端通过管理 MCP 调用 `lifecycle_control`，为每段动态签发玩家凭据。授权明确选择 `managed` 或 `generic`。无模式、旧凭据和无版本局均不可使用。受管玩家应在本地保存决定并在每次游戏动作前登记，通用玩家无需登记。玩家只持有本段短期权限。主机无须攻略资料。观察页用于观战、回放、原生存档和手动操作。

详见[操作手册](skills/civ2agent/SKILL.md)与[控制协议](protocol.md#跨会话管理同一局)。发布前完整备份，使用新游戏目录。保留防重复操作日志和已用授权摘要。历史数据封存于运行目录之外，不能用旧包恢复或接管。

### 在 Windows 本机查看游戏

前后台切换是默认关闭的实验功能，尚待有人在场的实机验收。升级到协议 6，确认 `build/bin/civ2agent-desktop.exe` 和网关位于同一台电脑。设置 `CIV2AGENT_DESKTOP=1`，在已登录的 Windows 会话中重启网关。整个桌面会改变，先结束打字或拖动。

1. 打开当前对局的「观战 → 操作台」，点「请求切到游戏桌面」。本机确认窗有效 30 秒。请求期间有新操作或操作权变化，重新发起请求。普通观战、接管操作权和 MCP 都不会触发切换。
2. 在本机同意后，自动操作暂停。可在游戏里查看或手动操作，点「返回原桌面」或按 `Ctrl+Alt+F11` 回来。此操作不会重启游戏。浏览器不显示 Windows 桌面画面。
3. 回来后先核对变化。只有事先勾选允许接续、正常返回且可见局面未变，才可跳过第二次确认。看到「待核对」后，下一位操作者须重新领权并核对现场，再决定下一步。不要复用旧指令。

锁屏、热键冲突、游戏最小化或操作结果未决时，切换可能被拒绝。如果 Windows 无法启动独立于宿主终端的看护进程，助手也会拒绝进入。异常返回或网关重启后，在原 Windows 会话请求本机复核。手动存读档或换局不支持自动接续。确认进程已退出后，按[恢复流程](protocol.md#人工切换游戏桌面)处理，保留备份和活动锁。

### 跨会话接续一局游戏

macOS 或 Linux 上的可信进程可以安装独立客户端。在产品仓根目录运行 `npm pack --offline --ignore-scripts --pack-destination "$OUT"`，将私有安装包输出至现有目录。到使用方项目中运行 `npm install --offline "$OUT/civ2agent-client-2.28.0.tgz"`。运行需要 Node.js 20+ 和 Python 3.9+，安装包已包含操作手册和 Python 标准库客户端，无需检出产品仓源码。

构建锁定依赖的玩家包时，把本仓源码目录交给玩家仓的离线 setup 命令。它会先统一权限，从其他工作目录直接打出的独立包可能有不同的摘要。

按目标回合新开任务时可设置 `singleSession: true`，单段回合预算须覆盖目标。到时请求暂停，不自动轮换。

受管局使用客户端 2.28.0 时，须由管理员全量导出声明 `X-Civ2-Delta: 1`，并核实本机基线属于同一局，才能增量同步。每次同步核对重建后的文件和执行记录，校验失败即停。交接、关局及最终核验仍使用全量包。备份时应保留整个归档根目录，清单中有 `storage` 的版本依赖同局共享的只追加文件。

单次同步默认限时 125 秒，可通过 `syncTimeoutMs` 缩短。可选的 `sync-timing-N.jsonl` 文件仅用于诊断第 N 段耗时。超时后按原始回执核查动作结果，不补发游戏操作。详见[归档验收](docs/acceptance.md)。

能力标记 `turn_controls=1` 表示网关认识这份证据。逐回合控制还需核对当前局 `state.turn_controls.wait_at_turn_end`。下达 `order` 或 `found-city` 前需显式选中目标，再按当次菜单的文字、映射和启用状态核对。详见[协议](protocol.md#turn_controls)。

客户端 2.28.0 要求 `action_paths=1` 和 `lease_timing=1`。新局须成套使用 DLL、CLI、网关和客户端。详见[操作入口及回执](protocol.md#action_paths)。持有人可只读查询剩余租期和授权时间，查询不会续租。客户端在领取租约前核对受限玩家能力。改产后可能留下 `modal: false` 的城市窗口。先确认本方城市身份及当前关闭权限。同回合和跨回合的窗口应答均按 `dialog.window_actions` 核验。登记前被明确拒绝时，旧意图作废。若登记已消费，须由网关与同步到本机的 v2 执行记录共同证明仅新增这次意图和派发前拒绝，才能废弃旧答复。随后重新观察现场与操作权。证据不足时停写。已推进回合的窗口自行消失时，原授权玩家可用 `settle_checkpoint` 核实并补齐这一回合缺少的存档。读取不会触发存盘。

受管模式调用 `runTask` 时提供 `verifyPrivate(task)`，核实本地决定和最终归档，验证失败时抛错。包内 `skillText()` 说明玩家接口。v2 的指令由玩家提供，详见[协议](protocol.md#独立执行记录-v2)。

```js
import { createClient, openPlayer, inspectTask, runTask, skillText, stateDigest } from 'civ2agent-client';
const client = createClient({ url, credential, root, hostId });
const capabilities = await client.preflight({ record_mode: 'managed' });
```

每段由玩家程序的 `execute` 使用 `runTask` 提供的临时令牌和回调执行 `await openPlayer({url, token, signal, switches, onSession, onTool})`。首先执行 `await player.call('server_info')`。后续调用逐一等待完成，受管模式下每项动作还要先等待可信端确认登记。结束时核实租约已交还，在 `finally` 中调用 `await player.close()`。由主管程序提供 `switches`，玩家在首次授权前将主机身份和配置固定在 `player.json`。

管理端与玩家端都须声明 `lifecycle_receipts: 1`。开局、重载和退出前先保存请求号、参数摘要及授权信息。回包丢失时通过管理通道以 `lifecycle_control` 的 `op=receipt` 只读查证原请求。仅当原进程、会话、授权和租约均有效且确认成功时，才能接着执行原段。禁止重发。保留 switch 文件与事件流水供 `verifySwitches` 核验。重启后只能用 `inspectReceipt` 查询，不能凭查询结果接管。

一个执行阶段可以多次调用模型。玩家程序准备可见局面、校验决定、调用游戏接口，根据真实 MCP 回执核实游戏执行。模型只接收决策上下文，不持有令牌、租约或 MCP 连接。

`url` 是不带 `/mcp` 的网关源地址，`credential` 是管理员令牌普通文件的绝对路径，`root` 是本地归档根目录的绝对路径，`hostId` 是稳定的来源标识。只读预检检查管理角色、协议、工具、执行记录能力及占用状态，不授予玩家权限。每段另行确认玩家角色。禁止把管理凭据、客户端对象或归档交给模型。

向[生命周期模块](cli/lifecycle.mjs)的 `runTask` 传入 `client.control`、`client.sync`、`stateDigest` 和玩家程序的 `execute` 函数。用 `await skillText()` 取得操作手册。通过 `new` 或 `resume` 设置目标回合或总时限，并单独设置每段的执行预算。`inspectTask` 可查看进度、请求 `pause` 或 `stop`。两种请求均保留可接续的进度。续玩前将原任务记录传给 `await client.verifyLocal(task)`，离线核对本地版本，无需读取令牌或连接网关。下一步仍须核对远端归属和现场。

对中断任务，用 `await client.verifyInterruption(task, {events, archive})` 传入原任务和按原顺序解析的 `events.jsonl`、`archive.jsonl` 两组记录。离线核对同回合暂停、执行链、收尾操作、租约释放及与授权代次匹配的撤权回执。返回的 `status` 表示归档中的游戏状态，原任务保持中断。私人决策记录由玩家另行验证。已有对局重新授权时，必须带上预检时的授权代次，防止其他客户端接手后旧请求仍获批准。

模型异常退出时，先断开模型，等待已接纳的调用结束。执行器在 `segment.failure` 和 `segment.interruption.failure` 写入同一固定错误码，再于原授权内调用 `onInterruption(code)`。重新核对窗口、局面及租约。只有确认仍为同一个独立城市窗口时才可关闭一次，受管模式仍须登记。核实无窗口的完整局面后，在同回合暂停，确认退出并释放租约，最后返回 `{status:'interrupted',failure:code}`。客户端独立核对暂停快照、执行记录及撤权结果。验证成功后远端游戏暂停，本机任务保留 `interrupted` 与 `pause_verified: true`，不能直接续玩。遇到未决动作应停写并保留现场，禁止用新的保护授权执行游戏动作。

### 未决窗口与保护性退出

游戏可能在回答前自行更换通知。原动作继续记为未知。受管任务只有在原授权、现时窗口和执行记录都能核实时，才允许玩家重新决定应答。禁止按旧编号重发。撤权后单独获准的保全只能核对、保存和退出。若管理员确认通知使游戏自然进入下一回合，按实际存档更新任务，保留失败段并禁止续玩。详见[未决动作和当前窗口](protocol.md#未决动作和当前窗口)与[撤权后单独保全](protocol.md#撤权后单独保全)。

皇宫、百科和情报页靠原生类型及实际阶段确认，无需伪造窗口句柄。不能核验界面时停止写入，撤权后单独保留可验证的公开原始记录。后台游戏独立于网关进程运行。进程已经退出的旧局须在恢复文件、解锁并核对执行记录后显式对账，始终保留中断和进度缺口。详见[网关重启与已退出的对局](protocol.md#网关重启与已退出的对局)。

### 从已核实的暂停点继续原局

玩家在开局前固定目标和每段预算。所有尝试共用同一把任务锁，每次显式继续时把最新已核实的任务复制到新的 `<dir>/<name>.attempts/<正整数>` 目录，保留每份原件。向 `runTask` 传入原来的 `dir`、`name`、新的 `attempt` 和 `verifyContinuation(source)` 回调，不能覆盖目标、预算或时限。

- 受保护的模型中断使用 `op: 'continue-interrupted'`。用户主动暂停或停止已经核实时使用 `op: 'resume'`，即使更早的段有中断历史。只有最新暂停点可申请新授权。受管模式仍须提供 `verifyPrivate`。
- 向 `inspectTask` 传入当前尝试序号。用户请求先写入 `request.json`。核对停止回包、归档与撤权后，保留第 N 段的 `request-N.json`，清除待处理标记。用 `verifyStopRequests(folder,task)` 离线核对历史请求。未决或矛盾的记录会阻止继续，应保留现场按原请求查证，禁止重发。
- 无尝试序号的普通续玩仍拒绝中断历史。省略的预算、单段时限与收尾时限沿用任务设置。达到固定回合目标时即使停止原因是用户暂停，也不能再为同一目标申请授权。

客户端在运行锁内调用两次回调，一次在改动副本前，一次在远端预检后、申请授权前。每次传入父任务的副本。仅在核实最新可续尝试、固定目标、暂停证明与完整私人记录后返回 `true` 或 `{ok:true}`。

历史正常暂停用 `client.verifyLocal(task, {historical:true})`，历史中断用 `client.verifyInterruption(task, {events, archive, historical:true})`。两者均核对指定版本及其在当前归档中的历史前缀，保留当前指针。只有当前版本可用于接续。暂停证明包含原生存档摘要、完整玩家视图摘要和去除临时提示的连续性摘要。

### 在观察页手动干预

右上角操作台显示操作权来源和持有者。无人持有时可领取操作权。若 MCP 客户端或其他浏览器持有，等当前命令完成后再确认接管。接管使原租约失效，不会停止 MCP 客户端进程。手动操作后交回操作权，客户端须重新 `claim` 并读取最新局面再继续。

回包丢失时，观察页会用原操作编号查询回执。刷新后也可以在操作台查询。MCP 客户端用 `read_game(request_id)` 查询原操作。结果未明时停止推进，核对 `recover_game` 的 `recovery_required`，不要重发。

可通过观察页回答对话框、关闭城市窗口、结束回合、存盘、移动、改产和设定税率。观察页与 MCP 共用后台操作路径。控件无法识别时先核实最新局面。

网关一次只执行一条变更。冲突时立即返回 `busy`，不排队，也不返回别人的租约。页面和 MCP 的租约分开校验，即使同名也不能互用。MCP 和页面续领、交回都需带原租约。断线不会自动转交操作权。默认空闲满 10 分钟后租约自动失效，可通过 `GATE_LEASE_IDLE_MS` 调整。

网关把租约同步到游戏主机的 DLL。DLL 按租约校验写操作，读取局面不受租约限制。游戏启动前 DLL 尚未加载，无法阻止独立进程同时开局。详见[网关协议](protocol.md#局域网网关)。

## 测试

单测不需要游戏：

```text
python -m unittest discover -s tests -p "test_*.py"
cd dashboard && npm run check && npm test
ctest --test-dir build -C Release
```

`dashboard/` 中运行 `npx playwright install chromium` 后可用 `npm run test:ui` 做浏览器测试。已有 Chrome 可直接设 `ATLAS_BROWSER_CHANNEL=chrome`。测试使用临时游戏目录和模拟管道。

`tests/smoke_hello.py` 和 `tests/session_check.py` 会启动真正的游戏。只在打算这么做时运行，并且不要有另一局还开着。`session_check.py` 自己会退出游戏，并核对安装目录里的存档和 `.DAT` 与开局前一致。

## 环境变量

项目根目录的 `.env` 会填上还没设置的变量。`CIV2AGENT_LEASE` 不从 `.env` 读，网关按调用设置它。

| 变量 | 含义 |
| --- | --- |
| `CIV2AGENT_GAME` | 含有 `civ2.exe` 的目录。进程里的值优先，然后是 `.env`，然后是 `game.json`。 |
| `CIV2AGENT_GAMES_DIR` | 各局目录放在哪里。默认 `~/.civ2agent/games/`。 |
| `CIV2AGENT_PYTHON` | 观察页用来跑命令行的 Python。 |
| `CIV2AGENT_LEASE` | 网关给自己拉起的命令带上。命令行把它放进每次管道请求，DLL 据此放行写操作。 |
| `DASHBOARD_HOST` | 监听地址。默认 `127.0.0.1`。 |
| `DASHBOARD_PORT` | 默认 `4732`。 |
| `DASHBOARD_TOKEN` | 管理令牌。开放非回环监听或启用玩家角色时必须设置。 |
| `CIV2AGENT_DESKTOP` | 设为 `1` 开启游戏桌面切换请求。默认关闭，须本机确认。 |
| `GATE_LEASE_IDLE_MS` | 网关保留空闲租约的毫秒数，默认 600000。 |
