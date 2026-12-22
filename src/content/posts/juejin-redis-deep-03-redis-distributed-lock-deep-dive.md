---
title: "Redis 分布式锁：从占位实现到原子指令的实践指南"
published: 2023-06-09
description: "从 setnx 的原子性缺陷讲到 SET EX NX，再到超时续期与可重入实现，系统梳理 Redis 分布式锁的正确用法与边界。"
tags: ["Redis", "分布式锁", "并发控制", "Lua", "Java"]
category: "Redis"
draft: false
---
## 并发写入的老毛病：读—改—写不是原子的

在单机里我们会用 `synchronized` 或者 `ReentrantLock` 把临界区保护起来，可一旦系统分布式部署，请求被分发到不同进程、不同机器上，JVM 里的那把锁根本管不到别人。一个很常见的场景是：某次操作需要先读出用户的状态，在内存里改完再写回去。如果两个请求同时执行这段逻辑，它们读到的都是旧值，各自改完再保存，后落盘的那次会覆盖掉前一次的修改，最终结果和串行执行完全对不上。问题的根源在于「读取」和「保存」这两个动作合起来并不是原子的。

Wiki 对原子操作的解释是：不会被线程调度机制打断的操作；这种操作一旦开始，就一直运行到结束，中间不会有任何 context switch（线程切换）。

![图 01](/images/juejin/redis/juejin-redis-deep-03-redis-distributed-lock-deep-dive-01.png)

要限制跨进程的并发执行，就得有一把全局可见的锁——这就是分布式锁。它在实际项目里出现频率极高，也是面试的重点考点：原理多数人知道个大概，但落到具体细节上，用错的远比想象中多。

## 占位实现：从 setnx 到 SET EX NX

分布式锁在 Redis 里最朴素的实现就是「占一个位」：别的进程来占时发现已经有人蹲在那里了，就放弃或者稍后再试。

占位使用 `setnx`（set if not exists），只有抢到的客户端才能写入成功；用完之后再 `del` 释放：

```bash
# 这里的冒号只是普通字符，没有任何特殊含义，换成别的符号也一样
> setnx lock:codehole true
OK
... 执行临界区逻辑 ...
> del lock:codehole
(integer) 1
```

这一版有个明显的漏洞：如果临界区逻辑执行到一半抛异常，`del` 可能没机会执行，锁就永远留在那里，形成死锁，谁也别想再拿到它。

自然的想法是给锁加一个过期时间，比如 5 秒，这样即使中途异常，5 秒之后锁也会自动释放：

```bash
> setnx lock:codehole true
OK
> expire lock:codehole 5
... 执行临界区逻辑 ...
> del lock:codehole
(integer) 1
```

可惜依然不严密：如果在 `setnx` 成功之后、`expire` 执行之前，服务器进程突然挂了（掉电或者被人为 kill），`expire` 就没机会执行，死锁照样发生。根因是 `setnx` 和 `expire` 是两条独立指令，不具备原子性。那能不能用 Redis 事务兜底？不行——事务要求所有命令一口气执行完，而 `expire` 是否应该执行取决于 `setnx` 的结果，事务里没有 if-else 分支逻辑。

于是开源社区涌现出一批专门做分布式锁的 library，实现逻辑相当复杂，普通用户要花很大精力才能读懂。也就是说，要上分布式锁，光有 Jedis 或者 redis-py 还不够，还得额外引入这些第三方库。

![图 02](/images/juejin/redis/juejin-redis-deep-03-redis-distributed-lock-deep-dive-02.gif)

为了收拾这个局面，Redis 2.8 给 `set` 指令加了扩展参数，把 `setnx` 和 `expire` 合并成一条原子指令：

```bash
> set lock:codehole true ex 5 nx
OK
... 执行临界区逻辑 ...
> del lock:codehole
```

这条 `set key value ex 5 nx` 就是 `setnx` 与 `expire` 的组合形态，也是分布式锁的精髓所在。有了它，前面那批第三方锁库基本可以退场了。

## 超时：锁也会半路失效

Redis 分布式锁解决不了临界区执行时间超过锁有效期的问题。假设锁 5 秒过期，而临界区逻辑跑了 8 秒：第 5 秒锁被自动释放，第二个线程趁虚而入拿到锁，此时第一个线程还在临界区里跑着。两段本该严格串行的代码就这样并行执行了，结果依然错乱。

所以，不要把耗时较长的任务塞进锁里。如果偶尔真的出现了这种情况，数据上的一点小错乱往往只能靠人工介入修复。

一个相对稳妥的做法是给 value 塞一个随机数，释放锁时先比对 value 是否和自己写入的一致，再决定删不删——这样可以保证不属于自己的锁不会被自己误删（除非它已经过期、被服务器自动释放了）：

```python
tag = random.randint(...)  # 随机数，用来标识锁的持有者
if redis.set(key, tag, nx=True, ex=5):
    do_something()
    redis.delifequals(key, tag)  # 假想的 delifequals 指令
```

