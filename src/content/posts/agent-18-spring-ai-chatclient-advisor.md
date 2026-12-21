---
title: "Spring AI 入门：ChatClient、Advisor 与流式输出"
published: 2026-06-19
description: "用 Spring AI 构建第一个对话服务，掌握 ChatClient、Advisor 与 SSE 流式输出。"
tags: [Agent]
category: "Agent"
draft: false
---

对于 Java 团队来说，Spring AI 是接入大模型最自然的选择之一：它延续了 Spring Boot 的自动配置、依赖注入和可观测性习惯，提供统一的模型抽象、ChatClient 流式 API、Advisor 机制、工具调用、向量存储和 MCP 集成。Spring AI 的 API 在 1.0 之后趋于稳定，但不同版本之间仍可能有包名、配置项和行为差异，因此本文示例以思路和常见用法为主，落地时请对照所使用版本的官方文档。本文从依赖配置开始，带你用 ChatClient 构建对话服务，理解 Advisor 的作用和 SSE 流式输出的实现。

## 一、引入依赖与模型配置

Spring AI 通过 Starter 对接不同模型提供商，例如 OpenAI、Anthropic、Azure OpenAI、Ollama、DashScope 等。项目中引入对应的 Starter 和 Spring Web 依赖，并在 `application.yml` 中配置 API Key、模型名、base URL 等参数。不要把密钥写进代码仓库，使用环境变量、配置中心或密钥管理服务注入。对于企业内网模型或兼容 OpenAI 协议的网关，可以使用自定义 base URL 或相应模型适配。

```xml
<dependency>
    <groupId>org.springframework.ai</groupId>
    <artifactId>spring-ai-starter-model-openai</artifactId>
</dependency>
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-web</artifactId>
</dependency>
```

```yaml
spring:
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
      chat:
        options:
          model: ${AI_MODEL_NAME}
          temperature: 0.2
```

上面的 artifact 名称和配置前缀可能随 Spring AI 版本变化，请以官方文档的当前版本为准。除了模型配置，生产环境还要设置连接超时、读取超时、最大重试次数、代理和日志脱敏；如果使用流式输出，还要确认网关和 Servlet 容器对 SSE 的支持。

## 二、ChatClient 基本用法

`ChatClient` 是 Spring AI 推荐的对话入口，提供 Fluent API 构建提示词、设置系统指令、附加 Advisor、调用模型并解析结果。与直接使用 `ChatModel` 相比，ChatClient 更侧重应用层的易用性和可组合性。可以通过 `ChatClient.builder(chatModel).build()` 创建，也可以注入自动配置的 `ChatClient.Builder` 定制默认系统提示、默认 Advisor 和默认参数。

```java
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.stereotype.Service;

@Service
public class AssistantService {
    private final ChatClient chatClient;

    public AssistantService(ChatClient.Builder builder) {
        this.chatClient = builder
            .defaultSystem("你是一个严谨的企业助手。不知道时请明确说明，不要编造事实。")
            .build();
    }

    public String answer(String question) {
        return chatClient.prompt()
            .user(question)
            .call()
            .content();
    }

    public String summarize(String text) {
        return chatClient.prompt()
            .system("你是一个摘要助手，请用三点以内概括要点。")
            .user(u -> u.text("请总结以下内容：\n{content}").param("content", text))
            .call()
            .content();
    }
}
```

上面的示例展示了两种常见写法：在构建时设置默认系统提示，以及在单次请求中用 `.system()` 覆盖或补充系统指令。使用模板参数时要注意不要把不可信用户输入直接作为指令拼接，而是作为数据参数传入；对于需要结构化输出的场景，可以使用 `.entity(Class<T>)` 映射为 Java 对象，并在业务层做校验。对于多轮对话，需要配合 ChatMemory 和对应的 Advisor，不能只是把历史字符串手动拼进 user 消息，否则 Token 控制和消息角色管理都会很混乱。

## 三、Advisor 机制

