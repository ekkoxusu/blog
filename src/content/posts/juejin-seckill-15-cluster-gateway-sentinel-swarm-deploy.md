---
title: "集群部署：网关、熔断降级与容器化落地"
published: 2024-11-06
description: "从网关、熔断降级到 Swarm 容器化，讲清秒杀系统在分布式架构下的完整形态与集群部署落地步骤。"
tags: ["秒杀", "高并发", "秒杀系统", "Spring Cloud Gat", "Sentinel"]
category: "秒杀"
draft: false
---
前几章我们一直在**开发模式**下做演示：中间件用容器拉起，应用在 IDE 里直接跑。这种方式上手快、便于观察，但读者很难真正感受到秒杀系统在分布式架构中的样子。也有同学希望补充 Spring Cloud 的集成内容。因此本章换一个视角，从全局把秒杀系统在集群环境下的形态完整摊开来看一遍。

> **阅读提示**
> 本章图片较多且篇幅偏长，可以在浏览器中以新窗口打开查看高清大图；若习惯在 IDE 中阅读，也可以直接查看图片脚本。安装 Smart TOC 一类插件后，目录可拖拽，阅读体验会更好。源码获取方式见第五章。

## 一、总体架构

调整后的完整架构包含 **2 个微服务**与 **11 个以上中间件**，基本覆盖了当前主流的微服务技术与中间件形态。架构底层采用可伸缩的容器化方案：秒杀应用与所依赖的中间件都做了容器化，并由 Swarm 承担容器服务管理。之所以没有采用 K8S，主要是考虑到 Swarm 足够简单、轻量，对初学者更友好；如果你刚开始接触集群，从 Swarm 入手是比较稳妥的路径。

通过容器化，我们把应用与中间件拆成两个集群独立部署，便于分别管理。例如本机资源扛不住中间件集群时，完全可以把中间件单独搬到其他机器上。此外，绝大多数中间件都具备可视化界面，运维操作不必全靠命令行。

![图 01](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-01.png)

> **关于是否引入 Spring Cloud 组件的考量**
> 完整的微服务架构离不开服务注册、服务发现和负载均衡，Spring Cloud 也提供了 Consul 等对应方案。但我们既然采用了 Swarm 集群管理，而 Swarm 本身就具备服务注册、服务发现与负载均衡能力，就没有必要再刻意引入 Spring Cloud 的相关组件。少一层依赖，架构的整体复杂度也会随之下降。

与前序章节相比，本次调整主要补上了三块内容：**网关、降级熔断、容器化**。下面逐一说明它们的设计原则与落地方式。

### 网关：统一入口与治理点

**网关本质上是一种反向代理**。它把系统的 API 统一收敛到一处对外提供，同时在这一层统一处理外部请求。用景区来类比：游客进景区要先在检票口验票，验完票再按指示牌前往各自景点，网关承担的就是这个检票与分流的位置。

早期提到网关，大家首先想到的是 Nginx 这类老牌反向代理。但随着 API 数量激增、API 经济兴起，人们对网关的期待早已不止于转发，而是完整的 API 生命周期管理：从 API 创建到下线，涵盖创建、流量管理、身份管理、风控管理、负载均衡、熔断降级以及基础路由管理。正因如此，产品化的开源网关越来越多，例如 Kong、Tyk、Zuul，以及本章采用的 Spring Cloud Gateway。当然，大型互联网公司通常会选择自建网关。

### 熔断与降级：先把概念掰开

熔断与降级是微服务架构下的风险管控策略，通常也是网关的重要组成部分。但很多读者容易把这两个概念混淆，所以有必要先把边界说清楚。

#### 服务降级

服务降级一般指在**系统高负载**或**服务异常**时采取的**弃车保帅**策略。比如秒杀开启的瞬间，为了保住秒杀服务的稳定，可以主动暂停一些非必要业务，把服务器资源释放出来，例如暂停调度计算、延缓实时数据读取等。降级需要有策略：至少不能直接抛出冷冰冰的“服务不可用”，同时还要事先界定清楚哪些是核心业务、哪些可以暂时让路。

#### 服务熔断

熔断是微服务在遇到危险时的一种**自我保护**机制。家里的电路分成很多支路，冰箱一路、客厅一路，当某一路发生短路或漏电时，断路器会立刻断开这一路。因为家庭电路是并联的，不断开就会影响其他所有线路，这就是典型的熔断。

