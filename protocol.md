# civ2agent 命令行接口

2026-12-30 更新。管道协议 6，玩家视角版本 `player_view=1`。字段名见 [protocol/schema.json](protocol/schema.json)。

Windows 主机上的 `cli/civ2ctl.py` 经命名管道 `\\.\pipe\civ2agent-v6-player1-reports2` 调用注入游戏的 `civ2agent.dll`，命令在游戏的界面线程执行。本机 CLI 和管道供可信主机使用。外部玩家程序通过[玩家 MCP](#玩家与管理员)执行游戏动作，不要授予管理凭据、命令行或游戏目录访问权。下文 CLI 字段描述主机接口，玩家 MCP 会进一步限制工具、字段和操作引用。

## 三条规则

每个命令都按这三条实现：

1. 操作：只做玩家在游戏界面里能做的事。走游戏处理这次输入的路径（菜单命令、按键、对话框和窗口自己的处理函数），能不能做、结果是什么都由游戏决定，不改内存里的游戏数据。
2. 只返回本方玩家在当前条件下能看到或通过正常免费菜单查到的信息。信息不全时允许少报。不要通过自动调查、付费操作、外方实体表或原生存档补齐。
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
- `tools` 输出本机命令的 JSON Schema（`name`、`kind`、`description`、`input_schema`）。受限 MCP 客户端使用当前会话的工具列表。
- `--timeout 秒`：等多久连上游戏，默认 10 秒，`status` 为 2 秒。连上以后等多久由命令自己决定。
- 先运行 `wait-ready`，用 `status` 核实 `protocol=6`、`player_view=1`、`background=true` 和 `desktop_paused=false`。不要回退到旧版管道。
- 旧的命令名（`hello`、`snapshot`、`menu`、`act ...`）返回 `usage`，并说明新名字。

### 操作前核对现场

从当前会话读取局号和 `instance_id`，从 `state` 读取回合，向动作命令传入 `--expected-id`、`--expected-instance` 和 `--expected-turn`。网关调用 CLI 时分别使用 `CIV2_EXPECTED_ID`、`CIV2_EXPECTED_INSTANCE`、`CIV2_EXPECTED_TURN`。同时提供旗标和环境变量时，值必须相同。日志只记录格式有效的 `CIV2_REQUEST_ID` 作为关联编号，记录局号、运行实例和动作回执。

CLI 先核对活动锁、会话记录和游戏进程，向 DLL 的 `act`、`end_turn` 传入 `expected_pid` 和适用的 `expected_turn`。DLL 在派发前核对 PID，进入游戏线程时再核对回合和指定的窗口。窗口已经变化会拒绝执行。恢复核查用 `state` 和 `dialog`，不要调用会清空队列的 `events`。

本机旧脚本仍可省略这些旗标。省略时无法保证读到的是原局、原实例或原回合。受保护请求缺少必要证据时会拒绝。协议 6 不回退到旧管道。升级前先存盘关闭旧游戏，同步重建启动器、DLL、命令行和观察页并重启网关。

## 人工切换游戏桌面

协议 6 的 `status` 和局面快照报告 `background`、`desktop_paused`。正常自动操作要求 `background=true` 且 `desktop_paused=false`。网关另外检查持久暂停记录、活动局和操作权。下列进入、返回和复核操作由管理员和 Windows 本机用户完成。玩家端暂停时的 `read_game` 仅提供暂停及阶段信息，不再提供局面和旧回执。玩家停止自动操作，仍可交回租约。只有进入 `recheck` 且获准接续后才能重新领取并核对原实例。

- 默认关闭。只在已登录的 Windows 会话设置 `CIV2AGENT_DESKTOP=1` 并重启网关。观察页的 `POST /play` 只接受 `op=request_desktop`、`id`、`instance_id`、`revision` 四个参数。成功仅表示已受理本机请求。请求绑定对局、游戏进程及创建时间、登录会话和当前操作权。弹窗在 Windows 本机有效 30 秒，过期、并发、操作权变化、已有写入或未决结果时不会切换。`takeover` 仅转交操作权。MCP 和 CLI 没有切换或批准接口。
- 网关在确认后撤销旧租约，写入 `games/.desktop.json`。CLI 在可能改变对局的整个命令期间持有 `.desktop.writers` 共享句柄。本机助手排除在途写入，核实返回按钮、`Ctrl+Alt+F11` 和独立看护已经就绪。DLL 暂停后只允许核查。可在游戏桌面手动查看或操作，用按钮或热键返回。锁屏、会话断开或输入桌面不明时不切换，保留返回句柄等待核验。
- 看护必须能独立于宿主终端的 Windows 作业对象运行。宿主限制创建独立进程、无法确认看护身份或心跳丢失时，助手拒绝进入或请求安全返回。不要修改宿主作业策略来强行切换。
- `read_game.desktop.phase` 的正常顺序为 `background → requested → freezing → foreground → checking → review → recheck → background`。只有本机事先勾选、正常返回且可见局面未变时可以跳过 `review`。变化提示按回合、文明、城市、单位、地图与外交、弹窗和其他状态分组。手动打开文件窗口、存读档、换局或无法读取完整局面时不自动接续。
- 本机助手确认输入桌面后，`read_game.desktop.visit` 提供最近一次的 `id`、`instance_id`、`game_pid` 和 `enter_ms`。按钮或热键返回后增加 `via=button|hotkey` 和 `return_ms`。两次计时分别从本机确认和返回操作开始，到本机核实输入桌面为止。异常返回标为 `via=forced`，不提供人工返回耗时。记录只保存在网关内存，下一次请求可能覆盖它。无记录表示缺少证据，不能按零耗时计。
- `freezing` 起，动作、`events`、存档、会话命令均被拒绝。`desktop_paused` 和 `dispatched=false` 表示未派发。`blocked` 时只能在原 Windows 会话重新请求本机复核。重启、确认超时、异常返回或丢失响应都不能代替交还确认。保留暂停文件和 `.active`，切勿手工删锁。
- `recheck` 时只允许重新 `claim` 后核对现场。用当前 `id`、`instance_id`、新 `lease` 调用 `recover_game`，已确认回合时可传 `turn`。检查 `ok`、`active`、`running`、`in_game`、`recovery_required` 及实际局面，重新决定下一步。若本机已明确确认进程退出，则不传 `turn`，待核实 `active=true` 且 `running=false` 后另行调用 `recover_exited` 恢复备份并解锁。切换本身不会重放任何旧计划。

`desktop` 是本机网关与 DLL 之间的内部管道操作。`inspect` 只读核对，`freeze` 使旧租约失效，`resume` 必须匹配同一暂停编号和新租约。它不调用桌面切换 API。启动器、DLL、网关和 CLI 应成套升级。本机管道没有身份验证，仅适用于受信任的 Windows 主机。不要把它转发到网络。

## action_paths

协议仍为 6。DLL `hello` 与网关 `server_info` 都要求 `action_paths=1`。新客户端在预检时核对能力，游戏加载后再核对实际 DLL。原存档、历史执行记录和验收工具按各自版本保留，不为历史操作补造凭据。管理端、模型和看板不传 HWND、内存地址、游戏函数名或鼠标坐标来选择执行方式。

每次写请求由管道调用编号关联，DLL 只在对应执行入口写出 `action_path`。CLI 拒绝编号或入口不符、重复字段和读请求携带的写入凭据。前置拒绝或通信中断可能没有入口。调用编号只用于本次通信，执行流水另用请求编号、局、进程、回合和顺序校验。`action_path` 表示走了哪条路径，`dispatched` 表示派发情况，`effect` 表示对照实况可确认的效果。`requires_response` 和新的窗口编号决定下一次可答的内容。当前置条件、目标或结果不明，停止进一步输入，禁止切换路径重试。

| 玩家操作 | action_path | 游戏内执行依据 |
| --- | --- | --- |
| 选中单位 | `game_select` | 当前单位和游戏的选中流程。同格有多支部队时，以弹出的选单为准 |
| 单步移动、走向目标 | `game_move` | 游戏移动函数。每一步单独核对本方单位、位置、余量、回合和窗口 |
| 单位命令、建城、革命 | `unit_menu`、`kingdom_menu` | 当前唯一且启用的游戏菜单命令 |
| 生产、调工、关城 | `game_production`、`game_resources`、`game_city_exit` | 本次打开的目标城和对应的游戏回调。仅接受可见、合法的选择 |
| 税率 | `tax_controls` | 税率窗口自己的控件和回调，验证最终比例 |
| 结束回合 | `turn_controls` | 已启用的菜单，或游戏在等待时向对应地图控件投递 Enter。原菜单送达后才可按同回合的新等待状态确认一次 |
| 应答 | `game_dialog`、`game_page`、`game_film`、`game_council` | 分别使用当前弹窗、页面、影片或皇宫、议会的处理入口。输入框和列表归属于当前弹窗。影片的局部窗口消息只发给游戏确认的当前视图 |
| 存取、退出、文件框和开场 | `game_menu`、`windows_dialog`、`game_intro` | 仅生命周期流程使用。文件选择限本实例和受控路径 |

游戏函数可以在返回前打开另一窗口。原调用只能结束一次，后续选择按新的窗口编号独立处理。示例中，科研列表先高亮一项，读回已选行后才可用新编号确认。说明页由当前图形窗口识别，已关闭页面的浏览记录不构成弹窗。操作过程中不抢占桌面焦点、不移动系统鼠标、不向不相关窗口广播，也不直接改写游戏经济、单位位置和存档。

## 命令

查看，不改变游戏：

- `status` 报告 `protocol`、`player_view`、`background`、`desktop_paused`、`game_pid`、`exe_hash`、`uia_loaded`、`in_game`、`limits_ok`、`multi_type`、`dialog_open`、`city_window`、`tax_window` 和 `lease`。本机的 `lease` 为 `null` 或持有人与空闲秒数。
- `state` 返回[局面](#局面)。`--only civ,cities,units` 等按逗号选取分组，另有 `turn_controls`、`reports`、`foreign_units`、`foreign_cities`、`tiles`、`diplomacy`、`city_window`、`tax_window`、`notice` 和 `dialog`。CLI 在验证完整响应后裁剪，保留 `player_view`、`game_pid`、`dialog_id`、`human_turn`、`turn`、`year` 等上下文。未请求的分组与空列表含义不同。主机 CLI 可用 `--out 文件` 另存。观察页直连管道时可在 `snapshot` 上带 `"tiles": false` 跳过地图，此时 `tiles=[]` 不能用来推断尚未探索世界。
- `dialog` 返回 `game_pid`、`dialog_id`、`in_game`、`city_window`、`tax_window` 和当前对话框 `dialog`，在对局内还返回 `turn`。主菜单和开局设置也是对话框。Windows 文件框阻塞游戏线程时无法读取回合。
- `events`：取走并清空上次以来的事件，见「事件」。

操作，每个对应玩家的一次操作：

- `respond --option N` 或 `respond --text 文字`，可加 `--edit 文字`：回答当前对话框，相当于玩家点选一项。`--edit` 先在输入框里填字（城市名、领袖名），再选这一项；有几个输入框就按顺序给几次（自定地图尺寸的横、纵）。输入框有长度上限（城市名 15 字节、领袖名 23 字节，一个汉字算 2 字节），任何一个超长或含输入框不收的字符时返回 `illegal`，哪个框都不填。
- `respond --file 路径`：回答 Windows 的文件对话框（`kind` 为 `file`），先在文件名框里填路径；只给 `--file` 时按保存或打开。见「Windows 对话框」。
- `activate --unit N` 选中一个己方单位。睡眠或设防的单位会被叫醒，地图移到这一格。若弹出「选择现役部队」，己方行显示兵种和行序号，`id` 可用于核对对应单位。用当前 `dialog_id` 和行的 `index` 调用 `respond --option N`。不要把行号当成单位编号。同名或身份不明时先核对，不能区分就暂停或取消。没有移动力的单位返回 `illegal`。
- `move`、`goto` 会先点选这个单位。同格有多个单位时须先显式 `activate`。`order` 和 `found-city` 只对已选中的单位生效，见[单位命令](#turn_controls)。
- `move --unit N --x X --y Y`：通过游戏的移动处理函数朝相邻一格走一步。可能引发战斗或对话框。
  相邻格有可见的外军或外城时也用这一操作。先核实单位、目标和游戏当前允许的输入。单位在城内设防时可先用 `activate`，按新观察确认当前现役单位，再提交移动。
  `move` 和 `goto` 可同时返回 `ok=true`、`effect=partial`、`arrived=false` 和 `lost=true`，表示这次操作已经发生且己方失去该单位。不要重发。若单位仍在，核对实际的 `x`、`y`、`moves_left` 和 `arrived`，余量为零也要保留。仅有 `partial` 或名册变化不能证明伤亡。窗口中的“伤亡统计时间轴”选项只证明可选择，答复后须另查实际可见的内容，不能把选项回显当作战报。
- `goto --unit N --x X --y Y`：这一回合朝目标逐步移动，每步都经过游戏的移动处理函数。单位失去行动能力、出现窗口或目标已改变时停止。
- `order --unit N --order O`：单位菜单里的命令，`O` 为 `fortify`、`sleep`、`wait`、`skip`、`irrigate`、`road`、`mine`、`clean`。菜单里没有或是灰的就返回 `illegal`。
- `found-city --unit N`：用拓荒者或工程师建城，相当于点「建立新城市」。随后弹出的命名框用 `respond --text 确定`（可加 `--edit 城市名`）回答。
- `produce --city N`，可加 `--item 名字` 或 `--item-id ID`：改城市的生产，步骤和玩家一样：打开城市窗口，按「更改」，从游戏给的列表里选，再关上窗口（窗口本来就开着时不关）。
  - 不给 `--item` 和 `--item-id` 时只看列表：按取消，不改生产，返回 `options`。每项有 `id`、`building`（与城市的 `building` 同一编号）、`name`、`text`（列表里显示的整行，含造价和回合数）。`--item 说明` 点列表上的「说明」，打开高亮项的百科，返回 `modal_open`。
  - 成功时核对 `building`、`building_name` 和 `changed`。未改变时可返回 `options`。回执中的 `shields` 为空或省略，不能据此推断建造进度。
  - 列表里没有这一项时按取消，返回 `illegal` 和 `options`。
  - 能不能造、换生产要不要扣盾，都由游戏决定。在单位、建筑、奇迹之间换类别且已有盾时，游戏弹出「文明规则: 改变生产品」（损失 50% 的盾），这时返回 `modal_open` 和 `dialog`，城市窗口留着不关。对话框里有两行可选：「不改变……的制造」和「损失50％的原料来生产……」，用 `respond --text` 选一行（只按「确定」等于选高亮的那行），然后 `close-city`。
- `close-city`：关上城市窗口，相当于按窗口里的「退出」。
- `rates --tax T --science S`：设税收和科学比例，各 0 到 10（即 0% 到 100%），奢侈是剩下的部分。和玩家一样从「王国」菜单打开税率窗口，把三个滑块拖到位，按确定。
  - 成功时返回 `tax_rate`、`science_rate`、`lux_rate`、`max_rate`、`changed`。
  - 任一项超过政体允许的上限（`max_rate`：无政府和专制 6，君主 7，共产、原教旨和共和 8，民主 10）时直接按确定，返回 `illegal` 和 `max_rate`，比例不变。
  - 锁定的滑块可能让某组比例设不出来，这时拖回原来的比例再确定，返回 `illegal`。
  - 窗口没有取消：确定、回车和 Esc 都保留窗口里的比例。游戏开局的前几个回合，确定会写一次 CIV2.DAT。
  - 游戏自己打开税率窗口时（换政体后比例超限），`tax_window` 不为 null，其他操作返回 `modal_open`；用 `rates` 设好并确定，游戏接着往下走。
- `labor` 用 `city,x,y,assignment` 在本方城市的资源图调整一人。只在独立桌面、已核验的城市页和无弹窗时可用。`entertain` 将指定的非中心工作格改为一名娱乐人员，`work` 把娱乐人员调到可见、无轮廓的未工作格。其他专家混在其中时不代选。仅在同城同回合工作格集合与人数精确匹配时确认生效。
  - 进入调工流程后，`labor_attempt.v=2` 绑定进程、回合、城市、目标格与方向。入口依据为城市对象自身的资源区、游戏缩放参数和工作分配。直接调用游戏的资源图处理函数，不搜索同尺寸子窗口，不发送按下、抬起消息。
  - `input=none` 表示没有进入目标处理函数。`entered` 表示已调用但返回未证实。`returned` 表示已获得函数返回。只有 `stage=done`、已返回且 `closed=true`，并独立复读，才能确认 `applied` 或 `unchanged`。显示城窗本身也可能改变分配。
  - 只有 `stage=owner|point|ready`、未调用、原城安全关闭且完整玩家视图独立复读无变化，CLI 才可返回 `labor_blocked`、`labor_verified=true`、`dispatched=false`、`effect=blocked`。保留 `raw_error=game_fault`。核对原请求的执行对后重新决策，不能补发。
  - 已进入但缺失返回、窗口被换、分配意外改变、凭据或复读不完整时保留不确定性。不得按未调用放行。
- `order` 还支持用 `home` 在另一座己方城市设定归属，以及 `disband` 请求解散。须先选中单位，核对真实命令菜单。解散确认框须另答，单凭打开确认框不能报告单位已解散。
- `revolt`：发动革命，点「王国」菜单的「革命」。菜单是灰的（无政府，或现在不能革命）返回 `illegal`。确认框不代答，返回 `modal_open`，用 `respond` 选。之后的无政府和「选择政府型态」仍是对话框。
- `end-turn` 可加 `--timeout-ms MS`（默认 120000）。每个玩家回合只派发一次。中途弹窗时，`turn_ended` 只描述当时看到的进度。重新观察后按当前权限操作。窗口消失、菜单暂时空白和超时都不能证明已到下一回合，也不能触发再次派发。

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

科技发现页、生产列表打开的百科和外交部情报页均可表现为 `via=game` 的 `dialog`。前两者可带游戏说明。外交部仅返回「外交部·情报报告」、空正文和关闭选项，不按使馆状态补写外方政体、国库、军力、城市数或科研。用最新窗口编号和 `respond --option 0` 关闭。若 `modal_open` 且没有可识别窗口，停止写入，核查现场。

## 局面

`status` 和 `state` 成功时应有 `player_view=1`。标记表示使用这套字段约定，具体字段是否可用仍以本次读数为准。在主菜单或开局设置中，`state` 可返回 `in_game=false` 和 `dialog`。局内字段如下。

- `turn`、`year` 为回合和年份，公元前为负数。`human` 是玩家的文明编号，`human_turn` 指示本方行动阶段。`difficulty` 从 0（酋长）至 5（神）。`active_unit` 为可确认的当前己方单位引用，无法确认时为 -1。
- `civ` 给出本国 `name`、`leader`、`title`、`gold`、`tax_rate`、`science_rate`、`lux_rate`（各 0 到 10）和 `government`（0 无政府、1 专制、2 君主、3 共产、4 原教旨、5 共和、6 民主）。`research`、`research_name` 是当前研究，-1 表示没有研究。`future_techs` 和 `techs` 记录未来科技数和已掌握的科技编号。科技名称和进度见下表。
- `units` 只列己方单位，给出 `index`、`id`、`x`、`y`、`type`、`name`、`moves_left`、`orders`、`veteran`、`att`、`def` 和 `home`。仅在所属己城可确认时提供 `home`，否则为 `null`。`role`、`hp_lost` 固定为 `null`。移动力按非负的 `moves_left` 除以正的 `move_unit` 换算。`orders=-1` 表示没有显示命令，不能据此推断单位可行动。
- `cities` 只列己城，给出 `index`、`id`、`name`、`x`、`y`、`size`、`building` 和 `building_name`。`size` 是城市规模，不能当人口数。`building` 指当前生产项，非负为单位类型，负数表示对应的建筑编号。旧字段 `food`、`shields`、`improvements` 固定为 `null`，不提供库存、建造进度或设施位图。
- `city_window` 为 `null` 或含 `city`、`name`、`modal` 的对象。只确定窗口锁、还没确认己城可见时，前两项为 `null`。锁只能说明要等窗口处理。`tax_window` 为 `null` 或含 `max_rate`、`tax_rate`、`science_rate`、`lux_rate` 的窗口值。
- `notice` 为 `null` 或含 `title` 和 `text` 的提示，不需应答。`dialog` 为当前等待应答的对话框或 `null`。

### turn_controls

`revolt` 给出王国菜单的革命项是否启用。缺失或 null 表示未核明。进入无政府期后不要再发起革命。政府选择只用当前窗口列出的选项，之后如游戏要求税率，按窗口的上限单独提交。只有游戏执行了税率确认、窗口已更换，且同回合三项读数吻合时，才能把维持原税率的强制确认判为生效。

网关 `server_info.turn_controls=1` 和客户端 2.28.0 预检中的同名标记代表支持这种读数。是否有实际证据以本次完整 `state` 或 `state --only units,turn_controls` 为准。旧快照可读，字段缺失时不能推定已启用。运行中的 DLL、Windows CLI、网关及归档客户端应成套更新。

- `wait_at_turn_end` 为当前对局“提示回合结束”的布尔值。在受支持的单机局内，通过版本及内存可读检查后读取 [MGE 当前选项字的位 14](https://github.com/FoxAhead/Civ2-UI-Additions/blob/master/src/Civ2Types.pas#L935-L954)，不输出其他标志。可用同回合 [MGE 存档头偏移 0x0F 的 0x40 位](https://2005.apolytonarchive.net/forums/thread/10364/1.html) 独立比对。默认配置和旧存档不替代当前值。DLL 不改设置。未开启时拒绝单位动作和 `end-turn`，正在进行的 `goto` 不再补下一步。存盘、退出、处理已有窗口仍遵循原授权。
- `commands` 是这个 `active_unit` 当前可见的单位命令菜单。仅在己方行动、确认已经选中且地图没有待处理窗口时读取。无当前选择、桌面暂停、菜单不可核实时为 `null`。玩家分组读取若未同时选择 `units`，也返回 `commands=null`，避免把旧引用用于本次选择。读取不打开窗口、不切换单位、不调用鼠标。未被选中单位的可执行性未知。此列表不含方向移动与全局结束回合。
- 每项为 `{caption,shortcut,enabled,action}`。菜单中的助记符标记已去除。只有原生标题与快捷键都匹配时，`action` 才是 `found_city`（工具 `found-city`）或某个 `order` 参数。其余为 `null`，即使显示可用也不能代发。显示可用不担保操作最终生效。原生菜单编号不出进程。
- 只对同一帧目标核对 `enabled=true` 和匹配的 `action`。为另一目标下令要先显式 `activate` 并重读，激活可能叫醒守军或打断工作。不得为了列举菜单逐一唤醒。派发前游戏线程再读菜单，选择、标题、快捷键、启用状态或唯一性不符时不投递。建城和加入城市、铺路和建筑铁路、灌溉和开辟农场、采矿和改变地形、设防和建立要塞、清除污染和空降都不互相替代。
- 工具不会据此选择战略，也不替玩家程序判断是否已经审查了全体对象。暂停和重载核验保留本次证据，核验后新动作仍需读取当前状态。

### 可选报告

七组分别审核。普通构建全部关闭，字段值为 `null`。已启用时也只在稳定的单人己方回合读取。桌面暂停或不安全、动作待定、城市窗口或锁、对话框、顾问页、税率窗口、影片和议会等均可阻止本次读数。文件指纹不符或某组读数无法核实也返回 `null`。不沿用前次结果，不主动开窗或推进游戏。`0` 表示已知的零，`[]` 表示已核实的空列表。

| 清单组 | 局面字段 | 含义 |
| --- | --- | --- |
| `output` | `cities[].output` | 城市状态表本回合的 `food`、`shields`、`trade` 三列，按同一时点整组提供。不能当库存、结余或收入。 |
| `improvements` | `cities[].improvement_names` | 城市窗口已建设施的游戏名称。不把在建项目、奇观等列为设施，也不推断是否仍生效。 |
| `techs` | `civ.tech_names` | 己方已掌握的科技名称，按 `techs` 的位置逐项对应。名称缺失时不给残缺列表。 |
| `progress` | `civ.beakers`、`civ.research_cost` | F6 科技顾问能直接显示的精确分子和分母。分母来自游戏对本国的计算。无当前研究或数值不一致时两项一起为空。 |
| `score` | `reports.score` | F9 总分、人民、科技、和平、污染、蛮族。未出现的可选行保持空值。 |
| `demographics` | `reports.demographics` | F11 本方 13 项 `{value,rank}`，家庭人口按十分之一个儿童记录。 |
| `finance` | `reports.finance` | F5 本方城市、设施维护和全国合计。按城市坐标关联，暴动空列保留 `null`。 |
| `economy` | `reports.city_management.cities[].economy` | 本方城市页粮食与消耗、支援和净盾、腐败和有效贸易、分配与暴动。与 F1 和 F5 分源。 |
| `citizens` | `citizens` | 七类市民头像的互斥人数。 |
| `stocks` | `grain`、`production` | 可数图标和满框状态。 |
| `worked` | `worked_tiles`、`unworked_tiles` | 中心及已工作格的可见产出，未工作格只给坐标与画框。 |
| `wonders` | `wonders` | 本城奇观名。 |

后四行的字段与 `economy` 同级。`city_management` 为 `null` 或 `{turn,cities}`。逐城按当前己方城市顺序和 `x,y,size` 核对，不能按名称或上次载入的内部编号拼接。

完整玩家局面必须含上述四个 `reports` 键。服务端 `server_info.game_reports=2` 表明支持这个结构，具体启用情况由清单和当次局面决定。分组请求使用 `state(only="reports")`。未请求该组的部分读取可跳过报表计算，禁止拿省略组的局面代替完整归档或重载摘要。参见[报表口径与隔离核验](docs/national-reports.md)。

`recover_game` 内的 `state` 仅用于识别现场，可省略 `reports`。客户端对返回的报表一律校验。对局中的完整 `state` 及明确请求 `reports` 的局面均须包含该组。接续前仍须另查 `game_status`、`dialog` 和完整 `state`。

各列表保留同名项。只对同回合、同视角、单位和口径一致的已知值求和，部分覆盖时注明覆盖范围。首次安全存盘的 `snapshots/` 保留当时可用的报告，回合摘要不能替代完整快照。

### 生成报告证据清单

这是可信构建者的可选步骤。默认构建无需清单。先在隔离副本里独立查看中文游戏的城市状态表、城市窗口、F6、F9、F11 或 F5。在证据中记录版本、规则、显示选项、观察方、回合、页面位置、读数单位和刷新时点。逐组核对同名项、空列表、真实零值、不可用状态和弹窗前后的变化。只对实际显示的精度作出判断。仅看到进度条时不得启用精确进度。不要以 MCP、DLL、网页回显或存档内容替代原生画面。

把审核过的非空截图、抄录或证据包放到仓库外。以下 PowerShell 示例以 `%LOCALAPPDATA%\civ2agent-evidence\profile.txt` 为清单路径。先在同一目录准备 `profile.txt.techs`，并在当前 PowerShell 进程把 `CIV2AGENT_GAME` 指向被核实的安装目录。示例只启用 `techs`。每多审核一组，就准备对应的 `profile.txt.<组名>` 并在 `$groups` 追加该组。若一份原生画面分别证明两组，可以给两个文件使用相同内容。

```powershell
$ErrorActionPreference = 'Stop'
$game = (Resolve-Path -LiteralPath $env:CIV2AGENT_GAME).Path
$profile = Join-Path $env:LOCALAPPDATA 'civ2agent-evidence\profile.txt'
$groups = @('techs')
$resources = [ordered]@{
    exe = 'civ2.exe'
    rules = 'RULES.TXT'
    labels = 'LABELS.TXT'
    uia = 'Civ2UIA.dll'
}
$lines = foreach ($entry in $resources.GetEnumerator()) {
    $file = Join-Path $game $entry.Value
    $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    "$($entry.Key)=$hash"
}
foreach ($group in $groups) {
    $file = "$profile.$group"
    if ((Get-Item -LiteralPath $file).Length -eq 0) { throw "Empty evidence for $group" }
    $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    $lines += "$group=$hash"
}
Set-Content -LiteralPath $profile -Encoding Ascii -Value $lines
cmake -S . -B build -A Win32 "-DCIV2_REPORT_PROFILE:FILEPATH=$profile"
if ($LASTEXITCODE -ne 0) { throw 'Profile rejected' }
cmake --build build --config Release
```

每行一个键、等号和 64 个小写十六进制字符组成的 SHA-256 摘要，四个资源必填，并至少指定一个证据组。[构建检查](dll/report_profile.cmake)拒绝重复键、未知键、缺失或为空的证据和哈希不符。构建检查只能验证文件一致性，证据是否充分由审核者判断。DLL 运行时核对主程序、安装目录的规则与标签，以及实际加载的 Civ2UIA 模块对应文件。没有通过管道或 MCP 开启报告的开关。

先在隔离环境比对同一观察点的原生界面与读数。任何不一致都应撤掉对应组，重新构建再部署。选项或资源变化后重新核验。CMake 会缓存清单路径。用 `cmake -S . -B build -A Win32 -DCIV2_REPORT_PROFILE:FILEPATH=` 清除设置，重新编译并重启游戏进程才会恢复全关。证据、清单及私人记录留在本机。

### 地图与外方

- `tiles` 只列已探索地块，坐标满足 `x+y` 为偶数，向东一格 `x` 增加 2。当前视野按保守范围判断，只在本方行动阶段采用己城、己方单位所在格及相邻格，并另查探索标志。不试图覆盖额外视距、条约或临时揭示。未列出不代表不存在。
- `t` 为当前能确认的地形，低 4 位为类型，`0x80` 表示河流。其余位不发布。视野外或无法确定时为 `null`，不能解释成沙漠、海洋或特产。`f` 取玩家的地块改造记忆，去掉单位位。常用标记为灌溉 `0x04`、矿山 `0x08`、农田 `0x0C`、道路 `0x10`、铁路 `0x30`、要塞 `0x40`、污染 `0x80`。城市位 `0x02` 和要塞位有复用，不能从单个位或组合 `0x42` 直接推断城市、要塞或基地。灌溉、修路、开矿需等游戏结算。
- `foreign_cities` 要求已有城市记忆、已探索且有一致的城市标记。`x`、`y` 和上次所见规模 `size` 可保留。视野外的 `owner`、`name` 一起为 `null`，不能用当前游戏对象刷新旧记录。不要推测看到规模的具体回合。
- `foreign_units` 每格最多一个能确认显示的外方单位，只含 `civ`、`x`、`y`、`type` 和 `name`。城内、遮挡、无法确认的图标不提供详细数据。没有外方命令、自动标志、堆叠数量或血条信息。
- `diplomacy` 给出已接触的在场文明的 `civ`、`name`、`status`（`war`、`ceasefire`、`peace`、`alliance`、`none`）和 `embassy`。使馆存在不自动披露情报。

## 对话框

`dialog` 和 `state` 的顶层 `dialog_id` 标识当前可见窗口及其内容。城市窗口和税率窗口也有编号。没有可识别窗口时为 `null`。标题相同的连续弹窗可以有不同编号，选中行、按钮可用状态或窗口内容改变也会使旧编号失效。不要自行拼接或持久复用编号。

`respond`、`close-city`、`produce`、`rates` 可通过 `--dialog-id` 指明目标。回答对话框前先读一次 `dialog`，把本次 `dialog_id` 与选项一起传回。旧脚本不传编号时 CLI 只能绑定自己临发前看到的窗口，无法检查调用者之前看到的窗口。先选科技再确认时，需要读取最新编号。系统文件框由存读档流程处理，使用窗口编号和 PID 保护，阻塞期间不接受带回合约束的应答。

`dialog` 命令、`state` 的 `dialog`、`modal_open` 响应和 `dialog` 事件用同一种对象：

- `title`、`text`：标题和正文。
- `kind`：`list` 表示有可选的行（列表行或选项行，如主菜单、开局设置、选研究），`controls` 表示只有按钮和输入框（城市命名、提示框）。
- `default`：只有 `list` 有，打开时高亮的行。
- `via` 为 `game` 表示使用游戏线程和目标控件，`windows` 表示游戏自己的系统对话框，`unsupported` 表示无法安全识别控件。后者只允许观察。
- `options`：可选项。`index` 从 0 起，`text` 是显示的文字，列表行另有游戏内部的 `id`，灰色不可选的行带 `disabled: true`。顺序是列表行或选项行，然后是按钮。研究框（标题含「专心研究」）例外：`options` 只有科技，`buttons` 才是「说明」「目标」「确定」，`selected` 是当前选中的科技行。先 `respond` 科技名，只改 `selected`，对话框还在；再 `respond --text 确定` 才锁定这一行。没改选中就按「确定」，锁的是打开时的默认行。
- `edits` 仅在有输入框时出现，按顺序给出 `{index, text}`。应答时传有序的文本数组 `edit`，不要把对象原样传回。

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

`events` 供管理端使用，会取走并清空队列。差分只缓存己方名册。显式读档、观察到视角变化或回合回退时清空旧观察记录。当前没有精确受伤事件。

- `dialog`（带 `dialog` 对象）、`dialog_closed`：对话框出现和关闭。游戏告诉玩家的事（发现科技、外交、灾害、远方的消息）都以对话框出现。
- `notice`（带 `notice` 对象）：出现了不等回答的建议框。
- `unit_lost`：己方单位没了（战死、解散、建城或并入城市）。`index`、`id`。
- `city_acquired` 表示己方名册新增城市，带 `index`、`id`、`name`、`x` 和 `y`。可能来自建城或获得城市，不推断原所属文明。
- `city_lost` 表示城市离开己方名册，带此前的 `name`、`x` 和 `y`。不查新名称和新归属。
- `research`：当前研究项变了（研究完成后选了新的）。`tech`、`name`。

## 错误码

- `usage`：参数错误或命令名已改，看 `reason`
- `not_connected`：连不上游戏（管道在等待时限内一直不存在），或连接中断
- `timeout`：游戏线程在时限内没有完成，或管道在时限内一直被别的客户端占着
- `protocol_mismatch` 表示协议、玩家视角版本或响应结构不符合要求，检查启动器、DLL、CLI 和网关是否一起升级。
- `version_mismatch`：`civ2.exe` 哈希不在允许列表
- `unsupported_limits`：`Civ2UIALauncher.ini` 里 `bUnitsLimit` 不是 0
- `unsupported`：不是单人游戏，或这个命令在当前版本还不能用
- `not_in_game`：还在主菜单，或地图尚未建立
- `not_your_turn`：现在不是玩家行动的时候
- `illegal`：界面上不能这样做（单位、坐标、选项、比例不合法，菜单项是灰的）
- `modal_open` 表示窗口等待处理。查看 `effect`、`dialog`、`city_window` 与 `tax_window` 选择后续命令。若 `unidentified_modal=true` 且没有可识别窗口，先停止写入并核查现场。
- `stale_dialog` 表示窗口已变化。判断原动作是否派发须核对回执和执行记录，错误码本身不足以证明未派发。
- `unconfirmed` 表示已收到应答，但后置证据不足，禁止自动重发。
- `no_dialog`：没有可回答的对话框
- `desktop_paused` 表示人工接管或返回核验尚未结束，参照[人工切换游戏桌面](#人工切换游戏桌面)处理。
- `desktop_unverified` 表示无法确认游戏专用桌面与输入桌面分离，或无法安装游戏线程的最小化保护，未派发。
- `session_policy`：游戏局进行中，这件事由 `civ2session.py` 负责（读档、离开游戏、存到别处）；或这局已经开始，游戏却在主菜单或开局对话框上，`respond` 拒绝回答
- `wrong_game` 表示预期局号、运行实例、进程、回合或对局身份与现场不符，禁止继续操作。
- `game_over` 表示已看到己方的明确终局证据，停止后续操作。单独返回主菜单无法证明胜负。另查 `outcome`、执行链和恢复状态。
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

### 实例隔离

默认模式沿用上面的单局管道。实验模式由控制进程的 `CIV2AGENT_SLOT_DIR` 选择，值为本地固定磁盘上的实例根目录绝对路径，末级是 12 位小写十六进制实例号。该变量不能从 `.env` 读取。显式值无效、目录冲突或归属不符时停止。每个进程只控制一个实例。

1. 对每个实例各运行一次 `python cli\civ2slot.py --source D:\Civ2 --parent D:\Civ2Tests`。父目录须已存在，使用独立测试路径。选择短 ASCII 路径。复制时跳过存档和原有的 `CIV.INI`，在副本中绑定专用互斥名和 `home\<槽号>.ini` 绝对路径。启动器和 DLL 在校验缓冲区还原两项更改，比对完整原版摘要。清单不能授权新版本。保留 `slot.json`、`game\` 和 `home\games\` 的相对位置，不要复制已生成的实例号。
2. 在各自的控制进程里设置变量，独立调用 `civ2session.py new` 或 `resume`。开局时短暂串行启动 Civ2UIA，运行阶段使用不同后台桌面。每个实例有自己的活动锁、操作权、备份和存档。操作或关闭时建议同时指定预期的局号、运行实例号和回合。切换局时先核对 `config` 和 `status`。
3. 管道名在默认名称后加 `-<slot_id>`。实例管道的请求和响应均带 `slot_id`，包括观察和操作权请求。默认管道省略此字段。控制端在写入前核对管道服务端进程、可执行文件路径及活动局的进程创建时间。传输层核对并移除实例号，`hello` 和 `config` 保留它供主机确认。实例号与每次重载重新生成的 `instance_id` 含义不同。
4. 使用观察页时各启一个网关，分别显式设置独立的 `DASHBOARD_PORT` 和 `DASHBOARD_TOKEN`，保留 4732。优先使用本机回环地址。网关通过 `dashboard/src/slot_pipe.py` 复用进程核验，登录和操作权 Cookie 按实例分开。实例模式关闭人工切桌面、调试录制和回放。

本机管道只供可信控制端使用。实例号用于防止误发，不能替代访问控制。`config` 的 `civ_ini` 给出本槽配置位置。`tools` 和 `config` 都须核实 `profile=slot-ini-v1`。具体限制见[独立配置](docs/instance-pool.md#每个槽位的-civini)。验收脚本 `tests/dual_slot_check.py` 只接受两个未使用的副本，遇到不确定结果即停止并保留现场，核对活动锁和进程后再按对应实例收尾。

### 受管多局

[P3 实例池](docs/instance-pool.md)由 `cli/civ2pool.py` 单独启动。池网关只接受受管玩家开局或重载，保留原有的生命周期和动作回执核验。每个网关只负责一个固定实例，不接受调用方传入的实例路由。默认局号加入槽号和随机后缀。受管原件导出保留 PID 供历史核验，导入清除进程绑定。

`GET /pool/status` 需要对应的管理 Bearer，返回 `ok`、`poolId`、`slotId`、`available`，不可用时还返回 `reason`。只有池号和槽号均相符、`profile=slot-ini-v1` 且 `available=true` 才能尝试授权。这个读操作不保留槽位。配置异常只影响对应槽位，返回 `profile_unavailable`。资源压力、监管失联或收尾期间会拒绝新开局，已有局仍可存退和撤权。实例网关的事件流首帧含 `slot_id`，只读历史接口 `/games` 和 `/record` 以 `X-Civ2-Slot` 标识来源。

## 游戏局

`cli/civ2session.py` 管理 agent 自己玩的游戏：按用户的要求开一局，每局一个目录 `~/.civ2agent/games/<id>/`（不进 git），以后可以从这个目录接着玩。输出和退出码与 `civ2ctl.py` 相同。游戏里的每一步都通过 `civ2ctl.py` 的玩家操作完成：开局设置在游戏的开局对话框里选，存档走游戏菜单，所以画面上都看得到。

```text
python civ2agent\cli\civ2session.py new --record-mode generic --spec spec.json [--title 名字]
python civ2agent\cli\civ2session.py setup 目录
python civ2agent\cli\civ2session.py checkpoint                    # 核实当前回合存档
python civ2agent\cli\civ2session.py resume 目录
python civ2agent\cli\civ2session.py close [--expected-dir DIR] [--status paused|ended] [--keep-running]
python civ2agent\cli\civ2session.py status [目录]
python civ2agent\cli\civ2session.py list
```

- `new --spec`：建目录，备份用户的文件，启动游戏，按 spec 回答开局对话框，进入第一回合。游戏开局时的消息（「在一开始」、初学者指导）按确定，内容记进 `session.json` 的 `setup`；第一个要做选择的对话框（如研究项）留给 agent，返回 `dialog`。spec 没写到、又要做选择的开局对话框返回 `modal_open`：用 `civ2ctl.py respond` 回答，再运行 `setup 目录` 接着开局。
- `checkpoint`：回合开始、没有对话框也没有城市窗口时运行。经游戏菜单存成 `saves/T0042.SAV`（同回合的存盘点保留首份），在 `turns.jsonl` 记一行，每回合将同一份玩家可见局面去掉 `lease` 后存到 `snapshots/`。首回合和整十回合沿用 `T####.json`，其余回合为 `T####.json.gz`。已有快照不覆盖。两种模式保留全部回合档。存盘前核对游戏里的就是这一局：文明、领袖、玩家编号、难度（这局记下的才比，`title` 随政体变，不比），且回合不早于这局记下的回合；对不上返回 `wrong_game`，什么也不写。
- 只有核准进程与玩家可见的明确胜负弹窗相符时，才自动标记 `ended` 并记录 `end` 和 `outcome`（`victory` 或 `defeat`）。不根据人口、地图或其他文明的消息推断。已开始的同进程对局只回到主菜单时，`checkpoint` 和 `context` 标记 `interrupted`、`interruption="menu"` 和 `progress_gap=true`。进程身份不明时保留现场待核对。`ended` 和 `interrupted` 均拒绝自动续玩。
- `respond`：这局已经开始（有身份、状态不是 `setup`、`starting`、`failed`），而游戏不在对局里时返回 `session_policy`，不回答主菜单和开局对话框，避免在别的局上点下去。开局阶段的 `respond` 照常。
- `resume 目录` 对已核实的同一现场保留原 `instance_id`。从暂停档读回则先核验 `latest_save` 的长度、SHA-256、回合及对应的暂停证据，再启用新 `instance_id`。重载期间为 `resuming`，核对文明、领袖和玩家局面后才转 `active`。缺档、损坏、进度缺口或读回不符时停写，禁止改读早期存档。
- 新局须显式选择 `--record-mode generic` 或 `--record-mode managed`。自动玩家通过分段授权创建对应模式。接续使用原模式。
- `close` 默认暂停，保存进度、退出游戏、恢复用户文件并解锁。管理端显式指定 `--status ended` 可终止对局，该选项本身不提供胜负证据。调用方可使用 `--expected-dir DIR` 核对当前锁的目录。目录不符、收尾时锁已更换或无法核实运行中的游戏时，拒绝继续收尾。存盘或校验失败时保留现场和锁。
- 暂停保留本回合首份 `T####.SAV` 和快照。可见进度有变化，或上次实际存盘后同回合仍有 `dispatched=true` 记录时，另存 `P####.SAV`，已有同名文件时用 `P####-xxxxxxxx.SAV`（8 位小写十六进制）。即使两次可见摘要相同，也要保留可能生效的操作。已读回的 MGE 开局档提供本局地图及基础长度参考，扣除城市和单位表后发现短写即停。
- `checkpoint` 和 `close` 支持 `--expected-id`、`--expected-instance`、`--expected-turn`。网关调用时三项必填。直接运行旧版本地命令时可以省略预期上下文，无法获得同等的迟到请求保护。检查 `saved`、`exited`、`restored`、`unlocked` 和 `files.verified`。保留进程的 `--keep-running` 只存盘，保留活动锁和当前备份。
- `recover-exited --expected-id ID --expected-instance INSTANCE` 仅用于已授权的本局。确认游戏及启动器已退出、管道断开、锁与实例匹配、备份清单及源文件通过校验后才恢复。写回再核对，全部完成后解锁。重复恢复已解锁的同一实例返回 `already_recovered`。若进程在 `closing` 期间消失，须重新核验该实例的暂停证据。意外退出后即使 `restored=true` 且 `unlocked=true`，也要单独检查 `progress_gap`。无法证明进度时保留 `interrupted`，最新档损坏时恢复结果可为 `latest_save=null`。
- `status`、`list`：一局的 `session.json`、最近几回合和游戏状态；所有局的概要。

目录里：

- `session.json`：状态（`setup`、`starting`、`active`、`closing`、`paused`、`resuming`、`interrupted`、`ended`、`failed`）、spec、开局时每个对话框选了什么、文明和领袖、现在的回合、存档列表、执行记录版本及模式。
- `spec.json` 为本局的开局参数。
- `executions/` 保存逐回合执行记录和链头。玩家使用的知识和决定留在玩家设备上。
- `log.jsonl`：这局里每次 `civ2ctl.py`、`civ2session.py` 调用的请求和响应（`state` 只记概要）。`turns.jsonl`：每回合一行。
- `pauses/<uuid>.json.gz` 保存每次受管暂停时去掉租约的玩家局面。`session.json` 的 `pause` 记录 `save`、`turn`、`instance_id`、`snapshot`、压缩文件 `sha256` 及当时执行链的 `seq` 和 `hash`。`saved_seq` 和 `saved_hash` 指向最新原生档实际写入时的决策位置。单独存在 `pause` 无法证明本局已退出，续玩时可以保留上一次的暂停证据。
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
- 游戏决策只依赖玩家接口。原生存档交给可信的保存、恢复和完整性校验流程，不能解析其中的隐藏局势。

## 局域网网关

游戏主机上的 `dashboard` 提供两个入口。MCP 客户端通过 `/mcp`（Streamable HTTP）发起自动对局、读取局面并决定下一步，网关把游戏操作交给 `civ2session.py` 和 `civ2ctl.py` 执行。浏览器用于观战、复盘和手动干预。网关不启动 Runner，也不控制 MCP 客户端进程。

```text
cd civ2agent\dashboard
npm start
```

地址是 `http://<这台机器的局域网地址>:4732/mcp`，端口用 `DASHBOARD_PORT`（默认 4732）。请求带 `Authorization: Bearer 令牌`。默认只听 `127.0.0.1`。要对局域网开放，把 `DASHBOARD_HOST` 设为 `0.0.0.0`，同时设置 `DASHBOARD_TOKEN`；没有令牌时进程不启动。只听本机且没有令牌时，本机客户端免令牌。监听通配地址时，启动日志列出本机回环和每个局域网 IPv4，页面和 MCP 各一行，不写令牌。防火墙要由这台机器自己放行该端口，程序不添加规则。

### 玩家与管理员

外部玩家程序的执行器仅使用玩家凭据，须使用[分段授权](#跨会话管理同一局)。在启动模型前，由可信客户端携带候选玩家令牌发送 `HEAD /mcp`，不带 `Mcp-Session-Id`。网关鉴权成功返回 HTTP 204，响应头 `X-Civ2-Access` 为 `player` 或 `admin`。仅在收到 `X-Civ2-Access: player` 时向玩家 MCP 客户端配置该令牌。返回管理角色、标记缺失、认证失败或其他响应时停止接入。预检不会创建 MCP 会话、领取租约或操作游戏。禁止把玩家或管理凭据交给模型。

`DASHBOARD_TOKEN` 供管理端使用。只监听回环地址且未设置令牌时，本地访问拥有管理权限，分段授权不可用。玩家凭据限本段使用，不能通过环境变量设置永久玩家令牌。

| 能力 | 玩家 MCP | 管理员 |
| --- | --- | --- |
| 接口 | 仅 `/mcp`，先核对 `access="player"`、`player_view=1`、`protocol=6`、`execution_records=2` 和 `record_mode` | 管理 MCP、Web 及归档 |
| 对局 | 同一段授权的各连接共享一局。无活动锁时 `start_game` 创建新局，顶层和 `spec` 均省略 `id`。可移交这一局 | 可按授权管理已有局、导入存档、接入现场、恢复和归档 |
| 观察 | `read_game` 返回连接、占用、暂停核查和本局状态摘要。只查本局当前实例已登记的请求。用 `status`、`state`、`dialog` 取现场，`game_status` 只给简要会话字段 | 可查询网关回执、操作摘要和各局管理信息 |
| 记录 | `list_games` 限本局，`list_saves` 限已到达的回合档 | 管理复盘、原生档、执行日志和打包 |
| 写入 | `claim`、`release`、本局动作、`recover_game`、暂停和原局重载。回合档由主机自动创建 | 另有 `checkpoint`、`events`、`recover_exited`、导入、结束和保留进程等能力 |

玩家不能使用 `pack_game`、`import_save`、预设接口、任意文件参数、网页、`/tools`、`/record`、`/events` 或下载路径。客户端不要用管理令牌重试。活动锁、进程、实例、视角或回合不符时停止写入并核查。拒绝可表现为未注册工具、`forbidden` 或 `wrong_game`，不能根据错误猜测外方对象。

玩家先调用 `state(only="civ,cities,units")` 获取本实例已观察的己方引用。`index` 与 `id` 映射为同一玩家引用，动作把当前 `index` 传入 `unit` 或 `city`。`active_unit`、`home`、`city_window.city` 和选兵行的对象编号按已观察的引用映射，未绑定时可能为空。选项的 `index` 仅在当前对话框内有效。每次重载后重新读局面，旧引用、管理编号和复盘编号均不可用。

玩家用 `close_game(status="paused")` 正常存盘退出，核实 `saved`、`exited`、`restored`、`unlocked` 和 `latest_save`。只允许 `resume_game(id=本局编号)` 重载获准接续且信息仍一致的暂停档。已在现场的同局交接用 `release`、新客户端 `claim` 和 `recover_game`。玩家不能接管其他现场、指定历史存档、跨局或读取未来回合。分段授权在网关重启后须重新核对任务并签发新凭据。

`GET /tools` 供管理端查询全部已注册 MCP 工具，含 `name`、`description`、`lease` 和 `input_schema`。接受管理 Bearer 或网页登录 cookie。启动时读取 `civ2ctl.py tools` 失败时仍返回会话工具并附 `warning`。

页面和 `/events` 在设了令牌时要登录。`POST /login` 提交管理令牌，成功后写 `HttpOnly`、`SameSite=Lax` 的 cookie，`Max-Age` 为 180 天，这台浏览器下次打开不用再输。`GET` 带查询参数 `token` 且与令牌一致时同样登录，并重定向到去掉该参数的地址。`GET /login` 是登录页。`POST /logout` 清掉 cookie。没有 cookie 也没有 Bearer 时，页面转到 `/login`，事件流和 `/play` 返回 401。`/mcp` 只认 Bearer，不认这枚 cookie。登录页自带样式，Vite 构建的前端资源跟随页面鉴权。

所有路径先过两道检查，不通过返回 403 和 `forbidden`：没有令牌时，`Host` 必须是 `127.0.0.1`、`localhost` 或 `::1`（挡住 DNS 重绑定）；`GET`、`HEAD`、`OPTIONS` 以外的请求带了 `Origin` 时，它必须就是 `http://<Host>`（挡住别的网页发来的修改）。`POST /play`、`POST /rule` 的请求体必须是 `Content-Type: application/json`，`POST /pack` 必须是 `application/zip` 或 `application/octet-stream`，否则返回 415 和 `usage`。上传的包每一项解压时不能超过它声明的大小。MCP 会话最多 32 个，空闲 30 分钟的先关；满了再开新会话时关掉最久没用的那个。

### 跨会话管理同一局

可信客户端通过管理 MCP 工具 `lifecycle_control` 管理分段授权。此工具要求已配置的 `DASHBOARD_TOKEN`，无需游戏租约。玩家程序的执行器独占本段玩家 Bearer。每次换段都重新预检角色并建立新的 MCP 会话。

- `task_id` 是可信客户端持久保存的任务编号，由 1–100 个 ASCII 字母、数字或 `._:-` 组成。任务只在本段玩家成功 `start_game` 后绑定一局。导入目录、对局标题、存档和局号都不能建立授权。
- `id` 与创建时间、原标题标识同一局。运行实例由 `instance_id` 和 `game_pid` 核对。交接保留现场，暂停重载换实例。执行编号 `runId` 每段更新，只用于标识本段，开局后保留原对局标题。
- 网关在 `games/.player-lifecycle.json` 保存任务归属、授权代次、已用摘要、请求范围与登记状态。它与操作日志一起保管，完整对局包也不携带授权。网关重启后仅保留持久记录。旧凭据和旧连接失效，须核对状态并重新授权。

每次调用传 `op` 和 `task_id`。除 `status` 和 `receipt` 外还须提供新的 `request_id`。传入的 `id` 必须与任务已绑定的局号相符。`stop` 和 `revoke` 建议同时传 `generation`，旧段的迟到请求会被拒绝并返回 `wrong_generation`。

| `op` | 行为 |
| --- | --- |
| `receipt` | 管理端只读核实开局、重载或退出。传 `generation`、`grant_request_id` 和原写入的 `action_request_id`，不提交新写请求。 |
| `status` | 查询 `absent`、`new`、`active`、`paused`、`ended` 或 `recovery_required`，以及可用的局号、进程、回合、最新档名、`generation` 和 `grant_request_id`。待核对请求另有 `pending_request_id` 和 `pending_command`。分别检查本任务授权 `granted`、网关持有人 `held`、本任务是否持权 `held_by_task`、执行中 `busy` 和待恢复 `recovery_required`。`verification_required` 提示接手时仍需读取的工具。`plan_authorized` 仅表示授权层允许提交新计划，每次写入仍须核对 DLL 租约和现场。 |
| `grant` | 每次必须提供 `record_mode`。首次新建省略 `id`，再次授权已绑定的任务必须传该局 `id`。可信端生成一次性高熵玩家令牌，只提交其小写十六进制 SHA-256 摘要 `token_sha256`。`ttl_seconds` 为 1–86400 秒，默认 2700。校验成功后返回递增的 `generation`。仅对已在运行的同局可传 `protect=true`，限制为核对和安全暂停，禁止游戏动作。 |
| `register` | 仅 v2 受管局的管理端。登记下一条请求并返回 `action_request_id`、`action_digest` 和 `registered`。不调用游戏，不代替玩家租约。 |
| `stop` | 停止接收新的推进动作。`rotate=true` 请求移交运行中的游戏，默认请求暂停。已派发的动作仍须等回执。当前持有人可以处理匹配窗口并收尾。 |
| `revoke` | 撤销当前任务的本段凭据，忙碌时返回 `busy`。正常交接应先由玩家交回操作权并核对归档回执。撤销不会自动存盘或退出游戏。 |

#### 生命周期写入的回执查证

管理端与玩家端的 `server_info` 均需报告 `lifecycle_receipts: 1`。可信客户端在发送 `start_game`、`resume_game` 或 `close_game` 之前先持久化本次请求号与语义参数摘要。响应丢失时只可按该编号查证。该查询在所有隐式对账或授权回收之前分流，不能清除未决项、刷新租约或触发游戏指令。

管理端核对任务及授权、请求日志、局号、实例和对应会话记录。结果携带 `receipt_version`、`outcome`、`game_status` 和 `live`。查证成功与原写入成功分开判断。只有 `outcome=confirmed` 返回限定的执行结果。明确失败、未知和证据矛盾分别为 `failed`、`unknown` 和 `conflict`。参数错误、授权不匹配或无登记等情况也可能返回拒绝。

继续当前段还要求请求摘要一致，原进程持有的原会话、租约与授权仍然有效，`live=true`，且游戏及存档状态符合预期。退出后仍要核实释放和撤权。重启后查询结果不授予控制权。不得使用 `status` 的未决字段消失或最后一条写入来推定本次操作成功。

网关声明 `server_info.lease_timing=1`。受限玩家的 `read_game` 返回服务时钟下的 `grant_remaining_ms`。写租约有效且没有正在执行的写操作时，仅向当前持有人提供 `lease_remaining_ms`。两者是采样时的剩余毫秒数，读取不会刷新租期。调用方应扣除往返耗时和清理所需时间，持有权、授权、现场和任务预算仍须在执行前复核。该信息属于可信客户端，禁止透传给游戏模型。

持权玩家在活动局中调用不带 `request_id` 的 `read_game` 时，网关通过内部只读管道命令 `player_status` 直接核对游戏线程。请求带 `expected_pid` 和原租约，槽位还需验证管道、镜像、进程创建时间和活动锁。DLL 在读取前后核对租约。网关再次检查授权、活动局、实例、进程、回合、写入状态与桌面隔离。全部通过才返回 `live_probe=true`、`fresh=true`、`busy=false` 和本局标识、进程、回合。读取不生成窗口标识、不推进回合、不改变登记和写入核验。需网关和 DLL 配套更新。

`view_busy` 仅记录观战刷新是否忙，`probe_ms` 是直接核验耗时。写入进行中或暂时读不到时，`busy_reason` 区分 `writing`、`busy`、`timeout`、`not_connected`、`system_dialog` 和 `turn_changed`。玩家须重新读窗口和局面，不能用缓存补全失败的核验。身份、租约或桌面不符时停止。查回执、管理端、开局前和退出后的读法不变。专用槽位先核对桌面名称，再通过 [Windows 的 UOI_IO](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getuserobjectinformationw) 确认该桌面未接收输入。无法确认时拒绝操作。

全网关同一时刻只签发一段有效授权。`grant` 可带正整数回合上限。到达 `turn_limit` 后停止普通行动，到达 `action_turn_limit` 后禁止 `end-turn`，仍可在本回合行动。达到上限的普通动作返回 `turn_limit_reached`，收到停止请求后返回 `segment_stopped`。玩家用 `read_game` 查看预算、`stopping`、`rotating` 和 `expires_at`。授权到期、MCP 断线、释放租约、客户端任务结束都不能证明游戏已暂停。

#### 独立执行记录 v2

- 只接受 `server_info.execution_records=2`。每次 `grant` 都指定原模式 `managed` 或 `generic`，玩家用 `server_info.record_mode` 复核。缺失、跨模式、无版本对局、混用新旧字段一律拒绝。
- 两种 v2 模式都无需主机攻略库。开局只提供游戏参数、标题和授权所需字段。策略、法则、计划、步骤、理由和笔记保留在玩家端，主机拒绝附带这些字段的请求。游戏动作由玩家程序调用 MCP。通用模式无需登记，受管模式执行下面的单次登记。
- 玩家端先将本次意图与依据持久化。可信端用 `lifecycle_control` 的 `register` 传任务、授权代次 `generation`、局号、实例、回合、动作名 `action`、本次动作的 `action_request_id` 和 `parameters`。参数只含玩家可见的动作参数，如 `unit`、`dialog_id`，不含身份、请求编号、回合或租约。管理调用有自己独立的 `request_id`。网关对 `["mcp",动作名,{...parameters,id,instance_id,turn}]` 逐层按键排序、按紧凑 JSON 的 UTF-8 字节计算 SHA-256。
- 核实回执并落盘后，玩家在同一授权和租约下调用对应游戏工具，使用登记的动作编号作为 `request_id`，逐项原样提供参数。连续弹窗的每一页、补确认都要独立登记。未登记、错号、参数变化、过期引用或旧租约不能派发。回包不明时先用 `status(action_request_id)` 核对登记、用 `read_game(request_id)` 核对实际写入。登记被消费不等于动作已经生效。禁止换号盲重试。
- 已证实推进一回合而新回合因弹窗待存盘时，保留原写入回执及原窗口编号。仅原授权与原租约可以在这段时间内，通过玩家端 `dialog` 重新观察当前窗口。管理端登记时独立核对当前进程、实例、回合、存档、执行链头及窗口。只允许当前顶层窗口对应的动作，普通移动、生产及再次推进继续受阻。若仍有弹窗，每次应答后都要重新观察。该临时资格不会跨授权、接管或重启恢复。
- 若观察后、登记前又发生换页，网关可明确返回 `ok=false,error=stale_dialog,registered=false,dispatched=false`，带本次管理编号、动作编号与摘要。两编号均作废，不产生游戏操作。可信端须验证完整归属、回执与执行进度后单独记录此次拒绝，停止旧计划并重新观察。这一类拒绝没有登记成功记录。
- 若窗口在登记已消费后或通用局请求已经受理后失效，只有 CLI 本地读检查明确拒绝，或游戏线程在进入动作处理器前明确拒绝并经 CLI 复核时，才可将原请求认作已核实的窗口失效。执行链必须留下相邻的 `intent` 和 `result`。结果带 `expired_dialog_id` 指向原窗口，`dialog_id` 为新窗口或空值。必须同时核实 `error=raw_error=stale_dialog`、`effect=blocked`、`ok=raw_ok=dispatched=action_applied=acknowledgement=turn_advanced=false`，相同实例、进程和回合，以及没有待决动作。该请求已消费，禁止重发。
- 管道发送不等于动作派发。仅游戏线程的最终目标检查可以在进入处理器之前为 respond、close_city、produce、rates 返回内部 target_guard。CLI 核对本次管道编号、动作、进程、回合、原窗、未派发标志及阶段，再只读获取快照。存读档、退出等内部确认步骤不能签发恢复凭据。必须核实仍在独立后台桌面、同一进程和回合，且与拒绝时一致，窗口已清空或代次严格增大。仅 CLI 能生成 expired_dialog_id。log.jsonl 在此类回执标记 refusal_stage 为 cli 或 native，后者保留 target_guard。MCP 和执行记录 v2 不增加字段。错误码、拒绝文案、系统对话框错误、已进入处理器的失败或事后无窗均不能单独证明未派发。
- 同回合游戏弹窗的可操作内容相同时，编号变化可能来自重绘。CLI 需核实旧目标上的实际选择已完整执行、同一进程的有效原生句柄不同且编号严格递增。仅在上述条件成立时，独立 respond 成功回执才可附带 replaced_dialog_id 指向旧目标，dialog_id 指向新目标。只读复核与回执吻合后才可对新目标独立决策。它不能证明未派发，不能重发旧请求。该证据保留在命令日志和可信玩家回执中，不新增执行记录 v2 字段，不向模型公开原生标识。
- 网关绑定原授权、租约、现场、请求日志、原生参数与执行链头，受管局还要核对登记摘要。Mac 只在同步确认原链头连续增加两条并验证这对记录后接受拒绝。必须重新读取窗口与持有者。新窗口按当前权限重新决策。若原回合到达已证实、仍待存盘且重读无窗，核对完整局面后仅可 `settle_checkpoint` 一次。同回合拒绝不得产生新存档。缺证据、结果不明或已撤权时停写。
- 主机对局以 `session.turn_records=2` 和 `session.record_mode` 标记，在 `executions/TNNNN.jsonl` 和 `executions/head.json` 维护执行记录。记录类型为 `intent`、`result`、`arrival`、`resolution`。受管意图保留 `action_digest`。原生存档和原始日志仍仅供可信端归档。所有可玩局都需要完整的执行记录格式。
- 交接先核实现场和归档，释放租约并撤销授权。原地交接应保持实例、进程和回合不变。重启网关后先查任务归属、未决请求，再重新授权、领取租约并核查现场。暂停重载要验证存档、摘要和新实例。受管玩家还要核实前段记忆、决策链头、请求号和每笔动作的登记、执行回执。遇到未决结果必须停止推进。

### 观察页与操作权

`GET /events` 通过 SSE 推送现场信息。初始 `snapshot.gateway` 和后续 `gateway` 事件包含操作权来源 `source`（`mcp`、`page` 或无人持有时的 `null`）、持有者名称 `holder`、操作权版本号 `revision` 和执行中的命令 `command`。最近一次操作的来源和名称保存在 `last.source` 和 `last.client`，不会随操作权转移而改变。每次换发或交回租约，版本号都会变化。来源由网关按入口确定。客户端自填的名字和磁盘上的 Agent 分段记录都不能用来判断当前操作权。单独的 `revision` 事件通知浏览器按对局编号刷新存盘和回合。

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

### MCP 客户端

以下列出管理端的完整流程与工具。玩家客户端只使用[获准的子集](#玩家与管理员)，以当前角色的 `server_info.tools` 为准。

1. 用唯一的 `client` 名称（去掉首尾空格后不超过 80 个 UTF-16 代码单元）调用 `claim`，保存返回的 `lease`。续领和交回都要提交手里的租约，同名客户端无法取得或释放已有租约。
2. 携带 `lease`、`request_id` 调用 `start_game` 或 `resume_game`。记录返回的 `id`、`instance_id`、`game_pid` 和 `turn`。每次读档后更新实例和实体编号。每个回合都检查自动存盘回执。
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

开局、续局、存盘或导入中断时，可将原编号作为 resolve_request_id 传入。只有对应的命令记录与当前实例及现场一致，或对应文件校验通过，才可解除该项暂停。回答无关窗口或推进回合不能证明已经存盘。resolved 为真表示未决限制已解除，原始结果仍保留供核查。

`ok=true` 只表明本次核对完成，另查 `recovery_required` 与 `unresolved`。核对没有确认原操作的效果时仍须暂停。暂停期间可只读或交回操作权。若 `pending_dialog=true`，可传当前 `dialog_id` 处理同一实例必须应答的窗口，限 `respond`、`close-city` 和 `rates`。仍有活动锁且已确认游戏与启动器退出时，核对原局 id、instance_id 并省略 turn，再按授权调用 `recover_exited`。断管本身不能证明退出。

交接使用 `game_status`、`read_game`、`dialog` 和 `state` 核对当前局面。新实例重新取得对象引用，禁止沿用之前的编号。

管理工具：

- `list_games`、`game_status`、`read_game`、`read_record`、`pack_game` 不需要租约。`read_game` 给出观察页局面与操作权。管理端的 `read_record` 接受 `index`、`turns`、`snapshot`、`log`，仅列存档名，日志最多 100 行。`pack_game` 返回下载路径。
- 管理端 `start_game` 传 `lease`、`request_id`、`spec` 和 `record_mode="generic"`。分段玩家只能使用授权的模式，开局不能自选。
- `resume_game` 需要 `lease`、`request_id` 和 `id`。它接入同局现场或读取最近存档。客户端自行管理 Agent 的会话上下文。
- `checkpoint` 和 `close_game` 都需要 `lease`、`request_id`、`id`、`instance_id`、`turn`。`close_game` 的 `status` 为 `paused` 或 `ended`，可选 `keep_running`。分别核对 `saved`、`exited`、`restored`、`unlocked` 和 `latest_save`。保留进程时仍持有活动锁。
- `recover_exited` 传 `lease`、`request_id`、`id`、`instance_id`。仅在确认进程退出且备份与本局匹配后恢复文件，核实恢复结果再解锁，不承诺最后一次有效存盘之后的进度。

代打工具来自 `civ2ctl.py tools`，启动网关时注册：

- `status`、`state`、`dialog` 不需要租约。有命令正在改局面时不另发命令，返回 `busy` 和上一份快照。`state` 的 `tiles` 很大，说明与命令行相同。
- `events` 以及 `respond`、`activate`、`move`、`goto`、`order`、`found-city`、`produce`、`close-city`、`rates`、`labor`、`revolt`、`end-turn` 需要 `lease`、`request_id`、预期的 `id`、`instance_id`、`turn`。`respond` 还要传 `dialog` 获取的 `dialog_id`。
- CLI、MCP 和观察页使用相同的后台应答路径。无法核实桌面或控件时暂停并检查原因，禁止切换到用户桌面完成应答。

不在 MCP 里：`save-game`、`load-game`、`quit-game`、`wait-ready`、`skip-intro`，以及 `civ2session.py` 的 `context`、`record-run`。存档、读档和退出只走 `checkpoint`、`resume_game`、`close_game`。

工具返回 JSON，网关可按角色删减字段或映射引用。`ok` 不为 true 时，MCP 结果标为错误。

管道没有身份校验。租约由注入的 DLL 在内存中管理。请求可以带字符串 `lease`。环境变量 `CIV2AGENT_LEASE` 有值时，命令行给每次请求加上这个字段，否则原样发送。

- `hello`、`snapshot`、`menu` 不需要租约。`act`、`end_turn`、`skip_intro` 和 `events` 受写入保护。`events` 会取走并清空队列。已有租约时，如果写请求的 `lease` 不匹配，DLL 返回 `busy`，带 `holder` 和 `reason`，不派发给游戏线程。
- 游戏进程首次人工接管前，如果没有持有人，DLL 可以从第一条带 `lease` 的写请求接续租约。执行 `freeze` 后，该进程已使用过的租约失效。暂停期间，写入和普通 `lease` 请求均返回 `desktop_paused`。返回后按[人工切换游戏桌面](#人工切换游戏桌面)核验现场，此后写入须有网关登记的新租约。
- `op=lease` 的 `hold` 和 `release` 在管道线程上执行。`hold` 还带 `client` 和 `idle_ms`（默认 600000）。同一租约再次 `hold` 会刷新空闲计时并记下 `client`。具名登记可以替换仅从写请求接续的无名租约。已有其他具名持有人时，`hold` 返回 `busy`。`release` 必须匹配当前租约，否则返回 `illegal`。空闲达到 `idle_ms` 后租约失效。
- 网关在领取和交回时发送这两条命令，转移操作权时先释放原租约再同步新租约。每次向运行中的游戏派发写操作前须确认 DLL 接受租约，否则返回 `lease_unsynced`。游戏尚未启动时，网关先记录租约，此时没有 DLL 阻止其他进程抢先开局。若启动后 `hello` 或 `snapshot` 里的 `lease` 仍为 `null`，网关会补发 `hold`。`hello`、`snapshot` 和主菜单上的对话框状态都带 `lease`。

## 回合记录与复盘

到达新回合后核对 `checkpoint`。如果窗口阻挡存档，先完成当前交互再核对存盘回执和执行记录。重复确认不会增加推进次数。暂停时先核实存档，再核对退出、用户文件还原和锁释放。

管理员可通过 `list_presets`、`read_preset` 查询开局预设，通过 `list_saves`、`export_save` 管理原生档。`import_save` 仅在显式指定 `record_mode="generic"` 时把原生 SAV 导入一局新游戏，不继承任何任务或授权。完整包必须是可核验的 v2 局，且不含玩家私有文件。分享包单独标有 `review_only=true` 和 `review_format=2`，只可复盘，不可接管、续玩或充当完整档案。

切换版本前先暂停并核实无未决写入、活动锁或进程，备份用户数据和原配置。新服务使用独立目录，旧资料留在原处封存。不能给旧记录补版本号，也不提供旧局迁移入口。

## 调试

`--record 文件` 把每一对请求和响应追加成 jsonl。`replay 文件` 按顺序重发并逐行输出结果。应答必须携带窗口编号，缺失或过期时拒绝。写入失败即停止，避免把后续步骤发给错误窗口。两者只用于排错，不在 `tools` 里。

## CLI 与 MCP 的动作回执补充

主机 CLI 和管理 MCP 的城市和单位 `id` 只用于关联同一现场的事件。命令使用当前 `state` 返回的 `index`，槽位可复用。玩家 MCP 使用[实例内映射的引用](#玩家与管理员)。重启或读档后必须重新读取局面并核实身份。对局目录 id、实体 id 和对话框选项 id 各有不同作用。对比读档结果时，先校验实体记录完整性和同类标识唯一性，再分开报告原始字段差异与局面变化。

`civ2ctl` 的常规命令与 `call` 为 `end-turn`、`move`、`goto`、`found-city`、`close-city`、`respond`、`activate`、`order`、`produce`、`rates`、`labor`、`revolt` 生成下列业务回执。直接管道调用和调试重放没有完整的 CLI 保护。

| 字段 | 语义 |
|---|---|
| `effect` | `blocked` 表示目标操作受阻，`unchanged` 表示确认未改变，`partial` 表示部分完成，`applied` 表示已生效，`unknown` 表示证据不足。 |
| `dispatched` | 目标操作是否已发出。游戏拒绝执行、仅补确认时为 false，失联且无法判断时为 null。 |
| `raw_ok`、`raw_error` | 底层响应或派发前拒绝的返回值。动作已生效后出现弹窗时，保留 `raw_error=modal_open`，对调用方返回 `ok=true`。底层响应成功但效果无法核实时返回 `ok=false`、`error=unconfirmed`。 |
| `turn_before`、`turn_after`、`turn_advanced` | 操作前后的现场回合及是否推进。后读不可用时可使用底层响应的 `turn`，缺少依据为 null。 |
| `acknowledgement` | 旧记录中的零派发回执。启用 `turn_progress=1` 时不会再用新的 `end-turn` 确认旧请求。 |
| `action_applied` | 生效或部分生效为 true，拒绝或确认无变化为 false，未知为 null。 |
| `requires_response` | 当前仍有待处理的对话框、强制城市窗口或税率窗口时为 true。后读失败且没有窗口依据时为 null。 |
| `pending_action` | 待处理窗口出现且原操作的效果未知时记录该命令名。不要据此重发。 |

移动按同一个单位在整次调用前后的状态判断。仅切换当前单位不算移动。`goto` 即使最后一步受阻，之前已经移动仍会报告 `effect=partial`、`changed=true`、`arrived=false`，`raw_changed` 保留 DLL 的末步判断。建城以原格新增城市为准，命名弹窗本身无法证明建城。关城以原窗口消失为准。改产核对同一城市的生产项，税率核对实际比例，革命核对政体。税率超过上限或滑块锁定时，DLL 可返回关窗后的实际比例。若已证明比例没变，回执为 `unchanged`。原有强制窗口已确认关闭时，可在 `rates` 或 `close-city` 回执中看到 `window_resolved=true`。

`window_resolved` 仅说明目标窗口已经关闭。`requires_response` 描述当前是否还有交互，`effect` 保留原动作的业务结果。强制税率窗口按原比例关闭时，只有请求也恰好是原比例且得到正常回执才算完成。关城后如果仍有匿名城市锁，不能确认原城市已经关闭。

#### 未决动作和当前窗口

对于已存盘的当前回合，`end-turn`、`activate` 等动作已经派发并返回 `modal_open`，回执仍可能是 `effect=unknown`。将该请求与当前可回答的窗口分开核实。原请求的编号、窗口编号和效果不变。独立读到的窗口可以自然更替，不能用一次读取推断原动作已成功或已经推进回合。

- 受管局只在原连接、原授权与租约有效时，核对唯一未决请求、实例、进程、回合、登记摘要、写入回执和 v2 执行记录。可信端用 `pending_window_request` 关联该请求。相同编号必须保持相同类型、内容、选项和底层城市。普通控件、列表、奇观影片和其他带窗口影片自然更替时需要更高代次和不同的真实窗口句柄。选中列表后在原窗口继续确认，需要内容和选项一致，有明确的部分生效回执和有效选中项。
- 每次以最新的 `dialog`、`read_game` 和 `window_actions` 为准。登记时复查，派发前在写入锁内再次核对。旧回答未登记时可按准入拒绝回执作废。已登记时必须有同一请求明确的派发前拒绝、对应的执行记录和归档核验。不能把写入管道误当成游戏已经收到按键。
- 只允许处理当前的 `respond`。确认后若仍有同回合对话框，继续保留原请求。清屏或推进一次时，核实 `resolution` 及适用的 `arrival`，原效果仍为未知。推进后又开窗时，按到达回合的待存盘规则另行处理。选择属于玩家。空屏、混合冲突、位置不符或证据缺失均不授予新的应答权。若只剩菜单覆盖的同一未锁定城市，按同回合菜单已结束处理，保留城市界面，须重读后再决定操作。
- 原生层给皇宫标记 `film_kind=palace`，给百科和外交情报页分别标记 `page_kind=pedia` 和 `page_kind=intelligence`。这些页面可以没有 HWND。情报正文保持空白。仅有“继续”或“关闭”的文字不能证明类型。皇宫首屏进入改建时十项数据不变，返回首屏时须与已选装饰的一处变化一致。每次应答均须在更高代次复核。改建中不能直接认定离开。未知电影或字段矛盾报告 `unsupported_interface`，始终禁止依据标题猜选项。
- 玩家投影移除 HWND，保留可见的类型和阶段。可信端无法核验界面链时报告 `unverified_interface` 或对应的未决动作错误。原会话撤权后可对匹配进程、实例、标题、创建时间和回合的公开记录做 `phase=evidence` 同步。它要求历史字节前缀和 v2 链正确，只标记 `raw_only=true`，既不推进可信进度，也不授予续玩。
- 独立通用局没有私人登记。原 MCP 持有人显式调用 `recover_game` 可检查已更替的原生对话框，仍须同局、同一租约、唯一未决写入及完整的操作记录。通用身份不能据此接管受管局。

#### 已推进但尚未存盘

在已确认推进且仍待存盘的回合，若已派发的 `close-city` 或强制 `rates` 返回 `modal_open`、`effect=unknown`，原请求继续保持未决。网关与可信客户端核对相同授权、实例、进程、回合、执行前缀与双端记录。出现代次更高且可核实的新游戏对话框时，须重新读取 `dialog`、`read_game`，按 `window_actions` 处理。此时 `checkpoint_pending=true`，`recovery_required=true`，只允许回答该窗口。若明确的回答打开另一座可核实的城市，可关闭该新窗口。禁止重发原操作、仅凭匿名锁点城、提前存盘或结束回合。授权或证据失效则停止。

客户端 2.28.0 支持同一次推进中连续多次关城效果未知。第一笔和后续未决操作都必须是已派发的 `close-city`，并有 `raw_error=modal_open`、`window_resolved=false`、可核实的新对话框和下方的匿名城市锁。只有经确认的答复打开另一座可识别的城市，才可用新请求关闭这座城市。原生城市编号和名称都不得与本次处理中已关闭或尝试关闭的城市重复。强制税率仍只支持单笔未决。其他未知操作不能并入。

每次写入都核对当前窗口和完整执行前缀。中间的动作只追加一对 `intent`、`result`。清屏后在最后一对记录后追加 K 条 `resolution`，K 等于未决笔数。逐条按原请求顺序写入，`evidence_request_id` 都指向本次清屏的请求，原效果始终保留 `unknown`。一次自动存盘须与最终序号及摘要吻合，双端核验完成才允许普通行动。错序、少记、重记、身份或授权变化一律停写。

额外取样使用不含地图的 `snapshot` 或 `menu`。取样和动作并非原子操作。超时、断线或字段缺失时，优先按操作编号核对现场。只有针对当前窗口的必要应答可继续处理，勿将 null 当作未执行。

### 结束回合后的界面读回

管理端与玩家端 `server_info` 均须声明 `turn_progress=1`。玩家端还须提供 `confirm_turn` 和 `settle_checkpoint`。原生 `end_turn` 用 `turn_key` 绑定实例和请求。游戏线程只跟踪最近一次推进，窗口的出现和消失不清除跟踪。菜单路径只有在同一命令确已送达、同一菜单项变为禁用且玩家处于空闲无窗状态时才允许一次配套确认。直接回车路径不追加输入。`turn_status` 只读核对原进程、租约、起始回合和标识，不消费结果。切换玩家、重载或人工接管会使旧凭据失效。

- 结束请求直接推进、答窗后推进和延后核实推进都以 `arrival` 记录一次 T 到 T+1，`turn_proof.origin` 始终指向原结束请求。只统计本局、本实例的唯一到达事件。另行检查经核实的存盘。
- 原授权的受管局若结束请求已派发、弹窗导致原效果为 `unknown` 且没有其他未决动作，`dialog.waiting_turn_request` 只允许在原预算内重读。T+1 的 `dialog.turn_candidate` 只允许可信客户端以原租约、局号、实例、T+1、`origin_request_id` 和独立的 `request_id` 请求 `confirm_turn`。登记时目标过期则丢弃旧答复。登记后仅有明确同回合未派发证据的失效回执可走此路径。进程或回合不符、未知派发、撤权、跳回合、证据缺失或冲突一律停写。
- 网关与 CLI 校验授权、登记、执行链、窗口代次与完整性。两次原生读之间独立读玩家局面，确认可操作的 T+1 或受支持的新窗口，才单独追加一条带 `confirmed_by` 的到达记录。原动作结果、原记录序号及历史保持不变。核验回执为 `verified=true`、`dispatched=false`，不含动作效果或存盘。Mac 立即同步并核实只新增这一条，再复读。仍有窗口时依据新目标重新决策，清屏且重新核实棋盘与持有者后方可补存一次。

当 `end-turn` 的原生回执明确成功、回合数恰好加一，但紧接着的快照读取超时，CLI 可以在封存本次结果前再做一次只读 `menu` 查询。必须核对原进程、原生回执所示的回合以及完整可识别的当前界面。核实成功时，操作日志标记 `turn_readback=menu_after_timeout`。有待答的窗口仍须另行观察、决策和确认。正常存盘需独立的完整快照及检查点回执。

原命令本身超时、窗口未识别或第二次读回仍不可核实时，不得再发送结束回合。读到与原生推进回执矛盾的回合或不同进程时，不能把原动作判为无需输入的确认。已经封存的 `unknown` 不用后来的一张菜单追认为成功。

### 已确认到达后等待存盘

从客户端 2.21.0 起，客户端与网关分别核对已到达回合、当前窗口、最近一次已验证存盘。一次受管动作的结果先写入 v2 执行链。跨回合成功或在待存回合应答成功后，CLI 还会读取现场，判断能否自动存盘。此时的读取故障保留原动作的结果。

| 凭据 | 可执行的下一步 |
| --- | --- |
| `checkpoint.ok=true`、`verified=true`，局号、实例、回合、文件名及存档回执均相符 | 记为已存，重新观察 |
| `checkpoint.ok=false`、`verified=false`、`pending=true`、`stage=pre_save`、`save_dispatched=false`，目标回合与到达记录一致 | 只有 `timeout`、`modal_open` 或 `not_your_turn` 才可在原授权和租约内有限重读 |
| 存盘尝试进入写入阶段后失败，或仅见超时、缺少派发证据 | 按存盘结果不明处理，禁止再发存盘 |

补存以原请求的原生推进凭据、最新动作及当前执行链为依据。只有在同一进程、同一局、同一实例、执行序号与摘要连续、旧回合已存且没有未决动作时才能继续。答窗时刚好跨回合还须核对原操作和 `resolution`。原先的未知效果保留在执行链。

读到新窗时按当前窗口代次独立核验。之前的确认不能复用。重读不发游戏输入。清屏后按 `dialog`、完整 `state`、`read_game` 再次核实玩家行动阶段与控制权，才允许一次 `settle_checkpoint`。同回合已有存档、执行链变化、租约过期、接管或预算耗尽都不允许继续写。补存请求本身的回执若不明确，停止操作并保留原请求。

### 网关重启与已退出的对局

后台启动器必须脱离终端作业，无法确认时拒绝启动。管理端依据新读到的 `status --recovery` 中的锁、实例、实际进程号及 `game.process_independent=true` 核实独立运行。正常关闭信号遇到活动授权、租约、未决操作或无法确认的现场时拒绝停服。操作系统强制终止不受信号处理器控制。重启不能恢复旧授权。

进程消失需要独立核验并调用 `recover_exited`。网关核对原进程、退出回执、文件恢复与解锁、存档及执行尾部后，允许新任务获权。原局仍是 `interrupted`。显式 `reconcile` 要求两次远端状态和本地归档一致。保留失败段、存档位置、最后执行位置和未明结果。缺证仍阻止授权，禁止把缺口追认为正常暂停、重发或继续。

### 撤权后单独保全

先冻结原失败现场。获得单独授权后，原任务明确撤权，管理页取得独立操作权并核实同局。只允许逐页重新核实的单项“确定”通知、带类型标记的单项“关闭”或影片“继续”。皇宫改建还须在授权范围内明确包含装饰选择。每页都需独立指定当前编号和选项，保全不会自动点击。若遇到策略选择就停下，不能用保全授权代选。应答本身可能使游戏自然进入下一回合，禁止再发原动作。

移交操作权后，在空闲状态核验登记、撤权、执行头、原结果、管理员应答、解阻记录、真实存档及必要的到达记录。只接受原回合或下一回合。网关按实际回合登记 `protection_only`。仍在运行时，只有同代次的明确保全请求可以领取退出所需的权限。若管理员已经正常退出，核实暂停快照、关局回执、退出、还原和解锁，直接登记这次保全，不能再关一次。Mac 使用 `protect` 核对远端与本地证据后写入暂停状态，保留失败执行段，不生成虚构的玩家关局记录。单纯查询不授予控制权。缺少新证据的历史任务不可追认。

### 客户端归档

`pack_game` 的 `sha256` 是所选模式下 ZIP 原始字节的 SHA-256 小写十六进制值。
`GET /pack/<id>` 返回相同格式的强 ETag（带双引号）。可将该 ETag 作为
`If-Match` 发送，版本变化时返回 HTTP 412。它不保留旧版下载。打包前后两次读取的文件名和字节必须一致，ZIP 时间固定为 1980-01-01。并发变化可能导致导出失败，请在存盘点完成后重试。此检查不提供跨多次游戏操作的事务隔离。

Mac 或 Linux 客户端只需 Python 3.9+ 标准库和支持符号链接的本地文件系统。将
`GATEWAY` 设为可信网关基础 URL（不带 /mcp），`TOKEN_FILE` 指向独立归档程序保管的本机管理令牌文件。玩家令牌无法归档。
使用受保护的网络连接。无需启动游戏或领取操作权。

```sh
python3 cli/civ2archive.py sync "$ID" --root "$HOME/civ2-archive" --url "$GATEWAY" --token-file "$TOKEN_FILE"
python3 cli/civ2archive.py verify "$ID" --root "$HOME/civ2-archive"
python3 cli/civ2archive.py replay "$ID" --root "$HOME/civ2-archive"
python3 cli/civ2archive.py replay "$ID" --root "$HOME/civ2-archive" --turn 3
```

- sync 只读下载完整包。可用 `--sha256` 指定 pack_game 版本。默认按 URL 区分来源，确认多个地址属于同一台设备时可统一指定 `--host-id`。
- verify 与 replay 仅读本地文件。前者列出文件大小、SHA-256 和来源。后者指定 `--turn 3` 时给出第 3 回合的玩家可见快照和执行记录。
- `executions` 给出格式、末条序号、摘要和未决状态。先查动作效果及核查记录，再决定能否交接。
- 首次存盘后，在执行更新、后续存盘、交接和退出时同步。允许合并下载并按序号核对进度。记录按局形成 SHA-256 链，逐回合文件只能追加。序号缺失、重排或历史冲突时保留上次有效版本。
- 要求从首条回合记录到最新回合连续，逐回合有原生存档和快照。已归档的历史文件可补足远端裁剪的部分。缺失且未归档的历史、仅供分享的 review 包均不能作为完整归档。
- 当前版本为 `<root>/games/<id>`，校验后原子切换。保留 `games/.versions` 下的历史版本和共享文件，备份整个 games 目录，注意磁盘用量。失败不会重放游戏操作。归档含私人文件，请勿提交到 Git。

客户端 2.28.0 的受管生命周期支持增量导出。普通操作或检查点同步前，必须已核对同一受管局的全量包，且管理员收到的响应含 `X-Civ2-Delta: 1`。增量请求绑定该局已核验的基线清单及执行位置，重建后逐项检查文件和执行链。校验失败立即停止，不降级重试。旧网关未声明支持时继续使用全量传输。交接、关闭和最终核验仍取全量包。

增量版本的 `manifest.json` 中，`sha256` 是本次传输包的摘要，`files` 描述重建后的全部文件。含 `storage` 的历史版本还需按清单读取共享的只追加文件。备份时保留 `games/.versions` 下的整棵目录树，不能单拷中间版本的 `data/`。传输和本地存储规则见[受管归档的离线验收](docs/acceptance.md#受管归档的离线验收)。

### Mac 任务与归档回执

[cli/lifecycle.mjs](cli/lifecycle.mjs) 供可信客户端导入。它不指定模型或运行时。由调用方提供 `control`、`sync`、`execute` 和 `stateDigest`。前两项可通过 [cli/civ2lifecycle.py](cli/civ2lifecycle.py) 的 `control` 和 `sync` 子命令接入。两者从标准输入读取单个 JSON 对象，输出一条 JSON。沿用[客户端归档](#客户端归档)的基础 URL、管理令牌文件及本机归档根目录。例如查看已有任务的状态可用以下命令。

```sh
printf '%s\n' '{"op":"status","task_id":"example-task"}' |
  python3 cli/civ2lifecycle.py control --url "$GATEWAY" --credential "$TOKEN_FILE" --root "$HOME/civ2-archive"
```

- `runTask({dir,name,op,recordMode,...})` 使用本机独立的 `<dir>/<name>/`。`name` 可用 1–64 个 ASCII 字母、数字、下划线或连字符。`new` 创建任务，`resume` 继续已核实的 `active` 或 `paused` 任务。`target` 指目标回合，`timeMs` 指本次执行总时限（毫秒），新建时至少给一个。`budget` 是每段最多推进的回合数，默认 9999。`segmentMs` 默认 42 分钟，`graceMs` 默认 3 分钟用于安全收尾。分段预算耗尽可移交现场，达到总目标则请求暂停。可选 `changeAt` 指定早于 `target` 的回合，要求本回合内完成可核实的变更并以 P 档暂停。超过宽限期仍无完整证据时保留 `recovery_required`。 必须显式指定模式。传 `yieldOnHandoff=true` 时，在原地交接核验通过后返回，由可信调用方决定何时重新接续。
- `inspectTask({dir,name,op,control})` 支持 `status`、`pause` 和 `stop`。后两项对运行中的任务写入本次执行的请求，并在已授权时通知网关停止推进。请求送达后仍需等任务及远端核对完成。两者均保留可接续进度。
- `execute` 接收本段凭据、`signal` 和执行期限。执行器调用 `openPlayer({url,token,signal,onSession,onTool})` 建立该段的玩家连接。初始化成功后传输层调用 `onSession(mcpSessionId)`，本机保存 `session_kind="mcp"` 和该编号的 SHA-256。一次连接可服务多次独立模型决策。每次 `await player.call(name,args)` 通过 `onTool(name,phase,value)` 记录请求发出前的 `started` 及接收有效结果后的 `completed`。包括错误在内的原始业务结果由调用方核实。传输失败或未收到对应回包时禁止重发，按原编号核对。
- 传输层串行执行，每次请求前等待本次审计和前序必要归档，失败或超时后停止派发。每项受管动作在登记与执行之间也需要核对实际回执。退出前核实交回租约和现场，最后 `await player.close()` 关闭 MCP 传输连接。关闭传输连接不会代为退出游戏或交还租约。`stateDigest` 应对玩家可见局面作稳定摘要，保留实体关系。模型的总结不能代替工具回执。请将管理凭据、任务目录、原生档和完整归档与模型工作区隔离。
- `task.json` 保存任务目标、原始身份、各段与最后核实的进度。`events.jsonl` 和 `archive.jsonl` 记录操作摘要与当时的归档结果。`sync` 接收 `id`、原标题 `title`、`turn`、`sequence`、`record_mode`、阶段和运行标识。返回本机版本、执行链进度及暂停证据。来源身份须保持一致。
- 完整归档核对原始局号、标题、创建时间和来源。已保存的 T 档、P 档、回合快照和暂停快照按原字节保留，已有回合行及执行链只可追加。不可用缺失的远端历史覆盖本地档案。记录阶段允许归档尚待窗口处理的进度。交接、暂停和接续核对还要拒绝未来回合记录、缺失结果及仍未解决的 `effect=unknown`。单独的 `executions.pending=0` 只说明没有缺失结果行。
- 断网、磁盘不足或校验冲突时停止继续推进，保留上次已核实的归档版本。排除故障后可只读补传。`runTask` 的 `reconcile` 在同一任务和授权代次下核对远端、归档和先前实测证据，必要时撤销匹配的旧授权。授权回包丢失时核对持久化的 `grant_request_id`。确认尚未绑定对局的授权请求可记录为 `not_started`。仍在运行的同局可用 `protect` 尝试只核对和安全暂停，禁止游戏行动。恢复报告另记入 `recovery.jsonl`。补传和复核不改写此前未通过的实时回执，不重发动作，不自动创建新局。

## 终局事实与退出

从客户端 2.20.0 起，可以从执行记录 v2 提取可见的己方终局事实。受管对局继续使用协议 6。只有相同实例和回合最后一对意图及结果、唯一的公开命令回执、进程和已存玩家快照共同吻合时，归档回执才提供 `game_result`。仅认可受支持的游戏胜负消息或国防顾问明确报告己方被消灭的单项通知。第三方消息、空白窗口和返回主菜单均无法确认结局。

- `terminal_notice` 会阻止游戏操作。撤销授权后可封存原始证据，`verifyTerminal` 只离线读证。其结果不能代替动作回执、存档或暂停。
- 终局记录保留原请求、执行序号、已存序号、执行结果与未决数。已有胜负和动作未知可以同时成立。遇到未决、无法核对同一窗口或新选择时保留现场。
- 受管模式只有已确认生效、执行记录无未决、当前进程和窗口仍匹配时，可信端才能请求明确的终局退出。退出前持久化一次性登记。只处理同一条确定通知，若回到本局开局时的主菜单，仅可选取消。不能猜选、重试、关闭其他窗口或强制结束进程。
- 客户端向主机核对已退出、原实例已还原、权限已撤销，逐项比对退出前后执行链和通知证据。玩家的私人动作校验独立进行。无法证明正常结束时仍按保留现场或中断处理。原失败段不会改写成已完成段。
