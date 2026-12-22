---
title: "Redis Lua 脚本执行原理：原子性、报错机制与 SCRIPT KILL 钩子"
published: 2024-01-24
description: "拆解 Redis 执行 Lua 脚本的原子性原理：EVAL 与 EVALSHA 调用、pcall 报错差异、SCRIPT KILL 超时钩子。"
tags: ["Redis", "Lua", "原子性", "源码分析"]
category: "Redis"
draft: false
---
Redis 内置的命令虽然不少，但落到真实业务里，总会碰上一些“组合动作”：先读一个值、再判断、然后决定要不要写回去。这类动作如果拆成多条命令由客户端逐条发出，执行中间就可能被别的请求插进来，语义便不再成立。为此，Redis 把控制权交给服务端的脚本引擎：客户端把一段 Lua 脚本发送上来，由服务端在它的单线程模型里一次性跑完，中途不会被任何其它请求打断。这种“整段执行、不可打断”的语义，就是 Redis Lua 脚本最核心的价值。

![图 01](/images/juejin/redis/juejin-redis-deep-32-redis-lua-script-execution-principle-01.png)

一个典型案例是分布式锁里的 `del_if_equals` 这类“伪指令”：只有 key 的当前值等于客户端持有的标识时，才执行删除。否则就可能出现“客户端 A 的锁已过期，A 却又把客户端 B 刚加的锁删掉”的事故。Redis 原生并没有提供这样功能的命令，但用一段 Lua 脚本就能实现：

```lua
-- 只有值匹配才删除，比较与删除在服务端一次完成
if redis.call("get",KEYS[1]) == ARGV[1] then
    return redis.call("del",KEYS[1])
else
    return 0
end
```

## EVAL：把脚本直接发给服务器

要执行上面的脚本，用 `EVAL` 命令：

```
127.0.0.1:6379> set foo bar
OK
127.0.0.1:6379> eval 'if redis.call("get",KEYS[1]) == ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end' 1 foo bar
(integer) 1
127.0.0.1:6379> eval 'if redis.call("get",KEYS[1]) == ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end' 1 foo bar
(integer) 0
```

第一次执行返回 `1`，表示删除成功；第二次因为 key 已经不存在，走 else 分支返回 `0`。命令行里把脚本压成一行、用单引号裹住，纯粹是为了输入方便，实际客户端通常直接传多行字符串。

`EVAL` 的参数布局是固定的：

```
EVAL SCRIPT KEY_NUM KEY1 KEY2 ... KEYN ARG1 ARG2 ....
```

第一项是脚本文本，第二项是**脚本中涉及到的 key 的个数**，之后紧跟这些 key，再往后全部是附加参数。附加参数的个数不必和 key 的数量对等，甚至可以一个都不传。Redis 之所以要客户端显式声明 key 数量，是为了让脚本里访问的 key 可以被统计出来，这也是集群模式下要求脚本所有 key 落在同一槽位的基础。

在脚本内部，`KEYS` 和 `ARGV` 都是数组，但 **Lua 的数组下标从 1 开始**，所以第一个 key 写作 `KEYS[1]`，第一个附加参数写作 `ARGV[1]`。上面的例子里 `KEY_NUM` 为 1，因此 `foo` 是唯一的 key，紧随其后的 `bar` 是唯一的附加参数。另外，`redis.call` 是 Redis 注入到脚本环境里的调用入口，可以用它执行任意原生命令；脚本的 `return` 值会作为结果回传给客户端。

## SCRIPT LOAD 与 EVALSHA：给脚本一张身份证

上面的脚本只有一行，网络开销可以忽略。但如果脚本很长，而且客户端要成千上万次地反复调用，每次都把上百行文本原封不动地传一遍，就是纯粹在浪费带宽和解析时间。Redis 因此提供了一对配套命令：`SCRIPT LOAD` 和 `EVALSHA`。

![图 02](/images/juejin/redis/juejin-redis-deep-32-redis-lua-script-execution-principle-02.png)

`SCRIPT LOAD` 只负责把脚本送进服务端缓存，**并不执行**，返回值是这段脚本的唯一 ID。这个 ID 是 Redis 用 sha1 算法对脚本内容做摘要算出来的长字符串，只要脚本内容不变，ID 就恒定不变。之后客户端只要把 ID 和参数发给 `EVALSHA`，就能反复执行这段脚本，不必重复传输正文。

刚好 Redis 有 `incrby` 可以做整数自增，却没有对应的“自乘”。我们可以用脚本补上这个能力：

```lua
local curVal = redis.call("get", KEYS[1])
if curVal == false then
  curVal = 0
else
  curVal = tonumber(curVal)
end
curVal = curVal * tonumber(ARGV[1])
redis.call("set", KEYS[1], curVal)
return curVal
```

命令行执行时需要把它压成一行，语句之间用分号分隔：

