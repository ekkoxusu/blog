---
title: "Redis 淘汰策略进阶：LFU 与 LRU 的源码级对比"
published: 2024-04-05
description: "从对象头24bit热度字段出发，拆解 Redis LRU 与 LFU 的时钟、计数器、衰减与概率递增实现，并说明开启方式与适用场景。"
tags: ["Redis", "LFU", "LRU", "淘汰策略", "源码分析"]
category: "Redis"
draft: false
---
## 从“时间新不新”到“访问勤不勤”

LRU 用最后一次访问时间判断冷热，大多数场景够用，但存在一个典型误判：某个 key 长期沉睡，偶尔被请求命中一次，它的 lru 字段会被刷新到当前时钟，于是系统会误以为它很热，短期内不容易淘汰。Redis 4.0 引入 LFU（Least Frequently Used）正是为了解决这个问题。LFU 关注的不只是“最近有没有被访问”，而是“最近一段时间被访问得有多频繁”。一次偶发访问不足以把计数器抬高，只有持续、密集的访问才会让对象进入热数据行列。

不过 Redis 的 LFU 并不是一个朴素的全局频次统计，它要把热度塞进对象头里，还要兼顾内存、性能和时钟折返，因此实现上做了不少折中。下面沿着对象头中的 24bit 字段，分别看 LRU 与 LFU 如何复用这块空间。

## 对象头里的 24bit 热度字段

Redis 每个对象都以 `redisObject` 开头，其中 `lru:24` 是预留的热度字段。LRU 和 LFU 共用这 24 个 bit，只是解释方式不同。

```c
typedef struct redisObject {
    unsigned type:4;      // 对象类型：zset/set/hash 等
    unsigned encoding:4;  // 对象编码：ziplist/intset/skiplist 等
    unsigned lru:24;      // 24bit 热度字段，LRU/LFU 复用
    int refcount;         // 引用计数
    void *ptr;            // 对象 body
} robj;
```

## LRU 模式：记录最后一次访问时钟

LRU 模式下，`lru` 字段直接保存 `server.lruclock`。`server.lruclock` 是一个 24bit 整数，默认由 Unix 时间戳对 2^24 取模得到，因此大约每 97 天会折返一次。Redis 时钟默认每毫秒更新一次，更新动作放在定时任务 `serverCron` 中；大型 hash 表的渐进式迁移、过期 key 的主动淘汰、触发 bgsave 和 bgrewriteaof 等后台任务，也都由这个定时任务驱动。

某个 key 被访问时，其对象头的 `lru` 字段会被刷新为当前 `server.lruclock`。如果时钟没有折返，那么对象记录的 `lru` 不会大于当前时钟；一旦大于当前时钟，就说明时钟已经绕回。利用这个逻辑可以算出对象距离上次访问过了多久，也就是空闲时间。

![图 01](/images/juejin/redis/juejin-redis-deep-41-redis-lfu-vs-lru-01.png)

```c
// 计算对象的空闲时间，返回毫秒
unsigned long long estimateObjectIdleTime(robj *o) {
    unsigned long long lruclock = LRU_CLOCK(); // 当前 Redis 时钟
    if (lruclock >= o->lru) {
        // 未折返，正常相减
        return (lruclock - o->lru) * LRU_CLOCK_RESOLUTION; // 默认 1000
    } else {
        // 时钟折返，需要绕一圈计算
        return (lruclock + (LRU_CLOCK_MAX - o->lru)) * // LRU_CLOCK_MAX 为 2^24-1
               LRU_CLOCK_RESOLUTION;
    }
}
```

有了空闲时间，对象之间就可以比较新旧。Redis 的随机 LRU 淘汰并不是维护一条全局链表，而是随机采样若干 key，比较它们的空闲时间，决定谁更冷、谁先被淘汰。

## LFU 模式：24bit 拆成 logc 与 ldt

LFU 模式下，同样的 24bit 被拆成两部分：8bit 的 `logc` 和 16bit 的 `ldt`。

![图 02](/images/juejin/redis/juejin-redis-deep-41-redis-lfu-vs-lru-02.png)

`logc` 保存访问频次的对数值。8bit 最大只能表示 255，直接存访问次数远远不够，所以这里存的是频次的对数，并且这个值会随着时间衰减。计数器越小，对象越容易被回收。为了避免新创建的对象一开始就被淘汰，新对象的 `logc` 会初始化为一个大于零的值，默认是 `LFU_INIT_VAL=5`。

![图 03](/images/juejin/redis/juejin-redis-deep-41-redis-lfu-vs-lru-03.png)

`ldt` 保存上一次 `logc` 的更新时间。它只有 16bit，精度不可能很高，取的是分钟时间戳对 2^16 取模，大约每 45 天折返一次。和 LRU 类似，也可以用这个字段估算对象空闲时间，只是精度变成分钟级。`server.unixtime` 是 Redis 缓存的系统时间戳，同样每毫秒更新一次。

```c
// 当前分钟时间戳，取低 16 位
unsigned long LFUGetTimeInMinutes(void) {
    return (server.unixtime / 60) & 65535;
}

// 距离 ldt 过去了多少分钟
unsigned long LFUTimeElapsed(unsigned long ldt) {
    unsigned long now = LFUGetTimeInMinutes();
    if (now >= ldt) return now - ldt; // 正常递增
    return 65535 - ldt + now;         // 发生折返
}
```

