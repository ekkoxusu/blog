---
title: "自研 ORM 接入 Spring：扫描、代理与 Bean 注册的完整链路"
published: 2023-10-16
description: "拆解 ORM 与 Spring 的整合链路：扫描 DAO 接口、用 FactoryBean 生成代理并注册进容器，让无实现类的接口也能被注入执行。"
tags: ["框架", "SpringBoot", "Spring", "ORM", "MyBatis"]
category: "框架"
draft: false
---
## 为什么要做框架源码的技术迁移

多数 Java 工程师在脱离 CRUD 阶段之后，都会去翻 MyBatis、Spring 的源码，但常常伴随一个疑问：这些代码读完了，到底能落在自己业务的哪个位置？答案是能落，前提是把源码当成「设计方法的样本库」，而不是「面试题集」。Spring 里最值得迁移的一件事，就是它把对象的生命周期与依赖装配从业务代码中剥离出去——只要你的某个能力对象能被定义成一个 Bean，业务方就只需注入，而不用关心它是怎么造出来的。

本文沿着这个思路，把前面实现出来的自研 ORM 框架接进 Spring 容器：让 DAO 这种只有接口、没有实现类的对象，也能被业务系统直接注入使用。

## 需求背景

MyBatis-Spring 官方对它的定位是：把 MyBatis 无缝整合进 Spring，让 MyBatis 参与到 Spring 的事务管理中，负责创建 mapper 对象和 SqlSession 并注入到 Bean 里，同时把 MyBatis 的异常翻译成 Spring 的 DataAccessException。最终的效果是，应用代码既不依赖 MyBatis，也不依赖 Spring 持久层的实现细节。

我们的目标与之相同，只是把范围收敛到最小可用集合：不自造事务、不引入异常体系，只解决三件事——工厂对象由谁创建、DAO 接口由谁扫描、接口调用怎样落到 SQL 上。用最直接的方式把主干跑通，反而更容易看清整合的骨架。

## 方案设计

没有实现类的 DAO 接口，最终只能靠动态代理来落地执行。代理对象内部需要持有 SqlSessionFactory，把接口方法翻译成一次 SqlSession 调用。既然代理对象要交给业务注入，它自己就必须先成为一个 Bean——于是问题变成：**如何在 Spring 容器启动期，把一批扫描出来的接口批量注册成代理 Bean**。

![图 01](/images/juejin/framework/juejin-springboot-middleware-08-orm-spring-factorybean-proxy-01.png)

整条链路上的关键动作其实只有三个：

1. 扫描：按包路径找到 DAO 接口对应的 `.class` 资源；
2. 代理：为每个接口生成一个工厂 Bean，它对外交付的是 JDK 动态代理对象；
3. 注册：把这些 BeanDefinition 写入 BeanDefinitionRegistry，其余工作交给容器。

这三步完成后，再由 `SqlSessionFactoryBuilder` 接上 ORM 框架原有的解析流程。

## 核心类与工程结构

工程中与整合相关的类只有四个，其余都是测试用的 DAO、PO、Mapper XML 与配置文件：

```java
mybatis-spring
└── src/main/java/cn/bugstack/middleware/mybatis/spring
    ├── SqlSessionFactoryBean.java      // 托管 SqlSessionFactory 的工厂 Bean
    ├── MapperScannerConfigurer.java    // 扫描 DAO 并注册 BeanDefinition
    ├── MapperFactoryBean.java          // 为单个 DAO 接口生成代理对象
    └── SimpleMetadataReader.java       // 读取 class 元信息，供 BeanDefinition 使用
```

类关系如图 8-2 所示，责任边界非常清晰：`MapperScannerConfigurer` 负责发现与注册，`MapperFactoryBean` 负责代理，`SqlSessionFactoryBean` 负责把 ORM 的核心工厂类交给容器。

![图 02](/images/juejin/framework/juejin-springboot-middleware-08-orm-spring-factorybean-proxy-02.png)

## SqlSessionFactoryBean：把 ORM 核心交给容器

这个类同时实现了 `FactoryBean` 与 `InitializingBean`，两个接口各司其职：

