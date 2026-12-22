---
title: "Redis 字典遍历源码拆解：安全迭代器、rehash 与重复遍历"
published: 2024-04-21
description: "拆解 Redis 字典迭代器的源码实现：安全与不安全迭代器的区别、rehash 期间如何避免重复遍历、指纹校验与迭代器选型。"
tags: ["Redis", "字典", "迭代器", "rehash", "源码分析"]
category: "Redis"
draft: false
---
Redis 字典的遍历逻辑是源码里比较难懂的一块，网上成体系的讲解并不多，需要把迭代器结构、rehash 时机和过期删除这三条线索放在一起看才能理清。下面是我读源码时整理下来的理解，如果有更简洁的解释视角，欢迎交流。

![图 01](/images/juejin/redis/juejin-redis-deep-43-redis-dict-iterator-rehash-01.png)

## 从 `keys` 命令说起：边遍历边改字典

Redis 对象树的主干就是一个大字典，对象越多，这个主干字典越大。执行 `keys` 时，它会从头到尾扫过整个主干字典；而且扫到匹配的 key 之后，还要额外判断这个 key 指向的对象是否已经过期——一旦过期，就必须顺手把它从主干字典里删掉。

```c
void keysCommand(client *c) {
    dictIterator *di;   // 迭代器
    dictEntry *de;      // 迭代器当前指向的 entry
    sds pattern = c->argv[1]->ptr;  // keys 的模式匹配参数
    int plen = sdslen(pattern);
    int allkeys;        // 是否取全部 key，对应 keys * 这种写法
    unsigned long numkeys = 0;
    void *replylen = addDeferredMultiBulkLength(c);

    // 注意这里是 SafeIterator，不是普通迭代器
    di = dictGetSafeIterator(c->db->dict);
    allkeys = (pattern[0] == '*' && pattern[1] == '\0');
    while((de = dictNext(di)) != NULL) {
        sds key = dictGetKey(de);
        robj *keyobj;

        if (allkeys || stringmatchlen(pattern,plen,key,sdslen(key),0)) {
            keyobj = createStringObject(key,sdslen(key));
            // 判断是否过期，过期了要删除元素
            if (expireIfNeeded(c->db,keyobj) == 0) {
                addReplyBulk(c,keyobj);
                numkeys++;
            }
            decrRefCount(keyobj);
        }
    }
    dictReleaseIterator(di);
    setDeferredMultiBulkLength(c,replylen,numkeys);
}
```

难点就摆在这里：一边顺着链表走，一边还要把节点从字典里摘掉，指针不会出问题吗？

## 两个绕不开的难题

**难题一：遍历期间的修改。** 过期 key 被删除时，底层链表节点会被摘走，当前节点的 `next` 指针随之变化，迭代器的“下一步”还成立吗？

**难题二：重复遍历。** 扩容中的字典是「渐进式迁移」的，同时存在新旧两个 hashtable，遍历要先把旧表走完再走新表。如果中途恰好执行了 `rehashStep`，把**已经遍历过**的旧表元素搬到了新表里，那么这些元素会不会被再访问一次？

Redis 的全部设计都是围绕这两个问题展开的。

## 迭代器结构：一个 `safe` 字段分两种迭代器

Redis 提供了两种迭代器：安全迭代器与不安全迭代器。

```c
typedef struct dictIterator {
    dict *d;                    // 目标字典对象
    long index;                 // 当前遍历的槽位下标，初始化为 -1
    int table;                  // 当前在 ht[0] 还是 ht[1]
    int safe;                   // 最关键的一位：是否为安全迭代器
    dictEntry *entry;           // 迭代器当前指向的 entry
    dictEntry *nextEntry;       // 下一个 entry，提前缓存
    long long fingerprint;      // 迭代器指纹，用于捕捉遍历期间的结构变动
} dictIterator;

// 非安全迭代器：只读遍历，允许 rehashStep
// 获取非安全迭代器，只读迭代器，允许rehashStep
dictIterator *dictGetIterator(dict *d)
{
    dictIterator *iter = zmalloc(sizeof(*iter));

    iter->d = d;
    iter->table = 0;
    iter->index = -1;
    iter->safe = 0;
    iter->entry = NULL;
    iter->nextEntry = NULL;
    return iter;
}

// 安全迭代器：允许遍历中触发过期删除，但禁止 rehashStep
dictIterator *dictGetSafeIterator(dict *d) {
    dictIterator *i = dictGetIterator(d);
    i->safe = 1;
    return i;
}
```

所谓「安全」，包含两层含义：

- 遍历过程中可以放心地查找和修改字典——查找和修改可能触发过期判断，从而删掉内部元素，指针不会失效；
- 遍历结果不会出现元素重复，代价是要禁止 `rehashStep`。

相对的，「不安全」并不意味着危险，而是指这次遍历**把字典当成只读的**：只能反复调用 `dictNext` 往前走，不得调用任何可能触发过期判断、进而修改字典的函数。它的好处是不阻塞 rehash，代价是同一个元素可能被访问两次。

## 安全标记：字典上的 iterators 计数器

安全迭代器在开始遍历时给字典打一个标记，只要这个标记还在，`rehashStep` 就不干活，重复遍历自然也不会发生。

```c
typedef struct dict {
    dictType *type;
    void *privdata;
    dictht ht[2];
    long rehashidx;
    // 标记：当前挂在字典上的安全迭代器数量
    unsigned long iterators;
} dict;

// 只要存在安全迭代器，就禁止 rehash 推进
static void _dictRehashStep(dict *d) {
    if (d->iterators == 0) dictRehash(d,1);
}
```

