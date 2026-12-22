---
title: "Redisson 分布式锁内幕：加锁、重入、互斥与释放的 Lua 实现"
published: 2023-11-05
description: "拆解 Redisson 分布式锁的加锁、重入、互斥重试与解锁流程，结合 Lua 脚本、Hash 结构和集群槽位讲清底层实现。"
tags: ["分布式", "分布式锁", "Redisson", "Redis", "Lua"]
category: "分布式"
draft: false
---
在 MySQL 实现分布式锁之后，多数企业级系统会把 Redis 或 Zookeeper 作为更常见的选型。Redisson 把加锁、解锁封装成很友好的 API，但 API 之下究竟发生了什么，才是理解分布式锁的关键。本文从一段极简 Demo 出发，拆开 `lock()` 与 `unlock()` 这两个“黑盒”，重点看 Lua 脚本、Hash 结构、可重入、互斥重试以及集群下的节点选择。

## 从一个极简 Demo 说起

先看 Redisson 暴露给业务代码的用法：

```java
// 1. 构造配置对象
Config config = new Config();
config.useClusterServers()
      // 集群模式下配置多个节点地址
      .addNodeAddress("redis://127.0.0.1:7181")
      .addNodeAddress("redis://127.0.0.1:7182")
      .addNodeAddress("redis://127.0.0.1:7183");

// 2. 创建 RedissonClient
RedissonClient redisson = Redisson.create(config);
RLock lock = redisson.getLock("myLock");

// 3. 加锁
lock.lock();
try {
    // 业务逻辑
} finally {
    // 4. 解锁
    lock.unlock();
}
```

整个流程可以概括为三步：准备 Redis 连接、加锁、解锁。第一步的本质是与 Redis Server 建立网络通信并创建客户端实例，真正的技术细节集中在 `lock()` 和 `unlock()` 内部。Demo 里的 `myLock` 不是随手起的名字，它会成为后续 Lua 脚本中的 `KEYS[1]`。

## 加锁：一段 Lua 的三条分支

回顾 Redis 分布式锁的关键点：原子性、过期时间、锁续期和正确释放；从功能上看，还要满足互斥与可重入。Redisson 把这些逻辑放进 Lua 脚本，通过 `evalWriteAsync` 交给 Redis 原子执行。核心代码如下：

```java
// 省略复杂调用链，只保留加锁核心逻辑
<T> RFuture<T> tryLockInnerAsync(long waitTime, long leaseTime, TimeUnit unit,
                                 long threadId, RedisStrictCommand<T> command) {
    return evalWriteAsync(getRawName(), LongCodec.INSTANCE, command,
        "if (redis.call('exists', KEYS[1]) == 0) then " +
        "redis.call('hincrby', KEYS[1], ARGV[2], 1); " +
        "redis.call('pexpire', KEYS[1], ARGV[1]); " +
        "return nil; " +
        "end; " +
        "if (redis.call('hexists', KEYS[1], ARGV[2]) == 1) then " +
        "redis.call('hincrby', KEYS[1], ARGV[2], 1); " +
        "redis.call('pexpire', KEYS[1], ARGV[1]); " +
        "return nil; " +
        "end; " +
        "return redis.call('pttl', KEYS[1]);",
        Collections.singletonList(getRawName()), unit.toMillis(leaseTime), getLockName(threadId));
}
```

这段脚本看似吓人，其实可以拆成三条分支。先明确几个参数：`KEYS[1]` 是锁名，也就是 Demo 中的 `myLock`；`ARGV[1]` 是过期时间，默认场景下为 30 秒；`ARGV[2]` 是形如 `uuid:threadId` 的唯一标识。为什么不用单独的 `threadId`？因为集群部署时不同机器上的线程 ID 可能重复，加上 UUID 才能唯一定位持有者。

### 第一次加锁：锁不存在

脚本第一段判断 `exists`。如果锁不存在，就执行 `hincrby` 写入持有者并把计数设为 1，再用 `pexpire` 设置过期时间，最后返回 `nil`。Redisson 使用 Hash 结构而不是普通字符串，目的就是同时保存“谁持有锁”和“重入次数”。从结构上看，可以理解为：

```text
myLock: {
    uuid:threadId: 1
}
```

这里的 `return nil` 在 Java 侧会体现为返回值 `null`，外层正是通过它判断加锁成功。第一段的流程可以概括为：无锁时创建 Hash、写入持有者、设置过期时间。

![图 01](/images/juejin/distributed/juejin-distributed-lock-06-redisson-lock-lua-internals-01.png)

### 锁重入：持有者就是当前线程

如果锁已经存在，脚本进入第二段，用 `hexists` 判断当前 `uuid:threadId` 是否已经是 Hash 中的字段。如果存在，说明当前线程已经持有这把锁，这次加锁属于重入：执行 `hincrby` 将计数加 1，再执行 `pexpire` 续期，最后返回 `nil` 表示成功。比如线程 1 重入一次后，结构会变成：

```text
myLock: {
    uuid:线程1: 2
}
```

重入逻辑并不复杂：计数加一、重新续期。它解决的是同一线程在嵌套调用或重复调用中再次获取同一把锁的问题。

![图 02](/images/juejin/distributed/juejin-distributed-lock-06-redisson-lock-lua-internals-02.png)

### 互斥：锁被其他线程持有

