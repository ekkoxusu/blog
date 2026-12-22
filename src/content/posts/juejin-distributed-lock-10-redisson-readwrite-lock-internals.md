---
title: "拆解 Redisson 分布式读写锁：加锁、互斥、WatchDog 与解锁全链路"
published: 2024-01-26
description: "围绕 Redisson 分布式读写锁的 Lua 实现，拆解读写加锁、共享互斥、WatchDog 续期、可重入与解锁流程。"
tags: ["分布式", "分布式锁", "Redis", "Redisson", "读写锁"]
category: "分布式"
draft: false
---
## 先看读写锁的存储骨架

上一篇我们拆的是分布式读写锁的思想，这一篇把视角落到 Redisson 的具体实现。读锁和写锁最终都落在同一个 Redis Hash 中，但它比普通互斥锁多了两个关键设计。

第一，Hash 中会维护一个 `mode` 字段，值为 `read` 或 `write`，用于标记当前锁的类型。这个字段是实现读读共享、读写互斥、写写互斥的重要依据。第二，由于读锁可以共享，同一个 Hash 里可能同时存在多把读锁，因此每把读锁都需要单独维护过期时间，Redisson 会为每把读锁创建独立的 timeoutKey。

简单看一下结构：

```text
readWriteLock: {
  mode: read,
  uuid:threadId1: 1,
  uuid:threadId2: 1
}
```

这里的 `mode` 负责判断锁类型，Hash 字段负责记录每个线程的持有次数，timeoutKey 负责让共享读锁各自拥有独立租期。后面的加锁、续期、重入和解锁，基本都围绕这三件事展开。

## 读锁与写锁如何加锁

### 读锁首次加锁

读锁加锁的核心在 `org.redisson.RedissonReadLock#tryLockInnerAsync`。它先读取 Hash 中的 `mode`，如果 `mode == false`，说明当前没有任何读写锁，于是创建读锁基础结构：

```lua
local mode = redis.call('hget', KEYS[1], 'mode')
if mode == false then
  redis.call('hset', KEYS[1], 'mode', 'read')
  redis.call('hset', KEYS[1], ARGV[2], 1)
  redis.call('set', KEYS[2] .. ':1', 1)
  redis.call('pexpire', KEYS[2] .. ':1', ARGV[1])
  redis.call('pexpire', KEYS[1], ARGV[1])
  return nil
end
```

这段 Lua 做了几件事：先把 `mode` 写成 `read`，再把当前线程标识写入 Hash 并计数为 1；随后为这把读锁创建 timeoutKey，并给 timeoutKey 和 Hash 都设置过期时间。也就是说，读锁不仅锁住整个读写锁的 Hash，还额外持有一个属于自己的超时 key。

![图 01](/images/juejin/distributed/juejin-distributed-lock-10-redisson-readwrite-lock-internals-01.png)

### 写锁首次加锁

写锁加锁更接近普通互斥锁，源码位于 `org.redisson.RedissonWriteLock#tryLockInnerAsync`。无锁时直接写入 `mode = write`、当前线程计数，并给 Hash 设置过期时间：

```lua
local mode = redis.call('hget', KEYS[1], 'mode')
if mode == false then
  redis.call('hset', KEYS[1], 'mode', 'write')
  redis.call('hset', KEYS[1], ARGV[2], 1)
  redis.call('pexpire', KEYS[1], ARGV[1])
  return nil
end
```

写锁不需要为每把锁单独创建 timeoutKey，因为写锁本身是互斥的，同一时刻只允许一个线程持有写锁。结构大致如下：

```text
readWriteLock: {
  mode: write,
  uuid:threadId: 1
}
```

![图 02](/images/juejin/distributed/juejin-distributed-lock-10-redisson-readwrite-lock-internals-02.png)

## 组合语义怎样落到判断上

### 读读共享

读读共享之所以成立，是因为读锁加锁时不仅允许无锁进入，也允许当前已经是读锁时继续进入。核心判断是：

