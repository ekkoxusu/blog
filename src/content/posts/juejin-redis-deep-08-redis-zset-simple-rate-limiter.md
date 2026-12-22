---
title: "断尾求生：Redis ZSet 简单限流实战"
published: 2023-07-18
description: "围绕 Redis ZSet 实现简单滑动窗口限流，拆解时间窗口维护、Pipeline 提效与冷数据过期，并说明适用边界。"
tags: ["Redis", "限流", "ZSet", "滑动窗口", "后端"]
category: "Redis"
draft: false
---
## 限流不是“拒绝一切”，而是给系统留出呼吸空间

在分布式系统里，处理能力始终有上限。突发流量如果不加约束，可能把数据库、下游服务甚至自身线程池一起拖垮。限流的思想可以用“断尾求生”来形容：在资源有限时，主动舍弃一部分请求，换取整体系统的可用性。类似的说法还有弃卒保车、壮士断腕，本质都是让系统在压力下做取舍。

除了保护系统，限流还有另一类常见目标：约束用户行为，避免垃圾请求。比如在 UGC 社区中，发帖、回复、点赞都需要严格受控，业务通常会规定某个行为在一段时间内最多允许发生多少次。超过次数就视为非法行为，并配合相应的惩处策略。

## 先定义接口，再谈实现

假设需求是：某个用户的某个行为，在指定时间内最多允许发生 N 次。可以先把接口定义出来：

```python
# 判断 user_id 的 action_key 行为在 period 秒内是否还允许发生
# max_count 是窗口内允许的最大次数
def is_action_allowed(user_id, action_key, period, max_count):
    return True

# 一分钟内最多回复 5 个帖子
can_reply = is_action_allowed("laoqian", "reply", 60, 5)
if can_reply:
    do_reply()
else:
    raise ActionThresholdOverflow()
```

接口看起来很简单，但背后要解决的是“滑动时间窗口”问题：窗口不能是固定的一分钟，而应该随当前时间向前移动。否则在整分钟边界附近，可能出现两倍于阈值的请求。

## 为什么选择 ZSet

ZSet 很适合承担这个任务。它的 score 可以排序，也能按范围删除；把行为发生时间作为 score，就能用时间戳圈出当前窗口。窗口之外的历史记录没有保留价值，可以直接砍掉。

那 member 填什么？它只需要保证唯一即可。UUID 当然可以，但占用空间更大；用毫秒时间戳更紧凑。同一个用户、同一种行为共用一个 ZSet，key 可以设计成 `hist:user:action` 的形式。

![图 01](/images/juejin/redis/juejin-redis-deep-08-redis-zset-simple-rate-limiter-01.png)

如图所示，每次行为都作为 ZSet 中的一个成员写入，score 记录发生时间。为了节省内存，只保留时间窗口内的行为记录；如果用户长期不活跃，窗口内为空，这个 ZSet 也应从内存中移除。后续用窗口内行为数量与阈值 `max_count` 比较，就能判断当前行为是否允许。

## 代码实现：一次行为维护一次窗口

下面用 Java 和 Jedis 展示核心实现。每个行为到来时，先记录本次行为，再清理窗口之前的记录，最后统计窗口内数量并设置过期时间。

```java
public class RedisSlidingWindowLimiter {

    private final Jedis jedis;

    public RedisSlidingWindowLimiter(Jedis jedis) {
        this.jedis = jedis;
    }

    public boolean isActionAllowed(String userId, String actionKey, int period, int maxCount) {
        String key = String.format("hist:%s:%s", userId, actionKey);
        long nowTs = System.currentTimeMillis();

        Pipeline pipe = jedis.pipelined();
        pipe.multi(); // 开启事务，把窗口维护操作串起来
        // 记录本次行为，score 和 member 都使用毫秒时间戳
        pipe.zadd(key, nowTs, String.valueOf(nowTs));
        // 删除窗口起点之前的行为记录
        pipe.zremrangeByScore(key, 0, nowTs - period * 1000L);
        // 统计当前窗口内的行为数量
        Response<Long> count = pipe.zcard(key);
        // 设置过期时间，避免冷用户长期占用内存；宽限 1 秒
        pipe.expire(key, period + 1);
        pipe.exec();
        pipe.close();

        return count.get() <= maxCount;
    }

    public static void main(String[] args) {
        Jedis jedis = new Jedis();
        RedisSlidingWindowLimiter limiter = new RedisSlidingWindowLimiter(jedis);
        for (int i = 0; i < 20; i++) {
            System.out.println(limiter.isActionAllowed("laoqian", "reply", 60, 5));
        }
    }
}
```

这段实现的关键参数和步骤可以拆开看：

1. **key 聚合**：`hist:userId:actionKey` 表示同一用户、同一行为共用一条时间线。
2. **写入行为**：当前毫秒时间戳同时作为 score 和 member。score 用于排序和范围删除，member 只负责唯一性。
3. **清理窗口外记录**：`zremrangeByScore(key, 0, nowTs - period * 1000L)` 删除早于窗口起点的成员。
4. **统计窗口内数量**：`zcard` 得到当前窗口中的行为数。
5. **判断阈值**：由于先写入再统计，第 `maxCount + 1` 次行为会得到超出阈值的数量，从而返回拒绝。
6. **过期清理**：`expire(key, period + 1)` 让冷用户的 ZSet 在一段时间后自动消失，宽限 1 秒是为了避免窗口边界附近过早过期。

整体思路就是：每一个行为到来时，都维护一次时间窗口；窗口外的记录全部清理，只保留窗口内的记录。ZSet 中真正重要的是 score，member 没有业务含义，只需要唯一。

## Pipeline 与事务的作用

这些 Redis 操作都针对同一个 key。如果逐条发送，每次都要经历一次网络往返；使用 Pipeline 可以把命令打包发送，显著减少 RTT，提高存取效率。代码中配合 `multi/exec`，让记录、清理、计数和过期设置在一个事务中顺序完成，`count.get()` 在 `exec()` 之后读取结果。

不过也要注意，这种方案并不是没有代价。它需要记录时间窗口内的每一次行为。如果窗口内允许的次数很大，比如限定 60 秒内操作不得超过 100 万次，那么 ZSet 可能积累百万级成员，内存占用和清理成本都会很高。这种场景就不适合继续使用简单限流。

## 适用边界与小结

简单限流的优点是语义直观、实现短小，滑动窗口也比固定窗口更平滑，适合阈值不高、窗口内记录量可控的场景，例如用户发帖、回复、点赞等行为限制。它的局限同样明显：窗口内每一次行为都要落一条记录，阈值越大，存储压力越高。

因此，这套方案可以理解为限流策略中的“简单应用”，仍有较大的提升空间。它用 ZSet 维护滑动时间窗口：score 圈出窗口、member 保证唯一、Pipeline 提升效率、expire 清理冷数据。下一节将引入更高级的漏斗限流，用来应对简单限流在空间和形态上的不足。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
