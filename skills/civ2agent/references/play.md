# 连接与操作

将 Streamable HTTP 服务配置在代理的 MCP 客户端。默认本机地址为 `http://127.0.0.1:4732/mcp`，远端使用主机的局域网地址。管理员在主机为 `DASHBOARD_PLAYER_TOKEN` 和 `DASHBOARD_TOKEN` 设置不同的值，客户端只获得前者，通过密钥配置传入 Bearer 头。不在项目文件、笔记或可见参数中写密钥。

**接入预检**　启动模型之前，由可信启动程序使用本段玩家令牌或独立的静态 `DASHBOARD_PLAYER_TOKEN` 发送带 Bearer 头的 `HEAD /mcp`，省略 `Mcp-Session-Id`。只接受 HTTP 204 和响应头 `X-Civ2-Access: player`。返回 `admin`、标记缺失或请求失败时停止接入。此检查不创建会话、不操作游戏。管理令牌 `DASHBOARD_TOKEN` 不得交给模型。模型无需读取密钥或自行调用 HTTP。

连接后先核对 `server_info.access="player"`、`protocol=6`、`player_view=1`、`turn_records=1` 和本会话工具列表。缺少标识或只有管理端时停止并说明。无须访问网页或 `/tools`。玩家无法使用完整归档、原档导入、任意历史、管理日志、预设接口、`events`、`checkpoint` 或 `recover_exited`。不要申请这些能力来绕过限制。

同一令牌在同一网关进程内的 MCP 连接共享一局。先用 `list_games` 核对绑定。空列表只表示本令牌尚未绑定。若 `read_game` 报告已有其他现场，不得试图接管或开局。静态玩家绑定仅在本次网关进程内有效。分段玩家在重启、撤销或到期后须由可信客户端为原局重新授权。页面或他人持有操作权时等候交回。

## 局面与可见性

- `read_game` 是受限状态摘要。用 `read_game` 或 `game_status` 核对局号与实例，用 `status` 和 `state` 核对 `player_view=1`、进程号和回合，用 `dialog` 读取窗口。分组调用 `state(only="civ,cities,units")` 不返回未请求的分组。缺少字段或 `null` 都不能按 0 处理。`[]` 仅表示在该次观察范围内没有项目。
- `cities[].size` 表示城市规模，合计仍是规模。`building_name` 是当前生产项。`output` 中的 `food`、`shields`、`trade` 是本回合三项产出。`improvement_names` 只列已建设施。旧的顶层城市 `food`、`shields` 和 `improvements` 为空，不推断库存、进度、已建奇观或维护费。
- `civ.tech_names` 与 `civ.techs` 逐项对应，保留同名项。`research_name` 是当前研究。仅当 `beakers` 和 `research_cost` 同时有效时才报告精确进度。产出、设施、科技名、进度四组默认关闭，需由主机独立核实原生界面并启用。遇到弹窗或不稳定时点仍可能为空。不要为获取报告主动改变局面。
- 地图只含已探索格。`t=null` 表示不能确认当前地形，`f` 可能保留改造记忆。不要根据单个位推断特产、城市或基地。外城 `size` 是上次所见规模，名称、所属文明都可能未知。外方单位每格至多一个可确认图标，不能推断数量、命令、自动状态、血量或城内驻军。外交部情报报告仅有标题和关闭选项。使馆不自动提供外方资料。
- 只对同一回合、同一视角、同一口径的观察求和，注明推算和覆盖范围。旧版快照 `visibility="legacy-limited"` 缺少可见性证明，不能据此恢复隐藏字段或执行动作。

## 后台应答

确认 `status.background=true`、`desktop_paused=false`。只在 `via=game` 或 `via=windows` 且目标可确认时应答。文件路径只能由主机存读档流程处理。遇到 `unsupported`、`desktop_unverified`、未知控件或桌面暂停，停止自动操作并保留回执。不要自行请求或确认桌面切换。桌面暂停期间，`read_game` 只给暂停和阶段信息，不返回原局面或回执。仅在本机完成交还核查、`read_game.desktop.phase=recheck` 且用户允许接续时，丢弃旧计划和租约，重新领取，按当前实例调用 `recover_game`，核实 `recovery_required=false`、进程和回合后重新规划。

