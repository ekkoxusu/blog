---
title: "异步下单：用消息队列削峰，让下单任务闭环"
published: 2024-08-24
description: "从同步限流到异步削峰：拆解下单许可、任务投递、MQ消费与结果轮询的完整闭环，并给出RocketMQ实现、核心代码与压测验证思路。"
tags: ["秒杀", "高并发", "秒杀系统", "异步下单", "RocketMQ"]
category: "秒杀"
draft: false
---
## 引子：限流之后，系统还需要什么

前面讲库存扣减时，我们采用的是“限流 + 缓存预扣 + 数据库扣减”的组合。它的价值在于简单、稳妥：限流挡掉大部分突发流量，缓存预扣再过滤一层，真正落到数据库的请求已经很少。对于中小型秒杀活动，这套方案足够有效。

但它有两个明显短板。第一，用户体验不友好，大量请求只看到“系统繁忙”“稍后再试”，而用户往往并不会真的再试；第二，架构处理能力存在天花板，随着业务增长，单纯依靠限流并不是长久之计。

那么，如何在保证系统稳定的前提下提升处理能力，同时改善用户体验？答案是：**异步削峰**。它也是秒杀下单“三剑客”中的第二位成员。所谓三剑客，指的是同步下单、异步下单和库存去中心化三种策略。

双十一的快递就是很好的类比。物流链路上的各个环节在平时经过调优，可以平稳衔接，很多快件能做到当日达；但遇到大促，系统超负荷运转，效率明显下降。物流的做法是把快件暂存到临时存放点，再加班加点慢慢消化。秒杀系统面临的问题类似：瞬时压力很大，需要把请求暂存起来，拉长处理时间、削平毛刺，最终提升整体吞吐量。这里的“临时存放点”，对应的就是消息队列。

![图 01](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-01.png)

## 一、方案总览：把一次提交拆成两段

在 FlashSale 的异步方案中，用户下单不再是“一次请求完成所有事情”，而是拆成两个动作：**提交下单任务 + 轮询下单结果**。

- **提交下单任务**：用户先获得下单许可（PlaceOrderToken），只有拿到许可的请求才能提交任务。系统将任务投递到 RocketMQ 暂存，由订单模块逐个消费处理。
- **轮询下单结果**：异步处理不会立即返回订单结果，客户端需要按一定频率查询任务状态。

![图 02](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-02.png)

### 下单许可：不是多此一举

下单许可（PlaceOrderToken）是这套方案中刻意引入的概念。按照直觉，请求来了直接丢进消息队列不就行了吗？但在秒杀场景里，队列前面的“准入控制”很有价值。

所谓下单许可，是在秒杀开始前，根据秒杀品库存配置一定比例的可提交许可。比如秒杀品 A 库存 10000 个，可以把许可设置为 `10000 * 1.2` 或 `10000 * 1.5`。只有拿到许可的用户，才能提交下单任务。

它带来三个好处：

1. **降低不必要的资源竞争与计算浪费**。如果库存只有 10000，却放任 10 万甚至 100 万请求进入队列，后续计算方会承受巨大压力。许可机制相当于在入口处做一次“预约”，避免让注定失败的请求继续占用资源。
2. **提升用户体验**。同步限流方案中，大量用户看到的是模糊的“系统繁忙”；有了下单许可后，许可被抢完时可以直接提示“售罄”或“暂无库存”，信息更贴近事实。
3. **确保库存尽量卖完**。许可数量按 1.2 或 1.5 倍配置，是为了预留 Buffer，允许一部分无效提交。比如 12000 个许可中，即使有 2000 个最终没有下单成功，整体仍在预期内。若失效比例更高，系统还会通过许可回收与刷新机制进行纠正，避免库存长期卖不出去。

### 下单任务：贯穿全链路的信息载体

下单任务（PlaceOrderTask）承载了用户下单信息和处理过程中的上下文信息，例如秒杀品、购买数量、任务 ID 等。从用户提交申请到最终下单完成，任务对象是主要的信息载体，也是后续幂等、状态更新和结果查询的依据。

### 工程准备与可替换性

本章源码已更新到 GitHub。中间件选型采用了 RocketMQ，但方案本身面向抽象和接口开发，核心能力可替换为其他消息队列。RocketMQ 的 nameserver、broker 和 console 已集成到 `environment` 目录下的 `docker-compose.yml` 中。

需要特别提醒的是，`environment/config/rocketmq/broker/broker.conf` 中有一行配置：

```shell
brokerIP1=192.168.50.36
```

必须把它改成你本机的 IP，否则应用和控制台可能无法连接 broker。

## 二、核心设计与实现

本次方案把下单流程抽象成 `PlaceOrderService` 接口，便于在不同策略之间切换。核心类大致如下：

