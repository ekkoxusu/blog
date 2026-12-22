---
title: "层峦叠嶂：Redis 布隆过滤器从实战到原理"
published: 2023-07-11
description: "从新闻推荐去重场景切入，讲清 Redis 布隆过滤器的安装、bf 指令用法、误判率实测与调参、位数组原理、空间公式及其应用。"
tags: ["Redis", "布隆过滤器", "去重", "位数组", "缓存"]
category: "Redis"
draft: false
---
上一节我们用 HyperLogLog 解决了"大概有多少个不同值"的统计问题，但它对外只提供了 pfadd 和 pfcount，并没有类似 pfcontains 的指令。一旦需求从"估数"变成"某个值到底在不在里面"，HyperLogLog 就帮不上忙了，这里需要的是另一件工具。

## 从新闻推荐的去重问题说起

设想你在维护一个资讯类 App 的推荐模块。每次给用户推新内容前，系统都得把已经看过的稿子剔掉，否则用户一打开就是老三样。最直觉的做法是给每个用户存一份阅读历史，推荐时拿候选集逐条比对。用户量一上来、阅读记录一多，这种比对方式就很难优雅地扛住线上流量。

![图 01](/images/juejin/redis/juejin-redis-deep-07-redis-bloom-filter-guide-01.gif)

如果历史记录落在关系数据库里，每推一条都要走一次 exists 查询，高并发下数据库基本扛不住。换成严格语义的缓存呢？比如用 Set 把历史记录全部装进内存——速度快了，但每个用户几十上百条记录，总量随用户数线性膨胀，撑住一个月还行，撑几年成本难以接受。既要体积小，又要查询快，还要能去重，三者似乎难以兼得，这正是布隆过滤器要解决的场景。

## 布隆过滤器是什么

可以把布隆过滤器看成一个"不太精确的 Set"：它的 contains 判断会产生误判，但误判不是随机的，方向是确定的。

> 布隆过滤器说某个值存在，这个值可能不存在；它说不存在，那就一定不存在。

打个比方，它说"不认识你"，那肯定不认识；它说"见过你"，可能只是你的面貌特征恰好和它记忆里的某张脸由若干相似特征拼凑重合，于是误认。回到推荐的例子：已经看过内容能被准确过滤掉，没看过的新内容里只有极小一部分被误判成"看过"而漏掉，绝大多数仍然能正常推给用户。也就是说，推出去的内容一定不重复，只是可能少推了一点。

## Redis 中的布隆过滤器

官方的布隆过滤器是随 Redis 4.0 的模块（Module）机制一起登场的：它以插件形态加载进 Redis Server，对外暴露一组 bf 开头的指令。为了省去编译安装的麻烦，用 Docker 拉起环境最省事：

```bash
> docker pull redislabs/rebloom             # 拉取带 RedisBloom 模块的镜像
> docker run -p6379:6379 redislabs/rebloom  # 启动容器
> redis-cli                                 # 连上容器里的 Redis
```

## 基本指令与 Java 客户端

核心指令只有两个：bf.add 添加元素，bf.exists 查询元素，用法分别对标 Set 的 sadd 与 sismember。区别在于这两个指令一次只处理一个元素；批量场景要用 bf.madd 和 bf.mexists。

```
127.0.0.1:6379> bf.add codehole user1
(integer) 1
127.0.0.1:6379> bf.exists codehole user1
(integer) 1
127.0.0.1:6379> bf.exists codehole user4
(integer) 0
127.0.0.1:6379> bf.madd codehole user4 user5 user6
1) (integer) 1
2) (integer) 1
3) (integer) 1
127.0.0.1:6379> bf.mexists codehole user4 user5 user6 user7
1) (integer) 1
2) (integer) 1
3) (integer) 1
4) (integer) 0
```

Java 客户端这里有个坑：Jedis 2.x 没有开放命令扩展机制，拿它去访问 Redis Module 提供的 bf.* 指令是行不通的。RedisLabs 提供了单独的 JReBloom，但它依赖尚未正式发布、也没有进入 Maven 中央仓库的 Jedis 3.0，需要从 GitHub 自行下载，用起来比较别扭。想省心的话可以用 lettuce，它在很早就支持了指令扩展。

## 误判实验：为什么一直测不出来

先写个脚本连续塞 10 万个 user，每塞一个就查一次它自己：

```py
client.delete("codehole")
for i in range(100000):
    client.execute_command("bf.add", "codehole", "user%d" % i)
    ret = client.execute_command("bf.exists", "codehole", "user%d" % i)
    if ret == 0:
        print i
        break
```

Java 版本写法类似，用 Client 包装 add/exists 即可。跑完什么都不会输出，哪怕把规模再加一个 0 也一样。原因在于：布隆过滤器对已经见过的元素绝不会误判，误判只会发生在"没见过的元素"上。所以要把查询对象换成它没见过的下一个元素：

```py
for i in range(100000):
    client.execute_command("bf.add", "codehole", "user%d" % i)
    # 查询的是当前过滤器没见过的元素
    ret = client.execute_command("bf.exists", "codehole", "user%d" % (i + 1))
    if ret == 1:
        print i
        break
```

这次输出 214，也就是加到第 214 个元素时出现了第一次误判。

## 测量误判率与自定义参数

测量思路很直接：随机生成一批字符串，切成两半，一半做训练集、一半做测试集，训练完之后拿测试集去过一遍，统计被判为"存在"的比例。

```py
users = list(set([random_string(64) for i in range(100000)]))
users_train = users[:len(users) / 2]
users_test = users[len(users) / 2:]
# ... 训练后遍历测试集，统计返回 1 的次数
print falses, len(users_test)
```

