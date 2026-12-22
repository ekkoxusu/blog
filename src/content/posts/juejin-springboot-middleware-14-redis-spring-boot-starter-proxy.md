---
title: "SpringBoot 中间件实战：把 Redis 封装成无需实现类的 Starter"
published: 2024-02-03
description: "仿 MyBatis 思路自研 Redis Starter：注解扫描接口、FactoryBean 生成代理、Jedis 执行，实现零实现类调用。"
tags: ["框架", "SpringBoot", "Redis", "Starter", "动态代理"]
category: "框架"
draft: false
---
## 一、从"够用"到"好用"：为什么还要自建封装

开源世界里从不缺 Redis 客户端。Jedis、Lettuce 在连通性、性能、协议支持上都已经足够成熟，单看功能几乎找不到自建的理由。但把视角换到一个多人协作的中大型工程上，问题会以另一种形态出现：

- 现成组件通常按通用场景设计，未必覆盖团队规范里的统一诉求，比如监控埋点、超时策略、Key 前缀、路由规则；
- 一旦客户端 API 出现破坏性变更，散落在业务代码里的命令调用就要逐处改造，升级成本被直接转嫁给业务方；
- 拿来即用的第三方组件往往缺少完整文档，理解它的唯一路径是读源码，而隐性风险的排查成本很高。

所以造轮子的正确姿势不是重复发明，而是把共性问题的解法凝练成可复用资产：业务只面向稳定接口编程，底层客户端的初始化、替换与升级全部收敛到中间件内部。顺带的收益是，你会被迫完整走一遍自动装配、BeanDefinition 注册、动态代理这些机制，遇到线上问题时不再停留在"知道怎么用"的层面。

## 二、需求：把 Redis 用出 MyBatis 的味道

你用过 Redis 吗？在 Java 里用过哪几种客户端？做过跨框架的升级吗？

与 MyBatis 一对比，差距立刻显出来：MyBatis 只要定义一个接口，方法体一行不写，数据库的增删改查就跑通了。而直接用 Jedis，业务代码里免不了大量 `jedis.set`、`jedis.get` 这样的命令式调用。

于是需求收敛成三条：

1. 定义接口即可使用，不需要实现类；
2. 业务代码与底层 Redis 客户端彻底解耦，客户端框架升级时业务侧零改动；
3. 中间件内部预留扩展位，后续可挂载监控、路由、方法映射等能力。

## 三、整体方案设计

![图 01](/images/juejin/framework/juejin-springboot-middleware-14-redis-spring-boot-starter-proxy-01.png)

上图给出了整个 Redis 中间件的设计骨架，链路只有三环：

- SpringBoot Starter 负责加载外部配置，并据此初始化 Jedis 连接服务；
- 扫描工程中所有标注了自定义注解的接口（作用等价于 MyBatis 的 `@Mapper`），为其生成对应代理类；
- 把这些代理类注册进 Spring 容器，业务侧直接注入使用。

这套设计与 MyBatis 高度同构，差别在于 MyBatis 代理的是 SQL 会话，我们代理的是 Jedis 服务。把代理层夹在中间之后，业务侧看到的只是几个接口方法，具体走哪个客户端、哪个连接实例，完全由中间件决定。

## 四、工程结构与核心类

Starter 工程的目录如下：

```java
redis-spring-boot-starter
└── src
    ├── main
    │  └── java
    │      ├── cn.bugstack.middleware.redis
    │      │   ├── annotation
    │      │   │   └── XRedis.java            // 标识注解，标记需要被代理的接口
    │      │   ├── config
    │      │   │   ├── XRedisProperties.java  // 外部配置属性
    │      │   │   └── XRedisRegisterAutoConfiguration.java // 自动装配 + 接口扫描
    │      │   ├── reflect
    │      │   │   └── XRedisFactoryBean.java // 代理 Bean
    │      │   └── util
    │      │       └── SimpleMetadataReader.java
    │      └── resources
    │          └── META-INF
    │              └── spring.factories        // 声明自动装配入口
    └── test
        └── java
            └── cn.bugstack.middleware.test
                └── ApiTest.java
```

工程源码：https://gitcode.net/MiddlewareDesign/redis-spring-boot-starter

组件内部的类关系与职责分工如下图所示。

![图 02](/images/juejin/framework/juejin-springboot-middleware-14-redis-spring-boot-starter-proxy-02.png)

整个组件只做三件事——加载配置建连、扫描接口、注入代理 Bean，分别对应三个关键类：

| 类/注解 | 职责 |
| --- | --- |
| `XRedis` | 只起标识作用，标注在不需要实现类的接口上，被扫描后就会被代理 |
| `XRedisRegisterAutoConfiguration` | 自动加载配置、创建 Jedis 连接，并注册扫描到的接口定义 |
| `XRedisFactoryBean` | 具体的代理 Bean，可与 MyBatis 的 MapperFactoryBean 对照理解 |

