---
title: "源码探秘：Redis 压缩列表与 intset 的紧凑内存设计"
published: 2024-02-26
description: "从 ziplist 内存布局、encoding 前缀、级联更新到 intset，剖析 Redis 紧凑容器的设计取舍与源码细节。"
tags: ["Redis", "压缩列表", "intset", "源码分析", "内存优化"]
category: "Redis"
draft: false
---
## 小对象为何偏爱压缩列表

Redis 在存储小规模 hash 和 zset 时，会优先考虑压缩列表 ziplist，核心动机就是省内存。它把多个元素放进一块连续的内存空间里，entry 与 entry 之间紧挨着排列，没有指针、没有额外空洞，这种“挨肩迭背”的布局非常适合元素少、体量小的场景。通过 `debug object` 可以直接观察底层编码：

```
> zadd programmings 1.0 go 2.0 python 3.0 java
(integer) 3
> debug object programmings
Value at:0x7fec2de00020 refcount:1 encoding:ziplist serializedlength:36 lru:6022374 lru_seconds_idle:6
> hmset books go fast python slow java fast
OK
> debug object books
Value at:0x7fec2de000c0 refcount:1 encoding:ziplist serializedlength:48 lru:6022478 lru_seconds_idle:1
```

输出中的 `encoding:ziplist` 就说明对象内部采用了压缩列表。这里关注的不是命令本身，而是 Redis 如何根据数据规模选择更紧凑的存储结构。

## ziplist 的整体骨架

压缩列表的头部和尾部都有明确字段，整体可以概括为下面这样：

```c
struct ziplist<T> {
    int32 zlbytes;        // 整个压缩列表占用的字节数
    int32 zltail_offset;  // 最后一个元素距起始位置的偏移量
    int16 zllength;       // 元素个数
    T[] entries;          // 元素内容，紧凑排列
    int8 zlend;           // 结束标志，恒为 0xFF
}
```

其中 `ztail_offset` 的意义很关键：它让 ziplist 能快速定位到最后一个 entry，从而支持从后往前遍历。`zllength` 记录元素个数，`zlend` 则是整个结构的结束哨兵。

![图 01](/images/juejin/redis/juejin-redis-deep-36-redis-ziplist-intset-internals-01.png)

每个 entry 的结构会随着元素类型变化，但基本字段相对固定：

```c
struct entry {
    int<var> prevlen;        // 前一个 entry 的字节长度
    int<var> encoding;       // 元素类型编码
    optional byte[] content; // 元素内容，可选
}
```

`prevlen` 用于反向遍历时定位前一个元素。它是一个变长整数：前一个 entry 长度小于 254 时，用 1 个字节表示；达到或超过 254 时，用 5 个字节表示，首字节为 `0xFE`，后面 4 个字节存放真实长度。看似 5 字节很浪费，但当字符串较长时，这部分开销占整体比例其实很低，通常不到 `(5/(254+5))` 的 2%。

![图 02](/images/juejin/redis/juejin-redis-deep-36-redis-ziplist-intset-internals-02.png)

`encoding` 字段决定后续 `content` 的形态。Redis 用前缀位区分多种编码：

| 前缀或编码 | 含义 | 说明 |
| --- | --- | --- |
| `00xxxxxx` | 短字符串 | 后 6 位表示长度，最大 63，剩余字节为内容 |
| `01xxxxxx xxxxxxxx` | 中等字符串 | 用 14 位表示长度，剩余字节为内容 |
| `10000000` + 4 字节 | 特大字符串 | 额外 4 个字节表示长度，首字节后 6 位通常置零 |
| `11000000` | int16 | 后跟 2 个字节表示整数 |
| `11010000` | int32 | 后跟 4 个字节表示整数 |
| `11100000` | int64 | 后跟 8 个字节表示整数 |
| `11110000` | int24 | 后跟 3 个字节表示整数 |
| `11111110` | int8 | 后跟 1 个字节表示整数 |
| `11111111` | ziplist 结束 | 即 `zlend` 的 `0xFF` |
| `1111xxxx` | 极小整数 | `xxxx` 取 `0001~1101`，读取后减 1，对应 0~12 |

`content` 被定义为可选字段，是因为极小整数已经内联进 `encoding` 尾部，不需要再额外占用内容字节。精确前缀会优先于 `1111xxxx` 解释，`0000`、`1110`、`1111` 也不用于极小整数编码。

## 插入元素与级联更新

