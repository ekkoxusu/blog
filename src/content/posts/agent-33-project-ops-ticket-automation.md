---
title: "实战：运维 / 工单自动化 Agent"
published: 2026-11-16
description: "实现运维工单分类、信息补全、审批与自动处置的 Agent 工作流及安全控制。"
tags: [Agent]
category: "Agent"
draft: false
---

运维和工单场景是 Agent 落地的高价值方向：大量工单需要分类、补充信息、查询知识库、匹配变更记录、判断影响范围、执行标准处置或转交人工。传统自动化依赖固定规则和脚本，面对描述不规范的工单、跨系统信息和多步排查时容易失效；Agent 可以理解自然语言、调用工具收集证据、结合运行手册给出建议，并在人工审批后执行低风险操作。但运维场景直接关联生产系统，安全边界必须非常清晰：默认只读，写操作必须审批、幂等、可回滚，所有动作全程审计。本文以工单自动化和常见运维处置为例，讨论完整的工作流设计和落地细节。

## 一、场景与目标

假设我们服务一个内部运维工单平台，工单来源包括监控告警、用户报障和自动化巡检。目标是：自动识别工单类型（如应用发布、数据库慢查询、缓存异常、网络抖动、权限申请、数据修复）；从工单描述和关联系统中补全服务名、环境、实例、时间范围等信息；检索运维手册和历史工单；对常见问题给出排查步骤或处置建议；对低风险且符合条件的问题，在人工审批后执行标准动作，例如重启测试环境实例、清理临时文件、调整限流阈值；对高风险、涉及核心生产系统或信息不足的工单及时转人工并生成清晰摘要。

| 工单类型 | Agent 可做 | 需要人工 | 禁止自动执行 |
| --- | --- | --- | --- |
| 信息咨询 | 检索手册、回答 | 信息不足时 | 无 |
| 发布/变更 | 检查变更窗口、列出风险 | 发布审批 | 直接发布生产 |
| 慢查询 | 查慢日志、执行计划建议 | 改索引/改 SQL 上线 | 直接改生产库 |
| 缓存异常 | 查监控、给出排查步骤 | 清缓存/重启 | 未审批清生产缓存 |
| 权限申请 | 校验申请信息 | 权限审批 | 直接授予权限 |
| 数据修复 | 生成修复方案和 SQL | 双人复核 | 直接执行修复 SQL |

## 二、工作流设计

工作流可以分为六个阶段：接收与分类、信息补全、证据收集、方案生成、审批与执行、验证与关闭。接收阶段对工单做去重、脱敏和分类，识别是否紧急和是否涉及生产；信息补全阶段从工单正文、附件、CMDB、监控和历史工单中提取服务、环境、实例、时间线和影响范围，缺失关键信息时向提单人或值班人追问；证据收集阶段调用只读工具查询日志、指标、变更记录、慢查询、配置和知识库；方案生成阶段结合运行手册和历史案例生成排查步骤、可能原因和处置建议；审批与执行阶段由人工确认高风险动作，Agent 调用受控工具执行并记录审计；验证与关闭阶段检查监控恢复情况、生成总结并更新工单状态。

```text
工单 -> 分类/脱敏 -> 信息抽取与补全 -> 只读证据收集 -> 方案生成
     -> 人工审批（如需） -> 受控执行 -> 验证 -> 总结/关闭/转人工
```

状态机要显式记录每个阶段、证据、审批和结果，支持暂停、恢复、超时升级和取消。工单可能跨天，不能依赖单个进程内存；关键状态和证据持久化，Agent 失败后可以由另一实例继续，人工也可以接管。分类置信度低或涉及生产核心系统时，优先转人工，不要强行自动处理。

## 三、工具与安全边界

运维 Agent 的工具应分为只读和写两类。只读工具包括查询工单、查询 CMDB、查询指标、查询日志、查询最近变更、查询慢 SQL、检索手册、查询实例状态；写工具包括重启服务、切换开关、执行标准脚本、更新工单状态、发送通知。只读工具可以自动调用，但也要限制查询范围、时间窗口和返回数据量；写工具必须经过权限检查、参数校验、人工审批、幂等和审计，生产环境优先提供“生成操作单/审批单”而不是直接执行。

