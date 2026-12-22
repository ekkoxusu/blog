---
title: "Redis 漏斗限流：从单机模型到 Redis-Cell 原子指令"
published: 2023-07-27
description: "从漏斗模型讲起，剖析单机漏斗限流实现、分布式化难点，以及基于 Redis-Cell 的原子限流指令用法与重试策略。"
tags: ["Redis", "限流", "漏斗算法", "Redis-Cell", "分布式"]
category: "Redis"
draft: false
---
限流方案有很多种，漏斗限流是其中工程落地最广的一种。它的灵感来自现实中的漏斗——一个容量有限、漏嘴持续滴水的容器。理解这个物理模型，几乎就理解了算法本身。

## 漏斗模型的直觉

![图 01](/images/juejin/redis/juejin-redis-deep-09-redis-funnel-rate-limiting-01.png)

把漏斗的漏嘴堵住，然后不断往里灌水，水位会一路上升，直到撞到容量上限，再灌就溢出了。此时松开漏嘴，水开始往下淌，腾出一部分空间，于是又能够继续灌。这里有两种典型状态：

- 漏嘴的流速大于灌水的速度：漏斗永远灌不满，水位会稳定在某个位置，此后的每一次灌水都不会被拒绝。
- 漏嘴的流速小于灌水的速度：漏斗迟早会满，灌满之后就必须暂停灌水，等待漏斗自己腾出空位。

![图 02](/images/juejin/redis/juejin-redis-deep-09-redis-funnel-rate-limiting-02.png)

映射到系统限流上，漏斗的剩余空间就是当前行为还能继续执行多少次，漏嘴的流速就是系统允许该行为的最大频率。这两个参数分别对应容量（capacity）与漏水速率（leaking_rate）。

## 单机漏斗的具体实现

先看 Python 版本，把模型直接翻译成代码，最便于理解：

```py
# coding: utf8

import time

class Funnel(object):

    def __init__(self, capacity, leaking_rate):
        self.capacity = capacity            # 漏斗容量
        self.leaking_rate = leaking_rate    # 漏嘴流水速率
        self.left_quota = capacity          # 漏斗剩余空间
        self.leaking_ts = time.time()       # 上一次漏水时间

    def make_space(self):
        now_ts = time.time()
        delta_ts = now_ts - self.leaking_ts          # 距离上一次漏水过去了多久
        delta_quota = delta_ts * self.leaking_rate   # 又可以腾出不少空间了
        if delta_quota < 1:                          # 腾出的空间太小，那就等下次吧
            return
        self.left_quota += delta_quota               # 增加剩余空间
        self.leaking_ts = now_ts                     # 记录漏水时间
        if self.left_quota > self.capacity:          # 剩余空间不得高于容量
            self.left_quota = self.capacity

    def watering(self, quota):
        self.make_space()
        if self.left_quota >= quota:                 # 判断剩余空间是否足够
            self.left_quota -= quota
            return True
        return False

funnels = {}  # 所有的漏斗

# capacity     漏斗容量
# leaking_rate 漏嘴流水速率 quota/s
def is_action_allowed(user_id, action_key, capacity, leaking_rate):
    key = '%s:%s' % (user_id, action_key)
    funnel = funnels.get(key)
    if not funnel:
        funnel = Funnel(capacity, leaking_rate)
        funnels[key] = funnel
    return funnel.watering(1)

for i in range(20):
    print is_action_allowed('laoqian', 'reply', 15, 0.5)
```

同样的逻辑换成 Java，实现上需要注意整型运算的边界：

```java
public class FunnelRateLimiter {

  static class Funnel {
    int capacity;       // 漏斗容量
    float leakingRate;  // 漏水速率
    int leftQuota;      // 剩余空间
    long leakingTs;     // 上一次漏水时间

    public Funnel(int capacity, float leakingRate) {
      this.capacity = capacity;
      this.leakingRate = leakingRate;
      this.leftQuota = capacity;
      this.leakingTs = System.currentTimeMillis();
    }

    void makeSpace() {
      long nowTs = System.currentTimeMillis();
      long deltaTs = nowTs - leakingTs;
      int deltaQuota = (int) (deltaTs * leakingRate);
      if (deltaQuota < 0) {          // 间隔时间太长，整数数字过大溢出
        this.leftQuota = capacity;
        this.leakingTs = nowTs;
        return;
      }
      if (deltaQuota < 1) {          // 腾出空间太小，最小单位是1
        return;
      }
      this.leftQuota += deltaQuota;
      this.leakingTs = nowTs;
      if (this.leftQuota > this.capacity) {
        this.leftQuota = this.capacity;
      }
    }

    boolean watering(int quota) {
      makeSpace();
      if (this.leftQuota >= quota) {
        this.leftQuota -= quota;
        return true;
      }
      return false;
    }
  }

  private Map<String, Funnel> funnels = new HashMap<>();

  public boolean isActionAllowed(String userId, String actionKey, int capacity, float leakingRate) {
    String key = String.format("%s:%s", userId, actionKey);
    Funnel funnel = funnels.get(key);
    if (funnel == null) {
      funnel = new Funnel(capacity, leakingRate);
      funnels.put(key, funnel);
    }
    return funnel.watering(1); // 需要1个quota
  }
}
```

整个算法的核心在 `make_space`：每次灌水之前先触发一次“漏水”，根据已经流逝的时间与漏水速率的乘积，算出这期间能腾出多少空间，再把它加回剩余空间，并以容量为上限截断。Java 版本额外处理了 `deltaQuota < 0` 的情况，这是时间跨度过大导致整型溢出的兜底，此时直接把漏斗重置为满容量即可。

