---
title: "Java 服务集成 Agent：异步、SSE、超时、限流与容错"
published: 2026-07-20
description: "在既有 Java 服务中集成 Agent，处理好异步任务、SSE、超时、限流与降级。"
tags: [Agent]
category: "Agent"
draft: false
---

很多团队并不是从零构建一个 Agent 平台，而是要在已有的 Java 业务系统中加入 Agent 能力：客服系统要接入智能回复，运维平台要接入故障分析助手，电商后台要接入商品文案生成，工单系统要接入自动分类。既有系统通常有成熟的用户体系、权限、监控和网关，但同步请求模型、长耗时任务和流式输出会打破原有服务的延迟假设和线程模型。如果直接把 Agent 调用塞进 HTTP Controller 同步执行，很容易出现线程池耗尽、网关超时、重试放大和用户重复提交。本文讨论在 Java 服务中集成 Agent 的架构模式、异步任务、SSE、超时、限流与容错。

## 一、集成模式：同步、异步与流式

根据任务时长和交互方式，Agent 集成通常有三种模式。同步模式适合简单问答、短文本生成，调用方等待几秒内返回结果；异步任务模式适合多步工具调用、长文档处理、批量分析，接口立即返回任务 ID，客户端通过轮询或 SSE 获取进度；流式模式适合聊天、写作和实时助手，通过 SSE 或 WebSocket 逐步返回模型输出。实际系统往往组合使用：提交任务时返回任务 ID 和历史消息，前端通过 SSE 订阅文本增量和工具事件，任务结束后保存完整结果。

| 模式 | 响应方式 | 适用任务 | 主要风险 |
| --- | --- | --- | --- |
| 同步 | 请求内返回完整结果 | 短问答、简单生成 | 线程占用、网关超时 |
| 异步任务 | 返回任务 ID，轮询/回调 | 多步 Agent、批量处理 | 状态管理、重复提交 |
| 流式 SSE | 长连接推送增量 | 聊天、写作、实时展示 | 连接管理、代理缓冲 |
| 混合 | 提交任务 + SSE 订阅 | 复杂交互 Agent | 状态与断线恢复 |

对于既有 Java 服务，建议优先采用“提交任务 + 异步执行 + SSE/轮询查询”的混合模式，把 Agent 执行从请求线程中剥离。这样 HTTP 线程只负责鉴权、参数校验、创建任务和返回，真正的模型和工具调用在独立线程池或任务队列中执行，可以设置独立的超时、并发和资源配额，不会拖垮原有业务。

## 二、异步任务与状态管理

异步任务模式需要任务表或任务存储，记录任务 ID、租户、用户、会话、输入、状态、进度、结果、错误、创建和更新时间、Token 用量等。提交接口要做幂等，例如客户端生成请求 ID 或使用业务唯一键，重复提交返回已有任务，避免用户重复点击导致多次调用模型。任务执行可以由内存线程池加数据库状态实现，也可以使用消息队列、延迟队列或工作流引擎；无论哪种方式，都要保证任务状态更新和结果保存的原子性，并支持超时回收和失败重试。

```java
import java.time.Instant;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;

public class AgentTaskService {
    private final TaskRepository repository;
    private final ExecutorService agentExecutor;
    private final AgentRunner runner;

    public AgentTaskService(TaskRepository repository, ExecutorService agentExecutor, AgentRunner runner) {
        this.repository = repository;
        this.agentExecutor = agentExecutor;
        this.runner = runner;
    }

    public String submit(String tenantId, String userId, String requestId, String input) {
        AgentTaskRecord existing = repository.findByIdempotentKey(tenantId, requestId);
        if (existing != null) return existing.taskId();
        AgentTaskRecord task = repository.create(tenantId, userId, requestId, input);
        CompletableFuture.runAsync(() -> execute(task.taskId()), agentExecutor);
        return task.taskId();
    }

    private void execute(String taskId) {
        repository.markRunning(taskId);
        try {
            AgentResult result = runner.run(taskId);
            repository.markCompleted(taskId, result.output(), result.usage());
        } catch (Exception ex) {
            repository.markFailed(taskId, ex.getClass().getSimpleName(), ex.getMessage());
        }
    }

    public interface TaskRepository {
        AgentTaskRecord findByIdempotentKey(String tenantId, String requestId);
        AgentTaskRecord create(String tenantId, String userId, String requestId, String input);
        void markRunning(String taskId);
        void markCompleted(String taskId, String output, Usage usage);
        void markFailed(String taskId, String code, String message);
        AgentTaskRecord find(String tenantId, String taskId);
    }
    public interface AgentRunner { AgentResult run(String taskId); }
    public record AgentTaskRecord(String taskId, String tenantId, String userId, String requestId,
                                  String input, String status, String output, Usage usage,
                                  Instant createdAt, Instant updatedAt) {}
    public record AgentResult(String output, Usage usage) {}
    public record Usage(long inputTokens, long outputTokens) {}
}
```

上面的代码是简化示意。真实实现要处理任务状态机、租约、取消、重试、超时和并发限制；`CompletableFuture.runAsync` 使用自建线程池而不是公共池，并且要保证任务提交成功后即使进程重启也能通过扫描未完成任务恢复，而不能只依赖内存中的 Future。

## 三、SSE 与断线恢复

SSE 适合向浏览器单向推送 Agent 事件。后端需要把任务事件（文本增量、工具开始、工具结束、审批请求、错误、完成）持久化或放入事件通道，客户端通过任务 ID 订阅。如果客户端断开，重新连接时可以根据最后收到的事件 ID 或任务状态恢复：更简单的方式是在重连时先返回当前状态和已生成内容，再继续推送后续事件；更完善的方式是事件序列号加事件存储。对于既有 Java 服务，注意网关和负载均衡的超时、缓冲和粘性会话，必要时增加心跳事件并关闭响应缓冲。