## 五、关键实现

### 1. 标识注解：XRedis

```java
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
public @interface XRedis {
}
```

该注解本身只作为标记，运行期保留以便反射读取。它也留出了扩展口：可以增加入参用来指定某个 Redis 方法，或者携带一部分监控配置。

### 2. 外部配置：XRedisProperties

```java
@ConfigurationProperties("redis")
public class XRedisProperties {

    private String host;  // Redis 服务地址
    private int port;     // Redis 服务端口

    // ... get/set
}
```

写法与常见的自定义配置一致。真实业务中，Redis 连接通常还会有用户名、密码、超时时间、最大连接数等参数，需要时在此处继续补充即可。

### 3. 自动装配：建连与扫描注册

```java
@Configuration
@EnableConfigurationProperties(XRedisProperties.class)
public class XRedisRegisterAutoConfiguration implements InitializingBean {

    private Logger logger = LoggerFactory.getLogger(XRedisRegisterAutoConfiguration.class);

    @Autowired
    private XRedisProperties properties;

    @Bean
    @ConditionalOnMissingBean
    public Jedis jedis() {
        JedisPoolConfig config = new JedisPoolConfig();
        config.setMaxIdle(5);
        config.setTestOnBorrow(false);
        JedisPool jedisPool = new JedisPool(config, properties.getHost(), properties.getPort());
        return jedisPool.getResource();   // 从连接池里取出一个连接实例
    }

    public static class XRedisRegister implements BeanFactoryAware, ImportBeanDefinitionRegistrar {

        private BeanFactory beanFactory;

        @Override
        public void registerBeanDefinitions(AnnotationMetadata annotationMetadata, BeanDefinitionRegistry registry) {
            try {
                if (!AutoConfigurationPackages.has(this.beanFactory)) {
                    return;
                }

                // 拿到启动类所在的包路径，作为扫描的基准包
                List<String> packages = AutoConfigurationPackages.get(this.beanFactory);
                String basePackage = StringUtils.collectionToCommaDelimitedString(packages);

                String packageSearchPath = "classpath*:" + basePackage.replace('.', '/') + "/**/*.class";

                ResourcePatternResolver resourcePatternResolver = new PathMatchingResourcePatternResolver();
                Resource[] resources = resourcePatternResolver.getResources(packageSearchPath);

                for (Resource resource : resources) {
                    MetadataReader metadataReader = new SimpleMetadataReader(resource, ClassUtils.getDefaultClassLoader());
                    // 判断接口上是否带有自定义注解，没有就直接跳过
                    XRedis annotation = Class.forName(metadataReader.getClassMetadata().getClassName()).getAnnotation(XRedis.class);
                    if (null == annotation) continue;

                    ScannedGenericBeanDefinition beanDefinition = new ScannedGenericBeanDefinition(metadataReader);
                    String beanName = Introspector.decapitalize(ClassUtils.getShortName(beanDefinition.getBeanClassName()));

                    beanDefinition.setResource(resource);
                    beanDefinition.setSource(resource);
                    beanDefinition.setScope("singleton");
                    // 把接口全限定名作为构造入参，交给 FactoryBean 生成代理
                    beanDefinition.getConstructorArgumentValues().addGenericArgumentValue(beanDefinition.getBeanClassName());
                    beanDefinition.setBeanClass(XRedisFactoryBean.class);

                    BeanDefinitionHolder definitionHolder = new BeanDefinitionHolder(beanDefinition, beanName);
                    registry.registerBeanDefinition(beanName, definitionHolder.getBeanDefinition());
                }

            } catch (Exception e) {
                e.printStackTrace();
            }
        }

        @Override
        public void setBeanFactory(BeanFactory beanFactory) throws BeansException {
            this.beanFactory = beanFactory;
        }
    }

    @Configuration
    @Import(XRedisRegister.class)
    public static class MapperScannerRegistrarNotFoundConfiguration implements InitializingBean {

        @Override
        public void afterPropertiesSet() {
        }
    }

    @Override
    public void afterPropertiesSet() throws Exception {
    }
}
```

这段代码的重点有三个：

- `jedis()` 方法读取 `XRedisProperties` 后完成连接创建，并用 `@ConditionalOnMissingBean` 保证外部可以自行覆盖；
- `XRedisRegister` 通过 `ImportBeanDefinitionRegistrar` 介入 Bean 定义注册阶段，遍历基准包下的所有 class，凡是有 `XRedis` 注解的接口都加入待注册清单；
- 注册时并没有直接放入接口本身，而是把 `beanClass` 替换成 `XRedisFactoryBean`，并把接口全限定名塞进构造参数，这样容器在实例化这个 Bean 时，工厂会替我们产出代理对象。

