---
title: "并发基础：线程生命周期、JMM 与 happens-before"
published: 2024-01-05
description: "从线程状态、Java 内存模型到 happens-before 规则，打牢高并发编程的理论地基。"
tags: [Java, 高并发]
category: "Java"
draft: false
---

很多人写并发代码的第一反应是背八股：线程有五种状态、volatile 保证可见性、synchronized 保证原子性。但真正遇到线上问题时，能解释清楚“为什么这段代码在单测里没问题，压测一到多核就出错”的人并不多。并发编程的难点不在于 API 有多少，而在于我们必须同时理解操作系统的线程调度和 Java 内存模型（JMM）这两层抽象。本文从线程生命周期讲起，逐层拆解 JMM 的三大特性与 happens-before 规则，最后落到可执行的代码与排查思路。

## 一、线程的生命周期

Java 线程在 `Thread.State` 中定义了六种状态，而不是网上常见的“五种状态”版本。理解这些状态的关键是区分“JVM 层面的状态”和“操作系统层面的状态”。

| 状态 | 含义 | 进入条件 | 离开条件 |
| --- | --- | --- | --- |
| NEW | 已创建未启动 | `new Thread()` | 调用 `start()` |
| RUNNABLE | 可运行/运行中 | `start()` 或线程被唤醒 | 等待锁、等待 IO、睡眠等 |
| BLOCKED | 阻塞于监视器锁 | 进入 synchronized 失败 | 拿到锁 |
| WAITING | 无限期等待 | wait/join/park 无超时 | 被 notify/interrupt/unpark |
| TIMED_WAITING | 限时等待 | sleep/wait(n)/parkNanos | 超时或被唤醒 |
| TERMINATED | 已终止 | run 正常返回或抛异常 | 不可再启动 |

这里有两个容易混淆的点。第一，RUNNABLE 包含了操作系统层面的“就绪”和“运行中”，Java 并不区分，因为线程调度由操作系统决定，JVM 无法精确知道当前是否真正占用了 CPU。第二，BLOCKED 只针对 synchronized 的监视器锁竞争；使用 `ReentrantLock` 时线程会停在 WAITING 或 TIMED_WAITING，而不是 BLOCKED。排查线程 dump 时如果只盯着 BLOCKED 找锁竞争，就会漏掉大量基于 AQS 的等待。

```java
public class ThreadLifecycleDemo {
    public static void main(String[] args) throws Exception {
        Thread t = new Thread(() -> {
            try {
                Thread.sleep(200);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }, "worker-1");
        System.out.println(t.getState()); // NEW
        t.start();
        System.out.println(t.getState()); // RUNNABLE 或 TIMED_WAITING
        t.join();
        System.out.println(t.getState()); // TERMINATED
    }
}
```

另外要注意，`interrupt()` 并不是强制终止线程，它只是设置中断标志；如果线程阻塞在 `sleep`、`wait`、`join` 上，会抛出 `InterruptedException` 并清除标志。因此优雅关闭线程池时，正确做法是调用 `shutdownNow()` 后再根据业务决定是否等待，而不是依赖 `stop()`——`stop()` 早已被废弃，因为它会释放所有监视器锁，导致对象处于不一致状态。

## 二、为什么需要 JMM

现代 CPU 为了提升性能，会做指令重排、写缓冲和缓存分层；JIT 编译器也会在不改变单线程语义的前提下重排指令。对单线程而言，这些优化是透明的；但多线程共享变量时，一个线程的写入可能还停留在其他 CPU 的写缓冲或本地缓存里，另一个线程读到的可能是旧值。如果 Java 不定义一套内存模型，开发者就只能针对某一种 CPU 架构写代码，程序也不具备“一次编写到处运行”的可移植性。

JMM 把每个线程抽象出一份本地工作内存，共享变量存放在主内存中。线程对变量的读写必须在工作内存中进行，但不能简单等价于 CPU 缓存——它描述的是一组规则，屏蔽了不同硬件的差异。JMM 的核心目标有三个：原子性、可见性、有序性。

