---
title: "Agent 可观测性：Tracing、日志与 Token 成本治理"
published: 2026-07-30
description: "建立 Agent 的链路追踪、结构化日志和 Token 成本归集与预算控制。"
tags: [Agent]
category: "Agent"
draft: false
---

传统微服务的可观测性通常围绕指标、日志和链路追踪展开，Agent 系统同样需要这三件套，而且多了几个新维度：一次任务可能包含多轮模型调用、多次工具调用、检索、重排和审批；模型输出不确定，失败可能表现为“回答错误”而不是异常；成本按 Token 计费，不同模型、不同上下文长度和缓存命中率差异很大。没有完善的可观测性，你很难回答“为什么这个任务花了十块钱”“为什么这个请求慢了十秒”“为什么同一个问题昨天答得好今天答错了”。本文讨论 Agent 的链路建模、日志规范、指标体系和 Token 成本治理。

## 一、Agent 的链路模型

一个 Agent 任务应被视为一条完整链路（Trace），其下包含多个 Span：任务提交与排队、会话加载、上下文组装、检索、重排、模型调用、工具调用、审批等待、结果保存和流式推送。每个 Span 记录开始时间、耗时、状态、关键属性和事件。模型调用 Span 记录模型名、请求 Token、响应 Token、缓存命中 Token、首字延迟、总延迟、结束原因和错误码；工具调用 Span 记录工具名、参数摘要、结果状态、错误码和是否重试；检索 Span 记录查询、Top-K、命中数量、重排耗时和使用的文档 ID；审批 Span 记录等待时长和审批结果。

```text
Trace: task-a1b2c3
 ├─ Span: context.load (12ms)
 ├─ Span: retriever.search (85ms, hits=5)
 ├─ Span: llm.chat#1 (1.2s, in=3200 out=180, ttft=420ms)
 ├─ Span: tool.query_order (45ms, ok)
 ├─ Span: llm.chat#2 (900ms, in=3500 out=120)
 └─ Span: result.save (20ms)
```

```java
import io.micrometer.observation.Observation;
import io.micrometer.observation.ObservationRegistry;

public class TracedModelCaller {
    private final ObservationRegistry registry;
    private final ModelClient client;

    public TracedModelCaller(ObservationRegistry registry, ModelClient client) {
        this.registry = registry;
        this.client = client;
    }

    public ModelResponse call(ModelRequest request) {
        return Observation.createNotStarted("llm.chat", registry)
            .lowCardinalityKeyValue("model", request.model())
            .lowCardinalityKeyValue("tenant", request.tenantId())
            .highCardinalityKeyValue("session_id", request.sessionId())
            .observe(() -> {
                long start = System.nanoTime();
                ModelResponse response = client.chat(request);
                long elapsedMs = (System.nanoTime() - start) / 1_000_000;
                // 实际应把指标写入 Observation 或独立的 MeterRegistry
                return response;
            });
    }

    public interface ModelClient { ModelResponse chat(ModelRequest request); }
    public record ModelRequest(String model, String tenantId, String sessionId, java.util.List<Object> messages) {}
    public record ModelResponse(String content, Usage usage, long firstTokenLatencyMs, String finishReason) {}
    public record Usage(long inputTokens, long outputTokens, long cachedInputTokens) {}
}
```

上面的代码使用 Micrometer Observation 抽象，实际项目中可以接入 OpenTelemetry、Micrometer Tracing 或 Spring Boot 的观测能力；关键是 Span 命名、属性规范和上下文传播。不要把用户输入全文、模型输出全文和敏感字段写进 Span 属性，Span 属性应低基数、可检索，详细内容放在受控日志中。异步任务、线程池、消息队列和 SSE 回调都需要传播 traceId，避免链路断开。

## 二、结构化日志与事件记录

Agent 日志建议结构化输出 JSON，至少包含时间、级别、服务、traceId、spanId、任务 ID、会话 ID、租户 ID、用户 ID（或脱敏标识）、事件类型、模型名、工具名、耗时、状态和错误码。日志级别要合理：生产默认 INFO 记录任务生命周期和失败，DEBUG 才记录模型请求响应摘要；错误日志要包含可排查的上下文，但不能泄露密钥、系统提示词全文和敏感用户数据。对于模型输入输出，可以采用采样记录或写入独立的审计存储，并做脱敏和访问控制。

事件记录与日志不同：事件是业务语义上的轨迹，例如“工具调用开始”“工具调用失败”“触发审批”“用户拒绝”“流式输出结束”。这些事件既可以进入日志，也可以推送给前端和评测系统。事件应使用稳定命名和版本，便于统计和回放。对于多步 Agent，建议记录每一步的 Thought 摘要、工具名、参数摘要、Observation 摘要和状态变化，形成可回放的轨迹（Trajectory），用于故障排查、评测和数据集构建。

| 数据 | 放置位置 | 保留策略 | 注意事项 |
| --- | --- | --- | --- |
| Trace Span | 链路系统 | 数天到数周 | 低基数属性，不含敏感原文 |
| 结构化日志 | 日志平台 | 数天到数月 | 脱敏、采样、控制量级 |
| 业务事件 | 事件存储/数仓 | 按业务要求 | 稳定命名、版本化 |
| 轨迹回放 | 对象存储/数据库 | 按合规要求 | 加密、访问控制、过期清理 |
| 指标 | 指标系统 | 长期聚合 | 控制标签基数 |