微服务同理：假设系统有十个服务，其中一个服务出了故障、响应极慢，如果不及时把它隔离出去，它的慢调用会沿着调用链传导，最终把所有服务拖垮，形成雪崩。再换个例子：一辆车在路中间抛锚，如果不尽快拖走，后车会越堵越多，最后形成大面积拥堵。解决思路无非两条——一是把故障车移走，二是在入口处限制车辆继续驶入；对应到工程上，就是设置清障车并在入口安排交警按拥堵情况决定是否放行。

![图 02](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-02.png)

断路器默认处于关闭状态，相当于道路畅通；当它检测到车辆严重缓行甚至无法行驶时，会先进入半关闭状态；如果多次探测后依旧拥堵，则直接断开当前道路，阻断后续车辆驶入。换句话说，当断路器发现某个服务持续失败时，就切断通往该服务的链路，直接向客户端返回失败。这种快速失败策略能有效阻断故障蔓延。

#### 两者的边界与联系

从上面的描述可以看出：降级是对有限资源的合理协调与取舍，熔断则是架构在危险时刻的**自我保护**。二者的出发点不同，处置手段也不同。

不过今天讨论时，人们常把降级和熔断放在一起讲，甚至误认为是一回事，其实不然。把限流、降级、熔断三者放在一起看，它们并不孤立，而是相辅相成：限流降低了系统负载，从而减少不必要的降级；熔断又可以看作一种特殊的降级。三者的共同目标都是保障服务稳定性。

#### 技术选型

熔断降级目前常见的方案有：

- Netflix Hystrix
- Resilience4J
- Sentinel
- Spring Retry

其中 Hystrix 与 Sentinel 值得单独说明。Hystrix 是 Netflix 开源的熔断方案，通过延迟容错与容错逻辑控制分布式服务之间的交互，核心思路是隔离服务之间的访问点，阻止级联故障，并提供回退选项，从而提升系统整体弹性。Sentinel 则是阿里开源、面向分布式服务架构的高可用防护组件，以流量为切入点，从流量控制、熔断降级、系统自适应保护等维度保障微服务稳定性。两者在功能与实现上差异不少，可参考下表了解大概，细节建议查阅官方文档。

| | Sentinel | Hystrix |
| --- | --- | --- |
| 隔离策略 | 信号量隔离 | 线程池隔离/信号量隔离 |
| 熔断降级策略 | 基于慢调用比例或异常比例 | 基于失败比率 |
| 实时指标实现 | 滑动窗口 | 滑动窗口（基于 RxJava） |
| 规则配置 | 支持多种数据源 | 支持多种数据源 |
| 扩展性 | 多个扩展点 | 插件的形式 |
| 基于注解的支持 | 支持 | 支持 |
| 限流 | 基于 QPS，支持基于调用关系的限流 | 有限的支持 |
| 流量整形 | 支持慢启动、匀速排队模式 | 不支持 |
| 系统自适应保护 | 支持 | 不支持 |
| 控制台 | 开箱即用，可配置规则、查看秒级监控、机器发现等 | 不完善 |
| 常见框架适配 | Servlet、Spring Cloud、Dubbo、gRPC 等 | Servlet、Spring Cloud Netflix |

## 二、容器化与 Swarm 集群

容器化技术已经相当普及，概念也较多，这里不再展开，基础较薄弱的读者可以自行补充相关资料。

### 认识 Swarm

Swarm 是 Docker 提供的集群化解决方案，通过 swarmkit 实现集群管理与编排功能。安装 Docker 之后即可获得开箱即用的集群管理能力，创建 Swarm 模式非常方便。相对 K8S，Swarm 简单轻量，但能力并不含糊，提供了不少实用特性：

- **基于 Docker 引擎的集群管理**：用 Docker 引擎 CLI 就能创建并管理集群，在集群中部署应用服务，不需要额外的编排软件；
- **声明式服务模型**：用声明式方法定义应用栈中各类服务所期望的状态；
- **弹性伸缩**：可为每个服务声明期望运行的任务数量，扩缩容时集群管理器会自动增删任务以维持期望状态；
- **服务发现**：管理器节点为集群内每个服务分配唯一 DNS 名称，并均衡容器负载；内嵌的 DNS 服务器可查询集群中运行的每个容器；
- **负载均衡**：可以把服务端口暴露给外部负载均衡器，内部也允许指定容器在各节点之间的分发方式；
- **内置安全**：所有节点强制 TLS 身份验证与加密，保障节点间通信安全；
- **滚动更新**：更新时可按节点增量分批部署，出现问题时还能回滚到先前版本。

