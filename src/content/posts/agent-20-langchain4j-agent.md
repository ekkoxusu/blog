---
title: "LangChain4j 核心 API 与 Agent 实战"
published: 2026-07-08
description: "掌握 LangChain4j 的 AiServices、工具、记忆与 RAG API，并实现一个业务 Agent。"
tags: [Agent]
category: "Agent"
draft: false
---

LangChain4j 是 Java 生态中另一个广受欢迎的 LLM 应用开发框架。与 Spring AI 更贴近 Spring Boot 的风格不同，LangChain4j 提供了较完整的抽象：ChatModel、StreamingChatModel、AiServices、ChatMemory、EmbeddingStore、ContentRetriever、Tool 和多种模型提供商适配，适合用来构建从简单对话到带工具和 RAG 的 Agent。它的 API 设计受 LangChain 启发，但针对 Java 做了类型安全和接口化改造。本文介绍 LangChain4j 的核心概念和常用 API，并通过一个售后助手示例展示如何组合模型、记忆、工具和检索，最后讨论生产实践和常见坑。

## 一、依赖与模型接入

LangChain4j 采用模块化设计，核心模块提供接口和 AiServices，不同模型提供商的模块负责适配 API，社区还提供 Spring Boot Starter、EmbeddingStore、文档加载器和工具模块。选择依赖时，应尽量保持版本一致，避免核心模块和模型模块版本不匹配；如果使用 Spring Boot Starter，注意它和 Spring AI 是两套不同抽象，不要在同一业务层混用导致 Bean 冲突。

```xml
<dependency>
    <groupId>dev.langchain4j</groupId>
    <artifactId>langchain4j</artifactId>
</dependency>
<dependency>
    <groupId>dev.langchain4j</groupId>
    <artifactId>langchain4j-open-ai</artifactId>
</dependency>
```

```java
import dev.langchain4j.model.chat.ChatModel;
import dev.langchain4j.model.openai.OpenAiChatModel;

public class ModelFactory {
    public ChatModel create() {
        return OpenAiChatModel.builder()
            .baseUrl(System.getenv("LLM_BASE_URL"))
            .apiKey(System.getenv("LLM_API_KEY"))
            .modelName(System.getenv("LLM_MODEL"))
            .temperature(0.2)
            .timeout(java.time.Duration.ofSeconds(30))
            .maxRetries(1)
            .build();
    }
}
```

上面的构建器方法名可能随版本略有变化，以官方文档为准。生产环境需要为模型客户端设置超时、重试、日志脱敏和指标采集。LangChain4j 的模型接口适合封装在基础设施层，业务代码通过 AiServices 声明式接口使用模型能力，这样切换模型提供商时对业务影响较小。

## 二、AiServices 与声明式接口

AiServices 是 LangChain4j 的核心特色：定义一个 Java 接口，使用注解描述系统提示、用户提示和记忆 ID，框架会在运行时生成实现类，把方法调用转成模型调用。这种方式让业务代码更像普通 Java 接口，便于测试和替换。

```java
import dev.langchain4j.service.AiServices;
import dev.langchain4j.service.MemoryId;
import dev.langchain4j.service.SystemMessage;
import dev.langchain4j.service.UserMessage;
import dev.langchain4j.service.TokenStream;
import dev.langchain4j.memory.chat.MessageWindowChatMemory;

public interface AfterSalesAssistant {
    @SystemMessage("你是售后助手。只根据工具结果和知识库内容回答，不确定时请明确说明。")
    String chat(@MemoryId String sessionId, @UserMessage String message);

    @SystemMessage("你是售后助手，请简洁回答。")
    TokenStream chatStream(@MemoryId String sessionId, @UserMessage String message);
}

public class AssistantFactory {
    public AfterSalesAssistant create(ChatModel model, OrderTools tools, ContentRetriever retriever) {
        return AiServices.builder(AfterSalesAssistant.class)
            .chatModel(model)
            .chatMemoryProvider(id -> MessageWindowChatMemory.withMaxMessages(20))
            .tools(tools)
            .contentRetriever(retriever)
            .build();
    }
}
```

接口中的 `@MemoryId` 用于区分不同会话，`MessageWindowChatMemory` 控制历史窗口；`@Tool` 注解的方法可以注册到 `tools`，模型会在需要时生成工具调用；`ContentRetriever` 负责 RAG 检索并注入上下文。`TokenStream` 支持流式输出，通常提供 `onPartialResponse`、`onCompleteResponse`、`onError` 等回调，具体 API 以当前版本为准。使用 AiServices 时要注意：接口方法不要过载到职责过多；系统提示与业务参数分离；会话 ID 必须从可信上下文获取，不能由模型生成；工具和检索器要做权限过滤。

