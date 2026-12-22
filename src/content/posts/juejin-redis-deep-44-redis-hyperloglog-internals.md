---
title: "Redis 探秘：HyperLogLog 如何用 12KB 近似统计海量去重元素"
published: 2024-04-30
description: "从桶、位图、概率计数到稀疏编码与对象头，深入剖析 Redis 中 HyperLogLog 数据结构用 12KB 内存实现海量去重计数的底层实现原理与性能细节。"
tags: ["Redis", "HyperLogLog", "数据结构", "源码剖析"]
category: "Redis"
draft: false
---
HyperLogLog 能在固定 12KB 空间里估计上亿量级的去重元素数量，它的核心策略是：把计数任务拆给 16384 个桶，每个桶只记录一个概率意义上的对数值。单个桶不准确没关系，把所有桶的估计按调和平均汇总，结果就贴近真实基数。下面顺着它的存储实现往下看，理解这 12KB 是怎么省出来的。

![图 01](/images/juejin/redis/juejin-redis-deep-44-redis-hyperloglog-internals-01.png)

## 从精确计数到概率计数

先看一个精确计数的对照方案。要统计去重元素数量，最直接的做法是维护一个 Set，元素进来就塞进去，总量用 `SCARD` 取。元素一多，单个集合就会非常大。于是把集合打散成 16384 个小集合，用 hash 值取模把元素分派到对应的小集合里，相同的元素永远落在同一个桶中，总计数就是所有桶大小之和。这样支持增删，但也只是“精确”，总内存一点没减少。

```py
# coding:utf-8
import hashlib

class ExactlyCounter:
    def __init__(self):
        # 先分配16384个空集合
        self.buckets = [set() for _ in range(16384)]
        # 使用md5哈希算法
        self.hash = lambda x: int(hashlib.md5(x.encode()).hexdigest(), 16)
        self.count = 0

    def add(self, element):
        h = self.hash(element)
        idx = h % len(self.buckets)
        bucket = self.buckets[idx]
        old_len = len(bucket)
        bucket.add(element)
        if len(bucket) > old_len:
            # 桶内元素数量变化了，总数就+1
            self.count += 1

    def remove(self, element):
        h = self.hash(element)
        idx = h % len(self.buckets)
        bucket = self.buckets[idx]
        old_len = len(bucket)
        bucket.remove(element)
        if len(bucket) < old_len:
            # 桶内元素数量变化了，总数-1
            self.count -= 1

if __name__ == '__main__':
    c = ExactlyCounter()
    for i in range(100000):
        c.add("element_%d" % i)
    print(c.count)
    for i in range(100000):
        c.remove("element_%d" % i)
    print(c.count)
```

真正的 HyperLogLog 必须压缩单个桶的存储，把每个桶压到只剩 6 个 bit。6 个 bit 显然装不下桶里所有元素，它记的是桶内元素数量的一种对数值。

理解这个对数值需要一个小模型：随机取一个整数，它的尾部恰好有 1 个 0 的概率是 50%，有 2 个 0 的概率是 25%，依次类推，有 k 个 0 的概率是 2^(-k)。如果连续随机出很多整数、但不知道总共有多少个，只记录“尾部连续 0 的最大个数 K”，就能用 2^K 近似推断整数总量。当然这很粗糙——哪怕再随机很多数，只要最大 K 不变，估计值就一直是 2^K。于是 HyperLogLog 给每个桶分配独立的 K，若 K 是一个能慢慢上涨的浮点数，估计就会细腻一些。

具体做法是：所有桶的最大 K 做一次调和平均，得到一个浮点数 K#，再用 2^K# 作为总元素的估计值。这只是简化模型，真实算法还叠加了修正因子，涉及较多数学理论，这里不展开。

## 密集存储：6 bit 位图怎么寻址

Redis 无论是稀疏存储还是密集存储，底层都用字符串位图来承载 16384 个桶的计数值。密集存储结构很简单：连续 16384 个 6bit 拼接成的字符串位图，恒定占用 12KB。

![图 02](/images/juejin/redis/juejin-redis-deep-44-redis-hyperloglog-internals-02.png)

给定桶编号 idx，要拿到它的 6bit 计数值，问题是这 6bit 可能完整落在一个字节内，也可能跨越字节边界。设这段位的起始字节偏移为 offset_bytes，在字节内的起始比特偏移为 offset_bits：

```py
offset_bytes = (idx * 6) // 8
offset_bits = (idx * 6) % 8
```

前者是商，后者是余数。例如 bucket 2：字节偏移为 1，位偏移为 4，也就是从第 2 个字节的第 5 个位开始存放 bucket 2 的计数值。注意 Redis 位图里比特位是从左往右递减编号的，和日常“左高右低”的书写习惯相反，读位图时要在脑海里翻转一下。

![图 03](/images/juejin/redis/juejin-redis-deep-44-redis-hyperloglog-internals-03.png)

当 offset_bits 不超过 2 时，6bit 完整落在一个字节内，右移即可取出：

