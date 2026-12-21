---
title: "事务 ACID、MVCC 与 undo 版本链"
published: 2024-10-16
description: "从隔离级别、ReadView 到 undo 版本链，讲清 MVCC 如何实现读写不阻塞。"
tags: [MySQL]
category: "MySQL"
draft: false
---

事务是关系型数据库的基石，ACID 四个特性保证了业务操作在并发和故障下仍然可靠。但在高并发场景下，如果事务之间完全串行执行，性能会非常差；如果完全并发，又会出现脏读、不可重复读、幻读等问题。MySQL InnoDB 通过锁机制和 MVCC（多版本并发控制）在一致性和并发性能之间取得平衡。理解 MVCC 的 ReadView、undo 版本链和快照读/当前读的区别，不仅能回答面试题，也能解释线上很多“为什么查到的数据不一样”“为什么事务里看不到刚更新的值”的现象。

## 一、事务与 ACID

事务是一组不可分割的数据库操作，要么全部成功提交，要么全部失败回滚。ACID 包括原子性（Atomicity）、一致性（Consistency）、隔离性（Isolation）和持久性（Durability）。InnoDB 通过 undo log 实现原子性和回滚；通过约束、事务和业务逻辑保证一致性；通过锁和 MVCC 实现隔离性；通过 redo log 和 WAL 机制保证持久性。需要强调，数据库的一致性是“从一致状态到一致状态”的保证，很多业务层面的约束和不变量仍需要应用代码、唯一索引、外键或事务边界来维护。

| 特性 | 含义 | InnoDB 实现 |
| --- | --- | --- |
| 原子性 | 事务操作全成功或全回滚 | undo log |
| 一致性 | 事务前后数据满足约束 | 约束、事务、应用逻辑 |
| 隔离性 | 并发事务互不干扰 | 锁、MVCC |
| 持久性 | 提交后故障不丢失 | redo log、WAL、刷盘 |

## 二、隔离级别与并发问题

SQL 标准定义了四种隔离级别：读未提交（READ UNCOMMITTED）、读已提交（READ COMMITTED）、可重复读（REPEATABLE READ）和串行化（SERIALIZABLE）。不同隔离级别允许的并发异常不同：脏读是读到其他事务未提交的数据；不可重复读是同一事务内两次读取同一行结果不同；幻读是同一事务内两次范围查询返回的记录集合不同。MySQL InnoDB 默认隔离级别是可重复读（RR），并通过 MVCC 和 next-key lock 在很大程度上避免了幻读；读已提交（RC）是很多互联网公司更常用的隔离级别，因为它的锁范围更小、并发度更高，但需要接受不可重复读，并在业务上处理相应问题。

| 隔离级别 | 脏读 | 不可重复读 | 幻读 | 加锁读 | 典型使用 |
| --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 可能 | 可能 | 可能 | 否 | 几乎不用 |
| READ COMMITTED | 避免 | 可能 | 可能 | 否 | 互联网业务常用 |
| REPEATABLE READ | 避免 | 避免 | InnoDB 基本避免 | 否 | MySQL 默认 |
| SERIALIZABLE | 避免 | 避免 | 避免 | 是 | 强一致低频场景 |

需要注意，普通 SELECT 是快照读，通过 MVCC 实现一致性读，不加锁；而 `SELECT ... FOR UPDATE`、`SELECT ... LOCK IN SHARE MODE`、UPDATE、DELETE 等是当前读，会加锁并读取最新已提交版本。很多并发问题来源于混淆了快照读和当前读：例如在一个 RR 事务里先普通 SELECT 检查库存，再执行 UPDATE 扣减库存，如果 UPDATE 发现库存不足或条件不满足，需要检查影响行数；而如果只是先 SELECT 再在应用层判断，其他事务可能已经修改了数据。

## 三、MVCC 与隐藏字段

MVCC 的核心思想是为每一行保存多个版本，让读操作读取符合其可见性规则的版本，从而避免读写互相阻塞。InnoDB 在每行记录中维护两个隐藏字段：`DB_TRX_ID` 记录最近修改该行的事务 ID，`DB_ROLL_PTR` 指向 undo log 中的上一个版本，此外还有 `DB_ROW_ID`（没有主键时生成）。每次更新或删除都会写入 undo log，形成一条按事务版本串联的版本链。旧版本是否保留取决于是否还有事务需要读取它们，当没有事务需要时，purge 线程会清理 undo 记录。

```text
某行记录的版本链（简化）：
最新记录 (trx_id=105, roll_ptr -> undo)
    -> undo 版本 (trx_id=103, roll_ptr -> undo)
        -> undo 版本 (trx_id=100, roll_ptr -> undo)
            -> 初始插入版本 (trx_id=90)
ReadView 根据 trx_id 与 m_ids、low_limit_id、up_limit_id 判断可见性
```

## 四、ReadView 与可见性规则

ReadView 是事务在执行快照读时生成的一致性视图，包含当前活跃事务 ID 列表 `m_ids`、最小活跃事务 ID `up_limit_id`、下一个将分配的事务 ID `low_limit_id`，以及创建该 ReadView 的事务自身 ID `creator_trx_id`。读取一行记录时，InnoDB 根据记录的 `DB_TRX_ID` 判断该版本是否可见：如果 `trx_id` 等于当前事务 ID，说明是自己修改的，可见；如果 `trx_id` 小于 `up_limit_id`，说明该事务在 ReadView 创建前已提交，可见；如果 `trx_id` 大于等于 `low_limit_id`，说明该事务在 ReadView 创建后开始，不可见；如果 `trx_id` 在两者之间，需要查看 `m_ids` 是否包含它，若包含说明当时该事务未提交，不可见，否则可见。不可见时沿 `roll_ptr` 沿着 undo 版本链找到更早的版本继续判断，直到找到可见版本或没有更多版本。

