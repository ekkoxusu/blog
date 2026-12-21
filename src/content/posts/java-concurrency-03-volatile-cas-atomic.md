---
title: "volatile、CAS 与原子类：无锁并发实战"
published: 2024-01-25
description: "理解可见性、有序性与 CAS 的 ABA 问题，掌握 Atomic 与 LongAdder 的工程用法。"
tags: [Java, 高并发]
category: "Java"
draft: false
---

锁是解决并发问题最直观的工具，但它的代价是线程阻塞、上下文切换和调度开销。对于状态标志、计数器、单一引用更新这类临界区极短、竞争有限的场景，Java 提供了另一条路线：基于 volatile 的轻量同步和基于 CAS 的无锁原子更新。无锁并不等于没有同步，它把“阻塞等待”换成了“乐观重试”，用 CPU 时间换线程调度成本。理解这条路线，需要同时掌握 JMM 对 volatile 的语义承诺、CAS 的硬件基础，以及原子类在不同竞争强度下的选择。

## 一、volatile 到底保证了什么

volatile 修饰的变量具备两个语义：可见性和有序性，但它不保证原子性。可见性来自 happens-before：对一个 volatile 变量的写 happens-before 后续对它的读；写操作会把线程本地缓存中的值刷新到主内存，读操作会强制从主内存重新加载。有序性则通过对编译器和处理器的重排约束实现，JMM 在 volatile 写前后插入内存屏障，禁止普通读写跨越 volatile 操作重排。

这意味着 volatile 最适合做“状态开关”和“安全发布”：一个线程写好数据后设置 volatile 标志，另一个线程读到标志后读取数据，就能保证看到完整结果。但如果多个线程同时对同一个 volatile 变量做 `i++`，读、改、写三步之间仍可能交错，结果依旧会丢失更新。

```java
public class VolatileFlagDemo {
    private volatile boolean running = true;
    private int count;

    public void work() {
        while (running) {
            count++;
        }
        System.out.println("stopped, count=" + count);
    }

    public void stop() {
        running = false;
    }
}
```

在上面的例子里，`running` 用 volatile 修饰，工作线程能及时看到停止信号。反过来，如果 `count` 也依赖 volatile 做并发累加，就仍然是不安全的，必须使用原子类或锁。生产代码里常见的一个隐蔽问题是：把 volatile 用在复合条件上，例如先检查 `state == READY` 再修改其他字段，检查与修改之间可能被其他线程插入，需要配合原子引用或锁来维护不变式。

## 二、volatile 与内存屏障

从底层看，volatile 写之后插入 StoreLoad 屏障，在 x86 上通常对应带 lock 前缀的指令，用于清空写缓冲区并同步缓存一致性；volatile 读之后插入 LoadLoad 和 LoadStore 屏障，防止后续读写被提前到读之前。正因为涉及缓存一致性协议，频繁写 volatile 变量会带来可观的总线流量。在性能敏感的热点路径上，应当把 volatile 变量变成“低频更新的状态位”，而不是每个请求都写一次。Java 的 `AbstractQueuedSynchronizer` 中 `state` 用 volatile 修饰并配合 CAS 更新，就是典型的低频写入设计。

## 三、CAS 的原理与 Java 中的入口

CAS（Compare-And-Swap）包含三个操作数：内存位置、预期旧值、新值。只有当内存位置的当前值等于预期旧值时，才把它更新为新值，否则返回失败，由调用方决定是否重试。CPU 通过 `cmpxchg` 一类的指令保证单个内存位置比较与交换的原子性，Java 中由 `Unsafe` 的本地方法暴露，普通开发者通常通过 `java.util.concurrent.atomic` 包使用。

```java
public class CasCounter {
    private final java.util.concurrent.atomic.AtomicInteger value = new java.util.concurrent.atomic.AtomicInteger();

    public int increment() {
        for (;;) {
            int cur = value.get();
            int next = cur + 1;
            if (value.compareAndSet(cur, next)) {
                return next;
            }
        }
    }

    public int incrementAndGet() {
        return value.incrementAndGet();
    }
}
```

手写循环展示了 CAS 的典型模式：读取、计算、比较并交换、失败重试。真实业务中不建议自己写自旋循环，AtomicInteger 等类已经把常见操作封装成 `incrementAndGet`、`getAndAdd`、`compareAndSet`，并且针对不同的内存序需求提供了 `lazySet`、`weakCompareAndSet` 等变体。需要理解的是，CAS 循环在竞争激烈时会大量失败，空耗 CPU，因此它更适合低到中等竞争的场景，而不是“无脑替代锁”。

## 四、ABA 问题与版本号

CAS 只比较值是否相等，无法感知值在中间是否被改过又改回来。经典例子是栈顶指针：线程 A 读取栈顶为 A，线程 B 弹出 A、弹出 B、再压入 A，线程 A 的 CAS 仍然成功，但实际栈结构已经变化。解决方式是引入版本号或标记位，例如 `AtomicStampedReference` 和 `AtomicMarkableReference`。

```java
import java.util.concurrent.atomic.AtomicStampedReference;

public class AbaSafeStack<T> {
    private static final class Node<T> {
        final T value;
        final Node<T> next;
        Node(T value, Node<T> next) { this.value = value; this.next = next; }
    }

    private final AtomicStampedReference<Node<T>> top =
        new AtomicStampedReference<>(null, 0);

    public void push(T value) {
        for (;;) {
            int[] stamp = new int[1];
            Node<T> oldTop = top.get(stamp);
            Node<T> newTop = new Node<>(value, oldTop);
            if (top.compareAndSet(oldTop, newTop, stamp[0], stamp[0] + 1)) {
                return;
            }
        }
    }
}
```

