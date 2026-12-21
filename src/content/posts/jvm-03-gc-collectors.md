---
title: "垃圾收集器：Serial、Parallel、CMS、G1 与 ZGC 演进选型"
published: 2024-07-13
description: "梳理 Serial、Parallel、CMS、G1 与 ZGC 的停顿模型和适用场景，给出选型与参数建议。"
tags: [JVM]
category: "JVM"
draft: false
---

垃圾收集器的演进史，本质上是一部在吞吐量、停顿时间、内存占用和并发复杂度之间不断取舍的历史。从早期的 Serial、Parallel，到以低停顿为目标的 CMS、G1，再到几乎全并发的 ZGC 和 Shenandoah，每一代收集器都针对特定硬件条件和业务场景做了优化。理解它们的停顿模型和适用边界，才能在生产环境做出合理选择，而不是把“最新收集器”当成万能药。本文梳理主流收集器的原理、参数和选型经验。

## 一、收集器分类与评价指标

收集器可以从两个维度分类：按工作模式分为串行、并行和并发收集器；按作用区域分为年轻代收集器和老年代收集器。评价收集器通常看三个指标：吞吐量（用户代码运行时间占总时间的比例）、停顿时间（单次 GC 暂停时长）和内存占用（额外结构如卡表、记忆集、转发指针的开销）。吞吐优先适合后台批处理，停顿优先适合在线低延迟服务，内存优先适合容器或内存紧张环境。

| 收集器 | 作用区域 | 工作模式 | 典型停顿 | 特点 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| Serial | 年轻代/老年代 | 串行 | 较长 | 单线程复制/整理，简单 | 小堆、客户端、容器小内存 |
| ParNew | 年轻代 | 并行 | 较短 | Serial 的多线程版，常配 CMS | 旧版 CMS 组合 |
| Parallel Scavenge | 年轻代 | 并行 | 较短 | 吞吐优先 | 批处理、离线任务 |
| Parallel Old | 老年代 | 并行 | 中等 | 标记整理 | 吞吐优先 |
| CMS | 老年代 | 并发 | 短 | 标记清除，碎片 | JDK 8 低延迟 |
| G1 | 整堆 | 并行+并发 | 可预测 | Region 分区、优先回收 | JDK 9+ 默认，中大堆 |
| ZGC | 整堆 | 并发 | 极短 | 染色指针、读屏障 | 大堆、低延迟 |
| Shenandoah | 整堆 | 并发 | 极短 | Brooks 指针、转发 | 低延迟替代 |

## 二、Serial 与 Parallel：吞吐优先

Serial 收集器是单线程收集器，年轻代使用标记-复制，老年代使用标记-整理，GC 时会暂停所有其他线程。它实现简单、内存占用小，在单核或小内存容器中并不一定比复杂收集器慢，因为避免了线程切换和同步开销。Serial Old 可以与 Parallel Scavenge 或 CMS 搭配作为降级方案。使用 `-XX:+UseSerialGC` 启用。

Parallel 收集器是 Serial 的多线程版本，年轻代 Parallel Scavenge 关注吞吐量，支持自适应调节策略，通过 `-XX:MaxGCPauseMillis` 和 `-XX:GCTimeRatio` 控制停顿和吞吐目标；老年代 Parallel Old 使用多线程标记-整理。使用 `-XX:+UseParallelGC` 启用。它适合离线批处理、数据计算、报表导出等对单次停顿不敏感但要求整体吞吐高的场景。需要注意，Parallel 的停顿随堆大小增长而增长，且无法与用户线程并发执行，因此不适合大堆在线服务。

## 三、CMS：并发标记清除的里程碑

CMS（Concurrent Mark Sweep）以最短停顿为目标，老年代采用并发标记-清除，把标记和清除的大部分工作与用户线程并发执行。其步骤包括初始标记、并发标记、重新标记和并发清除：初始标记和重新标记需要停顿，但时间较短；并发标记和并发清除时间较长，可以与用户线程并行。年轻代通常与 ParNew 搭配。CMS 的主要问题是内存碎片和并发模式失败（Concurrent Mode Failure）：由于采用标记-清除会产生碎片，且并发阶段需要预留空间，如果老年代增长过快，可能在并发清除未完成时无法分配对象，触发 Full GC 并退化为 Serial Old，造成长时间停顿。CMS 已在 JDK 9 被标记废弃，JDK 14 移除，新项目不应再选择。

## 四、G1：区域化与可预测停顿

G1（Garbage-First）把堆划分为大小相等的 Region（通常 1MB 到 32MB），每个 Region 可以扮演 Eden、Survivor、Old 或 Humongous 角色，不再要求物理连续的分代空间。G1 的核心思想是“优先回收价值最高的 Region”：维护每个 Region 的回收价值（可回收空间与预计停顿的比值），在目标停顿时间内选择收益最高的 Region 进行回收。G1 的收集过程包括年轻代回收、混合回收和 Full GC（降级），通过 `-XX:MaxGCPauseMillis` 设置停顿目标，通过 `-XX:InitiatingHeapOccupancyPercent`（IHOP）控制并发标记的触发时机。

