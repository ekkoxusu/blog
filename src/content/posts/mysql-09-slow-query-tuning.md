---
title: "慢查询排查与 MySQL 生产调优实战"
published: 2024-12-03
description: "从慢日志、锁等待到参数与 SQL 改写，形成一套可复用的调优清单。"
tags: [MySQL]
category: "MySQL"
draft: false
---

慢查询是数据库性能问题最直接的表现，但“慢”只是症状，根因可能是 SQL 写法、缺失索引、统计信息过期、锁等待、大事务、磁盘 IO、内存不足、参数配置不合理，甚至上游流量突增。很多团队排查慢查询的流程是：收到告警，打开慢日志，看到某条 SQL，随手加个索引，然后问题暂时缓解。但如果缺少系统的方法，很容易遗漏根因或引入新的问题。本文从慢查询日志和现场诊断入手，梳理慢查询排查的完整流程，总结常用调优手段和参数，并通过典型案例说明如何从现象定位到根因。

## 一、开启和采集慢查询日志

MySQL 慢查询日志用于记录执行时间超过阈值的 SQL。相关参数包括：`slow_query_log` 开启慢日志；`slow_query_log_file` 指定文件；`long_query_time` 设置阈值（秒，可带小数）；`log_queries_not_using_indexes` 记录未使用索引的查询；`log_slow_admin_statements` 和 `log_slow_replica_statements` 控制管理语句和从库慢查询；`min_examined_row_limit` 过滤扫描行数较少的查询。生产环境建议开启慢日志，阈值根据业务延迟目标设置，例如 200 毫秒到 1 秒，并接入日志采集和监控平台，避免慢日志文件无限增长。

| 参数 | 作用 | 生产建议 |
| --- | --- | --- |
| slow_query_log | 开启慢查询日志 | ON |
| long_query_time | 慢查询阈值 | 按业务设置，如 0.5-1 秒 |
| log_queries_not_using_indexes | 记录未走索引查询 | 谨慎开启，可能量很大 |
| log_throttle_queries_not_using_indexes | 限制未用索引日志频率 | 配合上一项使用 |
| min_examined_row_limit | 最小扫描行数 | 过滤低扫描查询 |
| log_output | 日志输出位置 | FILE 或 TABLE，视采集方式 |

除了慢日志，还可以使用 `performance_schema` 中的 `events_statements_summary_by_digest` 查看按 SQL 摘要聚合的执行次数、总耗时、平均耗时、扫描行数和锁等待，适合发现“执行不慢但频率极高”的 SQL；使用 `sys.schema_redundant_indexes` 和 `sys.schema_unused_indexes` 分析冗余和未使用索引；使用 `SHOW PROCESSLIST` 或 `information_schema.processlist` 查看当前正在执行的语句和状态；使用 `SHOW ENGINE INNODB STATUS` 查看锁等待和事务状态。工具方面，`mysqldumpslow` 是 MySQL 自带的慢日志汇总工具，`pt-query-digest` 是 Percona Toolkit 中更强大的分析工具，可以按总耗时、执行次数、锁时间等维度排序，适合定位主要性能消耗。

## 二、排查流程与现场判断

排查慢查询时，建议按以下顺序：第一，确认是单个 SQL 慢还是整体变慢。如果是整体变慢，检查 CPU、内存、磁盘 IO、连接数、锁等待、主从延迟和近期变更；如果是单个 SQL 慢，使用 `EXPLAIN` 和 `EXPLAIN ANALYZE` 查看执行计划、扫描行数和实际耗时。第二，判断是否在等锁。如果是 `Lock wait timeout exceeded` 或执行时间长但 CPU 和 IO 不高，查看 `information_schema.innodb_trx`、`performance_schema.data_lock_waits` 和 `SHOW ENGINE INNODB STATUS`，找到阻塞源和等待链。第三，判断是否在等 IO。扫描行数大、逻辑读高、磁盘读高通常意味着索引不合适或查询范围过大。第四，判断是否在等网络或返回大结果集。查询本身执行快但客户端接收慢，可能是结果集过大或网络带宽不足。第五，判断是否受统计信息、参数或硬件影响，例如 Buffer Pool 太小、临时表落盘、排序缓冲区不足、磁盘性能下降。

```sql
-- 慢查询日志分析常用命令示例
-- 1. 查看当前慢日志配置
SHOW VARIABLES LIKE 'slow_query_log%';
SHOW VARIABLES LIKE 'long_query_time';

-- 2. 查看当前执行中的长查询
SELECT id, user, host, db, command, time, state, info
FROM information_schema.processlist
WHERE command != 'Sleep'
ORDER BY time DESC
LIMIT 20;

-- 3. 查看锁等待
SELECT
  r.trx_id AS waiting_trx,
  r.trx_mysql_thread_id AS waiting_thread,
  r.trx_query AS waiting_query,
  b.trx_id AS blocking_trx,
  b.trx_mysql_thread_id AS blocking_thread,
  b.trx_query AS blocking_query
FROM information_schema.innodb_trx r
JOIN performance_schema.data_lock_waits w ON r.trx_id = w.requesting_engine_transaction_id
JOIN information_schema.innodb_trx b ON b.trx_id = w.blocking_engine_transaction_id;

-- 4. 按总耗时查看 SQL 摘要（performance_schema）
SELECT DIGEST_TEXT, COUNT_STAR, SUM_TIMER_WAIT / 1e12 AS total_seconds,
       AVG_TIMER_WAIT / 1e9 AS avg_millis,
       SUM_ROWS_EXAMINED
FROM performance_schema.events_statements_summary_by_digest
ORDER BY SUM_TIMER_WAIT DESC
LIMIT 10;
```

