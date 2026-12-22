---
title: "金枝玉叶：拆解 Redis 基数树 Rax 的内部结构"
published: 2024-03-28
description: "从应用场景到节点内存布局，拆解 Redis 内部基数树 Rax 的压缩与非压缩结构设计，理解它为何适合 Stream、Cluster 槽位映射与前缀检索。"
tags: ["Redis", "Rax", "基数树", "数据结构", "源码分析"]
category: "Redis"
draft: false
---
Redis 的五种基础数据结构里，能当字典用的只有 hash 和 zset：hash 查找快，但键与键之间没有顺序；zset 有序，可这个顺序来自 score，而不是 key 本身。如果想按 key 的字典序维护一份映射，同时支持前缀范围的快速定位，Redis 内部准备了另一个角色——Rax（Radix Tree，基数树）。它是一棵有序字典树，所有 key 按字典序排列，定位、插入、删除都能在树的深度范围内完成。Redis 作者对这个结构的评价颇有意思：结构本身一目了然，实现却相当棘手，节点分裂、合并以及各种边界条件，稍不留神就会写出 bug。

![图 01](/images/juejin/redis/juejin-redis-deep-40-redis-rax-radix-tree-internals-01.png)

把这几种字典放进一张表，定位差异会更直观：

| 结构 | 排序依据 | 前缀范围查询 | 典型用途 |
| --- | --- | --- | --- |
| hash | 无 | 不支持 | 对象缓存、计数器 |
| zset | score | 不支持（按 score 范围） | 排行榜、延时队列 |
| rax | key 的字典序 | 支持 | Stream、Cluster 槽位映射 |

## 先看它解决什么问题

### 字典与前缀检索

一本英语词典就是一棵现成的 radix tree：全部单词按字典序挂在树上，每个词条的解释就是对应的 value。有了这棵树，既能直接检索某个单词，也能列出以某个前缀开头的所有单词——后者正是 hash 和 zset 都做不到的事情。

![图 02](/images/juejin/redis/juejin-redis-deep-40-redis-rax-radix-tree-internals-02.png)

### 具有分层前缀的编号

公安局的人员档案也可以看成 radix tree：key 是身份证号，value 是个人履历。身份证号的前缀按照地区一级一级划分，这与单词由字母逐位组成是同一个道理。于是既能按号码精确定位某个人的档案，也能快速查出某个小片区里都有哪些人。

### 时间序列

时间戳同样天然带有前缀结构：年、月、日、时、分、秒、毫秒、微秒、纳秒逐级编码，因此可以按字典序排序。把时间戳当成 key、把该时刻发生的事件内容当成 value，就能快速定位某一刻发生了什么，也能查询某段时间区间内的全部事件。

### Web 服务器的路由表

日常使用的 Web 框架路由，本质上也是一棵 radix tree：节点上挂满 URL 规则，每条规则附一个请求处理器。请求到来时，拿 URL 沿着树逐段向下遍历，最终命中对应的 handler。不过 URL 中允许出现正则 pattern，同一层节点之间也不强调顺序，所以严格来说它不算一棵标准的 radix tree。Go 语言的 HttpRouter 库在文档里就是这么描述的：

```
Priority   Path             Handle
9          \                *<1>
3          ├s               nil
2          |├earch\         *<2>
1          |└upport\        *<3>
2          ├blog\           *<4>
1          |    └:post      nil
1          |         └\     *<5>
2          ├about-us\       *<6>
1          |        └team\  *<7>
1          └contact\        *<8>
```

公共前缀共享同一个父节点，Priority 越大越优先匹配。

![图 03](/images/juejin/redis/juejin-redis-deep-40-redis-rax-radix-tree-internals-03.png)

### Redis Stream 的消息存储

Rax 在 Redis Stream 中用来存放消息队列。Stream 的消息 ID 由「时间戳 + 序号」拼成，天生就是时间序列消息。用 Rax 存储之后，既能根据消息 ID 快速定位到具体某条消息，也能从指定消息继续向后遍历后续的所有消息。

### Cluster 的槽位映射

在 Redis Cluster 中，Rax 还被用来记录槽位与 key 的对应关系，对应的变量名是 `slots_to_keys`。这个 raxNode 的 key 由槽位编号 hashslot 与对象 key 拼接而成：Cluster 的槽位数量是 16384，需要 2 个字节来表示，所以节点里存的 key 就是「2 字节 hashslot + 对象 key」组成的字符串。

![图 04](/images/juejin/redis/juejin-redis-deep-40-redis-rax-radix-tree-internals-04.png)

由于 rax 的 key 按前缀顺序挂接，同一个 hashslot 下的对象 key 会自然聚集在同一个 raxNode 分支下面。想遍历某个槽位下的全部对象 key，只要找到该槽位对应的分支即可，无需扫描整个键空间。

## 节点长什么样

