# 连接与操作

在代理的 MCP 设置中添加 Streamable HTTP 服务。默认本机地址为 http://127.0.0.1:4732/mcp，远端使用游戏主机可访问的局域网地址。观察页在同一地址的根路径。令牌使用客户端的密钥配置传入 Authorization Bearer 头。未配置时说明缺口，不在项目文件中写密钥。

## 后台应答

确认协议 6，游戏连接后检查 status 的 background=true。只在 via 为 game 或 windows 时应答。遇到 unsupported、desktop_unverified 或未知控件时暂停并报告。不要切到前台或用外部桌面工具补点。
遇到 `desktop_paused` 或 `status.desktop_paused=true` 时停止自动操作，保留回执。仅当 `read_game.desktop.phase=recheck` 且用户允许接续时，丢弃旧计划和租约，重新 `claim`，按当前局号和实例调用 `recover_game`。核实 `recovery_required=false`、进程和回合后再重新规划。切勿自行请求或确认切换。

复选框核对 checked，图标和双列表核对 selected。按 option 传行的 index，同名项先看 list。选择与确认分开，每步重新读 dialog_id。皇宫看 scene、palace_part 和 palace，奇观看 window，议会看 selected。一次只答一页。后读失败或效果未知先检查回执和最新局面，不能自动重发。

## 写入参数

先读 server_info、read_game 和目标工具 schema。用本次会话独有的 client 领取操作权，保管好 lease，续领和交回都要带它。名字相同无法续领或释放其他会话的租约。领取、交回和 recover_game 不用 request_id。下表中的业务写入都传 lease 和全局唯一 request_id，再按工具传这些参数。

| 工具 | 参数与核对 |
|---|---|
| start_game、resume_game、import_save | 开局传 spec，续玩传目标 id，导入传新 id 和 data。记录开局或续玩回执中的 id、instance_id、game_pid 和 turn。 |
| write_notes | 传本次运行的 id、instance_id、text，全文替换。 |
| write_strategy | 传 id、instance_id、turn、text、steps，可附 reason。保留上版并返回 plan_id。旧局省略结构化字段，沿用文本策略。 |
| events、局内动作、checkpoint、close_game | 传 id、instance_id 和最新现场 turn。用 game_status 的活动局信息与 state 里的 game_pid、turn 核实归属。events 会消费队列，不能用来恢复核查。 |
| respond、窗口内的 close-city、rates、produce | 除局内参数外，还要从 dialog 重新取 dialog_id。即使窗口标题相同也先重读。 |
| recover_exited | 传 id、instance_id，仅在确认本局已退出、获授权恢复时使用。核对 restored 和 unlocked，以 latest_save 为准。 |

read_game 是缓存。fresh 不为 true、busy、连接中断或实例不符时不能依赖旧画面派发。revision 对应租约，state_version 对应画面版本。新开或重载后必须更新 instance_id，即使局号和回合相同。已确认退出可见 running=false，管道失联时 running=null 表示状态未确认。

start_game 的 spec 示例为 `{"tribe":"罗马","difficulty":"king","map_size":"large","civs":7,"barbarians":"restless","rules":"standard"}`。以主机支持的文明名称和参数为准。guide、rule 与 spec 并列。原生存档先经资料库导入，再用 resume_game 指定生成的 id。

用 respond 选择当前真实选项，move 使用 state 返回的单位编号和相邻坐标，produce 使用城市编号和项目名称。用 end-turn 前核对尚未行动的单位和用户限制。观察到 game_over 后不要在主菜单继续回答。手动移交期间保持只读。

策略首行写「# 第 42 回合 · 本回合目标」，下设「## 这一回合的做法」「## 法则核对」。笔记记录文明、最近确认回合、长期目标、重要决策和下一步。

## 回合记录

