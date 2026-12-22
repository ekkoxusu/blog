---
title: "面试常问的 WatchDog：Redisson 锁续期机制源码拆解"
published: 2023-11-25
description: "从加锁入口一路追到 Netty 时间轮，拆解 Redisson 看门狗何时生效、如何按锁有效期三分之一续期、释放锁时如何取消，以及它为何不用调度线程池。"
tags: ["分布式", "分布式锁", "Redisson", "WatchDog", "Netty时间轮"]
category: "分布式"
draft: false
---
前面几篇我们把 Redisson 加锁、解锁的主链路拆完了：互斥怎么保证、可重入的计数怎么维护、Lua 脚本如何守住原子性。文末留了一个尾巴——锁续期。这篇就专门收掉它。

目标很单一：搞清楚看门狗（WatchDog）到底在什么条件下生效、续期任务怎么被调度、又是怎么被停掉的。面试里问“Redisson 的看门狗怎么实现的”，能答出“定时续期”只是及格线，答出“三分之一时间点触发 + 递归重排 + Netty 时间轮”才算过关。

## 一、先回到问题本身：为什么必须续期

假设线程 A 拿到了锁，业务代码却跑了 15 秒，而锁的过期时间只有 10 秒。第 10 秒锁自动失效，线程 B 顺利加锁成功，于是 A、B 同时进入了本该互斥的临界区，线程安全瞬间崩塌。

这个问题的根源在于：**锁的存活时间由人拍脑袋设定，而业务耗时是运行时才确定的**。设长了，宕机后锁迟迟不释放；设短了，业务没跑完锁就没了。锁续期的思路是把这个矛盾交给框架——加锁成功后，后台定期检查业务是否还在跑，还在跑就把锁的有效期重新顶回去。

Redisson 的实现策略可以浓缩成一句话：**在锁有效期过去三分之一时触发一次检查，若锁仍被当前线程持有，就重新续期；续期成功则安排下一轮，直到锁被释放。**

## 二、续期是从哪一步被点燃的

入口还是那个最常见的写法：

```java
RLock lock = redisson.getLock("myLock");
lock.lock(); // 无参，最终传入的 leaseTime 是 -1
```

`lock()` 内部调用的是 `lock(-1, null, false)`，也就是把 leaseTime 置为 -1 再往下走。在 `tryAcquireAsync` 里，加锁的 Lua 请求发出后，会挂一个回调处理结果：

```java
private <T> RFuture<Long> tryAcquireAsync(long waitTime, long leaseTime, TimeUnit unit, long threadId) {
    RFuture<Long> ttlRemainingFuture = tryAcquireAsync0(...); // 请求 Lua 加锁，略

    ttlRemainingFuture.onComplete((ttlRemaining, e) -> {
        // ttlRemaining == null 代表加锁成功
        if (ttlRemaining == null) {
            if (leaseTime != -1) {
                // 用户显式指定了过期时间：只改本地记录，不开看门狗
                internalLockLeaseTime = unit.toMillis(leaseTime);
            } else {
                // 没指定：开启看门狗，交给它兜底续期
                scheduleExpirationRenewal(threadId);
            }
        }
    });
    return ttlRemainingFuture;
}
```

这里就是全篇第一个容易被忽略的分叉点：**看门狗不是所有加锁方式都会启动的**。

Redisson 的 `RLock` 提供了带过期时间的重载：

```java
lock.lock(10, TimeUnit.SECONDS); // leaseTime = 10s，不续期
```

一旦你显式传了 leaseTime，代码走的是 `internalLockLeaseTime = unit.toMillis(leaseTime)` 这一支，压根不会调用 `scheduleExpirationRenewal`。也就是说，**锁到期就释放，不管业务跑没跑完**。传 1 秒、业务跑 2 秒，中途锁照样飞走，互斥性就靠你自己兜。

反过来，无参 `lock()` 走看门狗分支，此时锁的初始有效期取的是配置项 `lockWatchdogTimeout`，默认 30 秒。所以“Redisson 默认 30 秒过期”这句话的准确含义是：**它默认用 30 秒作为续期基准值，而不是让锁在 30 秒后必然失效**。

