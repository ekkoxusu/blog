---
title: "服务治理：用注解为方法加一层可插拔的自定义拦截"
published: 2023-09-10
description: "从需求痛点出发，拆解如何用自定义注解加 AOP 切面实现可插拔的方法扩展拦截，把业务自定义校验交给中间件统一编排。"
tags: ["框架", "SpringBoot", "Spring Boot", "AOP", "服务治理"]
category: "框架"
draft: false
---
## 一、为什么中间件要留一个口子

做业务系统时，一旦发现某个技术方案在多个项目里反复出现，就说明它具备沉淀成通用组件的价值。理想状态下，业务同学写完 `Controller` 与 `Service` 里那点具体的业务逻辑就够了，剩下的事情由中间件来兜底。这种思路和面向对象里的组件化装配是同一个道理：汽车换零件、电脑换内存条、插座配插销，靠的都是「接口约定 + 可替换实现」。Spring Boot、Spring Cloud 里的注解、切面、代理，本质上都是这套思想的落地形式。

服务治理的场景也是如此：熔断、降级、限流、切量，这些能力放进一个统一的中间件里供所有业务方使用，是最经济的做法。但现实往往没有这么规整——每个业务系统都有自己的特殊情况，总会出现一些中间件当前没有覆盖到的治理诉求。这时候业务方只能自己另起炉灶写一套，写完以后那个中间件就变得很尴尬：删掉吧，还有别的功能在用；留着吧，又有一块缺口。

真正健康的中间件应该学会「让位」。与其硬撑着覆盖所有场景，不如在设计阶段就预留一个可扩展的入口，允许业务方把自己的逻辑插进来。这样做有两个好处：一方面业务方的问题能立刻被解决，另一方面中间件也赢得了时间——等同类需求积累到一定规模，再把它们抽象成通用能力合入下一个版本，完成迭代升级。本章要做的，就是给服务治理中间件装上这个入口。

## 二、目标拆解：让方法可以挂载额外调用

把需求翻译成技术语言其实只有一句话：**原有方法 X 在被调用时，可以额外挂载另一个方法 A，并且 A 优先执行**。至于 A 执行完之后是放行还是拦截，由 A 自己说了算。

实现路径很直接——在中间件里引入一个自定义注解，配合切面拦截，让业务方在方法上声明「我要挂载哪个扩展方法」，切面在调用原方法之前先把这个扩展方法跑一遍。整体设计如图 6-1 所示。

![图 01](/images/juejin/framework/juejin-springboot-middleware-06-custom-method-interceptor-spring-boot-starter-01.png)

这里有两个要点需要提前想清楚：

- 用自定义注解作为切点入口，用切面技术完成拦截与调用。
- 扩展方法必须有约束，否则中间件无法统一编排。约束有两条：入参与原方法保持一致，返回值类型固定为布尔类型——`true` 表示校验通过、继续执行原方法，`false` 表示拦截并返回注解上配置的兜底结果。

用布尔值作为开关，是把「治理策略」和「执行流程」解耦的关键一步。业务方只需要关心自己的判断逻辑，流程控制留在中间件里。

## 三、工程结构与核心角色

```java
methodext-spring-boot-starter
└── src
    ├── main
    │   └── java
    │       └── cn.bugstack.middleware.methodext
    │           ├── annotation
    │           │   └── DoMethodExt.java
    │           └── DoMethodExtPoint.java
    └── test
        └── java
            └── cn.bugstack.middleware.test
                └── ApiTest.java
```

