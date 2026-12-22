---
title: "ZooKeeper 分布式锁：临时顺序节点背后的设计思想与安全边界"
published: 2024-03-27
description: "从临时顺序节点原理出发，拆解 Curator 加锁、可重入、互斥与解锁的实现，并讨论 ZooKeeper 分布式锁是否真的绝对安全。"
tags: ["分布式", "分布式锁", "ZooKeeper", "Curator", "并发编程"]
category: "分布式"
draft: false
---
做分布式锁，很多人第一反应是 Redis，但 ZooKeeper 其实是一条更"原生"的路线。它不需要像 Redis 那样额外挂一个 WatchDog 线程去给带过期时间的锁变量续命，而是直接把"锁的生命周期"交给了会话（Session）和临时节点。这篇文章我们按三步走：先把 ZooKeeper 实现分布式锁的原理讲透，再钻进 Curator 源码看它是否真的这么实现，最后认真回答一个高频面试题——ZooKeeper 分布式锁真的安全吗？

## 一、核心原理：临时顺序节点

大家都说 ZooKeeper 做分布式锁"简单可靠"，可靠在哪里？答案就藏在节点的类型里。

在展开之前，先补一个基础知识点：客户端是怎么和服务端保持"活着"这个状态的。

ZooKeeper 的节点通过 Session 心跳来续期。客户端 1 创建了一个节点，它同时会和 ZooKeeper 服务端建立一个 Session，靠这个 Session 的心跳维持连接。一旦服务端长时间收不到这个 Session 的心跳，就判定 Session 过期，并把该 Session 名下的节点一并删除。

理解了 Session，临时节点的特性就顺理成章了：**客户端宕机，临时节点随之消亡。**

这正是 ZooKeeper 相比 Redis 少掉一堆麻烦事的地方。用 Redis 做锁，为了防止机器挂掉造成死锁必须设过期时间；设了过期时间又怕业务没跑完锁提前失效，于是还得开 WatchDog 定时续期。链路越长，环节越多，出错概率就越高。而 ZooKeeper 把"持有锁"和"持有节点"绑定在一起：

- 谁抢到锁，谁就拥有一个临时节点；
- 锁没释放，节点一直在；
- 主动释放或进程意外宕机，节点都会被删掉，其他客户端立刻可以继续竞争。

![图 01](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-01.png)

那没抢到锁的客户端怎么办？**阻塞等待，并注册一个监听器监听排在自己前面的那个节点**。前者一释放锁，后者第一时间收到通知，再进入下一轮抢锁。

问题来了：我怎么知道"我的上一个节点"是谁？这就是**顺序性**发挥作用的地方。第一个创建的节点类似 `lock_0000000001`，第二个自增成 `lock_0000000002`，第三个是 `lock_0000000003`……每个客户端只盯紧编号比自己小一位的那个节点，形成一条链式等待队列。

![图 02](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-02.png)

释放锁的方式同样朴素：**直接删除这个临时顺序节点**。本次删除会触发监听事件，排在后面的客户端得到通知后再次尝试加锁。

![图 03](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-03.png)

到这里，原理层面就闭环了：**临时节点解决"宕机自动释放"，顺序节点解决"排队与公平"，Watcher 解决"精准唤醒"。**这三者组合起来，就是 ZooKeeper 分布式锁的全部骨架。

## 二、Curator 是如何实现的

我们不会从零手写一把基于 ZooKeeper 的锁，那样既不划算也没必要。ZooKeeper 生态里已经有成熟的客户端 Curator，它内置的 `InterProcessMutex` 就是标准答案。下面我们以它为例，验证源码是否真的贴合上面的设计思想。（与 ZooKeeper 建连、客户端启动相关的代码不是本文重点，略过。）

### 1. 加锁：创建一个临时顺序节点

Curator 上锁的入口是 `acquire`：

