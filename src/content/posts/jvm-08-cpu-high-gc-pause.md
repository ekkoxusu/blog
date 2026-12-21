---
title: "CPU 飙高与 GC 卡顿生产排查案例"
published: 2024-08-30
description: "从监控指标和现场命令入手，还原 CPU 飙高与 GC 卡顿的排查过程。"
tags: [JVM]
category: "JVM"
draft: false
---

CPU 飙高和 GC 卡顿是两类既有区别又经常同时出现的线上问题。CPU 飙高可能来自业务计算、死循环、频繁 GC、锁自旋、正则回溯、序列化或线程上下文切换；GC 卡顿表现为应用周期性停顿、P99 延迟毛刺、吞吐下降，严重时导致请求超时和上游熔断。排查这类问题，不能只盯着一个指标，而要把操作系统、JVM、GC 日志、线程栈、业务监控和变更记录放在一起分析。本文通过两个生产案例，还原从现象发现到根因定位、修复验证的完整过程，并总结常用的诊断命令和方法。

## 一、现场信息采集顺序

发现 CPU 飙高或 GC 卡顿后，建议按以下顺序采集信息，尽量在问题仍然存在时保留现场：第一，记录现象和时间点，包括开始时间、影响的接口、是否与发布或流量变化吻合；第二，查看操作系统指标，使用 `top`、`pidstat`、`vmstat`、`iostat` 判断是用户态 CPU 高、内核态 CPU 高、IO 等待高还是内存压力大；第三，查看 JVM 概况，使用 `jstat -gcutil <pid> 1000`、`jcmd <pid> GC.heap_info`、GC 日志确认 GC 频率、停顿、老年代和 Metaspace 使用情况；第四，采集线程栈，使用 `jstack <pid>` 或 Arthas 的 `thread -n 10`、`thread -b`；第五，如果有条件，使用 JFR、async-profiler 或 Arthas `profiler` 生成 CPU 火焰图，定位热点方法。

```text
快速排查命令：
top -H -p <pid>                 # 查看线程级 CPU 占用
printf '%x\n' <tid>             # 线程 id 转十六进制
jstack <pid> | grep -A 40 nid=0x<hex>
jstat -gcutil <pid> 1000 10     # 每秒采样 GC 指标
jcmd <pid> GC.heap_info
jcmd <pid> JFR.start duration=60s filename=/tmp/app.jfr
```

采集时要注意采样频率和持续时间，避免一次性输出过多信息或对生产造成额外开销。对于可以复现的问题，建议在压测环境使用相同流量和配置复现，并结合 JFR、async-profiler 做深入分析。对于无法复现的偶发问题，要确保监控和日志在故障发生时能够保留足够长的历史数据。

## 二、案例一：正则回溯导致 CPU 飙高

某内容审核服务在业务低峰期突然出现一台实例 CPU 持续接近 100%，接口响应变慢，但 QPS 并没有上升，GC 指标看起来正常。登录机器后执行 `top -H -p <pid>`，发现一个业务线程占用了大部分 CPU；将该线程 ID 转成十六进制后在 `jstack` 中找到堆栈，线程停在 `java.util.regex.Pattern` 的匹配方法中。结合代码搜索，发现该服务最近上线了一个敏感词过滤功能，使用复杂正则对用户文本进行匹配，其中包含嵌套量词和可选的重复分组，遇到某些长文本时发生灾难性回溯，匹配时间呈指数级增长。

这类问题的特点是：CPU 集中在少数线程，线程栈在正则或字符串处理相关方法，GC 正常，接口延迟随时间逐渐升高。排查时需要把异常输入样本保留下来，使用离线工具或单独线程复现。修复方式包括：简化正则表达式，避免嵌套量词和贪婪匹配；对输入文本长度做限制；使用专门的敏感词匹配算法如 Aho-Corasick、Trie 树替代正则；为文本处理设置超时或异步化；在压测中加入极端输入样本。上线后 CPU 恢复正常，P99 延迟回落。

## 三、案例二：GC 卡顿导致接口超时

另一个订单服务在高峰期每隔几分钟出现一次接口超时，监控显示应用实例的 CPU 并不高，但接口 P99 延迟出现明显毛刺，与 GC 停顿时间高度吻合。查看 GC 日志发现，Young GC 次数不多，但每次停顿时间较长，同时 Full GC 开始频繁出现，Full GC 后老年代使用量下降不明显。查看容器内存限制和 JVM 参数，发现堆设置为 4GB，容器限制为 4GB，且没有设置 MaxMetaspaceSize 和 MaxDirectMemorySize，同时服务使用了 Netty 和大量本地缓存。

进一步用 `jstat -gcutil` 观察，发现老年代使用率在每次 Full GC 后仍保持在 90% 以上，说明存在大量长期存活对象或内存泄漏。生成堆转储并用 MAT 分析，找到一个大对象集合被静态缓存持有，缓存没有容量限制和过期策略。修复方案包括：把本地缓存改为 Caffeine 并设置最大条目数和过期时间；调整容器内存预算，降低堆占比并显式限制元空间和直接内存；把 GC 日志接入监控和告警；对核心接口增加超时和降级。修复后 Full GC 消失，GC 停顿回到毫秒级，接口毛刺明显减少。

