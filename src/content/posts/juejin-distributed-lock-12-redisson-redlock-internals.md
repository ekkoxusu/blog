---
title: "彻底拆解 Redisson RedLock：从过半加锁思想到模板源码"
published: 2024-03-05
description: "从设计思想、加解锁流程到 Redisson 源码，拆解 RedLock 的过半机制、容错边界与性能代价，并给出模板模式实现要点。"
tags: ["分布式", "分布式锁", "RedLock", "Redisson", "Redis"]
category: "分布式"
draft: false
---
前面先讲联锁，并不是为了凑章节顺序，而是因为 RedLock 的底层实现直接复用了联锁的骨架。理解了联锁的「多个小锁拼成一把大锁」之后，再看红锁会轻松很多。本文不急着钻进源码，而是先厘清 RedLock 的设计思想、加解锁流程、注意事项和争议，再通过一个 Redisson 示例进入模板源码，看看它是如何在联锁基础上放宽失败条件的。

## 一、RedLock 的设计思想

红锁（RedLock）是 Redis 实现分布式锁时讨论度很高的一种方案，也被视为相对更安全可靠的手段。它的核心思路可以概括为：准备多个彼此独立的 Master 节点，并且每个 Master 不部署 Slave，例如 5 个实例；客户端依次向这些实例申请加锁，只要有超过半数节点成功，即 `5 / 2 + 1 = 3` 个节点成功，就认为整体加锁成功；释放锁时再逐个节点释放。

这种设计带来的好处很直接：如果其中一台 Master 宕机，仍有其他节点持有锁，业务不会立刻失去互斥保障，从而缓解单点故障；同时，每个 Master 都没有 Slave，也就避开了主从复制延迟导致的数据不一致问题。

完整流程可以拆成以下几步：

1. 先记录当前服务器时间，精确到毫秒，作为后续计算总耗时的基准。
2. 客户端向 N 个 Master 节点请求加锁，例如 5 个 Master 就向 5 个实例发起申请。
3. 请求单个 Redis 实例时，需要设置网络连接和响应超时时间，避免某个实例已经不可用，客户端仍被长时间阻塞。这里的关键约束是：**获取锁的超时时间要远小于锁本身的超时时间**。例如锁过期时间为 10 秒，单次请求超时可以放在 5～50 毫秒之间。若客户端等待响应超时，应立即转向下一个 Redis 实例。
4. 只有在大多数节点上拿到锁，且总获取时间小于锁的超时时间，才认定锁获取成功。大多数节点的计算方式通常是 `(n / 2) + 1`。总获取时间可以用当前时间减去第 1 步记录的时间得到。
5. 如果加锁成功，锁真正可用的超时时间应为初始锁超时时间减去总获取耗时。因为加锁过程本身已经消耗了一部分租期。
6. 如果加锁失败，无论是成功节点数没有过半，还是总耗时已经超过锁的释放时间，都需要把已经设置过锁的 Master 上的锁删除，避免残留。

这五步建议反复读几遍。第一次接触时容易忽略「总耗时」和「有效租期」的关系：多节点加锁不是瞬时完成的，前两个节点加锁成功，不代表第三个节点上设置的锁仍然有意义；如果耗时已经超过锁过期时间，前面的锁可能已经失效了。

实际落地时还有两个容易踩的细节：

- 多个 Redis Master 所在机器的时间必须同步。RedLock 依赖时间窗口判断锁是否仍有效，时钟漂移会破坏这个前提。
- 挂掉的 Redis 实例重新启动时要延迟一段时间，例如延迟 1 分钟，只要大于锁的超时时间即可。原因在于：假设 3 台 Master 中有 2 台加锁成功，随后其中一台宕机，释放锁时宕机节点不会执行删除；如果它立刻恢复，可能会看到尚未过期的旧锁，进而引发难以预料的问题。

当然，RedLock 也不是没有代价：

