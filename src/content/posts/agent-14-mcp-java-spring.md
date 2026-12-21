---
title: "MCP（Model Context Protocol）原理与 Java/Spring 实战"
published: 2026-05-11
description: "讲清 MCP 的 Host/Client/Server 架构与传输方式，动手实现 Java MCP 工具服务。"
tags: [Agent]
category: "Agent"
draft: false
---

Model Context Protocol（MCP）是连接 AI 应用与外部工具、数据源的开放协议。在 MCP 出现之前，每个 Agent 框架或模型厂商都有自己的工具接入方式，想让同一个工具同时被多个助手使用，往往需要为每个平台重复开发适配。MCP 借鉴语言服务器协议（LSP）的思路，把“提供工具和上下文的一方”与“使用模型的一方”解耦：工具提供者实现 MCP Server，助手或框架作为 MCP Host/Client 连接 Server，通过标准协议发现和调用能力。到了 2026 年，MCP 已成为 Agent 工具生态的重要标准之一。本文解释 MCP 的架构、协议原语、传输方式，并用 Java SDK 和 Spring AI 演示服务端与客户端的基本用法。

## 一、MCP 的核心架构

MCP 采用客户端-服务端架构。Host 是面向用户的 AI 应用，例如 IDE 助手、桌面助手或企业 Agent 平台；Host 内部可以创建多个 MCP Client，每个 Client 与一个 MCP Server 保持连接；Server 暴露工具（Tools）、资源（Resources）和提示模板（Prompts）等能力。通信基于 JSON-RPC 2.0，消息包含请求、响应和通知。Client 可以调用 Server 的工具、读取资源、获取提示模板，Server 也可以请求 Client 的能力，例如采样（Sampling）或询问用户（Elicitation），具体能力取决于协议版本和双方协商结果。

```text
+----------------------------- Host (AI 应用) -----------------------------+
|  模型/Agent 循环   <----->   MCP Client A   <----->  MCP Server A (工具)  |
|                        \-->  MCP Client B   <----->  MCP Server B (数据)  |
+--------------------------------------------------------------------------+
             JSON-RPC 2.0 over stdio / Streamable HTTP
```

MCP 的三个主要原语各有分工：Tools 是模型可调用的函数，有输入 Schema 和执行结果，适合执行查询、计算、写入等动作；Resources 是可读取的上下文数据，例如文件、数据库记录、文档，通常由应用决定是否放入上下文；Prompts 是可复用的提示模板，可由用户或应用选择。除此之外，MCP 还支持通知、进度、日志、分页游标、根目录（Roots）等机制，具体以官方规范和当前协议版本为准。理解这些原语，可以避免把所有能力都做成工具导致模型选择困难。

## 二、传输方式与生命周期

MCP 支持多种传输方式。stdio 传输通过标准输入输出与本地子进程通信，适合桌面应用启动本地工具服务，部署简单、延迟低，但需要管理子进程生命周期和输出日志隔离。Streamable HTTP 传输通过 HTTP 请求和响应进行通信，支持服务端推送和会话管理，适合远程 MCP Server 和多客户端共享；较早的版本也使用过 HTTP+SSE 的传输方式，选型和排查时应确认协议版本和客户端支持情况。无论哪种传输，都需要处理初始化握手、能力协商、工具列表分页、调用超时、取消、错误码和断线重连。

| 传输方式 | 部署位置 | 优点 | 注意事项 |
| --- | --- | --- | --- |
| stdio | 本地子进程 | 简单、低延迟 | 子进程管理、日志不能混入协议 |
| Streamable HTTP | 远程服务 | 多客户端、易扩展 | 鉴权、会话、超时、SSE 兼容 |
| 旧版 HTTP+SSE | 远程服务 | 兼容旧客户端 | 确认客户端与服务器版本 |
| 自定义传输 | 特殊环境 | 灵活 | 需遵循协议语义 |

## 三、使用 Java SDK 实现 MCP Server

