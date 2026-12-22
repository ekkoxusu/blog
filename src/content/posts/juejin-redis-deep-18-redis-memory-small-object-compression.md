---
title: "Redis 内存节流术：小对象压缩、回收与分配器"
published: 2023-10-06
description: "从 32 位编译、ziplist/intset 小对象压缩到存储界限、内存回收与 jemalloc 分配器，讲清 Redis 如何节省内存。"
tags: ["Redis", "内存优化", "ziplist", "intset", "内存管理"]
category: "Redis"
draft: false
---
Redis 把所有数据放在内存里，内存就是它的生命线。业务侧当然要控制 key 的数量和体积，但 Redis 自身也在数据结构层面做了大量“节流”设计：小集合先用紧凑结构存，超过阈值再升级；删除内存后不一定立刻还给操作系统；分配器也不自己造轮子。下面按这几个点拆开看。

## 32 位编译：用地址空间换内存

Redis 如果用 32 位编译，内部指针占用的空间会减半。对于内存规模不超过 4GB 的小型站点，32 位编译能省下可观的内存；4GB 不够时，可以通过多实例横向拆分。代价是地址空间受限，所以这套方案只适合小容量缓存场景，不要拿它去扛大内存实例。

## 小对象压缩：小集合不必一上来就用重型结构

先做一个类比：HashMap 是二维结构，元素很少时反而浪费空间；如果改用一维数组，查找时线性遍历也不慢，甚至可能更快。Redis 对“小集合”也是这个思路，在集合元素很少时使用紧凑存储，而不是直接上哈希表或跳表。

下面这个 Java 小例子用两个列表模拟 HashMap，重点不在性能，而在说明“小数据量下，线性数组也能完成 put/get/remove”：

```java
public class CompactArrayMap<K, V> {
    private List<K> keys = new ArrayList<>();
    private List<V> values = new ArrayList<>();

    public V put(K key, V value) {
        for (int i = 0; i < keys.size(); i++) {
            if (keys.get(i).equals(key)) {
                V old = values.get(i);
                values.set(i, value);
                return old;
            }
        }
        keys.add(key);
        values.add(value);
        return null;
    }

    public V get(K key) {
        for (int i = 0; i < keys.size(); i++) {
            if (keys.get(i).equals(key)) {
                return values.get(i);
            }
        }
        return null;
    }

    public V remove(K key) {
        for (int i = 0; i < keys.size(); i++) {
            if (keys.get(i).equals(key)) {
                keys.remove(i);
                return values.remove(i);
            }
        }
        return null;
    }
}
```

### ziplist：连续字节数组里的相邻 entry

Redis 的 ziplist 是一段紧凑的字节数组，元素一个挨一个存放。`zlbytes`、`zltail`、`zlend` 这些头部字段不必深究，先把握“连续、紧凑、相邻”这个核心。

![图 01](/images/juejin/redis/juejin-redis-deep-18-redis-memory-small-object-compression-01.png)

当 ziplist 用来存 hash 时，key 和 value 会作为两个相邻 entry 存在一起；用来存 zset 时，value 和 score 也会相邻存放。可以用 `object encoding` 直接观察：

```
127.0.0.1:6379> hset hello a 1
(integer) 1
127.0.0.1:6379> hset hello b 2
(integer) 1
127.0.0.1:6379> hset hello c 3
(integer) 1
127.0.0.1:6379> object encoding hello
"ziplist"
```

```
127.0.0.1:6379> zadd world 1 a
(integer) 1
127.0.0.1:6379> zadd world 2 b
(integer) 1
127.0.0.1:6379> zadd world 3 c
(integer) 1
127.0.0.1:6379> object encoding world
"ziplist"
```

### intset：整数集合的紧凑数组

如果 set 里的元素全是整数，而且个数不多，Redis 会使用 intset：它就是一个紧凑的整数数组。intset 会按整数范围动态选择 16 位、32 位或 64 位表示；新元素超出当前范围时，就从 uint16 升级到 uint32，再升级到 uint64。

![图 02](/images/juejin/redis/juejin-redis-deep-18-redis-memory-small-object-compression-02.png)

```
127.0.0.1:6379> sadd hello 1 2 3
(integer) 3
127.0.0.1:6379> object encoding hello
"intset"
```

一旦 set 中混入字符串元素，intset 会立即升级为 hashtable。这个思路和 Java 的 HashSet 类似：HashSet 内部也是用 HashMap 来承载元素的。

