---
title: "Redis Stream：把 Kafka 的消费组思想搬进 Redis"
published: 2023-11-15
description: "从消息链表、消费组游标与 PEL 入手，梳理 Redis Stream 的结构、xadd/xread/xreadgroup 用法、定长裁剪、高可用与分区策略。"
tags: ["Redis", "Stream", "消息队列", "消费组", "PEL"]
category: "Redis"
draft: false
---
## 为什么 Redis 5.0 要引入 Stream

Redis 5.0 发布时带来了若干新特性，其中最引人注意的就是数据结构 **Stream**。它是一个支持多播、可持久化的消息队列，作者 Antirez 也直言不讳：这套设计大量借鉴了 Kafka。

对 Redis 用户来说，这一补齐非常关键——此前想用 Redis 做消息通道，基本只有 Pub/Sub 一条路，而 Pub/Sub 的消息是「发后即忘」的，客户端不在线就错过了。Stream 的出现，把持久化、消费组、ACK 机制一次性带进了 Redis。

![图 01](/images/juejin/redis/juejin-redis-deep-23-redis-stream-consumer-group-guide-01.png)

## Stream 的整体结构

Stream 的核心是一条**消息链表**：所有追加进来的消息都被串在链表上，每条消息拥有一个唯一 ID 和一段内容。消息会持久化到 Redis 内部，重启之后依然存在。

围绕这条链表，还有几个关键角色：

- **Stream 本身**：有唯一的名称，也就是 Redis 的 key。第一次执行 `xadd` 追加消息时自动创建。
- **消费组（Consumer Group）**：一个 Stream 可以挂多个消费组。每个消费组在链表上维护一个游标 `last_delivered_id`，用来标记「这个组已经消费到哪条消息」。消费组不会自动创建，必须显式调用 `xgroup create`，并指定一个起始消息 ID 用于初始化游标。
- **消费者（Consumer）**：同一个消费组下可以挂多个消费者，它们之间是竞争关系——任意一个消费者读走了消息，组游标 `last_delivered_id` 就会前移。消费者名称在组内唯一。
- **组之间的独立性**：每个消费组的状态是独立的，互不干扰。换句话说，Stream 里的同一批消息，每个消费组都会各自消费一遍，这正是「多播」的含义。

消费者内部还维护一个状态变量 `pending_ids`，记录「已被该客户端读取、但尚未 ACK」的消息 ID。客户端不回 ACK，这个列表只会越来越长；一旦 ACK，相应 ID 被移除。Redis 官方把它称作 **PEL**（Pending Entries List），它是 Stream 保证「至少消费一次」、避免消息在网络传输途中丢失的核心数据结构。

### 消息 ID 与消息内容

消息 ID 的格式是 `timestampInMillis-sequence`，例如 `1527846880572-5`，含义是「在毫秒时间戳 1527846880572 这一毫秒内产生的第 5 条消息」。ID 可以由服务器自动生成，也可以由客户端指定，但格式必须是「整数-整数」，且后加入的消息 ID 必须大于前面的消息 ID，整体单调递增。

消息内容则是形如 hash 结构的键值对，没有太多特别之处。

## 基础增删改查

先记住这五个指令：

1. `xadd`：追加消息
2. `xdel`：删除消息，注意它只设置标志位，不影响消息总长度
3. `xrange`：获取消息列表，会自动过滤掉已删除的消息
4. `xlen`：查看消息长度
5. `del`：删除整个 Stream

