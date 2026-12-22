---
title: "本地缓存 + 分布式缓存：高并发秒杀系统的缓存设计精要"
published: 2024-06-13
description: "从秒杀场景出发，拆解本地缓存与分布式缓存协同的混合方案，涵盖版本核验、并发更新、一致性与 Redis 落地源码。"
tags: ["秒杀", "高并发", "秒杀系统", "缓存架构", "本地缓存"]
category: "秒杀"
draft: false
---
## 为什么缓存是秒杀系统的第二道防线

上一节我们完成了秒杀活动和秒杀品的领域建模，也明确了秒杀过程中流量主要集中在这两类数据上。面对瞬时洪峰，数据库不可能直接承接全部读请求，缓存也就不是“加一层 Redis”这么简单，而是要做分层、版本控制、并发更新和一致性边界设计。

## 四个缓存场景与统一标准

在秒杀系统中，需要重点设计缓存的接口主要有四个：

- 秒杀活动列表接口；
- 秒杀活动详情接口；
- 秒杀品列表接口；
- 秒杀品详情接口。

从经验上看，秒杀品列表和秒杀品详情的 QPS 通常高于秒杀活动相关接口，因为大量用户会在活动开始前进入商品详情页等待。不过，这取决于客户端交互方式和接口编排，并非绝对。因此设计时不要因为“这个接口流量可能小一点”就降低标准，任何一个接口被击穿，都可能拖垮整个链路。

除了上述四个读场景，后续还会有一个非常关键的缓存对象：秒杀品库存。库存缓存涉及扣减、一致性和防超卖，本文暂不展开，留到后续章节专门讨论。

## 混合缓存：本地为主，分布式兜底

整体方案采用“本地缓存 + 分布式缓存”的混合架构。本地缓存是单机内存缓存，例如 Guava Cache；分布式缓存是集中存储和管理的 Redis。可以把流量清洗和限流看作第一道防线，本地缓存是第二道防线，分布式缓存则是第三道防线。

本地缓存最大的价值是没有远程 IO，性能高，而且每台机器各自持有缓存，有利于服务横向扩展。分布式缓存的优势则在于数据集中、一致性和管理复杂度更容易控制。为了降低本地缓存的数据滞后，我们会引入版本号机制，这是混合缓存设计中的关键点。

在生产实践中，可以遵循这些缓存原则：

- 热点数据一律进入缓存；
- 缓存场景优先采用本地缓存 + 分布式缓存的组合；
- 优先读取本地缓存，本地为主、分布式为辅；
- 所有缓存都设置过期时间，本地缓存过期时间控制在秒级；
- 本地缓存同时设置容量驱逐和时间驱逐；
- 缓存 Key 具备业务可读性，避免不同场景发生 Key 冲突；
- 列表数据只缓存第一页，且缓存条数不宜超过 20；
- 避免并发更新缓存，防止缓存击穿；
- 空数据也写入缓存，防止缓存穿透；
- 读数据时先读缓存，再读数据库；
- 写数据时先写数据库，再写缓存。

### 远程 IO 的放大效应

为什么要把本地缓存作为主要承载？可以从一次请求的完整链路来算账：假设一次请求链路中需要访问 3 个分布式缓存，那么 100 万次请求就会放大成 300 万次远程 IO。这个数字对网络、Redis 和线程池都是不小的压力。容量评估时如果忽略这种放大效应，系统很可能在洪峰中被打穿。因此，高并发系统要主动减少链路中的远程调用次数。

### 集群与单机视角

在集群视角下，每台服务器维护自己的本地缓存，洪峰到来时主要由本地缓存承接；分布式缓存更多承担数据协调和兜底职责。换句话说，分布式缓存虽然能在本地缓存失效时提供替代读能力，但设计目标仍然是尽量把流量拦截在本地，减少远程 IO。

![图 01](/images/juejin/seckill/juejin-seckill-07-local-distributed-cache-design-01.png)

在单机视角下，可以看到本地缓存与分布式缓存的交互路径：只有在本地缓存不存在或失效时，当前线程才会访问远程缓存；同一时刻只允许一个线程执行本地缓存更新。若本地缓存失效且当前线程没有抢到更新机会，不应原地阻塞等待，而要立即返回。调用方收到“稍后再试”的信号后应静默处理，不提示错误，也不刷新本地数据，稍后重试即可。

![图 02](/images/juejin/seckill/juejin-seckill-07-local-distributed-cache-design-02.png)

## 本地缓存选型与生命周期

本地缓存选择 Guava Cache。它足够简单，使用链式 API 即可设置容量、过期时间和数据加载方式，底层基于支持 LRU 思路的并发 Map。Spring 也提供了缓存方案，但两者侧重点不同：Guava Cache 是独立组件库，Spring Cache 是与框架深度耦合的方案。在非必要情况下，优先选择轻量组件库，避免缓存能力与业务框架绑定过深。

下面是一个 Guava Cache 的简单示例：

