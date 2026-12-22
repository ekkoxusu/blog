---
title: "JVMTI 非入侵监控实战：从 JPDA 分层到异常代码定位"
published: 2024-03-29
description: "解析 JPDA 三层体系与 JVMTI 能力，演示用 C++ Agent 注册事件回调、生成 DLL 并挂载 JVM，实现异常堆栈与代码位置的非入侵定位。"
tags: ["框架", "SpringBoot", "JVMTI", "JVM", "非入侵监控"]
category: "框架"
draft: false
---
## 事故驱动下的监控诉求

线上事故很难完全避免。业务体量越大，一个小缺陷被放大的速度就越快，轻则引发客诉，重则造成资金损失。于是团队通常会把质量控制前移：PRD 评审、技术方案评审、测试验证，目的都是尽量把问题挡在上线之前。但项目真正运行起来后，仍然会遇到突发流量、配置变化、依赖异常等场景，因此上线后的运行时观测同样重要。

非入侵监控的价值就在这里：不侵入业务代码，不依赖研发在关键路径上手工埋点，而是通过 JVM 自身提供的能力采集运行状态。本章用一个最小示例，说明如何基于 JVMTI 编写 C++ Agent，注册事件回调，生成动态库，并通过启动参数挂载到 Java 进程，从而拿到方法、异常、线程等运行信息。

## JPDA 的三层分工

理解 JVMTI，先要看清它在 JPDA 体系中的位置。JPDA 定义了调试者（debugger）与被调试者（debuggee）之间的交互方式，并把调试过程拆成相对独立的三层：JVMTI、JDWP 与 JDI。被调试者运行在目标 Java 虚拟机上，通过 JVMTI 监控虚拟机状态；调试者通过 JDI 发起命令并接收结果；两者之间的命令与响应由 JDWP 协议封装传输。命令包到达被调试端后，会被解析并转换为 JVMTI 调用；JVMTI 的执行结果再封装成 JDWP 数据包返回给调试者。

![图 01](/images/juejin/framework/juejin-springboot-middleware-17-jvmti-non-invasive-monitoring-01.png)

| 模块 | 层次 | 编程语言 | 作用 |
| --- | --- | --- | --- |
| JVMTI | 底层 | C | 获取及控制当前虚拟机状态 |
| JDWP | 中介层 | C | 定义 JVMTI 与 JDI 交互的数据格式 |
| JDI | 高层 | Java | 提供 Java API 来远程控制被调试虚拟机 |

### JVMTI：贴近虚拟机的原生接口

JVMTI（Java Virtual Machine Tool Interface）是由虚拟机直接提供的一套 native 接口，位于 JPDA 最底层，所有调试能力最终都要落到 JVMTI 上。开发人员可以通过它查看虚拟机运行状态、设置回调函数、控制部分环境变量，并进行性能分析、Debug、内存管理与线程分析等操作。它的前身是 JVMDI 和 JVMPI，分别偏向调试与性能调节；从 J2SE 5.0 开始由 JVMTI 取代，JVMDI 在 Java SE 6 中已不再支持，JVMPI 也计划在 Java SE 7 后被彻底替代。

### JDWP：前后端之间的数据格式

JDWP（Java Debug Wire Protocol）定义调试器与被调试程序之间传递信息的格式，详细规定了请求命令、回应数据与错误码，保证前端 JDI 与后端 JVMTI 的通信。以 Sun 的实现为例，jdwp.dll（或 jdwp.so）是一个动态链接库形式的 Agent，负责解析前端发出的命令，将其转换为 JVMTI 调用，再把 JVMTI 的返回值封装成 JDWP 数据发回。

### JDI：面向 Java 调试器的上层 API

JDI（Java Debug Interface）是三层中最高层的接口，多数 JDK 中用 Java 语言实现。它面向调试工具开发者，提供格式化 JDWP 数据、队列与缓存等优化能力。理论上，直接使用 JDWP 与 JVMTI 也能完成跨平台远程调试，但编写 JDWP 程序费时费力，JDI 的引入降低了开发调试工具的门槛。

## 方案落地：C++ Agent 挂载到 JVM

整体方案可以概括为四步：用 C++ 工程引入 JVMTI 头文件；在 `Agent_OnLoad` 中获取 JVMTI 环境、声明能力、注册回调并开启事件通知；编译生成 DLL；在 Java 启动参数中通过 `-agentpath` 指向该动态库。这样，监控能力以 Agent 形式注入 JVM，业务代码无需改动。

示例工程结构如下：

```text
agent-jvmti
├── CMakeLists.txt
├── jni.h
├── jni_md.h
└── main.cpp
```

