---
title: "多 Agent 协作：Supervisor、Swarm、角色分工与辩论"
published: 2026-08-19
description: "比较 Supervisor、Swarm 等协作拓扑，给出角色分工和通信协议设计。"
tags: [Agent]
category: "Agent"
draft: false
---

单 Agent 已经可以完成很多任务，但随着任务复杂度上升，一个 Agent 同时承担调研、规划、编码、评审、执行和汇总，容易出现上下文过长、职责混杂、工具过多和注意力分散。多 Agent 协作的思路是把任务分给多个具有不同角色、工具和提示词的 Agent，让它们分工、通信、评审和汇总。常见模式包括 Supervisor（主管调度）、Swarm（专家交接）、流水线（Pipeline）、辩论（Debate）和黑板（Blackboard）。多 Agent 可以提升复杂任务的可控性和可解释性，但也会显著增加调用成本、延迟、状态管理和调试难度。本文比较几种协作拓扑，讨论角色分工、通信协议和工程落地。

## 一、常见协作拓扑

Supervisor 模式由一个主管 Agent 负责理解目标、拆分任务、选择专家、汇总结果，专家 Agent 各自拥有领域工具和知识，完成后把结果交回主管。主管通常不直接执行业务工具，而是做路由和结果整合。Swarm 模式更去中心化，Agent 之间通过交接（handoff）把控制权传给下一个最合适的 Agent，没有固定主管；每个 Agent 可以在完成任务后把任务交给另一个 Agent。Pipeline 模式把任务按固定顺序交给多个 Agent，例如调研 -> 起草 -> 审核 -> 格式化。Debate 模式让多个 Agent 从不同角度提出观点并互相质疑，再由裁判汇总。Blackboard 模式共享一个状态板，各 Agent 按需读写并贡献结果。

```text
Supervisor:
        ┌────────────┐
        │ Supervisor │<----> 用户
        └────┬───┬───┘
      ┌──────┘   └──────┐
 ┌────▼───┐        ┌────▼───┐
 │ 检索员 │        │ 审核员 │
 └────────┘        └────────┘

Swarm:
  用户 -> 分诊 Agent ->(handoff)-> 技术 Agent ->(handoff)-> 审核 Agent -> 用户
```

| 拓扑 | 控制方式 | 优点 | 缺点 | 适用场景 |
| --- | --- | --- | --- | --- |
| Supervisor | 中心调度 | 可控、易观测 | 主管上下文和单点压力 | 多领域任务、企业助手 |
| Swarm | 专家交接 | 灵活、去中心化 | 路径难追踪、可能乒乓 | 客服分流、专家协作 |
| Pipeline | 固定顺序 | 稳定、易测试 | 不灵活 | 文档处理、内容审核 |
| Debate | 多视角辩论 | 提升论证质量 | 成本高、可能争论不止 | 方案评审、复杂判断 |
| Blackboard | 共享状态 | 松耦合、可扩展 | 并发与一致性复杂 | 研究、长任务协作 |

## 二、角色分工与通信协议

多 Agent 设计的第一步是角色边界。每个 Agent 应有明确的职责、工具集、输入输出格式和不可做的事情。角色不要按“人格”随意命名，而应按业务能力和权限划分，例如“订单查询 Agent”“政策检索 Agent”“退款审核 Agent”“报告生成 Agent”。每个 Agent 的工具应最小化，避免所有 Agent 共享全部工具；高风险工具只给有审批流程的 Agent。角色之间通过结构化消息通信，消息包含发送方、接收方、任务 ID、消息类型、输入、输出、证据、置信度、下一步建议和错误信息，而不是自由文本闲聊。

Supervisor 的提示词应要求它先判断任务需要哪些专家，按依赖顺序调用或并行调用，检查专家结果是否满足验收标准，必要时要求补充或换专家。为了避免主管无限循环，需要设置最大调用次数、总超时、预算和重复任务检测。专家 Agent 应只处理分配给自己的子任务，返回结构化结果，不越权执行其他专家的工作。Swarm 的交接要明确触发条件和目标 Agent，避免两个 Agent 来回推诿；可以记录交接历史并设置最大交接次数。

```java
import java.util.List;
import java.util.Map;

public class SupervisorAgent {
    public record SubTask(String id, String agent, String instruction, List<String> dependsOn) {}
    public record AgentResult(String taskId, boolean success, String output, String evidence, String error) {}

    private final Planner planner;
    private final Map<String, WorkerAgent> workers;
    private final int maxSteps;

    public SupervisorAgent(Planner planner, Map<String, WorkerAgent> workers, int maxSteps) {
        this.planner = planner;
        this.workers = workers;
        this.maxSteps = maxSteps;
    }

    public String solve(String goal) {
        List<SubTask> tasks = planner.plan(goal, workers.keySet());
        var completed = new java.util.LinkedHashMap<String, AgentResult>();
        int steps = 0;
        while (completed.size() < tasks.size() && steps < maxSteps) {
            SubTask next = tasks.stream()
                .filter(t -> !completed.containsKey(t.id()))
                .filter(t -> completed.keySet().containsAll(t.dependsOn()))
                .findFirst()
                .orElse(null);
            if (next == null) return "计划存在无法满足的依赖，请人工检查。";
            WorkerAgent worker = workers.get(next.agent());
            if (worker == null) {
                completed.put(next.id(), new AgentResult(next.id(), false, "", "", "unknown agent"));
                continue;
            }
            AgentResult result = worker.run(goal, next.instruction(), completed);
            completed.put(next.id(), result);
            steps++;
            if (!result.success()) {
                // 可由规划器决定重试、换 Agent 或终止；这里简单返回失败摘要
                return "子任务失败：" + next.id() + "，原因：" + result.error();
            }
        }
        return planner.summarize(goal, completed.values());
    }

    public interface Planner {
        List<SubTask> plan(String goal, java.util.Set<String> availableAgents);
        String summarize(String goal, java.util.Collection<AgentResult> results);
    }
    public interface WorkerAgent {
        AgentResult run(String goal, String instruction, Map<String, AgentResult> priorResults);
    }
}
```

