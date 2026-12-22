---
title: "去中心化秒杀：分库分表与库存分桶的落地实践"
published: 2024-09-29
description: "以分库分表和库存分桶实现秒杀下单去中心化，讲清目标、编排、缓存扣减、ShardingSphere配置与压测验证。"
tags: ["秒杀", "高并发", "分库分表", "分桶", "ShardingSphere"]
category: "秒杀"
draft: false
---
## 从单点瓶颈到去中心化
当秒杀流量进入数十万级甚至更高规模，仅靠限流和异步队列已经很难从容应对。限流阈值过高会影响用户体验，而把希望寄托在异步队列上时，数据库又会成为新的瓶颈。单机数据库再强，也扛不住持续放大的流量洪峰。本文要讨论的，就是用分库分表加库存分桶实现下单三部曲中的第三种方案，让系统并发能力获得一次质的提升。![图 01](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-01.png)
> 阅读提示：本文篇幅较长且配图较多，可在浏览器中右键新窗口查看高清大图，或在 IDE 中查看图片脚本及预览；也可以安装 Smart TOC 插件获得可拖拽目录阅读体验，源码下载请参考第五章节。

## 目标与方案
### 七个目标
前两种方案分别面向常规限流并发和异步队列下单：前者适合小型秒杀，瓶颈在中间件与数据库；后者适合中型秒杀，瓶颈集中在数据库。因此，分库分表方案首先要解决数据库性能问题，细分下来有七个目标：

1. 按秒杀品或商户对库存进行分库，当前系统尚未引入商户概念，先按秒杀品分库；
2. 在按秒杀品分库之后，再按秒杀品对库存进行分表；
3. 订单侧同步支持分库分表，按秒杀品进行订单分表；
4. 按秒杀品对库存进行分桶，分库分表解决多场活动并发，分桶解决单场活动并发；
5. 根据分库和分桶配套缓存方案，为每个分桶设置前置缓存桶；
6. 缓存层保持弱一致性，数据库层保持强一致性，由数据库兜底最终一致性；
7. 新方案兼容此前的常规限流方案和异步队列方案，并支持自由切换，尽量避免对既有系统设计造成冲击。

### 分库分表与分桶的分工
分库分表解决的是平台级多场秒杀活动的并发能力，例如支持上千场活动同时进行；分桶解决的是单场活动的并发能力，例如同一活动支持百万级并发下单。

数据库层使用三个库实现读写分离与并发写入：默认主库保存以读为主的数据，如秒杀活动、秒杀品和系统配置；两个分库存放以写为主的数据，如下单数据和库存扣减数据，用来分摊数据库压力。这里只使用两个分库和三个分表，实际场景可以按需要灵活调整。分片键设计要遵循一个原则：同一个用户的一次事务，相关操作应尽量路由到同一个库，以降低跨库事务带来的额外负担。![图 02](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-02.png)

分桶是在分库分表基础上对库存做的进一步拆分。运营配置库存总量和分桶数量，例如 10000 个库存分配到 10 个桶，每个桶约 1000 个。用户请求下单时，根据用户 ID 对分桶数量取模，选择目标分桶。图中用户取模后命中 #6 号分桶，随后对 #6 号桶的缓存做库存预扣，再进入数据库 #6 号分桶完成最终扣减。

既然已经分库分表，为什么还要做缓存分桶？原因是缓存同样需要去中心化。Redis 单机可以抗住约 10 万并发，但面对百万级并发，单点缓存也会成为瓶颈。缓存的分桶逻辑必须与数据库保持一致，才能把热点库存打散到多个独立桶中。![图 03](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-03.png)

分桶还会带来库存调整问题：原先 10 万库存要改成 12 万或 9 万，临时新增 1000 库存，或者扣减 1000 退给厂家，大促前还要扩容分桶。系统因此需要支持分桶的收缩和膨胀，让库存与分桶能够灵活、实时调整。难点在于，高并发下调整数据无异于在飞行中更换引擎。![图 04](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-04.png)

## 源码设计：把分桶做成可插拔能力
### 核心模型
实际模型涉及下单接口、下单实现、分桶库存扣减和缓存等多个对象。为了突出主线，这里隐藏部分模型，只保留关键角色。值得注意的是，NormalPlaceOrderService 这样的常规下单入口会调用分桶核心，因为系统对代码做了重构，把可复用模型抽象为接口，不同方案通过接口替换实现。

核心模型包括：BucketsAPPService，分桶核心应用服务，是运营侧分桶管理的入口；BucketsArrangementService，分桶编排核心服务，负责分桶创建、收缩和扩容；BucketsDomainService，分桶领域服务；Bucket，分桶模型，定义分桶的核心属性。![图 05](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-05.png)

### 分桶编排流程
分桶编排由运营侧发起，整体时序图如下，图中省略了非核心流程。红色表示前置事务控制，绿色表示不存在分桶数据时的处理逻辑，蓝色表示已存在历史数据时的处理逻辑。![图 06](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-06.png)

编排过程中有几个必须关注的点：

