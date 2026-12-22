---
title: "Redis PubSub：轻量级消息多播的工作原理与代价"
published: 2023-09-28
description: "从消息多播的诉求出发，剖析 Redis PubSub 的发布订阅机制、阻塞监听与模式订阅，拆解消息体结构，并说清它不持久化带来的三点硬伤。"
tags: ["Redis", "PubSub", "消息多播", "发布订阅", "消息队列"]
category: "Redis"
draft: false
---
前面聊过用 list 配合 `blpop` 搭出来的消息队列，它本质上是点对点的：一条消息被一个消费者取走就没了。这种模型在很多场景下够用，但它有一个天然的短板——**不支持消息的多播**。

![图 01](/images/juejin/redis/juejin-redis-deep-17-redis-pubsub-multicast-01.png)

## 消息多播：把多个消费组彻底拆开

所谓多播，就是生产者只产出一次消息，由中间件负责把这份消息复制成多份，投递到多个消息队列中，每个队列再由各自的消费组独立消费。这是分布式系统里非常常见的解耦手段：几个消费组的逻辑可以分别落在不同的子系统里，各自演进、各自扩容、互不感知。

如果中间件只支持点对点，那想让三套逻辑都拿到同一条消息，就只能把这三种处理逻辑串成一条链，塞进同一个子系统里连续消费。这等于把强耦合从业务层搬到了中间件层，之后任何一个环节的改动都会牵连整条链路。

![图 02](/images/juejin/redis/juejin-redis-deep-17-redis-pubsub-multicast-02.png)

## PubSub：独立于五大数据类型的模块

多播语义没法用那五种基本数据类型表达——String、List、Hash、Set、ZSet 描述的都是状态，而不是订阅关系。所以 Redis 单独开了一个模块来做这件事，名字叫 **PubSub**（Publisher/Subscriber，发布者订阅者模型）。下面用 Python 客户端做一个最小演示，把订阅、发布、收取三个动作放在一条连接上，方便观察协议行为：

```python
# -*- coding: utf-8 -*-
import time
import redis

client = redis.StrictRedis()
p = client.pubsub()
p.subscribe("codehole")        # 发出订阅指令

time.sleep(1)                  # 等订阅成功的确认消息回到本地
print(p.get_message())         # 收到订阅反馈控制消息

client.publish("codehole", "java comes")
time.sleep(1)
print(p.get_message())         # 拿到第一条业务消息

client.publish("codehole", "python comes")
time.sleep(1)
print(p.get_message())
print(p.get_message())         # 没有消息可取时返回 None，不是阻塞等待
```

执行结果大致如下：

```
{'pattern': None, 'type': 'subscribe', 'channel': 'codehole', 'data': 1}
{'pattern': None, 'type': 'message', 'channel': 'codehole', 'data': 'java comes'}
{'pattern': None, 'type': 'message', 'channel': 'codehole', 'data': 'python comes'}
None
```

![图 03](/images/juejin/redis/juejin-redis-deep-17-redis-pubsub-multicast-03.png)

几个细节值得说明：

- 客户端执行 `subscribe` 之后，Redis 会立刻回一条反馈，告知订阅成功；但因为命令和回复都要经过网络，代码里必须稍等一下，再调 `get_message` 才能取到这条反馈。
- `publish` 发出后同理，要等一小会儿才能取到消息。
- `get_message` 是非阻塞的：当前队列里没东西就返回 `None`，把“有没有消息”的判断权交还给调用方。

## 生产与消费必须拆成两条连接

上面的例子其实偷偷用了两条 Redis 连接。这不是风格问题，而是协议约束：**连接一旦进入订阅模式，就不能再执行其它普通命令**。所以发布者和订阅者天然要落在不同的连接上。

进一步说，生产环境里也很少有把生产者和消费者塞进同一个线程的写法——真要那样，直接函数调用就行，何必绕一层中间件。把两端拆开后，代码长这样。

消费者：

```python
# -*- coding: utf-8 -*-
import time
import redis

client = redis.StrictRedis()
p = client.pubsub()
p.subscribe("codehole")

while True:
    msg = p.get_message()
    if not msg:
        time.sleep(1)          # 没消息就歇一会儿，典型的轮询写法
        continue
    print(msg)
```

生产者：

```python
# -*- coding: utf-8 -*-
import redis

client = redis.StrictRedis()
client.publish("codehole", "python comes")
client.publish("codehole", "java comes")
client.publish("codehole", "golang comes")
```

注意启动顺序：**必须先让消费者订阅上，再跑生产者**。同时启动多个消费者进程，每一个都会打印出完全相同的消息序列：

```
{'pattern': None, 'type': 'subscribe', 'channel': 'codehole', 'data': 1}
{'pattern': None, 'type': 'message', 'channel': 'codehole', 'data': 'python comes'}
{'pattern': None, 'type': 'message', 'channel': 'codehole', 'data': 'java comes'}
{'pattern': None, 'type': 'message', 'channel': 'codehole', 'data': 'golang comes'}
```

