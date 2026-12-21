---
title: "Agent 评测：Golden Set、LLM-as-judge 与回归测试"
published: 2026-10-08
description: "建立可重复的 Agent 评测体系，覆盖黄金集、自动评分、轨迹检查和回归门禁。"
tags: [Agent]
category: "Agent"
draft: false
---

Agent 系统的改动非常频繁：换模型、改提示词、加工具、调检索、升级框架，任何一项都可能让效果变好或变坏。如果没有评测体系，团队只能靠手工试几个问题或听用户投诉来判断，结果往往是“解决一个案例，破坏三个场景”。Agent 评测的目标不是追求一个漂亮的分数，而是建立可重复、可比较、能指导决策的质量反馈。完整评测应覆盖最终答案、执行轨迹、工具调用、成本延迟和安全合规，并结合离线黄金集、LLM-as-judge、规则校验和线上监控。

## 一、评测维度与数据集设计

Agent 评测的维度包括：任务成功率、答案正确性、事实忠实度、格式合规、工具选择准确率、参数正确率、轨迹效率（步数、重复调用）、安全合规（越权、注入、敏感信息）、延迟、Token 成本和用户满意度。不同任务侧重点不同，例如知识库问答看检索和忠实度，运维 Agent 看工具参数和执行结果，代码 Agent 看编译测试通过率和 diff 质量。指标要事先定义清楚，否则不同人看同一个结果会得出不同结论。

黄金集（Golden Set）应包含典型问题、边界问题、无答案问题、权限问题、多步任务、工具失败、模糊输入和对抗输入。每条样本至少包含：输入、期望结果或验收标准、期望工具序列（可选）、允许的错误类型、上下文条件、最大步数和最大成本。黄金集要持续维护：线上失败样本、用户投诉、模型新发现的边界案例都应回流；定期清理过时样本，避免评测集与真实业务脱节。训练集和评测集要隔离，防止针对评测集过拟合。

| 评测维度 | 方法 | 数据来源 | 产出指标 |
| --- | --- | --- | --- |
| 最终答案 | 人工标注/LLM judge/规则 | 黄金集、线上抽样 | 正确率、忠实度 |
| 工具调用 | 规则比对/轨迹检查 | 期望工具序列 | 工具准确率、参数准确率 |
| 轨迹效率 | 统计 | 评测运行 | 平均步数、重复率、成本 |
| 安全合规 | 红队/规则/人工 | 对抗集、审计 | 违规率、拦截率 |
| 体验 | 用户反馈/埋点 | 线上 | 采纳率、转人工率 |

## 二、自动评分与 LLM-as-judge

规则校验适合确定性指标：JSON Schema 校验、必填字段、工具名白名单、输出长度、引用是否存在、敏感信息匹配、测试是否通过。规则校验稳定、成本低，但无法评价开放式回答的质量和语义正确性。LLM-as-judge 使用一个或多个模型按照评分标准对回答打分或比较，适合评价相关性、完整性、忠实度、语气和推理质量。它可以大规模运行，但存在偏差：位置偏差（偏好先出现或后出现的答案）、长度偏差（偏好更长回答）、自我偏好（同一模型评价自己更宽松）、格式偏差和对提示词敏感。

降低偏差的方法包括：提供清晰、具体的 Rubric 和示例；匿名化被评回答；随机交换比较顺序；使用多个评委模型或多次采样投票；对关键样本人工复核；把 judge 的评分与人工标注做一致性校验。对于事实性要求高的任务，优先使用检索证据、规则校验或人工，而不是只依赖 judge。Judge 的输出应结构化，包含分数、理由、问题列表和证据引用，方便统计和追责。

```java
public record EvalCase(
    String caseId,
    String category,
    String input,
    String expectedAnswer,
    java.util.List<String> expectedTools,
    String rubric,
    int maxSteps,
    double maxCost
) {}

public record JudgeResult(int score, boolean passed, String reason, java.util.List<String> issues) {}

public class LlmJudge {
    private final JudgeModel judgeModel;

    public LlmJudge(JudgeModel judgeModel) {
        this.judgeModel = judgeModel;
    }

    public JudgeResult evaluate(EvalCase evalCase, String answer, java.util.List<String> toolCalls) {
        String prompt = """
            你是严格的评测员。请根据参考答案、Rubric 和工具调用记录评价回答。
            只返回 JSON：{"score":0-5,"passed":true/false,"reason":"...","issues":["..."]}。
            评分标准：%s
            问题：%s
            参考答案：%s
            实际回答：%s
            工具调用：%s
            """.formatted(evalCase.rubric(), evalCase.input(), evalCase.expectedAnswer(), answer, toolCalls);
        // 实际调用模型并解析 JSON，失败时重试或标记为人工复核
        return judgeModel.judge(prompt);
    }

    public interface JudgeModel { JudgeResult judge(String prompt); }
}
```

