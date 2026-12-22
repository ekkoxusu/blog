---
title: "SpringBoot 白名单中间件：自定义注解 + AOP 的统一治理方案"
published: 2023-07-17
description: "从零设计并实现一个基于自定义注解与 AOP 切面的 SpringBoot 白名单 Starter，通过 yml 配置拦截非白名单请求，掌握中间件开发与装配要点。"
tags: ["框架", "SpringBoot", "中间件", "AOP", "自定义注解"]
category: "框架"
draft: false
---
## 为什么要做统一白名单

面向 C 端的产品功能在迭代交付后，很少会直接全量上线。即便测试环境和预发环境已经验证通过，真实用户流量下仍然可能出现预期之外的隐患。为了把交付风险控制在可承受范围内，常见的做法是先在接口层加白名单：上线初期只放行一小批可配置用户，验证功能与稳定性后再逐步放开。

问题在于，如果每个研发都在自己的接口上写一遍白名单判断，成本高、重复多，而且功能稳定后还得记得把这段临时代码删掉。反复添加与删除的过程本身就是风险。更合理的思路是把白名单抽象成一种**可复用的通用能力**，做成技术组件，由需要的业务系统按需引入。

中间件的价值往往就在这类场景体现出来：把重复逻辑提炼出来，用更底层的设计解决更上层的问题。动态代理、反射调用、Bean 注册、字节码插桩这些技术，既能优化服务端开发过程，也能在不侵入业务代码的前提下完成采集与治理。

## 整体设计思路

白名单属于业务系统开发中反复出现的通用功能，因此可以把它单独封装为一个 SpringBoot Starter，各业务工程只需引入依赖即可使用。整体方案如下图所示。

![图 01](/images/juejin/framework/juejin-springboot-middleware-03-springboot-whitelist-starter-aop-01.png)

设计要点可以概括为三步：

- 使用自定义注解标记需要白名单控制的接口，并通过切面技术拦截方法调用；
- 中间件从方法入参中提取指定字段，与配置文件中的白名单用户列表比对，决定放行还是拦截；
- 把开发好的 Starter 引入业务系统，SpringBoot 启动时自动完成配置读取与 Bean 装配。

## 工程结构与核心类

白名单 Starter 的目录结构非常紧凑，核心只有一个注解、两个配置类和一个切面类：

```text
whitelist-spring-boot-starter
└── src
    ├── main
    │   └── java
    │       ├── cn.bugstack.middleware.whitelist
    │       │   ├── annotation
    │       │   │   └── DoWhiteList.java
    │       │   ├── config
    │       │   │   ├── WhiteListAutoConfigure.java
    │       │   │   └── WhiteListProperties.java
    │       │   └── DoJoinPoint.java
    │       └── resources
    │           └── META-INF
    │               └── spring.factories
    └── test
        └── java
            └── cn.bugstack.middleware.test
                └── ApiTest.java
```

类之间的关系如下图所示。

![图 02](/images/juejin/framework/juejin-springboot-middleware-03-springboot-whitelist-starter-aop-02.png)

- **DoWhiteList**：自定义注解，贴在需要白名单保护的接口方法上，声明入参中要提取的字段属性名以及被拦截后的返回内容。
- **WhiteListAutoConfigure**：负责把 yml 中配置的白名单信息读进来，并装配成 Bean 交给 Spring 容器管理。
- **DoJoinPoint**：整个中间件的核心，拦截所有带注解的方法，完成提取字段、比对名单、放行或返回拦截结果的全过程。

## 自定义注解：DoWhiteList

```java
@Retention(RetentionPolicy.RUNTIME)
@Target(ElementType.METHOD)
@Inherited
public @interface DoWhiteList {

    // 入参中用于比对的属性名
    String key() default "";

    // 被拦截后返回给调用方的 JSON 内容
    String returnJson() default "";

}
```

几个元注解需要重点理解：

- `@Retention(RetentionPolicy.RUNTIME)`：注解信息会被编译器记录到 class 文件，并保留到 JVM 运行时，因此可以通过反射读取。RetentionPolicy 的三个枚举值 SOURCE、CLASS、RUNTIME 正好对应 Java 源码 → .class 文件 → 内存字节码三个阶段，后者范围覆盖前者，所以绝大多数情况下用 RUNTIME 即可。
- `@Target(ElementType.METHOD)`：限定该注解只能标记在方法上。JDK 1.8 中 ElementType 共提供 TYPE、FIELD、METHOD、PARAMETER、CONSTRUCTOR、LOCAL_VARIABLE、ANNOTATION_TYPE、PACKAGE、TYPE_PARAMETER、TYPE_USE 十种目标，按自定义注解的作用域选择即可。
- `@Inherited`：允许子类继承父类中被标记的注解信息。