## 三、续期任务长什么样

真正干活的是 `renewExpiration()`，它构造一个 `TimerTask` 提交给定时器：

```java
private void renewExpiration() {
    Timeout task = commandExecutor.getConnectionManager().newTimeout(new TimerTask() {
        @Override
        public void run(Timeout timeout) throws Exception {
            // 用 Lua 脚本判断锁是否还被当前线程持有，是则重设过期时间
            RFuture<Boolean> future = renewExpirationAsync(threadId);
            future.onComplete((res, e) -> {
                if (e != null) {
                    // 异常：清理续期登记，避免任务泄漏
                    cancelExpirationRenewal(null);
                    return;
                }
                if (res) {
                    // 续期成功，重新排下一轮，形成自驱动的循环
                    renewExpiration();
                } else {
                    // 锁已不属于当前线程（已释放），停止续期并清理
                    cancelExpirationRenewal(null);
                }
            });
        }
    }, internalLockLeaseTime / 3, TimeUnit.MILLISECONDS);

    ee.setTimeout(task); // 记录句柄，便于后续取消
}
```

几个要点值得单独记住：

- **延迟是 `internalLockLeaseTime / 3`**。默认 30 秒的锁，第 10 秒触发第一次续期；若设成 9 秒，则第 3 秒就动手，此时锁还剩 6 秒。留出三分之二的时间窗口，既不会过早续期造成无谓压力，也避免了任务延迟抖动导致锁提前失效。
- **续期不是固定周期任务，而是“成功后自调用”**。上一轮成功后才会排下一轮，链路是自驱动的，任何一环失败都不会继续空转。
- **续期结果用布尔值区分“锁还在不在”**。返回 false 意味着锁已经不属于该线程，直接走 `cancelExpirationRenewal` 收摊。
- `ee` 上保存了 `Timeout` 句柄，这就是后面“释放锁时能取消续期”的关键。

## 四、续期脚本只有两行命令

续期的原子性由 Lua 保证，脚本极短：

```lua
if (redis.call('hexists', KEYS[1], ARGV[2]) == 1) then
    redis.call('pexpire', KEYS[1], ARGV[1]);
    return 1;
end;
return 0;
```

对应 Java 侧的调用：

```java
protected RFuture<Boolean> renewExpirationAsync(long threadId) {
    return evalWriteAsync(getRawName(), LongCodec.INSTANCE, RedisCommands.EVAL_BOOLEAN,
            // 省略上述脚本
            Collections.singletonList(getRawName()),
            internalLockLeaseTime,     // ARGV[1]：新的过期时间
            getLockName(threadId));    // ARGV[2]：锁名+线程标识，字段名
}
```

逻辑一眼看穿：hash 里还存在当前线程对应的字段，说明业务没结束、锁还没还，于是 `pexpire` 把整个 key 的过期时间重置回 `internalLockLeaseTime` 并返回 1；字段不存在说明锁已被释放，返回 0。把“判断 + 续期”压进一个脚本，是为了避免判断之后、续期之前锁被别人拿走的竞态。

整个流程串起来大致是这样：

![图 01](/images/juejin/distributed/juejin-distributed-lock-07-redisson-watchdog-lock-renewal-01.png)

## 五、业务跑完了，看门狗还在续怎么办

这是顺着上面逻辑必然要问的问题：既然任务会自己调自己，那业务执行完、锁释放之后，岂不是会被重新续上，变成永不释放的死锁？

答案很朴素：**解锁时把续期任务一并取消**。

```java
@Override
public RFuture<Void> unlockAsync(long threadId) {
    RFuture<Void> future = unlockAsync0(threadId); // 执行解锁 Lua，略

    future.onComplete((opStatus, e) -> {
        // 无论解锁结果如何，都立刻摘掉看门狗，防止它把已释放的锁续回来
        cancelExpirationRenewal(threadId);
    });
    return future;
}
```

取消动作发生在解锁回调里，而不是解锁前——这顺序是对的：先让 Redis 侧的锁真正消失，再停掉本地调度。此后即便某个续期任务已经在途，它执行时 `hexists` 也只会返回 0，任务自然终结，不会复活一个幽灵锁。