```lua
if (mode == 'read') or (mode == 'write' and redis.call('hexists', KEYS[1], ARGV[3]) == 1) then
  local ind = redis.call('hincrby', KEYS[1], ARGV[2], 1)
  local key = KEYS[2] .. ':' .. ind
  redis.call('set', key, 1)
  redis.call('pexpire', key, ARGV[1])
  local remainTime = redis.call('pttl', KEYS[1])
  redis.call('pexpire', KEYS[1], math.max(remainTime, ARGV[1]))
  return nil
end
```

当 `mode == read` 时，新的读锁可以直接加入 Hash；如果 `mode == write`，则只有当前线程已经持有写锁时才允许继续加读锁。后面的 `hincrby` 用于当前线程的持有次数自增，`set` 和 `pexpire` 用于维护新的 timeoutKey，最后再通过 `pttl` 和 `pexpire` 给整个 Hash 续期。

因此，不同线程可以各自在 Hash 中留下一条字段，同时各自拥有独立的 timeoutKey，这就是读读共享的落地方式。

![图 03](/images/juejin/distributed/juejin-distributed-lock-10-redisson-readwrite-lock-internals-03.png)

### 读写互斥

读写互斥要分两个方向看。

先加读锁、再加写锁时，写锁源码只有在 `mode == write` 时才进入后续逻辑；当前 `mode` 是 `read`，条件不成立，Lua 最终返回 Hash 的剩余过期时间。外层发现返回值不是 `null`，就知道本次加锁失败，进入等待重试。

先加写锁、再加读锁时，读锁源码中的第一个条件是 `mode == read`，不成立；第二个条件是 `mode == write` 且当前线程已经持有写锁。若当前线程不是写锁持有者，这个条件也不成立，于是同样返回剩余过期时间并等待重试。只有写锁持有者自己继续加读锁时，才会被允许通过，这可以理解为一种锁降级或重入边界。

### 写写互斥

写锁的判断更直接。只有 `mode == false` 时才能创建写锁；如果当前已经有写锁，还要继续判断 Hash 中是否存在当前线程字段。存在则说明是写锁重入，不存在则说明别的线程持有写锁，直接返回 `pttl` 让外层等待。

换句话说，只要锁类型是 `write`，写写之间天然互斥；只有在当前线程已经持有写锁的前提下，才允许通过计数增加实现重入。

## WatchDog 的差异化续期

写锁的 WatchDog 与普通互斥锁基本一致，核心是给锁的 Hash 续期。读锁的 WatchDog 则多了一层工作：它不仅要续期 Hash，还要为每一把共享读锁单独续期 timeoutKey。

读锁续期位于 `org.redisson.RedissonReadLock#renewExpirationAsync`，核心逻辑可以简化为：

```lua
redis.call('pexpire', KEYS[1], ARGV[1])
if redis.call('hlen', KEYS[1]) > 1 then
  local keys = redis.call('hkeys', KEYS[1])
  for _, key in ipairs(keys) do
    local counter = tonumber(redis.call('hget', KEYS[1], key))
    if type(counter) == 'number' then
      for i = counter, 1, -1 do
        redis.call('pexpire', KEYS[2] .. ':' .. key .. ':rwlock_timeout:' .. i, ARGV[1])
      end
    end
  end
end
return 1
```

为什么不能只给 Hash 续期？因为读锁可以共享，Hash 中可能同时存在多个线程的读锁。每个线程的 timeoutKey 才是对应读锁的独立租期。如果只续 Hash，不同读锁的过期时间就无法分别维护；而逐个遍历 Hash 字段并续期对应的 timeoutKey，才能保证共享场景下的租期一致性和可控性。

![图 04](/images/juejin/distributed/juejin-distributed-lock-10-redisson-readwrite-lock-internals-04.png)

## 可重入的实现方式

### 写锁重入

写锁重入的前提非常明确：当前锁必须是写锁，而且这把写锁属于当前线程。源码中先判断 `mode == write`，再用 `hexists` 判断当前线程字段是否存在；存在时执行 `hincrby` 自增 1，并取出当前 Hash 的剩余过期时间，再把它延长一个租期。

```lua
if (mode == 'write') then
  if (redis.call('hexists', KEYS[1], ARGV[2]) == 1) then
    redis.call('hincrby', KEYS[1], ARGV[2], 1)
    local currentExpire = redis.call('pttl', KEYS[1])
    redis.call('pexpire', KEYS[1], currentExpire + ARGV[1])
    return nil
  end
end
```

