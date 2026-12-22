---
title: "Redisson 联锁解密：多把锁如何合成一把原子锁"
published: 2024-02-15
description: "拆解 RedissonMultiLock 的构造、tryLock 与 unlock 源码，理解多锁合并、失败回滚与重试机制，为红锁源码阅读铺路。"
tags: ["分布式", "分布式锁", "Redisson", "联锁", "源码分析"]
category: "分布式"
draft: false
---
上一篇我们拆过 Redisson 分布式读写锁的源码，接下来进入 Redis 分布式锁收尾阶段：红锁。不过在真正打开红锁之前，先补一块拼图——联锁。

红锁与联锁在语义上并没有直接关系，Redisson 之所以让它们产生联系，是因为二者复用了同一套模板设计模式：红锁和联锁共用一套外层编排骨架，差异被下沉到子类。先把联锁的骨架看明白，下一篇读红锁源码时就会轻松很多。本文先回答“联锁是什么”，再顺着构造器、tryLock、unlock 三个入口验证它的底层实现。

## 联锁是什么：把多把锁合并成一把

Redisson 中对应类是 `RedissonMultiLock`，官方称为联锁。用直白的话说：一段业务逻辑里如果要对多个资源分别加锁，又希望这些锁要么全部成功、要么全部失败，就可以把它们合并成一个逻辑上的锁。

例如积分兑换礼品时，积分扣减需要一把锁，礼品库存扣减又需要一把锁。如果业务代码自己申请两把锁、分别 `lock()`，还要额外处理“第一把成功、第二把失败”的回滚，写起来很啰嗦。MultiLock 解决的正是这个编排问题：它把多把锁合成一把，并保证这把“组合锁”的原子性——所有成员锁都加锁成功，整体才算成功。

> 真实生产里，积分与库存更可能拆成独立微服务，通过事务消息或分布式事务处理；这里只是为了说明联锁语义。

官方 Demo 很能说明问题：

```java
RLock lock1 = redissonInstance1.getLock("lock1");
RLock lock2 = redissonInstance2.getLock("lock2");
RLock lock3 = redissonInstance3.getLock("lock3");

RedissonMultiLock lock = new RedissonMultiLock(lock1, lock2, lock3);
// 同时加锁：lock1 lock2 lock3
// 所有锁都上锁成功才算成功
lock.lock();
...
lock.unlock();
```

从这个示例看，联锁的用法就是把 `lock1`、`lock2`、`lock3` 合成一个 `lock`，后续加锁、解锁都面向合成后的对象。那实现会不会也很朴素：内部维护一个锁集合，加锁时循环遍历，解锁时再循环遍历？下面用源码验证。

## 源码拆解：集合、遍历与回滚

`getLock` 本身只是获取锁对象，相当于给锁起名字，不需要展开。真正要看的是 `new RedissonMultiLock(...)` 构造器，以及它后面的 `tryLock` 和 `unlock`。

### 构造器：把成员锁收进集合

```java
// 所有锁的集合，加解锁的时候全靠遍历这个 locks
final List<RLock> locks = new ArrayList<>();

// 比如：new RedissonMultiLock(lock1, lock2, lock3);
public RedissonMultiLock(RLock... locks) {
    // 把可变参数里的锁全部放进集合
    this.locks.addAll(Arrays.asList(locks));
}
```

![图 01](/images/juejin/distributed/juejin-distributed-lock-11-redisson-multilock-source-analysis-01.png)

这里没有任何魔法：构造器把传入的锁对象放进 `locks` 集合。第一个猜想得到验证——联锁确实先维护了一份成员锁清单。接下来关键问题是：加锁时会不会逐个遍历？

### tryLock：遍历加锁、失败回滚、成功后续期

下面是删减后的 `tryLock` 核心代码，时间计算公式和部分判断逻辑先省略，方便看清主干：

```java
// 删减了部分代码
@Override
public boolean tryLock(long waitTime, long leaseTime, TimeUnit unit) throws InterruptedException {
    // 记录本次已经加锁成功的成员锁
    List<RLock> acquiredLocks = new ArrayList<>(locks.size());

    // 遍历 locks，逐个加锁
    for (ListIterator<RLock> iterator = locks.listIterator(); iterator.hasNext();) {
        RLock lock = iterator.next();
        boolean lockAcquired;
        try {
            // 调用每把锁自己的 tryLock，底层仍是各自的 Lua 脚本
            lock.tryLock();
        } catch (RedisResponseTimeoutException e) {
            // ...
        }
        // ...
    }
    // ...
    return true;
}
```

![图 02](/images/juejin/distributed/juejin-distributed-lock-11-redisson-multilock-source-analysis-02.png)

这段主干可以拆成三步理解：

1. **逐个尝试**：遍历 `locks`，对每把成员锁调用它自己的 `tryLock()`。至于 `tryLock()` 内部如何执行 Lua、如何实现互斥，联锁并不关心。
2. **失败回滚**：任意一把锁加锁失败，就把前面已经成功的锁逐个释放，然后返回 `false`；外层 `while (true)` 收到失败结果后再进入重试。这段回滚代码不是本文重点，这里不展开。
3. **成功后处理租约**：如果设置了锁的过期时间，就遍历成员锁逐个设置过期时间；如果没有设置过期时间，则开启各自锁的 watchDog 续期。续期同样是成员锁自己的逻辑。

所以联锁并不重新实现互斥、可重入或续期，它只是把多个锁的加锁动作串起来，并在失败时做补偿。换句话说，`RedissonMultiLock` 是一个上层编排框架，底层 Lua 细节仍归属于每一把成员锁。

### unlock：逐个调用成员锁的释放逻辑

加锁是遍历，解锁是否也如此？看源码：

```java
public void unlock() {
    List<RFuture<Void>> futures = new ArrayList<>(locks.size());

    // 遍历，逐个解锁；具体释放逻辑调用各成员锁自己的实现
    for (RLock lock : locks) {
        futures.add(lock.unlockAsync());
    }
}
```

![图 03](/images/juejin/distributed/juejin-distributed-lock-11-redisson-multilock-source-analysis-03.png)

同样很直接：遍历 `locks`，把每把锁的 `unlockAsync()` 返回的异步结果收集到 `futures` 中。这里再次体现分层思路——联锁只负责调度，真正的解锁仍由成员锁自己的 `unlockAsync` 完成，底层 Lua 也是各把锁各自的实现。

## 小结：联锁的价值在编排，不在锁本身

联锁的核心可以压缩成一句话：`RedissonMultiLock` 在内部维护一个成员锁集合，构造时把多把锁放进去；加锁时遍历集合逐把调用 `tryLock`，全部成功才算成功，中途失败则释放已成功的锁并重试；解锁时再遍历集合逐把调用 `unlockAsync`。互斥、可重入、watchDog 等能力，全部由成员锁自己实现。

这也解释了为什么先学联锁：红锁与联锁共用模板骨架，理解联锁的遍历、回滚和后续处理方式后，再读红锁源码时，重点就只剩下“子类如何实现模板中的差异化步骤”。下一篇我们就正式拆红锁，看看它如何在这套骨架上完成多数派加锁。

> 本文基于本人已购掘金小册《Hello，分布式锁》（编程界的小學生）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
