---
title: "四两拨千斤：用 Redis HyperLogLog 做海量 UV 去重统计"
published: 2023-07-03
description: "从 UV 去重统计的业务痛点出发，讲解 Redis HyperLogLog 的常用命令、误差表现、合并与空间成本，并用分桶与低位零计数实验拆解其估算原理。"
tags: ["Redis", "HyperLogLog", "UV统计", "去重计数", "概率算法"]
category: "Redis"
draft: false
---
网站每天要出报表，PV 通常好办：给每个页面配一个按日期区分的计数器，请求进来就递增，最后读计数即可。真正棘手的是 UV——它要求同一用户一天内的多次访问只算一次，因此每个请求都必须携带能唯一标识用户的 ID，未登录用户也一样。

最直观的方案是为每个页面建一个 Set，请求到来时执行 sadd，需要结果时执行 scard。逻辑上无懈可击，但成本很快会暴露：一个爆款页面若有几千万 UV，这个 Set 就要保存几千万个用户 ID；若这样的页面还有很多，存储开销会变得非常夸张。更关键的是，业务方真的需要 105 万和 106 万的精确差别吗？多数 UV 报表并不需要绝对精确。

![图 01](/images/juejin/redis/juejin-redis-deep-06-redis-hyperloglog-uv-counting-01.gif)

Redis 提供的 HyperLogLog 正是为这类“去重计数但允许小误差”的场景设计的。它是一种概率型数据结构，标准误差为 0.81%，用极小的固定空间换取可接受的估算精度。

## 两条核心命令与一次小实验

HyperLogLog 最常用的指令是 pfadd 和 pfcount：前者像 sadd 一样写入元素，后者像 scard 一样读取基数估算值。

```bash
127.0.0.1:6379> pfadd codehole user1
(integer) 1
127.0.0.1:6379> pfcount codehole
(integer) 1
127.0.0.1:6379> pfadd codehole user2
(integer) 1
127.0.0.1:6379> pfcount codehole
(integer) 2
127.0.0.1:6379> pfadd codehole user7 user8 user9 user10
(integer) 1
127.0.0.1:6379> pfcount codehole
(integer) 10
```

少量数据时结果看起来完全准确。继续灌数据，观察误差何时出现：

```python
# coding: utf-8
import redis

client = redis.StrictRedis()
for i in range(1000):
    client.pfadd("codehole", "user%d" % i)
    total = client.pfcount("codehole")
    if total != i + 1:
        print(total, i + 1)
        break
```

输出会在第 100 个元素附近出现不一致，例如 `99 100`。把规模放大到 10 万：

```python
import redis

client = redis.StrictRedis()
for i in range(100000):
    client.pfadd("codehole", "user%d" % i)
print(100000, client.pfcount("codehole"))
```

典型输出是 `100000 99723`，少了 277，误差约 0.277%。Java 调用方式也类似：

```java
Jedis jedis = new Jedis();
for (int i = 0; i < 100000; i++) {
    jedis.pfadd("codehole", "user" + i);
}
long total = jedis.pfcount("codehole");
System.out.printf("%d %d%n", 100000, total);
jedis.close();
```

再把这批数据重复写一遍，pfcount 仍返回 99723，说明它确实在去重。对 UV 报表而言，这个级别的误差通常完全可以接受。

## 命名来历、合并能力与空间边界

pf 是 HyperLogLog 发明人 Philippe Flajolet 的首字母缩写。

![图 02](/images/juejin/redis/juejin-redis-deep-06-redis-hyperloglog-uv-counting-02.jpg)

除了写入与计数，HyperLogLog 还提供 pfmerge，用于把多个 HyperLogLog 合并成一个。比如两个内容相近的页面需要合并 UV，或者把分片统计结果汇总，都可以先分别 pfadd，再用 pfmerge 合并，最后 pfcount。合并后的结果仍保持去重语义，而不是简单相加。

需要特别注意的是空间成本。HyperLogLog 不是“免费”的，一个稠密结构通常占用 12KB。单看 12KB 很小，但如果你要为上亿用户分别维护计数，总空间依然惊人；它更适合按页面、按天这类维度做聚合，而不是统计单个用户维度的数据。

Redis 还做了优化：计数较小时使用稀疏矩阵表示，占用远小于 12KB；当稀疏表示的体积超过阈值后，才会一次性转换为稠密矩阵，进入约 12KB 的固定空间形态。

## 原理：用低位零的最大长度猜测基数

这部分偏算法，如果只关心如何使用，可以先跳过。为了理解 HyperLogLog 为什么能用固定空间估算数量，先看一个简化模型：给定一串随机整数，记录其二进制低位连续 0 的最大长度 k。

