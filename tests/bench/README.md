# 合成归档同步基准

全部数据在临时目录里生成。脚本只在 `127.0.0.1` 随机端口提供两个打包接口，调用所选代码版本的 `dashboard/src/pack.ts` 和 `cli/civ2lifecycle.py` 的 `sync`。不启动游戏、模型、MCP 或正式服务，不使用玩家资料。需要 POSIX、Python 3.14、Node 和项目已安装的 `dashboard/node_modules`。

见[单机对照结果](RESULTS.md)、[Windows 与 Mac 跨机压测](PAIRED.md)和 [T100 故障模拟与增量存储对照](T100.md)。以下命令仅复现最初的单机基准，每档测 10 次普通同步。跨机压测单独使用隔离的 Windows 归档路由和 Mac 客户端。

## 重跑

从仓库根目录执行。这里固定用改动前的 `a6e0fa6`，也可以换成其他本地提交。两个版本共用当前的基准脚本和本机依赖，输出留在 `$BASE`，不修改仓库历史。

```sh
BASE="$(mktemp -d)"
git archive a6e0fa6 | tar -x -C "$BASE"
ln -s "$PWD/dashboard/node_modules" "$BASE/dashboard/node_modules"
python3.14 -B -m unittest discover -s tests/bench -p 'test_*.py'
python3.14 -B tests/bench/sync_bench.py --records 10 --repo "$BASE" > "$BASE/old.json"
python3.14 -B tests/bench/sync_bench.py --records 10 --compare "$BASE/old.json" > "$BASE/new.json"
python3.14 -B tests/bench/sync_bench.py --records 10 --actions 800 --uncached --compare "$BASE/old.json" > "$BASE/full-new.json"
python3.14 -B -c 'import json,sys;print(json.load(open(sys.argv[1]))["comparison"])' "$BASE/new.json"
```

短基准分别从 T6 的 20 个动作、T101 的 400 和 800 个动作开始。每档新建客户端目录及服务进程，依次执行首次全量同步、多次各自新增动作的 `record`、推进一回合的 `checkpoint`、写入暂停记录的全量 `final`。每次核对回执，并绕过缓存从磁盘重新校验归档、逐文件比对源字节。最后再调一次 `verify`。可用 `--actions 800` 只测最后一档，`--records` 调整每档样本数（默认 5），`--uncached` 让当前版本走全量路径。对比要求两边对应档位和样本数匹配，逐次核对归档摘要。

## 客户端和执行记录写入

加上 `--client` 后，走所选版本的 `createClient().sync()`，包含它启动的系统 `python3` 进程与管道通信。该模式只能观察客户端总耗时和服务端打包耗时。用相同选项对比两版，避免把不同入口的时间混在一起。

`record_bench.py` 另测 T101 已有 800 个动作时，重新加锁、全检当前执行链、同锁追加一对意图和结果并释放。保留原子替换和刷盘，每次恢复相同起点，预热 1 次后计时，计时外从磁盘重建并核对执行链。`append_validation_ms` 已计入 `append_ms`。

```sh
python3.14 -B tests/bench/sync_bench.py --client --actions 800 --records 10 --repo "$BASE" > "$BASE/client-old.json"
python3.14 -B tests/bench/sync_bench.py --client --actions 800 --records 10 --compare "$BASE/client-old.json" > "$BASE/client-new.json"
python3.14 -B tests/bench/record_bench.py --records 10 --repo "$BASE" > "$BASE/writer-old.json"
python3.14 -B tests/bench/record_bench.py --records 10 --compare "$BASE/writer-old.json" > "$BASE/writer-new.json"
```

## 全程回放

可选的长基准从 T1 空历史开始，每 8 个动作包含 7 次 `record` 和 1 次 `checkpoint`。800 个动作走到 T101，加上首尾全量共 802 次同步。过程核对每次回执、传输模式和请求次数，只在首尾额外独立重读和逐字节比对，最终再做 `verify`。对比核对动作、回合、阶段、源字节数和首尾归档摘要。临时目录将保留全部版本直到本次命令结束，建议预留数 GB 空间。小规模检查可将 800 换成 8 的倍数。

```sh
python3.14 -B tests/bench/sync_bench.py --repo "$BASE" --replay 800 > "$BASE/replay-old.json"
python3.14 -B tests/bench/sync_bench.py --replay 800 --compare "$BASE/replay-old.json" > "$BASE/replay-new.json"
```

## 读数

- `wall_ms` 只计一次 `sync` 的墙钟时间，包含本地 HTTP 和持久化，排除生成合成数据、启动进程、额外重读和最终额外复验。冷启动指本档第一次同步，未清空系统磁盘缓存。短基准 `record` 给中位数、最小和最大值，`hot_samples` 列出原始样本，其余阶段每档各一次。
- `pack_ms` 在 Node 侧测量，已包含在 `fetch_ms`，不要重复相加。Python 分项扣除已记录的嵌套函数时间，`residual_ms` 是其余开销。旧版 `_inspect_ms` 对应新版 `_inspect_prefix_ms` 加外层 `_inspect_ms`。
- `body_bytes` 包括请求体和响应体，排除 HTTP 头。长基准 `replay.sync_ms` 和 `replay.body_bytes` 包含首尾两次全量，`replay.hot_ms` 只算中间的热同步。`comparison` 的时间倍数用旧时间除以新时间，字节降幅以旧版为分母。
- 每个合成存档有 16 KiB 可复现的高熵数据及 80 KiB 零填充。每个回合生成公开结构快照、受管执行链和日志。压缩率、机器负载和文件系统会影响读数。此基准只度量同步路径，无法据此外推真实局的模型、网络或游戏等待时间。
