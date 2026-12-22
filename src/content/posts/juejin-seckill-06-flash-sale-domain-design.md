---
title: "秒杀系统的地基：活动与秒杀品的领域设计"
published: 2024-05-25
description: "从用例出发梳理秒杀活动与秒杀品的领域模型、分层代码、数据库与 RESTful 接口设计，并讲清库存预热与倒计时时钟的服务端控制思路。"
tags: ["秒杀", "高并发", "领域驱动设计", "秒杀系统", "系统设计"]
category: "秒杀"
draft: false
---
前面几节把 FlashSale 的环境搭起来并跑通了基本链路，接下来进入关键模块的拆解。第一个要啃的硬骨头，是秒杀活动和秒杀品——它们不是两个普通实体，而是整个高并发场景里所有读写压力的落点。

这一节会沿着「用例 → 领域 → 代码分层 → 数据库 → 接口 → 预热与时钟」的顺序展开，每一步都尽量交代清楚「为什么这么设计」，而不只是「代码长什么样」。

> **阅读提示**
> 文中配图较多，建议在浏览器中新窗口打开查看高清图，或直接在 IDE 中预览图片脚本；源码下载方式见第五章节。

## 一、先把用例边界圈出来

设计之前先问一句：这套东西到底要给谁用、用来干什么？FlashSale 中抽取出的核心用例如下。

**运营侧**

- 发布活动
- 秒杀活动上下架管理
- 发布秒杀品
- 秒杀品上下架管理

**用户侧**

- 查看已上线的活动列表
- 查看活动详情
- 查看活动下的秒杀品列表
- 查看秒杀品详情

![图 01](/images/juejin/seckill/juejin-seckill-06-flash-sale-domain-design-01.png)

这些当然不是全量用例。真实系统里还会有上下架审核流程、规则配置中心等等，但它们属于「业务复杂度」的范畴，而本系统要解决的是「并发复杂度」。把边界划在这里，是为了让后面的模型足够聚焦。

## 二、领域设计：把通用语言钉死

领域设计定义了秒杀活动和秒杀品的模型、领域服务与领域事件。有一条纪律必须强调：**这里定义的通用语言就是全系统的指导语言，同一个概念不允许出现第二个名字**。

数据库字段叫 `available_stock`，DTO 里叫 `availableStock`，领域模型里还是 `availableStock`——不要中途冒出 `remainCount`、`leftNum` 之类的变体。命名一乱，后面排查问题时就要靠人肉翻译。

同时，领域模型和领域服务要尽量抽象、稳定：它们面向领域本身定义，不会因为某个用例的增删而跟着抖动。

### （一）秒杀活动：承载秒杀品的容器

秒杀活动是秒杀品的载体，一个活动下可以挂多个秒杀品，多个活动也可以并存。

| 概念 | 通用名称 | 说明 |
| --- | --- | --- |
| 活动名称 | `activityName` | 例如「圣诞节限时秒杀」 |
| 开始/结束时间 | `startTime` / `endTime` | 用户只能在这个时间窗内下单，下单时会再校验一次 |
| 活动状态 | `status` | 发布、上线、下线；只有上线状态才对 C 端透出，也只有上线状态才允许下单 |
| 活动描述 | `activityDesc` | 可选，支持较丰富的图文内容 |

配套的**领域服务**包括：发布活动（发布后不对 C 端透出）、上线活动（透出给用户）、下线活动（C 端不可见，且不再接收新的秒杀订单）、活动查询与获取（运营侧看全量，用户侧只看已上线）、活动下单条件检查（按配置的规则做下单前置校验）。

**领域事件**有两个：活动上线、活动下线。一旦状态发生跃迁，就抛出对应事件，通知订阅者做后续处理，例如刷新缓存、调整调度任务。

![图 02](/images/juejin/seckill/juejin-seckill-06-flash-sale-domain-design-02.png)

### （二）秒杀品：库存与价格的核心载体

秒杀品指的是可以上架售卖或预定的商品及其他物品，它**不能脱离活动独立存在**。

