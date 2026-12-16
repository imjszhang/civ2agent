# civ2agent 命令行接口

2026-12-16 更新，管道协议 6。字段名以 [protocol/schema.json](protocol/schema.json) 为准，测试会拿它和 DLL、命令行、观察页对照。

agent 通过 `cli/civ2ctl.py` 观察和操作《文明 II》。注入游戏的 `civ2agent.dll` 在游戏的界面线程执行命令，命令行经命名管道 `\\.\pipe\civ2agent-v6` 和它通信。agent 只调用命令行或 MCP，不读进程内存，也不直接连管道。

## 三条规则

每个命令都按这三条实现：

1. 操作：只做玩家在游戏界面里能做的事。走游戏处理这次输入的路径（菜单命令、按键、对话框和窗口自己的处理函数），能不能做、结果是什么都由游戏决定，不改内存里的游戏数据。
2. 信息：玩家在画面、对话框和窗口里能看到的都给，看不到的不给，哪怕内存里有。
3. 画面：每次操作之后，画面和玩家亲手操作之后一样。

## 调用

```text
python civ2agent\cli\civ2ctl.py <命令> [旗标]
python civ2agent\cli\civ2ctl.py tools
```

玩的时候用旗标，不要用 `call`。agent 的 shell 是 PowerShell，双引号会被吃掉，以 `{` 开头的参数会变成哈希表。`call` 只在能原样保留 JSON 的环境里用；参数写 `-` 时从 stdin 读。

```text
python civ2agent\cli\civ2ctl.py call <命令> '<JSON 参数>'
```

- 每次调用在 stdout 输出一行 JSON，一定有 `ok`。失败时还有 `error`（错误码，见下文）和 `reason`（中文说明）。
- 退出码：0 成功；1 游戏拒绝或失败；2 参数错误（`usage`）；3 连不上游戏或超时（`not_connected`、`timeout`）。
- `tools` 输出全部命令的 JSON Schema（`name`、`kind`、`description`、`input_schema`），可以直接作为 agent 的工具定义。`call` 按同一份定义校验参数；参数写 `-` 时从 stdin 读。
- `--timeout 秒`：等多久连上游戏，默认 10 秒，`status` 为 2 秒。连上以后等多久由命令自己决定。
- 先运行 `wait-ready`。它会检查游戏里的 DLL 和命令行是不是同一个协议版本，不是就返回 `protocol_mismatch`。
- 旧的命令名（`hello`、`snapshot`、`menu`、`act ...`）返回 `usage`，并说明新名字。

### 操作前核对现场

从当前会话读取局号和 `instance_id`，从 `state` 读取回合，向动作命令传入 `--expected-id`、`--expected-instance` 和 `--expected-turn`。网关调用 CLI 时分别使用 `CIV2_EXPECTED_ID`、`CIV2_EXPECTED_INSTANCE`、`CIV2_EXPECTED_TURN`。同时提供旗标和环境变量时，值必须相同。日志只记录格式有效的 `CIV2_REQUEST_ID` 作为关联编号，记录局号、运行实例和动作回执。

CLI 先核对活动锁、会话记录和游戏进程，向 DLL 的 `act`、`end_turn` 传入 `expected_pid` 和适用的 `expected_turn`。DLL 在派发前核对 PID，进入游戏线程时再核对回合和指定的窗口。窗口已经变化会拒绝执行。恢复核查用 `state` 和 `dialog`，不要调用会清空队列的 `events`。

本机旧脚本仍可省略这些旗标。省略时无法保证读到的是原局、原实例或原回合。受保护请求缺少必要证据时会拒绝。协议 6 不回退到旧管道。升级前先存盘关闭旧游戏，同步重建启动器、DLL、命令行和观察页并重启网关。

## 人工切换游戏桌面

协议 6 的 `status` 和局面快照报告 `background`、`desktop_paused`。前者只表示游戏和当前输入桌面分离。后者为真时，即使已回到原桌面也不能操作游戏。正常自动操作要求 `background=true` 且 `desktop_paused=false`。网关另外检查持久暂停记录、活动局和操作权。

- 默认关闭。只在已登录的 Windows 会话设置 `CIV2AGENT_DESKTOP=1` 并重启网关。观察页的 `POST /play` 只接受 `op=request_desktop`、`id`、`instance_id`、`revision` 四个参数。成功仅表示已受理本机请求。请求绑定对局、游戏进程及创建时间、登录会话和当前操作权。弹窗在 Windows 本机有效 30 秒，过期、并发、操作权变化、已有写入或未决结果时不会切换。`takeover` 仅转交操作权。MCP 和 CLI 没有切换或批准接口。
- 网关在确认后撤销旧租约，写入 `games/.desktop.json`。CLI 在可能改变对局的整个命令期间持有 `.desktop.writers` 共享句柄。本机助手排除在途写入，核实返回按钮、`Ctrl+Alt+F11` 和独立看护已经就绪。DLL 暂停后只允许核查。可在游戏桌面手动查看或操作，用按钮或热键返回。锁屏、会话断开或输入桌面不明时不切换，保留返回句柄等待核验。
- 看护必须能独立于宿主终端的 Windows 作业对象运行。宿主限制创建独立进程、无法确认看护身份或心跳丢失时，助手拒绝进入或请求安全返回。不要修改宿主作业策略来强行切换。
- `read_game.desktop.phase` 的正常顺序为 `background → requested → freezing → foreground → checking → review → recheck → background`。只有本机事先勾选、正常返回且可见局面未变时可以跳过 `review`。变化提示按回合、文明、城市、单位、地图与外交、弹窗和其他状态分组。手动打开文件窗口、存读档、换局或无法读取完整局面时不自动接续。
- 本机助手确认输入桌面后，`read_game.desktop.visit` 提供最近一次的 `id`、`instance_id`、`game_pid` 和 `enter_ms`。按钮或热键返回后增加 `via=button|hotkey` 和 `return_ms`。两次计时分别从本机确认和返回操作开始，到本机核实输入桌面为止。异常返回标为 `via=forced`，不提供人工返回耗时。记录只保存在网关内存，下一次请求可能覆盖它。无记录表示缺少证据，不能按零耗时计。
- `freezing` 起，动作、`events`、存档、会话命令、策略和笔记写入均被拒绝。`desktop_paused` 和 `dispatched=false` 表示未派发。`blocked` 时只能在原 Windows 会话重新请求本机复核。重启、确认超时、异常返回或丢失响应都不能代替交还确认。保留暂停文件和 `.active`，切勿手工删锁。
- `recheck` 时只允许重新 `claim` 后核对现场。用当前 `id`、`instance_id`、新 `lease` 调用 `recover_game`，已确认回合时可传 `turn`。检查 `ok`、`active`、`running`、`in_game`、`recovery_required` 及实际局面，重新决定下一步。若本机已明确确认进程退出，则不传 `turn`，待核实 `active=true` 且 `running=false` 后另行调用 `recover_exited` 恢复备份并解锁。切换本身不会重放任何旧计划。

`desktop` 是本机网关与 DLL 之间的内部管道操作。`inspect` 只读核对，`freeze` 使旧租约失效，`resume` 必须匹配同一暂停编号和新租约。它不调用桌面切换 API。启动器、DLL、网关和 CLI 应成套升级。本机管道没有身份验证，仅适用于受信任的 Windows 主机。不要把它转发到网络。

## 命令

查看，不改变游戏：

- `status`：`protocol`、`game_pid`、`exe_hash`、`uia_loaded`、`in_game`、`limits_ok`、`multi_type`、`dialog_open`、`city_window`、`tax_window`、`lease`。`lease` 为 `null`，或 `{"client","idle_s"}`（当前持有者和已经空闲的秒数）。
- `state`：当前局面，见「局面」。`--only 部分,部分` 只返回这几部分（`civ`、`units`、`foreign_units`、`cities`、`foreign_cities`、`tiles`、`diplomacy`、`city_window`、`tax_window`、`notice`、`dialog`），`game_pid`、`dialog_id`、`turn`、`year` 等总是返回；`tiles` 很大，不看地形时不要取。`--out 文件` 另存一份。观察页直连管道时可以在 `snapshot` 上带 `"tiles": false`，这时 `tiles` 是空数组，调用方留着自己已有的地图。
- `dialog` 返回 `game_pid`、`dialog_id`、`in_game`、`city_window`、`tax_window` 和当前对话框 `dialog`，在对局内还返回 `turn`。主菜单和开局设置也是对话框。Windows 文件框阻塞游戏线程时无法读取回合。
- `events`：取走并清空上次以来的事件，见「事件」。

