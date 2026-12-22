---
title: "SpringBoot 数据库路由组件：多数据源自动装配到散列路由的完整实现"
published: 2024-01-15
description: "手写一个 SpringBoot 分库分表路由中间件：自动装配多数据源、用 AOP 拦截 DAO、以扰动函数计算库表下标并动态切换数据源，附完整代码与测试验证。"
tags: ["框架", "SpringBoot", "分库分表", "数据库路由", "动态数据源"]
category: "框架"
draft: false
---
## 一、从「改不完的 CRUD」说起

代码本质上是数学逻辑的一种落地形式。if、else 是分支判断，for 循环是迭代，条件判断是谓词运算——只是日常业务里不太容易遇到露骨的数学场景。分库分表路由恰好是个例外：它把「数据该落到哪张表」这个抽象问题，收敛成了一行哈希取模。

当然，也不能把所有实现都归因于「需求简单」。很多时候是开发者自身缺乏可扩展、易维护、高性能的实现方案落地能力，才让代码越写越像批量生成的 CRUD。

## 二、需求背景

数据库路由的诉求通常来自业务体量的增长：单库单表撑不住持续写入的数据规模和并发压力，于是必须分库分表。如果你在项目初期就规划了分库分表，可以直接选 ShardingSphere、MyCat 这类成熟组件；但如果项目启动时没有预留这类组件，或者现有组件与当前业务形态不匹配，那就需要自行实现一个路由组件。

这一篇就动手做出来，看看数据库路由究竟如何设计、如何编码。

## 三、方案设计

要在 SpringBoot 应用里落地数据库路由，核心只需回答两个问题：其一，多数据源如何按需创建、并在运行时动态切换；其二，路由键如何计算成具体的库和表。分库分表的最终目的是把数据均匀散列到各个库表中，减轻单库单表的事务压力。

![图 01](/images/juejin/framework/juejin-springboot-middleware-13-springboot-db-router-component-01.png)

上图是整个数据库路由设计的架构简图，包含三块内容：

- **数据库连接池配置**：分库分表需要按需创建多个数据源，并在这些数据源的集合中动态切换。
- **`AbstractRoutingDataSource`**：Spring 提供的抽象路由数据源，通过抽象方法 `determineCurrentLookupKey` 决定当前使用哪个数据源。
- **路由计算**：整个设计的核心。取出用于分库分表的字段，通过哈希计算加上扰动函数，尽可能让数据散列得更均匀。这里借用的是 HashMap 中的扰动函数思路。

## 四、技术实现

### 4.1 工程结构与类职责

```text
db-router-spring-boot-starter
└── src
    ├── main
    │   └── java
    │       └── cn.bugstack.middleware.db.router
    │           ├── annotation
    │           │   └── DBRouter.java
    │           ├── config
    │           │   └── DataSourceAutoConfig.java
    │           ├── dynamic
    │           │   └── DynamicDataSource.java
    │           ├── util
    │           │   └── PropertyUtil.java
    │           ├── DBContextHolder.java
    │           ├── DBRouterBase.java
    │           ├── DBRouterConfig.java
    │           └── DBRouterJoinPoint.java
    └── resources
        └── META-INF
            └── spring.factories
```

工程源码：<https://gitcode.net/MiddlewareDesign/db-router-spring-boot-starter>

![图 02](/images/juejin/framework/juejin-springboot-middleware-13-springboot-db-router-component-02.png)

类之间的关系如上图所示，各核心类的职责可以概括为：

| 类 | 职责 |
| --- | --- |
| `DBRouter` | 标注在需要路由的 DAO 方法上，既是切点，也是路由键字段的来源 |
| `DataSourceAutoConfig` | SpringBoot 自动装配入口，负责读取配置并创建多数据源 |
| `DynamicDataSource` | 继承 `AbstractRoutingDataSource`，按上下文中的键返回数据源 |
| `DBRouterJoinPoint` | 切面类，路由计算的全部逻辑都在这里 |
| `DBContextHolder` | 用 ThreadLocal 承载一次调用期间的路由结果 |
| `DBRouterBase` | 入参基类，提供表下标等字段，配合 SQL 中的动态表名 |

### 4.2 路由注解定义

```java
@Documented
@Retention(RetentionPolicy.RUNTIME)
@Target({ElementType.TYPE, ElementType.METHOD})
public @interface DBRouter {
    String key() default "";   // 入参中用于路由的字段名
}
```

注解有两个用途：一是给切面提供切点，二是让调用方声明用哪个字段参与路由计算。把它标在方法或类上都可以生效。