```
127.0.0.1:6379> sadd hello yes no
(integer) 2
127.0.0.1:6379> object encoding hello
"hashtable"
```

## 存储界限：小对象何时“毕业”

紧凑结构不会无限膨胀。元素数量变多，或者某个 value 变长，Redis 就会把集合升级成标准结构。相关阈值可以在配置中看到：

```
hash-max-ziplist-entries 512  # hash 元素个数超过 512 改用标准结构
hash-max-ziplist-value 64    # hash 任意元素的 key/value 长度超过 64 改用标准结构
list-max-ziplist-entries 512 # list 元素个数超过 512 改用标准结构
list-max-ziplist-value 64    # list 任意元素长度超过 64 改用标准结构
zset-max-ziplist-entries 128 # zset 元素个数超过 128 改用标准结构
zset-max-ziplist-value 64    # zset 任意元素长度超过 64 改用标准结构
set-max-intset-entries 512   # set 整数元素个数超过 512 改用标准结构
```

### 实验一：元素数量触发升级

用 Python 连续写入 512 个 hash 元素，再写入第 513 个，观察编码变化：

```python
import redis

client = redis.StrictRedis()
client.delete('hello')
for i in range(512):
    client.hset('hello', str(i), str(i))
print(client.object('encoding', 'hello'))  # 获取对象编码
client.hset('hello', '512', '512')
print(client.object('encoding', 'hello'))  # 再次获取对象编码
```

输出：

```
ziplist
hashtable
```

### 实验二：单元素长度触发升级

再构造 value 长度逐渐增长的 hash。前 64 个元素的 value 长度从 1 到 64，仍然可以用 ziplist；插入一个长度为 65 的 value 后，编码升级：

```python
import redis

client = redis.StrictRedis()
client.delete('hello')
for i in range(64):
    client.hset('hello', str(i), '0' * (i + 1))
print(client.object('encoding', 'hello'))
client.hset('hello', '512', '0' * 65)
print(client.object('encoding', 'hello'))
```

输出：

```
ziplist
hashtable
```

两个实验分别验证了 entries 阈值和 value 长度阈值：任一条件越界，紧凑结构都会切换为标准结构。

## 内存回收：删除 key 后内存为何不降

Redis 删除 key，并不保证立刻把空闲内存还给操作系统。假设 Redis 当前占用 10GB，删掉 1GB 的 key 后再看内存，可能几乎没变化。原因是操作系统按页回收内存：只要某个页上还有一个 key 在使用，这个页就不能被回收。被删除的 key 往往分散在很多页里，每页都还留着别的 key，于是这些页仍然“脏”着。

如果执行 `flushdb` 把所有 key 清掉，大部分页面变得完全干净，操作系统就能立即回收。Redis 自身也会复用尚未归还的空闲内存：就像仓库货架上的格子，货物搬走后格子还在，下一批货物可以直接放进空格；操作系统回收则更像把整排货架拆走。

## 内存分配：把专业事交给 jemalloc

内存分配要考虑分页、碎片、性能和效率，Redis 没有自己实现通用分配器，而是交给第三方库：默认使用 Facebook 的 jemalloc，也可以切换到 Google 的 tcmalloc。jemalloc 在 Redis 场景下性能稍好，因此成为默认选择。

执行 `info memory` 可以看到分配器信息，关键字段是 `mem_allocator`：

```
127.0.0.1:6379> info memory
# Memory
used_memory:809608
used_memory_human:790.63K
used_memory_rss:8232960
mem_fragmentation_ratio:10.17
mem_allocator:jemalloc-3.6.0
```

其中 `mem_fragmentation_ratio` 可以用来观察内存碎片情况，`mem_allocator` 则告诉我们当前用的是哪个分配器。

## 小结

Redis 的内存优化是一条组合拳：小容量实例可考虑 32 位编译；小集合用 ziplist、intset 这类紧凑结构，超过 entries/value 阈值再升级；删除后的内存按页回收并优先复用；通用内存分配交给 jemalloc。理解这些机制，才能在实际运维中解释“为什么删了 key 内存没降”“为什么小 hash 更省内存”这类问题。

扩展阅读：关于 jemalloc 的内存分配细节，可参考 tinylab 的《jemalloc —— 内存分配的奥义》：http://tinylab.org/memory-allocation-mystery-%C2%B7-jemalloc-a/

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