## 三、工具、记忆与 RAG

LangChain4j 的工具通过 `@Tool` 注解和参数描述声明，既可以放在独立对象中，也可以放在 AiServices 接口默认方法上。工具方法的参数和返回值应简单、可序列化，复杂对象可以拆成多个参数或返回摘要。工具内部同样需要参数校验、权限检查、超时、幂等和审计，框架不会替你做业务安全。对于工具执行结果，建议返回结构化字符串或简单对象，避免超大文本占用上下文。

记忆方面，LangChain4j 提供 `MessageWindowChatMemory`、`TokenWindowChatMemory` 等实现，并可自定义 `ChatMemoryStore` 持久化到 Redis、MySQL 或内存。对于多租户系统，ChatMemory 的 ID 必须包含租户和会话信息，并设置最大消息数或 Token 上限；不要把所有会话存在一个全局内存 Map 中导致内存泄漏。RAG 方面，LangChain4j 提供文档加载器、切分器、EmbeddingModel、EmbeddingStore 和 `EmbeddingStoreContentRetriever`，可以快速搭建检索链路，生产化仍需考虑权限过滤、增量更新、混合检索和重排。

```java
import dev.langchain4j.rag.content.retriever.EmbeddingStoreContentRetriever;
import dev.langchain4j.store.embedding.EmbeddingStore;
import dev.langchain4j.model.embedding.EmbeddingModel;
import dev.langchain4j.rag.content.retriever.ContentRetriever;

public class RetrievalFactory {
    public ContentRetriever create(EmbeddingStore<?> store, EmbeddingModel embeddingModel) {
        return EmbeddingStoreContentRetriever.builder()
            .embeddingStore(store)
            .embeddingModel(embeddingModel)
            .maxResults(5)
            .minScore(0.65)
            .build();
    }
}
```

上面的 API 是常见写法，具体泛型和构建器可能因版本改变。实际项目中，`ContentRetriever` 往往需要自定义实现，以便在检索时加入租户过滤、文档权限、时间范围、版本和重排逻辑。直接使用默认检索器很容易忽略权限和元数据过滤，导致越权或答非所问。

## 四、完整业务 Agent 示例

以售后助手为例，用户询问订单状态、退换货政策和工单创建。我们可以注册三个工具：查询订单、检索退换货政策、创建售后工单；AiServices 负责对话、记忆和工具编排；工具层通过服务接口访问订单系统和知识库，并在服务端校验调用者权限。对于创建工单这样的写操作，工具返回需要确认的提示或要求传入幂等键，避免模型重复创建。

```java
import dev.langchain4j.agent.tool.P;
import dev.langchain4j.agent.tool.Tool;

public class OrderTools {
    private final OrderService orderService;
    private final CallerContextHolder callerContext;

    public OrderTools(OrderService orderService, CallerContextHolder callerContext) {
        this.orderService = orderService;
        this.callerContext = callerContext;
    }

    @Tool("根据订单号查询订单状态、金额和创建时间，仅用于查询")
    public String queryOrder(@P("订单号") String orderId) {
        if (orderId == null || !orderId.matches("[A-Za-z0-9-]{8,32}")) {
            return "{\"error\":\"invalid_order_id\"}";
        }
        var caller = callerContext.current();
        var order = orderService.findForUser(orderId, caller.tenantId(), caller.userId());
        if (order == null) return "{\"error\":\"order_not_found\"}";
        return "{\"orderId\":\"" + order.id() + "\",\"status\":\"" + order.status()
            + "\",\"amount\":" + order.amount() + "}";
    }

    @Tool("为当前用户创建售后工单，需要订单号、问题描述和幂等键")
    public String createTicket(@P("订单号") String orderId,
                               @P("问题描述，不超过 500 字") String description,
                               @P("幂等键") String idempotencyKey) {
        var caller = callerContext.current();
        var result = orderService.createTicket(orderId, description, idempotencyKey, caller);
        return result.success()
            ? "{\"ticketId\":\"" + result.ticketId() + "\",\"status\":\"CREATED\"}"
            : "{\"error\":\"" + result.errorCode() + "\"}";
    }

    public interface OrderService {
        OrderView findForUser(String orderId, String tenantId, String userId);
        TicketCreationResult createTicket(String orderId, String description, String key, Caller caller);
    }
    public record Caller(String tenantId, String userId) {}
    public record OrderView(String id, String status, java.math.BigDecimal amount) {}
    public record TicketCreationResult(boolean success, String ticketId, String errorCode) {}
    public interface CallerContextHolder { Caller current(); }
}
```

