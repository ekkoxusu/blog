---
title: "并发故障排查：死锁、线程泄漏、CPU 飙高与 Arthas"
published: 2024-03-09
description: "整理线程类故障的定位路径与 Arthas 命令，附生产排查案例。"
tags: [Java, 高并发]
category: "Java"
draft: false
---

并发问题最让人头疼的地方在于“偶发”和“不可复现”。压测环境一切正常，上线后某个接口每隔几天超时一次；CPU 监控突然飙升，重启后暂时恢复，过几天又来。面对这类问题，仅靠看代码往往找不到根因，必须结合线程状态、堆栈、GC 日志和操作系统指标进行交叉验证。本文围绕四类高频并发故障——死锁、线程泄漏、CPU 飙高和锁竞争——梳理排查思路、常用命令和 Arthas 技巧，并通过两个典型场景说明如何从现象走到根因。

## 一、先分清问题类型

在动手之前，先用监控把问题归类，避免一上来就抓线程 dump。接口超时可能是下游慢、数据库慢、线程池排队、锁等待或 GC 停顿；CPU 飙高可能是业务计算、死循环、频繁 GC、自旋重试或大量上下文切换；线程数上涨可能是线程池配置不当、创建线程的代码没有复用、线程未退出或任务阻塞。不同的现象对应不同的工具：CPU 看 `top -H -p`、火焰图；内存看 GC 日志、堆 dump；线程阻塞看线程 dump；锁竞争看 `jstack` 或 Arthas 的 `thread -b`。

| 现象 | 第一现场 | 关键证据 |
| --- | --- | --- |
| 死锁 | 线程 dump | Found one Java-level deadlock |
| 线程泄漏 | 线程 dump + 监控 | 线程数持续单调上升 |
| CPU 飙高 | top -H、async-profiler | 热点线程栈 |
| 锁竞争 | thread -b、锁等待指标 | BLOCKED 线程聚集 |
| 频繁 GC | GC 日志、jstat | Full GC 次数与停顿 |

## 二、死锁排查

Java 层面的死锁通常表现为两个或多个线程互相持有对方需要的锁，并且都在等待。最直接的发现方式是 `jstack <pid>`，JVM 会在输出末尾给出 “Found one Java-level deadlock” 以及涉及的线程和锁地址。Arthas 的 `thread -b` 可以一键找出阻塞其他线程最多的线程，`thread -n 3` 则按 CPU 使用率排序展示热点线程。

```java
public class DeadlockDemo {
    private static final Object A = new Object();
    private static final Object B = new Object();

    public static void main(String[] args) {
        Thread t1 = new Thread(() -> {
            synchronized (A) {
                sleep(50);
                synchronized (B) { System.out.println("t1 got B"); }
            }
        }, "deadlock-t1");
        Thread t2 = new Thread(() -> {
            synchronized (B) {
                sleep(50);
                synchronized (A) { System.out.println("t2 got A"); }
            }
        }, "deadlock-t2");
        t1.start();
        t2.start();
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) {}
    }
}
```

上面的例子为了便于演示，故意让两个线程以相反顺序获取同一组锁。真实业务中的死锁更隐蔽：可能发生在数据库连接池加锁顺序、缓存刷新与业务更新、多个服务之间的 RPC 回调、或者使用 `synchronized` 与 `ReentrantLock` 混用时。排查时要看锁的持有链，找出两个线程共同竞争的资源，而不是只盯着某一个方法。解决思路包括：统一全局加锁顺序、使用带超时的 `tryLock` 并记录失败上下文、缩小锁粒度避免嵌套锁、或者用无锁数据结构替代。对于数据库死锁，还要结合 InnoDB 的死锁日志分析行锁与间隙锁的交叉等待，这部分会在 MySQL 系列中展开。

## 三、线程泄漏与线程池失控

线程泄漏的典型特征是线程数持续上升且不回落。常见原因有三类：第一，手动 `new Thread()` 创建线程而没有复用，例如每个请求启动一个线程做异步任务，请求量大时线程数暴涨；第二，线程池核心线程数过大或最大线程数没有限制，或者创建了大量独立线程池；第三，线程内部存在永久阻塞，例如没有超时的 `wait()`、没有超时的 socket 读取、`Thread.join()` 等待一个永远不会结束的线程，导致线程无法回收。

排查时先通过 `jstack` 统计线程名和状态，重点关注自定义线程名前缀的数量变化；再结合定时采样，比较不同时间点的线程数是否单调增长。Arthas 的 `thread --state TIMED_WAITING`、`thread --state WAITING` 可以快速筛选等待线程，`thread -n 10` 查看最忙线程。对于线程池，除了线程数，还要看队列长度和活跃线程数，判断是线程不够还是任务卡住。

```java
// 反例：每次请求创建一个线程，既无法复用也无法统一管控
public void handleAsync(Runnable task) {
    new Thread(task).start();
}

// 正例：使用受控线程池，并给任务加上超时和异常处理
// ExecutorService pool = OrderPoolFactory.create();
// pool.execute(task);
```

