# 连接与操作

下文均为玩家程序的职责。每段打开一个真实 MCP 会话，本段内的各次模型调用仅用于决策。可信程序为本段单独签发短期凭据，向实际网关发送带 Bearer 的 HEAD /mcp，必须返回 204 和 X-Civ2-Access 为 player。不要将凭据放入报告、提示词、网址或任务记录。

通过同一玩家连接读取 server_info。核实 access=player、protocol=6、player_view=1、execution_records=2、lifecycle_receipts=1、game_reports=2、lease_timing=1、record_mode 与本段授权一致，并核对工具列表。检查 read_game、list_games 和 game_status。不可跨局接管。持有写租约时，read_game 提供 lease_remaining_ms 及 grant_remaining_ms。按较短者预留收尾时间，只读查询不会续租。

## 局面与可见性

- `read_game` 是受限状态摘要。用 `read_game` 或 `game_status` 核对局号与实例，用 `status` 和 `state` 核对 `player_view=1`、进程号和回合，用 `dialog` 读取窗口。分组调用 `state(only="civ,cities,units")` 不返回未请求的分组。缺少字段或 `null` 都不能按 0 处理。`[]` 仅表示在该次观察范围内没有项目。
- 要求逐回合控制时先核实 `server_info.turn_controls=1`，再对完整 `state` 核实 `turn_controls.wait_at_turn_end=true`。缺失、未知或关闭均不能当作等待已启用。不要代改偏好。
- `state.turn_controls.revolt=true` 才可用 `revolt` 打开王国革命菜单。确认和新政府只按当时窗口另答。无政府期可能跨多个回合，不重发。游戏要求税率时单独处理，重新读政体和经济。
- `order(home)` 只在另一座本方城市内设定单位归属。`order(disband)` 请求解散当前单位，若有确认需另答。归属看单位 home，解散核对同一单位是否仍在，窗口打开本身不算成功。
- 仅在当前城市报告可核验时用 `labor(city,x,y,assignment)`。entertain 撤下非市心工作格，work 把一名娱乐人员放回可尝试的非重叠格。变化后重读工作格、粮食、市民和净盾，数据缺失时不推断。收到已核验的 labor_blocked 时按最新局面重判该城，不重发上一步或原计划。未确认结果必须停下。
- `state(only="units,turn_controls")` 的 `turn_controls.commands` 仅反映本次 `active_unit` 已选中时的单位命令菜单。`null` 无法证明命令可用。`order` 和 `found-city` 要求先选中目标，核实同一行 `enabled=true` 和 `action`，建城对应 `found_city`，其他值对应 `order` 参数，`action=null` 没有受支持的映射。选中其他目标须单独 `activate` 后再读，这可能唤醒单位或中断工作。不要为枚举菜单逐个激活单位。不要把建要塞当作设防、建筑铁路当作铺路、加入城市当作建城，也不要把 `skip` 当作全局 `end-turn`。
- `cities[].size` 表示城市规模，合计仍是规模。`building_name` 是当前生产项。`output` 中的 `food`、`shields`、`trade` 是本回合三项产出。`improvement_names` 只列已建设施。旧的顶层城市 `food`、`shields` 和 `improvements` 为空，不推断库存、进度、已建奇观或维护费。
- `civ.tech_names` 与 `civ.techs` 逐项对应，保留同名项。`research_name` 是当前研究。仅当 `beakers` 和 `research_cost` 同时有效时才报告精确进度。产出、设施、科技名、进度与下列三张报表默认关闭，需由主机独立核实原生界面并启用。遇到弹窗或不稳定时点仍可能为空。不要为获取报告主动改变局面。
- 完整 `state` 或 `state(only="reports")` 提供 `reports`。F9 `score` 是总分和分项，`technology` 是界面上的得分。F11 `demographics` 给出本方 13 项的 `value` 和 `rank`，`family_size_tenths` 除以 10 得儿童数。不要据此还原对手数据。
- F5 `finance` 按坐标关联己方城市。暴动城市的金币和科研可能留空。`balance` 为收入减设施维护费，`turns_per_advance` 对应完整一项科技所需回合。各组独立可空，无需打开报表窗口。
- `city_management` 按当前回合、己方城市顺序和坐标、规模匹配。城市页的 `food_surplus`、`net_shields` 可为负。`support_shields` 为实际支援耗盾。有效贸易扣除了腐败。F1 和 F5 与城市页可因刷新而不同，暴动时实收以 F5 为准。未知留空，禁用单位数猜支援。库存图标可能不可数，未工作格不保证可分配。
- 地图只含已探索格。`t=null` 表示不能确认当前地形，`f` 可能保留改造记忆。不要根据单个位推断特产、城市或基地。外城 `size` 是上次所见规模，名称、所属文明都可能未知。外方单位每格至多一个可确认图标，不能推断数量、命令、自动状态、血量或城内驻军。外交部情报报告仅有标题和关闭选项。使馆不自动提供外方资料。
- 只对同一回合、同一视角、同一口径的观察求和，注明推算和覆盖范围。

