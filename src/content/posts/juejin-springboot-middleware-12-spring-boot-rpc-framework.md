---
title: "从零实现一个 RPC 框架：配置、注册中心、代理与 Netty 通信"
published: 2023-12-28
description: "从零实现一个可运行的 RPC 框架，覆盖双配置加载、Redis 注册中心、JDK 动态代理、Netty 编解码与同步请求响应，串起生产端与消费端完整调用链路。"
tags: ["框架", "SpringBoot", "RPC", "Spring Boot", "Netty"]
category: "框架"
draft: false
---
## 先把问题摆正：RPC 的价值是“像本地一样远程”

积木的有趣之处在于，每一块单独看都没有固定场景，只有拼接起来才构成大楼、汽车或人物。中间件设计也可以借用这个思路：把注册、代理、通信、序列化等能力拆成相对独立的积木，再在业务层组合出具体语义。这样写出来的代码更容易保持高内聚、低耦合，也更容易维护和扩展。

很多 Java 工程师日常都在用 Dubbo、gRPC、Thrift 或公司自研 RPC，但往往停留在“会配置、会调用”的层面。RPC 真正要解决的问题，是让分布式应用的构建更自然：在获得远程调用能力的同时，不破坏本地方法调用那种简单的语义。框架通过透明的调用机制，把网络细节藏在代理和通信层后面，让使用者只看到接口。服务解耦、部署灵活、扩展性强，都是建立在这个基础之上的。

这一章不追求做一个完整的生产级 RPC，而是把最核心的链路跑通：配置加载、注册中心、服务发布、动态代理、Netty 通信、协议编解码、同步请求响应和服务端反射调用。鉴权、权重、熔断、限流等治理能力先拿掉，把注意力留给底层主干。

## 方案总览

整体设计如图 12-1 所示。

![图 01](/images/juejin/framework/juejin-springboot-middleware-12-spring-boot-rpc-framework-01.png)

可以把这套简化版 RPC 拆成三块：

- **配置加载**：同时实现 Spring Boot 的 yml 配置和 Spring 的 XML 配置，便于对照两种加载策略。注册中心使用前者，接口发布与消费使用后者。
- **注册中心**：用 Redis 模拟注册中心。生产端启动后把接口元数据和服务地址写入 Redis，消费端按接口名与别名拉取。
- **通信层**：基于 Netty 完成请求和响应的传输，客户端通过 JDK 动态代理发起调用，服务端根据请求信息反射调用目标 Bean，再把结果写回。

这里的 Redis 只承担“服务地址簿”的角色，不涉及健康检查、权重计算和故障摘除。它的意义在于让注册与发现流程闭环，而不是模拟完整的服务治理。

## 工程骨架

工程结构如图 12-2 所示。

![图 02](/images/juejin/framework/juejin-springboot-middleware-12-spring-boot-rpc-framework-02.png)

各个包的分工可以整理成下表：

| 模块 | 作用 |
| --- | --- |
| `annotation` | 提供 `@EnableRpc`，用于启动 RPC 服务并加载相关配置 |
| `config` | 配置模型与加载入口，包括 `ServerProperties`、`ServerAutoConfiguration`、`ProviderConfig`、`ConsumerConfig` 以及 Spring XML 解析相关类 |
| `domain` | 保存本地服务地址、RPC 提供者元数据等对象 |
| `network` | Netty 客户端、服务端、编解码器、请求响应消息与同步写入工具 |
| `reflect` | JDK 动态代理与 `InvocationHandler` 调用包装 |
| `registry` | `RedisRegistryCenter`，负责提供者注册和消费者拉取 |
| `util` | 序列化、类加载等基础工具 |
| `META-INF` | `rpc.xsd`、`spring.handlers`、`spring.schemas`，支撑自定义 XML 标签 |

和 Dubbo 这类完整框架相比，这个工程非常轻量，但关键路径已经齐全。尤其是 `network` 与 `reflect` 两层，决定了“远程调用为什么看起来像本地调用”。

## 配置加载：同一件事，两种入口

### 注册中心交给 Spring Boot

