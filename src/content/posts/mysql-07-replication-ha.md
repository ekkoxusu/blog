---
title: "主从复制、半同步、组复制与读写分离"
published: 2024-11-12
description: "从 binlog 复制到 MGR，分析复制延迟、故障切换与读写分离方案。"
tags: [MySQL]
category: "MySQL"
draft: false
---

主从复制是 MySQL 高可用和水平扩展的基础：它通过把主库的数据变更同步到从库，实现读扩展、数据备份、故障切换和报表分离。但复制并不是简单“开个开关就高枕无忧”，复制延迟、半同步退化、主从切换丢数据、从库回放卡住、GTID 冲突和读写分离一致性等问题，都会在生产中带来实际故障。本文从复制原理讲起，比较异步复制、半同步复制、组复制和 MGR 的特点，讨论复制延迟与读写分离，最后总结高可用实践的注意事项。

## 一、主从复制的基本原理

MySQL 复制依赖于三类线程：主库的 binlog dump 线程负责把 binlog 发送给从库；从库的 IO 线程负责接收 binlog 并写入本地 relay log；从库的 SQL 线程（或 worker 线程）负责重放 relay log 中的事件。复制过程大致是：主库执行事务并写入 binlog；dump 线程把 binlog 事件发送给从库 IO 线程；IO 线程写入 relay log 并向主库回报接收位置；SQL 线程读取 relay log 并在从库执行，从而保持数据一致。

| 复制模式 | 主库提交等待 | 数据一致性 | 性能 | 故障切换丢数据风险 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| 异步复制 | 不等待从库 | 弱，可能丢数据 | 高 | 较高 | 普通读扩展、日志分析 |
| 半同步复制 | 等至少一个从库接收 | 中，减少丢失 | 中 | 较低 | 大多数生产推荐 |
| 同步复制 | 等所有从库提交 | 强 | 低 | 低 | 核心数据、低频写入 |
| MGR 单主/多主 | 多数派确认 | 强一致（流控） | 中 | 低 | 高可用核心集群 |

复制格式有 STATEMENT、ROW 和 MIXED 三种。ROW 格式记录行变更，主从一致性最好，但日志量大；STATEMENT 格式记录 SQL，日志小，但某些不确定语句如 `NOW()`、`UUID()`、无 ORDER BY 的 LIMIT 更新可能导致主从不一致；MIXED 由 MySQL 自动选择。现代生产通常使用 ROW 格式，并配置合理的 binlog 保留时间和磁盘容量。复制还需要处理字符集、排序规则、时区、自增步长和 SQL 模式的一致性，否则可能出现从库回放报错或数据差异。

## 二、异步、半同步与组复制

默认的异步复制中，主库提交事务后即返回客户端，不等待从库接收或应用 binlog。如果主库在 binlog 发送前或发送过程中宕机，而应用已收到提交成功，就会发生数据丢失。半同步复制（Semisynchronous Replication）要求主库提交事务时至少等待一个从库接收并写入 relay log（或应用，取决于配置）后才返回成功，从而降低丢数据风险。半同步复制的超时参数 `rpl_semi_sync_master_timeout` 控制等待时间，超时后可能退化为异步复制，需要在可用性和一致性之间权衡；可以通过 `rpl_semi_sync_master_wait_for_slave_count` 设置确认的从库数量，但等待越多延迟越高。

组复制（Group Replication，MGR）基于分布式一致性协议，多个节点组成复制组，事务通过组通信并按照多数派确认提交，支持单主模式和多主模式。MGR 提供自动选主、成员管理和冲突检测，配合 MySQL Router 或中间件实现高可用。MGR 对网络延迟和时钟同步较敏感，多主模式需要处理写冲突和认证冲突，适合对一致性要求较高的核心业务。使用时要注意 `group_replication_consistency` 配置、流控阈值和节点故障处理。

```sql
-- 主库开启 binlog 并配置 server-id
-- my.cnf 关键配置（示例，需按版本和环境调整）
-- [mysqld]
-- server-id=1
-- log_bin=mysql-bin
-- binlog_format=ROW
-- gtid_mode=ON
-- enforce_gtid_consistency=ON

-- 查看主库状态
SHOW MASTER STATUS;
SHOW VARIABLES LIKE 'gtid_mode';

-- 从库配置复制并启动
-- CHANGE REPLICATION SOURCE TO
--   SOURCE_HOST='master-host',
--   SOURCE_USER='repl',
--   SOURCE_PASSWORD='***',
--   SOURCE_AUTO_POSITION=1;
-- START REPLICA;

-- 查看从库复制状态（MySQL 8.0.22+ 使用 SHOW REPLICA STATUS）
SHOW REPLICA STATUS\G
```

上面示例中的密码应通过配置文件、凭据管理或环境变量注入，不要明文提交到代码仓库。GTID（全局事务标识符）让复制不再依赖文件和位置，每个事务有唯一 GTID，主从切换和故障恢复更方便，也便于检测重复事务和遗漏事务。开启 GTID 需要同时设置 `gtid_mode=ON` 和 `enforce_gtid_consistency=ON`，并注意不支持 GTID 的语句和旧版本兼容问题。

## 三、复制延迟与并行复制