这个示例展示了 LangChain4j 的声明式工具风格，但和 Spring AI 一样，真正决定质量的是工具边界、权限、错误语义和结果格式。工具不要直接返回异常堆栈或完整实体；对于写操作，服务端必须从上下文获取真实用户，不能信任模型传入的用户 ID；对于工具返回错误，模型应能根据错误码决定重试、换工具或向用户解释。

## 五、流式输出、异步与测试

LangChain4j 的 `TokenStream` 可以接到 Spring MVC 的 SseEmitter 或 WebFlux 流中，实现逐字输出。流式场景要注意：订阅后要处理 `onPartialResponse`、`onCompleteResponse`、`onError`，客户端断开时要取消订阅；如果使用异步模型或回调线程，注意线程上下文和 MDC 的传播；模型返回的 Token 增量可能为空或包含特殊标记，前端需要正确解析。对于长任务，不要把整个 Agent 循环放在 HTTP 同步请求里，应该创建后台任务并返回任务 ID，前端通过 SSE 或轮询查看进度。

测试方面，AiServices 接口可以通过 Mock 返回值、使用 Fake ChatModel 或录制回放来测试业务逻辑；工具方法应该有独立单元测试覆盖参数校验和权限；RAG 需要评测检索和生成质量；流式接口要测试断开、超时和错误事件。生产环境记录调用模型、Token 用量、延迟、工具调用和失败类型，设置单用户配额和成本预算，避免模型调用失控。

## 六、常见坑与面试要点

常见坑包括：依赖版本不一致导致类冲突；系统和用户提示写反导致模型行为异常；会话 ID 缺失导致所有用户共享记忆；工具方法抛异常导致整个调用失败；RAG 检索没有权限过滤；流式响应没有取消和超时；把 LangChain4j 与 Spring AI 的模型客户端混用造成配置混乱。面试中回答 LangChain4j，要能讲清 ChatModel、AiServices、Tool、ChatMemory、ContentRetriever 和流式 API，并说明与 Spring AI 的差异、适用场景以及生产中的权限、记忆隔离、超时和评测实践。能结合业务示例说明如何从接口声明走到可上线的 Agent，会更有说服力。

## 七、与 Spring AI 的对比与选型

LangChain4j 和 Spring AI 都是 Java 生态中成熟的 LLM 应用框架，不能简单说谁替代谁。Spring AI 更贴近 Spring Boot 的自动配置和依赖注入习惯，ChatClient、Advisor、Starter 与 Spring 生态结合紧密，适合已经在使用 Spring Boot、希望快速接入模型、工具、RAG 和 MCP 的团队；LangChain4j 的 AiServices 声明式接口、丰富的模型提供商适配、文档加载器、切分器、EmbeddingStore 和 ChatMemory 抽象更加独立，适合希望用 Java 接口描述 Agent 能力、或需要在非 Spring 项目中复用同一套逻辑的团队。两者都支持工具调用、RAG、记忆和流式输出，也都可以接入 MCP 或自定义协议，实际选型可以看团队现有技术栈、需要的模型提供商、社区活跃度和维护成本。需要避免的是在同一个项目里混用两套框架的模型客户端和工具注册机制，导致配置重复、上下文传递混乱和依赖冲突。如果确实需要同时使用，应通过清晰的适配层隔离，例如业务只依赖自定义的 Agent 接口，底层由其中一套框架实现，另一套仅用于特定能力且不共享全局状态。无论选哪套框架，权限控制、超时重试、幂等、评测、可观测性和成本治理都需要应用自己补齐，框架只提供基础设施，不会替你保证生产可靠性，这一点在选型和架构设计时必须始终牢记。

| 维度 | Spring AI | LangChain4j |
| --- | --- | --- |
| 编程风格 | ChatClient + Advisor + Spring 自动配置 | 接口声明 AiServices + 显式构建器 |
| 生态集成 | 与 Spring Boot 深度集成 | 独立核心与多模型提供商模块 |
| RAG 能力 | VectorStore、QuestionAnswerAdvisor | EmbeddingStore、ContentRetriever、文档加载器 |
| 工具调用 | @Tool、ToolCallbackProvider | @Tool、@P 参数描述 |
| MCP 支持 | 官方 Starter 支持客户端和服务端 | 可通过社区模块或自定义适配接入 |
| 适用团队 | 已有 Spring Boot 体系 | 希望接口化、跨项目复用或非 Spring 项目 |

## 参考来源

- [LangChain4j Documentation](https://docs.langchain4j.dev/)
- [LangChain4j AiServices](https://docs.langchain4j.dev/tutorials/ai-services)
- [LangChain4j Tools](https://docs.langchain4j.dev/tutorials/tools)
- [LangChain4j RAG](https://docs.langchain4j.dev/tutorials/rag)
