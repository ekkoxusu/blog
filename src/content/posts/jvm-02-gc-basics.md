---
title: "垃圾回收基础：可达性、引用类型、分代与收集算法"
published: 2024-06-29
description: "从可达性分析到分代假说，系统掌握引用类型与常见垃圾收集算法的原理和取舍。"
tags: [JVM]
category: "JVM"
draft: false
---

垃圾回收（Garbage Collection，GC）是 JVM 自动内存管理的核心。它把开发者从手动 `malloc/free` 的负担中解放出来，但也带来了停顿、内存占用和调优复杂度。很多性能问题最终都归结为“对象分配太快”“老年代涨得快”“Full GC 太频繁”，要定位这些问题，必须先理解 GC 如何判断对象存活、为什么分代、以及不同收集算法的代价。本文从可达性分析讲起，梳理四种引用类型、分代假说和常见收集算法，为下一篇收集器演进打好基础。

## 一、如何判断对象已死

JVM 不使用引用计数法来判断对象是否存活，因为引用计数难以处理循环引用，而且每次引用赋值都要维护计数，带来额外开销。HotSpot 使用可达性分析（Reachability Analysis）：从一组称为 GC Roots 的对象出发，沿着引用链向下搜索，能被搜索到的对象标记为存活，不可达的对象才可能被回收。GC Roots 包括虚拟机栈中局部变量表引用的对象、方法区中类静态属性引用的对象、方法区中常量引用的对象、本地方法栈中 JNI 引用的对象、活跃线程对象、同步监视器持有的对象以及 JVM 内部引用等。

可达性分析需要在一致的快照上进行，否则在标记过程中对象引用发生变化会导致漏标或误标。HotSpot 通过 Stop-The-World 停顿或并发标记加读写屏障（如卡表、SATB、增量更新）来保证正确性。理解这一点很重要：并发收集器并不是完全不停顿，而是把最长的工作放到并发阶段，只留下较短的初始标记、重新标记等停顿。

## 二、四种引用类型

JDK 1.2 之后 Java 扩展了引用概念，按强度从高到低分为强引用、软引用、弱引用和虚引用：

| 引用类型 | 回收时机 | 典型用途 | 相关类 |
| --- | --- | --- | --- |
| 强引用 | 永远不回收，除非不可达 | 普通对象引用 | 无 |
| 软引用 | 内存不足时回收 | 内存敏感缓存 | SoftReference |
| 弱引用 | 下一次 GC 时回收 | 规范化映射、ThreadLocalMap key | WeakReference |
| 虚引用 | 随时回收，仅用于跟踪 | 堆外资源清理、DirectByteBuffer | PhantomReference |

软引用适合做缓存，但要注意它只在内存不足时被清理，可能导致内存抖动或清理不及时；现代缓存库通常使用强引用加容量淘汰策略（如 Caffeine），而不是依赖 SoftReference。弱引用常用于 `WeakHashMap` 和 `ThreadLocalMap`，当 key 不再被强引用时可以被回收，但如果 value 强引用 key，仍然会形成泄漏。虚引用必须配合 `ReferenceQueue` 使用，在对象被回收时收到通知，常用于清理堆外内存或 native 资源。

```java
import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.util.HashMap;
import java.util.Map;

public class WeakCache<K, V> {
    private final ReferenceQueue<K> queue = new ReferenceQueue<>();
    private final Map<WeakReference<K>, V> map = new HashMap<>();

    public void put(K key, V value) {
        expungeStaleEntries();
        map.put(new WeakReference<>(key, queue), value);
    }

    public V get(K key) {
        expungeStaleEntries();
        for (Map.Entry<WeakReference<K>, V> entry : map.entrySet()) {
            K k = entry.getKey().get();
            if (k != null && k.equals(key)) {
                return entry.getValue();
            }
        }
        return null;
    }

    private void expungeStaleEntries() {
        Object ref;
        while ((ref = queue.poll()) != null) {
            map.remove(ref);
        }
    }
}
```

上面的示例展示了弱引用与引用队列的基本配合：当 key 被回收后，WeakReference 会进入队列，后台清理时把对应条目从 map 中移除。生产环境更推荐直接使用 `WeakHashMap` 或成熟的缓存库。需要注意，如果 value 强引用了 key，即使 key 是弱引用，对象仍然无法回收；`ThreadLocalMap` 中 key 是弱引用但 value 是强引用，若线程池线程长期存活且不调用 `remove`，value 就会泄漏。

## 三、分代假说

分代垃圾收集建立在两个经验假说之上：弱分代假说认为绝大多数对象都是朝生夕灭的；强分代假说认为熬过越多次垃圾收集的对象越难死亡。基于这两个假说，JVM 把堆划分为年轻代和老年代，年轻代又分为 Eden 和两个 Survivor 区（通常称为 S0、S1）。新对象优先在 Eden 分配，Eden 满时触发 Minor GC，存活对象复制到 Survivor 并增加年龄；对象年龄达到阈值（默认 15）或大对象直接进入老年代。老年代空间不足时触发 Major GC 或 Full GC，清理整个堆和方法区。

