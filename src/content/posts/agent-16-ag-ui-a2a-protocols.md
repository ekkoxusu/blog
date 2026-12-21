---
title: "AG-UI / A2A 等 Agent 交互协议"
published: 2026-05-31
description: "对比 AG-UI 与 A2A 的定位、消息模型和互操作方式，理解 Agent 协议生态。"
tags: [Agent]
category: "Agent"
draft: false
---

当 Agent 从单机 Demo 走向多服务、多前端和多供应商时，协议就变得重要。一个 Agent 可能需要和前端界面交互、调用远程另一个 Agent、连接工具服务器，还要在企业内部被不同框架的 Agent 复用。MCP 解决的是 Agent 与工具/数据源之间的连接；A2A（Agent2Agent）关注的是 Agent 与 Agent 之间的协作；AG-UI 关注的是 Agent 与用户界面之间的交互事件流。三者定位不同，但经常在同一个系统中组合使用。本文对比这些协议的定位、消息模型和典型用法，并讨论 Java 服务如何接入与落地。

## 一、三类协议的分工

MCP、A2A 和 AG-UI 可以放在一张架构图里理解：用户通过前端与 Host Agent 交互，Host Agent 内部调用模型和工具；工具连接可能通过 MCP；Host Agent 需要把另一个专业 Agent 的任务委派出去时使用 A2A；前端需要实时展示 Agent 的思考状态、工具调用、文本流和人工确认时使用 AG-UI 或类似的流式事件协议。它们不是互斥关系，而是覆盖不同边界。

```text
用户 / 前端  <--- AG-UI / SSE 事件流 --->  Host Agent (Java)
                                           |       |
                                     MCP   |       | A2A
                                           v       v
                                      工具/数据源   远程专业 Agent
```

A2A 的核心是让不同厂商、不同框架实现的 Agent 能够互相发现和协作。典型流程是：客户端先获取远程 Agent 的 Agent Card，了解它的能力、技能、输入输出格式和认证要求；然后通过 JSON-RPC（或协议定义的传输方式）发送消息或任务请求；远程 Agent 可以同步返回结果，也可以异步处理并通过任务状态查询、流式更新或推送通知返回进度；客户端可以取消任务或继续多轮对话。A2A 的规范仍在演进，具体字段、端点路径和传输细节应以官方文档和当前版本为准，企业落地时应选择稳定版本并做好能力协商。

AG-UI 关注 Agent 与前端应用之间的双向交互。传统聊天接口只返回一段文本，而 Agent 在执行过程中会产生状态变化、文本增量、工具调用开始与结束、审批请求等事件。AG-UI 定义了一套事件流和状态同步机制，让前端能够实时渲染 Agent 的运行过程、展示工具调用、接收用户输入、进行中断和恢复，并在断线后通过快照和增量恢复状态。AG-UI 常基于 SSE 或类似流式传输，事件类型和字段以官方规范为准，前端通常通过对应 SDK 消费事件。

| 协议 | 连接对象 | 核心问题 | 典型传输 | 关键概念 |
| --- | --- | --- | --- | --- |
| MCP | Agent 与工具/数据源 | 能力发现与工具调用 | stdio、Streamable HTTP | Tools、Resources、Prompts |
| A2A | Agent 与 Agent | 跨框架协作与任务委派 | JSON-RPC over HTTP 等 | Agent Card、Task、Message、Part |
| AG-UI | Agent 与前端 | 实时交互与状态同步 | SSE/事件流 | 事件、状态快照、消息增量 |
| 普通 REST | 应用与服务 | 确定性请求响应 | HTTP | 资源、接口、状态码 |

## 二、A2A 的任务模型

A2A 把一次协作建模为任务（Task）。客户端发送消息后，服务端 Agent 可能立即返回结果，也可能创建任务并返回任务 ID；任务有状态，例如提交、处理中、需要输入、完成、失败、取消等（具体状态枚举以规范为准）。客户端可以轮询任务状态、订阅流式更新，或配置推送通知端点。消息由多个 Part 组成，Part 可以是文本、文件或结构化数据，这样 Agent 之间可以传递文档、表格、图片和 JSON，而不只是自然语言。Agent Card 描述 Agent 的名称、描述、能力、技能、认证方式和端点，是自动发现和路由的基础。

