---
title: "Agent Loop、状态机、暂停恢复与 Human-in-the-loop"
published: 2026-03-11
description: "用状态机建模 Agent 生命周期，实现可持久化、可暂停恢复与人工介入的控制流。"
tags: [Agent]
category: "Agent"
draft: false
---

早期的 Agent Demo 往往是一个 `while` 循环：调用模型、如果有工具调用就执行、把结果塞回去、直到模型输出最终答案。这个循环在短任务里工作得很好，但一旦放到生产环境就会暴露很多问题：进程重启后任务状态丢失，用户想中途取消或修改指令没有办法，高风险操作没有人工确认，某一步失败后不知道从哪里继续，多个并发任务互相覆盖状态。要解决这些问题，需要把 Agent 从“循环”升级为“状态机 + 持久化 + 人机协作”。本文讨论 Agent Loop 的状态划分、检查点设计、暂停恢复和 Human-in-the-loop 的实现方式。

## 一、从循环到状态机

在状态机模型中，Agent 任务有一组明确的状态：待处理、规划中、执行中、等待工具结果、等待人工审批、等待用户输入、已完成、失败、已取消、已暂停。每次状态迁移都有触发事件：用户提交、模型返回、工具完成、超时、人工批准或拒绝、取消请求。状态和事件记录持久化到数据库，执行器根据当前状态选择下一步动作。这样，进程重启后可以从数据库恢复任务，用户可以暂停和恢复，高风险操作可以停在等待审批状态，运维也可以观察每个任务卡在哪个环节。

| 状态 | 含义 | 进入条件 | 离开事件 |
| --- | --- | --- | --- |
| CREATED | 任务已创建 | 用户提交 | 调度器开始执行 |
| PLANNING | 生成或更新计划 | 开始执行/重规划 | 计划生成完成 |
| RUNNING | 调用模型或执行步骤 | 计划步骤就绪 | 模型返回工具调用/最终答案 |
| WAITING_TOOL | 等待工具执行 | 工具调用已派发 | 工具结果/超时/失败 |
| WAITING_APPROVAL | 等待人工审批 | 高风险工具请求 | 批准/拒绝/超时 |
| PAUSED | 用户或系统暂停 | 暂停指令 | 恢复指令 |
| COMPLETED | 任务成功 | 最终答案生成 | 终态 |
| FAILED | 任务失败 | 不可恢复错误 | 终态/人工重试 |
| CANCELLED | 任务取消 | 用户取消 | 终态 |

状态机的好处是让控制流显式化、可测试、可持久化。实现时可以把状态迁移写成纯函数或状态表，把副作用封装在动作执行器中，避免把业务逻辑散落在回调里。状态迁移要校验合法性，例如已完成任务不能再次执行，等待审批的任务不能被普通调度器直接推进。

## 二、检查点与持久化

检查点是任务执行过程中保存的完整状态快照，用于暂停、恢复、重试和审计。检查点至少应包含：任务 ID、用户/租户 ID、原始目标和约束、消息历史或上下文摘要、计划与步骤状态、工具调用记录、待审批信息、Token 消耗、创建和更新时间、版本号。消息历史可能很大，可以保存完整消息或保存摘要加引用，但恢复时必须能还原足够上下文。对于含敏感信息的上下文，需要加密存储、访问控制和过期清理。

检查点写入要考虑并发和幂等：同一任务同一时刻只应有一个执行器推进，可以用数据库乐观锁版本号、任务锁或队列租约保证；状态迁移和工具调用记录应在同一事务或通过 outbox 模式保证一致，避免“工具执行成功但状态没保存”导致重复执行。对于写工具，必须使用幂等键，保证重试和恢复不会产生重复副作用。

```java
import java.time.Instant;
import java.util.List;
import java.util.Map;

public record AgentTask(
    String taskId,
    String tenantId,
    String userId,
    String goal,
    TaskState state,
    List<Message> messages,
    List<ToolInvocation> invocations,
    PendingApproval pendingApproval,
    long inputTokens,
    long outputTokens,
    int version,
    Instant createdAt,
    Instant updatedAt
) {
    public enum TaskState { CREATED, PLANNING, RUNNING, WAITING_TOOL, WAITING_APPROVAL, PAUSED, COMPLETED, FAILED, CANCELLED }

    public record Message(String role, String content, String toolCallId) {}
    public record ToolInvocation(String callId, String toolName, String argumentsJson, String status, String resultSummary) {}
    public record PendingApproval(String callId, String toolName, String argumentsJson, String reason, Instant expiresAt) {}

    public AgentTask transition(TaskState next, Instant now) {
        if (!allowed(state, next)) {
            throw new IllegalStateException("illegal transition: " + state + " -> " + next);
        }
        return new AgentTask(taskId, tenantId, userId, goal, next, messages, invocations,
            pendingApproval, inputTokens, outputTokens, version + 1, createdAt, now);
    }

    private boolean allowed(TaskState from, TaskState to) {
        if (from == TaskState.COMPLETED || from == TaskState.FAILED || from == TaskState.CANCELLED) return false;
        return switch (from) {
            case CREATED -> to == TaskState.PLANNING || to == TaskState.RUNNING || to == TaskState.CANCELLED;
            case PLANNING -> to == TaskState.RUNNING || to == TaskState.FAILED || to == TaskState.CANCELLED;
            case RUNNING -> to == TaskState.WAITING_TOOL || to == TaskState.WAITING_APPROVAL
                || to == TaskState.COMPLETED || to == TaskState.FAILED || to == TaskState.PAUSED || to == TaskState.CANCELLED;
            case WAITING_TOOL -> to == TaskState.RUNNING || to == TaskState.FAILED || to == TaskState.CANCELLED;
            case WAITING_APPROVAL -> to == TaskState.RUNNING || to == TaskState.FAILED || to == TaskState.CANCELLED;
            case PAUSED -> to == TaskState.RUNNING || to == TaskState.CANCELLED;
            default -> false;
        };
    }
}
```