| 特性 | 问题来源 | 典型保障手段 |
| --- | --- | --- |
| 原子性 | 多步操作被并发打断 | synchronized、Lock、CAS、原子类 |
| 可见性 | 写缓冲与缓存未及时同步 | volatile、synchronized、final、锁 |
| 有序性 | 编译器与 CPU 重排 | volatile、synchronized、happens-before |

需要特别强调：`long` 和 `double` 的非 volatile 读写在早期 JLS 中被允许拆成两次 32 位操作，因此可能出现“半个值”。在 64 位 JVM 上通常不会出现，但写并发代码时仍应加上 volatile 或锁，不要依赖平台的“通常”。

## 三、原子性：看起来简单，实际最坑

`count++` 是面试中最常见的反例。它包含“读取、加一、写回”三步，即使变量用 volatile 修饰也无法保证原子性。下面这个例子在高并发下几乎必然得到小于期望值的结果：

```java
public class CounterBug {
    private static volatile int count = 0;

    public static void main(String[] args) throws Exception {
        Thread[] threads = new Thread[8];
        for (int i = 0; i < threads.length; i++) {
            threads[i] = new Thread(() -> {
                for (int j = 0; j < 10_000; j++) count++;
            });
            threads[i].start();
        }
        for (Thread t : threads) t.join();
        System.out.println(count); // 常常小于 80000
    }
}
```

修复方式有三种：用 `synchronized` 包住自增、用 `AtomicInteger` 的 CAS 自旋、把累加结果分散到每个线程再用 `LongAdder` 汇总。选择哪一种要看竞争强度：低竞争下 `AtomicInteger` 足够，热点计数下 `LongAdder` 的分段累加性能更好，而在需要多个变量保持复合一致性时必须使用锁。

## 四、可见性与有序性：happens-before 是钥匙

JMM 规定，如果一个操作 happens-before 另一个操作，那么第一个操作的结果对第二个操作可见，且第一个操作的执行顺序在第二个之前。注意这是偏序关系，不是时间顺序：没有 happens-before 关系的两个操作，Java 允许任意重排。

happens-before 的主要规则包括：

1. **程序次序规则**：同一线程内，按代码顺序在前面的操作 happens-before 后面的操作。
2. **监视器锁规则**：对同一个锁的解锁 happens-before 后续对这个锁的加锁。
3. **volatile 变量规则**：对 volatile 变量的写 happens-before 后续对它的读。
4. **线程启动规则**：`Thread.start()` happens-before 新线程中的任何操作。
5. **线程终止规则**：线程中的所有操作 happens-before 其他线程检测到该线程结束（如 `join()` 返回）。
6. **传递性**：A happens-before B，B happens-before C，则 A happens-before C。

记忆这些规则不要只靠背诵，而要学会“构造链”。比如一个线程写普通变量 x，再写 volatile 变量 flag；另一个线程读到 flag 为 true 后再读 x，根据程序次序、volatile 规则和传递性，就能保证第二个线程看到 x 的最新值。这也是双重检查单例中实例字段必须加 volatile 的根本原因。

```java
public class SafeSingleton {
    private static volatile SafeSingleton instance;

    public static SafeSingleton getInstance() {
        if (instance == null) {
            synchronized (SafeSingleton.class) {
                if (instance == null) {
                    instance = new SafeSingleton(); // 构造过程不能被重排到赋值之后
                }
            }
        }
        return instance;
    }
}
```

## 五、final 与安全发布

`final` 字段在构造器内初始化，只要对象没有逸出，其他线程就能看到 final 字段的正确值，这是 JMM 对不可变对象的特殊保证。但如果构造器里把 `this` 泄漏给了其他线程（例如在构造器里启动线程或注册监听器），这种保证就会失效。安全发布的常见手段包括：在静态初始化器中初始化、把引用保存到 volatile 字段、保存到 final 字段、或者通过锁保护发布动作。

