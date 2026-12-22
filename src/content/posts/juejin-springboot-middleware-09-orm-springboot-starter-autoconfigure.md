---
title: "从自研 ORM 到 Starter：手写一个 MyBatis 风格的 SpringBoot 自动配置组件"
published: 2023-11-03
description: "从自研 ORM 出发，讲解 ORM SpringBoot Starter 的自动配置、yml 配置绑定与 Bean 扫描注册流程，并完成查询验证。"
tags: ["框架", "SpringBoot", "Starter", "自动配置", "ORM"]
category: "框架"
draft: false
---
## 一、把“不知道”变成“知道”

做中间件开发时，真正卡住人的往往不是复杂算法，而是那些没人提前告诉你的约定。你可能会问：`开发一个中间件你会遇到什么样的技术障碍？` 多数情况下的答案是——难点不在实现有多深，而在没人告诉你框架长什么样：配置从哪里读、注解如何被扫描、Bean 怎么在合适的时机注册进容器。这类知识本身并不难，它只是一组规范、一套约定，但你若没动手做过“把非业务逻辑抽成组件”这件事，很可能根本想不到要去找它。

这类资料也比业务开发少得多。业务问题一搜一大把，中间件开发却常常只有官方源码可看。所以当既没有成长土壤、又找不到系统教程时，读同类项目的源码就是最靠谱的路径——比如本章就会被反复对照的 `mybatis-spring-boot-starter`，其源码在 [https://github.com/mybatis/spring-boot-starter](https://github.com/mybatis/spring-boot-starter)。

## 二、目标与方案设计

前两章我们已经完成两件事：一是自研了一个能解析 XML 映射文件、执行 SQL 并做结果映射的 ORM 框架；二是让它与 Spring 结合，像 `mybatis-spring` 那样通过扫描 DAO 接口生成代理对象。现在要做第三步：把这两层能力包装成一个 SpringBoot Starter，用法对齐 `mybatis-spring-boot-starter`。

Starter 的核心是 `AutoConfiguration`：由它读取 yml/properties 中的配置，扫描并注册 Mapper 对应的 Bean，同时按需初始化框架的启动对象。整体设计如图 9-1。

![图 01](/images/juejin/framework/juejin-springboot-middleware-09-orm-springboot-starter-autoconfigure-01.png)

从图里可以看出两层关系：

- 左侧是我们已经完成的 ORM 与 mybatis-spring，属于“可复用底座”；右侧是本次新增的 SpringBoot Starter，负责装配与启动。
- Starter 与直接用 `mybatis-spring` 最大的差别就在“配置加载方式”和“启动时机”，因此必须回头修改底座中的扫描接口与 Bean 注册代码，让它们适应 yml 配置驱动的启动流程。
- 为了避免知识割裂，本章把自研的 ORM 与 mybatis-spring 代码一并整合进 `mybatis-spring-boot-starter` 这一个工程；而官方 starter 是通过依赖另外两个组件实现同样功能的，读官方源码时可以留意这一点差异。

## 三、工程结构与模块职责

```java
mybatis-spring-boot-starter
└── src
    └── main
        └── java
            ├── cn.bugstack.middleware.mybatis.boot
            │  ├── autoconfigure
            │  │   ├── MybatisAutoConfiguration.java   // 自动配置入口
            │  │   └── MybatisProperties.java          // yml 配置绑定
            │  ├── mybatis                              // 自研 ORM 内核
            │  │   ├── Configuration.java
            │  │   ├── DefaultSqlSession.java
            │  │   ├── DefaultSqlSessionFactory.java
            │  │   ├── SqlSession.java
            │  │   ├── SqlSessionFactory.java
            │  │   ├── SqlSessionFactoryBuilder.java
            │  │   └── XNode.java
            │  └── spring                               // 与 Spring 的整合层
            │      ├── MapperFactoryBean.java
            │      ├── MapperScannerConfigurer.java
            │      └── SimpleMetadataReader.java 
            └── resources
                └── META-INF 
                    └── spring.factories
```

工程源码可参考：[https://gitcode.net/MiddlewareDesign/mybatis-spring-boot-starter](https://gitcode.net/MiddlewareDesign/mybatis-spring-boot-starter)。三个包的关系如图 9-2。

![图 02](/images/juejin/framework/juejin-springboot-middleware-09-orm-springboot-starter-autoconfigure-02.png)

各包职责可以这样记：

| 包 | 职责 | 相对前两章的变化 |
| --- | --- | --- |
| autoconfigure | 读取自定义配置，装配 ORM 与 Spring 层 Bean，并触发扫描 | 全新 |
| mybatis | ORM 内核，解析 XML、执行 SQL、映射结果 | 仅 `SqlSessionFactoryBuilder` 适配 yml 配置 |
| spring | Mapper 扫描与代理创建 | `MapperScannerConfigurer` 的 `addGenericArgumentValue` 入参变更 |

## 四、关键改造点

### 1. SqlSessionFactoryBuilder：扫描路径交给 Spring 的资源解析器

```java
public class SqlSessionFactoryBuilder {

    public DefaultSqlSessionFactory build(Connection connection, String packageSearchPath) throws Exception {
        Configuration configuration = new Configuration();
        configuration.setConnection(connection);            // 连接由外部（Starter）提供
        // 读取配置：packageSearchPath 形如 classpath*:mapper/*.xml
        ResourcePatternResolver resourcePatternResolver = new PathMatchingResourcePatternResolver();
        Resource[] resources = resourcePatternResolver.getResources(packageSearchPath);
        List<Element> list = new ArrayList<>(resources.length);
        for (Resource resource : resources) {
            Document document = new SAXReader().read(new InputSource(new InputStreamReader(resource.getInputStream())));
            list.add(document.getRootElement());
        }
        configuration.setMapperElement(mapperElement(list));     // 逐个解析 <select> 等标签
        return new DefaultSqlSessionFactory(configuration);
    }

    // ...
}
```

这个类原来的职责就是构建元素、解析配置、连接数据库、解析 SQL。本次只改了入参与资源加载方式：

- `build` 的两个入参变成数据库连接 `Connection` 和扫描路径 `packageSearchPath`，连接由 Starter 侧的 Bean 提供。
- `packageSearchPath` 取的就是 yml 中的 `classpath*:mapper/*.xml`，交由 Spring 的 `ResourcePatternResolver` 统一解析，拿到 `InputStream` 后进入原有流程。
- 从工程角度说，这段代码完全可以作为独立 jar 被依赖引入；这里直接复制进来，只是为了降低读者同时对照多个仓库的成本。

### 2. MapperFactoryBean：把 SqlSessionFactory 从构造入参改成注解注入

```java
public class MapperFactoryBean<T> implements FactoryBean<T> {

    private Logger logger = LoggerFactory.getLogger(MapperFactoryBean.class);

    private Class<T> mapperInterface;
    @Resource
    private SqlSessionFactory sqlSessionFactory;   // 改为容器注入，避免构造期拿到 null

    public MapperFactoryBean(Class<T> mapperInterface) {
        this.mapperInterface = mapperInterface;
    }

    // ...
}
```

改动看似只有一行，原因却值得说清楚：Starter 的加载流程里，Mask/DAO 接口的 Bean 定义是**先注册、后实例化**的。扫描阶段如果仍沿用“构造函数传入 `sqlSessionFactory`”的写法，彼时工厂 Bean 尚未创建，只能传进去一个 `null`。把它交给 `@Resource`，实例化阶段由容器回填，问题即解。

### 3. MybatisProperties：用前缀把 yml 绑定成对象

```java
@ConfigurationProperties(prefix = MybatisProperties.MYBATIS_PREFIX)
public class MybatisProperties {

    public static final String MYBATIS_PREFIX = "mybatis.datasource";

    private String driver;              // com.mysql.jdbc.Driver
    private String url;                 // jdbc:mysql://127.0.0.1:3306/bugstack?useUnicode=true
    private String username;            // root
    private String password;            // 123456
    private String mapperLocations;    // classpath*:mapper/*.xml
    private String baseDaoPackage;      // 待扫描的 DAO 接口包路径
    
    //...get/set
}
```

`@ConfigurationProperties` 指定前缀后，yml 中同前缀的键就能自动映射到字段，用起来和在业务项目里使用 MyBatis 时几乎一致。注意命名约定：驼峰字段在配置文件里写成中横线形式，`mapperLocations` 对应 `mapper-locations`，`baseDaoPackage` 对应 `base-dao-package`。

### 4. MybatisAutoConfiguration：装配与扫描

```java
@Configuration
@ConditionalOnClass({SqlSessionFactory.class})
@EnableConfigurationProperties(MybatisProperties.class)   // 引入配置绑定类，否则取不到值
public class MybatisAutoConfiguration implements InitializingBean {

    @Bean
    @ConditionalOnMissingBean
    public SqlSessionFactory sqlSessionFactory(Connection connection, MybatisProperties mybatisProperties) throws Exception {
        return new SqlSessionFactoryBuilder().build(connection, mybatisProperties.getMapperLocations());
    }

    @Bean
    @ConditionalOnMissingBean
    public Connection connection(MybatisProperties mybatisProperties) {
        try {
            Class.forName(mybatisProperties.getDriver());
            return DriverManager.getConnection(mybatisProperties.getUrl(), mybatisProperties.getUsername(), mybatisProperties.getPassword());
        } catch (ClassNotFoundException | SQLException e) {
            e.printStackTrace();
        }
        return null;
    }

    public static class AutoConfiguredMapperScannerRegistrar implements EnvironmentAware, ImportBeanDefinitionRegistrar {

        private String basePackage;

        @Override
        public void registerBeanDefinitions(AnnotationMetadata importingClassMetadata, BeanDefinitionRegistry registry) {
            BeanDefinitionBuilder builder = BeanDefinitionBuilder.genericBeanDefinition(MapperScannerConfigurer.class);
            builder.addPropertyValue("basePackage", basePackage);
            registry.registerBeanDefinition(MapperScannerConfigurer.class.getName(), builder.getBeanDefinition());
        }

        @Override
        public void setEnvironment(Environment environment) {
            // Bean 定义注册早于实例化，此时只能靠 Environment 直接读配置
            this.basePackage = environment.getProperty("mybatis.datasource.base-dao-package");
        }
    }

    @org.springframework.context.annotation.Configuration
    @Import(AutoConfiguredMapperScannerRegistrar.class)
    @ConditionalOnMissingBean({MapperFactoryBean.class, MapperScannerConfigurer.class})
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

代码看着长，本质只做了三件事：造连接、造工厂、把扫描器注册进容器。逐条拆开看：

- `@EnableConfigurationProperties(MybatisProperties.class)` 必须加上，否则配置类不会成为可注入的 Bean，取了也拿不到值。
- `connection(...)` 把数据库连接的创建从 `SqlSessionFactoryBuilder` 提出来单独做成 Bean，这与官方 starter 的思路一致，好处是后续要换成 Druid、HikariCP 之类的连接池时，只需替换这一个 Bean。
- `sqlSessionFactory(...)` 接收连接与配置两个入参，完成映射文件解析与工厂构建。
- 内部类 `AutoConfiguredMapperScannerRegistrar` 解决“注册早于实例化”的时序问题：它同时实现 `EnvironmentAware` 和 `ImportBeanDefinitionRegistrar`，先通过 `Environment` 直接读取 `mybatis.datasource.base-dao-package`，再据此构造 `MapperScannerConfigurer` 的 Bean 定义。
- `MapperScannerRegistrarNotFoundConfiguration` 上的 `@Import` 才是真正的开关：把上面的 Registrar 引进来，Spring 处理该配置类时即触发 Bean 定义的注册；`@ConditionalOnMissingBean` 则保证容器里已存在同类组件时不再重复注册，为使用者留出自定义装配的口子。

### 5. spring.factories：让自动配置被发现

```properties
org.springframework.boot.autoconfigure.EnableAutoConfiguration=cn.bugstack.middleware.mybatis.boot.autoconfigure.MybatisAutoConfiguration
```

`@EnableAutoConfiguration` 会扫描 classpath 下所有 `META-INF/spring.factories`，把 `org.springframework.boot.autoconfigure.EnableAutoConfiguration` 键下的类加载进容器。这一行配置，就是把“用户引入依赖”与“框架自动生效”连接起来的关键。

## 五、验证：跑通一次查询

### 1. 测试工程与依赖

```java
mybatis-spring-boot-starter-test
└── src
    ├── main
    │  └── java
    │      ├── cn.bugstack.middleware.test 
    │      │   ├── infrastructure
    │      │   │   ├── dao 
    │      │   │   │   └── IUserDao.java
    │      │   │   └── po
    │      │   │       └── User.java
    │      │   ├── interfaces
    │      │   │   └── UserController.java
    │      │   └── ApiTestApplication.java
    │      └── resources 
    │          └── mapper
    │          │   └── User_Mapper.xml
    │          └── application.yml
    └── test
        └── java
            ├── cn.bugstack.middleware.test
            └── ApiTest.java
```

测试工程源码：[https://codechina.csdn.net/MiddlewareDesign/mybatis-spring-boot-starter-test](https://codechina.csdn.net/MiddlewareDesign/mybatis-spring-boot-starter-test)。它是一个最小可运行的 SpringBoot 应用，只包含启动类、DAO 接口、映射文件与配置文件。Maven 中引入刚刚发布的中间件即可：

```xml
<!-- mybatis-spring-boot-starter -->
<dependency>
    <groupId>cn.bugstack.middleware</groupId>
    <artifactId>mybatis-spring-boot-starter</artifactId>
    <version>1.0.0-SNAPSHOT</version>
</dependency>
```

### 2. 库表与初始数据

```sql
create database `bugstack`;

CREATE TABLE
    USER
    (
        id bigint NOT NULL AUTO_INCREMENT COMMENT '自增ID',
        userId VARCHAR(9) COMMENT '用户ID',
        userNickName VARCHAR(32) COMMENT '用户昵称',
        userHead VARCHAR(16) COMMENT '用户头像',
        userPassword VARCHAR(64) COMMENT '用户密码',
        createTime DATETIME COMMENT '创建时间',
        updateTime DATETIME COMMENT '更新时间',
        PRIMARY KEY (id)
    )
    ENGINE=InnoDB DEFAULT CHARSET=utf8;

insert into user (id, userId, userNickName, userHead, userPassword, createTime, updateTime) values (1, '184172133', '小傅哥', '01_50', '123456', '2021-02-15 00:00:00', '2021-02-15 00:00:00');
insert into user (id, userId, userNickName, userHead, userPassword, createTime, updateTime) values (2, '980765512', '铁锤', '02_50', '123456', '2021-02-15 00:00:00', '2021-02-15 00:00:00');
insert into user (id, userId, userNickName, userHead, userPassword, createTime, updateTime) values (3, '796542178', '团团', '03_50', '123456', '2021-02-15 00:00:00', '2021-02-15 00:00:00');
```

### 3. 映射对象与 DAO

```java
public class User {
    private Long id;
    private String userId;          // 用户ID
    private String userNickName;    // 昵称
    private String userHead;        // 头像
    private String userPassword;    // 密码
    private Date createTime;        // 创建时间
    private Date updateTime;        // 更新时间
   
    // ... get/set
}

public interface IUserDao {
     User queryUserInfoById(Long id);
}
```

两者都很朴素，只描述库表字段和方法签名。想测别的能力，继续加方法或其他映射类即可，写法和使用 MyBatis 时一样。

### 4. 配置文件与映射文件

```yaml
server:
  port: 8081

mybatis:
  datasource:
    driver: com.mysql.jdbc.Driver
    url: jdbc:mysql://127.0.0.1:3306/bugstack?useUnicode=true
    username: root
    password: 123456
    mapper-locations: classpath*:mapper/*.xml
    base-dao-package: cn.bugstack.middleware.test.infrastructure.dao
```

注意 yml 里的键必须与 `MybatisProperties` 前缀加字段一致，并且驼峰属性要写成中横线形式。

```xml
<select id="queryUserInfoById" parameterType="java.lang.Long" resultType="cn.bugstack.middleware.test.infrastructure.po.User">
    SELECT id, userId, userNickName, userHead, userPassword, createTime
    FROM user
    where id = #{id}
</select>
```

### 5. 执行结果

```java
@Test
public void test_queryUserInfoById() {
    User user = userDao.queryUserInfoById(1L);
    logger.info("测试结果：{}", JSON.toJSONString(user));
}
```

```java
22:00:41.962  INFO 29984 --- [           main] cn.bugstack.middleware.test.ApiTest      : Started ApiTest in 2.485 seconds (JVM running for 3.608)
22:00:42.188  INFO 29984 --- [           main] c.b.m.m.boot.spring.MapperFactoryBean    : 你被代理了，执行SQL操作！queryUserInfoById
22:00:42.272  INFO 29984 --- [           main] cn.bugstack.middleware.test.ApiTest      : 测试结果：{"createTime":1577808000000,"id":1,"userHead":"01_50","userId":"184172133","userNickName":"小傅哥","userPassword":"123456"}
22:00:42.280  INFO 29984 --- [extShutdownHook] o.s.s.concurrent.ThreadPoolTaskExecutor  : Shutting down ExecutorService 'applicationTaskExecutor'

Process finished with exit code 0
```

日志里先出现 `Started ApiTest`，随后出现 `MapperFactoryBean` 打印的代理提示，最后打印出查询结果，说明自动配置、扫描注册、代理执行三个环节均已生效。建议在调试模式下逐环节运行一遍，观察 Bean 定义注册与实例化的先后关系。

## 六、小结

本章要记住的知识点集中在四处：`AutoConfiguration` 的加载与初始化顺序、自定义配置前缀的读取方式、Bean 的注入与创建方式，以及 Starter 的整体框架形态。值得强调的是，这里展示的是主干流程，像异常处理、特殊场景、不同 SQL 类型等支线仍需自行补全；补全的过程并不复杂，但对学习而言恰恰很有价值。中间件的意义在于让重复、繁杂的能力变成可复用的一层，只有真正动手做出来，再在同类服务中复用，才能把技术收益真正落到业务问题上。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
