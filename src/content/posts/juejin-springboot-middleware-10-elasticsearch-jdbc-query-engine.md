---
title: "ES-JDBC 查询引擎：从 SPI 驱动注册到 SQL 执行的全链路拆解"
published: 2023-11-23
description: "以 x-pack-sql-jdbc 源码为线索，讲清 ES 的 JDBC 驱动注册与 SQL 执行流程，并完成环境搭建与查询验证。"
tags: ["框架", "SpringBoot", "Elasticsearch", "JDBC", "源码分析"]
category: "框架"
draft: false
---
## 写在前面：为什么要给查询引擎一个标准插槽

有句老话：一流企业定标准，二流企业做产品。这话听着扎心，但它真正想说的是统一接口的价值——米的长度被定义成光在真空中 1/299792458 秒内行进的距离，火车轨距、水管接口也各有规格。规格一旦统一，供给方再多，也能被同一套体系稳稳接住。

基础组件同理。如果一个查询引擎只提供自家 SDK，那每个接入方都得重新学一遍私有 API；而一旦它对外暴露的是 JDBC 这种人人认识的接口，MyBatis、JdbcTemplate、各类连接池就都能直接插上来。本章拆解的 x-pack-sql-jdbc，正是 Elasticsearch 走向标准接口的那一步。

## 背景：ES 为什么需要 JDBC

Elasticsearch 是基于 Lucene 的搜索服务器，提供分布式的全文检索能力，对外以 RESTful 接口通信，常见于日志采集查询、海量数据分析、分库分表数据汇总等场景。

但在早期版本里，Java 程序想查 ES，只能在代码里拼 Query DSL——一层层嵌套的 JSON，写成 Map 或字符串，既不直观也难维护，更别提像 MyBatis 那样用 ORM 操作。后来官方推出了 x-pack-sql-jdbc，在 7.x 版本中已经整合进主仓库。有了它，ES 就可以被当成一个数据库来使唤。

需要提前划重点：x-pack-sql-jdbc 属于付费能力，源码可以拿来做学习与源码分析，真正投入生产时请留意授权。

## 先把环境搭起来

### Elasticsearch 7.10.2 与 JDK 前提

到官方历史版本页面下载 7.10.2 的压缩包：

![图 01](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-01.png)

JDK 要求 1.8——1.7 及以下版本跑不动 Elasticsearch：

![图 02](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-02.png)

解压后进入 `bin` 目录，双击 `elasticsearch.bat` 启动：

![图 03](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-03.png)

### elasticsearch-head 与跨域配置

head 是一个纯前端的管理界面，通过 HTTP 读取 ES 状态，它自己跑在 Node 之上，所以要先装 Node.js 并配好 PATH。

下载 Node.js 安装包：

![图 04](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-04.png)

安装过程中把 `PATH` 配上，例如 `D:\Program Files\nodejs`：

![图 05](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-05.png)

用 `node -v` 确认版本可用：

![图 06](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-06.png)

接着下载 head，放到与 ES 同层级的目录下，调整 `Gruntfile.js` 里的监听端口：

```javascript
connect: {
  server: {
    options: {
      port: 9100,       // head 页面的监听端口
      base: '.',
      keepalive: true
    }
  }
}
```

然后打开 ES 的 `config/elasticsearch.yml`，放开跨域，否则浏览器发起的请求会被拦下：

```yaml
http.cors.enabled: true
http.cors.allow-origin: "*"
```

启动方式是在 head 目录执行 `npm run start`，日志里出现 `Started connect web server on http://localhost:9100` 即表示成功：

![图 07](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-07.png)

### Kibana：可视化的查询入口

后面验证数据要借助 Kibana 的 Discover 页面，顺手装上对应版本：

![图 08](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-08.png)

解压到系统盘即可：

![图 09](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-09.png)

目录结构与 ES 类似，`bin` 下是启动脚本 `kibana.bat`，`config` 下是 `kibana.yml`。我们只关心几项配置：

```yaml
server.port: 5601
elasticsearch.hosts: ["http://localhost:9200"]   # 指向本地 ES
kibana.index: ".kibana"
i18n.locale: "zh-CN"                             # 中文界面
```

双击 `kibana.bat` 启动，浏览器访问 5601 端口就是首页，可以建索引、做图表、搜数据：

![图 10](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-10.png)

同样提醒：Kibana 部分功能受许可限制，可以在管理页申请试用。

## 解剖 x-pack-sql-jdbc

### 工程骨架

为了把注意力集中到 JDBC 这条主线上，这里把 ES 源码中与 sql-jdbc 相关的部分单独抽了出来，思路是「看干净的源码，而不是在几百万行仓库里迷路」。简化后的结构如下：

```text
org.elasticsearch.xpack.sql
├── client    HttpClient、Bytes、ProxyConfig、UriUtils
├── jdbc      EsDriver、Cursor、JdbcHttpClient、JdbcStatement、JdbcResultSet
└── proto     Protocol、StringUtils、SqlVersion
resources/META-INF/services/java.sql.Driver
```

### 驱动如何被 JVM 发现

`META-INF/services/java.sql.Driver` 里只有一行全限定类名，这正是 SPI 机制。DriverManager 在初始化时会扫描 classpath 下所有 jar 的这个文件，把实现类加载进来：

```text
org.elasticsearch.xpack.sql.jdbc.EsDriver
```

EsDriver 实现了 `java.sql.Driver`：