## 六、生产实践与排查建议

第一，共享可变状态越少越好。能改成不可变对象或线程封闭（ThreadLocal、局部变量）就不要共享，这是成本最低的并发设计。第二，不要用 `ThreadLocal` 存大对象且忘记 `remove`，在线程池场景下会造成内存泄漏与脏数据。第三，排查可见性问题时，先看有没有未加锁的复合操作，再看是否缺少 volatile 或安全发布；仅凭代码 review 很难发现重排问题，线上要借助压测和 jcstress 这类工具。

| 常见误区 | 后果 | 正确做法 |
| --- | --- | --- |
| volatile 修饰计数器 | 计数丢失 | AtomicInteger/LongAdder/锁 |
| 双重检查单例不加 volatile | 拿到未初始化完成的对象 | 实例字段加 volatile |
| 构造器里启动线程 | final 语义失效 | 构造完成后再启动线程 |
| 依赖 sleep 保证顺序 | 偶发乱序 | 使用 happens-before 关系同步 |

## 七、as-if-serial 与内存屏障

理解 JMM 还需要区分两个容易混淆的概念：as-if-serial 语义和内存屏障。as-if-serial 指的是无论编译器与处理器如何重排，单线程程序的执行结果不能被改变，因此存在数据依赖的操作不会被重排；但存在控制依赖的分支、没有数据依赖的读写，仍然可能被提前或延后。内存屏障则是 JMM 在底层落地时使用的约束手段，volatile 写前会插入 StoreStore 屏障、写后会插入 StoreLoad 屏障，volatile 读后会插入 LoadLoad 与 LoadStore 屏障，从而把重排限制在允许的范围内。开发时不需要手写屏障，但当你看到反编译结果或性能剖析里出现锁前缀指令时，应当能联想到这些屏障的存在。它们也解释了为什么在高频写入场景中滥用 volatile 会带来可观的性能损耗：每一次写都可能触发缓存一致性流量，而不是普通变量的一次寄存器操作。

另一个实践中的关键是区分“串行化”与“同步”。加锁把临界区强制串行化，虽然能保证正确性，却会让吞吐随竞争线性下降；而基于 CAS 的无锁结构通过重试避免线程阻塞，在低到中等竞争下更高效，但在高竞争下会因大量失败重试浪费 CPU。因此，选择并发方案前先估算临界区长度、访问频率和竞争程度，再决定是缩小锁粒度、使用原子类，还是干脆改为单线程分片处理。许多线上“并发性能问题”并非锁本身太慢，而是把 IO 调用、日志打印或远程请求放进了同步块里，导致持锁时间被成倍拉长。把耗时操作移出临界区，往往比更换锁实现更有效。

## 八、面试要点小结

面试中回答并发基础题，建议按“现象—根源—语义—方案—代价”的顺序展开。例如被问到 volatile 时，先说明它保证可见性和有序性但不保证原子性，再从 JMM 的 happens-before 解释为什么能禁止重排，最后补充它在状态标志、双重检查单例中的适用场景，以及高频写入场景下可能带来的总线开销。能讲清楚这些边界，比背出定义更有说服力。

线程状态、JMM 与 happens-before 是整个 Java 并发体系的地基。后面的 synchronized、AQS、线程池和并发容器，都是在这套语义之上构建的具体机制。先把这三个概念吃透，再看源码时就不会被“锁升级”“内存屏障”等术语带偏。

## 参考来源

- [Java Language Specification Chapter 17: Threads and Locks](https://docs.oracle.com/javase/specs/jls/se17/html/jls-17.html)
- [Oracle Java Tutorials: Concurrency](https://docs.oracle.com/javase/tutorial/essential/concurrency/)
- [OpenJDK: java.util.concurrent Package Summary](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/package-summary.html)
