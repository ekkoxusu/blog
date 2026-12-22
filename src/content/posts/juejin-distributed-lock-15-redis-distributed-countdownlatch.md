---
title: "用 Redis 实现分布式 CountDownLatch：闭锁语义与 Lua 落地"
published: 2024-05-05
description: "从闭锁语义出发，拆解用 Redis 实现分布式 CountDownLatch 的三个核心动作，并对比 Semaphore 的适用差异。"
tags: ["分布式", "分布式锁", "Redis", "CountDownLatch", "Lua"]
category: "分布式"
draft: false
---
上一篇用 Curator 的 Semaphore 讨论了分布式限流，并留下“用 Redis 实现限流工具”的思考题。这一篇换个方向：不急着做限流，而是研究一个和信号量语义相近、但行为完全不同的同步组件——分布式 CountDownLatch（闭锁）。理解它之后，再回头看 Redis 分布式锁、信号量、闭锁，会发现底层套路都是“原子状态 + 等待/通知 + 清理”。文末同样留一个作业：如果用 Zookeeper 实现 CountDownLatch，应该怎么设计？

## 先把闭锁语义说清楚

CountDownLatch 可以理解成“先设一个门槛数 N，再让 N 个工作线程各自完成自己的任务；每完成一个就把计数减一，直到计数为 0，主线程才从等待中返回”。如果计数还没归零，调用等待方法的线程就保持阻塞，等待点之后的逻辑不会执行。

单机场景里，JDK 自带的 CountDownLatch 很常见。例如参数校验：把多个校验项拆成并行任务，每个任务只负责一部分规则，主线程调用 await 等待全部校验完成，再继续执行业务主流程。分布式 CountDownLatch 在实际项目中未必高频，但它非常适合作为学习载体：把“计数如何初始化、线程如何阻塞、谁负责唤醒”这三个问题想明白，Redis 侧的分布式同步组件就不再神秘。

从需求看，它至少要提供三个动作：

1. **初始化计数**：设置需要等待多少个工作线程完成，主逻辑才能继续。
2. **阻塞等待**：业务代码调用 await 后停住；计数仍大于 0 时不能继续。
3. **递减计数**：每个工作线程完成后调用 countDown，把计数减一；减到 0 时释放等待方。

下面按照这三个动作拆解 Redis 侧的实现。

## 三个动作的调用形态

接口使用方式可以写成这样：

```java
public String test() {
    // 允许先执行的前置逻辑
    xxx();
    // 计数未归零时，这里会阻塞
    await();
    // 全部工作线程完成后才会执行
    yyy();
    return "done";
}
```

这里的 `xxx()` 由多个线程执行，执行完毕后各自调用 `countDown()`。`yyy()` 是否需要执行，取决于第 1 步设置的计数是否已经被减到 0。也就是说，`await()` 承担“等待方”，`countDown()` 承担“完成方”，而 `trySetCount()` 负责初始化门槛。

## Redis 侧的关键实现

Redis 实现的核心是把“初始化、递减、唤醒”做成原子操作。通常会用到两个键：一个保存计数，另一个作为发布订阅频道，用来通知等待方计数发生变化。

### trySetCount：只初始化一次

计数不能允许重复覆盖，否则语义会乱：主线程设了 5，另一个线程又设成 10，等待方就无法判断到底该等多少。因此初始化脚本先检查键是否存在，不存在才写入，并发布一次通知。核心 Lua 如下：

```lua
if redis.call('exists', KEYS[1]) == 0 then
    redis.call('set', KEYS[1], ARGV[2])
    redis.call('publish', KEYS[2], ARGV[1])
    return 1
else
    return 0
end
```

对应的方法可以命名为 `trySetCountAsync(long count)`，其中 `KEYS[1]` 是计数键，`KEYS[2]` 是通知频道，`ARGV[2]` 保存传入的计数，`ARGV[1]` 是发布消息。脚本逻辑可以用三点概括：

- 先用 `exists` 判断计数资源是否已存在；
- 不存在时用 `set` 写入计数，并通过 `publish` 通知订阅方；
- 已存在则返回 0，拒绝重复设置。

![图 01](/images/juejin/distributed/juejin-distributed-lock-15-redis-distributed-countdownlatch-01.png)

这里的返回值为 1/0，调用方可以据此判断初始化是否成功。分布式场景下，这种“先判断再写入”的动作必须放进 Lua，才能避免多个客户端同时初始化的竞态。

### await：计数大于 0 就阻塞

等待方的入口通常包括一个查询当前计数的方法，以及一个阻塞方法。代码形态如下：

```java
// 获取当前剩余计数
public long getCount() {
    return get(getCountAsync());
}

public void await() throws InterruptedException {
    try {
        // 只要计数仍大于 0，就继续等待
        while (getCount() > 0) {
            future.getNow().getLatch().await();
        }
    } finally {
        unsubscribe(future);
    }
}
```

