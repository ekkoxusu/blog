---
title: "索引优化、执行计划、覆盖索引与索引失效"
published: 2024-10-02
description: "结合 EXPLAIN 字段与真实 SQL，总结索引设计原则和失效场景。"
tags: [MySQL]
category: "MySQL"
draft: false
---

索引优化是后端开发中投入产出比最高的数据库技能之一。一条走了全表扫描的 SQL，在数据量小时几乎感觉不到问题，随着表增长到几百万、几千万行，延迟会从几毫秒涨到几秒，甚至拖垮连接池和主库。很多团队直到线上告警才开始看执行计划，临时加索引或者改写 SQL。实际上，索引设计应该从查询模式出发，结合执行计划、数据分布和业务增长预期进行规划。本文系统讲解 EXPLAIN 的关键字段、覆盖索引与索引条件下推、常见的索引失效场景和优化步骤，帮助你建立可复用的索引优化方法。

## 一、EXPLAIN 怎么看

`EXPLAIN` 用于展示优化器选择的执行计划，MySQL 8.0 的 `EXPLAIN ANALYZE` 还会实际执行并显示每个步骤的实际耗时和行数。理解执行计划，首先要看访问类型 `type`：`const` 表示通过主键或唯一索引等值匹配到最多一行；`eq_ref` 表示多表连接中通过唯一索引匹配一行；`ref` 表示通过非唯一索引等值匹配多行；`range` 表示索引范围扫描；`index` 表示全索引扫描；`ALL` 表示全表扫描。通常性能从好到差是 `system > const > eq_ref > ref > range > index > ALL`，但也不能只看 type，还要结合 `rows`、`filtered`、`Extra` 和实际数据量判断。

| 字段 | 含义 | 关注点 |
| --- | --- | --- |
| id | 查询编号 | 复杂查询的执行顺序 |
| select_type | 查询类型 | SIMPLE、SUBQUERY、DERIVED 等 |
| table | 表名或别名 | 连接顺序 |
| type | 访问类型 | 是否出现 ALL 或 index |
| possible_keys | 可能使用的索引 | 候选索引是否合理 |
| key | 实际使用的索引 | 是否选错索引 |
| key_len | 使用的索引长度 | 联合索引用了几列 |
| ref | 索引比较对象 | 常量、列或函数 |
| rows | 预估扫描行数 | 是否远大于返回行数 |
| filtered | 过滤后剩余比例 | 过滤条件是否有效 |
| Extra | 额外信息 | filesort、temporary、index condition 等 |

`Extra` 中的信息尤为重要：`Using index` 表示覆盖索引，不需要回表；`Using where` 表示在 Server 层过滤；`Using index condition` 表示索引条件下推（ICP），在存储引擎层先过滤索引列再回表；`Using filesort` 表示需要额外排序，没有利用索引顺序；`Using temporary` 表示使用临时表，常见于 GROUP BY、DISTINCT 或 UNION；`Using join buffer` 表示连接没有使用索引，使用了 join buffer。看到 `Using filesort` 和 `Using temporary` 不一定意味着必须优化，但如果 SQL 在热路径上且扫描行数大，就需要重点分析。

## 二、覆盖索引与索引条件下推

覆盖索引是查询所需的所有列都包含在索引中，执行计划通常显示 `Using index`，不需要回表。覆盖索引能显著减少随机 IO，尤其是在二级索引查询中。设计覆盖索引时，要把 WHERE、ORDER BY、GROUP BY 中使用的列以及 SELECT 中需要的列包含进去，但不要无脑把大量字段加入索引，因为索引过宽会增加存储、降低缓存命中率并加重写入维护成本。

```sql
-- 假设有联合索引 idx_status_created(status, created_at, amount)
-- 下面的查询可以只扫描二级索引，无需回表
EXPLAIN SELECT status, created_at, amount
FROM orders
WHERE status = 'PAID' AND created_at >= '2024-01-01'
ORDER BY created_at;

-- 如果只查 id，二级索引叶子本身带有主键，也可以覆盖
EXPLAIN SELECT id FROM orders WHERE status = 'PAID';
```

索引条件下推（Index Condition Pushdown，ICP）是 MySQL 5.6 引入的优化：对于无法完全用索引条件过滤的 WHERE 子句，存储引擎可以在读取索引记录时先用索引列做过滤，只把满足条件的记录回表，从而减少回表次数。执行计划中表现为 `Using index condition`。ICP 适用于二级索引，且 WHERE 条件中涉及索引列但不满足最左前缀或范围之后的条件。例如联合索引 `(name, age)`，查询 `WHERE name LIKE '张%' AND age = 20`，在 MySQL 5.6 之前需要把所有 name 匹配的索引记录回表再过滤 age，有了 ICP 后可以在索引层先过滤 age。但如果 age 字段本身不在索引中，就无法下推。

## 三、索引失效的常见场景

第一，在索引列上使用函数或表达式，例如 `WHERE YEAR(created_at) = 2024`、`WHERE amount + 1 > 100`。函数计算改变了索引列的值，优化器无法使用索引的有序性，通常改为范围条件 `created_at >= '2024-01-01' AND created_at < '2025-01-01'` 或使用生成列索引。第二，隐式类型转换。如果 `user_id` 是 varchar，而查询写成 `WHERE user_id = 1001`，MySQL 会把列值转换为数字进行比较，相当于对列应用函数，导致索引失效；反之，varchar 列传字符串给数字列时也要注意类型匹配。第三，前导模糊查询 `LIKE '%keyword'` 无法使用 B+ 树索引，但 `LIKE 'keyword%'` 可以使用；如果业务需要全文检索，应使用全文索引或外部搜索引擎。

