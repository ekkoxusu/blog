---
title: "长任务 / 后台 Agent 与定时任务"
published: 2026-08-27
description: "设计长时运行 Agent 的任务拆分、检查点、定时调度与失败恢复机制。"
tags: [Agent]
category: "Agent"
draft: false
---

很多有价值的 Agent 任务不是几秒钟能完成的：监控一批工单并持续跟进、每天生成运营日报、定时巡检系统并汇总异常、长时间调研并撰写报告、等待外部审批后再继续执行。这类任务可能运行数分钟、数小时甚至数天，跨越多次用户交互和系统重启。把它们塞进一个 HTTP 请求或一个 `while` 循环里，既不现实也不可靠。后台 Agent 需要像分布式任务系统一样设计：任务调度、状态持久化、检查点、租约、超时重试、进度通知、取消和配额。本文讨论长任务和后台 Agent 的核心设计。

## 一、长任务的特点与拆分

长任务通常有三个特点：耗时长、步骤多、外部依赖多。耗时长意味着不能占用请求线程，也不能依赖单个进程一直存活；步骤多意味着要保存中间状态，支持中断恢复；外部依赖多意味着任何一步都可能失败或等待，需要重试、超时和人工介入。设计的第一步是把长任务拆成可管理的阶段和步骤，每个步骤有明确输入、输出、超时和状态。对于特别长的任务，可以分成多个子任务，由主任务协调，子任务独立持久化和重试。

| 任务类型 | 触发方式 | 执行周期 | 关键设计 |
| --- | --- | --- | --- |
| 交互式长任务 | 用户提交 | 分钟到小时 | 后台执行、进度查询、取消 |
| 定时巡检 | 调度器 | 分钟/小时/天 | 幂等、去重、错过补偿 |
| 事件驱动跟进 | 消息/回调 | 不确定 | 事件关联、超时提醒 |
| 批量处理 | 手动/调度 | 小时到天 | 分片、并发控制、断点续跑 |
| 持续监控 | 常驻或周期 | 持续 | 状态快照、告警抑制、成本控制 |

## 二、调度与租约

后台 Agent 的调度可以由数据库轮询、消息队列延迟消息、调度框架或分布式任务平台承担。简单场景可以用 Spring 的 `@Scheduled` 加数据库任务表：定时扫描到期任务，使用乐观锁或租约抢占，执行并更新状态。多实例部署时，必须保证同一任务不会被多个实例同时执行，常见方式包括数据库行锁、`SELECT ... FOR UPDATE SKIP LOCKED`、租约（lease）加过期时间、或使用成熟的调度框架。租约需要定期续期，实例宕机后租约过期，任务可被其他实例接管；续期失败时当前实例应停止执行。

定时任务尤其要注意幂等和去重。调度器可能因为重启、时钟漂移或重试而重复触发同一时间点的任务，因此任务应有业务唯一键，例如业务日期加任务类型，执行前检查是否已成功；失败重试也要区分可重试和不可重试。对于 cron 表达式，要明确时区、夏令时和节假日规则，避免在业务低峰或高峰意外触发。调度任务还应支持手动补跑、暂停和跳过某次执行，允许运维干预。

```java
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class ScheduledAgentDispatcher {
    private final TaskRepository repository;
    private final TaskQueue queue;

    public ScheduledAgentDispatcher(TaskRepository repository, TaskQueue queue) {
        this.repository = repository;
        this.queue = queue;
    }

    // 每分钟扫描到期任务；多实例下由数据库原子更新保证只派发一次
    @Scheduled(fixedDelay = 60_000L, initialDelay = 10_000L)
    public void dispatchDueTasks() {
        long now = System.currentTimeMillis();
        for (ScheduledTask task : repository.findDue(now, 100)) {
            if (repository.tryMarkDispatched(task.taskId(), now)) {
                queue.enqueue(task);
            }
        }
    }

    // 补偿检查：扫描租约过期、长时间无进展的任务
    @Scheduled(fixedDelay = 30_000L)
    public void recoverStaleTasks() {
        repository.staleTasks(System.currentTimeMillis() - 120_000L, 50)
            .forEach(task -> {
                if (repository.tryReclaim(task.taskId())) {
                    queue.enqueue(task);
                }
            });
    }

    public record ScheduledTask(String taskId, String ownerId, String payload, long runAtMillis) {}
    public interface TaskRepository {
        java.util.List<ScheduledTask> findDue(long now, int limit);
        boolean tryMarkDispatched(String taskId, long now);
        java.util.List<ScheduledTask> staleTasks(long threshold, int limit);
        boolean tryReclaim(String taskId);
    }
    public interface TaskQueue { void enqueue(ScheduledTask task); }
}
```