- 实现原理复杂，流程步骤多，异常分支不少。
- 它依然不是绝对安全的加锁方式。例如给 5 个 Master 加锁，锁的有效期为 3 秒，但由于网络抖动等原因，前 3 台加完锁时已经接近或超过 3 秒，后面的节点尚未处理，前面 3 台上的锁却已过期。此时另一个线程可能重新在前 3 台上加锁成功，并按过半原则认为整体成功，于是两个线程同时持有锁，互斥性被破坏。
- 性能相对较低，因为每次加锁都要与多个 Redis 实例建立连接、发送命令。

国外也有研究者对 RedLock 的安全性提出过质疑，Redis 作者则持不同看法，相关讨论可以延伸阅读文末的「红锁博弈论」。

回到实现层面：红锁和联锁的相似度很高，都是把多把小锁组成一把大锁。区别在于，联锁要求全部成功，红锁允许失败，只要成功数量达到 `(n / 2) + 1` 即可。联锁的本质是维护一个 `List<锁> locks`，加锁和解锁时遍历集合，把真正的加解锁动作交给集合里的每把锁完成，自身只做上层编排。

那么，能否把公共流程抽成模板方法，再给子类留一个「允许失败个数」的抽象方法？这样联锁允许失败 0 个，红锁允许失败 `锁总数 - 最小成功数` 个。Redisson 的实现正是沿着这个思路展开的。

## 二、源码剖析

先看一个官方风格的 Demo，构造方式与联锁几乎一致：把多个锁组合成一把大锁。

```java
RLock lock1 = redissonInstance1.getLock("lock1");
RLock lock2 = redissonInstance2.getLock("lock2");
RLock lock3 = redissonInstance3.getLock("lock3");

RedissonRedLock lock = new RedissonRedLock(lock1, lock2, lock3);
// 同时向 lock1、lock2、lock3 加锁
// 红锁在大部分节点上加锁成功就算成功
lock.lock();
// ...
lock.unlock();
```

接下来看红锁的完整类，代码非常清爽：

```java
public class RedissonRedLock extends RedissonMultiLock {

    public RedissonRedLock(RLock... locks) {
        super(locks);
    }

    @Override
    // 允许失败的数量
    protected int failedLocksLimit() {
        // 总数 - 最小成功数，例如 3 把锁允许失败 3 - 2 = 1 个
        return locks.size() - minLocksAmount(locks);
    }

    // 半数以上，例如 3 把锁时为 3 / 2 + 1 = 2
    protected int minLocksAmount(final List<RLock> locks) {
        return locks.size() / 2 + 1;
    }

    // 计算每把锁的等待时间
    @Override
    protected long calcLockWaitTime(long remainTime) {
        return Math.max(remainTime / locks.size(), 1);
    }

    // 解锁
    @Override
    public void unlock() {
        unlockInner(locks);
    }
}
```

红锁本身只重写了几个策略方法，核心流程都在父类 `RedissonMultiLock` 中。父类负责遍历锁集合、逐个加锁、处理失败和回滚，子类则告诉它「最少成功多少把」「最多允许失败多少把」「每把锁等待多久」。

联锁的父类模板原本是逐把加锁，失败一个就整体失败；红锁要做的是在遍历过程中记录成功数量，并在达到最小成功数时提前结束。实现上有两个关键点：用 `List<RLock> acquiredLocks` 保存已经加锁成功的锁；判断条件写成 `locks.size() - acquiredLocks.size() == failedLocksLimit()`。

例如 3 把锁，成功 2 把后，`3 - 2 = 1`，正好等于允许失败数，此时可以 `break`，最终返回加锁成功。加锁源码节选如下，核心逻辑位于 `RedissonMultiLock`：