操作，每个对应玩家的一次操作：

- `respond --option N` 或 `respond --text 文字`，可加 `--edit 文字`：回答当前对话框，相当于玩家点选一项。`--edit` 先在输入框里填字（城市名、领袖名），再选这一项；有几个输入框就按顺序给几次（自定地图尺寸的横、纵）。输入框有长度上限（城市名 15 字节、领袖名 23 字节，一个汉字算 2 字节），任何一个超长或含输入框不收的字符时返回 `illegal`，哪个框都不填。
- `respond --file 路径`：回答 Windows 的文件对话框（`kind` 为 `file`），先在文件名框里填路径；只给 `--file` 时按保存或打开。见「Windows 对话框」。
- `activate --unit N`：选中一个己方单位，相当于在地图上点它：睡眠或设防的单位会被叫醒，地图移到这一格。这一格有好几个己方单位时，游戏弹出「选择现役部队」，返回 `modal_open`。每一行的 `text` 是「兵种 #index」（例如 `战士 #17`），`id` 也是这个单位的 `index`。用 `respond --text` 选这一行。不要点「确定」：确定不在选项里，点它会选中高亮的那一个，常常不是要的单位。`取消` 关掉列表、不选单位。本回合已经没有移动力的单位返回 `illegal`，不点它。走完一步后游戏会自动选下一个单位；这时 `order` 也要等下一回合。
- `move`、`goto`、`order`、`found-city` 会先像玩家一样点选这个单位（`activate` 的效果）。单位和别的单位在同一格时，先用 `activate` 选中它。
- `move --unit N --x X --y Y`：朝相邻一格走一步，相当于按一次方向键。可能引发战斗或对话框。
- `goto --unit N --x X --y Y`：这一回合朝目标一步步走，每一步是一次方向键，走不动就停。
- `order --unit N --order O`：单位菜单里的命令，`O` 为 `fortify`、`sleep`、`wait`、`skip`、`irrigate`、`road`、`mine`、`clean`。菜单里没有或是灰的就返回 `illegal`。
- `found-city --unit N`：用拓荒者或工程师建城，相当于点「建立新城市」。随后弹出的命名框用 `respond --text 确定`（可加 `--edit 城市名`）回答。
- `produce --city N`，可加 `--item 名字` 或 `--item-id ID`：改城市的生产，步骤和玩家一样：打开城市窗口，按「更改」，从游戏给的列表里选，再关上窗口（窗口本来就开着时不关）。
  - 不给 `--item` 和 `--item-id` 时只看列表：按取消，不改生产，返回 `options`。每项有 `id`、`building`（与城市的 `building` 同一编号）、`name`、`text`（列表里显示的整行，含造价和回合数）。`--item 说明` 点列表上的「说明」，打开高亮项的百科，返回 `modal_open`。
  - 成功时返回 `building`、`building_name`、`shields`、`changed`。要造的就是现在在造的，`changed` 为 false。
  - 列表里没有这一项时按取消，返回 `illegal` 和 `options`。
  - 能不能造、换生产要不要扣盾，都由游戏决定。在单位、建筑、奇迹之间换类别且已有盾时，游戏弹出「文明规则: 改变生产品」（损失 50% 的盾），这时返回 `modal_open` 和 `dialog`，城市窗口留着不关。对话框里有两行可选：「不改变……的制造」和「损失50％的原料来生产……」，用 `respond --text` 选一行（只按「确定」等于选高亮的那行），然后 `close-city`。
- `close-city`：关上城市窗口，相当于按窗口里的「退出」。
- `rates --tax T --science S`：设税收和科学比例，各 0 到 10（即 0% 到 100%），奢侈是剩下的部分。和玩家一样从「王国」菜单打开税率窗口，把三个滑块拖到位，按确定。
  - 成功时返回 `tax_rate`、`science_rate`、`lux_rate`、`max_rate`、`changed`。
  - 任一项超过政体允许的上限（`max_rate`：无政府和专制 6，君主 7，共产、原教旨和共和 8，民主 10）时直接按确定，返回 `illegal` 和 `max_rate`，比例不变。
  - 锁定的滑块可能让某组比例设不出来，这时拖回原来的比例再确定，返回 `illegal`。
  - 窗口没有取消：确定、回车和 Esc 都保留窗口里的比例。游戏开局的前几个回合，确定会写一次 CIV2.DAT。
  - 游戏自己打开税率窗口时（换政体后比例超限），`tax_window` 不为 null，其他操作返回 `modal_open`；用 `rates` 设好并确定，游戏接着往下走。
- `revolt`：发动革命，点「王国」菜单的「革命」。菜单是灰的（无政府，或现在不能革命）返回 `illegal`。确认框不代答，返回 `modal_open`，用 `respond` 选。之后的无政府和「选择政府型态」仍是对话框。
- `end-turn` 可加 `--timeout-ms MS`（默认 120000）。中途弹窗时，`turn_ended` 反映遇到弹窗时的进度。处理窗口后核对最新回合。以 `turn_before` 和 `turn_after` 的差值统计实际推进。若 `acknowledgement=true`，这次调用只确认之前的推进。每次准备结束回合前重新核对目标回合，切勿循环调用到 `ok=true`。

- `save-game --file 路径`，可加 `--overwrite`：存档。点「游戏」菜单的「储存游戏」，在 Windows 文件对话框里填文件名（绝对路径，扩展名 .SAV），按保存，再关掉游戏的「存档完毕!」，等到这张消息不在了才返回。成功时返回 `file`、`bytes`。文件已存在时不加 `--overwrite` 就返回 `illegal`；加了，Windows 问是否替换时回答「是」。
- `load-game --file 路径`：读档。对局中点「游戏」菜单的「载入游戏」，在主菜单选「读取进度」；填文件名，按打开，再关掉游戏的读档消息（标题「困难程度: ...」）。成功时返回 `turn`、`year`、`civ`、`leader`。
- `quit-game`，可加 `--exit`：点「游戏」菜单的「离开游戏」，在「确认」里选「是」，回到主菜单；`--exit` 再在主菜单按取消，游戏程序退出。
- 游戏局（见「游戏局」）进行中，`load-game` 和 `quit-game` 返回 `session_policy`，`save-game` 只能存到这局的 `saves/`（可以只给文件名）。读档、离开和收尾由 `civ2session.py` 负责。

研究项没有单独的命令。玩家只能在游戏弹出的研究对话框里选，agent 也一样用 `respond` 回答。

会话：

- `wait-ready`，可加 `--in-game`、`--wait-s S`（默认 60）：等游戏启动、civ2agent 就绪；加 `--in-game` 时还要等到进入对局。
- `skip-intro`，可加 `--timeout-ms MS`（默认 60000）：跳过开场动画，直到主菜单出现。已经在主菜单或对局里时直接返回，`skipped` 为 false。

请求之前已有弹窗时，受阻动作会返回 `effect=blocked`、`dispatched=false` 和 `error=modal_open`。若执行动作后弹出下一窗口，先检查 `effect` 和 `requires_response`，已生效的动作不能因为后续弹窗而再次执行。

游戏有时自己打开城市窗口，并停下来等它关上（建城、攻下城市、回合结束时的报告）。这时 `city_window.modal` 为 true，除 `produce`（只能是这座城市）和 `close-city` 外的操作都返回 `modal_open`，带 `city_window`。和玩家一样，改完生产或看完后 `close-city`，游戏接着往下走。税率窗口同理，见 `rates`。

科技完成之后的发现页（标题是科技名，正文是这项允许的后续科技，按钮「关闭」）、生产列表里打开的百科（标题是项目名，正文是这项的百科说明，按钮「关闭」）和外交部情报页（标题「外交部·情报报告」，正文有政体、国库、军事、城市和对方正在研究的项目，按钮「关闭」）也是 `dialog`，`via` 为 `game`。用 `respond --text 关闭` 或 `respond --option 0` 关掉，效果和玩家点「关闭」一样。`city_window` 为 null 而操作返回 `modal_open`、原因是「有一扇还没登记的窗口挡着」时，画面上还有一页没有登记的窗口；记下 `dialog` 的标题后停下，不要改进程内存。