`ldt` 的更新时机与 LRU 的 `lru` 不同：它不在对象每次被访问时更新，而是在淘汰逻辑执行时更新。淘汰逻辑只会在内存达到 `maxmemory` 设置时触发，并且会在每条指令执行前检查。每次淘汰采用随机策略，随机挑选若干 key，更新其热度，再淘汰热度最低者。由于是随机采样，当 key 数量很多时，`ldt` 的更新可能没有那么及时；不过它本身就是分钟级精度，也没必要更新得过于频繁。

更新 `ldt` 的同时还会衰减 `logc`。衰减算法会用当前 `logc` 减去“对象空闲分钟数除以衰减系数”的结果。衰减系数由 `lfu_decay_time` 控制，默认值为 1；值大于 1 时衰减更慢，等于 0 表示不衰减。该参数可以通过配置项 `lfu-decay-time` 设置。

```c
// 根据空闲时间衰减 logc
unsigned long LFUDecrAndReturn(robj *o) {
    unsigned long ldt = o->lru >> 8;       // 前 16bit
    unsigned long counter = o->lru & 255;  // 后 8bit 为 logc
    // 计算需要衰减的次数
    unsigned long num_periods = server.lfu_decay_time ?
        LFUTimeElapsed(ldt) / server.lfu_decay_time : 0;
    if (num_periods)
        counter = (num_periods > counter) ? 0 : counter - num_periods;
    return counter;
}
```

`logc` 在 key 被访问时更新，但它不是简单加一，而是采用概率递增。当前计数越大，继续加一越困难；`lfu_log_factor` 是难度系数，默认值为 10。这样既能把频次压缩进 8bit，又能让真正的热点逐步累积到较高计数。

```c
// 对数递增计数值，最大饱和到 255
uint8_t LFULogIncr(uint8_t counter) {
    if (counter == 255) return 255; // 已达上限
    double baseval = counter - LFU_INIT_VAL; // 相对新对象初始值
    if (baseval < 0) baseval = 0; // 低于初始值时先归零
    // 当前计数越大，p 越小，加一概率越低
    // lfu_log_factor 默认 10
    double p = 1.0 / (baseval * server.lfu_log_factor + 1);
    double r = (double)rand() / RAND_MAX; // 0 < r < 1
    if (r < p) counter++;
    return counter;
}
```

## 两个容易被忽略的实现细节

### 为什么 Redis 要缓存系统时间戳

平时写业务代码，获取毫秒时间戳往往直接调用系统 API，例如 Java 的 `System.currentTimeMillis` 或 Python 的 `time.time()`。Redis 不能频繁这样做，因为每次获取系统时间戳都是一次系统调用，开销相对明显。Redis 主流程是单线程模型，承受不起这种高频开销，所以它选择缓存时间戳：`server.unixtime` 和 `server.lruclock` 都由定时任务更新，需要时直接读取缓存。

### 为什么读取 lruclock 要用原子操作

Redis 主流程虽然是单线程，但背后还有异步线程在工作，这些线程也可能访问 Redis 时钟，因此 `lruclock` 需要支持多线程读写。`LRU_CLOCK()` 中通常会走 `atomicGet(server.lruclock, lruclock)`，以保证多线程读取时的一致性。

```c
unsigned int LRU_CLOCK(void) {
    unsigned int lruclock;
    if (1000 / server.hz <= LRU_CLOCK_RESOLUTION) {
        // 常规路径：原子读取缓存的时钟
        atomicGet(server.lruclock, lruclock);
    } else {
        // hz 配置过低，缓存时钟不够及时，直接取系统时间
        lruclock = getLRUClock();
    }
    return lruclock;
}
```

## 如何开启 LFU 并观察计数

Redis 4.0 在 `maxmemory-policy` 中增加了两个 LFU 选项：`volatile-lfu` 只对带过期时间的 key 做 LFU 淘汰，`allkeys-lfu` 对所有 key 做 LFU 淘汰。开启后可以用 `object freq` 查看对象的 LFU 计数值。

```
> config set maxmemory-policy allkeys-lfu
OK
> set codehole yeahyeahyeah
OK
> object freq codehole
(integer) 5
> get codehole
yeahyeahyeah
> object freq codehole
(integer) 6
```

新对象的计数初始化为 `LFU_INIT_VAL=5`，访问一次后，计数按概率递增，示例中从 5 变成了 6。

## 小结与思考

LRU 记录“最后一次访问是什么时候”，LFU 则用对数计数器和衰减机制描述“最近访问得有多频繁”。LFU 用 8bit 存频次对数、16bit 存分钟级更新时间，再配合概率递增、时间衰减和随机采样淘汰，在有限对象头空间里实现了更精细的热度判断。

思考题：

1. 能否用 Python 或 Java 写一个简单的 LFU 算法？
2. 如果一开始使用 LRU 模式，后来突然把配置改成 LFU 模式，对象头里的 `lru` 字段会被如何解释？这会对现有对象产生什么影响？

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
