---
title: "Elasticsearch SpringBoot Starter：把 ORM 思路迁移到 ES"
published: 2023-12-10
description: "基于 x-pack-sql-jdbc 复用 ORM 与 Starter 设计，实现 ES 自动配置、Mapper 扫描及查询验证。"
tags: ["框架", "SpringBoot", "搜索引擎", "自动配置", "ORM"]
category: "框架"
draft: false
---
## 引言：共性抽取是中间件的起点

经历的场景越多，对同类问题的解决速度往往越快。原因不在于记住更多代码，而在于能更快识别出：许多系统、组件和模块的实现，差异集中在渠道、参数和类型，核心流程却高度相似。中间件的价值，正是把这些反复出现的通用逻辑抽出来，做成可复用的能力。

数据库访问如此，Elasticsearch 访问同样如此。本章把此前 ORM 与 SpringBoot Starter 的实现思路横向迁移到 Elasticsearch：借助 x-pack-sql-jdbc，将 ES 查询包装成类似 MyBatis 的使用方式，让业务侧通过 Dao 接口和 Mapper XML 操作 ES。重点不是重新发明一套框架，而是复用已经验证过的架构骨架。

## 需求背景与方案设计

在数据库 ORM 章节，我们自研了 ORM SpringBoot Starter，用来统一系统中的数据库使用方式。换到 Elasticsearch 场景，变化主要是把数据库连接替换为 x-pack-sql-jdbc，把 JDBC 驱动差异交给基础组件屏蔽，ORM 层的抽象仍然可以沿用。

目标很明确：业务工程引入 Starter 后，能够像使用 MyBatis 一样定义 Dao 接口、编写 Mapper XML，并由 Starter 完成连接建立、Mapper 扫描、SqlSession 工厂创建和 Bean 装配。

![图 01](/images/juejin/framework/juejin-springboot-middleware-11-elasticsearch-springboot-starter-orm-01.png)

图 11-1 展示了整体分层。最左侧的数据库替换为 Elasticsearch，所有查询最终落到 ES；ES-ORM 是在 x-pack-sql-jdbc 之上实现的类似 MyBatis 的组件；ES-ORM-Spring 对应 MyBatis-Spring，负责把 Mapper 接口代理成 Spring Bean；最外层则是 SpringBoot Starter 自动配置。屏蔽掉 JDBC 差异后，Starter 部分与数据库 ORM Starter 的实现路径基本一致。

## 技术实现

### 工程结构与模块职责

```text
es-ibatis-spring-boot-starter
└── src/main/java/cn.bugstack.middleware.mybatis.boot
    ├── autoconfigure
    │   ├── MybatisAutoConfiguration.java
    │   └── MybatisProperties.java
    ├── mybatis
    │   ├── Configuration.java / DefaultSqlSession.java / DefaultSqlSessionFactory.java
    │   ├── Resources.java / SqlSession.java / SqlSessionFactory.java
    │   └── SqlSessionFactoryBuilder.java / XNode.java
    └── spring
        ├── MapperFactoryBean.java
        └── MapperScannerConfigurer.java / SimpleMetadataReader.java
resources/META-INF/spring.factories
test: dao/IUserDao.java, po/User.java, ESApiTest/ESIBatisTest/ESJDBCTest
```

工程源码可参考：https://gitcode.net/MiddlewareDesign/es-ibatis-spring-boot-starter 。

![图 02](/images/juejin/framework/juejin-springboot-middleware-11-elasticsearch-springboot-starter-orm-02.png)

类关系可以分成三块理解：autoconfigure 负责读取自定义配置，并把 mybatis、spring 中的 Bean 加载启动；mybatis 复用 ORM 核心代码，主要调整 `SqlSessionFactoryBuilder` 以适配 yml 配置方式；spring 复用 Mapper 扫描与代理能力，主要变化是 `MapperScannerConfigurer` 在通过 `addGenericArgumentValue` 定义 Bean 信息时，传入的 MapperFactoryBean 泛型参数需要适配当前实现。

### SqlSessionFactoryBuilder：从入参注入配置

