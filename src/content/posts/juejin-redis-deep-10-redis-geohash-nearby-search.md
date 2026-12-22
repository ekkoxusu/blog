---
title: "Redis GeoHash 实战：附近的人如何高效落地"
published: 2023-08-03
description: "从数据库矩形筛选的瓶颈出发，讲解 Redis GeoHash 的二维映射、zset 存储与六个 Geo 指令的实战用法，并给出大 key 拆分建议。"
tags: ["Redis", "GeoHash", "地理位置", "zset", "高并发"]
category: "Redis"
draft: false
---
当业务里出现“附近的车”“附近的餐馆”“附近的人”，本质上都是在做同一件事：给定一个经纬度，找出附近的对象并按距离排序。Redis 从 3.2 版本开始内置 GEO 模块，让这类需求不必完全依赖数据库或额外的地理索引服务。理解它的关键，不是记住几个命令，而是先看清底层数据结构：Geo 在 Redis 里仍然是一个 zset。

## 数据库方案：矩形筛选能撑多久

地图上的位置通常用二维经纬度表示。经度范围是 (-180, 180]，纬度范围是 (-90, 90]；纬度以赤道为界，北正南负，经度以本初子午线为界，东正西负。例如望京 SOHO 的坐标可写成 (116.48105, 39.996794)，两个值都是正数，因为中国位于东北半球。

距离不远时，可以用勾股定理做近似计算。但经纬度坐标的“密度”并不一致：地球是椭球，经线向两极收敛，单位经度对应的地面距离会随纬度升高而缩小，所以不能简单认为经度 360 度、纬度 180 度，距离密度就是 2:1。对精度要求不高的“附近”场景，可以忽略加权；若要更准确，通常在计算平方差时按纬度做系数加权，例如引入 cos(lat) 的近似。

如果位置数据放在关系数据库里，表结构大致是 (id, x, y)。最直接的做法是遍历全表计算距离再排序，但数据量一上来就无法接受。更常见的思路是先用矩形区域缩小候选集，再对候选集做精确距离计算和排序。指定半径 r 后，一条 SQL 就能圈出矩形：

```sql
select id from positions where x0-r < x < x0+r and y0-r < y < y0+r
```

为了让这类查询尽量快，通常需要在经纬度上建立双向复合索引 (x, y)。如果用户对结果不满意，还可以扩大半径继续筛选。

![图 01](/images/juejin/redis/juejin-redis-deep-10-redis-geohash-nearby-search-01.png)

问题在于，数据库擅长的是事务与结构化查询，并不擅长高并发、低延迟的海量“附近”计算。当请求量很大时，即使有复合索引，这种方案也很难成为理想选择。

## GeoHash：把二维坐标压到一维

业界通用的地理位置距离排序算法是 GeoHash，Redis 也采用了这一思路。它把二维经纬度映射成一维整数，让距离相近的二维点在一维空间中也尽量靠近。查询“附近的人”时，先定位目标点在一维线上的位置，再取附近的点即可。

具体做法是把地球表面划分为一系列正方形方格，像围棋棋盘一样。每个坐标落入唯一方格，方格越小，精度越高。编码方式可以用“切蛋糕”来理解：一个正方形蛋糕横竖各切一刀，分成四块，分别标记为 00、01、10、11；再对每个小方块继续二分，得到更长的二进制编码。切得越细，二进制整数越长，位置也越精确。

![图 02](/images/juejin/redis/juejin-redis-deep-10-redis-geohash-nearby-search-02.gif)

真实 GeoHash 算法并不只有这一种划分方式，不同切分策略会得到不同的整数编码。编码完成后，每个坐标都能表示为一个整数，也能由整数还原坐标；整数越长，还原损失越小。对于“附近的人”，这点精度损失通常可以忽略。

之后，GeoHash 还会对整数做 base32 编码，字符集是 0-9、a-z，并去掉 a、i、l、o 四个字母，最终得到字符串。Redis 内部则用 52 位整数表示经纬度编码，并放进 zset：value 是元素 key，score 是 GeoHash 的 52 位整数值。zset 的 score 是浮点数，但 52 位整数可以被无损存储。

所以使用 Redis Geo 时，要始终记得它底层就是一个 zset（更具体说是 skiplist 支撑的有序集合）。通过 score 排序可以找到坐标附近的元素，把 score 还原后又能得到原始坐标。实际实现会更复杂，但抓住“zset + score”这个模型，很多行为就很容易理解。

## Redis Geo 指令实战

Redis 提供的 Geo 指令只有 6 个，掌握它们并不难。使用前再次提醒：Geo 数据本质上仍是 zset，因此 zset 的很多操作可以直接复用。

![图 03](/images/juejin/redis/juejin-redis-deep-10-redis-geohash-nearby-search-03.png)

### 增加元素

geoadd 接收集合名以及一个或多个“经度、纬度、名称”三元组。一次可以写入多个元素：

```bash
127.0.0.1:6379> geoadd company 116.48105 39.996794 juejin
(integer) 1
127.0.0.1:6379> geoadd company 116.514203 39.905409 ireader
(integer) 1
127.0.0.1:6379> geoadd company 116.489033 40.007669 meituan
(integer) 1
127.0.0.1:6379> geoadd company 116.562108 39.787602 jd 116.334255 40.027400 xiaomi
(integer) 2
```

