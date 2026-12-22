---
title: "分而治之：Codis 如何用代理层撑起可扩容的 Redis 集群"
published: 2023-10-30
description: "从分片路由、槽位同步、在线扩容到迁移细节，系统拆解 Codis 代理中间件的设计取舍，并对比 Redis Cluster 的运维差异。"
tags: ["Redis", "Codis", "集群", "分布式缓存", "架构"]
category: "Redis"
draft: false
---
单机 Redis 在海量数据与高并发面前，往往会遇到两类硬约束。第一是内存：实例内存越大，生成的 RDB 文件越大，主从全量同步耗时越长，实例重启后的数据加载也会更慢；在云环境中，单实例内存通常还有明确上限。第二是 CPU：一个 Redis 实例只能利用单个核心，面对海量 key 的存取与管理请求时，单核压力会迅速放大。

于是，集群化思路自然出现：把多个小内存 Redis 实例组织起来，将分布在多台机器上的 CPU 核心聚合起来，共同承担数据存储与高并发读写。![图 01](/images/juejin/redis/juejin-redis-deep-21-codis-redis-cluster-proxy-01.png)

## Codis 是什么

Codis 是 Redis 集群方案之一，由前豌豆荚中间件团队开发并开源，使用 Go 语言实现。它的定位是代理中间件：对外同样使用 Redis 协议提供服务，客户端发送的指令先到达 Codis，由 Codis 转发给后端 Redis 实例执行，再把结果返回给客户端。对业务代码而言，操作 Codis 与操作原生 Redis 几乎没有差别，原有客户端 SDK 基本无需改动。

Codis 后端挂接的一组 Redis 实例共同构成一个集群。当容量不足时，可以动态增加 Redis 实例完成扩容。Codis 本身是无状态代理，因此可以部署多个实例形成对等节点：一方面提升整体 QPS，另一方面提供容灾能力，单个代理宕机后仍可由其他代理继续服务。![图 02](/images/juejin/redis/juejin-redis-deep-21-codis-redis-cluster-proxy-02.png)

![图 03](/images/juejin/redis/juejin-redis-deep-21-codis-redis-cluster-proxy-03.png)

在 Redis Cluster 尚未广泛普及的阶段，很多大型公司已经有明确的在线扩容诉求，但市场上缺少足够成熟的中间件方案，Codis 正是在这样的背景下获得了发展空间。

## 槽位与路由：Codis 如何定位数据

Codis 需要解决一个核心问题：某个 key 应该被转发到哪个 Redis 实例。它的做法是把所有 key 默认划分为 1024 个槽位（slot）：先对客户端传入的 key 计算 crc32 哈希值，再对槽位总数取模，得到该 key 对应的槽位编号。

每个槽位会唯一映射到后端某个 Redis 实例，Codis 在内存中维护槽位与实例的映射关系。因此，只要算出 key 的槽位，就能确定目标实例。槽位数量默认是 1024，也可以配置；如果集群节点较多，可以调整为 2048、4096 等更大的值。

```python
# 计算槽位并路由到对应实例
hash = crc32(command.key)
slot_index = hash % 1024
redis = slots[slot_index].redis
redis.do(command)
```

![图 04](/images/juejin/redis/juejin-redis-deep-21-codis-redis-cluster-proxy-04.png)

### 多个 Proxy 之间如何共享槽位关系

如果槽位映射只存在某个 Codis Proxy 的内存中，不同 Proxy 之间就无法保持一致。因此，Codis 引入分布式配置存储来持久化槽位关系，早期使用 ZooKeeper，后来也支持 etcd。

槽位配置保存在 ZooKeeper 中，Codis 提供 Dashboard 用于观察和修改槽位关系。当配置发生变化时，各个 Codis Proxy 会监听到变更并重新同步槽位映射，从而让多个代理共享同一份集群配置。![图 05](/images/juejin/redis/juejin-redis-deep-21-codis-redis-cluster-proxy-05.png)

## 在线扩容与迁移细节

假设集群最初只有一个后端 Redis 实例，1024 个槽位全部指向它。随着内存不足，需要新增一个 Redis 实例，此时就要调整槽位关系，例如把一半槽位划分给新节点。槽位调整意味着这些槽位下的 key 需要迁移到新实例。

Codis 如何找到某个槽位下的所有 key？它改造了 Redis，增加自定义指令 `SLOTSSCAN`，用于遍历指定 slot 下的全部 key。迁移时，Codis 通过 `SLOTSSCAN` 扫描待迁移槽位中的 key，再逐个迁移到新节点。

迁移过程中，新的请求仍可能打到正在迁移的槽位，而同一份数据可能同时存在于新旧实例中。Codis 无法静态判断请求应转发到哪一侧，于是采用了更直接的策略：一旦请求落在迁移中的槽位，就先强制迁移当前 key，再把请求转发到新实例。

