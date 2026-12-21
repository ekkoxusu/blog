---
title: "多步工具调用：错误重试、超时、熔断与幂等"
published: 2026-03-22
description: "为多步工具调用加上超时、重试退避、熔断和幂等键，保证 Agent 执行可靠。"
tags: [Agent]
category: "Agent"
draft: false
---

单次工具调用出错的代价可能只是回答失败，多步工具调用出错则可能导致任务半途而废、状态不一致甚至重复产生副作用。Agent 在执行过程中会连续调用数据查询、HTTP 接口、数据库写入、消息发送等工具，每一步都可能遇到网络抖动、限流、超时、服务不可用、参数错误或业务冲突。如果只在外层套一个“失败就重试”，很容易形成重试风暴或重复扣款；如果遇到错误就整个任务失败，又会让用户体验很差。本文讨论多步工具调用的错误分类、超时预算、重试退避、熔断降级、幂等设计和调用编排，帮助你把 Agent 的工具执行层做稳。

## 一、错误分类与重试策略

工具调用错误大致分为四类：瞬时错误，如网络超时、连接重置、临时限流、服务短暂不可用，通常可以重试；业务错误，如订单不存在、余额不足、参数校验失败、权限不足，重试不会成功，应直接返回给模型或用户处理；编程错误，如空指针、序列化失败、工具实现缺陷，应记录日志并快速失败，不能无限重试；不确定错误，如调用超时但服务端可能已经成功执行，这类错误最危险，必须依赖幂等键或结果查询接口确认状态。明确错误分类后，重试策略才有意义。

| 错误类型 | 示例 | 是否重试 | 处理方式 |
| --- | --- | --- | --- |
| 瞬时网络错误 | 连接超时、5xx | 是 | 指数退避加抖动，限制次数 |
| 限流 | 429、限流错误码 | 是 | 遵守 Retry-After，降低并发 |
| 业务错误 | 订单不存在、参数非法 | 否 | 转成结构化错误给模型 |
| 鉴权错误 | token 过期、无权限 | 视情况 | 刷新 token 一次或转人工 |
| 不确定结果 | 写操作超时 | 谨慎 | 幂等键 + 状态查询确认 |
| 实现错误 | NPE、序列化异常 | 否 | 告警、修复代码 |

## 二、超时与总预算

Agent 任务需要有全局预算，而不是每个工具各自设置一个很大的超时。假设一个任务最多允许 60 秒、最多 10 步、最多 20 万 Token、最多 5 元成本，那么每次模型调用和工具调用都应从剩余预算中分配超时和成本。工具超时应包括连接超时和读取超时，HTTP 客户端、数据库查询、RPC 调用都要显式设置；如果某一步已经消耗大部分预算，后续步骤应缩短超时或提前返回部分结果。总预算耗尽时，任务进入失败或暂停状态，保存检查点，允许用户稍后继续或转人工。

超时设置要区分读操作和写操作。读操作超时后可以根据幂等性决定是否重试；写操作超时后不能简单重试，应先通过业务查询确认是否成功，或者使用幂等键保证重复执行不会重复生效。对于流式输出，还要设置首字超时和总生成超时，避免连接一直占用。

## 三、重试退避与抖动

重试应使用指数退避加随机抖动，避免大量任务在同一时刻重试形成惊群。例如第一次等待 200 毫秒，第二次 400 毫秒，第三次 800 毫秒，并在区间内加入随机抖动；如果服务端返回 `Retry-After`，应尊重该值并设置上限。重试次数通常限制在 1 到 2 次，或者根据错误类型和业务容忍度调整；重试还应有总耗时上限，不能因为重试把总预算耗尽。对于多步任务，如果某一步重试后仍失败，不要让整个任务无脑从头再来，而是根据检查点恢复到失败步骤，或者触发重规划。

```java
import java.time.Duration;
import java.util.concurrent.ThreadLocalRandom;

public class BackoffPolicy {
    private final int maxAttempts;
    private final Duration baseDelay;
    private final Duration maxDelay;

    public BackoffPolicy(int maxAttempts, Duration baseDelay, Duration maxDelay) {
        this.maxAttempts = maxAttempts;
        this.baseDelay = baseDelay;
        this.maxDelay = maxDelay;
    }

    public Duration delayFor(int attempt) {
        long exp = Math.min(maxDelay.toMillis(), baseDelay.toMillis() * (1L << Math.min(attempt - 1, 10)));
        long jitter = ThreadLocalRandom.current().nextLong(0, Math.max(1, exp / 2));
        return Duration.ofMillis(Math.min(maxDelay.toMillis(), exp / 2 + jitter));
    }

    public int maxAttempts() { return maxAttempts; }
}
```

上面是一个简单的退避策略：每次失败按指数增长并加入抖动，限制最大等待时间。实际项目中可以直接使用 Resilience4j Retry、Spring Retry 或框架自带的重试能力，但建议把策略集中配置，并在日志和指标中记录重试次数、重试原因和最终结果，避免重试被隐藏。

## 四、熔断与降级

当一个工具持续失败时，继续重试只会浪费预算并加重下游负担。熔断器在失败率达到阈值后打开，后续调用直接快速失败；经过一段时间后进入半开状态，放少量探测请求，成功则关闭，失败则重新打开。Agent 工具层的熔断可以按工具名、下游服务或租户维度配置，熔断打开时返回明确的错误码给模型，例如 `TOOL_UNAVAILABLE`，并在提示词或规划阶段告知模型优先使用替代工具或降级方案。

