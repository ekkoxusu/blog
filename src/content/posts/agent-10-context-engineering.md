---
title: "上下文工程：裁剪、摘要、压缩与 Prompt Cache"
published: 2026-03-30
description: "讲清上下文预算管理、历史裁剪、滚动摘要与 Prompt Cache 的命中优化。"
tags: [Agent]
category: "Agent"
draft: false
---

Agent 的能力上限在很大程度上取决于“模型在当前这一步看到了什么”。上下文工程（Context Engineering）就是系统性地决定哪些信息进入上下文、以什么顺序进入、占用多少 Token、何时过期或摘要，以及如何利用缓存降低成本。它不只是把历史消息截断，而是要在任务目标、准确性、延迟和成本之间做持续权衡。上下文塞得太少，模型缺少信息会答非所问；塞得太多，成本和延迟上升，还可能被无关信息干扰。本文讨论上下文预算、裁剪、滚动摘要、结构化压缩、工具结果管理和 Prompt Cache 优化。

## 一、上下文预算与信息分层

一个 Agent 请求的上下文通常包括：系统指令与安全规则、工具定义、长期记忆、检索到的知识、对话历史、当前任务状态、最近一次工具结果、用户输入和输出预留。每一步的上下文预算应根据模型窗口和业务目标确定。建议把上下文分为稳定层、半稳定层和动态层：稳定层放不常变的系统规则、工具定义和基础人设；半稳定层放会话摘要、长期记忆和近期文档；动态层放当前用户输入和最新工具结果。稳定内容放前面、动态内容放后面，既方便模型区分优先级，也有利于 Prompt Cache 命中。

| 信息类型 | 变化频率 | 建议位置 | 管理策略 |
| --- | --- | --- | --- |
| 系统指令 | 低 | 最前 | 版本化、精简、稳定 |
| 工具定义 | 低 | 前部 | 按场景加载子集 |
| 长期记忆 | 中 | 中前 | 检索后注入，控制条数 |
| 检索文档 | 每次变化 | 中后 | 重排、截断、引用编号 |
| 对话历史 | 高 | 中后 | 滑动窗口加滚动摘要 |
| 工具结果 | 最高 | 最后 | 结构化、裁剪、摘要 |
| 输出预留 | - | 末尾 | 至少预留总预算的 15%-25% |

预算计算要使用真实 Tokenizer，而不是字符数粗略估算；如果暂时无法精确计数，也要留出足够安全余量。每次请求前检查总 Token，超限时按优先级裁剪：先去掉低分检索片段和旧工具结果的冗余字段，再压缩早期对话，最后才考虑缩短系统指令或减少工具，绝不能挤掉输出预留导致模型无法完整回答。

## 二、裁剪与滑动窗口

最简单的裁剪是保留最近 N 轮对话，丢弃更早消息。但直接丢弃会丢失任务背景、用户偏好和关键约束，导致模型重复提问或违反要求。较稳妥的做法是保留三类消息：最近若干轮的最新消息、用户明确给出的长期约束、以及所有工具调用的关键结果引用。对于已经处理完成的中间步骤，可以只保留结论或摘要，不保留原始长输出。工具结果如果是结构化 JSON，可以只保留关键字段或做字段投影，避免整段大对象占用上下文。

裁剪时还要注意消息成对关系：工具调用消息和对应的工具结果应当成对保留或成对移除，否则模型协议可能报错或语义混乱。对于并行工具调用，要保留每个调用 ID 与结果的对应关系。该系统提示和当前用户输入通常不能裁剪，历史中的敏感信息应按合规要求脱敏或移除。

```java
import java.util.ArrayList;
import java.util.List;

public class SlidingWindowContext {
    private final int maxMessages;
    private final int maxCharsPerToolResult;

    public SlidingWindowContext(int maxMessages, int maxCharsPerToolResult) {
        this.maxMessages = maxMessages;
        this.maxCharsPerToolResult = maxCharsPerToolResult;
    }

    public List<Message> build(List<Message> history, String systemPrompt, String currentInput) {
        List<Message> result = new ArrayList<>();
        result.add(new Message("system", systemPrompt));
        List<Message> tail = new ArrayList<>();
        int budget = maxMessages;
        for (int i = history.size() - 1; i >= 0 && budget > 0; i--) {
            Message m = history.get(i);
            String content = m.role().equals("tool")
                ? truncate(m.content(), maxCharsPerToolResult)
                : m.content();
            tail.add(0, new Message(m.role(), content, m.toolCallId()));
            budget--;
        }
        result.addAll(tail);
        result.add(new Message("user", currentInput));
        return result;
    }

    private String truncate(String text, int maxChars) {
        if (text == null || text.length() <= maxChars) return text;
        return text.substring(0, maxChars) + "\n[truncated]";
    }

    public record Message(String role, String content, String toolCallId) {
        public Message(String role, String content) { this(role, content, null); }
    }
}
```