#### 节点与服务

节点就是 Swarm 中的成员，分为 **Manager** 与 **Worker** 两类。Manager 负责服务的定义与创建，并把任务分发给 Worker，同时维护集群状态编排与管理功能。一个 Swarm 集群可以有多个 Manager，但只有一个 Leader，Leader 由其余 Manager 通过 Raft 算法选举产生。

Worker 从 Manager 接收并执行任务。默认情况下 Manager 同时也是 Worker，但可以配置为不承担任何工作负载，成为纯 Manager 节点。每个 Worker 节点上还有一个代理，负责把任务状态上报给 Manager，Manager 据此维护集群的期望状态。

![图 03](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-03.png)

使用 Swarm 时，我们启动的不是单个容器，而是**服务**。服务是“在 Worker 节点上执行的一个或多个任务的定义”。比如在 Swarm 上部署 flash-sale-app 时，flash-sale-app 就是一个服务。创建服务时需要指定容器镜像以及在容器内执行的命令。服务分为全局与复制两类：全局服务会在每个可用节点上运行一次；复制服务则由 Manager 按所需规模在节点上分配相应数量的任务。

任务只是一个容器加上要在容器内运行的命令，是 Swarm 的标准调度单元。任务一旦被分配到某个节点，就不能再迁移到别的节点，只能在所选节点上运行，或者失败。

### Swarm 的网络与负载均衡

Swarm 的负载均衡分为**内部负载均衡**与**外部负载均衡**。外部负载均衡即我们熟悉的 Nginx、HAProxy 等；内部负载均衡则由 Swarm 内置的负载均衡器基于 **Ingress** 网络完成。

![图 04](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-04.png)

Swarm 中的网络有三种类型：

- **Overlay**：用于管理集群内 Docker 守护进程之间的通信。创建方式与创建容器类似，也可以把新服务或容器接入已有 Overlay 网络，从而让服务之间互通；
- **Ingress**：一种特殊的 Overlay 网络，用于促进服务节点之间的负载均衡。任一节点在已发布端口上收到请求时，会交给名为 IPVS 的模块处理；IPVS 跟踪该服务的所有 IP 地址，选出其中一个，再通过 Ingress 网络把请求路由过去。初始化或加入集群时该网络会自动创建；
- **docker_gwbridge**：桥接网络，把 Overlay 网络（含 Ingress）连接到单个 Docker 守护进程的物理网络。默认情况下服务运行的每个容器都会连到其所在主机的 docker_gwbridge 网络，该网络同样在初始化或加入集群时自动创建。

关于内部负载均衡，Docker 借助 Linux 内核的 iptables 与 IPVS 实现服务发现和负载均衡。服务创建之后内部负载均衡即自动启用：服务会在所属网络上获得一个虚拟 IP，解析服务名时会返回该服务的全部虚拟 IP，并随机选取一个来调用，负载均衡由此完成。Swarm 的内部负载均衡有 **VIP** 与 **DNS 轮询**两种模式，默认使用 VIP 模式。

## 三、从配置到部署的落地细节

### 网关路由配置

秒杀网关 flash-sale-gateway 已公开托管在 GitHub，可直接获取源码：

- https://github.com/ThoughtsBeta/flash-sale-gateway
- git@github.com:ThoughtsBeta/flash-sale-gateway.git

路由配置如下所示：

```yaml
server:
  port: 8080
spring:
  application:
    name: flash-sale-gateway
  cloud:
    gateway:
      routes:
      - id: flash-sale-app-router
        uri: http://flash-sale-app:8090
        predicates:
          - Path=/api/**
```

Spring Cloud Gateway 是 Spring Cloud 家族成员，目标是提供简单有效的方式来路由 API，并配套安全性、监控指标与弹性能力。与 Kong 等网关相比，它的优势在于能与 Spring Boot 无缝融合，同时提供丰富的路由方式、断路器与限流集成。

![图 05](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-05.png)

### 熔断降级的配置持久化

前面已经讨论过熔断与降级的概念与区别，实现方案也有多种可选。不过秒杀应用最终选用的是 Sentinel，并没有引入 Hystrix，原因是限流环节已经使用了 Sentinel，而它本身也具备降级能力。由于限流逻辑此前已放在 flash-sale-app 中，这里就没有再单独放到 flash-sale-gateway 里——当然，放进去也完全没有问题。