- 编排流程只由运营侧操作，执行前必须鉴权；
- 编排前先暂停分桶服务，把分桶服务置为维护状态，此时用户无法下单；
- 暂停分桶服务必须使用独立事务手动提交，确保继续执行前维护状态已经落库；
- 分桶时区分全量与增量：全量表示传入库存总量作为最终总量重新计算分桶，增量表示把传入库存累加到已有库存后重新计算；
- 还要区分有无历史分桶数据：已有分桶数据时先做库存回收再统一分配，没有历史数据时直接创建新的分桶集；
- 分桶保存到数据库后，同步数据库到缓存，每个分桶都有一份独立缓存；
- 分桶过程中出现任何异常都应抛出，以触发事务回滚；
- 无论分桶成功或失败，最后都要重新打开分桶服务，取消维护状态，否则秒杀品将无法售卖。

### 编排代码骨架
核心编排逻辑可以抽象成下面的骨架。代码省略了日志与部分参数校验，但保留了暂停服务、手动提交事务、历史分桶判断、全量/增量分支和恢复服务等关键步骤：

```java
@Transactional
public void arrangeStockBuckets(Long itemId, Integer stocksAmount, Integer bucketsQuantity, Integer mode) {
    // 1. 暂停分桶服务，并用独立事务手动提交
    TransactionStatus tx = dataSourceTransactionManager.getTransaction(transactionDefinition);
    bucketsDomainService.suspendBuckets(itemId);
    dataSourceTransactionManager.commit(tx);

    // 2. 读取历史分桶，决定全量或增量
    List<Bucket> buckets = bucketsDomainService.getBucketsByItem(itemId);
    if (buckets.isEmpty()) {
        initStockBuckets(itemId, stocksAmount, bucketsQuantity);
        return;
    }
    if (ArrangementMode.isTotalAmountMode(mode)) {
        arrangeStockBucketsBasedTotalMode(itemId, stocksAmount, bucketsQuantity, buckets);
    }
    if (ArrangementMode.isIncrementalAmountMode(mode)) {
        rearrangeStockBucketsBasedIncrementalMode(itemId, stocksAmount, bucketsQuantity, buckets);
    }
    // 3. finally 中释放锁并恢复分桶服务
}
```

构建分桶集合时，主桶的 serialNo 为 0，其余桶按平均值分配，最后一个桶吸收不能整除的余数；每个桶都设置状态为 ENABLED。提交分桶数据后，把各桶可用库存写入 `getBucketAvailableStocksCacheKey(itemId, serialNo)` 对应的缓存，同时把分桶数量写入 `getItemStockBucketsQuantityCacheKey(itemId)`，供后续取模路由使用。全量模式会先回收分桶库存到主桶，再按新的总量重算；增量模式则把增量叠加到可用库存，并校验可用库存不能小于 0。

运营入口由 BucketsStockController 暴露，主要提供 `POST /items/{itemId}/buckets` 编排分桶和 `GET /items/{itemId}/buckets` 获取分桶数据，内部经 BucketsAPPService 完成鉴权与编排调用。

### 下单链路适配
下单流程的整体结构与此前方案一致，前置校验和下单逻辑基本复用，唯一关键差异在库存扣减部分。第三套方案通过实现 ItemStockCacheService 接口接入原有流程，使分桶能力具备可插拔的扩展性。![图 07](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-07.png)

扣减库存时，首先根据用户 ID 取模路由到目标分桶。分桶数量在创建分桶时已经保存到缓存，代码中还会用本地缓存做短时间缓冲，例如桶可用库存本地缓存约 100 毫秒过期，桶数量本地缓存约 10 秒过期。![图 08](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-08.png)

分桶扣减需要特别注意以下分支：

- 根据用户 ID 路由对应分桶，分桶数量来自缓存；
- 当前分桶不存在时直接返回失败；
- 当前库存处于维护中时直接返回失败；
- 当前正在做分桶库存校准对齐时直接返回失败；
- 被路由的分桶没有可用库存时直接返回。

这里还有一个现实问题：不同分桶被路由到的流量并不完全均匀，可能出现 #1 桶无库存而 #2 桶仍有库存。可选思路有三种：一是设计库存借用机制，某桶不足时从其他桶借库存；二是主桶和分桶预留冗余库存，分桶不足时向主桶申请；三是允许不同用户看到不同库存余量，所路由分桶没有库存时直接展示无库存。系统选择了第三种，因为它简单有效，优先保证服务端数据一致性和极致性能，只在少数情况下影响少数用户的无对比感知体验。若确实出现部分桶未售罄，可以通过人工收缩分桶，把未售库存回收到一个桶里。前两种方案会让库存流转和分桶管理复杂很多，为了部分用户数据的绝对正确而大幅增加复杂度，需要慎重权衡。

预扣库存仍然使用 Lua 脚本保证原子性，核心判断如下：

