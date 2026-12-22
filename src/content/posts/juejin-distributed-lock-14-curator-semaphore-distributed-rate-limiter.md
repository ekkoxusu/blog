---
title: "用 Zookeeper 实现一个分布式限流工具：Curator Semaphore 源码剖析"
published: 2024-04-15
description: "剖析 Curator 分布式信号量如何用临时顺序节点与双锁机制实现并发控制，并讲清不可重入锁的设计思路。"
tags: ["分布式", "分布式锁", "分布式限流", "Zookeeper", "Curator"]
category: "分布式"
draft: false
---
前面几篇把分布式锁的原理与源码基本梳理完了。这次换个目标：不实现锁，改用锁的设计思想实现一个分布式限流工具。选题仍是 Zookeeper，但重点不在功能本身，而在背后的设计推演：先给需求，再设计方案，最后对照方案进入源码。

## 一、需求场景：从单机限流到分布式限流

所谓限流，是限制某个方法在同一时刻最多允许多少线程进入。举个假设场景：假设我们做了一个 IM 系统，单节点按容量只能支撑 1000 人同时在线聊天，但它上线后热度很高，十万用户都想挤进来。若不设上限，服务很容易被压垮；合理做法是限制并发连接数，超出的请求排队等待，直到有人下线腾出名额再放行。

限流分两种粒度：单机限流指单个 JVM 内的并发上限，分布式限流指整个集群维度共享同一个上限。前面反复讲单机与分布式的区别，这里不再重复。难点在于：一个跨节点的并发计数器，如何既准确又不死锁地维护。

## 二、方案推演：一个分布式的 Semaphore

动手前先设计方案。JDK 的 `Semaphore` 正好符合需求：它允许指定数量的客户端同时持有许可，拿不到就阻塞。问题变成：如何把这份语义搬到 Zookeeper 集群上。

拆开来看，需要回答四个问题：

1. 并发上限由谁决定？需要一个可配置的许可总数（`maxLeases`），由构造器传入。
2. 某个客户端已获得许可，这件事在 Zookeeper 里怎么表示？用临时顺序节点：每成功占用一个名额，就在指定目录下创建一个临时顺序节点。节点由会话持有，客户端宕机后会自动消失，不会留下名额无法收回。
3. 当前占用了多少名额？对锁目录执行 `getChildren()`，统计子节点数量即可。
4. 名额已满时怎么办？直接丢弃请求对调用方太不友好，因此选择阻塞等待：数量没超限就放行，超限就 `wait()`；其他客户端释放名额时删除节点，触发监听器，再 `notifyAll()` 唤醒，线程回到循环里重新抢名额。

至此方案成形：临时顺序节点表示占用，子节点数量表示并发量，`synchronized` + `wait/notifyAll` 做阻塞唤醒，Watcher 负责在释放时通知。接下来看 Curator 的 `InterProcessSemaphoreV2` 怎样逐条实现。

## 三、源码对照：逐个拆解实现细节

### 1. 并发上限：maxLeases

```java
// org.apache.curator.framework.recipes.locks.InterProcessSemaphoreV2
// 省略其他代码
private InterProcessSemaphoreV2(CuratorFramework client, String path, int maxLeases, SharedCountReader count) {
    // 若传入动态计数器则以其当前值作为上限，否则使用构造器指定的固定值
    this.maxLeases = (count != null) ? count.getCount() : maxLeases;
}
```

`maxLeases` 就是同时允许持有许可的客户端数量，通过构造器由使用者传入，与方案完全一致。

### 2. 获得名额：创建临时顺序节点

```java
// org.apache.curator.framework.recipes.locks.InterProcessSemaphoreV2#internalAcquire1Lease
// 省略其他代码
private InternalAcquireResult internalAcquire1Lease(ImmutableList.Builder<Lease> builder,
                                                   long startMs, boolean hasWait, long waitMs) throws Exception {
    // 申请一个名额，等价于创建一个临时顺序节点
    PathAndBytesable<String> createBuilder = client
        .create()
        .creatingParentContainersIfNeeded()
        .withProtection()
        .withMode(CreateMode.EPHEMERAL_SEQUENTIAL);
    // ...
}
```

