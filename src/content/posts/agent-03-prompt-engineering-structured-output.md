---
title: "Prompt Engineering 与结构化输出"
published: 2026-01-20
description: "系统讲解提示词设计、少样本示例与 JSON Schema 结构化输出在 Java 里的落地。"
tags: [Agent]
category: "Agent"
draft: false
---

Prompt Engineering 经常被误解为“找一句神奇的提示词”。在 Agent 工程中，提示词其实是系统契约的一部分：它定义模型的角色、任务边界、可用工具、输出格式和失败处理方式。好的提示词不是越长越好，而是清晰、可验证、可维护，并且和代码里的校验、工具权限、评测体系配合。与此同时，结构化输出是让模型结果能够被 Java 程序可靠消费的关键，没有结构化约束，后续的解析、校验和业务逻辑都会变得脆弱。本文总结提示词设计原则、少样本示例、结构化输出和校验重试模式。

## 一、提示词的基本结构

一个生产级提示词通常包含几个层次：角色与目标，说明模型是谁、要完成什么任务；上下文与约束，提供必要背景、业务规则、禁止事项和可用信息；工具说明，告诉模型有哪些工具、何时使用、参数要求；输出格式，明确返回 JSON、Markdown 或自然语言，以及字段含义；示例，在边界情况或格式要求高时提供少量高质量示例；失败处理，说明信息不足、工具失败或不确定时应该怎么做。把这些内容分开组织，比混成一大段文字更容易维护和评测。

| 组成部分 | 作用 | 常见问题 |
| --- | --- | --- |
| 角色与目标 | 限定行为和任务 | 角色空泛、目标不清晰 |
| 上下文与约束 | 提供事实和边界 | 塞入过多无关信息 |
| 工具说明 | 说明可用能力和使用条件 | 工具描述模糊、参数不明确 |
| 输出格式 | 约束结果可解析 | 只口头说 JSON，不给 Schema |
| 示例 | 展示期望行为 | 示例过多、示例与规则冲突 |
| 失败处理 | 定义不确定时的动作 | 未定义就编造答案 |

提示词设计要避免几个常见问题：第一，指令冲突，例如同时要求“详细解释”和“只输出 JSON”，导致模型输出夹带解释；第二，上下文污染，把过期文档、无关历史或不可信的用户输入直接拼进 system 指令；第三，规则过多且无法验证，写了几十条要求但没有评测；第四，把敏感信息放进提示词或日志；第五，依赖模型“自觉”遵守格式，而没有代码校验。提示词应该尽量具体、可操作，比如“如果缺少订单号，不要猜测，返回 `{\"error\":\"missing_order_id\"}`”，而不是笼统地说“要准确”。

## 二、少样本与思维链

少样本示例（few-shot）适合教模型输出格式、边界处理和风格，但示例数量不宜过多，通常两到五个高质量示例即可。示例要覆盖典型情况和容易出错的边界情况，并且与系统规则完全一致；如果示例和规则冲突，模型往往会跟随示例。对于分类、抽取、格式化任务，示例里的输入输出应尽量贴近真实数据，避免用过于简单的玩具例子。

思维链（Chain-of-Thought）通过让模型分步推理可以提升复杂任务表现，但在生产系统中要注意：第一，内部推理内容可能包含敏感信息或错误假设，不应该直接展示给用户；第二，输出 Token 增加会提高成本和延迟；第三，某些模型提供独立的推理模式或结构化推理字段，应按官方文档使用；第四，在需要结构化输出的场景，可以让模型先在指定字段中给出简短依据，再给出结论，但要用 Schema 约束。对于简单任务，不必强行要求长篇推理；对于多步计算、规则判断和冲突消解，明确要求“先列出依据再给结论”通常比直接要答案更稳定。