但比对 value 和删除 key 仍然是两步操作，Redis 并没有提供 `delifequals` 这样的指令，需要借助 Lua 脚本把这两步合成一次原子执行：

```lua
-- delifequals
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
```

这同样不是完美方案，只是相对安全一点：一旦真的超时，当前线程逻辑还没跑完，别的线程照样会乘虚而入。

## 可重入：把复杂度推给客户端

可重入性指的是：线程在已持有锁的情况下再次请求同一把锁，仍然能够成功；同一个线程可以多次加锁，锁的持有计数随之递增。Java 里的 `ReentrantLock` 就是典型的可重入锁。要让 Redis 分布式锁支持可重入，就得对客户端的 `set` 方法做一层包装，用 `ThreadLocal` 记录当前线程对每把锁的持有次数。

```python
# -*- coding: utf-8 -*-
import redis
import threading

locks = threading.local()
locks.redis = {}

def key_for(user_id):
    return "account_{}".format(user_id)

def _lock(client, key):
    return bool(client.set(key, True, nx=True, ex=5))

def _unlock(client, key):
    client.delete(key)

def lock(client, user_id):
    key = key_for(user_id)
    if key in locks.redis:
        locks.redis[key] += 1      # 本线程已持有，计数加一即可
        return True
    ok = _lock(client, key)
    if not ok:
        return False
    locks.redis[key] = 1
    return True

def unlock(client, user_id):
    key = key_for(user_id)
    if key in locks.redis:
        locks.redis[key] -= 1
        if locks.redis[key] <= 0:
            del locks.redis[key]
            _unlock(client, key)   # 计数归零，真正释放
        return True
    return False

client = redis.StrictRedis()
print("lock", lock(client, "codehole"))
print("lock", lock(client, "codehole"))
print("unlock", unlock(client, "codehole"))
print("unlock", unlock(client, "codehole"))
```

这还不是可重入锁的全部：精确一点说，客户端本地那份额外的锁计数也该考虑过期时间，代码复杂度会继续升高。老钱对此的态度是不推荐使用可重入锁——它把复杂度转嫁到了客户端；在编写业务方法时稍作结构上的调整，完全可以不用可重入。

Java 版本的思路与 Python 一致，同样基于 `ThreadLocal` 加引用计数：

```java
public class RedisWithReentrantLock {

  private ThreadLocal<Map<String, Integer>> lockers = new ThreadLocal<>();

  private Jedis jedis;

  public RedisWithReentrantLock(Jedis jedis) {
    this.jedis = jedis;
  }

  // 真正向 Redis 申请锁
  private boolean _lock(String key) {
    return jedis.set(key, "", "nx", "ex", 5L) != null;
  }

  // 真正删除 Redis 上的锁
  private void _unlock(String key) {
    jedis.del(key);
  }

  private Map<String, Integer> currentLockers() {
    Map<String, Integer> refs = lockers.get();
    if (refs != null) {
      return refs;
    }
    lockers.set(new HashMap<>());
    return lockers.get();
  }

  public boolean lock(String key) {
    Map<String, Integer> refs = currentLockers();
    Integer refCnt = refs.get(key);
    if (refCnt != null) {          // 本线程已持有，递增引用计数
      refs.put(key, refCnt + 1);
      return true;
    }
    boolean ok = this._lock(key);
    if (!ok) {
      return false;
    }
    refs.put(key, 1);
    return true;
  }

  public boolean unlock(String key) {
    Map<String, Integer> refs = currentLockers();
    Integer refCnt = refs.get(key);
    if (refCnt == null) {
      return false;
    }
    refCnt -= 1;
    if (refCnt > 0) {
      refs.put(key, refCnt);
    } else {
      refs.remove(key);
      this._unlock(key);
    }
    return true;
  }

  public static void main(String[] args) {
    Jedis jedis = new Jedis();
    RedisWithReentrantLock redis = new RedisWithReentrantLock(jedis);
    System.out.println(redis.lock("codehole"));
    System.out.println(redis.lock("codehole"));
    System.out.println(redis.unlock("codehole"));
    System.out.println(redis.unlock("codehole"));
  }
}
```

## 小结与自问

把这几个版本串起来看，Redis 分布式锁的演进路线其实很清楚：先解决「占位」，再解决「原子性」，接着是「超时误删」，最后是可重入的取舍。每一步都是在补上一步的窟窿，而每一次补窟窿都会引入新的复杂度，这也是为什么文档里反复强调：锁越简单，越不容易出事。

更多细节会在拓展篇《拾遗漏补 —— 再谈分布式锁》中继续展开。留两个问题给你自己：

1. Review 一下自己项目里的分布式锁，它的加锁、过期、释放方式是否标准正确？
2. 如果还没用过分布式锁，想想自己的业务里有没有哪段逻辑其实已经需要它了？

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
