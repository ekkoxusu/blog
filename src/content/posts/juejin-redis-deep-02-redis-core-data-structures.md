---
title: "Redis 基础数据结构全景：从字符串到跳跃表"
published: 2023-06-01
description: "系统梳理 Redis 五种基础数据结构、内部实现、常用命令与容器过期规则，帮助 Java 工程师建立选型与排障直觉。"
tags: ["Redis", "数据结构", "Java", "缓存", "跳跃表"]
category: "Redis"
draft: false
---
## 从一次安装到五种结构

Redis 的键空间很朴素：所有数据都挂在一个唯一的 key 字符串上，差别发生在 value 的结构。理解 string、list、set、hash、zset 这五种基础类型，是后面学习持久化、集群、缓存设计乃至面试答题的起点。若已经熟悉这些命令，可以跳过本节；若想先跑起来，下面给出四种常见方式。

```bash
docker pull redis
docker run --name myredis -d -p6379:6379 redis
docker exec -it myredis redis-cli

git clone --branch 2.8 --depth 1 git@github.com:antirez/redis.git
cd redis && make
cd src
./redis-server --daemonize yes
./redis-cli

brew install redis
apt-get install redis
yum install redis
redis-cli
```

也可以直接使用网页版 Web Redis 体验。下面按结构逐一拆解，命令只保留最常用的一组。

## string：可变的字节串

string 是最简单的 value。它像 Java 的 ArrayList 一样是动态字符串，内部会预分配冗余空间：当前容量 capacity 通常大于实际长度 len，以减少频繁扩容。长度小于 1M 时按现有空间加倍；超过 1M 后每次只多扩 1M；单个字符串上限为 512M。

![图 01](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-01.gif)

一个典型用途是缓存用户信息：把用户对象序列化为 JSON 字符串写入 Redis，读取时再反序列化。

![图 02](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-02.png)

基础读写与批量读写如下：

```bash
set name codehole
get name
exists name
del name

mset name1 boy name2 girl name3 unknown
mget name1 name2 name3
```

过期能力常用来控制缓存寿命，`setex` 等价于先 set 再 expire；`setnx` 只在 key 不存在时创建，可作为简易分布式占位。

```bash
set name codehole
expire name 5
setex name 5 codehole
setnx name codehole
```

如果 value 是整数，还能用 `incr`、`incrby` 做原子计数。计数范围受 signed long 限制，越界会报错：

```bash
set age 30
incr age
incrby age 5
set codehole 9223372036854775807
incr codehole
```

字符串由字节组成，字节又可拆成 bit，因此同一份字符串还能按位图 bitmap 使用；这部分会在后续章节展开。

## list：链表而不是数组

list 更接近 Java 的 LinkedList：头尾插入删除是 O(1)，按索引定位却是 O(n)。当最后一个元素被弹出后，Redis 会自动删除这个列表并回收内存。

![图 03](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-03.gif)

它常被当作异步队列：生产者把任务序列化后 rpush 到列表，消费者从另一侧 lpop 轮询。右边进、左边出是队列；右边进、右边出就是栈。

```bash
rpush books python java golang
lpop books
rpop books
```

`lindex`、`lrange`、`ltrim` 属于慢操作，要留意 O(n) 成本。`ltrim` 的语义更接近「保留区间」：只保留 start 到 end 之间的元素，区间外全部裁掉；索引可为负数，-1 表示倒数第一个。`ltrim books 1 0` 因区间长度为负，会清空列表。

```bash
rpush books python java golang
lindex books 1
lrange books 0 -1
ltrim books 1 -1
ltrim books 1 0
```

再往底层看，Redis 列表并非简单 linkedlist，而是 quicklist：元素少时使用连续内存的 ziplist 压缩存储，元素多时把多个 ziplist 用双向指针串起来。这样既保留链表的插入删除性能，又避免普通链表每个节点都带 prev/next 指针带来的空间浪费和碎片化。

![图 04](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-04.png)

## hash：字段级存储的字典

hash 类似 Java HashMap，内部也是数组加链表的二维结构，发生哈希碰撞时把元素串在链表上。区别在于 Redis 的 hash value 只能是字符串，而且采用渐进式 rehash：扩容时同时保留新旧两个 hash 结构，查询会同时查两边，后续定时任务和 hash 操作会一点点把旧结构迁移到新结构，迁移完成后才替换。这样避免一次性 rehash 阻塞服务。

![图 05](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-05.png)

渐进式迁移期间，新旧结构并存，查询需要兼顾两边。

![图 06](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-06.png)