| 概念 | 通用名称 | 说明 |
| --- | --- | --- |
| 所属活动 | `activityId` | 必填，秒杀品必须挂靠在某个活动下 |
| 主标题/副标题 | `itemTitle` / `itemSubTitle` | 副标题可选，用于补充主标题 |
| 初始库存 | `initialStock` | 秒杀品的原始库存，活动期间恒定不变 |
| 可用库存 | `availableStock` | 初始值与初始库存一致，下单时在此字段上扣减；**它是全程变化最频繁、并发冲突最集中的字段** |
| 原价 | `originalPrice` | 其他渠道的售卖价，活动期内不变，只用于展示 |
| 秒杀价 | `flashPrice` | 实际参与价格计算的价格，可能与原价不同 |
| 开始/结束时间 | `startTime` / `endTime` | 系统时间落在区间内才算「活动中」，超出后不再接收下单 |
| 状态 | `status` | 发布、上线、下线；只有上线状态才透出并接收下单 |

**领域服务**相对更重一些：

- 发布、上线、下线秒杀品：与活动类似，但上线后才对用户侧透出；
- 获取秒杀品及列表：运营侧与用户侧共用能力，用户侧只能看到已上线的活动与秒杀品；
- 库存扣减：下单时执行，扣减失败则事务回滚；
- 库存恢复：取消订单等场景触发，只有恢复成功，后续动作才被认定为成功，否则回滚；
- 秒杀品下单条件检查：按配置规则做前置校验，比如「同一用户只能下单一次」，重复下单直接拒绝。

**领域事件**同样包括上线与下线两个。

![图 03](/images/juejin/seckill/juejin-seckill-06-flash-sale-domain-design-03.png)

## 三、代码分层：让每一层只做自己的事

FlashSale 的工程分为四层：`flash-sale-controller`、`flash-sale-app`、`flash-sale-domain`、`flash-sale-infrastructure`，各层职责在前序章节已有说明。这里重点说「边界纪律」。

代码按**限界上下文**组织，各模块保持纯粹：

- 对象不跨层裸传。`FlashItemPublishRequest` 只在 Controller 层出现，要往下传就转成 `FlashItemPublishCommand`；
- 缓存处理、事件处理、调度等「技术性动作」严格收敛在应用层，不允许蔓延到领域层或基础设施层之外。

下面用「发布秒杀品」「上线秒杀品」「获取秒杀品」三个典型链路做说明，更多细节建议对照源码阅读。

### （一）发布秒杀品

![图 04](/images/juejin/seckill/juejin-seckill-06-flash-sale-domain-design-04.png)

```java
@Override
public AppResult publishFlashItem(Long userId, Long activityId, FlashItemPublishCommand itemPublishCommand) {
    // 1. 入参校验：任何一项不合法，直接拒绝
    if (userId == null || activityId == null || itemPublishCommand == null || !itemPublishCommand.validate()) {
        throw new BizException(INVALID_PARAMS);
    }
    // 2. 鉴权：确认操作人具备创建秒杀品的权限
    AuthResult authResult = authorizationService.auth(userId, FLASH_ITEM_CREATE);
    if (!authResult.isSuccess()) {
        throw new AuthException(UNAUTHORIZED_ACCESS);
    }
    // 3. 按用户维度加分布式锁，避免同一运营重复提交
    DistributedLock itemCreateLock = lockFactoryService.getDistributedLock(getItemCreateLockKey(userId));
    try {
        boolean isLockSuccess = itemCreateLock.tryLock(500, 1000, TimeUnit.MILLISECONDS);
        if (!isLockSuccess) {
            throw new BizException(FREQUENTLY_ERROR);
        }
        // 4. 秒杀品不能脱离活动存在，先确认活动真实存在
        FlashActivity flashActivity = flashActivityDomainService.getFlashActivity(activityId);
        if (flashActivity == null) {
            throw new BizException(ACTIVITY_NOT_FOUND);
        }
        FlashItem flashItem = toDomain(itemPublishCommand);
        flashItem.setActivityId(activityId);
        flashItem.setStockWarmUp(0);   // 新建时库存尚未预热
        flashItemDomainService.publishFlashItem(flashItem);
        return AppResult.buildSuccess();
    } catch (Exception e) {
        logger.error("itemPublish|秒杀品发布失败|{}", userId, e);
        throw new BizException("秒杀品发布失败");
    } finally {
        itemCreateLock.unlock();
    }
}
```

