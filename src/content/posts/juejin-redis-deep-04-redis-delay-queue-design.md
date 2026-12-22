---
title: "用 Redis 搭建延时队列：从 list 阻塞读到 zset 精准调度"
published: 2023-06-17
description: "用 Redis 实现轻量消息队列与延时队列：list 阻塞读规避空轮询、处理空闲连接断开，zset 配合 zrem 与 Lua 完成到期任务调度。"
tags: ["Redis", "延时队列", "消息队列", "zset", "Lua"]
category: "Redis"
draft: false
---
## 轻量队列的取舍：为什么用 Redis 而不是专业 MQ

大多数团队做异步解耦，第一反应是掏出 RabbitMQ 或 Kafka。它们功能齐全，但功能齐全本身就是成本。以 RabbitMQ 为例，发一条消息之前要声明 Exchange、创建 Queue、把两者按某种规则绑定，发送时还要指定 routing-key、拼装头部属性；消费者侧同样要经历一遍这些准备动作。可现实中很多业务场景只有一组消费者，消息量不大、模型简单，却要为这套通用协议付出全部复杂度。

Redis 在这种场景下是个诱人的替代品：list 结构开箱即用，几条命令就能跑通生产与消费，应用不必再引入一整套中间件。代价也很明确——它不是专业的消息队列，没有 ack 机制，没有消息回溯，没有投递保证。如果业务对消息可靠性有极致要求（比如资金流水），请老老实实用专业 MQ。对于那些“丢一条也能接受、延迟容忍度明确”的任务，Redis 反而更划算。

## 用 list 搭一条最简异步队列

Redis 列表天然具备两端进出的语义：生产者用 `rpush` / `lpush` 入队，消费者用 `lpop` / `rpop` 出队。`rpush` 配 `lpop`（先进先出），或者 `lpush` 配 `rpop`（同样是先进先出），两种搭配效果等价，看代码喜好即可。

![图 01](/images/juejin/redis/juejin-redis-deep-04-redis-delay-queue-design-01.png)

```text
> rpush notify-queue apple banana pear
(integer) 3
> llen notify-queue
(integer) 3
> lpop notify-queue
"apple"
> llen notify-queue
(integer) 2
> lpop notify-queue
"banana"
> llen notify-queue
(integer) 1
> lpop notify-queue
"pear"
> llen notify-queue
(integer) 0
> lpop notify-queue
(nil)
```

从这段交互里能读出队列的完整生命周期：入队后长度累加，逐个弹出长度递减，队列空时 `lpop` 返回 `nil`。消费端的循环逻辑也就很直白了——不断 pop，拿到消息就处理，处理完继续 pop。

## 空轮询：消费端最容易踩的坑

问题恰恰出在队列空的那一瞬间。如果消费者不做任何节流，`lpop` 返回 `nil` 之后立刻再 pop，又一次 `nil`，如此往复，就是一个高速空转的死循环。后果有两条：消费者进程的 CPU 被白白烧掉；同时每一轮 pop 都会打到 Redis 上，几十个这样的客户端同时空转，Redis 的 QPS 会被硬生生拉高，慢查询也会随之显著增多。

最朴素的解法是让线程睡一会儿，1 秒通常就够：

```python
time.sleep(1)  # Python 端休眠 1 秒
```

```java
Thread.sleep(1000);  // Java 端休眠 1 秒
```

睡一觉之后，客户端 CPU 降下来了，Redis 的 QPS 也回归正常。

![图 02](/images/juejin/redis/juejin-redis-deep-04-redis-delay-queue-design-02.png)

## 阻塞读：把消息延迟压到接近零

睡眠方案有副作用：时效性变差。单个消费者意味着最坏情况下消息要等满 1 秒才会被取走；多消费者时因为各自的睡眠时刻错开，平均延迟会下降，但小注册任务量下仍不稳定。

