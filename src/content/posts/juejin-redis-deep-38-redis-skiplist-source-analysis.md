---
title: "Redis 跳跃列表源码拆解：从查找路径到 rank 跨度"
published: 2024-03-14
description: "拆解 Redis zset 跳跃列表的结构、随机层数、查找插入删除与 span 排名机制，并复盘 zadd 更新优化的来龙去脉。"
tags: ["Redis", "跳跃列表", "zset", "源码分析", "数据结构"]
category: "Redis"
draft: false
---
## 从 zset 的双结构说起

在 Redis 里，zset 从来不是单一结构。它一边用 hash 保存 member 与 score 的映射，保证按 member 查询 score 的复杂度接近 O(1)；另一边还要维护按 score 有序的序列，以支持范围查询、按排名取值等操作。前者像 Java 里的 HashMap，后者则是本节的主角：跳跃列表（skiplist）。

![图 01](/images/juejin/redis/juejin-redis-deep-38-redis-skiplist-source-analysis-01.png)

也就是说，zset 的内部实现可以理解为「hash 字典 + 跳跃列表」。hash 部分负责 value 到 score 的快速定位，跳跃列表负责有序性与范围能力。接下来我们拆开跳跃列表，看看它为什么能在链表之上做出近似二分查找的效率。

## 基本骨架：多层链表与哨兵头节点

先看结构示意。图中只画了四层，而 Redis 的跳跃表最多支持 64 层，理论上足以容纳 2^64 个元素。每个 kv 块对应一个节点，节点之间通过指针串成双向链表，并且按 score 从小到大有序排列。

![图 02](/images/juejin/redis/juejin-redis-deep-38-redis-skiplist-source-analysis-02.png)

为了便于理解，可以把节点与跳表结构简化为下面这样：

```c
struct zslnode {
  string value;          // 成员对象
  double score;          // 分值
  zslnode*[] forwards;   // 每一层的前向指针
  zslnode* backward;     // 后退指针
}

struct zsl {
  zslnode* header;              // 跳跃列表头节点
  int maxLevel;                 // 当前最高层数
  map<string, zslnode*> ht;     // hash 结构，保存 value 到节点的映射
}
```

头节点 header 也是一个特殊节点，它的 value 字段为空，score 使用 Double.MIN_VALUE 垫底，因此永远排在所有真实节点之前。节点之间的层高并不相同：层数越高的节点越少，同一层的节点通过 forwards 指针横向串联，遍历总是从 header 出发。Redis 源码中对应节点类型为 zskiplistNode，这里用简化结构帮助理解。

## 查找：从最高层一路下降

如果跳跃列表只有一层，定位插入位置就只能沿着链表挨个比较，复杂度是 O(n)。但链表没法像有序数组那样直接做二分查找。跳跃列表的做法是给链表加上多层索引：先在最高层向右走，找到最后一个比目标小的节点；然后下降一层继续向右，重复这个过程，直到第 0 层。这样每一层都跳过大量节点，定位复杂度可以降到 O(lg(n))。

![图 03](/images/juejin/redis/juejin-redis-deep-38-redis-skiplist-source-analysis-03.png)

假设要定位图中的紫色节点，过程大致是：从 header 的最高层开始，向右找到该层最后一个比目标小的节点；然后降一层，从这个节点继续向右，再找到这一层最后一个比目标小的节点；如此反复，直到最底层。沿途经过的这些「每一层最后一个比目标小的节点」串起来，就是所谓的搜索路径。

搜索路径的意义不只是找到位置。后续插入、删除、更新节点时，都需要依靠这条路径把各层指针重新接好。可以把它理解为一次查找过程中留下的「父节点数组」。

## 随机层数：用概率换平衡

新节点的层数不能拍脑袋决定，否则跳表可能退化。Redis 使用随机算法分配层数：每晋升一层都进行一次概率判断。直观目标是让约 50% 的节点只有 Level1、25% 到 Level2、12.5% 到 Level3，依次递减。

```c
/* 为新节点随机生成层数，返回值在 1 到 ZSKIPLIST_MAXLEVEL 之间 */
int zslRandomLevel(void) {
    int level = 1;
    while ((random() & 0xFFFF) < (ZSKIPLIST_P * 0xFFFF))
        level += 1;
    return (level < ZSKIPLIST_MAXLEVEL) ? level : ZSKIPLIST_MAXLEVEL;
}
```

不过 Redis 标准源码中的晋升概率 ZSKIPLIST_P 只有 0.25，而不是 0.5。也就是说，官方实现更加扁平：高层节点更稀少，单层上需要遍历的节点会稍多一些，但整体层高较低，内存与维护成本也更可控。

| 层数 | 达到该层的概率（P=0.25） |
| --- | --- |
| Level1 | 100% |
| Level2 | 25% |
| Level3 | 6.25% |
| Level4 | 约 1.56% |

因为高层节点本来就少，如果每次都从固定的 64 层开始遍历，会浪费不少空跑。跳表因此记录了当前的 maxLevel，查找时直接从 maxLevel 开始下降，效率更高。

## 插入：把搜索路径缝合起来

插入过程可以分成三步：先查找搜索路径，再随机新节点层数，最后把新节点接入各层链表，并更新跨度与最高层数。核心源码如下：

