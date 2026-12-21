---
title: "redo log、undo log、binlog 与两阶段提交、崩溃恢复"
published: 2024-11-05
description: "讲透三种日志的职责、两阶段提交流程以及崩溃恢复与主从一致性。"
tags: [MySQL]
category: "MySQL"
draft: false
---

MySQL 的日志体系是事务持久性、原子性和主从复制的基础。很多开发者知道“redo log 保证崩溃恢复、undo log 保证回滚、binlog 用于主从复制”，但说不清为什么需要 redo log 和 binlog 两份日志、什么是两阶段提交、崩溃发生在不同阶段会怎样恢复、为什么 binlog 格式会影响主从一致性。本文从 WAL 机制讲起，逐一拆解 redo log、undo log 和 binlog 的作用与写入流程，重点分析两阶段提交和崩溃恢复，并讨论生产中的配置与排查要点。

## 一、WAL 与三种日志的职责

数据库写入如果每次都要随机写磁盘数据页，性能会非常差。InnoDB 采用 WAL（Write-Ahead Logging）机制：修改数据时先顺序写入 redo log 并更新内存中的 Buffer Pool 页，再在合适时机异步刷脏页到磁盘。这样既保证了持久性（事务提交前 redo log 已落盘或满足刷盘策略），又减少了随机 IO。redo log 是 InnoDB 存储引擎层的物理日志，记录“在某个数据页上做了什么修改”；undo log 是逻辑日志，记录修改前的数据或反向操作，用于事务回滚和 MVCC 读取旧版本；binlog 是 MySQL Server 层的逻辑日志，记录所有更改数据的 SQL 或行变更，用于主从复制、备份恢复和审计。

| 日志 | 层次 | 类型 | 写入方式 | 主要用途 |
| --- | --- | --- | --- | --- |
| redo log | InnoDB 引擎层 | 物理日志 | 顺序写，循环写 | 崩溃恢复、持久性 |
| undo log | InnoDB 引擎层 | 逻辑日志 | 写入 undo 表空间 | 事务回滚、MVCC |
| binlog | Server 层 | 逻辑日志 | 追加写，按文件轮转 | 主从复制、备份、审计 |

redo log 由多个固定大小的文件组成，循环写入，通过 write pos 和 checkpoint 指针管理：write pos 是当前写入位置，checkpoint 是已刷盘、可以覆盖的位置，两者之间的空间用于缓冲未刷盘的 redo。如果写入过快导致 write pos 追上 checkpoint，数据库会阻塞写操作并推进 checkpoint，表现为写压力大时出现卡顿。`innodb_redo_log_capacity`（MySQL 8.0.30 之后）或 `innodb_log_file_size` 与 `innodb_log_files_in_group` 决定 redo 容量，容量过小会导致频繁 checkpoint 和写阻塞，容量过大则可能增加恢复时间和磁盘占用。

## 二、redo log 的写入与刷盘

事务执行过程中，修改操作先写 redo log buffer，在事务提交时根据 `innodb_flush_log_at_trx_commit` 参数决定是否刷盘：值为 1 表示每次提交都调用 fsync 刷盘，最安全但代价最高；值为 2 表示每次提交写入操作系统缓存但不 fsync，数据库崩溃不丢但操作系统崩溃可能丢；值为 0 表示每秒刷新，性能和安全性折中但可能丢失一秒数据。生产环境对数据可靠性要求高的业务通常设置为 1，这也是很多金融、交易系统的标准配置；如果设置为 0 或 2，必须明确可接受的数据丢失风险。

redo log 的写入还涉及 group commit（组提交）：多个并发事务的提交请求可以合并为一次 fsync，减少磁盘同步次数，从而在保证持久性的同时提升并发写入吞吐。组提交分为 flush、sync、commit 三个阶段，配合 binlog 的两阶段提交。理解组提交有助于解释为什么高并发写入时吞吐并不完全随事务数线性下降，也能帮助定位某些提交延迟抖动。

## 三、undo log 与 purge

undo log 在每次 INSERT、UPDATE、DELETE 时写入，记录旧版本数据或删除标记。事务回滚时，InnoDB 按照 undo 记录反向执行恢复；MVCC 快照读时，根据 ReadView 沿 undo 版本链查找可见版本。undo log 也存放在 undo 表空间中，可以自动扩展或截断。InnoDB 有 purge 线程负责清理不再需要的 undo 记录和历史版本，但如果存在长事务持有旧 ReadView，就需要保留对应版本的 undo，导致 undo 空间膨胀。长事务不仅占用连接和锁，还会使 undo 无法回收，因此生产上要监控长事务并设置 `innodb_undo_tablespaces`、`innodb_undo_log_truncate` 等参数，避免 undo 表空间无限增长。

undo log 与 redo log 的配合也很关键：对 undo 页的修改同样会产生 redo log，以保证崩溃后 undo 结构也一致。崩溃恢复时，InnoDB 会先重做 redo log 中已提交和未提交的修改，再根据 undo 信息回滚未提交事务，最终恢复到一致状态。

## 四、binlog 与两阶段提交

