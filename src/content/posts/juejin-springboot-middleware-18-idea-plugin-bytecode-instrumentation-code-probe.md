---
title: "IDEA插件 + 字节码插桩：采集研发阶段的代码执行信息"
published: 2024-04-16
description: "结合IDEA插件与Byte-Buddy字节码插桩，在开发运行阶段采集接口执行信息，为研发提测质量评估提供数据基础。"
tags: ["框架", "SpringBoot", "JavaAgent", "字节码插桩", "IDEA插件"]
category: "框架"
draft: false
---
很多架构师都造过轮子，也常常被问到一个问题：到底是先具备能力再获得职位，还是先获得职位再补能力？回头看看考试、晋级和答辩，答案通常更接近前者。对工程师来说，造轮子并不只是重复劳动，它往往是理解技术边界、打通知识链路的高效方式。哪怕业务节奏紧张，未必允许我们在生产项目里随意发明轮子，但借助一个可落地的小工具去验证架构思路，依然很值得。

## 交付质量为什么需要提前看见

本章讨论的问题很具体：如何让研发阶段的代码质量变得可见，而不是等到提测甚至临近上线时才暴露风险。

![图 01](/images/juejin/framework/juejin-springboot-middleware-18-idea-plugin-bytecode-instrumentation-code-probe-01.png)

一个需求通常要经过业务提需求、产品定方案、研发做实现、测试验流程几个环节，不同角色协同配合才能推动上线。在这条链路里，研发和测试承担的交付压力最大。如果研发提交的代码质量不足，后续就会不断出现修Bug、返工乃至重做的风险。

常规做法是要求研发编写单元测试，用测试覆盖度约束提测质量；测试也可以基于覆盖情况拒绝提测。但问题在于，代码往往要等全部开发完成后才统一提测，也就是说，很多质量信号直到链路末端才被看见。此时一旦发现某个功能域实现不达标，项目组就只能压缩测试时间、调整上线计划，风险并没有消失，只是被延后了。

定期人工排查、日会同步进度当然可行，但面对复杂流程和较大型项目，一对一排查非常消耗时间，风险也很难量化。更理想的方式是把采集动作前置：研发完成一个接口并开始运行时，工具就自动记录接口名称、入参类型与内容、出参类型与内容、异常信息、调用关系链等内容，再汇总到服务端，形成当前需求分支下的接口动作、系统间链路、接口文档和可回放的测试用例。测试人员介入后，可以查看研发已经验证过的场景，也能评估功能覆盖程度，最终形成研发测试质量交付全览图。

## 整体方案：插件入口 + 字节码增强 + 数据处理

要让采集发生在研发日常运行代码的过程中，同时尽量不改变开发习惯，可以采用IDEA插件开发配合字节码插桩技术。整体设计如下。

![图 02](/images/juejin/framework/juejin-springboot-middleware-18-idea-plugin-bytecode-instrumentation-code-probe-02.png)

方案可以拆成三层：

1. **字节码插桩层**：在接口方法执行前后织入采集逻辑，记录方法名、参数、返回值、异常和耗时等信息。ASM、Javassist、Byte-Buddy都可以完成这类工作，本章选择更易用的Byte-Buddy。
2. **IDEA插件层**：把采集探针嵌入Run/Debug运行流程，研发点击运行或调试时，插件自动追加-javaagent参数，减少手动配置成本。
3. **传输与处理层**：采集结果可通过MQ或Netty发送到服务端，服务端再对同类数据合并、链路归并，生成接口文档、工程服务地图和质量报告。

这套思路与分布式链路追踪有相似之处：通过非侵入式增强获得运行时信息，只是本场景更关注研发阶段的接口描述信息和提测质量。

## 字节码插桩工程与入口

先看探针工程CodeProbe，结构并不复杂，核心是JavaAgent入口和监控方法处理类：

```text
CodeProbe
└── src
    ├── main
    │   ├── java
    │   │   └── cn.bugstack.middleware.codeprobe
    │   │       ├── MonitorMethod.java
    │   │       └── PreAgent.java
    │   └── resources
    │       └── META-INF
    │           └── MANIFEST.MF
    └── test
        └── java
            └── cn.bugstack.middleware.test
                └── ApiTest.java
```

