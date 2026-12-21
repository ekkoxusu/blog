---
title: "并发容器：ConcurrentHashMap、BlockingQueue 与 CopyOnWrite"
published: 2024-02-22
description: "对比常用并发容器的内部结构、适用场景与常见误用，帮助你在高并发场景下正确选型与避坑。"
tags: [Java, 高并发]
category: "Java"
draft: false
---

普通集合类如 `HashMap`、`ArrayList` 都不是线程安全的。早期做法是用 `Collections.synchronizedMap` 给所有方法套一把大锁，简单但并发度低；或者使用 `Hashtable`，同样在每个方法上同步，性能更差。Java 5 之后引入的 `java.util.concurrent` 包提供了一整套并发容器，它们通过更细粒度的锁、CAS、写时复制和阻塞队列，把并发控制下沉到数据结构内部。但并发容器并不是“线程安全就随便用”：复合操作、迭代器弱一致性、内存可见性和阻塞语义，仍然是线上事故的高发区。

## 一、ConcurrentHashMap 的演进

`ConcurrentHashMap` 是最常用的并发容器。JDK 7 采用分段锁（Segment）设计：每个 Segment 继承 `ReentrantLock`，内部包含一个 HashEntry 数组，不同 Segment 可以并发写，默认 16 个分段，并发度在构造时确定且之后不能扩容。JDK 8 放弃了 Segment，改为“数组 + 链表 + 红黑树”，使用 `Node` 数组配合 CAS 和 `synchronized` 锁住单个桶的头节点，锁粒度从分段细化到桶，并发度随数组扩容而提升。

| 版本 | 锁粒度 | 冲突处理 | 扩容方式 | 计数方式 |
| --- | --- | --- | --- | --- |
| JDK 7 | Segment 分段锁 | 链表 | 分段内扩容 | 遍历 Segment 累加 |
| JDK 8+ | 桶头节点锁 + CAS | 链表转红黑树 | 多线程协助扩容 | baseCount + CounterCell 分段计数 |

JDK 8 中查询操作基本无锁，依靠 volatile 修饰的 `Node.val` 和 `next` 保证可见性；写操作先尝试 CAS 写入空桶，桶非空时对头节点加 synchronized，冲突链表长度达到 8 且数组长度达到 64 时转为红黑树。扩容时通过 `ForwardingNode` 标记已迁移的桶，其他线程读到转发节点会协助迁移，从而避免单线程扩容造成的长时间停顿。

```java
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.LongAdder;

public class WordCounter {
    private final ConcurrentHashMap<String, LongAdder> counts = new ConcurrentHashMap<>();

    public void add(String word) {
        counts.computeIfAbsent(word, k -> new LongAdder()).increment();
    }

    public long get(String word) {
        LongAdder adder = counts.get(word);
        return adder == null ? 0 : adder.sum();
    }
}
```

注意这里的写法：不要用 `get` 判空后再 `put`，那是典型的“检查再执行”竞态，两个线程可能同时看到 null。`computeIfAbsent`、`putIfAbsent`、`merge`、`compute` 是原子复合操作，但传给它们的函数必须短小、无副作用，且不能递归修改同一个 Map，否则可能死锁或抛出 `IllegalStateException`。另外，如果值本身也是可变对象，例如 `ArrayList`，即使 Map 是线程安全的，对值的修改仍然不是线程安全的，需要额外同步或改用并发集合。

## 二、ConcurrentHashMap 的常见坑

第一，`size()` 在高并发下是估算值，JDK 8 通过 baseCount 和 counterCells 汇总，`sumCount` 不保证瞬时精确，只适合监控，不适合库存、余额等业务判断。第二，不允许 null 键和 null 值，这既是为了避免并发下二义性，也避免了“get 返回 null 到底是不存在还是值为 null”的问题。第三，`keySet()`、`entrySet()` 的迭代器是弱一致的，遍历期间可能看到部分修改，但不会抛 `ConcurrentModificationException`，如果需要一致快照，应在业务上接受弱一致或加外部同步。第四，批量操作如 `forEach`、`reduce` 不保证原子性，不要把多个 kv 的业务不变量寄托在遍历上。

## 三、BlockingQueue 家族

`BlockingQueue` 是生产者消费者模式的核心抽象，主要实现有：

| 实现 | 数据结构 | 有界性 | 锁策略 | 适用场景 |
| --- | --- | --- | --- | --- |
| ArrayBlockingQueue | 循环数组 | 有界 | 单把 ReentrantLock + 两个 Condition | 内存可控的任务队列 |
| LinkedBlockingQueue | 链表 | 可选有界 | 两把锁分离读写 | 默认无界，谨慎使用 |
| PriorityBlockingQueue | 堆 | 无界 | 单锁 + 优先级 | 按优先级调度 |
| DelayQueue | 优先队列 | 无界 | 延迟到期才可取 | 定时重试、缓存过期 |
| SynchronousQueue | 无缓冲 | 0 | 直接配对 | 线程池直接移交任务 |
| LinkedTransferQueue | 链表 | 无界 | CAS/转移 | 高并发生产者消费者 |

选择队列时要先回答两个问题：能不能接受无界？任务是否要求公平或优先级？很多线上问题来自 `LinkedBlockingQueue` 默认无界：生产者速度远大于消费者时，队列无限增长，最终把堆撑爆。生产环境通常应指定容量，或者使用 `ArrayBlockingQueue`，并配合拒绝策略和监控。`SynchronousQueue` 不存储任务，每个 put 必须等待 take，适合 `Executors.newCachedThreadPool` 这种直接创建线程或移交任务的场景。

