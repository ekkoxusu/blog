---
title: "AQS 与 ReentrantLock 源码剖析"
published: 2024-02-01
description: "从 state、CLH 队列到 Condition，逐段拆解 AQS 与 ReentrantLock 的实现。"
tags: [Java, 高并发]
category: "Java"
draft: false
---

如果只让我推荐一个最值得读的 Java 并发源码，我会选 `AbstractQueuedSynchronizer`（AQS）。它用不到两千行代码，统一支撑了 `ReentrantLock`、`ReentrantReadWriteLock`、`Semaphore`、`CountDownLatch`、`ThreadPoolExecutor` 的 Worker 以及 `FutureTask` 等一大票并发组件。读懂 AQS 之后，你会发现这些组件之间的差异主要是同步状态的语义不同，排队、阻塞、唤醒的骨架高度一致。本文沿着获取锁、释放锁、条件等待三条主线，结合源码和状态图剖析 AQS 与 `ReentrantLock`。

## 一、AQS 的设计思想：模板方法 + 状态机

AQS 继承自 `AbstractOwnableSynchronizer`，内部维护一个 volatile 的 `int state` 字段和一个双向链表实现的等待队列。子类只需通过 CAS 修改 state 并实现 `tryAcquire`、`tryRelease`、`tryAcquireShared`、`tryReleaseShared`、`isHeldExclusively` 中的部分方法，排队、自旋、阻塞、唤醒等通用逻辑由 AQS 模板方法完成。这种设计把“资源是什么”与“如何排队获取资源”解耦，使不同同步器可以复用同一套队列机制。

| 同步器 | state 含义 | 获取方式 |
| --- | --- | --- |
| ReentrantLock | 重入计数，0 表示空闲 | 独占 |
| ReentrantReadWriteLock | 高 16 位读计数，低 16 位写计数 | 共享/独占 |
| Semaphore | 剩余许可数 | 共享 |
| CountDownLatch | 剩余计数 | 共享 |
| ThreadPoolExecutor.Worker | 中断/运行状态 | 独占 |

## 二、Node 与等待队列

AQS 的等待队列是一个带虚拟头节点的双向链表。每个等待线程被封装成 `Node`，关键字段包括 `prev`、`next`、`thread`、`waitStatus`。`waitStatus` 有几种取值：`CANCELLED` 表示线程已取消等待，`SIGNAL` 表示后继节点需要被唤醒，`CONDITION` 表示节点在条件队列中等待，`PROPAGATE` 用于共享模式传播唤醒，默认值为 0。

入队使用 `enq`，通过 CAS 把新节点挂到队尾；出队时头节点会被重新设置，旧头节点断开引用帮助 GC。条件队列是另一套单向链表，节点只在 `await` 时进入条件队列，`signal` 时被转移到同步队列重新竞争锁，这一点在后面分析 Condition 时还会展开。

## 三、独占获取流程：acquire

`ReentrantLock.lock()` 最终调用 `AQS.acquire(1)`，其骨架可以概括为：

```java
public final void acquire(int arg) {
    if (!tryAcquire(arg) && acquireQueued(addWaiter(Node.EXCLUSIVE), arg)) {
        selfInterrupt();
    }
}
```

第一步先尝试快速获取，成功就直接返回；失败则把当前线程包装成独占节点入队，然后进入 `acquireQueued`。在 `acquireQueued` 中，线程会循环检查前驱是否为头节点，如果是就再尝试一次获取，成功则把自己设为新头节点；否则根据前驱节点的状态决定是否挂起。为了避免无意义自旋，AQS 使用 `LockSupport.park` 挂起线程，并且只有在前驱状态为 SIGNAL 时才 park，否则先把前驱状态置为 SIGNAL，防止唤醒丢失。

这里有一个细节：`selfInterrupt()`。如果线程在阻塞等待期间被中断，AQS 会记录中断标记并在获得锁后重新设置线程的中断位，这样调用方仍能感知到中断，同时锁获取过程不被中断打断。这体现了 AQS 对中断语义的折中：`lock()` 不响应中断，`lockInterruptibly()` 则在入队阶段响应中断并抛出异常。

## 四、ReentrantLock 的公平与非公平

`ReentrantLock` 默认构造器创建非公平锁，也可以传入 `true` 创建公平锁。两者的差异只在 `tryAcquire` 的实现：公平锁在尝试获取前会调用 `hasQueuedPredecessors()`，如果队列里已有等待者，就主动放弃本次抢占，排到队尾；非公平锁则允许新来的线程直接 CAS 抢锁，即使有线程已经排队等待。

非公平锁的吞吐通常更高，因为刚释放锁的线程与队列头节点竞争时，新线程可能直接命中缓存热数据，减少了唤醒等待线程的上下文切换；代价是可能出现线程饥饿。公平锁保证先到先得，但频繁的 park/unpark 和上下文切换会降低吞吐。实际项目中，除非业务对公平性有明确要求，例如任务调度需要按提交顺序执行，否则默认非公平锁是更常见的选择。

```java
import java.util.concurrent.locks.ReentrantLock;

public class ReentrantDemo {
    private final ReentrantLock lock = new ReentrantLock();
    private int count;

    public void increment() {
        lock.lock();
        try {
            count++;
        } finally {
            lock.unlock();
        }
    }

    public void tryIncrement() throws InterruptedException {
        if (lock.tryLock()) {
            try {
                count++;
            } finally {
                lock.unlock();
            }
        } else {
            // 未获取到锁，按业务策略降级或稍后重试
        }
    }
}
```