## 局面

`state` 只给玩家在画面上能看到的东西。不在对局中但有对话框时（主菜单、开局设置），返回 `in_game: false` 和 `dialog`，与 `dialog` 命令相同。

- `turn`、`year`：回合和年份，公元前为负数。
- `human`：玩家的文明编号；`owner`、`civ` 字段用的就是这个编号。`difficulty`：难度 0（酋长）到 5（神）。
- `active_unit`：当前选中的单位 index，-1 表示没有。
- `civ`：玩家自己的文明。`name`（种族名，如 罗马人）、`leader`（领袖名）、`title`（领袖的头衔，随政体变）；`gold`；`tax_rate`、`science_rate`、`lux_rate`（0 到 10）；`government`（0 无政府、1 专制、2 君主、3 共产、4 原教旨、5 共和、6 民主）；`research`、`research_name`（当前研究，-1 为没有）；`beakers`、`research_cost`（研究进度和这项的总需要量）；`future_techs`；`techs`（已有科技编号）。
- `move_unit`：一格移动力合多少点（道路倍数），`moves_left` 除以它就是单位面板上显示的剩余移动。
- `units`：己方单位。`index`（命令里用的编号）、`id`、`x`、`y`、`type`、`name`、`role`（5 为拓荒者类）、`moves_left`（本回合剩余移动力，单位为点）、`orders`（-1 无命令，1 设防中，2 已设防，3 睡眠，6 灌溉等）、`hp_lost`、`veteran`、`att`、`def`、`home`（所属城市 index，255 为无）。
- `foreign_units`：地图上画出来的外国单位，和游戏的判断一样：玩家探索过这一格，且这一格的单位自上次移动后被玩家发现过；城市里的单位不画。一格只给画出来的那一个，只有它的图上看得出的东西：`civ`、`x`、`y`、`type`、`name`、`orders`（盾上的命令字母，1 到 10；前往和无命令为 -1）、`automated`、`stacked`（这一格不止一个单位，图上多一面盾）、`health`（血条，0 到 100，以 10 为单位；只在游戏选项打开受伤显示时才有）。
- `cities`：己方城市。`index`、`id`、`name`、`x`、`y`、`size`、`building`（≥0 为单位类型，<0 为负的建筑编号）、`building_name`、`food`、`shields`、`improvements`（建筑位图）。
- `foreign_cities`：地图上画出来的外国城市（玩家发现过、探索过那一格）：`owner`、`name`、`x`、`y`、`size`（玩家上次看到的人口）。
- `tiles`：玩家探索过的地块，按玩家上次看到的样子。`x`、`y`；`t` 地形字节（低 4 位为地形，0x40 无特产，0x80 河流）；`f` 地形改造（0x02 城市，0x04 灌溉，0x08 矿山，0x0C 农田，0x10 道路，0x30 铁路，0x40 要塞，0x80 污染）。坐标满足 x + y 为偶数。
- `diplomacy`：已接触的文明，与外交部长界面一致：`civ`、`status`（`war`、`ceasefire`、`peace`、`alliance`、`none`）、`embassy`。
- `city_window`：打开着的城市窗口，没有则为 `null`。`city`（城市 index）、`name`、`modal`（游戏是否在等它关上）。`status`、`dialog` 和 `modal_open` 响应里也有。
- `tax_window`：打开着的税率窗口，没有则为 `null`。`max_rate`、`tax_rate`、`science_rate`、`lux_rate`（窗口里现在的值）。游戏一直等它关上。
- `notice`：画面上不等回答的建议框（如内政部的建议），没有则为 `null`。`title`、`text`。它不挡住游戏，不用 `respond`。`dialog` 和 `modal_open` 只指游戏在等回答的对话框。
- `dialog`：当前对话框，没有则为 `null`。

坐标、方向和单位命令字节与 MGE 5.4.0f 一致。走一格使用寻路增量（东一格 x 加 2）。灌溉、修路、开矿要等回合结算后，`f` 才会变。

## 对话框

`dialog` 和 `state` 的顶层 `dialog_id` 标识当前可见窗口及其内容。城市窗口和税率窗口也有编号。没有可识别窗口时为 `null`。标题相同的连续弹窗可以有不同编号，选中行、按钮可用状态或窗口内容改变也会使旧编号失效。不要自行拼接或持久复用编号。

`respond`、`close-city`、`produce`、`rates` 可通过 `--dialog-id` 指明目标。回答对话框前先读一次 `dialog`，把本次 `dialog_id` 与选项一起传回。旧脚本不传编号时 CLI 只能绑定自己临发前看到的窗口，无法检查调用者之前看到的窗口。先选科技再确认时，需要读取最新编号。系统文件框由存读档流程处理，使用窗口编号和 PID 保护，阻塞期间不接受带回合约束的应答。

`dialog` 命令、`state` 的 `dialog`、`modal_open` 响应和 `dialog` 事件用同一种对象：

- `title`、`text`：标题和正文。
- `kind`：`list` 表示有可选的行（列表行或选项行，如主菜单、开局设置、选研究），`controls` 表示只有按钮和输入框（城市命名、提示框）。
- `default`：只有 `list` 有，打开时高亮的行。
- `via` 为 `game` 表示使用游戏线程和目标控件，`windows` 表示游戏自己的系统对话框，`unsupported` 表示无法安全识别控件。后者只允许观察。
- `options`：可选项。`index` 从 0 起，`text` 是显示的文字，列表行另有游戏内部的 `id`，灰色不可选的行带 `disabled: true`。顺序是列表行或选项行，然后是按钮。研究框（标题含「专心研究」）例外：`options` 只有科技，`buttons` 才是「说明」「目标」「确定」，`selected` 是当前选中的科技行。先 `respond` 科技名，只改 `selected`，对话框还在；再 `respond --text 确定` 才锁定这一行。没改选中就按「确定」，锁的是打开时的默认行。
- `edits`：有输入框时才有，每个输入框当前的文字。

普通应答在专用桌面完成。灰色行或同名歧义返回 `illegal`。复选框读 `checked`，一次只切换指定项。图标行有 `icon`，双列表的行以 `list=0/1` 区分。一律用 `option` 传对应的 `index`，特别是两列都有同名选项时。选择后检查 `selected` 或 `checked`，重新读取窗口编号后才确认或取消。

开局时可把 `city_style` 设为当前窗口给出的图标名，例如 `图标 2`。若已选中或未指定，只按「确定」。返回主菜单时优先选「取消」，应答失败或界面未变化时停止。

奇观和皇宫在同名画面之间仍需重新读取 `dialog_id`。`film_kind=wonder` 用 `window` 核实影片窗口消失或替换。`film_kind=palace` 的 `scene` 区分静帧和改建页，改建回执的 `palace_part` 对应 `palace` 中唯一增加一级的部件。最高议会用 `selected` 核对已选顾问，「取消」退出议会。每次只处理当前目标，不向地图或系统桌面补点。

`respond` 先验证窗口，再发出一次应答。随后通常等待最多 2 秒观察变化，窗口刚消失时再等约 0.4 秒检查连续弹窗。只有后读成功才能判定 `changed` 和后续 `dialog`。需要确认的选择属于部分生效。前读失败或编号不匹配时不发应答。后读失败或收到旧版点击指示时，先核查现场，不重发。没有屏幕点击、全局按键或抢前台的兼容路径。

### Windows 对话框

存档和读档时，游戏打开的是 Windows 自己的文件对话框；替换已有文件时 Windows 还会弹出一个问题框。它们的 `via` 为 `windows`：

- `kind`：`file`（有文件名框，`file` 是框里现在的文字）或 `message`（只有文字和按钮，`text` 是问题）。还没有按钮、也没有文件名框时，不当成要回答的对话框，返回 `modal_open`，原因是窗口还没准备好，再读一次。不猜按钮。
- `options`：按钮，从左到右，`button` 是 Windows 的按钮编号，任何语言下都一样（1 确定、保存或打开，2 取消，6 是，7 否）。

这种对话框开着时，游戏线程在 Windows 的对话框里等，`status` 的 `dialog_open` 为 true，`dialog` 返回它，其他命令立即返回 `modal_open`。用 `respond` 回答：`--file` 填文件名（游戏最多收 255 字节，只能有游戏代码页里的字符），`--option` 或 `--text` 按按钮。命令行通过窗口消息填字和按按钮，效果和玩家打字、点击一样。

