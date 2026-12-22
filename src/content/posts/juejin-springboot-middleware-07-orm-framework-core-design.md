---
title: "从零实现一个 ORM 框架：把 JDBC 的复杂操作隐藏在 SqlSession 之后"
published: 2023-09-29
description: "通过手写一个迷你 MyBatis 风格 ORM 框架，讲清参数映射、SQL 解析、语句执行与结果映射四大核心环节，并给出可运行的验证方式。"
tags: ["框架", "SpringBoot", "ORM", "MyBatis", "中间件"]
category: "框架"
draft: false
---
## 中间件的本质：屏蔽底层操作的差异

中间件存在的意义，可以用一句话概括：**为上层应用屏蔽底层操作的异构性**。这个思路在生活里随处可见——装修公司替你把设计、人工、材料、品牌搭配打包成一次交付；婚庆公司把酒店、婚车、司仪、布景整合成一套流程；旅游公司把路线、吃住、门票、行程安排成一张清单。用户感受到的只是一个简单的入口，背后却是大量被屏蔽掉的差异。

代码世界里的中间件同样如此。它不改变底层能力的本质，而是把底层能力的差异抽象成一致的使用方式，让业务方不必关心细节。ORM（Object Relational Mapping，对象关系映射）就是这种抽象最典型的产物之一。

## 需求背景：为什么需要 ORM

学习 Java 之初，我们大多用过 JDBC 直连数据库：写 SQL、取 `Connection`、拼 `PreparedStatement`、遍历 `ResultSet`、逐个字段 `setXxx` 回填对象。功能没问题，但重复代码极多，而且数据库驱动、字段类型的细微差异会渗透进业务代码。

之后接触到 IBatis、MyBatis、Hibernate 等 ORM 组件，才体会到「面向对象」与「关系型数据库」之间可以有一层桥梁。ORM 是一种程序设计技术，用于在面向对象语言的不同类型系统之间转换数据，使数据库的使用方式更贴近对象的操作习惯。

这里的关键问题很直接：**MyBatis 这类框架内部是怎么运转的？** 本章我们不打算只读源码，而是亲手实现一个迷你 ORM 框架，看看它的核心组成，并留有后续迭代的余地。这只是模拟开发一个类似 MyBatis SpringBoot Starter 的第一步，后面还会逐步补全能力。

## 方案设计：四个核心环节

拆解 MyBatis 一侧的完整处理链路，最核心的四件事分别是：**参数映射、SQL 解析、SQL 执行、结果映射**。整个框架对外最终只暴露两类入口：SqlSession 工厂以及通过它获取到的会话调用方式。为了让主线足够清晰，实现中会尽量简化流程，把最核心的骨架展示出来，复杂特性留待迭代。

![图 01](/images/juejin/framework/juejin-springboot-middleware-07-orm-framework-core-design-01.png)

从图 7-1 可以看到，配置文件与 Mapper 文件被统一加载解析，最终汇聚成工厂，再由工厂产出会话对象去操作数据库。

## 工程结构与类关系

```text
mybatis
└── src
    ├── main
    │   └── java
    │       └── cn.bugstack.middleware.mybatis
    │           ├── Configuration.java           // 配置容器：数据源、连接、Mapper 元素
    │           ├── DefaultSqlSession.java       // 会话实现：真正执行 JDBC
    │           ├── DefaultSqlSessionFactory.java// 会话工厂实现
    │           ├── Resources.java               // 资源加载工具
    │           ├── SqlSession.java              // 会话接口
    │           ├── SqlSessionFactory.java       // 工厂接口
    │           ├── SqlSessionFactoryBuilder.java// 构建工厂、解析 XML
    │           └── XNode.java                   // 一条 SQL 的元信息
    └── test
        └── java
            ├── cn.bugstack.middleware.mybatis.test
            │   ├── dao/IUserDao.java
            │   ├── po/User.java
            │   └── ApiTest.java
            └── resources
                ├── mapper/User_Mapper.xml
                └── mybatis-config-datasource.xml
```

工程源码：https://gitcode.net/MiddlewareDesign/mybatis

![图 02](/images/juejin/framework/juejin-springboot-middleware-07-orm-framework-core-design-02.png)

<!-- 占位符位置对应图 7-2 -->

图 7-2 给出了核心类的协作关系：左上部分是数据库操作的定义与处理，包含我们日常最常用的 `T selectOne`、`List selectList` 等方法；右侧蓝色部分是负责开启会话的工厂类，它负责创建 `DefaultSqlSession`；再往上的红色部分是 `SqlSessionFactoryBuilder`，承担处理工厂、解析文件、产出会话这一整条主线的职责。