环境准备包括 Dev-C++、JetBrains CLion、IntelliJ IDEA、64 位 JDK 1.8，以及从 JDK 安装目录的 `include` 目录复制出来的 JVMTI 头文件，例如 `jdk1.8.0_45\include`。示例中将这些头文件放在与工程同层级的目录，便于编译时引用。

## 关键实现：初始化、能力与回调

`Agent_OnLoad` 是 Java 程序执行时 JVMTI Agent 的入口。这里先通过 `GetEnv` 获取 `jvmtiEnv`，然后清空并声明 `jvmtiCapabilities`，例如方法进入/退出事件、异常事件、对象分配事件、类钩子、native 方法绑定、本地变量访问、monitor 信息以及对象打标等能力。调用 `AddCapabilities` 后，准备 `jvmtiEventCallbacks`，把 `MethodEntry` 指向 `callbackMethodEntry`，再通过 `SetEventCallbacks` 注册回调。为了并发安全，代码创建了一个 `RawMonitor` 保护输出；随后用 `SetEventNotificationMode` 打开 `VM_INIT`、`EXCEPTION`、`NATIVE_METHOD_BIND`、`CLASS_FILE_LOAD_HOOK`、`METHOD_ENTRY`、`METHOD_EXIT` 等事件。

核心代码如下，保留了关键调用并补充了中文注释：

```cpp
#include <string.h>
#include "jvmti.h"
#include <iostream>
using namespace std;

static jvmtiEnv *gb_jvmti = NULL;
static jvmtiCapabilities gb_capa;
static jrawMonitorID gb_lock;
static jvmtiError error;

static void JNICALL callbackMethodEntry(jvmtiEnv *jvmti_env, JNIEnv *env,
                                        jthread thr, jmethodID method) {
    // 根据 method 反查所属类，再读取类签名
    jclass clazz;
    jvmti_env->GetMethodDeclaringClass(method, &clazz);
    char *class_signature;
    jvmti_env->GetClassSignature(clazz, &class_signature, nullptr);
    string class_signature_str = class_signature;

    // 这里可扩展包过滤逻辑，只关注目标业务包
    string::size_type idx = class_signature_str.find("cn/bugstack");

    gb_jvmti->RawMonitorEnter(gb_lock);
    {
        char *name = NULL, *sig = NULL, *gsig = NULL;
        jint thr_hash_code = 0;
        error = gb_jvmti->GetMethodName(method, &name, &sig, &gsig);
        error = gb_jvmti->GetObjectHashCode(thr, &thr_hash_code);

        // 示例：只输出线程 start/interrupt/join 等方法
        if (strcmp(name, "start") == 0 || strcmp(name, "interrupt") == 0 ||
            strcmp(name, "join") == 0 || strcmp(name, "stop") == 0 ||
            strcmp(name, "suspend") == 0 || strcmp(name, "resume") == 0) {
            jobject thd_ptr = NULL;
            jint hash_code = 0;
            gb_jvmti->GetLocalObject(thr, 0, 0, &thd_ptr);
            gb_jvmti->GetObjectHashCode(thd_ptr, &hash_code);
            cout << "[线程监控]: thread (" << thr_hash_code << ") "
                 << name << " (" << hash_code << ")" << endl;
        }
    }
    gb_jvmti->RawMonitorExit(gb_lock);
}

JNIEXPORT jint JNICALL Agent_OnLoad(JavaVM *jvm, char *options, void *reserved) {
    // 获取 JVMTI 环境
    jvm->GetEnv((void **) &gb_jvmti, JVMTI_VERSION_1_0);

    memset(&gb_capa, 0, sizeof(jvmtiCapabilities));
    gb_capa.can_signal_thread = 1;
    gb_capa.can_get_owned_monitor_info = 1;
    gb_capa.can_generate_method_exit_events = 1;
    gb_capa.can_generate_method_entry_events = 1;
    gb_capa.can_generate_exception_events = 1;
    gb_capa.can_generate_vm_object_alloc_events = 1;
    gb_capa.can_tag_objects = 1;
    gb_capa.can_generate_all_class_hook_events = 1;
    gb_capa.can_generate_native_method_bind_events = 1;
    gb_capa.can_access_local_variables = 1;
    gb_capa.can_get_monitor_info = 1;
    gb_jvmti->AddCapabilities(&gb_capa);

    // 注册方法进入回调
    jvmtiEventCallbacks callbacks;
    memset(&callbacks, 0, sizeof(jvmtiEventCallbacks));
    callbacks.MethodEntry = &callbackMethodEntry;
    gb_jvmti->SetEventCallbacks(&callbacks, sizeof(callbacks));

    gb_jvmti->CreateRawMonitor("XFG", &gb_lock);

    // 打开需要监听的事件
    error = gb_jvmti->SetEventNotificationMode(JVMTI_ENABLE, JVMTI_EVENT_VM_INIT, (jthread) NULL);
    error = gb_jvmti->SetEventNotificationMode(JVMTI_ENABLE, JVMTI_EVENT_EXCEPTION, (jthread) NULL);
    error = gb_jvmti->SetEventNotificationMode(JVMTI_ENABLE, JVMTI_EVENT_NATIVE_METHOD_BIND, (jthread) NULL);
    error = gb_jvmti->SetEventNotificationMode(JVMTI_ENABLE, JVMTI_EVENT_CLASS_FILE_LOAD_HOOK, (jthread) NULL);
    error = gb_jvmti->SetEventNotificationMode(JVMTI_ENABLE, JVMTI_EVENT_METHOD_ENTRY, (jthread) NULL);
    error = gb_jvmti->SetEventNotificationMode(JVMTI_ENABLE, JVMTI_EVENT_METHOD_EXIT, (jthread) NULL);

    return JNI_OK;
}
```