## 后台应答

确认 `status.background=true`、`desktop_paused=false`。只在 `via=game` 或 `via=windows` 且目标可确认时应答。文件路径只能由主机存读档流程处理。遇到 `unsupported`、`desktop_unverified`、未知控件或桌面暂停，停止自动操作并保留回执。不要自行请求或确认桌面切换。桌面暂停期间，`read_game` 只给暂停和阶段信息，不返回原局面或回执。仅在本机完成交还核查、`read_game.desktop.phase=recheck` 且用户允许接续时，丢弃旧计划和租约，重新领取，按当前实例调用 `recover_game`，核实 `recovery_required=false`、进程和回合后重新规划。

复选框核对 checked，图标和双列表核对 selected。按 option 传行的 index，同名项先看 list。选择与确认分开，每步重新读 dialog_id。皇宫看 scene、palace_part 和 palace，奇观看 window，议会看 selected。一次只答一页。后读失败或效果未知先检查回执和最新局面，不能自动重发。

## 写入参数

先读 server_info、read_game 和目标工具 schema。用本次会话独有的 client 领取操作权，保管好 lease，续领和交回都要带它。名字相同无法续领或释放其他会话的租约。领取、交回和 recover_game 不用 request_id。业务写入都传 lease 和全局唯一 request_id。各工具的额外参数见下表。

| 工具 | 参数与核对 |
|---|---|
| start_game、resume_game | 传开局 `spec`，顶层和 `spec` 均不填 `id`。续玩传本令牌已暂停局的 `id`。记录 `id`、`instance_id`、`game_pid` 和 `turn`。 |
| 局内动作、close_game | 传 id、instance_id 和最新现场 turn。用 game_status 核实本局摘要，另读 status、state 验证进程号和回合。 |
| respond、窗口内的 close-city、rates、produce | 除局内参数外，还要从 dialog 重新取 dialog_id。即使窗口标题相同也先重读。 |
| recover_game | 持租约核对当前 id、instance_id 和现场 turn。返回的局部 state 可省略 reports，接续前另读完整 state。仅为核对本凭据发出的未决写入附 resolve_request_id。 |

`read_game.fresh` 未确认为真、繁忙、断连、回合倒退或实例不符时不要根据旧画面派发。新开或重载后必须更新 `instance_id`。已确认退出可见 `running=false`，管道失联时 `running=null` 表示状态未确认。

start_game 的 spec 示例为 `{"tribe":"罗马","difficulty":"king","map_size":"large","civs":7,"barbarians":"restless","rules":"standard"}`。以主机支持的文明名称和参数为准。玩家不能使用外部导入的存档。

用 respond 选择当前真实选项，move 使用 state 返回的单位编号和相邻坐标，produce 使用城市编号和项目名称。用 end-turn 前核对尚未行动的单位和用户限制。观察到 game_over 后不要在主菜单继续回答。手动移交期间保持只读。

## 回合记录

1. 在 managed 模式下先在 Mac 记录决定。可信端登记唯一编号、操作名、参数、局号、实例和回合。每次实际答复都须新登记。只用本次确认的编号和原样参数直接调用游戏工具。generic 模式由可信端明确授予，独立生成唯一编号。
2. 必须应答的窗口用 dialog 读取最新编号和可见选项。根据最新回合处理。核对新回合的 checkpoint.verified、turn 和回合档。pending 时先核实窗口，不能为补存盘重发原操作。每回合读取完整 state。
3. record_seq 是主机执行进度。遇到 record_error 立即停写并核对原请求。通过 arrival 核对推进，通过独立存盘回执核对保存。
4. 同回合或跨回合都可能换页。先读 dialog，窗口操作必须属于当前 window_actions。只处理当前最上层窗口，权限为空时不得代选。若可信端核验登记明确返回 stale_dialog、registered=false 和 dispatched=false，停止旧计划，重新观察并独立决策。禁止沿用旧编号、旧选项或重发 end-turn。若登记已消费，须由可信客户端核实原请求在游戏派发前被拒绝，且网关回执与同步后的两条 v2 记录相符，才能废弃旧答复并重新观察。CLI 检查或游戏线程进入动作处理前的拒绝，均须由可信端核发 expired_dialog_id。仅凭 stale_dialog、dispatched=false 或事后无窗不能恢复。回执缺失、权限变化或登记后结果不明时停写查证。
- 同一回合出现相同内容的游戏弹窗时，可信程序仅在应答完整生效、返回的 `replaced_dialog_id` 对应原目标且独立观察核实新目标后处理下一步。每次由当前局面重新决定选项。单纯刷新、改换选项表示法或收到新版本号不能用于重发。

   对于同回合已派发、效果未知的动作，游戏可能在应答前自行换窗。仅在可信端重新核对原授权、回合、最新窗口和执行记录后，才可依据新的 `window_actions` 独立决策。旧决定作废。确认成功只证明应答生效，原动作仍记为未知。没有明确权限的窗口、无窗或回合不符都须停写。撤权后普通玩家不能借保全权限答题。
