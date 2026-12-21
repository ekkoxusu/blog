---
title: "阿里 Druid 连接池线上问题排查"
published: 2022-03-31
description: "记录一次 Druid 连接池 KeepAlive 缺陷导致连接重复、活跃数飙升与事务混乱的排查。"
tags: [生产问题, Druid]
category: "旧博客"
draft: false
---

> 你好，我是溯，一名普通的开发。

一个着迷于技术又喜欢不断折腾的技术活跃者，从16年毕业进入互联网，开发过交易、营销类项目，实现过运营、活动类项目，设计过中间件，组织过系统重构，对架构的设计和落地有丰富的经验。

## 环境

- spring-boot 1.5.22.RELEASE
- com.alibaba.druid 1.1.24

## 问题描述

线上忽然大量出现

> Cloud not get JDBC Connection;nested exception is com.alibaba.druid.pool.GetConnectionTimeoutException: wait millis 60000,active 53,maxActive 50

摘掉一个节点远程debug上去发现connections里面并没有那么多,但是activeCount值很高且无法降低,怀疑是有连接泄漏。

## 可能产生后果

- 长事务提交时发现连接已关闭
- 事务混乱[违背ACID、张冠李戴等]
- 活跃连接数一直上升，最后无法创建连接，甚至系统瘫痪

## 问题排查

- 测试环境打开removeAbandoned尝试排查连接泄漏

  发现并没有被回收的连接导致报错，怀疑不是连接泄漏

- 打开测试环境阿里druid monitor,从连接开始排查

  发现逻辑关闭连接和逻辑关闭连接基本保持一致，怀疑不是连接泄漏，但是活跃连接数一直上涨且不减少，怀疑阿里druid有问题