`ServerProperties` 通过 `@ConfigurationProperties("rpc.server")` 绑定 yml 中的注册中心地址和端口：

```yaml
rpc:
  server:
    host: 127.0.0.1
    port: 6379
```

这种方式足够简单，也便于扩展。未来如果要把 Redis 换成 ZooKeeper 或其他注册中心，只需要调整配置模型和初始化逻辑，不必改动上层调用方式。

### 接口发布与消费交给 Spring XML

`ProviderConfig` 描述生产端接口信息，核心字段是 `nozzle`（接口）、`ref`（映射的 Bean 名）和 `alias`（服务别名）；`ConsumerConfig` 则只需要 `nozzle` 与 `alias`。为了让这些配置可以写成自定义 XML 标签，工程提供了 `rpc.xsd` 约束结构，并通过 `MyNamespaceHandler`、`MyBeanDefinitionParser` 解析标签，再由 `spring.handlers` 和 `spring.schemas` 完成映射。

例如生产端可以这样声明：

```xml
<rpc:provider id="helloServiceRpc"
              nozzle="cn.bugstack.middleware.test.provider.export.HelloService"
              ref="helloService"
              alias="providerRpc"/>
```

XSD 的作用不只是“让 XML 能写”，更重要的是约束属性含义和结构，让配置错误尽量在启动阶段暴露。

## 启动链路：注册中心、服务端与发布

### 注册中心和服务端先就绪

`ServerAutoConfiguration` 实现了 `ApplicationContextAware`。在容器启动过程中，它先初始化 Redis 注册中心，然后创建 `ServerSocket` 并启动线程，通过轮询等待服务端进入可用状态：

```java
RedisRegistryCenter.init(host, port);
ServerSocket serverSocket = new ServerSocket(applicationContext);
new Thread(serverSocket).start();
while (!serverSocket.isActiveSocketServer()) {
    Thread.sleep(500);
}
```

无论是消费端还是生产端，都需要启动注册中心和本地服务端。原因很直接：一个应用既可能提供接口，也可能消费其他应用的接口，因此它本身也需要一个可以被连接的 Netty 服务端。`LocalServerInfo` 会记录本机地址和端口，供后续注册使用。

### 生产端把元数据写进注册中心

`ProviderBean` 同样实现了 `ApplicationContextAware`。容器初始化时，它把 XML 中的接口名、Bean 映射、别名以及本机服务地址组装成 `RpcProviderConfig`，再调用 `RedisRegistryCenter.registryProvider(...)` 发布。注册中心内部使用 Redis 集合保存信息，核心形式是 `jedis.sadd(nozzle + "_" + alias, info)`，其中 `info` 是提供者配置的 JSON 字符串。

这样消费端只要知道接口名和别名，就能从 Redis 中拿到对应生产端的地址与端口。

### 消费端通过 FactoryBean 生成代理

`ConsumerBean<T>` 继承 `ConsumerConfig` 并实现 `FactoryBean`。它的 `getObject()` 做了几件事：先从 Redis 拉取提供者信息并反序列化为 `RpcProviderConfig`；再创建 `ClientSocket` 连接目标地址，最多按 100 次、每次间隔 500 毫秒等待 `channelFuture` 就绪；最后构造 `Request`，把接口、别名、方法调用上下文和 Channel 放进去，返回 `JDKProxy.getProxy(...)` 生成的代理对象。

因为 `ConsumerBean` 交给 Spring 管理，业务代码注入接口后几乎感觉不到远程调用。真正发起调用时，`JDKInvocationHandler` 会补齐方法名、参数类型和参数值，并通过 `SyncWrite` 发送请求：

```java
request.setMethodName(method.getName());
request.setParamTypes(method.getParameterTypes());
request.setArgs(args);
Response response = new SyncWrite().writeAndSync(request.getChannel(), request, 5000);
return response.getResult();
```

`invoke` 中还会单独处理 `toString`、`hashCode`、`equals` 这类对象方法，避免它们被误当成远程业务调用。

## Netty 通信：编码、同步化与反射执行

### 编解码与半包处理

