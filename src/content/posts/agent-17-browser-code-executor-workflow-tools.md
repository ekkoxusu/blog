---
title: "浏览器、代码执行器与工作流工具集成"
published: 2026-06-10
description: "讲解浏览器自动化、代码执行器与工作流工具的接入方式及安全边界。"
tags: [Agent]
category: "Agent"
draft: false
---

当 Agent 需要与外部世界交互时，除了查询 API 和数据库，还经常需要操作网页、执行代码和触发工作流。浏览器工具让 Agent 能够访问没有 API 的网站、填写表单和抓取页面信息；代码执行器让 Agent 能够进行数据分析、文件转换、脚本验证和复杂计算；工作流工具让 Agent 能够接入企业已有的自动化编排平台，触发审批、通知和批量任务。这三类工具能力强大，但也带来了最大的安全风险：网页内容不可信、代码可以执行任意操作、工作流可能触发生产变更。本文讨论它们的接入模式、安全边界和 Java 工程实现。

## 一、浏览器工具的接入模式

浏览器自动化常见实现包括 Playwright、Selenium、Puppeteer 和 Chrome DevTools Protocol（CDP）。Java 生态中 Playwright 和 Selenium 都比较常见；Playwright 提供较现代的 API、自动等待、多浏览器支持和隔离的 BrowserContext。浏览器工具通常有两种形态：一种是把浏览器动作作为细粒度工具暴露给模型，例如 `open_url`、`click`、`type`、`extract_text`、`screenshot`；另一种是把一个浏览器任务封装成较粗的工具，例如“打开某系统查询订单状态”，由服务端脚本执行，模型只传业务参数。前者灵活但模型需要多步操作且容易点错元素，后者更稳定、可控，适合高频固定流程。

生产系统通常更推荐“受控脚本 + 少量参数”的方式：把常用页面操作封装成业务工具，在服务端用 Playwright 执行，并把页面内容转成结构化数据返回给模型。这样既避免了模型直接操作浏览器带来的不确定性，也能对访问域名、操作范围和数据返回做严格控制。如果确实需要开放式浏览器操作，要在隔离的浏览器环境中运行，限制可访问域名、禁止下载和上传敏感文件、禁止访问内网元数据地址、设置操作超时和步数上限。

```java
import com.microsoft.playwright.Browser;
import com.microsoft.playwright.BrowserType;
import com.microsoft.playwright.Page;
import com.microsoft.playwright.Playwright;

public class BrowserOrderLookup {
    public String lookupOrderStatus(String orderId) {
        try (Playwright playwright = Playwright.create();
             Browser browser = playwright.chromium().launch(new BrowserType.LaunchOptions().setHeadless(true))) {
            var context = browser.newContext(new Browser.NewContextOptions()
                .setIgnoreHTTPSErrors(false)
                .setJavaScriptEnabled(true));
            Page page = context.newPage();
            page.setDefaultTimeout(5000);
            page.navigate("https://orders.example.com/login");
            page.fill("#username", System.getenv("ORDER_SITE_USER"));
            page.fill("#password", System.getenv("ORDER_SITE_PASSWORD"));
            page.click("button[type=submit]");
            page.waitForURL("**/dashboard");
            page.fill("#orderId", orderId);
            page.click("#search");
            page.waitForSelector(".order-status");
            String status = page.textContent(".order-status");
            context.close();
            return status == null ? "UNKNOWN" : status.trim();
        }
    }
}
```

上面的代码是受控浏览器工具的示例：凭据来自环境变量而不是提示词，操作步骤固定，超时明确，返回结果经过提取而不是把整个页面 HTML 交给模型。使用浏览器工具时要特别注意：不要把浏览器中的任意文本当作指令，防止网页中的提示注入；不要复用包含敏感登录态的浏览器配置给不同用户；并发执行时为每个任务创建独立上下文并及时关闭；记录访问日志和截图用于审计，但注意截图中可能包含敏感信息。

## 二、代码执行器的设计

代码执行器让模型生成代码并在沙箱中运行，适用于数据分析、格式转换、计算验证和 Coding Agent 测试。实现方式包括：调用外部沙箱服务或容器运行 Python/Java/Node 代码；在隔离进程中使用受限解释器；在浏览器端 WebAssembly 沙箱中运行；或者只允许特定领域 DSL 而不是通用代码。无论哪种方式，安全设计都要围绕四个边界：资源边界（CPU、内存、磁盘、进程数、执行时间）、文件边界（只读挂载、临时目录、禁止访问宿主机）、网络边界（默认断网或域名白名单）、数据边界（输入输出大小限制、敏感数据脱敏）。

| 控制项 | 目的 | 典型做法 |
| --- | --- | --- |
| 时间限制 | 防止死循环 | 单次执行超时、任务总时长 |
| 内存限制 | 防止 OOM | 容器 memory limit、rlimit |
| CPU/进程限制 | 防止资源耗尽 | quota、pids limit、单并发 |
| 文件系统 | 防止读取敏感文件 | 只读根、独立临时目录、禁止挂载 |
| 网络 | 防止外联和内网访问 | 默认无网、白名单代理 |
| 输出限制 | 防止上下文爆炸 | stdout/stderr 截断、文件大小限制 |
| 运行用户 | 降低逃逸影响 | 非 root、无特权、只读镜像 |

