---
title: "同步下单：高并发控制与库存扣减的工程落地"
published: 2024-06-30
description: "从库存设计四原则出发，梳理数据库、缓存、分库分表三类扣减方案的取舍，并拆解秒杀订单域、下单/取消链路与基于 Redis 缓存的库存预热、扣减、恢复与查询实现。"
tags: ["秒杀", "高并发", "库存扣减", "Redis", "分布式锁"]
category: "秒杀"
draft: false
---
前面几章聊完了活动与秒杀品管理，也把“读”这条链路用缓存铺平了。这一章要面对的，是秒杀里真正决定成败的另一半——库存，以及围绕库存的扣减动作。读缓存可以做得再快，只要写的这一侧不收敛，系统依然会在开抢的第一秒倒下。

## 一、库存设计的四条底线

在动手写任何一行扣库存的代码之前，先把原则摆清楚，后面所有设计决策都能回头对照：

- **渠道隔离**：秒杀库存要与正常售卖渠道物理或逻辑上分开。既避免大促流量把日常售卖的资源挤占掉，也方便按人群、按投放力度做精细化的库存运营——不同渠道能看到不同的可售数量。
- **防超卖**：超卖在业务侧意味着资损，在技术侧则直接宣告架构失败。原价 999 的商品卖 599，明明只有 100 件却成交了一万笔，随之而来的是客诉、退款与口碑崩塌。
- **防重复扣减**：比超卖更隐蔽的坑。库存一万件却只有十个人成单，库存还在却显示售罄，活动没做起来，前期推广的钱全打了水漂。这类问题往往不是业务逻辑写错，而是重试或异常恢复时把同一个扣减执行了两遍。
- **高性能**：前面章节优化的是读，这一章要优化的是写。同样一万笔订单，每秒落 300 单和每秒落 3000 单，用户的体感是两个完全不同的产品。

## 二、常见的库存扣减方案横向对比

行业里能落地的方案大致三类，先把它们排在一起看，才能对自家方案心中有数。

| 方案 | 实现复杂度 | 适用并发量级 | 主要风险 |
| --- | --- | --- | --- |
| 基于数据库 | 低 | 写并发 300 以下、库存量小的场景 | 写入瓶颈，锁竞争剧烈 |
| 基于缓存 | 中 | 写并发约 1000 | 缓存数据可能丢失，需要额外做持久化保障（如 LevelDB 一类），实现复杂度更高 |
| 分库分表 | 高 | 数千及以上的写并发 | 拆分与扩容成本高，一致性治理复杂 |

数据库方案的好处是语义天然可靠，但前提是把大流量拦在数据库之外，让它处在低并发区间。缓存方案速度快，可一旦选择了 Redis 这类缓存，就必须正面回答“数据丢了怎么办”这个问题。分库分表的思路很朴素：单机每秒扛 300 次更新，10 台就是 3000 次——代价是复杂度和实现成本显著抬升，并发不高时不建议上。

扣减发生的时机，同样有三种取舍：

- **下单扣库存**：链路最短、最简单、吞吐最好，缺点是容易被恶意下单，活动刚开始库存就可能被脚本刷空。
- **支付扣库存**：能过滤掉无效下单，最终占住库存的都是真实成交，但无法约束下单人数，用户得在支付时二次确认库存，体验打折。
- **下单预扣 + 超时释放**：折中方案。正常用户的直觉是“抢到即得到”，恶意占位的库存则随订单超时自动归还。

FlashSale 的选择是：整体采用**数据库 + 缓存**的组合方案，让缓存兜住高并发的第一道流量，数据库负责最终一致性；扣减时机上选择**下单扣库存**，因为秒杀对链路长度极度敏感，而恶意下单交给安全风控去识别与屏蔽。

## 三、订单域的设计

![图 01](/images/juejin/seckill/juejin-seckill-08-flash-sale-stock-deduction-sync-order-01.png)

**秒杀订单**是业务向用户出具的产品确认凭据。它的领域模型字段可以这样理解：

