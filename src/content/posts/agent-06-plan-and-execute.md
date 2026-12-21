---
title: "Plan-and-Execute 与任务分解：含 Plan 模式"
published: 2026-02-20
description: "对比 ReAct 与 Plan-and-Execute，讲清任务分解、计划校验与动态重规划。"
tags: [Agent]
category: "Agent"
draft: false
---

当任务步骤较多、流程相对明确时，让模型在每一步都重新思考下一步，容易导致路径发散、重复调用和成本不可控。Plan-and-Execute 范式先让规划器把目标拆成步骤清单，再由执行器逐步完成，必要时根据执行结果重规划。很多编码助手和 Agent 产品还提供 Plan 模式：先只读调研并输出可审阅的计划，用户确认后再执行修改。本文讨论任务分解的方法、计划的数据结构、执行与重规划机制、Plan 模式的设计，以及如何避免“计划很漂亮但执行跑偏”。

## 一、Plan-and-Execute 的基本结构

Plan-and-Execute 通常包含规划器（Planner）、执行器（Executor）和可选的评审器（Critic/Replaner）。规划器接收用户目标和上下文，输出有序步骤列表，每一步包含目标、输入、依赖、可用工具和验收标准；执行器按依赖顺序执行步骤，把每步结果保存为状态；当某步失败或发现新信息时，触发重规划或人工介入；全部步骤完成后，由汇总器生成最终回复。与 ReAct 相比，Plan-and-Execute 的计划可以提前展示、校验、缓存和并行执行，适合步骤多、需要进度可见和人工确认的任务。

| 阶段 | 输入 | 输出 | 关键风险 |
| --- | --- | --- | --- |
| 规划 | 用户目标、上下文、工具 | 步骤清单与依赖 | 计划遗漏、过度细化 |
| 校验 | 步骤清单 | 合法计划或错误 | 工具不存在、循环依赖 |
| 执行 | 当前步骤、状态 | 步骤结果 | 超时、失败、副作用 |
| 重规划 | 失败信息、新观察 | 更新计划 | 频繁重规划、目标漂移 |
| 汇总 | 所有步骤结果 | 最终答复 | 信息遗漏、格式不一致 |

## 二、任务分解的原则

任务分解不是越细越好。步骤太粗，执行器难以判断如何完成；步骤太细，计划冗长、Token 成本高、执行轮次多。好的步骤应该具备几个特征：目标明确且可验证、依赖关系清晰、输入输出可描述、所需工具在可用范围内、单步失败可以定位和重试。例如“生成月度运营报告”可以拆成：明确报告范围与指标口径、查询订单与用户数据、计算核心指标、生成图表、撰写结论、校验数据一致性。每一步都有清晰的输入输出，部分只读步骤可以并行。

分解时还要考虑业务约束：哪些步骤只读、哪些有写副作用、哪些需要用户确认、哪些可以缓存或复用、哪些必须串行。对于有副作用的步骤，计划中应标注风险等级和审批要求；对于依赖外部数据源的步骤，应明确超时和失败降级。计划中不要包含模型无法执行或工具不支持的步骤，例如“联系财务确认”如果没有对应工具和人工流程，就应标记为需要人工处理。

## 三、计划的数据结构与校验

计划应该使用结构化格式，而不是纯自然语言段落，方便程序校验、展示和恢复。一个计划可以包含任务 ID、标题、目标、依赖列表、建议工具、风险等级、验收标准和状态。生成计划后，应用要做合法性校验：依赖是否存在循环、步骤是否引用了不存在的工具、是否超过最大步骤数、是否包含未授权操作、是否缺少验收标准。校验失败的常见原因是模型遗漏依赖或把多个动作塞进一步，可以通过更清晰的 Schema 和示例来改善，并在代码层拦截明显非法计划。