这段逻辑的关键是 `while`，不是 `if`。因为等待过程可能被通知唤醒，但唤醒时计数不一定已经归零；只有再次检查 `getCount() > 0`，才能确保真正满足“计数为 0”的条件。等待原语可以理解为基于订阅通知的阻塞机制，`finally` 中退订，避免等待结束后还占用订阅资源。

当计数大于 0 时，调用 `await()` 的线程停在等待点，后续逻辑不会执行；每发生一次 `countDown()`，计数减一；当计数减到 0，等待方被唤醒并跳出循环。

![图 02](/images/juejin/distributed/juejin-distributed-lock-15-redis-distributed-countdownlatch-02.png)

### countDown：递减、清理与通知

完成方的动作看起来简单，但同样需要保证原子性：先减一，再根据结果决定是否清理键、是否通知等待方。Lua 可以写成：

```lua
local v = redis.call('decr', KEYS[1])
if v <= 0 then
    redis.call('del', KEYS[1])
end
if v == 0 then
    redis.call('publish', KEYS[2], ARGV[1])
end
```

对应的 `countDownAsync()` 只需要执行这段脚本。它的执行顺序值得注意：

- `decr` 把计数减一；
- 如果结果小于等于 0，说明计数已经用完甚至出现异常递减，删除计数键，避免负值长期残留；
- 如果结果恰好等于 0，发布通知，让等待方重新检查并退出阻塞。

把递减、删除和发布放在同一个 Lua 脚本里，可以避免“计数已经归零但通知没发出”或“通知发出时计数还没归零”的中间状态。`countDown()` 被调用 N 次后，计数从 N 走到 0，`await()` 才不再阻塞。

![图 03](/images/juejin/distributed/juejin-distributed-lock-15-redis-distributed-countdownlatch-03.png)

## 把流程串起来

整个闭锁的生命周期可以概括成下面这条链路：

1. 主流程调用 `trySetCount(N)`，写入计数 N；
2. 主流程调用 `await()`，因为计数大于 0 而阻塞；
3. N 个工作线程各自完成任务，每完成一个调用一次 `countDown()`；
4. 第 N 次递减使计数变为 0，脚本删除计数键并发布通知；
5. 等待方收到通知后重新读取计数，发现已经为 0，结束阻塞并继续执行。

| 动作 | 关键 Redis 操作 | 作用 |
| --- | --- | --- |
| `trySetCount` | `exists`、`set`、`publish` | 原子初始化计数，拒绝重复设置 |
| `await` | 查询计数 + 等待通知 | 计数未归零时阻塞等待方 |
| `countDown` | `decr`、`del`、`publish` | 递减计数，归零时清理并唤醒等待方 |

可以用一个课堂场景帮助记忆：班里 10 个学生，老师先设置 `trySetCount(10)`，然后点名；每点到一个学生就执行一次 `countDown()`。10 个学生都到齐后计数变成 0，老师才开始讲课。这里的“老师讲课”就是 `await()` 后面的业务逻辑。

## 与 Semaphore 的区别

这两个组件名字里都带“同步”味道，面试中也常被放在一起问，但它们的语义并不一样。

Semaphore 是信号量，强调“同时允许多少个线程进入”。它常用于限流：设置 N 个许可，线程获取许可后才能执行，释放一个许可后，其他线程就能继续抢占许可进入临界区。

CountDownLatch 是闭锁，强调“等 N 个线程完成后，等待方才能继续”。它的计数通常只减不增，归零后释放等待方，具有明显的阻塞等待特征。

| 对比项 | Semaphore | CountDownLatch |
| --- | --- | --- |
| 核心语义 | 控制并发进入数量 | 等待一组任务全部完成 |
| 计数变化 | 获取减少、释放增加 | 完成一个减少一个，通常不增加 |
| 典型用途 | 限流、资源池许可 | 并行任务汇聚、主流程等待 |
| 释放后的行为 | 其他线程可继续抢许可 | 等待方继续执行，任务方已完成 |

换成更直白的话：信号量是“释放一个名额，其他线程就能继续抢”；闭锁是“所有被等待的任务都完成，等待方才能继续走”。闭锁的重点不在并发进入，而在等待条件满足。

## 留一个作业

本文用 Redis 的“计数键 + 发布订阅 + Lua 原子脚本”实现了分布式 CountDownLatch 的三个核心动作。下一篇或练习可以换一种存储介质：如果改用 Zookeeper，该如何实现同样的闭锁？可以思考临时顺序节点、子节点数量变化监听、以及如何保证计数初始化和递减的原子性。把 Redis 与 Zookeeper 两套方案对照起来，分布式同步组件的设计脉络会更清楚。

> 本文基于本人已购掘金小册《Hello，分布式锁》（编程界的小學生）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
