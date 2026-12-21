---
title: "缓存高可用：穿透、击穿、雪崩、热 key 与多级缓存一致性"
published: 2024-05-06
description: "系统梳理缓存三大经典问题、热 key 治理以及多级缓存一致性方案。"
tags: [Java, 高可用]
category: "Java"
draft: false
---

缓存是提升读性能最有效的手段，也是高可用事故的高发区。缓存用得好的系统，数据库压力可以降低一个数量级；缓存设计不好的系统，在缓存失效、热点流量或冷启动时会瞬间把请求全部打到数据库，造成比不使用缓存更严重的故障。缓存高可用的核心是回答三个问题：请求如何命中缓存、未命中时如何保护后端、缓存与数据库之间如何保持一致。围绕这三个问题，本文讨论穿透、击穿、雪崩、热 key、多级缓存和一致性方案，并给出可落地的 Java 实践。

## 一、缓存读写模式

常见的缓存模式有 Cache-Aside、Read-Through、Write-Through 和 Write-Behind。Cache-Aside 由应用代码负责读写缓存和数据库，最灵活也最常用：读请求先查缓存，未命中查数据库并回填；写请求先更新数据库再删除缓存。Read-Through 和 Write-Through 由缓存组件负责与数据库交互，应用只面向缓存，降低业务复杂度但依赖缓存层能力。Write-Behind 先写缓存异步落库，性能最好，但存在数据丢失风险，适合对一致性要求不高的场景。

| 模式 | 读流程 | 写流程 | 一致性 | 适用场景 |
| --- | --- | --- | --- | --- |
| Cache-Aside | 先缓存后数据库 | 更新数据库删缓存 | 最终一致 | 通用业务 |
| Read-Through | 缓存未命中自动加载 | 应用写缓存 | 依赖实现 | 统一缓存层 |
| Write-Through | 读缓存 | 同步写缓存和数据库 | 较强 | 写少读多 |
| Write-Behind | 读缓存 | 写缓存异步落库 | 弱/最终 | 高写入吞吐 |

## 二、缓存穿透、击穿与雪崩

缓存穿透是指查询一个不存在的数据，缓存和数据库都没有，导致每次请求都打到数据库。常见于恶意爬虫用不存在的 ID 刷接口。解决方案包括：对不存在的 key 缓存空值并设置较短过期时间；使用布隆过滤器在缓存前拦截明显不存在的 key；对参数做合法性校验和限流；记录异常访问模式并告警。缓存空值时要注意区分“不存在”和“暂时查不到”，避免把数据库故障导致的空结果长期缓存。

缓存击穿是指某个热点 key 在过期瞬间，大量并发请求同时未命中并打到数据库。解决方案包括：使用互斥锁或单飞（singleflight）机制，只允许一个线程回源重建缓存，其他线程等待或返回旧值；对热点 key 设置逻辑过期，后台异步刷新；对超热点数据不设置过期时间，通过主动更新维护。缓存雪崩是指大量 key 在同一时间过期，或者缓存集群整体故障，导致请求全部落到数据库。解决方案包括：过期时间加随机抖动，避免集中失效；缓存集群多副本、跨可用区部署；多级缓存，在 Redis 故障时由本地缓存兜底；对数据库访问加限流和熔断；做好缓存预热和容量评估。

```java
import com.github.benmanes.caffeine.cache.Cache;
import com.github.benmanes.caffeine.cache.Caffeine;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;

public class CacheStampedeGuard {
    private final Cache<String, String> local = Caffeine.newBuilder()
        .maximumSize(10_000)
        .expireAfterWrite(Duration.ofSeconds(30))
        .build();

    public String get(String key, java.util.function.Function<String, String> loader) {
        String cached = local.getIfPresent(key);
        if (cached != null) return cached;
        // Caffeine 的 get 对同一 key 的并发加载做了合并，避免击穿
        return local.get(key, k -> loader.apply(k));
    }
}
```

上面的例子利用 Caffeine 的缓存加载合并能力，在本地缓存层防止同一个 key 的并发回源。在分布式缓存层，可以使用 Redis 分布式锁、Redisson 的 `getLock` 或自定义的逻辑过期加异步刷新。无论哪种方案，都要设置合理的等待超时和失败兜底，避免持锁线程异常导致其他线程长时间等待。

## 三、热 key 治理