- 因为使用的版本非最新版怀疑是稳定版的某种异常问题导致无法获取连接，或者连接混乱，遂查看issues

  > https://github.com/alibaba/druid/issues/4316
  >
  > https://github.com/alibaba/druid/issues/4692

  遂找到了这几处issues

  根据[Druid Releases](https://github.com/alibaba/druid/releases)找到KeepAliveBetweenTimeMillis参数于1.1.16引入，怀疑此版本以上都有此问题

## 解决方案

紧急将连接池版本还原回1.1.10,并且在监控平台多上报了数据库连接池数量和当前活动连接数。

## 发生现象demo代码

```java
        DruidDataSource druidDataSource = new DruidDataSource();
        druidDataSource.setUsername("root");
        druidDataSource.setPassword("123456");
        druidDataSource.setUrl("jdbc:mysql://127.0.0.1:3306/student?useSSL=false&useUnicode=true&autoReconnect=true&autoReconnectForPools=true&characterEncoding=utf-8&zeroDateTimeBehavior=convertToNull");
        druidDataSource.setValidationQuery("select 1");
        druidDataSource.setMinEvictableIdleTimeMillis(10000);//空闲时间
        druidDataSource.setMaxEvictableIdleTimeMillis(28000);
        druidDataSource.setKeepAliveBetweenTimeMillis(12000);//2次活跃中间时间
        druidDataSource.setMinIdle(2);
        druidDataSource.setTimeBetweenEvictionRunsMillis(7000);
        druidDataSource.setKeepAlive(true);
        DruidPooledConnection A = druidDataSource.getConnection();
        DruidPooledConnection B = druidDataSource.getConnection();
        B.close();
        Thread.sleep(9500);
        A.close();
        Thread.sleep(14000);
        DruidPooledConnection connection3 = druidDataSource.getConnection();
        DruidPooledConnection connection4 = druidDataSource.getConnection();
        System.out.println(connection3.getConnectionHolder() == connection4.getConnectionHolder());
        connection3.close();
        connection4.close();
//        test1(connection3, connection4);
//        test2(connection3, connection4,druidDataSource);
//        test3(connection3,connection4);
```

会返回true代表连接池中存在2个一模一样的连接。

## 发生现象后可能产生的后果

- 后果1:

```java
    /**
     * 导致的后果1:查询的连接关闭之后还给连接池，
     * 写长事务正在执行[日结]，
     * 结果连接池缩容判断该连接超过MaxEvictableIdleTimeMillis || MinEvictableIdleTimeMillis && activeCount > checkCount
     * 则导致连接被关闭
     * 之后长事务提交，发现连接已经被关闭，报错。
     */
    private static void test1(DruidPooledConnection connection3, DruidPooledConnection connection4) throws SQLException, InterruptedException {
        connection3.close();
        connection4.setAutoCommit(false);
        Thread.sleep(28000);
        connection4.commit();
        connection4.close();
    }
```

- 后果2:activeCount因为第一个连接已经关闭，第二连接去关闭的时候不会去将activeCount-- 导致无限递增,游离假连接无限++,最后无法创建连接

```java
    /**
     * 导致的后果2:activeCount因为第一个连接已经关闭，第二连接去关闭的时候不会去将activeCount-- 导致无限递增,游离假连接无限++,最后无法创建连接
     */
    private static void test2(DruidPooledConnection connection3, DruidPooledConnection connection4, DruidDataSource druidDataSource) throws SQLException{
        connection3.close();
        connection4.close();
        System.out.println(druidDataSource.getActiveCount());
        System.out.println(druidDataSource.getPoolingCount());
    }
```

- 后果3:

  ```java
      /**
       * 导致后果3:事务混乱[违背ACID、张冠李戴等]
       * 模拟场景1:
       * 线程1:
       * A给B转账50 后续做了一系列操作回滚
       * 线程2:
       * A查询自己的余额
       * 现象：看到未提交数据
       *
       * 模拟场景2:
       * 线程1：
       * A给B转账50 后续做了一系列操作回滚
       * 线程2:
       * A给B转账50元 提交
       * 现象:A回滚失效
       */
      private static void test3(DruidPooledConnection connection3, DruidPooledConnection connection4) throws Exception{
  //        Connection connection = connection3.getConnection();
  //        connection.setAutoCommit(false);
  //        Statement stat = connection.createStatement();
  //        String sql = "update user_wallet set wallet_money=wallet_money-50 where user_id = 1";
  //        boolean execute = stat.execute(sql);
  //        // 线程2查看钱包，查看到了未提交/未回滚的数据
  //        Connection connection1 = connection4.getConnection();
  //        Statement statement = connection1.createStatement();
  //        String sql1 = "select * from user_wallet where user_id = 1";
  //        ResultSet resultSet = statement.executeQuery(sql1);
  //        while (resultSet.next()) {
  //            // 获取每列的数据,使用的是ResultSet接口的方法getXXX
  //            int userId = resultSet.getInt(1);
  //            int money = resultSet.getInt(2);
  //            System.out.println("userId:"+userId);
  //            System.out.println("money:"+money);
  //        }
  //        connection.rollback();
  //        connection3.close();
  //        connection4.close();
          // 线程1获取数据库连接
          Connection connection = connection3.getConnection();
          connection.setAutoCommit(false);
          Statement stat = connection.createStatement();
          String sql = "update user_wallet set wallet_money=wallet_money-50 where user_id = 1";
          // 线程1执行sql
          stat.execute(sql);
          // 线程2获取数据库连接
          Connection connection1 = connection4.getConnection();
          connection1.setAutoCommit(false);
          Statement statement = connection1.createStatement();
          statement.execute(sql);
          // 线程2正常执行并提交
          connection1.commit();
          // 线程1出现了某种异常回滚
          connection.rollback();
          connection3.close();
          connection4.close();
          // 数据库变更-100
      }
  ```

## 发生现象原因

druid中连接本身不会去关闭而是归还给连接池，依靠DestroyTask以TimeBetweenEvictionRunsMillis为周期去循环收缩连接池保持连接池空闲连接数和驱除多余连接

收缩流程如下：

![阿里druid收缩流程](/images/old-blog/prod/druid-shrink-flow.jpg)

demo代码现象情况：

![阿里druid泄漏现象](/images/old-blog/prod/druid-leak-phenomenon.jpg)

## 需要复现使用的sql和pom

pom:

```xml
<dependencies>
        <dependency>
            <groupId>mysql</groupId>
            <artifactId>mysql-connector-java</artifactId>
            <version>5.1.40</version>
            <scope>runtime</scope>
        </dependency>
        <dependency>
            <groupId>com.alibaba</groupId>
            <artifactId>druid</artifactId>
            <version>1.1.24</version>
        </dependency>
</dependencies>
```

sql:

```sql
create table user_wallet
(
    user_id      bigint unsigned auto_increment comment '用户id'
        primary key,
    wallet_money bigint unsigned default 0 not null comment '钱,单位[分]'
);
INSERT INTO student.user_wallet (user_id, wallet_money) VALUES (1, 100);
INSERT INTO student.user_wallet (user_id, wallet_money) VALUES (2, 0);
```