复制延迟是主从架构最常见的问题，表现为 `SHOW REPLICA STATUS` 中的 `Seconds_Behind_Source` 上升、`Relay_Log_Space` 增长、主从数据不一致。原因包括：主库大事务或批量更新产生大量 binlog，从库单线程回放跟不上；从库承担大量读查询导致 IO/CPU 争抢；从库配置低于主库；网络延迟；从库执行 DDL 或大查询阻塞 SQL 线程；并行复制配置不合理。MySQL 5.7 之后支持基于组提交的并行复制，通过 `replica_parallel_workers` 和 `replica_parallel_type=LOGICAL_CLOCK` 提升回放并发；MySQL 8.0 默认并行复制配置更完善，但仍需要根据写入模式和从库负载调整。

减少复制延迟的方法包括：拆分大事务和批量操作，避免一次更新百万行；主库控制写入速率，错峰执行批处理；从库使用更高配置或减少读流量；开启并行复制并设置合适的 worker 数量；监控延迟并设置告警；对实时性要求高的读请求走主库或使用缓存。需要明白 `Seconds_Behind_Source` 并不总是准确，主库长时间无写入时可能显示 0，但实际可能还有未应用的事件，应结合 GTID 位点、心跳表或业务探测判断。

## 四、读写分离与故障切换

读写分离的实现方式包括应用层路由、中间件代理和框架层动态数据源。应用层路由最灵活，可以通过注解或上下文决定走主库还是从库；中间件代理如 ShardingSphere-Proxy、ProxySQL、MyCat 对应用透明，但增加运维复杂度。读写分离的核心挑战是一致性：写后立即读可能因为主从延迟读到旧数据，事务内读必须走主库，跨库事务和 JOIN 需要特别注意。常见策略是默认读从库、关键读强制主库、写后短时间内强制主库、使用缓存承载最新结果，以及监控延迟并动态切换。

故障切换方面，常见方案有 MHA、Orchestrator、MGR + MySQL Router、云数据库高可用以及 Keepalived + VIP。切换过程包括故障检测、选主、数据补偿、路由更新、旧主恢复和防脑裂。半同步复制可以降低切换丢数据风险，但网络分区时可能退化为异步，需要配置合理的超时和降级策略；MGR 通过多数派机制避免脑裂，但对网络和运维要求更高。切换后要检查应用连接池重连、DNS 缓存、中间件配置和监控告警，避免流量仍然打到旧主。

```java
// 应用层读写分离的简化示意：通过注解标记强制读主库
public class ReadWriteHint {
    private static final ThreadLocal<Boolean> FORCE_MASTER = ThreadLocal.withInitial(() -> false);

    public static void forceMaster() { FORCE_MASTER.set(true); }
    public static boolean isForceMaster() { return FORCE_MASTER.get(); }
    public static void clear() { FORCE_MASTER.remove(); }
}
```

生产代码中应把 ThreadLocal 的清理放在 finally 或拦截器中，避免线程池复用导致后续请求错误走主库。读写分离不是银弹，它会增加数据一致性复杂度和故障处理难度，是否采用应结合业务读写比例、延迟容忍度和数据量评估。

## 五、复制监控与常见故障处理

复制链路需要持续监控以下指标：IO 线程和 SQL 线程运行状态、主从位点差、GTID 集合差异、`Seconds_Behind_Source`、relay log 大小与增长速率、从库磁盘空间、复制过滤规则和半同步状态。常见故障包括：从库回放报错导致复制中断，例如主键冲突、数据不存在、字段长度不一致或类型转换问题；此时不能简单跳过错误，应先确认主从数据差异原因，再决定修复数据、重建从库或使用 GTID 跳过特定事务。网络闪断会导致 IO 线程重连，应配置合理的重连参数并监控中断次数。主库 binlog 被清理而过早导致从库无法补齐时，只能通过备份重建从库。大事务不仅造成延迟，还可能导致从库回放卡顿和主从切换后的数据丢失，因此生产上应避免一次修改或删除海量数据，改为分批执行并控制每批大小。

## 六、生产实践与面试要点

生产实践建议：开启 GTID 和 ROW binlog；配置半同步复制并监控退化事件；控制主库大事务和批量写入；监控复制延迟、relay log、IO/SQL 线程状态和磁盘空间；定期做主从切换演练和备份恢复演练；对只读从库设置 `read_only` 和 `super_read_only`，避免误写；明确读写分离的一致性策略和降级方案。面试中回答主从复制，可以按“复制原理—异步/半同步/MGR—GTID—延迟处理—读写分离—故障切换”展开，重点说明每种方案的取舍和一致性边界，并结合实际说明如何避免丢数据和脑裂。

## 参考来源

- [MySQL 8.0 Reference Manual: Replication](https://dev.mysql.com/doc/refman/8.0/en/replication.html)
- [MySQL 8.0 Reference Manual: Semisynchronous Replication](https://dev.mysql.com/doc/refman/8.0/en/replication-semisync.html)
- [MySQL 8.0 Reference Manual: Group Replication](https://dev.mysql.com/doc/refman/8.0/en/group-replication.html)
- [MySQL 8.0 Reference Manual: GTID-based Replication](https://dev.mysql.com/doc/refman/8.0/en/replication-gtids.html)
