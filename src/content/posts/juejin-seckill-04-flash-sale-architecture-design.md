---
title: "从需求到架构：秒杀系统方案设计全景"
published: 2024-04-19
description: "以真实秒杀需求为起点，完成用户故事拆解、DDD分层与限界上下文设计，并给出时序图、核心表结构与工程模块划分。"
tags: ["秒杀", "高并发", "秒杀系统", "DDD", "架构设计"]
category: "秒杀"
draft: false
---
前面两篇我们讨论了秒杀系统的技术难点、设计原则和应对方法，但原则若不能落到工程里，读起来难免隔靴搔痒。从这一篇开始，我们进入实战：先把产品口中的“秒杀系统”拆成可验收的需求，再据此确定目标、架构、数据模型和工程模块。

需要说明的是，本文不是一份面面俱到的技术方案文档，而是为后续实现建立共同语境。接口定义、类图、异常处理等细节，会在具体模块实现时展开。

## 一、从一句“下周上线”到可验收需求

假设产品经理周五傍晚找到你，说需要一套秒杀系统：中秋节可以秒杀月饼，双十一可以秒杀特价商品，圣诞节甚至可以秒杀“圣诞老人”，并且最好下周末上线。面对这种表达，直接开始写代码通常是最危险的选择。更合理的做法是先引导对方补充业务约束，把模糊描述收敛成可讨论的范围。

经过沟通，至少可以确认以下几点：

- 运营可以组织不同的秒杀场次，多个场次能够同时进行；
- 每个场次可以上线不同的秒杀品；
- 运营能够灵活控制场次和秒杀品的状态，以及上下线时间；
- 用户可以按活动场次查看秒杀品和详情；
- 秒杀品详情页展示库存、商品介绍等信息，并支持下单；
- 初期并发流量约 10 万，后续可能继续增长，具体取决于运营效果和投入。

业务是技术的出发点，也是最终的落脚点。此时不要急着画架构图，而应先把需求整理成用户故事和验收标准，让产品、研发、测试对“什么算完成”达成一致。下面就是经过梳理后的用户故事视图。

![图 01](/images/juejin/seckill/juejin-seckill-04-flash-sale-architecture-design-01.jpg)

### 1. 创建秒杀活动

运营需要创建新的秒杀活动，以便组织和管理秒杀品。活动至少包含名称、描述、活动起止时间等关键字段。校验规则包括：名称非空且长度不超过 20；描述可为空且长度不限；起止时间必填，结束时间不能早于开始时间，并需满足当前时间约束。字段合法时创建成功，否则失败；同时还要做权限校验，未授权运营不能创建活动。

### 2. 上线秒杀品

运营在创建活动后，可以上线新的秒杀品。秒杀品需要商品编码、标题、副标题、描述、库存、原价、秒杀价、起止时间、所属活动等字段。其中商品编码非空且不超过 20，标题不超过 50，副标题不超过 100，描述可空；库存、原价、秒杀价均为大于 0 的数值，且秒杀价不得高于原价；起止时间必须合法，所属活动不能为空。

上架时还要做业务校验：必要字段不合法则拒绝上架；同一活动下若已存在相同商品编码且处于进行中的秒杀品，应拒绝重复上架；指定的活动不存在或已经下架时，同样拒绝上架。

### 3. 查看秒杀活动与秒杀品

用户应能查看进行中的秒杀活动列表，列表展示活动名称、活动状态等信息，该查询无需权限校验，对所有用户开放。点击某个活动后进入秒杀品列表，列表至少包含秒杀品标题、秒杀价和剩余库存；再点击具体秒杀品进入详情页，展示标题、副标题、描述、剩余库存、原价、秒杀价和起止时间。

### 4. 下单与订单管理

在秒杀品详情页，有库存时秒杀按钮可用；无库存或活动已结束时按钮置灰。用户点击后应出现 loading 提示，直到请求结束或超时；成功或失败后 loading 消失并给出明确提示。

“我的订单”按分页展示下单成功的秒杀品，包含订单编号、秒杀品标题、下单时间、状态，并提供取消和删除操作。取消订单会恢复库存，订单仍保留在列表中；删除订单不恢复库存，订单从列表中消失。

## 二、目标、约束与总体架构

需求明确后，需要把它转换成可衡量的系统目标。

