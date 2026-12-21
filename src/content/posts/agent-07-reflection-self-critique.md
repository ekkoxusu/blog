---
title: "Reflection / Self-Critique 与 Agent 自修正"
published: 2026-03-02
description: "介绍反思、自我批评与修正循环，给出避免无限自纠的工程约束和示例。"
tags: [Agent]
category: "Agent"
draft: false
---

模型一次性生成复杂结果时，难免出现遗漏、格式错误、事实不一致或推理跳跃。Reflection（反思）与 Self-Critique（自我批评）通过让模型检查自己的输出、给出问题清单并修正，可以在不改变模型的情况下提升部分任务的质量。这一模式在代码生成、报告写作、SQL 生成、方案评审等场景中非常常见，但也很容易被滥用：模型可能“自我感觉良好”不发现问题，也可能反复修改却越改越差，或者消耗大量 Token 和延迟。本文解释 Reflection 的几种形态、何时值得使用、如何设计带评分标准的批评与修正循环，以及如何用评测验证收益。

## 一、Reflection 的常见形态

最简单的形式是单轮自我检查：生成答案后，追加一条消息要求模型“检查是否有错误并修正”，把修正后的结果返回。更结构化的形式是 Generator-Critic：一个角色负责生成，另一个角色或另一个模型负责按明确标准批评，再由生成者根据批评修改。还可以引入外部验证器，例如单元测试、Schema 校验、SQL 语法检查、事实检索或业务规则引擎，由程序给出确定性反馈，再让模型修正。对于高风险场景，最好让不同模型或不同提示词分别扮演生成者和批评者，减少同一模型重复自身偏差的问题。

| 形态 | 反馈来源 | 成本 | 效果稳定性 | 适用场景 |
| --- | --- | --- | --- | --- |
| 单轮自检 | 同一模型 | 低 | 一般 | 格式、措辞、遗漏检查 |
| Generator-Critic | 另一角色/模型 | 中 | 较好 | 写作、方案、代码评审 |
| 工具/测试验证 | 编译器、单测、Schema | 中 | 高 | 代码、SQL、结构化数据 |
| 检索核验 | 知识库/搜索 | 高 | 高 | 事实问答、合规 |
| 人工反馈 | 用户/审核员 | 最高 | 最高 | 高风险决策 |

## 二、什么时候值得用

不是所有任务都需要 Reflection。对于简单分类、短文本提取、格式已由结构化输出约束的任务，额外反思往往只增加成本和延迟，收益很小。对于开放式生成、长文写作、代码修改、复杂推理、SQL 优化、方案评审等任务，反思更容易带来收益，但也必须有明确的评价标准。判断是否值得，可以先做小规模对比实验：同一批评测样本，比较无反思、单轮反思、带外部验证的反思在准确率、格式合规率、延迟和成本上的差异。只有当质量提升显著且成本可接受时，才把它放进生产链路。

另外要区分“生成时的反思”和“离线评审”。离线评审可以更昂贵、更彻底，用于数据标注、质量抽检和模型对比；在线生成时的反思必须控制轮数和 Token，并且不能无限循环。通常一到两轮反思足够，除非有外部验证器明确判断未通过。

## 三、批评标准与结构化反馈

让模型“自我批评”时，如果只说“请检查并改进”，模型往往给出泛泛的肯定或无关紧要的修改。更有效的做法是提供明确、可检查的评分标准，要求输出结构化批评：问题列表、严重程度、证据、修改建议，以及是否需要重写。标准可以包括正确性、完整性、格式合规、引用来源、逻辑一致、安全合规等维度。批评结果也应当用 JSON Schema 约束，便于程序判断是否通过、是否进入修正循环。

```java
public record Critique(
    boolean passed,
    java.util.List<Issue> issues,
    String summary
) {
    public record Issue(String category, String severity, String evidence, String suggestion) {}
}

public class ReflectionLoop {
    private final Generator generator;
    private final Critic critic;
    private final Validator validator;
    private final int maxRounds;

    public ReflectionLoop(Generator generator, Critic critic, Validator validator, int maxRounds) {
        this.generator = generator;
        this.critic = critic;
        this.validator = validator;
        this.maxRounds = maxRounds;
    }

    public String generate(String task, String rubric) {
        String draft = generator.generate(task, rubric);
        for (int round = 0; round < maxRounds; round++) {
            ValidationResult validation = validator.check(task, draft);
            if (!validation.passed()) {
                draft = generator.revise(task, draft, validation.feedback(), rubric);
                continue;
            }
            Critique critique = critic.review(task, draft, rubric);
            if (critique.passed()) {
                return draft;
            }
            draft = generator.revise(task, draft, formatIssues(critique), rubric);
        }
        return draft; // 返回最后一版，同时由调用方记录未通过原因
    }

    private String formatIssues(Critique critique) {
        StringBuilder sb = new StringBuilder();
        for (Critique.Issue issue : critique.issues()) {
            sb.append("- [").append(issue.severity()).append("] ")
              .append(issue.category()).append(": ")
              .append(issue.evidence()).append(" -> ")
              .append(issue.suggestion()).append("\n");
        }
        return sb.toString();
    }

    public interface Generator {
        String generate(String task, String rubric);
        String revise(String task, String draft, String feedback, String rubric);
    }
    public interface Critic { Critique review(String task, String draft, String rubric); }
    public record ValidationResult(boolean passed, String feedback) {}
    public interface Validator { ValidationResult check(String task, String draft); }
}
```

