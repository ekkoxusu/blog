---
title: "压力测试：从目标设定到瓶颈定位的全链路实践"
published: 2024-08-06
description: "从压测目标、指标、脚本、环境隔离到结果分析，结合秒杀系统演示全链路压测的落地方法与瓶颈定位思路。"
tags: ["秒杀", "高并发", "全链路压测", "JMeter", "秒杀系统"]
category: "秒杀"
draft: false
---
前几章完成了秒杀架构与限流设计，系统能否扛住真实流量，不能靠感觉。压测的价值在于用可复现的数据回答：瓶颈在哪、容量多少、改动是否有效。本文以FlashSale为例，先建立压测基本认知，再走一遍目标梳理、脚本准备、环境隔离、执行分析和调优复测的闭环。

## 压测的边界与全链路含义

软件测试中单元、集成、UI测试常见，但互联网交付中压测是上线前的重要关卡。按场景与目的，压力测试强调高负荷下的健壮性、可用性与错误处理，确保内存、磁盘、连接池等资源不足时不崩溃；并发测试模拟多用户争抢同一资源，暴露共享内存、并发控制、线程顺序和死锁问题。高压力不等于高并发。实际业务中二者常同时进行。

|压测类型|解释|
|---|---|
|压力测试(Stress Testing)|让系统在高负荷下持续运行，关注健壮性、可用性和错误处理，避免计算资源不足时崩溃。注意高压力并不等于高并发。|
|并发测试(Concurrency Testing)|也称多用户测试，通过模拟多用户争夺相同资源，暴露内存共享、并发控制、线程执行顺序和死锁等问题。|

全链路压测可以理解为：基于真实生产业务场景和系统环境，模拟海量用户请求与数据，对整条业务链施压并持续调优的过程。这里的关键词是实际、整个业务链路和持续调优，压测不能脱离真实环境，也不能只看单个接口。

适合考虑全链路压测的场景包括：新系统上线前性能未知；需要探测系统最高水位，也就是摸高；大促前做容量规划；引入新技术或重构后验证性能；确认业务峰值下的稳定性。

## 流程、原则与目标设定

全链路压测通常分为梳理、改造和实施三个阶段。梳理阶段要确定目标场景与要求，梳理架构和系统，准备脚本；改造阶段要避免压测流量和数据污染正常数据，例如构建影子表、对请求染色，改造后还要回归正常流量，防止压测改造破坏正常链路；实施阶段要遵循先单链路再全链路、先小流量再大流量，并做好监控。逐步递进很重要，一开始就全链路大流量，可能瞬间引发资源耗尽。

![图 01](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-01.png)

执行时涉及压测系统、业务应用系统和监控系统。压测系统采集RT、错误率等数据，独立监控系统持续采集系统指标并报警。

![图 02](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-02.png)

做好压测要牢记四个仿真或五个一样原则，本质上是在做一场难度相似的模拟考。大型互联网公司通常有专业压测平台，中小企业若难以做到线上环境一致和隔离，可以考虑等比性能环境，划出一定比例资源压测；成本较高，但方案简单、风险可控，容量规划也更精准。

![图 03](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-03.png)

压测目标主要看并发用户数、TPS、响应时间和错误率。并发用户数若没有历史数据，可结合运营方式预估覆盖人群；已在线系统可参考峰值在线人数的10%，但秒杀和常规业务差异很大，热点活动也可能让流量远超预期。TPS要结合历史表现和业务下一阶段预期，历史最高1000时，新目标不应低于1000，若计划DAU翻倍则要相应上调。RT和错误率通常维持在标准范围内即可，比如RT保持毫秒级，错误率控制在1个点内。虽然VU和TPS没有统一数值标准，但行动上有一条原则：跟着产品走，贴着业务打。

常见测试策略有三种：策略一设置初始TPS并按时间递增，持续摸高，稳妥且传统；策略二瞬间把TPS拉到预期目标并观察，适合秒杀类系统，但前提是了解当前负载水位，否则可能直接压垮系统；策略三相策略一但增速更快，效率高，但速度过快不够稳妥。实践上推荐策略一加手动模式，先缓慢起步，再根据系统表现手动调整步长，既稳妥又灵活。