```java
public class SqlSessionFactoryBean implements FactoryBean<SqlSessionFactory>, InitializingBean {

    private String resource;                       // mybatis-config 配置文件路径
    private SqlSessionFactory sqlSessionFactory;

    @Override
    public void afterPropertiesSet() throws Exception {
        // 属性装配完成后触发，此时读取 XML 并构建 SqlSessionFactory
        try (Reader reader = Resources.getResourceAsReader(resource)) {
            this.sqlSessionFactory = new SqlSessionFactoryBuilder().build(reader);
        }
    }

    @Override
    public SqlSessionFactory getObject() {
        return sqlSessionFactory;                  // 容器真正拿到的对象
    }

    @Override
    public Class<?> getObjectType() {
        return sqlSessionFactory.getClass();
    }

    @Override
    public boolean isSingleton() {
        return true;                               // 单例，避免重复解析 XML
    }

    public void setResource(String resource) {
        this.resource = resource;
    }
}
```

`InitializingBean` 的意义在于，把 XML 解析、连接池初始化、Mapper 注册这类重活放进容器回调里完成，而不是散落在业务代码中；`FactoryBean` 则让容器对外暴露的类型是 `SqlSessionFactory`，内部却持有一个工厂对象。这是 Spring 集成第三方框架时最常用的手法。

## MapperScannerConfigurer：批量注册代理 Bean

它实现了 `BeanDefinitionRegistryPostProcessor`，因此能在容器启动早期拿到 `BeanDefinitionRegistry`，此时修改 Bean 定义的成本最低。

核心步骤如下：

1. 根据 basePackage 拼出 classpath 通配路径，用 `PathMatchingResourcePatternResolver` 拿到资源数组；
2. 遍历每个资源，用 `SimpleMetadataReader` 读取类元信息，构造 `ScannedGenericBeanDefinition`；
3. 把 Bean 的 class 显式指定为 `MapperFactoryBean`，并通过构造参数传入「接口类型 + sqlSessionFactory」；
4. 用 `Introspector.decapitalize` 生成 beanName，注册到 registry 中。

```java
@Override
public void postProcessBeanDefinitionRegistry(BeanDefinitionRegistry registry) {
    // 例：classpath*:cn/bugstack/demo/dao/**/*.class
    String packageSearchPath = "classpath*:" + basePackage.replace('.', '/') + "/**/*.class";
    ResourcePatternResolver resolver = new PathMatchingResourcePatternResolver();

    for (Resource resource : resolver.getResources(packageSearchPath)) {
        MetadataReader metadataReader = new SimpleMetadataReader(resource, ClassUtils.getDefaultClassLoader());
        ScannedGenericBeanDefinition beanDefinition = new ScannedGenericBeanDefinition(metadataReader);

        // 短类名首字母小写作为 beanName，例如 IUserDao -> IUserDao
        String beanName = Introspector.decapitalize(ClassUtils.getShortName(beanDefinition.getBeanClassName()));
        beanDefinition.setResource(resource);
        beanDefinition.setSource(resource);
        beanDefinition.setScope("singleton");
        // 构造参数：DAO 接口类型 + SqlSessionFactory，供 MapperFactoryBean 使用
        beanDefinition.getConstructorArgumentValues().addGenericArgumentValue(beanDefinition.getBeanClassName());
        beanDefinition.getConstructorArgumentValues().addGenericArgumentValue(sqlSessionFactory);
        // 关键一步：真正注册的 Bean 类型是代理工厂，而非接口本身
        beanDefinition.setBeanClass(MapperFactoryBean.class);

        BeanDefinitionHolder holder = new BeanDefinitionHolder(beanDefinition, beanName);
        registry.registerBeanDefinition(beanName, holder.getBeanDefinition());
    }
}
```

这里有两个容易被忽略的细节：一是 `setBeanClass` 被覆盖为 `MapperFactoryBean`，让容器在实例化阶段走工厂逻辑；二是构造参数必须在扫描阶段就填好，因为此时 `sqlSessionFactory` 已经由配置注入进来。

## MapperFactoryBean：接口调用的分发中心

这是整套整合的执行体。它为 DAO 接口生成 JDK 动态代理，把每次方法调用翻译成一次 SQL 执行：