## 技术实现

### SqlSession：把 JDBC 细节藏进门后

先定义对外接口。查询能力分为「查一条」与「查多条」，各自再区分带参数与不带参数两种情况，最后提供关闭资源的方法。

```java
public interface SqlSession {

    <T> T selectOne(String statement);

    <T> T selectOne(String statement, Object parameter);

    <T> List<T> selectList(String statement);

    <T> List<T> selectList(String statement, Object parameter);

    void close();
}
```

接口的实现类 `DefaultSqlSession` 持有一个 `Connection` 和一个 `Map<String, XNode>`，后者就是「statement 名称 → SQL 元信息」的映射表。

```java
public class DefaultSqlSession implements SqlSession {

    private Connection connection;
    private Map<String, XNode> mapperElement;

    public DefaultSqlSession(Connection connection, Map<String, XNode> mapperElement) {
        this.connection = connection;
        this.mapperElement = mapperElement;
    }

    @Override
    public <T> T selectOne(String statement) {
        try {
            // 通过 statement 全限定名取出这条 SQL 的元信息
            XNode xNode = mapperElement.get(statement);
            PreparedStatement preparedStatement = connection.prepareStatement(xNode.getSql());
            ResultSet resultSet = preparedStatement.executeQuery();
            List<T> objects = resultSet2Obj(resultSet, Class.forName(xNode.getResultType()));
            return objects.get(0);
        } catch (Exception e) {
            e.printStackTrace();
        }
        return null;
    }

    @Override
    public <T> List<T> selectList(String statement) {
        XNode xNode = mapperElement.get(statement);
        try {
            PreparedStatement preparedStatement = connection.prepareStatement(xNode.getSql());
            ResultSet resultSet = preparedStatement.executeQuery();
            return resultSet2Obj(resultSet, Class.forName(xNode.getResultType()));
        } catch (Exception e) {
            e.printStackTrace();
        }
        return null;
    }

    // 其余带参数的重载方法同理，只是需要额外完成参数占位符的绑定

    private <T> List<T> resultSet2Obj(ResultSet resultSet, Class<?> clazz) {
        List<T> list = new ArrayList<>();
        try {
            ResultSetMetaData metaData = resultSet.getMetaData();
            int columnCount = metaData.getColumnCount();
            // 每次遍历行值，逐列反射回填到对象
            while (resultSet.next()) {
                T obj = (T) clazz.newInstance();
                for (int i = 1; i <= columnCount; i++) {
                    Object value = resultSet.getObject(i);
                    String columnName = metaData.getColumnName(i);
                    // 列名首字母大写，拼出 setter 方法名
                    String setMethod = "set" + columnName.substring(0, 1).toUpperCase() + columnName.substring(1);
                    Method method;
                    if (value instanceof Timestamp) {
                        // 数据库时间类型统一按 java.util.Date 接收
                        method = clazz.getMethod(setMethod, Date.class);
                    } else {
                        method = clazz.getMethod(setMethod, value.getClass());
                    }
                    method.invoke(obj, value);
                }
                list.add(obj);
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
        return list;
    }

    @Override
    public void close() {
        if (null == connection) return;
        try {
            connection.close();
        } catch (SQLException e) {
            e.printStackTrace();
        }
    }
}
```

这段实现的价值在于：它把 JDBC 那一整套流程包装了一层，外部调用时不再需要感知入参如何处理、出参如何组装，一条语句名加一个参数就够了。

### SqlSessionFactory：会话的产出者

```java
public interface SqlSessionFactory {

    SqlSession openSession();
}
```

几乎每一次数据库操作都会去获取一次 `SqlSession`，所以你平时虽然看不见它，它却一直在工作。实现类很简单，持有 `Configuration` 即可：

```java
public class DefaultSqlSessionFactory implements SqlSessionFactory {

    private final Configuration configuration;

    public DefaultSqlSessionFactory(Configuration configuration) {
        this.configuration = configuration;
    }

    @Override
    public SqlSession openSession() {
        // 连接与 SQL 元信息都来自配置容器，直接下传给会话
        return new DefaultSqlSession(configuration.connection, configuration.mapperElement);
    }
}
```

不要让「简单」两个字误导你：这里已经包含了最基本的核心思路。`Configuration` 中保存着 `Connection connection`、`Map dataSource`、`Map mapperElement` 等内容，读过 MyBatis 源码的人对这个结构应该不会陌生。