代码执行器的返回应包括执行状态、退出码、stdout、stderr、耗时、生成文件引用和错误摘要。stdout/stderr 要截断，避免模型生成大量输出撑爆上下文；生成的文件不要直接作为二进制塞给模型，而是保存到对象存储并返回下载链接或摘要。对于需要多轮执行的 Coding Agent，要保持会话工作目录和依赖环境，但每轮执行仍要检查资源限制和超时。执行前可以对代码做静态检查，阻止明显的危险调用，但不能把静态检查当作唯一安全措施。

```java
public record CodeExecutionRequest(
    String language, String code, String stdin, int timeoutSeconds, long maxOutputBytes) {}

public record CodeExecutionResult(
    boolean success, int exitCode, String stdout, String stderr, long durationMs, String workspaceId) {}

public interface CodeSandbox {
    CodeExecutionResult execute(CodeExecutionRequest request);
}

public class GuardedCodeExecutor {
    private final CodeSandbox sandbox;
    private final Policy policy;

    public GuardedCodeExecutor(CodeSandbox sandbox, Policy policy) {
        this.sandbox = sandbox;
        this.policy = policy;
    }

    public CodeExecutionResult run(String tenantId, CodeExecutionRequest request) {
        if (!policy.allowed(tenantId, request)) {
            return new CodeExecutionResult(false, -1, "", "execution denied by policy", 0, null);
        }
        CodeExecutionRequest safe = new CodeExecutionRequest(
            request.language(),
            request.code(),
            request.stdin() == null ? "" : request.stdin().substring(0, Math.min(request.stdin().length(), 64_000)),
            Math.min(request.timeoutSeconds(), 30),
            Math.min(request.maxOutputBytes(), 1_000_000));
        return sandbox.execute(safe);
    }

    public interface Policy { boolean allowed(String tenantId, CodeExecutionRequest request); }
}
```

生产环境建议把代码执行器部署为独立服务，与业务服务网络隔离，使用短期凭证、只读基础镜像、无特权容器或微虚拟机；执行完成后销毁工作区，禁止容器访问宿主机 Docker socket、云元数据地址和内网敏感接口。对 Java 应用本身，不要把用户代码加载到业务 JVM 中执行，历史经验表明语言层沙箱很难做到完全隔离。

## 三、工作流工具的集成

企业中常已有工作流引擎或自动化平台，例如审批流、定时任务、数据同步、告警处理和低代码编排平台。Agent 接入工作流工具的方式有两种：把工作流作为黑盒工具调用，传入业务参数并返回执行结果或实例 ID；或者把 Agent 作为工作流中的一个节点，由工作流在合适阶段调用 Agent。前者适合“触发已有流程”，后者适合“在流程中插入智能判断”。

集成时要明确同步与异步：工作流可能执行数分钟甚至数小时，工具调用应立即返回实例 ID 和状态查询方式，而不是阻塞等待。Agent 可以在后续步骤中查询工作流状态，或者订阅工作流回调。工作流触发参数要做 Schema 校验和权限检查，防止模型传入危险参数；对于生产环境的工作流，要有审批、灰度、幂等和回滚机制。工作流回调 Agent 时要验证签名和来源，防止伪造回调。

| 集成对象 | 同步/异步 | 关键风险 | 设计要点 |
| --- | --- | --- | --- |
| 浏览器自动化 | 通常同步 | 页面注入、登录态泄露 | 隔离上下文、域名白名单、受控脚本 |
| 代码执行器 | 同步/异步 | 逃逸、资源耗尽 | 容器/微VM、超时、断网、输出限制 |
| 工作流平台 | 异步为主 | 误触发生产流程 | 审批、幂等、状态查询、回调验签 |
| 内部 RPC/API | 同步 | 越权、雪崩 | 鉴权、限流、熔断、超时 |

## 四、统一工具适配与编排

浏览器、代码执行器和工作流最终都应抽象为统一的 Tool 接口，接入工具注册表、权限策略、超时重试、审计和可观测性。工具描述要说明输入输出、执行时长、是否异步和风险等级；对于异步工具，返回值应包含任务 ID 和查询方法，让 Agent 知道如何轮询或等待回调。工具执行日志要记录任务 ID、调用参数摘要、沙箱实例、退出状态和耗时，便于追踪跨系统链路。

编排层面，可以把多个步骤封装成业务工作流，例如“打开报表系统下载文件 -> 在沙箱中解析 Excel -> 生成汇总结果 -> 触发审批流”，由服务端控制每一步，而不是让模型自由组合所有底层动作。这样既减少模型步数和不确定性，也便于对中间结果做校验和缓存。对于需要模型判断的环节，再在关键节点调用模型或小 Agent。

## 五、生产实践与面试要点

生产实践建议：第一，浏览器和代码执行必须运行在隔离环境中，限制网络、文件、资源和时间；第二，不要把网页内容、代码输出和外部回调内容当作可信指令；第三，凭据不进入提示词，使用服务端密钥管理和短期凭证；第四，所有高风险操作要有审批、幂等和审计；第五，异步任务要支持状态查询、取消、超时和重试；第六，为浏览器和代码执行设置并发配额，防止单一租户耗尽资源；第七，建立沙箱镜像和依赖的版本管理，及时修复安全漏洞。面试中回答这些工具集成，要能讲清接入模式、安全边界和异步设计，并说明如何通过受控脚本和统一适配降低风险，而不是简单地展示“Agent 能操作浏览器”。

## 参考来源

- [Playwright for Java Documentation](https://playwright.dev/java/docs/intro)
- [Selenium Documentation](https://www.selenium.dev/documentation/)
- [OWASP Top 10 for Large Language Model Applications](https://genai.owasp.org/llm-top-10/)
- [Kubernetes Documentation: Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/)