```json
{
  "name": "invoice-audit-agent",
  "description": "审计发票数据并返回异常列表",
  "version": "1.0.0",
  "url": "https://agents.example.com/invoice-audit",
  "capabilities": { "streaming": true, "pushNotifications": false },
  "skills": [
    { "id": "invoice-check", "name": "发票审核", "description": "检查金额、税率和重复报销" }
  ]
}
```

上面的 JSON 只是 Agent Card 的示意，字段名称和必填项请以 A2A 官方规范为准。生产系统中，Agent Card 的发现端点要可缓存并支持版本管理；远程 Agent 的认证方式可能是 OAuth2、API Key 或 mTLS，调用方需要安全地管理凭据，不能把凭据写入提示词或日志。跨组织调用还要考虑数据脱敏、审计、配额和超时，避免把企业敏感数据发送到不可信 Agent。

## 三、在 Java 服务中接入 A2A

在 Java 中实现 A2A，可以先从 HTTP 客户端和 JSON-RPC 客户端开始：根据 Agent Card 获取端点、认证方式和技能列表；构造 JSON-RPC 请求发送消息；处理同步结果、任务状态轮询和流式响应；把远程 Agent 的任务映射到本地任务状态机，处理超时、取消和重试。Spring Boot 项目中可以使用 `RestClient`、`WebClient` 或专门的 A2A SDK，但对协议字段的校验、错误处理和审计仍需要自己封装。对于写操作或跨组织调用，建议先通过 A2A 发送 dry-run 或查询请求，确认结果后再提交变更。

```java
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.URI;
import java.time.Duration;
import java.util.Map;

public class A2AClient {
    private final HttpClient http = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(3)).build();
    private final ObjectMapper mapper = new ObjectMapper();
    private final String agentEndpoint;
    private final String apiKey;

    public A2AClient(String agentEndpoint, String apiKey) {
        this.agentEndpoint = agentEndpoint;
        this.apiKey = apiKey;
    }

    public JsonNode sendMessage(String taskText) throws Exception {
        Map<String, Object> payload = Map.of(
            "jsonrpc", "2.0",
            "id", java.util.UUID.randomUUID().toString(),
            "method", "message/send",
            "params", Map.of(
                "message", Map.of(
                    "role", "user",
                    "parts", java.util.List.of(Map.of("type", "text", "text", taskText)))));
        HttpRequest request = HttpRequest.newBuilder(URI.create(agentEndpoint))
            .timeout(Duration.ofSeconds(15))
            .header("Content-Type", "application/json")
            .header("Authorization", "Bearer " + apiKey)
            .POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(payload)))
            .build();
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() / 100 != 2) {
            throw new IllegalStateException("A2A HTTP error: " + response.statusCode());
        }
        JsonNode root = mapper.readTree(response.body());
        if (root.has("error")) {
            throw new IllegalStateException("A2A error: " + root.path("error").path("message").asText());
        }
        return root.path("result");
    }
}
```

注意，上面的 `message/send` 和字段结构是示意，实际 A2A 协议版本可能要求不同的方法名、消息 ID、任务 ID 或事件格式。接入任何远程 Agent 前，应先用官方 SDK 或示例验证协议兼容性，并记录请求 ID 和任务 ID 以便追踪。Java 服务还应设置连接和读取超时、HTTP 连接池、重试策略和熔断，避免远程 Agent 慢响应拖垮本地线程。

## 四、AG-UI 的事件流

AG-UI 关注前端体验：用户发送消息后，Agent 不是等到最后才返回一大段文本，而是持续推送事件，例如运行开始、文本增量、工具调用开始/参数/结果、状态更新、运行结束、错误和人工审批请求。前端根据事件更新消息气泡、工具调用卡片、进度条和状态面板。为了支持断线恢复和刷新页面，协议通常包含状态快照和增量事件，客户端可以用快照初始化，再应用后续增量；同时要处理事件顺序、重复、丢失和乱序问题。