### 4. 代理 Bean：XRedisFactoryBean

```java
public class XRedisFactoryBean<T> implements FactoryBean<T> {

    private Class<T> mapperInterface;

    @Autowired
    private Jedis jedis;

    public XRedisFactoryBean(Class<T> mapperInterface) {
        this.mapperInterface = mapperInterface;
    }

    @Override
    public T getObject() throws Exception {
        InvocationHandler handler = (proxy, method, args) -> {
            String name = method.getName();
            if ("get".equals(name)) {
                // 以方法名作为路由依据，映射到具体的 Jedis 命令
                return jedis.srandmember(args[0].toString());
            }
            if ("set".equals(name)) {
                return jedis.sadd(args[0].toString(), args[1].toString());
            }
            return "你被代理了，执行Redis操作！";
        };
        return (T) Proxy.newProxyInstance(
                Thread.currentThread().getContextClassLoader(),
                new Class[]{mapperInterface}, handler);
    }

    @Override
    public Class<?> getObjectType() {
        return mapperInterface;
    }
}
```

`getObject()` 的写法与 MyBatis 用 SqlSession 生成 Mapper 代理属于同一套思路，只是这里的调用目标换成了 Jedis。示例中按方法名 `get`/`set` 推断要执行的命令，如果担心命名不匹配，可以再定义一个方法级注解，用属性显式锁定对应的 Redis 命令，这样代理层的映射关系会更可靠。

## 六、验证：接口即服务

测试工程的目录结构很轻：

```java
redis-spring-boot-starter-test
└── src
    ├── main
    │  └── java
    │      ├── cn.bugstack.middleware.test
    │      │   ├── service
    │      │   │   └── IRedisService.java   // 只定义接口，不写实现
    │      │   └── ApiTestApplication.java
    │      └── resources
    │          └── application.yml          // Redis 连接参数
    └── test
        └── java
            └── cn.bugstack.middleware.test
                └── ApiTest.java
```

工程源码：https://codechina.csdn.net/MiddlewareDesign/redis-spring-boot-starter-test

引入已安装的中间件依赖：

```java
<dependency>
    <groupId>cn.bugstack.middleware</groupId>
    <artifactId>redis-spring-boot-starter</artifactId>
    <version>1.0.0-SNAPSHOT</version>
</dependency>
```

业务侧只需声明一个带注解的接口：

```java
@XRedis
public interface IRedisService {

    String get(String key);

    void set(String key, String val);
}
```

再在配置文件中填好连接信息：

```xml
server:
  port: 8082

redis:
  host: 127.0.0.1
  port: 6379
```

单元测试直接注入接口使用：

```java
@Resource
private IRedisService redisService;

@Test
public void test_set() {
    redisService.set("b_info_user", "小傅哥，一个并不简单的男人！");
}

@Test
public void test_get() {
    String result = redisService.get("b_info_user");
    logger.info("获取 Redis key：{} 信息：{}", "b_info_user", result);
}
```

运行结果：

```java
22:42:42.884  INFO 59804 --- [           main] o.s.s.concurrent.ThreadPoolTaskExecutor  : Initializing ExecutorService 'applicationTaskExecutor'
22:42:43.232  INFO 59804 --- [           main] cn.bugstack.middleware.test.ApiTest      : Started ApiTest in 2.253 seconds (JVM running for 3.049)
22:42:43.424  INFO 59804 --- [           main] cn.bugstack.middleware.test.ApiTest      : 获取 Redis key：b_info_user 信息：小傅哥，一个并不简单的男人！
22:42:43.430  INFO 59804 --- [       Thread-2] o.s.s.concurrent.ThreadPoolTaskExecutor  : Shutting down ExecutorService 'applicationTaskExecutor'

Process finished with exit code 0
```

日志打印出了写入的值，说明整个链路已经跑通：接口没有实现类，业务侧只引入了 Starter 依赖，Redis 操作就完成了。

## 七、小结与延伸思考

这一章节的价值不在于 Redis 本身，而在于把前后几章的中间件手法打通了：MyBatis 那一节还没有用注解扫描的方式注册接口 Bean，而这里补上了这块拼图——基于 `ImportBeanDefinitionRegistrar` 遍历 class、筛出带注解的接口、用 `FactoryBean` 替换 Bean 定义，这套套路几乎可以复用到任何"接口即服务"的场景。

更值得琢磨的是扩展性。数据库可以按库路由，当业务体量压上来时，Redis 同样需要路由策略——多套集群分组、按业务或按 Key 前缀分流。把路由逻辑塞进这个中间件的代理层，业务接口一行不用改，这正是封装带来的红利。

每章介绍的中间件都建议亲手实现一遍，再把它们的能力彼此融合，最终沉淀出一套属于自己、能扛住真实流量的组件库。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