![图 04](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-04.png)

工具方面，Apache JMeter是Java开发的老牌压测工具，功能强大，FlashSale演示使用的就是JMeter，可用于静态资源、动态资源、Java对象、数据库、FTP等测试，也支持断言和正则表达式。

![图 05](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-05.png)

Apache Bench简称ab，是轻量命令行HTTP压测工具，适合初学者。例如向掘金发送100次请求、并发10：

```shell
ab -n 100 -c 10 https://juejin.cn/
```

URL要以斜杠结尾，否则会出现 invalid URL。macOS通常预装ab，Linux也常随httpd包安装，可用ab -help验证。

云端压测也是趋势，阿里云PTS支持按需发起压测任务，提供百万并发、千万TPS流量发起能力，兼容JMeter，并支持场景编排、API调试、流量定制和流量录制；腾讯云WeTest压测大师LM提供自动化性能测试平台，可模拟多用户并发，支持HTTP/HTTPS及Web/H5、移动应用、API、游戏等场景。

![图 06](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-06.png)

## 指标体系与常用工具

压测指标可分为业务指标、资源指标、应用指标和前端指标。业务指标包括并发用户数、TPS、成功率和响应时间，接口响应时间通常控制在毫秒级，成功率控制在99.9%及以上；资源指标包括CPU、内存、I/O、内核参数等，系统资源达到瓶颈值时就要报警，而不是等耗尽；应用指标包括空闲线程数、数据库连接数、GC/Full GC次数、函数耗时；前端指标包括页面加载时间、DNS、连接时间和传输时间等。

|指标|释义|参考线|
|---|---|---|
|RT|响应时间，从客户端发起请求到收到响应结束的耗时|互联网2C业务一般500毫秒以下|
|TPS|系统每秒处理交易数|视行业和场景而定|
|QPS|系统每秒处理查询次数|视行业和场景而定|
|VU|并发用户数，同一时刻登录并操作系统的用户数量|视行业和场景而定|
|VFR|错误率，失败交易数除以交易总数|一般不超出千分之六，成功率不低于99.4%|
|CPU|使用率、用户态、系统态、等待态等|使用率≤75%，sys≤30%，wait≤5%，Load小于CPU核数|
|Memory|内存利用率与SWAP交换空间|SWAP利用率低于70%|
|Disk Throughput|磁盘吞吐量、繁忙率、队列数等|磁盘繁忙率一般低于70%|
|Network Throughput|单位时间通过网络的数据量|一般不超过设备或链路最大传输能力的70%|
|GC|Full GC与Young GC次数和时间|不能频繁，一般要求无Full GC|
|数据库RT|SQL读写执行耗时|关注慢SQL和数据库响应|

## 目标梳理与脚本准备

压测前先梳理接口。FlashSale中需要压测的接口如下，示例目标为单机QPS 1000、集群100000、RT 10ms，实际落地要按业务调整。

|序号|接口|读写|URL|目标QPS|目标RT|
|---|---|---|---|---|---|
|1|秒杀活动列表|读|/flash-activities/online|单机1,000，集群100,000（示例）|10ms（示例）|
|2|秒杀活动详情|读|/flash-activities/{activityId}|单机1,000，集群100,000（示例）|10ms（示例）|
|3|秒杀品列表|读|/activities/{activityId}/flash-items/online|单机1,000，集群100,000（示例）|10ms（示例）|
|4|秒杀品详情|读|/activities/{activityId}/flash-items/{itemId}|单机1,000，集群100,000（示例）|10ms（示例）|
|5|秒杀品下单|写|/flash-orders|单机1,000，集群100,000（示例）|10ms（示例）|

下面以秒杀品详情接口为例，其他接口思路相同。

安装JMeter时，下载源码包并解压，进入bin目录后按系统执行：Windows用jmeter.bat，Linux和Mac用jmeter.sh。启动时会提示GUI模式只用于创建和调试测试，正式压测应使用CLI模式。