上面的状态机是简化示意，实际项目中可能还需要 `WAITING_USER_INPUT`、`REPLANNING`、`RETRYING` 等状态。状态迁移使用版本号做乐观锁，更新时 `UPDATE ... WHERE task_id = ? AND version = ?`，防止多个执行器同时推进同一任务。任务恢复时读取最新检查点，根据状态决定是重新调用模型、重新派发工具还是等待审批结果，并记录恢复次数和恢复原因。

## 三、暂停、恢复与取消

暂停可以由用户触发，也可以由系统在预算超限、依赖故障或人工介入时触发。暂停不是简单地停止线程，而是让当前任务进入 `PAUSED` 状态并停止调度；如果正在执行工具，需要根据业务决定是等待当前工具完成还是发送取消信号。恢复时从检查点继续，注意幂等：如果暂停发生在工具执行后、结果保存前，恢复时可能重复执行工具，因此工具执行前要记录调用状态，执行后以幂等方式保存结果，恢复时先检查是否已有结果。

取消要传播到模型调用和工具执行，设置取消令牌或中断信号；对于不支持取消的外部调用，至少停止后续步骤并记录未完成状态。超时和租约也很重要，没有租约和状态回收机制，任务会长期悬挂并占用资源；长时间停留在 `RUNNING` 或 `WAITING_TOOL` 的任务需要被检测出来，置为失败或重新调度，避免任务永久悬挂。分布式部署时，调度器可以通过数据库状态和租约竞争任务，多个实例只允许一个获得执行权。

## 四、Human-in-the-loop 设计

Human-in-the-loop 不是简单弹一个确认框，而是要在正确的时机、把正确的信息交给正确的人，并能处理拒绝、修改、超时和审计。常见触发点包括：高风险写操作（退款、删除、对外发送、生产变更）、模型置信度低或规则校验不通过、涉及敏感数据、任务成本超过阈值、用户主动要求人工介入。审批请求应包含：谁请求、什么任务、准备执行什么工具、参数是什么、为什么需要审批、可能影响、超时时间和默认动作。

审批结果可能有多种：批准本次调用、拒绝并终止、拒绝并让 Agent 重新规划、修改参数后批准、转交其他人审批。Agent 状态机应支持这些分支，并记录审批人、时间和理由。审批超时不能默认批准高风险操作，通常默认拒绝或暂停等待。审批通过后，执行器要校验参数未被篡改，并在租约保护下使用幂等键执行；审批记录要进入审计日志，满足合规要求。

```java
public class ApprovalService {
    private final TaskRepository repository;

    public ApprovalService(TaskRepository repository) { this.repository = repository; }

    public void requestApproval(String taskId, String callId, String toolName, String args, String reason) {
        AgentTask task = repository.load(taskId);
        var approval = new AgentTask.PendingApproval(callId, toolName, args, reason,
            java.time.Instant.now().plusSeconds(600));
        AgentTask updated = new AgentTask(task.taskId(), task.tenantId(), task.userId(), task.goal(),
            AgentTask.TaskState.WAITING_APPROVAL, task.messages(), task.invocations(), approval,
            task.inputTokens(), task.outputTokens(), task.version(), task.createdAt(), java.time.Instant.now());
        repository.saveWithVersion(updated, task.version());
    }

    public void approve(String taskId, String approver, String note) {
        AgentTask task = repository.load(taskId);
        if (task.pendingApproval() == null) throw new IllegalStateException("no pending approval");
        AgentTask updated = new AgentTask(task.taskId(), task.tenantId(), task.userId(), task.goal(),
            AgentTask.TaskState.RUNNING, task.messages(), task.invocations(), null,
            task.inputTokens(), task.outputTokens(), task.version(), task.createdAt(), java.time.Instant.now());
        repository.saveWithVersion(updated, task.version());
        repository.audit(taskId, approver, "APPROVE", note);
    }
}
```

真实实现还需要权限校验、审批人角色、通知、分布式锁和幂等，但核心是把审批建模为状态迁移，而不是在业务流程中插入阻塞等待。

## 五、生产实践与面试要点

生产实践建议：第一，任务状态、消息、工具调用和审批全部持久化，支持重启恢复；第二，使用乐观锁或队列租约保证单执行器推进；第三，写操作幂等并记录调用状态；第四，审批超时默认拒绝，审批内容不可被后续篡改；第五，设置最大步数、最大耗时、最大 Token 和最大成本，超限进入失败或等待人工；第六，提供任务查询、暂停、恢复、取消和审批接口，前端展示进度；第七，接入可观测性，记录状态迁移、耗时、工具调用和失败原因，便于排查和审计。面试中回答 Agent Loop 与状态机，要能说明为什么简单的 while 循环不够，如何划分状态、持久化检查点、处理幂等与并发、设计审批和取消流程，并结合业务场景说明取舍，体现对可靠性、可恢复性和安全边界的理解。

## 参考来源

- [Anthropic API Documentation: Building effective agents](https://docs.anthropic.com/en/docs/build-with-claude/agent-design)
- [LangGraph Documentation](https://langchain-ai.github.io/langgraph/)
- [OpenAI API Documentation](https://platform.openai.com/docs/)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
