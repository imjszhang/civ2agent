# 连接与操作

在代理的 MCP 设置中添加 Streamable HTTP 服务。默认本机地址为 http://127.0.0.1:4732/mcp，远端使用游戏主机可访问的局域网地址。观察页在同一地址的根路径。令牌使用客户端的密钥配置传入 Authorization Bearer 头。未配置时说明缺口，不在项目文件中写密钥。

start_game 的 spec 示例为 `{"tribe":"罗马","difficulty":"king","map_size":"large","civs":7,"barbarians":"restless","rules":"standard"}`。以主机支持的文明名称和参数为准。guide、rule 与 spec 并列。原生存档先经资料库导入，再用 resume_game 指定生成的 id。

用 respond 选择当前真实选项，move 使用 state 返回的单位编号和相邻坐标，produce 使用城市编号和项目名称。用 end-turn 前核对尚未行动的单位和用户限制。观察到 game_over 后不要在主菜单继续回答。手动移交期间保持只读。

write_strategy 与 write_notes 都传 id、text、lease，全文替换。策略首行写「# 第 42 回合 · 本回合目标」，下设「## 这一回合的做法」「## 法则核对」。笔记记录文明、最近确认回合、长期目标、重要决策和下一步。

仅主机本地且用户选择直接 CLI、无其他控制者时使用。通过安装在 PATH 的脚本或用户给出的绝对路径运行 python civ2ctl.py tools、python civ2session.py --help、python civ2library.py --help。用 civ2session.py new --spec 文件 或 resume 对局目录、checkpoint、close 管理对局，civ2ctl.py state、dialog、respond --text 选项、end-turn 逐步操作。资料命令从标准输入读 JSON。直接 CLI 不具备网关交接保障，出现占用即停。