## 三、指标体系

Agent 指标要覆盖业务、系统、模型和成本四个维度。业务指标包括任务提交量、完成量、成功率、用户采纳率、转人工率、平均处理时长和平均步数；系统指标包括任务排队时间、执行线程池使用率、SSE 连接数、工具调用失败率、工具超时率、检索延迟和知识库命中率；模型指标包括请求数、首字延迟、总延迟、Token 输入输出、缓存命中率、重试率、限流率和模型错误分布；成本指标包括单任务成本、每租户/用户成本、每日总成本和预算消耗比例。

指标标签基数要控制，不要把任务 ID、用户 ID、完整问题文本作为标签，否则时序数据会爆炸。可以按模型、工具、租户、业务场景、状态码等低基数字段打标签，高基数信息通过日志和链路查询。告警要围绕用户体验和 SLO 设置，例如任务成功率下降、P99 延迟升高、单任务成本异常、工具失败率突增、预算消耗过快和错误率上升，避免对每个指标都设置阈值造成噪音。

## 四、Token 与成本治理

Token 成本治理要从“可计量、可归因、可预算、可优化”四步入手。可计量是指每次模型调用都准确记录输入 Token、输出 Token、缓存 Token 和对应模型；可归因是指把成本归集到租户、用户、会话、任务、业务场景和模型，方便发现成本热点；可预算是指为租户、用户、任务和场景设置日/月预算和单任务上限，超限时拒绝、降级或要求审批；可优化是指通过上下文裁剪、Prompt Cache、结果缓存、模型路由、批处理和减少重试降低单位任务成本。

```java
public record LlmUsage(String model, long inputTokens, long outputTokens, long cachedInputTokens) {}

public interface ModelPriceProvider {
    ModelPrice priceOf(String model);
    record ModelPrice(double inputPerMillion, double outputPerMillion, double cachedInputPerMillion) {}
}

public class CostCalculator {
    private final ModelPriceProvider priceProvider;
    public CostCalculator(ModelPriceProvider priceProvider) { this.priceProvider = priceProvider; }

    public double cost(LlmUsage usage) {
        var price = priceProvider.priceOf(usage.model());
        long nonCached = Math.max(0, usage.inputTokens() - usage.cachedInputTokens());
        return nonCached / 1_000_000.0 * price.inputPerMillion()
             + usage.cachedInputTokens() / 1_000_000.0 * price.cachedInputPerMillion()
             + usage.outputTokens() / 1_000_000.0 * price.outputPerMillion();
    }
}
```

价格和 Token 计数规则要以模型供应商官方文档为准，价格配置应放在配置中心并记录生效日期，不要写死在代码里。很多系统只统计成功调用，忽略了重试、失败请求、流式中断和工具调用产生的额外模型轮次，导致成本统计偏低。所有调用，包括失败的尝试，只要产生了 Token 消耗，都应记录。对于多模型路由，要记录每次尝试的模型和结果，才能分析降级是否真的省钱。

## 五、生产实践与面试要点

生产实践建议：第一，统一 Trace 上下文并传播到模型、工具、检索、队列和 SSE；第二，结构化日志脱敏并控制采样和保留时间；第三，指标覆盖任务、模型、工具、检索和成本，告警围绕 SLO；第四，建立成本看板和预算告警，支持租户和场景维度归因；第五，记录可回放的 Agent 轨迹用于排障和评测；第六，不要把敏感信息写入日志、Span 属性和前端事件；第七，定期评审模型路由、缓存命中、上下文长度和重试率，寻找成本优化空间；第八，升级模型或提示词前用评测集回归，对比成功率、延迟和成本。面试中回答 Agent 可观测性，要能讲清 Trace 建模、日志规范、指标体系、成本归因与预算控制，并说明如何用这些数据定位问题、优化成本和保障安全。

## 六、从观测到改进的闭环

可观测性的价值不在于收集了多少数据，而在于能否形成改进闭环。团队应定期从链路和日志中抽样失败任务，归类为模型理解错误、工具错误、检索缺失、权限拒绝、超时、预算不足或体验问题；把典型失败样本加入评测集，修复后再回放验证。对于高成本任务，分析 Token 花费在系统提示、历史消息、检索文档、工具结果还是输出上，优先裁剪低价值上下文、启用缓存、合并重复调用或在合适时切换到更便宜的模型。对于慢任务，区分是首字延迟、模型生成、工具调用、检索还是审批等待，针对性优化。对于工具失败，统计错误码分布和重试成功率，判断是下游不稳定、参数设计问题还是权限配置问题。所有改进都要记录版本和效果对比，避免凭感觉调整提示词或参数导致质量退化。同时，观测数据本身也要治理：敏感字段脱敏、访问权限分级、保留期限明确、采样策略可控，既满足合规要求，也控制存储和查询成本。只有把观测、分析、改进和验证连成闭环，Agent 系统才能持续演进。

## 参考来源

- [OpenTelemetry Documentation](https://opentelemetry.io/docs/)
- [Micrometer Documentation](https://docs.micrometer.io/micrometer/reference/)
- [Google Site Reliability Engineering Book](https://sre.google/sre-book/table-of-contents/)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
