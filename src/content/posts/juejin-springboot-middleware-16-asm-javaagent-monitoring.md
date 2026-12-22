---
title: "非入侵监控：用 JavaAgent 与 ASM 给方法做字节码增强"
published: 2024-03-10
description: "从 JavaAgent 与 ASM 的协作方式入手，讲解如何在类加载阶段完成方法级字节码插桩，采集入参、出参与耗时，实现非入侵监控。"
tags: ["框架", "SpringBoot", "JavaAgent", "ASM", "字节码插桩"]
category: "框架"
draft: false
---
## 为什么监控不该写进业务代码

在大型互联网系统里，监控不是附属品，而是保障系统可观测性的基础设施。QPS、TPS、可用率、响应时间、调用量、负载、CPU 等指标，都需要在运行过程中持续采集。早期常见做法是在业务工程里硬编码埋点，但这样侵入性强：每个系统都要重复开发，监控逻辑与业务代码耦合，后续升级和维护也很麻烦。

后来以 Google Dapper 为代表的分布式链路追踪系统，给出了另一种思路：在类加载阶段通过字节码插桩增强方法，把必要信息采集出来并汇总到服务端平台。本文就沿着这个方向，用 JavaAgent + ASM 实现一套简化版的非入侵监控，采集类名、方法名、入参类型与值、出参类型与值以及方法耗时。

## 方案：JavaAgent 负责进场，ASM 负责改字节码

JavaAgent 通过 `premain` 在类加载过程中拿到 `Instrumentation`，再注册 `ClassFileTransformer`。每个类最终都会变成字节码指令执行，只要在方法前后插入采集代码，效果就相当于手写了方法耗时日志，但业务源码不需要改动。

ASM 是直接操作字节码的框架，可以读取 class 文件、修改类行为，甚至动态生成新类。相比 Javassist、Byte Buddy，ASM 更贴近指令层，编写复杂度更高，但执行效率也更好。

整体链路可以概括为：类加载 → Transformer 过滤 → ASM 解析 → 方法进入时记录时间与入参 → 方法退出时收集返回值 → 静态方法汇总输出。

![图 01](/images/juejin/framework/juejin-springboot-middleware-16-asm-javaagent-monitoring-01.png)

## 开工前：装一个 ASM Bytecode Outline

字节码插桩的难点在于“想写的 Java 代码如何对应成指令”。IDEA 的 ASM Bytecode Outline 插件可以把一段 Java 代码反显成 ASM 调用，方便对照学习。

安装插件：

![图 02](/images/juejin/framework/juejin-springboot-middleware-16-asm-javaagent-monitoring-02.png)

使用演示：

![图 03](/images/juejin/framework/juejin-springboot-middleware-16-asm-javaagent-monitoring-03.png)

有了这个插件，复杂代码块不必完全手推操作数栈，可以先用普通 Java 写出目标逻辑，再参考插件生成的指令进行改写。

## 工程骨架与 JavaAgent 入口

示例工程按职责拆分：

```text
trisomy
└── src/main
    ├── java/cn/bugstack/middleware/trisomy
    │   ├── base/MethodTag.java
    │   ├── config/ProfilingFilter.java
    │   ├── probe/ProfilingAspect.java
    │   ├── probe/ProfilingClassAdapter.java
    │   ├── probe/ProfilingMethodVisitor.java
    │   ├── probe/ProfilingTransformer.java
    │   └── PreMain.java
    └── resources/META-INF/MANIFEST.MF
```

核心角色只有几个：`PreMain` 是 JavaAgent 入口，`ProfilingTransformer` 判断哪些类需要增强，`ProfilingClassAdapter` 和 `ProfilingMethodVisitor` 负责在方法前后插入指令，`ProfilingAspect` 接收采集结果。类关系如图：

![图 04](/images/juejin/framework/juejin-springboot-middleware-16-asm-javaagent-monitoring-04.png)

入口类：

```java
public class PreMain {
    public static void premain(String agentArgs, Instrumentation inst) {
        inst.addTransformer(new ProfilingTransformer());
    }
}
```

`MANIFEST.MF` 要声明入口：

```text
Manifest-Version: 1.0
Premain-Class: cn.bugstack.middleware.trisomy.PreMain
Can-Redefine-Classes: true
```

## Transformer：过滤后交给 ASM

`ProfilingTransformer` 实现 `ClassFileTransformer`。它先过滤不需要注入的类，再把字节码交给 ASM。

```java
@Override
public byte[] transform(ClassLoader loader, String className,
                        Class<?> classBeingRedefined,
                        ProtectionDomain protectionDomain,
                        byte[] classfileBuffer) {
    try {
        if (ProfilingFilter.isNotNeedInject(className)) {
            return classfileBuffer;
        }
        ClassReader cr = new ClassReader(classfileBuffer);
        ClassWriter cw = new ClassWriter(cr, ClassWriter.COMPUTE_MAXS);
        ClassVisitor cv = new ProfilingClassAdapter(cw, className);
        cr.accept(cv, ClassReader.EXPAND_FRAMES);
        return cw.toByteArray();
    } catch (Throwable e) {
        return classfileBuffer;
    }
}
```

这里三个 ASM 类分工明确：`ClassReader` 读字节码，`ClassWriter` 写回字节码，`ClassVisitor` 在访问过程中插入方法级 Visitor。`COMPUTE_MAXS` 让 ASM 自动计算操作数栈和局部变量表大小，`EXPAND_FRAMES` 方便处理栈帧。

## 解析方法签名并生成全局方法 ID

`ProfilingMethodVisitor` 继承 `AdviceAdapter`。构造方法中先判断静态方法，再解析 JVM 方法描述符。例如 `(II)Ljava/lang/String;` 表示两个 `int` 入参、返回 `String`。复杂签名需要正则拆解：