Advisor 是 Spring AI 中类似拦截器的组件，用于在请求发送给模型前后增强上下文、记忆、检索和日志。常见 Advisor 包括：`MessageChatMemoryAdvisor` 从会话记忆中加载历史消息并保存本轮对话；`QuestionAnswerAdvisor` 根据用户问题从 VectorStore 检索文档并注入提示词；`SimpleLoggerAdvisor` 记录请求和响应日志（生产使用要注意脱敏和日志量）；还可以自定义 Advisor 实现租户隔离、敏感信息过滤、Prompt Cache 前缀优化或审计。

| Advisor | 作用 | 典型配置 | 注意事项 |
| --- | --- | --- | --- |
| MessageChatMemoryAdvisor | 读写会话记忆 | 指定 ChatMemory 和会话 ID | 控制历史长度与过期 |
| QuestionAnswerAdvisor | RAG 检索增强 | 指定 VectorStore 和过滤条件 | 权限过滤、阈值和数量 |
| SimpleLoggerAdvisor | 日志记录 | 调整日志级别 | 脱敏、避免大对象 |
| 自定义 Advisor | 审计、过滤、租户 | 实现 Advisor 接口 | 顺序和执行范围要明确 |

```java
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.client.advisor.MessageChatMemoryAdvisor;
import org.springframework.ai.chat.client.advisor.QuestionAnswerAdvisor;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.stereotype.Service;

@Service
public class RagChatService {
    private final ChatClient chatClient;

    public RagChatService(ChatClient.Builder builder, ChatMemory chatMemory, VectorStore vectorStore) {
        this.chatClient = builder
            .defaultSystem("你是一个知识库助手，只基于检索内容回答，并标注引用编号。")
            .defaultAdvisors(
                MessageChatMemoryAdvisor.builder(chatMemory).build(),
                QuestionAnswerAdvisor.builder(vectorStore).build())
            .build();
    }

    public String chat(String conversationId, String question) {
        return chatClient.prompt()
            .user(question)
            .advisors(a -> a.param(ChatMemory.CONVERSATION_ID, conversationId))
            .call()
            .content();
    }
}
```

Advisor 的构造函数和方法名会随版本变化，以上示例需要按实际依赖版本核对。使用 Advisor 时要注意执行顺序和会话 ID 传递：如果没有传入会话 ID，ChatMemory 可能无法正确隔离不同用户的会话；如果 RAG Advisor 没有带权限过滤，可能检索到当前用户无权访问的文档；如果日志 Advisor 记录完整提示词和响应，可能泄露敏感信息。生产环境建议对每个 Advisor 做单元测试，记录其实际注入的上下文，避免“Advisor 配置了但没生效”。

## 四、流式输出与 SSE

流式输出可以显著降低用户感知的首字延迟。Spring AI 提供 `.stream().content()` 返回 `Flux<String>`，可以直接用于 WebFlux 响应，或者在 Spring MVC 中转换为 `SseEmitter`。Spring MVC 示例中，`SseEmitter` 在独立线程中订阅 Flux 并发送事件，同时处理完成、超时和客户端断开，避免线程泄漏。如果使用 WebFlux，可以直接返回 `Flux<ServerSentEvent<String>>`，但仍然要设置超时、错误处理和取消信号。

```java
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import reactor.core.Disposable;

@RestController
@RequestMapping("/api/chat")
public class ChatStreamController {
    private final ChatClient chatClient;

    public ChatStreamController(ChatClient.Builder builder) {
        this.chatClient = builder.build();
    }

    @GetMapping(value = "/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter stream(@RequestParam String question) {
        SseEmitter emitter = new SseEmitter(60_000L);
        Disposable subscription = chatClient.prompt()
            .user(question)
            .stream()
            .content()
            .subscribe(
                chunk -> {
                    try {
                        emitter.send(SseEmitter.event().data(chunk));
                    } catch (Exception ex) {
                        emitter.completeWithError(ex);
                    }
                },
                emitter::completeWithError,
                emitter::complete);
        emitter.onTimeout(() -> {
            subscription.dispose();
            emitter.complete();
        });
        emitter.onCompletion(subscription::dispose);
        return emitter;
    }
}
```