```text
# * 号表示由服务器自动生成 ID，后面跟着一串 key/value
# 名字叫 laoqian，年龄 30 岁
127.0.0.1:6379> xadd codehole * name laoqian age 30
1527849609889-0        # 返回生成的消息 ID
127.0.0.1:6379> xadd codehole * name xiaoyu age 29
1527849629172-0
127.0.0.1:6379> xadd codehole * name xiaoqian age 1
1527849637634-0
127.0.0.1:6379> xlen codehole
(integer) 3

# - 表示最小值，+ 表示最大值
127.0.0.1:6379> xrange codehole - +
1) 1) 1527849609889-0
   2) 1) "name"
      2) "laoqian"
      3) "age"
      4) "30"
2) 1) 1527849629172-0
   2) 1) "name"
      2) "xiaoyu"
      3) "age"
      4) "29"
3) 1) 1527849637634-0
   2) 1) "name"
      2) "xiaoqian"
      3) "age"
      4) "1"

# 只取 ID 不小于给定值的消息
127.0.0.1:6379> xrange codehole 1527849629172-0 +
1) 1) 1527849629172-0
   2) 1) "name"
      2) "xiaoyu"
      3) "age"
      4) "29"
2) 1) 1527849637634-0
   2) 1) "name"
      2) "xiaoqian"
      3) "age"
      4) "1"

# 只取 ID 不大于给定值的消息
127.0.0.1:6379> xrange codehole - 1527849629172-0
1) 1) 1527849609889-0
   2) 1) "name"
      2) "laoqian"
      3) "age"
      4) "30"
2) 1) 1527849629172-0
   2) 1) "name"
      2) "xiaoyu"
      3) "age"
      4) "29"

127.0.0.1:6379> xdel codehole 1527849609889-0
(integer) 1
# 长度不受影响，依然是 3
127.0.0.1:6379> xlen codehole
(integer) 3
# 但 xrange 已经看不到被删除的那条了
127.0.0.1:6379> xrange codehole - +
1) 1) 1527849629172-0
   2) 1) "name"
      2) "xiaoyu"
      3) "age"
      4) "29"
2) 1) 1527849637634-0
   2) 1) "name"
      2) "xiaoqian"
      3) "age"
      4) "1"

# 删除整个 Stream
127.0.0.1:6379> del codehole
(integer) 1
```

## 不看消费组：独立消费

如果不需要消费组语义，可以完全忽略它的存在，用 `xread` 把 Stream 当作普通的消息队列来用。Stream 没有新消息时，`xread` 甚至支持阻塞等待。

```text
# 从头读取两条消息
127.0.0.1:6379> xread count 2 streams codehole 0-0
1) 1) "codehole"
   2) 1) 1) 1527851486781-0
         2) 1) "name"
            2) "laoqian"
            3) "age"
            4) "30"
      2) 1) 1527851493405-0
         2) 1) "name"
            2) "yurui"
            3) "age"
            4) "29"

# $ 表示从尾部读，此刻没有新消息，所以直接返回空
127.0.0.1:6379> xread count 1 streams codehole $
(nil)

# 从尾部阻塞等待新消息
127.0.0.1:6379> xread block 0 count 1 streams codehole $
```

此时新开一个窗口往 Stream 里塞一条消息：

```text
127.0.0.1:6379> xadd codehole * name youming age 60
1527852774092-0
```

再切回阻塞的那个窗口，阻塞已经解除，返回了新消息，同时给出等待时长：

```text
127.0.0.1:6379> xread block 0 count 1 streams codehole $
1) 1) "codehole"
   2) 1) 1) 1527852774092-0
         2) 1) "name"
            2) "youming"
            3) "age"
            4) "60"
(93.11s)
```

有两点值得记住：

- 用 `xread` 做顺序消费时，客户端必须自己记住当前消费位置，也就是上次返回的最后一条消息 ID，下次调用时把它作为参数传进去，才能接着往后消费。
- `block 0` 表示永远阻塞直到消息到来；`block 1000` 表示最多等 1 秒，超时返回 `nil`：

```text
127.0.0.1:6379> xread block 1000 count 1 streams codehole $
(nil)
(1.07s)
```

## 创建消费组

![图 02](/images/juejin/redis/juejin-redis-deep-23-redis-stream-consumer-group-guide-02.png)

消费组通过 `xgroup create` 创建，必须传入起始消息 ID 来初始化 `last_delivered_id`。

