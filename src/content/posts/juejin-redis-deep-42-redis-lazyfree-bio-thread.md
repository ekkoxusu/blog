---
title: "如履薄冰：Redis 懒惰删除为何必须抛弃对象共享"
published: 2024-04-13
description: "拆解 Redis 懒惰删除从渐进式回收到 BIO 异步线程的演进，说明对象共享为何成为障碍，并追踪释放链路与队列并发安全设计。"
tags: ["Redis", "懒惰删除", "源码分析", "内存回收", "并发安全"]
category: "Redis"
draft: false
---
## 从渐进式回收到后台线程

Redis 的懒惰删除并不是简单地把 `DEL` 改成异步执行，它背后经历了一次颇具波折的设计演进。所谓懒惰删除，就是主线程只负责把待释放对象从全局结构中摘除，真正耗时的大对象内存回收交给后台线程完成。

在 Redis 内部，这类后台线程有一个专门的名字：`BIO`，即 `Background IO`。名字里虽然带着 IO，但对象释放本身并没有磁盘或网络 IO，它的消耗主要来自 CPU：遍历大字典、逐层释放链表节点、回收底层数组，这些操作在单线程模型中会直接阻塞后续命令。

Antirez 最早并没有打算引入异步线程。他的第一版思路是“渐进式删除”：参考字典扩容时的渐进式 rehash，把一个大对象的回收拆成多步，在主线程中一点点推进。

例如面对一个很大的字典，可以像 `SCAN` 那样，每次只处理第一维数组中的一小段，把对应桶里的第二维链表释放干净；等所有桶都清理完毕，最后一次性释放第一维数组。这样理论上的确能把一次巨大的释放拆散，避免主线程长时间卡住。

问题在于，渐进式回收需要精细控制回收频率：回收节奏太快，会抢占主线程 CPU；节奏太慢，内存又可能持续增长。Antirez 曾尝试根据内存趋势做自适应调整，例如检测内存总体趋势是增长（`+1`）还是下降（`-1`）来动态修正回收系数。算法不复杂，但实测表明，在服务繁忙时 QPS 会下降到正常水平的 65% 左右，这对 Redis 这样的核心组件显然不可接受。

最终方案转向后台线程，复杂度立刻下降：主线程把对象从全局字典中摘掉，封装成任务扔进队列，然后继续处理请求；BIO 线程从队列中取出对象，直接走普通的同步释放逻辑即可。既不需要为每种数据结构适配渐进式释放策略，也不需要自适应算法调节节奏。

异步线程并非没有代价。主线程与 BIO 线程都会使用 jemalloc 进行内存分配与回收，存在一定竞争；但 Redis 在内存分配回收上的耗时占整体运算时间比例很低，这点竞争基本可以忽略。

## 对象共享：异步删除的真正拦路虎

看起来异步线程方案很简单，但真正落地时却遇到了一个极难处理的问题：Redis 内部存在对象共享机制。

例如集合的并集操作 `sunionstore`：

```text
> sadd src1 value1 value2 value3
(integer) 3
> sadd src2 value3 value4 value5
(integer) 3
> sunionstore dest src1 src2
(integer) 5
> smembers dest
1) "value2"
2) "value3"
3) "value1"
4) "value4"
5) "value5"
```

结果集合 `dest` 包含了两个源集合的所有元素，但这里隐藏了一个优化：底层字符串对象并没有真正复制一份，而是被多个集合共同引用。

![图 01](/images/juejin/redis/juejin-redis-deep-42-redis-lazyfree-bio-thread-01.png)

这种共享对懒惰删除是致命的。异步删除的本质，是把某个分支从对象图中彻底砍掉并交给后台线程回收；既然是“彻底删除”，就不能留下任何藕断丝连的引用。如果底层对象还被其他结构共享，那么队列中的释放操作就无法安全地回收它，引用计数与生命周期也会变得难以控制。

![图 02](/images/juejin/redis/juejin-redis-deep-42-redis-lazyfree-bio-thread-02.png)

