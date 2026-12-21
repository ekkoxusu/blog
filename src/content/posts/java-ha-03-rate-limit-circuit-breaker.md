---
title: "限流与熔断：令牌桶、漏桶、滑动窗口与 Sentinel/Resilience4j"
published: 2024-04-18
description: "对比常见限流算法与熔断状态机，给出 Java 组件选型与参数经验。"
tags: [Java, 高可用]
category: "Java"
draft: false
---

限流和熔断是系统自我保护的两道闸门。限流解决的是“进来的流量太多”，熔断解决的是“依赖的服务坏了”。前者保护自己不被流量打死，后者保护自己不被下游拖死。很多团队把两者混为一谈，或者只配置了固定阈值就以为万事大吉，结果在实际故障中发现限流误杀正常用户、熔断打开后迟迟不恢复、半开状态瞬间又被压垮。本文从算法原理讲起，结合 Sentinel 和 Resilience4j 的实践，讨论阈值设置、状态迁移、监控与常见坑。

## 一、四种限流算法

固定窗口计数器把时间切成固定长度窗口，每个窗口内计数达到阈值就拒绝请求。它实现简单、内存占用小，但存在临界问题：如果前一个窗口末尾和后一个窗口开头都打满，实际在很短的时间内会放行两倍阈值的流量。滑动窗口把大窗口拆成多个小窗口，按时间滑动统计最近一段时间的请求量，能够平滑边界突刺，但需要保存更多计数并处理精度与内存的权衡。漏桶算法把请求先放入桶中，以恒定速率流出，桶满则拒绝，适合平滑下游流量；令牌桶则以固定速率生成令牌，请求获取令牌后才能执行，桶中可积累一定数量的令牌以允许突发流量。

| 算法 | 突发处理 | 输出速率 | 典型实现 | 适合场景 |
| --- | --- | --- | --- | --- |
| 固定窗口 | 边界可双倍 | 不均匀 | 计数器 | 粗粒度保护 |
| 滑动窗口 | 较平滑 | 近似均匀 | Redis ZSET、Sentinel | 精确 QPS 限制 |
| 漏桶 | 排队/拒绝 | 恒定 | 队列 + 定时消费 | 保护下游稳定速率 |
| 令牌桶 | 允许突发 | 可突发 | Guava RateLimiter | API 网关限流 |

选择算法时不要只看理论，还要看限流粒度。接口级限流保护单个接口，用户级或租户级限流防止单个调用方占满资源，资源级限流保护数据库或下游服务，全局限流控制整个集群入口。不同粒度需要不同的存储与同步方式：单机限流用本地内存即可，集群限流需要 Redis 或专门限流服务，但要注意集中式存储本身可能成为瓶颈和单点。

```java
import com.google.common.util.concurrent.RateLimiter;

public class LocalRateLimitDemo {
    private final RateLimiter limiter = RateLimiter.create(100.0); // 每秒 100 个许可

    public boolean tryHandle() {
        if (!limiter.tryAcquire()) {
            return false; // 快速失败或降级
        }
        // 执行业务逻辑
        return true;
    }
}
```

Guava 的 RateLimiter 基于令牌桶思想，适合单机限流，尤其适合保护本地资源。它的 `acquire()` 会阻塞直到获得许可，`tryAcquire(timeout)` 支持限时等待，`tryAcquire()` 非阻塞。需要注意 RateLimiter 的平滑突发配置在不同版本中的语义有差别，生产使用前应结合版本文档和压测验证。分布式限流则常用 Redis 的 Lua 脚本实现滑动窗口或令牌桶，保证脚本执行的原子性，同时要考虑 Redis 延迟和故障时的降级策略：Redis 不可用时是放行还是拒绝，需要根据业务风险决定。

## 二、熔断器状态机

熔断器通常有三种状态：关闭、打开、半开。关闭状态下请求正常通过，同时统计失败率、慢调用比例或异常数量；当指标超过阈值且满足最小请求数条件时，熔断器打开，后续请求快速失败，不再访问下游；经过一段等待时间后进入半开状态，允许少量探测请求通过，如果探测成功则关闭熔断器恢复流量，如果失败则重新打开。这个状态机可以用下面的结构表示：

```text
        失败率超阈值
 CLOSED ------------> OPEN
   ^                   | 等待时间到
   | 探测成功           v
   +---------------- HALF_OPEN
                       | 探测失败
                       +--------> OPEN
```

熔断器参数包括失败率阈值、慢调用阈值、最小请求数、滑动窗口类型与大小、打开状态持续时间、半开状态允许的请求数。最小请求数是常被忽略的参数：如果窗口内只有一两个请求且恰好失败，立刻熔断会误伤正常流量；因此需要设置最小样本量，例如至少 20 个请求且失败率超过 50% 才打开。打开持续时间也需要权衡：太短会在下游尚未恢复时反复打开关闭，造成抖动；太长则恢复后仍长时间拒绝流量。

## 三、Resilience4j 实践