G1 相比 CMS 的改进包括：可预测的停顿模型、Region 分区、并发标记与回收、记忆集（Remembered Set）管理跨 Region 引用、压缩整理减少碎片。G1 在 JDK 9 成为默认收集器，适合中大堆在线服务，通常堆大小在 4GB 到 64GB 范围内表现较好。参数上，除了 `-XX:MaxGCPauseMillis`，还可以调整 `-XX:G1HeapRegionSize`、`-XX:G1NewSizePercent`、`-XX:G1MaxNewSizePercent`、`-XX:G1MixedGCLiveThresholdPercent` 等，但不要一次改太多参数，应先观察 GC 日志再逐步验证。

```text
G1 堆布局示意（每个格子是一个 Region）：
+------+------+------+------+------+------+------+------+
| Eden | Eden | Surv | Old  | Old  | Hum  | Free | Eden |
+------+------+------+------+------+------+------+------+
回收优先级：Old(垃圾多) > Eden > Free，按停顿目标挑选 Region 集合
```

```java
// 示例：JVM 启动参数（按实际环境调整，不要直接照搬）
// -XX:+UseG1GC -Xms8g -Xmx8g -XX:MaxGCPauseMillis=200
// -Xlog:gc*,gc+heap=info:file=/var/log/app/gc.log:time,uptime:filecount=5,filesize=50m
public class GcConfigNote {
    public static void main(String[] args) {
        System.out.println("Inspect GC logs before tuning any collector flags.");
    }
}
```

## 五、ZGC 与 Shenandoah：低停顿的新一代

ZGC 是 JDK 11 引入的实验性低停顿收集器，目标是把停顿时间控制在毫秒级（通常低于 10 毫秒，甚至亚毫秒），且停顿时间不随堆大小显著增长。ZGC 使用染色指针（Colored Pointers）把对象状态编码在指针中，配合读屏障（Load Barrier）在并发标记、并发重定位阶段修正引用；支持大堆（可管理 TB 级堆内存），并逐步支持分代（JDK 21 的 Generational ZGC）。Shenandoah 是 Red Hat 主导的低停顿收集器，使用 Brooks Forwarding Pointer 和读写屏障实现并发压缩，同样强调低停顿。

ZGC 和 Shenandoah 的代价是更高的 CPU 和内存开销，以及更复杂的并发实现，吞吐量可能略低于 G1。因此它们适合超大堆、对停顿极度敏感、对吞吐要求相对宽松的在线服务，例如风控、推荐、实时交易。对于中小堆的普通业务，G1 往往已经足够，盲目切换到 ZGC 未必带来收益。选择收集器时要结合堆大小、P99 延迟目标、CPU 核数、吞吐要求和团队经验进行压测对比。

| 收集器 | 启用参数 | 停顿特点 | 堆规模 | 吞吐 | 推荐场景 |
| --- | --- | --- | --- | --- | --- |
| Serial | -XX:+UseSerialGC | 较长 | 小 | 中 | 小容器、单核 |
| Parallel | -XX:+UseParallelGC | 随堆增长 | 中 | 高 | 批处理、离线 |
| G1 | -XX:+UseG1GC | 可设目标 | 中到大 | 中高 | 通用在线服务 |
| ZGC | -XX:+UseZGC | 极低 | 大到超大 | 中 | 低延迟大堆 |
| Shenandoah | -XX:+UseShenandoahGC | 极低 | 中大 | 中 | 低延迟替代 |

## 六、选型与生产实践

选型的第一步是明确目标：如果是一次离线报表任务，优先 Parallel 或 Serial，追求吞吐和简单；如果是在线 API 服务且堆在 4GB 以上，默认 G1 通常是不错的起点；如果堆达到数十 GB 且 P99 停顿要求很高，可以评估 ZGC；如果容器内存很小，Serial 反而可能更稳定。第二步是通过 GC 日志建立基线，关注 Young GC 频率和耗时、Full GC 次数、每次 GC 后老年代使用量、晋升速率和 Humongous 分配情况。第三步才是调整参数，每次只改少量参数，并用相同压测流量比较吞吐、延迟和 CPU 使用率。

常见坑包括：把 `-Xms` 和 `-Xmx` 设得不一致，导致堆动态收缩和扩展影响 GC；`-XX:MaxGCPauseMillis` 设置过小，迫使 G1 频繁回收小区域、降低吞吐；没有配置 GC 日志，出问题后无法复盘；直接照搬网上参数，没有考虑容器 CPU 限制和业务对象生命周期；混淆“低延迟收集器”和“零停顿”，忽略 STW 阶段和 safepoint 停顿。生产中还应关注 GC 之外的停顿来源，如类加载、JIT 反优化、偏向锁撤销、日志同步刷盘和线程安全点停滞。只有把 GC 日志、应用指标和压测结果放在一起看，才能判断收集器是否真正适合当前业务，而不是只根据一次 GC 耗时下结论。

## 七、面试要点小结

面试中回答收集器，建议按“分代收集器—并发收集器—区域化收集器—低停顿收集器”的演进脉络展开，讲清每种收集器的算法、停顿阶段和适用场景。重点掌握 CMS 的碎片与并发失败、G1 的 Region 与混合回收、ZGC 的染色指针与读屏障。最后结合业务说明选型依据和 GC 日志分析方法，避免只背名词。

## 参考来源

- [HotSpot Virtual Machine Garbage Collection Tuning Guide](https://docs.oracle.com/en/java/javase/17/gc/)
- [JEP 248: Make G1 the Default Garbage Collector](https://openjdk.org/jeps/248)
- [JEP 439: Generational ZGC](https://openjdk.org/jeps/439)
- [OpenJDK ZGC Wiki](https://openjdk.org/projects/zgc/)