上面的代码展示了定时扫描、抢占和过期任务回收；实际实现要注意时钟漂移、任务积压、并发度、失败次数上限和告警。使用 `SKIP LOCKED` 或原子状态更新比先查后改更安全，避免多实例竞争。

## 三、检查点与恢复

长任务执行过程中要定期保存检查点，检查点包含当前阶段、已完成步骤、关键中间结果、工具调用记录、待审批信息、Token 消耗和下次执行时间。恢复时从检查点继续，而不是从头开始。检查点写入要幂等且避免过大，可以把大结果写入对象存储并在检查点保存引用。对于会修改外部状态的操作，执行前记录意图、执行后记录结果，并使用幂等键，防止恢复时重复执行。

后台 Agent 还需要心跳和进度上报。前端或用户可以通过任务 ID 查询进度、当前步骤、预计剩余时间和最近错误。对于长时间没有进展的任务，系统应检测并告警或重新调度；对于需要用户输入的任务，任务进入等待状态并通知用户，而不是一直占用执行资源。取消请求要能传播到当前步骤，保存取消原因和已有结果。

## 四、失败处理与通知

后台任务失败是常态，要有明确的失败分类和处置策略。瞬时错误可重试并退避，业务错误可以标记失败并通知用户，需要人工决策的错误进入等待人工状态，系统错误触发告警和补偿。重试次数和总时长要有上限，超过后进入死信队列或人工处理列表。通知渠道可以是站内信、邮件、企业 IM 或 webhook，通知内容包含任务 ID、结果摘要、失败原因和下一步操作入口，避免只发“任务失败”让用户无从下手。

对于需要在特定时间执行的任务，要处理错过执行的情况：例如系统停机期间到达的定时任务，恢复后是立即补跑、跳过还是合并执行，需要根据业务语义决定。补跑时要注意幂等和下游压力，必要时错峰或限速。对于持续监控类 Agent，应注意告警抑制和状态去重，避免同一个异常每小时重复通知，或者模型每次巡检都生成大量重复内容。

## 五、成本与安全控制

后台 Agent 可能在用户不在场时持续消耗 Token 和工具资源，因此成本控制尤为重要。要为任务设置单次预算、每日预算和最大步数，超限时暂停任务、降级模型或通知用户。调度频率和并发数要按租户和业务设置配额，避免某个任务或租户占满资源。对于长时间运行的 Agent，模型输出和工具结果会不断累积，必须做好上下文裁剪和摘要，否则成本会随运行时间线性甚至超线性增长。

安全方面，后台任务可能具有写权限，应遵循最小权限和审批原则；任务的创建、修改、暂停、取消和手动触发都要有权限控制和审计日志；定时任务使用的凭据要安全存储和轮换；任务输出和日志中的敏感信息要脱敏。对于跨租户调度，必须确保任务只能访问所属租户的数据和工具。

## 六、长任务的可观测与运营

后台任务不能只存在于代码和日志里，还需要面向运营和用户的可视化。任务列表应展示任务类型、状态、当前步骤、开始时间、最近心跳、进度、失败原因、重试次数和操作入口；任务详情应展示每一步的耗时、输出摘要和错误信息。对于批量任务，要有汇总视图，例如成功、失败、进行中和待处理数量，支持按业务键搜索和批量取消。运营人员需要能够手动重试失败任务、暂停某个调度规则、调整并发配额，而且这些操作都要记录审计日志。

监控告警要区分任务延迟、失败率、积压量、租约过期、调度器停止和成本异常。比如定时任务超过预期时间没有开始、任务队列长度持续增长、同一任务反复重试、或者某个租户的日成本突然翻倍，都应触发告警。告警要能关联到具体任务和日志，避免值班人员只看到一条“后台任务异常”却无从下手。定期复盘长任务的失败原因和耗时分布，优化拆分粒度和超时，才能让后台 Agent 越跑越稳。

## 七、面试要点小结

面试中回答长任务与后台 Agent，要能讲清为什么要异步化、任务拆分、调度与租约、检查点与恢复、幂等与失败分类、进度通知、配额和成本控制。能结合 `@Scheduled` 与数据库任务表说明多实例去重和过期回收，并指出 cron 时区、错过补偿和告警抑制等生产细节，会说明你具备把后台任务做稳的经验。

## 参考来源

- [Spring Framework: Task Execution and Scheduling](https://docs.spring.io/spring-framework/reference/integration/scheduling.html)
- [Quartz Scheduler Documentation](https://www.quartz-scheduler.org/documentation/)
- [Temporal Documentation](https://docs.temporal.io/)
- [Kubernetes Documentation: CronJob](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/)
