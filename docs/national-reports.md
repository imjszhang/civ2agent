# 玩家可见的全国报表与城市经营

`server_info.game_reports=2` 声明支持以下契约。连接还要核对协议 6、玩家视角 1、执行记录 v2 和 `lifecycle_receipts=1`。Windows DLL、CLI 和网关使用同一条 `civ2agent-v6-player1-reports2` 管道。部署前关闭活动游戏并成套更新。同一台主机上新旧网关不能通过同一条管道轮询游戏。

## 读取和保存

玩家在稳定单人回合调用 `state`，也可以仅取 `state(only="reports")`。Windows 本机的同等查询为 `python cli/civ2ctl.py state --only reports`。不增加操作报表的命令，也无需打开顾问窗口、抢焦点、发送鼠标消息或推进回合。

每份完整玩家局面都含 `reports`，固定四个键。普通构建返回如下内容。

```json
{"reports":{"score":null,"demographics":null,"finance":null,"city_management":null}}
```

各组独立放行。资源指纹、回合归属、单人模式、桌面安全、待处理动作和窗口条件须同时满足。未核验、计算失败或当前不可读时该组为 `null`，不沿用上次的数字。顾问、城市、税率窗口和其他阻挡画面均可能阻止读取。特殊场景和作弊计分未开放。空数组表示已知列表为空。已知的零必须保留。

未请求 `reports` 的分组查询、后台轮询和轻量控制检查跳过全国报表。完整观察、自动存档、暂停快照、重载核验与离线回放使用同一结构。原始记录在调用侧按版本保留。服务不记录玩家目标或策略，也不将不同存档自动拼成一局。新任务使用新归档，旧快照缺少必填组时拒绝作为新观察使用。

## 并行副本

每个独立槽位保留自己的进程、配置文件和原始可执行文件指纹。报表计算单独读取该槽的文件，核对槽名和配置名，只在内存副本中还原已知的互斥名及 INI 引用，再核对原版完整指纹与已审核的报表清单。模拟计算直接使用这份已校验的字节。磁盘文件和正在运行的副本不变。槽名不符、还原位置异常、其他字节有差异或缺少核准清单时，相关字段保持未知。

验证时用非正式槽位分别加载已核验存档的独立副本。比较同回合完整读取、分组读取、回合快照和暂停快照中的四组数据与原生核验样本，再检查正常存退、配置还原和锁释放。不能用三个空报表相等来证明采集可用。

## F9 分数

| 字段 | 游戏里的含义 |
| --- | --- |
| `total` | 当前总分，下限为零 |
| `people` | 人民项分数 |
| `technology` | 经核验的中文版“科技”一行的分数。不能据此推断科技数量 |
| `peace`、`pollution` | 和平加分和污染扣分，缺行时为 `null` |
| `barbarians` | 蛮族设置对应的加减分 |

目前只核验了标准计分面板。出现征服、飞船、未来科技等额外计分项时整组留空。游戏在绘制人口条时会刷新部分城市，刷新范围影响得分。按已核验的 622 像素窗口、七行头像、每行 29 与 28 交替的顺序执行，最后一个涉及的城市完整刷新。变更显示配置后须重新做独立比对。

## F11 人口统计

每行只有本方的整数 `value` 和界面给出的 `rank`，名次范围 1 到 7。保留原生并列和排序规则。协议不提供其他文明的名字、行值、排名表或计算过程。

| 字段 | 原生行 | 数值单位 |
| --- | --- | --- |
| `approval` | 支持率 | % |
| `population` | 人口 | 人 |
| `gnp` | 国民生产总值 | 千万 $ |
| `manufactured_goods` | 货物产量 | 百万吨 |
| `land_area` | 土地面积 | 百平方里 |
| `literacy` | 识字率 | % |
| `disease` | 疾病 | % |
| `pollution` | 污染 | 吨 |
| `life_expectancy` | 平均寿命 | 年 |
| `family_size_tenths` | 家庭人口 | 十分之一个儿童，例如 32 显示 3.2 |
| `military_service` | 服役时间 | 年 |
| `daily_income` | 日收入 | $/首都，沿用当前游戏标签 |
| `productivity` | 生产力 | 界面整数 |

原生报表刷新时的统计口径可能与此刻城市列表的合计不同。保留两份读数，避免通过改写城市产出去“校准”报表。

## F5 财政

| 字段 | 口径 |
| --- | --- |
| `income`、`science` | 本回合己方金币与科研合计 |
| `expense` | 本回合设施维护费合计 |
| `balance` | 收入减维护费，可为负，属于可见数值的派生量 |
| `turns_per_advance` | 整项科技的研究周期。当前研究的剩余回合需另行判断 |
| `cities[]` | 按己方城市顺序记录 `x,y,disorder,gold,science`。用坐标关联城市，允许同名。暴动时两列均为空 |
| `maintenance[]` | 每项已建设施的 `name,count,cost`。金额为该类合计，保留免费设施 |

设施维护依据当前游戏的收费规则，不能由总收入反推。科研为零时也保留原生界面上的周期读数。财政组与 F6 进度独立，启用其中一个不会解锁另一个的字段。

## 城市经营

`city_management` 为 `null` 或 `{turn,cities}`。无城且可读时返回空列表。每次观察以当前己方城市顺序、坐标和规模核对。城市重名或读档后编号变化均不影响关联。每行只含 `x,y,size` 和下列可空字段。