```java
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@RestController
@RequestMapping("/api/agent/tasks")
public class AgentTaskController {
    private final AgentTaskService taskService;
    private final TaskEventBroker broker;

    public AgentTaskController(AgentTaskService taskService, TaskEventBroker broker) {
        this.taskService = taskService;
        this.broker = broker;
    }

    @PostMapping
    public SubmitResponse submit(@RequestHeader("X-Tenant-Id") String tenantId,
                                 @RequestHeader("X-User-Id") String userId,
                                 @RequestBody SubmitRequest request) {
        String taskId = taskService.submit(tenantId, userId, request.requestId(), request.input());
        return new SubmitResponse(taskId);
    }

    @GetMapping(value = "/{taskId}/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter events(@RequestHeader("X-Tenant-Id") String tenantId, @PathVariable String taskId) {
        AgentTaskRecord task = taskService.find(tenantId, taskId);
        if (task == null) throw new IllegalArgumentException("task not found");
        SseEmitter emitter = new SseEmitter(0L);
        broker.subscribe(taskId, event -> {
            try {
                emitter.send(SseEmitter.event().id(event.id()).name(event.type()).data(event.data()));
                if ("completed".equals(event.type()) || "failed".equals(event.type())) {
                    emitter.complete();
                }
            } catch (Exception ex) {
                emitter.completeWithError(ex);
            }
        });
        emitter.onCompletion(() -> broker.unsubscribe(taskId));
        emitter.onTimeout(() -> broker.unsubscribe(taskId));
        return emitter;
    }

    public record SubmitRequest(String requestId, String input) {}
    public record SubmitResponse(String taskId) {}
    public interface TaskEventBroker {
        void subscribe(String taskId, java.util.function.Consumer<AgentEvent> consumer);
        void unsubscribe(String taskId);
    }
    public record AgentEvent(String id, String type, Object data) {}
}
```

HTTP Header 传递租户和用户只适合内部可信网关场景，生产环境应使用认证后的安全上下文，并对任务查询和事件订阅做资源归属校验，防止通过猜 taskId 访问他人任务。事件数据要避免包含模型内部提示词、工具原始密钥和敏感信息。

## 四、超时、限流与预算

超时要从多个层面设置：HTTP 请求超时、任务总超时、单次模型调用超时、单个工具调用超时和 SSE 连接超时。任务总超时和时间预算可以由配置中心按业务场景设置，执行过程中传递剩余预算，避免单步耗尽全部时间。超时后要把任务置为失败或部分完成，保存已有结果和检查点，允许用户重试或继续，而不是让线程一直阻塞。

限流要分层：网关层限制总请求速率和并发；应用层按用户、租户和接口限制提交频率；任务层限制同时执行的 Agent 任务数，防止模型调用和工具资源被单个租户耗尽；模型层根据供应商配额做并发和 RPM/TPM 限制。限流返回要明确，例如 HTTP 429 加 `Retry-After`，任务被拒绝时返回可读提示而不是静默失败。预算控制包括 Token 预算、单任务成本上限、租户日预算和模型降级策略，超预算时拒绝新任务、降级到便宜模型或要求审批。

## 五、容错与降级

模型服务、MCP 服务、向量库和工具服务都可能超时或失败。容错设计包括：连接超时和读取超时、有限重试加退避、熔断器防止持续失败、线程池和连接池隔离、备用模型或备用数据源、缓存结果、降级回复和人工入口。对于写操作，幂等键和状态机必不可少；对于流式输出，错误发生后要向前端发送错误事件并保存任务状态。既有服务集成 Agent 时，还要确保 Agent 的线程池、连接池与核心业务隔离，不能因为模型调用慢占满公共资源。

监控上需要端到端 trace，记录提交、排队、模型调用、工具调用、SSE 推送和结果保存各阶段耗时和状态，设置 P99 延迟、失败率、限流次数、超时次数、Token 和成本告警。压测时模拟模型慢响应、流式中断、并发提交和租户突发流量，验证线程池隔离、限流和降级是否有效。

## 六、与既有业务系统整合的注意事项

Agent 集成通常不是孤立的新服务，而是要和用户、权限、订单、工单、消息通知等既有模块协作。第一，用户身份和租户上下文必须从既有认证系统获取，并在异步线程、消息队列和工具回调中可靠传播；不能因为任务在后台执行就丢失权限信息。第二，Agent 产生的写操作要通过既有业务服务的接口执行，而不是绕过领域模型直接改表，这样才能复用事务、校验、幂等和审计能力。第三，任务结果可能需要写回业务单据，例如把工单分类结果更新到工单表、把生成的摘要保存到会话记录，这些更新要幂等并记录来源。第四，通知和回调要区分成功、失败和需要人工处理，避免大量失败任务静默堆积。第五，灰度上线时先选择低风险场景和少量用户，对比人工处理与 Agent 处理的准确率、耗时和成本，观察监控和反馈后再逐步扩大范围。把这些整合细节处理好，Agent 才不会成为业务系统中的孤岛。

## 七、面试要点小结

面试中回答 Java 服务集成 Agent，要能讲清同步/异步/流式模式的选择、任务状态与幂等、SSE 连接管理、分层超时、分层限流、预算控制和容错降级。能够结合既有系统的线程池和网关限制说明为什么不能直接同步调用，并给出任务表和状态恢复方案，会展示你具备把 Agent 集成到生产系统的能力。

## 参考来源

- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [Spring Framework: Server-Sent Events](https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-ann-async.html)
- [Resilience4j Documentation](https://resilience4j.readme.io/docs)
- [Anthropic API Documentation: Streaming](https://docs.anthropic.com/en/docs/build-with-claude/streaming)
