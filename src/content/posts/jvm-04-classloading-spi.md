---
title: "类加载机制、双亲委派、SPI 与热部署"
published: 2024-07-22
description: "理解类加载过程、双亲委派破坏案例、SPI 机制与热部署的边界。"
tags: [JVM]
category: "JVM"
draft: false
---

类加载是 JVM 把 `.class` 文件中的字节码转换为内存中的类结构，并进行验证、准备、解析和初始化的过程。它不仅是 JVM 的基础机制，也是插件化、热部署、SPI 扩展、字节码增强和容器隔离等技术的根基。很多“类冲突”“NoSuchMethodError”“ClassNotFoundException”“LinkageError”问题，本质上都是类加载器与类路径的问题。本文从类加载的完整生命周期讲起，重点分析双亲委派模型、SPI 线程上下文类加载器、Tomcat 类加载隔离以及热部署的实现边界。

## 一、类加载的生命周期

类的生命周期包括加载、验证、准备、解析、初始化、使用和卸载七个阶段。加载阶段通过类的全限定名获取二进制字节流，转换为方法区中的运行时数据结构，并在堆中生成对应的 Class 对象。验证阶段确保字节码符合规范、不会危害 JVM 安全；准备阶段为 static 变量分配内存并设置零值；解析阶段把符号引用替换为直接引用；初始化阶段执行类构造器 `<clinit>`，也就是静态变量赋值和静态代码块。卸载阶段在类加载器被回收、类实例全部不可达且 Class 对象不可达时才会发生，条件非常苛刻。

| 阶段 | 主要工作 | 可触发点 |
| --- | --- | --- |
| 加载 | 读取字节码，生成 Class 对象 | new、访问静态字段、反射等 |
| 验证 | 文件格式、元数据、字节码、符号引用验证 | 加载后 |
| 准备 | static 变量分配并赋零值 | 验证后 |
| 解析 | 符号引用转直接引用 | 可延迟到初始化后 |
| 初始化 | 执行 clinit、父类先初始化 | 首次主动使用 |
| 卸载 | 回收类元数据 | 类加载器可回收时 |

主动使用触发初始化的场景包括：`new` 实例、访问 static 字段或方法、反射调用、初始化子类、作为启动类、以及动态语言支持等。注意 `Class.forName` 默认会初始化类，而 `ClassLoader.loadClass` 只加载不初始化；使用反射或框架时如果混淆了这两者，可能出现静态初始化顺序不符合预期的现象。

## 二、类加载器与双亲委派

JVM 内置的类加载器包括启动类加载器（Bootstrap ClassLoader，加载 `JAVA_HOME/lib` 下的核心类）、扩展类加载器（JDK 9 之后改为平台类加载器 Platform ClassLoader）、应用类加载器（Application ClassLoader，加载 classpath 上的类）。开发者可以继承 `ClassLoader` 实现自定义加载器，例如从网络、加密文件或热目录加载类。

双亲委派模型要求一个类加载器收到加载请求时，先委派给父加载器，父加载器无法完成时才自己加载。这样做的目的是保证核心类库的唯一性和安全性：例如 `java.lang.Object` 永远由启动类加载器加载，应用程序无法伪造一个同名的 Object 覆盖核心类。判断两个类是否相同，不仅要看全限定名，还要看是否由同一个类加载器加载；不同类加载器加载的同名类在 JVM 中是两个不同的类型，互相转换会抛 `ClassCastException`。

```java
public class ParentDelegateDemo {
    public static void main(String[] args) throws Exception {
        ClassLoader app = ClassLoader.getSystemClassLoader();
        ClassLoader platform = app.getParent();
        System.out.println("app=" + app);
        System.out.println("platform=" + platform);
        System.out.println("bootstrap=" + (platform == null ? null : platform.getParent()));
        Class<?> clazz = Class.forName("java.lang.String");
        System.out.println("String loader=" + clazz.getClassLoader()); // 通常为 null，表示 Bootstrap
    }
}
```

打破双亲委派的常见场景有三类：第一，SPI 机制需要核心类库加载应用提供的实现类，核心类库由启动类加载器加载，无法看到 classpath 下的实现，因此通过线程上下文类加载器（TCCL）反向委派；第二，Web 容器需要隔离不同应用的类库和依赖，Tomcat 为每个 Web 应用创建 WebAppClassLoader，优先自己加载 Web 应用类，再委派父加载器，同时隔离不同应用的同名类；第三，OSGi、模块化和热部署框架需要动态加载和卸载模块，使用复杂的类加载器网络和依赖解析。

## 三、SPI 与线程上下文类加载器

SPI（Service Provider Interface）是 Java 提供的一种服务发现机制：框架定义接口，服务提供者在 `META-INF/services/` 目录下以接口全限定名命名文件，写入实现类全限定名，运行时通过 `ServiceLoader` 加载实现。JDBC 驱动、日志门面、Spring Boot 自动配置等广泛使用 SPI。其核心难点在于接口可能由启动类加载器加载，而实现类在应用 classpath 中，启动类加载器无法直接看到，因此 `ServiceLoader` 使用线程上下文类加载器来加载实现类。