- **PlaceOrderService**：下单核心接口。当前有 `DefaultPlaceOrderService` 和 `QueuedPlaceOrderService` 两个实现，分别对应同步下单和异步下单；后续还可以扩展库存去中心化方案。
- **FlashOrderAppService**：应用层订单处理入口，负责账号、安全等基础校验。
- **PlaceOrderTaskService**：订单任务提交服务，负责任务的生成、提交和管理。
- **OrderTaskPostService**：任务投递服务，负责把任务发送到消息队列；本方案提供 RocketMQ 实现。
- **RocketMQOrderTaskConsumerService**：接收订单任务消息，并转交给下单处理核心类。

此外还有订单编号生成、任务 ID 生成等非核心接口，源码中可直接查看。

![图 03](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-03.png)

### 提交下单任务

提交阶段是整个异步闭环的入口，设计时要重点考虑下单许可、重复提交、活动状态和任务标识等问题。整体思路可以概括为：

- 提交前完成基础且必要的账号与安全校验；
- 下单加锁，防止抖动、连续点击造成用户层面的重复提交；
- 为任务生成明确且唯一的 `placeOrderTaskId`，便于跟踪；
- 秒杀活动结束后，不再允许继续提交；
- 同一用户、同一秒杀品不应重复提交；
- 获得许可时返回任务 ID，供客户端轮询；未获得许可时返回“售罄”等明确原因；
- 下单许可结合本地缓存与中心化缓存，降低网络负载并提高处理效率；
- 处理缓存时注意过期时间设置，以及刷新许可时的锁竞争问题。

![图 04](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-04.png)

应用启动时，通过配置决定启用同步还是异步方案。配置文件中的关键项如下：

```properties
rocketmq.name-server=127.0.0.1:9876
rocketmq.placeorder.producer.group=PLACE_ORDER_TASK_TOPIC_PRODUCER_GROUP
rocketmq.placeorder.topic=PLACE_ORDER_TASK_TOPIC
place_order_type=queued
```

`QueuedPlaceOrderService` 由 `place_order_type=queued` 激活；`DefaultPlaceOrderService` 在配置为 `default` 或未配置时生效；`FlashOrderAppService` 以接口方式注入 `PlaceOrderService`，从而屏蔽具体实现差异。

提交入口的核心逻辑可以简化为：

```java
public PlaceOrderResult placeOrder(Long userId, FlashPlaceOrderCommand cmd) {
    // 参数校验 + 秒杀品可售校验
    // 生成 placeOrderTaskId（由 userId 与 itemId 共同决定）
    // 构建 PlaceOrderTask，调用 placeOrderTaskService.submit(...)
    // 成功返回 placeOrderTaskId；失败返回错误码和友好提示
}
```

任务提交服务的核心判断如下：

```java
public OrderTaskSubmitResult submit(PlaceOrderTask task) {
    // 幂等：taskKey 已存在则返回 REDUNDANT_SUBMIT
    // 读取可用许可数；为空或为 0 返回 ORDER_TOKENS_NOT_AVAILABLE
    // 原子扣减许可：takeOrRecoverToken(task, TAKE_ORDER_TOKEN_LUA)
    // 投递 MQ；失败则回滚许可并返回 ORDER_TASK_SUBMIT_FAILED
    // 成功后写入 taskKey，24 小时过期
}
```

许可扣减必须保证原子性，因此采用 Lua 脚本：

```lua
if (redis.call('exists', KEYS[1]) == 1) then
    local availableTokensCount = tonumber(redis.call('get', KEYS[1]));
    if (availableTokensCount == 0) then
        return -1;
    end;
    if (availableTokensCount > 0) then
        redis.call('incrby', KEYS[1], -1);
        return 1;
    end;
end;
return -100;
```

这里有一个细节：为什么扣减许可要循环尝试？因为许可缓存设置了过期时间，系统异常或扣减时宕机都可能导致缓存不存在。当脚本返回 `-100` 时，当前线程会主动刷新许可数据，再重试脚本。最多尝试 3 次，避免无限循环。

```java
private boolean takeOrRecoverToken(PlaceOrderTask task, String script) {
    // 最多尝试 3 次执行 Lua
    // 返回 -100：许可缓存不存在，刷新后重试
    // 返回 1：扣减成功；返回 -1：许可已耗尽
}
```

这套机制的意义在于：当用户抢到许可但最终下单失败或取消订单时，系统可以通过定时纠正把空余许可释放出来，让后续用户继续使用，尽量保证库存可售。

> 本方案中，用户提交的任务会直接发送到 MQ，暂未做任务持久化；任务处理结果保存在缓存中，默认 24 小时内有效。出于数据完整性和用户体验考虑，后续会补充任务持久化。

### 异步处理下单任务

消息进入 RocketMQ 后，由消费者接收并转交给下单核心逻辑。处理流程中需要关注三点：确定 TOPIC 与订阅关系；把任务处理结果写入缓存，供客户端轮询；处理成功后保存订单 ID，方便用户查看订单详情。

![图 05](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-05.png)

消费者实现比较直接，只需实现 `RocketMQListener` 接口：

```java
public class RocketMQOrderTaskConsumerService implements RocketMQListener<String> {
    public void onMessage(String message) {
        // 反序列化 PlaceOrderTask
        // 调用 queuedPlaceOrderService.handlePlaceOrderTask(task)
        // 异常记录日志；当前实现没有内置的稍后重试机制
    }
}
```