这段代码的重点不在输出线程名，而在于演示 JVMTI 的事件模型：通过能力声明决定“能做什么”，通过回调注册决定“事件来了交给谁”，通过事件通知模式决定“打开哪些事件”。在实际监控中，异常事件可以拿到异常对象与堆栈，方法事件可以拿到类签名、方法签名和方法位置，二者结合后就能定位到异常发生时对应的代码行。

## 编译动态库与启动参数

构建脚本只需让 CMake 把 `main.cpp` 编译成动态库：

```cpp
cmake_minimum_required(VERSION 3.12)
project(agent_jvmti)
set(CMAKE_CXX_STANDARD 14)
add_library(agent_jvmti main.cpp)
```

执行构建后生成 DLL 文件。测试时在 Java 启动参数中挂载：`-agentpath:E:\itstack\git\github.com\agent_jvmti\cmake-build-debug\libitstack_jvmti.dll`。路径按实际生成位置调整即可。

## 验证：异常堆栈如何被定位

测试工程构造一个会触发空指针的调用链：主流程调用 `queryUserInfoById(null)`，方法内部在参数为空时抛出 `NullPointerException`，外层捕获异常但不打印，观察 Agent 输出的信息。

```java
public class TestLocationException {
    public static void main(String[] args) {
        Logger logger = Logger.getLogger("TestLocationException");
        try {
            PartnerEggResourceImpl resource = new PartnerEggResourceImpl();
            Object obj = resource.queryUserInfoById(null);
            logger.info("测试结果：" + obj);
        } catch (Exception e) {
            // 屏蔽异常，观察 Agent 输出
        }
    }

    static class PartnerEggResourceImpl {
        Logger logger = Logger.getLogger("PartnerEggResourceImpl");

        public Object queryUserInfoById(String userId) {
            logger.info("根据用户Id获取用户信息" + userId);
            if (null == userId) {
                throw new NullPointerException("根据用户Id获取用户信息，空指针异常");
            }
            return userId;
        }
    }
}
```

测试输出能够给出类签名、方法信息、方法位置与异常类型：

```text
22:21:45 下午 cn.bugstack.middleware.test queryUserInfoById
信息: 根据用户Id获取用户信息null
测试结果-定位类的签名：Lcn/bugstack/middleware/test;
测试结果-定位方法信息：queryUserInfoById -> (Ljava/lang/String;)Ljava/lang/Object;
测试结果-定位方法位置：0 -> 43
测试结果-异常类的名称：Ljava/lang/NullPointerException;
测试结果-输出异常信息(可以分析行号)：
java.lang.NullPointerException: 根据用户Id获取用户信息，空指针异常
    at cn.bugstack.middleware.test.PartnerEggResourceImpl.queryUserInfoById(TestLocationException.java:23)
    at cn.bugstack.middleware.test.TestLocationException.main(TestLocationException.java:10)
```

可以看到，JVMTI 能够把异常堆栈、方法签名、方法位置与异常类型输出出来。这些信息足以快速定位异常发生时的代码行，减少事故排查时反复加日志、重新发版的成本。

## 小结

本案例只是 JVMTI 的一个最小实践，但它展示了非入侵监控的基本路径：以 C++ Agent 承载采集逻辑，通过 `Agent_OnLoad` 初始化环境与回调，利用事件通知获取运行时数据，再挂载到目标 JVM。JVMTI 位于 JPDA 最底层，是虚拟机提供的 native 编程接口，能够支撑性能分析、Debug、内存管理与线程分析等能力。把这类能力接入已有的监控系统，再结合实际需求逐步扩展事件和数据结构，就能形成贴合自身业务的运行时观测方案。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