Redis 没有单独的 Geo 删除指令，因为底层是 zset，直接使用 zrem 即可删除元素。

### 计算距离

geodist 计算两个元素之间的距离，参数包括集合名、两个元素名和距离单位：

```bash
127.0.0.1:6379> geodist company juejin ireader km
"10.5501"
127.0.0.1:6379> geodist company juejin meituan km
"1.3878"
127.0.0.1:6379> geodist company juejin jd km
"24.2739"
127.0.0.1:6379> geodist company juejin xiaomi km
"12.9606"
127.0.0.1:6379> geodist company juejin juejin km
"0.0000"
```

距离单位可以是 m、km、ml、ft，分别表示米、千米、英里和尺。从结果看，掘金和美团距离最近，因为两者都在望京附近。

### 获取元素坐标

geopos 可以获取集合中任意元素的经纬度，一次可传多个元素：

```bash
127.0.0.1:6379> geopos company juejin
1) 1) "116.48104995489120483"
   2) "39.99679348858259686"
127.0.0.1:6379> geopos company ireader
1) 1) "116.5142020583152771"
   2) "39.90540918662494363"
127.0.0.1:6379> geopos company juejin ireader
1) 1) "116.48104995489120483"
   2) "39.99679348858259686"
2) 1) "116.5142020583152771"
   2) "39.90540918662494363"
```

可以看到，取回的坐标和写入值存在轻微误差。原因是 GeoHash 对二维坐标做一维映射本身有损，再从整数还原时会有细小偏差。对“附近的人”这类场景，这点误差通常不影响业务。

### 获取 GeoHash 字符串

geohash 返回元素的 base32 编码字符串，这个值可用于 geohash.org 定位：

```bash
127.0.0.1:6379> geohash company ireader
1) "wx4g52e1ce0"
127.0.0.1:6379> geohash company juejin
1) "wx4gd94yjn0"
```

访问 `http://geohash.org/wx4g52e1ce0`，可以看到地图指向的位置与预期一致。

![图 04](/images/juejin/redis/juejin-redis-deep-10-redis-geohash-nearby-search-04.png)

### 查询附近的元素

georadiusbymember 根据集合中已有元素查询附近元素，参数较丰富：

```bash
# 20 公里以内最多 3 个元素，按距离正序；结果不会排除自身
127.0.0.1:6379> georadiusbymember company ireader 20 km count 3 asc
1) "ireader"
2) "juejin"
3) "meituan"
# 20 公里以内最多 3 个元素，按距离倒序
127.0.0.1:6379> georadiusbymember company ireader 20 km count 3 desc
1) "jd"
2) "meituan"
3) "juejin"
# withcoord / withdist / withhash 用于携带附加信息
127.0.0.1:6379> georadiusbymember company ireader 20 km withcoord withdist withhash count 3 asc
1) 1) "ireader"
   2) "0.0000"
   3) (integer) 4069886008361398
   4) 1) "116.5142020583152771"
      2) "39.90540918662494363"
2) 1) "juejin"
   2) "10.5501"
   3) (integer) 4069887154388167
   4) 1) "116.48104995489120483"
      2) "39.99679348858259686"
3) 1) "meituan"
   2) "11.5748"
   3) (integer) 4069887179083478
   4) 1) "116.48903220891952515"
      2) "40.00766997707732031"
```

除了按已有元素查，还可以用 georadius 直接按经纬度查附近元素。它更适合“用户当前定位附近的车/餐馆”这类需求，参数与 georadiusbymember 基本一致，只是把目标元素换成了坐标值：

```bash
127.0.0.1:6379> georadius company 116.514202 39.905409 20 km withdist count 3 asc
1) 1) "ireader"
   2) "0.0000"
2) 1) "juejin"
   2) "10.5501"
3) 1) "meituan"
   2) "11.5748"
```

## 大 key 与集群迁移的注意事项

地图应用中，车、餐馆、人的数据可能有百万甚至千万条。如果全部塞进一个 zset，就会形成典型的大 key。在 Redis 集群环境中，集合可能从一个节点迁移到另一个节点；单个 key 的数据量过大，会显著拖慢迁移过程，甚至造成线上卡顿。经验上，集群环境里单个 key 对应的数据量不宜超过 1M，否则迁移风险较高。

因此，Geo 数据更建议使用单独的 Redis 实例部署，而不是直接放进集群环境。如果数据量过亿甚至更大，还需要做拆分：可以按国家拆、按省拆、按市拆，人口特别密集的城市还可以按区拆。这样既能降低单个 zset 的体积，也能让查询和迁移更可控。

## 小结

Redis Geo 的本质是把二维经纬度通过 GeoHash 映射成 52 位整数，再以 zset 的 score 存储。围绕这一结构，geoadd、geodist、geopos、geohash、georadiusbymember、georadius 覆盖了写入、距离计算、坐标还原、编码查询和附近检索等常用能力。工程落地时，除了用对命令，更要关注 GeoHash 的有损特性和大 key 风险：前者决定了精度边界，后者决定了系统在集群与海量数据下是否稳定。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
