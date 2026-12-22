---
title: "日志治理：把可观测性落到秒杀系统的日志里"
published: 2024-09-11
description: "从可观测性三支柱出发，结合 ELK 日志架构，讲解秒杀系统的日志规范、采集配置、报表验证与错误监控落地方法。"
tags: ["秒杀", "高并发", "可观测性", "日志治理", "ELK"]
category: "秒杀"
draft: false
---
## 从疑问到洞察

读源码、看架构时，常有疑问：本地缓存和分布式缓存到底有没有效果？异步下单各阶段数据如何，出错怎么定位？能否按任务标识还原处理过程？这些设计真的成立吗？如果没有可靠观测和验证，秒杀系统就像隔着一层雾。问题最终指向同一件事：如何洞察系统。洞察 = 可观测性 + 数据分析。本文从可观测性和基于 ELK 的日志治理两条线展开。

可观测性（Observability）来自控制理论，衡量从外部输出了解系统内部状态的能力，后来被引入软件领域，并成为分布式架构的事实标准。可观测系统允许我们了解、衡量内部结构，从结果追溯根因。分布式架构中，可观测性是关键组成部分，对秒杀系统同样不可或缺。

![图 01](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-01.jpg)

## 三个支柱与监控的关系

指标（Metrics）、日志（Logging）、跟踪（Tracing）是可观测性的三个支柱。日志是离散事件的时间戳、不可变记录，用于识别不可预测行为并观察故障前后的系统变化，建议以 JSON 等结构化方式记录，便于自动索引和查询；指标是一段时间内聚合的统计数值，例如内存总量、每秒请求数，是监控基础；跟踪提供跨服务的请求定位能力，帮助判断哪个组件导致错误、性能瓶颈在哪里。

![图 02](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-02.png)

可观测性与监控并不等同。可观测性是目标，监控是实现目标的方式之一：系统故障时，可观测性帮助我们理解原因，监控告诉我们哪里出错。压测章节已经完成指标定义，本文聚焦日志部分，分布式跟踪会在后续章节继续展开。

## ELK 日志治理架构

确定日志治理目标后，需要选择落地方案。大型互联网公司常自研或二次开发日志平台，以便融合业务系统、中间件和平台数据；中小企业可以采用开源方案，ELK 是典型代表。ELK 的工作方式：通过 Logstash 或 Filebeat 采集应用、中间件日志，经 Pipeline 加工处理，再写入 Elasticsearch；之后可由 Kibana、Prometheus 等做日志监控与处理，数据团队也可以读取日志做分析。

![图 03](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-03.png)

## 分布式日志治理的七条原则

在几十上百台服务间找一条错误日志，无异于大海捞针。分布式日志治理需要适合架构的方案，并遵循以下原则。

1. 使用关联 ID。关联 ID（correlation ID）是跟踪单个请求的唯一标识符，生成方式不重要，关键是唯一、下游可访问、能与其他服务调用关联。它可以是跟踪 ID，理想状态下还能串联服务与中间件调用；阿里的“鹰眼 ID”就是此类标识。
2. 结构化日志。不同服务若用逗号、竖线等不同分隔符，日志难以统一解析和采集。结构化日志基于一致的、预先确定的消息格式创建日志，把日志数据变成可无缝查询、搜索、分析的格式，既对人可读，也对机器可解析。
3. 提供信息丰富的应用日志。出错时要第一时间知道发生了什么，日志至少应包含服务名称、用户名、关联 ID、UTC 消息接收时间、类名或方法名、关键业务数据、出错调用栈。
4. 可视化日志数据。分布式架构下不能逐台登录机器查日志，需要 Kibana、阿里云 SLS 等工具对采集结果加工，并提供可视化查询和报表。
5. 使用集中式日志存储。每个服务各自实现日志存储会越来越难管理，检索和分析也复杂；把日志发送到集中位置，团队更容易管理、协调日志数据，也便于调查问题、关联服务和配置报警。
6. 高效查询日志。使用关联 ID，开发或测试人员应能访问应用内完整请求链路，这是定位分布式故障的重要组成部分。
7. 处理故障。根据采集的日志数据设置报警策略，系统故障时才能第一时间感知。

## 秒杀系统的日志规范

标准结构化日志是日志治理的关键，也是数据源头；源头不标准，采集就会困难重重。很多组织第一步做得并不好，写日志随意。怎样低成本写出高质量日志？先把日志分为系统日志和业务日志。系统日志包括 IP、服务名、跟踪 ID、响应时间、类名方法名、中间件等，通常由平台能力采集，与开发者关系不大；业务日志与业务强关联，为业务服务，例如下单日志记录业务信息，如何写好业务日志是开发者要关心的问题。

实践中可以总结出一种低成本、有参考价值的业务日志写法：三段式日志。

![图 04](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-04.png)