`EPHEMERAL_SEQUENTIAL` 同时提供两项能力：会话级生命周期保证节点不会残留；顺序编号让后续可以做顺序控制。

### 3. 判断是否超限：统计子节点数量

有了上限，也有了表示占用的节点，接下来只需比较两者：

```java
// org.apache.curator.framework.recipes.locks.InterProcessSemaphoreV2#internalAcquire1Lease
// 省略其他代码
for (;;) {
    // 获取目录下所有节点，即当前已占用的名额数；同时注册监听器
    children = client.getChildren().usingWatcher(watcher).forPath(leasesPath);
    // 已占用数量未超过上限，直接跳出循环视为拿到名额
    if (children.size() <= maxLeases) {
        break;
    }
}
```

逻辑很简单：节点数没超过 `maxLeases` 就放行，同时拿到一个 `Lease` 句柄。

### 4. 超限时阻塞：wait 与唤醒时机

超限分支只需加一个 `wait()`：

```java
// org.apache.curator.framework.recipes.locks.InterProcessSemaphoreV2#internalAcquire1Lease
// 省略其他代码
for (;;) {
    children = client.getChildren().usingWatcher(watcher).forPath(leasesPath);
    if (children.size() <= maxLeases) {
        break;
    }
    // 名额已满，挂起当前线程，等待释放通知
    wait();
}
```

![图 01](/images/juejin/distributed/juejin-distributed-lock-14-curator-semaphore-distributed-rate-limiter-01.png)

线程被挂住，业务逻辑自然无法执行，等于请求被挡在门外。但一直阻塞显然不行，唤醒的时机在哪里？

### 5. 释放时的唤醒：删除节点 + Watcher 回调

先看释放动作。Curator 返回的 `Lease` 是一个可关闭的句柄，关闭即删除对应节点：

```java
// org.apache.curator.framework.recipes.locks.InterProcessSemaphoreV2#makeLease
// 省略其他代码
private Lease makeLease(final String path) {
    return new Lease() {
        @Override
        public void close() throws IOException {
            try {
                // 释放名额：删除临时顺序节点
                client.delete().guaranteed().forPath(path);
            }
            // ...
        }
    };
}
```

这里只有删除，看不到任何 `notify`。答案在获取 `children` 时注册的 `watcher`：

```java
// InterProcessSemaphoreV2 的监听器
private final Watcher watcher = new Watcher() {
    @Override
    public void process(WatchedEvent event) {
        // 目录发生变化（子节点被删除）时，触发后续唤醒动作
        client.postSafeNotify(InterProcessSemaphoreV2.this);
    }
};

// org.apache.curator.framework.CuratorFramework#postSafeNotify
default CompletableFuture<Void> postSafeNotify(Object monitorHolder) {
    return runSafe(() -> {
        synchronized (monitorHolder) {
            // 唤醒所有在该对象监视器上 wait() 的线程
            monitorHolder.notifyAll();
        }
    });
}
```

链路打通了：申请时通过 `usingWatcher` 监听目录，释放时删除节点，Zookeeper 把变更推给监听器，回调里执行 `notifyAll()`，阻塞线程被唤醒，回到 `for(;;)` 再查子节点抢名额；如果名额仍被占用，就再次 `wait()`。

![图 02](/images/juejin/distributed/juejin-distributed-lock-14-curator-semaphore-distributed-rate-limiter-02.png)

到这里，方案中的阻塞与唤醒完全落地。但继续推敲流程，会发现一个不易察觉的竞态。

## 四、竞态与双锁：方案外的补救设计

观察加锁步骤：先创建临时节点，再统计子节点数量决定放行还是阻塞。这套操作由两步组成，本身不是原子的。设想上限为 3，恰好 4 个客户端几乎同时进入：四者都先创建了节点，随后各自 `getChildren()` 都读到 4，于是四个线程统统判定超限并进入 `wait()`。结果是没有任何一个客户端拿到名额，也没有任何节点会被释放（因为没人持有 `Lease` 去 close），从而形成死锁。

修复思路很直接：把这两步变成不可分割的整体。用什么做互斥？正好用前一篇刚讲过的分布式锁。

