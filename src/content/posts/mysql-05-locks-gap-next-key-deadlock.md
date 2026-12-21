---
title: "锁机制：行锁、间隙锁、临键锁与死锁分析"
published: 2024-10-25
description: "梳理 InnoDB 各类锁的加锁规则，复盘典型死锁日志与规避手段。"
tags: [MySQL]
category: "MySQL"
draft: false
---

MySQL 的锁机制既是并发控制的核心，也是线上死锁、锁等待和超时的根源。很多开发者知道 InnoDB 支持行锁而不是表锁，但不太清楚行锁具体锁什么、什么时候会加间隙锁、临键锁如何产生、为什么一条看似简单的 UPDATE 会锁住一大片范围，以及死锁日志里的 `lock_mode X locks gap before rec` 到底是什么意思。理解 InnoDB 锁的粒度和加锁规则，能够帮助我们在高并发写入场景下减少锁冲突，快速定位死锁，并设计出更合理的索引和事务边界。

## 一、锁的分类与粒度

InnoDB 的锁可以从多个维度分类。按粒度分为表级锁和行级锁：表级锁包括表锁（LOCK TABLES）、意向锁（IS、IX）、自增锁（AUTO-INC）和元数据锁（MDL）；行级锁包括记录锁（Record Lock）、间隙锁（Gap Lock）、临键锁（Next-Key Lock）和插入意向锁（Insert Intention Lock）。按模式分为共享锁（S 锁）和排他锁（X 锁），以及意向共享锁和意向排他锁。共享锁允许其他事务读但不允许写，排他锁不允许其他事务加任何锁。意向锁是表级锁，用于快速判断表中是否存在行锁，避免表锁检查时逐行扫描。

| 锁类型 | 粒度 | 作用范围 | 兼容性 | 典型触发 |
| --- | --- | --- | --- | --- |
| 表锁 | 表 | 整表 | S/S 兼容，其余冲突 | LOCK TABLES |
| 意向锁 | 表 | 标记行锁存在 | IS 与 IX 兼容 | 加行锁时自动加 |
| 记录锁 | 行 | 索引记录 | X 与任何锁冲突 | 等值命中唯一索引 |
| 间隙锁 | 范围 | 索引记录之间的间隙 | 间隙锁之间兼容 | RR 范围查询/未命中 |
| 临键锁 | 范围 | 记录 + 前面的间隙 | 与插入意向锁冲突 | RR 默认行锁算法 |
| 插入意向锁 | 行 | 插入位置 | 与间隙锁冲突 | INSERT 前申请 |

需要强调，InnoDB 的行锁是加在索引上的，而不是加在数据行本身。如果查询没有使用索引，InnoDB 可能扫描全表并对所有扫描到的记录加锁，效果接近锁表；如果使用二级索引，锁会先加在二级索引上，再根据需要回表加锁。理解“锁在索引上”这一点，是分析很多锁范围和死锁问题的关键。

## 二、记录锁、间隙锁与临键锁

记录锁锁定一条具体的索引记录；间隙锁锁定索引记录之间的开放区间，防止其他事务在区间内插入新记录；临键锁是记录锁加间隙锁的组合，锁定某个记录及其前面的间隙。InnoDB 在可重复读隔离级别下默认使用临键锁进行扫描，从而避免幻读；在读已提交隔离级别下通常只加记录锁，不加间隙锁（外键检查和唯一性检查等特殊情况除外）。

```sql
-- 假设表中 id 为主键，存在记录 5, 10, 15, 20
-- 等值命中唯一索引：只加记录锁
SELECT * FROM t WHERE id = 10 FOR UPDATE;

-- 等值未命中：在 RR 下会加间隙锁，锁住 (5, 10) 或 (10, 15)
SELECT * FROM t WHERE id = 7 FOR UPDATE;

-- 范围查询：加临键锁，锁住扫描范围及间隙
SELECT * FROM t WHERE id > 10 AND id < 20 FOR UPDATE;

-- 非唯一索引等值：锁住命中记录及相邻间隙
-- 假设 age 有普通索引，age=20 有多条记录
SELECT * FROM t WHERE age = 20 FOR UPDATE;
```

上面的例子只是简化示意，实际加锁范围还受索引结构、数据分布、查询条件和隔离级别影响。比如在 RR 下，非唯一索引的等值查询会锁住所有匹配的记录以及下一个不匹配记录前面的间隙；范围查询会锁住范围内的记录和间隙，且可能锁定到第一个不满足条件的记录为止。对于主键等值命中且记录存在的查询，通常只加记录锁，不会锁间隙。如果查询条件没有使用索引，或者索引失效，InnoDB 可能对全表扫描到的记录加锁，造成大面积锁冲突。

## 三、意向锁与插入意向锁

意向锁（Intention Lock）是表级锁，分为意向共享锁（IS）和意向排他锁（IX）。当事务需要给某行加 S 锁时，先申请表的 IS 锁；需要给某行加 X 锁时，先申请表的 IX 锁。意向锁之间大部分兼容，IS 与 IX 兼容，IX 与 IX 兼容，IS 与 IS 兼容，但意向锁与表级 S/X 锁冲突。这样，当另一个事务请求表锁时，只要检查表上的意向锁就能知道是否存在行锁冲突，而不必逐行检查。

