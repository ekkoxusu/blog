---
title: "分布式锁与分布式事务：Redis/etcd/ZooKeeper 与 Seata/Saga/TCC"
published: 2024-05-27
description: "比较 Redis/etcd/ZooKeeper 分布式锁与 Seata/Saga/TCC 事务模式，明确一致性边界与取舍。"
tags: [Java, 高可用]
category: "Java"
draft: false
---

单机锁只能保护一个 JVM 内的临界区，一旦服务多实例部署，多个进程同时修改同一份共享数据就需要分布式锁；一次业务操作跨多个服务或数据库，部分成功、部分失败时就需要分布式事务。分布式锁和分布式事务都涉及一致性，但解决的是不同层次的问题：锁解决并发互斥，事务解决多步操作的整体提交或回滚。很多团队把两者混在一起使用，结果要么锁的过期时间设置不当导致并发写入，要么事务范围过大导致性能崩溃。本文系统对比主流分布式锁实现和分布式事务模式，并给出工程选型建议。

## 一、分布式锁的基本要求

一个可靠的分布式锁至少满足四个条件：互斥性，同一时刻只有一个客户端能持有锁；防死锁，持有者崩溃后锁能自动释放；可重入或可识别持有者，避免客户端误删别人的锁；高可用，锁服务本身不能成为单点。此外还要考虑获取锁的超时、等待队列、锁续期、公平性和性能。不同实现在这几个维度上各有取舍。

## 二、基于 Redis 的分布式锁

Redis 分布式锁通常使用 `SET key value NX PX ttl` 原子命令，value 保存唯一请求标识，释放时通过 Lua 脚本比较 value 后再删除，防止误删其他客户端持有的锁。TTL 防止持有者崩溃后锁永久占用，但如果业务执行时间超过 TTL，锁会在业务完成前过期，导致其他客户端进入临界区。解决方式是使用看门狗机制定期续期，例如 Redisson 的锁实现会在持有期间自动延长 TTL，并在客户端宕机后停止续期。

```java
import redis.clients.jedis.Jedis;
import java.util.Collections;
import java.util.UUID;

public class RedisLock {
    private static final String UNLOCK_LUA =
        "if redis.call('get', KEYS[1]) == ARGV[1] then " +
        "return redis.call('del', KEYS[1]) else return 0 end";

    public String tryLock(Jedis jedis, String key, long ttlMillis) {
        String token = UUID.randomUUID().toString();
        String result = jedis.set(key, token, "NX", "PX", ttlMillis);
        return "OK".equals(result) ? token : null;
    }

    public boolean unlock(Jedis jedis, String key, String token) {
        Object result = jedis.eval(UNLOCK_LUA, Collections.singletonList(key),
            Collections.singletonList(token));
        return Long.valueOf(1L).equals(result);
    }
}
```

这段代码展示了手写 Redis 锁的核心要点：加锁使用 NX 保证互斥、PX 设置过期时间；解锁使用 Lua 保证比较和删除的原子性。但生产环境更建议使用 Redisson、Spring Integration Redis 或其他成熟客户端，因为它们处理了可重入、看门狗续期、可重试等待、公平锁、联锁和读写锁等复杂场景。使用 Redis 锁还要注意主从切换风险：客户端在 Master 加锁成功，但数据尚未同步到 Slave 时 Master 宕机，新主上没有这把锁，另一个客户端就可能同时获取锁。对于强一致要求高的场景，可以使用 Redis 的 RedLock 争论中的多节点方案，或改用 etcd、ZooKeeper 这类基于共识的协调服务。

## 三、etcd 与 ZooKeeper 分布式锁

etcd 基于 Raft 协议保证强一致，使用租约（Lease）和 KV 操作实现锁：客户端创建租约并绑定锁 key，租约到期自动删除 key；获取锁时利用事务比较版本号，只有创建成功才拿到锁。ZooKeeper 使用临时顺序节点实现锁：每个客户端在锁路径下创建临时顺序节点，序号最小的节点获得锁，其他节点监听前一个节点，前驱释放后依次获得锁。两者都能避免 Redis 主从切换导致的锁丢失问题，并且天然支持等待队列和公平锁，但性能通常低于 Redis，运维复杂度也更高。

```text
ZooKeeper 临时顺序节点示意：
/locks/order-lock/
  0000000001  (client-A 持有)
  0000000002  (client-B 等待，监听 0001)
  0000000003  (client-C 等待，监听 0002)
```

| 实现 | 一致性 | 性能 | 死锁防护 | 公平性 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| Redis | 主从异步，弱一致 | 高 | TTL/续期 | 可选 | 高并发、允许极端丢弃 |
| etcd | Raft 强一致 | 中 | 租约 | 易实现 | 配置、选主、协调 |
| ZooKeeper | ZAB 强一致 | 中 | 临时节点 | 天然公平 | 选主、分布式队列、锁 |
| 数据库唯一键 | 强一致 | 低 | 超时清理 | 差 | 低频、低成本场景 |