这段代码的骨架很清晰：校验 → 鉴权 → 加锁 → 依赖校验 → 转领域对象 → 调领域服务 → finally 解锁。锁的等待时间 500ms、持有时间 1000ms 是个经验值，目的是把重复提交挡在门外，而不是靠锁去解决并发扣减。

### （二）上线秒杀品

![图 05](/images/juejin/seckill/juejin-seckill-06-flash-sale-domain-design-05.png)

```java
@Override
public AppResult onlineFlashItem(Long userId, Long activityId, Long itemId) {
    if (userId == null || activityId == null || itemId == null) {
        throw new BizException(INVALID_PARAMS);
    }
    AuthResult authResult = authorizationService.auth(userId, FLASH_ITEM_MODIFICATION);
    if (!authResult.isSuccess()) {
        throw new AuthException(UNAUTHORIZED_ACCESS);
    }
    DistributedLock itemModificationLock = lockFactoryService.getDistributedLock(getItemModificationLockKey(userId));
    try {
        boolean isLockSuccess = itemModificationLock.tryLock(500, 1000, TimeUnit.MILLISECONDS);
        if (!isLockSuccess) {
            throw new BizException(LOCK_FAILED_ERROR);
        }
        // 状态流转交给领域服务，应用层不关心内部怎么改
        flashItemDomainService.onlineFlashItem(itemId);
        return AppResult.buildSuccess();
    } catch (Exception e) {
        logger.error("itemOnline|秒杀品已上线失败|{}", userId, e);
        throw new BizException("秒杀品已上线失败");
    } finally {
        itemModificationLock.unlock();
    }
}
```

注意应用层的克制：它只负责权限、并发控制和异常翻译，真正的状态合法性判断（能不能从「发布」直接跳到「下线」）全部留在领域层。

### （三）获取秒杀品

![图 06](/images/juejin/seckill/juejin-seckill-06-flash-sale-domain-design-06.png)

```java
@Override
public AppSingleResult<FlashItemDTO> getFlashItem(String token, Long activityId, Long itemId, Long version) {
    AuthResult authResult = authorizationService.auth(token, FLASH_ITEMS_GET);
    if (!authResult.isSuccess()) {
        throw new AuthException(INVALID_TOKEN);
    }
    // 高并发读：直接在应用层用缓存解决，不再向下穿透到领域层
    FlashItemCache flashItemCache = flashItemCacheService.getCachedItem(itemId, version);
    if (!flashItemCache.isExist()) {
        throw new BizException(ACTIVITY_NOT_FOUND.getErrDesc());
    }
    if (flashItemCache.isLater()) {
        // 缓存正在异步构建，让调用方稍后再试
        return AppSingleResult.tryLater();
    }
    updateLatestItemStock(flashItemCache.getFlashItem());   // 补齐实时库存
    FlashItemDTO flashItemDTO = FlashItemAppBuilder.toFlashItemDTO(flashItemCache.getFlashItem());
    flashItemDTO.setVersion(flashItemCache.getVersion());
    return AppSingleResult.of(flashItemDTO);
}
```

这段代码最值得琢磨的是：请求根本没有走到领域层。高并发读请求被拦在应用层，靠缓存直接返回；缓存不存在就报错，缓存还在构建中就返回 `tryLater`，让客户端稍后重试而不是打穿到数据库。这是秒杀系统里非常典型的「读请求降级路径」。

## 四、数据库模型

数据库设计遵循领域模型的字段定义，前面章节已出现过，这里再完整给一次，方便对照。

**秒杀活动表**

