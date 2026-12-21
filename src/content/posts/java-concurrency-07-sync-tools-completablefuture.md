---
title: "并发工具实战：CountDownLatch、CyclicBarrier、Semaphore 与 CompletableFuture"
published: 2024-03-03
description: "用真实业务场景串起同步器与异步编排，掌握异常处理和线程池隔离。"
tags: [Java, 高并发]
category: "Java"
draft: false
---

前面几篇我们分别讨论了线程、锁、原子类和线程池，这一篇聚焦 `java.util.concurrent` 中的协作工具。它们解决的不再是“多个线程怎么安全地读写同一个变量”，而是“多个线程如何按约定的节奏协作”：等待一组任务全部完成、让一组线程在屏障处会合、限制同时访问资源的线程数量，以及把多个异步步骤编排成流水线。工具本身不难，难的是在业务代码中选对工具、处理异常与超时，并避免线程泄漏。

## 一、CountDownLatch：一次性等待

`CountDownLatch` 维护一个计数，线程调用 `await()` 阻塞直到计数减到零，其他线程完成任务后调用 `countDown()`。计数只能初始化一次，减到零后不能重置，因此它适合“一次性等待”的场景，例如服务启动时等待多个初始化任务完成、接口并行查询多个数据源后统一返回。

```java
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

public class ParallelQuery {
    public String loadDetail(ExecutorService pool, List<String> sources) throws InterruptedException {
        CountDownLatch latch = new CountDownLatch(sources.size());
        String[] results = new String[sources.size()];
        for (int i = 0; i < sources.size(); i++) {
            final int idx = i;
            pool.execute(() -> {
                try {
                    results[idx] = "data-from-" + sources.get(idx);
                } finally {
                    latch.countDown(); // 无论成功失败都要减一
                }
            });
        }
        if (!latch.await(2, TimeUnit.SECONDS)) {
            throw new IllegalStateException("parallel query timeout");
        }
        return String.join(";", results);
    }
}
```

这段代码有两个生产要点：其一，`countDown()` 必须放在 finally 中，否则某个任务抛异常会导致计数永远不归零，调用线程一直阻塞；其二，永远使用带超时的 `await`，避免下游故障拖死整个请求。注意 `await` 超时后任务仍在后台运行，结果数组可能被后续写入，需要结合业务决定是否取消任务，或者使用 `CompletableFuture` 做更精细的取消与合并。

## 二、CyclicBarrier：可复用的屏障

`CyclicBarrier` 让一组线程互相等待，全部到达屏障后一起继续执行，并且可以通过构造参数指定屏障动作，在所有线程到达时由最后一个到达的线程执行。与 CountDownLatch 不同，它可以重用，适合分轮次并行计算，例如把一批数据分成多个分片并行处理，每一轮结束后汇总再开始下一轮。

```java
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

public class RoundCompute {
    public void runRounds(ExecutorService pool, int workers, int rounds) {
        AtomicInteger total = new AtomicInteger();
        CyclicBarrier barrier = new CyclicBarrier(workers, () -> {
            System.out.println("round finished, total=" + total.get());
        });
        for (int w = 0; w < workers; w++) {
            pool.execute(() -> {
                try {
                    for (int r = 0; r < rounds; r++) {
                        total.addAndGet(1);
                        barrier.await(); // 等待本轮所有线程完成
                    }
                } catch (Exception e) {
                    Thread.currentThread().interrupt();
                }
            });
        }
    }
}
```

如果某个线程在等待屏障时被中断或超时，屏障会被打破并抛出 `BrokenBarrierException`，所有等待线程都会失败退出。因此在生产代码中要处理这个异常，并考虑是否需要调用 `reset()`；reset 会导致当前正在等待的线程收到异常，使用时要谨慎。另一个区别是 CyclicBarrier 基于 `ReentrantLock` 和 Condition 实现，CountDownLatch 基于 AQS 共享模式，前者可以重复使用，后者只适合一次性的“等待所有任务结束”。

## 三、Semaphore：并发许可与资源池

`Semaphore` 维护一组许可，`acquire()` 获取许可，`release()` 归还许可，适用于限制同时访问某个资源的线程数，例如限制对下游接口的并发调用、限制数据库连接池外的并发查询、控制本地磁盘写入并发度。它还可以用来实现简单的对象池。

```java
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

public class RateLimitedClient {
    private final Semaphore permits;

    public RateLimitedClient(int maxConcurrent) {
        this.permits = new Semaphore(maxConcurrent, true);
    }

    public String call(Object request) throws InterruptedException {
        if (!permits.tryAcquire(1, TimeUnit.SECONDS)) {
            throw new IllegalStateException("too many concurrent calls");
        }
        try {
            return "ok:" + request;
        } finally {
            permits.release();
        }
    }
}
```

这里 `acquire` 必须配 `finally release`，否则许可泄漏后并发上限会逐渐降为零，表现为请求全部超时。使用公平信号量可以减少线程饥饿，但吞吐会下降，需要压测比较。注意 Semaphore 控制的是并发数，不是 QPS 限流；如果要限制每秒请求数，应使用令牌桶或滑动窗口算法，而不是简单增加许可。

## 四、CompletableFuture：异步编排

`CompletableFuture` 把异步任务的结果、异常和后续处理统一建模为一个可组合的对象。相比 `Future.get()` 的阻塞等待，它支持链式回调、组合多个异步结果、异常兜底和超时控制，非常适合接口聚合、并行调用多个下游后合并结果等场景。

