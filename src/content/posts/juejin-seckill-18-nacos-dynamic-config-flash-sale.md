---
title: "不重启也能改参数：基于 Nacos 的动态配置改造实战"
published: 2024-12-30
description: "以秒杀系统风控规则为例，讲解如何用 Nacos 把静态配置文件改造成准实时生效的动态参数，涵盖依赖引入、监听器注册、配置发布与客户端拉取原理。"
tags: ["秒杀", "高并发", "Nacos", "动态配置", "Spring Cloud"]
category: "秒杀"
draft: false
---
## 为什么需要动态参数

在 Spring 应用里，最常见的配置方式是 `application.properties` 或 `application.yml`，通过 profile 区分配置文件。秒杀工程就分别准备了 `local`、`docker` 等环境的配置文件。这种静态配置的思路适合在应用启动时确定、后期几乎不调整的参数，代价是：只要参数变一次，就得走一遍改代码、提交、打包、滚动重启的完整链路。

但生产上有一类参数恰恰是“越需要调整”的：风控阈值、功能总开关、灰度策略。真遇到突发流量或误杀时，等你重启完，黄花菜都凉了。这时就需要引入 **[Nacos](https://nacos.io/zh-cn/index.html)** 这类配置中心，同类方案还有 [Apollo](https://github.com/apolloconfig/apollo)。本文用一个安全策略配置的例子，演示从静态到动态的完整改造过程。

## 改造前的静态配置

秒杀工程原本把风控规则放在 `resources/security-rules.yml` 中：

```yaml
rules:
  enable: false                 # 全局风控总开关
  ipRule:                       # IP 维度限流
    enable: true
    windowPeriod: 1000          # 统计窗口周期(ms)
    windowSize: 5               # 窗口内允许的最大请求数
  pathRule:                     # 路径维度限流
    enable: true
    windowPeriod: 1000
    windowSize: 5
    urlPaths:
    - path: /**                 # 兜底规则
    - path: /flash-orders        # 下单接口单独收紧
      enable: true
      windowPeriod: 1000
      windowSize: 3
  accountRule:                  # 账号维度风控
    enable: true
```

可以看到，无论是打开总开关、给 `/flash-orders` 单独收紧阈值，还是临时关掉某个维度，都得改文件并重新部署整个集群。下面开始动手改造。

## 六步完成动态化

### 第一步：引入依赖

```xml
<dependency>
	<groupId>com.alibaba.cloud</groupId>
	<artifactId>spring-cloud-starter-alibaba-nacos-config</artifactId>
	<version>${spring-cloud-alibaba.version}</version>
</dependency>
```

### 第二步：配置 Nacos 服务端地址

在 `application.properties` 中补充连接信息：

```properties
spring.cloud.nacos.config.server-addr=127.0.0.1:8848
spring.cloud.nacos.config.file-extension=json
```

### 第三步：注册配置监听器

这是改造的核心。单独抽一个组件，通过 `NacosConfigManager` 拿到 `ConfigService` 并挂上监听器，一旦配置变更就把新的 JSON 反序列化成 `SecurityRulesConfiguration` 对象替换掉旧引用：

```java
@RefreshScope
@Configuration
public class SecurityRulesConfigurationComponent implements InitializingBean {
    private static final Logger logger = LoggerFactory.getLogger(SecurityRulesConfigurationComponent.class);

    @Resource
    private NacosConfigManager nacosConfigManager;

    private SecurityRulesConfiguration securityRulesConfiguration;

    public Rule getPathRule(String servletPath) {
        // 配置尚未加载完成时返回空规则，避免 NPE
        if (securityRulesConfiguration == null) {
            return new Rule();
        }
        return securityRulesConfiguration.getPathRule(servletPath);
    }

    public Rule getAccountRule() {
        if (securityRulesConfiguration == null) {
            return new Rule();
        }
        return securityRulesConfiguration.getAccountRule();
    }

    public Rule getIpRule() {
        if (securityRulesConfiguration == null) {
            return new Rule();
        }
        return securityRulesConfiguration.getIpRule();
    }

    @Override
    public void afterPropertiesSet() throws Exception {
        // 监听指定的 dataId 与 group，配置变更时回调
        nacosConfigManager.getConfigService().addListener(
                "flash-sale-security-rules-configuration", "flash-sale", new Listener() {
            @Override
            public Executor getExecutor() {
                return null;
            }

            @Override
            public void receiveConfigInfo(String configInfo) {
                logger.info("receiveSecurityRulesConfiguration|接收风控动态配置|{}", configInfo);
                // 反序列化后整体替换引用，读到的是最新规则
                securityRulesConfiguration = JSON.parseObject(configInfo, SecurityRulesConfiguration.class);
            }
        });
    }
}
```

把监听放到 `afterPropertiesSet()` 里，是为了保证 Bean 初始化完成时监听链路已经就绪，应用启动期间的第一次配置推送也不会漏掉。

### 第四步：在业务侧消费动态参数

需要动态参数的组件，直接注入上面这个组件即可，调用方式与使用静态配置时完全一致：

```java
@Resource
protected SecurityRulesConfigurationComponent securityRulesConfigurationComponent;
```

### 第五步：在控制台创建配置

启动 Nacos 服务端后，新建名为 `FLASH-SALE-SECURITY-RULES-CONFIGURATION` 的配置。若你还不熟悉 Nacos 的安装与初始化，可以参考《开箱即用：源码获取与应用环境初始化》章节。

![图 01](/images/juejin/seckill/juejin-seckill-18-nacos-dynamic-config-flash-sale-01.png)

进入配置详情页后，修改内容并点击发布即可生效。示例工程已经把相关配置导出到源码的 `environment/config/nacos` 目录，可以直接导入 Nacos 使用。

![图 02](/images/juejin/seckill/juejin-seckill-18-nacos-dynamic-config-flash-sale-02.png)

### 第六步：确认客户端已接收到配置

配置在 Nacos 上新建或更新之后，客户端最快每 **10ms** 就能拉取到最新版本；应用启动时同样会拉取一次当前配置。

![图 03](/images/juejin/seckill/juejin-seckill-18-nacos-dynamic-config-flash-sale-03.png)

## 一个容易被误解的点：谁来推？

很多人以为配置中心是“服务端主动推给客户端”的，实际不然。Nacos 客户端的做法是**长轮询**：客户端发起一个带有超时时间的请求挂起在服务端，期间若有配置变更，服务端立刻返回；若无变更，超时后返回再重新发起下一轮请求。也就是说，数据流动的发起方始终是客户端。

想深挖这条链路，可以从 `NacosConfigService`、`ClientWorker` 两个类入手，重点看 `checkConfigInfo` 方法里如何调度长轮询任务、如何比对 md5 判断配置是否真的发生了变化。理解了这一点，你也就明白了为什么在客户端“每 10ms 拉一次”的描述下，服务端的压力依然可控。

## 小结

动态配置改造的本质只有两件事：一是把“编译期写死的参数”外置到配置中心，二是让应用侧持有一个可被替换的配置对象引用。本文以秒杀系统的安全规则为例，演示了从引入依赖、注册监听器到控制台发布的完整流程，也顺带澄清了 Nacos 客户端长轮询的拉取机制。示例源码已推送到 [GitHub](https://github.com/ThoughtsBeta/flash-sale)，具体落地时请结合自身业务场景调整。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