Resilience4j 是 Spring Boot 生态中常用的容错库，提供 Retry、CircuitBreaker、RateLimiter、Bulkhead、TimeLimiter 等模块，且可以组合使用。它的熔断器支持基于计数的滑动窗口和基于时间的滑动窗口，默认在内存中维护状态，适合单机场景。与 Sentinel 相比，Resilience4j 更偏函数式装饰器风格，配置简洁、易于嵌入业务代码。

```java
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerConfig;
import io.github.resilience4j.ratelimiter.RateLimiter;
import io.github.resilience4j.ratelimiter.RateLimiterConfig;
import java.time.Duration;
import java.util.function.Supplier;

public class ResilienceDemo {
    private final CircuitBreaker breaker = CircuitBreaker.of("inventory-service",
        CircuitBreakerConfig.custom()
            .slidingWindowType(CircuitBreakerConfig.SlidingWindowType.COUNT_BASED)
            .slidingWindowSize(20)
            .minimumNumberOfCalls(10)
            .failureRateThreshold(50)
            .waitDurationInOpenState(Duration.ofSeconds(10))
            .permittedNumberOfCallsInHalfOpenState(3)
            .build());

    private final RateLimiter limiter = RateLimiter.of("inventory-api",
        RateLimiterConfig.custom()
            .limitForPeriod(200)
            .limitRefreshPeriod(Duration.ofSeconds(1))
            .timeoutDuration(Duration.ZERO)
            .build());

    public String callInventory(Supplier<String> remoteCall) {
        Supplier<String> decorated = CircuitBreaker.decorateSupplier(breaker, remoteCall);
        decorated = RateLimiter.decorateSupplier(limiter, decorated);
        return decorated.get();
    }
}
```

这个例子展示了熔断器和限流器的组合装饰。实际使用时要注意装饰顺序：通常限流在最外层，熔断在中间，重试在熔断内部或外部需要根据幂等性决定。如果重试放在熔断器内部，每次失败重试都会计入熔断统计，可能加速熔断；如果重试放在熔断器外部，熔断打开时重试会直接快速失败，避免无意义等待。项目中应通过压测确认组合行为，并统一通过配置中心管理阈值。

## 四、Sentinel 与组件选型

Sentinel 是阿里开源的流量治理组件，核心概念是资源和规则。资源可以是一段代码、一个接口或一个方法，规则包括流控规则、熔断降级规则、热点参数限流、系统保护规则和授权规则。它提供控制台进行实时监控和动态规则推送，适合需要集中治理和动态调整的 Java 微服务。Sentinel 的流控支持 QPS 和并发线程数两种模式，熔断支持慢调用比例、异常比例和异常数策略，热点参数限流可以针对某个参数值单独限流。

| 维度 | Resilience4j | Sentinel |
| --- | --- | --- |
| 集成方式 | 函数式装饰器、Spring Boot Starter | 注解/代码埋点、Starter、Agent |
| 规则管理 | 本地配置为主 | 控制台动态推送、Nacos 等 |
| 限流能力 | RateLimiter、Bulkhead | QPS/线程数/热点参数/系统保护 |
| 熔断策略 | 失败率、慢调用比例 | 慢调用、异常比例、异常数 |
| 适用场景 | 单服务轻量容错 | 微服务集中治理 |

选型上，如果只是给单个服务加熔断、重试和限流，Resilience4j 足够轻量；如果需要统一的流量治理平台、动态规则和丰富的热点限流能力，Sentinel 更合适。也可以组合使用，但要注意规则不要互相冲突，且所有组件都应接入统一监控。

## 五、参数设置与生产坑

第一，限流阈值不要照搬 QPS 峰值，而应基于压测得到的系统容量留出安全余量，并区分单机和集群。第二，熔断的慢调用阈值应与超时预算匹配，例如读取超时 800 毫秒，则慢调用阈值可以设为 500 毫秒或更高，避免把正常波动都算作慢调用。第三，注意统计窗口与业务流量周期的关系，低频接口如果窗口太小，样本不足会导致熔断不稳定。第四，熔断后的兜底逻辑必须实现，不能只返回异常；降级结果要符合业务语义，例如返回缓存数据、默认值或友好提示。第五，集群限流需要处理 Redis 故障和时钟漂移，最好有本地兜底限流。第六，任何限流和熔断都应可观测：记录被限流次数、熔断状态变化、半开探测结果和降级次数，否则故障时无法判断规则是否生效。

## 六、面试要点小结

面试中常问令牌桶和漏桶的区别、熔断器的三个状态及转换条件、Sentinel 和 Resilience4j 的差异、如何防止限流误杀和熔断抖动。回答时建议结合业务场景说明阈值来源，并补充监控、降级和压测验证，而不是只背算法定义。能讲清楚“限流保护自己、熔断保护下游、降级保住核心”，基本就抓住了高可用治理的主线。

## 参考来源

- [Alibaba Sentinel Documentation](https://sentinelguard.io/zh-cn/docs/introduction.html)
- [Resilience4j CircuitBreaker Documentation](https://resilience4j.readme.io/docs/circuitbreaker)
- [Guava RateLimiter API](https://guava.dev/releases/23.0/api/docs/com/google/common/util/concurrent/RateLimiter.html)
- [Martin Fowler: CircuitBreaker](https://martinfowler.com/bliki/CircuitBreaker.html)