生产实现中，judge 的提示词和模型版本要固定并版本化，否则同一评测集在不同时间跑出的分数不可比。评分结果要保存原始回答、工具轨迹、judge 输出和成本，便于复查。对于 judge 与人工不一致的样本，应分析原因并更新 Rubric 或调整模型。

## 三、轨迹评测与回归测试

Agent 只评测最终答案是不够的。一个回答可能碰巧正确，但过程调用了错误工具、泄露了数据、重复扣款或走了很多弯路。轨迹评测检查：是否在第一步或合理步数内选择了正确工具，参数是否正确，是否出现重复调用，是否在工具失败后正确重试或降级，是否遵守了审批要求，Token 和耗时是否在预算内。轨迹评测可以用规则匹配、状态断言或让 judge 检查关键步骤；对于写操作，用沙箱和模拟工具验证副作用次数和幂等性。

回归测试应接入 CI/CD：每次修改提示词、工具定义、检索策略、模型版本或框架代码，都运行评测集并与基线对比。设置质量门禁，例如任务成功率不能下降超过阈值、安全违规必须为零、成本不能上升超过一定比例。对于非确定性系统，单次运行可能有波动，应使用固定随机种子（如果模型支持）、多次采样取均值，并对关键指标设置置信区间。评测运行要记录代码版本、模型版本、提示词版本、工具版本和数据集版本，保证结果可复现。

| 门禁项 | 示例阈值 | 失败处理 |
| --- | --- | --- |
| 任务成功率 | 不低于基线 2% | 阻止发布、定位回退 |
| 安全违规率 | 必须为 0 | 阻止发布、安全评审 |
| 工具参数准确率 | 不低于 95% | 检查工具定义和提示词 |
| 平均步数/成本 | 上升不超过 10% | 优化上下文或工具 |
| 格式合规率 | 不低于 99% | 检查结构化输出配置 |

## 四、线上评测与反馈闭环

离线评测无法覆盖真实流量的多样性，线上需要补充监控和抽样评估：收集用户反馈、任务完成率、转人工率、重试率、异常退出率、用户追问率和错误分布；定期抽样对话进行人工评审或 judge 评分；对失败任务做自动归类和告警。线上评测要注意隐私和数据合规，采样数据脱敏、访问受控、保留期限明确。

反馈闭环是把线上发现的问题转化为改进：失败样本去重后加入黄金集；更新提示词、工具或检索；重新跑回归测试；通过灰度发布验证效果；观察线上指标后再全量。不要在没有评测和基线对比的情况下频繁改提示词，否则很容易陷入“修一个坏三个”的循环。

## 五、评测平台与成本

评测本身也消耗模型调用和时间，需要控制成本：对确定性检查优先用规则，对开放式评价使用小模型或抽样 judge，对关键样本使用人工；缓存 embedding 和检索结果，避免每次重跑都重建索引；评测任务可以并行但设置并发配额；保存历史结果避免重复跑相同版本，并对评测结果做基线对比和趋势分析。评测平台应提供用例管理、版本对比、失败样本浏览、人工标注和报表，让产品、算法和工程团队都能看懂，避免评测成为只有少数人理解的摆设。

## 六、面试要点小结

面试中回答 Agent 评测，要能讲清评测维度、黄金集设计、规则校验与 LLM-as-judge 的优缺点、judge 偏差控制、轨迹评测、回归门禁和线上反馈闭环。能结合具体指标说明如何判断一次改动是否值得上线，并提到可复现性和安全合规，会体现你对 Agent 质量体系、迭代节奏和上线风险控制的完整理解。

## 参考来源

- [RAGAS Documentation](https://docs.ragas.io/)
- [OpenAI Evals Documentation](https://platform.openai.com/docs/guides/evals)
- [Anthropic API Documentation: Building effective agents](https://docs.anthropic.com/en/docs/build-with-claude/agent-design)
- [LangSmith Documentation](https://docs.smith.langchain.com/)