```lua
-- KEYS[1]：目标桶可用库存；KEYS[2]：维护标记；KEYS[3]：校准标记
if redis.call('exists', KEYS[1]) == 0 then return -996 end
if redis.call('exists', KEYS[2]) == 1 then return -998 end
if redis.call('exists', KEYS[3]) == 1 then return -997 end
local stocks = tonumber(redis.call('get', KEYS[1]))
local qty = tonumber(ARGV[1])
if stocks < qty then return -1 end
redis.call('incrby', KEYS[1], 0 - qty)
return 1
```

返回码分别对应分桶库存不存在、库存维护中、库存校准中、库存不足和扣减成功。分桶实现通过 `place_order_type=buckets` 条件加载，并通过 `matchIfMissing=true` 让缺省配置也能生效，从而与既有方案平滑切换。

### 查询与数据视角
用户侧的分桶库存查询仍然基于分桶进行，流程相对简单，这里不再展开全部代码。![图 09](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-09.png)运营侧查看秒杀品库存时的视角与用户侧不同：运营需要看的不是某个分桶，而是所有分桶的数据，因此会获取全部分桶并计算可用库存总量。相关入口已经在分桶编排部分展示。![图 10](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-10.png)

## 配置与初始化
### 数据库脚本
分库分表脚本放在源码根目录的 `enviroment` 中：`flash_sale_init` 是主库脚本，`flash_sale_init_sharding_0` 和 `flash_sale_init_sharding_1` 是分库分表脚本，脚本中已经包含相关权限配置。执行时可通过 `docker-compose-elk.yml` 或 `docker-compose.yml` 重新构建 MySQL 容器并启动。![图 11](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-11.png)

### ShardingSphere 依赖与配置
分库分表中间件使用 ShardingSphere，引入依赖示例如下：

```xml
<dependency>
  <groupId>org.apache.shardingsphere</groupId>
  <artifactId>sharding-jdbc-spring-boot-starter</artifactId>
  <version>4.1.1</version>
</dependency>
```

同时引入 commons-dbcp2 和 commons-pool2，版本为 2.9.0。配置上新增独立的 `application-sharding.properties`，并删除原有数据源配置。该文件主要描述默认数据库、分库和分表规则，字段含义比较直观。![图 12](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-12.png)

## 压测验证
### Postman 功能验证
Postman 测试 API 与配置已经更新到源码的 `postman` 目录，导入后可以看到新增的分桶库存测试脚本，可验证分桶编排和分桶数据获取。调用接口前，需要先通过其他目录下的脚本创建活动与秒杀品并上线。![图 13](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-13.png)

接口返回的关键数据如下：总库存 120，总可用库存 120，共 5 个分桶。

| serialNo | totalStocksAmount | availableStocksAmount |
| --- | --- | --- |
| 0 | 120 | 24 |
| 1 | 24 | 24 |
| 2 | 24 | 24 |
| 3 | 24 | 24 |
| 4 | 24 | 24 |

### JMeter 压测
压测使用一个上线秒杀品：秒杀品 ID 为 3，库存 120，用户 ID 为 1001；分库规则为 `ds$->{item_id % 2}`，分表规则为 `flash_bucket_${item_id % 3}` 和 `flash_order_${item_id % 3}`。

压测目标包括：完成 120 个下单，所有库存全部售出且无超卖；按照分库规则，库存和订单应路由到 #1 号分库；按照分表规则，库存和订单应路由到 #0 号分表；全程无错误发生。

压测命令示例如下：

```shell
jmeter -n -t flash-sale-pressure-test-place-order.jmx -l order.jtl -e -o report
```

执行时并发数为 100。报告显示共 1741 次请求，错误数为 0，成功率 100%。![图 14](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-14.png)

### 数据一致性分析
先看 MySQL 数据：期望路由到 #1 号库的 #0 表，实际结果符合预期，下单数量为 120。![图 15](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-15.png)接着查看分桶数据：秒杀品总库存 120，可用库存为 0，各分桶可用库存均为 0，说明库存已按预期售罄。ELK 报表也显示成功创建 120 份订单，下单最高 QPS 为 100。![图 16](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-16.png)最后查看缓存与错误监控，正常情况下 ERROR 级别日志应为 0，本次压测中未发现错误。![图 17](/images/juejin/seckill/juejin-seckill-13-sharding-bucketing-seckill-17.png)

## 小结
分库分表和库存分桶是大型秒杀中的重器。本文先说明为什么需要去中心化，再给出分库分表与分桶的分工，随后落到分桶模型、编排流程、下单扣减、查询视角、ShardingSphere 配置和压测验证。分库分表提升的是多场活动并发的平台能力，分桶提升的是单场活动的写入并发能力，两者叠加，才能把数据库和缓存的热点同时打散。

架构设计终究是平衡的艺术，很难有放之四海而皆准的完美方案。核心原则是优先保证数据的最终一致性和系统性能，不为了非核心体验过度增加复杂度；用户体验或其他非核心问题，则可以在成本可控的前提下做必要取舍。行业内大型秒杀的思路大体也是限流、异步、去中心化及其组合，再配合机器资源和中间件调优。秒杀下单三部曲至此告一段落，三种方案都不是开箱即用的模板，更像是一种思路：杀鸡可以不用牛刀，但牛刀在手，心中会更从容。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