```java
LoadingCache<String, FlashItemCache> itemCache = CacheBuilder.newBuilder()
    .maximumSize(100) // 缓存条目上限
    .expireAfterAccess(30, TimeUnit.MINUTES) // 最后一次访问后 30 分钟过期
    .build(new CacheLoader<String, FlashItemCache>() {
        @Override
        public FlashItemCache load(String itemId) throws Exception {
            return getFromDatabase(itemId); // 未命中时回源
        }
    });

FlashItemCache flashItemCache = itemCache.get("foo-item-id"); // 读取缓存
```

在 FlashSale 示例中，本地缓存容量按 10 条左右控制，过期时间落在秒级；设计原则建议控制在 5 秒左右，源码演示配置为写入后 10 秒过期，实际可按业务容忍度和压测结果调整。结合业务规则，本地缓存有两种刷新方式：

- **被动更新**：缓存到期后被驱逐，下一次请求重新加载；
- **主动更新**：请求携带的版本号大于本地缓存版本号，说明本地数据已经滞后，需要从分布式缓存重新获取。

## 分布式缓存：Redis + Redisson

分布式缓存默认采用 Redis。业务代码依赖缓存接口而非具体实现，后续需要替换缓存方案时会更灵活。

根据缓存原则，分布式缓存更新不允许并发执行，因此在 Redis 之上引入 Redisson 分布式锁，更新前必须先获得锁。相比本地缓存，分布式缓存的过期时间可以更长一些，更新机制也分为两类：

- **被动刷新**：依赖 Redis 自身的驱逐策略，例如 LRU 和 TTL；
- **主动刷新**：由业务数据变更驱动。例如秒杀品下线时发出领域事件，事件处理器主动刷新分布式缓存。

需要明确的是，分布式缓存刷新时不会主动推送并更新所有服务器上的本地缓存，本地缓存仍按单机策略刷新。因此本地缓存可能存在秒级甚至毫秒级滞后。对于一致性并非绝对敏感的场景，这种短暂延迟可以接受，它主要影响用户侧展示，不会改变服务端的数据状态。

当然，也可以通过事件广播在第一时间通知所有机器刷新本地缓存。但这种方式会引入消息机制，增加系统复杂度；同时在高并发下，消息到达时间和处理时间仍有差异，只能降低延迟，无法做到完全同步。综合评估后，如非必要，仍应优先选择轻量方案。

![图 03](/images/juejin/seckill/juejin-seckill-07-local-distributed-cache-design-03.png)

## 一致性：把强一致交还给数据库和业务

缓存带来性能收益的同时，也会带来两个绕不开的问题：缓存与数据库如何一致？本地缓存与分布式缓存如何一致？

按照 CAP 理论，高性能与绝对新鲜往往难以兼得。因此要把一致性问题拆成“弱一致性”和“强一致性”两类来看。缓存层面不应追求强一致，而应明确定位为弱一致：缓存允许合理范围内的延迟，最终与数据库保持一致即可。强一致诉求交给数据库约束、业务规则约束和补偿机制来保证。

这样做并不是放弃一致性，而是让不同组件承担各自合适的职责。缓存回归缓存本质，数据库和业务规则守住最终一致性底线。我们允许本地缓存与分布式缓存存在毫秒级或秒级延迟，但仍应尽量缩短延迟，提升用户体验。

## 秒杀品缓存模型与执行链路

下面以秒杀品缓存为例说明落地方式。FlashSale 的缓存主要位于应用层 `flash-sale-app`，包括缓存模型、缓存接口和具体实现。

![图 04](/images/juejin/seckill/juejin-seckill-07-local-distributed-cache-design-04.jpg)

`FlashItemCacheService` 是秒杀品缓存管理的核心入口，它依赖分布式缓存服务 `DistributedCacheService`、秒杀品领域服务 `FlashItemDomainService` 和分布式锁服务 `DistributedLockFactoryService`，最终返回 `FlashItemCache`。`FlashItemCache` 中包含领域对象 `FlashItem` 以及版本号、存在标记、稍后重试标记等辅助字段；应用服务 `FlashItemAPPService` 通过接口依赖缓存服务。

![图 05](/images/juejin/seckill/juejin-seckill-07-local-distributed-cache-design-05.png)

### 时序图里的两个要点

下面的时序图展示了秒杀品缓存的完整获取过程，包括版本号比较、本地缓存更新、分布式缓存更新以及同步逻辑。阅读时重点关注两点：

- 无论更新本地缓存还是分布式缓存，执行线程都必须先获得锁，避免并发更新；
- 即使秒杀品不存在，也会写入缓存，并通过 `exist=false` 标记，防止缓存穿透。

![图 06](/images/juejin/seckill/juejin-seckill-07-local-distributed-cache-design-06.png)

### 关键源码

先看缓存结果对象 `FlashItemCache`。它的字段不多，但语义很关键：`exist` 表示业务数据是否存在，而不是缓存条目是否存在；`later` 表示缓存正在更新，提示调用方稍后重试。