热 key 是指访问量远高于其他 key 的单个缓存键，可能由秒杀商品、明星微博、热点新闻等引起。热 key 会导致单个 Redis 节点 CPU 或网络带宽被打满，甚至拖慢同一节点上的其他 key。识别热 key 的方法包括：客户端埋点统计、Redis 的 `hotkeys` 参数、代理层采样、离线日志分析。治理手段包括：本地缓存多级兜底，把极热 key 缓存在应用 JVM 内存中；对 key 加随机后缀拆分成多个副本，读取时随机选择；使用 Redis Cluster 时通过 slot 规划避免热点集中；限流和降级保护数据库；对热点数据预计算并静态化。

热 key 治理的关键是提前发现而不是事后救火。秒杀、大促、热点事件等可预期场景应提前做热点探测和预热；不可预期的热点需要依赖实时监控和自动降级。本地缓存虽然能挡住热 key，但会带来一致性问题：更新后各实例本地缓存可能短时间不一致，需要根据业务容忍度设置较短的过期时间，或者通过消息广播失效通知。

## 四、多级缓存与一致性

多级缓存通常指本地缓存（Caffeine、Guava）加分布式缓存（Redis）再加数据库。读取顺序是本地缓存、分布式缓存、数据库，回填时逐层写入。多级缓存的优势是减少网络跳数和 Redis 热点压力，劣势是一致性更难保证：更新数据时需要同时失效本地缓存和 Redis，而本地缓存分布在多个实例上，需要广播或消息通知。

```java
// 伪代码：更新数据库后删除 Redis，并广播本地缓存失效
public void updateProduct(long id, Product product) {
    productDao.update(product);
    String key = "product:" + id;
    redisTemplate.delete(key);
    // 通过消息队列或 Redis Pub/Sub 通知所有实例清理本地缓存
    cacheInvalidator.broadcast(key);
    // 延迟双删，降低并发读写导致旧值回填的概率
    scheduler.schedule(() -> redisTemplate.delete(key), 500, TimeUnit.MILLISECONDS);
}
```

缓存一致性的常见方案包括：先更新数据库再删除缓存（Cache-Aside 标准写法）；延迟双删，在更新后延迟一段时间再次删除，降低并发读回填旧值的概率；订阅 binlog 异步删除缓存，例如使用 Canal 监听数据库变更并删除 Redis，解耦业务代码；使用版本号或时间戳，读取时校验数据版本；对强一致场景直接读数据库或使用分布式事务。需要明确的是，缓存和数据库很难做到强一致，大多数业务只需要最终一致，并通过过期时间和重试控制不一致窗口。设计时要评估业务能接受多长的不一致时间，以及不一致时最坏的业务后果。

## 五、缓存高可用架构与故障处理

缓存集群本身也需要高可用设计。Redis 可以采用主从加哨兵或 Redis Cluster，哨兵负责故障检测和主从切换，Cluster 通过分片和副本提供水平扩展与容错；客户端要配置合理的超时、重连、拓扑刷新和故障转移策略。需要警惕的是，Redis 主从切换期间可能有少量数据丢失，如果缓存承载了库存、锁等强一致数据，要谨慎评估或使用专门的持久化与一致性方案。

缓存故障时的降级策略必须提前设计：当 Redis 不可用时，是直接穿透到数据库（需要限流保护）、返回本地缓存、还是快速失败？答案取决于业务。读多写少的展示类业务可以用本地缓存或返回默认值兜底；交易类业务可能需要降级到只读或提示稍后重试。无论哪种方案，都要通过压测和故障演练验证，避免缓存挂掉后数据库被瞬间打垮。监控上要关注缓存命中率、慢查询、内存使用、连接数、主从延迟、淘汰 key 数量和热 key 排名，建立容量水位告警。

## 六、面试要点小结

缓存三问——穿透、击穿、雪崩——是高频面试题，回答时不要只罗列解决方案，要说明每种方案的成本与适用条件。例如布隆过滤器有误判率和维护成本，逻辑过期实现复杂但能避免等待，多级缓存提升性能但增加一致性复杂度。进一步可以结合热 key 治理、binlog 同步、延迟双删和降级预案，展示你对缓存高可用的系统理解。最后记住：缓存是性能优化手段，不是数据可靠性的替代品，核心数据永远以数据库或权威存储为准。

## 参考来源

- [Redis Documentation: Client-side caching](https://redis.io/docs/latest/develop/clients/client-side-caching/)
- [Caffeine GitHub Repository](https://github.com/ben-manes/caffeine)
- [Redis Documentation: Persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- [Alibaba Canal GitHub Repository](https://github.com/alibaba/canal)