```java
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;

public class LogBuffer {
    private final BlockingQueue<String> queue = new ArrayBlockingQueue<>(1024);

    public boolean offer(String log) {
        return queue.offer(log); // 不阻塞，队列满返回 false
    }

    public void consume() throws InterruptedException {
        while (!Thread.currentThread().isInterrupted()) {
            String log = queue.take();
            System.out.println(log);
        }
    }
}
```

`put` 在队列满时阻塞，`add` 在满时抛异常，`offer` 返回 false，`offer(e, timeout, unit)` 带超时，`take` 在空时阻塞，`poll` 非阻塞或带超时。生产代码里要明确选择哪一种语义，尤其是关闭阶段：调用 `take()` 的线程如果没有被中断，会一直阻塞，需要配合中断或毒丸消息退出。

## 四、CopyOnWrite 容器

`CopyOnWriteArrayList` 和 `CopyOnWriteArraySet` 采用写时复制：读操作直接读 volatile 数组引用，不加锁；写操作先加锁复制一份新数组，修改后替换引用。它非常适合读远多于写、数据量较小的场景，例如配置列表、监听器列表、路由表。读性能几乎与普通数组相同，写操作成本是 O(n) 且会占用额外内存。

它的缺点是：每次写都复制整个数组，写频繁时 GC 压力和 CPU 开销很大；迭代器持有创建时的数组快照，遍历期间的修改不会反映到当前迭代器，也不会抛并发修改异常。因此不能把 CopyOnWriteArrayList 当成通用并发 List 来用，更不能在遍历时依赖最新数据。另一个容易忽略的点是“只对引用替换可见”：新数组中的元素如果本身可变，其他线程仍然可能看到元素内部状态变化，需要保证元素不可变或额外同步。

## 五、其他并发容器与选型

`ConcurrentSkipListMap` 基于跳表，支持有序遍历和范围查询，写入和查询平均 O(log n)，适合需要排序的并发映射；`ConcurrentLinkedQueue` 基于 CAS 的无界非阻塞队列，适合高并发但不需要阻塞等待的场景；`ConcurrentLinkedDeque` 支持双端操作。选择时要综合考虑有界性、是否需要阻塞、是否需要排序、吞吐和延迟要求。

| 需求 | 推荐容器 | 注意事项 |
| --- | --- | --- |
| 高并发键值缓存 | ConcurrentHashMap | 复合操作使用原子方法 |
| 有序并发映射 | ConcurrentSkipListMap | 内存和比较开销更高 |
| 生产者消费者 | ArrayBlockingQueue | 显式容量和拒绝策略 |
| 优先级任务 | PriorityBlockingQueue | 无界，注意内存 |
| 延迟任务 | DelayQueue | 元素实现 Delayed |
| 读多写少列表 | CopyOnWriteArrayList | 写频繁时不要使用 |

## 六、生产实践与面试要点

第一，并发容器只保证单个操作的线程安全，不保证业务复合逻辑的原子性。查询再更新、先读后写、多个容器的联动，都需要额外同步或使用原子方法、锁或事务。第二，不要把 `Collections.synchronizedMap` 和 `ConcurrentHashMap` 混用，后者本身已线程安全，再包一层同步包装只会增加开销。第三，`ThreadLocal` 存放容器实例时要注意线程复用带来的数据残留。第四，内存可见性方面，并发集合内部通过 volatile、CAS 和锁保证，但业务对象字段仍要遵循安全发布原则。

面试中常问 ConcurrentHashMap 的 JDK 7 与 JDK 8 差异、为什么锁头节点、扩容如何协助、为什么不允许 null 值、size 为什么不精确；以及 BlockingQueue 各类实现的锁策略和适用场景。回答时把“数据结构—并发控制—语义边界—使用场景”讲清楚，比背结论更有价值。

## 七、从源码角度看并发容器的取舍

并发容器的实现体现了三种不同的并发策略：锁分离、无锁算法和写时复制。`ConcurrentHashMap` 和 `LinkedBlockingQueue` 使用细粒度锁，在保证强一致单操作语义的同时，尽量缩小临界区；`ConcurrentLinkedQueue` 和 `LongAdder` 使用 CAS 无锁算法，在低到中等竞争下减少线程阻塞，但高竞争时可能出现大量重试；`CopyOnWriteArrayList` 则把读写分离到极致，用写时复制的内存代价换取读操作完全无锁。没有一种策略在所有场景下都最优，关键在于读写比例、数据规模、竞争程度和一致性要求。举个例子，一个配置中心客户端需要频繁读取路由表、偶尔更新，使用 `CopyOnWriteArrayList` 或 `ConcurrentHashMap` 的不可变值替换都能做到读无锁；但如果配置每秒更新上百次，写时复制会持续分配大数组，反而给 GC 造成压力，这时用分段缓存或原子引用替换整个不可变快照可能更合适。再比如日志采集场景，生产者数量远大于消费者，队列容量必须可推导且可观测，`ArrayBlockingQueue` 配合阻塞策略比无界链表更安全。把这些取舍想清楚，比记住某个类的源码细节更有长期价值。

## 参考来源

- [Java API: ConcurrentHashMap](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/ConcurrentHashMap.html)
- [Java API: BlockingQueue](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/BlockingQueue.html)
- [Java API: CopyOnWriteArrayList](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/concurrent/CopyOnWriteArrayList.html)