```java
// org.apache.curator.framework.recipes.locks.InterProcessMutex#acquire(long, java.util.concurrent.TimeUnit)
public boolean acquire(long time, TimeUnit unit) throws Exception {
    // 没有任何多余逻辑，直接委托给 internalLock
    return internalLock(time, unit);
}
```

真正的逻辑在 `internalLock`：

```java
// org.apache.curator.framework.recipes.locks.InterProcessMutex#internalLock（已删减）
private boolean internalLock(long time, TimeUnit unit) throws Exception {
    // 当前线程
    Thread currentThread = Thread.currentThread();
    // 尝试加锁，成功会返回临时顺序节点的路径
    String lockPath = internals.attemptLock(time, unit, getLockNodeBytes());
    if ( lockPath != null ) {
        // 把线程与锁对象的映射关系存起来，便于重入判断
        LockData newLockData = new LockData(currentThread, lockPath);
        threadData.put(currentThread, newLockData);
        return true;
    }
    return false;
}
```

撇开与主线无关的代码，这里只有两件事：**尝试加锁**、**成功后登记到 threadData**。

![图 04](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-04.png)

先看"尝试加锁"：

```java
// org.apache.curator.framework.recipes.locks.LockInternals#attemptLock（已删减）
String attemptLock(long time, TimeUnit unit, byte[] lockNodeBytes) throws Exception {
    try {
        // 第一步：创建锁节点
        ourPath = driver.createsTheLock(client, path, localLockNodeBytes);
        // 第二步：进入循环，多客户端竞争时的互斥等待，后面"互斥"部分详解
        hasTheLock = internalLockLoop(startMillis, millisToWait, ourPath);
    } catch ( KeeperException.NoNodeException e ) {
        // 节点不存在等异常处理，此处省略
    }
    return null;
}
```

创建锁节点的逻辑在 `createsTheLock` 里：

```java
// org.apache.curator.framework.recipes.locks.StandardLockInternalsDriver#createsTheLock（已删减）
public String createsTheLock(CuratorFramework client, String path, byte[] lockNodeBytes) throws Exception {
    return client
        .create()
        .creatingParentContainersIfNeeded()
        .withProtection()
        // 关键参数：临时 + 顺序
        .withMode(CreateMode.EPHEMERAL_SEQUENTIAL)
        .forPath(path, lockNodeBytes);
}
```

一切都对上了——`CreateMode.EPHEMERAL_SEQUENTIAL`，就是临时顺序节点。

再看第二个问题：`threadData` 到底是什么？它是一个全局并发容器，以 Thread 为 key、LockData 为 value，本质上是"记录当前线程持有哪些锁"的登记表。

```java
private final ConcurrentMap<Thread, LockData> threadData = Maps.newConcurrentMap();
```

![图 05](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-05.png)

小结一下加锁：**向 ZooKeeper 请求创建一个临时顺序节点，然后把"当前线程 → 锁对象"的映射写入 ConcurrentHashMap。**

### 2. 可重入：靠一个原子计数器

既然 `threadData` 以线程为 key，锁的可重入就变得非常自然。先看 `LockData` 的字段：

```java
private static class LockData {
    // 锁的持有线程
    final Thread owningThread;
    // 对应临时顺序节点的完整路径
    final String lockPath;
    // 重入次数，初始即为 1
    final AtomicInteger lockCount = new AtomicInteger(1);
}
```

前两个字段含义直观，重点是 `lockCount`——一个初始值为 1 的 `AtomicInteger`，它记录的就是锁被同一个线程重入的次数。在前面的 `internalLock` 里，其实还有一段被我隐藏的逻辑：

```java
// 根据当前线程取锁对象，能取到说明自己已经持有这把锁，本次属于重入
LockData lockData = threadData.get(currentThread);
if ( lockData != null ) {
    // 重入的本质：原子计数器 +1，然后直接返回成功
    lockData.lockCount.incrementAndGet();
    return true;
}
```

![图 06](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-06.png)