值得注意的是，漏斗对象占用的内存与请求频率无关——无论 QPS 是 10 还是 10 万，一个 key 对应一个固定大小的结构，这正是漏斗算法相对滑动窗口等方案在内存上的优势。

## 分布式场景下的障碍

单机实现放在集群里立刻失效：每个节点各自维护一份漏斗，限流阈值被成倍放大。那么能不能用 Redis 的基础数据结构来做分布式漏斗？

顺着 Funnel 的几个字段往下想，很容易得出方案：把 capacity、leaking_rate、left_quota、leaking_ts 存成一个 Hash，每次请求把整个 Hash 取出来，在应用内存里完成计算，再把更新后的字段写回 Hash。逻辑上完全可行，但有一个绕不过去的坎——原子性。

“读取 Hash → 内存计算 → 回填 Hash”是三个独立的步骤，Redis 单条命令不会把它们捆在一起。如果同时有两个请求读到同一份状态，各自算出新值再写回，就出现了经典的读改写竞态，限流结果会失真。要解决只能加锁，而加锁意味着要处理“加锁失败”：

- 选择重试：CPU 空转，吞吐下降，高并发下还可能互相争抢。
- 选择放弃：请求被误判拒绝，用户体验受损，也偏离了限流的初衷。

两条路都不理想，同时代码复杂度被显著抬高。这个问题，正是 Redis 官方模块 redis-cell 要解决的。

## Redis-Cell：把算法塞进一条原子指令

Redis 4.0 引入了模块机制，redis-cell 就是其中一个基于漏斗算法的限流模块。它把“取状态、算空间、写回状态”全部封装在服务端的一次执行里，对外只暴露一条指令，天然原子。

![图 03](/images/juejin/redis/juejin-redis-deep-09-redis-funnel-rate-limiting-03.png)

这条指令是 `cl.throttle`，参数看起来多，其实结构很清晰：

```
> cl.throttle laoqian:reply 15 30 60 1
                      ▲     ▲  ▲  ▲  ▲
                      |     |  |  |  └───── need 1 quota (可选参数，默认值也是1)
                      |     |  └──┴─────── 30 operations / 60 seconds 这是漏水速率
                      |     └───────────── 15 capacity 这是漏斗容量
                      └─────────────────── key laoqian
```

上面这条指令的含义是：针对“用户老钱的回复行为”，允许的频率为每 60 秒最多 30 次（漏水速率），漏斗初始容量为 15。也就是说，一开始可以连发 15 条回复，之后就必须受漏水速率约束。可以看到，漏水速率在这里用“操作次数 / 时间窗口”两个参数表达，而不是单机版里的一个浮点数——除法形式显然更直观，也避免了小数精度带来的歧义。

不带最后一个参数时，默认每次消耗 1 个 quota：

```
> cl.throttle laoqian:reply 15 30 60
1) (integer) 0   # 0 表示允许，1表示拒绝
2) (integer) 15  # 漏斗容量capacity
3) (integer) 14  # 漏斗剩余空间left_quota
4) (integer) -1  # 如果拒绝了，需要多长时间后再试(漏斗有空间了，单位秒)
5) (integer) 2   # 多长时间后，漏斗完全空出来(left_quota==capacity，单位秒)
```

返回的五个元素各有用途：第一个是本次请求的裁决结果；第二、三个让你能直接观测容量与当前余量；第四个是最有价值的——当请求被拒绝时，它已经替你算好了需要等待多少秒才能重试，直接拿这个值 sleep 即可，不想阻塞线程也可以丢进异步定时任务延后重试；第五个则给出了漏斗彻底恢复满容量所需的时间，适合用来做更粗粒度的调度。

有了这条指令，前面的分布式难题就迎刃而解了：不需要自己实现锁，不需要重试逻辑，也不需要担心多节点状态不一致，一次 `cl.throttle` 调用就是一次完整的、原子的限流判断。

## 拒绝之后怎么办

限流不是为了把请求打死，而是为了保护背后的系统。拿到拒绝结果后，通常有三种处理姿态：

- 快速失败：直接把错误抛给上游，适合非核心路径或可降级的场景。
- 延迟重试：按返回的第四个元素 sleep 相应秒数再试一次，适合异步任务、消息消费这类可等待的路径。
- 降级放行：对写路径限流、对读路径降级，或者把超限请求转成“稍后处理”的响应。

关键在于：重试时间已经由指令返回，不需要业务方自己去做指数退避的估算，这让限流层和重试层的衔接变得非常简单。

## 思考

漏斗限流模块除了应用于 UGC（比如帖子、评论的发布频率控制），还能应用于哪些地方？例如短信验证码的发送、登录失败次数的平滑约束、开放 API 的配额管理、消息队列的消费速率控制等，都可以用漏斗模型替代粗糙的计数器加固定窗口。

## 拓展阅读

**Redis-Cell 作者 Itamar Haber 其人趣事**

![图 04](/images/juejin/redis/juejin-redis-deep-09-redis-funnel-rate-limiting-04.png)

Itamar Haber 的自我介绍颇为有趣，他把自己称作“自封”的 Redis 极客。更值得技术人注意的是，redis-cell 这个模块是用 Rust 写的。这意味着除了古老的 C 语言，Redis 模块同样可以用现代语言来开发——对很多想给 Redis 扩展能力又不想碰 C 的开发者来说，这是一个相当实在的好消息。作为程序员，学习这件事确实没有终点。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