### SqlSessionFactoryBuilder：解析配置，构建工厂

这是整条链路里工作量最大的类，核心方法包括：`build` 构建入口、`parseConfiguration` 解析配置、`dataSource` 读取数据源参数、`connection` 建立数据库连接、`mapperElement` 解析 SQL 语句。

```java
public class SqlSessionFactoryBuilder {

    public DefaultSqlSessionFactory build(Reader reader) {
        SAXReader saxReader = new SAXReader();
        try {
            // 指定本地实体解析器，离线时也能解析 DTD，不必联网拉取
            saxReader.setEntityResolver(new XMLMapperEntityResolver());
            Document document = saxReader.read(new InputSource(reader));
            Configuration configuration = parseConfiguration(document.getRootElement());
            return new DefaultSqlSessionFactory(configuration);
        } catch (DocumentException e) {
            e.printStackTrace();
        }
        return null;
    }

    private Configuration parseConfiguration(Element root) {
        Configuration configuration = new Configuration();
        configuration.setDataSource(dataSource(root.selectNodes("//dataSource")));
        configuration.setConnection(connection(configuration.dataSource));
        configuration.setMapperElement(mapperElement(root.selectNodes("mappers")));
        return configuration;
    }

    // 读取 <property name="" value=""/> 形式的数据源配置
    private Map<String, String> dataSource(List<Element> list) {
        Map<String, String> dataSource = new HashMap<>(4);
        Element element = list.get(0);
        List content = element.content();
        for (Object o : content) {
            Element e = (Element) o;
            String name = e.attributeValue("name");
            String value = e.attributeValue("value");
            dataSource.put(name, value);
        }
        return dataSource;
    }

    private Connection connection(Map<String, String> dataSource) {
        try {
            Class.forName(dataSource.get("driver"));
            return DriverManager.getConnection(dataSource.get("url"),
                    dataSource.get("username"), dataSource.get("password"));
        } catch (ClassNotFoundException | SQLException e) {
            e.printStackTrace();
        }
        return null;
    }

    // 解析所有 mapper 文件，生成 statement 名称到 SQL 元信息的映射
    private Map<String, XNode> mapperElement(List<Element> list) {
        Map<String, XNode> map = new HashMap<>();
        Element element = list.get(0);
        List content = element.content();
        for (Object o : content) {
            Element e = (Element) o;
            String resource = e.attributeValue("resource");
            try {
                Reader reader = Resources.getResourceAsReader(resource);
                SAXReader saxReader = new SAXReader();
                Document document = saxReader.read(new InputSource(reader));
                Element root = document.getRootElement();
                String namespace = root.attributeValue("namespace");

                List<Element> selectNodes = root.selectNodes("select");
                for (Element node : selectNodes) {
                    String id = node.attributeValue("id");
                    String parameterType = node.attributeValue("parameterType");
                    String resultType = node.attributeValue("resultType");
                    String sql = node.getText();

                    // 用正则把 #{xxx} 逐个替换成 JDBC 的 ? 占位符
                    Map<Integer, String> parameter = new HashMap<>();
                    Pattern pattern = Pattern.compile("(#\\{(.*?)})");
                    Matcher matcher = pattern.matcher(sql);
                    for (int i = 1; matcher.find(); i++) {
                        String g1 = matcher.group(1);
                        String g2 = matcher.group(2);
                        parameter.put(i, g2);   // 记录第 i 个占位符对应的参数名
                        sql = sql.replace(g1, "?");
                    }

                    XNode xNode = new XNode();
                    xNode.setNamespace(namespace);
                    xNode.setId(id);
                    xNode.setParameterType(parameterType);
                    xNode.setResultType(resultType);
                    xNode.setSql(sql);
                    xNode.setParameter(parameter);

                    // 以 namespace + id 作为全局唯一键
                    map.put(namespace + "." + id, xNode);
                }
            } catch (Exception ex) {
                ex.printStackTrace();
            }
        }
        return map;
    }
}
```

几个方法的职责值得单独说明：