```java
public class EsDriver implements Driver {

    private static final EsDriver INSTANCE = new EsDriver();

    static {
        // 访问版本类，顺带做一次 classpath / jar 完整性检查
        ClientVersion.CURRENT.toString();
        try {
            register();          // 注册到 DriverManager
        } catch (SQLException ex) {
            PrintWriter writer = DriverManager.getLogWriter();
            if (writer != null) {
                ex.printStackTrace(writer);
                writer.flush();
            }
            throw new ExceptionInInitializerError(ex);
        }
    }
}
```

也就是说，只要这个 jar 在 classpath 上、SPI 配置写对，Spring Boot 里拿连接时就不必再写 `Class.forName`。

### 一条 SQL 是怎么发出去的

真正干活的是 `JdbcHttpClient.query`：

```java
Cursor query(String sql, List<SqlTypedParamValue> params, RequestMeta meta) throws SQLException {
    // 语句级 fetchSize 优先，否则回退到连接配置里的 pageSize
    int fetch = meta.fetchSize() > 0 ? meta.fetchSize() : conCfg.pageSize();

    SqlQueryRequest sqlRequest = new SqlQueryRequest(sql, params, conCfg.zoneId(),
            fetch,
            TimeValue.timeValueMillis(meta.timeoutInMs()),
            TimeValue.timeValueMillis(meta.queryTimeoutInMs()),
            null,
            Boolean.FALSE,
            null,
            new RequestInfo(Mode.JDBC, ClientVersion.CURRENT),
            conCfg.fieldMultiValueLeniency(),
            conCfg.indexIncludeFrozen(),
            conCfg.binaryCommunication());

    SqlQueryResponse response = httpClient.query(sqlRequest);
    // 把响应的列信息、行数据与游标封装成 JDBC 的 Cursor
    return new DefaultCursor(this, response.cursor(), toJdbcColumnInfo(response.columns()),
            response.rows(), meta);
}
```

几个很容易被忽略的点：

- JDBC 在 ES 里只是薄薄一层协议适配，底层仍然是通过 HTTP 打 ES 的 SQL 接口，标准接口的通用性和引擎自身能力各司其职。
- 分页大小、超时时间、时区、是否允许二进制通信等参数，都是「语句级元信息 + 连接级配置」合并后的结果。
- 返回的 Cursor 供 ResultSet 一行行读取，这也是大结果集不会被一次性撑爆内存的原因。
- 调试时在这里下断点，能清楚看到入参与出参的完整 JSON。

## 动手验证

### 先造一点数据

用 `RestHighLevelClient` 建索引并写入文档：

```java
@Test
public void test_es_init() throws IOException {
    // 1. 建索引
    CreateIndexRequest request = new CreateIndexRequest("user");
    CreateIndexResponse response = restHighLevelClient.indices().create(request, RequestOptions.DEFAULT);
    System.out.println(response);

    // 2. 写入一条用户文档
    User user = new User();
    user.setId(1L);
    user.setUserId("184172133");
    user.setUserNickName("小傅哥");
    user.setUserHead("01_50");
    user.setUserPassword("123456");
    user.setCreateTime(new Date());
    user.setUpdateTime(new Date());

    IndexRequest indexRequest = new IndexRequest("user");
    indexRequest.source(JSONObject.toJSONString(user), XContentType.JSON);
    restHighLevelClient.index(indexRequest, RequestOptions.DEFAULT);
}
```

写入完成后，到 Kibana 的 Discover（`http://localhost:5601/app/discover#`）里就能直接看到这些文档：

![图 11](/images/juejin/framework/juejin-springboot-middleware-10-elasticsearch-jdbc-query-engine-11.png)

### 再用 JDBC 查回来

```java
@Test
public void test_sql() throws SQLException {
    // 协议前缀是 jdbc:es://，地址指向 ES 的 HTTP 端口
    String address = "jdbc:es://http://127.0.0.1:9200";
    Connection connection = DriverManager.getConnection(address, new Properties());
    Statement statement = connection.createStatement();
    ResultSet results = statement.executeQuery(
            "SELECT id, userId, userNickName, userHead, userPassword, createTime, updateTime FROM user");
    while (results.next()) {
        logger.info("id：{} userId：{} userNickName：{} userHead：{} userPassword：{} createTime：{} updateTime：{}",
                results.getString("id"),
                results.getString("userId"),
                results.getString("userNickName"),
                results.getString("userHead"),
                results.getString("userPassword"),
                results.getString("createTime"),
                results.getString("updateTime"));
    }
}
```

运行后控制台会逐行打印出 4 条用户记录，字段值与写入时完全一致。到这里，一套标准 JDBC API 就把 ES 的数据查了出来——换成任何一层 ORM 框架，它都识别得了这个连接。

## 小结

三点体会，也算给这一章收个尾：

1. **接口标准化比功能花哨更有生命力。** 一个组件只要肯在标准接口上做适配，就能白嫖整个生态的连接池、事务管理与 ORM 能力。
2. **x-pack-sql-jdbc 的路径是「薄适配 + HTTP 转发」。** 它没有重新造一个查询引擎，而是把 JDBC 的语义翻译成对 ES SQL 接口的请求，再翻译回来。这种思路完全可以迁移到自研的数据查询服务上。
3. **读源码要横纵结合。** 横向是 SPI、JDBC 规范、HTTP 协议、ES SQL 这些知识栈；纵向是能对着断点看清楚每一个入参和出参。两边都打过一遍，别人的实现才会变成你自己的方案。

既然已经能像操作数据库一样操作 ES，下一步就是把它接到 MyBatis 体系里，做一个 ES 版的 ORM Spring Boot Starter。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