![图 04](/images/juejin/redis/juejin-redis-deep-44-redis-hyperloglog-internals-04.png)

```py
val = buffer[offset_bytes] >> offset_bits  # 向右移位
```

当 offset_bits 大于 2 时，6bit 跨到下一个字节，需要把两段位拼接起来：

![图 05](/images/juejin/redis/juejin-redis-deep-44-redis-hyperloglog-internals-05.png)

```py
# 低位值
low_val = buffer[offset_bytes] >> offset_bits
# 低位个数
low_bits = 8 - offset_bits
# 拼接，保留低6位
val = (high_val << low_bits | low_val) & 0b111111
```

Redis 源码里的宏看起来更晦涩，它似乎只写了跨字节的情况。实际上 single-byte 的情况也被覆盖了：当 6bit 在单字节内时，`b1 << _fb8` 贡献的位是零，这一份逻辑同时兼容单字节和双字节。

```c
// 获取指定桶的计数值
#define HLL_DENSE_GET_REGISTER(target,p,regnum) do { \
    uint8_t *_p = (uint8_t*) p; \
    unsigned long _byte = regnum*HLL_BITS/8; \
    unsigned long _fb = regnum*HLL_BITS&7; \  # %8 = &7
    unsigned long _fb8 = 8 - _fb; \
    unsigned long b0 = _p[_byte]; \
    unsigned long b1 = _p[_byte+1]; \
    target = ((b0 >> _fb) | (b1 << _fb8)) & HLL_REGISTER_MAX; \
} while(0)

// 设置指定桶的计数值
#define HLL_DENSE_SET_REGISTER(p,regnum,val) do { \
    uint8_t *_p = (uint8_t*) p; \
    unsigned long _byte = regnum*HLL_BITS/8; \
    unsigned long _fb = regnum*HLL_BITS&7; \
    unsigned long _fb8 = 8 - _fb; \
    unsigned long _v = val; \
    _p[_byte] &= ~(HLL_REGISTER_MAX << _fb); \
    _p[_byte] |= _v << _fb; \
    _p[_byte+1] &= ~(HLL_REGISTER_MAX >> _fb8); \
    _p[_byte+1] |= _v >> _fb8; \
} while(0)
```

写操作先清旧位、再写新位，把同一个 6bit 窗口在两字节中抹平后再填值，思路和读操作刚好对称。

## 稀疏存储：把大量零压缩掉

计数还小的时候，大多数桶的值是零，12KB 里太多字节都是零。Redis 针对这种情况做稀疏存储，占用远小于 12KB。稀疏存储用三种字节编码来描述连续桶的取值：

![图 06](/images/juejin/redis/juejin-redis-deep-44-redis-hyperloglog-internals-06.png)

- `00xxxxxx`：一个字节。前缀两个零表示接下来的 6bit 整数值加 1 就是连续零值桶的数量。加 1 是因为数量为零没有意义。例如 `00010101` 表示连续 22 个零值桶。
- `01xxxxxx yyyyyyyy`：两个字节。后面的 14bit 最多能表示连续 16384 个零值桶。HyperLogLog 初始状态所有桶都是零，正好用 2 个字节就能表达。
- `1vvvvvxx`：一个字节。中间 5bit 表示计数值，尾部 2bit 表示连续几个桶，意思是连续 (xx+1) 个桶的值都是 (vvvvv+1)。例如 `10101011` 表示连续 4 个桶的计数值都是 11。这里两个值都要加 1，因为任意一个为零都意味着该段实际是零值桶，应该让零值编码去处理。

稀疏编码能表示的单个计数值上限是 32，而密集存储的 6bit 能表达 0 到 63。因此一旦稀疏存储里某个值要涨到大于 32，Redis 会立刻把整个 HyperLogLog 从稀疏存储转换成密集存储。

![图 07](/images/juejin/redis/juejin-redis-deep-44-redis-hyperloglog-internals-07.png)

Redis 用三组指令名来对应上述三种编码：ZERO:len 对应 `00[len-1]`，连续最多 64 个零值桶；VAL:value,len 对应 `1[value-1][len-1]`，连续 len 个值为 value 的桶；XZERO:len 对应 `01[len-1]`，连续最多 16384 个零值桶。

```c
#define HLL_SPARSE_XZERO_BIT 0x40 /* 01xxxxxx */
#define HLL_SPARSE_VAL_BIT 0x80 /* 1vvvvvxx */
#define HLL_SPARSE_IS_ZERO(p) (((*(p)) & 0xc0) == 0) /* 00xxxxxx */
#define HLL_SPARSE_IS_XZERO(p) (((*(p)) & 0xc0) == HLL_SPARSE_XZERO_BIT)
#define HLL_SPARSE_IS_VAL(p) ((*(p)) & HLL_SPARSE_VAL_BIT)
#define HLL_SPARSE_ZERO_LEN(p) (((*(p)) & 0x3f)+1)
#define HLL_SPARSE_XZERO_LEN(p) (((((*(p)) & 0x3f) << 8) | (*((p)+1)))+1)
#define HLL_SPARSE_VAL_VALUE(p) ((((*(p)) >> 2) & 0x1f)+1)
#define HLL_SPARSE_VAL_LEN(p) (((*(p)) & 0x3)+1)
#define HLL_SPARSE_VAL_MAX_VALUE 32
#define HLL_SPARSE_VAL_MAX_LEN 4
#define HLL_SPARSE_ZERO_MAX_LEN 64
#define HLL_SPARSE_XZERO_MAX_LEN 16384
```