把 sleep 时间调小当然能缓解，但那是拿 CPU 和 QPS 换延迟，并不优雅。Redis 提供了一组带阻塞语义的命令：`blpop` / `brpop`，前缀 `b` 即 blocking。队列有数据时它们和 `lpop` / `rpop` 行为一致；队列为空时，客户端不会立刻返回，而是进入服务端挂起状态，一旦有元素入队就立即被唤醒并返回结果。这样消费端既不需要轮询，延迟也几乎为零——用 `blpop` / `brpop` 直接替换原来的 pop 即可。

## 阻塞读的隐藏代价：空闲连接被断开

别急着收工，阻塞读还引出了一个新的边界情况：**空闲连接**。

当客户端长时间阻塞在 `blpop` 上，Redis 服务端会把它视为闲置连接而主动断开，以便回收资源。连接一断，阻塞中的命令会抛出异常。如果消费端代码只写了 `while(true)` 而不做异常处理，整个消费线程就可能直接崩溃退出，生产者往队列里塞再多消息也没人处理。

因此消费端必须做到两件事：捕获阻塞读可能抛出的异常；在异常后重建连接并重试。生产环境的消费循环通常写成“捕获异常 → 短暂退避 → 重新获取连接 → 继续消费”的结构，而不是假设连接永远健康。

## 加锁失败后怎么办：三种处理策略

分布式锁话题里通常只讲怎么加锁，很少讲加锁失败之后的处理。客户端抢锁没抢到，一般有三条路：直接抛出特定异常、sleep 后重试、把请求扔进延时队列稍后再试。三者的取舍取决于请求是同步的还是异步的。

| 策略 | 适用场景 | 代价 |
| --- | --- | --- |
| 抛异常通知用户重试 | 用户直接发起的同步请求 | 放弃当前请求，靠人工或前端延时重试，体验取决于交互设计 |
| sleep 后重试 | 冲突不频繁、队列很短 | 阻塞当前线程，后续消息被拖慢；遇到个别死锁 key 可能把线程彻底堵死 |
| 转入延时队列 | 异步消息处理任务 | 需要额外的调度组件，但能避开冲突窗口，不阻塞主消费链路 |

第一种策略本质上是对当前请求的放弃，用户在弹窗里看到错误、读完提示再点重试，人工操作的时间差天然形成了延时；也可以把重试逻辑放到前端，由前端代为延时重试。第二种策略的风险在于线程被占用：如果碰撞频繁，或者某把死活解不开的锁反复撞上，消息积压会越来越严重。所以对于后台异步任务，第三种策略最值得考虑——把冲突请求转移到另一个队列，等冲突窗口过去再处理。

## 用 zset 落地延时队列

延时队列的核心是“按到期时间排序，并只取出已到期的任务”，这正好是 zset 的强项。做法是：把消息序列化成字符串作为 `value`，把期望的处理时间戳作为 `score`，由若干工作线程轮询 zset，取出 `score` 小于当前时间的成员执行。之所以允许多个线程、多个进程一起轮询，是为了保证可用性——挂一个还有别的顶上；但并发随之带来新问题：同一个任务可能被多方同时取到，必须保证只被执行一次。

Python 版的核心骨架如下，关键在于 `zrem` 的返回值：

```python
def delay(msg):
    msg.id = str(uuid.uuid4())      # 保证 value 唯一
    value = json.dumps(msg)
    retry_ts = time.time() + 5      # 5 秒后重试
    redis.zadd("delay-queue", retry_ts, value)

def loop():
    while True:
        # 最多取 1 条已到期任务
        values = redis.zrangebyscore("delay-queue", 0, time.time(), start=0, num=1)
        if not values:
            time.sleep(1)           # 队列空，休息 1 秒
            continue
        value = values[0]
        success = redis.zrem("delay-queue", value)   # 尝试从队列移除
        if success:                 # 只有真正删掉的人才有处理权
            msg = json.loads(value)
            handle_msg(msg)
```