如果锁存在，但 Hash 中并没有当前线程的 `uuid:threadId`，说明锁被其他线程持有。脚本走到最后一行：

```lua
return redis.call('pttl', KEYS[1]);
```

它返回锁的剩余过期时间。外层 `lock()` 拿到非 `null` 的返回值后，就知道抢锁失败，于是进入重试流程。简化后的核心代码大致如下：

```java
private void lock(long leaseTime, TimeUnit unit, boolean interruptibly)
        throws InterruptedException {
    long threadId = Thread.currentThread().getId();
    // tryAcquire 内部执行上面完整的 Lua 脚本
    Long ttl = tryAcquire(-1, leaseTime, unit, threadId);
    // 返回 null 表示加锁成功
    if (ttl == null) {
        return;
    }
    try {
        while (true) {
            // 重新尝试抢锁
            ttl = tryAcquire(-1, leaseTime, unit, threadId);
            if (ttl == null) {
                break;
            }
            // 省略等待、订阅等细节，核心是失败后继续重试
        }
    } finally {
        // 省略清理逻辑
    }
}
```

判断逻辑很直接：Lua 返回 `null` 就代表加锁成功；返回剩余时间，就代表发生了互斥，需要等待并重试。这里的重试只是骨架，真实实现中还会结合等待时间、订阅通知等机制。

![图 03](/images/juejin/distributed/juejin-distributed-lock-06-redisson-lock-lua-internals-03.png)

加锁阶段可以归纳为三条分支：无锁时创建 Hash 并返回成功；当前线程已持有时增加重入计数并续期；其他线程持有时返回剩余时间，由外层重试。它同时覆盖了原子性、过期时间、可重入和互斥性。

## 解锁：不是简单 DEL

释放锁不能直接 `del key`，因为存在重入计数：如果当前线程还持有两层锁，直接删除会把其他重入层也一起释放。Redisson 的解锁同样通过 Lua 完成：

```java
protected RFuture<Boolean> unlockInnerAsync(long threadId) {
    return evalWriteAsync(getRawName(), LongCodec.INSTANCE, RedisCommands.EVAL_BOOLEAN,
        "if (redis.call('hexists', KEYS[1], ARGV[3]) == 0) then " +
        "return nil;" +
        "end; " +
        "local counter = redis.call('hincrby', KEYS[1], ARGV[3], -1); " +
        "if (counter > 0) then " +
        "redis.call('pexpire', KEYS[1], ARGV[2]); " +
        "return 0; " +
        "else " +
        "redis.call('del', KEYS[1]); " +
        "redis.call('publish', KEYS[2], ARGV[1]); " +
        "return 1; " +
        "end; " +
        "return nil;",
        Arrays.asList(getRawName(), getChannelName()), LockPubSub.UNLOCK_MESSAGE,
        internalLockLeaseTime, getLockName(threadId));
}
```

解锁流程可以分三步理解。第一步，`hexists` 判断当前线程是否持有锁；如果不持有，直接返回 `nil`，避免误删别人的锁或处理已经过期的锁。第二步，持有锁时执行 `hincrby` 将重入计数减 1；如果减完后计数仍大于 0，说明还有重入层，不能删除锁，只需重新 `pexpire` 续期并返回 0。第三步，如果计数已经归零，说明这是最后一层锁，执行 `del` 删除 Key，并通过 `publish` 发布解锁消息，通知正在等待的订阅者，最后返回 1 表示释放完成。

![图 04](/images/juejin/distributed/juejin-distributed-lock-06-redisson-lock-lua-internals-04.png)

## 集群下锁落在哪个节点

Demo 配置的是三节点集群，那么 `lock()` 时到底向哪台机器加锁？答案是只向一台目标节点加锁。Redis Cluster 将 16384 个槽位分配到各主节点，一个 Key 会先通过哈希计算出所属槽位，再根据槽位找到对应节点。Redisson 中的节点选择逻辑可以简化为：

```java
private NodeSource getNodeSource(String key) {
    // 计算 key 所属的 slot
    int slot = connectionManager.calcSlot(key);
    // 根据 slot 选择对应节点
    return new NodeSource(slot);
}
```

也就是说，锁 Key 落在哪个槽位，就由哪个节点执行对应的 Lua 脚本，而不是把同一把锁同时写到所有节点。三节点示例中，每台节点各承担一部分槽位；理解这一点，有助于排查集群环境下锁为什么只出现在某个节点，以及为什么 Lua 脚本能在单节点内保持原子执行。

## 小结

Redisson 的分布式锁实现可以浓缩为“加锁三段 Lua + 解锁一套计数逻辑”：

- 无锁时，`exists` 为 0，创建 Hash、写入持有者、设置过期时间并返回 `nil`。
- 锁重入时，`hexists` 命中当前线程标识，计数加 1、重新续期并返回 `nil`。
- 互斥时，锁由其他线程持有，返回 `pttl` 剩余时间，外层进入重试。
- 解锁时，非持有者直接返回；持有者计数减 1，未归零则续期，归零则删除 Key 并发布解锁消息。

到这里，原子性、过期时间、可重入、互斥和正确释放都已经串起来了。还有一个关键机制没有展开，那就是大名鼎鼎的 watchDog 锁续期：当业务执行时间超过锁的过期时间时，Redisson 如何避免锁被提前释放？这将是下一篇要重点吃透的内容。

> 本文基于本人已购掘金小册《Hello，分布式锁》（编程界的小學生）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