```java
public class MapperFactoryBean<T> implements FactoryBean<T> {

    private final Class<T> mapperInterface;
    private final SqlSessionFactory sqlSessionFactory;

    public MapperFactoryBean(Class<T> mapperInterface, SqlSessionFactory sqlSessionFactory) {
        this.mapperInterface = mapperInterface;
        this.sqlSessionFactory = sqlSessionFactory;
    }

    @Override
    @SuppressWarnings("unchecked")
    public T getObject() {
        InvocationHandler handler = (proxy, method, args) -> {
            logger.info("你被代理了，执行SQL操作！{}", method.getName());
            try (SqlSession session = sqlSessionFactory.openSession()) {
                // statementId = 接口全限定名 + "." + 方法名，与 Mapper XML 的 id 对齐
                String statement = mapperInterface.getName() + "." + method.getName();
                return session.selectOne(statement, args[0]);
            } catch (Exception e) {
                e.printStackTrace();
                return method.getReturnType().newInstance();   // 简化处理，返回空对象
            }
        };
        return (T) Proxy.newProxyInstance(
                Thread.currentThread().getContextClassLoader(),
                new Class[]{mapperInterface}, handler);
    }

    @Override
    public Class<?> getObjectType() { return mapperInterface; }

    @Override
    public boolean isSingleton() { return true; }
}
```

几点说明：

- `getObject()` 返回的代理对象就是业务最终注入的 DAO，调用 `queryUserInfoById` 时会进入 InvocationHandler。
- statement 的拼接规则与 MyBatis 保持一致：`接口全限定名.方法名`，因此 Mapper XML 中的 `<select id="queryUserInfoById">` 能直接命中。
- 为让演示聚焦，这里只实现了查询分支；真实的 mybatis-spring 会按方法类型分别处理 select、insert、update、delete，并额外处理参数解析、结果映射与异常转换。
- 查询结果如何反射成 POJO，是上一章自研 ORM 的职责，这里只做衔接。

## 测试验证

### 准备库表与映射对象

在 `bugstack` 库中创建 `user` 表并初始化若干数据（字段包括 id、userId、userNickName、userHead、userPassword、createTime、updateTime），随后定义 `User` 类与 `IUserDao` 接口：

```java
public interface IUserDao {
    User queryUserInfoById(Long id);
}
```

### 配置文件

数据源与 Mapper 注册沿用 ORM 章节的 `mybatis-config-datasource.xml`；Mapper 文件里给出 `queryUserInfoById` 的查询语句，返回类型指向对应的 POJO。Spring 侧只需两个 Bean：

```xml
<!-- 把 ORM 的核心工厂交给 Spring 管理 -->
<bean id="sqlSessionFactory" class="cn.bugstack.middleware.mybatis.spring.SqlSessionFactoryBean">
    <property name="resource" value="mybatis-config-datasource.xml"/>
</bean>

<!-- 扫描 DAO 包，批量注册代理 Bean -->
<bean class="cn.bugstack.middleware.mybatis.spring.MapperScannerConfigurer">
    <property name="sqlSessionFactory" ref="sqlSessionFactory"/>
    <property name="basePackage" value="cn.bugstack.middleware.mybatis.spring.test.dao"/>
</bean>
```

### 运行结果

```java
BeanFactory beanFactory = new ClassPathXmlApplicationContext("spring-config.xml");
IUserDao userDao = beanFactory.getBean("IUserDao", IUserDao.class);
User user = userDao.queryUserInfoById(1L);
logger.info("测试结果：{}", JSON.toJSONString(user));
```

日志中可以看到代理拦截的提示与最终查询结果：

```
INFO MapperFactoryBean - 你被代理了，执行SQL操作！queryUserInfoById
INFO ApiTest - 测试结果：{"createTime":1577808000000,"id":1,"userHead":"01_50","userId":"184172133","userNickName":"小傅哥"}
```

接口没有任何实现类，却能从容器里取出并完成一次查询，说明扫描、代理、注册三段链路已经闭环。

## 小结

把技术迁移落到实现，只需抓住三个角色：`SqlSessionFactoryBean` 用两个生命周期接口把第三方框架的对象托管进容器；`MapperScannerConfigurer` 借助 `BeanDefinitionRegistryPostProcessor` 在启动期批量生产 Bean 定义；`MapperFactoryBean` 以 FactoryBean 加动态代理的组合，完成接口到 SQL 的分发。三者拼在一起，「没有实现类的接口如何做 CRUD」就有了标准答案。

源码阅读的价值也正在此处：把框架中被验证过的模式抽出来，复用到自己的中间件里，学习才算沉淀为能力。至此 ORM 部分的「MyBatis 核心」与「ORM-Spring 整合」已经走完，下一步就是把这份能力装进 Spring Boot 的 Starter，做到引入依赖即可使用。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
