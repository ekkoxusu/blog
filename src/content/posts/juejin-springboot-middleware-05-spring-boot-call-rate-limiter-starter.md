---
title: "把调用限流封装成 Spring Boot 中间件：从注解到切面的服务治理实践"
published: 2023-08-22
description: "围绕自定义注解、AOP 切面与 RateLimiter，讲解如何把调用限流封装成可复用的 Spring Boot Starter，并完成接口验证。"
tags: ["框架", "SpringBoot", "Spring Boot", "限流", "中间件"]
category: "框架"
draft: false
---
业务系统进入稳定期后，日常流量通常是可以预估的：按正常业务增速评估容量，再预留几倍余量做压测和扩容，基本能够支撑系统运行。如果遇到运营活动或业务推广，也通常会提前报备，由研发侧安排扩容。但问题在于，系统不可能永远只在预期流量下运行，突发请求、脚本刷接口甚至恶意攻击，都可能在短时间内把服务拖垮。

这类保护逻辑有一个共同特点：它不属于具体业务，却几乎每个服务都需要。如果让每个研发团队各自实现一套限流逻辑，不仅重复劳动，还会造成使用方式、返回结构和维护方式不统一。因此，更适合把调用限流沉淀成中间件能力，让业务开发只声明“这里需要限流”，而不必关心 RateLimiter 如何创建、如何缓存、如何返回兜底结果。

> 中间件用于解决共性凝练和复用。

## 限流为什么值得做成通用能力

RateLimiter 是令牌桶思想的一种实现，可用于流量整形与访问速率控制。在分布式系统中，它经常作为节点级速率控制组件出现；如果业务要求全集群精确配额，还需要额外考虑集中式协调方案。对于本章的中间件目标来说，重点不是重新实现令牌桶，而是把 RateLimiter 的使用方式包装起来：研发人员不再把限流器硬编码进业务方法，而是通过统一注解配置限流参数。

整体思路可以概括为两步：先用自定义注解和切面拦截需要保护的方法，再在拦截逻辑中根据注解配置调用 RateLimiter。这样，限流规则被声明在方法上，限流执行被收拢到中间件内部，业务代码仍然保持干净。

整体设计如图 5-1 所示。

![图 01](/images/juejin/framework/juejin-springboot-middleware-05-spring-boot-call-rate-limiter-starter-01.png)

## 方案骨架与工程组织

调用限流中间件的工程结构比较精简，核心代码集中在注解、限流阀和切面入口三处，测试工程则负责验证注解是否真正生效：

```java
ratelimiter-spring-boot-starter
└── src
    ├── main
    │   └── java
    │       └── cn.bugstack.middleware.ratelimiter
    │           ├── annotation
    │           │   └── DoRateLimiter.java
    │           ├── valve
    │           │   ├── impl
    │           │   │   └── RateLimiterValve.java
    │           │   └── IValveService.java
    │           └── DoRateLimiterPoint.java
    └── test
        └── java
            └── cn.bugstack.middleware.test
                └── ApiTest.java
```

调用限流中间件的类关系如图 5-2 所示。

![图 02](/images/juejin/framework/juejin-springboot-middleware-05-spring-boot-call-rate-limiter-starter-02.png)

这个实现不需要额外编写 yml 配置，核心是对切面的运用以及对 RateLimiter 的包装，主要包含三类职责：

1. `DoRateLimiter` 自定义注解：声明方法每秒允许的许可量，以及触发限流后的返回内容。
2. `DoRateLimiterPoint` 自定义切面：负责拦截带有注解的方法，并转交给限流服务处理。
3. `RateLimiterValve` 限流阀：真正创建、缓存并调用 RateLimiter，决定请求是继续执行还是返回兜底 JSON。

这里的 `IValveService` 接口也有意做成可扩展结构。限流、熔断、降级在实现套路上很接近，后续完全可以把同类治理能力放到同一个中间件中统一管理。

## 核心部件如何落地

### 自定义注解：把限流规则声明到方法上

注解负责承载最外层的配置信息，代码如下：

```java
@Retention(RetentionPolicy.RUNTIME)
@Target(ElementType.METHOD)
public @interface DoRateLimiter {

    double permitsPerSecond() default 0D;   // 每秒许可量，0 表示不启用限流
    String returnJson() default "";         // 触发限流时返回的 JSON

}
```

`@Retention(RetentionPolicy.RUNTIME)` 让注解在 JVM 运行时仍然可见，切面才能读取它；`@Target(ElementType.METHOD)` 把使用范围限定在方法级别。`permitsPerSecond` 控制每秒许可量，超过这个量就会进入兜底逻辑；`returnJson` 则保存被限流时返回给调用方的结果。

### 限流阀：按方法缓存并执行限流

限流阀是具体执行层。它需要根据当前方法生成唯一 key，为不同方法保留各自的 RateLimiter 实例，然后通过 `tryAcquire()` 判断本次请求是否还能拿到许可：

