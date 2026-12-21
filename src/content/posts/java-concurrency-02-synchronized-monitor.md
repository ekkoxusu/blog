---
title: "synchronized 与对象 Monitor、锁升级原理"
published: 2024-01-14
description: "结合对象头与 Monitor 机制，讲透 synchronized 的锁升级、偏斜与性能取舍。"
tags: [Java, 高并发]
category: "Java"
draft: false
---

synchronized 是 Java 中最基础、也最容易被低估的同步原语。很多人知道它“可重入、非公平、底层是 Monitor”，但面试官继续追问对象头里 Mark Word 怎么变化、偏向锁为什么被废弃、轻量级锁何时膨胀成重量级锁时，回答往往就含糊了。本文从字节码和对象布局出发，把 synchronized 的语义、Monitor 的结构和锁升级过程串成一条完整的链路，并结合代码说明它在生产环境中的正确用法。

## 一、synchronized 的三种用法与字节码

synchronized 可以修饰实例方法、静态方法和代码块。前两者在字节码层面通过方法访问标志 `ACC_SYNCHRONIZED` 隐式加锁，代码块则编译为 `monitorenter` 和 `monitorexit` 两条指令。编译器会为异常路径额外生成一个 `monitorexit`，保证抛异常时锁一定能释放，这也是 synchronized 相比早期手写 Lock 更不容易死锁的原因之一。

```java
public class SyncDemo {
    private final Object lock = new Object();
    private int count;

    // 实例方法：锁的是 this
    public synchronized void inc() { count++; }

    // 静态方法：锁的是 Class 对象
    public static synchronized void staticInc() { }

    // 代码块：锁的是显式对象
    public void blockInc() {
        synchronized (lock) {
            count++;
        }
    }
}
```

需要明确锁对象是谁：实例方法锁当前实例，静态方法锁 `Class` 对象，代码块锁括号里的引用。混用实例锁和 `Class` 锁并不能互斥，这是生产代码中典型的“以为加了锁其实没锁住”问题。另外永远不要锁字符串常量、包装类缓存对象或可被外部修改的引用，因为锁对象可能被其他代码共享。

## 二、对象头与 Mark Word

HotSpot 中普通对象的布局分为对象头、实例数据和对齐填充。对象头又包含 Mark Word 和类型指针（数组还有长度字段）。在 64 位 JVM 开启压缩指针时，Mark Word 占 64 位，它根据锁状态复用不同的位区间：

| 锁状态 | Mark Word 关键内容 | 说明 |
| --- | --- | --- |
| 无锁 | hashcode、分代年龄、锁标志 01 | 对象刚分配 |
| 偏向锁 | 线程 ID、epoch、分代年龄、标志 01 | 记录首个获得锁的线程 |
| 轻量级锁 | 指向栈中 Lock Record 的指针、标志 00 | 自旋与 CAS 竞争 |
| 重量级锁 | 指向 Monitor（ObjectMonitor）的指针、标志 10 | 依赖操作系统互斥量 |
| GC 标记 | 转发指针等、标志 11 | 仅 GC 阶段使用 |

“锁升级”并不是 Java 语言规范规定的行为，而是 HotSpot 的实现优化。偏向锁的设计初衷是：大多数锁在生命周期内只被一个线程反复获取，如果每次都要 CAS，代价不必要。于是对象第一次被某线程获取时，Mark Word 记录线程 ID，后续该线程再次进入只需检查 ID，无需原子操作。当另一个线程尝试获取时，偏向锁撤销并升级为轻量级锁。

需要注意的是，偏向锁在 JDK 15 通过 JEP 374 默认禁用，后续版本逐步移除。原因是偏向锁撤销需要 STW，维护成本高，而现代应用中的锁竞争模式已经变化。因此今天讨论锁升级，更多是理解历史机制与 HotSpot 的优化思路，实际调优时不要指望通过开启偏向锁获得大幅提升。

## 三、轻量级锁与重量级锁

轻量级锁的流程可以概括为：线程在自己的栈帧中创建 Lock Record，用 CAS 把 Mark Word 替换为指向 Lock Record 的指针；如果成功就获得锁，如果失败说明有竞争，进入自旋。自适应自旋会根据上一次自旋的成功率决定本次自旋次数，而不是固定自旋十次。当自旋超过阈值或竞争线程过多时，锁膨胀为重量级锁，Mark Word 指向 ObjectMonitor。

重量级锁依赖操作系统互斥量，涉及用户态与内核态切换，未获取到锁的线程会被挂起。它的优点是公平性和可靠性更好，缺点是在高竞争短临界区场景下上下文切换成本高。因此现代 JVM 的 synchronized 性能已经远好于早期版本，但“锁粒度越小、持锁时间越短”的原则依然成立。

```java
public class SyncCostDemo {
    private final Object lock = new Object();
    private long value;

    // 反例：日志与远程调用都在锁内，持锁时间被放大
    public void slow(long delta) {
        synchronized (lock) {
            System.out.println("update " + delta);
            value += delta;
        }
    }

    // 正例：只保护共享状态更新
    public void fast(long delta) {
        synchronized (lock) {
            value += delta;
        }
    }
}
```

ObjectMonitor 内部维护 `_owner`、`_recursions`、`_EntryList`、`_WaitSet` 等字段。`_recursions` 记录重入次数，因此 synchronized 是可重入的；`_EntryList` 存放竞争锁失败的线程；`_WaitSet` 存放调用 `wait()` 后释放锁并等待通知的线程。调用 `notify()` 只会把等待队列中的一个线程移到入口队列，并不会立刻释放锁，必须等当前线程退出同步块后才真正释放。

## 四、wait、notify 与条件等待