```text
# 0-0 表示从头开始消费
127.0.0.1:6379> xgroup create codehole cg1 0-0
OK
# $ 表示从尾部开始，历史消息全部忽略，只接收新消息
127.0.0.1:6379> xgroup create codehole cg2 $
OK

# 观察 Stream 自身的信息
127.0.0.1:6379> xinfo stream codehole
 1) length
 2) (integer) 3          # 共 3 条消息
 3) radix-tree-keys
 4) (integer) 1
 5) radix-tree-nodes
 6) (integer) 2
 7) groups
 8) (integer) 2          # 两个消费组
 9) first-entry          # 第一条消息
10) 1) 1527851486781-0
    2) 1) "name"
       2) "laoqian"
       3) "age"
       4) "30"
11) last-entry           # 最后一条消息
12) 1) 1527851498956-0
    2) 1) "name"
       2) "xiaoqian"
       3) "age"
       4) "1"

# 观察各个消费组的状态
127.0.0.1:6379> xinfo groups codehole
1) 1) name
   2) "cg1"
   3) consumers
   4) (integer) 0        # 该组还没有消费者
   5) pending
   6) (integer) 0        # 该组没有正在处理中的消息
2) 1) name
   2) "cg2"
   3) consumers
   4) (integer) 0
   5) pending
   6) (integer) 0
```

## 组内消费与 PEL

组内消费使用 `xreadgroup`，需要提供消费组名、消费者名和起始消息 ID。它和 `xread` 一样支持阻塞。消息被读出后，其 ID 会进入该消费者的 PEL；客户端处理完成后调用 `xack` 通知服务端，该 ID 才会从 PEL 中移除。

```text
# > 表示从消费组游标 last_delivered_id 之后开始读，
# 每读一条，游标就向前推进一格
127.0.0.1:6379> xreadgroup GROUP cg1 c1 count 1 streams codehole >
1) 1) "codehole"
   2) 1) 1) 1527851486781-0
         2) 1) "name"
            2) "laoqian"
            3) "age"
            4) "30"

127.0.0.1:6379> xreadgroup GROUP cg1 c1 count 1 streams codehole >
1) 1) "codehole"
   2) 1) 1) 1527851493405-0
         2) 1) "name"
            2) "yurui"
            3) "age"
            4) "29"

127.0.0.1:6379> xreadgroup GROUP cg1 c1 count 2 streams codehole >
1) 1) "codehole"
   2) 1) 1) 1527851498956-0
         2) 1) "name"
            2) "xiaoqian"
            3) "age"
            4) "1"
      2) 1) 1527852774092-0
         2) 1) "name"
            2) "youming"
            3) "age"
            4) "60"

# 再读就没有新消息了
127.0.0.1:6379> xreadgroup GROUP cg1 c1 count 1 streams codehole >
(nil)

# 那就阻塞等待
127.0.0.1:6379> xreadgroup GROUP cg1 c1 block 0 count 1 streams codehole >
```

换一个窗口写入新消息，前面的阻塞就会解除：

```text
127.0.0.1:6379> xadd codehole * name lanying age 61
1527854062442-0

127.0.0.1:6379> xreadgroup GROUP cg1 c1 block 0 count 1 streams codehole >
1) 1) "codehole"
   2) 1) 1) 1527854062442-0
         2) 1) "name"
            2) "lanying"
            3) "age"
            4) "61"
(36.54s)
```

来看一眼此时各组的状态：

```text
127.0.0.1:6379> xinfo groups codehole
1) 1) name
   2) "cg1"
   3) consumers
   4) (integer) 1        # 一个消费者
   5) pending
   6) (integer) 5        # 有 5 条消息读出去了但还没 ACK
2) 1) name
   2) "cg2"
   3) consumers
   4) (integer) 0        # cg2 全程未被操作，状态一点没变
   5) pending
   6) (integer) 0

# 同一个消费组内有多个消费者时，可以用 xinfo consumers 看各自的细节
127.0.0.1:6379> xinfo consumers codehole cg1
1) 1) name
   2) "c1"
   3) pending
   4) (integer) 5        # 5 条待处理消息
   5) idle
   6) (integer) 418715   # 已空闲多少毫秒没读过消息

# ACK 一条
127.0.0.1:6379> xack codehole cg1 1527851486781-0
(integer) 1
127.0.0.1:6379> xinfo consumers codehole cg1
1) 1) name
   2) "c1"
   3) pending
   4) (integer) 4        # 待处理数降下来了
   5) idle
   6) (integer) 668504

# 把剩下的全部 ACK
127.0.0.1:6379> xack codehole cg1 1527851493405-0 1527851498956-0 1527852774092-0 1527854062442-0
(integer) 4
127.0.0.1:6379> xinfo consumers codehole cg1
1) 1) name
   2) "c1"
   3) pending
   4) (integer) 0        # PEL 清空
   5) idle
   6) (integer) 745505
```