第一行是订阅成功通知，会很快打印出来；后面三行则会在生产者执行的那一刻陆续出现。这就是多播：一个生产者，一份消息，N 个订阅者都拿到完整副本。

## 用 listen 替掉轮询

轮询 `get_message` + `sleep(1)` 的写法有个老问题：最坏情况下消息要在队列里干等一秒才被发现，处理及时性完全取决于休眠间隔。前面讲 list 队列时我们用 `blpop` 替代了手工轮询，PubSub 也提供了同等级的能力——`listen`，它会阻塞地等待消息到来：

```python
# -*- coding: utf-8 -*-
import redis

client = redis.StrictRedis()
p = client.pubsub()
p.subscribe("codehole")

for msg in p.listen():         # 阻塞迭代，有新消息才产生一次循环
    print(msg)
```

代码更短，而且消息到达的瞬间就会被处理掉，不用再牺牲一个 `sleep` 的随机等待窗口。

## 模式订阅：一次匹配一批频道

按名称订阅时，消费者必须显式列出所有关心的频道，想多订一个就得多发一条指令：

```sh
> subscribe codehole.image codehole.text codehole.blog
1) "subscribe"
2) "codehole.image"
3) (integer) 1
1) "subscribe"
2) "codehole.text"
3) (integer) 2
1) "subscribe"
2) "codehole.blog"
3) (integer) 3
```

此后的消息只要发到这三个频道，这个消费者都能收到：

```sh
> publish codehole.image https://www.google.com/dudo.png
(integer) 1
> publish codehole.text "你好，欢迎加入码洞"
(integer) 1
> publish codehole.blog '{"content": "hello, everyone", "title": "welcome"}'
(integer) 1
```

麻烦在于：如果生产者新开了一个 `codehole.group` 频道，客户端必须同步改代码、加订阅，否则这条新频道的消息就收不到。为了免掉这种手工登记，Redis 提供了模式订阅（Pattern Subscribe），用通配符一次圈定一批频道，生产者后续新增同模式频道时，消费者无需任何改动即可收到：

```sh
> psubscribe codehole.*   # 订阅 codehole. 开头的一类频道
1) "psubscribe"
2) "codehole.*"
3) (integer) 1
```

返回值里第一个元素从 `subscribe` 变成了 `psubscribe`，这是区分普通订阅和模式订阅确认的标记。

## 一条 PubSub 消息长什么样

回头看前面打印出来的字典，四个字段各有职责：

| 字段 | 含义 |
| --- | --- |
| `data` | 消息正文，字符串类型 |
| `channel` | 该消息所属的频道名 |
| `type` | 消息类别。普通业务消息为 `message`；控制类消息则有 `subscribe`、`unsubscribe`（普通订阅与取消）和 `psubscribe`、`punsubscribe`（模式订阅与取消） |
| `pattern` | 该消息是通过哪个模式匹配到的；若走的是普通 `subscribe`，此字段为空 |

理解 `type` 尤其重要：一次订阅会先收到一条控制消息，如果你不做类型过滤就直接把 `data` 当业务数据解析，第一口就会咬到 `1` 这个订阅计数。

## PubSub 的三个硬伤

PubSub 的投递模型极其简单：生产者把消息交给 Redis，Redis 立刻转发给当下在线的订阅者。简单带来的代价也很直接：

1. **没有订阅者，消息凭空消失。** Redis 不会为未来的消费者缓存任何东西，此刻没人听，这条消息就作废。
2. **消费者断线期间的消息彻底丢失。** 假设有三个订阅者，其中一个掉线，生产者继续发送，另外两个照常收到；掉线的那位重连之后，断连窗口内的所有消息对它而言已经永远不存在了，没有任何补发机制。
3. **Redis 重启即清空。** PubSub 的消息完全不持久化。宕机重启相当于所有消费者同时消失，此间投递的消息一律丢弃。

这三条合在一起，意味着 PubSub 只适合“丢了也无所谓”的广播场景，比如配置变更通知、缓存失效广播、连接状态同步这类可由其它途径兜底的信令。它做不了有状态、要求可靠投递的业务消息队列——这也正是 Redis 作者另外开了一个叫 Disque 的项目来做多播消息队列的原因，只是该项目长期停留在 Beta 阶段，迟迟没有正式 Release，客户端 SDK 倒是攒下了不少。

## 结语

Redis 5.0 引入了 Stream 数据类型，把持久化消息队列、消费组、消息回溯这些能力一次性补齐了。有了 Stream，PubSub 的适用面进一步收窄——需要可靠性的多播走 Stream，只剩下纯粹的低延迟信令广播还留给 PubSub。关于 Stream 的用法，后续章节会单独展开。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