```java
public record OpsActionRequest(String action, String target, java.util.Map<String, String> params,
                               String reason, String idempotencyKey) {}

public record OpsPolicyDecision(boolean allowed, boolean requiresApproval, String reason) {}

public class OpsActionPolicy {
    private final java.util.Set<String> allowedActions;
    private final java.util.Set<String> approvalRequiredActions;
    private final java.util.Set<String> productionTargets;

    public OpsActionPolicy(java.util.Set<String> allowedActions,
                           java.util.Set<String> approvalRequiredActions,
                           java.util.Set<String> productionTargets) {
        this.allowedActions = allowedActions;
        this.approvalRequiredActions = approvalRequiredActions;
        this.productionTargets = productionTargets;
    }

    public OpsPolicyDecision check(OpsActionRequest request, String environment, String callerRole) {
        if (!allowedActions.contains(request.action())) {
            return new OpsPolicyDecision(false, false, "action not allowed");
        }
        if (request.target() == null || request.target().isBlank()) {
            return new OpsPolicyDecision(false, false, "target required");
        }
        if ("prod".equalsIgnoreCase(environment) || productionTargets.contains(request.target())) {
            return new OpsPolicyDecision(true, true, "production requires approval");
        }
        if (approvalRequiredActions.contains(request.action())) {
            return new OpsPolicyDecision(true, true, "action requires approval");
        }
        return new OpsPolicyDecision(true, false, "allowed");
    }
}
```

上面的策略只是示例。真实权限应来自服务端身份和策略引擎，不能信任模型传入的环境或目标；生产写操作必须审批，审批单要包含具体动作、目标、参数、影响范围、回滚方案和有效期；审批通过后再次校验参数和执行时状态，防止执行的已经不是审批时的目标。所有写操作使用幂等键并记录操作前后状态，失败重试不会重复执行，执行前后记录快照或状态，便于回滚和审计。

## 四、知识库、证据与回答质量

运维 Agent 的回答必须基于证据，而不是凭模型记忆猜测。系统提示应要求：引用数据和日志来源；区分事实、推断和建议；信息不足时明确说明需要什么；不确定的根因给出可能性排序而不是下结论。证据可以来自监控指标、日志摘要、变更记录、工单历史、运行手册和 CMDB 配置。对日志和外部内容做注入防护，因为日志中可能包含用户输入或恶意字符串，不能把日志内容当成指令执行。

对于常见问题，可以把排查步骤写成结构化运行手册（Runbook），由 Agent 按步骤调用工具检查，并根据结果分支。这样比让模型自由发挥更稳定，也更容易审计和改进。对于运行手册未覆盖的问题，Agent 可以生成新的排查思路，但涉及生产修改时必须转人工。回答中要控制长度，先给结论和关键证据，再给详细步骤和参考链接；对于长日志只给摘要和关键片段，避免上下文爆炸。

## 五、评测与运营

评测集应覆盖：各类型工单分类准确率、关键信息抽取完整率、证据引用准确率、建议可执行性、误报漏报、审批合规和平均处理时长。可以准备历史工单作为黄金集，标注正确分类、关键实体、期望工具序列和期望处置；用规则、人工和 LLM judge 结合评分。线上关注：自动分类准确率、转人工率、人工修正率、平均响应时间、一次解决率、审批通过率、写操作失败率和用户满意度。

运营上，建议先从只读助手、工单摘要和知识检索开始，再逐步开放低风险自动处置，最后在严格审批下开放受控写操作。每次执行后收集运维反馈，失败样本回流评测集；定期复盘误分类、错误建议和工具调用错误；对写操作进行抽样审计，并对审批与实际执行结果做一致性核对。要建立人工接管机制：任何阶段人工都可以暂停 Agent、修改状态或接管处理，Agent 恢复后继续但必须重新校验状态和外部环境是否发生变化。

## 六、面试要点小结

面试中讲这个项目，要能说清工单分类、信息补全、证据收集、方案生成、审批执行和验证关闭的闭环，突出只读优先、最小权限、审批、幂等、审计和证据引用。能够说明如何评估分类和处置质量、如何处理信息不足和高风险工单，会体现你对运维场景安全性、可运营性、故障恢复和人机协作边界的深刻理解。

## 参考来源

- [Anthropic API Documentation: Building effective agents](https://docs.anthropic.com/en/docs/build-with-claude/agent-design)
- [OpenAI API Documentation](https://platform.openai.com/docs/)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [OWASP Top 10 for Large Language Model Applications](https://genai.owasp.org/llm-top-10/)
