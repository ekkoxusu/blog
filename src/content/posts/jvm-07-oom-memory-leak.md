---
title: "线上 OOM 与内存泄漏排查：jmap、MAT 与 Arthas"
published: 2024-08-22
description: "整理 OOM 类型、堆转储采集与 MAT/Arthas 分析流程及案例。"
tags: [JVM]
category: "JVM"
draft: false
---

内存问题是 Java 线上故障中最常见、也最考验基本功的一类。应用可能表现为响应变慢、Full GC 频繁、接口超时、容器被 OOM Killer 杀死，或者直接抛出 `OutOfMemoryError`。很多人一遇到 OOM 就先去调大 `-Xmx`，但如果不定位到真正占用内存的对象和持有链，调大堆只是把崩溃时间往后推。正确的排查流程包括：保留现场、确认 OOM 类型、分析堆转储或运行时对象分布、找到泄漏根因、修复并验证。本文系统梳理 OOM 的常见类型、堆转储采集方法、MAT 与 Arthas 的使用技巧，并结合几个典型泄漏场景说明分析思路。

## 一、OOM 的常见类型

JVM 的 `OutOfMemoryError` 有多种错误信息，对应不同区域和原因：

| 错误信息 | 发生区域 | 常见原因 | 排查重点 |
| --- | --- | --- | --- |
| Java heap space | 堆 | 对象过多、泄漏、堆太小 | 堆转储、对象直方图 |
| GC overhead limit exceeded | 堆 | GC 占用大量时间但回收很少 | GC 日志、存活对象 |
| Metaspace | 元空间 | 类加载泄漏、动态代理过多 | 类加载器、类数量 |
| Direct buffer memory | 直接内存 | NIO/Netty 未释放 | BufferPoolMXBean、堆外跟踪 |
| unable to create native thread | 线程栈/系统限制 | 线程数过多、栈太大 | 线程数、ulimit |
| Requested array size exceeds VM limit | 堆 | 数组长度超限 | 代码检查大数组 |

`Java heap space` 是最常见的类型，可能是真正的内存泄漏，也可能只是容量不足或瞬时流量导致对象分配过快。区分方法是看 Full GC 后老年代使用量：如果每次 Full GC 后老年代仍然接近上限，且随时间单调上升，大概率是泄漏；如果 Full GC 后能明显下降，但很快又涨回来，可能是分配速率过高或缓存过大。`GC overhead limit exceeded` 通常伴随长时间 GC，说明堆中存活对象过多，GC 花费大量时间却回收不了多少空间，需要重点看存活集。

## 二、保留现场与采集数据

排查内存问题最重要的是保留现场，避免直接重启导致证据丢失。建议在启动参数中开启 `-XX:+HeapDumpOnOutOfMemoryError` 和 `-XX:HeapDumpPath`，让 OOM 时自动生成堆转储；同时开启 GC 日志并保留滚动文件。如果应用没有 OOM 但疑似泄漏，可以在低峰期或摘除流量后手动执行 `jmap -dump:live,format=b,file=/path/heap.hprof <pid>` 生成堆转储。执行 `jmap -dump` 会触发 Full GC 并暂停应用，生产环境操作前要评估影响，尽量在维护窗口或从负载均衡摘除后执行。对于容器环境，还要确保堆转储目录挂载到持久化卷，否则容器销毁后文件也会丢失。

`jmap -histo:live <pid>` 可以查看存活对象的直方图，按占用大小排序，适合在不生成大文件的情况下快速观察哪些类实例最多。`jcmd <pid> GC.heap_info`、`jstat -gcutil <pid> 1000` 可以观察堆和 GC 状态。Arthas 的 `dashboard` 可以查看内存和 GC 概况，`heapdump` 命令可以生成堆转储，`vmtool` 可以查询某个类的实例数量。需要注意，`jmap -histo:live` 和 `jmap -dump:live` 都会触发 Full GC，在核心服务上操作要谨慎。

```java
import java.util.ArrayList;
import java.util.List;

public class LeakDemo {
    // 静态集合持有对象，生命周期与类相同，导致对象无法被回收
    private static final List<byte[]> CACHE = new ArrayList<>();

    public void load(int sizeMb) {
        CACHE.add(new byte[sizeMb * 1024 * 1024]);
    }

    public static void main(String[] args) throws Exception {
        LeakDemo demo = new LeakDemo();
        while (true) {
            demo.load(1);
            Thread.sleep(100);
        }
    }
}
```

上面的代码只是最简单的泄漏模型，真实业务中的泄漏往往更隐蔽：静态 Map 缓存没有淘汰策略、ThreadLocal 在线程池中未清理、监听器和回调注册后未注销、连接或流未关闭、内部类持有外部类引用、类加载器泄漏、异步任务队列无限增长、缓存 key 设计不当导致内存膨胀、以及大对象被意外序列化或保存在会话中。排查时要结合代码和堆转储中的引用链，找到“谁在持有这些对象”。

## 三、MAT 分析流程

Eclipse MAT（Memory Analyzer Tool）是分析堆转储最常用的工具。打开 `.hprof` 文件后，首先看 Overview 中的 Leak Suspects 报告，它会自动分析可能的内存泄漏点并给出可疑对象和支配树摘要。然后可以使用 Histogram 查看各类实例数和浅堆/深堆大小，用 Dominator Tree 查看支配树中占用最大的对象，用 Top Consumers 查看大对象和最大类。找到可疑对象后，使用 Path to GC Roots（排除弱引用和软引用）查看它被谁持有，确定泄漏路径。

