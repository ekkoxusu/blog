---
title: "妙手仁心：如何优雅而安全地使用 Jedis"
published: 2024-01-01
description: "从连接池归还姿势讲到回调式封装、Lambda 简化、闭包 Holder 技巧与连接重试，帮你写出安全又优雅的 Jedis 代码。"
tags: ["Redis", "Jedis", "Java", "连接池", "最佳实践"]
category: "Redis"
draft: false
---
## 为什么 Jedis 值得认真对待

很多 Java 工程师第一次接触 Redis，用的都是 Jedis。它体量很小，实现原理并不复杂，最难得的是稳定；还有一点特别讨喜——方法命名几乎和 Redis 官方指令文档一一对应。遇到不会用的 API，翻一下命令文档基本就能猜出来，学习成本被压到极低。有些客户端倒是做了「贴心的抽象」，把方法名整套换成了自己的词汇，表面上看更亲切，实际却逼着使用者从头学一遍 API，反而抬高了门槛。

不过 Java 服务几乎都是多线程的，很少直接去 `new` 一个 Jedis，更常见的是使用它的连接池 `JedisPool`。同时必须记住一个前提：Jedis 对象本身**不是线程安全**的。从池子里借出来之后，它需要被某个线程独占使用，用完再还回去，中途不能让别的线程共用。

## 借出去的连接，可能回不来

最直观的写法是这样：

```java
import redis.clients.jedis.Jedis;
import redis.clients.jedis.JedisPool;

public class JedisTest {

  public static void main(String[] args) {
    JedisPool pool = new JedisPool();
    Jedis jedis = pool.getResource(); // 从池中借出一个独占的 Jedis 对象
    doSomething(jedis);
    jedis.close(); // 归还连接
  }

  private static void doSomething(Jedis jedis) {
    // 这里放真正的业务逻辑
  }
}
```

问题并不出在正常路径上：正常执行时 `close()` 确实会被调用。但一旦 `doSomething` 内部抛出了异常——序列化失败、Redis 超时、空指针——`jedis.close()` 就永远执行不到了，这个连接对象也就散落在堆里，再也回不去。

单个连接泄漏看起来无伤大雅，可连接池的容量是有限的。这样的异常发生若干次后，池里的连接被占满且不释放，后续请求会在 `getResource()` 处阻塞等待空闲连接，线程一动不动地挂在那里，应用整体卡死。这类故障排查起来往往很隐蔽：CPU 不高、GC 正常，但所有接口都在超时。

## 用 try-with-resources 兜底

Jedis 实现了 `Closeable`，所以正确的姿势是让编译器替我们写 close：

```java
import redis.clients.jedis.Jedis;
import redis.clients.jedis.JedisPool;

public class JedisTest {

  public static void main(String[] args) {
    JedisPool pool = new JedisPool();
    try (Jedis jedis = pool.getResource()) { // 离开代码块时自动 close
      doSomething(jedis);
    }
  }

  private static void doSomething(Jedis jedis) {
    // 这里放真正的业务逻辑
  }
}
```

只要不是死循环，Jedis 对象一定会被归还给连接池，上面那种连锁卡死的惨剧就能避免。这一层保护的成本几乎为零，属于必须养成的肌肉记忆。

## 用回调把「忘记归还」变成不可能

问题是：团队一大，经验难免参差不齐。总有人因为赶进度、写临时脚本，或者压根不知道这条规则，又写回直接 `pool.getResource()` 的老样子。事故往往就在最不起眼的时刻冒出来，让运维措手不及。

这时候需要在代码层面加一层**硬性约束**，让调用方没有机会犯错。思路是把 `JedisPool` 藏起来，对外只暴露一个「借连接执行逻辑」的方法，连接的生命周期完全由框架掌控，调用方根本拿不到 `getResource()`：

```java
import redis.clients.jedis.Jedis;
import redis.clients.jedis.JedisPool;

/** 只暴露一个方法：把连接交给你用，用完由框架负责归还 */
interface CallWithJedis {
  void call(Jedis jedis);
}

class RedisPool {

  private final JedisPool pool;

  public RedisPool() {
    this.pool = new JedisPool();
  }

  public void execute(CallWithJedis caller) {
    try (Jedis jedis = pool.getResource()) { // 连接的生命周期由 execute 掌管
      caller.call(jedis);
    }
  }
}
```

使用者必须提供一个回调类，框架在 try-with-resources 里把连接交给它。调用方从始至终没有 Jedis 的「所有权」，自然也就谈不上忘记归还——归还这件事已经不是使用者的责任了。

