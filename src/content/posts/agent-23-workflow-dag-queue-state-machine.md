---
title: "工作流编排：DAG、队列、状态机与持久化执行"
published: 2026-08-08
description: "用 DAG、任务队列和持久化状态机编排复杂 Agent 工作流，保证可恢复。"
tags: [Agent]
category: "Agent"
draft: false
---

当 Agent 从单次问答变成多步骤业务自动化，简单的循环和同步调用就不够用了。一个真实工作流可能包含并行检索、条件分支、循环重试、人工审批、定时等待、子工作流调用和长时后台任务，执行时间从几秒到几天不等，中途还可能遇到进程重启、依赖超时和用户取消。工作流编排要解决的核心问题是：用确定性的控制流组织不确定的 Agent 和工具调用，让任务可观测、可恢复、可重试、可审计。本文讨论 DAG、队列、状态机和持久化执行四种常见编排方式，并给出 Java 落地思路。

## 一、DAG 与任务依赖

DAG（有向无环图）适合表达步骤之间的依赖关系和并行执行。每个节点是一个任务或 Activity，边表示依赖；入度为 0 的节点可以并行执行，完成后解锁后继节点。例如“生成运营报告”可以拆成数据查询、指标计算（依赖查询）、图表生成（依赖计算）、结论生成（依赖计算）和最终汇总（依赖图表和结论）。DAG 的优势是直观、易并行、易展示进度；风险是节点失败后的处理、动态分支和循环需要额外机制，不适合完全由模型动态决定流程的场景。

| 编排方式 | 表达能力强弱 | 可恢复性 | 复杂度 | 适用场景 |
| --- | --- | --- | --- | --- |
| DAG | 中，适合固定依赖 | 需持久化节点状态 | 中 | 批处理、数据管道、报告生成 |
| 任务队列 | 中，适合异步解耦 | 依赖消息持久化 | 中 | 削峰、异步任务、事件驱动 |
| 状态机 | 强，适合条件与循环 | 状态持久化后易恢复 | 较高 | 审批流、长任务、复杂交互 |
| 持久化执行 | 强，代码即工作流 | 框架保证 | 中高 | 长时业务事务、Agent 编排 |

```java
import java.util.*;
import java.util.concurrent.*;

public class DagExecutor {
    public record Node(String id, List<String> dependsOn, Callable<String> action) {}
    public record NodeResult(String id, boolean success, String output, String error) {}

    private final ExecutorService pool;

    public DagExecutor(ExecutorService pool) { this.pool = pool; }

    public Map<String, NodeResult> execute(List<Node> nodes) {
        Map<String, Node> byId = new HashMap<>();
        for (Node n : nodes) byId.put(n.id(), n);
        Map<String, NodeResult> results = new ConcurrentHashMap<>();
        Map<String, CompletableFuture<NodeResult>> futures = new ConcurrentHashMap<>();
        for (Node n : nodes) {
            CompletableFuture<?>[] deps = n.dependsOn().stream()
                .map(dep -> futures.computeIfAbsent(dep, id -> CompletableFuture.completedFuture(null)))
                .toArray(CompletableFuture[]::new);
            CompletableFuture<NodeResult> future = CompletableFuture
                .allOf(deps)
                .thenApplyAsync(v -> {
                    boolean depFailed = n.dependsOn().stream().anyMatch(dep -> {
                        NodeResult r = results.get(dep);
                        return r != null && !r.success();
                    });
                    if (depFailed) return new NodeResult(n.id(), false, null, "dependency failed");
                    try {
                        return new NodeResult(n.id(), true, n.action().call(), null);
                    } catch (Exception ex) {
                        return new NodeResult(n.id(), false, null, ex.getClass().getSimpleName());
                    }
                }, pool);
            futures.put(n.id(), future);
            future.thenAccept(r -> results.put(n.id(), r));
        }
        CompletableFuture.allOf(futures.values().toArray(CompletableFuture[]::new)).join();
        return results;
    }
}
```

上面的简化 DAG 执行器展示了依赖调度和失败传播；生产实现需要考虑节点持久化、超时、重试、幂等、并发控制、取消和动态子图。注意 DAG 中节点的副作用操作必须幂等，否则重试会导致重复执行；节点输出要保存为状态，便于后继节点读取和失败恢复。

## 二、任务队列与事件驱动

任务队列适合将工作流拆成异步任务并通过消息解耦。提交任务后写入队列表或消息队列，Worker 消费任务、执行、更新状态，失败任务进入重试队列或死信队列。队列的优势是削峰、解耦和横向扩展；挑战是任务顺序、重复消费、状态一致性和可观测性。对于 Agent 工作流，队列常用于长时任务、批量处理、外部事件回调和审批结果通知。需要保证消息消费幂等、失败可重试、死信可处理，并记录任务与消息的关联关系。

队列模式通常和状态机结合：队列负责传递事件和调度，状态机负责根据事件决定下一步。例如用户提交审批后发送“APPROVED”事件，状态机从等待审批迁移到执行阶段，再把新任务入队。不要仅依靠消息顺序来维护业务状态，消息可能重复、乱序或延迟；状态变更应基于当前状态和事件做幂等条件更新。

## 三、状态机与持久化执行

状态机适合有分支、循环、等待和人工介入的流程。每个步骤是一个状态，事件触发迁移，状态和上下文持久化到数据库。对于长时间运行的工作流，持久化执行框架（如 Temporal 这类思路）把工作流代码写成普通 Java 方法，通过事件溯源记录每一步决策和 Activity 结果，进程崩溃后可以重放工作流代码并从上次完成点继续，而不必重新执行已完成的 Activity。工作流代码本身要求确定性：不能直接使用随机数、系统时间、线程和外部 IO 来决定流程，这些都应封装为 Activity 或注入的确定性结果。

