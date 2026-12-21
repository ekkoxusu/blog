---
title: "Spring AI Tool Calling / RAG / MCP 实战"
published: 2026-06-30
description: "把工具调用、向量检索和 MCP 客户端串起来，完成一个企业级 Spring AI 示例。"
tags: [Agent]
category: "Agent"
draft: false
---

上一篇我们接触了 Spring AI 的 ChatClient、Advisor 和流式输出。这一篇把这几个能力组合起来，做一个接近生产形态的示例：一个企业订单助手能够查询订单、检索内部知识库、通过 MCP 调用外部工具，并在权限、超时、审计和错误处理上有明确边界。示例会涉及 Spring AI 的工具注解、ToolCallbackProvider、RAG Advisor、MCP Client 和结构化输出。由于 Spring AI 迭代较快，具体类名和配置项请以当前官方文档为准，但整体架构和工程要点是相通的。

## 一、整体架构与依赖

这个助手服务分为四层：接入层提供 HTTP/SSE 接口，校验用户身份和参数；编排层用 ChatClient 组织系统提示、Advisor 和工具；能力层包括本地工具、知识库检索和 MCP 远程工具；治理层负责权限、超时、限流、审计、监控和降级。本地工具适合访问订单库等内部系统，RAG 用于回答政策和流程问题，MCP 用于复用外部团队或第三方提供的工具服务。三者的结果都会进入模型上下文，因此都要做长度限制、脱敏和错误语义清晰化。

| 能力 | Spring AI 组件 | 典型用途 | 风险控制 |
| --- | --- | --- | --- |
| 对话 | ChatClient | 多轮问答、生成 | 输入输出过滤、Token 预算 |
| 工具调用 | @Tool、ToolCallbackProvider | 查询订单、创建工单 | 参数校验、权限、超时、审批 |
| RAG | VectorStore、QuestionAnswerAdvisor | 政策、手册问答 | 权限过滤、阈值、引用 |
| MCP | MCP Client Starter | 外部工具生态 | 服务认证、白名单、隔离 |
| 记忆 | ChatMemory、MessageChatMemoryAdvisor | 多轮会话 | 会话隔离、过期清理 |

## 二、定义本地工具

Spring AI 支持通过 `@Tool` 注解声明工具方法，方法参数可以使用 `@ToolParam` 描述，返回值可以是字符串或结构化对象。工具方法应该保持短小、语义清晰、无隐藏副作用；查询类工具有明确的参数校验和超时，写操作工具要有幂等和权限校验。下面的订单工具演示了参数校验、错误语义和简洁返回，实际项目中应通过 Repository 和权限服务访问数据，而不是在工具里直接拼 SQL。

```java
import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.stereotype.Component;

@Component
public class OrderTools {
    private final OrderService orderService;
    private final CallerContextHolder callerContext;

    public OrderTools(OrderService orderService, CallerContextHolder callerContext) {
        this.orderService = orderService;
        this.callerContext = callerContext;
    }

    @Tool(name = "query_order_status", description = "根据订单号查询订单状态、金额和创建时间。仅用于查询单个订单，不修改数据。")
    public OrderStatusView queryOrderStatus(
            @ToolParam(description = "订单号，8-32 位字母数字或连字符") String orderId) {
        if (orderId == null || !orderId.matches("[A-Za-z0-9-]{8,32}")) {
            throw new IllegalArgumentException("invalid orderId");
        }
        Caller caller = callerContext.current();
        return orderService.findStatusForUser(orderId, caller.tenantId(), caller.userId());
    }

    @Tool(name = "create_ticket", description = "为当前用户创建售后工单。属于写操作，需要幂等键和用户确认。")
    public TicketResult createTicket(
            @ToolParam(description = "订单号") String orderId,
            @ToolParam(description = "问题描述，不超过 500 字") String description,
            @ToolParam(description = "幂等键，由调用方生成") String idempotencyKey) {
        Caller caller = callerContext.current();
        if (description == null || description.length() > 500) {
            throw new IllegalArgumentException("invalid description");
        }
        return orderService.createTicket(orderId, description, idempotencyKey, caller);
    }
}
```