```c
zskiplistNode *zslInsert(zskiplist *zsl, double score, sds ele) {
    // 保存每一层的搜索路径
    zskiplistNode *update[ZSKIPLIST_MAXLEVEL], *x;
    // 保存每一层经过的跨度
    unsigned int rank[ZSKIPLIST_MAXLEVEL];
    int i, level;

    serverAssert(!isnan(score));
    x = zsl->header;

    // 从最高层向下寻找插入位置，得到搜索路径
    for (i = zsl->level - 1; i >= 0; i--) {
        rank[i] = (i == zsl->level - 1) ? 0 : rank[i + 1];
        // score 相同时还要比较 value
        while (x->level[i].forward &&
               (x->level[i].forward->score < score ||
                (x->level[i].forward->score == score &&
                 sdscmp(x->level[i].forward->ele, ele) < 0))) {
            rank[i] += x->level[i].span;
            x = x->level[i].forward;
        }
        update[i] = x;
    }

    // 为新节点随机分配层数
    level = zslRandomLevel();

    // 如果新节点高于当前最高层，补上缺失层的搜索路径
    if (level > zsl->level) {
        for (i = zsl->level; i < level; i++) {
            rank[i] = 0;
            update[i] = zsl->header;
            update[i]->level[i].span = zsl->length;
        }
        zsl->level = level;
    }

    // 创建新节点
    x = zslCreateNode(level, score, ele);

    // 逐层重排前向指针与跨度
    for (i = 0; i < level; i++) {
        x->level[i].forward = update[i]->level[i].forward;
        update[i]->level[i].forward = x;
        x->level[i].span = update[i]->level[i].span - (rank[0] - rank[i]);
        update[i]->level[i].span = (rank[0] - rank[i]) + 1;
    }

    // 未受影响的更高层，跨度要加一
    for (i = level; i < zsl->level; i++) {
        update[i]->level[i].span++;
    }

    // 维护后退指针与尾节点
    x->backward = (update[0] == zsl->header) ? NULL : update[0];
    if (x->level[0].forward)
        x->level[0].forward->backward = x;
    else
        zsl->tail = x;

    zsl->length++;
    return x;
}
```

代码里最值得关注的是 update 数组与 rank 数组。update 记录每一层最后一个比新节点小的节点，也就是搜索路径；rank 记录从 header 走到 update[i] 时跨过的节点数。新节点接入后，各层的 forward 指针与 span 都要重新计算，否则后续按排名查询会失真。如果新节点层数高于当前 maxLevel，还要把更高层的搜索路径补成 header，并更新跳表最高层。

## 删除与更新：先删后插的取舍

删除的思路与插入对称：先沿各层找到搜索路径，然后对每一层相关节点重排前向指针，同时修正后退指针与 span。删除完成后，如果最高层已经没有节点，还需要把 maxLevel 降下来。

更新则发生在 zadd 遇到「member 已存在但 score 改变」的场景。假设新 score 不会改变排序位置，理论上直接修改 score 就够了；但如果位置变化，就必须把节点从旧位置摘除，再插入到新位置。Redis 采用了一个简单直接的策略：只要 score 变了，就删除旧节点再重新插入。

```c
/* score 变化时，删除旧节点并重新插入 */
if (score != curscore) {
    zskiplistNode *node;
    serverAssert(zslDelete(zs->zsl, curscore, ele, &node));
    znode = zslInsert(zs->zsl, score, node->ele);

    // 复用原来的 SDS 字符串，释放旧节点外壳
    node->ele = NULL;
    zslFreeNode(node);

    // hash 表中的值仍指向 score，这里更新指针
    dictGetVal(de) = &znode->score;
    *flags |= ZADD_UPDATED;
}
```

这种实现会经历两次路径搜索，逻辑清晰，但确实存在优化空间：如果 score 的变化很小，排序位置没有改变，是否可以直接改 score 后返回？这是原文留给读者讨论的问题，也引出了后面的小故事。

## score 相同时怎么办

极端情况下，zset 中所有元素的 score 都相同。如果排序只比较 score，跳跃列表的定位就可能退化成 O(n)。Redis 的作者显然考虑到了这一点：当 score 相等时，继续比较 member 的字符串值。也就是说，排序键实际上是「score + value」的组合，score 相同再按 value 字典序排列。这样即使分值全部相同，节点之间仍然有稳定的全序关系，查找效率不会退化成线性扫描。

## rank 是怎么算出来的

zset 还支持获取元素排名，例如 zrank、zrevrank。单纯靠上面的链表结构，rank 只能从头数，成本是 O(n)。Redis 的优化是在每个 forward 指针上增加 span 字段，表示从当前节点跳到下一个节点时跨过了多少个节点。

```c
struct zslforward {
  zslnode* item;   // 下一个节点
  long span;       // 跨度
}

struct zslnode {
  String value;
  double score;
  zslforward*[] forwards;  // 每一层的前向指针与跨度
  zslnode* backward;       // 后退指针
}
```

插入和删除时，Redis 会小心维护这些 span。计算排名时，从 header 出发沿搜索路径下降，把沿途经过的 span 累加起来，就能得到目标节点的排名。这样排名查询也变成了 O(lg(n))，而不再需要从头遍历。

## 思考与后续

回到前面的问题：score 变化但位置不变时，能否跳过删除再插入？2018 年 7 月 28 日，老钱向 Redis 的 Github Repo 提交了一个优化建议，标题是《maybe an optimizable point for zadd operation》。5 天后，Redis 作者 Antirez 接受了这个建议，对 skiplist 相关代码做了小修改并合并到 master。Antirez 还表示，这个小优化在某些应用场景下可以为 zset 带来 10% 以上的性能提升。

![图 04](/images/juejin/redis/juejin-redis-deep-38-redis-skiplist-source-analysis-04.png)

这个插曲说明，源码阅读并不只是「看懂实现」，还可以进一步追问：这里的策略是否总是最优？有没有更贴合实际访问模式的改进？跳跃列表本身用随机层数换取了近似平衡，用 span 换取了排名能力，再通过 zadd 更新路径上的取舍暴露出新的优化点。把这些设计连起来看，才能理解 Redis 在简单与高效之间做的工程平衡。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