在 Java 中，如果没有引入专门的持久化执行框架，也可以自建简化版：把每个步骤定义成 Activity，记录输入、输出、尝试次数和状态；工作流状态表保存当前步骤、上下文和版本；调度器扫描可执行任务并推进；步骤执行幂等；恢复时根据状态继续而不是从头开始。自建方案灵活、依赖少，但需要自己处理并发、锁、重试、超时、版本升级和可观测性，复杂度不低。对于核心长流程，评估成熟框架或云服务往往比自建更稳妥。

```java
public record WorkflowState(
    String workflowId,
    String step,
    int attempt,
    String status,
    String contextJson,
    int version,
    long nextRunAtMillis
) {}

public class StepWorker {
    private final WorkflowRepository repository;
    private final StepHandler handler;

    public StepWorker(WorkflowRepository repository, StepHandler handler) {
        this.repository = repository;
        this.handler = handler;
    }

    public void pollAndRun() {
        for (WorkflowState state : repository.findRunnable(System.currentTimeMillis(), 20)) {
            // 乐观锁抢占，保证同一 workflow 只有一个 worker 推进
            if (!repository.tryClaim(state.workflowId(), state.version())) continue;
            try {
                StepResult result = handler.handle(state.step(), state.contextJson());
                if (result.nextStep() == null) {
                    repository.finish(state.workflowId(), result.contextJson());
                } else {
                    repository.advance(state.workflowId(), result.nextStep(), result.contextJson());
                }
            } catch (RetryableException ex) {
                repository.scheduleRetry(state.workflowId(), state.step(), state.attempt() + 1,
                    backoffMillis(state.attempt()));
            } catch (Exception ex) {
                repository.fail(state.workflowId(), state.step(), ex.getClass().getSimpleName());
            }
        }
    }

    private long backoffMillis(int attempt) {
        return Math.min(60_000L, 500L * (1L << Math.min(attempt, 7)));
    }

    public interface WorkflowRepository {
        java.util.List<WorkflowState> findRunnable(long now, int limit);
        boolean tryClaim(String workflowId, int expectedVersion);
        void advance(String workflowId, String nextStep, String contextJson);
        void finish(String workflowId, String contextJson);
        void scheduleRetry(String workflowId, String step, int attempt, long delayMs);
        void fail(String workflowId, String step, String errorCode);
    }
    public interface StepHandler { StepResult handle(String step, String contextJson) throws Exception; }
    public record StepResult(String nextStep, String contextJson) {}
    public static class RetryableException extends RuntimeException {}
}
```

这段代码展示了自建状态机工作流的核心：可运行任务扫描、乐观锁抢占、步骤执行、成功推进、可重试错误退避、不可重试失败。实际项目还要处理步骤超时、租约续期、死信、人工干预、版本升级和指标监控。工作流代码和步骤实现要版本化，避免发布新版本后旧实例的状态无法继续。

## 四、选型与生产实践

选型时先看流程复杂度和可靠性要求。简单的固定依赖批处理可以用 DAG 或任务队列加数据库状态；有审批、等待、循环和人工介入的流程适合状态机；长时运行、跨服务、需要强恢复保证的核心流程适合持久化执行框架。不要一开始就引入最重的编排系统，也不要低估长流程的故障恢复成本。对于 Agent 工作流，控制流尽量显式化，模型只负责需要判断的节点，不要把整个流程交给模型自由发挥；每个 Activity 设置超时、重试和幂等；状态和结果持久化，支持查询、取消和人工修正。

生产实践建议：第一，所有步骤有唯一 ID 和幂等键；第二，关键状态迁移用条件更新或乐观锁；第三，失败分类，区分可重试、不可重试和需要人工；第四，设置工作流总超时和最大步骤数；第五，记录完整轨迹和指标；第六，支持灰度发布和版本兼容；第七，提供可视化进度和人工干预入口；第八，定期演练节点失败、进程重启和队列积压。面试中回答工作流编排，要能对比 DAG、队列、状态机和持久化执行的优缺点，说明幂等、恢复、超时和可观测性设计，并强调控制流与模型决策的边界。

## 五、Agent 工作流的特殊考虑

普通业务工作流通常步骤确定，而 Agent 工作流往往在节点内部包含模型决策和工具调用，具有不确定性。因此编排层要把“确定性控制流”和“非确定性执行”分开：编排层负责状态、依赖、超时、重试和审批；节点内部才由模型决定调用哪些工具、生成什么内容。节点应该返回结构化结果和状态码，而不是让模型直接修改全局工作流状态。对于模型可能失败或输出不合规的节点，要设计校验、重试和降级路径；对于会产生副作用的节点，要使用幂等键并在执行前检查前置状态。编排层还需要限制单个工作流的总步数、总耗时、总 Token 和总成本，防止模型陷入循环。

可观测性方面，工作流的每个节点都应有独立的任务 ID、日志和 span，并能关联到 traceId 与业务单据。运营和客服需要看到任务当前状态、失败原因、下一步动作和人工介入入口，而不是只看到一个“处理中”。当工作流发布新版本时，已经在途的实例可能仍按旧步骤结构运行，因此要保证步骤名称和数据结构向后兼容，或者按版本隔离执行器。只有把这些细节纳入设计，工作流编排才能真正支撑复杂 Agent 业务。

## 参考来源

- [Temporal Documentation](https://docs.temporal.io/)
- [Apache Airflow Documentation](https://airflow.apache.org/docs/)
- [LangGraph Documentation](https://langchain-ai.github.io/langgraph/)
- [Spring Statemachine Documentation](https://docs.spring.io/spring-statemachine/docs/current/reference/)