## `dictNext` 的执行细节

安全迭代器允许在遍历中删除元素，链表节点随时可能被摘走。为此，迭代器必须提前把「下一个元素」记在自己身上，而不是事后从当前节点的 `next` 现取。

```c
dictEntry *dictNext(dictIterator *iter)
{
    while (1) {
        if (iter->entry == NULL) {
            // 开始遍历一个新槽位下的链表
            dictht *ht = &iter->d->ht[iter->table];
            if (iter->index == -1 && iter->table == 0) {
                // 第一次进入遍历流程
                if (iter->safe) {
                    // 打上安全标记，禁止字典 rehash
                    iter->d->iterators++;
                } else {
                    // 记录指纹，相当于给字典算了一个 md5
                    // 遍历期间结构若有任何变动，指纹就会对不上
                    iter->fingerprint = dictFingerprint(iter->d);
                }
            }
            iter->index++;  // index=0，正式进入第一个槽位
            if (iter->index >= (long) ht->size) {
                // 最后一个槽位也走完了
                if (dictIsRehashing(iter->d) && iter->table == 0) {
                    // 正在 rehash，切到第二个 hashtable 继续
                    iter->table++;
                    iter->index = 0;
                    ht = &iter->d->ht[1];
                } else {
                    // 遍历结束
                    break;
                }
            }
            // 把当前槽位的链表头登记为本次取出的元素
            iter->entry = ht->table[iter->index];
        } else {
            // 直接沿用上一次缓存好的下一个元素
            iter->entry = iter->nextEntry;
        }
        if (iter->entry) {
            // 提前缓存下一个元素，这一点非常关键
            // 否则当前元素在遍历中被过期删除后，就找不到后继节点了

            // 再进一步想：如果后面发生了 rehash，当前这条链表被打散
            // 旧链表会被拆成两截，分别挂到新数组的两个槽位下
            // 结果就是这条链表上的元素会被重复遍历两次

            // 如果被 rehash 的恰好是 index 之前的链表，那这些元素同样会被重复访问
            iter->nextEntry = iter->entry->next;
            return iter->entry;
        }
    }
    return NULL;
}
```

## 释放迭代器与指纹校验

遍历结束时要把安全标记摘掉；非安全迭代器则要校验指纹，一旦对不上就说明遍历期间字典结构被改过，属于典型的 failfast，服务器会直接崩溃退出。

```c
void dictReleaseIterator(dictIterator *iter)
{
    if (!(iter->index == -1 && iter->table == 0)) {
        if (iter->safe)
            iter->d->iterators--;   // 去掉禁止 rehash 的标记
        else
            assert(iter->fingerprint == dictFingerprint(iter->d));
    }
    zfree(iter);
}

// 计算字典指纹：把字典的关键字段按位糅合在一起
// 只要结构有变动，指纹就会变；如果只是某个 entry 的 value 被改，指纹不变
long long dictFingerprint(dict *d) {
    long long integers[6], hash = 0;
    int j;

    integers[0] = (long) d->ht[0].table;
    integers[1] = d->ht[0].size;
    integers[2] = d->ht[0].used;
    integers[3] = (long) d->ht[1].table;
    integers[4] = d->ht[1].size;
    integers[5] = d->ht[1].used;

    for (j = 0; j < 6; j++) {
        hash += integers[j];
        hash = (~hash) + (hash << 21);
        hash = hash ^ (hash >> 24);
        hash = (hash + (hash << 3)) + (hash << 8);
        hash = hash ^ (hash >> 14);
        hash = (hash + (hash << 2)) + (hash << 4);
        hash = hash ^ (hash >> 28);
        hash = hash + (hash << 31);
    }
    return hash;
}
```

## 为什么 rehash 会造成重复遍历

扩容迁移时，旧数组某个槽位下的链表，只可能被拆到新数组的两个槽位中，其数学规律就是掩码多出一位后，结果要么不变，要么多出一个 2 的幂：

```
hash mod 2^n = k
hash mod 2^(n+1) = k or k+2^n
```

理解了这个公式，上面那段注释里的场景就说得通了：遍历到一半时如果链表被打散，被拆出去的节点挂到了新数组里尚未扫到的位置，它们就会在稍后遍历 `ht[1]` 时被再访问一次。

## 什么场景该选哪种迭代器

判断标准其实很直白：

| 场景特征 | 选择 | 原因 |
| --- | --- | --- |
| 遍历结果不能重复，如 `bgaofrewrite` 遍历所有对象转成写指令 | `SafeIterator` | 持久化数据不允许重复写出 |
| 遍历结果不能重复，如 `bgsave` 遍历所有对象落盘 | `SafeIterator` | 同上 |
| 遍历过程中需要处理过期、修改字典（如 `keys`） | `SafeIterator` | 非安全迭代器是只读的，不能改字典 |
| 允许少量重复、也不需要结构性修改 | 非安全迭代器 | 不阻塞 rehash，代价是多看几个元素 |

换句话说，除了「不允许重复」和「需要顺手改字典」这两类，其余一律用非安全迭代器。

## 留一个思考

回到最后一个问题：`rehash` 对非安全遍历的影响究竟有多大？哪些元素会被重复，是零星几次，还是可能出现大面积重复？把 `dictNext` 里 `nextEntry` 和 `index` 的推进顺序，与 rehash 每次只搬一个桶的节奏对照起来推演一遍，答案就不难得到。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
