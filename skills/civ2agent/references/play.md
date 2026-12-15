# 连接与操作

在代理的 MCP 设置中添加 Streamable HTTP 服务。默认本机地址为 http://127.0.0.1:4732/mcp，远端使用游戏主机可访问的局域网地址。观察页在同一地址的根路径。令牌使用客户端的密钥配置传入 Authorization Bearer 头。未配置时说明缺口，不在项目文件中写密钥。

start_game 的 spec 示例为 `{"tribe":"罗马","difficulty":"king","map_size":"large","civs":7,"barbarians":"restless","rules":"standard"}`。以主机支持的文明名称和参数为准。guide、rule 与 spec 并列。原生存档先经资料库导入，再用 resume_game 指定生成的 id。

用 respond 选择当前真实选项，move 使用 state 返回的单位编号和相邻坐标，produce 使用城市编号和项目名称。用 end-turn 前核对尚未行动的单位和用户限制。观察到 game_over 后不要在主菜单继续回答。手动移交期间保持只读。

write_strategy 与 write_notes 都传 id、text、lease，全文替换。策略首行写「# 第 42 回合 · 本回合目标」，下设「## 这一回合的做法」「## 法则核对」。笔记记录文明、最近确认回合、长期目标、重要决策和下一步。

## 跨进程接续

对局 id 用来选择存档。state 中城市和单位的 id 只在当前游戏现场内关联事件，加载后可能重新分配。不要拿实体 id 当命令参数。resume_game 后先核实返回的对局 id、attached、loaded 和回合。attached=true 仅表示接入现场。实际读档时核对文件名。重新调用 state(only="civ,cities,units")，按文明、城市名和位置、单位类型和位置等核对现场，用当前 index 执行命令。位置相同且无法区分的单位先查更多状态，仍不唯一就停止。历史 index 也不能直接复用。

## 动作回执

end-turn、move、goto、found-city 和 close-city 的新回执提供 turn_before、turn_after、turn_advanced、action_applied、requires_response 和 pending_action。按实际回合差计数。字段缺失、为 null 或与现场冲突时先查 dialog 和 state，不盲目重发。

- end-turn 可能只确认上一轮已完成，ok=true 且 turn_advanced=false 不计新回合。若 turn_ended=false 且弹窗已处理，先取最新回合。到达目标立即停止推进。仅在确认仍需推进、画面正常且没有未决操作时继续。
- modal_open 可能发生在动作生效之后。先查看实际对话框或城市、税率窗口，再按屏幕处理。requires_response 提示检查交互，不授权自动点击。pending_action 只提示需要核对的动作，不是可重发队列。建城后查城市位置，移动后查单位和移动力，关闭城市后核对 city_window。遇到超时先核对现场，不自动重试。

## 断线、超时和接管

网关支持 request_id 时，每个带此参数的写操作使用新的唯一编号，例如本会话 client 附加递增序号。只用字母、数字、点、下划线、冒号或连字符，共 1 至 96 位。不要放入凭据。回包丢失、超时或 duplicate_request 时停止写入，调用 read_game(request_id) 查 requested_write。running 等待，completed 核对 ok、动作回执与现场，unknown 或查不到时保留不确定结论。网关仅在本次进程保留最近 512 个编号。任何情况都不要自动重发或换编号重放。

重连先看 read_game 和 game_status()。用户接管时旧租约立即失效，等用户交回并授权再以本会话身份 claim。持有效租约时调用 recover_game(id,lease)，已知现场回合可附 turn。若 recovery_required=true，必须先通过这一步才能继续写入。核实当前局、回合、年份、文明、城市、单位和窗口，未决弹窗先查 dialog。仅在已确认无活动局且需要核实空闲时用空 id。完成核对不会执行之前的命令，不能确定效果时停止并报告。

接续仍在运行的对局时，先以 get_context(id,compact=true) 核实精简交接内容，另读完整 get_context(id) 取得目标、攻略和法则。核对 read_record(part="notes") 与上一份 read_record(part="strategy",turn=...)，再查 dialog 和最新 state。确认交接信息与现场一致后再决策。交接时保留现场，写下当前回合、已执行的操作和下一步，release 后用 read_game 核对操作权。