为了支持懒惰删除，Antirez 最终选择彻底移除对象共享机制，采用所谓的 `share-nothing` 无共享设计。这个决定的代价极高：对象共享散落在源码各处，牵一发而动全身，改动过程被形容为“绝望而疯狂”，前后花了数周才完成。但收益同样明确：删除操作不再因为释放大对象而阻塞主线程。

## BIO 队列的三参数设计

主线程与异步线程之间通过一个普通双向链表传递任务。由于该链表会被多线程并发访问，必须加锁保护。

执行懒惰删除时，Redis 会把释放所需的参数封装成 `bio_job` 结构，追加到链表尾部：

```c
struct bio_job {
    time_t time;          /* 预留的时间字段，当前基本未使用 */
    void *arg1, *arg2, *arg3;
};
```

为什么释放一个对象需要三个参数？因为同一个任务队列要承载多种不同类型的回收工作，Redis 通过参数组合来区分语义：

```c
/* 根据参数组合决定释放目标：
 * arg1          -> 释放一个普通对象
 * arg2 && arg3  -> 释放一个 Redis DB 的 dict 与 expires 字典
 * 仅 arg3       -> 释放 Cluster 的 slots_to_keys 基数树
 */
if (job->arg1)
    lazyfreeFreeObjectFromBioThread(job->arg1);
else if (job->arg2 && job->arg3)
    lazyfreeFreeDatabaseFromBioThread(job->arg2, job->arg3);
else if (job->arg3)
    lazyfreeFreeSlotsMapFromBioThread(job->arg3);
```

这样一来，普通对象删除、`FLUSHDB` 清库、Cluster 槽位映射释放都能复用同一套任务队列，只是最终进入的释放函数不同。

## 一次普通对象的释放链路

下面以普通对象为例，观察后台线程如何完成释放。入口函数先递减引用计数；计数归零后才真正释放，并同步减少待释放对象计数：

```c
void lazyfreeFreeObjectFromBioThread(robj *o) {
    decrRefCount(o);                     /* 引用计数降为 0 时触发释放 */
    atomicDecr(lazyfree_objects, 1);     /* 更新待释放对象统计 */
}

void decrRefCount(robj *o) {
    if (o->refcount == 1) {
        switch (o->type) {
        case OBJ_STRING: freeStringObject(o); break;
        case OBJ_LIST:   freeListObject(o);   break;
        case OBJ_SET:    freeSetObject(o);    break;
        case OBJ_ZSET:   freeZsetObject(o);   break;
        case OBJ_HASH:   freeHashObject(o);   break;
        case OBJ_MODULE: freeModuleObject(o); break;
        case OBJ_STREAM: freeStreamObject(o); break;
        default: serverPanic("Unknown object type");
        }
        zfree(o);
    } else {
        if (o->refcount <= 0) serverPanic("decrRefCount against refcount <= 0");
        if (o->refcount != OBJ_SHARED_REFCOUNT) o->refcount--;
    }
}
```

不同对象类型再进入各自的释放函数。以 Hash 为例，压缩列表是一整块连续内存，可以直接释放；字典编码则需要递归释放字典结构：

```c
void freeHashObject(robj *o) {
    switch (o->encoding) {
    case OBJ_ENCODING_HT:
        dictRelease((dict *)o->ptr);  /* 字典编码，逐层释放 */
        break;
    case OBJ_ENCODING_ZIPLIST:
        zfree(o->ptr);                /* 压缩列表是一整块内存，直接回收 */
        break;
    default:
        serverPanic("Unknown hash encoding type");
    }
}

void dictRelease(dict *d) {
    _dictClear(d, &d->ht[0], NULL);   /* 释放旧表 */
    _dictClear(d, &d->ht[1], NULL);   /* 若正在迁移，也释放新表 */
    zfree(d);
}
```

真正耗时的部分位于 `_dictClear`：它需要遍历哈希表第一维数组，再沿每个桶的第二维链表逐个释放 key、value 和 `dictEntry`，最后才能回收数组本身：