第四，违反最左前缀原则。联合索引 `(a, b, c)` 无法高效支持只查 `b`、`c` 或 `b AND c` 的查询，除非优化器选择全索引扫描。第五，OR 条件中部分列没有索引，可能导致整体全表扫描；可以改为 UNION 或确保每个分支都能走索引。第六，使用 `NOT IN`、`!=`、`IS NOT NULL` 等否定条件时，优化器可能因为选择性估算而选择全表扫描，具体要看数据分布。第七，范围查询之后的联合索引列无法用于索引定位，只能用于 ICP 或覆盖索引。第八，统计信息过期或数据分布倾斜导致优化器估算错误，可以使用 `ANALYZE TABLE` 更新统计信息，必要时用 `FORCE INDEX` 或 `USE INDEX` 临时验证，但不建议长期依赖强制索引。

## 四、排序、分组与分页优化

`ORDER BY` 如果能够利用索引的有序性，就可以避免 `Using filesort`。例如查询 `WHERE status = 'PAID' ORDER BY created_at DESC`，如果索引是 `(status, created_at)`，则可以直接按索引顺序读取。如果排序方向与索引方向不一致，或者联合排序列的顺序不匹配，可能需要额外排序。MySQL 8.0 支持降序索引，可以显式指定 `DESC`。对于 `GROUP BY`，如果分组列有合适的索引，也可以避免临时表和额外排序；但需要注意 `GROUP BY` 的隐式排序在 MySQL 8.0 已经取消，需要显式 `ORDER BY`。

分页查询的性能问题也很常见。`LIMIT 100000, 20` 需要扫描并丢弃前 100000 行，越往后越慢。优化方式包括：使用游标分页，记录上一页最后的主键或排序键，查询 `WHERE id > last_id ORDER BY id LIMIT 20`；使用覆盖索引先查出主键，再回表关联；限制最大页数；对导出类需求走离线任务或专门的数据导出接口，避免在在线库上深分页。

```sql
-- 深分页优化：先用覆盖索引查出主键，再回表
SELECT o.*
FROM orders o
JOIN (
    SELECT id FROM orders
    WHERE status = 'PAID'
    ORDER BY created_at DESC
    LIMIT 100000, 20
) t ON o.id = t.id;

-- 游标分页：适合顺序遍历
SELECT id, created_at, amount
FROM orders
WHERE status = 'PAID' AND id > ?
ORDER BY id
LIMIT 20;
```

## 五、索引优化流程与生产实践

优化一条 SQL 的完整流程建议是：第一，通过慢查询日志、APM 或监控找到问题 SQL；第二，使用 `EXPLAIN` 和 `EXPLAIN ANALYZE` 查看执行计划、扫描行数、实际耗时和 Extra 信息；第三，分析 WHERE、JOIN、ORDER BY、GROUP BY 的列和选择性，判断是否有合适索引、是否发生隐式转换或函数操作；第四，考虑覆盖索引、联合索引列顺序、SQL 改写、分页方式或业务拆分；第五，在预发或从库验证效果，对比扫描行数、IO 和延迟；第六，上线后观察，避免新增索引影响写入性能。需要强调的是，优化器不是万能的，它可能因为统计信息、数据分布或成本模型选错索引，但也不应随意使用 `FORCE INDEX` 掩盖问题，应该从数据分布和查询模式上找原因。

## 六、几个容易忽略的细节

第一，索引的选择性不是唯一标准。一个字段选择性很高，但如果查询条件总是与其他字段一起出现，联合索引可能比单列索引更有效。第二，联合索引的列顺序要结合等值、范围、排序和分组综合判断，不能简单按区分度从高到低排列。第三，冗余索引会增加写入成本，例如已经有 `(a, b)` 索引时，单独再建 `(a)` 索引通常是冗余的，但 `(b, a)` 是否冗余要看具体查询。第四，索引统计信息不是实时更新的，大表频繁变更后应关注 `mysql.innodb_table_stats` 和 `mysql.innodb_index_stats`，必要时执行 `ANALYZE TABLE`。第五，`EXPLAIN` 的 `rows` 是估算值，可能与实际扫描行数差距很大，复杂查询应使用 `EXPLAIN ANALYZE` 或开启 optimizer trace 查看成本计算过程。第六，优化 SQL 时要关注应用层的访问模式，批量查询、缓存、读写分离和分页策略往往比单个索引调整收益更大。

## 七、面试要点小结

面试中常问索引失效场景、最左前缀、覆盖索引、ICP、执行计划字段和优化步骤。回答时不要只罗列结论，要结合 B+ 树的有序性解释为什么，例如函数导致无法利用索引顺序、范围查询后列无法精确定位。能结合实际 SQL 说明如何通过 EXPLAIN 和 EXPLAIN ANALYZE 验证，并提到排序、分页、索引维护成本等工程考虑，会让回答更有深度。

## 参考来源

- [MySQL 8.0 Reference Manual: EXPLAIN Statement](https://dev.mysql.com/doc/refman/8.0/en/explain.html)
- [MySQL 8.0 Reference Manual: Optimization and Indexes](https://dev.mysql.com/doc/refman/8.0/en/optimization-indexes.html)
- [MySQL 8.0 Reference Manual: Index Condition Pushdown Optimization](https://dev.mysql.com/doc/refman/8.0/en/index-condition-pushdown-optimization.html)