生产环境应给所有线程起可识别的名字，禁止业务代码直接 `new Thread()`。如果必须使用定时任务，优先使用 `ScheduledExecutorService` 并设置 `removeOnCancelPolicy`，避免取消后的任务长期占用队列。应用关闭时要逐个关闭线程池，等待在途任务完成，避免线程泄漏到容器外。

## 四、CPU 飙高与锁竞争

CPU 飙高时，先用 `top -H -p <pid>` 找到占用最高的线程，把线程 ID 转成十六进制，再在 `jstack` 输出中定位对应堆栈；如果安装了 Arthas，直接执行 `thread -n 5` 就能看到最忙线程及其调用栈。常见根因包括死循环、复杂正则回溯、大对象序列化、频繁 Full GC、CAS 自旋或线程池拒绝风暴。注意要区分用户态 CPU 高和内核态 CPU 高：用户态高通常是业务代码或 JIT 编译热点，内核态高可能是上下文切换、系统调用或网络收发。

```text
# 查找热点线程
top -H -p 12345
# 将十进制线程 id 转为十六进制（Linux）
printf '%x\n' 12346
# 查看线程栈
jstack 12345 | grep -A 30 "nid=0x303a"
# Arthas 一键定位
thread -n 5
```

锁竞争的表现则不一定是 CPU 飙高：如果线程大量处于 BLOCKED 或等待锁，CPU 可能不高，但接口延迟升高、吞吐下降；如果使用自旋锁或 CAS 重试，CPU 会明显升高。排查锁竞争时，`jstack` 中大量线程停在同一个 `waiting to lock` 地址，或者 Arthas `thread -b` 指向某个持锁线程，都是重要线索。曾经遇到一个案例：某个定时任务在同步块里做批量数据更新，每次执行持锁十几秒，白天业务请求一多就大量阻塞在锁上，监控显示 CPU 不高但接口 P99 飙升。解决方式是把批量更新拆成小批次、缩短持锁时间，并把耗时计算移出同步块。这类问题的本质不是锁本身，而是把慢操作放进了临界区。

## 五、Arthas 常用命令清单

Arthas 是排查 Java 线上问题的瑞士军刀，以下命令在并发排查中使用频率最高：

| 命令 | 作用 | 使用示例 |
| --- | --- | --- |
| thread | 查看线程状态、热点线程、阻塞线程 | thread -n 5；thread -b |
| jvm | 查看 JVM 基础信息和参数 | jvm |
| dashboard | 实时面板：线程、内存、GC | dashboard |
| stack | 查看方法调用堆栈 | stack com.example.Service method |
| trace | 追踪方法内部耗时 | trace com.example.Service method |
| watch | 观察方法入参返回值 | watch com.example.Service method '{params,returnObj}' |
| vmtool | 查看对象实例、强制 GC | vmtool --action getInstances --className java.lang.String |

使用 Arthas 时要注意 `trace`、`watch` 会带来性能开销，排查结束后应及时 `stop` 或 `reset`，不要长期挂着高开销的命令。生产环境还应控制诊断端口权限，避免被未授权访问。

## 六、一次线程池打满的排查复盘

某天下午，订单查询接口的错误率突然升高，客户端看到大量超时，但服务器 CPU 并不高，数据库监控也正常。登录机器后先看应用监控，发现线程池活跃线程数长期等于最大值，队列长度持续增长，拒绝次数快速上升。执行 `jstack` 并统计线程状态，发现大量线程停在 `HttpClient.execute` 的读取方法上，说明任务都卡在调用外部风控服务，而不是业务计算或数据库。再查该外部服务的耗时监控，平时三十毫秒的接口已经涨到三秒，且没有超时配置。根因很明确：订单查询接口和另一个低频接口共用同一个线程池，风控服务变慢后占用所有线程，低频接口的慢请求反过来又把池子彻底塞满，形成互相拖累。修复分三步：先给风控调用加上连接和读取超时，并设置失败降级；再按业务拆分线程池，为订单查询和低频任务分配独立线程池与有界队列；最后补充线程池活跃数、队列长度、拒绝次数和锁等待时间的监控告警。上线后队列长度恢复平稳，P99 回到正常水位。这个案例说明，线程池问题往往不是参数本身，而是缺少超时、隔离和可观测性，三者缺一不可。

## 七、面试与实践要点

面试中回答并发故障题，可以按“现象分类—采集证据—定位根因—修复验证—防复发”的结构展开。例如 CPU 飙高，先确认是用户态还是内核态，再找热点线程栈，区分死循环、GC、锁自旋和线程切换；死锁则直接给出线程 dump 证据和统一加锁顺序的解决方案。实践中最重要的是预案：给线程池设置监控告警、给远程调用设置超时、给锁等待设置上限、在压测中注入慢依赖。很多故障在发生前都有前兆，只是缺少可观测性而没有发现。

## 参考来源

- [Oracle Java Tutorials: Concurrency](https://docs.oracle.com/javase/tutorial/essential/concurrency/)
- [Alibaba Arthas Official Documentation](https://arthas.aliyun.com/doc/)
- [OpenJDK: jstack Manual](https://docs.oracle.com/en/java/javase/17/docs/specs/man/jstack.html)