```java
public class PromptBuilder {
    public String buildOrderTriagePrompt(String orderJson, String policy) {
        return """
            你是订单风控助手，只根据提供的订单信息和规则进行判断。
            规则：
            1. 如果订单金额超过 5000 元且收货地址与常用地址不一致，风险等级为 HIGH。
            2. 如果订单包含禁售商品，直接拒绝，风险等级为 HIGH。
            3. 信息不足时不要猜测，返回 NEED_REVIEW。
            订单信息：
            %s
            风控规则：
            %s
            请只返回 JSON，字段包括 riskLevel（LOW/MEDIUM/HIGH/NEED_REVIEW）、reasons（字符串数组）、suggestedAction（字符串）。
            """.formatted(orderJson, policy);
    }
}
```

提示词中的业务数据应该由程序从可信数据源读取并以明确边界传入，不要把用户输入直接拼接到规则之前导致指令注入。对于多轮对话，system 指令保持稳定，把动态数据放在 user 或 tool 消息中，有助于模型区分指令和数据，也有利于 Prompt Cache 命中。

## 三、结构化输出与 JSON Schema

结构化输出是 Agent 工程的基础能力。常见做法包括：在提示词中给出 JSON Schema 或示例；使用模型 API 提供的结构化输出/JSON Schema 模式；调用后解析 JSON 并用 Java 校验；失败时进行有限次修复重试。提示词约束只能降低格式错误概率，真正可靠的是“Schema 约束 + 解析校验 + 重试”。不同模型和 API 对 JSON Schema 的支持范围不同，有的只支持基础类型，有的支持嵌套对象、枚举和数组约束，使用前要查官方文档。

