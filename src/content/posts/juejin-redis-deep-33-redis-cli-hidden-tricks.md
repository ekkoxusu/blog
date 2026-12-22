---
title: "短小精悍：redis-cli 被低估的十个用法"
published: 2024-02-02
description: "系统梳理 redis-cli 的单条执行、批量导入、--bigkeys 扫大 KEY、--rdb 远程备份、--slave 模拟从库等实用技巧。"
tags: ["Redis", "命令行工具", "性能排障", "运维实践", "Lua 脚本"]
category: "Redis"
draft: false
---
多数人第一次见到 redis-cli 时，都会把它当成一个交互式的“结构查看器”：登录、敲 set、get 两下就退出。在实际排查故障时，这种认知会让人错过大量现成能力。下面介绍 redis-cli 那些鲜为人知的用法，帮你把命令行工具用成线上排障的利器。

## 直接执行单条命令

交互模式适合反复试验，脚本或一次性检查则更适合直接用参数形式：把命令、参数、目标实例全部写在一条 `redis-cli` 命令里，执行完成后返回结果并退出。

```bash
$ redis-cli incrby foo 5
(integer) 5
$ redis-cli incrby foo 5
(integer) 10
```

返回值往往很长，例如 `info` 有上百行输出，此时用 shell 的重定向把它写入文件会清楚得多：

```bash
$ redis-cli info > info.txt
$ wc -l info.txt
     120 info.txt
```

默认连接的是本机 6379 端口，要指定目标实例时追加 `-h` 和 `-p` 参数即可；`-n` 用来指定数据库序号，效果等同于进入交互模式后执行 `select 2`：

```bash
# -n 2 表示使用第 2 个库，相当于 select 2
$ redis-cli -h localhost -p 6379 -n 2 ping
PONG
```

## 批量执行命令

线上灰度常需要手工造一批数据再导入 Redis。写脚本当然可行，但还有一条更快捷的路径：让 redis-cli 从标准输入读取指令。把要执行的命令按行写进文件，再用 Unix 管道送入 redis-cli 即可：

```bash
$ cat cmds.txt
set foo1 bar1
set foo2 bar2
set foo3 bar3
...
$ cat cmds.txt | redis-cli
OK
OK
OK
```

管道并非唯一方式，把文件直接重定向到标准输入同样有效：

```bash
$ redis-cli < cmds.txt
OK
OK
OK
```

### 用 -x 写入多行字符串

多行文本没法在命令行里简单地用引号包起来，`-x` 选项正是为解决这个问题而设计的：它会把标准输入的全部内容作为命令的最后一个参数。

```bash
$ cat str.txt
Ernest Hemingway once wrote,
"The world is a fine place and worth fighting for."
I agree with the second part.
$ redis-cli -x set foo < str.txt
OK
$ redis-cli get foo
"Ernest Hemingway once wrote,\n\"The world is a fine place and worth fighting for.\"\nI agree with the second part.\n"
```

### 重复执行指令

`-r` 指定执行次数，`-i` 指定两次执行之间的间隔秒数，组合起来就能观察某项指标随时间的变化，例如连续采样每秒请求数：

```bash
# 间隔 1s，执行 5 次，观察 qps 的变化
$ redis-cli -r 5 -i 1 info | grep ops
instantaneous_ops_per_sec:43469
instantaneous_ops_per_sec:47460
instantaneous_ops_per_sec:47699
instantaneous_ops_per_sec:46434
instantaneous_ops_per_sec:47216
```

`-r -1` 表示无限次循环；不写 `-i` 则连续无间隔执行。交互模式也支持重复，写法有点古怪：在命令前直接加次数。

```text
127.0.0.1:6379> 5 ping
PONG
PONG
PONG
PONG
PONG
# 下面的指令很危险，你的屏幕会像被大量输出填满一样
127.0.0.1:6379> 10000 info
```

### 把输出转成 CSV

`--csv` 无法一次性导出整个数据库，但能把单条指令的输出改成逗号分隔的格式，方便复制到表格里分析：