这段代码展示了一个带外部验证器和批评器的反思循环。外部验证器负责确定性检查，例如 JSON Schema、单元测试、SQL 执行计划检查；批评器负责主观质量评估；生成器根据反馈修改。`maxRounds` 要设置得很小，比如 1 到 2，并且每次修改都应保留版本，方便比较和回滚。如果多轮之后仍不通过，应返回最后一版并标记未通过，或转人工处理，而不是无限循环。

## 四、外部验证优于自我感觉

在代码生成场景中，最有效的反馈往往不是模型自己说“这段代码没问题”，而是编译器、单元测试、静态检查和人工评审。一个实用的流程是：生成代码补丁，应用补丁，运行编译和测试，把失败输出反馈给模型修正；如果修复后仍失败，再让另一个模型或人工介入。SQL 生成场景可以结合 SQL 解析器、执行计划、只读权限和样本查询验证；报告生成可以结合数据校验规则和引用检查。外部验证器提供的反馈具体、可复现，比单纯的自我反思更可靠。

但外部验证也有边界：测试可能覆盖不足，编译器只保证语法不保证语义，执行计划正常不代表业务结果正确。因此需要组合验证：确定性校验加模型评审加人工抽检。对于高风险写操作，无论反思多少次，都必须经过权限校验和人工确认，不能把模型的自评当作安全保证。

## 五、常见陷阱与工程约束

第一，自我偏见。同一模型批评自己的输出时容易忽略错误或给出表面修改，尤其是逻辑错误。可以让批评者使用不同提示词、不同模型或更强模型，但要注意成本和数据安全。第二，过度修改。模型在修正时可能把原本正确的内容改坏，或者引入新的幻觉。约束方式是要求只修改指出的问题、保留未涉及内容、输出变更摘要，并在评测中比较修改前后。第三，批评标准模糊。没有明确 Rubric 的自我批评往往流于形式，需要把检查项写成可判断的问题。第四，无限循环。必须设置最大轮数、最大 Token、最大耗时和早停条件。第五，提示注入。批评器看到的内容可能包含恶意指令，应把待评审内容作为数据隔离，防止它改变评审标准。第六，可观测性不足。记录每轮的输入、输出、批评、验证结果、耗时和 Token 消耗，才能分析反思是否真的有效并持续优化。

| 陷阱 | 表现 | 对策 |
| --- | --- | --- |
| 自我偏见 | 明显错误未被指出 | 换模型/角色、加外部验证 |
| 过度修改 | 修一处坏一处 | 限定修改范围、比较版本 |
| 标准模糊 | 反馈空泛 | 明确 Rubric 与结构化输出 |
| 无限循环 | 成本和延迟失控 | 最大轮数、预算、早停 |
| 注入污染 | 评审被恶意内容影响 | 数据隔离、内容清洗 |

## 六、评测与面试要点

评测 Reflection 时，要比较开启前后的任务成功率、格式合规率、平均延迟、平均 Token 成本和失败类型变化，不能只看个别例子。离线评测可以设置更复杂的检查，线上则关注反思触发率、平均修正轮数、最终通过率和成本增量。如果收益不明显或者只对极少数样本有效，应该去掉反思以降低延迟和成本，把预算留给更有效的检索或工具能力。面试中回答 Reflection，要讲清不同形态、适用场景、批评标准与外部验证、循环控制以及常见陷阱，并说明如何通过评测验证它是否值得，而不是简单说“让模型自我反思能提高准确率”，更要能说清收益、成本与适用边界。

## 参考来源

- [Reflexion: Language Agents with Verbal Reinforcement Learning](https://arxiv.org/abs/2303.11366)
- [Anthropic API Documentation: Prompt Engineering](https://docs.anthropic.com/en/docs/build-with-claude/prompt-engineering/overview)
- [OpenAI API Documentation](https://platform.openai.com/docs/)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