- `build` 负责创建 XML 解析器并实例化工厂。其中 `saxReader.setEntityResolver(...)` 这一行容易被忽略，它保证离线环境也能解析 XML，否则会尝试从互联网获取 DTD 文件而卡住。
- `parseConfiguration` 从根节点取出 `dataSource` 与 `mappers` 两段配置，前者是数据库连接信息，后者是数据库操作语句的来源。
- `connection` 的写法和常规 JDBC 完全一致，但经过这一层包装后，外部无需知道底层如何建立连接；未来要支持多数据源，扩展点也在这里。
- `mapperElement` 代码最长，本质上就是解析 XML 中的 SQL 配置。由于 SQL 中常带 `#{xxx}` 形式的入参占位符，这里用正则表达式把它们依次替换为 `?`，并把序号与参数名的对应关系记录下来。解析完成后，每条 SQL 都拥有了「名称 → 语句」的映射关系，执行时凭名称即可定位。

## 测试验证

先准备库表。库名为 `bugstack`，表为 `user`，并初始化若干条用户数据：

```sql
CREATE TABLE USER (
    id bigint NOT NULL AUTO_INCREMENT COMMENT '自增ID',
    userId VARCHAR(9) COMMENT '用户ID',
    userNickName VARCHAR(32) COMMENT '用户昵称',
    userHead VARCHAR(16) COMMENT '用户头像',
    userPassword VARCHAR(64) COMMENT '用户密码',
    createTime DATETIME COMMENT '创建时间',
    updateTime DATETIME COMMENT '更新时间',
    PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8;

insert into user (id, userId, userNickName, userHead, userPassword, createTime, updateTime)
values (1, '184172133', '小傅哥', '01_50', '123456', '2021-02-15 00:00:00', '2021-02-15 00:00:00');
```

再定义映射对象与 DAO 接口，两者都很朴素，写法和使用 MyBatis 时一致：

```java
public interface IUserDao {

    User queryUserInfoById(Long id);
}
```

数据库连接配置文件沿用大家熟悉的 MyBatis 风格，包括数据源参数与需要引入的 mapper 文件：

```xml
<configuration>
    <environments default="development">
        <environment id="development">
            <transactionManager type="JDBC"/>
            <dataSource type="POOLED">
                <property name="driver" value="com.mysql.jdbc.Driver"/>
                <property name="url" value="jdbc:mysql://127.0.0.1:3306/bugstack?useUnicode=true"/>
                <property name="username" value="root"/>
                <property name="password" value="123456"/>
            </dataSource>
        </environment>
    </environments>

    <mappers>
        <mapper resource="mapper/User_Mapper.xml"/>
    </mappers>
</configuration>
```

Mapper 文件中定义具体的查询语句：

```xml
<select id="queryUserInfoById" parameterType="java.lang.Long"
        resultType="cn.bugstack.middleware.mybatis.test.po.User">
    SELECT id, userId, userNickName, userHead, userPassword, createTime
    FROM user
    where id = #{id}
</select>
```

测试用例走完整条链路：加载配置 → 构建工厂 → 开启会话 → 执行查询 → 关闭资源。

```java
@Test
public void test_queryUserInfoById() {
    String resource = "mybatis-config-datasource.xml";
    try {
        Reader reader = Resources.getResourceAsReader(resource);
        SqlSessionFactory sqlMapper = new SqlSessionFactoryBuilder().build(reader);
        SqlSession session = sqlMapper.openSession();
        try {
            // 用 namespace + id 定位语句，传入参数 1L
            User user = session.selectOne(
                    "cn.bugstack.middleware.mybatis.test.dao.IUserDao.queryUserInfoById", 1L);
            System.out.println(JSON.toJSONString(user));
        } finally {
            session.close();
            reader.close();
        }
    } catch (Exception e) {
        e.printStackTrace();
    }
}
```

输出结果表明，我们自研的 ORM 框架已经能够把数据库记录正确映射成 Java 对象：

```json
{"createTime":1577808000000,"id":1,"userHead":"01_50","userId":"184172133","userNickName":"小傅哥","userPassword":"123456"}
```

除了 `selectOne`，框架还提供了 `selectList(String statement, Object parameter)` 等重载方法，同样可以按需验证。

## 小结

这次实现虽然体量很小，但把 ORM 的骨架完整跑了一遍：SqlSession 屏蔽了 JDBC 操作的基本流程，让调用方以更简单的方式使用数据库；SqlSessionFactoryBuilder 把 XML 配置、数据源、SQL 元信息收拢进统一的配置容器；正则替换与反射回填分别完成了参数映射和结果映射。

与 MyBatis 相比，它还很简陋，但正因为小，核心模块的职责分配才看得更清楚——理解中间件的能力边界，往往从一个能跑通的最小实现开始。后续我们会把这个 ORM 框架逐步融入 Spring 与 SpringBoot，届时对这类技术的认知就会形成完整闭环。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
