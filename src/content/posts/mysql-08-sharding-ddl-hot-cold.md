---
title: "分库分表、在线 DDL、分页与冷热分离"
published: 2024-11-25
description: "讨论分片键选择、跨片查询、在线变更与冷热数据治理的工程实践。"
tags: [MySQL]
category: "MySQL"
draft: false
---

当单表数据量达到数千万甚至上亿行、单库写入达到瓶颈、或者单机磁盘和连接数无法满足业务增长时，MySQL 的扩展手段通常包括：索引与 SQL 优化、读写分离、归档冷数据、垂直拆分和水平分库分表。这些手段并不是互斥的，也不是越早用越好。过早分库分表会带来跨片查询、分布式事务、数据迁移和运维复杂度等长期成本；而到了瓶颈才被动拆分，又可能面临停机、数据不一致和业务改造风险。本文围绕分库分表的核心问题、在线 DDL 的安全实施、分页查询优化和冷热数据分离，总结一套可落地的扩展思路。

## 一、分库分表的核心决策

分库分表首先要确定分片键。分片键应满足几个条件：查询条件中高频出现，数据分布相对均匀，业务上稳定不变，能够覆盖大部分核心查询，避免跨片。常见选择是用户 ID、订单 ID、租户 ID、商户 ID 等。如果业务查询既按用户又按订单号，可以采用基因法把用户 ID 的后几位嵌入订单 ID，使订单查询也能定位到同一分片，但这会增加 ID 生成和解析的复杂度。分片算法有取模、范围、一致性哈希和按目录路由等。取模简单均匀但扩容需要迁移大量数据；范围分片便于管理和归档，但容易出现热点；一致性哈希扩容迁移量小，但实现和运维更复杂。

| 方案 | 优点 | 缺点 | 适用场景 |
| --- | --- | --- | --- |
| 取模分片 | 分布均匀、实现简单 | 扩容迁移量大 | 分片数稳定、数据增长可预估 |
| 范围分片 | 范围查询友好、易归档 | 可能产生热点 | 时间序列、日志、订单归档 |
| 一致性哈希 | 扩缩容迁移量小 | 实现复杂、需虚拟节点 | 分片数量动态变化 |
| 目录路由 | 灵活、可按租户定制 | 路由表需要高可用 | 大客户、租户隔离 |
| 读写分离 + 归档 | 改造小、成本低 | 单表仍有限制 | 首先应尝试的方案 |

在决定分库分表前，应该先确认问题是否真的来自单表数据量：检查慢查询、索引、缓存、归档和读写分离是否已经做到位。很多“需要分库分表”的场景，实际上只是缺少合适的索引、存在大字段、没有归档历史数据或者连接池配置不当。

## 二、跨片查询与分布式问题

分库分表后，原本在单库里简单的 JOIN、分页、排序、聚合和事务都会变得复杂。跨片 JOIN 通常要避免，改为冗余字段、宽表、应用层组装或引入搜索/分析型存储。跨片分页需要从每个分片查询前 N 条再归并排序，页数越深开销越大，通常建议限制最大页数、使用游标分页，或者把复杂查询交给 Elasticsearch、ClickHouse 等系统。跨片聚合要么在应用层汇总，要么使用预聚合表或离线计算。全局唯一 ID 不能依赖单库自增，常见方案有雪花算法、号段模式、Redis 原子递增和数据库序列服务；要处理时钟回拨和机器 ID 分配。

分布式事务方面，如果业务能通过最终一致方案解决，优先使用本地消息表、可靠消息或异步补偿；确实需要强一致时，可以评估 Seata 等分布式事务框架，但要接受性能开销和运维复杂度。分库分表中间件如 ShardingSphere-JDBC、ShardingSphere-Proxy、MyCat 可以屏蔽部分路由细节，但无法消除跨片查询和事务的固有限制。应用设计时应尽量让核心业务落在单个分片内，例如同一用户的订单、账户数据放在同一库，减少分布式问题。

```java
public class ShardRouter {
    private final int shardCount;

    public ShardRouter(int shardCount) {
        this.shardCount = shardCount;
    }

    // 简单取模路由示例：实际生产中要考虑扩容迁移与一致性哈希
    public int route(long userId) {
        return (int) (Math.floorMod(userId, shardCount));
    }

    public String tableName(long userId) {
        int shard = route(userId);
        return "orders_" + (shard % 16); // 分表示例
    }
}
```

分片数量要在设计初期留足余量。例如预估三年后数据量是当前 10 倍，可以一开始规划 64 或 128 个分片，避免频繁扩容。扩容时通常采用双写、数据迁移、校验、切读、停写和下线旧分片的流程，整个过程中要有回滚方案和一致性校验工具。

## 三、在线 DDL 的安全实施