### 3. 互斥：排序 + 监听前驱 + 阻塞等待

所谓互斥，就是 Client1 拿到锁之后，其他客户端再来抢时必须排队，系统中任何时候都不能出现两个持有者。这个能力集中在 `internalLockLoop` 里：

```java
// org.apache.curator.framework.recipes.locks.LockInternals#internalLockLoop（已删减）
private boolean internalLockLoop(long startMillis, Long millisToWait, String ourPath) throws Exception {
    boolean haveTheLock = false;
    try {
        while ((client.getState() == CuratorFrameworkState.STARTED) && !haveTheLock) {
            // 取出 basePath 下所有临时顺序节点，按编号从小到大排序（底层用 Comparator#compare）
            List<String> children = getSortedChildren();
            // 当前线程创建的那个节点名
            String sequenceNodeName = ourPath.substring(basePath.length() + 1);
            // 判断自己是不是 children 里的第一个；不是的话，计算出应该监听的上一个节点是谁
            PredicateResults predicateResults = driver.getsTheLock(client, children, sequenceNodeName, maxLeases);
            if (predicateResults.getsTheLock()) {
                // 自己排在队首，抢锁成功
                haveTheLock = true;
            } else {
                // 没抢到，监听自己前面那个节点
                String previousSequencePath = basePath + "/" + predicateResults.getPathToWatch();
                synchronized (this) {
                    try {
                        // 注册 Watcher，一旦前驱节点被删除就会回调
                        client.getData().usingWatcher(watcher).forPath(previousSequencePath);
                        // 释放锁后，这里阻塞等待被唤醒
                        wait();
                    } catch ( KeeperException.NoNodeException e ) {
                        // 极端情况下前驱已经不存在，直接进入下一轮循环即可
                    }
                }
            }
        }
    }
    return haveTheLock;
}
```

代码看着长，逻辑其实只有三步：

1. 拉取全部抢锁节点并排序；
2. 判断自己是不是队首，不是就定位前驱节点，对它注册 Watcher；
3. `wait()` 挂起，等待被唤醒后再重新进入 while 循环尝试加锁。

![图 07](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-07.png)

这里顺带解决了一个常见疑问：**只监听前驱节点，而不是监听所有节点，避免了大面积"惊群"**，这是 ZooKeeper 锁性能优于朴素实现的关键设计。

### 4. 解锁：计数归零后删除节点

解锁有两条路径：主动调用 API 释放，以及进程宕机后由 Session 过期触发节点自动删除。后者不受我们控制，所以我们只分析主动释放：

```java
// org.apache.curator.framework.recipes.locks.InterProcessMutex#release（已删减）
public void release() throws Exception {
    Thread currentThread = Thread.currentThread();
    // 取出当前线程对应的锁对象
    LockData lockData = threadData.get(currentThread);
    // 重入次数 -1；仍大于 0 说明还没释放干净，直接返回
    int newLockCount = lockData.lockCount.decrementAndGet();
    if ( newLockCount > 0 ) {
        return;
    }
    try {
        // 计数归零，真正释放：删除临时顺序节点
        internals.releaseLock(lockData.lockPath);
    } finally {
        // 从登记表里移除该线程的记录
        threadData.remove(currentThread);
    }
}
```

完整链条是：取锁对象 → 重入计数减一 → 大于 0 则不删节点 → 等于 0 则删除节点并清理映射。

![图 08](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-08.png)

删除本身简单粗暴：

```java
// org.apache.curator.framework.recipes.locks.LockInternals#releaseLock（已删减）
final void releaseLock(String lockPath) throws Exception {
    deleteOurPath(lockPath);
}

private void deleteOurPath(String ourPath) throws Exception {
    try {
        // guaranteed() 保证在连接抖动时也会重试删除，避免锁残留
        client.delete().guaranteed().forPath(ourPath);
    } catch ( KeeperException.NoNodeException e ) {
        // 节点已不存在，安全忽略
    }
}

```