5. 已派发的动作若回执为 unchanged，不得换号再次确认相同内容。按最新观察核实是否有新阶段。科研选中与确认分开核验。未知结果先停写查证。
6. 窗口自行消失后，若 checkpoint_pending 仍为真，可信执行器核实原授权、原推进回执、同一实例和无窗局面后，才可调用一次受限的 settle_checkpoint。核对原请求号、回合、verified 和回合档，再重读完整局面。它不能替代一般存盘、获取新授权或补发上一步。观察始终只读。

## 跨进程接续

玩家先用 `state(only="civ,cities,units")` 绑定己方对象。城市与单位的 `index` 和 `id` 都是当前实例的引用。用最新 `index` 传给动作的 `unit` 或 `city`，不能猜测编号。对话框选项的 `index` 只用于当页。未绑定时 `home`、`city_window.city` 可能为空，`active_unit` 可能为 -1。重载后重新获取引用，结合文明、名称、类型与位置确认对象，仍不唯一就停下。

用户要求暂停退出时，用 `close_game(status="paused")`，不要传 `keep_running=true` 或 `status="ended"`。分别核实 `saved`、`exited`、`restored`、`unlocked` 和 `latest_save`。只有同一令牌正常暂停、宿主记录仍一致的本局才能用 `resume_game` 读取。检查 `attached=false`、`loaded`、回合和新实例。T####.SAV 是回合开始时的存档，P####.SAV 可包含同回合后续变化。若同局仍在运行，按交接流程核查现场，不调用 `resume_game`。

## 动作回执

逐步核对局内动作回执中的 turn_before、turn_after、turn_advanced、action_applied、requires_response 和 pending_action。按实际回合差计数。字段缺失、为 null 或与现场冲突时先查 dialog 和 state，不盲目重发。

- effect 为 blocked 表示受阻，unchanged 表示未观察到变化，partial 表示部分生效，applied 表示已生效，unknown 表示尚未确认。另查 dispatched、raw_ok、raw_error 和 requires_response。动作可能已完成且仍需要处理下一个窗口。后读失败不能证明窗口已关。
- 每回合只发一次 end-turn。可信端须核实 turn_progress=1。原窗口自行消失时，原受管授权下的 waiting_turn_request 只允许限次重读。turn_candidate 允许可信端调用 confirm_turn 核对原请求。单独同步到达记录后重新读局面和持有者，按新窗口重新决策或清屏补存。模型不能自行请求核验，禁用旧答复或重发结束回合。到达目标立即停止推进。
- modal_open 可能发生在动作生效之后。先查看实际对话框或城市、税率窗口，再按屏幕处理。requires_response 提示检查交互，不授权自动点击。pending_action 只提示需要核对的动作，不是可重发队列。建城后查城市位置，移动后查单位和移动力，关闭城市后核对 city_window。改产确认后，即使 modal 为 false，城市窗口也可能仍开着。核对当前本方城市引用和 window_actions，使用新读到的 dialog_id。遇到超时先核对现场，不自动重试。

## 断线、超时和接管

每个逻辑写操作在发出前生成并保存唯一 request_id，例如 UUID。编号限 1 至 96 位 ASCII 字母、数字、点、下划线、冒号或连字符。不要放入凭据。网关持久保留编号，即使玩家绑定在重启后丢失也不能复用该编号。遇到超时、回包丢失、duplicate_request 或 request_conflict，先停止写入，调用 read_game(request_id) 查 requested_write。running 等待，completed 核对 ok、动作效果与现场，unknown 或查不到时保留不确定结论。不得自动重发或换号重放。

重连先看 `read_game` 和 `list_games`。受限的 `read_game(request_id)` 只查本任务在当前局和实例登记的请求。无回执不证明未执行。用户接管时旧租约立即失效，等用户交回并授权后再 `claim`。核对 `recover_game` 的 `recovery_required`，即使 `ok=true` 也可能仍有未决请求。核查不会重发命令。只有 `pending_dialog=true` 时才按最新窗口编号处理恢复所需的应答。无法证明结果时保留暂停，报告未决编号和最后确认的现场。

## 分段执行

每段使用独立 client 和新租约。若为原地轮换，核对原实例、进程和回合后 claim 并 recover_game。暂停后只用 resume_game(id)，核对 loaded、pause_verified、record_seq、attached=false 和新实例。重新读取 game_status、dialog 和完整 state，刷新引用。受管玩家从本地取得上段记忆并按最新局面重新计划。结束时核对执行流水、未决项及归档。release 后再次检查 read_game，确认 busy=false 且 holder 和 source 均为空。