| 区域 | 默认比例 | 存放对象 | 触发回收 | 收集器特性 |
| --- | --- | --- | --- | --- |
| Eden | 年轻代 80% | 新分配对象 | Eden 满触发 Minor GC | 复制算法 |
| Survivor | 各占年轻代 10% | 存活对象 | 随 Minor GC | 复制算法 |
| 老年代 | 堆剩余部分 | 长期存活对象、大对象 | 空间不足触发 Full GC | 标记清除/整理 |
| 元空间 | 本地内存 | 类元数据 | 类卸载、扩容 | 独立管理 |

分代不是语言规范强制的，而是 HotSpot 的设计选择。G1 之后的分区收集器仍然保留分代概念，但堆布局改为 Region；ZGC 和 Shenandoah 等低停顿收集器则更多采用并发和区域化设计。参数 `-Xmn`、`-XX:NewRatio`、`-XX:SurvivorRatio` 可以调整分代比例，但调优前应先通过 GC 日志确认瓶颈是分配速率、晋升速率还是老年代增长，而不是盲目改比例。

## 四、常见收集算法

标记-清除算法先标记存活对象，再清除未标记对象。它实现简单，但会产生大量内存碎片，导致后续大对象分配失败并提前触发 GC。标记-复制算法把内存分成两块，每次只用一块，回收时把存活对象复制到另一块并清理已用区域。它没有碎片、分配快，但内存利用率低，且适合存活对象少的场景，因此主要用于年轻代。标记-整理算法在标记后把存活对象向一端移动，再清理边界外的内存，解决了碎片问题，但移动对象需要更新引用，成本较高，适合老年代。

| 算法 | 内存利用率 | 碎片 | 移动对象 | 停顿 | 适用区域 |
| --- | --- | --- | --- | --- | --- |
| 标记-清除 | 高 | 有 | 否 | 中 | 老年代（CMS） |
| 标记-复制 | 较低 | 无 | 是 | 低 | 年轻代 |
| 标记-整理 | 高 | 无 | 是 | 较高 | 老年代 |
| 分代收集 | 综合 | 视实现 | 视实现 | 综合 | 整堆 |

此外还有增量收集和分区收集思想：把堆分成多个区域，每次优先回收垃圾最多的区域（G1 的 Garbage First），从而在有限停顿时间内获得较高回收效率。理解这些算法的取舍，可以帮助我们理解为什么年轻代适合复制、老年代适合整理，以及为什么大对象和内存碎片会导致 Full GC。

## 五、对象分配与回收过程

新对象通常先在 Eden 分配，如果 Eden 空间不足触发 Minor GC；存活对象进入 Survivor 并复制，年龄加一；Survivor 空间不足或对象年龄达到阈值时晋升到老年代。大对象（如长数组、大字符串）可能直接在老年代分配，避免在年轻代反复复制。Minor GC 前会检查老年代剩余空间是否足够容纳年轻代所有对象，如果不足可能触发 Full GC，这就是悲观策略。可以通过 `-XX:+PrintGCDetails` 或统一日志参数观察每次 GC 的触发原因、各代前后使用量、停顿时间和晋升量。

生产排查中常见的问题包括：对象晋升过快导致老年代迅速填满；Survivor 空间过小导致对象提前晋升；大对象分配触发频繁 Full GC；内存泄漏导致老年代回收后仍居高不下；GC 停顿时间超过 SLA。通过 GC 日志中的分配速率、晋升速率、回收后使用量和停顿分布，可以判断问题类型，再决定调整堆大小、分代比例、收集器还是修复代码中的对象持有问题。需要特别提醒的是，不要仅凭单次 Full GC 就贸然调大堆内存，先确认真实存活集和分配速率，否则更大的堆可能只是把问题推迟并拉长停顿时间。

## 六、面试要点小结

面试中回答 GC 基础，建议按“判断存活—引用类型—分代模型—收集算法”展开。说明可达性分析的 GC Roots、为什么不用引用计数、四种引用的回收时机和用途；解释年轻代 Eden/Survivor 的复制过程和对象晋升规则；比较标记清除、复制、整理的优缺点和适用区域。如果能结合 GC 日志说明一次 Minor GC 和 Full GC 的过程，并提到内存碎片、晋升失败和并发标记，回答会更有深度。

## 参考来源

- [Java Virtual Machine Specification: Garbage Collection](https://docs.oracle.com/javase/specs/jvms/se17/html/jvms-2.html)
- [HotSpot Virtual Machine Garbage Collection Tuning Guide](https://docs.oracle.com/en/java/javase/17/gc/)
- [Java API: java.lang.ref Package](https://docs.oracle.com/javase/17/docs/api/java.base/java/lang/ref/package-summary.html)