```java
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

public class StructuredOutputParser {
    private final ObjectMapper mapper = new ObjectMapper();

    public RiskDecision parse(String raw) {
        if (raw == null || raw.isBlank()) {
            throw new IllegalArgumentException("empty model output");
        }
        String json = extractJsonObject(raw);
        try {
            JsonNode node = mapper.readTree(json);
            String level = node.path("riskLevel").asText("");
            if (!java.util.Set.of("LOW", "MEDIUM", "HIGH", "NEED_REVIEW").contains(level)) {
                throw new IllegalArgumentException("invalid riskLevel: " + level);
            }
            return new RiskDecision(
                level,
                mapper.convertValue(node.path("reasons"), mapper.getTypeFactory().constructCollectionType(java.util.List.class, String.class)),
                node.path("suggestedAction").asText(""));
        } catch (Exception ex) {
            throw new IllegalStateException("failed to parse structured output: " + ex.getMessage(), ex);
        }
    }

    // 从可能包含 ```json 代码块或前后说明的文本中提取 JSON 对象
    private String extractJsonObject(String raw) {
        String trimmed = raw.trim();
        if (trimmed.startsWith("```")) {
            int firstNewline = trimmed.indexOf('\n');
            int lastFence = trimmed.lastIndexOf("```");
            if (firstNewline > 0 && lastFence > firstNewline) {
                trimmed = trimmed.substring(firstNewline + 1, lastFence).trim();
            }
        }
        int start = trimmed.indexOf('{');
        int end = trimmed.lastIndexOf('}');
        if (start < 0 || end <= start) {
            throw new IllegalArgumentException("no JSON object found");
        }
        return trimmed.substring(start, end + 1);
    }

    public record RiskDecision(String riskLevel, java.util.List<String> reasons, String suggestedAction) {}
}
```

上面的解析器做了三件事：从可能带 Markdown 代码块的输出中提取 JSON；用 Jackson 解析；校验枚举和字段并转换为强类型记录。生产环境还应使用 JSON Schema 校验库或 Bean Validation 对字段长度、必填项和范围进行校验，避免模型返回结构正确但业务非法值。解析失败时，可以把错误信息作为新的 user 消息让模型修复，但必须限制重试次数（例如一次），并记录失败率和失败样本用于评测。不要无限重试，也不要在修复提示中暴露敏感的内部错误堆栈。

## 四、Spring AI 的结构化输出

在 Java 生态中，Spring AI 的 `ChatClient` 提供了将模型输出映射为 Java 对象的能力，例如通过 `.entity(Class<T>)` 或结合 `BeanOutputConverter` 生成格式说明并解析结果。其基本思路是让框架生成 Schema 提示、调用模型并在反序列化失败时提供重试或错误处理。使用时要确认所调用模型对结构化输出的支持程度、字段命名和嵌套类型的兼容性，并对返回对象做业务校验。Spring AI 的 API 会随版本演进，具体类名和配置应以当前官方文档为准。

```java
// Spring AI 风格示例（需按当前版本核对 API）
// ChatClient chatClient = ChatClient.builder(chatModel).build();
// RiskDecision decision = chatClient.prompt()
//     .system("你是订单风控助手，只返回结构化结果。")
//     .user(prompt)
//     .call()
//     .entity(RiskDecision.class);
```

如果模型服务原生支持 JSON Schema 结构化输出，优先使用原生能力，因为它能在解码阶段约束输出，减少解析失败；如果模型不支持或支持有限，再使用提示词加 Schema 说明和代码校验。无论哪种方式，都要在评测集中覆盖格式错误、字段缺失、非法枚举、超长输出和多语言混合等场景。

## 五、提示词版本管理与评测

生产提示词应该像代码一样版本化管理：放在配置文件、模板引擎或提示词管理平台中，记录变更历史、负责人和评测结果；不要散落在多个服务里硬编码字符串。每次修改提示词都要跑回归评测，比较准确率、格式合规率、平均 Token 数、延迟和成本，避免“为了一个案例改好了，整体效果变差”。对于多语言、多渠道或多租户，可以使用基础模板加变量和条件片段，但要控制复杂度，避免模板逻辑难以测试。

评测样本应包括典型输入、边界条件、对抗输入和模型容易出错的案例。对于结构化输出，统计 JSON 解析成功率、Schema 校验通过率和修复重试成功率；对于自然语言任务，可以使用人工标注或 LLM-as-judge 评分。将失败样本沉淀回评测集，形成持续改进循环。

## 六、生产实践与面试要点

生产实践建议：第一，system 指令只放稳定规则和角色，动态数据放 user 或 tool 消息；第二，输出必须可解析、可校验，失败时有有限重试和兜底；第三，提示词版本化并纳入评测；第四，不要把敏感信息、密钥或内部实现细节放进提示词；第五，对用户输入做注入防护，明确区分指令和数据；第六，控制上下文长度和输出长度，优化成本和延迟。面试中回答 Prompt Engineering，不要只讲“提示词技巧”，要讲清提示词在系统中的作用、结构化输出与校验、版本管理、评测和安全防护，展示工程化思维。

## 七、常见输出问题与修复策略

模型输出最常见的问题包括 JSON 语法错误、缺少必填字段、枚举值不在范围内、字段类型错误、夹带解释文字、输出被截断以及中英文混合。处理这些问题时，应先区分是提示词问题、模型能力问题还是 max_tokens 限制问题。格式错误可以通过降低 temperature、明确 Schema、使用原生结构化输出和代码校验修复；字段缺失可以在提示词中强调必填项并在解析后校验；输出被截断通常需要增加 max_tokens 或要求更简洁的回答；业务语义错误则不能只靠格式校验发现，需要规则校验、评测集和人工抽检。修复重试时，把解析错误摘要和期望 Schema 提供给模型，限制最多一次重试，并记录每次重试的原因和成功率。如果同一类错误反复出现，应更新提示词模板、评测集或调用策略，而不是在上层不断打补丁。最后，结构化输出不仅要“能解析”，还要“语义正确”，两者缺一不可。

## 参考来源

- [OpenAI API Documentation: Structured Outputs](https://platform.openai.com/docs/guides/structured-outputs)
- [Anthropic API Documentation: Prompt Engineering](https://docs.anthropic.com/en/docs/build-with-claude/prompt-engineering/overview)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [JSON Schema Documentation](https://json-schema.org/docs)
