---
title: "线程池 ThreadPoolExecutor 参数、拒绝策略与生产调优"
published: 2024-02-14
description: "讲清线程池执行流程、队列与拒绝策略，给出可落地的容量估算和监控方案。"
tags: [Java, 高并发]
category: "Java"
draft: false
---

线程池是 Java 后端最常用的并发基础设施，也是最容易“配置错了但一直没出事，出事就是雪崩”的组件。很多人对线程池的理解停留在“核心线程数、最大线程数、队列、拒绝策略”四个名词，但真正面试和线上排查时，问题往往落在更细的地方：为什么任务先入队而不是先扩线程？为什么无界队列让最大线程数失效？为什么线程池里的异常被静默吞掉？本文从源码执行流程出发，把参数、队列、拒绝策略、容量估算、监控与优雅关闭串成一个完整的生产实践。

## 一、ThreadPoolExecutor 的核心参数

`ThreadPoolExecutor` 的构造参数共有七个，每一个都直接影响系统行为：

| 参数 | 作用 | 常见误区 |
| --- | --- | --- |
| corePoolSize | 常驻核心线程数 | 设得过小导致突发流量排队 |
| maximumPoolSize | 最大线程数 | 配合无界队列时永远不会生效 |
| keepAliveTime | 非核心线程空闲存活时间 | 只有 allowCoreThreadTimeOut 才对核心线程生效 |
| workQueue | 任务等待队列 | LinkedBlockingQueue 默认无界，容易 OOM |
| threadFactory | 线程创建工厂 | 不命名导致排查困难 |
| handler | 拒绝策略 | 默认 AbortPolicy 直接抛异常，业务是否处理 |
| allowCoreThreadTimeOut | 核心线程是否可回收 | 低峰期资源释放需要显式开启 |

线程工厂非常关键。默认线程名形如 `pool-1-thread-1`，线上几十个池子混在一起时根本无法区分。生产环境应自定义 `ThreadFactory`，给线程起有意义的名字，例如 `order-timeout-check-%d`，并设置是否守护线程、未捕获异常处理器。未捕获异常处理器可以在任务抛出异常时打印线程名和堆栈，避免异常悄悄消失。

## 二、任务提交后的执行流程

理解线程池行为，必须记住它的执行顺序，而不是凭直觉“先扩线程再排队”：

```text
submit / execute
      |
      v
线程数 < corePoolSize ? --是--> 新建核心线程执行
      | 否
      v
尝试入 workQueue 成功 ? --是--> 入队等待
      | 否（队列满）
      v
线程数 < maximumPoolSize ? --是--> 新建非核心线程执行
      | 否
      v
执行 RejectedExecutionHandler
```

这个顺序解释了一个常见困惑：如果使用 `ArrayBlockingQueue(100)`，核心线程数 2、最大线程数 10，那么当 2 个核心线程忙碌后，第 3 到第 102 个任务会先进入队列，直到队列满才会扩到 10 个线程。也就是说，线程扩容发生在队列满之后。如果使用无界的 `LinkedBlockingQueue`，队列永远不会满，`maximumPoolSize` 形同虚设，任务会无限堆积，最终导致内存暴涨或超时。

```java
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

public class OrderPoolFactory {
    public static ThreadPoolExecutor create() {
        AtomicInteger seq = new AtomicInteger();
        ThreadFactory factory = r -> {
            Thread t = new Thread(r, "order-async-" + seq.incrementAndGet());
            t.setUncaughtExceptionHandler((thread, ex) ->
                System.err.println("uncaught in " + thread.getName() + ": " + ex));
            return t;
        };
        return new ThreadPoolExecutor(
            4, 16, 60, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(200),
            factory,
            new ThreadPoolExecutor.CallerRunsPolicy());
    }
}
```

这里选择 `CallerRunsPolicy` 是有意为之：当下游处理不过来时，让提交任务的线程自己执行，从而自然降低提交速率，形成背压。如果业务不能接受提交线程被阻塞，可以改用自定义拒绝策略，把任务落盘、发送到消息队列或记录指标后快速失败。默认的 `AbortPolicy` 会抛出 `RejectedExecutionException`，如果调用方没有捕获，异常可能被上层吞掉或导致接口 500，需要明确约定。

## 三、拒绝策略对比

JDK 提供四种拒绝策略，实际项目还可以自定义：

| 策略 | 行为 | 适用场景 | 风险 |
| --- | --- | --- | --- |
| AbortPolicy | 抛 RejectedExecutionException | 需要明确感知失败的同步调用 | 调用方必须处理异常 |
| CallerRunsPolicy | 提交线程执行 | 允许背压的异步任务 | 会阻塞调用线程 |
| DiscardPolicy | 静默丢弃新任务 | 几乎不推荐 | 数据丢失且无感知 |
| DiscardOldestPolicy | 丢弃队列最老任务再提交 | 只关心最新状态的场景 | 老任务丢失 |
| 自定义策略 | 落库/降级/限流/告警 | 生产常用 | 需保证自身可靠 |

自定义拒绝策略一定要考虑“拒绝时系统已经高负载”，不要在拒绝策略里再做重 IO、远程调用或无限重试，否则会把问题放大。如果必须持久化，可以写入本地队列或日志由其他线程异步处理，并配合告警。监控上要单独记录拒绝次数，否则 DiscardPolicy 会把故障变成静默数据丢失。