降级策略包括：查询类工具可以返回缓存结果或让模型基于已有上下文回答，并明确标注信息可能过期；写操作可以进入队列异步处理，或者返回稍后重试；外部搜索失败时切换到备用数据源或知识库；当模型服务不可用时，可以切换到备用模型或返回人工入口。熔断和降级不能只写在文档里，要有开关、监控和演练，否则真正故障时无法确认是否生效。

## 五、幂等设计与副作用控制

多步 Agent 最危险的是重复副作用。模型可能因为超时重试、状态恢复、循环重复调用同一个写工具，导致重复下单、重复退款、重复发消息。幂等键的设计要覆盖业务唯一性，例如订单号加操作类型、任务 ID 加步骤 ID、用户 ID 加请求 ID。写工具在执行前检查幂等键，执行后保存结果，重复请求返回之前的结果而不是再次执行。幂等存储可以是数据库唯一索引、Redis SETNX 加结果缓存或业务表状态机，选择时考虑可靠性、并发和过期时间。

除了幂等，还要做权限和审批控制：高风险写操作必须经过人工审批或双重确认；工具参数中不应允许模型自由指定用户 ID、租户 ID 等权限边界；每次写操作记录审计日志，包括谁通过什么任务调用了什么工具、参数摘要和结果。对于不可逆操作，例如删除数据、对外发送邮件或执行生产命令，尽量先 dry-run 或生成待确认草稿，确认后再执行。

```java
public class ToolCallGuard {
    private final CircuitBreaker breaker;
    private final BackoffPolicy backoff;
    private final IdempotencyStore idempotencyStore;

    public ToolResult execute(ToolCall call, ToolExecutor executor, Duration timeout) {
        String idemKey = call.idempotencyKey();
        if (idemKey != null) {
            ToolResult existing = idempotencyStore.find(idemKey);
            if (existing != null) return existing;
        }
        if (!breaker.allowRequest(call.toolName())) {
            return ToolResult.failure(call.callId(), "TOOL_UNAVAILABLE", false);
        }
        for (int attempt = 1; attempt <= backoff.maxAttempts(); attempt++) {
            try {
                ToolResult result = executor.executeWithTimeout(call, timeout);
                if (result.success()) {
                    breaker.recordSuccess(call.toolName());
                    if (idemKey != null) idempotencyStore.save(idemKey, result);
                    return result;
                }
                if (!result.retryable()) {
                    breaker.recordFailure(call.toolName());
                    return result;
                }
                breaker.recordFailure(call.toolName());
            } catch (TimeoutException ex) {
                breaker.recordFailure(call.toolName());
                if (call.isWrite()) {
                    return ToolResult.unknown(call.callId(), "WRITE_TIMEOUT_NEED_QUERY");
                }
            } catch (Exception ex) {
                breaker.recordFailure(call.toolName());
                if (attempt == backoff.maxAttempts()) {
                    return ToolResult.failure(call.callId(), "TOOL_ERROR", true);
                }
            }
            if (attempt < backoff.maxAttempts()) sleep(backoff.delayFor(attempt));
        }
        return ToolResult.failure(call.callId(), "RETRY_EXHAUSTED", false);
    }

    private void sleep(Duration d) {
        try { Thread.sleep(d.toMillis()); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    public interface ToolExecutor { ToolResult executeWithTimeout(ToolCall call, Duration timeout) throws Exception; }
    public interface IdempotencyStore {
        ToolResult find(String key);
        void save(String key, ToolResult result);
    }
    public interface CircuitBreaker {
        boolean allowRequest(String toolName);
        void recordSuccess(String toolName);
        void recordFailure(String toolName);
    }
    public record ToolCall(String callId, String toolName, String arguments, boolean isWrite, String idempotencyKey) {}
    public record ToolResult(String callId, boolean success, String code, String content, boolean retryable) {
        static ToolResult failure(String id, String code, boolean retryable) { return new ToolResult(id, false, code, "", retryable); }
        static ToolResult unknown(String id, String code) { return new ToolResult(id, false, code, "", false); }
    }
    public static class TimeoutException extends RuntimeException {}
}
```

上面的伪实现把超时、重试、熔断和幂等串在一起，重点展示了写操作超时不能盲目重试、需要返回不确定状态并通过查询确认。生产实现中应把这些能力做成独立的基础设施库或复用 Resilience4j，避免每个 Agent 重复实现。

## 六、生产实践与面试要点

生产实践建议：第一，为每个任务设置全局预算，包括最大步数、最大耗时、最大 Token 和最大成本；第二，错误分类驱动重试，不重试业务错误和编程错误；第三，写操作必须幂等，超时返回不确定状态，通过业务查询或幂等存储确认；第四，熔断和降级覆盖主要工具和模型，能够动态开关；第五，所有工具调用记录调用 ID、任务 ID、参数摘要、耗时、结果状态和重试次数，并接入监控告警；第六，高风险操作走审批和审计；第七，定期做故障演练，模拟工具超时、限流、熔断和服务恢复。面试中回答多步工具调用，要能讲清错误分类、超时预算、退避抖动、熔断降级、幂等和审批，并结合 Agent 循环说明如何从检查点恢复，展示稳定性设计能力。

## 参考来源

- [Resilience4j Documentation](https://resilience4j.readme.io/docs)
- [AWS Architecture Blog: Exponential Backoff and Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)
- [Microsoft Azure Architecture Center: Retry Pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/retry)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