```java
public class RateLimiterValve implements IValveService {

    @Override
    public Object access(ProceedingJoinPoint jp, Method method, DoRateLimiter doRateLimiter, Object[] args) throws Throwable {
        // 许可量为 0，视为不开启限流
        if (0 == doRateLimiter.permitsPerSecond()) return jp.proceed();

        String clazzName = jp.getTarget().getClass().getName();
        String methodName = method.getName();

        String key = clazzName + "." + methodName;

        // 以“类名.方法名”为维度缓存限流器
        if (null == Constants.rateLimiterMap.get(key)) {
            Constants.rateLimiterMap.put(key, RateLimiter.create(doRateLimiter.permitsPerSecond()));
        }

        RateLimiter rateLimiter = Constants.rateLimiterMap.get(key);
        if (rateLimiter.tryAcquire()) {
            return jp.proceed();
        }

        // 未获取到许可，按方法返回类型反序列化兜底 JSON
        return JSON.parseObject(doRateLimiter.returnJson(), method.getReturnType());
    }

}
```

这段代码的关键点有三个：

- 使用 `clazzName + "." + methodName` 作为 key，让不同方法拥有独立的限流配置。
- `Constants.rateLimiterMap` 用于缓存限流器，避免每次请求都重新创建对象。实际并发场景下，缓存创建过程需要加锁或使用并发容器，防止重复初始化。
- `rateLimiter.tryAcquire()` 成功时放行并执行原方法；失败时不进入业务逻辑，而是把 `returnJson` 解析成方法返回值类型。

### 切面入口：只做拦截与转交

切面的职责尽量单一：找到带 `@DoRateLimiter` 的方法，然后把方法信息、注解配置和参数交给限流阀。

```java
@Aspect
@Component
public class DoRateLimiterPoint {

    @Pointcut("@annotation(cn.bugstack.middleware.ratelimiter.annotation.DoRateLimiter)")
    public void aopPoint() {
    }

    @Around("aopPoint() && @annotation(doRateLimiter)")
    public Object doRouter(ProceedingJoinPoint jp, DoRateLimiter doRateLimiter) throws Throwable {
        IValveService valveService = new RateLimiterValve();
        return valveService.access(jp, getMethod(jp), doRateLimiter, jp.getArgs());
    }

    private Method getMethod(JoinPoint jp) throws NoSuchMethodException {
        Signature sig = jp.getSignature();
        MethodSignature methodSignature = (MethodSignature) sig;
        return jp.getTarget().getClass().getMethod(methodSignature.getName(), methodSignature.getParameterTypes());
    }

}
```

`@Aspect` 和 `@Component` 让切面能够被 Spring 识别并实例化，`@Pointcut` 定义切点，`@Around` 则在方法执行前后完成包裹。这里通过 `@annotation(doRateLimiter)` 直接把注解作为方法入参拿到，比在方法体内反复解析更清晰。最终调用 `valveService.access(...)`，由限流阀决定继续执行还是返回兜底结果。这种“切面负责拦截、Valve 负责治理”的结构，也很容易迁移到熔断保护中。

## 在业务接口上验证限流效果

测试工程包含启动类、接口控制器以及配置文件，并在 Maven 中引入刚刚开发好的限流 starter：

```java
<!-- 服务治理，限流 -->
<dependency>
    <groupId>cn.bugstack.middleware</groupId>
    <artifactId>ratelimiter-spring-boot-starter</artifactId>
    <version>1.0.0-SNAPSHOT</version>
</dependency>
```

接口方法只需要增加一行注解，就能获得限流保护：

```java
/**
 * 测试：http://localhost:8081/api/queryUserInfo?userId=aaa
 */
@DoRateLimiter(permitsPerSecond = 1, returnJson = "{\"code\":\"1111\",\"info\":\"调用方法超过最大次数，限流返回！\"}")
@RequestMapping(path = "/api/queryUserInfo", method = RequestMethod.GET)
public UserInfo queryUserInfo(@RequestParam String userId) throws InterruptedException {
    logger.info("查询用户信息，userId：{}", userId);
    return new UserInfo("虫虫:" + userId, 19, "天津市东丽区万科赏溪苑14-0000");
}
```

这里把每秒许可量设置为 1，并指定触发限流时返回的 JSON。访问 `http://localhost:8081/api/queryUserInfo?userId=aaa` 后，如果每秒调用次数没有超过 1 次，接口正常返回：

```java
{"code":"0000","info":"success","name":"虫虫:aaa","age":19,"address":"天津市东丽区万科赏溪苑14-0000"}
```

如果每秒调用次数超过 1 次，说明本次请求没有拿到许可，接口会返回注解中配置的兜底内容：

```java
{"code":"1111","info":"调用方法超过最大次数，限流返回！","name":null,"age":null,"address":null}
```

两种结果对比说明限流切面已经生效。业务方法不需要自己判断访问速率，也不需要处理限流器创建和缓存，使用成本被压缩到一行注解。

## 小结：把同类治理能力收拢到中间件层

本章的实现方式与熔断保护中间件非常接近：统一使用自定义注解声明规则，统一由切面拦截，再把具体治理逻辑封装到 Valve 中。这样做的价值不只是少写几行代码，而是把限流、熔断、降级这类服务治理能力放到同一层管理，后续扩展和组合会更自然。

在实际架构设计中，也可以沿着这个思路检查系统是否缺少必要的治理设计：限流是否覆盖关键接口，熔断和降级是否具备统一入口，治理规则能否通过注解而非散落的硬编码表达。练习时不妨把熔断与限流两个组件同时引入一个服务，思考如何融合注解、如何复用切面与 Valve 结构。中间件的设计最终会体现在使用体验上，而加强练习是掌握它的最快方式。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