```sql
CREATE TABLE IF NOT EXISTS flash_sale.`flash_activity` (
  `id`            bigint(20)  NOT NULL AUTO_INCREMENT COMMENT '主键',
  `activity_name` varchar(50) NOT NULL COMMENT '秒杀活动名称',
  `activity_desc` text COMMENT '秒杀活动描述',
  `start_time`    datetime    NOT NULL COMMENT '秒杀活动开始时间',
  `end_time`      datetime    NOT NULL COMMENT '秒杀活动结束时间',
  `status`        int(11)     NOT NULL DEFAULT '0' COMMENT '秒杀活动状态',
  `modified_time` datetime    NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '更新时间',
  `create_time`   datetime    NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `flash_activity_id_uk` (`id`),
  KEY `flash_activity_end_time_idx` (`end_time`),
  KEY `flash_activity_start_time_idx` (`start_time`),
  KEY `flash_activity_status_idx` (`status`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COMMENT = '秒杀活动表';
```

**秒杀品表**

```sql
CREATE TABLE IF NOT EXISTS flash_sale.`flash_item` (
  `id`              bigint(20)  NOT NULL AUTO_INCREMENT COMMENT '主键',
  `item_title`      varchar(50) NOT NULL COMMENT '秒杀品名称标题',
  `item_sub_title`  varchar(50) NULL COMMENT '秒杀品副标题',
  `item_desc`       text COMMENT '秒杀品介绍富文本文案',
  `initial_stock`   int(11)     NOT NULL DEFAULT '0' COMMENT '秒杀品初始库存',
  `available_stock` int(11)     NOT NULL DEFAULT '0' COMMENT '秒杀品可用库存',
  `stock_warm_up`   int(11)     NOT NULL DEFAULT '0' COMMENT '秒杀品库存是否已经预热',
  `original_price`  bigint(20)  NOT NULL COMMENT '秒杀品原价',
  `flash_price`     bigint(20)  NOT NULL COMMENT '秒杀价',
  `start_time`      datetime    NOT NULL COMMENT '秒杀开始时间',
  `end_time`        datetime    NOT NULL COMMENT '秒杀结束时间',
  `rules`           text COMMENT '秒杀可配规则，JSON格式',
  `status`          int(11)     NOT NULL DEFAULT '0' COMMENT '秒杀品状态',
  `activity_id`     bigint(20)  NOT NULL COMMENT '所属活动id',
  `modified_time`   datetime    NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '更新时间',
  `create_time`     datetime    NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `flash_item_id_uk` (`id`),
  KEY `flash_item_end_time_idx` (`end_time`),
  KEY `flash_item_start_time_idx` (`start_time`),
  KEY `flash_item_status_idx` (`status`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COMMENT = '秒杀品';
```

可以看到 `stock_warm_up` 这个字段不在领域模型的概念表里，却是预热调度能跑起来的关键：它标记「这条秒杀品的库存是否已经进过缓存」。

## 五、接口设计：以资源为中心的 RESTful 风格

接口遵循 RESTful 风格：从领域概念中提取**资源**，用 HTTP 方法表达动作语义——读用 GET、建用 POST、改与状态跃迁用 PUT、删用 DELETE；URL 上尽量使用名词或动名词，并体现资源的嵌套与从属关系（秒杀品天然挂在活动下面）。

这样做的好处是接口直观、可理解性强，新人看路径就知道层级。

### （一）秒杀活动接口清单

| 操作 | 方法与路径 |
| --- | --- |
| 发布活动 | `POST /flash-activities` |
| 编辑指定活动 | `PUT /flash-activities/{activityId}` |
| 上线活动 | `PUT /flash-activities/{activityId}/online` |
| 下线活动 | `PUT /flash-activities/{activityId}/offline` |
| 查询指定活动 | `GET /flash-activities/{activityId}` |
| 查询已上线活动列表 | `GET /flash-activities/online` |
| 查询全部活动 | `GET /flash-activities` |

发布活动与查询已上线活动的 Controller 实现如下：