| 字段 | 通用命名 | 说明 |
| --- | --- | --- |
| 订单 ID | orderId | 由业务规则生成，**不推荐自增 ID**，容易暴露业务量；FlashSale 默认提供雪花算法生成规则 |
| 秒杀品 ID | itemId | 当前订单对应的秒杀品 |
| 秒杀品标题 | itemTitle | 标题可能频繁变动，故下单时冗余一份快照 |
| 秒杀价 | flashPrice | 下单时刻的成交价 |
| 活动 ID | activityId | 虽然能通过 itemId 反查，但商品归属的活动会变化，因此单独记录 |
| 秒杀品数量 | quantity | 下单数量 |
| 总金额 | totalAmount | 秒杀价 × 数量；真实业务中还需叠加优惠券与其他折扣 |
| 订单状态 | status | 创建、取消等 |
| 订单创建时间 | createTime | 下单时间戳 |

现有实现只支持单品下单；若要支持一次提交多件商品，可以通过主子订单的方式扩展。

订单域的**领域服务**包括四类：下单（核心）、按用户查询订单、按订单 ID 查详情、按订单 ID 取消订单——能否取消成功取决于具体规则。**领域事件**则在下单成功后对外通知，订阅者据此做后续处理。

![图 02](/images/juejin/seckill/juejin-seckill-08-flash-sale-stock-deduction-sync-order-02.png)

## 四、同步下单的主链路

下单的核心编排落在应用层，入口是 `DefaultFlashOrderAppService`（各类下单模式的统一入口），同步下单的具体实现是 `NormalPlaceOrderService`。整条链路里有几个必须守住的关键点：

- 前置校验要分层：账号是否有效；风控是否命中（机器、黄牛、黑名单、行为异常）；活动侧规则、秒杀品侧规则、订单侧规则（是否重复下单、是否超出总量限制）逐层放行。
- 用户下单时必须先拿到锁，防止抖动导致重复提交。
- 校验通过后确认库存是否可用。
- 链路中**任何环节失败都要触发事务回滚并归还库存**。

![图 03](/images/juejin/seckill/juejin-seckill-08-flash-sale-stock-deduction-sync-order-03.png)

应用层的实现如下，注意它把“缓存预扣”和“数据库正式扣减”分成了两步：

```java
@Override
public PlaceOrderResult doPlaceOrder(Long userId, FlashPlaceOrderCommand placeOrderCommand) {
    // 1. 参数校验
    if (userId == null || placeOrderCommand == null || !placeOrderCommand.validateParams()) {
        throw new BizException(INVALID_PARAMS);
    }
    // 2. 活动维度规则校验
    if (!flashActivityAppService.isAllowPlaceOrderOrNot(placeOrderCommand.getActivityId())) {
        return PlaceOrderResult.failed(PLACE_ORDER_FAILED);
    }
    // 3. 秒杀品维度规则校验
    if (!flashItemAppService.isAllowPlaceOrderOrNot(placeOrderCommand.getItemId())) {
        return PlaceOrderResult.failed(PLACE_ORDER_FAILED);
    }
    // 4. 读取秒杀品，装配订单快照字段
    AppSimpleResult<FlashItemDTO> flashItemResult = flashItemAppService.getFlashItem(placeOrderCommand.getItemId());
    if (!flashItemResult.isSuccess() || flashItemResult.getData() == null) {
        return PlaceOrderResult.failed(ITEM_NOT_FOUND);
    }
    FlashItemDTO flashItem = flashItemResult.getData();
    Long orderId = orderNoGenerateService.generateOrderNo(new OrderNoGenerateContext());
    FlashOrder flashOrderToPlace = toDomain(placeOrderCommand);
    flashOrderToPlace.setItemTitle(flashItem.getItemTitle());
    flashOrderToPlace.setFlashPrice(flashItem.getFlashPrice());
    flashOrderToPlace.setUserId(userId);
    flashOrderToPlace.setId(orderId);

    StockDeduction stockDeduction = new StockDeduction()
            .setItemId(placeOrderCommand.getItemId())
            .setQuantity(placeOrderCommand.getQuantity())
            .setUserId(userId);

    boolean preDecreaseStockSuccess = false;
    try {
        // 5. 先扣缓存库存：挡掉绝大多数无效请求
        preDecreaseStockSuccess = itemStockCacheService.decreaseItemStock(stockDeduction);
        if (!preDecreaseStockSuccess) {
            return PlaceOrderResult.failed(PLACE_ORDER_FAILED.getErrCode(), PLACE_ORDER_FAILED.getErrDesc());
        }
        // 6. 再扣数据库库存：真正的最终一致性
        boolean decreaseStockSuccess = stockDeductionDomainService.decreaseItemStock(stockDeduction);
        if (!decreaseStockSuccess) {
            return PlaceOrderResult.failed(PLACE_ORDER_FAILED.getErrCode(), PLACE_ORDER_FAILED.getErrDesc());
        }
        // 7. 落订单
        boolean placeOrderSuccess = flashOrderDomainService.placeOrder(userId, flashOrderToPlace);
        if (!placeOrderSuccess) {
            throw new BizException(PLACE_ORDER_FAILED.getErrDesc());
        }
    } catch (Exception e) {
        // 缓存侧已预扣，必须归还；这一步失败只打日志，因为后面要抛异常触发回滚
        if (preDecreaseStockSuccess) {
            boolean recoverStockSuccess = itemStockCacheService.increaseItemStock(stockDeduction);
            if (!recoverStockSuccess) {
                logger.error("placeOrder|预扣库存恢复失败|{}, {}", userId, JSON.toJSONString(placeOrderCommand), e);
            }
        }
        throw new BizException(PLACE_ORDER_FAILED.getErrDesc());
    }
    return PlaceOrderResult.ok(orderId);
}
```