```java
public class SqlSessionFactoryBuilder {
    public DefaultSqlSessionFactory build(ESIBatisProperties esiBatisProperties) throws Exception {
        Configuration configuration = new Configuration();
        configuration.setConnection(connection(esiBatisProperties));
        configuration.setMapperElement(mapperElement(esiBatisProperties.getMappers()));
        return new DefaultSqlSessionFactory(configuration);
    }

    private Connection connection(ESIBatisProperties esiBatisProperties) {
        try {
            // 通过 x-pack-sql-jdbc 地址建立连接
            return DriverManager.getConnection(esiBatisProperties.getAddress(), new Properties());
        } catch (SQLException e) {
            e.printStackTrace();
        }
        return null;
    }
}
```

`build` 的入参改为 ES 配置对象，用于初始化连接和解析配置；`connection` 根据 address 建立 x-pack-sql-jdbc 连接；`mapperElement` 解析 mappers 对应的 XML。最终返回 `DefaultSqlSessionFactory`。这里的装配方式与 `mybatis-spring-boot-starter` 略有差异，并不是唯一或最佳方案，主要展示另一种处理思路，便于以后面对不同场景时灵活选择。

### MapperFactoryBean：注解注入工厂

```java
public class MapperFactoryBean<T> implements FactoryBean<T> {
    @Resource
    protected SqlSessionFactory sqlSessionFactory;

    private Class<T> mapperInterface;

    public MapperFactoryBean(Class<T> mapperInterface) {
        this.mapperInterface = mapperInterface;
    }

    // 代理创建逻辑与 mybatis-spring 基本一致
}
```

变化不大：`sqlSessionFactory` 由入参方式改为 `@Resource` 注入，`mapperInterface` 由扫描器传入。其余代理创建逻辑与 mybatis-spring 保持一致，可对照源码理解 Mapper 接口如何被转换为可注入的 Bean。

### 自动配置：属性、工厂与扫描注册

```java
@ConfigurationProperties(prefix = ESIBatisProperties.MYBATIS_PREFIX)
public class ESIBatisProperties {
    public static final String MYBATIS_PREFIX = "es-ibatis";

    private String address;      // jdbc:es://http://127.0.0.1:9200
    private String basePackage;  // DAO 扫描包
    private String mappers;      // mapper/User_Mapper.xml
    // getter/setter
}
```

`@ConfigurationProperties` 会把前缀为 `es-ibatis` 的配置绑定到对象。需要注意，自定义配置中的驼峰属性在 yml 中应写成中横线形式，例如 `basePackage` 对应 `base-package`。示例中的 `basePackage` 和 `mappers` 都是单值，后续可扩展为集合和通配符扫描，这是可继续优化的方向。

自动配置类的核心结构如下：

```java
@Configuration
@ConditionalOnClass({SqlSessionFactory.class})
@EnableConfigurationProperties(ESIBatisProperties.class)
public class EsIBatisAutoConfiguration implements InitializingBean {
    @Resource
    private ESIBatisProperties esiBatisProperties;

    @Bean(name = "esSqlSessionFactory")
    @ConditionalOnMissingBean
    public SqlSessionFactory sqlSessionFactory() throws Exception {
        return new SqlSessionFactoryBuilder().build(esiBatisProperties);
    }

    public static class AutoConfiguredMapperScannerRegistrar
            implements EnvironmentAware, ImportBeanDefinitionRegistrar {
        private String basePackage;

        @Override
        public void registerBeanDefinitions(AnnotationMetadata metadata, BeanDefinitionRegistry registry) {
            BeanDefinitionBuilder builder =
                    BeanDefinitionBuilder.genericBeanDefinition(MapperScannerConfigurer.class);
            builder.addPropertyValue("basePackage", basePackage);
            registry.registerBeanDefinition(MapperScannerConfigurer.class.getName(), builder.getBeanDefinition());
        }

        @Override
        public void setEnvironment(Environment environment) {
            // Bean 定义注册早于 Bean 实例化，需要提前从 Environment 读取配置
            this.basePackage = environment.getProperty("es-ibatis.base-package");
        }
    }

    @Configuration
    @Import(AutoConfiguredMapperScannerRegistrar.class)
    @ConditionalOnMissingBean({MapperFactoryBean.class, MapperScannerConfigurer.class})
    public static class MapperScannerRegistrarNotFoundConfiguration implements InitializingBean {
        @Override public void afterPropertiesSet() { }
    }

    @Override public void afterPropertiesSet() { }
}
```