```java
Matcher matcher = Pattern.compile(
    "(L.*?;|\\[{0,2}L.*?;|[ZCBSIFJD]|\\[{0,2}[ZCBSIFJD]{1})"
).matcher(desc.substring(0, desc.lastIndexOf(')') + 1));
while (matcher.find()) {
    parameterTypeList.add(matcher.group(1));
}
```

解析出参数类型后，还要为每个方法生成稳定 ID。`ProfilingAspect.generateMethodId` 用 `AtomicInteger` 自增，并把 `MethodTag` 放进 `AtomicReferenceArray`：

```java
public static int generateMethodId(MethodTag tag) {
    int methodId = index.getAndIncrement();
    if (methodId > MAX_NUM) return -1;
    methodTagArr.set(methodId, tag);
    return methodId;
}
```

方法 ID 在类加载阶段一次性生成，运行期只传递整数 ID 即可查回类名、方法名、入参类型和返回类型，避免每次采集都携带整段元数据。

![图 05](/images/juejin/framework/juejin-springboot-middleware-16-asm-javaagent-monitoring-05.png)

## 方法进入：记录开始时间并构造入参数组

`onMethodEnter` 中要完成两件事：记录 `System.nanoTime()`，把所有入参装箱后放进 `Object[]`。

记录时间：

```java
mv.visitMethodInsn(INVOKESTATIC, "java/lang/System", "nanoTime", "()J", false);
startTimeIdentifier = newLocal(Type.LONG_TYPE);
mv.visitVarInsn(LSTORE, startTimeIdentifier);
```

创建数组时，参数个数小于 4 可用 `ICONST_0` 到 `ICONST_3`，否则用 `BIPUSH`：

```java
if (parameterCount >= 4) {
    mv.visitVarInsn(BIPUSH, parameterCount);
} else {
    // 根据参数个数选择 ICONST_0 ~ ICONST_3
}
mv.visitTypeInsn(ANEWARRAY, Type.getDescriptor(Object.class));
```

给数组赋值时，每个参数先 `DUP` 数组引用，压入下标，再按类型 `ILOAD/LLOAD/FLOAD/DLOAD/ALOAD` 取值。八种基本类型不能直接放进 `Object[]`，需要调用包装类的 `valueOf` 装箱，最后用 `AASTORE` 写入数组。`long` 和 `double` 占两个局部变量槽位，游标要额外加一。

| 指令 | 作用 |
| --- | --- |
| `INVOKESTATIC` | 调用静态方法，如 `System.nanoTime()` 或包装类 `valueOf` |
| `LSTORE` / `ILOAD` | 保存或加载局部变量 |
| `ANEWARRAY` | 创建引用类型数组 |
| `AASTORE` | 把引用值写入数组指定下标 |

## 方法退出：拿到返回值并回调

`onMethodExit` 中根据返回指令处理。普通 `RETURN` 没有返回值；`ARETURN` 需要先把栈顶对象暂存到局部变量，再重新 `ALOAD`，这样既能把返回值作为出参，又不影响方法正常返回。

```java
switch (opcode) {
    case RETURN:
        break;
    case ARETURN:
        mv.visitVarInsn(ASTORE, ++localCount);
        mv.visitVarInsn(ALOAD, localCount);
        break;
    default:
        // 其他返回类型按对应指令同样处理
}
```

随后加载开始时间、方法 ID、入参数组和出参对象，调用静态方法：

```java
mv.visitVarInsn(LLOAD, startTimeIdentifier);
mv.visitLdcInsn(methodId);
if (parameterTypeList.isEmpty()) {
    mv.visitMethodInsn(INVOKESTATIC,
        Type.getInternalName(ProfilingAspect.class), "point", "(JI)V", false);
} else {
    mv.visitVarInsn(ALOAD, parameterIdentifier);
    mv.visitVarInsn(ALOAD, localCount);
    mv.visitMethodInsn(INVOKESTATIC,
        Type.getInternalName(ProfilingAspect.class),
        "point", "(JI[Ljava/lang/Object;Ljava/lang/Object;)V", false);
}
```

`ProfilingAspect.point` 根据 `methodId` 取回 `MethodTag`，打印类名、方法名、入参类型、入参值、出参类型、出参值和耗时。生产实现中，这一步也可以把数据投递到 Kafka 或其他 MQ，由监控服务端消费存储与展示。

## 验证：看字节码增强后的方法长什么样

准备一个测试方法：

```java
public String queryUserInfo(int uId, int age) {
    return "你好，bugstack虫洞栈 | 精神小伙！";
}
```

启动参数加入：

```text
-javaagent:/path/to/trisomy-1.0-SNAPSHOT.jar
```

增强后，反编译效果大致相当于：

```java
public String queryUserInfo(int var1, int var2) {
    long var3 = System.nanoTime();
    Object[] var6 = new Object[]{var1, var2};
    Object var7 = "你好，bugstack虫洞栈 | 精神小伙！";
    ProfilingAspect.point(var3, 0, var6, var7);
    return var7;
}
```

运行后可看到类名、方法名、入参类型与值、出参类型与值、耗时。示例里耗时字段除以 `1000000`，实际得到的是毫秒，输出标签建议按真实单位修正为 `ms`。

## 小结

JavaAgent + ASM 的价值在于把监控逻辑从业务代码里剥离：类加载时插桩，运行期采集，业务方法保持原样。它适合做全链路监控、接口质量验证和慢方法排查。ASM 是这类工具里最接近字节码、也较难写的一种；熟悉后可以再尝试 Javassist、Byte Buddy，它们在表达能力与开发效率上更友好。示例中的 `point` 只是控制台输出，实际落地时可接入消息队列、存储与展示平台，形成完整的非入侵监控闭环。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
