---
title: "Redis 字典源码拆解：双哈希表、渐进式 rehash 与扩容缩容"
published: 2024-02-18
description: "从 Redis 字典的双哈希表结构出发，拆解分桶模型、渐进式 rehash、扩容缩容阈值与 siphash 选择，帮助读者理解单线程下字典如何兼顾性能与响应。"
tags: ["Redis", "字典", "哈希表", "渐进式Rehash", "源码分析"]
category: "Redis"
draft: false
---
## 字典为何在 Redis 中如此高频

Redis 中很多看似不同的数据结构，最后都会落到 dict 这个基础容器上。hash 类型本身用字典保存字段和值；整个数据库的键空间也是一个全局字典；带过期时间的键集合是另一个字典；zset 除了跳表之外，还用字典维护 member 到 score 的映射。下面两个结构很能说明这一点：

```c
struct RedisDb {
    dict* dict;      // 全部键：key => value
    dict* expires;   // 过期键：key => 过期时间戳
    ...
};

struct zset {
    dict *dict;      // 成员到分值的映射：value => score
    zskiplist *zsl;  // 跳表，用于按分值范围查找
};
```

正因为 dict 出现在客户端命令、过期清理、集合运算等路径上，它的每次查找和扩容都会直接影响 Redis 的延迟表现。理解 dict，实际上是在理解 Redis 如何在单线程模型下管理大量键值映射。

## 两个哈希表与分桶模型

dict 内部并不是只有一个哈希表，而是预留了两个：`dictht ht[2]`。在稳定状态下，通常只有一个哈希表承载数据；当字典需要扩容或缩容时，Redis 会分配一个新的哈希表，然后让旧表和新表同时存在，逐步把旧表中的元素搬到新表。搬迁完成后，旧表被释放，新表成为主表。这种“新旧并存”的设计是渐进式 rehash 的基础。

![图 01](/images/juejin/redis/juejin-redis-deep-35-redis-dict-incremental-rehash-01.png)

```c
struct dict {
    ...
    dictht ht[2];  // 两个哈希表：通常一个有效，rehash 时新旧并存
};
```

![图 02](/images/juejin/redis/juejin-redis-deep-35-redis-dict-incremental-rehash-02.png)

真正承担分桶职责的是 dictht。它和 Java HashMap 的桶数组思路很接近：第一维是数组，第二维是链表；数组元素保存的是链表头指针。发生哈希冲突时，新元素挂到对应桶的链表上。

```c
struct dictEntry {
    void* key;              // 键
    void* val;              // 值，可以是不同 Redis 对象
    dictEntry* next;        // 指向同一桶中的下一个节点
};

struct dictht {
    dictEntry** table;      // 桶数组，每个元素是链表头指针
    long size;              // 第一维数组长度
    long used;              // 当前哈希表中的元素数量
    ...
};
```

在这个模型下，字典操作的核心就是先算桶下标，再在链表中找到目标 entry。数组长度和已用元素数量这两个字段，也直接决定了扩容与缩容的触发条件。

## 渐进式 rehash：把 O(n) 拆成小步

如果一个大字典一次性完成扩容，Redis 需要重新申请数组，并把旧表所有链表中的元素重新挂到新数组下，这是一次 O(n) 的操作。对于单线程 Redis 来说，长时间停顿不可接受，因此它选择“小步搬迁”：每次只迁移少量桶，把总成本摊到后续命令和定时任务里。

搬迁并不一定发生在专门的 rehash 入口。它常常被“埋伏”在字典的常规写操作中。以 `dictAddRaw` 为例，添加元素前会先判断当前是否处于 rehash 状态，如果是，就顺带执行一次 `_dictRehashStep`，推进一小段搬迁。随后计算新元素应该落入哪个桶；如果字典正在搬迁，新元素会直接写入新表 `ht[1]`，而不是继续写入旧表 `ht[0]`。这样可以避免刚搬走的桶又被旧表新增数据，减少重复搬迁。

```c
dictEntry *dictAddRaw(dict *d, void *key, dictEntry **existing)
{
    long index;
    dictEntry *entry;
    dictht *ht;

    // 如果正在进行 rehash，先推进一小步搬迁
    if (dictIsRehashing(d)) _dictRehashStep(d);

    // 计算桶下标；元素已存在时返回 -1
    if ((index = _dictKeyIndex(d, key, dictHashKey(d, key), existing)) == -1)
        return NULL;

    // rehash 期间，新元素直接挂到新表 ht[1]
    ht = dictIsRehashing(d) ? &d->ht[1] : &d->ht[0];
    entry = zmalloc(sizeof(*entry));
    entry->next = ht->table[index];
    ht->table[index] = entry;
    ht->used++;

    dictSetKey(d, entry, key);
    return entry;
}
```

这里还有一个工程细节：如果客户端暂时没有后续命令，常规操作无法继续触发搬迁怎么办？Redis 不会放任字典长期处于中间状态。服务器定时任务会检查是否需要主动扩容，并通过 `incrementallyRehash` 继续推进。也就是说，搬迁的触发来源有两类：一类是客户端命令带来的被动搬运，另一类是 cron 定时任务带来的主动搬运。

