# civ2agent

[English](README.md)

更新日期：2026-12-12。版本 0.3.1。

civ2agent 让程序像人一样玩《席德·梅尔的文明 II》多人黄金版：只走游戏自己的菜单、按键和对话框。一个小 DLL 注入 `civ2.exe`，在游戏的界面线程里执行命令，经本机命名管道回答。命令行不读进程内存，也不改游戏数据，只请游戏去做一次点击或按键会做的事。

每次调用在 stdout 打一行 JSON，一定有 `"ok"`。命令的完整约定在 [protocol.md](protocol.md)。本文件说明怎么编译、怎么指向一份安装，以及怎么开一局。

## 规则

1. **操作**只做玩家在界面上能做的事。DLL 调用游戏自己的处理函数。能不能做、做成什么样，由游戏决定。
2. **信息**只给玩家在地图、城市窗口和对话框里看得到的。内存里有、画面上没有的，不报。
3. **画面**在命令之后，和玩家亲手做完同一件事之后一样。

## 环境

- Windows。管道、启动器和真实鼠标都只在 Windows 上。
- 《文明 II》多人黄金版 **5.4.0f**，本仓库按中文界面编写。agent 要回答的对话框和菜单是中文（「确定」「王国」等）。`civ2.exe` 必须是 DLL 允许的那几份；其他哈希返回 `version_mismatch`，命令失败，游戏本身仍可玩。
- 游戏目录里要有 [Civ2UIA](https://github.com/FoxAhead/Civ2-UI-Additions)：`Civ2UIALauncher.exe` 和 `Civ2UIA.dll`。`Civ2UIALauncher.ini` 里的 `bUnitsLimit` 保持 0。打开后命令返回 `unsupported_limits`。
- `PATH` 上的 Python 3（或用 `CIV2AGENT_PYTHON` 指定）。
- 只要跑 runner 或观察页，才需要 Node.js 20 或更新。
- 编译需要 CMake 3.15 或更新，以及 32 位的 MSVC。游戏是 32 位的，DLL 和启动器必须用 `cmake -A Win32` 生成。

内存布局依据 [FoxAhead/Civ2-UI-Additions](https://github.com/FoxAhead/Civ2-UI-Additions)（MIT）。那些 Pascal 源码没有抄进本仓库。

## 版本

产品版本是 **0.3.1**，变更记在 [CHANGELOG.md](CHANGELOG.md)。版本号遵循语义化版本；0.x 期间，不兼容的改动升次版本号。一次发布是 git 标签 `vX.Y.Z`，以及同名的 GitHub Release。

这个号不是 DLL 和命令行之间的协议号。当前协议是 4，`cli/civ2ctl.py` 和注入的 DLL 一起改。

## 目录

| 路径 | 作用 |
| --- | --- |
| `cli/civ2ctl.py` | 一次调用做一件玩家的事，或看一次局面。 |
| `cli/civ2session.py` | 一局一个目录：开局、存盘点、续玩、收尾。 |
| `cli/civ2lib/` | 上面两个脚本共用的代码：配置、管道、对话框、命令表、存档。 |
| `dll/` | 注入游戏的 `civ2agent.dll`。 |
| `launch/main.cpp` | `civ2agent-launch.exe`。经 Civ2UIA 启动游戏，或注入已经在跑的游戏。 |
| `protocol.md` | 命令说明：参数、局面、对话框、错误码。 |
| `protocol/schema.json` | 协议的 op 和字段名清单，测试拿它核对 DLL、命令行和观察页。 |
| `runner/` | 在一局的目录里启动 agent 命令行，一段一段往后玩。 |
| `runner/guides/` | 可选攻略和 `registry.json`。 |
| `dashboard/` | 本机观察页，以及 `/mcp` 上的 MCP 网关。 |
| `games/` | 各局的目录。不进 git。可用 `CIV2AGENT_GAMES_DIR` 换地方。 |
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

`civ2session.py` 把决定好的目录传给启动器的 `--game`。单独运行启动器、又不写 `--game` 时，只看环境变量 `CIV2AGENT_GAME`。它不读 `.env`，不读 `game.json`，也不向上找 `civ2.exe`。`python cli\civ2ctl.py config` 打印命令行解析出的安装目录，以及各局目录。

## 编译

在项目根目录，用 32 位生成器：

```text
cmake -S . -B build -A Win32
cmake --build build --config Release
```

产物都在 `build/bin/`：

- `civ2agent.dll`
- `civ2agent-launch.exe`

`build/` 不进 git。协议变了就要重新编译再注入。DLL 和命令行的协议版本不一致时返回 `protocol_mismatch`。当前协议是 4。

## 启动游戏

```text
build\bin\civ2agent-launch.exe --game <含有 civ2.exe 的目录>
python cli\civ2ctl.py wait-ready
python cli\civ2ctl.py skip-intro
```

`civ2.exe` 已经在跑时，启动器只注入。管道 `\\.\pipe\civ2agent` 已经在时，它直接退出，不开第二局。管道接受本机任何进程，没有身份校验。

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

有对话框时，其他操作立刻返回 `modal_open`，并不执行。先用 `respond` 回答。少数对话框（`via` 为 `mouse`）用真实鼠标点：游戏窗口留在前面，不要动鼠标。奇观静帧、皇宫静帧和最高议会也报成对话框，就地回答。

带上 `tiles` 时 `state` 很大。只有要看地图本身时才取。

一局由 `civ2session.py` 管着时，`load-game` 和 `quit-game` 返回 `session_policy`。`save-game` 只能写进这一局的 `saves/`。开局、读档和退出归会话管。

## 一局

一局是 `games/` 下的一个目录。里面有用户的要求、开局设置、笔记、每次调用的记录、每回合一行、快照和存档。收尾之后可以从这个目录接着玩。

```text
python cli\civ2session.py guides
python cli\civ2session.py new --spec spec.json --title "罗马" --guide jin-yuan
python cli\civ2session.py new --request "罗马人，国王，大地图"
python cli\civ2session.py setup games\<id>
python cli\civ2session.py checkpoint
python cli\civ2session.py resume games\<id> --guide jin-yuan
python cli\civ2session.py close --status paused
python cli\civ2session.py list
```

`new --spec` 会备份用户的 `.SAV`、`CIV2.DAT` 和 `HALLFAME.DAT`，启动游戏，并回答开局对话框。第一个真正要选择的对话框（通常是研究项）留给玩家。`new --request` 只建目录；下一步是写 `spec.json`，再运行 `setup`。

`checkpoint` 在回合开始、没有对话框、也没有城市窗口时运行一次。它经游戏菜单存成 `saves/T0042.SAV`，在 `turns.jsonl` 加一行，每回合在 `snapshots/` 保存玩家可见的局面。同一回合再存一次什么也不做。第一次还会先存 `saves/start.SAV` 再读回来，让之后的自动存档写进 `saves/`，而不是安装目录。`close` 会把 `CIV2.DAT` 和 `HALLFAME.DAT` 放回去，agent 的这一局不改用户的设置，也不进名人堂。

同时只有一局在进行（`games/.active`）。锁还在别的局上时，`new`、`setup`、`resume` 会拒绝。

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
| `agent/strategy/T####.md` | 上一回合的策略，由 `checkpoint` 归档。这一回合已经有文件就不覆盖。 |
| `snapshots/` | 首回合和每十回合为 `T####.json`，其余回合为 `T####.json.gz`。快照不含操作租约。 |
| `saves/` | 只放 `.SAV`。游戏会把存档所在目录当成场景目录（里面有 `GAME.TXT` 就用它），所以这里不能放别的。 |
| `turns.jsonl`、`log.jsonl`、`runs.jsonl` | 每回合一行、每次命令、每一段 agent。 |
| `backup/` | 开局前用户的文件，带 SHA-256。 |

## 独立命令行 Runner

在游戏主机的终端里直接启动 Runner。观察页可以显示它写入的分段记录，无法启动或停止它。通过网关自动玩时，直接[连接 MCP 客户端](#观察页和-mcp)，无需配置 Runner。

`runner/civ2-play.mjs` 在这一局的 `agent/` 里启动一个 agent 命令行，一次玩若干回合，然后存盘并记下这一段。agent 用的就是人用的那两个命令行。可选 Codex、Claude Code、DeepSeek Harness、OpenCode、Cursor Agent，经 [js-agent-runtime](https://github.com/imjszhang/js-agent-runtime) 启动。

```text
cd runner
npm ci
copy targets.example.json targets.json
node civ2-play.mjs targets
node civ2-play.mjs probe --target claude
node civ2-play.mjs new --request "罗马人，国王，大地图" --guide jin-yuan --turns 20 --target claude
node civ2-play.mjs resume ..\games\<id> --guide jin-yuan --turns 30
```

`targets.json` 不进 git。不写 `--target` 时用里面的 `default`。每一段都可以换一个。`harness.executable` 必须是真正的可执行文件，不能是 npm 的 `.cmd`。Windows 上的 Claude Code 没有沙箱，`permission` 写 `bypass`。Cursor Agent 的 `executable` 填版本目录里的 `node.exe`，不要填 `agent.cmd`，并在 cursor-login 的 backend 上加 `useCurrentUserHomeForLogin`。

Runner 先校验目标和参数，再开局或续玩。每段目标是推进 `--segment-turns` 个回合（默认 5），时限为 `--segment-minutes` 分钟（默认 60）。总目标从起始回合算起，默认推进 10 回合。比如从第 10 回合续玩 5 回合，到第 15 回合或游戏确认提前结束才算达标。某段只推进一部分会接着玩。没有推进、回合倒退、无法确认进度或运行失败时，Runner 会停下并报告原因。

在启动 Runner 的终端按 Ctrl+C。Runner 会取消 Agent，等待当前操作结束，再尝试存盘、退出和恢复文件。用 `--keep-open` 可以保留游戏和锁。若提示未能存盘或无法确认收尾，先检查游戏窗口及 `civ2session.py status`，不要手动删锁。

只有 `--request`、没有 spec 时，第一段先写 `spec.json` 并 `setup`，再接着玩。每一回合 agent 重写 `strategy.md`，再按这一局的 `rule.md` 核对后才下令。新局默认用法则 `basic`，`--rule` 可以换一套，`--rule none` 不用。人在观察页里改这一局的法则，上一份留在该局的 `agent/rules/`。agent 不改它。

`--python` 或 `CIV2AGENT_PYTHON` 指定跑命令行的 Python。

游戏窗口留在屏幕上。回答 `mouse` 对话框时不要动鼠标。

## 可选攻略

一份攻略是 `runner/guides/registry.json` 旁边的一个 Markdown 文件。在注册表里登记名字，不要写死在代码里。

```json
{
  "jin-yuan": { "title": "金元帝国", "file": "jin-yuan.md" },
  "jin-yuan-rush": { "title": "金元帝国·神级快攻", "file": "jin-yuan-rush.md" }
}
```

仓库里只提交 `runner/rules/basic.md` 这一份最基本的法则。把 `registry.example.json` 复制成 `registry.json`，再把别的 md 放在旁边，这些都留在本机，不进 git。攻略也一样：`runner/guides/*.md` 和 `registry.json` 只在本机。示例注册表只说明格式。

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
| 对局比较 | 同时比较最多四局的城市、人口、国库、科技、单位和 Token。 |

在示例里先选 T40，再点「对照 T48 的结果」。手记区分 Agent 自述、可见局面和推算。地图上的建筑轮廓随年份、人口和建筑数量变化，仅为示意。外国标记的颜色和名册中的文明编号对应，地图不推测国界。点地图后可用 `G` 切换格网、`Home` 复位，方向键左右切换回合。观战时切走页面会在本机浏览器记下回合，回来可以查看离开期间的变化。

页面是 `http://127.0.0.1:4732`。MCP 是 `http://127.0.0.1:4732/mcp`。`GET /tools` 列出当前全部 MCP 工具的名字、说明、是否要租约，以及参数。登录方式和页面一样。端口用 `DASHBOARD_PORT` 改。默认只听 `127.0.0.1`，本机客户端不用令牌。要对局域网开放，设置 `DASHBOARD_HOST=0.0.0.0` 和 `DASHBOARD_TOKEN`。没有令牌时，进程拒绝绑到回环以外的地址。启动后会打出每个局域网地址。Windows 防火墙要自己放行这个端口，程序不会写规则。

启用令牌后，MCP 请求带 `Authorization: Bearer <令牌>`。浏览器通过 `/login` 提交同一个令牌，或用带 `?token=` 的地址登录后自动移除这个参数。页面和 `/events` 使用 `HttpOnly` 登录 cookie，有效期 180 天。`/logout` 清掉它。

「复盘」里的文明档案列出各局。`GET /pack/<id>` 下载这一局的 zip，`POST /pack` 上传同一个包。不含开局前替用户备份的文件。已经存在的局和正在进行的局不会被覆盖。

### 在 MCP 客户端自动玩

1. 连接游戏主机的 `/mcp`，用唯一的 `client` 名称调用 `claim`，保存返回的 `lease`。后续改变局面的调用都要带上它。
2. 新局调用 `start_game` 并传入 `spec`，参数见上面的 `spec.json`。续玩时用 `list_games` 找到对局编号，传给 `resume_game` 的 `id`。续玩会接入同局现场或读取最近的存档，客户端自行管理 Agent 的会话上下文。
3. 客户端反复读取 `state`、`dialog`，决定并调用 `respond`、`move`、`end-turn` 等工具。每回合开始时，等对话框和城市窗口关闭后调用一次 `checkpoint`。
4. 暂停或结束时调用 `close_game`，再用 `release` 交回操作权。若只想让人接手当前现场，直接 `release` 即可。

`list_games`、`game_status`、`read_game` 不需要租约。`status`、`state`、`dialog` 也不需要。有命令正在改局面时它们返回 `busy` 和上一份快照，不再发命令。`respond`、`move` 这类代打需要租约。网关上没有 `save-game`、`load-game`、`quit-game`，用 `checkpoint`、`resume_game`、`close_game`。

### 在观察页手动干预

右上角操作台显示操作权来源和持有者。无人持有时可领取操作权。若 MCP 客户端或其他浏览器持有，等当前命令完成后再确认接管。接管使原租约失效，不会停止 MCP 客户端进程。手动操作后交回操作权，客户端须重新 `claim` 并读取最新局面再继续。

可以手动回答对话框、结束回合、存盘、移动、改产和设定税率。`via` 为 `mouse` 的对话框会移动游戏主机的鼠标，请让游戏窗口保持可见。

网关一次只执行一条变更。冲突时立即返回 `busy`，不排队，也不返回别人的租约。页面和 MCP 的租约分开校验，即使同名也不能互用。MCP 以同一 `client` 名称可续领或交回自己的租约，页面续领和交回需带原租约。断线不会自动转交操作权。默认空闲满 10 分钟后租约自动失效，可通过 `GATE_LEASE_IDLE_MS` 调整。

网关把租约同步到游戏主机的 DLL。DLL 按租约校验写操作，读取局面不受租约限制。游戏启动前 DLL 尚未加载，无法阻止独立进程同时开局。详见[网关协议](protocol.md#局域网网关)。

## 测试

单测不需要游戏：

```text
python -m unittest discover -s tests -p "test_*.py"
cd runner && npm test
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
| `CIV2AGENT_GAMES_DIR` | 各局目录放在哪里。默认 `games/`。 |
| `CIV2AGENT_PYTHON` | runner 和观察页用来跑命令行的 Python。 |
| `CIV2AGENT_LEASE` | 网关给自己拉起的命令带上。命令行把它放进每次管道请求，DLL 据此放行写操作。 |
| `DASHBOARD_HOST` | 监听地址。默认 `127.0.0.1`。 |
| `DASHBOARD_PORT` | 默认 `4732`。 |
| `DASHBOARD_TOKEN` | 监听地址不是回环时必须设置。 |
| `GATE_LEASE_IDLE_MS` | 网关保留空闲租约的毫秒数，默认 600000。 |