### 4.3 用 ThreadLocal 保存路由上下文

```java
public class DBContextHolder {

    private static final ThreadLocal<String> dbKey = new ThreadLocal<>();
    private static final ThreadLocal<String> tbKey = new ThreadLocal<>();

    // ... get/set/clear 方法
}
```

两个本地线程变量分别记录本次调用的分库结果与分表结果。之所以用 ThreadLocal，是因为路由结果只对当前线程的这一次数据库操作有效，用完必须清理，避免线程池复用导致路由结果串用。

### 4.4 动态数据源

```java
public class DynamicDataSource extends AbstractRoutingDataSource {

    @Override
    protected Object determineCurrentLookupKey() {
        // 从 ThreadLocal 中取出当前线程的路由结果，拼接成数据源名称
        return "db" + DBContextHolder.getDBKey();
    }
}
```

继承 `AbstractRoutingDataSource` 后，只需实现 `determineCurrentLookupKey`，把路由键交给 Spring，它会在每次获取连接时按 key 从 targetDataSources 中选出对应数据源。

### 4.5 多数据源自动装配

```java
@Configuration
public class DataSourceAutoConfig implements EnvironmentAware {

    private Map<String, Map<String, Object>> dataSourceMap = new HashMap<>();
    private int dbCount;   // 分库数
    private int tbCount;   // 分表数

    @Bean
    public DBRouterConfig dbRouterConfig() {
        return new DBRouterConfig(dbCount, tbCount);
    }

    @Bean
    public DataSource dataSource() {
        Map<Object, Object> targetDataSources = new HashMap<>();
        for (String dbInfo : dataSourceMap.keySet()) {
            Map<String, Object> objMap = dataSourceMap.get(dbInfo);
            targetDataSources.put(dbInfo, new DriverManagerDataSource(
                    objMap.get("url").toString(),
                    objMap.get("username").toString(),
                    objMap.get("password").toString()));
        }
        DynamicDataSource dynamicDataSource = new DynamicDataSource();
        dynamicDataSource.setTargetDataSources(targetDataSources);
        return dynamicDataSource;
    }

    @Override
    public void setEnvironment(Environment environment) {
        String prefix = "router.jdbc.datasource.";

        dbCount = Integer.valueOf(environment.getProperty(prefix + "dbCount"));
        tbCount = Integer.valueOf(environment.getProperty(prefix + "tbCount"));

        // list 里列出所有数据源名称，逐个解析其 url/username/password
        String dataSources = environment.getProperty(prefix + "list");
        for (String dbInfo : dataSources.split(",")) {
            Map<String, Object> dataSourceProps = PropertyUtil.handle(environment, prefix + dbInfo, Map.class);
            dataSourceMap.put(dbInfo, dataSourceProps);
        }
    }
}
```

这个自动配置类承担三件事：

1. **`setEnvironment`**：解析自定义的多数据源配置。因为配置是一组数据源而非单个，需要借 `PropertyUtil` 按前缀批量提取成 Map。
2. **`dataSource`**：根据解析结果逐个创建数据源，并装配进 `DynamicDataSource`。这个 Bean 会被 MyBatis SpringBoot Starter 的 `sqlSessionFactory` 直接注入使用。
3. **`dbRouterConfig`**：把分库分表数量封装成 Bean，供切面类注入。

配置形态如下：

```yaml
router:
  jdbc:
    datasource:
      dbCount: 2
      tbCount: 4
      list: db01,db02
      db01:
        driver-class-name: com.mysql.jdbc.Driver
        url: jdbc:mysql://127.0.0.1:3306/bugstack_01?useUnicode=true
        username: root
        password: 123456
      db02:
        driver-class-name: com.mysql.jdbc.Driver
        url: jdbc:mysql://127.0.0.1:3306/bugstack_02?useUnicode=true
        username: root
        password: 123456
```

### 4.6 切面中的路由计算