1. 用 server_info.turn_records 和 game_status.session.turn_records 核实能力。值都为 1 时，开局、续玩或动作回执中的 checkpoint.verified=true 表示回合档已核实。核对实际 turn 和 latest_save。读请求不自动存盘。旧局仍在干净画面使用 checkpoint。
2. 若有必须处理的窗口，先读 dialog，给 respond 等操作传 decision 说明本次选择。之后核对新回合及存盘。pending 时先核查现场，不能把上一轮状态当成本回合基线。无未决操作、确已轮到玩家且所有窗口已关时可用 checkpoint 核查缺档。不得为补存盘重发动作。
3. 例如 write_strategy 传 steps=["建城","选择生产","结束回合"]。每条动作附本次返回的 plan_id 和 step（从 1 开始）。改变计划时重新提交完整顺序，skipped、cancelled 分别列出上一版跳过和取消的步骤编号。新的运行实例重新规划。临时应答可以单独提供 decision。只写简短目标与公开依据，排除凭据和内部推理。
4. record_seq 是该局记录进度。record_error 表示记录待核实，保留原请求号并查验，不能据此认定游戏操作失败。确认收到原操作的 acknowledgement 不重复计算推进。

## 跨进程接续

对局 id 用来选择存档。state 中城市和单位的 id 只在当前游戏现场内关联事件，加载后可能重新分配。不要拿实体 id 当命令参数。resume_game 后先核实返回的对局 id、attached、loaded 和回合。attached=true 仅表示接入现场。实际读档时核对 loaded 与最近确认的 latest_save。T####.SAV 是回合开始时的存档，P####.SAV 可包含同回合后续变化。暂停存盘时先确认 saved，再分别核实 exited、restored 和 unlocked。keep_running 保留进程和活动锁。重新调用 state(only="civ,cities,units")，按文明、城市名和位置、单位类型和位置等核对现场，用当前 index 执行命令。位置相同且无法区分的单位先查更多状态，仍不唯一就停止。历史 index 也不能直接复用。

## 动作回执

逐步核对局内动作回执中的 turn_before、turn_after、turn_advanced、action_applied、requires_response 和 pending_action。按实际回合差计数。字段缺失、为 null 或与现场冲突时先查 dialog 和 state，不盲目重发。

- effect 为 blocked 表示受阻，unchanged 表示未观察到变化，partial 表示部分生效，applied 表示已生效，unknown 表示尚未确认。另查 dispatched、raw_ok、raw_error 和 requires_response。动作可能已完成且仍需要处理下一个窗口。后读失败不能证明窗口已关。
- end-turn 的 acknowledgement=true 表示只确认上一轮已完成，ok=true 且 turn_advanced=false 不计新回合。若 turn_ended=false 且弹窗已处理，先取最新回合。到达目标立即停止推进。仅在确认仍需推进、画面正常且没有未决操作时继续。
- modal_open 可能发生在动作生效之后。先查看实际对话框或城市、税率窗口，再按屏幕处理。requires_response 提示检查交互，不授权自动点击。pending_action 只提示需要核对的动作，不是可重发队列。建城后查城市位置，移动后查单位和移动力，关闭城市后核对 city_window。遇到超时先核对现场，不自动重试。

## 断线、超时和接管

每个逻辑写操作在发出前生成并保存唯一 request_id，例如 UUID。编号限 1 至 96 位 ASCII 字母、数字、点、下划线、冒号或连字符。不要放入凭据。网关持久保存请求摘要，重启后原编号仍有效。遇到超时、回包丢失、duplicate_request 或 request_conflict，先停止写入，调用 read_game(request_id) 查 requested_write。running 等待，completed 核对 ok、动作效果与现场，unknown 或查不到时保留不确定结论。不得自动重发或换号重放。

重连先看 read_game 和 game_status()。用户接管时旧租约立即失效，等用户交回并授权再 claim。持有效租约时调用 recover_game(id,instance_id,lease,turn)，turn 用最新现场值，已退出或未进入游戏时省略。仅在确认无活动局且需核实空闲时传空 id，省略 instance_id 和 turn。开局、续局、存盘、策略、笔记或导入的结果未知时，附加 resolve_request_id=原操作编号。检查返回的 recovery_required。即使 ok=true，也可能仍有未决请求。核查不会重发命令。仅在 pending_dialog=true 时按最新窗口编号处理必要应答或关闭窗口。无法证明结果时保持暂停，报告未决编号和最后确认的现场，必要时交回操作权。

接续仍在运行的对局时，先以 get_context(id,compact=true) 核实精简交接内容，另读完整 get_context(id) 取得目标、攻略和法则。核对 read_record(part="notes") 与上一份 read_record(part="strategy",turn=...)，再查 dialog 和最新 state。确认交接信息与现场一致后再决策。交接时保留现场，写下当前回合、已执行的操作和下一步，release 后用 read_game 核对操作权。