## 六、每把锁一个线程？不，是 Netty 时间轮

接下来是更硬核的一问，也是很多面试官真正的区分点：看门狗是定时任务，那它用的是不是 `ScheduledExecutorService`？每个加锁请求都开一个线程吗？

看提交定时任务的那一行：

```java
Timeout task = commandExecutor.getConnectionManager().newTimeout(new TimerTask() { ... });
```

`commandExecutor.getConnectionManager()` 是客户端初始化时持有的连接管理器，`newTimeout` 最终委托给一个全局变量 `timer`，其类型是 `io.netty.util.HashedWheelTimer`。所以结论先摆出来：**Redisson 的看门狗底层不是调度线程池，而是 Netty 的时间轮。**

`TimerTask` 本身只是 Netty 定义的一个极简接口：

```java
public interface TimerTask {
    void run(Timeout timeout) throws Exception;
}
```

`newTimeout` 的实现做两件事：启动 worker、把任务塞进队列。

```java
public Timeout newTimeout(TimerTask task, long delay, TimeUnit unit) {
    // 省略参数校验等
    start();
    long deadline = System.nanoTime() + unit.toNanos(delay);
    HashedWheelTimeout timeout = new HashedWheelTimeout(this, task, deadline);
    timeouts.add(timeout); // 队列：PlatformDependent.newMpscQueue()
    return timeout;
}
```

`timeouts` 是一个多生产者单消费者的无锁队列，承载所有待调度任务；`HashedWheelTimeout` 则把 task 和到期时间绑在一起。

而 `start()` 用状态机保证 worker 线程只启动一次：

```java
public void start() {
    switch (WORKER_STATE_UPDATER.get(this)) {
        case WORKER_STATE_INIT:
            if (WORKER_STATE_UPDATER.compareAndSet(this, WORKER_STATE_INIT, WORKER_STATE_STARTED)) {
                workerThread.start(); // 只有这一次真正起线程
            }
            break;
        case WORKER_STATE_STARTED:
            break; // 已启动，直接复用
        case WORKER_STATE_SHUTDOWN:
            throw new IllegalStateException("cannot be started once stopped");
        default:
            throw new Error("Invalid WorkerState");
    }
}
```

也就是说，无论集群里有多少把锁、多少次加锁，**时间轮只有一个 worker 线程在推进格子**，任务按 deadline 挂到对应的槽位上，到点批量执行。相比“每个锁一个 `scheduleAtFixedRate`”，线程数和内存开销都被压到了常数级别。这也解释了为什么看门狗能对性能如此友好。

## 七、把这篇的结论压缩成几条

- 看门狗只在**没有显式指定 leaseTime**（即 `lock()` / `tryLock()` 走 `-1` 分支）时开启；用 `lock(time, unit)` 手动设了过期时间，续期机制不生效，锁到期就释放。
- 续期基准值是配置项 `lockWatchdogTimeout`，默认 30 秒；实际触发点在基准值的三分之一处。
- 续期动作是**成功后自调用**形成循环，失败或返回 false 即终止，不是固定周期的死循环。
- 续期本身是“`hexists` 判持有 + `pexpire` 重设过期时间”的一段 Lua，靠原子性防竞态。
- 解锁回调里调用 `cancelExpirationRenewal`，是防止锁被“续回来”的关键一步。
- 调度底座是 Netty 的 `HashedWheelTimer`，全局单 worker 线程，不是调度线程池，也不会为每次请求开线程。

到这里，Redis 分布式锁的加锁、解锁、可重入、续期这条主干链路已经完整走通了，从原理到源码都能对得上。不过这些都还属于“基础款”——就像 JDK 里除了 `ReentrantLock` 这种简单互斥锁，还有读写锁、公平锁、`CountDownLatch`、`Semaphore` 这类更丰富的形态，Redis 同样能做出对应的实现。下一篇从公平锁开始，接着往下拆。

> 本文基于本人已购掘金小册《Hello，分布式锁》（编程界的小學生）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
