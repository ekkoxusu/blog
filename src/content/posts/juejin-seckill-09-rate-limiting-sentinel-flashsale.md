---
title: "流量防御：限流原理与 Sentinel 在秒杀架构中的落地"
published: 2024-07-18
description: "从压测验证到源码链路，讲清 Sentinel 的流量控制原理、在秒杀应用中的配置与异常处理，并梳理计数、队列、漏桶、令牌桶等限流实现方式。"
tags: ["秒杀", "高并发", "限流", "Sentinel", "Nacos"]
category: "秒杀"
draft: false
---
前面几章我们围绕 FlashSale 应用自身的设计展开讨论，从这一章开始，视线会从业务应用本身移向它依赖的外部中间件：先看这些组件的内部机理，再看它们如何嵌进秒杀架构的关键路径。首当其冲的是限流。限流产品的选择其实不止一种，Sentinel 在功能完整度、社区活跃度以及接入成本上的表现都比较均衡，笔者对它也更熟悉，因此本章就以 Sentinel 作为 FlashSale 的限流落点，同时补齐限流领域的一些通用理论。

## 一、先看效果：一次限流实验

在开头讲秒杀原理时我们提过，削峰限流是整个架构中不可或缺的一环：请求要经过层层拦截，只有通过全部关卡的才有资格进入读写路径，这样流量洪峰就被挡在安全红线之外，系统和资源才不会被瞬时压力击穿。理论先放一边，我们先跑一次实验，直观感受限流在 FlashSale 里是什么样子。

![图 01](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-01.png)

### 压测流量准备

我们用 JMeter 编写了一个「按 ID 查询秒杀品」的压测脚本，脚本中开启 **20 个线程**并设置为**循环、无限**调用，调用结束后输出聚合报告。压测与 JMeter 的细节本章不展开，后续会有独立章节专门讲。

![图 02](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-02.png)

### 在 Sentinel 上配一条规则

接着在 Sentinel 控制台为秒杀读资源新增一条限流规则。为了把效果放大到肉眼可见，阈值类型选 QPS，**单机**阈值直接设为 **1**，即每秒只放行 1 个请求，超出的直接**快速失败**。

![图 03](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-03.png)

### 观测结果

脚本启动后，聚合报告显示有 **99.05%** 的请求全部失败，且失败响应里的错误消息是「**操作频繁**」，这正是我们在应用中为限流定制的提示文案。

![图 04](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-04.png)

从压测数据看，限流行为和预期完全一致。再切到 Sentinel 的实时监控报表，能看到通过的 QPS 与拒绝的 QPS 两条曲线，图中通过值为 1，与阈值吻合。

![图 05](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-05.png)

## 二、Sentinel 的设计骨架