复选框核对 checked，图标和双列表核对 selected。按 option 传行的 index，同名项先看 list。选择与确认分开，每步重新读 dialog_id。皇宫看 scene、palace_part 和 palace，奇观看 window，议会看 selected。一次只答一页。后读失败或效果未知先检查回执和最新局面，不能自动重发。

## 写入参数

先读 server_info、read_game 和目标工具 schema。用本次会话独有的 client 领取操作权，保管好 lease，续领和交回都要带它。名字相同无法续领或释放其他会话的租约。领取、交回和 recover_game 不用 request_id。业务写入都传 lease 和全局唯一 request_id。各工具的额外参数见下表。

| 工具 | 参数与核对 |
|---|---|
| start_game、resume_game | 传开局 `spec`，顶层和 `spec` 均不填 `id`。续玩传本令牌已暂停局的 `id`。记录 `id`、`instance_id`、`game_pid` 和 `turn`。 |
| write_notes | 传本次运行的 id、instance_id、text，全文替换。 |
| write_strategy | 传 id、instance_id、turn、text、steps，可附 reason。核实返回的 plan_id。 |
| 局内动作、close_game | 传 id、instance_id 和最新现场 turn。用 game_status 核实本局摘要，另读 status、state 验证进程号和回合。 |
| respond、窗口内的 close-city、rates、produce | 除局内参数外，还要从 dialog 重新取 dialog_id。即使窗口标题相同也先重读。 |
| recover_game | 持租约核对当前 id、instance_id 和现场 turn。仅为核对本凭据发出的未决写入附 resolve_request_id。 |

`read_game.fresh` 未确认为真、繁忙、断连、回合倒退或实例不符时不要根据旧画面派发。新开或重载后必须更新 `instance_id`。已确认退出可见 `running=false`，管道失联时 `running=null` 表示状态未确认。

start_game 的 spec 示例为 `{"tribe":"罗马","difficulty":"king","map_size":"large","civs":7,"barbarians":"restless","rules":"standard"}`。以主机支持的文明名称和参数为准。guide、rule 与 spec 并列。需要确认名称时使用 list_guides、list_rules。玩家不能使用外部导入的存档。

用 respond 选择当前真实选项，move 使用 state 返回的单位编号和相邻坐标，produce 使用城市编号和项目名称。用 end-turn 前核对尚未行动的单位和用户限制。观察到 game_over 后不要在主菜单继续回答。手动移交期间保持只读。

策略首行写「# 第 42 回合 · 本回合目标」，下设「## 这一回合的做法」「## 法则核对」。笔记记录文明、最近确认回合、长期目标、重要决策和下一步。

## 回合记录

1. 用 `server_info.turn_records=1` 核实支持自动存盘。玩家的 `game_status.session` 是精简摘要，不要求其重复该标记。检查开局、续玩或动作回执中的 `checkpoint.verified=true`、`turn` 和 `latest_save`。读请求不存盘，同一回合已存档时动作可能省略该回执。
2. 若有必须处理的窗口，先读 dialog，给 respond 等操作传 decision 说明本次选择。接着核对新回合及存盘。pending 时先核查现场，不得为补存盘重发动作。没有可验证的存盘证据时暂停并报告。
3. 例如 write_strategy 传 steps=["建城","选择生产","结束回合"]。每条动作附本次返回的 plan_id 和 step（从 1 开始）。改变计划时重新提交完整顺序，skipped、cancelled 分别列出上一版跳过和取消的步骤编号。新的运行实例重新规划。临时应答可以单独提供 decision。只写简短目标与公开依据，排除凭据和内部推理。
4. record_seq 是该局记录进度。record_error 表示记录待核实，保留原请求号并查验，不能据此认定游戏操作失败。确认收到原操作的 acknowledgement 不重复计算推进。

## 跨进程接续

玩家先用 `state(only="civ,cities,units")` 绑定己方对象。城市与单位的 `index` 和 `id` 都是当前实例的引用。用最新 `index` 传给动作的 `unit` 或 `city`，不能猜测编号。对话框选项的 `index` 只用于当页。未绑定时 `home`、`city_window.city` 可能为空，`active_unit` 可能为 -1。重载后重新获取引用，结合文明、名称、类型与位置确认对象，仍不唯一就停下。

