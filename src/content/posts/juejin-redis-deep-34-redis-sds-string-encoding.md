---
title: "SDS 与 embstr/raw：拆解 Redis 字符串的内存布局"
published: 2024-02-10
description: "从 SDS 动态字符串结构出发，讲清 Redis 字符串的追加机制、对象头开销、embstr 与 raw 的 44 字节分界线，以及 1M 阈值的扩容策略。"
tags: ["Redis", "SDS", "内存布局", "字符串编码", "源码分析"]
category: "Redis"
draft: false
---
## 为什么 Redis 不用 C 字符串

C 语言的字符串以 `\0` 结尾，取长度只能靠标准库 `strlen` 逐字节扫描，时间复杂度是 O(n)。对于单线程模型、又长期运行在 QPS 前沿的 Redis 来说，这种线性开销是无法接受的。除此之外，C 字符串还有两个隐痛：它不记录自身长度，无法做到二进制安全（内容里带 `\0` 就会被截断）；它也不记录已分配的容量，无法感知还能不能原地追加。

因此 Redis 自建了字符串类型——**SDS**，即 `Simple Dynamic String`，本质上是一个「带长度字段的字节数组」：

```c
struct SDS<T> {
  T capacity;      // 数组容量：实际分配的空间大小
  T len;           // 数组长度：字符串的真实内容长度
  byte flags;      // 特殊标识位，用于标记头部类型等元信息
  byte[] content;  // 真正的字节数组内容
}
```

![图 01](/images/juejin/redis/juejin-redis-deep-34-redis-sds-string-encoding-01.png)

## 预留冗余：让 append 尽量不搬内存

`capacity` 与 `len` 的区别，是理解 SDS 的第一把钥匙。可以先把它类比成 Java 的 `ArrayList`：内部数组的长度总要比真实元素个数多一些，多出来的那部分就是冗余空间。

字符串是可修改的，需要支持追加。假如分配的空间刚好只够放当前内容，那么每次追加都会走向这样一条路径：申请一块更大的新数组 → 把旧内容完整拷贝过去 → 再写入新内容。字符串越长，这次「分配 + 拷贝」的代价就越重。有了 `capacity`，只要 `len` 还没顶到 `capacity`，追加就能在原有内存块上就地完成。

来看 Redis 追加操作的实现，逻辑非常直白：

```c
sds sdscatlen(sds s, const void *t, size_t len) {
    size_t curlen = sdslen(s);  // 先取出原字符串长度

    // 按需调整空间：若 capacity 容纳不下追加内容，就重新分配字节数组，
    // 并把原有内容复制到新数组中
    s = sdsMakeRoomFor(s, len);
    if (s == NULL) return NULL;      // 内存不足
    memcpy(s + curlen, t, len);      // 把目标内容写入字节数组尾部
    sdssetlen(s, curlen + len);      // 更新 len 字段
    s[curlen + len] = '\0';          // 末尾补上 \0
    return s;
}
```

末尾那个 `\0` 值得单独多说一句：SDS 明明已经用 `len` 记录了长度，为什么还要补一个结束符？一是便于直接调用 `glibc` 里的字符串函数，二是方便调试打印。长度字段保证二进制安全，结束符保证 C 生态兼容，这是 Redis 的一个折中取舍。

### 为什么结构体里要用泛型 T

如果 `capacity` 和 `len` 一律写成 `int`，那么哪怕存一个只有 3 个字符的键，头部也要白白付出 8 字节。Redis 为了把内存利用到极致，会根据字符串长短选用不同宽度的整型：短字符串用 `byte`，稍长用 `short`，再长才用 `int`，具体是哪种头部，由 `flags` 中的标志位来区分。

还有两个约束需要记住：

- 字符串长度上限是 512M 字节。
- 创建字符串时，`len` 与 `capacity` 相等，**不会预先多分配任何冗余空间**。原因很实际——绝大多数键值创建之后就再没被追加过，多给空间纯属浪费。

## embstr 与 raw：44 字节的分界线

Redis 的字符串有两种存储编码，短字符串用 `embstr`（embeded），长度超过 44 之后切换为 `raw`。用 `debug object` 能直接看到这个切换：

```
> set codehole abcdefghijklmnopqrstuvwxyz012345678912345678
OK
> debug object codehole
Value at:0x7fec2de00370 refcount:1 encoding:embstr serializedlength:45 ...
> set codehole abcdefghijklmnopqrstuvwxyz0123456789123456789
OK
> debug object codehole
Value at:0x7fec2dd0b750 refcount:1 encoding:raw serializedlength:46 ...
```

多一个字符，`encoding` 就从 `embstr` 变成了 `raw`。要解释这个 44，得先算清楚一个 Redis 对象到底占多少字节。