注解里只保留了两个属性：`key` 指明要从入参对象中取哪个字段做比对，`returnJson` 则决定了请求被拦截时返回什么内容。

## 配置读取与自动装配

先定义配置属性类，把 yml 中的配置映射为对象：

```java
@ConfigurationProperties(prefix = "bugstack.whitelist")
public class WhiteListProperties {

    private String users;

    public String getUsers() {
        return users;
    }

    public void setUsers(String users) {
        this.users = users;
    }
}
```

`@ConfigurationProperties` 会以 `bugstack.whitelist` 为前缀，从 yml 或 properties 文件中读取配置内容。

再通过自动配置类完成 Bean 注册：

```java
@Configuration
@ConditionalOnClass(WhiteListProperties.class)
@EnableConfigurationProperties(WhiteListProperties.class)
public class WhiteListAutoConfigure {

    @Bean("whiteListConfig")
    @ConditionalOnMissingBean
    public String whiteListConfig(WhiteListProperties properties) {
        // 直接返回配置的白名单字符串，供切面注入使用
        return properties.getUsers();
    }

}
```

- `@Configuration`：本质上是带有 `@Component` 语义的组件注解，SpringBoot 启动时会被加载并创建对应的 Bean。
- `@ConditionalOnClass(WhiteListProperties.class)`：只有当类路径上存在该配置类时才生效。同一系列的条件注解还有 `@ConditionalOnBean`（容器中存在某对象时才实例化）、`@ConditionalOnMissingBean`（容器中不存在某对象时才实例化）、`@ConditionalOnExpression`（表达式为 true 时才实例化）、`@ConditionalOnMissingClass`（类路径上不存在某类时才实例化）。
- `@Bean`：标注在 `whiteListConfig` 方法上，方法的入参 `WhiteListProperties` 会由 Spring 自动注入，整个方法在配置信息与 Bean 注册完成后被实例化加载。配合 `@ConditionalOnMissingBean` 保证容器中只存在一个这样的 Bean。

最后在 `META-INF/spring.factories` 中登记自动配置类，业务工程引入依赖后无需任何额外代码即可完成装配。

## 切面逻辑：拦截与放行

```java
@Aspect
@Component
public class DoJoinPoint {

    private Logger logger = LoggerFactory.getLogger(DoJoinPoint.class);

    @Resource
    private String whiteListConfig;

    @Pointcut("@annotation(cn.bugstack.middleware.whitelist.annotation.DoWhiteList)")
    public void aopPoint() {
    }

    @Around("aopPoint()")
    public Object doRouter(ProceedingJoinPoint jp) throws Throwable {
        // 获取被拦截的方法及方法上的注解
        Method method = getMethod(jp);
        DoWhiteList whiteList = method.getAnnotation(DoWhiteList.class);

        // 提取入参中指定字段的值
        String keyValue = getFiledValue(whiteList.key(), jp.getArgs());
        logger.info("middleware whitelist handler method：{} value：{}", method.getName(), keyValue);
        if (null == keyValue || "".equals(keyValue)) return jp.proceed();

        String[] split = whiteListConfig.split(",");

        // 白名单过滤：命中则放行
        for (String str : split) {
            if (keyValue.equals(str)) {
                return jp.proceed();
            }
        }

        // 未命中，返回拦截结果
        return returnObject(whiteList, method);
    }

    private Method getMethod(JoinPoint jp) throws NoSuchMethodException {
        Signature sig = jp.getSignature();
        MethodSignature methodSignature = (MethodSignature) sig;
        return jp.getTarget().getClass().getMethod(methodSignature.getName(), methodSignature.getParameterTypes());
    }

    // 根据注解配置构造拦截返回对象
    private Object returnObject(DoWhiteList whiteList, Method method) throws IllegalAccessException, InstantiationException {
        Class<?> returnType = method.getReturnType();
        String returnJson = whiteList.returnJson();
        if ("".equals(returnJson)) {
            return returnType.newInstance();
        }
        return JSON.parseObject(returnJson, returnType);
    }

    // 从入参对象中提取指定属性值
    private String getFiledValue(String filed, Object[] args) {
        String filedValue = null;
        for (Object arg : args) {
            try {
                if (null == filedValue || "".equals(filedValue)) {
                    filedValue = BeanUtils.getProperty(arg, filed);
                } else {
                    break;
                }
            } catch (Exception e) {
                if (args.length == 1) {
                    return args[0].toString();
                }
            }
        }
        return filedValue;
    }

}
```