`wait`、`notify`、`notifyAll` 必须在 synchronized 块内调用，否则会抛 `IllegalMonitorStateException`。调用 `wait()` 时线程释放监视器锁并进入 WaitSet，被唤醒后需要重新竞争锁才能从 `wait()` 返回。因此生产代码中必须使用 while 循环检查条件，防止虚假唤醒和条件被其他线程抢先改变。

```java
public class BoundedBuffer<T> {
    private final Object[] items = new Object[16];
    private int head, tail, count;

    public synchronized void put(T item) throws InterruptedException {
        while (count == items.length) wait();
        items[tail] = item;
        tail = (tail + 1) % items.length;
        count++;
        notifyAll();
    }

    @SuppressWarnings("unchecked")
    public synchronized T take() throws InterruptedException {
        while (count == 0) wait();
        T item = (T) items[head];
        head = (head + 1) % items.length;
        count--;
        notifyAll();
        return item;
    }
}
```

为什么用 `notifyAll` 而不是 `notify`？在上面的有界缓冲区里，生产者等待“不满”、消费者等待“不空”，如果只唤醒一个线程，可能唤醒到同类线程而无法推进，导致死锁。只有明确只有一个等待条件且每次唤醒都能推进时才考虑 `notify`，否则优先使用 `notifyAll` 或直接使用 `ReentrantLock` 的多个 Condition。

## 五、锁优化：消除、粗化与逃逸分析

JIT 会做锁消除：如果逃逸分析发现一个锁对象不会被其他线程访问，就会把同步操作去掉。字符串拼接中的 `StringBuffer` 在局部变量场景被优化掉就是常见例子。锁粗化则是把循环内反复加解锁的同步块合并成一个大同步块，减少加解锁开销，但这门优化由 JIT 视情况触发，不应成为代码里滥用大锁的理由。

| 优化手段 | 触发条件 | 收益 | 风险 |
| --- | --- | --- | --- |
| 锁消除 | 对象不逃逸 | 去掉无意义同步 | 依赖 JIT，不可作为正确性依据 |
| 锁粗化 | 相邻同步块使用同一锁 | 减少加解锁次数 | 扩大临界区可能降低并发 |
| 偏向锁（历史） | 单线程反复获取 | 免去 CAS | 撤销成本高，已默认禁用 |
| 自适应自旋 | 轻量级锁竞争 | 减少线程挂起 | 竞争激烈时浪费 CPU |

## 六、生产实践要点

第一，尽量使用私有 final 对象作为锁，避免锁泄漏到外部，也避免使用 `this` 或公开对象导致调用方无意中参与竞争。第二，不要把 IO、数据库访问、HTTP 调用放进同步块，持锁时间一旦受外部延迟影响，线程会大量堆积在 BLOCKED 状态。第三，不要用 synchronized 实现“等待结果带超时”的逻辑，`wait(long)` 超时后仍需重新竞争锁，语义复杂，优先使用 `ReentrantLock.tryLock(timeout)` 或并发工具类。第四，读多写少场景可以评估 `StampedLock` 或 `ReentrantReadWriteLock`，但要注意读写锁的公平性与写饥饿问题。

排查 synchronized 相关问题时，`jstack` 线程 dump 中看到大量 BLOCKED 线程时，要沿着 `locked <0x...>` 和 `waiting to lock <0x...>` 找到持锁线程，再看它卡在哪一段代码。很多“CPU 不高但接口全超时”的故障，本质就是某个线程在同步块里等待一个慢资源，导致所有同行锁的线程排队。工具能告诉你谁在等锁，代码 review 才能告诉你为什么锁这么久。

## 七、面试要点小结

回答 synchronized 相关问题时，建议按以下结构：先讲用法与锁对象，再讲字节码的 monitorenter/exit 和异常释放保证；接着讲对象头 Mark Word 的四种状态及锁升级路径，补充偏向锁已默认禁用的事实；然后说明 Monitor 的 EntryList/WaitSet 与 wait/notify 的协作方式；最后落到锁粒度、持锁时间、锁对象选择等实践原则。这样既覆盖了底层实现，也展示了对生产风险的理解。

synchronized 是 JVM 内建的互斥机制，简单、可靠、不会忘记释放锁。理解它的实现原理，不是为了在业务代码里手写锁升级，而是为了在遇到锁竞争、线程阻塞和性能瓶颈时，能准确判断问题出在锁对象、临界区长度还是 JVM 优化策略上。

## 八、延伸：synchronized 与 Lock 如何取舍

在实际项目中，synchronized 和 `ReentrantLock` 并不是新旧替代关系。synchronized 是 JVM 内建机制，写法简洁、异常安全、不会因为忘记解锁而死锁，在临界区短、竞争不激烈的场景下完全够用。`ReentrantLock` 的优势在于可中断获取、可超时、可设置公平策略、支持多个条件队列，以及配合 `tryLock` 做死锁规避；代价是必须手动在 finally 中解锁，代码更容易写错。一个常见的过度设计是：业务代码里每个方法都套上 `ReentrantLock`，却没有使用任何额外能力，结果既增加了出错概率，也没有带来性能收益。反过来，需要条件等待、限时抢占或读写分离时，硬用 synchronized 反而会把逻辑写得别扭。判断标准不是“哪个性能更好”，而是“需不需要它提供的语义”。如果只是保护一小段内存状态，优先 synchronized；如果要把锁作为流程控制的一部分，再选择 Lock 或更上层的并发组件。

## 参考来源

- [Java Language Specification 17.1: synchronized Methods and Statements](https://docs.oracle.com/javase/specs/jls/se17/html/jls-17.html)
- [JEP 374: Deprecate and Disable Biased Locking](https://openjdk.org/jeps/374)
- [OpenJDK HotSpot Source Repository](https://github.com/openjdk/jdk)