```python
slot_index = crc32(command.key) % 1024
if slot_index in migrating_slots:
    do_migrate_key(command.key)  # 对当前 key 立即执行迁移
    redis = slots[slot_index].new_redis
else:
    redis = slots[slot_index].redis
redis.do(command)
```

Redis 的 Scan 类指令无法保证不重复，Codis 自定义的 `SLOTSSCAN` 也一样。但这不会破坏迁移正确性：某个 key 被迁移后，会从旧实例中删除，后续扫描不会再次把它当作待迁移数据。

如果每次新增实例都手工调整槽位，运维成本会很高。Codis 因此提供自动均衡功能：系统在相对空闲时观察各 Redis 实例持有的槽位数量，如果分布不平衡，就自动执行迁移。

## Codis 的代价

Codis 带来扩容能力的同时，也牺牲了一部分 Redis 特性。

- **事务受限**：所有 key 分散在不同 Redis 实例中，事务只能在单个实例内完成，无法跨实例保证事务语义。
- **rename 存在风险**：`rename` 涉及两个 key，如果它们落在不同实例上，操作无法正确完成。Codis 官方文档也给出了不支持的命令列表。
- **单个 value 不宜过大**：集群迁移的最小单位是 key。对于 hash 结构，迁移时可能一次性使用 `hgetall` 拉取全部内容，再通过 `hmset` 写入新节点；如果 hash 内 kv 太多，容易造成迁移卡顿。官方建议单个集合结构的总字节容量不要超过 1M。粉丝列表这类社交关系数据尤其需要注意，可以考虑分桶存储，在业务层做折中。
- **多一跳网络开销**：所有请求都经过 Proxy 中转，数据包多走一个网络节点，整体性能相比单实例 Redis 会有所下降。不过这部分损耗通常不算明显，可以通过增加 Proxy 数量弥补。
- **依赖配置中心**：槽位关系依赖 ZooKeeper 或 etcd，部署上增加了配置中心运维成本。不过多数互联网企业已有 ZooKeeper 集群，可以复用现有基础设施。

## Codis 的优点与设计取舍

相比 Redis Cluster 官方方案，Codis 的设计更简单：它把分布式一致性问题交给 ZooKeeper/etcd 处理，自身不需要维护复杂的分布式一致性代码。Redis Cluster 为了实现去中心化，内部混合使用 Raft、Gossip 等机制，还带有大量需要调优的配置参数；集群出现故障时，维护人员往往不容易快速定位问题。

### MGET 指令如何处理

`mget` 用于批量获取多个 key 的值，这些 key 可能分布在多个 Redis 实例中。Codis 的策略是按 key 所属实例分组，然后依次对每个实例调用 `mget`，最后把各实例结果汇总成一个响应返回给客户端。![图 06](/images/juejin/redis/juejin-redis-deep-21-codis-redis-cluster-proxy-06.png)

## 架构演进与尴尬处境

作为非官方 Redis 集群方案，Codis 的结构一直在演进：一方面要跟进 Redis 官方版本变化，另一方面也要持续增强竞争力，补充官方集群没有的便捷能力。

Codis 的特色之一是功能较强的 Dashboard，可以便捷管理 Redis 集群，这是 Redis 官方相对欠缺的部分。此外，Codis 还提供 Codis-fe（federation，联邦）工具，可同时管理多个 Codis 集群。大型企业往往拥有几十个 Codis 集群，联邦工具能够降低不少运维成本。

但 Codis 的处境也比较微妙：它不是 Redis 官方项目，功能演进容易受官方节奏影响。当 Redis 官方推出新能力而 Codis 尚未支持时，项目就会面临压力。例如 Redis 4.0 已提供插件化 Redis-Module 支持，而 Codis 当时还没有相应方案。

随着 Redis Cluster 在业界逐渐流行，Codis 能否持续保持竞争力成为问题。可以看到，Codis 更多是在工具层面做差异化竞争，而不是在内核层面与官方正面比拼；官方则倾向于只提供基础工具，把更多周边能力留给第三方生态。

## 后台管理界面

Codis 的后台管理界面使用 Bootstrap 前端框架，交互比较友好。比较实用的一点是可以看到实时 QPS 波动曲线。![图 07](/images/juejin/redis/juejin-redis-deep-21-codis-redis-cluster-proxy-07.png)

同时，它还支持集群管理功能，例如增加分组、增加节点、执行自动均衡，也可以直接查看所有 slot 的状态，以及每个 slot 被分配到哪个 Redis 实例。

## 思考与练习

1. 尝试自行搭建一个 Codis 集群，观察槽位配置、Proxy 路由与后端实例之间的关系。
2. 使用 Python 或 Java 客户端连接 Codis 集群，体验常规 Redis 指令的执行方式。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