MCP 官方提供了 Java SDK，支持构建同步或异步的 MCP Server 和 Client。下面用同步服务端示例展示如何注册工具、启动 stdio 或 HTTP 服务。实际项目中通常使用 Spring AI 的 MCP Starter，让工具通过注解声明并由框架自动注册，但了解底层 SDK 有助于排查协议交互问题。

```java
import io.modelcontextprotocol.server.McpServer;
import io.modelcontextprotocol.server.McpSyncServer;
import io.modelcontextprotocol.server.transport.StdioServerTransportProvider;
import io.modelcontextprotocol.spec.McpSchema;
import java.util.List;

public class OrderMcpServer {
    public static void main(String[] args) {
        var transport = new StdioServerTransportProvider();
        McpSyncServer server = McpServer.sync(transport)
            .serverInfo("order-mcp-server", "1.0.0")
            .capabilities(McpSchema.ServerCapabilities.builder()
                .tools(true)
                .build())
            .toolCall(
                McpSchema.Tool.builder()
                    .name("query_order_status")
                    .description("根据订单号查询订单状态，仅返回非敏感信息")
                    .inputSchema("""
                        {"type":"object","properties":{"orderId":{"type":"string"}},
                         "required":["orderId"],"additionalProperties":false}
                        """)
                    .build(),
                (exchange, request) -> {
                    String orderId = String.valueOf(request.arguments().get("orderId"));
                    if (!orderId.matches("[A-Za-z0-9-]{8,32}")) {
                        return new McpSchema.CallToolResult(
                            List.of(new McpSchema.TextContent("invalid order id")), true);
                    }
                    String status = "PAID"; // 实际应调用订单服务并做权限校验
                    return new McpSchema.CallToolResult(
                        List.of(new McpSchema.TextContent("{\"orderId\":\"" + orderId
                            + "\",\"status\":\"" + status + "\"}")), false);
                })
            .build();
        // 保持进程运行，等待客户端通过 stdio 发送 JSON-RPC 请求
        Runtime.getRuntime().addShutdownHook(new Thread(server::closeGracefully));
    }
}
```

上面的代码是示意写法，具体包名、构建器和返回类型可能随 SDK 版本变化，请以官方 Java SDK 文档和示例为准。实现 MCP Server 时，最重要的不是框架 API，而是工具边界：每个工具都要校验参数、检查调用者权限、设置超时、避免返回敏感字段、记录审计日志。MCP Server 可能会被多个客户端或不同用户调用，不能假设调用者身份天然可信；远程部署时需要接入认证、授权、限流和网络隔离。

## 四、Spring AI 集成 MCP

Spring AI 提供了 MCP Client 和 MCP Server 的 Starter，可以通过配置连接远程或本地 MCP Server，并把 MCP 工具暴露给 `ChatClient` 使用；也可以把 Spring Bean 中的工具方法暴露为 MCP Server 能力。典型配置包括 MCP Server 的连接方式、命令或 URL、超时、工具名称前缀和初始化策略。使用 Spring AI 时，应把 MCP 工具与本地 `@Tool` 工具统一纳入工具注册和权限控制，避免出现“本地工具有权限校验、MCP 工具却没有”的漏洞。

```yaml
# application.yml 示意：具体属性名和 Starter 名称请以当前 Spring AI 文档为准
# spring:
#   ai:
#     mcp:
#       client:
#         enabled: true
#         name: order-assistant
#         version: 1.0.0
#         type: SYNC
#         request-timeout: 30s
#         stdio:
#           connections:
#             order-server:
#               command: java
#               args:
#                 - -jar
#                 - /opt/mcp/order-mcp-server.jar
```

```java
// Spring AI 风格示意：将 MCP 工具与 ChatClient 组合
// ChatClient chatClient = ChatClient.builder(chatModel)
//     .defaultToolCallbacks(toolCallbackProvider)
//     .build();
// String answer = chatClient.prompt()
//     .user("查一下订单 A10086 的状态")
//     .call()
//     .content();
```