```bash
$ redis-cli rpush lfoo a b c d e f g
(integer) 7
$ redis-cli --csv lrange lfoo 0 -1
"a","b","c","d","e","f","g"
$ redis-cli hmset hfoo a 1 b 2 c 3 d 4
OK
$ redis-cli --csv hgetall hfoo
"a","1","b","2","c","3","d","4"
```

它只做格式转换，不负责结构整理。与重复执行组合，可以稳定地输出多行需要采样的结果：

```bash
$ redis-cli --csv -r 5 hgetall hfoo
"a","1","b","2","c","3","d","4"
"a","1","b","2","c","3","d","4"
"a","1","b","2","c","3","d","4"
"a","1","b","2","c","3","d","4"
"a","1","b","2","c","3","d","4"
```

## 直接执行 Lua 脚本文件

用 `eval` 执行脚本时，脚本必须压缩成一行字符串，长脚本既不可读也不好维护。redis-cli 的 `--eval` 支持直接加载脚本文件，参数约定也和 `eval` 略有不同：KEY 与 ARGV 之间用一个英文逗号分隔，并且不需要再传 KEY 的数量。

```text
127.0.0.1:6379> eval "return redis.pcall('mset', KEYS[1], ARGV[1], KEYS[2], ARGV[2])" 2 foo1 foo2 bar1 bar2
OK
127.0.0.1:6379> eval "return redis.pcall('mget', KEYS[1], KEYS[2])" 2 foo1 foo2
1) "bar1"
2) "bar2"
```

把上面两段脚本存成文件后，执行方式变成：

```bash
$ cat mset.txt
return redis.pcall('mset', KEYS[1], ARGV[1], KEYS[2], ARGV[2])
$ cat mget.txt
return redis.pcall('mget', KEYS[1], KEYS[2])
$ redis-cli --eval mset.txt foo1 foo2 , bar1 bar2
OK
$ redis-cli --eval mget.txt foo1 foo2
1) "bar1"
2) "bar2"
```

脚本越长，`--eval` 带来的可读性收益越明显。

## 实时监控服务器状态

`--stat` 会按秒刷新一组核心指标，包括 hashes 与 keys 数量、内存占用、客户端数、阻塞数、累计请求数及新增量、连接数；如果想改变刷新节奏，用 `-i` 调整即可。

```bash
$ redis-cli --stat
------- data ------ --------------------- load -------------------- - child -
keys       mem      clients blocked requests            connections
2         6.66M    100     0       11591628 (+0)       335
2         6.66M    100     0       11653169 (+61541)   335
2         6.66M    100     0       11706550 (+53381)   335
2         6.54M    100     0       11758831 (+52281)   335
2         6.66M    100     0       11803132 (+44301)   335
2         6.66M    100     0       11854183 (+51051)   335
```

## 扫描大 KEY

这个功能在线上场景中非常实用。遇到 Redis 偶发卡顿，第一反应通常是检查实例里是否存有大 KEY，因为大 KEY 的扩容与释放都会阻塞主线程。自己写程序遍历固然可以，但 `--bigkeys` 已经内建了这套扫描逻辑，配合 `-i` 控制每 100 次 SCAN 后的休眠时长，可以避免扫描本身把 ops 拉高而触发告警。

```bash
$ ./redis-cli --bigkeys -i 0.01
# Scanning the entire keyspace to find biggest keys as well as
# average sizes per key type.  You can use -i 0.1 to sleep 0.1 sec
# per 100 SCAN commands (not usually needed).

[00.00%] Biggest zset   found so far 'hist:aht:main:async_finish:20180425:17' with 1440 members
[00.00%] Biggest zset   found so far 'hist:qps:async:authorize:20170311:27' with 2465 members
[00.00%] Biggest hash   found so far 'job:counters:6ya9ypu6ckcl' with 3 fields
[00.01%] Biggest string found so far 'rt:aht:main:device_online:68:{-4}' with 4 bytes
[00.01%] Biggest zset   found so far 'machine:load:20180709' with 2879 members
[00.02%] Biggest string found so far '6y6fze8kj7cy:{-7}' with 90 bytes
```