与限流方案一致，降级规则同样放在 Nacos 中做持久化存储。配置已经导出并放在源码的 `enviroment/config/nacos` 目录下，直接导入即可。

![图 06](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-06.png)

因为为 Sentinel 配置了 Nacos 数据源，在 Nacos 中配好的规则会直接在 Sentinel 中生效。需要留意的是：既然以 Nacos 作为数据源，配置就应当统一在 Nacos 中维护，直接在 Sentinel 控制台里改的配置不会回写到 Nacos。

![图 07](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-07.png)

从 Sentinel 的降级界面可以看到规则由若干字段构成：资源名、熔断策略、异常数、熔断时长以及最小请求数等。熔断策略包含慢调用比例、异常比例、异常数三种。以图中配置为例，采用异常数作为策略：当最小请求数大于 5，且 60 秒内异常数超过 1 个时触发熔断。注意，若 QPS 本身较低，可能根本不会触发熔断。

另外，Sentinel 似乎把降级与熔断合在了一起。前文说过两者是不同概念，那它为何要融合？其实并非如此。降级是对资源的整合动作，涉及对非核心业务和功能的暂停与调整，这类动作很难在一个界面上完成；Sentinel 界面中显示的“降级”，你可以理解为它应该写的是“熔断”。

### 应用镜像与 Dockerfile

flash-sale-app 与 flash-sale-gateway 的源码中都提供了 Dockerfile，配置分别如下。

flash-sale-app 的 Dockerfile：

```shell
FROM kdvolder/jdk8
VOLUME /tmp
ADD ./start/target/start-0.0.1-SNAPSHOT.jar app.jar
RUN sh -c 'touch /app.jar'
ENV JAVA_OPTS=""
ENTRYPOINT [ "sh", "-c", "java $JAVA_OPTS -Djava.security.egd=file:/dev/./urandom -jar /app.jar" ]
```

flash-sale-gateway 的 Dockerfile：

```shell
FROM kdvolder/jdk8
VOLUME /tmp
ADD ./target/flash-sale-gateway-0.0.1-SNAPSHOT.jar app.jar
RUN sh -c 'touch /app.jar'
ENV JAVA_OPTS=""
ENTRYPOINT [ "sh", "-c", "java $JAVA_OPTS -Djava.security.egd=file:/dev/./urandom -jar /app.jar" ]
```

两份文件总体一致，仅应用路径不同。几个关键指令值得说明：

- **FROM**：指定基础镜像。这里用的是 Docker Hub 上使用人数较多的一款 JDK8 镜像，你也可以换成其他镜像，或自行制作基础镜像；
- **VOLUME**：指定临时文件目录为 /tmp。其效果是在主机的 /var/lib/docker 目录下创建临时文件并链接到容器的 /tmp。该步骤是可选的，但涉及文件系统时会很有必要；因为 Spring Boot 内嵌的 Tomcat 默认把 /tmp 当作工作目录；
- **ADD**：格式与性质大体与 COPY 一致，但额外增加了功能，Docker 引擎会尝试下载链接指向的文件放到目标路径；
- **RUN**：执行 Shell 命令；
- **ENV**：设置 JAVA_OPTS 参数；
- **ENTRYPOINT**：启动 app.jar。

镜像构建分两步。先在两份源码目录下用 Maven 打包：

```shell
mvn clean package
```

再构建镜像：

```shell
docker build -t falsh-sale-app .
docker build -t falsh-sale-gateway .
```

应用与网关是两个服务，所以要执行两条命令，`-t` 后面是镜像标签名。构建完成后可用 `docker images ls` 查看结果。

### 部署脚本与管理面板

镜像就绪后即可编写集群化部署脚本。为了让中间件集群与应用集群分开，我们准备了两套脚本并使用不同的网络，这样的结构更贴近实际环境。限于篇幅，具体配置请下载源码，在 `environment` 目录中查看。

![图 08](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-08.png)

默认情况下需要通过命令行管理 Docker 集群，如果能有可视化界面会方便很多，Portainer 在这方面表现不错。它既有商业化版本也有开源版本，可部署在 K8S、Docker 和 Swarm 等环境中，云端与本地均可运行。借助 Portainer，可以以可视化方式管理集群，减少操作失误。