```java
@Aspect
@Component("db-router-point")
public class DBRouterJoinPoint {

    private Logger logger = LoggerFactory.getLogger(DBRouterJoinPoint.class);

    @Autowired
    private DBRouterConfig dbRouterConfig;

    @Pointcut("@annotation(cn.bugstack.middleware.db.router.annotation.DBRouter)")
    public void aopPoint() {
    }

    @Around("aopPoint() && @annotation(dbRouter)")
    public Object doRouter(ProceedingJoinPoint jp, DBRouter dbRouter) throws Throwable {
        String dbKey = dbRouter.key();
        if (StringUtils.isBlank(dbKey)) throw new RuntimeException("annotation DBRouter key is null!");

        // 1. 从入参对象中取出路由字段的值
        String dbKeyAttr = getAttrValue(dbKey, jp.getArgs());

        // 2. 计算库表总数，约定为 2 的 n 次方
        int size = dbRouterConfig.getDbCount() * dbRouterConfig.getTbCount();

        // 3. 哈希 + 扰动，再与 (size - 1) 做与运算得到下标
        int idx = (size - 1) & (dbKeyAttr.hashCode() ^ (dbKeyAttr.hashCode() >>> 16));

        // 4. 由总下标反推库下标与表下标
        int dbIdx = idx / dbRouterConfig.getTbCount() + 1;
        int tbIdx = idx - dbRouterConfig.getTbCount() * (dbIdx - 1);

        // 5. 写入 ThreadLocal，后续取连接时由 DynamicDataSource 读取
        DBContextHolder.setDBKey(String.format("%02d", dbIdx));
        DBContextHolder.setTBKey(String.format("%02d", tbIdx));
        logger.info("数据库路由 method：{} dbIdx：{} tbIdx：{}", getMethod(jp).getName(), dbIdx, tbIdx);

        try {
            return jp.proceed();
        } finally {
            // 6. 无论成功失败都要清理，防止线程复用造成脏路由
            DBContextHolder.clearDBKey();
            DBContextHolder.clearTBKey();
        }
    }

    private Method getMethod(JoinPoint jp) throws NoSuchMethodException {
        Signature sig = jp.getSignature();
        MethodSignature methodSignature = (MethodSignature) sig;
        return jp.getTarget().getClass().getMethod(methodSignature.getName(), methodSignature.getParameterTypes());
    }

    public String getAttrValue(String attr, Object[] args) {
        String filedValue = null;
        for (Object arg : args) {
            try {
                if (StringUtils.isNotBlank(filedValue)) break;
                filedValue = BeanUtils.getProperty(arg, attr);
            } catch (Exception e) {
                logger.error("获取路由属性值失败 attr：{}", attr, e);
            }
        }
        return filedValue;
    }
}
```

计算过程可以拆成五步来看：

1. **取路由值**：`getAttrValue` 遍历方法入参，用反射读取注解指定的字段，因此路由字段可以藏在入参对象的任意一层属性上。
2. **算总量**：`dbCount * tbCount` 得到库表总份数，这里要求它是 2 的 n 次方——这是后面 `size - 1` 做位运算取模的前提。
3. **哈希扰动**：`h ^ (h >>> 16)` 把高 16 位的信息折叠到低位，避免低位相同导致下标扎堆。
4. **反推库表下标**：先由总下标整除分表数得到库下标，再用总下标减去前序库占用的份额得到表下标。
5. **写入上下文**：把结果放进 `DBContextHolder`，随后的 SQL 执行时 `DynamicDataSource` 就会切到对应数据源。

哈希扰动值得多说一句。它来自 HashMap 的散列策略，目的就是让数据分布更均匀。我们用 10 万条单词做过对比测试：

- 未使用扰动函数

![图 03](/images/juejin/framework/juejin-springboot-middleware-13-springboot-db-router-component-03.png)

- 已使用扰动函数

![图 04](/images/juejin/framework/juejin-springboot-middleware-13-springboot-db-router-component-04.png)

可以直观看到，加入扰动后落入各桶的数据明显更均衡。关于 HashMap 扰动函数的详细分析，可参考：<https://mp.weixin.qq.com/s/CySTVqEDK9-K1MRUwBKRCg>

至于把总下标转换成库下标、表下标的公式，本质上就是对二维数组做一次线性索引展开：

- 库：`dbIdx = idx / tbCount + 1`
- 表：`tbIdx = idx - tbCount * (dbIdx - 1)`

## 五、测试验证

### 5.1 工程结构与依赖

```text
db-router-spring-boot-starter-test
├── src
│   └── main
│       ├── java/cn.bugstack.middleware.test
│       │   ├── infrastructure/dao/IUserDao.java
│       │   ├── infrastructure/po/User.java
│       │   ├── interfaces/UserController.java
│       │   └── ApiTestApplication.java
│       └── resources
│           ├── mapper/User_Mapper.xml
│           └── application.yml
├── bugstack_01.sql
└── bugstack_02.sql
```

工程源码：<https://codechina.csdn.net/MiddlewareDesign/db-router-spring-boot-starter-test>