```c
int _dictClear(dict *d, dictht *ht, void(callback)(void *)) {
    unsigned long i;

    for (i = 0; i < ht->size && ht->used > 0; i++) {
        dictEntry *he, *nextHe;

        if (callback && (i & 65535) == 0) callback(d->privdata);
        if ((he = ht->table[i]) == NULL) continue;

        while (he) {
            nextHe = he->next;
            dictFreeKey(d, he);   /* 先释放 key */
            dictFreeVal(d, he);   /* 再释放 value */
            zfree(he);            /* 最后释放 entry 本身 */
            ht->used--;
            he = nextHe;
        }
    }

    zfree(ht->table); /* 所有桶清理完毕，回收第一维数组 */
    _dictReset(ht);
    return DICT_OK;
}
```

可以看到，释放一个对象会深度调用一串函数，每种数据结构都有各自的内存回收逻辑。也正因为这条链路足够重，把它移到后台线程才有意义。

## 队列的并发安全与可优化点

任务队列本身不是线程安全的，因此主线程投递任务前后需要加锁、计数并唤醒等待中的 BIO 线程：

```c
void bioCreateBackgroundJob(int type, void *arg1, void *arg2, void *arg3) {
    struct bio_job *job = zmalloc(sizeof(*job));
    job->time = time(NULL);
    job->arg1 = arg1;
    job->arg2 = arg2;
    job->arg3 = arg3;

    pthread_mutex_lock(&bio_mutex[type]);           /* 保护共享队列 */
    listAddNodeTail(bio_jobs[type], job);           /* 追加到链表尾部 */
    bio_pending[type]++;                            /* 待处理任务计数 */
    pthread_cond_signal(&bio_newjob_cond[type]);    /* 唤醒后台线程 */
    pthread_mutex_unlock(&bio_mutex[type]);
}
```

后台线程则在持锁状态下检查队列：如果为空就进入条件变量等待；如果不为空，则从表头摘取任务，随后先释放锁再执行真正的释放逻辑，处理完再重新加锁删除节点：

```c
void *bioProcessBackgroundJobs(void *arg) {
    /* ... */
    pthread_mutex_lock(&bio_mutex[type]);

    while (1) {
        listNode *ln;

        if (listLength(bio_jobs[type]) == 0) {
            pthread_cond_wait(&bio_newjob_cond[type], &bio_mutex[type]);
            continue;
        }

        ln = listFirst(bio_jobs[type]);  /* 取队首任务 */
        job = ln->value;
        pthread_mutex_unlock(&bio_mutex[type]); /* 释放锁，避免阻塞投递方 */

        /* ... 执行具体释放逻辑 ... */

        zfree(job);

        pthread_mutex_lock(&bio_mutex[type]);
        listDelNode(bio_jobs[type], ln); /* 任务已处理完，摘除节点 */
        bio_pending[type]--;
    }
}
```

这段实现逻辑清晰，但也能看出一个潜在的性能疑问：加锁解锁本身开销不小，悲观锁尤其如此。如果删除操作非常频繁，主线程就会反复争抢同一把互斥锁。Java 中的 `ConcurrentLinkedQueue` 采用无锁思路，优先通过 CAS 控制并发，这提示队列实现仍有优化空间。当然，Redis 的后台删除队列在真实场景中的投递频率通常远低于普通读写命令，粗粒度锁在多数情况下并不构成瓶颈。

## 小结与思考

懒惰删除的最终实现看似只是“摘对象 + 丢队列”，但它实际上推动了 Redis 内部一次伤筋动骨的重构：为了满足异步释放所要求的彻底所有权，对象共享机制被整体移除，转向 `share-nothing` 设计。与此同时，`bio_job` 用三个参数统一承载了普通对象、数据库字典与 Cluster 槽位映射三类回收任务，BIO 线程则通过带锁双向链表与条件变量完成协作。

留两个问题继续深入：

1. Redis 还有哪些地方曾使用或仍然保留对象共享机制？
2. Java 的 `ConcurrentLinkedQueue` 具体如何用 CAS 实现无锁并发？

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