|OS|Output|
|---|---|
|Windows|jmeter.bat|
|Linux|jmeter.sh|
|Mac|jmeter.sh|

![图 07](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-07.png)

源码的environment/pressure-test目录下准备了四类文件：tokens.csv用于模拟多用户，需与源码token校验逻辑一致；flash-sale-pressure-test-place-order.jmx是下单压测脚本；flash-sale-pressure-test-get-item.jmx是获取秒杀品压测脚本；flash-sale-pressure-test-full.jmx是全场景压测脚本。后两者需要安装插件后使用。

导入JMeter后，左侧树状结构中，测试计划是当前系统一系列测试场景的组合；读取秒杀品-步长递增节点以递增策略压测读取接口；其下包含具体请求、移除无效参数、从响应体提取版本号、响应体数据编码设置，以及Aggregate Report、View Results Tree、View Results in Table等调试报表。默认请求参数设置可统一管理多个请求的公共部分。

![图 08](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-08.png)

秒杀品详情有本地缓存和缓存版本设计，压测若不带版本号，就无法仿真真实情况，评估会偏差。因此要在每次请求中把上次获得的版本号设置到参数里。

![图 09](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-09.png)

步长递增需要安装jpgc-Standard Set插件；默认JMeter不直接提供该特性，安装后即可按梯度施压。

![图 10](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-10.png)

为了模拟多用户，不能只用固定账号，而要准备批量账号。可预先用代码生成批量token并保存到CSV，再在JMeter中导入变量集，脚本请求直接引用这些参数。

![图 11](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-11.png)

![图 12](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-12.png)

## 环境准备与风险控制

环境通常分为开发、预发和生产。按环境仿真原则，生产环境最佳，数据精准度和参考效果更好，但需要完善的压测平台和基础设施支持，能够方便施压和数据隔离；不具备生产环境压测条件时可退到预发，预发隔离性好、风险可控，但全链路数据往往难以打通。压测某个确定特性可以在预发完成；全链路压测仍推荐在线上进行，同时做好数据隔离，并选择夜间等流量低峰期。

线上压测要做好流量染色和数据隔离。请求携带压测标，应用和中间件识别后做逻辑区分。例如缓存服务识别压测标后，给KEY增加__pt前缀，隔离压测数据与正常数据；数据库底层模块根据压测标把请求转移到影子表。影子表是对真实表的复制，表结构和索引相同，表名增加__pt等前缀，压测读写都在影子表进行，结束后清空即可。影子表需提前创建或从真实表同步，染色和隔离往往涉及链路与数据库连接模块的改造封装。

![图 13](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-13.png)

压测前要临时关闭限流，否则压测流量无法进入系统。FlashSale的限流配置在Nacos中，开源版Sentinel没有禁用选项，只能从Nacos临时删除相关配置。

![图 14](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-14.png)

![图 15](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-15.png)

测试账号已在脚本准备阶段完成。全链路压测若无法通过安全校验，需要提前设置白名单；FlashSale暂无相关设置。业务挡板也要考虑，尤其短信发送，若未屏蔽，瞬间发出数十万甚至上百万短信就是确定的资损。实施前还要配置监控，FlashSale通过Prometheus采集指标；若FlashSale与Prometheus不在同一Docker网络，需在Prometheus配置中调整应用IP，并在Targets中确认EndPoint正常。

![图 16](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-16.png)

## 执行压测与结果解读

脚本和环境就绪后不能立即正式压测，要先在JMeter UI中调试各节点，确认工作正常。

![图 17](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-17.png)

正式执行应使用命令行，并遵循先单链路再全链路、先小流量再大流量。示例命令如下，报告目录需提前创建：

```shell
jmeter -n -t ~/ThoughtsBeta/pressure-test/flash-sale-pressure-test-get-item.jmx -l ~/ThoughtsBeta/pressure-test/report/flash-sale-pressure-test-get-item-result.jtl -e -o ~/ThoughtsBeta/pressure-test/report/flash-sale-pressure-test-get-item-report
```