一条记录包含三个关键部分，理解要义后再照做，避免画虎不成反类犬。

- 关键字（Keyword）：特定业务的关键特征词，用于组合多条日志和数据分析。比如下单关键字用 placeOrder，看到它就知道业务含义，也能用它串联业务行为。
- 关键说明（Keynote）：特定业务环节与动作的描述，紧跟关键字之后。异步下单包含下单、任务提交、处理等环节，可用“下单开始”“下单任务提交”“下单任务处理”等说明阶段。
- 关键参数（KeyParams）：特定业务环节的输入参数或输出数据。用户 10001 下单后获得订单 ID 0001，入参 10001 和输出 0001 都是关键参数；它不只写给人看，也要让机器读懂。

三段式日志要准确记录必要数据，同时让人和机器都能读懂，因此要遵守两个规定：以特定符号（如竖线）分割日志字段，便于日志平台解析，不建议用空格或其他容易混淆的符号；关键参数以英文逗号分隔，所有参数不要包含字段名。比较“2,D001”“userId:2,D001”“userId:2,orderId:D001”，显然“2,D001”更便于机器阅读和解析。参数含义在写入日志时已经明确，需要的是数据，不是字段名。不同组织规定不同，有的团队会提供 SDK 工具帮助统一日志。

## 日志配置落地

ELK 环境搭建脚本已整合到 environment 下的 docker-compose.yml，但服务较多、启动压力大，因此单独提供 docker-compose-elk.yml，移除了非必要服务；ELK 配置位于 environment/config/elk 目录。

新版 ELK 启动后的界面如下，关注最右侧的 Kibana，左侧功能也可探索。

![图 05](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-05.png)

Kibana 是 ELK 中经典的日志查询和报表工具，本身不保存数据，可看作 Elasticsearch 的 UI 层，用于定制日志报表和查询日志数据。

![图 06](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-06.png)

进入 Kibana 后需要配置索引、报表和标签。若此前不熟悉，操作可能繁琐；源码已将配置导出为 environment/config/elk/config/export.ndjson，可在 Stack Management/Saved objects 管理界面导入。

![图 07](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-07.png)

应用侧 Logback 配置包括依赖引入和 logback-spring.xml 调整。依赖如下：

```xml
<dependency>
  <groupId>net.logstash.logback</groupId>
  <artifactId>logstash-logback-encoder</artifactId>
  <version>5.1</version>
</dependency>
```

logback-spring.xml 有两个重点：指定 Logstash 地址；设置 JSON 结构化日志。对于指定 Appender，直接通过 TCP 发送到 Logstash，格式设为 JSON。为了与索引中 ES 保留字段或其他字段区分，所有字段增加 app_ 前缀。

```xml
<appender name="LOG_STASH" class="net.logstash.logback.appender.LogstashTcpSocketAppender">
  <destination>127.0.0.1:5044</destination>
  <queueSize>1048576</queueSize>
  <encoder charset="UTF-8" class="net.logstash.logback.encoder.LoggingEventCompositeJsonEncoder">
    <providers>
      <timestamp>
        <timeZone>UTC</timeZone>
      </timestamp>
      <pattern>
        <pattern>
          {
            "app_date": "%d{yyyy-MM-dd HH:mm:ss:SSS}",
            "app_thread": "%thread",
            "app_traceId": "%X{traceId}",
            "app_level": "%level",
            "app_logger": "%logger{40}",
            "app_message": "%msg%n"
          }
        </pattern>
      </pattern>
    </providers>
  </encoder>
</appender>
```

Logstash 配置包括 input、filter、output 三部分。input 定义地址、端口和 JSON 编码；filter 转换日志字符串，重要点是通过 mutate 插件解析三段式日志。例如把 itemOnline|上线秒杀品|{},{},{} 解析成 keyword=itemOnline、keynote=上线秒杀品、keyParams={},{},{}，这些字段可与其他字段一起作为索引字段；output 定义 ES 地址和索引名。

```
input {
  tcp {
    host => "0.0.0.0"
    port => 5044
    codec => json_lines
  }
}

filter {
  mutate {
    split => ["app_message","|"]
  }
  if [app_message][0] {
    mutate { add_field => { "app_keyword" => "%{[app_message][0]}" } }
  }
  if [app_message][1] {
    mutate { add_field => { "app_keynote" => "%{[app_message][1]}" } }
  }
  if [app_message][2] {
    mutate { add_field => { "app_params" => "%{[app_message][2]}" } }
  }
}

output {
  elasticsearch {
    hosts => "http://elasticsearch:9200"
    index => "flash-sale-%{+YYYY.MM.dd}"
    ecs_compatibility => disabled
  }
}
```