RC 和 RR 的关键区别在于 ReadView 的创建时机：RC 在每次快照读时都会创建新的 ReadView，因此能看到其他事务在两次读之间提交的修改，即不可重复读；RR 在事务第一次快照读时创建 ReadView，并在整个事务期间复用，因此多次读取看到相同的快照版本。这解释了为什么在 RR 事务里长时间不提交会导致 undo 链变长、旧版本无法被 purge，占用大量 undo 空间；一个长事务可能拖慢整个实例的清理和性能。应用上应尽量避免长事务，把事务控制在必要的数据库操作范围内，不要在事务中执行远程调用、文件操作或等待用户输入。

## 五、undo、当前读与幻读

undo log 分为 insert undo 和 update undo。插入操作的回滚只需要删除新记录；更新和删除操作需要记录旧版本并在回滚时恢复。undo 日志不仅用于事务回滚，也用于 MVCC 读取旧版本。purge 线程会定期清理不再需要的 undo 记录和过期版本，但如果有长事务持有旧的 ReadView，这些旧版本就无法清理。因此监控长事务和 undo 空间非常重要，可以通过 `information_schema.innodb_trx` 查看运行中的事务，通过 `SHOW ENGINE INNODB STATUS` 查看历史事务和锁等待。

```sql
-- 查看当前运行事务
SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id, trx_query
FROM information_schema.innodb_trx
ORDER BY trx_started;

-- 会话 A（RR）开启事务做快照读
START TRANSACTION;
SELECT stock FROM products WHERE id = 1;

-- 会话 B 更新并提交
UPDATE products SET stock = stock - 1 WHERE id = 1;
COMMIT;

-- 会话 A 再次普通 SELECT 仍看到旧值（快照读）；FOR UPDATE 看到新值（当前读）
```

幻读方面，RR 下的快照读通过 ReadView 保证同一事务内普通 SELECT 看到一致的结果集，不会出现新插入行；但当前读（如 `SELECT ... FOR UPDATE`）可能看到其他事务新提交的行。InnoDB 通过 next-key lock（记录锁加间隙锁）在当前读时锁定索引范围，阻止范围内插入，从而在 RR 下避免幻读。RC 下没有间隙锁，幻读更容易出现，需要业务通过唯一约束或锁表/分布式锁处理。理解快照读与当前读的区别，是理解 MySQL 并发行为的关键。

## 六、生产实践与面试要点

生产建议：尽量使用 RC 隔离级别时明确评估不可重复读的影响；RR 下避免长事务和事务内混用快照读与当前读；给业务唯一性加唯一索引；扣库存等操作使用原子 UPDATE 并检查影响行数，或使用 `SELECT ... FOR UPDATE` 加锁；避免在事务中等待外部 IO；监控长事务、undo 空间和锁等待。排查“同一事务两次查询结果不同”时，先确认隔离级别、是否是快照读、期间是否有当前读或自己事务内的修改；排查“读写不阻塞”时，理解 MVCC 只对普通 SELECT 生效，写写冲突仍会加锁。

面试中回答 MVCC，可以按“隐藏字段—undo 版本链—ReadView—可见性判断—RC/RR 差异—当前读与幻读”展开，最好能画出版本链和判断流程，并说明长事务对 undo purge 的影响。最后补充事务 ACID 与日志的关系，展示对 InnoDB 事务实现的整体理解。

## 七、几个常见误区

第一个误区是认为 MVCC 让所有读写都不加锁。实际上 MVCC 只服务于普通 SELECT 的快照读，写操作之间、写与当前读之间仍然需要行锁，两个事务更新同一行会发生锁等待或死锁。第二个误区是把可重复读等同于永远读到同一个值。自己的事务内修改对其他表或当前读是可见的，且如果事务中执行了当前读，再执行普通 SELECT 仍按快照读规则返回，二者可能不一致，业务上要明确使用哪种读法。第三个误区是忽略事务的提交时机，把查询和更新分散在多个事务里，导致并发下出现超卖或状态覆盖。第四个误区是在 RR 下使用普通的“先查后改”而不加锁，认为事务隔离级别能自动保证业务不变量，实际上并发事务仍可能看到旧值并写出错误结果。正确做法是根据业务语义选择原子更新、悲观锁、乐观锁或唯一约束，并通过压测验证并发正确性。第五个误区是在事务内调用远程服务或等待用户操作，导致长事务和 undo 膨胀。理解这些边界，才能真正用好 MySQL 的事务与 MVCC。

## 参考来源

- [MySQL 8.0 Reference Manual: InnoDB Multi-Versioning](https://dev.mysql.com/doc/refman/8.0/en/innodb-multi-versioning.html)
- [MySQL 8.0 Reference Manual: Transaction Isolation Levels](https://dev.mysql.com/doc/refman/8.0/en/innodb-transaction-isolation-levels.html)
- [MySQL 8.0 Reference Manual: InnoDB Undo Logs](https://dev.mysql.com/doc/refman/8.0/en/innodb-undo-logs.html)