当 hash 的最后一个字段被移除后，这个 hash 对象也会自动删除并回收内存。

![图 07](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-07.gif)

用 hash 存用户信息时，可以对每个字段单独读写，获取部分字段时不必像字符串那样反序列化整个对象，网络流量更省；代价是 hash 的整体存储消耗通常高于单个字符串。到底选 hash 还是 string，要结合字段数量、读写模式和内存预算权衡。

```bash
hset books java 'think in java'
hset books golang 'concurrency in go'
hgetall books
hlen books
hget books java
hmset books java 'effective java' python 'learning python'
hincrby user-laoqian age 1
```

## set：无序且去重的集合

set 类似 Java HashSet，内部键值对无序且唯一，可以理解为一种特殊字典：所有 value 都指向同一个 NULL 占位。集合中最后一个元素移除后，对象自动删除。它很适合做去重，例如抽奖活动中奖用户 ID 集合，保证同一用户不会重复中奖。

![图 08](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-08.gif)

常用操作包括添加、判断存在、计数和弹出一个元素：

```bash
sadd books python
sadd books python
sadd books java golang
smembers books
sismember books java
scard books
spop books
```

注意 `smembers` 返回顺序与插入顺序不一定一致，因为 set 本身无序。

## zset：带权重的有序集合

zset 可以看作 SortedSet 与 HashMap 的结合：value 唯一，每个 value 绑定一个 score 作为排序权重，底层依赖跳跃列表。最后一个 value 移除后，zset 同样自动删除。

![图 09](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-09.gif)

它适合粉丝列表按关注时间排序、学生成绩按分数排名等场景。常用命令覆盖添加、正序/逆序范围、计数、取分数、取排名和按分数区间遍历：

```bash
zadd books 9.0 'think in java'
zadd books 8.9 'java concurrency'
zadd books 8.6 'java cookbook'
zrange books 0 -1
zrevrange books 0 -1
zcard books
zscore books 'java concurrency'
zrank books 'java concurrency'
zrangebyscore books 0 8.91
zrangebyscore books -inf 8.91 withscores
zrem books 'java concurrency'
```

score 用 double 存储，因此可能出现 8.9000000000000004 这类精度表现；`-inf` 表示负无穷，适合开区间查询。

### 跳跃列表如何支撑排序

zset 需要支持随机插入和删除，因此不适合用数组维护有序性。若用普通链表，按 score 找插入点只能线性遍历；二分查找又要求数组式的随机访问。跳跃列表用多层索引解决这个矛盾。

![图 10](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-10.png)

可以把它想成创业公司的层级：人少时人人平等；人多了分小组设组长，再往上设部门代表。最底层 L0 串起所有元素，每隔若干元素挑选代表进入 L1，再从 L1 代表中挑选进入 L2，形成金字塔。定位插入点时从顶层开始，逐层下潜，直到 L0 找到合适位置再插入。

![图 11](/images/juejin/redis/juejin-redis-deep-02-redis-core-data-structures-11.png)

新元素能进入哪一层由随机策略决定：L0 概率 100%，L1 为 50%，L2 为 25%，L3 为 12.5%，依此类推直到 L31。绝大多数元素只停留在低层，极少数能「身兼数职」进入高层；元素越多，高层索引越能发挥作用。

## 容器规则与过期时间

list、set、hash、zset 共享两条容器规则：第一，容器不存在时先创建再操作，例如对空 key 执行 rpush 会自动创建列表；第二，容器内元素清空后立即删除对象释放内存，例如 lpop 弹出最后一个元素后列表消失。

过期时间以对象为单位：可以给整个 hash 设置过期，但不能只让某个子 key 过期。另有一个容易踩坑的点：字符串已经设置过期后，再用 set 覆盖它，过期时间会消失。

```bash
set codehole yoyo
expire codehole 600
ttl codehole
set codehole yoyo
ttl codehole
```

最后一条 `ttl` 会返回 -1，表示 key 存在但未设置过期。

## 练习与延伸

可以尝试用 Java 定义用户信息结构体，借助 fastjson 序列化后通过 Jedis 存入字符串；再改成 hash 存储，比较字段级读取的封装方式。也可以思考掘金社区哪些功能模块会用到 list、set、zset，以及自己日常用过但本节未覆盖的命令。关于 hash 与 string 存结构体的取舍，可继续阅读 StackOverflow 上的讨论：[Redis strings vs Redis hashes to represent JSON](https://stackoverflow.com/questions/16375188/redis-strings-vs-redis-hashes-to-represent-json-efficiency)。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
