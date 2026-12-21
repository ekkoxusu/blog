---
title: "Dubbo 泛化调用引发的生产内存问题"
published: 2022-03-18
description: "一次 Dubbo 网关泛化调用无 provider 导致 Full GC 的排查记录与根因分析。"
tags: [生产问题, Dubbo]
category: "旧博客"
draft: false
---

> 你好，我是溯，一名普通的开发。

一个着迷于技术又喜欢不断折腾的技术活跃者，从16年毕业进入互联网，开发过交易、营销类项目，实现过运营、活动类项目，设计过中间件，组织过系统重构，对架构的设计和落地有丰富的经验。

## 环境

- spring-boot 1.5.22.RELEASE
- com.alibaba.dubbo 2.6.10

## 背景介绍

在微服务架构中，不同的微服务有不同的网络地址，而客户端则是通过统一的地址进行调用，在客户端与服务端之间需要有一个通信的桥梁，这就产生了微服务网关。微服务网关可以连接客户端与微服务，提供统一的认证方式，管理接口的生命周期，做更好的负载均衡、熔断限流，提供方便的监控，提供统一的风控入口。

今天要介绍的主角是dubbo微服务网关，来自公司内部自研的提供http协议到dubbo协议转换的微服务网关，跟本文相关的就是它的核心点：dubbo泛化调用。dubbo官网对泛化调用的描述为

"泛化接口调用方式主要用于客户端没有 API 接口及模型类元的情况，参数及返回值中的所有 POJO 均用map表示，通常用于框架集成。"

dubbo最常见的调用方式是引入服务提供方定义的jar包，用于描述接口，但如果是网关引入所有的dubbo提供者的jar包就很不现实，况且如果需要新增接口就需要重新发布网关，所以需要使用泛化调用来解决这个问题，官网提供的[示例代码](https://dubbo.apache.org/zh/docsv2.7/user/examples/generic-reference/)如下：

```java
// 引用远程服务
// 该实例很重量，里面封装了所有与注册中心及服务提供方连接，请缓存
ReferenceConfig<GenericService> reference = new ReferenceConfig<GenericService>();
// 弱类型接口名
reference.setInterface("com.xxx.XxxService");
reference.setVersion("1.0.0");
// 声明为泛化接口
reference.setGeneric(true);

// 用org.apache.dubbo.rpc.service.GenericService可以替代所有接口引用
GenericService genericService = reference.get();

// 基本类型以及Date,List,Map等不需要转换，直接调用
Object result = genericService.$invoke("sayHello", new String[] {"java.lang.String"}, new Object[] {"world"});

// 用Map表示POJO参数，如果返回值为POJO也将自动转成Map
Map<String, Object> person = new HashMap<String, Object>();
person.put("name", "xxx");
person.put("password", "yyy");
// 如果返回POJO将自动转成Map
Object result = genericService.$invoke("findPerson", new String[]
{"com.xxx.Person"}, new Object[]{person});
```

## 问题描述

这款网关上线以来一直运行稳定，直到某一天出现了问题，频繁full GC，cpu上涨，错误率飙升，然而接口的调用量并没有上涨。立马重启机器，并且保留了一份内存dump文件，情形类似。

old区被填满，并且疯狂FGC并且FGC失败，cpu上涨，错误率上升。

## 问题排查

- 从内存dump文件查起

从监控上基本能断定是内存问题，那就分析一下当初dump出来的内存文件，使用mat插件分析

发现 com.alibaba.dubbo.registry.integration.RegistryDirectory和HashMap和com.alibaba.dubbo.common.URL对象过多

排查发现 持有人是 com.alibaba.dubbo.remoting.zookeeper.curator.CuratorZookeeperClient$CuratorWatcherImpl

线上选择一台机器利用ZookeeperRegistry插入日志代码

发现其中一个service，被重复订阅了很多次，而且订阅的URL只有timestamp不一样，且只有一个服务会这样，怀疑跟服务本身有关，查看该服务，发现其没有provider

本机尝试复现，成功复现。

打印堆栈 发现 com.alibaba.dubbo.config.ReferenceConfig里面init()重复执行，发现在这里dubbo抛出了异常，怀疑是这里的异常未清除一些强引用，导致老年代对象无法清除

```java
private T createProxy(Map<String, String> map) {
    ...
    if (c && !invoker.isAvailable()) {
        // make it possible for consumer to retry later if provider is temporarily unavailable
        initialized = false;
        final String serviceKey = (group == null ? "" : group + "/") + interfaceName + (version == null ? "" :
                ":" + version);
        Set<ConsumerInvokerWrapper> consumerInvoker = ProviderConsumerRegTable.getConsumerInvoker(serviceKey);
        if (consumerInvoker != Collections.<ConsumerInvokerWrapper>emptySet()) {
            //since create proxy error , so we must be the first consumer. Simply clear ConcurrentHashSet
            consumerInvoker.clear();
        }
        throw new IllegalStateException("Failed to check the status of the service " + interfaceName + ". No provider available for the service " + serviceKey + " from the url " + invoker.getUrl() + " to the consumer " + NetUtils.getLocalHost() + " use dubbo version " + Version.getVersion());
    }
    ...
}
```

- 继续排查代码发现问题：

createProxy底层去订阅了zookeeper，缓存了RegistryDirectory对象，如果不停订阅，内存就会被撑爆。

理论上同一个服务的Url对象在zkClinet应该是唯一的,哪怕多次创建，因为Set的存在也会设置失败，而且不应该那么容易复现，继续排查发现com.alibaba.dubbo.config.AbstractInterfaceConfig#loadRegistries 中创建URL的流程传入了时间戳Constants.TIMESTAMP_KEY 即每次生成的dubbo协议请求最后都会带上时间戳，所以产生了很多的不同URL并且都会添加到urls对象当中之后再循环去zookeeper订阅[zookeeper发现Set没有就去订阅]，最后再因为provider不存在，检查失败，然后Urls并没有清空，导致下一次又会去订阅更多的zookeeper出现高斯计算:1+2+3+4+5+6+7+8+...+100。

流程图：

![dubbo流程图](/images/old-blog/prod/dubbo-flow.jpg)

堆爆炸图：

![dubbo堆图](/images/old-blog/prod/dubbo-heap.jpg)

## 解决办法

添加一行代码，使它不去校验服务是否可用即可

> reference.setCheck(false);