用户要求暂停退出时，用 `close_game(status="paused")`，不要传 `keep_running=true` 或 `status="ended"`。分别核实 `saved`、`exited`、`restored`、`unlocked` 和 `latest_save`。只有同一令牌正常暂停、宿主记录仍一致的本局才能用 `resume_game` 读取。检查 `attached=false`、`loaded`、回合和新实例。T####.SAV 是回合开始时的存档，P####.SAV 可包含同回合后续变化。若同局仍在运行，按交接流程核查现场，不调用 `resume_game`。

## 动作回执

逐步核对局内动作回执中的 turn_before、turn_after、turn_advanced、action_applied、requires_response 和 pending_action。按实际回合差计数。字段缺失、为 null 或与现场冲突时先查 dialog 和 state，不盲目重发。

- effect 为 blocked 表示受阻，unchanged 表示未观察到变化，partial 表示部分生效，applied 表示已生效，unknown 表示尚未确认。另查 dispatched、raw_ok、raw_error 和 requires_response。动作可能已完成且仍需要处理下一个窗口。后读失败不能证明窗口已关。
- end-turn 的 acknowledgement=true 表示只确认上一轮已完成，ok=true 且 turn_advanced=false 不计新回合。若 turn_ended=false 且弹窗已处理，先取最新回合。到达目标立即停止推进。仅在确认仍需推进、画面正常且没有未决操作时继续。
- modal_open 可能发生在动作生效之后。先查看实际对话框或城市、税率窗口，再按屏幕处理。requires_response 提示检查交互，不授权自动点击。pending_action 只提示需要核对的动作，不是可重发队列。建城后查城市位置，移动后查单位和移动力，关闭城市后核对 city_window。遇到超时先核对现场，不自动重试。

## 断线、超时和接管

每个逻辑写操作在发出前生成并保存唯一 request_id，例如 UUID。编号限 1 至 96 位 ASCII 字母、数字、点、下划线、冒号或连字符。不要放入凭据。网关持久保留编号，即使玩家绑定在重启后丢失也不能复用该编号。遇到超时、回包丢失、duplicate_request 或 request_conflict，先停止写入，调用 read_game(request_id) 查 requested_write。running 等待，completed 核对 ok、动作效果与现场，unknown 或查不到时保留不确定结论。不得自动重发或换号重放。

重连先看 `read_game` 和 `list_games`。受限的 `read_game(request_id)` 只查本任务在当前局和实例登记的请求。无回执不证明未执行。用户接管时旧租约立即失效，等用户交回并授权后再 `claim`。核对 `recover_game` 的 `recovery_required`，即使 `ok=true` 也可能仍有未决请求。核查不会重发命令。只有 `pending_dialog=true` 时才按最新窗口编号处理恢复所需的应答。无法证明结果时保留暂停，报告未决编号和最后确认的现场。

接手同局用 `game_status` 与 `get_context(id)` 核实精简交接资料。`read_record(part="notes")` 仅限本局授权范围内已提交的最新笔记，`read_record(part="strategy",turn=...)` 仅限本局授权范围内已提交且不晚于当前回合的策略，均传本局 `id`。法则和攻略需要时另用 `read_rule`、`read_guide` 核对，注意资料库内容可能与本局版本不同。先核对 `dialog` 和 `state` 再决策。移交时写下当前回合、已执行的操作和下一步，交回租约后核对操作权。


## 分段执行

- 新段换用新的 client 和租约。先核实获准局号、回合及目标。活动局用 `recover_game` 验证原实例和进程，暂停局只用 `resume_game` 读取最新档，核对 `loaded`、`pause_verified`、新实例和决策序号。不可凭标题认领或擅自退回回合初始档。
- 接续后先读精简上下文、获准的笔记和最近计划，确认已执行和待处理步骤。用 `dialog` 和完整 `state()` 核对现场。旧引用、旧计划不可沿用，下一次普通行动前按剩余任务新写策略。每项行动带当前计划编号及步骤，处理临时窗口可以用 `decision` 和匹配的窗口编号。
- 以实际回合和任务预算为准。达到 `turn_limit` 或看到 `read_game.stopping=true` 时停止推进，核实已派发结果，只处理匹配的必要弹窗，复查完整局面并记录交接笔记。要求原地交接时保留游戏进程。要求暂停时核实存盘、退出、恢复和解锁，保留返回的最新档名，可能是同回合带后缀的 P 档。最后交回租约并再次核实无人持有。看不到明确结局时不报胜负。