上面的 Supervisor 骨架展示了计划、依赖检查、专家调用、失败处理和汇总。实际实现中，规划器可以由模型生成结构化计划并校验，专家结果应保存到共享状态，Supervisor 往往还需要根据中间结果动态调整计划。专家调用可以有并行分支，但共享状态和写操作要加锁或串行化。Supervisor 自身也要有预算和循环保护，不能因为专家反复失败而无限重试。

## 三、Swarm 与交接

Swarm 适合请求分流和专家转交，例如客服入口先由分诊 Agent 判断问题类型，再交接给订单、退款或技术 Agent；每个专家可以在解决后结束，或把问题交给更合适的专家。交接消息应包含交接原因、已完成工作、待办事项、上下文摘要和用户信息，避免接收方重复提问。为了防止乒乓，交接历史要记录已访问过的 Agent 和次数，超过阈值时强制由主管或人工处理。Swarm 的一个风险是责任不清：用户的问题在多个 Agent 间转来转去却没有结论，所以每次交接都要对用户可见或可追踪。

Debate 模式适合需要多角度评估的任务，例如方案评审、风险判断、代码审查。可以让支持方、反对方和裁判 Agent 分别发言，限制轮数并要求每轮给出证据和结论；裁判根据规则汇总，而不是简单取多数。Debate 成本高，不适合高频简单任务，且要防止模型互相迎合或陷入循环。Blackboard 模式适合长任务和多人协作，需要设计状态结构、版本、并发控制和任务认领机制，否则容易出现重复工作和状态冲突。

## 四、共享状态与工程化

多 Agent 共享状态通常需要持久化：任务目标、子任务、Agent 分配、消息历史、专家结果、证据、审批状态和预算。可以使用数据库表、状态机或工作流引擎管理。共享状态要区分只追加的事件日志和可变的任务快照，事件日志用于审计和回放，快照用于快速读取当前状态。并发访问时使用乐观锁或租约，避免多个 Agent 同时修改同一条任务。Agent 的中间结果应带来源和置信度，Supervisor 汇总时能追溯证据。

工程化方面，第一，所有 Agent 调用统一记录 traceId、Agent 名称、输入输出摘要、Token、耗时和状态；第二，Agent 之间的消息使用 Schema 校验，避免自由文本解析失败；第三，为大模型调用和工具调用设置统一预算，按任务和 Agent 统计成本；第四，支持人工介入和任务中断，能够暂停或接管某个 Agent；第五，提供可视化的任务图，展示每个 Agent 的状态和依赖；第六，做失败注入测试，验证某个 Agent 超时或返回错误时系统的降级和恢复。

## 五、什么时候不要用多 Agent

多 Agent 不是越复杂越好。如果单 Agent 加几个清晰工具就能稳定完成任务，强行拆成多个 Agent 只会增加调用次数、延迟、成本和调试难度。以下情况更适合单 Agent：任务短、工具少、上下文不长、对延迟敏感、团队缺乏多 Agent 运维经验。多 Agent 适合任务确实存在清晰的专业分工、需要不同权限边界、需要独立评审或辩论、或者单 Agent 上下文和工具已经难以承载的场景。拆分的依据应是职责、权限和上下文边界，而不是为了追概念或堆砌架构。

| 判断维度 | 倾向单 Agent | 倾向多 Agent |
| --- | --- | --- |
| 任务复杂度 | 低到中 | 高、跨领域 |
| 工具数量 | 少而集中 | 多、权限不同 |
| 延迟要求 | 高 | 可接受较长耗时 |
| 评审需求 | 不需要 | 需要独立评审/辩论 |
| 团队能力 | 初期 | 有编排和观测经验 |

## 六、面试要点小结

面试中回答多 Agent 协作，要能比较 Supervisor、Swarm、Pipeline、Debate 和 Blackboard 的优缺点，讲清角色分工、结构化通信、共享状态、交接防循环、预算和可观测性。能说明什么时候不该用多 Agent，并结合 Supervisor 的 Java 骨架说明任务拆分、依赖执行和失败处理，会体现你对复杂系统设计的判断力以及成本与可靠性的平衡意识。

## 参考来源

- [LangGraph Documentation: Multi-agent](https://langchain-ai.github.io/langgraph/concepts/multi_agent/)
- [OpenAI API Documentation](https://platform.openai.com/docs/)
- [Anthropic API Documentation: Building effective agents](https://docs.anthropic.com/en/docs/build-with-claude/agent-design)
- [AutoGen Documentation](https://microsoft.github.io/autogen/)