这段代码表面较长，核心其实只有两件事：实例化 `sqlSessionFactory` 工厂 Bean，以及把 Mapper 扫描器的 Bean 定义注册进 Spring 容器。`@EnableConfigurationProperties(ESIBatisProperties.class)` 用于引入配置；`@ConditionalOnMissingBean` 允许业务工程覆盖默认工厂。内部类 `AutoConfiguredMapperScannerRegistrar` 实现了 `ImportBeanDefinitionRegistrar`，负责注册 `MapperScannerConfigurer`。由于 Bean 定义注册早于 Bean 实例化，这里通过 `EnvironmentAware` 提前读取 `es-ibatis.base-package`，不能依赖普通注入。`MapperScannerRegistrarNotFoundConfiguration` 则通过 `@Import` 启动扫描注册器，并只在没有用户自定义的 `MapperFactoryBean`、`MapperScannerConfigurer` 时生效。

### spring.factories 暴露自动配置

```text
org.springframework.boot.autoconfigure.EnableAutoConfiguration=cn.bugstack.middleware.es.autoconfigure.EsIBatisAutoConfiguration
```

`@EnableAutoConfiguration` 会从 classpath 中搜索所有 `META-INF/spring.factories`，并加载 `org.springframework.boot.autoconfigure.EnableAutoConfiguration` 键下配置的自动配置类。业务工程引入 Starter 依赖后，即可触发 ES 连接建立、Mapper 扫描和代理 Bean 装配。

## 测试验证

测试工程包含 `ApiTestApplication`、`IUserDao`、`User`、`application.yml` 与 `User_Mapper.xml`，Maven 中引入已经开发好的中间件依赖：

```xml
<dependency>
    <groupId>cn.bugstack.middleware</groupId>
    <artifactId>es-ibatis-spring-boot-starter</artifactId>
    <version>1.0.0-SNAPSHOT</version>
</dependency>
```

配置如下：

```yaml
server:
  port: 8081

es-ibatis:
  address: jdbc:es://http://127.0.0.1:9200
  base-package: cn.bugstack.middleware.test.infrastructure.dao
  mappers: mapper/User_Mapper.xml
```

这里再次体现自定义配置的命名转换：Java 属性 `basePackage` 在 yml 中写作 `base-package`。Mapper 中提供一个查询 ES 的方法，还可以继续新增其他方法，或在 ORM 插件中扩展能力：

```xml
<select id="queryUserInfoById" parameterType="java.lang.Long"
        resultType="cn.bugstack.middleware.test.infrastructure.po.User">
    SELECT id, userId, userNickName, userHead, userPassword
    FROM user
    WHERE id = #{id}
</select>
```

测试用例：

```java
@Test
public void test_queryUserInfoById() {
    User user = userDao.queryUserInfoById(1L);
    logger.info("测试结果：{}", JSON.toJSONString(user));
}
```

运行后，日志中会出现 MapperFactoryBean 的代理提示，表示本次查询由 ES-IBatis 代理执行，方法名为 `queryUserInfoById`；返回对象中可以看到 id 为 1、userId 为 184172133、userNickName 为小傅哥、userPassword 为 123456、userHead 为 01_50。这说明自研的 Elasticsearch SpringBoot Starter 已经可以正常完成查询。调试源码时会发现，其实现与 ORM SpringBoot Starter 高度一致。

## 结语

屏蔽 JDBC 差异后，ES Starter 与 ORM Starter 在方案设计和代码实现上几乎同构。这说明中间件设计具有很强的横向迁移性：把数据服务抽象成 ORM 包装后，连接地址、驱动和参数会变化，核心骨架却可以复用。经历数据库、Elasticsearch 的 ORM、ORM-Spring、ORM-SpringBoot-Starter 一整条实现链路后，对这类组件的认知会更加完整。建议熟读源码并尝试实现自己的 ORM；技术方案需要亲手验证，摸清一种方案后，同类技术的解决思路往往可以迁移。对于 Elasticsearch 的 JDBC 接入方式，也可以继续探索其他实现路径。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