| 清单组 | 字段 | 对应原生城市页 |
| --- | --- | --- |
| `economy` | `economy` | 粮食 `food`，需求 `food_consumed`，余缺 `food_surplus`。缺粮时左列只画出已有的粮食，需求包含短缺数。盾产出 `shields`、支援 `support_shields`、净盾 `net_shields`。贸易 `trade`、腐败 `corruption`、有效贸易 `effective_trade`。税收 `tax`、奢侈 `luxuries`、科研 `science` 和暴动 `disorder`。 |
| `citizens` | `citizens` | `happy,content,unhappy,very_unhappy,entertainers,taxmen,scientists` 互斥，合计等于规模。 |
| `stocks` | `grain`、`production` | `{icons,full}`。空框为 0。满框或图标挤叠时不给精确数量，不公开溢出量、容量、隐藏进度或推算剩余回合。特殊生产项目可为空。 |
| `worked` | `worked_tiles`、`unworked_tiles` | 本方已探索的城市区域。工作格给 `x,y,center,food,shields,trade`，包括中心。未工作格仅给 `x,y,outlined`，画框不保证能分配。没有候选产出、隐藏单位、归属或阻挡原因。 |
| `wonders` | `wonders` | 本城列表所列奇观名，含已过期的奇观。设施仍用 `cities[].improvement_names`。 |

用同一次观察的城市页数值相减得到粮食余缺、净盾、有效贸易。暴动时保留城市页读数，实际财政看 F5，不能据此累加实收。另有粮食运输标注、口径尚未核实时，整行的 `economy` 为空。打开城市页可能重算工人和产出，城市页、F1 的 `output` 和 F5 的 `finance` 保留各自读数。每城都从同一原始局面独立计算，绝不将一城刷新结果传到下一城。所有城市合用一次 3 秒计算预算，超时整组为空。

## 隔离计算与构建

F9、F11 和城市的原生窗口可能重算游戏中的城市状态。DLL 在内存中为每张表单独创建短时 32 位计算环境，固定使用已审核安装文件中的报表指令。只按需读取计算所需字节，写入落在私有副本中。没有把游戏的可写内存映射给计算环境。界面绘制、Windows API 和用户指定的入口均不开放。F11 让游戏自己的算法计算本方名次，只取本方最终的数值和名次。每张表的计算预算为 3 秒。异常、越界、超时或计分不完整时放弃该组。F5 读取本方可见列及游戏提供的设施费率和科研成本，无需额外的计算依赖。

1. 使用隔离副本，在打开任何顾问画面前保留相同输入的原始存档。每张原生页面使用独立副本，记录年份、回合、显示选项、全部分页、单位、原值与截图摘要。比较测试须覆盖前期无城、多城、暴动、科研为零、维护费为零及同名城市。
2. 按[证据清单](../protocol.md#生成报告证据清单)独立放行 `score`、`demographics`、`finance` 和各城市组。每个键对应清单同目录的 `<清单文件名>.<组名>`。保留原有四个资源指纹和已经批准的其他组。清单、存档、游戏本体和截图留在仓库外。更换显示环境、游戏文件或模组后重新审核。
3. 启用 F9、F11 或任一城市经营组时，从 [Unicorn 2.1.4 发行文件](https://pypi.org/project/unicorn/2.1.4/#files) 选取 `unicorn-2.1.4-cp37-abi3-win32.whl`，SHA-256 必须为 `9be89e69be5e2631299f39a7fb8e47b8d3bfaa70ae746e9c4c5f9476a2df9778`。用下列命令在干净目录验证并解包。构建还会核对静态库和整组 C 头文件。默认构建不需要该依赖。不要把依赖或生成的游戏 DLL 放入客户端 npm 包。

```powershell
$ErrorActionPreference = 'Stop'
$wheel = (Resolve-Path '.\unicorn-2.1.4-cp37-abi3-win32.whl').Path
if ((Get-FileHash -Algorithm SHA256 $wheel).Hash.ToLowerInvariant() -ne '9be89e69be5e2631299f39a7fb8e47b8d3bfaa70ae746e9c4c5f9476a2df9778') {
    throw 'Unexpected report CPU package'
}
$deps = Join-Path $env:LOCALAPPDATA 'civ2agent-evidence\deps-2.1.4'
if (Test-Path -LiteralPath $deps) { throw 'Use an empty dependency directory' }
python -m zipfile -e $wheel $deps
if ($LASTEXITCODE) { throw 'Extraction failed' }
$cpu = Join-Path $deps 'unicorn'
$profile = Join-Path $env:LOCALAPPDATA 'civ2agent-evidence\profile.txt'
cmake -S . -B build -A Win32 "-DCIV2_REPORT_PROFILE:FILEPATH=$profile" "-DCIV2_REPORT_CPU:PATH=$cpu"
if ($LASTEXITCODE) { throw 'Configuration failed' }
cmake --build build --config Release
if ($LASTEXITCODE) { throw 'Build failed' }
ctest --test-dir build -C Release --output-on-failure
```

部署前在隔离主机验证。连续三次全量读取和按组读取必须完全一致。核对原生数值、名次、逐城明细、维护费和派生项，并对比启用前后的全部既有玩家字段。除传输数据和进程标识外不可出现变化。再核对自动快照、暂停快照和离线回放。原生开窗副本与无动作副本分开，任何中断单列留证。