结果是 628 / 50000，误判率 1% 出头。想降低误判率，需要使用自定义参数的过滤器：默认参数的过滤器是在第一次 bf.add 时自动创建的，若要在写入之前显式指定，得先用 bf.reserve 指令——key 已存在时该指令会报错。它有三个参数：key、error_rate（错误率）和 initial_size（预计元素数量）。

- error_rate 越小，需要的存储空间越大；
- initial_size 是预估要装的元素数，实际数量超出这个值之后误判率会上升；
- 不调用 bf.reserve 时，默认 error_rate 为 0.01，initial_size 为 100。

在原脚本里加上一句 `client.execute_command("bf.reserve", "codehole", 0.001, 50000)`，Java 侧对应 `client.createFilter("codehole", 50000, 0.001)`，重复跑下来结果变成 6 / 50000，约 0.012%，比预期的 0.1% 还低不少。概率本身有波动，只要没有高出预期太多，都属正常现象。

## 两个使用注意点

initial_size 估得过大浪费空间，估得过小影响准确度，务必事先尽量精确地估计元素规模，并留出一定冗余，避免实际值意外高出预估。error_rate 越小，空间开销越大；对精度要求不高的场合可以适当放宽。比如新闻去重，误判率高一点只是让少量文章错失了触达用户的机会，整体阅读量不会因此发生巨大变化。

## 原理：位数组与无偏哈希

![图 02](/images/juejin/redis/juejin-redis-deep-07-redis-bloom-filter-guide-02.png)

在 Redis 内部，一个布隆过滤器就是一块大型位数组（bit array）加上若干个无偏 hash 函数——"无偏"指哈希结果分布得比较均匀。

add 时，用多个 hash 函数对 key 做哈希得到若干整数，再对位数组长度取模，算出若干下标，把这些位置的 bit 全部置为 1。查询时做同样的计算，检查这几个位置是否都为 1：只要有一个是 0，就能断言 key 不存在；若全为 1，只能说"极有可能存在"，因为这些 1 可能是别的 key 留下的。位数组越稀疏，判断正确的概率越大；越拥挤，误判就越多。

这也意味着：不要让实际元素数远远超过 initial_size。一旦超出，应当重建过滤器——分配一个更大的位数组，把历史元素重新批量灌进去，这就要求我们在别的存储里保存全部历史元素。好在 error_rate 不会因为数量超出就陡增，给了重建相对宽松的时间窗口。

## 空间占用估算

设预计元素数为 n、错误率为 f，由此推出位数组长度 l（单位 bit）和 hash 函数的最佳数量 k：

```
k = 0.7 * (l / n)      # 约等于
f = 0.6185 ^ (l / n)   # ^ 表示次方运算
```

从公式里能读出几个结论：

1. l/n 越大，错误率 f 越低，与直觉一致；
2. l/n 越大，所需的最佳 hash 函数个数也越多，计算开销随之上升；
3. 每个元素平均占 1 字节（l/n = 8）时，错误率约 2%；
4. 错误率 10% 时，平均每元素约 4.792 bit，取 5 bit；
5. 错误率 1% 时，约 9.585 bit，取 10 bit；
6. 错误率 0.1% 时，约 14.377 bit，取 15 bit。

有人会问：一个元素要占 15 bit，相对 Set 的空间优势还剩多少？关键在于 Set 存的是元素内容本身（字符串长度动辄几十上百字节），外加一个 4 字节或 8 字节的引用指针，具体取决于 32 位还是 64 位系统；而布隆过滤器只存指纹，15 bit 不到 2 字节，优势依然明显。嫌公式麻烦的话，直接用现成的在线计算器输入参数即可：

![图 03](/images/juejin/redis/juejin-redis-deep-07-redis-bloom-filter-guide-03.png)

## 实际元素超出预期后的误判率

引入倍数 t（实际元素数 / 预计元素数），有这样一个极限近似公式：

```
f = (1 - 0.5 ^ t) ^ k   # k 为 hash 函数的最佳数量
```

分别取错误率为 10%、1%、0.1% 对应的 k 值，把曲线画出来：

![图 04](/images/juejin/redis/juejin-redis-deep-07-redis-bloom-filter-guide-04.png)

曲线相当陡峭：错误率 10% 的方案，t = 2 时错误率升至接近 40%；1% 的方案升至 15%；0.1% 的方案升至 5%。这解释了为什么超出预估之后必须尽快安排重建。

## 用不上 Redis 4.0 怎么办

Redis 4.0 之前也有第三方布隆过滤器库，但实现上多基于 Redis 位图，一次 exists 会拆成多次 getbit 调用，网络开销明显更高；实现质量也参差不齐，比如 pyrebloom 就不支持重连与重试，生产使用需要自己封装一层。可参考的实现在 Python 侧是 pyreBloom，Java 侧是 Orestes-Bloomfilter。

## 更多应用场景

- 爬虫 URL 去重：URL 动辄千万上亿条，用集合全量存下来太浪费空间，布隆过滤器能大幅压缩存储，代价是漏抓极少量页面。
- NoSQL 数据库：HBase、Cassandra、LevelDB、RocksDB 内部都内置了布隆过滤器，查询某个 row 之前先用内存中的过滤器拦掉大量肯定不存在的请求，显著减少磁盘 IO。
- 垃圾邮件过滤：邮箱系统普遍使用，偶尔有正常邮件被误投进垃圾箱，正是误判造成的，概率很低。

## 小结

布隆过滤器的定位是"牺牲一点点准确性，换取数量级上的空间与性能优势"。落地之前先想清楚两件事：能接受多大的误判率，以及预计要装多少元素；运行过程中记得监控实际规模，一旦接近或超出预估就主动重建。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