```java
import java.util.List;

public record PlanStep(
    String id,
    String title,
    String goal,
    List<String> dependsOn,
    List<String> suggestedTools,
    RiskLevel risk,
    String acceptanceCriteria,
    StepStatus status
) {
    public enum RiskLevel { READ_ONLY, LOW_WRITE, HIGH_WRITE }
    public enum StepStatus { PENDING, RUNNING, DONE, FAILED, NEED_APPROVAL }
}

public record Plan(String goal, List<PlanStep> steps) {
    public void validate() {
        if (steps == null || steps.isEmpty() || steps.size() > 20) {
            throw new IllegalArgumentException("plan steps must be between 1 and 20");
        }
        var ids = steps.stream().map(PlanStep::id).collect(java.util.stream.Collectors.toSet());
        if (ids.size() != steps.size()) {
            throw new IllegalArgumentException("duplicate step id");
        }
        for (PlanStep step : steps) {
            for (String dep : step.dependsOn()) {
                if (!ids.contains(dep)) {
                    throw new IllegalArgumentException("unknown dependency: " + dep);
                }
            }
        }
        checkCycle(steps);
    }

    private void checkCycle(List<PlanStep> steps) {
        var byId = new java.util.HashMap<String, PlanStep>();
        steps.forEach(s -> byId.put(s.id(), s));
        var visiting = new java.util.HashSet<String>();
        var visited = new java.util.HashSet<String>();
        for (PlanStep step : steps) {
            if (hasCycle(step.id(), byId, visiting, visited)) {
                throw new IllegalArgumentException("plan contains a dependency cycle");
            }
        }
    }

    private boolean hasCycle(String id, java.util.Map<String, PlanStep> byId,
                             java.util.Set<String> visiting, java.util.Set<String> visited) {
        if (visited.contains(id)) return false;
        if (!visiting.add(id)) return true;
        for (String dep : byId.get(id).dependsOn()) {
            if (hasCycle(dep, byId, visiting, visited)) return true;
        }
        visiting.remove(id);
        visited.add(id);
        return false;
    }
}
```

上面的代码展示了计划校验的基本内容：步骤数量限制、ID 唯一、依赖存在、无循环依赖。实际系统还应校验工具白名单、权限、风险等级和预算。对于高风险步骤，计划生成后应强制进入待审批状态，而不是由执行器直接执行。

## 四、执行器与重规划

执行器根据依赖关系选择可执行步骤，例如拓扑排序或按状态扫描；可以并行执行没有依赖的只读步骤，写操作和存在依赖的步骤串行执行。每步执行时要记录开始时间、结束时间、输入摘要、输出摘要、状态和错误信息，并持久化到数据库或状态存储中，这样任务中断后可以恢复。步骤失败时，先判断是可重试错误还是业务错误：网络超时、限流可以有限重试；参数错误、权限不足、数据不存在通常需要修正计划或向用户询问，而不是盲目重试。

重规划不是每次失败都重新生成整个计划。可以在计划中保留进度，只让规划器针对失败步骤生成替代步骤或补充依赖；重规划次数要有上限，并且新计划必须重新校验和保留已完成步骤的结果。对于目标模糊或缺少关键信息的情况，规划器应先输出澄清问题或假设，而不是编造前置条件。重规划后如果发现与用户原始目标偏离，应暂停并请求确认。