```java
import java.util.ServiceLoader;

public class SpiDemo {
    public static void main(String[] args) {
        ServiceLoader<PaymentChannel> loader = ServiceLoader.load(PaymentChannel.class);
        for (PaymentChannel channel : loader) {
            System.out.println(channel.name());
        }
    }

    public interface PaymentChannel {
        String name();
    }
}
```

要让上面的代码工作，需要在 `resources/META-INF/services/com.example.SpiDemo$PaymentChannel` 中写入实现类名称。使用 SPI 时要注意：线程上下文类加载器在复杂容器中可能被子框架修改，导致加载到错误版本的实现；多个实现类会全部加载，顺序取决于配置和类路径；实现类初始化异常会影响整个迭代过程，需要捕获并记录。JDK 9 引入模块系统后，SPI 也可以通过 `provides` 和 `uses` 声明，但类加载器委派的基本问题仍然存在。

## 四、热部署与类卸载

热部署指在应用运行期间替换类定义而不重启 JVM。它的实现方式主要有：自定义类加载器，每次变更创建新的类加载器加载新版类，旧类加载器在旧实例释放后可以被回收；Instrumentation API 与 Java Agent，通过 `retransformClasses` 重新定义已加载的类，但只能修改方法体，不能增删字段或改变方法签名；字节码增强框架如 Byte Buddy、Javassist、ASM，在类加载或运行时修改字节码。IDE 的热交换（HotSwap）和 JRebel、Spring DevTools 都基于类似原理。

热部署的最大限制是“类加载器泄漏”：只要旧类的实例、静态变量、线程、ThreadLocal、日志 Appender 或缓存中还引用着旧类加载器，旧类加载器就无法回收，导致元空间持续增长并最终 OOM。排查热部署泄漏时，可以用 `jmap -clstats`、MAT 的类加载器视图或 Arthas 的 `classloader` 命令查看类加载器数量和加载的类数量，确认旧加载器是否仍被引用。生产环境的热部署要谨慎，尤其是涉及框架类、序列化类和全局单例的变更，必须评估状态一致性和回滚方案。

## 五、生产常见问题

第一，`NoClassDefFoundError` 与 `ClassNotFoundException`：前者通常表示编译时存在但运行时找不到，或静态初始化失败；后者是加载阶段找不到类。要检查依赖冲突、类路径、类加载器隔离和打包范围。第二，依赖冲突：同一个类在多个 jar 中出现不同版本，Maven/Gradle 的依赖仲裁可能引入不兼容版本，表现为 `NoSuchMethodError`、`AbstractMethodError` 或 `LinkageError`。可以使用 `mvn dependency:tree`、`jdeps`、Arthas 的 `sc -d` 查看类来源。第三，容器类加载问题：Tomcat 的 `WEB-INF/lib` 与 `lib` 目录、Spring Boot fat jar 的 `BOOT-INF/lib` 加载顺序不同，需要理解容器的类加载策略。第四，元空间泄漏：动态生成大量类（如 CGLIB 代理、Groovy 脚本、Lambda 元工厂）而没有释放，导致 Metaspace 持续上涨。

## 六、排查类加载问题的常用方法

排查类加载问题，第一步是确认“谁加载了这个类”和“类从哪里来”。在 JVM 启动参数中加入 `-verbose:class` 或在运行时开启类加载日志，可以看到每个类由哪个加载器加载、来自哪个 jar；Arthas 的 `sc -d 类名` 可以查看类的加载器、CodeSource 和类路径，`classloader` 命令可以查看所有类加载器及其层级和加载数量。第二步是检查类路径冲突，使用 `mvn dependency:tree` 或 Gradle 的依赖报告找出重复依赖，必要时通过 exclusions 排除旧版本，或通过依赖仲裁统一版本。第三步是检查类加载器隔离，在 Tomcat、Spring Boot、OSGi、插件化框架中确认应用类与容器类是否被正确的加载器加载，避免把容器提供的类打进应用包导致类型不一致。第四步是观察元空间和类加载器数量，如果发现类加载器数量持续增长，重点检查热部署、脚本引擎、动态代理和缓存是否持有旧加载器引用。把这几步形成固定排查顺序，大多数类加载异常都能快速定位。

## 七、面试要点小结

面试中回答类加载，建议按“生命周期—类加载器—双亲委派—破坏场景—SPI—热部署”展开。能说清类加载各阶段做什么、双亲委派为什么存在、如何打破以及 Tomcat 如何隔离，基本覆盖核心考点。进一步可以结合实际项目说明如何排查类冲突、如何避免类加载器泄漏，展示工程能力。

## 参考来源

- [Java Virtual Machine Specification: Loading, Linking, and Initializing](https://docs.oracle.com/javase/specs/jvms/se17/html/jvms-5.html)
- [Java API: ServiceLoader](https://docs.oracle.com/javase/17/docs/api/java.base/java/util/ServiceLoader.html)
- [Java API: ClassLoader](https://docs.oracle.com/javase/17/docs/api/java.base/java/lang/ClassLoader.html)
- [Apache Tomcat Class Loader Documentation](https://tomcat.apache.org/tomcat-10.1-doc/class-loader-howto.html)