```java
// 发布活动：请求体对象只在本层使用，向下传递时转换为 Command
@PostMapping(value = "/flash-activities")
public Response publishFlashActivity(@RequestParam String token, @RequestBody FlashActivityPublishRequest flashActivityPublishRequest) {
    FlashActivityPublishCommand activityPublishCommand = FlashActivityBuilder.toCommand(flashActivityPublishRequest);
    AppResult appResult = flashActivityAppService.publishFlashActivity(token, activityPublishCommand);
    return ResponseBuilder.with(appResult);
}

// 查询已上线活动：直接带上 ONLINE 状态作为查询条件
@GetMapping(value = "/flash-activities/online")
@SentinelResource("GetOnlineActivitiesResource")
public MultiResponse<FlashActivityResponse> getOnlineFlashActivities(@RequestParam String token,
    @RequestParam Integer pageSize,
    @RequestParam Integer pageNumber,
    @RequestParam(required = false) String keyword) {
    FlashActivitiesQuery flashActivitiesQuery = new FlashActivitiesQuery()
        .setKeyword(keyword)
        .setPageSize(pageSize)
        .setPageNumber(pageNumber)
        .setStatus(FlashActivityStatus.ONLINE.getCode());

    AppMultiResult<FlashActivityDTO> flashActivitiesResult = flashActivityAppService.getFlashActivities(token, flashActivitiesQuery);
    if (!flashActivitiesResult.isSuccess() || flashActivitiesResult.getData() == null) {
        return ResponseBuilder.withMulti(flashActivitiesResult);
    }
    return MultiResponse.of(toFlashActivitiesResponse(flashActivitiesResult.getData()), flashActivitiesResult.getTotal());
}
```

### （二）秒杀品接口清单

| 操作 | 方法与路径 |
| --- | --- |
| 发布秒杀品 | `POST /activities/{activityId}/flash-items` |
| 上线秒杀品 | `PUT /activities/{activityId}/flash-items/{itemId}/online` |
| 下线秒杀品 | `PUT /activities/{activityId}/flash-items/{itemId}/offline` |
| 查询指定秒杀品 | `GET /activities/{activityId}/flash-items/{itemId}` |
| 查询活动下全部秒杀品 | `GET /activities/{activityId}/flash-items` |
| 查询活动下已上线秒杀品 | `GET /activities/{activityId}/flash-items/online` |

发布秒杀品的请求体大致长这样（价格以分为单位存储，避免浮点误差）：

```json
{
    "itemTitle": "秒杀品{{currentTime}}",
    "itemSubTitle": "秒杀品测试",
    "itemDesc": "秒杀品描述",
    "itemPrice": 1999,
    "initialStock": 23,
    "availableStock": 23,
    "originalPrice": 120000,
    "flashPrice": 99900,
    "startTime": "2021-09-07 20:54:11",
    "endTime": "2021-12-09 20:54:21"
}
```

对应 Controller 同样只做协议转换：

```java
@PostMapping(value = "/activities/{activityId}/flash-items")
public Response publishFlashItem(@RequestParam String token, @PathVariable Long activityId, @RequestBody FlashItemPublishRequest flashItemPublishRequest) {
    AppResult publishResult = flashItemAppService.publishFlashItem(token, activityId, toCommand(flashItemPublishRequest));
    return ResponseBuilder.with(publishResult);
}
```

读接口则多了两个细节：一是带 `version` 参数，便于客户端做版本对齐；二是挂上 `@SentinelResource` 注解，为后续的限流降级预留切入点。

```java
@GetMapping(value = "/activities/{activityId}/flash-items/{itemId}")
@SentinelResource("GetFlashItem")
public SingleResponse<FlashItemResponse> getFlashItem(@RequestParam String token,
    @PathVariable Long activityId,
    @PathVariable Long itemId,
    @RequestParam(required = false) Long version) {
    AppSingleResult<FlashItemDTO> flashItemResult = flashItemAppService.getFlashItem(token, activityId, itemId, version);
    if (!flashItemResult.isSuccess() || flashItemResult.getData() == null) {
        return ResponseBuilder.withSingle(flashItemResult);
    }
    return SingleResponse.of(toFlashItemResponse(flashItemResult.getData()));
}
```