工具返回的对象应只包含必要字段，并避免敏感信息；如果使用 `OrderStatusView` 这类记录，要注意 JSON 序列化后的字段名和长度，避免把内部实体完整暴露。异常处理方面，工具抛出的异常会被框架转换后返回给模型或调用方，但不要把数据库堆栈、SQL 或内部路径直接暴露；可以在工具内部捕获并转换成明确的业务异常。写工具必须要求幂等键，并在服务端校验调用者权限；高风险写工具应接入审批流程，而不是直接执行。

## 三、组合 ChatClient、工具与 RAG

使用 `ChatClient.Builder` 可以将本地工具、RAG Advisor 和会话记忆组合在一起。默认系统提示要明确告诉模型工具的使用边界、知识库引用的要求、信息不足时的处理方式以及禁止越权的规则。工具调用时，框架会把工具定义发送给模型并处理工具回调，但应用仍需通过权限和日志切面记录每次工具调用。RAG 方面，`QuestionAnswerAdvisor` 可以封装向量检索和提示词拼接，生产环境建议自定义 Advisor 或在检索层加上租户和权限过滤，避免把无权限内容送入上下文。

```java
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.client.advisor.MessageChatMemoryAdvisor;
import org.springframework.ai.chat.client.advisor.QuestionAnswerAdvisor;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.tool.ToolCallbackProvider;
import org.springframework.ai.vectorstore.SearchRequest;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.stereotype.Service;

@Service
public class OrderAssistantService {
    private final ChatClient chatClient;

    public OrderAssistantService(ChatClient.Builder builder,
                                 ChatMemory chatMemory,
                                 VectorStore vectorStore,
                                 OrderTools orderTools,
                                 ToolCallbackProvider mcpTools) {
        var ragAdvisor = QuestionAnswerAdvisor.builder(vectorStore)
            .searchRequest(SearchRequest.builder().topK(5).similarityThreshold(0.65).build())
            .build();
        this.chatClient = builder
            .defaultSystem("""
                你是订单助手。需要实时订单信息时调用 query_order_status；
                需要创建工单时先向用户确认关键信息，再调用 create_ticket。
                回答政策问题时优先使用知识库内容并标注来源编号；
                信息不足时明确说明，不要编造订单或政策。
                """)
            .defaultAdvisors(MessageChatMemoryAdvisor.builder(chatMemory).build(), ragAdvisor)
            .defaultTools(orderTools, mcpTools)
            .build();
    }

    public String chat(String conversationId, String userId, String message) {
        return chatClient.prompt()
            .user(message)
            .advisors(a -> a
                .param(ChatMemory.CONVERSATION_ID, conversationId)
                .param("userId", userId))
            .call()
            .content();
    }
}
```

上面的 `.defaultTools(orderTools, mcpTools)` 等具体方法签名需要根据 Spring AI 版本调整，有些版本使用 `defaultToolCallbacks` 或通过 `ToolCallbackProvider` 构建。重点在于把本地工具与 MCP 工具统一注册，并确保框架调用工具时能够拿到当前用户和租户上下文。线程上下文（如 `CallerContextHolder`）在工具回调线程中可能丢失，需要通过参数传递、请求作用域或框架上下文传播机制解决，不能依赖普通 `ThreadLocal` 在异步场景下自动生效。

## 四、接入 MCP Client

Spring AI 的 MCP Client Starter 可以连接本地 stdio 或远程 HTTP 的 MCP Server，并把 MCP 工具暴露为 `ToolCallbackProvider`。配置上需要指定连接方式、命令或 URL、超时、初始化策略和工具过滤。生产中建议只加载需要的工具，设置工具名前缀避免与本地工具冲突；对远程 MCP 工具增加权限校验和调用审计；如果 MCP Server 不可用，要能够降级到本地工具或直接告知用户服务暂不可用，而不是让整个对话请求失败。

```yaml
# 配置示意，属性名以当前 Spring AI 文档为准
# spring:
#   ai:
#     mcp:
#       client:
#         enabled: true
#         name: order-assistant
#         version: 1.0.0
#         type: SYNC
#         request-timeout: 20s
#         streamable-http:
#           connections:
#             knowledge-mcp:
#               url: https://mcp.internal.example.com/mcp
```

