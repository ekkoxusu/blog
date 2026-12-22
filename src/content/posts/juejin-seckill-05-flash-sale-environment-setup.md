---
title: "开箱即用：搭建可运行的高并发秒杀实验环境"
published: 2024-05-07
description: "手把手完成秒杀源码获取、Docker中间件一键部署、IDE与容器两种启动方式以及Postman接口验证，快速搭起可运行的高并发秒杀实验环境。"
tags: ["秒杀", "高并发", "秒杀系统", "环境搭建", "Docker"]
category: "秒杀"
draft: false
---
## 先把环境跑通，再谈架构细节

前面几节把秒杀的业务目标与整体架构思路铺开了，接下来要做的不是继续堆理论，而是把一个能跑起来的工程放到自己电脑上。原因很直接：秒杀这类系统真正的难点藏在细节里——缓存与数据库怎么保持一致、库存扣减如何保证原子性、流量怎么削峰和限流，这些只有亲手把服务启起来、把接口打上去、把日志和监控看一遍，才会有体感。所以本文的目标很务实：拿到源码，装好中间件，启动应用，跑通一个接口。

为照顾不同阅读习惯，我们准备了一份上手视频，B 站地址：https://www.bilibili.com/video/BV1EF41187ij?share_source=copy_web 。图文搭配视频，环境搭建通常十几分钟就能结束。

![图 01](/images/juejin/seckill/juejin-seckill-05-flash-sale-environment-setup-01.png)

## 源码从哪里拿

小册配套的示例工程已开源，面向所有读者开放，直接 clone、fork、star 都可以，也欢迎转给身边同样在做高并发练习的同学。工程拆成两个仓库：

- 核心应用：https://github.com/ThoughtsBeta/flash-sale
- 网关应用：https://github.com/ThoughtsBeta/flash-sale-gateway

之所以分两个仓库，是因为在真实架构里网关承担流量入口职责（路由、鉴权、限流前置、风控），业务应用负责下单与库存，两者的部署形态与扩容策略并不相同，拆开更贴近生产形态。

工程构建在 Spring Boot 与 Spring Cloud 之上，覆盖的能力大致可归为几类：

- 分布式架构骨架：服务注册与配置、服务间调用、统一网关入口；
- 两级缓存的用法：本地缓存与分布式缓存如何配合，热点数据往哪儿放；
- 库存扣减的两条路径：同步直扣与基于异步队列的扣减；
- 去中心化的分库分表与库存分桶扣减；
- 限流、降级、熔断的落地写法，黑白名单对抗与安全风控策略；
- 领域驱动设计的建模实践，RESTful 接口设计与统一响应体；
- 容器化与 Swarm 集群部署，Redis、Nacos、RocketMQ、ELK 等十余个中间件的实际接入；
- 动态配置下发，以及指标度量与监控。

如果读完源码你有更优雅的实现，或者发现了 bug，欢迎提 PR 一起打磨。

## 技术选型：主流、够用、能一键装

选型上刻意保守：全部采用社区主流方案，尽量降低额外的理解成本。中间件看着不少，但真正与秒杀主线强相关的只有缓存、消息队列、配置中心、注册中心这几项，其余属于支撑设施。遇到不熟悉的组件不必卡住，后面讲到关键环节时会重点拆解；非核心组件可以先跳过，不影响主线理解。

同样地，这么多中间件不需要你逐个手动装。我们把它们全部收进了 Docker Compose，一条命令就能拉起。

![图 02](/images/juejin/seckill/juejin-seckill-05-flash-sale-environment-setup-02.png)

## 启动应用：三步走

### 认识 environment 目录

打开源码根目录会看到一个 `enviroment` 目录（沿用仓库里的拼写），中间件的编排脚本与配置都在其中：

| 文件 / 目录 | 作用 |
| --- | --- |
| `docker-compose.yml` | 完整版中间件编排，执行 `docker-compose -f docker-compose.yml up` 可安装全部依赖组件 |
| `docker-compose-light.yml` | 轻量版编排，剔除非必要组件，**本地开发推荐用它** |
| `docker-cluster-middlewares.yml` | Swarm 网络下的中间件集群部署方案 |
| `docker-cluster-apps.yml` | Swarm 网络下的应用集群部署方案 |
| `config` | Prometheus、MySQL 等组件的配置文件 |
| `grafana-storage` | Grafana 的数据源与看板数据，直接加载即可用 |
| `data` | 中间件运行时产生的数据目录，例如 MySQL 数据文件；不入 Git，首次运行后才出现 |

把 `data` 放在工程目录里而不是系统默认路径，好处是数据可见、可控：想重置环境，清空它再来一遍即可。`grafana-storage` 也一并提供，是因为 Grafana 的数据源与看板手工配置相当费时间。

