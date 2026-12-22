---
title: "从链表到快速列表：拆解 Redis quicklist 的分段混合存储设计"
published: 2024-03-06
description: "解读 quicklist 如何用双指针串接多段 ziplist，说明单段容量参数与压缩深度的取值语义，并结合 debug object 输出看字段。"
tags: ["Redis", "quicklist", "ziplist", "数据结构", "内存优化"]
category: "Redis"
draft: false
---
## 两种编码并存的历史

在 Redis 的早期版本里，list 类型并不是单一编码，而是“看情况选”:元素数量少时用 ziplist（压缩列表），元素多起来就退回普通双向链表 linkedlist。这种设计本质上是在内存紧凑度和操作复杂度之间做权衡——ziplist 省内存，但插入、删除可能触发整块重分配与连锁更新；linkedlist 的局部操作很快，代价则是空间开销大。

链表的额外开销主要集中在指针上。64 位系统里一个指针占 8 字节，`prev` 加 `next` 就是 16 字节，这还只是节点结构本身；更麻烦的是每个节点的内存都是单独 `malloc` 出来的，节点越多，堆上的小内存块就越零碎，既浪费了分配器元数据，也让内存管理效率明显下降。

```c
// 链表的节点
struct listNode<T> {
    listNode* prev;
    listNode* next;
    T value;
}
// 链表本体
struct list {
    listNode *head;
    listNode *tail;
    long length;
}
```

可以看到，真正的数据只有 `value`，但为了把节点串起来，结构上先支出了两个指针。数据越短小，指针占比越高，空间效率就越差。

## quicklist：把链表和压缩列表拼起来

后续版本用 quicklist 统一取代了 ziplist 与 linkedlist 两种编码。先看一个直观的例子：

```
> rpush codehole go java python
(integer) 3
> debug object codehole
Value at:0x7fec2dc2bde0 refcount:1 encoding:quicklist serializedlength:31 lru:6101643 lru_seconds_idle:5 ql_nodes:1 ql_avg_node:3.00 ql_ziplist_max:-2 ql_compressed:0 ql_uncompressed_size:29
```

注意 `encoding` 字段的值已经变成 `quicklist`。同一行输出里还暴露了不少内部状态：`ql_nodes:1` 表示当前只有 1 个 quicklist 节点，`ql_avg_node:3.00` 说明平均每个节点装了 3 个元素，`ql_ziplist_max:-2` 是单段容量配置，`ql_compressed:0` 表示没有启用压缩，`ql_uncompressed_size:29` 则是不压缩时占用的字节数。这些字段正好对应 quicklist 的结构设计。

quicklist 的设计思路可以一句话概括：**把 linkedlist 按段切开，每一段内部改用 ziplist 紧凑存放，段与段之间只用双向指针相连**。这样既保留了链表在两端增删的灵活性，又把“每个元素两个指针”的成本摊薄成“每一段两个指针”。

![图 01](/images/juejin/redis/juejin-redis-deep-37-redis-quicklist-internals-01.png)

落到代码上，结构大致是这样：

```c
struct ziplist {
    ...
}
struct ziplist_compressed {
    int32 size;
    byte[] compressed_data;
}
struct quicklistNode {
    quicklistNode* prev;   // 前一个 ziplist 节点
    quicklistNode* next;   // 后一个 ziplist 节点
    ziplist* zl;           // 指向压缩列表
    int32 size;            // ziplist 的字节总数
    int16 count;           // ziplist 中的元素数量
    int2 encoding;         // 存储形式 2bit：原生字节数组还是 LZF 压缩存储
    ...
}
struct quicklist {
    quicklistNode* head;
    quicklistNode* tail;
    long count;            // 元素总数
    int nodes;             // ziplist 节点的个数
    int compressDepth;     // LZF 算法的压缩深度
    ...
}
```

