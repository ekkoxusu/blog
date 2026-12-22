---
title: "Redis 位图：用最少的字节记住每个「是与否」"
published: 2023-06-25
description: "Redis 位图用单个位存布尔状态，讲清 setbit/getbit 读写、bitcount 范围限制，以及 bitfield 的多位操作与溢出策略。"
tags: ["Redis", "位图", "bitfield", "内存优化", "数据结构"]
category: "Redis"
draft: false
---
## 一位一状态：位图的出发点

业务里有一类字段天生只有两个取值：今天签到还是没签到、用户在线还是离线、任务完成还是未完成。它们看着很小，但如果用普通 String key 存，代价会被悄悄放大：一年 365 条签到记录就是 365 个 key，用户规模上到亿级，光这一项就能吃掉大量内存。

Redis 位图给出的方案很直接：一条记录只占一个位。365 个位换算成 46 个字节，也就是一个稍长一点的字符串而已，空间被压到了原来的几十分之一。

![图 01](/images/juejin/redis/juejin-redis-deep-05-redis-bitmap-in-depth-01.gif)

有一点必须先说清楚：位图不是一种特殊的数据结构，它的内容就是普通字符串，即 byte 数组。所以我们既可以用 GET/SET 整体读写它，也可以用 GETBIT/SETBIT 把同一份 byte 数组当成「位数组」来逐位操作。两种视角随时切换，这才是位图真正灵活的地方。

举个统计月活的例子：为了去重，通常会用 Set 记录当天所有活跃用户的 id，内存消耗相当可观。换成位图后，每个用户固定占据位图上的一个位置，0 表示不活跃、1 表示活跃，月底遍历一遍做一次 1 的计数，月度活跃用户数就出来了。不过这个方案有前提条件：userid 必须是整数且大致连续，同时活跃占比不能太低。如果 id 稀疏或者只有零星几个活跃用户，位图会变成一段很长的「空白字符串」，反而得不偿失。

本节内容偏底层，初读有些吃力是正常的。从经验看，面试中真正写过 Redis 位图代码的同学并不多，掌握它是个不错的差异化加分项。

## 基本使用：自动扩容与三种存取组合

Redis 的位数组是自动扩展的：如果 setbit 写入的偏移超出了当前内容长度，Redis 会自动对位数组做零扩充，不会报越界。

下面不直接 set 一个 hello，而是用位操作把它「拼」出来。先用 Python 命令行拿到每个字符的 ASCII 码二进制形式：

```python
>>> bin(ord('h'))
'0b1101000'   # 高位 -> 低位
>>> bin(ord('e'))
'0b1100101'
>>> bin(ord('l'))
'0b1101100'
>>> bin(ord('l'))
'0b1101100'
>>> bin(ord('o'))
'0b1101111'
```

![图 02](/images/juejin/redis/juejin-redis-deep-05-redis-bitmap-in-depth-02.gif)

接着用 redis-cli 设置前两个字符。只设置值为 1 的位即可：h 需要设置 1/2/4 位，e 需要设置 9/10/13/15 位。这里有个容易踩的坑——位数组的索引顺序与字符内部的位顺序是相反的，索引 0 对应的是字节的最高位，而不是最低位。

```text
127.0.0.1:6379> setbit s 1 1
(integer) 0
127.0.0.1:6379> setbit s 2 1
(integer) 0
127.0.0.1:6379> setbit s 4 1
(integer) 0
127.0.0.1:6379> setbit s 9 1
(integer) 0
127.0.0.1:6379> setbit s 10 1
(integer) 0
127.0.0.1:6379> setbit s 13 1
(integer) 0
127.0.0.1:6379> setbit s 15 1
(integer) 0
127.0.0.1:6379> get s
"he"
```

注意 setbit 的返回值是这一位原来的值，返回 0 说明原本是空位。这个例子可以理解为「零存整取」：逐位存，整体取。对应的还有「零存零取」和「整存零取」——所谓「整存」，就是用字符串一次性填充所有位，覆盖掉旧内容。

**零存零取**