**工程源码**：[https://gitcode.net/MiddlewareDesign/methodext-spring-boot-starter](https://gitcode.net/MiddlewareDesign/methodext-spring-boot-starter)

类关系如图 6-2。

![图 02](/images/juejin/framework/juejin-springboot-middleware-06-custom-method-interceptor-spring-boot-starter-02.png)

整个中间件只包含两个核心角色，结构极其轻量：

1. `DoMethodExt`——扩展方法的声明式注解，用于配置新增的方法名以及被拦截时的返回内容。这里目前只支持单个方法，如果你想用扩展方法的返回值参与后续逻辑，也可以在此基础上继续迭代。
2. `DoMethodExtPoint`——切面处理类，同样以自定义注解为切点入口，拦截那些被「扩展过」的方法，执行相应的编排动作。

## 四、编码实现

### 1. 定义自定义注解

**cn.bugstack.middleware.methodext.annotation.DoMethodExt.java**

```java
@Retention(RetentionPolicy.RUNTIME)
@Target(ElementType.METHOD)
public @interface DoMethodExt {

    String method() default "";
    String returnJson() default "";

}
```

几个元注解的作用值得说明：

- `@Retention(RetentionPolicy.RUNTIME)`：注解信息保留到运行时，切面才能通过反射读出配置。
- `@Target(ElementType.METHOD)`：限定注解只能挂在方法上。
- `method`：指定业务方提供的扩展方法名。当前限制在同一类中且为单个方法，扩展成多个方法名数组、或者支持跨类方法都是可行的演进方向。
- `returnJson`：当扩展方法判定拦截时，用这段 JSON 作为接口的返回体。

### 2. 切面编排逻辑

**cn.bugstack.middleware.methodext.DoMethodExtPoint.java**

```java
@Aspect
@Component
public class DoMethodExtPoint {

    private Logger logger = LoggerFactory.getLogger(DoMethodExtPoint.class);

    // 以自定义注解作为切点
    @Pointcut("@annotation(cn.bugstack.middleware.methodext.annotation.DoMethodExt)")
    public void aopPoint() {
    }

    @Around("aopPoint()")
    public Object doRouter(ProceedingJoinPoint jp) throws Throwable {
        // 1. 拿到被拦截的真实方法及其上的注解配置
        Method method = getMethod(jp);
        DoMethodExt doMethodExt = method.getAnnotation(DoMethodExt.class);
        // 2. 取出扩展方法名
        String methodName = doMethodExt.method();
        // 3. 按原方法参数签名定位扩展方法，保证入参一致
        Method methodExt = getClass(jp).getMethod(methodName, method.getParameterTypes());
        Class<?> returnType = methodExt.getReturnType();

        // 4. 校验扩展方法返回值必须是 boolean，否则直接报错
        if (!returnType.getName().equals("boolean")) {
            throw new RuntimeException("annotation @DoMethodExt set method：" + methodName + " returnType is not boolean");
        }
        // 5. 执行扩展方法，拿到校验结论
        boolean invoke = (boolean) methodExt.invoke(jp.getThis(), jp.getArgs());
        // 6. true 放行原方法，false 返回注解配置的兜底 JSON
        return invoke ? jp.proceed() : JSON.parseObject(doMethodExt.returnJson(), method.getReturnType());
    }

    // 借助方法签名还原目标方法对象
    private Method getMethod(JoinPoint jp) throws NoSuchMethodException {
        Signature sig = jp.getSignature();
        MethodSignature methodSignature = (MethodSignature) sig;
        return jp.getTarget().getClass().getMethod(methodSignature.getName(), methodSignature.getParameterTypes());
    }

    private Class<? extends Object> getClass(JoinPoint jp) throws NoSuchMethodException {
        return jp.getTarget().getClass();
    }

}
```

把上面这段代码顺着读一遍，切面的工作可以拆成四步：读配置、找方法、做校验、下判断。

- **读配置**：从被拦截方法上取出 `@DoMethodExt`，拿到扩展方法名与兜底返回体。
- **找方法**：通过 `getMethod(methodName, method.getParameterTypes())` 定位扩展方法。这里刻意用原方法的参数类型去匹配，等于在运行时强制了「入参一致」这条约束——签名对不上就直接抛 `NoSuchMethodException`。
- **做校验**：确认扩展方法返回类型为 `boolean`，不符合约定的声明会在启动后的首次调用时暴露出来，属于快速失败。
- **下判断**：`methodExt.invoke(jp.getThis(), jp.getArgs())` 用目标对象和原方法实参执行扩展方法。返回 `true` 时走 `jp.proceed()` 继续原链路；返回 `false` 时把 `returnJson` 反序列化成原方法的返回类型直接返回，原方法体压根不会被执行。

> 一个小细节：`returnType.getName().equals("boolean")` 校验的是基本类型。如果业务方把扩展方法写成包装类 `Boolean`，这里会判定为不合规——这种严格反而是好事，能避免 `null` 拆箱时抛出难以排查的空指针。

## 五、测试验证

### 1. 测试工程与依赖

```java
methodext-spring-boot-starter-test
└── src
    └── main
        └── java
            ├── cn.bugstack.middleware.test
            │   ├── interfaces
            │   │   ├── UserController.java
            │   │   └── UserInfo.java
            │   └── ApiTestApplication.java
            └── resources
                └── META-INF 
                    └── application.yml
```

**工程源码**：[https://codechina.csdn.net/MiddlewareDesign/methodext-spring-boot-starter-test](https://codechina.csdn.net/MiddlewareDesign/methodext-spring-boot-starter-test)

测试工程只有启动类 `ApiTestApplication`、接口类 `UserController` 与配置文件 `application.yml` 三部分。Maven 中引入刚开发好的中间件：

```xml
<!-- 服务治理，扩展方法 -->
<dependency>
    <groupId>cn.bugstack.middleware</groupId>
    <artifactId>methodext-spring-boot-starter</artifactId>
    <version>1.0.0-SNAPSHOT</version>
</dependency>
```

### 2. 在接口上挂载扩展方法

```java
/**
 * 放行：http://localhost:8081/api/queryUserInfo?userId=aaa
 * 拦截：http://localhost:8081/api/queryUserInfo?userId=bbb
 */
@DoMethodExt(method = "blacklist", returnJson = "{\"code\":\"1111\",\"info\":\"自定义校验方法拦截，不允许访问！\"}")
@RequestMapping(path = "/api/queryUserInfo", method = RequestMethod.GET)
public UserInfo queryUserInfo(@RequestParam String userId) {
    logger.info("查询用户信息，userId：{}", userId);
    return new UserInfo("虫虫:" + userId, 19, "天津市东丽区万科赏溪苑14-0000");
}

/**
 * 自定义黑名单，拦截方法
 */
public boolean blacklist(@RequestParam String userId) {
    if ("bbb".equals(userId) || "222".equals(userId)) {
        logger.info("拦截自定义黑名单用户 userId：{}", userId);
        return false;
    }
    return true;
}
```

`@DoMethodExt` 里的 `method` 指向本类中新增的 `blacklist` 方法，业务方把黑名单判断写在里面：`bbb`、`222` 两个用户会被拦下，其余正常放行。

### 3. 测试结果

**非黑名单用户**：`http://localhost:8081/api/queryUserInfo?userId=aaa`

```java
{"code":"0000","info":"success","name":"虫虫:aaa","age":19,"address":"天津市东丽区万科赏溪苑14-0000"}
```

**命中黑名单**：`http://localhost:8081/api/queryUserInfo?userId=bbb`

```java
{"code":"1111","info":"自定义校验方法拦截，不允许访问！","name":null,"age":null,"address":null}
```

对比两次响应就能看出效果：`aaa` 正常返回用户信息，`bbb` 被扩展方法判定为黑名单，接口直接返回注解上配置的 `returnJson`，`name`、`age`、`address` 全部为 `null`，说明原方法体没有执行。需要强调的是，`blacklist` 里写的逻辑完全由业务方决定——今天是黑名单，明天换成权限判定、参数合法性校验、灰度开关，中间件都不需要改动。

## 六、总结

这一章做的事，本质上是给方法增加了一种「外挂式」的调用入口。业务方通过扩展方法增强原有能力，而原有代码逻辑一行都不用改，插拔完全由注解配置决定：想用就加，不用就删。

更重要的是这种组织方式带来的工程收益。把非业务属性的逻辑从核心流程里剥离出来，塞进中间件的统一编排中，业务代码就能保持干净、可读、易维护。反过来说，任何在多个项目里反复出现的判断逻辑，都应该先问一句「它能不能被中间件承载」。

至此，服务治理的几个关键拼图——白名单、熔断、限流与自定义扩展方法——都已经实现完毕。读者可以把它们组合到一起，构建一个能力统一、又对业务开放扩展口的集成式服务治理中间件。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