![图 08](/images/juejin/redis/juejin-redis-deep-44-redis-hyperloglog-internals-08.png)

## 存储转换与计数缓存

稀疏存储到密集存储的转换是一次性且不可逆的，触发条件有两条，满足任意一条就立即发生：某个计数值从 32 涨到 33，因为 VAL 指令的最大值就是 32；或者稀疏存储占用的总字节数超过 3000 字节，这个阈值可以通过 `hll_sparse_max_bytes` 参数调整。

另一个关键设计是计数缓存。总计数值需要遍历 16384 个桶做调和平均，还要经过浮点运算和修正因子计算，计算量不小。于是 Redis 用一个 64bit 的额外字段缓存结果：最高位为 1 表示缓存已过期，为 0 则表示剩下的 63bit 就是当前总计数值。任意一个桶的计数值变化时，Redis 只把缓存标记为过期，不立即重算，等到用户调用 `PFCOUNT` 时才触发刷新。

密集存储刷新缓存要扫完 16384 个桶，而稀疏存储时计算量小得多；另外当计数值已经很大时，大部分 `PFADD` 操作不会改变桶里的值。作者 antirez 对此做过专门的压力测试，结论是不必担心：

> After this change even trying to add elements at maximum speed using a pipeline of 32 elements with 50 simultaneous clients, PFCOUNT was able to perform as well as any other O(1) command with very small constant times.

## 对象头与类型校验

HyperLogLog 除 16384 个桶的计数值外，还要存放总计数缓存、存储类型等附加字段，因此它有一个额外的对象头：

```c
struct hllhdr {
    char magic[4];        /* 魔术字符串"HYLL" */
    uint8_t encoding;     /* 存储类型 HLL_DENSE or HLL_SPARSE. */
    uint8_t notused[3];   /* 保留三个字节未来可能会使用 */
    uint8_t card[8];      /* 总计数缓存 */
    uint8_t registers[];  /* 所有桶的计数器 */
};
```

所以整个 HyperLogLog 的内部结构就是 HLL 对象头加上 16384 个桶的计数值位图，在 Redis 里它表现为一个字符串位图，你可以当普通字符串来访问。

```c
127.0.0.1:6379> pfadd codehole python java golang
(integer) 1
127.0.0.1:6379> get codehole
"HYLL\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x80C\x03\x84MK\x80P\xb8\x80^\xf3"
```

反过来不行：不能拿 HyperLogLog 指令去操纵任意普通字符串，因为指令执行前会检查对象头的魔术字符串。

```
127.0.0.1:6379> set codehole python
OK
127.0.0.1:6379> pfadd codehole java golang
(error) WRONGTYPE Key is not a valid HyperLogLog string value.
```

但如果字符串恰好以 `HYLL\x00` 或 `HYLL\x01` 开头，HyperLogLog 指令就能把它当成计数器来操作：

```
127.0.0.1:6379> set codehole "HYLL\x01whatmagicthing"
OK
127.0.0.1:6379> get codehole
"HYLL\x01whatmagicthing"
127.0.0.1:6379> pfadd codehole python java golang
(integer) 1
```

这个看似奇怪的行为源于校验逻辑：`isHLLObjectOrReply` 只检查 magic 是否为 "HYLL"、encoding 是否为 HLL_SPARSE=0 或 HLL_DENSE=1，以及密集存储时字符串长度是否恰好等于 HLL_DENSE_SIZE，并没有对桶数据本身做格式校验。

```c
int isHLLObjectOrReply(client *c, robj *o) {
    ...
    /* Magic should be "HYLL". */
    if (hdr->magic[0] != 'H' || hdr->magic[1] != 'Y' ||
        hdr->magic[2] != 'L' || hdr->magic[3] != 'L') goto invalid;

    if (hdr->encoding > HLL_MAX_ENCODING) goto invalid;

    if (hdr->encoding == HLL_DENSE &&
        stringObjectLen(o) != HLL_DENSE_SIZE) goto invalid;

    return C_OK;

invalid:
    addReplySds(c,
        sdsnew("-WRONGTYPE Key is not a valid "
               "HyperLogLog string value.\r\n"));
    return C_ERR;
}
```

这与 Geo 和 zset 的关系很相似：Geo 内部就是一个纯粹的 zset，因此任意 zset 指令都能直接操作 Geo 类型的数据；HyperLogLog 则是披着字符串外衣的位图结构，只是多了一道魔术字符串的检查。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