代码量不大，但每处注解都有明确职责：

1. `@Aspect` 声明这是一个切面类；`@Component` 将其注册为 Bean，若担心 Bean 名称冲突，可以在注解中显式指定名字。
2. `@Pointcut` 使用「注解表达式」定义切点，即所有带有 `@DoWhiteList` 的方法都会被纳入。相比按方法名或包路径匹配，注解方式更加灵活，也便于跨业务系统复用。
3. `@Around` 是对方法增强的织入动作，调用被标注的方法时会先进入 `doRouter`，在这里决定放行还是拦截。
4. 通过 `Signature` 拿到方法签名，再反射获取目标类上的 `Method`，从而读出注解配置。
5. 拦截时按照 `returnJson` 反序列化出返回值；放行时调用 `jp.proceed()` 继续执行原方法。若 `key` 对应字段取不到值，则默认放行，避免误伤。

## 测试验证

业务工程只需引入 Starter 依赖：

```xml
<dependency>
    <groupId>cn.bugstack.middleware</groupId>
    <artifactId>whitelist-spring-boot-starter</artifactId>
    <version>1.0.0-SNAPSHOT</version>
</dependency>
```

在 `application.yml` 中配置白名单用户，多个用户用逗号分隔：

```yaml
server:
  port: 8081

# 白名单用户
bugstack:
  whitelist:
    users: aaa,111,xiaofuge
```

这种方式读取的是本地配置，没有接入注册中心，好处是能直观看到中间件最核心的实现，也方便本地测试。若已经掌握原理，可以进一步扩展为从注册中心或接口拉取名单，实现在不重启服务的情况下动态调整白名单。

接口上使用注解：

```java
/**
 * 通过：http://localhost:8081/api/queryUserInfo?userId=aaa
 * 拦截：http://localhost:8081/api/queryUserInfo?userId=123
 */
@DoWhiteList(key = "userId", returnJson = "{\"code\":\"1111\",\"info\":\"非白名单可访问用户拦截！\"}")
@RequestMapping(path = "/api/queryUserInfo", method = RequestMethod.GET)
public UserInfo queryUserInfo(@RequestParam String userId) {
    logger.info("查询用户信息，userId：{}", userId);
    return new UserInfo("虫虫:" + userId, 19, "天津市东丽区万科赏溪苑14-0000");
}
```

`key` 指定从入参中提取 `userId`，`returnJson` 指定被拦截时的返回内容。

**白名单用户访问**，接口 `http://localhost:8081/api/queryUserInfo?userId=aaa` 返回：

```json
{
    "code": "0000",
    "info": "success",
    "name": "虫虫:aaa",
    "age": 19,
    "address": "天津市东丽区万科赏溪苑14-0000"
}
```

**普通用户访问**，接口 `http://localhost:8081/api/queryUserInfo?userId=123` 返回：

```json
{
    "code": "1111",
    "info": "非白名单可访问用户拦截！",
    "name": null,
    "age": null,
    "address": null
}
```

服务端日志中可以看到切面打印的提取结果，只有命中白名单的请求才会继续执行到 Controller 内部：

```text
2021-02-27 15:38:18.931  INFO 19653 --- [nio-8081-exec-1] c.b.middleware.whitelist.DoJoinPoint     : middleware whitelist handler method：queryUserInfo value：123
2021-02-27 15:38:29.555  INFO 19653 --- [nio-8081-exec-2] c.b.middleware.whitelist.DoJoinPoint     : middleware whitelist handler method：queryUserInfo value：aaa
2021-02-27 15:38:29.563  INFO 19653 --- [nio-8081-exec-2] c.b.m.w.test.interfaces.UserController   : 查询用户信息，userId：aaa
```

不同用户 ID 的访问结果验证了中间件的拦截行为符合预期。

## 小结

这个案例的价值不在于白名单逻辑本身有多复杂——它的核心判断甚至比日常业务代码还简单——而在于它展示了一个完整的 SpringBoot Starter 骨架：自定义注解如何声明语义，自定义配置如何绑定 yml，自动配置类如何借助条件注解完成按需装配，切面又如何通过反射把注解信息变成实际行为。

掌握这套框架结构之后，就可以在拦截逻辑里继续扩展能力，例如对接注册中心实现动态名单、增加黑白名单开关、按接口维度配置不同策略等。中间件开发过程中会大量接触到 SpringBoot 源码层面的机制，这些知识在纯业务开发中往往接触不多，因此最好亲手把工程跑起来，在排查各种装配失败、拦截不生效的问题中真正理解原理。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