多进程环境下，取任务与删任务是两个独立命令，多个实例完全可能拿到同一条消息；`zrem` 只会让其中一个返回成功，它决定了谁是这条任务的唯一属主。这种“先取后抢”的写法足够简单，但要注意给 `handle_msg` 加上异常捕获，避免个别任务失败导致整个循环退出。

Java 版本借助 fastjson 完成序列化，泛型嵌套时需要 `TypeReference` 来保留类型信息：

```java
import java.lang.reflect.Type;
import java.util.Set;
import java.util.UUID;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.TypeReference;

import redis.clients.jedis.Jedis;

public class RedisDelayingQueue<T> {

  static class TaskItem<T> {
    public String id;
    public T msg;
  }

  // fastjson 序列化带泛型的对象时，需要 TypeReference 保留类型
  private Type TaskType = new TypeReference<TaskItem<T>>() {
  }.getType();

  private Jedis jedis;
  private String queueKey;

  public RedisDelayingQueue(Jedis jedis, String queueKey) {
    this.jedis = jedis;
    this.queueKey = queueKey;
  }

  public void delay(T msg) {
    TaskItem<T> task = new TaskItem<T>();
    task.id = UUID.randomUUID().toString();      // 分配唯一 id，保证 value 唯一
    task.msg = msg;
    String s = JSON.toJSONString(task);          // 序列化
    jedis.zadd(queueKey, System.currentTimeMillis() + 5000, s);  // 5 秒后到期
  }

  public void loop() {
    while (!Thread.interrupted()) {
      // 只取一条到期任务
      Set<String> values = jedis.zrangeByScore(queueKey, 0, System.currentTimeMillis(), 0, 1);
      if (values.isEmpty()) {
        try {
          Thread.sleep(500);                     // 歇会继续
        } catch (InterruptedException e) {
          break;
        }
        continue;
      }
      String s = values.iterator().next();
      if (jedis.zrem(queueKey, s) > 0) {         // 抢到了处理权
        TaskItem<T> task = JSON.parseObject(s, TaskType);
        this.handleMsg(task.msg);
      }
    }
  }

  public void handleMsg(T msg) {
    System.out.println(msg);
  }

  public static void main(String[] args) {
    Jedis jedis = new Jedis();
    RedisDelayingQueue<String> queue = new RedisDelayingQueue<>(jedis, "q-demo");
    Thread producer = new Thread() {
      public void run() {
        for (int i = 0; i < 10; i++) {
          queue.delay("codehole" + i);
        }
      }
    };
    Thread consumer = new Thread() {
      public void run() {
        queue.loop();
      }
    };
    producer.start();
    consumer.start();
    try {
      producer.join();
      Thread.sleep(6000);          // 等所有任务到期
      consumer.interrupt();
      consumer.join();
    } catch (InterruptedException e) {
    }
  }
}
```

## 用 Lua 消除无效争抢

上面的实现存在资源浪费：所有并发轮询者都能从 `zrangeByScore` 看到同一条到期任务，然后一起去抢 `zrem`，抢输的人这趟读取等于白做。任务越多、并发越高，这种无效读取就越可观。

改进思路是把“读到期任务”与“删除该任务”合成一个原子操作，交给服务器端执行——用 Lua scripting 把 `zrangebyscore` 和 `zrem` 打包。由于 Redis 执行 Lua 脚本期间不会被其他命令打断，多个进程之间抢任务时，脚本只会让一条任务被成功取走一次，省掉了重复读取与竞争开销，也让代码从“先取后删、靠返回值判断”收敛为一次原子领取。

## 留给你的两个思考

1. Redis 作为消息队列为什么不能保证 100% 的可靠性？从 `lpop` 之后消费者崩溃的场景出发，想想消息去哪了。
2. 动手用 Lua scripting 重写延时队列的领取逻辑，把 `zrangebyscore` 与 `zrem` 原子化，并与上面的 Java 实现对比行为差异。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