```c
// 服务器定时任务中的主动 rehash 逻辑（简化）
void databaseCron() {
    ...
    if (server.activerehashing) {
        for (j = 0; j < dbs_per_call; j++) {
            int work_done = incrementallyRehash(rehash_db);
            if (work_done) {
                // 本轮做了搬迁工作，下一轮再继续
                break;
            } else {
                // 当前 db 不需要 rehash，尝试下一个 db
                rehash_db++;
                rehash_db %= server.dbnum;
            }
        }
    }
}
```

## 查找路径与哈希函数质量

插入、删除和查询都离不开查找。哈希表把元素放在第二维链表上，所以查找分成两步：先用哈希函数把 key 映射成整数，再对数组长度取模定位桶，最后遍历桶内链表比较 key。

```c
// 伪代码：定位桶并在链表中查找
index = hash_func(key) % size;
entry = table[index];
while (entry != NULL) {
    if (entry.key == target) {
        return entry.value;
    }
    entry = entry.next;
}
```

这段逻辑里，`hash_func` 的质量非常关键。它需要把不同 key 尽量均匀地映射到整数空间；只有桶分布均匀，各条链表的长度才不会差距悬殊，平均查找长度才能稳定在常数级别。Redis 字典默认使用 siphash。它的一个特点是：即使输入 key 很短，也能产生较好的随机性，同时计算性能不错。Redis 是单线程模型，字典操作又非常频繁，因此哈希函数不仅要“散得开”，还要“算得快”。

反过来说，如果哈希函数存在明显偏向性，攻击者就可能构造特定模式的 key，让大量元素落入少数桶，链表被拉得很长，查找复杂度从 O(1) 退化为 O(n)。这就是哈希攻击的基本原理：不需要打满网络带宽，仅靠让哈希表退化，就能显著消耗服务器计算能力。

## 扩容与缩容的阈值

扩容由 `_dictExpandIfNeeded` 控制。核心判断可以概括为：如果哈希表为空，先扩到初始大小；如果当前没有在 rehash，并且 `used >= size`，满足“允许扩容”或“超过强制扩容比例”之一，就把容量扩大到 `used * 2`。这里的 `dict_can_resize` 与 bgsave、Copy On Write 有关：Redis 在做 bgsave 时，为了减少内存页大量分离，通常会尽量不扩容；但如果哈希表已经拥挤到 `used / size > dict_force_resize_ratio`，仍然会强制扩容。素材给出的强制比例是 5 倍。

```c
static int _dictExpandIfNeeded(dict *d)
{
    // 已经在 rehash 中，不重复触发
    if (dictIsRehashing(d)) return DICT_OK;

    // 空表先扩到初始大小
    if (d->ht[0].size == 0) return dictExpand(d, DICT_HT_INITIAL_SIZE);

    // 元素数达到数组长度，且允许扩容，或超过强制扩容比例
    if (d->ht[0].used >= d->ht[0].size &&
        (dict_can_resize ||
         d->ht[0].used / d->ht[0].size > dict_force_resize_ratio))
    {
        return dictExpand(d, d->ht[0].used * 2);
    }
    return DICT_OK;
}
```

缩容则由 `htNeedsResize` 判断。当元素被大量删除、哈希表变得稀疏时，Redis 会缩容以减少第一维数组占用。判断条件是数组长度大于初始大小，并且元素数量低于数组长度的 10%。与扩容不同，缩容不会考虑当前是否正在做 bgsave。

```c
int htNeedsResize(dict *dict) {
    long long size, used;

    size = dictSlots(dict);
    used = dictSize(dict);
    return (size > DICT_HT_INITIAL_SIZE &&
            (used * 100 / size < HASHTABLE_MIN_FILL));
}
```

可以把关键阈值整理成表：

| 操作 | 触发条件 | 容量变化 | 备注 |
| --- | --- | --- | --- |
| 扩容 | `used >= size` 且允许扩容，或 `used/size > 5` | 扩到 `used * 2` | bgsave 时通常避免扩容，过满则强制 |
| 缩容 | `size > 初始大小` 且 `used*100/size < 10` | 缩容以回收数组空间 | 不考虑 bgsave |
| rehash 中 | `dictIsRehashing(d)` 为真 | 新旧表并存，小步搬迁 | 写操作会推进搬迁 |

## set 的底层复用与延伸问题

Redis 的 set 类型底层同样可以使用字典：成员作为 key，value 统一置为 NULL。这样 set 的成员唯一性、查找和删除等特性都可以复用字典已有的逻辑，不需要再维护一套独立的哈希表实现。换句话说，set 可以理解为“只关心 key、不关心 value”的 dict 特化用法。

最后留两个值得继续推演的问题：

1. 缩容为什么不用考虑 bgsave？扩容时对 Copy On Write 的顾虑，在缩容场景下是否同样成立？
2. Java 和 Python 内置的 set 容器分别采用了什么底层结构？它们如何处理哈希冲突、扩容和退化问题？

把这两个问题想清楚，再回头看 Redis 的取舍，会更容易理解“数据结构实现”与“运行时约束”之间的互相塑造。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