那排队的客户端是怎么感知到"轮到我"了？答案就在那个 Watcher：

```java
// org.apache.curator.framework.recipes.locks.LockInternals#watcher
private final Watcher watcher = new Watcher() {
    @Override
    public void process(WatchedEvent event) {
        // 事件回调里只做一件事：通知等待者
        client.postSafeNotify(LockInternals.this);
    }
};

// org.apache.curator.framework.CuratorFramework#postSafeNotify
default CompletableFuture<Void> postSafeNotify(Object monitorHolder) {
    return this.runSafe(() -> {
        synchronized (monitorHolder) {
            // 唤醒所有在该监视器上 wait 的线程
            monitorHolder.notifyAll();
        }
    });
}
```

也就是说，前驱节点被 delete 后触发回调，回调最终执行 `notifyAll()`，唤醒此前 `wait()` 的客户端，它从 while 循环重新走一遍"排序 → 判断队首"的流程，从而拿到锁。

![图 09](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-09.png)

### 5. 关键点速览

**加锁：**

- 用 `LockData` 表示锁对象，内部维护重入次数；
- 通过 `ConcurrentHashMap<Thread, LockData>` 维护线程与锁的映射关系；
- 重入即在 `lockCount` 上做原子自增；
- 抢锁失败则监听前驱节点并 `wait()` 阻塞，由于节点有序，等待队列天然公平。

**解锁（主动释放）：**

- 先判断重入次数，大于 0 就减一后返回，不删节点；
- 归零后 `delete` 临时顺序节点，并清理映射；
- 节点删除触发 Watcher，`notifyAll()` 唤醒后继节点重新竞争。

## 三、ZooKeeper 实现分布式锁真的安全吗

"简单"我承认，"安全"这两个字，我认为要打个折扣：**它并非绝对安全。**

回到前文的 Session 机制。节点依赖 Session 心跳续期，一旦服务端长时间收不到心跳，就判定 Session 过期并删除节点。那么请思考两个场景：

- 客户端发生 FullGC，Stop-The-World 时间超过了 Session 心跳周期；
- 网络出现抖动，抖动时长同样超过了 Session 心跳周期。

在这两种情况下，服务端都会认定该 Session 已死，把临时顺序节点删掉；而客户端本身可能还"活着"，还认为自己持有锁，于是重新尝试加锁的另一个客户端也拿到了锁，**同一时刻存在两个持有者。**

有人会说这是网络问题，与 ZooKeeper 无关。这话仁者见仁，但我的判断标准很简单：只要同一把锁出现了两个同时持有者，那就叫不安全。工程上能做的是补充措施——例如在锁的**业务侧**加入 fencing token（用自增序号校验操作是否过期）、把关键写操作做成幂等或做版本号校验，而不是无条件信任"锁"本身的绝对正确。

## 四、总结

这篇文章是整套 ZooKeeper 分布式锁的地基，后面的非公平锁、不可重入锁等变体都是在这个骨架上做的裁剪与扩展，值得反复读。回顾一下本文的三条主线：

- ZooKeeper 实现分布式锁的核心原理，也是整套架构设计：临时顺序节点 + Session 心跳 + Watcher；
- Curator 中加锁、可重入、互斥与解锁的具体实现；
- 关于"ZooKeeper 锁是否绝对安全"的边界讨论。

![图 10](/images/juejin/distributed/juejin-distributed-lock-13-zookeeper-distributed-lock-curator-10.png)

最后补一个常见追问的答案：**本文所讲的锁是公平锁吗？** 毫无疑问是。因为它使用临时顺序节点，按编号排序，每个节点只监听自己前一位，锁释放后由下一个节点接棒，一个接一个排队执行——所以它是一个**公平的、可重入的分布式锁**。

> 本文基于本人已购掘金小册《Hello，分布式锁》（编程界的小學生）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