## 四、GC 卡顿的常见原因与判断

GC 卡顿并不一定意味着内存泄漏，常见原因包括：年轻代太小导致 Young GC 频繁；Survivor 空间不足导致对象提前晋升；堆太大导致单次 Full GC 停顿长；选择不合适的收集器；大对象分配频繁；元空间泄漏引发 Full GC；系统内存不足导致换页；容器 CPU 配额不足导致 GC 线程被 throttling；日志同步刷盘或安全点停顿。判断时要结合 GC 日志中的 GC 原因（Allocation Failure、Metadata GC Threshold、Ergonomics、System.gc 等）、各代使用量、停顿时间和晋升速率。

| 现象 | 可能原因 | 验证手段 | 处理方向 |
| --- | --- | --- | --- |
| Young GC 频繁 | 年轻代小、分配快 | GC 日志、分配速率 | 增大年轻代、减少对象分配 |
| 对象晋升快 | Survivor 小、存活长 | GC 日志晋升量 | 调整 Survivor 或优化对象生命周期 |
| Full GC 频繁 | 老年代满、元空间、显式调用 | GC 原因、堆转储 | 修泄漏、调收集器、删 System.gc |
| 单次停顿长 | 堆大、收集器不当 | GC 日志停顿 | 换低停顿收集器、调目标 |
| CPU 高但 GC 少 | 业务热点、自旋、正则 | 火焰图、线程栈 | 定位热点代码 |

## 五、诊断工具与方法

JFR（JDK Flight Recorder）是 JDK 内置的低开销诊断工具，可以记录 GC、编译、线程、锁、IO、异常和自定义事件，适合长时间开启并在事后分析。async-profiler 通过采样生成 CPU、分配、锁和 wall-clock 火焰图，开销低、可视化直观，适合定位热点方法。Arthas 的 `profiler` 可以快速生成火焰图，`trace` 和 `watch` 可以观察方法耗时和入参返回，适合在线排查。需要注意的是，火焰图展示的是采样期间的相对占比，不能完全替代代码审查和业务理解；如果火焰图显示大量时间在 GC 或安全点，需要回到 GC 日志和内存配置分析。

```java
public class CpuHotspotDemo {
    public static void main(String[] args) {
        int n = 1_000_000;
        for (int i = 0; i < n; i++) {
            expensiveHash("key-" + i);
        }
    }

    private static int expensiveHash(String s) {
        int h = 0;
        for (int i = 0; i < s.length(); i++) {
            h = 31 * h + s.charAt(i);
        }
        return h;
    }
}
```

排查性能问题时，还应检查“观测工具自身”是否引入开销：高频率的 `jstack`、`trace`、日志打印或监控埋点本身可能成为新的 CPU 消耗源。线上诊断结束后及时停止高开销命令，保存采样文件后再离线分析。对于容器环境，还要关注 CPU throttling 指标和 GC 线程数配置，避免把资源限制误判为代码问题。

## 六、预防与监控建议

性能问题的处理不应止步于单次修复。应用上线时应同时配置以下监控：CPU 使用率与 throttling、GC 次数和停顿时间、堆与各代使用率、Metaspace 与直接内存、线程数和阻塞线程数、接口 P99 延迟与错误率，以及容器内存 RSS。告警阈值应基于业务基线设置，避免静态阈值导致误报或漏报。发布流程中应包含性能回归检查，例如对关键接口做基准压测、对比发布前后的 GC 和延迟指标；对于新引入的正则、序列化、大对象和缓存逻辑，要在压测中覆盖极端输入和长时间运行场景。故障发生后，除了修复直接原因，还要把根因和验证方法记录到 runbook 中，并通过混沌演练或故障注入验证降级开关、线程池隔离和超时配置是否真正生效。只有把监控、压测、发布和应急形成闭环，才能减少同类问题反复出现。

## 七、面试要点小结

面试中回答 CPU 飙高和 GC 卡顿，可以按“现象采集—区分用户态/内核态—线程栈或火焰图—GC 日志—根因修复—防复发”的流程讲述。能够区分业务 CPU 热点、锁自旋、频繁 GC、上下文切换和容器 throttling，并说明 JFR、async-profiler、Arthas、jstack 的适用场景，会显著提升回答质量。最后强调监控、压测、变更管理和故障复盘的重要性，因为很多性能问题都可以通过容量规划和发布验证提前避免。

## 参考来源

- [HotSpot Virtual Machine Garbage Collection Tuning Guide](https://docs.oracle.com/en/java/javase/17/gc/)
- [Java SE 17 Tools Reference: jcmd](https://docs.oracle.com/en/java/javase/17/docs/specs/man/jcmd.html)
- [Alibaba Arthas Documentation](https://arthas.aliyun.com/doc/)
- [async-profiler GitHub Repository](https://github.com/async-profiler/async-profiler)