需要注意它的输出语义：每种对象类型只记录当前遇到的最大者，一旦出现新纪录就立即打印一条，因此它只能保证输出过该类型的 Top1，Top2、Top3 无法保证都被扫出来。实践中通常会多扫描几轮，或者先删除已经发现的 Top1，再重新扫描确认是否还存在次大 KEY。

## 采样服务器指令

线上某个实例的 ops 偏高，却不确定由哪个业务引起，这时可以直接对服务器做指令采样，观察指令大致就能判断出最可能的原因。`monitor` 会实时打印服务器收到的所有指令；记得及时按 `ctrl+c` 中断，否则屏幕会被大量输出填满。

```bash
$ redis-cli --host 192.168.x.x --port 6379 monitor
1539853410.458483 [0 10.100.90.62:34365] "GET" "6yax3eb6etq8:{-7}"
1539853410.459212 [0 10.100.90.61:56659] "PFADD" "growth:dau:20181018" "2klxkimass8w"
1539853410.462938 [0 10.100.90.62:20681] "GET" "6yax3eb6etq8:{-7}"
1539853410.467231 [0 10.100.90.61:40277] "PFADD" "growth:dau:20181018" "2kei0to86ps1"
1539853410.470319 [0 10.100.90.62:34365] "GET" "6yax3eb6etq8:{-7}"
1539853410.473927 [0 10.100.90.61:58128] "GET" "6yax3eb6etq8:{-7}"
1539853410.475712 [0 10.100.90.61:40277] "PFADD" "growth:dau:20181018" "2km8sqhlefpc"
1539853410.477053 [0 10.100.90.62:61292] "GET" "6yax3eb6etq8:{-7}"
```

## 诊断服务器时延

判断两台机器之间的时延时，通常直接用 Unix 的 ping；Redis 也提供了时延诊断，但两者原理并不相同：它测量的是客户端与 Redis 服务器之间执行 PING 指令的往返时延，因此除物理网络外还包含主线程排队时间。如果 Unix ping 很小而 Redis 时延明显偏大，基本可以判定服务器在指令执行层面存在微弱卡顿。

```bash
$ redis-cli --host 192.168.x.x --port 6379 --latency
min: 0, max: 5, avg: 0.08 (305 samples)
```

单位是毫秒。此外还有 `--latency-dist`，它除了打印统计值，还提供时延分布的图形化输出：

```bash
$ redis-cli --latency-dist
```

![图 01](/images/juejin/redis/juejin-redis-deep-33-redis-cli-hidden-tricks-01.png)

这张图的坐标含义作者没有给出说明，读者可以自行尝试解读。

## 远程 rdb 备份与模拟从库

执行下面的命令，就能把远端 Redis 实例的数据备份到本地文件：远程服务器触发一次 `bgsave`，随后把生成的 rdb 文件传输给客户端。跨机器取一份完整快照，只需要一行命令。

```bash
$ ./redis-cli --host 192.168.x.x --port 6379 --rdb ./user.rdb
SYNC sent to master, writing 2501265095 bytes to './user.rdb'
Transfer finished with success.
```

如果想了解主从之间同步了哪些数据，可以让 redis-cli 扮演从库角色：

```bash
$ ./redis-cli --host 192.168.x.x --port 6379 --slave
SYNC with master, discarding 51778306 bytes of bulk transfer...
SYNC done. Logging commands from master.
```

从库接入主库时，首先会做一次全量同步，所以启动后命令会暂停一段时间，这是正常现象；全量同步完成后，客户端才会逐条打印主库下发的增量日志。

## 小结

redis-cli 的价值不只在于交互式读写，更在于它把导入、采样、扫描、诊断、备份这些日常运维动作都做成了开关参数。把这些参数记在脑子里，下次遇到卡顿、ops 异常或需要临时数据时，往往不必写脚本，也不必登录跳板机反复检查，一条命令就能拿到判断依据。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