在生产中，MCP 工具的远程调用需要设置连接超时、读取超时、重试和熔断，并对工具结果做长度限制和脱敏。工具列表和描述会占用模型上下文，如果 MCP Server 提供几十个工具，应通过过滤或按场景加载子集，避免模型选择困难。对于高风险写工具，应要求审批或只在受信任的 Host 中启用。

## 五、MCP 的安全与实践要点

第一，MCP Server 要坚持最小权限原则，只暴露必要工具，工具内部使用独立服务账号和只读连接，不允许模型传入任意 SQL 或命令。第二，远程 MCP Server 必须做身份认证和传输加密，校验调用方租户和权限，限制请求频率和返回大小。第三，防范工具描述和返回内容中的提示注入，不要把不可信文档内容直接当作指令。第四，工具返回结构化、简洁的结果，避免把大对象塞回模型上下文。第五，记录每次工具调用的调用方、参数摘要、结果状态和耗时，满足审计和排障需求。第六，对 MCP Server 做健康检查、版本管理和灰度发布，协议或工具 Schema 变更要兼容旧客户端。第七，stdin/stdout 传输时日志必须输出到 stderr 或文件，不能污染协议流。

| 风险 | 说明 | 防护 |
| --- | --- | --- |
| 工具越权 | 模型调用高权限工具 | 服务端鉴权、工具白名单、审批 |
| 注入攻击 | 工具返回恶意指令 | 数据与指令隔离、内容检测 |
| 数据泄露 | 返回敏感字段或过大结果 | 字段过滤、脱敏、大小限制 |
| 资源耗尽 | 高频调用或慢工具 | 限流、超时、熔断、并发隔离 |
| 协议不兼容 | 客户端/服务端版本差异 | 能力协商、版本测试、灰度 |

## 六、MCP 与传统 API 网关、插件系统的区别

传统 API 网关主要服务于确定的程序调用，接口契约、鉴权和限流在编译期或配置期确定；MCP 面向的是模型驱动的动态调用，工具会被模型根据自然语言目标选择，因此工具描述、参数 Schema、错误语义和结果长度都会直接影响模型行为。插件系统通常与某个平台强绑定，而 MCP 试图通过开放协议让同一个工具服务被多个 Host 复用。不过 MCP 不是要取代企业内部 API，它更像模型与企业 API 之间的一层适配：底层仍然依赖 HTTP 服务、数据库、消息队列和权限系统，MCP Server 负责把这些能力包装成模型可理解、可安全调用的工具。设计时应避免把几十个细粒度内部接口原样暴露为工具，而应提供少量语义清晰、边界明确的业务级工具，并在服务端完成鉴权、参数校验、限流和审计。对于复杂流程，可以让 MCP 工具返回结构化结果和下一步建议，由 Agent 决定是否继续调用，而不是在一个工具里实现所有逻辑。

在部署上，本地 stdio 适合开发者工具和单机助手，远程 Streamable HTTP 更适合企业共享工具服务。远程部署要考虑高可用、水平扩展、会话状态、证书轮换和调用链追踪；如果 MCP Server 依赖内部系统，还要为它配置超时、熔断和降级，避免模型的高频调用拖垮后端。版本升级时，先增加新工具或新字段，保持旧工具兼容，观察客户端调用情况后再下线旧能力。

## 七、面试要点小结

面试中回答 MCP，要能讲清 Host/Client/Server 架构、JSON-RPC 通信、Tools/Resources/Prompts 三类能力、stdio 与 Streamable HTTP 传输，以及 Java SDK 和 Spring AI 的集成方式。更重要的是能结合安全、权限、超时、限流和可观测性说明如何把 MCP 工具安全地用于生产，而不是只停留在“能连上”的 Demo 层面。

## 参考来源

- [Model Context Protocol Documentation](https://modelcontextprotocol.io/)
- [MCP Java SDK GitHub Repository](https://github.com/modelcontextprotocol/java-sdk)
- [MCP Specification](https://modelcontextprotocol.io/specification)
- [Spring AI Reference Documentation: MCP](https://docs.spring.io/spring-ai/reference/api/mcp/mcp-overview.html)