`RpcEncoder` 继承 `MessageToByteEncoder`，匹配到目标类型后先序列化为字节数组，再写入长度和内容；`RpcDecoder` 继承 `ByteToMessageDecoder`，先判断可读字节是否至少有 4 个，再读取长度，如果剩余内容不足则回退读指针。这个“长度前缀”协议是处理 TCP 半包、粘包问题的关键。

示例通过 `SerializationUtil` 统一封装序列化逻辑，实际生产中完全可以替换为 Protobuf 等更高效的编解码方案；只要编码器和解码器保持一一对应，协议层就能工作。

### 用 requestId 把异步写变成同步等

Netty 的写操作本身是异步的，而接口调用需要拿到返回结果。`SyncWrite.writeAndSync` 的做法是：为每次请求生成 UUID 作为 `requestId`，创建 `SyncWriteFuture` 并放入 `SyncWriteMap`，然后 `writeAndFlush` 请求，通过监听器记录写成功或失败；主线程再用 `future.get(timeout, MILLISECONDS)` 等待响应。消费者代理传入的是 5000 毫秒超时。

`MyClientHandler` 收到响应后，从响应中取出 `requestId`，在映射表里找到对应的 Future 并设置结果。请求完成或写入失败后要移除映射，避免无效数据长期占用内存。超时是 RPC 面试里的高频考点：调用方不能无限等待，必须明确超时边界，并区分写入失败、等待超时和业务异常。

### 服务端反射调用目标 Bean

`MyServerHandler.channelRead` 收到 `Request` 后，先用 `nozzle` 加载接口类，再根据方法名和参数类型拿到 `Method`，接着通过 `ref` 从 Spring 容器中取出目标 Bean，执行反射调用。结果被封装成 `Response`，带上原来的 `requestId`，通过 `ctx.writeAndFlush` 写回客户端，最后使用 `ReferenceCountUtil.release(msg)` 释放引用计数。

这条链路把“接口名 + 方法名 + 参数”还原成一次真实的方法执行，也是 RPC 透明调用的最后一环。

## 端到端验证

生产端工程引入 `rpc-spring-boot-starter`，定义 `HelloService` 接口及 `hi`、`say`、`sayHi` 方法，实现类通过 `@Controller("helloService")` 注册为 Bean。`application.yml` 中配置 `server.port: 8081` 以及 `rpc.server` 指向 `127.0.0.1:6379`，XML 中发布 `HelloService`，启动类使用 `@EnableRpc` 和 `@ImportResource("classpath:spring-config.xml")`。

启动日志会依次出现 Redis 注册中心初始化、本地服务端启动、生产者注册成功，随后 Tomcat 监听 8081。此时生产端地址会以 `127.0.0.1:22201` 这类本地服务端口写入注册中心。

消费端工程除了引入 RPC 中间件，还需要引入生产端的接口描述 JAR。XML 中同时配置注册中心和消费接口：

```xml
<rpc:server id="consumer" host="127.0.0.1" port="6379"/>
<rpc:consumer id="helloService"
             nozzle="cn.bugstack.middleware.test.provider.export.HelloService"
             alias="providerRpc"/>
```

在单元测试中通过 Spring 注入 `HelloService`，调用 `hi()`，最终得到 `hi itstack rpc`。这说明消费端已经完成了注册中心拉取、Netty 建连、代理请求、服务端反射执行和结果回传的完整闭环。

## 收束：RPC 是组合出来的

这套实现涉及配置加载、注册中心、服务发布、动态代理、反射、Netty 通信、协议定义和消息处理，看起来内容很多，但每一块都不神秘。把它们按请求链路串起来，就能理解一个 RPC 框架的基本骨架。

同时也能看到 Spring 与 Spring Boot 在中间件里的差异，更多体现在配置加载、Bean 注册和管理方式上；中间件核心逻辑本身并没有变化。实践中可以先按 Spring 思路实现核心能力，再用 Spring Boot 的自动配置和属性绑定包装成 Starter。

如果继续往生产级演进，还需要补齐序列化安全、服务健康检查、负载均衡、重试与超时策略、线程池隔离、异常透传、连接管理和注册中心一致性等问题。把每个知识点调试验证并记录下来，最终会形成属于自己的中间件开发知识库。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