```text
127.0.0.1:6379> setbit w 1 1
(integer) 0
127.0.0.1:6379> setbit w 2 1
(integer) 0
127.0.0.1:6379> setbit w 4 1
(integer) 0
127.0.0.1:6379> getbit w 1  # 获取某个具体位置的值 0/1
(integer) 1
127.0.0.1:6379> getbit w 2
(integer) 1
127.0.0.1:6379> getbit w 4
(integer) 1
127.0.0.1:6379> getbit w 5
(integer) 0
```

**整存零取**

```text
127.0.0.1:6379> set w h  # 整存，用字符串覆盖整个位数组
(integer) 0
127.0.0.1:6379> getbit w 1
(integer) 1
127.0.0.1:6379> getbit w 2
(integer) 1
127.0.0.1:6379> getbit w 4
(integer) 1
127.0.0.1:6379> getbit w 5
(integer) 0
```

如果某个字节恰好是不可打印字符，redis-cli 会以十六进制形式展示它，而不是把乱码直接刷到终端：

```text
127.0.0.1:6379> setbit x 0 1
(integer) 0
127.0.0.1:6379> setbit x 1 1
(integer) 0
127.0.0.1:6379> get x
"\xc0"
```

## bitcount 与 bitpos：统计和查找

位图提供了两条聚合指令：bitcount 统计指定范围内 1 的个数，bitpos 查找指定范围内第一个 0 或 1 出现的位置。

放回签到场景就很直观：用 bitcount 统计用户累计签到了多少天，用 bitpos 找出用户第一次签到是哪一天；带上 `[start, end]` 范围参数后，就能把统计限定在某段时间内。

```text
127.0.0.1:6379> set w hello
OK
127.0.0.1:6379> bitcount w
(integer) 21
127.0.0.1:6379> bitcount w 0 0  # 第一个字符中 1 的位数
(integer) 3
127.0.0.1:6379> bitcount w 0 1  # 前两个字符中 1 的位数
(integer) 7
127.0.0.1:6379> bitpos w 0  # 第一个 0 位
(integer) 0
127.0.0.1:6379> bitpos w 1  # 第一个 1 位
(integer) 1
127.0.0.1:6379> bitpos w 1 1 1  # 从第二个字符算起，第一个 1 位
(integer) 9
127.0.0.1:6379> bitpos w 1 2 2  # 从第三个字符算起，第一个 1 位
(integer) 17
```

这里有一处设计上的遗憾：start 和 end 都是字节索引，意味着指定的位范围必须是 8 的倍数，不能任意到「位」这一级。所以想统计某个月内用户签到多少天，没法直接用 bitcount 一次搞定，只能先用 getrange 把该月覆盖的字节内容整段取出来，再在内存里手工统计，流程相当繁琐。对接这类需求时要提前意识到这个限制，别等到写代码时才发现。

## bitfield：把多个位操作打包执行

前面的 setbit/getbit 一次只能动一个位。想批量读写多个位，要么上管道，要么就要请出 Redis 3.2 引入的 bitfield 指令——它可以一条命令里串联多个位操作。

bitfield 有三个子指令：get、set、incrby，都能对某段连续的位进行读写。限制是单个子指令最多处理 64 个连续位，超过就拆成多个子指令，而 bitfield 支持一次执行多个子指令。

![图 03](/images/juejin/redis/juejin-redis-deep-05-redis-bitmap-in-depth-03.png)

对照上图看几个例子，注意类型前缀：`u` 表示无符号数，`i` 表示有符号数，数字是位宽，后面跟起始偏移。

```text
127.0.0.1:6379> set w hello
OK
127.0.0.1:6379> bitfield w get u4 0  # 从第一个位开始取 4 个位，结果是无符号数 (u)
(integer) 6
127.0.0.1:6379> bitfield w get u3 2  # 从第三个位开始取 3 个位，结果是无符号数 (u)
(integer) 5
127.0.0.1:6379> bitfield w get i4 0  # 从第一个位开始取 4 个位，结果是有符号数 (i)
1) (integer) 6
127.0.0.1:6379> bitfield w get i3 2  # 从第三个位开始取 3 个位，结果是有符号数 (i)
1) (integer) -3
```

有符号与无符号的差别在于最高位是否被当作符号位：无符号数的全部位都参与取值，非负；有符号数第一位是符号位，第一位为 1 就表示负数。位宽上也有限制——有符号数最多 64 位，无符号数最多 63 位，因为 Redis 协议中的 integer 本身就是有符号 64 位，没法承载 64 位无符号值。超出限制会直接报参数错误。