这里有一个容易被忽略的细节：前置校验失败是直接 `return failed`，而库存恢复失败却选择 `throw`。原因在于只有抛出异常，才能让外层事务标记为回滚，避免出现“库存没还但订单已经落库”的不一致态。

领域层的下单则只关心订单自身的创建与事件发布：

```java
@Override
public boolean placeOrder(Long userId, FlashOrder flashOrder) {
    if (flashOrder == null || !flashOrder.validateParamsForCreate()) {
        throw new DomainException(PARAMS_INVALID);
    }
    flashOrder.setStatus(FlashOrderStatus.CREATED.getCode());
    boolean saveSuccess = flashOrderRepository.save(flashOrder);
    if (saveSuccess) {
        // 订单创建成功即发布领域事件，供下游订阅处理
        FlashOrderEvent flashOrderEvent = new FlashOrderEvent();
        flashOrderEvent.setEventType(FlashOrderEventType.CREATED);
        domainEventPublisher.publish(flashOrderEvent);
    }
    return saveSuccess;
}
```

### 取消订单：下单的镜像操作

下单时动过的数据，取消时必须一一还回去：订单状态、数据库库存、缓存库存。核心约束有三条：取消动作同样要先拿锁，防止抖动造成重复取消；过程分三步——置订单为取消、恢复数据库库存、恢复缓存库存；任一步失败都要抛异常回滚事务。

![图 04](/images/juejin/seckill/juejin-seckill-08-flash-sale-stock-deduction-sync-order-04.png)

```java
@Override
@Transactional
public AppResult cancelOrder(Long userId, Long orderId) {
    if (userId == null || orderId == null) {
        throw new BizException(INVALID_PARAMS);
    }
    FlashOrder flashOrder = flashOrderDomainService.getOrder(userId, orderId);
    if (flashOrder == null) {
        throw new BizException(ORDER_NOT_FOUND);
    }
    // 第一步：订单置为取消
    if (!flashOrderDomainService.cancelOrder(userId, orderId)) {
        return AppResult.buildFailure(ORDER_CANCEL_FAILED);
    }
    StockDeduction stockDeduction = new StockDeduction()
            .setItemId(flashOrder.getItemId())
            .setQuantity(flashOrder.getQuantity());
    // 第二步：恢复数据库库存
    if (!stockDeductionDomainService.increaseItemStock(stockDeduction)) {
        throw new BizException(ORDER_CANCEL_FAILED);
    }
    // 第三步：恢复缓存库存
    if (!itemStockCacheService.increaseItemStock(stockDeduction)) {
        throw new BizException(ORDER_CANCEL_FAILED);
    }
    return AppResult.buildSuccess();
}
```

## 五、库存缓存模型的设计与实现

在这套组合方案里，**数据库负责最终一致性**，缓存放到数据库前面，承担两类职责：一是对外提供准实时的可用库存读取，让详情页、列表页的请求完全不触达数据库；二是下单前的库存基本校验，缓存里已经没货就直接拒绝，避免大量请求涌到数据库去抢同一把更新锁。

![图 05](/images/juejin/seckill/juejin-seckill-08-flash-sale-stock-deduction-sync-order-05.png)

模型的核心接口是 `ItemStockCache`，对外暴露库存初始化、扣减、恢复与查询四类能力；结果模型同样是 `ItemStockCache`，含三个语义字段：