rax 中节点数量众多，可分为根节点、叶节点与中间节点；有些中间节点携带 value，有些则纯粹出于结构需要、并不对应任何 value。单个节点的头部定义如下：

```c
struct raxNode {
    int<1> isKey;       // 该节点本身是否对应一个 key，根节点不对应 key
    int<1> isNull;      // 是否没有对应的 value，无意义的中间节点
    int<1> isCompressed; // 是否压缩存储，压缩的含义比较特别
    int<29> size;       // 子节点数量，或者在压缩形态下表示压缩字符串的长度
    byte[] data;        // 路由键、子节点指针、value 都存放在这里
}
```

前三个标志位各占 1 bit，size 占 29 bit，合起来正好 32 bit。真正的内容全部塞在后面的 `data` 里，而 `data` 的布局取决于这个节点是否压缩。

需要强调的是，rax 在结构上并非标准的 radix tree。当一个中间节点有多个子节点时，每个路由键只占一个字符；当它只有一个子节点时，路由键可以是一整串字符。后一种情形就是所谓的「压缩」：多个字符合并在一起，沿途不再为每个字符单独建节点。把前面那棵字典树按 Rax 的方式表示出来，形态大致如下：

![图 05](/images/juejin/redis/juejin-redis-deep-40-redis-rax-radix-tree-internals-05.png)

图中深蓝色的节点就是压缩节点。压缩带来的直接收益是节点数量与指针数量大幅减少；代价则是插入和删除时可能遇到需要拆开或合并的情况。

### 压缩结构的 data

子节点只有一个时，节点采用压缩结构，`data` 的伪代码形态是：

```c
struct data {
    optional struct { // 是否存在子节点，取决于 header 的 size 字段是否为零
        byte[] childKey;   // 路由键，压缩后是一整串字符
        raxNode* childNode; // 子节点指针
    } child;
    optional string value; // 是否存在 value，取决于 header 的 isNull 字段
}
```

![图 06](/images/juejin/redis/juejin-redis-deep-40-redis-rax-radix-tree-internals-06.png)

两个 optional 各有自己的判断依据：叶子节点没有子节点，child 字段就不存在；isNull 为真的中间节点没有 value，value 字段就不存在。因此同一段 `data` 在不同节点上可以有不同长度。

### 非压缩结构的 data

子节点有多个时，节点采用非压缩结构：每个路由键只占一个字符，多个字符排成列表，与子节点指针一一对应：

```c
struct data {
    byte[] childKeys;      // 路由键字符列表，每个元素是一个字符
    raxNode*[] childNodes; // 与字符一一对应的子节点指针数组
    optional string value; // 是否存在，取决于 header 的 isNull 字段
}
```

![图 07](/images/juejin/redis/juejin-redis-deep-40-redis-rax-radix-tree-internals-07.png)

读到这里可能会冒出一个疑问：如果某个节点只有一个子节点，并且路由键字符串的长度恰好为 1，那它算压缩还是非压缩？仔细想想会发现，在这种特殊情况下，两种形态在数据结构的表现上完全一致——`isCompressed` 是 0 还是 1，描述的都是同一棵树。这说明「压缩」标记刻画的是路由键的存储语义，而不是某种必须泾渭分明的节点类型。

## 增删节点为什么难写

Rax 的增删逻辑复杂度很高，代码里密集堆叠着 `if/else` 分支。插入一个 key 时，可能正好落在某个压缩字符串的中间，于是要把节点拆开（split），再把新分支挂上去；删除一个 key 时，某个中间节点可能只剩一个子节点，于是又要把父子节点合并（merge），以维持压缩形态。除此之外，还要处理 value 的挂载与摘除、isKey 与 isNull 标志位的翻转、size 字段的重新计数，以及根节点这一特殊身份带来的边界判断。这些情况互相组合，就是源码里那些令人头晕的条件分支的来源。

我最初读这部分实现时也常常被绕晕，于是索性先把结构层吃透，再回头攻实现。这里的取舍是：不逐行剖析源码，先把节点布局与应用场景建立成直觉；等真正需要改动或排查相关问题时，再从 `raxLowWalk`、`raxInsert`、`raxRemove` 这几个入口切入。想挑战的读者不妨试试看。

## 还能用在哪些地方

判断一种数据适不适合交给 radix tree，可以问三个问题：key 有没有明显的前缀层次？是否经常需要按前缀做范围查询？能否接受为压缩付出的分裂与合并复杂度？顺着这个标准，下面这些场合都很自然：

- IP 路由表的最长前缀匹配，CIDR 网段天然分层；
- 搜索框的自动补全与联想词；
- 文件路径、域名、配置中心的前缀订阅；
- 日志与时间序列的分层索引；
- 参数名、环境变量等命名空间的前缀检索。

Rax 的设计思路可以概括为两句话：用压缩换内存，用有序换范围查询。理解了节点头部那几个标志位和 `data` 的两种布局，再去读它的增删实现，就不会那么容易迷路了。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