简单也意味着不够灵活。当前监听器在消息处理失败时没有自动重试能力，生产环境需要结合业务补充重试、死信队列和幂等处理。

真正的下单处理在 `QueuedPlaceOrderService` 中完成。它和同步下单一样，会先校验秒杀活动与秒杀品规则；不同之处在于，异步下单在消费端不再做缓存预扣，而是利用异步后可控的并发，直接到数据库层面竞争扣减库存。任务处理结束后，把结果写入缓存。

```java
@Transactional
public void handlePlaceOrderTask(PlaceOrderTask task) {
    // 校验活动、秒杀品规则；失败则更新任务结果为 false
    // 生成 orderId，组装 FlashOrder
    // 数据库层扣减库存：decreaseItemStock(itemId, quantity)
    // 写订单：placeOrder(userId, flashOrder)
    // 成功：更新任务状态，并缓存 taskId -> orderId（24h）
    // 异常：更新任务状态为 false，并抛出业务异常
}
```

### 轮询下单结果

用户成功提交任务后会拿到任务 ID，随后通过任务 ID 查询处理结果；未获得许可的请求不会返回任务 ID。轮询时可能遇到以下状态：

| 状态 | 含义 |
| --- | --- |
| SUBMITTED | 任务已提交，尚未处理 |
| SUCCESS | 处理完成且下单成功 |
| FAILED | 处理完成但下单失败 |
| 任务不存在 | 任务 ID 错误，或缓存已过期被删除 |

![图 06](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-06.png)

查询结果时，除了读取状态，还必须校验任务归属：根据当前用户和秒杀品重新生成任务 ID，若与传入的 `placeOrderTaskId` 不一致，直接判定为非法。这样可以防止用户通过猜测任务 ID 查询他人的下单结果。

```java
public OrderTaskHandleResult getPlaceOrderResult(Long userId, Long itemId, String taskId) {
    // 按 userId + itemId 重新生成 taskId，不一致直接失败
    // 查询任务状态；为空视为任务不存在
    // 非 SUCCESS 时返回当前状态
    // SUCCESS 时从缓存读取 orderId（前缀 + taskId）
}
```

接口层面只新增了任务结果轮询接口。由于该接口不涉及复杂计算和状态变更，限流阈值可以相对调高；相关测试脚本已放入源码的 POSTMAN 文件。

## 三、压测验收：重点看一致性

完成异步改造后，需要压测验收。本次压测主要关注数据完整性和一致性：是否全部售罄、是否存在超卖；同时观察 RocketMQ 的表现。

压测策略选择“瞬时高并发”：配置 100 个线程，5 秒后同时启动，持续 60 秒后停止。秒杀流量往往不是平滑递增，而是瞬时跳起并伴随高并发，这种策略更贴近真实场景。压测脚本已更新到 `environment` 目录。

![图 07](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-07.png)

在 JMeter 的 bin 目录下执行命令，指定脚本、结果文件和 HTML 报告目录：

```shell
jmeter -n -t ~/ThoughtsBeta/flash-sale-beta/environment/pressure-test/flash-sale-pressure-test-place-order.jmx -l ~/Desktop/report/flash-sale-pressure-test-place-order.jtl -e -o ~/Desktop/report/flash-sale-pressure-test-place-order-report
```

### JMeter 表现

打开 HTML 报告查看结果。报告显示请求数量 4111、并发数 100、错误率 0，接口稳定性符合预期。控制台日志同样显示全程 `Err: 0`。性能数据受本地环境影响，这里更关注的是请求是否稳定完成。

![图 08](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-08.png)

### RocketMQ 表现

本次测试库存为 100，下单许可倍数因子为 1.5，因此共有 150 个许可。即使压测端有数千个请求，真正进入 RocketMQ 的消息量也不会无序暴涨，监控结果符合许可机制的预期。

![图 09](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-09.png)

### 数据库表现

从数据库监控看，客户端线程池在压测启动后保持活跃，说明异步任务被持续消费。

![图 10](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-10.png)

下单总数为 100，商品库存为 100，说明全部售罄且没有超卖。

![图 11](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-11.png)

秒杀品可用库存为 0，同样验证了全部售罄。

![图 12](/images/juejin/seckill/juejin-seckill-11-async-order-queue-task-closure-12.png)

## 小结与工程取舍

异步削峰的核心目标有两个：提升用户体验和提升系统吞吐能力。落实到流程上，就是把下单拆成提交任务、处理任务、轮询结果三个环节。三个环节环环相扣：提交阶段负责准入与幂等，消费阶段负责最终扣减与落单，轮询阶段负责状态闭环与越权防护。

异步下单是秒杀中的第二种策略，和同步下单各有适用场景。本文展示了异步方案在削峰和体验上的优势，但也要看到：越复杂的方案，维护成本和排障成本越高。生产实践中不必迷信“大厂方案”，也不必轻视“小厂方案”，能匹配自身业务规模、团队能力和一致性要求的，才是更合适的方案。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