### 先算 RedisObject 对象头

Redis 里所有对象，无论类型，头上都顶着同一个结构：

```c
struct RedisObject {
    int4  type;      // 4bits，对象类型
    int4  encoding;  // 4bits，同一类型下的不同存储形式
    int24 lru;       // 24bits，记录 LRU 时间信息
    int32 refcount;  // 4bytes，引用计数，归零即销毁回收
    void  *ptr;      // 8bytes，指向对象内容的具体位置（64 位系统）
} robj;
```

把字段宽度加起来正好是 16 字节：4bit + 4bit + 24bit + 4byte + 8byte。

再看短字符串的 SDS 头部尺寸：此时 `capacity` 与 `len` 各占 1 字节，加上 `flags`，头部的开销是 `capacity + 3`，最小为 3 字节。也就是说，一个最简单的字符串对象，最少也要占到 19 字节（16 + 3）。

```c
struct SDS {
    int8 capacity;   // 1 byte
    int8 len;        // 1 byte
    int8 flags;      // 1 byte
    byte[] content;  // 内联数组，长度为 capacity
}
```

![图 02](/images/juejin/redis/juejin-redis-deep-34-redis-sds-string-encoding-02.png)

### 一次 malloc 与两次 malloc

两种编码的本质差别就在内存布局上：

| 编码 | 分配方式 | 对象头与 SDS 的位置关系 |
| --- | --- | --- |
| `embstr` | 一次 `malloc` | RedisObject 与 SDS 连续存放，紧挨在一起 |
| `raw` | 两次 `malloc` | 二者分开分配，内存地址通常不连续，靠 `ptr` 指针串联 |

`embstr` 把两块合并成一块，天然更省一次分配带来的开销，也更容易被释放，所以短字符串优先走这条路。

### 为什么恰好是 44

内存分配器（如 jemalloc/tcmalloc）划分 size class 的单位是 2、4、8、16、32、64 这样的阶梯。一个完整的 `embstr` 对象至少要占 32 字节档位；字符串再长一点，就落到 64 字节档位。一旦总体需求超出 64 字节，Redis 就判定这是「大字符串」，改用 `raw` 编码，让 SDS 单独分配。

那么，当分配器给了 64 字节时，能放下的字符串最长是多少？（64 − 19）得到 45 字节——这是给 `content` 留下的全部空间。但前面说过，`content` 末尾还要塞一个 `\0` 结束符。

![图 03](/images/juejin/redis/juejin-redis-deep-34-redis-sds-string-encoding-03.png)

扣掉这一个字节，`embstr` 能容纳的有效字符数上限就是 **44**。这个数字并非随意设定，它由对象头 16 字节、SDS 头 3 字节、结束符 1 字节，以及分配器 64 字节的档位共同推导出来。

## 扩容策略：100% 冗余与 1M 封顶

追加触发重分配时，SDS 会按下面的规则扩张容量：

- 字符串长度**小于 1M** 时，采用加倍策略，即保留 100% 的冗余空间；
- 字符串长度**达到或超过 1M** 时，不再加倍，每次扩容只额外多分配 1M 的冗余空间。

前一条追求的是追加性能——空间按倍数增长，追加次数越多越划算；后一条追求的是内存安全——如果对几十上百 M 的字符串也做翻倍，每次多出来的空洞会大到无法承受，此时宁可牺牲一点后续追加的效率，把浪费控制在固定上限内。

## 小结与延伸思考

把这一路的推导串起来看：SDS 用 `len` 换来 O(1) 的长度读取和二进制安全，用 `capacity` 换来追加时的就地写入；RedisObject 头 16 字节加上最小 SDS 头 3 字节，再加上结束符 1 字节，配合分配器 64 字节档位，推出了 `embstr` 的 44 字分界；超过 1M 后加倍策略失效，改为每次多给 1M。每一处设计，都是在「单线程性能」与「内存成本」之间反复权衡的结果。

留一个思考：**什么场合下会用到字符串的追加？**

从使用者角度看，`APPEND` 命令和 `SETRANGE` 之类的局部写操作都会牵动 SDS 的扩容逻辑；一旦对 `embstr` 字符串做了修改，编码通常会退化为 `raw`，因为 `embstr` 被打包成一整块内存且按约定视为只读，改动不如重新分配来省事。从 Redis 内部看，SDS 是几乎所有协议的载体——客户端输入缓冲区、响应缓冲区、AOF 缓冲区都建立在它之上，这些场景的典型特征正是「长度为未知、需要不断往后追加」，这也解释了为什么 Redis 愿意宁可多占一点冗余，也要让追加变得廉价。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