这段代码只为说明版本号机制，生产环境应优先使用 `ConcurrentLinkedDeque` 或 `ArrayBlockingQueue` 等经过充分验证的并发容器。使用 `AtomicStampedReference` 时也要注意，它包装了引用和戳记，内存占用和读取成本都比普通原子引用高，不要在所有地方盲目套用；只有确实存在 ABA 风险且业务语义依赖引用身份时才需要。

## 五、原子类家族与 LongAdder

java.util.concurrent.atomic 包中的类可以按用途分为几类：原子更新基本类型（AtomicInteger、AtomicLong、AtomicBoolean）、原子更新引用（AtomicReference、AtomicStampedReference）、原子更新数组和字段（AtomicIntegerArray、AtomicIntegerFieldUpdater、AtomicReferenceFieldUpdater）以及累加器（LongAdder、DoubleAdder、LongAccumulator）。

其中 `LongAdder` 值得单独讨论。高并发计数时，所有线程 CAS 同一个 AtomicLong 会造成严重的缓存行争用，失败重试急剧上升；LongAdder 采用分段累加思想，内部维护一个 Cell 数组，线程根据哈希映射到不同的 Cell 上累加，读取时再求和。因此它非常适合“写多读少”的统计场景，例如接口 QPS 计数、成功失败次数统计。但它不提供精确的中间值一致性，`sum()` 只是弱一致快照，如果需要严格原子复合操作，仍应使用 AtomicLong 或锁。

| 场景 | 推荐工具 | 原因 |
| --- | --- | --- |
| 状态标志 | volatile | 只需可见性，无复合更新 |
| 单值计数低竞争 | AtomicInteger/Long | API 简单，开销可控 |
| 高并发统计计数 | LongAdder | 分段降低热点竞争 |
| 引用更新防 ABA | AtomicStampedReference | 版本号校验 |
| 复合不变量 | synchronized/ReentrantLock | CAS 难以维护多字段一致性 |

## 六、伪共享与性能细节

多线程分别更新同一个缓存行里的不同变量，会造成缓存行在核心之间反复失效，这就是伪共享。LongAdder 的 Cell 使用注解和对齐策略尽量避免伪共享；如果自己实现类似的分段结构，需要关注这一点。另一个细节是自旋与退让：CAS 失败后立即重试可能在强竞争下持续浪费 CPU，工程上可以加入短暂退让、使用指数退避，或者直接切换到锁。不要认为无锁一定快，在 8 核以上高竞争计数器场景，LongAdder 可能优于 AtomicLong，而复杂状态机使用 CAS 往往不如分段锁清晰可靠。

## 七、生产实践与常见误区

第一，不要用 volatile 实现单例懒加载以外的复杂同步，也不要因为看到“volatile 快”就把锁换成 volatile。第二，CAS 更新失败时必须处理重试上限或退出条件，避免在资源耗尽时无限自旋。第三，使用 `AtomicReference` 更新不可变对象时，要把对象设计成不可变，否则 CAS 成功后对象内部字段仍可能被并发修改，出现“看起来原子、其实不一致”的问题。第四，统计类场景要区分精确值和近似值，LongAdder 的 `sum()` 在并发写入期间可能不是最终值，适合监控指标，不适合作为下单库存等业务判断依据。

排查 CAS 相关故障时，可以结合 async-profiler 观察 `AtomicInteger`、`LongAdder` 的 CPU 占比，以及 `perf` 查看自旋循环的热点。如果火焰图里 CAS 失败重试占了大头，说明竞争强度已经超过无锁结构的舒适区，应该考虑分段、批处理或改用锁。理解工具的适用边界，比记住 API 更重要。

## 八、面试要点小结

被问到 volatile 时，答清可见性、有序性和不保证原子性，并能结合 happens-before 解释；被问到 CAS 时，答清比较交换、自旋重试、ABA 和版本号方案；被问到原子类选型时，能说出 AtomicLong 与 LongAdder 的差异以及各自适用场景。进一步可以补充伪共享、内存屏障和 CAS 在高竞争下的退化，这会显著提升回答的深度。

## 九、延伸：无锁编程的边界与取舍

CAS 是构建无锁数据结构的基石，但“无锁”并不等于“永远不阻塞”。一个真正 lock-free 的算法要求系统整体始终有线程能够取得进展，而基于 CAS 的循环只是在单次操作上不加互斥锁；如果某个线程在 CAS 成功后发生页面错误或被调度器挂起，其他线程仍可能长时间重试。因此生产中选择数据结构时，应优先使用 JDK 标准库中经过大量验证的并发容器，而不是自己实现无锁链表或栈。确实需要自己写时，要明确内存可见性、对象生命周期和 ABA 三个问题，并为循环设置退让策略。另一个常见误区是把 CAS 当成“高性能银弹”：在低竞争下它确实比锁轻量，但一旦竞争线程数超过 CPU 核心数，失败重试带来的 CPU 消耗很可能超过锁的上下文切换成本。工程上更可靠的做法是先测量，再选择分段、批处理、LongAdder 或直接使用锁。理解每一种工具的适用区间，并在压测中验证退化点，才是无锁并发真正的实践方法。

## 参考来源

- [Java Language Specification 17.4: Memory Model](https://docs.oracle.com/javase/specs/jls/se17/html/jls-17.html)
- [Java API: java.util.concurrent.atomic](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/atomic/package-summary.html)
- [OpenJDK: LongAdder Javadoc](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/atomic/LongAdder.html)