例如第一次加写锁时值为 1，重入一次后变成 2。释放时再逐次递减，直到归零才真正删除。

### 读锁重入

读锁重入仍然沿用前面的共享判断：如果当前是读锁，直接执行读锁逻辑；如果当前是写锁，则只有写锁属于当前线程时才允许继续加读锁。进入逻辑后，通过 `hincrby` 给当前线程字段加 1，并创建对应的 timeoutKey，最后给 Hash 做最大剩余时间的续期。

例如当前是读锁，线程 1 重入一次后，Hash 中可能表现为 `uuid:threadId1: 2`，而线程 2 仍保持 `uuid:threadId2: 1`。如果是先写后读的场景，则可能同时存在写锁字段和读锁字段，用于表达写锁持有者继续获取读锁的关系。

一句话概括：重入的本质就是确认当前线程有资格继续持有锁，然后在 Hash 中把当前线程对应的 value 加 1。

## 解锁链路与边界清理

### 读锁解锁

读锁解锁先做安全检查。先从 Hash 读取 `mode`，如果没有锁，就发布解锁消息并返回；如果当前线程在 Hash 中不存在，说明它并没有持有这把锁，直接返回 `nil`。安全检查之后才进入递减和清理：

```lua
local counter = redis.call('hincrby', KEYS[1], ARGV[2], -1)
if counter == 0 then
  redis.call('hdel', KEYS[1], ARGV[2])
end
redis.call('del', KEYS[3] .. ':' .. (counter + 1))
```

这里先给当前线程计数减 1；如果减到 0，说明重入次数已经清空，可以从 Hash 中删除该线程字段。同时还要删除对应的 timeoutKey，避免遗留无意义的过期 key。

接下来要判断 Hash 是否还有其他锁。如果 `hlen` 大于 1，说明还有其他读锁存在，此时需要遍历各把锁的 timeoutKey，找出最大剩余过期时间，再给 Hash 续期；如果 Hash 中只剩 `mode`，说明锁已经全部释放，直接删除整个 Hash，并发布解锁消息。

![图 05](/images/juejin/distributed/juejin-distributed-lock-10-redisson-readwrite-lock-internals-05.png)

### 写锁解锁

写锁解锁同样先判断 `mode == write`，再检查当前线程字段是否存在。存在时执行递减：如果递减后仍然大于 0，说明还有重入次数，只需要给 Hash 续期并返回；如果递减到 0，则从 Hash 中删除当前线程字段。

删除后还要看 Hash 中是否还有其他锁。如果 `hlen == 1`，说明只剩下 `mode` 字段，可以删除整个 Hash 并发布解锁消息；如果还有其他字段，说明先写后读的场景下仍残留读锁，此时需要把 `mode` 从 `write` 改回 `read`。

```lua
redis.call('hdel', KEYS[1], ARGV[3])
if (redis.call('hlen', KEYS[1]) == 1) then
  redis.call('del', KEYS[1])
  redis.call('publish', KEYS[2], ARGV[1])
else
  redis.call('hset', KEYS[1], 'mode', 'read')
end
```

这个细节很重要：写锁释放后如果还有读锁存在，锁的类型就不能继续停留在 `write`，否则后续读锁判断会出错。

![图 06](/images/juejin/distributed/juejin-distributed-lock-10-redisson-readwrite-lock-internals-06.png)

## 小结

把这篇的实现串起来，可以记住四点。第一，读写锁仍然是普通锁的增强，底层还是 Redis Hash 加 Lua 原子判断。第二，`mode` 是共享与互斥的开关：读锁可以读读共享，写锁要求写写互斥，读写之间则根据锁类型和持有者身份判断。第三，读锁的 timeoutKey 是共享场景的关键，WatchDog 必须逐把续期，不能只给 Hash 续期。第四，解锁要先做安全检查，再处理重入递减，最后根据 Hash 中是否还有残留锁完成清理或类型切换。

到这里，Redisson 分布式读写锁的加锁、共享互斥、WatchDog、可重入和解锁链路就串起来了。下一篇再进入联锁，它和后面要讲的红锁关系紧密。

> 本文基于本人已购掘金小册《Hello，分布式锁》（编程界的小學生）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