![图 03](/images/juejin/seckill/juejin-seckill-05-flash-sale-environment-setup-03.png)

### 第一步：拉起中间件

进入 `environment` 目录后执行：

```shell
# 启动轻量版中间件（本地开发推荐）
docker-compose -f docker-compose-light.yml up

# 停止并移除容器
docker-compose -f docker-compose-light.yml down

# 强制重建全部容器
docker-compose -f docker-compose-light.yml up --force-recreate
```

如果对 Docker 命令行不熟，装一个 Docker Desktop 会轻松很多，容器状态和日志都能直接点开看。

#### 库表初始化是自动完成的

业务表的建表脚本已经放在 `enviroment/config/mysql/init` 下，MySQL 容器首次启动时会自动执行，不需要手工连库跑 SQL：

```
.
├── config
│   └── mysql
│       └── init
│           ├── flash_sale_init.sql          // 默认主库初始化语句
│           ├── flash_sale_init_sharding_0.sql // #0 分库初始化语句
│           ├── flash_sale_init_sharding_1.sql // #1 分库初始化语句
│           └── nacos_init.sql               // Nacos 持久化语句
├── docker-cluster-apps.yml
├── docker-cluster-middlewares.yml
├── docker-compose-light.yml
└── docker-compose.yml
```

这里有两份初始化脚本需要区分：`flash_sale_init.sql` 负责业务表，`nacos_init.sql` 负责 Nacos。示例系统要用 Nacos 的动态配置能力，而 Nacos 默认是内存存储，所以我们额外给它配了一套基于 MySQL 的持久化方案，否则每次重启配置就丢了。

### 第二步：启动应用

启动前先确认第一步的容器都已正常拉起。

1. 在源码根目录执行 `./mvnw clean install`，把依赖装齐；
2. 以 `start` 模块里的 `com.actionworks.flashsale.FlashSaleApplication` 作为程序入口启动。

> **提醒**：本地 IDE 运行时，请把激活的 profile 指定为 `local`。

调试阶段推荐这种方式，应用会直接连上前一步装好的中间件。

如果你想用容器方式跑，也很简单：

```shell
# 构建本地镜像
docker build -t flash-sale-app .
# 确认镜像已生成
docker images
```

然后把下面这段加进 `docker-compose.yml`，中间件起来的同时应用也跟着起；当然也可以用独立文件管理。注意容器内的应用与中间件处于同一网络，此时 profile 要指定为 `docker`：

```yml
services:
  flash-sale-app:
    image: flash-sale-app
    container_name: flash-sale-app
    environment:
      - SPRING_PROFILES_ACTIVE=docker
    ports:
      - 8090:8090
    networks:
      - thoughts-beta-cluster-apps
    restart: on-failure
  flash-sale-gateway:
    image: flash-sale-gateway
    container_name: flash-sale-gateway
    environment:
      - SPRING_PROFILES_ACTIVE=docker
    ports:
      - 8080:8080
    networks:
      - thoughts-beta-cluster-apps
    restart: on-failure
```

### 第三步：用 Postman 验证接口

中间件起好、应用启动之后，别急着写代码，先确认链路是通的。测试脚本同样不用你自己攒：工程根目录下的 `postman` 目录里放好了接口定义与测试数据，导入 Postman 后点一下就能发请求。

```
├── environment
│   ├── config
│   ├── data
│   ├── docker-compose.yml
│   └── grafana-storage
└── postman
    └── flash-sale-postman.json   # 测试脚本
```

脚本内部按场景拆成两组：单机测试与集群测试。本地开发用单机 API 集合即可，集群相关接口要等 Swarm 部署完成后再用。压测部分相对独立也更为复杂，会单独开章讲解，这里先不展开。

![图 04](/images/juejin/seckill/juejin-seckill-05-flash-sale-environment-setup-04.png)

## 图片看不清怎么办

文中时序图、类图较多，若看不清可以：

1. 图片都是高清的，在图片上右键选择「在新窗口打开图片」即可查看原图；
2. 时序图由 PlantUML 生成，脚本放在源码的 `diagram` 目录下，IDE 装上 PlantUML 插件随时能改能看。使用插件需要本机装有 `graphviz`，没有的话按相关教程安装即可。

## 小结

本文做的事情很朴素：拿到两套仓库，用 Docker Compose 拉起中间件并自动完成库表初始化，在 IDE 或用容器启动应用，最后用现成的 Postman 脚本验证接口可用。走完这一遍，你手上就有了一个可以随时增删实验的可运行环境。

下一章进入正题：秒杀活动与秒杀商品的关键设计，以及它们对应的源码实现。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