测试工程只做一件事：验证数据能否按路由结果准确落到对应的库表。Maven 中引入刚开发好的中间件：

```xml
<dependency>
    <groupId>cn.bugstack.middleware</groupId>
    <artifactId>db-router-spring-boot-starter</artifactId>
    <version>1.0.0-SNAPSHOT</version>
</dependency>
```

按照「2 库 4 表」初始化库表，两个库中各建 `user_01` ~ `user_04` 四张表即可。

### 5.2 配置与 SQL

```yaml
server:
  port: 7397

mybatis:
  mapper-locations: classpath:/mybatis/mapper/*.xml
  config-location: classpath:/mybatis/config/mybatis-config.xml

router:
  jdbc:
    datasource:
      dbCount: 2
      tbCount: 4
      list: db01,db02
      db01:
        driver-class-name: com.mysql.jdbc.Driver
        url: jdbc:mysql://127.0.0.1:3306/bugstack_01?useUnicode=true
        username: root
        password: 123456
      db02:
        driver-class-name: com.mysql.jdbc.Driver
        url: jdbc:mysql://127.0.0.1:3306/bugstack_02?useUnicode=true
        username: root
        password: 123456
```

其中 `dbCount * tbCount = 8`，正好是 2 的倍数；`list` 声明了有哪些数据源，`db01`、`db02` 是各自的具体连接信息。

SQL 侧的关键点只有一个——用 `${tbIdx}` 拼接表名：

```xml
<select id="queryUserInfoByUserId" parameterType="cn.bugstack.middleware.test.infrastructure.po.User"
        resultType="cn.bugstack.middleware.test.infrastructure.po.User">
    SELECT id, userId, userNickName, userHead, userPassword, createTime
    FROM user_${tbIdx}
    where userId = #{userId}
</select>

<insert id="insertUser" parameterType="cn.bugstack.middleware.test.infrastructure.po.User">
    insert into user_${tbIdx} (id, userId, userNickName, userHead, userPassword, createTime, updateTime)
    values (#{id}, #{userId}, #{userNickName}, #{userHead}, #{userPassword}, now(), now())
</insert>
```

实体类 `User` 继承 `DBRouterBase`，从基类拿到 `tbIdx` 字段，这样 SQL 里的 `${tbIdx}` 才有值可填。凡是参与路由的入参对象，都要继承这个基类。

DAO 层则通过注解标记路由字段：

```java
@Mapper
public interface IUserDao {

    @DBRouter(key = "userId")
    User queryUserInfoByUserId(User req);

    @DBRouter(key = "userId")
    void insertUser(User req);
}
```

### 5.3 运行结果

插入一条 `userId = 980765512` 的记录，日志输出：

```text
c.b.m.db.router.DBRouterJoinPoint : 数据库路由 method：insertUser dbIdx：2 tbIdx：3
```

再按同样的 `userId` 查询，日志与结果一致：

```text
c.b.m.db.router.DBRouterJoinPoint : 数据库路由 method：queryUserInfoByUserId dbIdx：2 tbIdx：3
测试结果：{"createTime":1615865603000,"id":2,"userHead":"01_50","userId":"980765512","userNickName":"小傅哥","userPassword":"123456"}
```

![图 05](/images/juejin/framework/juejin-springboot-middleware-13-springboot-db-router-component-05.png)

从数据库截图可以看到，写入和查询都命中了计算出的库表（`dbIdx：2 tbIdx：3`），说明路由链路是通的。测试用例中特意没有对 `userId` 加唯一约束，目的就是方便观察散列效果，读者可以按自己的预期调整验证方式。

## 六、小结

本章完成了一条完整的链路：SpringBoot 通过 `EnvironmentAware` 读取自定义 yml 配置创建多数据源，切面拦截标注了 `@DBRouter` 的 DAO 方法，用哈希扰动函数计算库表下标并写入 ThreadLocal，最终由继承 `AbstractRoutingDataSource` 的动态数据源完成切换。

几个值得复用的点：多组配置的解析方式、数据源的定义与动态切换、以及路由结果跟随线程生命周期清理的约定，这些能力在其他中间件开发中同样适用。路由策略本身也不必拘泥于文中的哈希散列方案——按号段、按时间、按一致性哈希都是合法的扩展方向，你完全可以替换掉切面里的那段计算逻辑。

中间件开发往往要反复和 Spring、SpringBoot 及各类框架源码打交道，这种「技术迁移运用」的能力值得长期打磨。多读一些框架和开源中间件的实现，对做此类研发有非常大的借鉴意义。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