完成 Logback 和 Logstash 配置后，Kibana 索引中可看到字段。老版本 ES 字符串类型只有 string；5.x 之后新增 keyword 和 text。秒杀系统统一使用 keyword：keyword 不分词，直接索引，支持模糊、精确匹配，支持聚合和排序；text 支持分词、全文检索、模糊和精确查询，不支持聚合和排序。

![图 08](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-08.png)

建立索引后，可根据索引字段定制报表。创建报表时选择报表类型并添加合适过滤器，过滤器可方便使用索引字段及组合运算，但要留意 keyword 与 text 类型。秒杀报表统一使用 keyword。

![图 09](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-09.png)

## 关键数据变更日志

原则上，涉及服务端数据状态变更的操作都应输出详尽、必要的日志，用于查询和审计。源码中已添加相关日志，这里举两个例子：秒杀品发布日志和秒杀品上线日志。

```java
logger.info("itemPublish|发布秒杀品|{},{},{}", token, activityId, JSON.toJSON(itemPublishCommand));
logger.info("itemOnline|上线秒杀品|{},{},{}", token, activityId, itemId);
```

## 报表覆盖与数据验证

根据秒杀系统现有场景，选取重要场景做全日志覆盖，包括秒杀品读取、下单与过程、本地缓存和分布式缓存等报表。以下数据基于本地压测，分为读取压测和下单压测，下单总库存为 100。

### 秒杀品读取报表

该报表统计秒杀品请求总数、本地缓存命中、远程缓存读取情况，使用曲线图、总数、缓存占比饼图和柱状图，以及缓存更新数值。16902 次请求中，本地缓存命中率高达 97.46%，仅 2.5% 的请求打到缓存服务器。数据表明本地缓存达到预期，保持较高命中率，降低了远程缓存服务器负担，并通过减少 IO 提高 RT。

![图 10](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-10.png)

![图 11](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-11.png)

### 下单与过程报表

下单示例报表基于异步队列下单定制，呈现下单请求总数、订单任务提交成功、订单任务提交失败，以及后续订单处理各节点的数据结果。

![图 12](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-12.png)

![图 13](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-13.png)

除图形报表外，还可定制表格数据。秒杀系统将下单许可系数设置为 1.5，若有 100 个库存，预期关键数据为：下单任务提交成功数量 = 100 × 1.5 = 150；成功的下单任务总数 = 库存总数 = 100；失败的下单任务总数 = 100 × 1.5 - 100 = 50；订单创建数量 = 库存总数 = 100。实际数据与预期完全一致，说明系统表现与设计相符，也说明数据报表验证了设计。

![图 14](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-14.png)

### 本地缓存与分布式缓存报表

下单和秒杀品读取都离不开缓存。下面两张图分别展示读取和下单时的缓存表现。不同场景下本地缓存命中率不同，主要取决于压测请求总数和本地缓存淘汰策略。读取秒杀品的 QPS 明显高于下单，在相同淘汰策略下，读取场景的本地缓存命中率也更高；换句话说，QPS 越高，本地缓存作用越明显。

![图 15](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-15.png)

![图 16](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-16.png)

以上是选取的相对重要场景，其他监控场景也可以通过索引字段灵活设置。

## 日志搜索与错误监控

结构化日志进入 ES 后，除了报表，还可用于日志搜索。设想线上部署 500 台应用，用户反馈无法获得下单结果、服务器无数据返回；逐台登录查日志显然不现实。借助日志框架提供的搜索能力，可以快速定位问题并透视整个处理过程。下单场景可按 taskId 获取从任务提交到处理的全过程数据，提交下单任务、投递下单任务、下单任务处理等环节一目了然。

![图 17](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-17.png)

错误监控内容不多但极为重要。系统运行时，任何错误都应被采集，不能遗漏蛛丝马迹。报表上可使用自定义的 app_level 字段统计全应用所有 ERROR 级别日志，也可按关键字或其他字段细化错误日志。压测数据统计显示没有错误出现。需要特别注意，ERROR 日志意味着预期之外、系统无法处理、需要人工介入的日志；不要在系统中随意输出 ERROR 级别日志，以免不恰当的日志淹没真正的错误。错误监控通常还需要配套预警机制，第一时间感知错误发生。如何配置预警、发送预警信息，建议读者亲自体验，这里不再展开。

![图 18](/images/juejin/seckill/juejin-seckill-12-observability-log-governance-seckill-18.png)

## 小结

本文围绕秒杀系统的可观测性实践和日志治理展开：先说明为什么需要洞察系统，再介绍可观测性概念、三个核心支柱，以及如何在秒杀系统中落地。日志是分布式架构中基本且重要的组成部分，能否优雅地写好日志，直接决定系统性问题能否被快速有效排查。写好日志看似简单，实则讲究；日常写日志时应遵循原则，并把视野从单行日志扩展到日志数据的全生命周期，从更全局的视角审视这些平凡日志。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