这个实现只是起点。裁剪前应尽量保留用户约束和任务状态；更好的方式是结合摘要和消息重要性评分，而不是简单丢弃最早消息。

## 三、滚动摘要与压缩

滚动摘要适用于长对话和长任务：当历史消息超过阈值时，把较早的一段消息压缩成结构化摘要，保留目标、约束、已完成步骤、关键事实、待办事项和未解决的问题。摘要不应只是模型随意生成的一段话，最好使用固定模板和字段约束，例如任务目标、用户偏好、已确认事实、已执行操作、当前阻塞、下一步建议。每次压缩后，校验摘要是否包含关键实体和约束，必要时保留原始消息引用供需要时回查。

压缩的另一种方式是把冗余的工具结果或文档转为结构化表示。例如把大段网页 HTML 提取为标题、正文片段和链接列表；把长日志聚合为错误码计数和关键异常；把表格数据转为列名加少量样本行；把重复的检索结果去重后再摘要。压缩的目标是保留决策所需信息，而不是追求字数最少。

```java
public class RollingSummarizer {
    private final int triggerMessages;
    private final int keepRecentMessages;
    private final Summarizer summarizer;

    public RollingSummarizer(int triggerMessages, int keepRecentMessages, Summarizer summarizer) {
        this.triggerMessages = triggerMessages;
        this.keepRecentMessages = keepRecentMessages;
        this.summarizer = summarizer;
    }

    public ConversationState compact(ConversationState state) {
        if (state.messages().size() < triggerMessages) return state;
        int split = state.messages().size() - keepRecentMessages;
        var old = state.messages().subList(0, split);
        var recent = new ArrayList<>(state.messages().subList(split, state.messages().size()));
        String summary = summarizer.summarize(state.summary(), old);
        recent.add(0, new Message("system", "历史会话摘要（请结合最新消息使用）：\n" + summary));
        return new ConversationState(summary, recent);
    }

    public interface Summarizer { String summarize(String previousSummary, List<Message> messages); }
    public record Message(String role, String content) {}
    public record ConversationState(String summary, List<Message> messages) {}
}
```

滚动摘要要有版本和审计记录，出现模型答非所问时可以对比摘要前后差异。摘要本身也会出错或遗漏关键信息，因此不能把摘要当作绝对事实，重要业务状态应保存在结构化状态存储中，而不是只存在于自然语言摘要里。

## 四、Prompt Cache 优化

Prompt Cache 通过在服务端缓存相同前缀的中间计算结果来降低输入成本和延迟。要让缓存命中，需要保持请求前缀稳定：系统提示和工具定义尽量不变；不要把当前时间、随机 UUID、请求 ID 放在 system 开头；把稳定内容放前面，把变化内容放后面；多轮对话中尽量追加消息而不是重写整个历史。不同模型对缓存的最小长度、过期时间和计费方式不同，应该用实际流量测量命中率和节省效果。

缓存也有边界：如果每次请求都携带不同的长文档或工具结果，命中率会很低；如果为了缓存把大量无关内容固定在前面，未命中时反而增加成本。缓存内容可能包含敏感信息，要确认服务商的缓存策略和数据保留政策是否满足合规要求。对于自建推理服务，可以了解 KV Cache 的复用机制和会话隔离，避免不同用户之间串数据。

## 五、上下文工程常见误区

第一，只按消息条数裁剪而不看 Token，长工具结果一条就超出预算。第二，把所有检索文档都塞进上下文，导致关键信息被淹没，模型引用错误。第三，忽略输出预留，模型回答到一半被截断。第四，摘要丢失关键约束，例如金额上限、时间范围、权限范围。第五，工具结果中混入噪声、重复内容和提示注入文本。第六，每次请求都改变 system 前缀导致缓存失效。第七，把敏感数据写入日志或长上下文，扩大泄露面。第八，上下文版本没有管理，难以复现问题。解决这些问题需要监控每次请求的 Token 构成、缓存命中率、模型引用正确率和任务成功率，并持续做 A/B 评测。

## 六、面试要点小结

面试中回答上下文工程，可以按“预算—分层—裁剪—摘要—压缩—缓存—评测”展开，结合具体例子说明不同信息的优先级和管理策略。能讲清直接截断的问题、滚动摘要的模板和触发机制，以及 Prompt Cache 的前缀稳定原则，会体现你对成本和效果的平衡意识。最后强调上下文工程是持续优化的工程实践，需要监控 Token 构成和质量指标，而不是一次性配置，需要持续监控和迭代。

## 参考来源

- [Anthropic API Documentation: Prompt Caching](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)
- [OpenAI API Documentation: Prompt Caching](https://platform.openai.com/docs/guides/prompt-caching)
- [Anthropic API Documentation: Context Windows](https://docs.anthropic.com/en/docs/build-with-claude/context-windows)
- [LangChain Documentation: Memory](https://python.langchain.com/docs/modules/memory/)