上面的 SQL 只是排查入口，实际使用时要注意权限和版本差异。`performance_schema` 默认可能未完全开启，需要确认相关消费者和仪器配置。

## 三、常见根因与优化手段

第一，缺失或不当索引。表现为 `type=ALL`、扫描行数远大于返回行数、大量 `Using filesort` 或 `Using temporary`。解决方式是分析 WHERE、JOIN、ORDER BY、GROUP BY 的列和选择性，建立合适的联合索引或覆盖索引，避免在索引列上使用函数和隐式类型转换。第二，查询范围过大。例如一次性查询几百万行、深分页、导出大表、没有时间范围限制的统计查询。解决方式包括增加时间条件、分页、异步导出、预计算、走离线数仓。第三，大事务和锁等待。批量更新没有分批、事务内包含远程调用或长查询导致持锁时间长。解决方式是拆分事务、减少事务内操作、设置锁等待超时、控制并发。第四，大字段和不必要的列。`SELECT *` 拉取大文本或二进制字段，增加 IO 和网络传输；只查询需要的列，必要时把大字段拆到扩展表。第五，统计信息过期或数据倾斜。优化器估算错误导致选错索引，可以通过 `ANALYZE TABLE`、调整索引或使用 optimizer hints 处理，但要谨慎。第六，硬件和参数瓶颈。Buffer Pool 太小导致频繁读磁盘、磁盘 IOPS 不足、临时表落盘、排序缓冲区不足、连接数过高导致上下文切换等，需要结合监控调整参数或升级硬件。

## 四、参数调优与容量规划

MySQL 参数调优要基于硬件规格和业务负载，不能照搬网络模板。核心参数包括：`innodb_buffer_pool_size` 通常设置为主机内存的 50% 到 70%，确保热数据和索引尽量常驻内存；`innodb_log_file_size` 或 `innodb_redo_log_capacity` 影响写性能和恢复时间；`innodb_flush_log_at_trx_commit` 和 `sync_binlog` 影响持久性和性能；`max_connections` 要结合连接池和内存评估，过大会导致线程栈和内存压力；`tmp_table_size` 和 `max_heap_table_size` 影响内存临时表；`sort_buffer_size`、`join_buffer_size` 是会话级分配，不要盲目调大；`innodb_io_capacity` 和 `innodb_io_capacity_max` 要根据磁盘 IOPS 调整；`innodb_lock_wait_timeout` 和 `lock_wait_timeout` 要合理设置。调整参数前要记录基线，调整后观察 QPS、TPS、延迟、CPU、IO、锁等待和慢查询变化，一次只改少量参数。

容量规划方面，要监控磁盘使用率、表空间增长、binlog 增长、连接数、QPS/TPS、Buffer Pool 命中率、InnoDB 行读写、临时表、锁等待和复制延迟。对于增长快的表，提前规划归档、分区或分库分表，而不是等磁盘打满再处理。备份和恢复演练也要纳入日常，确保备份可用、恢复时间可控。

## 五、两个慢查询排查案例

案例一：某订单列表接口在业务高峰期延迟从 80 毫秒涨到 3 秒，慢日志显示一条带状态和时间条件的查询扫描行数达到数百万。查看执行计划发现优化器选择了时间索引而不是状态索引，因为按时间范围过滤后仍需要回表过滤状态，估算成本较高；同时该接口按创建时间倒序分页，排序无法利用联合索引，产生文件排序。优化方案是建立 `(status, created_at, id)` 联合索引，并改写查询按联合索引顺序分页，同时增加覆盖索引减少回表。上线后扫描行数降到几千行，延迟恢复到几十毫秒。案例二：某服务频繁报 `Lock wait timeout exceeded`，但慢日志里没有特别慢的查询。通过 `performance_schema.data_lock_waits` 找到阻塞源是一个长时间未提交的事务，它在更新一批订单后去调用外部接口，外部接口超时导致事务持有行锁数十秒，其他请求全部排队。修复方式是拆分事务边界、把远程调用移出事务、对批量更新分批提交，并增加长事务监控告警。

## 六、生产实践与面试要点

生产实践建议：统一开启慢日志并定期分析；建立 SQL 发布评审和索引评审机制；对核心 SQL 做压测和 `EXPLAIN` 检查；监控锁等待和长事务；避免大事务、大批量操作和高峰期 DDL；使用连接池并控制连接数；对报表和大查询做隔离，尽量走从库、离线库或缓存；定期更新统计信息和分析冗余索引。排查慢查询时遵循“先看整体、再看单条、先找等待、再看计划、最后调参”的顺序，避免一上来就改参数。

面试中回答慢查询调优，可以按“采集—定位—分析执行计划—排查锁和 IO—SQL 与索引优化—参数与架构优化—监控预防”展开，结合具体案例说明如何从慢日志到根因、如何验证效果。能体现系统化方法和生产风险意识，比罗列参数更有价值。

## 参考来源

- [MySQL 8.0 Reference Manual: The Slow Query Log](https://dev.mysql.com/doc/refman/8.0/en/slow-query-log.html)
- [MySQL 8.0 Reference Manual: Optimization](https://dev.mysql.com/doc/refman/8.0/en/optimization.html)
- [MySQL 8.0 Reference Manual: Performance Schema](https://dev.mysql.com/doc/refman/8.0/en/performance-schema.html)
- [Percona Toolkit Documentation](https://docs.percona.com/percona-toolkit/)