可重入的实现依赖 `ReentrantLock.Sync` 中的 `getExclusiveOwnerThread()`：如果当前线程已经是持有者，`tryAcquire` 会直接把 state 加一而不再走 CAS；释放时减一，减到零才真正释放并唤醒后继。注意 `lock()` 必须在 try 之前调用，`unlock()` 必须放在 finally 中，否则业务异常会导致锁永远不释放。

## 五、Condition 的实现

`Condition` 是 `Object.wait/notify` 的增强版，一个锁可以创建多个 Condition，从而按不同等待条件分组唤醒。`ConditionObject` 内部维护首尾指针 `firstWaiter`、`lastWaiter`，节点复用 AQS 的 Node，状态置为 CONDITION。调用 `await()` 时，线程先检查中断、释放锁（保存重入计数）、进入条件队列，然后挂起；被 `signal()` 从条件队列转移到同步队列后，还需要重新竞争锁，并把之前保存的重入计数恢复回去。因此 `await()` 返回时线程一定重新持有锁。

```java
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;

public class ConditionQueue<T> {
    private final ReentrantLock lock = new ReentrantLock();
    private final Condition notEmpty = lock.newCondition();
    private final Condition notFull = lock.newCondition();
    private final Object[] items = new Object[8];
    private int head, tail, count;

    public void put(T item) throws InterruptedException {
        lock.lock();
        try {
            while (count == items.length) notFull.await();
            items[tail] = item;
            tail = (tail + 1) % items.length;
            count++;
            notEmpty.signal();
        } finally {
            lock.unlock();
        }
    }

    public T take() throws InterruptedException {
        lock.lock();
        try {
            while (count == 0) notEmpty.await();
            @SuppressWarnings("unchecked")
            T item = (T) items[head];
            head = (head + 1) % items.length;
            count--;
            notFull.signal();
            return item;
        } finally {
            lock.unlock();
        }
    }
}
```

`signal()` 只是把条件队列的头节点转移到同步队列尾部并唤醒，并不会立即释放锁，也不会保证被唤醒线程马上获得锁；如果条件仍然不满足，被唤醒线程需要继续 `await`。使用 `while` 而不是 `if` 检查条件，是防止虚假唤醒和抢先消费的标准写法。另外，`signalAll()` 会把条件队列中的节点全部转移，适合广播状态变化的场景。

## 六、共享模式与读写锁

共享模式通过 `tryAcquireShared` 返回剩余许可数：非负表示获取成功，并且会继续向后传播唤醒来共享同一份资源；`Semaphore`、`CountDownLatch` 都基于共享模式实现。`ReentrantReadWriteLock` 将 state 拆成读写两部分，读锁是共享模式，写锁是独占模式，并支持读锁降级为写锁，但不支持写锁升级为读锁。读锁高并发场景下要注意写线程饥饿，以及锁降级只允许在持有写锁时先获取读锁再释放写锁，不能反过来。

AQS 的 Condition 只支持独占模式，`ReentrantReadWriteLock` 的写锁可以创建 Condition，读锁不行；这是很多人写读写锁代码时的编译错误或运行时异常来源。如果确实需要带超时、可中断、读写分离的复杂同步，可以评估 `StampedLock`，它用乐观读避免了读锁的写回，但不可重入，使用门槛更高，需要根据场景谨慎选择。

## 七、源码阅读与面试要点

阅读 AQS 源码建议抓住四条线索：state 的语义与 CAS、同步队列的入队与出队、park/unpark 的阻塞唤醒、Condition 的队列转移。面试时被问到 ReentrantLock 与 synchronized 的区别，可以从实现层次（JDK 层面 vs JVM 层面）、功能能力（可中断、超时、公平、多条件队列）、性能与易用性几个角度对比，并补充 AQS 的模板方法设计。被问到公平锁为何吞吐低、Condition 为什么必须在锁内调用、为什么 await 要用 while 循环，都要能结合源码解释。最后提醒：生产代码中使用 ReentrantLock 时，锁的粒度、加锁顺序和解锁的 finally 是三个最容易出事故的地方，尤其是嵌套加锁和异常路径，务必在代码评审中重点检查。

## 八、生产实践中的锁使用建议

在实际业务中，ReentrantLock 最常见的误用是把锁当成万能同步工具。第一，锁对象应当声明为私有 final 字段，不要把锁暴露给外部代码，也不要随意锁住业务对象；否则其他模块可能在同一对象上加锁，造成难以排查的阻塞。第二，加锁顺序必须全局一致，如果一个方法先锁订单再锁库存，另一个方法先锁库存再锁订单，并发下就可能形成死锁。第三，尽量使用带超时的 `tryLock`，并在获取失败时记录日志或触发告警，而不是无限等待。第四，不要在持锁期间执行远程调用、数据库慢查询或打印大量日志，这些操作会把临界区拉长，让排队线程迅速堆积。第五，读写锁适合读多写少且读操作较重的场景，如果读操作很短，普通互斥锁往往更简单也更快，因为读写锁本身的状态维护和缓存一致性开销并不低。最后，能够用不可变对象、线程封闭或无锁数据结构解决的问题，不要引入锁；锁的层级越少，系统越容易推理和压测。把这些原则落实到代码评审清单里，比单纯背诵源码更能减少线上故障。

## 参考来源

- [OpenJDK: AbstractQueuedSynchronizer API](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/locks/AbstractQueuedSynchronizer.html)
- [OpenJDK: ReentrantLock API](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/locks/ReentrantLock.html)
- [OpenJDK Source: ReentrantLock.java](https://github.com/openjdk/jdk/blob/master/src/java.base/share/classes/java/util/concurrent/locks/ReentrantLock.java)