流式接口要考虑几个细节：第一，客户端断开时要及时取消模型调用，避免后台继续消耗 Token；第二，SSE 事件可能包含空白和换行，前端解析要正确；第三，某些代理会缓冲响应，需要关闭缓冲或设置相应 Header；第四，流式过程中如果发生错误，要及时发送错误事件或关闭连接；第五，不要在流式回调里做阻塞的数据库写入，可以缓冲后异步保存。Qwen、OpenAI 等模型的流式返回可能以 delta 形式分片，不要假设每个分片都是完整句子。

## 五、常见问题与排查思路

接入 Spring AI 时最常见的问题包括：依赖版本与模型提供商不匹配，导致启动时报自动配置失败或找不到类；API Key、base URL 或模型名配置错误，表现为 401、404 或模型不存在；流式输出没有返回，通常与网关缓冲、响应类型或订阅没有触发有关；Advisor 没有生效，可能是没有设置会话 ID、没有注册为默认 Advisor，或者请求中覆盖了配置；工具调用没有触发，可能是工具没有注册、描述不清或模型不支持；结构化输出解析失败，通常是 Schema 与模型输出不一致或模型不支持对应格式。排查时先看启动日志和 Spring AI 的调试日志，确认请求是否真正发出、返回了什么状态码和响应体，再检查提示词、Advisor 顺序和模型能力。生产环境不要把完整提示词和响应无脑打到 INFO 日志，应使用采样、脱敏和受控的调试开关。

另一个常见问题是线程模型。Spring MVC 中 `.call()` 是阻塞调用，必须放在业务线程池中执行并设置超时，不能在高并发请求线程中无限等待；`.stream()` 返回响应式流，但如果不设置超时、不处理取消，客户端断开后模型调用可能继续消耗 Token。使用 SseEmitter 时，每个连接占用一个异步请求上下文，连接数很大时要注意容器线程和内存限制，并设置连接超时、心跳和最大并发。对于 WebFlux 应用，要确保阻塞的数据库或 Redis 操作切换到弹性线程池，避免阻塞事件循环。

## 六、与 Spring Boot 工程结合的建议

在真实项目中，建议把模型调用封装在独立的服务层，不要让 Controller 直接拼提示词和调用 ChatClient。配置类中集中定义 ChatClient、ChatMemory、VectorStore、工具回调、超时和重试策略；业务层只负责组装领域参数、调用服务、校验结果和记录业务指标；安全层负责用户身份、租户隔离、提示注入检测、输出敏感信息过滤和审计。这样可以避免模型相关代码散落在各处，也便于做单元测试和 Mock。

测试方面，单元测试不应每次调用真实模型，可以为模型接口编写 Fake 或使用录制回放；集成测试只覆盖少量关键路径，并设置预算上限。对提示词和 Advisor 组合做回归评测，记录每次变更的指标变化。升级 Spring AI 或模型版本前，在预发环境跑完整评测集，重点检查工具调用格式、结构化输出和流式行为是否变化。

## 七、生产实践与面试要点

生产实践建议：第一，把模型配置、超时、重试、对话参数放在配置中心，区分开发和生产；第二，为不同业务场景创建不同的 ChatClient 或配置，避免系统提示和 Advisor 混用；第三，所有模型调用记录 traceId、模型、Token、延迟和结果状态，并做脱敏；第四，对用户输入做长度限制和注入防护，对输出做结构化校验；第五，限制单用户并发和每日 Token 预算；第六，流式接口做好连接管理、心跳和断线恢复；第七，升级 Spring AI 版本前做回归测试，关注 API 变更和默认行为变化。面试中回答 Spring AI，要能讲清 ChatClient、Advisor 机制、流式输出和 RAG/工具集成方式，并能结合实际说明超时、限流、会话隔离、Token 统计和异常处理，而不是只写一段 `call().content()`。

## 参考来源

- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [Spring AI ChatClient Documentation](https://docs.spring.io/spring-ai/reference/api/chatclient.html)
- [Spring AI Advisors Documentation](https://docs.spring.io/spring-ai/reference/api/advisors.html)
- [Project Reactor Reference Documentation](https://projectreactor.io/docs/core/release/reference/)