```
local curVal = redis.call("get", KEYS[1]); if curVal == false then curVal = 0 else curVal = tonumber(curVal) end; curVal = curVal * tonumber(ARGV[1]); redis.call("set", KEYS[1], curVal); return curVal
```

先加载脚本：

```
127.0.0.1:6379> script load 'local curVal = redis.call("get", KEYS[1]); if curVal == false then curVal = 0 else curVal = tonumber(curVal) end; curVal = curVal * tonumber(ARGV[1]); redis.call("set", KEYS[1], curVal); return curVal'
"be4f93d8a5379e5e5b768a74e77c8a4eb0434441"
```

输出那串很长的字符就是脚本 ID，接下来用它执行：

```
127.0.0.1:6379> evalsha be4f93d8a5379e5e5b768a74e77c8a4eb0434441 1 notexistskey 5
(integer) 0
127.0.0.1:6379> evalsha be4f93d8a5379e5e5b768a74e77c8a4eb0434441 1 notexistskey 5
(integer) 0
127.0.0.1:6379> set foo 1
OK
127.0.0.1:6379> evalsha be4f93d8a5379e5e5b768a74e77c8a4eb0434441 1 foo 5
(integer) 5
127.0.0.1:6379> evalsha be4f93d8a5379e5e5b768a74e77c8a4eb0434441 1 foo 5
(integer) 25
```

需要注意：脚本缓存**不落盘、不持久化**。一旦客户端是新建的连接，或者服务端重启过、缓存被刷新，`EVALSHA` 就可能收到 `NOSCRIPT` 错误，生产客户端一般会在此错误时回退到 `EVAL`，从而既省流量又不至于失败。

## 出错之后，Redis 如何保护主线程

自乘脚本里的附加参数必须是整数，如果传了非数字呢？

```
127.0.0.1:6379> evalsha be4f93d8a5379e5e5b768a74e77c8a4eb0434441 1 foo bar
(error) ERR Error running script (call to f_be4f93d8a5379e5e5b768a74e77c8a4eb0434441): @user_script:1: user_script:1: attempt to perform arithmetic on a nil value
```

客户端收到的是一条通用错误消息。可以看到，脚本抛出的异常被服务端兜住了，不会让执行线程崩溃——效果等价于在整段脚本外围套了一个巨大的 try catch。但必须清醒地认识到：**这个“事务”并不支持回滚**。错误之前那些已经通过 `redis.call` 生效的写操作，其影响是撤不掉的。API 里常说的 Lua 脚本原子性，指的是“不被其它请求打断”，而不是“要么全成功要么全回滚”。写脚本时必须自己考虑好分支判断，避免执行到一半出错留下脏状态。

![图 03](/images/juejin/redis/juejin-redis-deep-32-redis-lua-script-execution-principle-03.png)

熟悉 Lua 的读者会知道，这门语言本身并没有 try catch 语法，那这个保护壳是怎么来的？答案是 Lua 内置的 `pcall(f)`——protected call。普通的 `call(f)` 遇到错误会直接向上抛异常；而 `pcall(f)` 让函数 f 运行在保护模式下，一旦出错就返回 `false` 和错误信息，把异常就地消化掉。翻看 Redis 源码，编译函数和执行函数都是被 `pcall` 包起来的：

```c
// 编译期：把脚本文本编译成 Lua 函数
int luaCreateFunction(client *c, lua_State *lua, char *funcname, robj *body) {
  ...
  if (lua_pcall(lua,0,0,0)) {   // 编译出错时在这里被捕获
    addReplyErrorFormat(c,"Error running script (new function): %s\n",
            lua_tostring(lua,-1));
    lua_pop(lua,1);
    return C_ERR;
  }
  ...
}

// 运行期：执行已经编译好的脚本函数
void evalGenericCommand(client *c, int evalsha) {
  ...
  err = lua_pcall(lua,0,1,-2);   // 运行期异常同样被兜住
  ...
}
```

Redis 在脚本环境里还同时注入了 `redis.call` 和 `redis.pcall` 两个入口。前者遇到错误直接抛异常，会立刻中断脚本后续执行的语句；后者则把错误作为返回值交还给脚本，让脚本有机会自行处理或决定是否继续。为了保证脚本前半段和后半段的原子性不被破坏，对 `redis.call` 应当谨慎使用。

## 错误消息的两种传递方式

那么当 `redis.call` 内部出错时，客户端究竟会看到什么？做个实验：

```
127.0.0.1:6379> hset foo x 1 y 2
(integer) 2
127.0.0.1:6379> eval 'return redis.call("incr", "foo")' 0
(error) ERR Error running script (call to f_8727c9c34a61783916ca488b366c475cb3a446cc): @user_script:1: WRONGTYPE Operation against a key holding the wrong kind of value
```