```java
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;

public class Aggregator {
    public String aggregate(ExecutorService pool) {
        CompletableFuture<String> user = CompletableFuture.supplyAsync(() -> "user:1", pool);
        CompletableFuture<String> order = CompletableFuture.supplyAsync(() -> "order:2", pool)
            .exceptionally(ex -> "order:fallback");

        return user.thenCombine(order, (u, o) -> u + "|" + o)
            .orTimeout(2, TimeUnit.SECONDS)
            .exceptionally(ex -> "default")
            .join();
    }
}
```

这段代码展示了几个常用能力：`supplyAsync` 指定自定义线程池，避免默认使用 `ForkJoinPool.commonPool()` 影响其他并行任务；`exceptionally` 为单个异步步骤提供降级值；`thenCombine` 等待两个结果并合并；`orTimeout` 在整体超时后完成异常；最后用 `exceptionally` 兜底。需要记住：`thenApply`、`thenAccept`、`thenCompose` 等链式方法默认在完成上一个任务的线程中执行，如果回调里包含阻塞 IO，应该传入自定义线程池的 Async 变体，例如 `thenApplyAsync`，否则可能占满上游线程池。

## 五、工具对比与选型

| 工具 | 作用 | 是否可重用 | 典型场景 | 底层 |
| --- | --- | --- | --- | --- |
| CountDownLatch | 等待计数归零 | 否 | 启动初始化、并行聚合 | AQS 共享模式 |
| CyclicBarrier | 线程会合 | 是 | 分轮并行计算 | ReentrantLock + Condition |
| Semaphore | 控制并发许可 | 是 | 限并发、资源池 | AQS 共享模式 |
| CompletableFuture | 异步结果编排 | 是（不可变链） | 接口聚合、流水线 | 回调 + 线程池 |

选型时先明确需求：是等待一组任务结束、多轮同步、限制并发，还是组合异步结果。不要用 CountDownLatch 实现可重用的循环屏障，也不要用 Semaphore 做 QPS 限流，更不要在 CompletableFuture 链中混用默认线程池和阻塞调用。

## 六、生产实践要点

第一，所有等待都必须有超时和取消策略。`get()`、`join()`、`await()` 不带超时的代码在线上很容易变成永久阻塞。第二，异常处理必须明确：`CompletableFuture` 的异常会沿着链传递，如果没有 `exceptionally` 或 `handle`，最终 `join` 时才会抛出 `CompletionException`，中间步骤可能已经被静默跳过。第三，注意线程池隔离：并行查询的线程池要与主业务池分开，否则下游慢请求会占满核心线程。第四，`CompletableFuture.allOf` 只等待所有任务完成，不会返回结果，也不会在某个任务失败时自动取消其他任务，需要自己遍历 `future.get()` 并处理异常。第五，避免在回调中修改共享状态而没有同步措施，回调仍然可能并发执行。

## 七、面试要点小结

面试中常问 CountDownLatch 和 CyclicBarrier 的区别、Semaphore 的公平性、CompletableFuture 的常用方法和异常传播机制。回答时结合业务场景说明“为什么选它”，并补充超时、异常和线程池隔离的实践，会比单纯罗列 API 更有说服力。如果时间允许，可以提一下 `Future`、`CompletionService` 和 `CompletableFuture` 之间的演进关系，展示知识体系。

## 八、延伸：异步编排的线程模型与背压

使用 CompletableFuture 时，真正需要想清楚的是“每一步在哪个线程上执行”。`supplyAsync` 不指定线程池时会使用 `ForkJoinPool.commonPool()`，它的并行度默认是 CPU 核数减一，适合纯计算任务；如果把远程调用、数据库查询这类阻塞操作放进去，很快会占满公共线程池，不仅拖慢当前业务，还会影响同一 JVM 内其他使用公共池的组件，例如并行流。因此生产代码中几乎总是显式传入业务隔离的线程池。对于链式回调，`thenApply`、`thenCompose` 等同步变体会在完成前一步的线程上直接执行，如果回调很短，这样可以减少线程切换；如果回调包含阻塞操作，则必须使用 `thenApplyAsync` 并传入独立线程池，否则会把上游线程池的线程长期占住，形成新的瓶颈。

另一个容易被忽略的是背压。一次性创建几千个 CompletableFuture 去调用下游，看似并行度很高，实际上会把线程池队列和下游连接池同时打满，导致延迟急剧上升甚至触发熔断。正确做法是限制同时在途的异步任务数量，可以使用 `Semaphore` 做并发闸门，或者使用自定义线程池的有界队列配合拒绝策略，再把批量请求分成小批次处理。对于需要“全部成功才返回、任意失败可降级”的聚合接口，应当明确每个下游的超时预算，并考虑使用 `completeOnTimeout` 或 `orTimeout` 为单个步骤设置兜底值，而不是等整个聚合链路超时后再统一失败。最后，记得在应用关闭时关闭自定义线程池，并处理未完成的异步任务，避免请求已经返回但后台线程仍在修改共享状态的竞态问题。

此外，实际项目中还会遇到“部分成功”的聚合需求：例如查询商品详情时，基础信息必须成功，推荐列表失败则返回空列表，评价数失败则返回默认值。这时应当把强依赖和弱依赖拆开处理，对强依赖使用 `thenCompose` 串接并在失败时快速返回，对弱依赖使用 `exceptionally` 或 `completeOnTimeout` 兜底，避免一个非核心下游拖垮整个接口。把超时、降级值和线程池隔离作为异步编排的默认配置，而不是事后补丁，才能真正发挥 CompletableFuture 的价值。

## 参考来源

- [Java API: CountDownLatch](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/CountDownLatch.html)
- [Java API: CyclicBarrier](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/CyclicBarrier.html)
- [Java API: CompletableFuture](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/CompletableFuture.html)
- [Java API: Semaphore](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/Semaphore.html)