![图 03](/images/juejin/redis/juejin-redis-deep-06-redis-hyperloglog-uv-counting-03.png)

直觉上，连续出现 k 个低位 0 的概率约为 2^-k，因此观察到的最大 k 与样本量 N 之间存在近似关系：N 约等于 2^K。下面用实验验证：

```python
import math
import random

def low_zeros(value):
    # 计算二进制低位连续 0 的个数
    for i in range(1, 32):
        if value >> i << i != value:
            break
    return i - 1

class BitKeeper(object):
    def __init__(self):
        self.maxbits = 0

    def random(self):
        value = random.randint(0, (1 << 32) - 1)
        bits = low_zeros(value)
        if bits > self.maxbits:
            self.maxbits = bits

class Experiment(object):
    def __init__(self, n):
        self.n = n
        self.keeper = BitKeeper()

    def do(self):
        for _ in range(self.n):
            self.keeper.random()

    def debug(self):
        print(self.n, '%.2f' % math.log(self.n, 2), self.keeper.maxbits)

for i in range(1000, 100000, 100):
    exp = Experiment(i)
    exp.do()
    exp.debug()
```

输出中可以看到，样本量 N 的对数与最大低位零长度 k 明显相关，例如接近 3.6 万时，log2(N) 约 15.15，而 maxbits 在 13 到 18 之间波动。

但单个 BitKeeper 太粗糙：当 N 落在 2^K 和 2^(K+1) 之间时，估计值都会落在 2^K 附近。更好的办法是分桶：用哈希值的一部分决定元素落入哪个桶，每个桶独立维护自己的 maxbits，最后综合所有桶的结果。

```python
import random

class Experiment(object):
    def __init__(self, n, k=1024):
        self.n = n
        self.k = k
        self.keepers = [BitKeeper() for _ in range(k)]

    def do(self):
        for _ in range(self.n):
            m = random.randint(0, (1 << 32) - 1)
            # 取高位决定桶，保证同一元素总进入同一个桶
            keeper = self.keepers[((m & 0xfff0000) >> 16) % len(self.keepers)]
            keeper.random(m)

    def estimate(self):
        sumbits_inverse = 0.0
        for keeper in self.keepers:
            sumbits_inverse += 1.0 / float(keeper.maxbits)
        avgbits = float(self.k) / sumbits_inverse
        return (2 ** avgbits) * self.k
```

这里用 1024 个桶分别计数，再对桶的估计做调和平均。调和平均是倒数的平均，相比普通算术平均，它更不容易被个别离群值带偏。

![图 04](/images/juejin/redis/juejin-redis-deep-06-redis-hyperloglog-uv-counting-04.png)

用 10 万到 100 万的随机数据测试，估算误差可控制在个位数百分比，例如：

```text
100000 97287.38 0.03
200000 189369.02 0.05
300000 287770.04 0.04
400000 401233.52 0.00
500000 491704.97 0.02
600000 604233.92 0.01
700000 721127.67 0.03
800000 832308.12 0.04
900000 870954.86 0.03
1000000 1075497.64 0.08
```

上面的示例为了便于理解做了简化，真实 HyperLogLog 的公式和实现更复杂，也更精确。例如桶内 maxbits 为 0 时直接取倒数会出现除零问题，工程实现中需要特殊处理。

## 为什么一个 HyperLogLog 是 12KB

Redis 实现中使用 16384 个桶，即 2^14 个桶。每个桶的 maxbits 用 6 个 bit 存储，最大可表示 63。于是总空间为：

```text
2^14 * 6 / 8 = 12KB
```

这也解释了它的取舍：用 12KB 的固定空间，换来对海量基数的小误差估算。相比保存完整用户 ID 的 Set，它在 UV 这类场景下确实称得上“四两拨千斤”。

## 工程使用建议

实际落地时，可以把 Redis key 设计成类似 `uv:page:{pageId}:{yyyyMMdd}` 的形式：请求到来时对用户 ID 执行 pfadd，报表读取时执行 pfcount。需要跨页面或跨分片汇总时，先用 pfmerge 合并，再读取计数。

但也要清楚它的边界：HyperLogLog 只提供基数估算，拿不到具体元素，也不适合要求强精确的小基数统计；如果还要判断某个用户是否存在、做用户画像或集合运算，应使用 Set、Bitmap 等结构。UV 报表若允许 0.81% 左右的标准误差，HyperLogLog 往往是最划算的选择。

课后可以试着把一批数据拆成多组分别计数，再用 pfmerge 合并，对比分组与不分组时的 pfcount 结果，观察误差差异。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