在大表上执行 DDL 是高风险操作。早期 MySQL 的很多 DDL 会锁表并复制表数据，导致业务长时间不可写；现代 MySQL 支持 Online DDL 和 INSTANT DDL，但不同操作和版本支持程度不同。`ALGORITHM=INSTANT` 只修改元数据，速度极快，适合加列（末尾加列在 MySQL 8.0 支持 INSTANT）、修改默认值等部分操作；`ALGORITHM=INPLACE` 在原表上重建或修改而不需要复制到临时表；`ALGORITHM=COPY` 会创建临时表并复制数据，通常需要锁表，风险最高。执行 DDL 前应查看官方文档确认当前版本的支持情况，并在测试环境用相同数据量和并发验证锁表时间。

| DDL 操作 | 可能算法 | 风险点 | 建议 |
| --- | --- | --- | --- |
| 加列（末尾） | INSTANT/INPLACE | 旧版本可能 COPY | 确认版本与行格式 |
| 加索引 | INPLACE | 占用 IO、元数据锁 | 低峰执行、监控 IO |
| 修改列类型 | COPY | 锁表、重建表 | 用 gh-ost/pt-osc |
| 删除列 | INPLACE/COPY | 重建表 | 低峰、备份 |
| 改表名 | INSTANT | 元数据锁 | 避开长事务 |

对于大表结构变更，常用工具包括 pt-online-schema-change（Percona Toolkit）和 gh-ost（GitHub Online Schema Change）。它们通过创建影子表、复制数据、触发器或 binlog 同步增量、原子切换表名的方式，尽量减少对业务的影响。使用这些工具时要注意磁盘空间、主从延迟、外键和触发器的兼容性，以及切换瞬间的锁等待。DDL 前要检查长事务，设置合理的 `lock_wait_timeout`，避免 DDL 等待元数据锁而阻塞后续所有请求，必要时先 kill 阻塞的长事务。

## 四、分页与冷热数据分离

大表分页的核心问题是深分页。`LIMIT offset, size` 在 offset 很大时需要扫描并丢弃大量行，延迟随翻页深度线性增长。优化方式包括：使用游标分页，记录上一页最后一条记录的排序键，下一页查询 `WHERE sort_key > last_key ORDER BY sort_key LIMIT size`；使用延迟关联，先通过覆盖索引找到主键，再回表读取完整数据；限制最大翻页数，超过后引导用户使用筛选条件；对导出和报表类需求使用离线任务或专门系统。对于排序字段不唯一的情况，游标分页要使用组合排序键，如 `(created_at, id)`，并在索引中按相同顺序建立联合索引。

冷热数据分离是控制表规模的有效手段。把最近三个月或半年的热数据留在主表，把历史冷数据归档到历史表、归档库或对象存储/数仓。常见实现有：按时间分表，如每月一张表，查询时路由到对应月份；使用分区表按时间分区，定期 detach/drop 旧分区；定时任务把过期数据迁移到历史表并删除原表数据；对归档数据进行压缩或列式存储。冷热分离要考虑业务查询是否经常跨时间范围、归档数据的检索需求、迁移过程的一致性和性能影响，以及删除历史数据时的锁和 IO 控制，避免一次性大删除导致主从延迟和碎片。

```sql
-- 游标分页示例（需要联合索引 (status, created_at, id)）
SELECT id, created_at, amount
FROM orders
WHERE status = 'PAID'
  AND (created_at, id) < ('2024-11-01 00:00:00', 100000)
ORDER BY created_at DESC, id DESC
LIMIT 20;

-- 归档历史订单的简化流程（分批执行，避免大事务）
CREATE TABLE orders_archive LIKE orders;
INSERT INTO orders_archive
SELECT * FROM orders WHERE created_at < '2023-01-01' LIMIT 1000;
-- 确认后分批删除，并持续监控复制延迟
```

## 五、生产实践与面试要点

生产实践建议：分库分表前先穷尽索引优化、读写分离、缓存、归档和架构改造；分片键设计要覆盖核心查询并预留扩容方案；全局 ID、跨片分页、跨片事务和迁移校验要有明确方案；DDL 必须走变更评审、低峰执行、备份和回滚预案；冷热分离要自动化、可监控，避免大事务和大删除。面试中回答分库分表，可以从“为什么分—怎么分—带来什么问题—如何解决—如何迁移”展开，强调没有银弹，要结合业务规模、一致性和运维成本做取舍，并说明线上 DDL 和分页优化的实践经验。

## 参考来源

- [MySQL 8.0 Reference Manual: Online DDL Operations](https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html)
- [MySQL 8.0 Reference Manual: Partitioning](https://dev.mysql.com/doc/refman/8.0/en/partitioning.html)
- [Apache ShardingSphere Documentation](https://shardingsphere.apache.org/document/current/en/overview/)
- [Percona Toolkit Documentation](https://docs.percona.com/percona-toolkit/)