执行后输出显示测试启动，并等待Shutdown/StopTestNow/HeapDump/ThreadDump消息。脚本设置了出错后自动停止压测，JMeter过程中不能手动调速，启动后让它自动运行。

初步报告显示，平均TPS约355/s，平均响应时间64ms，最大响应时间可达20秒，在请求达到98035时开始出现错误。平均RT看似正常，但最大值和错误点已经说明问题。报告中的指标含义可结合下图理解。

![图 18](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-18.png)

HTML报告中性能指数0.989、成功率99.9%、平均响应时间133.64、中位数30、吞吐量432/s，单看这些数据似乎还可以，但还不足以定位问题。

![图 19](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-19.png)

再看过程图，02:15:00之后RT瞬间跳起，这种突变通常意味着突发事件，例如磁盘爆满、线程池耗尽等；在此之前RT呈不规则小幅度跳起，大部分时间极低，这与缓存设计相符，低位RT由本地缓存贡献，跳起部分是缓存失效后的更新动作。

![图 20](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-20.png)

![图 21](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-21.png)

据此可初步判断：系统某个资源达到临界值后崩溃。排查有两个方向：中间件故障看中间件监控，应用系统内故障看应用错误日志监控。数据库监控表现正常，压测流量未打入数据库，问题不在数据库。

![图 22](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-22.png)

![图 23](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-23.png)

Redis监控也正常，个别跳起是缓存失效后的更新动作，QPS保持在极低水平，问题不在Redis。

![图 24](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-24.png)

应用JVM和GC数据正常，但负载持续处于较高水位，还不能直接下结论。

![图 25](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-25.png)

最后在应用日志中发现ClientAbortException: java.io.IOException: Broken pipe，说明服务器超出负荷，无法继续提供服务。异常堆栈来自Tomcat输出缓冲刷新链路，典型表现为连接被客户端中断或服务端处理能力不足。

```text
org.apache.catalina.connector.ClientAbortException: java.io.IOException: Broken pipe
        at org.apache.catalina.connector.OutputBuffer.doFlush(OutputBuffer.java:309)
        at org.apache.catalina.connector.OutputBuffer.flush(OutputBuffer.java:272)
        at org.apache.catalina.connector.CoyoteOutputStream.flush(CoyoteOutputStream.java:118)
```

至此可以小结：缓存设计符合预期，系统瓶颈在应用服务器配置。识别性能瓶颈是压测的重要目标，压测结束后还要按准备清单做逆向操作，比如恢复限流。若配备了应用日志监控和报警，这类问题可以更快定位；ELK方案可用于错误日志监控、本地缓存命中率和分布式缓存命中率统计，但会引入更多中间件，本地启动负担较大，因此示例中移除了ELK，不过相关方案理解仍然必要。

## 调优复测与收束

性能调优可按排查导图进行，黄色标记表示较容易出问题的环节。

![图 26](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-26.png)

上一轮压测发现应用服务器连接池耗尽，因此上调Tomcat线程数，默认200调整为500：

```shell
server.tomcat.threads.max= 500
```

复测后请求达到148611，吞吐量上升到467，性能有所提升。

![图 27](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-27.png)

但单纯增加线程数不能完全解决问题，线程调度有成本，也可能降低RT；当请求超过系统负载后，RT仍会跳起。没有限流保护时，资源瓶颈最终可能需要通过扩容解决。

![图 28](/images/juejin/seckill/juejin-seckill-10-full-link-pressure-testing-practice-28.png)

压力测试的目标、方法和实践可以收束为几点：必要的压测理论是实施前提，没有章法的压测不会有预期结果；设计压测要遵循四个仿真和五个一样原则；实施时要结合业务，综合三阶段要素，做好数据隔离和风险控制；通过FlashSale案例重点掌握方法和思路，而不是纠结示例数据。下单接口的压测本文未展开，但掌握了方法，其他接口的压测也就顺理成章。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