Sentinel 是阿里开源的一款流量治理组件，脱胎于阿里内部同名的限流产品，承载了多年双十一大促的核心场景——秒杀、消息削峰填谷、集群流量控制、实时熔断下游不可用服务等等，在集团内部稍有分量的应用基本都会接入。它的完整体系规模不小，这里只挑概要和我们真正会用到的部分做介绍，其余内容建议直接查阅[官方仓库](https://github.com/alibaba/Sentinel)。

### 主要特性

从能力维度看，Sentinel 覆盖了**流量控制**、**异常熔断**、**集群限流**、**速率控制**等治理手段，同时在数据采集侧也做了充分的适配，涵盖 **RPC**、**HTTP**、**API Gateway** 等多种入口形态。

![图 06](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-06.png)

### 总体架构

下面这张图信息密度很高，读懂它的诀窍是**从下往上看**，并拆成三块理解：

* **规则配置（底部）**：`Rules` 是规则定义所在层，既可以在这里做**个性化配置**，也需要决定规则以何种方式持久化；
* **链路配置（中部）**：描述请求进入 Sentinel 之后的完整轨迹，例如先构建调用链路，再构建簇点统计与监控统计。正是这些结构化数据，让后续的限流、熔断等判定有了依据。链路编排本身是开放的，我们可以自行实现 `Slot` 并指定顺序插入执行；
* **工作机制（顶部）**：反映调用树结构以及集群模式下的时间片控制，初学阶段了解即可，有兴趣再深入源码。

![图 07](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-07.png)

### 流量控制与 FlowSlot

众多特性里，当前最需要吃透的是流量控制。它的**核心思路是持续观测应用流量的 QPS 或并发线程数等指标，一旦触及预设阈值就介入，把瞬时高峰拦在外面，从而保住应用的高可用**。

落到实现上，流控的担子落在 **`FlowSlot`** 身上。按照 Sentinel 的链路设计，`FlowSlot` 并不孤立工作，它**依赖前序 `NodeSelectorSlot`、`ClusterBuilderSlot`、`StatisticSlot` 统计出的实时数据**来做出判定。另外，同一个资源上可以挂多条限流规则，`FlowSlot` 会按顺序遍历该资源的全部规则，只要有任意一条触发即停止后续判定，否则走完全部规则。

## 三、Sentinel 在 FlashSale 中的落地

理解了原理，再看工程实现。FlashSale 的限流由三块拼成：

* **规则配置**：Sentinel 默认把规则放在内存里，应用一重启就没了，因此我们用 Nacos 做统一的持久化存储；
* **数据面板**：Sentinel 客户端与 Sentinel Dashboard 是彼此独立的两个模块，后者承担可视化控制台的角色，其部署已经写进 Docker Compose 编排；
* **链路调用**：Sentinel 在 FlashSale 中的关键链路执行位置，图中已高亮标出。

![图 08](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-08.png)

> **关于 Nacos**
>
> Nacos 同样出自阿里，溯源到内部的 Diamond，定位于云原生应用的动态服务发现、配置管理与服务管理，提供了一套简单易用的特性集，能快速支撑动态服务发现、服务配置、服务元数据与流量管理。
>
> 延伸阅读：
>
> * 官网 https://nacos.io/
> * GitHub：https://github.com/alibaba/nacos

### 依赖引入

```xml
<!-- Sentinel 客户端与 Spring Cloud 适配 -->
<dependency>
    <groupId>com.alibaba.cloud</groupId>
    <artifactId>spring-cloud-starter-alibaba-sentinel</artifactId>
</dependency>
<!-- 从 Nacos 读取持久化规则的数据源扩展 -->
<dependency>
    <groupId>com.alibaba.csp</groupId>
    <artifactId>sentinel-datasource-nacos</artifactId>
</dependency>
```

### 容器化部署

Sentinel 控制台、Nacos 等依赖的搭建方式在第四章已经讲过，这里给出编排片段。

```yml
version: '3'
networks:
  thoughts-beta-network:
    driver: bridge
volumes:
  prometheus_data: {}
services:
  sentinel:
    image: bladex/sentinel-dashboard   # 控制台
    container_name: sentinel
    ports:
    - 8858:8858
    networks:
    - thoughts-beta-network
  nacos:
    image: nacos/nacos-server:2.0.3
    container_name: nacos-standalone-mysql
    env_file:
    - ./config/nacos/nacos-standlone-mysql.env
    volumes:
    - ./data/standalone-logs/:/home/nacos/logs
    - ./config/nacos/custom.properties:/home/nacos/init.d/custom.properties
    ports:
    - 8848:8848
    - 9848:9848
    - 9555:9555
    depends_on:
    - mysql
    restart: on-failure
    networks:
    - thoughts-beta-network
```

### 持久化存储

FlashSale 的 Sentinel 规则统一存放在 Nacos。要注意的是，Nacos 走持久化存储时必须指定 MySQL 数据源并先初始化表结构，这部分脚本已经放在 `environment` 目录，`docker-compose.yml` 启动时会一并执行。

**Nacos 表结构初始化脚本位置**

```
└── environment
    ├── config
    │   ├── mysql
    │   │   ├── init
    │   │   │   └── nacos_init.sql
    └── docker-compose.yml
```

**Nacos 数据源配置**

```
PREFER_HOST_MODE=hostname
MODE=standalone
SPRING_DATASOURCE_PLATFORM=mysql
MYSQL_SERVICE_HOST=mysql
MYSQL_SERVICE_DB_NAME=nacos
MYSQL_SERVICE_PORT=3306
MYSQL_SERVICE_USER=root
MYSQL_SERVICE_PASSWORD=root
MYSQL_SERVICE_DB_PARAM=characterEncoding=utf8&connectTimeout=1000&socketTimeout=3000&autoReconnect=true&useSSL=false&serverTimezone=UTC
```

**Nacos 可视化配置界面**

![图 09](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-09.png)

**Nacos 配置详情**

![图 10](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-10.png)

Sentinel 数据源相关的配置已在应用源码中给出，规则 JSON 里几个关键字段的含义梳理如下：

| Field | 说明 | 默认值 |
|---|---|---|
| resource | 资源名，即限流规则的作用对象 | |
| count | 限流阈值 | |
| grade | 阈值类型，QPS 模式（1）或并发线程数模式（0） | QPS 模式 |
| limitApp | 流控针对的调用来源 | `default`，表示不区分来源 |
| strategy | 调用关系限流策略：直接、链路、关联 | 直接（基于资源本身） |
| controlBehavior | 流控效果（直接拒绝/Warm Up/匀速排队），不支持按调用关系限流 | 直接拒绝 |
| clusterMode | 是否启用集群限流 | 否 |

其中 `controlBehavior` 我们在 FlashSale 里用的是**直接拒绝**，除此之外还有两种可选策略：

* **直接拒绝**：默认行为。QPS 一旦越过阈值，新请求立刻被拒，抛出 `FlowException`。适合系统处理能力已经明确、例如通过压测摸清准确水位的情况；
* **Warm Up**：预热/冷启动。系统长期处于低水位、流量突然抬升时，直接把水位拉满有可能瞬间压垮应用。冷启动模式下通过量会缓慢爬升，在给定时间内逐渐逼近阈值上限，给冷系统留出预热的窗口；
* **匀速排队**：严格控制请求通过的间隔，让流量以均匀节奏通行，本质对应漏桶算法。

### 应用层接入

在 FlashSale 的业务接口上，通过 `@SentinelResource` 注解即可声明受保护的资源。

```java
@GetMapping(value = "/activities/{activityId}/flash-items/{itemId}")
@SentinelResource("GetFlashItem")   // 声明资源名，规则按此名称绑定
public SingleResponse<FlashItemResponse> getFlashItem(@RequestParam String token,
    @PathVariable Long activityId,
    @PathVariable Long itemId,
    @RequestParam(required = false) Long version) {
    AppSingleResult<FlashItemDTO> flashItemResult =
        flashItemAppService.getFlashItem(token, activityId, itemId, version);
    if (!flashItemResult.isSuccess() || flashItemResult.getData() == null) {
        return ResponseBuilder.withSingle(flashItemResult);
    }
    return SingleResponse.of(toFlashItemResponse(flashItemResult.getData()));
}
```

### 限流异常处理

请求被限流后会抛出 `FlowException`，我们在 Controller 层的 `BadRequestExceptionHandler` 中对其做了统一转换，保证对前端返回结构一致的 JSON 响应。

```java
@ControllerAdvice
public class BadRequestExceptionHandler extends ResponseEntityExceptionHandler {
    @ExceptionHandler(value = {BizException.class, FlowException.class, AuthException.class, DomainException.class})
    protected ResponseEntity<Object> handleConflict(RuntimeException ex, WebRequest request) {
        ExceptionResponse exceptionResponse = new ExceptionResponse();
        // 注解经由代理调用时，限流异常常被包装成 UndeclaredThrowableException
        if (ex instanceof UndeclaredThrowableException) {
            if (((UndeclaredThrowableException) ex).getUndeclaredThrowable() instanceof FlowException) {
                exceptionResponse.setErrorCode(SENTINEL_BLOCK.getCode());
                exceptionResponse.setErrorMessage(SENTINEL_BLOCK.getDesc());
            }
        } else if (ex instanceof BizException || ex instanceof DomainException) {
            exceptionResponse.setErrorCode(BIZ_ERROR.getCode());
            exceptionResponse.setErrorMessage(ex.getMessage());
        } else if (ex instanceof AuthException) {
            exceptionResponse.setErrorCode(AUTH_ERROR.getCode());
            exceptionResponse.setErrorMessage(AUTH_ERROR.getDesc());
        }
        HttpHeaders httpHeaders = new HttpHeaders();
        httpHeaders.setContentType(MediaType.APPLICATION_JSON);
        return handleExceptionInternal(ex, JSON.toJSONString(exceptionResponse), httpHeaders,
            HttpStatus.BAD_REQUEST, request);
    }
}
```

### 通过调试理解链路

配置跑通之后，把断点打在应用里以 DEBUG 方式跑一遍请求，是理解 Sentinel 内部运转最直接的办法。

![图 11](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-11.png)

### 限流阈值怎么定

阈值设定没有放之四海皆准的公式，唯一需要守住的原则是**真正起到保护系统的作用**。这意味着必须先用压测把集群的处理能力摸清楚，再据此确定合理区间；同时，出于用户体验的考虑，阈值也并非越大越好——放进来却处理不完的流量，最终只会转成超时和雪崩。

## 四、本地限流：Guava RateLimiter

分布式限流再强，也替代不了本地的补充。有些抖动发生在单机内部，比如某个下游调用在同一台实例上瞬间打满，这时进程内的限流器就是最经济的选择。说到本地限流，Guava 的 [RateLimiter](https://github.com/google/guava) 是绕不开的实现。使用方式也相当直接，例如下单入口希望把本地并发控制在 200：

```java
// 每秒生成 200 个许可
RateLimiter orderRateLimiter = RateLimiter.create(200);
if (orderRateLimiter.tryAcquire()) {
    doSomeThing();   // 获取许可成功，继续业务逻辑
} else {
    throw new BizException("前方拥挤，请稍后再试");
}
```

## 五、限流策略与常见实现方式

最后做一点理论补充。以下内容不局限于 Sentinel 或 RateLimiter，而是限流这个领域的通用盘面。

### 常见策略

限流的本质是在高并发下对流量限速，让系统在自身负载之内持续提供服务。流量超出负载时，最先想到的往往是通过**拒绝服务**来限速，这也是 Sentinel 中的常规做法。但拒绝服务只是策略之一，还有一些思路值得了解：

* **异步削峰**：把用户请求写入消息队列，由消费端异步处理，用队列把瞬时冲击摊平。要注意的是，这套方案同样要处理队列满载与任务超时的问题；
* **特权请求**：相对少见的做法，在资源紧张时对部分特权用户放开流量、对普通用户选择性关闭，例如付费用户可享受差异化的服务等级。

### 常用实现方式

#### 1. 计数器

计数器是最古老也最直观的限流手段：请求进来计数加一，处理结束计数减一，数值触及阈值就拒绝服务。实现极其简单，但只在特定场景下适用。

#### 2. 队列算法

最朴素的队列限流如图：待处理列表就是一个 FIFO 队列，队列满了直接丢弃任务，简单粗暴。

![图 12](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-12.png)

下面的结构在 FIFO 基础上引入了**优先级**：请求到达后先按优先级分类，投递到不同的优先级队列，资源自然向高优队列倾斜。

![图 13](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-13.png)

优先级划分会带来新的问题：低优队列可能长期得不到处理。为此可以进一步采用**带权重**的任务队列——处理器按各队列的权重比例取任务，避免某个队列被饿死。

![图 14](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-14.png)

#### 3. 漏桶算法（Leaky Bucket）

![图 15](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-15.png)

漏桶的思路非常直白：水（请求）先注入桶中，桶底以恒定速率出水（接口的处理速率）；注入速度超过出水速度时水位上涨，满溢后直接拒收。也就是说，漏桶能强行约束数据的传输速率。如图中所示，这里有两个变量：**桶的容量**决定突发流量最多能暂存多少水（burst），**桶底漏孔的大小**决定出水速率（rate）。

由于漏出速率是固定参数，即使网络资源并不紧张、没有发生任何拥塞，漏桶也无法让流量以突发方式跑到端口速率。因此面对本身带有突发特性的流量，漏桶算法在效率上是有损失的。

![图 16](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-16.png)

#### 4. 令牌桶算法

![图 17](/images/juejin/seckill/juejin-seckill-09-rate-limiting-sentinel-flashsale-17.png)

**令牌桶（Token Bucket）**与漏桶效果等价、方向相反，理解起来更顺畅：系统按恒定的时间间隔往桶里投放令牌（QPS=100 时，间隔为 10ms），桶满则不再投放；请求到达时先取一枚令牌，取不到就阻塞或拒绝服务。

令牌桶还有一个额外的好处——调速方便。**需要提高速率时，只需加快令牌投放的速度**。常见实现会定时（例如每 100 毫秒）补入一批令牌，也有变种算法实时计算应当补充的令牌数量。

## 小结

本章先通过一次 20 线程压测加单机阈值 1 的实验，把 Sentinel 的限流效果具象化；随后拆解了 Sentinel 的总体架构与 `FlowSlot` 的依赖关系；再落到 FlashSale 的工程细节，包括依赖引入、容器编排、Nacos 持久化规则、资源声明、限流异常的统一处理，以及阈值设定背后的原则；最后补上了 Guava 本地限流和计数、队列、漏桶、令牌桶等通用实现方式。需要强调的是，限流手段远不止 Sentinel 一种，**技术选型时应结合组织内已有的基础设施标准与运维能力，挑选真正合适的限流产品**。

---
**本章节到此结束，欢迎在评论区留下你的收获和疑问**。对于本文未提及或未讲清楚的地方，也欢迎评论区批评指正，我会及时调整。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