## Lambda 让回调写起来不再臃肿

可是每访问一次 Redis 就要写一个匿名内部类，样板代码实在啰嗦，代码看起来也臃肿。好在 `CallWithJedis` 只有一个抽象方法，Java 8 的 Lambda 表达式可以完美替代它：

```java
public class JedisTest {

  public static void main(String[] args) {
    Redis redis = new Redis(); // 即上文的 RedisPool
    redis.execute(jedis -> {
      // do something with jedis
    });
  }
}
```

代码一下子清爽了，封装的价值也真正体现出来：安全约束没丢，书写体验反而更好。

## 闭包不能改外部变量：Holder 出场

Lambda 想往外带数据时会撞上一堵语法墙：Java 不允许在闭包内修改外部局部变量的值。比如想取一个 zset 的基数：

```java
long count = 0;
redis.execute(jedis -> {
  count = jedis.zcard("codehole"); // 此处编译报错
});
System.out.println(count);
```

编译器给出的提示是 `Local variable count defined in an enclosing scope must be final or effectively final`，要求这个变量是 final 或事实上的 final。那就加上 final 试试？又会得到另一个错误：`The final local variable count cannot be assigned`，意思是 final 变量在闭包内根本不许赋值。两条路都堵死了。

破局的办法是加一层可变的包装容器，把值放进对象里，让闭包修改的是**对象的状态**而不是变量本身：

```java
class Holder<T> {
  private T value;

  public Holder() {
  }

  public Holder(T value) {
    this.value = value;
  }

  public void value(T value) {
    this.value = value;
  }

  public T value() {
    return value;
  }
}

public class JedisTest {

  public static void main(String[] args) {
    Redis redis = new Redis();
    Holder<Long> countHolder = new Holder<>();
    redis.execute(jedis -> {
      long count = jedis.zcard("codehole");
      countHolder.value(count); // 修改的是 Holder 对象的状态
    });
    System.out.println(countHolder.value());
  }
}
```

绕了一圈，代码多了一层略显繁琐的包装，但这就是对程序员的硬约束：想从回调里取出结果，就必须老老实实声明一个 Holder。理解了这一点，这套封装用起来就不会别扭。

## 给 Jedis 补上缺失的重试机制

还有一类常见故障：Jedis 默认不提供重试。网络稍有抖动就可能大面积报错；更常见的情形是连接在池里空闲太久，被服务端主动掐断，等到下次真正要用它时，第一条命令就会抛出连接异常，用户看到的就是一个莫名其妙的报错。相比之下，Python 客户端 redis-py 在遇到连接错误时会自动重连并重发指令，体验平顺得多。

好在我们已经把连接访问收敛到 `execute` 这一个方法里，加重试只需要改一个地方：

```java
class Redis {

  private final JedisPool pool;

  public Redis() {
    this.pool = new JedisPool();
  }

  public void execute(CallWithJedis caller) {
    try (Jedis jedis = pool.getResource()) {
      try {
        caller.call(jedis);
      } catch (JedisConnectionException e) {
        caller.call(jedis); // 连接异常，重试一次
      }
    }
  }
}
```

这里有个细节值得留意：如果那条连接确实已经被服务端断开，复用同一个 Jedis 对象重试大概率仍然失败；更严谨的做法是先关掉坏连接，再从池里重新借一个，然后执行第二遍。另外，重试次数也不能无限叠加——网络真出问题时无限重试只会把线程池也拖进去，人逝不可复生，要节哀顺变，重试一两次之后就干脆地抛出去。

## 收尾：把封装补完整

回顾一下这套封装的演进路径：

| 阶段 | 写法 | 解决的问题 |
| --- | --- | --- |
| 直接借连接 | `pool.getResource()` + 手动 close | 无（异常时泄漏） |
| 自动归还 | try-with-resources | 异常路径下的连接泄漏 |
| 硬约束 | 回调式 `RedisPool` | 约束队友，消除「忘记写」 |
| 可读性 | Lambda 表达式 | 消除匿名内部类的样板代码 |
| 取回结果 | `Holder<T>` 包装 | 绕过闭包不可修改外部变量的限制 |
| 容错 | 捕获 `JedisConnectionException` 重试 | 网络抖动与空闲连接被断开 |

囿于篇幅，上面的代码还称不上完整：连接参数（host、port、password、超时）没有配置，连接池的最大连接数、最大空闲数、借连接超时这些关键参数也都没有涉及。这些细节恰好是生产环境里最容易被忽略、又最容易出问题的地方，就留作练习：自己动手，把这份封装补成一个能直接放进项目里用的组件吧。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