- `exist`：缓存是否存在，不存在时需要回分布式缓存拉取；
- `availableStock`：当前可用库存，数值上可能滞后于数据库；
- `later`：库存正在更新中，提示调用方稍后重试。

### （一）预热与初始化

秒杀品在活动开始前把库存提前写入缓存，这个过程叫预热，拆开看是“调度”与“写缓存”两步。

调度侧为了控制整体复杂度，没有引入分布式调度系统，直接用 Spring 的 `@Scheduled`，再借 SchedulerLock 解决多实例部署时的调度冲突——只有抢到名为 `warmUpFlashItemTask` 的锁才执行任务，锁信息落在 MySQL 的 `shedlock` 表中（建表语句已随 docker-compose 初始化）。任务会捞出数据库中尚未预热的秒杀品，逐个预热，成功后把 `stockWarmUp` 标志位翻成 1：

```java
@Scheduled(cron = "*/5 * * * * ?")
@BetaTrace
public void warmUpFlashItemTask() {
    PagesQueryCondition pagesQueryCondition = new PagesQueryCondition();
    pagesQueryCondition.setStockWarmUp(0); // 只捞未预热的秒杀品
    PageResult<FlashItem> pageResult = flashItemDomainService.getFlashItems(pagesQueryCondition);
    pageResult.getData().forEach(flashItem -> {
        boolean initSuccess = itemStockCacheService.alignItemStocks(flashItem.getId());
        if (!initSuccess) {
            return; // 本次失败，等下一次调度
        }
        flashItem.setStockWarmUp(1); // 预热完成，回写状态避免重复处理
        flashItemDomainService.publishFlashItem(flashItem);
    });
}
```

真正写缓存的是 `alignItemStocks`，有几个要点：校验秒杀品与库存值是否存在；通过第二个 KEY 作为初始化锁，避免并发重复初始化；未抢到锁就终止本次预热，交给下次调度；用 RedisTemplate 执行 LUA 脚本并根据返回值判断结果；**缓存的有效期必须设置得足够长**，避免活动进行中 key 过期导致库存凭空“消失”。

```java
@Override
public boolean alignItemStocks(Long itemId) {
    if (itemId == null) {
        return false;
    }
    try {
        FlashItem flashItem = flashItemDomainService.getFlashItem(itemId);
        if (flashItem == null || flashItem.getInitialStock() == null) {
            return false;
        }
        // KEYS[1] 为库存值，KEYS[2] 为初始化中的标记位（充当锁）
        List<String> keys = Lists.newArrayList(getItemStocksCacheKey(itemId), getItemStocksCacheAlignKey(itemId));
        DefaultRedisScript<Long> redisScript = new DefaultRedisScript<>(INIT_OR_ALIGN_ITEM_STOCK_LUA, Long.class);
        Long result = redisCacheService.getRedisTemplate().execute(redisScript, keys, flashItem.getAvailableStock());
        if (result == null) {
            return false;
        }
        if (result == -997) { // 已有人在校准中，本次放弃但不视为失败
            return true;
        }
        return result == 1;
    } catch (Exception e) {
        logger.error("alignItemStocks|秒杀品库存校准错误|{}", itemId, e);
        return false;
    }
}
```

为什么非要用 LUA？因为库存操作必须保证**原子性**。Redis 执行 LUA 脚本期间不会插入其他命令，读-判断-写在脚本内是一次性完成的。`NormalStockCacheService` 一共维护三个脚本：初始化、扣减、恢复，均在类加载时以 `static` 块初始化。

```java
static {
    INIT_OR_ALIGN_ITEM_STOCK_LUA = "if (redis.call('exists', KEYS[2]) == 1) then" +
        "    return -997;" +                                  // 已有实例在校准中
        "end;" +
        "redis.call('set', KEYS[2] , 1);" +                    // 上锁
        "local stockNumber = tonumber(ARGV[1]);" +
        "redis.call('set', KEYS[1] , stockNumber);" +          // 写入初始库存
        "redis.call('del', KEYS[2]);" +                        // 解锁
        "return 1";
}
```

### （二）库存扣减：缓存侧只是“预扣”

必须先明确语义：缓存里的扣减是**预扣**，不是终局。预扣成功意味着数据库里大概率还有货，请求可以放行去数据库争抢；预扣失败意味着库存已经见底，此时连数据库都不必去，直接拒绝即可。

