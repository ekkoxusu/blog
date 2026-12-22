---
title: "Redis 事务：从 multi/exec 到 watch 乐观锁的并发实践"
published: 2023-09-20
description: "剖析 Redis 事务的 multi/exec 机制与原子性边界，结合 pipeline 和 watch 乐观锁实现并发安全的余额加倍。"
tags: ["Redis", "事务", "乐观锁", "并发控制", "Java"]
category: "Redis"
draft: false
---
关系型数据库把事务做成了完整模型，原子性、一致性、隔离性、持久性缺一不可。Redis 也提供事务，但它走的是轻量路线：命令简单、模型不严格。理解这一差异，比记住几个命令更重要。

## 事务的基本形态

在传统数据库里，一个事务通常围绕 begin、commit、rollback 展开，代码结构大致如下。

```java
begin();
try {
    command1();
    command2();
    commit();
} catch (Exception e) {
    rollback();
}
```

Redis 把这三个动作对应为 multi、exec、discard：multi 标记事务开始，exec 触发事务队列执行，discard 丢弃队列中的命令。

```
> multi
OK
> incr books
QUEUED
> incr books
QUEUED
> exec
(integer) 1
(integer) 2
```

从执行过程看，命令在 exec 之前不会真正执行，而是先进入服务端的事务队列；收到 exec 后，Redis 才按顺序执行队列并一次性返回结果。由于 Redis 的命令执行是单线程模型，事务队列执行期间不会被其他客户端的命令插入，因此具备“串行化”的执行效果。

![图 01](/images/juejin/redis/juejin-redis-deep-16-redis-transactions-watch-optimistic-lock-01.png)

图中的 QUEUED 是一个简单字符串状态回复，含义是命令已成功入队。它和 OK 一样，只表示服务端接收成功，并不代表命令已经执行。

## 原子性的边界

事务原子性通常意味着“要么全部成功，要么全部失败”。Redis 事务是否满足这一点？先看一个刻意制造运行时错误的例子。

```
> multi
OK
> set books iamastring
QUEUED
> incr books
QUEUED
> set poorman iamdesperate
QUEUED
> exec
1) OK
2) (error) ERR value is not an integer or out of range
3) OK
> get books
iamastring
> get poorman
iamdesperate
```

第二条命令试图对字符串执行自增，运行时失败；但第三条命令仍然继续执行，poorman 也被成功写入。由此可见，Redis 事务在执行阶段遇到错误不会自动回滚前面或后面的命令。它保证的是命令队列不被其他事务打断，也就是隔离性中的串行化，而不是传统意义上的原子性。

需要区分两类错误：命令在入队阶段就有语法或参数格式问题时，EXEC 可能直接拒绝执行并清空事务；而命令已经入队、在 EXEC 执行时才暴露的数据类型错误，不会触发回滚。

## discard：放弃整个队列

如果事务还没提交就决定取消，可以使用 discard。它会清空事务队列中的所有命令，效果等同于 multi 与 discard 之间的命令从未入队。

```
> get books
(nil)
> multi
OK
> incr books
QUEUED
> incr books
QUEUED
> discard
OK
> get books
(nil)
```

exec 与 discard 都会结束当前事务。前者执行队列，后者丢弃队列，二者只能选其一。

## 用 pipeline 降低网络开销

事务中的每条命令都要先从客户端发送到服务端并等待入队回复。事务较大时，网络往返次数会线性增长。实际工程里通常把事务和 pipeline 结合使用，将多次网络交互压缩成一次。以 Python 客户端为例：

```py
pipe = redis.pipeline(transaction=True)
pipe.multi()
pipe.incr('books')
pipe.incr('books')
values = pipe.execute()
```

这里的 transaction=True 让 pipeline 以事务模式执行；多条命令会先打包发送，再由 execute 统一触发。注意 pipeline 解决的是网络往返效率，事务解决的是命令队列的连续执行，两者职责不同。

## watch：乐观锁式的并发控制

考虑一个账户余额场景：Redis 中保存整数余额，两个客户端都要把余额乘以某个倍数。Redis 没有 multiplyby 这类命令，只能先读出余额，在内存中计算，再写回。并发执行时，读改写之间可能被其他客户端插入，导致结果丢失更新。

分布式锁是一种悲观锁方案：先加锁，再执行，再释放。Redis 还提供另一种思路——watch 机制，它属于乐观锁。客户端在事务开始前盯住一个或多个 key；执行 exec 时，如果这些 key 在 watch 之后被修改过（包括当前客户端自己的修改），事务就会被放弃。

典型流程如下：

```py
while True:
    do_watch()
    commands()
    multi()
    send_commands()
    try:
        exec()
        break
    except WatchError:
        continue
```

命令层面的效果可以这样观察：

```
> watch books
OK
> incr books
(integer) 1
> multi
OK
> incr books
QUEUED
> exec
(nil)
```

因为 books 在 watch 之后被改动，exec 返回 nil，表示事务执行失败。不同客户端对此的封装不同：redis-py 通常抛出 WatchError；Jedis 则返回 null，需要调用方自行检查。

**一个关键限制**：watch 必须放在 multi 之前。Redis 不允许在 multi 与 exec 之间执行 watch，否则会报错。

## Python 与 Java 实现余额加倍

先看 Python。核心是循环重试：watch、读取、计算、multi、写入、exec；若捕获 WatchError 就重试。

```py
import redis

def key_for(user_id):
    return 'account_{}'.format(user_id)

def double_account(client, user_id):
    key = key_for(user_id)
    while True:
        pipe = client.pipeline(transaction=True)
        pipe.watch(key)
        value = int(pipe.get(key))
        value *= 2
        pipe.multi()
        pipe.set(key, value)
        try:
            pipe.execute()
            break
        except redis.WatchError:
            continue
    return int(client.get(key))

client = redis.StrictRedis()
user_id = 'abc'
client.setnx(key_for(user_id), 5)
print(double_account(client, user_id))
```

Java 使用 Jedis 时，逻辑相同，只是用 Transaction 对象承载 multi 之后的命令：

```java
Jedis jedis = new Jedis();
String userId = "abc";
String key = keyFor(userId);
jedis.setnx(key, String.valueOf(5));
System.out.println(doubleAccount(jedis, userId));
jedis.close();

public static int doubleAccount(Jedis jedis, String userId) {
    String key = keyFor(userId);
    while (true) {
        jedis.watch(key);
        int value = Integer.parseInt(jedis.get(key));
        value *= 2;
        Transaction tx = jedis.multi();
        tx.set(key, String.valueOf(value));
        List<Object> res = tx.exec();
        if (res != null) {
            break;
        }
    }
    return Integer.parseInt(jedis.get(key));
}

public static String keyFor(String userId) {
    return String.format("account_%s", userId);
}
```

两种语言写法长度接近，但 Java 需要显式声明类型和 Transaction，Python 则把事务细节封装在 pipeline 中。

## 思考：为什么 Redis 事务不支持回滚

这是设计取舍。Redis 追求简单与高性能，事务模型没有引入 undo 日志、回滚段等复杂机制。事务中的多数错误属于开发阶段的编程错误，例如对字符串执行 incr；Redis 更倾向于让错误尽早暴露，而不是在执行阶段承担回滚成本。它通过 multi/exec 保证命令队列连续执行，通过 discard 提供提交前取消，通过 watch 让客户端在乐观并发冲突时重试，这套组合足以覆盖大量轻量级原子操作场景，但不应被当成关系型数据库事务的替代品。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