## 消息堆积了怎么办

消息越积越多，链表越来越长，而 `xdel` 只是打标记、并不会真正释放消息——内存会不会爆掉？Redis 给出的答案是**定长 Stream**：在 `xadd` 时带上 `maxlen`，老消息会被挤掉，长度被限制在指定值以内。

```text
127.0.0.1:6379> xlen codehole
(integer) 5
127.0.0.1:6379> xadd codehole maxlen 3 * name xiaorui age 1
1527855160273-0
127.0.0.1:6379> xlen codehole
(integer) 3
```

如果将来能支持「按时间戳清理旧消息」的规则就更好了，但截至目前还没有这种能力。

## 忘记 ACK 会怎样

每个消费者结构里都存着 PEL。如果客户端收到消息、处理完却不回 ACK，PEL 里的 ID 就会只增不减；当消费组数量较多时，这些 PEL 占用的内存会被进一步放大。因此「忘了 ACK」看似无害，实则是慢性的内存泄漏。

![图 03](/images/juejin/redis/juejin-redis-deep-23-redis-stream-consumer-group-guide-03.png)

## PEL 如何避免消息丢失

考虑这样一个场景：Redis 已经把消息回给客户端，但客户端在处理途中连接突然断开，这条消息在网络上就丢了。好在 PEL 里已经记下了这条已发出的消息 ID。

客户端重连之后，再次调用 `xreadgroup` 就能把这些 ID 对应的消息重新收一遍。需要注意，此时起始消息 ID **不能再用 `>`**，而要传入一个有效的消息 ID，通常写成 `0-0`——含义是「先把 PEL 中所有待处理消息读出来，再继续读 `last_delivered_id` 之后的新消息」。这样就把「至少消费一次」的语义补全了。

## 高可用与分区

**高可用**：Stream 的复制完全建立在主从复制之上，与其它数据结构的复制机制没有区别。因此在 Sentinel 和 Cluster 环境下，Stream 同样可以支持高可用。唯一要接受的现实是——Redis 的指令复制是异步的，`failover` 发生时可能丢掉极少部分数据，这一点对所有 Redis 数据结构都一样。

**分区**：Redis 服务端并没有原生分区能力。如果想做分区，只能自己分配多个 Stream，在客户端按某种策略把消息生产到不同的 Stream。有人会觉得 Kafka 原生支持 Partition 因而先进得多，但我并不认同：Kafka 客户端同样存在 HashStrategy，本质上也是靠客户端的 hash 算法把消息投进不同分区。

至于 Kafka 支持动态增加分区数，这种调整也很笨拙——它并不会把历史数据重新 rehash、重新分区。而 Redis Stream 只要新增一个 Stream 就能做到同样的事，效果相当。

## 小结

Stream 的消费模型借鉴了 Kafka 的消费分组思路，同时补上了 Redis Pub/Sub 无法持久化消息的短板。但它与 Kafka 仍有一处本质差别：Kafka 的消息可以分 partition，Stream 不行。真要做 partition，只能放在客户端完成——用不同的 Stream 名称配合对消息 ID/业务键做 hash 取模，决定投递到哪个 Stream。

另外值得一提的是，如果你翻过 Antirez 的另一个开源项目 Disque，会发现 Stream 的很多能力与之高度相似。这很可能是作者意识到 Disque 项目活跃度不足，于是把其中的思想移植进了 Redis。当然，这只是个人猜测，未必是他的初衷。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