### JavaAgent入口

PreAgent是JavaAgent的固定入口类，需要在MANIFEST.MF中声明Premain-Class。premain方法在目标程序启动时执行，适合安装字节码转换器。

```java
public class PreAgent {

    // JVM启动时优先调用带Instrumentation参数的方法
    public static void premain(String agentArgs, Instrumentation inst) {
        AgentBuilder.Transformer transformer = (builder, typeDescription, classLoader, javaModule) -> {
            return builder
                    .method(ElementMatchers.any()) // 拦截目标类中的任意方法
                    .intercept(MethodDelegation.to(MonitorMethod.class)); // 委托给监控类
        };

        new AgentBuilder.Default()
                .type(ElementMatchers.nameStartsWith(agentArgs)) // 根据启动参数指定拦截包名
                .transform(transformer)
                .installOn(inst);
    }

    // 未实现带Instrumentation参数的方法时，JVM会尝试调用该方法
    public static void premain(String agentArgs) {
    }
}
```

对应的META-INF/MANIFEST.MF需要配置：

```text
Manifest-Version: 1.0
Premain-Class: cn.bugstack.middleware.codeprobe.PreAgent
Can-Redefine-Classes: true
```

这里的agentArgs会作为包名前缀传入，用于控制哪些类需要增强。这样既可以避免无差别拦截，也能在不同工程中灵活指定采集范围。

### 运行时信息采集

MonitorMethod负责真正的信息采集。Byte-Buddy提供了@Origin、@SuperCall、@AllArguments等注解，可以方便地拿到原始方法、原方法调用能力和参数数组。

```java
public class MonitorMethod {

    @RuntimeType
    public static Object intercept(@Origin Method method,
                                   @SuperCall Callable<?> callable,
                                   @AllArguments Object[] args) throws Exception {
        long start = System.currentTimeMillis();
        Object result = null;
        try {
            result = callable.call(); // 执行原始方法
            return result;
        } finally {
            System.out.println("方法名称：" + method.getName());
            System.out.println("入参个数：" + method.getParameterCount());
            for (int i = 0; i < method.getParameterCount(); i++) {
                System.out.println("入参 Idx：" + (i + 1)
                        + " 类型：" + method.getParameterTypes()[i].getTypeName()
                        + " 内容：" + args[i]);
            }
            System.out.println("出参类型：" + method.getReturnType().getName());
            System.out.println("出参结果：" + result);
            System.out.println("方法耗时：" + (System.currentTimeMillis() - start) + "ms");
        }
    }
}
```

这段代码展示了最基础的采集模型：进入方法时记录开始时间，调用原始方法，在finally中输出方法名、入参、出参和耗时。真实工程中可以继续扩展线程上下文、调用链路、异常栈、类加载器和业务字段等信息。

### 验证探针

打包CodeProbe.jar后，在测试工程的VM options中加入类似配置：

```text
-javaagent:E:/itstack/git/MiddlewareDesign/CodeProbe/target/CodeProbe.jar=cn.bugstack.middleware.test
```

![图 03](/images/juejin/framework/juejin-springboot-middleware-18-idea-plugin-bytecode-instrumentation-code-probe-03.png)

测试类中提供一个带参数的方法，再通过main或单元测试调用：

```java
public class ApiTest {

    public String queryUserInfo(String uid, String token) throws InterruptedException {
        Thread.sleep(new java.util.Random().nextInt(500));
        return "示例返回结果";
    }

    public static void main(String[] args) throws InterruptedException {
        String res = new ApiTest().queryUserInfo("100001", "token-demo");
        System.out.println(res);
    }

    @Test
    public void test_queryUserInfo() throws InterruptedException {
        String res = new ApiTest().queryUserInfo("100001", "token-demo");
        System.out.println(res);
    }
}
```

运行后可以在控制台看到方法名称、入参个数、参数类型和内容、出参类型、出参结果与方法耗时。说明字节码增强已经生效，原先的方法调用被探针包裹。

## 用IDEA插件自动挂载探针

探针可用之后，下一步是把它接入研发的日常启动流程。否则让每个人手动修改VM options，既容易遗漏，也会增加使用成本。

