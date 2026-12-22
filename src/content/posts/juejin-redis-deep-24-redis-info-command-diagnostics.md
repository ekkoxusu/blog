---
title: "Info 指令：诊断 Redis 运行状态的主要工具"
published: 2023-11-22
description: "梳理 Redis Info 指令的九大信息块，并讲解如何读取 QPS、客户端连接数、内存占用与复制积压缓冲区等关键指标，用来自查和定位运行问题。"
tags: ["Redis", "Info 指令", "性能诊断", "主从复制", "运维监控"]
category: "Redis"
draft: false
---
线上系统一旦出现抖动、延迟上升，或者内存告警、主从同步异常，第一步通常都是确认实例的运行状态。Redis 提供的 `info` 指令就是这项工作的起点：它把服务端内部运行时的小指标集中输出，覆盖连接、内存、持久化、复制等多个维度，基本能回答“现在实例健康吗”这类问题。

## Info 的九个信息块

`info` 的输出内容很多，按用途划分为九块：

| 信息块 | 含义 |
| --- | --- |
| Server | 服务器运行的环境参数 |
| Clients | 客户端连接相关信息 |
| Memory | 服务器运行内存统计数据 |
| Persistence | 持久化信息 |
| Stats | 通用统计数据 |
| Replication | 主从复制相关信息 |
| CPU | CPU 使用情况 |
| Cluster | 集群信息 |
| KeySpace | 键值对统计数量信息 |

调用时既可以取全量，也可以按需要只取其中一块，避免输出太长而难以查看：

```
# 获取所有信息
> info
# 获取内存相关信息
> info memory
# 获取复制相关信息
> info replication
```

每个信息块下的参数都很密集，下面挑选几个最常用、最关键、也能直接对应到线上判断的指标来讲。想了解完整参数列表，可以查阅 [Redis 官网文档](https://redis.io/commands/info)。

## 每秒执行了多少条指令

![图 01](/images/juejin/redis/juejin-redis-deep-24-redis-info-command-diagnostics-01.png)

这个指标位于 Stats 块，执行 `info stats` 就能看到：

```
# ops_per_sec: operations per second，也就是每秒操作数
> redis-cli info stats |grep ops
instantaneous_ops_per_sec:789
```

![图 02](/images/juejin/redis/juejin-redis-deep-24-redis-info-command-diagnostics-02.png)

示例中的值为 789，含义是所有客户端加起来每秒向服务端发送并执行了 789 条指令。单实例在极限状态下可以支撑约 10 万次/秒的指令执行，此时 CPU 基本已被完全占满。

如果 QPS 明显偏高，一个常用的排查手段是用 `monitor` 实时抓取命令流，观察到底是哪些 key 被高频访问，再回到业务侧做优化以减少不必要的 IO。需要注意，`monitor` 会把服务器实际执行的每条指令都打印出来，输出量极大，因此通常执行后立刻 `ctrl+c` 中断：

```
> redis-cli monitor
```

## 当前连了多少客户端

这部分在 Clients 块，用 `info clients` 获取：

```
> redis-cli info clients
# Clients
connected_clients:124  # 这个就是正在连接的客户端数量
client_longest_output_list:0
client_biggest_input_buf:0
blocked_clients:0
```

`connected_clients` 是正在保持连接的客户端数量。这个结果看似普通，但能帮助发现预期之外的连接，例如某个服务漏关连接池、或有未授权的客户端接入。如果这个数字明显偏离预期，可以进一步用 `client list` 列出所有连接的来源地址，定位问题源头。

还有一个容易被忽略但很重要的参数叫 `rejected_connections`，它统计的是因为超过最大连接数限制而被拒绝的客户端连接次数：

```
> redis-cli info stats |grep reject
rejected_connections:0
```

如果这个计数持续增长并且数值不小，说明当前的 `maxclients` 设置过低，连接需求已经没有被满足，需要结合业务连接模型调整该参数或拆分实例。

## 内存到底用了多少

![图 03](/images/juejin/redis/juejin-redis-deep-24-redis-info-command-diagnostics-03.png)

内存相关的指标都在 Memory 块，可以用 `info memory` 配合过滤查看最关键的几行：

```
> redis-cli info memory | grep used | grep human
used_memory_human:827.46K # 内存分配器 (jemalloc) 从操作系统分配的内存总量
used_memory_rss_human:3.61M  # 操作系统看到的内存占用 ,top 命令看到的内存
used_memory_peak_human:829.41K  # Redis 内存消耗的峰值
used_memory_lua_human:37.00K # lua 脚本引擎占用的内存大小
```

这几个字段的表达方式需要区分清楚：`used_memory` 是分配器视角下 Redis 已经占用的内存总量，`used_memory_rss` 是操作系统实际看到的内存占用，也就是 `top` 命令中显示的值，二者之间存在内存碎片等差异；`used_memory_peak` 记录历史峰值，用于判断当前水平是否异常接近曾经的高点；`used_memory_lua` 则是 Lua 脚本引擎自身的开销。

当单个 Redis 实例的内存占用已经很大，而业务层面又难以继续压缩时，比较现实做法是进行集群化拆分，把数据与压力分布到多个实例上，而不是继续增加单机内存。

## 复制积压缓冲区大小

这部分属于 Replication 块，可以通过 `info replication` 查看：

```
> redis-cli info replication |grep backlog
repl_backlog_active:0
repl_backlog_size:1048576  # 这个就是积压缓冲区大小
repl_backlog_first_byte_offset:0
repl_backlog_histlen:0
```

`repl_backlog_size` 表示复制积压缓冲区的大小，这个参数会直接影响主从复制的效率。场景是这样的：从库因为网络原因与主库短暂断开，网络恢复后重新连上主库，在这段中断时间内主库上发生的所有写指令，都会被放进积压缓冲区保存，从库随后就可以借助缓冲区把断链期间丢掉的部分补齐，完成增量恢复，而不必走昂贵的全量同步。

缓冲区采用环形结构，写满之后新写入会覆盖旧数据。如果从库断链时间过长，或者缓冲区容量设置得太小，那么中断期间的部分指令已经被覆盖，从库就无法通过缓冲区恢复，只能退化为全量同步，这对 CPU 和网络资源都是不小的消耗。

另外，多个从库同时复制时，积压缓冲区是共享的，并不会因为从库数量增加而线性膨胀，因此它的容量基本上由写入频率决定即可。实例写请求密集，就把缓冲区调大一些，几十 MB 大致够用；写入很少，几个 MB 也能满足。

是否需要扩容，可以让数据来回答——观察半同步失败的累计次数：

```
> redis-cli info stats | grep sync
sync_full:0
sync_partial_ok:0
sync_partial_err:0  # 半同步失败次数
```

`sync_partial_err` 记录的就是主从半同步复制失败的次数。如果这个值持续上升，说明从库经常来不及在缓冲区覆盖之前补上，应提高 `repl_backlog_size`。

## 结语

`info` 的价值在于它把分散在内部各处的运行时指标集中到同一入口：看 `instantaneous_ops_per_sec` 判断压力水平，看 `connected_clients` 和 `rejected_connections` 判断连接是否健康，看 `used_memory` 系列指标判断内存水位，看 `repl_backlog_size` 与 `sync_partial_err` 判断复制链路是否可靠。把这些指标纳入日常巡检或监控体系，就能在问题被放大之前发现征兆。

最后可以想想：平时排查 Redis 问题时，最常看的还有哪些数据？它们是否已经包含在 `info` 的输出之中？如果不在，就需要额外的工具或扩展来做采集。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