分析时要注意区分浅堆（Shallow Heap）和深堆（Retained Heap）。浅堆是对象自身占用的内存，深堆是对象被回收后能释放的内存总和，包括它直接或间接引用的对象。一个小的缓存容器可能浅堆很小，但深堆很大，因为它持有大量业务对象。定位泄漏时优先看深堆和支配树，而不是只看实例数量。另外，MAT 的 OQL 查询可以按条件筛选对象，例如查询某个包下的大对象、某个 Map 的 entry 数量、某个线程的 ThreadLocal 值，适合精确定位。

```text
MAT 排查路径：
1. 打开 heap.hprof
2. 查看 Leak Suspects / Overview
3. Histogram 按类排序，查看 Retained Heap
4. 右键可疑类 -> List objects with incoming references
5. 对可疑对象执行 Path to GC Roots -> exclude weak/soft
6. 找到持有链中的业务代码 -> 修复泄漏
```

对于堆转储无法直接打开或文件很大的情况，可以使用 `jhat`（已废弃）、`jvisualvm`、`jcmd`、Arthas 或商用的性能分析工具。线上还可以结合 `jmap -histo:live` 的多次采样对比，观察对象数量增长趋势，避免每次都生成几百 MB 甚至数 GB 的堆转储。对于容器环境，推荐使用 `jcmd <pid> GC.heap_dump` 并配合持久化存储，避免文件写满容器磁盘。

## 四、一次静态缓存泄漏的复盘

某服务每隔几天就会触发一次 Full GC 告警，重启后内存恢复，过几天又重复。查看 GC 日志发现老年代使用量缓慢上升，Full GC 后只下降很少一部分。用 `jmap -histo:live` 采样发现 `byte[]` 和某个业务对象数量异常多，生成堆转储用 MAT 分析，Histogram 中 `com.example.cache.LocalCache` 的深堆占了大头。Path to GC Roots 显示它被一个静态单例持有，Entry 的 key 是 userId，value 是用户画像快照，代码里只做了 `put`，没有设置最大容量和过期淘汰，也没有主动清理。随着用户量增长，缓存越来越大，最终把老年代占满。

修复方案包括：把本地缓存换成 Caffeine 等带容量和过期策略的缓存库，设置合理的 maximumSize 和 expireAfterWrite；对于大对象只缓存必要字段，避免缓存完整响应或大列表；增加缓存命中率、条目数量和内存占用监控；在发布前做内存回归测试。还有一个容易被忽略的问题是缓存的对象如果包含 ClassLoader 或线程上下文引用，也可能导致类加载器无法回收，进而引发元空间泄漏。修复后观察一周，老年代曲线平稳，Full GC 不再频繁出现。

## 五、其他常见内存问题

除了堆内泄漏，还要关注元空间和直接内存。元空间泄漏常见于热部署、动态代理、Groovy/JS 脚本、EL 表达式、Lambda 类生成过多且旧类加载器无法释放。排查时可以用 `jcmd VM.classloader_stats`、`jmap -clstats` 或 Arthas 的 `classloader` 查看类加载器数量和加载类数量，再结合堆转储中找到未回收的类加载器。直接内存泄漏常见于 NIO ByteBuffer、Netty ByteBuf、压缩/解压器或 JNI 调用，表现为进程 RSS 高但堆使用率不高，最终可能触发 `Direct buffer memory` 或被容器 OOM Killer 杀死。可以通过 `BufferPoolMXBean` 的 count、memoryUsed 指标以及 `-XX:MaxDirectMemorySize` 限制来观察和防护。

线程栈过多也会导致本地内存耗尽，错误信息通常是 `unable to create native thread`。需要检查线程数是否无限制增长、线程栈是否设置过大、是否使用了大量独立线程池。容器环境下还要检查 `ulimit -u` 和内核参数。对于 OOM Killer，Java 进程通常来不及输出堆转储，需要结合容器事件、内核日志、cgroup 内存统计和监控确认是哪个区域超限。

## 六、生产防护与面试要点

生产防护建议：所有核心服务开启 HEAP dump、GC 日志和内存监控；容器内存 limit 要高于 JVM 堆加堆外预算；对本地缓存设置容量上限和淘汰策略；ThreadLocal 使用后必须 remove；避免无界队列和静态集合无限增长；定期做内存压测和泄漏检查；对元空间、直接内存和线程数设置监控告警。排查问题时遵循“先保留现场、确认区域、对比趋势、分析引用链、修复验证”的流程，避免直接重启了事。

面试中回答 OOM 排查，可以按“错误类型—采集手段—分析工具—常见根因—修复与预防”的结构展开。能够讲清堆、元空间、直接内存、线程栈的区别，并说明 MAT 中 Histogram、Dominator Tree、Path to GC Roots 的用途，再结合一个真实案例，就能体现扎实的实战能力。

## 参考来源

- [Eclipse Memory Analyzer (MAT) Documentation](https://eclipse.dev/mat/documentation/)
- [Java SE 17 Tools Reference: jmap](https://docs.oracle.com/en/java/javase/17/docs/specs/man/jmap.html)
- [Alibaba Arthas Documentation](https://arthas.aliyun.com/doc/)
- [HotSpot Virtual Machine Garbage Collection Tuning Guide](https://docs.oracle.com/en/java/javase/17/gc/)