```java
// org.apache.curator.framework.recipes.locks.InterProcessSemaphoreV2#internalAcquire1Lease
// 省略其他代码

// 复用上一篇剖析的公平可重入互斥锁
private final InterProcessMutex lock;

private InternalAcquireResult internalAcquire1Lease(ImmutableList.Builder<Lease> builder,
                                                   long startMs, boolean hasWait, long waitMs) throws Exception {
    // 先上互斥锁，保证“创建节点 + 判断数量”两步是原子的
    lock.acquire();

    try {
        // 创建临时顺序节点
        // ...
        for (;;) {
            // 获取当前已占用数量，未超限则 break 放行，否则 wait() 阻塞
            // ...
        }
    } finally {
        // 拿到名额后释放互斥锁，让下一个客户端进入临界区；
        // 若上面已经被 wait() 挂起，则暂时走不到这里
        lock.release();
    }
}
```

走一遍流程验证：客户端 1 先抢到互斥锁，创建信号量节点、统计数量未超限，跳出循环后在 `finally` 中释放互斥锁，其他客户端才能进入临界区。如果它统计后发现超限并 `wait()`，此时它并没有进入 `finally`，互斥锁仍被持有，其余客户端只能在互斥锁上排队。等客户端 1 被唤醒并拿到名额、执行完 `finally` 后，排队的客户端才会被逐个放行。

![图 03](/images/juejin/distributed/juejin-distributed-lock-14-curator-semaphore-distributed-rate-limiter-03.png)

这套双锁组合带来的不仅是原子性。因为底层的 `InterProcessMutex` 是公平的可重入锁，节点按顺序排队、后一个节点监听前一个节点，释放时不必广播全部，只需下一个节点的监听器被触发后自行 `notifyAll()`。公平性与唤醒开销一并解决。

## 五、顺带解决的一个问题：不可重入互斥锁

细看 `InterProcessSemaphoreV2`，发现它没有任何重入计数逻辑——前一篇的可重入锁依靠 `LockData` 里的原子整型记录重入次数，而信号量里找不到对应结构。也就是说，它是一个不可重入的分布式锁。

那么想实现一个不可重入的互斥分布式锁，是否要复制粘贴改写？不必。把这句话再读一遍：信号量的语义是允许 N 个客户端同时持有，且不可重入。只要把 N 取成 1，就是同一时刻仅一个客户端能持有、且不会重入的互斥锁。

Curator 正是这么做的：

```java
// org.apache.curator.framework.recipes.locks.InterProcessSemaphoreMutex
public InterProcessSemaphoreMutex(CuratorFramework client, String path) {
    // 许可数为 1，等价于不可重入的互斥锁
    this.semaphore = new InterProcessSemaphoreV2(watcherRemoveClient, path, 1);
}
```

一个通用组件通过参数覆盖两种场景，这比继承并重写要优雅得多。

## 六、小结与动手练习

回顾本篇核心：

- 表示占用：临时顺序节点，会话断则名额自动归还；
- 统计并发：`getChildren()` 统计子节点数量，与 `maxLeases` 比较；
- 阻塞唤醒：`wait()` 配合 Watcher 回调中的 `notifyAll()`；
- 保证原子：在临界区外套一层互斥锁，形成“信号量 + 互斥锁”的双锁结构；
- 扩展复用：许可数设为 1，即可得到不可重入互斥锁。

用一张图收束整体结构：

![图 04](/images/juejin/distributed/juejin-distributed-lock-14-curator-semaphore-distributed-rate-limiter-04.png)

留一个动手练习：本篇的推演完全基于 Zookeeper，同样的需求在 Redis 上同样成立，Redisson 也已提供了对应实现，类名是 `RedissonSemaphore`。建议先不要看源码，拿前面学过的 Redis 知识自己设计一版方案——用什么结构计数、如何保证原子性、超限时怎么阻塞与唤醒——然后再对照源码看差距。看源码不应只停留在看懂实现，更要把作者的设计判断内化成自己的直觉。

> 本文基于本人已购掘金小册《Hello，分布式锁》（编程界的小學生）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