在 Java 后端，可以把 Agent 的执行事件通过 SSE 或 WebSocket 推送给前端。Spring MVC 的 `SseEmitter` 或 Spring WebFlux 的 `Flux<ServerSentEvent<?>>` 都可以实现 SSE；关键是把内部 Agent 事件模型映射成稳定的对外事件协议，并在连接断开时保存任务状态，允许前端重连后通过任务 ID 恢复。事件流要包含心跳或注释事件，防止代理超时断开；要限制单个连接的缓冲区和事件频率，避免大模型输出过快导致内存膨胀。对于需要用户确认的工具调用，前端收到审批请求后调用审批接口，后端恢复任务并继续推送事件。

```java
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@RestController
@RequestMapping("/api/agent")
public class AgentStreamController {
    private final AgentStreamService service;

    public AgentStreamController(AgentStreamService service) {
        this.service = service;
    }

    @GetMapping(value = "/tasks/{taskId}/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter stream(@PathVariable String taskId) {
        SseEmitter emitter = new SseEmitter(0L); // 由服务端心跳和客户端断开事件控制生命周期
        service.subscribe(taskId, event -> {
            try {
                emitter.send(SseEmitter.event()
                    .name(event.type())
                    .id(event.id())
                    .data(event.payload()));
            } catch (Exception ex) {
                emitter.completeWithError(ex);
            }
        }, emitter::complete);
        emitter.onCompletion(() -> service.unsubscribe(taskId));
        emitter.onTimeout(() -> service.unsubscribe(taskId));
        return emitter;
    }

    public interface AgentStreamService {
        void subscribe(String taskId, java.util.function.Consumer<AgentEvent> onEvent, Runnable onComplete);
        void unsubscribe(String taskId);
    }
    public record AgentEvent(String id, String type, Object payload) {}
}
```

SSE 连接在代理和后端有超时和缓冲行为，上线前要验证 Nginx、网关和浏览器对长连接和缓冲的设置，并确保事件字段不包含内部异常堆栈和敏感数据。

## 五、互操作与落地建议

第一，不要为了追新协议而引入不必要的复杂度。单体内 Agent 与前端交互用 SSE 或 WebSocket 就足够；跨团队、跨框架、跨供应商协作再考虑 A2A；工具复用和生态接入优先考虑 MCP。第二，协议只是传输和消息格式，真正决定系统质量的是任务模型、权限、幂等、审计和错误处理。第三，保留协议适配层，把内部任务状态和事件模型与外部协议解耦，便于升级协议或支持多个版本。第四，做好版本协商和能力发现，未知事件类型要安全忽略而不是崩溃。第五，跨组织调用要明确数据边界、脱敏、合规和配额，不能把内部系统直接暴露给不可信 Agent。第六，建立端到端追踪，把 A2A 任务 ID、MCP 调用 ID、AG-UI 事件 ID 与本地 traceId 关联，便于排障。

| 场景 | 推荐协议 | 说明 |
| --- | --- | --- |
| 前端实时聊天与进度 | AG-UI / SSE | 文本增量、工具状态、审批流 |
| 工具与数据源接入 | MCP | 标准工具发现与调用 |
| 跨框架 Agent 委派 | A2A | Agent Card、任务与消息 |
| 企业内部同步接口 | REST/RPC | 确定性、简单可靠 |

## 六、面试要点小结

面试中回答 Agent 协议，要能讲清 MCP、A2A、AG-UI 各自的定位和边界，说明 A2A 的 Agent Card、任务状态与消息 Part，AG-UI 的事件流和状态同步，以及 Java 服务如何通过 HTTP/SSE 接入。能指出协议演进快、要按官方版本实现，并强调权限、超时、幂等和可观测性，会体现你的工程成熟度。

## 参考来源

- [Agent2Agent (A2A) Protocol](https://a2a-protocol.org/)
- [A2A GitHub Repository](https://github.com/a2aproject/A2A)
- [AG-UI Protocol Documentation](https://docs.ag-ui.com/)
- [Model Context Protocol Documentation](https://modelcontextprotocol.io/)