| 目标 | 关键点 |
|---|---|
| 业务目标 | 覆盖上述用户故事场景，按计划交付 |
| 技术目标 | 秒杀品详情页接口目标 100,000 QPS；秒杀接口目标 10,000 QPS |
| 架构目标 | 系统高可用：指标可监控、故障可预警、资源可伸缩 |

这里的 QPS 目标必须结合硬件配置和集群规模来理解。脱离服务器规格谈吞吐量没有意义，真正重要的是建立评估系统整体性能的方法，并能定位瓶颈、验证优化效果。

总体架构分别从分层视角和链路视角描述。前者关注模块职责与依赖方向，后者关注一次请求经过哪些组件。

**分层架构视角**

![图 02](/images/juejin/seckill/juejin-seckill-04-flash-sale-architecture-design-02.jpg)

**链路视角**

![图 03](/images/juejin/seckill/juejin-seckill-04-flash-sale-architecture-design-03.png)

为了降低理解门槛，技术选型尽量采用主流方案：Spring Boot 作为应用框架，MySQL 与 MyBatis 负责持久化，Redis 结合本地缓存承担缓存能力，JUnit 做单元测试；部署层面使用 Docker，容器管理采用 Swarm、Portainer；可观测性使用 Prometheus 与 Grafana；限流使用 Sentinel；压测工具为 JMeter。

## 三、DDD 分层与限界上下文

应用架构借鉴 DDD 的分层思想，划分为用户界面层、应用层、领域层和基础设施层。各层职责和依赖关系如下图所示。

![图 04](/images/juejin/seckill/juejin-seckill-04-flash-sale-architecture-design-04.jpg)

用户界面层位于最上层，负责接收 API 请求、定义请求模型和处理异常，承担类似 BFF 的职责。应用层面向用户故事，负责前端场景编排、事件处理、调度以及其他聚合处理，它承载的是易变的应用程序逻辑。领域层则沉淀相对稳定的业务规则，是领域模型和相关设计元素的表现，是系统中最需要精心打磨的部分。

一个值得注意的设计点是：领域层不直接依赖基础设施层，反而由基础设施层依赖领域层。这样做是为了让领域层保持纯净，对外只依赖抽象，而不是依赖持久化实现。若领域层直接依赖基础设施，领域模型会逐渐被持久化细节污染，模块也会变得臃肿。

基础设施层为上层提供通用技术能力，包括消息处理、持久化机制、缓存处理，并通过架构适配支持各层之间的交互。

在 DDD 项目中，还需要识别限界上下文和子域。秒杀系统里，活动域、秒杀品域属于核心子域，需要重点设计并亲自实现；账号、交易结算等属于支撑子域，具备复用属性，可以与其他团队或业务共享；风控、缓存、限流等属于通用子域，通常通过开源产品、云服务或采购引入。

![图 05](/images/juejin/seckill/juejin-seckill-04-flash-sale-architecture-design-05.jpg)

划分核心域、支撑域和通用域的价值，不只是画图，而是帮助团队分配资源：把最优秀的人力和最多的精力投入到真正形成竞争力的核心域，其他部分则选择复用、集成或采购。

## 四、用时序图固化关键链路

用户故事一共对应 7 个时序图。限于篇幅，这里先展示秒杀品详情查询和同步下单两个关键链路，其余时序图会在后续模块中结合实现说明。

**秒杀品详情示例时序图**

![图 06](/images/juejin/seckill/juejin-seckill-04-flash-sale-architecture-design-06.png)

**同步下单示例时序图**

![图 07](/images/juejin/seckill/juejin-seckill-04-flash-sale-architecture-design-07.png)

时序图的作用是把“谁调用谁、先后顺序是什么、异常在哪里处理”提前讲清楚，避免实现阶段各层职责混乱。尤其是秒杀下单链路，后续会在同步方案基础上引入缓存、限流、异步削峰等手段，届时这条基础链路就是演进的起点。

## 五、核心数据模型

系统初期围绕三张核心表展开：秒杀活动表、秒杀品表和秒杀订单表。下面的建表语句适用于尚未分库分表的场景；分库分表版本可参考源码 environment 目录下的初始化脚本。

### 1. 秒杀活动表