![图 09](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-09.png)

除 Portainer 之外，docker-swarm-visualizer 在容器可视化方面也是不错的选择。

## 四、启动、验证与流量观测

> **部署前的提醒**
> 集群启动涉及的中间件较多，可能给本地计算机带来不小负担；如果你还想体验 Swarm 的服务伸缩，本就吃紧的机器性能会进一步承压。因此可以适当减少一些中间件的部署数量，让机器轻松一点。

### 启动集群

先初始化本地 Swarm 环境：

```shell
docker swarm init
```

再在 `enviroment/` 目录下启动中间件集群：

```shell
docker-compose -f docker-cluster-middlewares.yml up
```

随后启动应用集群，**务必先按前述步骤在本地构建好应用镜像**：

```shell
docker stack deploy -c docker-cluster-apps.yml apps
```

```shell
docker stack deploy -c docker-cluster-apps.yml apps
Ignoring unsupported options: restart
Ignoring deprecated options:
container_name: Setting the container name is not supported.

Creating network apps_thoughts-beta-cluster-apps
Creating service apps_flash-sale-app
Creating service apps_flash-sale-gateway
```

你可能注意到，启动中间件用的是 `docker-compose`，启动应用用的是 `docker stack`。这两个命令既有相似之处也有差异：前者更适合本地单机开发环境部署，后者更适合多机器集群部署。

集群启动成功后，访问 Portainer（http://localhost:9000）即可查看本地容器情况，包括 Swarm 集群下的服务、stack 与网络等。

![图 10](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-10.png)

在 Portainer 中查看已部署的服务，还能直接做伸缩。例如把 flash-sale-app 的容器数量从 2 改为 3，即扩容；也可以从 3 改为 1，即收缩。Swarm 的操作就是这么直接。

![图 11](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-11.png)

### 功能验证

中间件和应用部署完成后，可以用 Postman 验证整个集群是否正常，包括新加入的网关服务。**需要留意的是**：相较此前单机服务，我们调整了所有 API 的路径，统一加上 `/api` 前缀以便网关转发，网关端口设为 8080，原秒杀应用端口仍为 8090。集群测试的 API 集合也已加入 Postman 并提交到源码，可直接从源码更新到本地查看。

从下图可以看到集群工作正常，网关路由转发正常，能够正常读取数据。

![图 12](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-12.png)

### 流量观察

为验证 Swarm 网络的负载均衡，我们把应用扩容到 2 个副本，并把应用 IP 设置到 Logback 日志中，具体设置方式可在源码中查看。请求 API 时应用会把日志上报到 ELK，于是在 Kibana 上做了基于 IP 的统计图表。从图表中可以看出，流量确实分散到了不同的容器里；不过样本量太小，尚未体现出负载时的均衡效果。

![图 13](/images/juejin/seckill/juejin-seckill-15-cluster-gateway-sentinel-swarm-deploy-13.png)

## 小结

本章讲的是降级熔断与容器化集群部署。严格来说，这些内容并非秒杀架构的核心，但它们是理解秒杀完整架构不可或缺的一块，尤其对分布式架构的初学者而言，本章有助于建立对秒杀应用整体形态的认知。内容重点集中在网关、降级与熔断：先讲清基本概念，再介绍 Swarm 集群的相关知识点，最后从源码出发说明如何做集群化部署。

本章涉及的概念与技术较多，包括网关、降级、熔断等概念，以及 Spring Cloud Gateway、容器化、Swarm、Portainer 等具体应用。需要强调的是，本章的目的不是普及这些技术，而是借助它们把分布式架构中的关键组成串联起来。因此理解这些技术时，应站在分布式架构的角度，想清楚它们在整体中扮演什么角色，在头脑中形成立体的认知。至于具体实现，每种方案都是可替代的：有兴趣可以深究，暂时没兴趣也可以先放一放。

---

**本章节到此结束，欢迎在评论区留下你的收获和疑问**。对于本文未提及或未讲清楚的地方，也欢迎在评论区批评指正，我会及时调整。

**参考资料与扩展阅读**

- 《Swarm mode overview》
- 《Docker Swarm 服务发现和负载均衡原理》
- 《Swarm 多节点实战》
- 《Docker Swarm 管理节点高可用分析》
- 《Sentinel 与 Hystrix 的对比》
- 《SpringCloud gateway》
- 《十分钟明白什么是容器技术》

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