```java
@Override
public boolean tryLock(long waitTime, long leaseTime, TimeUnit unit) throws InterruptedException {
    // 保存加锁成功的锁
    List<RLock> acquiredLocks = new ArrayList<>(locks.size());
    for (ListIterator<RLock> iterator = locks.listIterator(); iterator.hasNext();) {
        try {
            // 省略 tryLock 加锁代码，前文已讲过
        } catch (RedisResponseTimeoutException e) {
            // 省略加锁异常处理代码，前文已讲过
        }

        if (lockAcquired) {
            // 加锁成功，记录到集合中
            acquiredLocks.add(lock);
        } else {
            // 加锁失败时，判断是否已达到允许失败上限
            // 例如 3 把锁成功 2 把：3 - 2 = 1，正好允许失败 1 把
            if (locks.size() - acquiredLocks.size() == failedLocksLimit()) {
                break;
            }
        }
    }
    // 省略续期代码，前文已讲过
    return true;
}
```

![图 01](/images/juejin/distributed/juejin-distributed-lock-12-redisson-redlock-internals-01.png)

如果上面的条件不成立，说明当前失败次数还没有达到允许上限，或者已经超出上限。此时继续判断 `failedLocksLimit` 是否为 0：

- 若为 0，代表已经没有失败额度，本次加锁失败，需要释放已经加锁成功的节点。
- 若不为 0，说明仍在允许失败范围内，把剩余允许失败次数减 1，继续下一轮循环。

源码片段如下：

```java
int failedLocksLimit = failedLocksLimit();

if (locks.size() - acquiredLocks.size() == failedLocksLimit()) {
    break;
}

// 允许失败次数为 0，说明已经超出容错范围，本次加锁失败
if (failedLocksLimit == 0) {
    // 释放已经加锁成功的锁
    unlockInner(acquiredLocks);

    // 如果是不等待的重试模式，则直接失败
    if (waitTime == -1) {
        return false;
    }

    // 还原允许失败次数
    failedLocksLimit = failedLocksLimit();
    // 清空已成功集合
    acquiredLocks.clear();
    // 将迭代器回退到起点
    while (iterator.hasPrevious()) {
        iterator.previous();
    }
} else {
    // 仍在允许失败范围内，扣减一次失败额度后继续
    failedLocksLimit--;
}
```

![图 02](/images/juejin/distributed/juejin-distributed-lock-12-redisson-redlock-internals-02.png)

把加锁流程压缩成一句话：先设置允许失败个数，遍历时记录成功数和失败数；成功数达到最小成功数，直接结束并返回成功；失败数超出允许范围，则释放全部已加锁节点并进入重试或失败处理。

那么加锁失败后的释放动作怎么做？答案是遍历锁集合并调用异步解锁 API。红锁依然只是上层框架，真正删除锁的逻辑由集合中的每一把小锁完成。

```java
protected void unlockInner(Collection<RLock> locks) {
    locks.stream()
        .map(RLockAsync::unlockAsync)
        .forEach(RFuture::awaitUninterruptibly);
}
```

![图 03](/images/juejin/distributed/juejin-distributed-lock-12-redisson-redlock-internals-03.png)

## 三、总结

RedLock 的原理和源码都不算庞杂，关键点可以归纳为：

- 使用多个彼此独立的 Redis 实例，每个实例只部署 Master，不部署 Slave，以此缓解单点故障，并规避主从同步延迟和数据不一致。
- 加锁和解锁都面向全部 Redis 实例发起请求；加锁成功节点数达到实例数的一半以上，即视为整体加锁成功，也就是过半机制。
- 源码采用模板设计模式：`RedissonRedLock` 继承 `RedissonMultiLock`，只重写允许失败个数、最小成功数等策略方法，公共流程复用父类模板。

落地时还需要记住三个边界：每台 Redis 实例所在服务器时间必须保持一致；RedLock 并非绝对 100% 安全，只是在 Redis 分布式锁方案中相对可靠；性能开销高于单实例方案，因为需要多次建立连接和发送加锁命令。

至此，Redis 实现分布式锁的几种方式已经梳理完毕。红锁相对安全，但实现复杂、性能偏低。那么是否存在安全性相当或更高、同时原理更易理解的方式？下一篇会进入 Zookeeper，分析它实现分布式锁的核心思想与关键源码。

## 四、参考文献

- [红锁博弈论](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)

> 本文基于本人已购掘金小册《Hello，分布式锁》（编程界的小學生）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