```sql
CREATE TABLE IF NOT EXISTS flash_sale.`flash_activity` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',
  `activity_name` varchar(50) NOT NULL COMMENT '秒杀活动名称',
  `activity_desc` text COMMENT '秒杀活动描述',
  `start_time` datetime NOT NULL COMMENT '开始时间',
  `end_time` datetime NOT NULL COMMENT '结束时间',
  `status` int(11) NOT NULL DEFAULT '0' COMMENT '活动状态',
  `modified_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '更新时间',
  `create_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (`id`),
  KEY `flash_activity_end_time_idx` (`end_time`),
  KEY `flash_activity_start_time_idx` (`start_time`),
  KEY `flash_activity_status_idx` (`status`)
) ENGINE=InnoDB CHARSET=utf8mb4 COMMENT='秒杀活动表';
```

### 2. 秒杀品表

```sql
CREATE TABLE IF NOT EXISTS flash_sale.`flash_item` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',
  `item_title` varchar(50) NOT NULL COMMENT '秒杀品标题',
  `item_sub_title` varchar(50) NULL COMMENT '秒杀品副标题',
  `item_desc` text COMMENT '秒杀品介绍富文本',
  `initial_stock` int(11) NOT NULL DEFAULT '0' COMMENT '初始库存',
  `available_stock` int(11) NOT NULL DEFAULT '0' COMMENT '可用库存',
  `stock_warm_up` int(11) NOT NULL DEFAULT '0' COMMENT '库存是否已预热',
  `original_price` bigint(20) NOT NULL COMMENT '原价',
  `flash_price` bigint(20) NOT NULL COMMENT '秒杀价',
  `start_time` datetime NOT NULL COMMENT '开始时间',
  `end_time` datetime NOT NULL COMMENT '结束时间',
  `rules` text COMMENT '可配规则，JSON格式',
  `status` int(11) NOT NULL DEFAULT '0' COMMENT '秒杀品状态',
  `activity_id` bigint(20) NOT NULL COMMENT '所属活动ID',
  `modified_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '更新时间',
  `create_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (`id`),
  KEY `flash_item_end_time_idx` (`end_time`),
  KEY `flash_item_start_time_idx` (`start_time`),
  KEY `flash_item_status_idx` (`status`)
) ENGINE=InnoDB CHARSET=utf8mb4 COMMENT='秒杀品表';
```

### 3. 秒杀订单表

```sql
CREATE TABLE IF NOT EXISTS flash_sale.`flash_order` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',
  `item_id` bigint(20) NOT NULL COMMENT '秒杀品ID',
  `activity_id` bigint(20) NOT NULL COMMENT '秒杀活动ID',
  `item_title` varchar(50) NOT NULL COMMENT '秒杀品标题',
  `flash_price` bigint(20) NOT NULL COMMENT '秒杀价',
  `quantity` int(11) NOT NULL COMMENT '数量',
  `total_amount` bigint(20) NOT NULL COMMENT '总价',
  `status` int(11) NOT NULL DEFAULT '0' COMMENT '订单状态',
  `user_id` bigint(20) NOT NULL COMMENT '用户ID',
  `modified_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '更新时间',
  `create_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `flash_order_id_uk` (`id`),
  KEY `flash_order_user_id_idx` (`user_id`)
) ENGINE=InnoDB CHARSET=utf8mb4 COMMENT='秒杀订单表';
```

## 六、工程模块与进度管理

工程按分层拆成多个 Maven 模块，同时把中间件初始化、压测脚本和启动入口独立出来，便于本地复现和后续容器化部署。

```text
flash-sale
├── environment                 # 中间件初始化脚本、数据与 docker-compose
├── postman                     # Postman 测试脚本
├── flash-sale-controller       # UI 层，处理 API 请求
├── flash-sale-app              # 应用层，用例编排
├── flash-sale-domain           # 领域层，核心业务规则
├── flash-sale-infrastructure   # 基础设施层，持久化与缓存实现
├── start                       # 系统启动入口
└── pom.xml
```

进度管理最初计划使用 Trello 看板，但由于部分读者访问不便，暂停维护，改用 GitHub 集成的看板来跟踪已完成、进行中和未开始的需求。

![图 08](/images/juejin/seckill/juejin-seckill-04-flash-sale-architecture-design-08.jpg)

## 小结

本文从产品经理的一句“下周上线”出发，把模糊诉求拆成 7 组用户故事和验收标准，再据此确定业务目标、技术目标与架构目标，并给出 DDD 分层、限界上下文、关键时序图、核心表结构和工程模块划分。整个方案的重点不是一次性堆出所有细节，而是先把边界、依赖和关键链路定下来，为后续逐模块实现提供稳定骨架。

下一篇文章将从“上线秒杀活动和秒杀品的管理”开始，把这份方案落到具体代码。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