```java
@Override
public boolean decreaseItemStock(StockDeduction stockDeduction) {
    if (stockDeduction == null || !stockDeduction.validate()) {
        return false;
    }
    try {
        List<String> keys = Lists.newArrayList(
                getItemStocksCacheKey(stockDeduction.getItemId()),
                getItemStocksCacheAlignKey(stockDeduction.getItemId()));
        DefaultRedisScript<Long> redisScript = new DefaultRedisScript<>(DECREASE_ITEM_STOCK_LUA, Long.class);
        Long result = null;
        long startTime = System.currentTimeMillis();
        // 若正在校准，最多自旋 1.5 秒，避免请求被无限挂住
        while ((result == null || result == IN_STOCK_ALIGNING) && (System.currentTimeMillis() - startTime) < 1500) {
            result = redisCacheService.getRedisTemplate().execute(redisScript, keys, stockDeduction.getQuantity());
            if (result == null) {
                return false;
            }
            if (result == IN_STOCK_ALIGNING) {
                Thread.sleep(20); // 稍等再试
                continue;
            }
            if (result == -1 || result == -2 || result == -3) {
                return false; // 未预热 / 异常 / 库存不足
            }
            if (result == 1) {
                return true; // 预扣成功
            }
        }
    } catch (Exception e) {
        logger.error("decreaseItemStock|库存扣减失败", e);
        return false;
    }
    return false;
}
```

扣减脚本的返回码含义需要与 Java 侧严格对齐：

```java
static {
    DECREASE_ITEM_STOCK_LUA = "if (redis.call('exists', KEYS[2]) == 1) then" +
        "    return -9;" +                                       // 正在校准，稍后再试
        "end;" +
        "if (redis.call('exists', KEYS[1]) == 1) then" +
        "    local stock = tonumber(redis.call('get', KEYS[1]));" +
        "    local num = tonumber(ARGV[1]);" +
        "    if (stock < num) then" +
        "        return -3" +                                    // 库存不足
        "    end;" +
        "    if (stock >= num) then" +
        "        redis.call('incrby', KEYS[1], 0 - num);" +        // 原子扣减
        "        return 1" +                                     // 扣减成功
        "    end;" +
        "    return -2;" +                                      // 其他异常
        "end;" +
        "return -1;";                                           // 库存未预热
}
```

缓存只做了预扣，真正的扣减落在数据库上，SQL 长这样：

```xml
<update id="decreaseItemStock" parameterType="com.actionworks.flashsale.persistence.model.FlashItemDO">
    UPDATE flash_item
    SET modified_time = now(),
        available_stock = available_stock - #{quantity}
    where id = #{itemId} and available_stock <![CDATA[ >= ]]> #{quantity}
</update>
```

这条 SQL 写法直观，但只要你对高并发稍有经验，就会发现它**不幂等**：业务侧不严谨的重试、或者底层中间件的重试，都可能把同一次的扣减执行两遍，直接踩中前面立下的“防重复扣减”原则。有两种改法：

一是用“**设置库存**”取代“扣库存”，把新库存值在外层算好再写入，配合版本号做乐观锁，语句本身即天然幂等：

```xml
<update id="decreaseItemStock" parameterType="com.actionworks.flashsale.persistence.model.FlashItemDO">
    UPDATE flash_item
    SET modified_time = now(),
        available_stock = #{newAvailableStock},
        stock_version = #{newStockVersion}
    where id = #{itemId} and stock_version = #{oldStockVersion}
</update>
```

二是用 **CAS**：把扣减前的值作为条件带入，只有当前值与预期一致才允许更新，本质上是一种无锁更新：

```xml
<update id="decreaseItemStock" parameterType="com.actionworks.flashsale.persistence.model.FlashItemDO">
    UPDATE flash_item
    SET modified_time = now(),
        available_stock = available_stock - #{quantity}
    where id = #{itemId} and available_stock = #{oldAvailableStock}
</update>
```

两种方式都能治重复扣减，代价是服务端代码复杂度明显上升——这也是为什么方案取舍要结合并发量级：并发不高时，简单方案够用；并发上来了，这点复杂度是必须付的保险费。

### （三）库存恢复

取消订单或下单失败时走恢复路径，缓存与数据库两侧都要归还，逻辑要点是：库存数据不存在时直接拒绝恢复（避免凭空造出库存）；用 LUA 执行；以脚本返回值判定成败。