## 四、分布式锁的常见坑

第一，锁粒度过大。锁住整个业务对象或全局资源，会让并发度急剧下降；应尽量缩小锁范围，只锁必要的业务键。第二，业务执行时间超过锁 TTL。如果没有续期机制，锁提前过期会导致并发问题，甚至出现“两个线程同时认为自己持锁”的情况。第三，误删他人锁。释放锁时必须比较持有者标识，不能直接 DEL。第四，把锁当作事务使用。分布式锁只保证互斥，不保证操作失败后的回滚；需要多步一致性时应使用分布式事务或本地事务加补偿。第五，锁服务故障时的处理策略不明确。Redis 不可用时是快速失败、降级还是重试，必须提前约定。第六，客户端时钟不可靠，基于本地时间的锁方案（如依赖时间戳判断过期）容易受时钟回拨影响。

## 五、分布式事务模式

分布式事务要解决的是跨服务、跨数据库操作的一致性问题。常见模式包括：两阶段提交（2PC/XA）、TCC、Saga、本地消息表、可靠消息最终一致和 Seata AT 模式。两阶段提交由协调者先让所有参与者准备，再统一提交或回滚，强一致但同步阻塞、性能低、协调者可能成为单点，适合数据库层面的 XA 事务，不适合高并发互联网业务。TCC 将每个服务操作拆成 Try、Confirm、Cancel 三个阶段，由业务代码实现预留资源、确认和释放，性能好、隔离性可控，但侵入性强，需要处理空回滚、幂等和悬挂问题。Saga 把长事务拆成多个本地事务，每个事务有对应的补偿操作，失败时按相反顺序执行补偿，适合流程长、参与方多的业务，但无法保证隔离性，可能读到中间状态。

| 模式 | 一致性 | 侵入性 | 性能 | 隔离性 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| 2PC/XA | 强一致 | 中 | 低 | 高 | 单库或低并发跨库 |
| TCC | 最终一致 | 高 | 高 | 较高 | 资金、库存预留 |
| Saga | 最终一致 | 中高 | 高 | 低 | 长流程、多服务编排 |
| AT（Seata） | 最终一致 | 低 | 中 | 读未提交风险 | 通用 Java 微服务 |
| 本地消息表 | 最终一致 | 中 | 高 | 弱 | 异步解耦、可靠通知 |
| 可靠消息 | 最终一致 | 中 | 高 | 弱 | 跨服务异步最终一致 |

Seata 提供了 AT、TCC、Saga 和 XA 模式，其中 AT 模式对业务侵入最小：通过代理数据源解析 SQL，记录前后镜像，在一阶段提交本地事务并注册分支，二阶段根据全局事务结果异步提交或回滚。AT 模式下读操作可能读到未提交的中间状态，需要评估业务影响；同时要部署 TC（事务协调器）并保证高可用，避免 TC 成为单点。无论使用哪种模式，都要保证事务参与者幂等、可重试、有补偿，并有对账机制发现不一致数据。

## 六、选型建议与实践要点

分布式锁方面，高并发、低延迟场景优先 Redis，并选择带看门狗和可重入能力的成熟客户端；对强一致和公平性要求高的协调场景选用 etcd 或 ZooKeeper；低频简单场景可以用数据库唯一键或乐观锁。分布式事务方面，优先考虑能否通过业务设计避免分布式事务，例如把强一致操作放在同一个服务或同一个数据库内，跨服务采用最终一致加对账；确需跨服务事务时，短流程和高隔离场景考虑 TCC，长流程考虑 Saga，通用微服务可以使用 Seata AT 但要接受其隔离性边界。任何方案都要配套幂等、重试、告警和对账，因为分布式系统中“最终一致”需要靠持续校验来保证。

## 七、面试要点小结

面试中回答分布式锁，要能说清 Redis、etcd、ZooKeeper 三种实现的原理、优缺点和适用场景，并主动提到误删、过期、续期、主从切换等边界问题。回答分布式事务，要能区分 2PC、TCC、Saga、本地消息表和最终一致方案，说明一致性、隔离性和性能的取舍，而不是简单说“用 Seata”。结合业务说明为什么选择某种方案，以及如何保证幂等和对账，会更有说服力。

## 参考来源

- [Redis Documentation: SET command](https://redis.io/docs/latest/commands/set/)
- [Redisson Documentation](https://redisson.org/docs/)
- [etcd Documentation: Concurrency and Lock](https://etcd.io/docs/latest/learning/api/)
- [Apache Seata Documentation](https://seata.apache.org/docs/overview/what-is-seata/)