binlog 由 Server 层写入，记录数据库的逻辑变更。它有三种格式：STATEMENT 记录原始 SQL，文件小但某些函数和不确定语句可能导致主从不一致；ROW 记录行变更，最安全、主从一致性好，但日志量大；MIXED 混合使用。MySQL 8.0 默认使用 ROW 格式，并推荐使用 ROW 加 `binlog_row_image=FULL` 或 `MINIMAL` 根据需求选择。binlog 的刷盘策略由 `sync_binlog` 控制：0 表示由操作系统决定，1 表示每次提交刷盘，N 表示每 N 次提交刷盘。为了保证主从可靠性和崩溃恢复，生产通常配置 `sync_binlog=1`。

因为 redo log 和 binlog 是两套独立的日志系统，必须保证两者在崩溃恢复和主从复制时的一致性，这就引出了两阶段提交（2PC）：

```text
事务提交的两阶段提交（简化）：
1. 写入 redo log buffer，redo log 进入 prepare 状态并刷盘（取决于配置）
2. 写入 binlog 并刷盘
3. 提交事务，redo log 写入 commit 标记
   崩溃发生在 1 之后、2 之前：事务未提交，恢复时回滚
   崩溃发生在 2 之后、3 之前：事务需恢复，binlog 完整则提交
```

再详细一些：B+ 树等修改先写 redo log，事务提交前 InnoDB 将 redo log 置为 prepare 状态；随后 Server 层写 binlog；最后 InnoDB 将 redo log 写入 commit 状态，事务完成。如果崩溃发生在 prepare 之后、binlog 写入之前，恢复时该事务的 redo 虽然存在但 binlog 不完整，InnoDB 会回滚该事务；如果崩溃发生在 binlog 写入之后、commit 之前，恢复时会检查 binlog 中的事务是否完整，完整则提交，不完整则回滚。这样保证了主库和从库对事务的取舍一致，避免主库提交了而 binlog 没传到从库导致数据不一致。

```sql
-- 查看日志与提交相关配置
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
SHOW VARIABLES LIKE 'sync_binlog';
SHOW VARIABLES LIKE 'binlog_format';
SHOW VARIABLES LIKE 'log_bin';
SHOW BINARY LOGS;

-- 查看当前正在写入的 binlog 文件和位置
SHOW MASTER STATUS;
```

## 五、崩溃恢复流程

InnoDB 崩溃恢复大致分为两个阶段：重做（redo）和回滚（undo）。重做阶段从 checkpoint 位置开始，依次应用 redo log 中的记录，恢复 Buffer Pool 页到崩溃前的状态；对于未提交的事务，redo 中也会记录其修改，恢复时需要根据 undo 回滚。恢复过程中会判断事务是否已经写入 binlog 和是否在 prepare/commit 状态，确保主从一致。崩溃恢复的时间取决于 redo log 中未 checkpoint 的数据量，如果 redo 容量过大且 checkpoint 不频繁，恢复时间可能很长，影响启动和故障切换。

影响崩溃恢复的参数包括 `innodb_fast_shutdown`（0 表示慢速关闭，会把所有脏页刷盘并做完整清理；1 表示快速关闭；2 表示不刷脏页直接关闭，类似崩溃），以及 redo log 大小和 checkpoint 频率。生产环境在计划维护时可以使用慢速关闭保证数据页干净，缩短下次启动恢复时间；但在异常宕机时，恢复时间主要由 redo 量决定，需要纳入高可用切换时间评估。

## 六、生产实践与常见问题

生产实践方面，第一，保证 `innodb_flush_log_at_trx_commit=1` 和 `sync_binlog=1`（或明确评估风险后调整），这是数据不丢的基础；第二，合理设置 redo 容量，避免频繁写阻塞和过长恢复；第三，使用 ROW 格式 binlog，避免 STATEMENT 模式下的主从不一致；第四，监控 binlog 文件大小和磁盘空间，配置 `expire_logs_days` 或 `binlog_expire_logs_seconds` 定期清理，避免磁盘写满导致写入失败；第五，备份策略要结合全量备份和 binlog 增量恢复，定期演练恢复流程；第六，关注长事务、undo 空间和 purge 延迟，避免 MVCC 版本链膨胀；第七，主从切换和故障恢复时要检查日志完整性，防止数据丢失。

常见误区包括：认为 redo log 和 binlog 可以只保留一个；把 `innodb_flush_log_at_trx_commit` 设置为 0 来提升性能却忽视丢数据风险与业务后果；不理解两阶段提交就随意关闭 binlog；忽略 group commit 和刷盘参数对延迟的影响；不监控 binlog 磁盘占用导致磁盘打满。面试中回答三种日志，建议先说清各自层次、类型和用途，再讲两阶段提交流程及崩溃恢复的两种分支，最后补充关键参数和生产注意事项，展示完整的知识链路和线上排障意识，让面试官看到你不仅理解原理，也清楚生产环境的取舍。

## 参考来源

- [MySQL 8.0 Reference Manual: InnoDB Redo Log](https://dev.mysql.com/doc/refman/8.0/en/innodb-redo-log.html)
- [MySQL 8.0 Reference Manual: The Binary Log](https://dev.mysql.com/doc/refman/8.0/en/binary-log.html)
- [MySQL 8.0 Reference Manual: InnoDB Undo Logs](https://dev.mysql.com/doc/refman/8.0/en/innodb-undo-logs.html)
- [MySQL 8.0 Reference Manual: InnoDB Recovery](https://dev.mysql.com/doc/refman/8.0/en/innodb-recovery.html)