```java
@Data
@Accessors(chain = true)
public class FlashItemCache {
    /** 数据是否存在，而不是缓存条目是否存在 */
    protected boolean exist;
    /** 缓存的数据，不存在时为 null */
    private FlashItem flashItem;
    /** 当前缓存版本 */
    private Long version;
    /** 是否提示调用方稍后重试 */
    private boolean later;

    public FlashItemCache with(FlashItem flashItem) {
        this.exist = true;
        this.flashItem = flashItem;
        return this;
    }

    public FlashItemCache withVersion(Long version) {
        this.version = version;
        return this;
    }

    public FlashItemCache tryLater() {
        this.later = true;
        return this;
    }

    public FlashItemCache notExist() {
        this.exist = false;
        return this;
    }
}
```

如果某个秒杀品 ID 不存在，缓存仍会写入，但 `exist=false`。应用层拿到结果后即可明确知道业务数据不存在，返回 NOT FOUND 之类的响应。`later=true` 则需要调用方配合静默重试，不要直接报错；因为同一时刻只允许一个线程更新缓存，其他线程若原地等待，会堆积线程并消耗系统资源，所以让它们快速返回更安全。

再看核心服务 `FlashItemCacheService`，重点留意本地缓存检查、版本核验、远程缓存读取以及本地缓存同步更新四段逻辑。

```java
@Service
public class FlashItemCacheService {
    private static final Logger logger = LoggerFactory.getLogger(FlashItemCacheService.class);

    /** 本地缓存：容量与过期时间都在这里控制 */
    private static final Cache<Long, FlashItemCache> flashItemLocalCache =
        CacheBuilder.newBuilder()
            .initialCapacity(10)
            .concurrencyLevel(5)
            .expireAfterWrite(10, TimeUnit.SECONDS)
            .build();

    private static final String UPDATE_ITEM_CACHE_LOCK_KEY = "UPDATE_ITEM_CACHE_LOCK_KEY_";
    private final Lock localCacheUpdateLock = new ReentrantLock();

    @Resource
    private DistributedCacheService distributedCacheService;
    @Resource
    private FlashItemDomainService flashItemDomainService;
    @Resource
    private DistributedLockFactoryService distributedLockFactoryService;

    public FlashItemCache getCachedItem(Long itemId, Long version) {
        FlashItemCache local = flashItemLocalCache.getIfPresent(itemId);
        if (local != null) {
            if (version == null || version <= local.getVersion()) {
                logger.info("itemCache|命中本地缓存|{}", itemId);
                return local;
            }
            if (version > local.getVersion()) {
                return getLatestDistributedCache(itemId);
            }
        }
        return getLatestDistributedCache(itemId);
    }

    private FlashItemCache getLatestDistributedCache(Long itemId) {
        FlashItemCache remote = distributedCacheService.getObject(
            buildItemCacheKey(itemId), FlashItemCache.class);
        if (remote == null) {
            remote = tryToUpdateItemCacheByLock(itemId);
        }
        if (remote != null && !remote.isLater()) {
            if (localCacheUpdateLock.tryLock()) {
                try {
                    flashItemLocalCache.put(itemId, remote);
                    logger.info("itemCache|本地缓存已更新|{}", itemId);
                } finally {
                    localCacheUpdateLock.unlock();
                }
            }
        }
        return remote;
    }

    public FlashItemCache tryToUpdateItemCacheByLock(Long itemId) {
        DistributedLock lock = distributedLockFactoryService
            .getDistributedLock(UPDATE_ITEM_CACHE_LOCK_KEY + itemId);
        boolean locked = false;
        try {
            locked = lock.tryLock(1, 5, TimeUnit.SECONDS);
            if (!locked) {
                // 未抢到锁，告知调用方稍后再试
                return new FlashItemCache().tryLater();
            }
            FlashItem flashItem = flashItemDomainService.getFlashItem(itemId);
            FlashItemCache cache;
            if (flashItem == null) {
                // 数据不存在也写入缓存，防止缓存穿透
                cache = new FlashItemCache().notExist();
            } else {
                cache = new FlashItemCache()
                    .with(flashItem)
                    .withVersion(System.currentTimeMillis());
            }
            distributedCacheService.put(
                buildItemCacheKey(itemId), JSON.toJSONString(cache), FIVE_MINUTES);
            return cache;
        } catch (InterruptedException e) {
            logger.error("itemCache|远程缓存更新失败|{}", itemId);
            return new FlashItemCache().tryLater();
        } finally {
            if (locked) {
                lock.unlock();
            }
        }
    }

    private String buildItemCacheKey(Long itemId) {
        return link(ITEM_CACHE_KEY, itemId);
    }
}
```

## 小结

本文从秒杀场景出发，梳理了四个核心缓存接口，并给出本地缓存 + 分布式缓存的混合方案。本地缓存承担主要读流量，分布式缓存负责数据协调和后备兜底；通过版本号比较、分布式锁、容量与时间驱逐、空值缓存等机制，在性能、并发安全和一致性之间取得平衡。

缓存设计没有银弹。理解“为什么缓存”“缓存什么”“允许延迟多久”“如何处理并发更新”，比单纯记住某个框架 API 更重要。把秒杀品缓存这一条链路吃透，再迁移到活动、列表或其他热点数据上，思路是一致的。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