插入意向锁（Insert Intention Lock）是一种特殊的间隙锁，表示事务准备在某间隙插入记录。多个事务可以在同一间隙持有插入意向锁，但如果该间隙已被其他事务加了间隙锁或临键锁，插入意向锁会等待。这也解释了为什么一个事务在范围内加间隙锁后，另一个事务向该范围插入数据会被阻塞。生产中出现“插入等待”时，要检查是否有范围更新或范围查询持有了临键锁。

## 四、元数据锁与自增锁

除了行锁，还有两类容易被忽略的锁。元数据锁（MDL）是在访问表时自动加的表级锁，用于保证表结构变更与数据读写不冲突。普通的 SELECT、INSERT、UPDATE、DELETE 会加 MDL 读锁，DDL 会加 MDL 写锁，读写锁互斥。如果线上有一个长事务正在查询某表，而另一个会话执行 ALTER TABLE，DDL 会等待 MDL 写锁，后续所有对该表的请求都会被阻塞在 MDL 读锁上，形成“DDL 阻塞整张表”的故障。因此执行 DDL 前要检查长事务、设置合理的锁等待超时，并尽量使用在线 DDL 或低峰执行。

自增锁（AUTO-INC Lock）用于保证自增主键分配的唯一性。在 `innodb_autoinc_lock_mode` 为 0（传统）时，自增分配需要表级锁并在语句结束后释放；为 1（连续）时，简单插入可以并发分配；为 2（交错）时，自增分配不需要表级锁，但主键可能不连续，复制时需要 row 格式或适当配置。现代 MySQL 8.0 默认使用交错模式，适合高并发插入，但业务不应依赖自增 ID 连续。

## 五、死锁分析与典型案例

死锁是指两个或多个事务互相持有对方需要的锁，并且都在等待对方释放。InnoDB 有死锁检测机制，检测到死锁后会回滚其中一个代价较小的事务，并抛出 `Deadlock found when trying to get lock; try restarting transaction`。查看死锁信息可以通过 `SHOW ENGINE INNODB STATUS` 的 `LATEST DETECTED DEADLOCK` 部分，或开启 `innodb_print_all_deadlocks` 将死锁日志写入错误日志。

死锁日志中通常会列出两个事务分别持有的锁和正在等待的锁，例如 `WAITING FOR THIS LOCK TO BE GRANTED` 和 `HOLDS THE LOCK(S)`。分析时要确定：每个事务执行了哪些 SQL、用到了哪些索引、加锁范围是什么、等待的锁属于哪个索引的哪条记录或间隙。常见死锁模式包括：不同事务以相反顺序更新同一组行；并发插入同一唯一键导致共享锁与插入意向锁冲突；范围更新加临键锁后另一个事务插入；二级索引更新导致回表加锁顺序不一致；以及 `INSERT ... ON DUPLICATE KEY UPDATE` 在高并发下的间隙锁冲突。

```sql
-- 死锁场景示例（需在会话 A/B 中依次执行）
-- 会话 A
START TRANSACTION;
UPDATE account SET balance = balance - 10 WHERE id = 1; -- 持有 id=1 记录锁
UPDATE account SET balance = balance + 10 WHERE id = 2; -- 等待 id=2 锁

-- 会话 B
START TRANSACTION;
UPDATE account SET balance = balance - 10 WHERE id = 2; -- 持有 id=2 记录锁
UPDATE account SET balance = balance + 10 WHERE id = 1; -- 等待 id=1 锁，死锁
```

避免死锁的常见方法包括：按固定顺序访问和加锁资源，例如按账户 ID 排序后依次更新；尽量缩短事务，减少持锁时间；给唯一键冲突场景加唯一索引并处理重复；避免无索引的条件更新导致大范围锁；适当降低隔离级别到 RC 以减少间隙锁；对高并发插入使用 `INSERT IGNORE` 或合理的重试；在应用层对死锁异常做有限次重试，并记录日志和指标。需要注意，死锁是并发系统的正常现象，不可能完全避免，关键是降低发生频率并在发生时能够快速恢复和定位。

## 六、生产实践与面试要点

线上排查锁问题，可以结合 `SHOW ENGINE INNODB STATUS`、`performance_schema.data_locks`、`data_lock_waits`、`information_schema.innodb_trx` 和慢查询日志，查看锁等待链、阻塞事务和执行中的 SQL；开启 `innodb_lock_wait_timeout` 合理值，避免长时间挂起；监控锁等待时间、死锁次数和长事务。面试中回答锁机制，建议按“锁分类—记录锁/间隙锁/临键锁—索引与加锁范围—意向锁/插入意向锁—MDL/自增锁—死锁分析—优化手段”展开，并强调行锁加在索引上、RR 与 RC 的差异以及死锁日志的阅读方法。

## 参考来源

- [MySQL 8.0 Reference Manual: InnoDB Locking](https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html)
- [MySQL 8.0 Reference Manual: InnoDB Deadlocks](https://dev.mysql.com/doc/refman/8.0/en/innodb-deadlocks.html)
- [MySQL 8.0 Reference Manual: Metadata Locking](https://dev.mysql.com/doc/refman/8.0/en/metadata-locking.html)