## 六、预热与客户端倒计时控制

秒杀场景里还有两个容易被忽略但很关键的细节：库存要提前就位，倒计时不能信客户端。

### （一）秒杀品库存预热

所谓预热，就是在流量到来之前，把秒杀品库存等数据提前写入分布式缓存或本地缓存。预热做得好，瞬时洪峰进来的请求就能直接命中缓存，而不是齐刷刷落到数据库。

FlashSale 的做法是在应用层的调度模块里起一个定时任务：每 5 秒（该数值应可配置）扫描一次数据库中**已上线但尚未预热**的秒杀品，为其在缓存中初始化库存；成功后把 `stockWarmUp` 置为 1 并回写。分布式部署时通过 `SchedulerLock` 加调度锁，避免多个实例重复执行。有条件的话，更推荐接入统一的调度平台。

```java
@Scheduled(cron = "*/5 * * * * ?")
@BetaTrace
public void warmUpFlashItemTask() {
    PagesQueryCondition pagesQueryCondition = new PagesQueryCondition();
    pagesQueryCondition.setStockWarmUp(0);   // 只捞未预热的
    PageResult<FlashItem> pageResult = flashItemDomainService.getFlashItems(pagesQueryCondition);
    pageResult.getData().forEach(flashItem -> {
        boolean initSuccess = itemStockCacheService.alignItemStocks(flashItem.getId());
        if (!initSuccess) {
            logger.info("warmUpFlashItemTask|秒杀品库存已经初始化预热失败", flashItem.getId());
            return;
        }
        flashItem.setStockWarmUp(1);   // 标记为已预热
        flashItemDomainService.publishFlashItem(flashItem);
        logger.info("warmUpFlashItemTask|秒杀品库存已经初始化预热成功", flashItem.getId());
    });
}
```

这里至少有两个可优化点：

1. 按上线时间做精细化预热，只预热临近开始的秒杀品，避免无谓占用缓存；
2. 增加复查机制：对「已预热但即将开始」的秒杀品再核对一次缓存，防止数据库标记为已预热、但缓存数据其实已经丢失的尴尬情况。

### （二）倒计时必须以服务端时钟为准

页面上的倒计时结束后按钮才能点击，这就引出了时钟统一问题。**倒计时的时钟绝对不能依赖客户端**：用户设备时间不准，或者用户身处其他时区，倒计时就会错得离谱。正确做法是由服务端返回统一时间，客户端基于服务端时间做本地递减，并根据服务端返回的状态决定按钮是否可用。

提供统一时间有几种方案：讲究的做法是单独提供时间接口，返回不依赖单台主机时钟的权威时间；简单些的做法是在秒杀品详情响应里直接带上服务器时间与开始状态。很多组织本身就对分布式服务器做了统一时间管理，不允许机器之间出现时钟漂移。

```java
@Data
public class FlashItemResponse {
    // ...

    /**
     * 当前服务器时间，客户端以此为基准做倒计时
     */
    private long serverTimeMills = System.currentTimeMillis();

    /**
     * 当前秒杀品是否已开始：状态在线且当前时间落在 [startTime, endTime) 内
     */
    public boolean isStarted() {
        if (!FlashItemStatus.isOnline(status)) {
            return false;
        }
        if (startTime == null || endTime == null) {
            return false;
        }
        Date now = new Date();
        return (startTime.equals(now) || startTime.before(now)) && endTime.after(now);
    }
}
```

## 小结

这一节把秒杀活动和秒杀品从里到外过了一遍：先用例划边界，再用领域模型固化通用语言，接着用分层纪律约束对象流向，最后落到数据库、RESTful 接口、库存预热与时钟控制这些工程细节上。

有一块内容刻意留了白：秒杀活动与秒杀品在**读取**时的缓存设计——缓存怎么建、数据怎么同步、请求怎么拦截，这部分会在下一章节详细展开。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