插件工程CodeProbeArk主要包含对Run/Debug执行器的扩展，以及对Java程序运行器的改写：

```text
CodeProbeArk
├── lib
│   └── CodeProbe.jar
└── src
    └── main
        └── java
            └── cn.bugstack.middleware.plugin.ark
                ├── executor
                │   ├── DebugExecutor.java
                │   └── RunExecutor.java
                └── runner
                    ├── DebugCodeRunner.java
                    └── RunCodeRunner.java
```

核心思路是继承DefaultJavaProgramRunner，在doExecute执行前拿到JavaParameters，从当前上下文解析包名，再向VM参数中追加-javaagent。

```java
public class RunCodeRunner extends DefaultJavaProgramRunner {

    @NotNull
    @Override
    public String getRunnerId() {
        return RunExecutor.RUN_ID;
    }

    @Override
    public boolean canRun(@NotNull String executorId, @NotNull RunProfile profile) {
        return executorId.equals(RunExecutor.RUN_ID)
                && (profile instanceof ModuleRunProfile || profile instanceof JarApplicationConfiguration)
                && !(profile instanceof RemoteConfiguration);
    }

    @Override
    public void execute(@NotNull ExecutionEnvironment env) throws ExecutionException {
        super.execute(env);
    }

    @Override
    protected RunContentDescriptor doExecute(@NotNull RunProfileState state,
                                             @NotNull ExecutionEnvironment env) throws ExecutionException {
        JavaParameters parameters = ((JavaCommandLine) state).getJavaParameters();

        // 从当前文件上下文获取包名，作为探针拦截范围
        PsiFile psiFile = env.getDataContext().getData(LangDataKeys.PSI_FILE);
        String packageName = ((PsiJavaFileImpl) psiFile).getPackageName();

        // 自动追加JavaAgent参数
        ParametersList vmParameters = parameters.getVMParametersList();
        vmParameters.add("-javaagent:" + this.getClass().getResource("/").getPath().substring(1)
                + "CodeProbe.jar=" + packageName);
        return super.doExecute(state, env);
    }
}
```

这里的关键点是：插件不需要改动业务代码，只是在运行器启动前补充JVM参数。PsiFile相关API用于从IDE上下文读取当前包名，也可根据实际需求改成读取模块信息或配置项。

最后在plugin.xml中注册扩展点：

```xml
<idea-plugin>
  <id>CodeProbeArk</id>
  <name>CodeProbeArk</name>
  <version>1.0</version>

  <extensions defaultExtensionNs="com.intellij">
    <executor implementation="cn.bugstack.middleware.plugin.ark.executor.RunExecutor"/>
    <programRunner implementation="cn.bugstack.middleware.plugin.ark.runner.RunCodeRunner"/>
  </extensions>
</idea-plugin>
```

只有把自定义执行器和程序运行器注册到扩展点，IDEA才能识别并使用新的运行逻辑。

## 联调效果与后续扩展

开发IDEA插件时，可以直接启动插件调试环境，它会打开一个新的IDE窗口。在这个窗口中导入待测试工程，右键运行测试方法，就能看到自定义运行入口和探针输出。

![图 04](/images/juejin/framework/juejin-springboot-middleware-18-idea-plugin-bytecode-instrumentation-code-probe-04.png)

例如测试工程中仍然调用queryUserInfo，控制台会打印方法名、入参、出参和耗时信息，说明IDEA插件已经成功把CodeProbe.jar挂载到目标进程。当前示例只是把结果输出到控制台，后续完全可以把这些数据发送到服务端，再结合链路ID、调用栈和异常信息进行分析，最终形成接口文档、调用关系图以及提测质量评估结果。

## 小结

IDEA插件与字节码插桩的组合，适合解决研发到测试链路中的信息断层问题。插件负责降低采集入口的使用成本，Byte-Buddy负责无侵入地获取运行时数据，服务端负责归并和分析。这个案例的价值不只在于做出了一个工具，更在于展示了如何把JavaAgent、字节码增强、IDE扩展和数据处理串成一个完整方案。技术点并不只是为了面试时“造火箭”，真正把它落到工程里，才会发现还需要补齐插件机制、类加载、数据建模和链路分析等更多知识。案例可以结束，学习本身不会结束。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