关键在 `quicklistNode` 里的 `encoding`：它只用 2 个 bit 就能说明当前节点里装的是原始 ziplist 字节流，还是经过 LZF 压缩后的数据块。也就是说，是否压缩是**以整个 ziplist 段为单位**决定的，而不是细化到单个元素——这恰好解释了 `compressDepth` 这个“深度”概念为什么成立。

## 一段装多少元素：list-max-ziplist-size

quicklist 默认单段 ziplist 的上限是 8KB，一旦超过这个字节数就新开一段。这个阈值由配置项 `list-max-ziplist-size` 控制，它的取值语义分正负两套：

```
# Lists are also encoded in a special way to save a lot of space.
# The number of entries allowed per internal list node can be specified
# as a fixed maximum size or a maximum number of elements.
# For a fixed maximum size, use -5 through -1, meaning:
# -5: max size: 64 Kb  <-- not recommended for normal workloads
# -4: max size: 32 Kb  <-- not recommended
# -3: max size: 16 Kb  <-- probably not recommended
# -2: max size: 8 Kb   <-- good
# -1: max size: 4 Kb   <-- good
# Positive numbers mean store up to _exactly_ that number of elements
# per list node.
# The highest performing option is usually -2 (8 Kb size) or -1 (4 Kb size),
# but if your use case is unique, adjust the settings as necessary.
list-max-ziplist-size -2
```

把注释压缩成一张速查表更清楚：

| 取值 | 含义 | 官方建议 |
| --- | --- | --- |
| `-5` | 单段最大 64KB | 不推荐用于常规场景 |
| `-4` | 单段最大 32KB | 不推荐 |
| `-3` | 单段最大 16KB | 不太推荐 |
| `-2` | 单段最大 8KB | 推荐（默认） |
| `-1` | 单段最大 4KB | 推荐 |
| 正整数 N | 单段精确存 N 个元素 | 视业务而定 |

负数表示“按字节数封顶”，绝对值越大允许的单段越大；正数则表示“按元素个数封顶”，此时不看字节大小，只看 `count`。注释里之所以给出 `-2` 或 `-1` 的建议，是因为段太大会让 ziplist 的插入删除代价上升，段太小则指针开销和节点数又压不下去——这是典型的折中。

## 压缩深度：list-compress-depth

前面说过，压缩是以 ziplist 段为单位的。但并不是所有段都压缩——如果首尾两段也被压掉，那么 `lpush`、`rpush`、`lpop`、`rpop` 这些最高频的操作每次都得先解压再改，得不偿失。于是 quicklist 引入了压缩深度的概念，由 `list-compress-depth` 配置，默认值 `0` 表示完全不压缩。

![图 02](/images/juejin/redis/juejin-redis-deep-37-redis-quicklist-internals-02.png)

它的含义是：**从链表两端往内数，前 N 个 ziplist 保持不压缩，中间的段才交给 LZF 处理**。所以深度为 1 时，头尾各 1 个 ziplist 是原生的；深度为 2 时，头尾各 2 个 ziplist 都不压缩，再往里才压缩，以此类推。这么设计的目的很直接：把热点的两端操作路径留在未压缩区，访问最活跃的元素时零解压开销；而那些埋在中部、很少被直接触达的区间，用压缩换空间。

## 小结

quicklist 的价值不在于发明了新结构，而在于把已有的 linkedlist 和 ziplist 用一种新的方式组合起来：

- 用**分段**摊薄链表指针的成本，同时用 ziplist 消除单节点的内存碎片；
- 用 `list-max-ziplist-size` 控制每段容器的大小，负数按字节、正数按元素数；
- 用 `list-compress-depth` 控制压缩范围，让两端的读写路径始终免于解压；
- 通过 `debug object` 输出里的 `ql_nodes`、`ql_compress_depth`、`ql_compressed` 等字段，可以直观验证这些配置是否按预期生效。

理解了这三层——段内紧凑、段间指针、按深度压缩——再去看 list 类型的容量规划与延迟抖动，就不容易迷惑了。

## 扩展阅读

- [《ziplist、linkedlist 和 quicklist 的性能对比》](https://matt.sh/redis-quicklist)

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