```java
public class PlanExecutor {
    private final StepRunner runner;
    private final Planner planner;
    private final int maxReplans;

    public PlanExecutor(StepRunner runner, Planner planner, int maxReplans) {
        this.runner = runner;
        this.planner = planner;
        this.maxReplans = maxReplans;
    }

    public Plan execute(Plan plan) {
        plan.validate();
        int replans = 0;
        while (true) {
            PlanStep next = plan.steps().stream()
                .filter(s -> s.status() == PlanStep.StepStatus.PENDING)
                .filter(s -> dependenciesDone(plan, s))
                .findFirst()
                .orElse(null);
            if (next == null) return plan;
            if (next.risk() == PlanStep.RiskLevel.HIGH_WRITE) {
                return plan; // 交给上层审批与恢复流程
            }
            StepResult result = runner.run(next);
            plan = markStep(plan, next.id(), result);
            if (result.failed()) {
                if (replans >= maxReplans) throw new IllegalStateException("too many replans");
                plan = planner.replan(plan, next.id(), result.errorSummary());
                plan.validate();
                replans++;
            }
        }
    }

    private boolean dependenciesDone(Plan plan, PlanStep step) {
        return step.dependsOn().stream().allMatch(id -> plan.steps().stream()
            .anyMatch(s -> s.id().equals(id) && s.status() == PlanStep.StepStatus.DONE));
    }

    private Plan markStep(Plan plan, String stepId, StepResult result) {
        var updated = plan.steps().stream().map(s -> s.id().equals(stepId)
            ? new PlanStep(s.id(), s.title(), s.goal(), s.dependsOn(), s.suggestedTools(), s.risk(),
                s.acceptanceCriteria(), result.failed() ? PlanStep.StepStatus.FAILED : PlanStep.StepStatus.DONE)
            : s).toList();
        return new Plan(plan.goal(), updated);
    }

    public interface StepRunner { StepResult run(PlanStep step); }
    public interface Planner { Plan replan(Plan plan, String failedStepId, String error); }
    public record StepResult(boolean failed, String errorSummary, String outputSummary) {}
}
```

这是简化示意，实际执行器还要支持并行、超时、重试、人工审批、持久化和恢复。但核心思想是：计划是结构化状态，执行是状态迁移，失败可以局部重规划，而不是每次从零开始，从而降低延迟和成本。

## 五、Plan 模式：先审阅再执行

Plan 模式常见于编码 Agent 和复杂任务助手：模型在第一阶段只做只读调研，理解代码库或业务数据，输出实施计划、影响范围、风险和验证步骤；用户确认或修改计划后，再进入执行阶段。Plan 模式的价值在于把高成本、不可逆的操作放在人工确认之后，减少模型误解目标或大范围修改带来的风险。

实现 Plan 模式时，需要区分只读工具和写工具，规划阶段只能使用只读工具或禁用写工具；计划输出应包含修改文件、关键步骤、回滚方式和测试计划；执行阶段严格按照已批准计划进行，偏离计划时需要重新请求确认。Plan 模式不是“多写一段计划文字”，而是权限、状态和交互流程的设计。

| 模式 | 可用工具 | 输出 | 是否修改系统 |
| --- | --- | --- | --- |
| Plan 阶段 | 只读检索、分析 | 计划、风险、验证步骤 | 否 |
| 审批阶段 | 无 | 用户确认/修改/拒绝 | 否 |
| Execute 阶段 | 计划允许的读写工具 | 执行结果、变更摘要 | 是 |
| 复盘阶段 | 测试、校验工具 | 验证结果、遗留问题 | 视情况 |

## 六、常见问题与面试要点

常见问题包括：计划粒度过细导致 Token 浪费；依赖关系遗漏导致执行顺序错误；重规划过于频繁导致目标漂移；计划没有验收标准，执行器不知道是否完成；写操作未审批；长任务状态未持久化，中断后无法恢复。解决方式是限制步骤数、结构化校验、局部重规划、验收标准、权限分级和检查点持久化。面试中回答 Plan-and-Execute，要能对比 ReAct，说明计划结构、校验、执行与重规划，以及 Plan 模式的价值和实现要点，并结合任务分解举例，展示系统设计能力、对生产风险的把控以及可恢复执行的设计意识。

## 参考来源

- [LangChain Documentation: Plan-and-Execute Agents](https://python.langchain.com/docs/modules/agents/agent_types/plan_and_execute/)
- [OpenAI API Documentation: Function Calling](https://platform.openai.com/docs/guides/function-calling)
- [Anthropic API Documentation: Tool Use](https://docs.anthropic.com/en/docs/build-with-claude/tool-use/overview)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