## 四、容量估算与参数设置

线程数设置没有万能公式，核心是区分 CPU 密集型和 IO 密集型任务。CPU 密集型任务线程过多只会增加上下文切换，经验值为 CPU 核数加一；IO 密集型任务大部分时间在等待，可以按“CPU 核数 ×（1 + 等待时间 / 计算时间）”估算，但必须结合下游承载能力，不能只盯着服务器核数。更可靠的方法是通过压测找拐点：逐步增加线程数，观察吞吐、延迟、CPU 和下游错误率，取吞吐最高且延迟可控的区间。

队列长度同样需要计算。假设接口目标吞吐为 QPS，任务平均处理时间为 T，那么系统中可容忍的排队任务数大约是 QPS × 最大可接受排队时间。如果队列过长，请求等待时间会超出业务超时，实际处理时已经失去意义；队列过短则容易触发拒绝和扩容。生产上建议使用有界队列，并把队列长度、线程数、超时时间一起压测。

## 五、线程池隔离与常见误区

第一，不要所有业务共用一个线程池。一个核心接口的下游抖动会占满线程池，拖垮其他无关业务，这就是没有做资源隔离导致的故障扩散。常见做法是按业务域或下游依赖拆分线程池，并分别设置监控和告警。第二，不要使用 `Executors` 工厂方法不加思考地创建线程池：`newFixedThreadPool` 使用无界队列，`newCachedThreadPool` 最大线程数为 `Integer.MAX_VALUE`，`newSingleThreadExecutor` 同样使用无界队列，都有资源耗尽风险。第三，`submit` 提交的任务会把异常封装在 `Future` 中，如果只调用 `execute` 或忽略返回的 `Future.get()`，异常不会被线程池的未捕获异常处理器捕获，看起来就像任务没执行一样。第四，线程池里的 `ThreadLocal` 必须在使用后 `remove`，否则线程复用会导致数据串扰和内存泄漏。第五，不要在任务里无限制地嵌套提交到同一个线程池，可能造成线程池死锁，尤其是核心线程数较小且任务相互等待结果时。

## 六、线程池监控与优雅关闭

线程池上线后要暴露以下指标：当前线程数、活跃线程数、队列长度、已完成任务数、拒绝次数、任务平均耗时和最老任务等待时间。前四个可以直接从 `ThreadPoolExecutor` 读取，后两个通常通过包装 `Runnable` 或使用 Micrometer 等监控库采集。告警阈值应结合业务，队列持续增长、活跃线程数长期等于最大值、拒绝次数增长都是需要关注的信号。

优雅关闭的顺序是：先停止接收新任务，调用 `shutdown()`，等待已有任务在超时时间内完成；如果超时仍未结束，再调用 `shutdownNow()` 中断线程，并配合业务侧的中断处理逻辑。Spring 容器中的线程池需要配置 `destroyMethod` 或实现 `DisposableBean`，否则应用下线时可能在途任务被直接中断。对于定时任务线程池 `ScheduledThreadPoolExecutor`，还要注意 `scheduleAtFixedRate` 中任务抛异常会导致后续调度停止，应在任务内部捕获异常，避免定时任务静默失效。

## 七、面试要点小结

回答线程池问题时，可以围绕“参数—流程—队列—拒绝策略—容量估算—监控—关闭”这条主线展开。能解释为什么最大线程数可能不生效、为什么 `submit` 会吞异常、为什么推荐有界队列和业务隔离，基本就覆盖了面试官关心的生产能力。若继续追问源码，可以补充 `ctl` 的高低位分别表示运行状态和线程数、Worker 继承 AQS、`runWorker` 的循环取任务逻辑，以及 `shutdown` 与 `shutdownNow` 的区别。

## 八、两类典型线上故障

第一类是慢下游拖垮线程池。某个外部接口平时二十毫秒，某天网络抖动变成五秒，线程池里的线程全部卡在远程调用上，队列迅速打满，拒绝策略生效后调用方开始报错。这类问题的根因通常不是线程数太小，而是缺少超时控制和舱壁隔离。正确做法是为远程调用设置连接超时和读取超时，为不同下游分配独立线程池，并给队列等待时间加上限，超过阈值就快速失败或走降级逻辑。第二类是任务泄漏与线程数缓慢上涨。常见于线程池内部又向同一个池提交任务并等待结果，或者定时任务执行时间超过调度周期导致任务堆积。排查时要看线程栈中的等待位置，区分是在等锁、等 IO 还是在等另一个任务的结果，再结合队列长度和线程命名定位业务入口。记住一个原则：线程池不是越忙越好，健康的状态是线程数随负载平滑变化、队列长度可控、拒绝次数为零或接近零。

## 参考来源

- [Java API: ThreadPoolExecutor](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/ThreadPoolExecutor.html)
- [Oracle Java Tutorials: Thread Pools](https://docs.oracle.com/javase/tutorial/essential/concurrency/pools.html)
- [OpenJDK Source: ThreadPoolExecutor.java](https://github.com/openjdk/jdk/blob/master/src/java.base/share/classes/java/util/concurrent/ThreadPoolExecutor.java)
