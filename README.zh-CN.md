# civ2agent

[English](README.md)

2026-12-16 更新。版本 0.3.1。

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

产品版本是 **0.3.1**，变更记在 [CHANGELOG.md](CHANGELOG.md)。版本号遵循语义化版本；0.x 期间，不兼容的改动升次版本号。一次发布是 git 标签 `vX.Y.Z`，以及同名的 GitHub Release。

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
| `cli/civ2library.py` | 资料库与对局记忆。 |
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

上面的默认编译命令会清空 CMake 缓存的报告清单。四组读数独立审核，默认值均为 `null`。

| 清单组 | 核实后可用的字段 |
| --- | --- |
| `output` | `cities[].output` 中的本回合粮食、盾牌、贸易三列，按原生城市状态表的口径读取 |
| `improvements` | `cities[].improvement_names` 列出已建设施，排除在建项目和奇观 |
| `techs` | `civ.tech_names` 与己方已掌握的 `civ.techs` 逐项对应 |
| `progress` | F6 科技顾问可直接显示精确数字时，成对提供 `civ.beakers` 和 `civ.research_cost` |

需要启用时，先在隔离副本中取得原生游戏界面证据，核对单位、精度及刷新时点。按[证据清单示例](protocol.md#生成报告证据清单)在仓库外生成清单，包含 `civ2.exe`、`RULES.TXT`、`LABELS.TXT`、`Civ2UIA.dll` 和各已审核组的 SHA-256。例如 `techs` 还要在 `profile.txt` 旁放置非空的 `profile.txt.techs`。配置时传 `-DCIV2_REPORT_PROFILE:FILEPATH=<清单路径>`。CMake 只校验证据文件的一致性，部署前仍需逐项比对实际画面与读数。

运行时再次核对资源。仅在单人游戏进入稳定的玩家回合且没有阻挡窗口时读取。资源指纹不符、窗口阻挡或读数无法核实时保持未知。更换清单须重新编译和重启游戏。MCP 无法开启报告。

## 启动游戏

```text
build\bin\civ2agent-launch.exe --background-game <含有 civ2.exe 的目录>
python cli\civ2ctl.py wait-ready
python cli\civ2ctl.py skip-intro
```

管道 `\\.\pipe\civ2agent-v6-player1` 就绪时启动器直接返回。否则，如已有游戏或启动器在运行，就拒绝接管。用 `status` 核实 `protocol=6`、`player_view=1`、`background=true` 和 `desktop_paused=false`。专用桌面用于隔离输入，本机管道依然没有身份校验。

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

一局是 `~/.civ2agent/games/` 下的一个目录。里面有用户的要求、开局设置、笔记、每次调用的记录、每回合一行、快照和存档。收尾之后可以从这个目录接着玩。

```text
python cli\civ2session.py guides
python cli\civ2session.py new --spec spec.json --title "罗马"
python cli\civ2session.py new --request "罗马人，国王，大地图"
python cli\civ2session.py setup <match-directory>
python cli\civ2session.py checkpoint
python cli\civ2session.py resume <match-directory>
python cli\civ2session.py close --status paused
python cli\civ2session.py list
```

`new --spec` 会备份用户的 `.SAV`、`CIV2.DAT` 和 `HALLFAME.DAT`，启动游戏，并回答开局对话框。第一个真正要选择的对话框（通常是研究项）留给玩家。`new --request` 只建目录；下一步是写 `spec.json`，再运行 `setup`。

新建受管对局在首次可操作时自动运行 `checkpoint`，如有弹窗则先处理。旧局继续手动调用。它经游戏菜单存成 `saves/T0042.SAV`，在 `turns.jsonl` 加一行，每回合在 `snapshots/` 保存玩家可见的局面。同一回合再次执行 `checkpoint` 时保留首份回合档和快照。第一次还会先存 `saves/start.SAV` 再读回来，让之后的自动存档写进 `saves/`，而不是安装目录。`close` 会把 `CIV2.DAT` 和 `HALLFAME.DAT` 放回去，agent 的这一局不改用户的设置，也不进名人堂。

同回合有已派发操作后暂停，即使可见局面一致，也可能另存 `P0042.SAV`。再次发生变化时文件名会有唯一后缀。接续时核对 `latest_save` 指定的原档、决策记录和玩家局面。证据缺失或损坏时停止，不回退到更早的存档。

同时只有一局在进行（`~/.civ2agent/games/.active`）。锁还在别的局上时，`new`、`setup`、`resume` 会拒绝。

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
| `brief.md`、`spec.json` | 用户的要求和开局设置。 |
| `agent/` | agent 的工作目录。`notes.md` 和 `strategy.md` 由 agent 写。每段会刷新 `playbook.md`、`context.md` 和所选 `guide.md`。`rule.md` 保留玩家的修改。 |
| `agent/strategy/T####.md` | 本回合最新结构化策略，旧局按原逻辑归档。 |
| `agent/decisions/T####.jsonl` | 本回合按序追加的计划、改策、动作、回执与跨回合引用，仅随私人完整包导出。 |
| `snapshots/` | 首回合和每十回合为 `T####.json`，其余回合为 `T####.json.gz`。快照不含操作租约。 |
| `pauses/` | 暂停时的玩家快照，仅供私人归档。`session.json` 记录对应的原生档、实例、快照摘要及决策位置。 |
| `saves/` | 只放 `.SAV`。游戏会把存档所在目录当成场景目录（里面有 `GAME.TXT` 就用它），所以这里不能放别的。 |
| `turns.jsonl`、`log.jsonl`、`runs.jsonl` | 每回合一行、每次命令、每一段 agent。 |
| `backup/` | 开局前用户的文件，带 SHA-256。 |

## 数据与独立 Skill

游戏主机提供 CLI、MCP 和观察页，外部 Agent 自行选择模型和执行环境。将 [skills/civ2agent](skills/civ2agent) 整个目录复制进目标项目的 Skill 搜索路径，例如 Codex 项目的 `.agents/skills/civ2agent`。外部 Agent 使用 Streamable HTTP 的 `/mcp` 地址和独立的静态或分段玩家令牌。由可信启动程序先[核对角色](#玩家与管理员)。不向模型提供管理凭据 `DASHBOARD_TOKEN`、网页登录信息、主机源码或游戏目录。

默认数据根目录是 `%USERPROFILE%/.civ2agent`。用绝对路径 `CIV2AGENT_HOME` 更换。进程环境、仓库 .env、数据根目录 .env 依次补充未设置的变量。建议将安装路径、端口、令牌放到用户 .env。单独指定 `CIV2AGENT_GAMES_DIR` 只改变对局目录。

升级旧版时先收尾并停止服务。运行 `python cli/civ2library.py migrate` 从原仓库复制旧 games 和本地攻略与法则，遇到活动锁或同名目标即拒绝。原文件不删除。也可直接指向已有游戏目录。旧版 Runner 已移出，模型配置不迁移。

观察页的「资料库」支持 Markdown 攻略、法则和 JSON 开局预设。修改名称即可另存，编辑保留历史版本。内置 basic 只能复制。开局时复制选中的攻略和法则，后续资料库编辑不改变本局。原生 SAV 导入为新编号，首次续玩由游戏确认身份。仅导入可信存档。

完整包用于管理员迁移和独立归档，含存档、日志、笔记等私有信息，不含备份目录。分享包仅含筛选后的对局摘要、回合与快照，无法续玩。分享前核对标题与名称。

复盘快照使用单帧编号。缺少 `player_view=1` 的旧快照标为 `visibility="legacy-limited"`，不展示地形、外方城市和单位、精确科研进度或未核实报告。旧文件保留原样，不能直接交给游戏模型。详见[复盘与旧记录](protocol.md#复盘与旧记录)。

## 观察页和 MCP

在运行游戏的 Windows 主机上启动网关。**自动玩由 MCP 客户端发起并决策**，客户端可以运行在本机或另一台电脑上。网关通过 `civ2session.py` 和 `civ2ctl.py` 执行游戏操作。观察页用于观战、复盘和手动干预，不启动 Agent。

```text
cd dashboard
npm ci
npm start
```

`npm start` 会先用 Vite 构建前端。升级旧版后先运行一次 `npm ci`。打开[文明观测台](http://127.0.0.1:4732/)等待现场，或浏览[只读示例](http://127.0.0.1:4732/#demo)。

| 页面 | 可以做什么 |
| --- | --- |
| 观战 | 拖动和缩放地图，点选城市、单位或地块。图层菜单可切换世界、地区、城市视角。点右上角操作台查看租约或接管游戏。手机可拖动手记上沿。 |
| 复盘 | 拖动年表，按住空格或对照按钮查看之前的局面。选定历史计划后对照最新回合。旧局缺图时标出地图的实际回合。点「播放纪事」自动选取关键回合，浏览器支持录制时可导出视频。 |
| 法则 | 编辑现场法则、比较草稿、查看旧版和恢复草稿。生效记录按分段开始时的文件摘要匹配。历史对局只读。 |
| 对局比较 | 同时比较最多四局的城市数、城市规模合计、国库、科技、单位和 Token。 |

在示例里先选 T40，再点「对照 T48 的结果」。手记区分 Agent 自述、可见局面和推算。地图上的建筑轮廓随年份、城市规模和可确认的设施数量变化，仅为示意。外国标记的颜色和名册中的文明编号对应，地图不推测国界。点地图后可用 `G` 切换格网、`Home` 复位，方向键左右切换回合。观战时切走页面会在本机浏览器记下回合，回来可以查看离开期间的变化。

### 玩家与管理员

默认只监听 `127.0.0.1:4732`，用 `DASHBOARD_PORT` 改端口。局域网需设置 `DASHBOARD_HOST=0.0.0.0` 和 `DASHBOARD_TOKEN`，端口需在 Windows 防火墙放行。未设令牌时只允许回环地址访问，本地客户端具有管理权限。

- **管理员** 使用 `DASHBOARD_TOKEN` 登录[观察页](http://127.0.0.1:4732/)、管理 MCP 或独立归档程序。浏览器通过 `/login` 提交管理令牌，登录 cookie 有效期 180 天，`/logout` 清除。管理员可查看 `GET /tools`、下载 `GET /pack/<id>`、上传 `POST /pack` 和恢复旧局。上传不能覆盖现有局。
- **静态玩家** 另设 `DASHBOARD_PLAYER_TOKEN` 并重启网关。两个令牌必须不同且无首尾空格。同一令牌的多个 MCP 连接在当前网关进程内共享一局新游戏。重启网关会清除该绑定，原局由管理员处理。
- **分段授权玩家** 由可信客户端通过管理 MCP 工具 `lifecycle_control` 为每段签发新的限时玩家凭据。需配置 `DASHBOARD_TOKEN`，静态玩家令牌可省略。网关重启后保留任务与对局的绑定，核对原任务并重新授权后才可接续。

**连接前预检**　启动模型之前，可信客户端用候选玩家令牌发送带 Bearer 头的 `HEAD /mcp`，不带 `Mcp-Session-Id`。只接受 HTTP 204 和 `X-Civ2-Access: player`。若返回 `admin`、缺少标记或请求失败，停止接入。预检不建立 MCP 会话，不操作游戏。管理凭据始终由可信程序单独保管。

两种模式都只把玩家令牌存到模型的 MCP 客户端密钥配置中。向 `http://127.0.0.1:4732/mcp` 或相应局域网地址发送 `Authorization: Bearer <玩家令牌>`。核对 `server_info` 返回 `access="player"`、`player_view=1`、`protocol=6`、`turn_records=1` 和本会话工具表。玩家凭据无法访问网页、私人对局包、原生存档或管理会话。不要给模型挂载游戏文件、管理令牌、网页登录信息和归档工具。详见[角色限制](protocol.md#玩家与管理员)。

### 在 Windows 本机查看游戏

前后台切换是默认关闭的实验功能，尚待有人在场的实机验收。升级到协议 6，确认 `build/bin/civ2agent-desktop.exe` 和网关位于同一台电脑。设置 `CIV2AGENT_DESKTOP=1`，在已登录的 Windows 会话中重启网关。整个桌面会改变，先结束打字或拖动。

1. 打开当前对局的「观战 → 操作台」，点「请求切到游戏桌面」。本机确认窗有效 30 秒。请求期间有新操作或操作权变化，重新发起请求。普通观战、接管操作权和 MCP 都不会触发切换。
2. 在本机同意后，自动操作暂停。可在游戏里查看或手动操作，点「返回原桌面」或按 `Ctrl+Alt+F11` 回来。此操作不会重启游戏。浏览器不显示 Windows 桌面画面。
3. 回来后先核对变化。只有事先勾选允许接续、正常返回且可见局面未变，才可跳过第二次确认。看到「待核对」后，下一位操作者须重新领权并核对现场，再决定下一步。不要复用旧指令。

锁屏、热键冲突、游戏最小化或操作结果未决时，切换可能被拒绝。如果 Windows 无法启动独立于宿主终端的看护进程，助手也会拒绝进入。异常返回或网关重启后，在原 Windows 会话请求本机复核。手动存读档或换局不支持自动接续。确认进程已退出后，按[恢复流程](protocol.md#人工切换游戏桌面)处理，保留备份和活动锁。

### 在 MCP 客户端自动玩

1. 用分配的玩家令牌完成 `HEAD /mcp` 预检，确认 HTTP 204 和 `X-Civ2-Access: player` 后连接 MCP。先查 `server_info`、`read_game` 和 `list_games`。获准操作后用唯一的 `client` 名称调用 `claim`，保管好 `lease`。业务写入还需全局唯一的 `request_id`。
2. 新局用 `start_game` 传入 `spec`，顶层和 `spec` 都省略 `id`。接手同一局的现场时先核对实例，领取后用 `recover_game`。只用 `resume_game` 重载获准接续的同一局暂停档。
3. 核实 `id`、`instance_id`、`game_pid` 和 `turn`。读 `status`、`state`、`dialog`。动作传局号、实例和当前回合，回答窗口还需最新 `dialog_id`。先读己方城市和单位，再使用当前 `index` 引用。重载或换段后重新获取，对话框选项编号只用于当前窗口。
4. 新局核实开局或动作回执中的 `checkpoint.verified` 和回合，由主机自动存盘。用 `write_strategy` 提交 `turn`、`text`、有序 `steps`。动作附 `plan_id` 和从 1 开始的 `step`。静态玩家的临时选择可单传 `decision`。分段玩家须使用当前计划，仅 `respond` 和 `close-city` 在有匹配的 `dialog_id` 和 `decision` 时可例外。详见[操作参考](skills/civ2agent/references/play.md)。
5. 暂停用 `close_game(status="paused")`，核对 `saved`、`exited`、`restored`、`unlocked` 和 `latest_save`，再用 `release`。移交现场时先写接续笔记，`release` 后核对游戏仍在运行且无人持有。结束游戏和异常退出恢复由管理员处理。

玩家的 `read_game` 只给受限摘要，用 `state` 读取实际局面。`read_record` 仅用于核实本局玩家权限范围内的笔记和策略。遇到繁忙、过期或身份不一致时先停下核查，禁止换管理凭据重试。

### 跨会话接续一局游戏

macOS 或 Linux 上的可信进程可以安装独立客户端。在产品仓根目录运行 `npm pack --pack-destination "$OUT"`，将私有安装包输出至现有目录。到使用方项目中运行 `npm install --offline "$OUT/civ2agent-client-1.1.0.tgz"`。运行需要 Node.js 20+ 和 Python 3.9+，安装包已包含操作手册和 Python 标准库客户端，无需检出产品仓源码。

### 独立执行记录（v2）

可信调度程序为新任务显式设置 `recordMode` 为 `managed` 或 `generic`。预检时传 `record_mode`，确认网关返回 `execution_records: 2`。续玩保持原模式，省略模式沿用 v1。各模式均保留游戏规则、操作授权、期限和回合预算。

v2 主机不依赖攻略库，在 `executions/` 保存游戏执行事实。计划、理由和交接笔记由玩家保存在本地。受管玩家先持久化决定，再通过可信端提供的 `register` 登记请求编号、玩家视角参数、局号、实例和回合。登记不会操作游戏。随后用同一个编号和参数直调玩家 MCP。每次登记仅可消费一次。通用模式无需登记。结果不明时先核对原请求，禁止换号重试。

受管模式调用 `runTask` 时提供 `verifyPrivate(task)`，核实本地决定和最终归档，验证失败时抛错。包内 `skillText()` 适用于 v1。v2 的指令由玩家提供，详见[协议](protocol.md#独立执行记录-v2)。

```js
import { createClient, inspectTask, runTask, skillText, stateDigest } from 'civ2agent-client';
const client = createClient({ url, credential, root, hostId });
const capabilities = await client.preflight({ record_mode: 'managed' });
```

`url` 是不带 `/mcp` 的网关源地址，`credential` 是管理员令牌普通文件的绝对路径，`root` 是本地归档根目录的绝对路径，`hostId` 是稳定的来源标识。只读预检检查管理角色、协议、工具、按需指定的资料及占用状态，不授予玩家权限。每段另行确认玩家角色。禁止把管理凭据、客户端对象或归档交给模型。

向[生命周期模块](cli/lifecycle.mjs)的 `runTask` 传入 `client.control`、`client.sync`、`stateDigest` 和运行时适配函数 `execute`。v1 用 `await skillText()` 取得操作手册。通过 `new` 或 `resume` 设置目标回合或总时限，并单独设置每段的执行预算。`inspectTask` 可查看进度、请求 `pause` 或 `stop`。两种请求均保留可接续的进度。续玩前将原任务记录传给 `await client.verifyLocal(task)`，离线核对本地版本，无需读取令牌或连接网关。下一步仍须核对远端归属和现场。

1. 每段重新授权。原地交接保留进程和实例。下一段领取新租约，调用 `recover_game`，读取不带 `only` 的完整 `state`。核对 `game_status`、`dialog`、精简上下文、笔记和策略，重新读取实体引用，再提交剩余步骤的计划。
2. 暂停时确认存档、退出、恢复文件和解锁。重载时核对原局号、新实例、`pause_verified=true`、完整存档名和 `record_seq`。确认 A 已暂停后可明确新开 B。之后要回到 A，选择 A 的原任务。
3. 下一段开始前核对客户端本机的私人归档。回包丢失、断网或磁盘不足可能使任务进入 `recovery_required`。可用 `reconcile` 复核已有证据，或用 `protect` 尝试安全暂停且不推进游戏。后续补传保留首次失败记录。仅回菜单或进程消失不能判定胜负。

详见[管理接口](protocol.md#跨会话管理同一局)和 [Mac 任务与归档回执](protocol.md#mac-任务与归档回执)。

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
| `DASHBOARD_PLAYER_TOKEN` | 可选的静态玩家令牌，仅限 MCP 在当前网关进程内开一局并接续本局。 |
| `CIV2AGENT_DESKTOP` | 设为 `1` 开启游戏桌面切换请求。默认关闭，须本机确认。 |
| `GATE_LEASE_IDLE_MS` | 网关保留空闲租约的毫秒数，默认 600000。 |
