---
title: "Redis 内存淘汰：LRU 的工程化取舍与近似实现"
published: 2023-12-16
description: "从 maxmemory 与六种淘汰策略出发，拆解 Redis 为何采用近似 LRU、采样淘汰和淘汰池，并给出 LRU 实现思路与选型建议。"
tags: ["Redis", "LRU", "内存淘汰", "缓存", "后端"]
category: "Redis"
draft: false
---
## 为什么必须限制内存

当 Redis 占用的内存超过物理内存上限时，操作系统会开始把部分内存页交换到磁盘，也就是 swap。对访问频繁的 Redis 来说，这种交换会让读写延迟明显恶化，严重时几乎等同于服务不可用。

生产环境通常不允许 Redis 发生交换，而是通过 `maxmemory` 给实例设置内存上限。当实际内存接近或超过该阈值后，Redis 需要根据 `maxmemory-policy` 选择一组淘汰策略，决定如何释放空间并继续提供读写服务。

## 六种淘汰策略怎么选

Redis 提供的策略可以分成三类：不淘汰、只在设置了过期时间的 key 中淘汰、在全部 key 中淘汰。

| 策略 | 淘汰范围 | 行为说明 |
| --- | --- | --- |
| `noeviction` | 不淘汰 | 默认策略。内存不足时拒绝新的写请求，读请求和 `DEL` 仍可继续执行。数据不会因淘汰丢失，但业务可能无法继续写入。 |
| `volatile-lru` | 带过期时间的 key | 优先淘汰最久未使用的 key。没有设置过期时间的 key 不参与淘汰。 |
| `volatile-ttl` | 带过期时间的 key | 按剩余生存时间淘汰，TTL 越小越优先。 |
| `volatile-random` | 带过期时间的 key | 在过期 key 集合中随机选择淘汰对象。 |
| `allkeys-lru` | 全部 key | 与 `volatile-lru` 类似，但候选集合扩大到所有 key，没有过期时间的 key 也可能被淘汰。 |
| `allkeys-random` | 全部 key | 在全部 key 中随机淘汰。 |

理解这些策略的关键，是区分 `volatile-xxx` 与 `allkeys-xxx`。前者只处理带过期时间的 key，后者面向全量 key。

如果 Redis 仅作为缓存使用，通常选择 `allkeys-xxx`，客户端写入缓存时不必额外设置过期时间；如果同时依赖 Redis 的持久化能力，并希望保留一批永久 key，则更适合使用 `volatile-xxx`，让没有设置过期时间的数据不参与 LRU 淘汰。

## 标准 LRU 的实现思路

标准 LRU 的核心是“字典 + 有序链表”。字典负责 O(1) 查找 key 对应的值，链表负责维护访问顺序：元素被访问后移动到表头，内存满时从表尾淘汰最久未使用的元素。

下面用 Python 的 `OrderedDict` 做一个简化实现。它内部可以理解为哈希表与双向链表的组合，正好适合表达 LRU 的顺序语义：

```python
from collections import OrderedDict

class LRUDict(OrderedDict):
    def __init__(self, capacity):
        super().__init__()
        self.capacity = capacity

    def __setitem__(self, key, value):
        if key in self:
            self.move_to_end(key)  # 已存在则刷新为最新访问
        super().__setitem__(key, value)
        if len(self) > self.capacity:
            self.popitem(last=False)  # 淘汰最久未使用的元素

    def __getitem__(self, key):
        value = super().__getitem__(key)
        self.move_to_end(key)  # 读取也会刷新访问顺序
        return value

d = LRUDict(10)
for i in range(15):
    d[i] = i
print(list(d.items()))
```

这个例子展示了严格 LRU 的基本形态：每次访问都会更新位置，容量溢出时精确淘汰链表尾部元素。问题在于，Redis 若为每个 key 额外维护完整链表节点，会带来可观的内存开销，也需要对现有数据结构做较大改造。

## Redis 为什么采用近似 LRU

Redis 没有实现严格 LRU，而是采用近似 LRU。它利用现有数据结构，为每个 key 增加一个长度为 24 bit 的小字段，用来记录最后一次被访问的时间戳。这个额外字段的成本远低于完整链表指针。

与 key 过期机制不同，LRU 淘汰不依赖集中处理，而是采用懒惰方式：当执行写操作并发现内存超过 `maxmemory` 时，Redis 才触发淘汰流程。流程可以概括为：

1. 根据 `maxmemory-policy` 确定候选集合。
2. 从候选集合中随机采样若干个 key。
3. 比较这些 key 的最后访问时间，淘汰其中最旧的一个。
4. 如果内存仍高于 `maxmemory`，继续采样并淘汰，直到满足限制。

采样数量由 `maxmemory_samples` 控制，默认值为 5。候选集合的来源取决于策略：`allkeys-xxx` 从全部 key 中采样，`volatile-xxx` 只从带过期时间的 key 中采样。

下图对比了随机 LRU 与严格 LRU 的效果：绿色表示新加入的 key，深灰色表示较旧的 key，浅灰色表示已被淘汰的 key。

![图 01](/images/juejin/redis/juejin-redis-deep-27-redis-lru-memory-eviction-01.png)

从对比可以看出，采样数量越大，近似 LRU 的效果越接近严格 LRU，但每次淘汰的计算成本也会上升。Redis 3.0 进一步引入了淘汰池，在不大幅增加成本的前提下改善近似效果。

## 淘汰池：把采样结果复用起来

淘汰池是一个数组，大小与 `maxmemory_samples` 对应。每一轮淘汰时，新随机采样出的 key 列表会与淘汰池中已有的候选 key 合并，选出最旧的一个执行淘汰，剩余较旧的 key 继续放在池中，供下一轮循环使用。

这样做的意义在于：单次随机采样可能遗漏真正热门的旧 key，而淘汰池让多轮采样结果形成“候选记忆”，使淘汰判断更稳定，也更接近严格 LRU 的全局顺序。

## 小结与动手练习

Redis 的 LRU 并不是教科书式的双向链表实现，而是在内存成本、实现复杂度和淘汰精度之间做出的工程折中：用 24 bit 时间戳记录访问信息，用随机采样降低开销，再用淘汰池弥补近似误差。实际选型时，应结合业务是否依赖持久化、key 是否设置过期时间以及可接受的数据丢失边界来确定策略，同时通过监控观察淘汰行为。

延伸阅读：

- [Redis 作为 LRU Cache 的实现](https://yq.aliyun.com/articles/63034)
- [Redis LRU 实现策略](https://blog.csdn.net/mysqldba23/article/details/68482894)

动手练习：

1. Java 用户可以使用 `LinkedHashMap` 的访问顺序模式实现一个简单的 LRU 字典。
2. Go 用户可以阅读 `golang-lru` 的源码，观察其数据结构与淘汰流程。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