## 事件

`events` 只报告玩家会知道的事：

- `dialog`（带 `dialog` 对象）、`dialog_closed`：对话框出现和关闭。游戏告诉玩家的事（发现科技、外交、灾害、远方的消息）都以对话框出现。
- `notice`（带 `notice` 对象）：出现了不等回答的建议框。
- `unit_lost`：己方单位没了（战死、解散、建城或并入城市）。`index`、`id`。
- `unit_damaged`：己方单位受伤。`index`、`id`、`hp_lost`。
- `city_captured`：玩家攻下或得到一座城。`index`、`id`、`name`、`x`、`y`、`previous_owner`。
- `city_lost`：玩家失去一座城。`name`、`x`、`y`、`owner`。
- `research`：当前研究项变了（研究完成后选了新的）。`tech`、`name`。

## 错误码

- `usage`：参数错误或命令名已改，看 `reason`
- `not_connected`：连不上游戏（管道在等待时限内一直不存在），或连接中断
- `timeout`：游戏线程在时限内没有完成，或管道在时限内一直被别的客户端占着
- `protocol_mismatch`：游戏里的 DLL 和命令行协议版本不同，重新编译并注入
- `version_mismatch`：`civ2.exe` 哈希不在允许列表
- `unsupported_limits`：`Civ2UIALauncher.ini` 里 `bUnitsLimit` 不是 0
- `unsupported`：不是单人游戏，或这个命令在当前版本还不能用
- `not_in_game`：还在主菜单，或地图尚未建立
- `not_your_turn`：现在不是玩家行动的时候
- `illegal`：界面上不能这样做（单位、坐标、选项、比例不合法，菜单项是灰的）
- `modal_open` 表示窗口等待处理。查看 `effect`、`dialog`、`city_window` 与 `tax_window` 选择后续命令。若 `unidentified_modal=true` 且没有可识别窗口，先停止写入并核查现场。
- `stale_dialog` 表示指定的窗口已变化，未向新窗口发送应答。
- `unconfirmed` 表示已收到应答，但后置证据不足，禁止自动重发。
- `no_dialog`：没有可回答的对话框
- `desktop_paused` 表示人工接管或返回核验尚未结束，参照[人工切换游戏桌面](#人工切换游戏桌面)处理。
- `desktop_unverified` 表示无法确认游戏专用桌面与输入桌面分离，或无法安装游戏线程的最小化保护，未派发。
- `session_policy`：游戏局进行中，这件事由 `civ2session.py` 负责（读档、离开游戏、存到别处）；或这局已经开始，游戏却在主菜单或开局对话框上，`respond` 拒绝回答
- `wrong_game` 表示预期局号、运行实例、进程、回合或对局身份与现场不符，禁止继续操作。
- `game_over`：这局的游戏已经离开对局回到主菜单（多半是文明被消灭），局已标成 `ended`，带 `end`
- `forbidden`：观察页拒绝了请求（HTTP 403），见「局域网网关」
- `game_fault`：游戏内部函数调用异常，游戏进程仍在
- `cli_fault`：命令行自身出错

哈希不匹配或单位上限被打开时，游戏照常可玩，只是命令会失败。

## 启动

本项目可以放在任何目录，不必放在游戏安装目录里。游戏位置按这个顺序决定，那个目录里必须有 `civ2.exe`：

1. 已经设在进程里的环境变量 `CIV2AGENT_GAME`
2. 项目根目录的 `.env` 里的 `CIV2AGENT_GAME`。只填还没设置的变量。这个文件不进 git，从 `.env.example` 复制。相对路径相对项目根目录。`CIV2AGENT_LEASE` 不从 `.env` 读。
3. 项目根目录的 `game.json`：`{"game": "D:\\路径\\Civilization II"}`。这个文件不进 git，从 `game.example.json` 复制后改路径。相对路径相对项目根目录。
4. 项目的上一级目录里已经有 `civ2.exe` 时，仍用它。

都没有则拒绝，并说明要设置。

```text
civ2agent\build\bin\civ2agent-launch.exe --background-game <游戏目录>
python civ2agent\cli\civ2ctl.py wait-ready
python civ2agent\cli\civ2ctl.py skip-intro
```

`civ2session.py` 传 `--background-game` 并清除启动器子进程的旧路径环境变量，避免旧启动器误开到输入桌面。新版启动器也接受 `--game`，省略路径时只读环境变量 `CIV2AGENT_GAME`。用 `python cli\civ2ctl.py config` 查看目录。新版管道已就绪时启动器直接返回，否则如已有游戏或启动器就拒绝接管。新进程在独立 Win32 桌面启动，核对路径和窗口所属桌面后才注入。可通过 `status` 查看 `background` 和 `protocol`。游戏窗口不会显示在用户桌面上。

管道只接受本机连接，但没有身份校验：本机任何进程都能连上来操作游戏。

## 游戏局

`cli/civ2session.py` 管理 agent 自己玩的游戏：按用户的要求开一局，每局一个目录 `~/.civ2agent/games/<id>/`（不进 git），以后可以从这个目录接着玩。输出和退出码与 `civ2ctl.py` 相同。游戏里的每一步都通过 `civ2ctl.py` 的玩家操作完成：开局设置在游戏的开局对话框里选，存档走游戏菜单，所以画面上都看得到。

```text
python civ2agent\cli\civ2session.py new --spec spec.json [--title 名字] [--request 用户的原话] [--guide jin-yuan]
python civ2agent\cli\civ2session.py new --request 用户的原话 [--guide jin-yuan]   # 之后写 spec.json，再 setup
python civ2agent\cli\civ2session.py setup 目录
python civ2agent\cli\civ2session.py checkpoint                    # 核实当前回合存档，旧局每回合一次
python civ2agent\cli\civ2session.py resume 目录 [--guide jin-yuan]
python civ2agent\cli\civ2session.py close [--expected-dir DIR] [--status paused|ended] [--keep-running]
python civ2agent\cli\civ2session.py status [目录]
python civ2agent\cli\civ2session.py list
python civ2agent\cli\civ2session.py guides
```

- `new --spec`：建目录，备份用户的文件，启动游戏，按 spec 回答开局对话框，进入第一回合。游戏开局时的消息（「在一开始」、初学者指导）按确定，内容记进 `session.json` 的 `setup`；第一个要做选择的对话框（如研究项）留给 agent，返回 `dialog`。spec 没写到、又要做选择的开局对话框返回 `modal_open`：用 `civ2ctl.py respond` 回答，再运行 `setup 目录` 接着开局。
- `checkpoint`：回合开始、没有对话框也没有城市窗口时运行。经游戏菜单存成 `saves/T0042.SAV`（同回合的存盘点保留首份），在 `turns.jsonl` 记一行，每回合将同一份玩家可见局面去掉 `lease` 后存到 `snapshots/`。首回合和整十回合沿用 `T####.json`，其余回合为 `T####.json.gz`。已有快照不覆盖。新受管局保留全部回合档，旧局只保留最近 10 回合和每第 10 回合。存盘前核对游戏里的就是这一局：文明、领袖、玩家编号、难度（这局记下的才比，`title` 随政体变，不比），且回合不早于这局记下的回合；对不上返回 `wrong_game`，什么也不写。
- 局结束：`session.json` 记下游戏进程号 `game_pid`。这局已经开始后，同一个游戏进程不在对局里（回到主菜单）时，`checkpoint` 和 `context` 把局标成 `ended`，在 `end` 里记时间、回合、年份和原因，`checkpoint` 返回 `game_over`。进程号不同或认不出（游戏重开过）时只返回 `not_in_game`，不改状态。已经 `ended` 的局，`checkpoint` 和 `resume` 都拒绝，`close` 保留 `ended`。
- `respond`：这局已经开始（有身份、状态不是 `setup`、`starting`、`failed`），而游戏不在对局里时返回 `session_policy`，不回答主菜单和开局对话框，避免在别的局上点下去。开局阶段的 `respond` 照常。
- `resume 目录`：启动游戏（已在运行且就是这局时直接接上），只读 session.json 中的 latest_save。核对已登记的长度、哈希、存档回合、读入后的文明及领袖。损坏或缺失时保留现场，不回退到旧档。重新启动或重载产生新的 instance_id，连接到已经核实的同一进程则保留原值。
- `--guide` 选择资料库攻略。开局时复制，续玩时可显式更换。
- `close`：存盘点，离开并退出游戏，恢复用户的文件，解锁。`--status ended` 表示这局已经结束。调用方可使用 `--expected-dir DIR` 核对当前锁的目录。目录不符、收尾时锁已更换或无法核实运行中的游戏时，拒绝继续收尾。存盘或校验失败时保留现场和锁。
- 同回合操作后暂停时保留回合开始的 `T####.SAV` 和快照。局面进度有变化时另存 `P####.SAV`，再次变化可带唯一后缀。已读回的 MGE 开局档提供本局地图及基础长度参考，扣除城市和单位表后发现短写即停。存档内容的所有后续校验使用写入时记录的 SHA-256 和长度。
- `checkpoint` 和 `close` 支持 `--expected-id`、`--expected-instance`、`--expected-turn`。网关调用时三项必填。直接运行旧版本地命令时可以省略预期上下文，无法获得同等的迟到请求保护。检查 `saved`、`exited`、`restored`、`unlocked` 和 `files.verified`。保留进程的 `--keep-running` 只存盘，保留活动锁和当前备份。
- `recover-exited --expected-id ID --expected-instance INSTANCE` 仅用于已授权的本局。确认游戏及启动器已退出、管道断开、锁与实例匹配、备份清单及源文件通过校验后才恢复。写回再核对，全部完成后解锁。重复恢复已解锁的同一实例返回 `already_recovered`。只承诺最后验证过的进度。
- `status`、`list`：一局的 `session.json`、最近几回合和游戏状态；所有局的概要。

目录里：

- `session.json`：状态（`setup`、`starting`、`active`、`paused`、`ended`、`failed`）、用户的要求、spec、开局时每个对话框选了什么、文明和领袖、现在的回合、存档列表、agent 运行的段数。
- `brief.md`：用户的要求和开局设置。`spec.json`：开局设置。
- `agent/`：agent 的工作目录。`notes.md` 是 agent 的长期笔记；`strategy.md` 由 agent 每回合自己写，末尾有「法则核对」，`checkpoint` 按首行的「第 N 回合」或 `TN`把上一份抄进 `agent/strategy/T####.md`（同一回合已有归档则不覆盖）；`playbook.md`、`brief.md`、`context.md` 由 context 生成，`guide.md` 在选择攻略时复制。`rule.md` 在开局时从选中的法则抄入，默认是 `basic`。这一局里改过的法则留在 `agent/rules/v####.md`，下一段不会把 `rule.md` 盖回模板。`--rule none` 不用法则。
- `log.jsonl`：这局里每次 `civ2ctl.py`、`civ2session.py` 调用的请求和响应（`state` 只记概要）。`turns.jsonl`：每回合一行。`runs.jsonl`、`runs/`：每段 agent 运行的结果和记录。`runs.jsonl` 的 `rule_hash` 是该段启动时 `agent/rule.md` 的 SHA-256，未启用时为 `null`。替换前的法则摘要记在 `agent/rules/log.jsonl` 的 `hash`。老记录可缺少这两个字段。
- `saves/`：只放 .SAV，包括游戏自己的自动存档。游戏读档时会把存档所在目录当作覆盖目录（那里有 GAME.TXT 就用它），所以这里不能放别的。
- `backup/`：每个实例在独立子目录中保存原件。当前实例的 manifest.json 包含安装路径和逐文件哈希，清单哈希写入 session.json。

开局设置 `spec.json`，没写的键用游戏的默认值：

```json
{"map_size": "small", "difficulty": "king", "civs": 5, "barbarians": "roaming", "rules": "standard",
 "gender": "male", "tribe": "罗马", "leader": "测试员", "id": "romans-king"}
```

- `start`：`new`（开始新游戏，默认）或 `custom`（自定世界，可加 `world`）。
- `map_size`：`small`、`medium`、`large`，或 `{"width": 60, "height": 80}`（自定尺寸）。用户没指定世界大小时写 `large`（对话框里的「大」，75×120）。
- `difficulty`：`chieftain`、`warlord`、`prince`、`king`、`emperor`、`deity`。
- `civs`：3 到 7（竞争程度，对话框里的「七个文明」等），或 `random`。
- `barbarians` 可选 `villages`、`roaming`、`restless`、`raging` 或 `random`。`rules` 建议使用 `standard`。自定规则需要根据窗口核对选项。`gender` 可选 `male`、`female`。
- `tribe`：种族名，与列表里的字一致或是它的一部分（`罗马` 对上 `罗马人`）；对不上时返回全部可选项。`leader`：领袖名（最多 23 字节）。`city_style`：城市风格。
- `world`（`custom` 时）：`land`（`small`、`normal`、`large`）、`form`（`archipelago`、`varied`、`continents`）、`climate`（`arid`、`normal`、`wet`）、`temperature`（`cool`、`temperate`、`warm`）、`age`（`3`、`4`、`5`，单位十亿年），各项也可以是 `random`。
- `title`、`id`：这局的名字和目录名里的英文标识。

用户的文件：

- 自动存档写在最近一次读档的存档所在的目录，新开的局写在游戏目录，文件名是领袖名的前 2 字节加 `_自动.SAV`。所以第一次 `checkpoint` 先存成 `saves/start.SAV` 再读回来，之后游戏的自动存档都写进 `saves/`。
- 读回之前（第 1 回合）游戏可能已经在游戏目录写了自动存档，覆盖同名的文件。开局前游戏目录的 .SAV、CIV2.DAT、HALLFAME.DAT 都备份在 `backup/`；读回后对比：改动过的恢复原样（agent 的那份另存为 `saves/root-*.SAV`），新出现的同前缀自动存档移进 `saves/`，其他新文件只报告。
- `close` 退出游戏后恢复 CIV2.DAT 和 HALLFAME.DAT：agent 的局不改用户的游戏设置，也不进用户的名人堂。
- 同时只有一局在进行（`games/.active`）。别的局在进行时 `new`、`setup`、`resume` 拒绝；游戏里正在进行的不是这局时，`close` 既不存它也不退出它。
- agent 只通过 `civ2ctl.py` 看局面，不读 .SAV 的内容。

## 局域网网关

游戏主机上的 `dashboard` 提供两个入口。MCP 客户端通过 `/mcp`（Streamable HTTP）发起自动对局、读取局面并决定下一步，网关把游戏操作交给 `civ2session.py` 和 `civ2ctl.py` 执行。浏览器用于观战、复盘和手动干预。网关不启动 Runner，也不控制 MCP 客户端进程。

```text
cd civ2agent\dashboard
npm start
```

地址是 `http://<这台机器的局域网地址>:4732/mcp`，端口用 `DASHBOARD_PORT`（默认 4732）。请求带 `Authorization: Bearer 令牌`。默认只听 `127.0.0.1`。要对局域网开放，把 `DASHBOARD_HOST` 设为 `0.0.0.0`，同时设置 `DASHBOARD_TOKEN`；没有令牌时进程不启动。只听本机且没有令牌时，本机客户端免令牌。监听通配地址时，启动日志列出本机回环和每个局域网 IPv4，页面和 MCP 各一行，不写令牌。防火墙要由这台机器自己放行该端口，程序不添加规则。

`GET /tools` 返回当前注册的全部 MCP 工具。每一项有 `name`、`description`、`lease`（为 true 时要先 `claim`，把返回的租约放进参数）和 `input_schema`。`usage` 说明怎么在 `/mcp` 上调用。登录方式和页面一样：Bearer 或登录 cookie。`/mcp` 仍只认 Bearer。代打工具来自启动时读到的 `civ2ctl.py tools`；没读到时仍返回会话工具，并带 `warning`。

页面和 `/events` 在设了令牌时要登录。`POST /login` 提交同一个令牌，成功后写 `HttpOnly`、`SameSite=Lax` 的 cookie，`Max-Age` 为 180 天，这台浏览器下次打开不用再输。`GET` 带查询参数 `token` 且与令牌一致时同样登录，并重定向到去掉该参数的地址。`GET /login` 是登录页。`POST /logout` 清掉 cookie。没有 cookie 也没有 Bearer 时，页面转到 `/login`，事件流和 `/play` 返回 401。`/mcp` 只认 Bearer，不认这枚 cookie。登录页自带样式，Vite 构建的前端资源跟随页面鉴权。

所有路径先过两道检查，不通过返回 403 和 `forbidden`：没有令牌时，`Host` 必须是 `127.0.0.1`、`localhost` 或 `::1`（挡住 DNS 重绑定）；`GET`、`HEAD`、`OPTIONS` 以外的请求带了 `Origin` 时，它必须就是 `http://<Host>`（挡住别的网页发来的修改）。`POST /play`、`POST /rule` 的请求体必须是 `Content-Type: application/json`，`POST /pack` 必须是 `application/zip` 或 `application/octet-stream`，否则返回 415 和 `usage`。上传的包每一项解压时不能超过它声明的大小。MCP 会话最多 32 个，空闲 30 分钟的先关；满了再开新会话时关掉最久没用的那个。

### 观察页与操作权

`GET /events` 通过 SSE 推送现场信息。初始 `snapshot.gateway` 和后续 `gateway` 事件包含操作权来源 `source`（`mcp`、`page` 或无人持有时的 `null`）、持有者名称 `holder`、操作权版本号 `revision` 和执行中的命令 `command`。最近一次操作的来源和名称保存在 `last.source` 和 `last.client`，不会随操作权转移而改变。每次换发或交回租约，版本号都会变化。来源由网关按入口确定。客户端自填的名字和磁盘上的 Agent 分段记录都不能用来判断当前操作权。单独的 `revision` 事件通知浏览器按对局编号刷新存盘与策略。

`snapshot.game` 和后续 `game` 事件带局号 `id`、运行实例 `instance_id`、游戏进程 `process_id`、画面版本 `state_version` 和窗口编号 `dialog_id`。画面版本只用于同一网关进程内比较，独立于操作权版本。写入、切局、换进程和读档都会使旧读失效。已确认关局退出时立刻清空画面并报告 `running=false`。无法确认进程时为 `null`。若 `busy=true` 或 `fresh=false`，旧画面只能作参考。

`GET /play` 的 `holding` 表示浏览器的租约 cookie 是否仍持有页面操作权。传 `?request_id=…` 时还可核对原操作的 `requested_write`。观察页在派发前将编号存入当前标签页的 sessionStorage，回包丢失时按原编号只读查询，刷新后仍可手动查询。`POST /play` 只接受以下五种 `op`。页面上的领取和接管成功时，网关设置新的租约 cookie。也可以在请求体中传 `lease`，优先于 cookie。

| `op` | 行为 |
| --- | --- |
| `claim` | 无人持有时领取操作权。续领需要原页面租约，同名不能代领。 |
| `takeover` | 确认接管时发送看到的操作权版本号，例如 `{"op":"takeover","revision":3}`。没有持有者或版本已变化时返回 `changed`，有命令在执行时返回 `busy`。成功时原租约立即失效，网关向页面发放新租约。 |
| `act` | 持页面租约调用一次 `tool`。外层须带 `request_id`、`id`、`instance_id` 和 `turn`，操作参数放在 `args`，应答须带 `args.dialog_id`。支持 `respond`、`close-city`、`end-turn`、`checkpoint`、`move`、`produce` 和 `rates`。 |
| `recover` | 持页面租约核对现场，传入预期的 `id`、活动局的 `instance_id` 和可选 `turn`，语义同下面的 `recover_game`。 |
| `release` | 交回本页面的租约。成功时清除租约 cookie。 |

观察页显示写入暂停时，持有人先确认当前局号，再点「核对现场并解除暂停」。核对失败时仍可交回操作权。接管只转移游戏操作权。交回后，MCP 客户端须重新 `claim`，读取最新局面后再行动。旧版页面的 `op=run` 和 `op=stop` 返回 HTTP 400 和 `usage`。

`GET /rules` 返回 `civ2session.py rules` 的结果。`GET /rule` 的 `id` 和 `hash` 对应现场编号与所读法则的 SHA-256（文件不存在时为 `null`）。保存时在 `POST /rule` 带上 `id` 和 `expectedHash`，现场或版本发生变化时返回 409。保存法则只修改本局文件。MCP 客户端可通过 `read_record` 读取 `part=rule`。

### MCP 客户端

1. 用唯一的 `client` 名称（去掉首尾空格后不超过 80 个 UTF-16 代码单元）调用 `claim`，保存返回的 `lease`。续领和交回都要提交手里的租约，同名客户端无法取得或释放已有租约。
2. 携带 `lease`、`request_id` 调用 `start_game` 或 `resume_game`。记录返回的 `id`、`instance_id`、`game_pid` 和 `turn`。每次读档后更新实例和实体编号。对启用逐回合记录的新局检查自动存盘回执，旧局在回合开始且没有对话框和城市窗口时调用 `checkpoint`。
3. 暂停或结束时调用 `close_game`，核对存盘、进程、文件和活动锁的结果，随后用 `release` 交回租约。只移交现场时直接 `release`。

网关一次只执行一条变更。执行期间第二条变更、交回和接管都立即返回 `busy`，不会排队。其他调用方领取已有租约时返回 `busy`、`holder` 和 `source`，不返回租约号。页面和 MCP 的租约不能互用，来源或租约号不匹配的写入返回 `illegal`。游戏断线不会转移操作权。没有命令在执行时，租约空闲满 10 分钟后自动失效（`GATE_LEASE_IDLE_MS`）。交回或到期只影响操作权，游戏局的 `.active` 锁仍由 Python 管理。

#### 断线和写入结果核对

MCP 业务写入和观察页 `act` 必须传全局唯一的 `request_id`，由 1 至 96 个 ASCII 字母、数字或 `._:-` 组成。编号会出现在只读回执里，不要包含密钥或私有内容。领取、释放和核对现场不使用此编号。旧客户端应先刷新工具表，缺少必要标识的写入会被拒绝。

网关在派发前将编号、来源、命令、目标局、运行实例和参数摘要登记到 `games/.operations/`。相同编号与参数返回 `duplicate_request`，同号异参或换局返回 `request_conflict`。失效租约优先返回 `illegal`。已登记编号跨网关重启保留，登记后尚未准备派发的请求标为 interrupted，编号继续保留。进入派发阶段且没有结果的操作按未决处理。另在 games/.operations.index 追加每个编号的 SHA-256。登记失败、缺项或历史损坏时暂停写入。备份或迁移时连同 games 一起保存两者。若二者被同时清空，无法区分历史丢失和首次运行。

`read_game` 返回 `revision`、`state_version`、`fresh`、`running`、`game_pid`、`current_write`、`last_write`、`unresolved`、`pending_dialog` 和 `recovery_required`，传入 `request_id` 还返回 `requested_write`。摘要含编号、操作名、来源、状态、ok、错误码和可用的回合变化与动作效果，不包含命令正文或租约。接收响应失败时按编号查询，不自动重发或换号重放。

| 查询结果 | 客户端处理 |
|---|---|
| `running` | 等待，只读复查。 |
| `completed` | 核实 ok、动作效果和实际状态。失败也可能已有副作用。 |
| `unknown` | 结果不确定。网关暂时拒绝后续操作并返回 `recovery_required`，换租约也不能跳过核对。 |
| `null` | 没有可用记录，不能据此推断命令未执行。 |

持有人调用 `recover_game(lease,id,instance_id,turn?,resolve_request_id?)` 时网关独占写入通道，核对活动锁、实例、进程和现场。进入地图后比对文明、领袖、玩家、难度和回合下界。传入 turn 时须等于现场回合。成功返回活动局标记、进程状态、实时局面、窗口信息和上一条写入摘要，不消费事件，也不执行原命令。未进入地图时核对 dialog 和进程。只在已确认无锁且已退出时用空 id 并省略 instance_id 与 turn。

开局、续局、存盘、笔记、策略或导入中断时，可将原编号作为 resolve_request_id 传入。只有对应的命令记录与当前实例及现场一致，或对应文件校验通过，才可解除该项暂停。回答无关窗口或推进回合不能证明已经存盘。resolved 为真表示未决限制已解除，原始结果仍保留供核查。

`ok=true` 只表明本次核对完成，另查 `recovery_required` 与 `unresolved`。核对没有确认原操作的效果时仍须暂停。暂停期间可只读或交回操作权。若 `pending_dialog=true`，可传当前 `dialog_id` 处理同一实例必须应答的窗口，限 `respond`、`close-city` 和 `rates`。仍有活动锁且已确认游戏与启动器退出时，核对原局 id、instance_id 并省略 turn，再按授权调用 `recover_exited`。断管本身不能证明退出。

交接使用 `get_context(id, compact=true)` 获取当前身份、存盘回合、笔记和策略，省略 brief、guide、rule 三段长文。默认调用仍返回完整内容。另读 `read_record` 的 notes 和指定回合 strategy，再用 dialog、state 核对实际现场。不要沿用旧租约或先前缓存的单位编号。

管理工具：

- `list_games`、`game_status`、`read_game`、`read_record`、`pack_game`：不需要租约。`read_game` 是观察页内存里的局面（连接、回合、年份、文明、对话框、城市窗口、税率窗口），同时返回当前操作权的 `source` 和 `holder`，不连管道。`read_record` 读一局目录里的复盘材料，不连游戏。`part` 为 `index`（目录和各段摘要）、`turns`（每回合一行）、`notes`、`strategy`（当前或某一回合）、`snapshot`（某一回合的快照）、`runs`、`run`（一段的 `result.json`）、`log`（命令摘要）、`brief`、`rule`。存档只列名字。`log` 每次最多 100 行，不带完整局面。`pack_game` 返回下载路径。`GET /record?id=<id>&part=index|turns|notes|strategy|snapshot|brief|rule` 为网页提供只读切片。`index` 返回回合数、快照与策略文件名、法则版本和分段摘要，不读取命令日志。`turns` 支持 `offset` 和 `limit`，每页最多 200 行。网页的 `index` 还返回 `turnPageSize` 和各页摘要 `turnPages`，同一局里摘要相同的页可以复用。`snapshot` 要带 `turn`，自动解压并核对回合。旧局只有稀疏快照时，页面使用所选回合之前最近的地图并标明来源。`strategy` 可选 `turn`，`rule` 可选 `version`。`GET /pack/<id>` 下载这一局的 zip，`POST /pack` 上传同一个格式的包，请求体就是 zip，`Content-Type` 为 `application/zip`。两条都要和页面一样登录。包是这一局的目录，不含 `backup/`。已经存在的局，以及正在进行的局，拒绝覆盖。`game_status`、`read_record`、`pack_game` 和 `resume_game` 的 `id` 只能是 `games/` 下的一层目录名。
- `start_game` 传 `lease`、`request_id` 和 `spec`（对象，键与上面的 spec.json 相同），可选 `title`、`request`、`id`。交给 `civ2session.py new --spec`，可能要数分钟，开始时发一条进度「正在开局」。
- `resume_game` 需要 `lease`、`request_id` 和 `id`。它接入同局现场或读取最近存档。客户端自行管理 Agent 的会话上下文。
- `checkpoint` 和 `close_game` 都需要 `lease`、`request_id`、`id`、`instance_id`、`turn`。`close_game` 的 `status` 为 `paused` 或 `ended`，可选 `keep_running`。分别核对 `saved`、`exited`、`restored`、`unlocked` 和 `latest_save`。保留进程时仍持有活动锁。
- `recover_exited` 传 `lease`、`request_id`、`id`、`instance_id`。仅在确认进程退出且备份与本局匹配后恢复文件，核实恢复结果再解锁，不承诺最后一次有效存盘之后的进度。

代打工具来自 `civ2ctl.py tools`，启动网关时注册：

- `status`、`state`、`dialog` 不需要租约。有命令正在改局面时不另发命令，返回 `busy` 和上一份快照。`state` 的 `tiles` 很大，说明与命令行相同。
- `events` 以及 `respond`、`activate`、`move`、`goto`、`order`、`found-city`、`produce`、`close-city`、`rates`、`revolt`、`end-turn` 需要 `lease`、`request_id`、预期的 `id`、`instance_id`、`turn`。`respond` 还要传 `dialog` 获取的 `dialog_id`。
- CLI、MCP 和观察页使用相同的后台应答路径。无法核实桌面或控件时暂停并检查原因，禁止切换到用户桌面完成应答。

不在 MCP 里：`save-game`、`load-game`、`quit-game`、`wait-ready`、`skip-intro`，以及 `civ2session.py` 的 `context`、`record-run`。存档、读档和退出只走 `checkpoint`、`resume_game`、`close_game`。

每个工具的返回内容是命令行的那一行 JSON。`ok` 不为 true 时，MCP 结果标为错误。

管道没有身份校验。租约由注入的 DLL 在内存中管理。请求可以带字符串 `lease`。环境变量 `CIV2AGENT_LEASE` 有值时，命令行给每次请求加上这个字段，否则原样发送。

- `hello`、`snapshot`、`menu` 不需要租约。`act`、`end_turn`、`skip_intro` 和 `events` 受写入保护。`events` 会取走并清空队列。已有租约时，如果写请求的 `lease` 不匹配，DLL 返回 `busy`，带 `holder` 和 `reason`，不派发给游戏线程。
- 游戏进程首次人工接管前，如果没有持有人，DLL 可以从第一条带 `lease` 的写请求接续租约。执行 `freeze` 后，该进程已使用过的租约失效。暂停期间，写入和普通 `lease` 请求均返回 `desktop_paused`。返回后按[人工切换游戏桌面](#人工切换游戏桌面)核验现场，此后写入须有网关登记的新租约。
- `op=lease` 的 `hold` 和 `release` 在管道线程上执行。`hold` 还带 `client` 和 `idle_ms`（默认 600000）。同一租约再次 `hold` 会刷新空闲计时并记下 `client`。具名登记可以替换仅从写请求接续的无名租约。已有其他具名持有人时，`hold` 返回 `busy`。`release` 必须匹配当前租约，否则返回 `illegal`。空闲达到 `idle_ms` 后租约失效。
- 网关在领取和交回时发送这两条命令，转移操作权时先释放原租约再同步新租约。每次向运行中的游戏派发写操作前须确认 DLL 接受租约，否则返回 `lease_unsynced`。游戏尚未启动时，网关先记录租约，此时没有 DLL 阻止其他进程抢先开局。若启动后 `hello` 或 `snapshot` 里的 `lease` 仍为 `null`，网关会补发 `hold`。`hello`、`snapshot` 和主菜单上的对话框状态都带 `lease`。

## 自动存盘与决策记录 v1

`server_info.turn_records=1` 表示网关支持，新建受管对局的 `session.turn_records=1` 表示启用。配套 DLL 在 snapshot 增加布尔字段 `human_turn`。缺失时无法证明可操作，停止自动存盘并报告版本问题。旧局和导入单个 SAV 的对局保留原流程。

- 开局、续局和受管动作在写入保护内核对游戏身份、现场回合与可操作状态。首次安全时点保存完整玩家可见局面、摘要与原生档。首次重载后重新采集。核对返回的 `checkpoint.verified`、`turn` 与 `latest_save`。同回合已存时普通动作可省略 checkpoint。先有窗口时记录必要应答前的可见局面，处理后再存。保存未完成时回传 `checkpoint.pending` 与错误，动作效果仍以原回执为准。读请求不存盘，不为记档消费 events。
- `write_strategy` 在原参数上增加实际 `turn` 和非空字符串数组 `steps`（1–128 步），可带简短 `reason`。返回的 `plan_id` 等于本次 `request_id`。改策时给出新顺序，`skipped` 与 `cancelled` 为上一版互不重复的步骤编号。未传这些字段的旧调用只替换文本。
- 局内动作可附 `plan_id`、`step`（从 1 开始），只引用当前局、实例、回合的最新计划。临时决定可直接附 `decision`。不传时标为未关联，禁止事后从命令猜测意图。决策参数只进私人档案，不进游戏管道。回执 `record_seq` 表示本局记录进度，`record_error` 表示记录未核实。先查原编号和现场，勿重发。
- `agent/decisions/T####.jsonl` 按局连续编号。计划 plan、派发前 intent、原始结果 result、到达新回合 arrival、后续证据 resolution 通过 request_id 对应。intent 包含来源和游戏参数，result 分别保留派发、效果、弹窗及前后回合。补确认引用前一操作，未知结果不推定为成功。对每行除 hash 外的字段按键排序、紧凑 UTF-8 JSON 编码求 SHA-256，prev 为前一行哈希，首行为空串。`head.json` 保存最后的 seq 和 hash。历史版本逐字节核对追加前缀。
- 记录仅涵盖经受管入口观测到的游戏动作。网关准入前拒绝、人工桌面上的输入、模型内部推理均不作为已执行动作。前台及交还冻结期间不接管、不写入。原生档全量保留增加磁盘需求，完整包仍受大小与文件数限制。

## 资料与交接

`server_info` 列出当前工具及游戏协议版本。攻略、法则和开局预设分别通过 `list_guides`、`list_rules`、`list_presets` 列出，用 `read_guide`、`read_rule`、`read_preset` 传 name 读取 text。将预设 JSON 解析为 spec。start_game 可同时传 guide、rule 和 request。

`get_context` 传 id 获取已记录的回合、身份、目标、开局参数、攻略、法则、策略、笔记。另读 state 核实实时画面。`write_notes` 和 `write_strategy` 传 id、instance_id、lease、request_id 和 text，全文替换当前活动局文件，正文不超过 500 KB。用户法则由人编辑，Agent 读取并记录核对结果。

`list_saves` 传 id 列出原生存档。用 `import_save` 传 lease、request_id、新 id 和 base64 的 data 导入，原始上限 16 MiB。首次 resume_game 时读取身份，已有游戏现场时拒绝接入无身份的存档。pack_game 默认导出完整包，review=true 仅分享回合与快照。下载路径使用同一令牌。上传包不能覆盖任何现有目录，saves 下只允许 SAV。只从可信来源导入。

`python cli/civ2library.py 操作` 从标准输入读取一个 UTF-8 JSON 对象，输出一行 JSON。观察页 POST /library 将操作名放在 op 字段，支持下表前两行。

| 操作 | 字段 |
|---|---|
| list、read、put、history | kind 为 guides、rules 或 presets。除 list 外传 name。read 可选 version。put 传 text，更新需另带上次读取的 previous。 |
| saves、import_save、export_save | id，导入另传 data，导出另传 name，文件数据采用 base64。 |
| get_context、write_notes、write_strategy | id，写操作另传 text。仅供本机独占时直接使用。 |
| migrate | 无需输入，只复制旧版数据，要求先关闭现场。 |

数据根目录默认 ~/.civ2agent，支持 CIV2AGENT_HOME。library 存放可复用资料，games 保存独立对局。主机 CLI 负责数据规则，网关负责来源隔离和租约。直接在主机上运行命令有本机文件权限，不属于远程认证边界。

## 调试

`--record 文件` 把每一对请求和响应追加成 jsonl。`replay 文件` 按顺序重发并逐行输出结果。应答必须携带窗口编号，缺失或过期时拒绝。写入失败即停止，避免把后续步骤发给错误窗口。两者只用于排错，不在 `tools` 里。

## CLI 与 MCP 的动作回执补充

城市和单位的 `id` 是当前现场的实体标识，用于关联同一现场的事件。它不保证在游戏重启或读档后保持不变。命令使用当前 state 返回的 `index`，槽位可被复用。跨进程或读档后必须重新读取局面并核实身份。对局目录 id、实体 id 和对话框选项 id 各有不同作用。对比读档结果时，先校验实体记录的完整性和同类标识唯一性，再分开报告原始字段差异与局面变化。

`civ2ctl` 的常规命令与 `call` 为 `end-turn`、`move`、`goto`、`found-city`、`close-city`、`respond`、`activate`、`order`、`produce`、`rates`、`revolt` 生成下列业务回执。直接管道调用和调试重放没有完整的 CLI 保护。

| 字段 | 语义 |
|---|---|
| `effect` | `blocked` 表示目标操作受阻，`unchanged` 表示确认未改变，`partial` 表示部分完成，`applied` 表示已生效，`unknown` 表示证据不足。 |
| `dispatched` | 目标操作是否已发出。游戏拒绝执行、仅补确认时为 false，失联且无法判断时为 null。 |
| `raw_ok`、`raw_error` | 底层响应或派发前拒绝的返回值。动作已生效后出现弹窗时，保留 `raw_error=modal_open`，对调用方返回 `ok=true`。底层响应成功但效果无法核实时返回 `ok=false`、`error=unconfirmed`。 |
| `turn_before`、`turn_after`、`turn_advanced` | 操作前后的现场回合及是否推进。后读不可用时可使用底层响应的 `turn`，缺少依据为 null。 |
| `acknowledgement` | 只确认先前结束回合的进度时为 true，本次没有再结束下一回合。 |
| `action_applied` | 生效或部分生效为 true，拒绝或确认无变化为 false，未知为 null。 |
| `requires_response` | 当前仍有待处理的对话框、强制城市窗口或税率窗口时为 true。后读失败且没有窗口依据时为 null。 |
| `pending_action` | 待处理窗口出现且原操作的效果未知时记录该命令名。不要据此重发。 |

移动按同一个单位在整次调用前后的状态判断。仅切换当前单位不算移动。`goto` 即使最后一步受阻，之前已经移动仍会报告 `effect=partial`、`changed=true`、`arrived=false`，`raw_changed` 保留 DLL 的末步判断。建城以原格新增城市为准，命名弹窗本身无法证明建城。关城以原窗口消失为准。改产核对同一城市的生产项，税率核对实际比例，革命核对政体。税率超过上限或滑块锁定时，DLL 可返回关窗后的实际比例。若已证明比例没变，回执为 `unchanged`。原有强制窗口已确认关闭时，可在 `rates` 或 `close-city` 回执中看到 `window_resolved=true`。

额外取样使用不含地图的 `snapshot` 或 `menu`。取样和动作并非原子操作。超时、断线或字段缺失时，优先按操作编号核对现场。只有针对当前窗口的必要应答可继续处理，勿将 null 当作未执行。

### 客户端归档

`pack_game` 的 `sha256` 是所选模式下 ZIP 原始字节的 SHA-256 小写十六进制值。
`GET /pack/<id>` 返回相同格式的强 ETag（带双引号）。可将该 ETag 作为
`If-Match` 发送，版本变化时返回 HTTP 412。它不保留旧版下载。打包前后两次读取的文件名和字节必须一致，ZIP 时间固定为 1980-01-01。并发变化可能导致导出失败，请在存盘点完成后重试。此检查不提供跨多次游戏操作的事务隔离。

Mac 或 Linux 客户端只需 Python 3.9+ 标准库和支持符号链接的本地文件系统。将
`GATEWAY` 设为可信网关基础 URL（不带 /mcp），`TOKEN_FILE` 指向本机令牌文件。
使用受保护的网络连接。无需启动游戏或领取操作权。

```sh
python3 cli/civ2archive.py sync "$ID" --root "$HOME/civ2-archive" --url "$GATEWAY" --token-file "$TOKEN_FILE"
python3 cli/civ2archive.py verify "$ID" --root "$HOME/civ2-archive"
python3 cli/civ2archive.py replay "$ID" --root "$HOME/civ2-archive"
python3 cli/civ2archive.py replay "$ID" --root "$HOME/civ2-archive" --turn 3
```

- sync 只读下载完整包。可用 `--sha256` 指定 pack_game 版本。默认按 URL 区分来源，确认多个地址属于同一台设备时可统一指定 `--host-id`。
- verify 与 replay 仅读本地文件。前者输出逐文件大小、SHA-256 和来源，后者默认输出配置、回合、策略路径、决策记录数和命令计数。指定 `--turn 3` 才会输出该回合的完整玩家视角 `snapshot` 和私人决策流水 `decisions`。若新回合已有应答记录且仍在等待首次安全存盘，该回合的 `snapshot`、`save` 均为空。
- 三个命令的顶层 `decisions` 给出记录格式 `format`、已核验的全局序号 `seq`、末条摘要 `hash` 和未见对应结果的意图数 `pending`。已有结果但效果未知时查看原始 `effect` 与后续核查记录。旧局显示 `format=legacy`，不会从策略或命令日志推测决策。
- 首次存盘后，在决策更新、后续存盘、交接和退出时同步。允许合并下载并按序号核对进度。记录按局形成 SHA-256 链，逐回合文件只能追加。序号缺失、重排或历史冲突时保留上次有效版本。
- 要求从首条回合记录到最新回合连续，逐回合有原生存档和快照。已归档的历史文件可补足旧局的远端裁剪。缺失且未归档的历史、仅供分享的 review 包均不能作为完整归档。
- 当前版本为 `<root>/games/<id>`，校验后原子切换。保留 `games/.versions` 下的独立版本，备份整个 games 目录，注意磁盘用量。失败不会重放游戏操作。归档含私人文件，请勿提交到 Git。