```java
@Override
public boolean increaseItemStock(StockDeduction stockDeduction) {
    if (stockDeduction == null || !stockDeduction.validate()) {
        return false;
    }
    try {
        List<String> keys = Lists.newArrayList(
                getItemStocksCacheKey(stockDeduction.getItemId()),
                getItemStocksCacheAlignKey(stockDeduction.getItemId()));
        DefaultRedisScript<Long> redisScript = new DefaultRedisScript<>(INCREASE_ITEM_STOCK_LUA, Long.class);
        Long result = null;
        long startTime = System.currentTimeMillis();
        while ((result == null || result == IN_STOCK_ALIGNING) && (System.currentTimeMillis() - startTime) < 1500) {
            result = redisCacheService.getRedisTemplate().execute(redisScript, keys, stockDeduction.getQuantity());
            if (result == null) {
                return false;
            }
            if (result == IN_STOCK_ALIGNING) {
                Thread.sleep(20);
                continue;
            }
            if (result == -1) {
                return false; // 缓存中不存在该库存，拒绝恢复
            }
            if (result == 1) {
                return true;
            }
        }
    } catch (Exception e) {
        logger.error("increaseItemStock|库存增加失败", e);
        return false;
    }
    return false;
}
```

```java
static {
    INCREASE_ITEM_STOCK_LUA = "if (redis.call('exists', KEYS[2]) == 1) then" +
        "    return -9;" +                                   // 校准中
        "end;" +
        "if (redis.call('exists', KEYS[1]) == 1) then" +
        "    local num = tonumber(ARGV[1]);" +
        "    redis.call('incrby', KEYS[1] , num);" +           // 原子归还
        "    return 1;" +
        "end;" +
        "return -1;";                                      // 库存未预热，不恢复
}
```

数据库侧的恢复语句与扣减对称，并且 `where` 条件里加了上限约束，防止恢复后库存超过初始值：

```xml
<update id="increaseItemStock" parameterType="com.actionworks.flashsale.persistence.model.FlashItemDO">
    UPDATE flash_item
    SET modified_time = now(),
        available_stock = available_stock + #{quantity}
    where id = #{itemId} and available_stock <![CDATA[ <= ]]> initial_stock
</update>
```

### （四）库存查询：本地缓存兜住热点

秒杀品详情页、列表页都要查可用库存，这类请求绝不该打到数据库。查询采用两级结构：先读本地缓存（Guava Cache，10 秒过期），命中直接返回；未命中再回分布式缓存拉取，并顺手回填本地。本地缓存短暂的不一致是可以接受的，换来的是热点商品的查询几乎不产生任何远程调用。

```java
private final static Cache<Long, ItemStockCache> itemStockLocalCache = CacheBuilder.newBuilder()
        .initialCapacity(10)
        .concurrencyLevel(5)
        .expireAfterWrite(10, TimeUnit.SECONDS) // 本地缓存短过期，容忍秒级延迟
        .build();

@Override
public ItemStockCache getAvailableItemStock(Long itemId) {
    ItemStockCache itemStockCache = itemStockLocalCache.getIfPresent(itemId);
    if (itemStockCache != null) {
        return itemStockCache;
    }
    // 本地未命中，回分布式缓存拉取后回填
    Integer availableStock = distributedCacheService.getObject(getItemStockKey(itemId), Integer.class);
    itemStockCache = new ItemStockCache().with(availableStock);
    itemStockLocalCache.put(itemId, itemStockCache);
    return itemStockCache;
}

private String getItemStockKey(Long itemId) {
    return ITEM_STOCK_KEY + itemId;
}
```

## 小结

这一章把秒杀里最烫手的那块讲完了：库存设计的四条底线，三类扣减方案的横向取舍，订单域的模型与事件，以及 `StockCacheService` 从预热、预扣、恢复直到查询的完整实现。三个 LUA 脚本构成了缓存侧的原子性基石，而数据库侧那条“看起来没问题的 UPDATE”则提醒我们：幂等不是可选项，而是高并发下必须提前设计进去的属性。

需要强调的是，库存扣减没有放之四海而皆准的方案。写并发在 300 以下，单数据库足以胜任；到 1000 左右，数据库加缓存的组合仍然稳健；一旦上千甚至数千，分库分表几乎是唯一出路。评估任何一套库存方案，都要回到它面对的业务目标与流量上下文里去看。每一次重新审视，往往都能发现新的隐患，也能获得新的理解。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