既然支持多子指令，就可以一次取回好几段：

```text
127.0.0.1:6379> bitfield w get u4 0 get u3 2 get i4 0 get i3 2
1) (integer) 6
2) (integer) 5
3) (integer) 6
4) (integer) -3
```

再看 set 子指令：把第二个字符 e 换成 ASCII 码为 97 的 a，返回值是修改前的旧值。

```text
127.0.0.1:6379> bitfield w set u8 8 97  # 从第 9 个位开始，把接下来 8 个位替换成无符号数 97
1) (integer) 101
127.0.0.1:6379> get w
"hallo"
```

第三个子指令 incrby 对指定范围的位做自增。只要有自增，就得考虑溢出：加正数可能上溢，加负数可能下溢。Redis 的默认策略是折返（wrap），即把溢出的符号位直接丢弃——8 位无符号数 255 加 1 会归零，8 位有符号数 127 加 1 会变成 -128。

```text
127.0.0.1:6379> set w hello
OK
127.0.0.1:6379> bitfield w incrby u4 2 1  # 从第三个位开始，对接下来 4 位无符号数 +1
1) (integer) 11
127.0.0.1:6379> bitfield w incrby u4 2 1
1) (integer) 12
127.0.0.1:6379> bitfield w incrby u4 2 1
1) (integer) 13
127.0.0.1:6379> bitfield w incrby u4 2 1
1) (integer) 14
127.0.0.1:6379> bitfield w incrby u4 2 1
1) (integer) 15
127.0.0.1:6379> bitfield w incrby u4 2 1  # 溢出折返了
1) (integer) 0
```

如果折返不符合业务语义，可以用 overflow 子指令指定溢出行为，可选三种：折返 wrap（默认）、报错不执行 fail、饱和截断 sat（超出范围就停在最大值或最小值）。要留意 overflow 的作用范围：它只对紧随其后的那一条子指令生效，执行完溢出策略就回到默认的 wrap。

**饱和截断 sat**

```text
127.0.0.1:6379> set w hello
OK
127.0.0.1:6379> bitfield w overflow sat incrby u4 2 1
1) (integer) 11
127.0.0.1:6379> bitfield w overflow sat incrby u4 2 1
1) (integer) 12
127.0.0.1:6379> bitfield w overflow sat incrby u4 2 1
1) (integer) 13
127.0.0.1:6379> bitfield w overflow sat incrby u4 2 1
1) (integer) 14
127.0.0.1:6379> bitfield w overflow sat incrby u4 2 1
1) (integer) 15
127.0.0.1:6379> bitfield w overflow sat incrby u4 2 1  # 保持最大值
1) (integer) 15
```

**失败不执行 fail**

```text
127.0.0.1:6379> set w hello
OK
127.0.0.1:6379> bitfield w overflow fail incrby u4 2 1
1) (integer) 11
127.0.0.1:6379> bitfield w overflow fail incrby u4 2 1
1) (integer) 12
127.0.0.1:6379> bitfield w overflow fail incrby u4 2 1
1) (integer) 13
127.0.0.1:6379> bitfield w overflow fail incrby u4 2 1
1) (integer) 14
127.0.0.1:6379> bitfield w overflow fail incrby u4 2 1
1) (integer) 15
127.0.0.1:6379> bitfield w overflow fail incrby u4 2 1  # 不执行，返回 nil
1) (nil)
```

## 小结与动手练习

把位图收进工具箱的理由有三条：一是省空间，一个位承载一个布尔状态；二是视图统一，字符串和位数组随时互换；三是能力齐全，bitcount/bitpos 负责聚合，bitfield 负责成段读写和计数自增，配合溢出策略还能让语义更可控。落地时别忘了两个前提：id 要连续、密度要够；范围参数按字节对齐，做不到「按天精确圈选某个月」这种细粒度。

留两个练习巩固一下：

1. 前面只用位操作拼出了 `he`，请把完整的 `hello` 五个字符全部用 setbit 手工设置一遍，再用 get 验证结果。
2. bitfield 支持在同一条命令里混用多个 set/get/incrby 子指令，试着设计一条命令，同时完成「取一段位、改一段位、自增一段位」并观察返回值的顺序。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