ziplist 是紧凑布局，没有预留冗余空间。插入新元素时，往往需要调用 `realloc` 扩展内存。根据内存分配器和当前块大小，`realloc` 可能在原地址扩展，也可能重新分配一块内存并拷贝旧内容。若 ziplist 已经很大，重新分配与拷贝的代价会明显上升，因此它不适合存放大字符串，也不适合堆放过多元素。

更麻烦的是 `prevlen` 带来的级联更新。假设某个 entry 从 253 字节增长到 254 字节，它后一个 entry 的 `prevlen` 就需要从 1 字节扩展到 5 字节；如果后一个 entry 原本也接近临界长度，那么再下一个 entry 的 `prevlen` 也可能继续变化，形成链式反应。

```c
unsigned char *__ziplistCascadeUpdate(unsigned char *zl, unsigned char *p) {
    while (p[0] != ZIP_END) {
        zipEntry(p, &cur);
        rawlen = cur.headersize + cur.len;
        rawlensize = zipStorePrevEntryLength(NULL, rawlen);

        if (p[rawlen] == ZIP_END) break;
        zipEntry(p + rawlen, &next);

        // 后继记录的 prevlen 没有变化，级联到此结束
        if (next.prevrawlen == rawlen) break;

        if (next.prevrawlensize < rawlensize) {
            // 后继 prevlen 需要更多字节，扩展并移动后续内容
            offset = p - zl;
            extra = rawlensize - next.prevrawlensize;
            zl = ziplistResize(zl, curlen + extra);
            p = zl + offset;
            np = p + rawlen;
            noffset = np - zl;

            if ((zl + intrev32ifbe(ZIPLIST_TAIL_OFFSET(zl))) != np) {
                ZIPLIST_TAIL_OFFSET(zl) =
                    intrev32ifbe(intrev32ifbe(ZIPLIST_TAIL_OFFSET(zl)) + extra);
            }

            memmove(np + rawlensize,
                    np + next.prevrawlensize,
                    curlen - noffset - next.prevrawlensize - 1);
            zipStorePrevEntryLength(np, rawlen);
            p += rawlen;
            curlen += extra;
        } else {
            if (next.prevrawlensize > rawlensize) {
                // 不主动收缩，避免反复扩展和收缩造成抖动
                zipStorePrevEntryLengthLarge(p + rawlen, rawlen);
            } else {
                // 字节数不变，直接写入新的长度值
                zipStorePrevEntryLength(p + rawlen, rawlen);
            }
            break;
        }
    }
    return zl;
}
```

删除中间节点也可能触发级联更新：删除后，后继 entry 的 `prevlen` 要改为指向新的前驱。如果新前驱的长度需要更多字节来表示，后继的 `prevlen` 就可能扩展，并继续影响后面的 entry。相反方向的收缩通常会被刻意避免，因为频繁变大变小会让更新成本变得不可控。

## intset：小整数集合的紧凑数组

当 set 中元素全是整数且数量较少时，Redis 会使用 `intset`。它同样追求紧凑，但形态是一个整数数组，支持 16 位、32 位和 64 位整数：

```c
struct intset<T> {
    int32 encoding; // 决定整数位宽是 16、32 还是 64 位
    int32 length;   // 元素个数
    int<T> contents; // 整数数组
}
```

![图 03](/images/juejin/redis/juejin-redis-deep-36-redis-ziplist-intset-internals-03.png)

`encoding` 表示整数位宽，`length` 表示元素个数，`contents` 则连续存放整数。一个值得讨论的细节是：`encoding` 只有三种取值，`length` 在小集合场景下也不会特别大，但两者都使用了 32 位整数。这样设计是否浪费，可以结合实现简洁性和访问效率继续思考。

通过 `debug object` 可以观察 set 的编码变化：

```
> sadd codehole 1 2 3
(integer) 3
> debug object codehole
Value at:0x7fec2dc2bde0 refcount:1 encoding:intset serializedlength:15 lru:6065795 lru_seconds_idle:4
> sadd codehole go java python
(integer) 3
> debug object codehole
Value at:0x7fec2dc2bde0 refcount:1 encoding:hashtable serializedlength:22 lru:6065810 lru_seconds_idle:5
```

一旦加入非整数值，set 的底层编码就会从 `intset` 转为 `hashtable`。这也是 Redis 根据数据特征动态选择存储结构的一个典型例子。

## 留给读者的思考

1. 为什么 set 集合在数量很小时不使用 ziplist 来存储？
2. 执行 `rpush codehole 1 2 3` 命令后，请写出列表内容的 16 进制形式。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