MCP 工具的结果可能很大或包含外部不可信文本，应在进入模型上下文前做长度截断和提示注入防护。远程调用还要设置连接超时、读取超时、重试和熔断；如果 MCP Server 需要 OAuth2 或 API Key，应通过安全配置管理。对于写类 MCP 工具，应在本地策略层再检查一次权限和审批状态，不能因为工具来自可信 MCP Server 就跳过本地控制。

## 五、错误处理、审计与测试

完整链路需要可观测和可测试。每次对话记录 traceId、用户、会话、模型、Token、耗时、工具调用列表和错误状态；工具调用记录工具名、参数摘要、结果状态、耗时和是否触发审批；RAG 记录检索到的文档 ID、分数和引用。日志和监控数据要脱敏，保留必要的排障信息。错误处理要区分模型不可用、工具超时、权限不足、RAG 无结果和输出解析失败，分别返回合适提示或降级结果。

```java
public class AssistantAudit {
    public record ToolAudit(String traceId, String userId, String toolName, String argsDigest,
                            boolean success, long durationMs, String errorCode) {}

    public void recordTool(ToolAudit audit, AuditSink sink, MeterRegistry metrics) {
        sink.write(audit);
        metrics.counter("agent.tool.calls",
            "tool", audit.toolName(), "success", String.valueOf(audit.success())).increment();
        metrics.timer("agent.tool.latency", "tool", audit.toolName())
            .record(java.time.Duration.ofMillis(audit.durationMs()));
    }

    public interface AuditSink { void write(ToolAudit audit); }
}
```

测试策略包括：单元测试工具的参数校验和权限逻辑；使用 Fake 模型或录制响应测试 ChatClient 编排和结构化输出解析；集成测试 MCP 连接和超时；评测集测试典型问题、无答案问题、权限问题和工具组合场景。上线前做压测，关注模型调用延迟、工具链耗时、线程池和连接池占用，避免模型慢响应拖垮现有业务。

## 六、面试要点小结

面试中回答 Spring AI 实战，要能讲清 `@Tool` 工具定义、ToolCallbackProvider、ChatClient 组合、RAG Advisor、MCP Client 以及权限、超时、审计和测试。能够说明本地工具与 MCP 工具的统一治理，以及上下文传播、流式输出和成本控制的实践，会体现你已经具备把 Spring AI 用到生产的能力，而不是停留在 Demo。

## 七、生产化检查清单

把示例变成可上线服务，需要逐项检查：第一，身份与租户上下文是否在 HTTP 入口解析，并通过参数或框架上下文可靠传递到工具回调、RAG 过滤器和审计日志，不能在异步线程中丢失。第二，模型密钥、MCP 凭据和数据库账号是否通过密钥管理注入，日志和异常中是否可能打印密钥或用户敏感信息。第三，每个工具是否有参数 Schema、服务端校验、超时、重试上限、幂等键和权限策略，写工具是否要求人工确认，工具结果是否限制大小和字段。第四，知识库检索是否强制租户和权限过滤，相似度阈值和无结果兜底是否合理，引用编号是否可追溯，文档版本是否最新。第五，MCP 连接是否配置超时、断线重连、熔断和降级，远程工具列表是否按场景过滤，远程返回内容是否当作不可信数据处理。第六，对话是否有会话 ID 隔离、历史长度限制和过期清理，流式输出断开后是否取消后端调用。第七，是否有端到端指标：请求量、成功率、首字延迟、总延迟、Token 用量、工具调用次数、RAG 命中率、错误分布和单会话成本。第八，是否做过故障演练：模型超时、MCP 不可用、向量库异常、数据库慢查询和用户高并发时系统能否降级并给出可理解提示。第九，是否有回归评测集和版本升级流程，Spring AI 或模型升级后工具调用、结构化输出和流式行为是否经过验证。把这些检查项纳入发布门禁，能显著降低上线后的排障成本和安全风险。

## 参考来源

- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [Spring AI Tool Calling Documentation](https://docs.spring.io/spring-ai/reference/api/tools.html)
- [Spring AI MCP Documentation](https://docs.spring.io/spring-ai/reference/api/mcp/mcp-overview.html)
- [Model Context Protocol Documentation](https://modelcontextprotocol.io/)