对外表现的仍然是一层通用包装后的错误，而不是 `incr` 本来应该给出的 `WRONGTYPE`。原因正是：`redis.call` 会把错误抛成异常，外层那个用户看不见的 `pcall` 捕获之后，只能向客户端回一个泛化的执行失败消息。把 `call` 换成 `pcall`，情况立刻不同，内部命令的原始错误类型被原样带回：

```
127.0.0.1:6379> eval 'return redis.pcall("incr", "foo")' 0
(error) WRONGTYPE Operation against a key holding the wrong kind of value
```

所以，如果业务需要在脚本内感知失败的具体类型（比如该 key 类型不对时要走另一套逻辑），就得用 `redis.pcall`，自己检查返回值；如果希望出错就整体中止，用 `redis.call` 更直接。

## 死循环会拖死 Redis 吗？

Redis 命令执行是单线程的，Lua 脚本也跑在这个线程上。那脚本里写一个死循环，是不是整个实例就废了？Redis 为此提供了 `SCRIPT KILL`，用来动态终止执行超时的脚本。但它有一个重要前提：**当前脚本还没有对数据做过任何修改**。因为一旦脚本已经写入数据，中途被杀就会破坏“不被其它请求打断”的原子性语义，此时 `SCRIPT KILL` 会被拒绝。下面试一把：

```
127.0.0.1:6379> eval 'while(true) do print("hello") end' 0
```

这条命令发出去后，当前会话彻底僵住，没有任何响应，服务端日志却在疯狂刷 `hello`。这时候只能另开一个 `redis-cli` 连接，执行：

```
127.0.0.1:6379> script kill
OK
(2.58s)
```

回头看第一个窗口的输出：

```
127.0.0.1:6379> eval 'while(true) do print("hello") end' 0
(error) ERR Error running script (call to f_d395649372f578b1a0d3a1dc1b2389717cadf403): @user_script:1: Script killed by user with SCRIPT KILL...
(6.99s)
```

细心的人会立刻生出三个疑问：为什么 `SCRIPT KILL` 花了 2.58 秒才返回？既然主线程卡死了，它凭什么还能接受新命令？另外，第二个窗口的 `redis-cli` 建立连接也明显顿了一秒左右。

### 钩子函数：Script Kill 的实现原理

答案藏在 Lua 虚拟机提供的钩子机制里。Lua 允许注册钩子函数，在虚拟机执行指令的过程中按条件触发，例如“每执行 N 条指令回调一次”。Redis 正是靠这个机制，获得了在长脚本执行中途抛头露面的机会。

![图 04](/images/juejin/redis/juejin-redis-deep-32-redis-lua-script-execution-principle-04.png)

```c
void evalGenericCommand(client *c, int evalsha) {
  ...
  // 让 lua 引擎每执行 10 万条指令就回调一次 luaMaskCountHook
  lua_sethook(lua,luaMaskCountHook,LUA_MASKCOUNT,100000);
  ...
}
```

Redis 在这个钩子函数里做一件很克制的事：检查脚本是否已经超过阈值（默认 5 秒），只要没超时就继续跑脚本，**只有在超时之后才开始处理客户端请求**。三个疑问随之解开——

第一，`SCRIPT KILL` 必须等到脚本执行到下一个 10 万条指令的钩子点，主线程才有机会阅读它，所以耗时不是即时的；第二，它之所以能被读到，正是因为此时脚本已超时，钩子放行了客户端请求；第三，新连接建立慢，也是因为建连请求属于“尚未超时期间不被受理”的客户端事件。如果脚本已经写入了数据导致 `SCRIPT KILL` 报错，那就只剩下退路：`SHUTDOWN NOSAVE`，用不落盘的方式重启实例。

## 一道延伸思考题

延时队列那一节里，任务争抢是靠 `zrangebyscore` 取出候选、再用 `zdel` 删除并根据返回值判定归属。这意味着没抢到的客户端会有一种“任务已经在眼前，却又被别人抢走”的体验。如果改用 Lua 脚本把“查询 + 删除”合并成一次原子执行，就不会出现这种中间态。不妨动手写一版。

## 小结

把这一节的要点收拢一下：`EVAL` 足够简单，适合临时执行或脚本内容较短的场景；`SCRIPT LOAD` + `EVALSHA` 通过 sha1 指纹复用缓存脚本，能显著节省网络与解析成本；脚本内部要区分 `redis.call` 的“出错即中断”与 `redis.pcall` 的“错误可见”，并记住出错前的写入无法回滚；单线程原子性带来的副作用是长脚本会阻塞全局，`SCRIPT KILL` 能在脚本未写入数据的前提下把它摘掉，其能力来自 Lua 钩子函数的定时回调。

最后留一句提示：本节的脚本都写得非常短，但如果真正要用它承接工程逻辑，还是需要系统学一遍 Lua。这门语言门槛不高，但也不是看两眼就能掌握的，建议先花时间补齐基础，再回来啃这些原理。

> 本文基于本人已购掘金小册《Redis 深度历险：核心原理与应用实践》（老錢）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
