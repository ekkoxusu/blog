---
title: "LLM 基础：Token、上下文窗口、采样参数、成本与延迟"
published: 2026-01-11
description: "用工程视角理解 Token、上下文窗口、采样参数，以及成本和延迟的估算方法。"
tags: [Agent]
category: "Agent"
draft: false
---

作为 Agent 工程师，不需要训练大模型，但必须理解大模型的工作方式和成本结构。很多线上问题源于对基础概念的一知半解：为什么同样的提示词换个模型输出差别很大？为什么设置 `temperature=0` 仍然不是完全确定？为什么上下文窗口号称很长，实际用起来又慢又贵？为什么流式输出降低了首字延迟，却提高了总耗时？本文从 Token、消息格式、采样参数、上下文窗口、KV Cache、成本和延迟几个方面建立工程视角，帮助你做出合理的模型调用与预算决策。

## 一、Token 与消息格式

大语言模型把文本切分成 Token 序列进行处理。Token 可以理解为子词或字符片段，不同模型的 Tokenizer 不同，同一个中文句子在不同模型上的 Token 数可能差异明显。一般来说，英文一个 Token 约等于三到四个字符，中文一个汉字可能对应一个或多个 Token，具体取决于词表和分词方式。Token 数决定了输入长度、输出长度、调用成本和上下文占用，因此工程上不能简单用字符数乘以固定系数估算，应该使用对应模型提供的 Tokenizer 或官方计数接口。

聊天模型通常接收一个消息数组，每条消息包含角色和内容，常见角色有 system、user、assistant、tool。模型返回的文本是 assistant 消息，工具调用时会返回结构化的 tool call。消息格式会影响模型行为：system 指令设置总体行为边界，user 提供任务和上下文，assistant 保存历史回复，tool 返回工具执行结果。不同厂商对 system 消息的支持、位置和长度限制可能不同，调用前应查阅官方文档。多轮对话并不是“模型记住了历史”，而是客户端把历史消息重新发送给模型，因此历史越长，输入 Token 越多，成本和延迟越高。

| 概念 | 含义 | 对工程的影响 |
| --- | --- | --- |
| Token | 模型处理文本的基本单位 | 计费、长度限制、上下文预算 |
| 上下文窗口 | 单次请求可容纳的最大 Token 数 | 决定能放多少历史、文档和工具定义 |
| 输入 Token | 发送给模型的提示与上下文 | 每次调用都计费，通常单价低于输出 |
| 输出 Token | 模型生成的内容 | 影响延迟和费用，需限制最大输出 |
| 消息角色 | system/user/assistant/tool | 影响指令遵循与工具协议 |
| 工具定义 | 可供模型调用的函数描述 | 占用上下文 Token，越多越贵 |

## 二、采样参数与输出控制

模型生成下一个 Token 时，会根据概率分布进行采样。常见参数有 temperature、top_p、top_k、max_tokens、stop、presence_penalty、frequency_penalty 等。temperature 越高，分布越平坦，输出更多样；越低，输出越集中、越保守。top_p 控制累积概率阈值，top_k 限制候选 Token 数量。对于需要稳定 JSON、SQL、代码补丁或结构化结果的场景，通常使用较低 temperature，并结合结构化输出或 JSON Schema 约束，而不是完全依赖提示词“请只返回 JSON”。max_tokens 限制输出长度，防止模型长篇大论消耗预算；stop 序列可以指定停止生成的标记，但要注意不同模型的 stop 行为差异。

| 参数 | 作用 | 建议 |
| --- | --- | --- |
| temperature | 控制随机性 | 事实问答/结构化输出用低值，创意任务可适度提高 |
| top_p | 核采样阈值 | 通常与 temperature 二选一调整 |
| top_k | 候选 Token 数量 | 部分模型支持，按需使用 |
| max_tokens | 最大输出长度 | 必须设置上限 |
| stop | 停止序列 | 确认模型支持与语义 |
| seed | 随机种子 | 部分模型支持，但不保证完全可复现 |

需要注意，即使 temperature 设为 0，模型服务也可能因为并发、浮点计算、batch 调度或模型版本变化产生轻微差异，因此不能把“完全确定性”作为系统正确性的唯一依赖。生产系统应该通过结构化校验、重试、评测和人工兜底来管理不确定性。

## 三、上下文窗口与上下文预算

上下文窗口是模型单次请求能接收的最大 Token 总数，通常包括输入和输出。长上下文能力让模型可以阅读长文档、保留长对话，但并不意味着应该把所有内容都塞进去：第一，上下文越长，输入费用越高；第二，长上下文会增加延迟，尤其是需要处理大量 Token 时；第三，模型在超长上下文中可能忽略中间信息，出现“lost in the middle”现象；第四，工具定义、历史消息和检索文档会互相挤占空间，导致真正重要的信息被截断。因此必须做上下文预算管理。

一个实用的预算方法是：为每次请求设定总预算，例如模型窗口的 60%，再分配给 system 指令、工具定义、最近对话、检索文档和输出预留。输出预留不能省，否则模型可能因为剩余空间不足而截断或拒绝回答。对话历史可以采用滑动窗口加摘要，工具结果只保留必要字段，检索文档控制数量和长度，必要时先做本地过滤或重排。

```java
public class TokenBudget {
    private final int contextWindow;
    private final int reservedForOutput;
    private final int systemTokens;
    private final int toolTokens;

    public TokenBudget(int contextWindow, int reservedForOutput, int systemTokens, int toolTokens) {
        this.contextWindow = contextWindow;
        this.reservedForOutput = reservedForOutput;
        this.systemTokens = systemTokens;
        this.toolTokens = toolTokens;
    }

    public int availableForHistoryAndRetrieval() {
        return Math.max(0, contextWindow - reservedForOutput - systemTokens - toolTokens);
    }

    public boolean fits(int usedTokens) {
        return usedTokens <= availableForHistoryAndRetrieval();
    }

    // 示意：粗略估算，生产应使用对应模型的 Tokenizer
    public static int roughEstimate(String text) {
        int han = 0;
        int other = 0;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c >= 0x4e00 && c <= 0x9fff) han++;
            else other++;
        }
        return han + (int) Math.ceil(other / 3.5);
    }
}
```

上面的粗略估算只适合本地预览，真正计费和截断应使用模型 SDK 或官方 Tokenizer，因为不同模型对中文、代码、标点和特殊 Token 的切分差异很大。上下文管理会在后续的上下文工程文章中进一步展开。

## 四、KV Cache 与 Prompt Cache

大模型推理时，已经计算过的 Token 表示可以通过 KV Cache 复用，从而减少重复计算。服务端和部分 API 提供 Prompt Cache 能力：如果多次请求共享相同的前缀（例如长 system 指令、固定工具定义、相同的文档开头），缓存命中后可以减少输入成本和延迟。利用 Prompt Cache 的原则是把稳定内容放在前面、变化内容放在后面，保持消息前缀稳定，避免在 system 中插入时间戳或随机 ID 导致缓存失效。不同厂商的缓存最小长度、TTL、计费折扣和命中规则不同，需要以官方文档为准。

不过缓存不是万能的：缓存命中受前缀顺序、模型版本、请求路由和过期时间影响；如果为缓存而把大量无用内容固定在前缀，可能增加未命中时的成本。设计时应在实测中对比成本和延迟收益，并结合业务流量模式决定。

## 五、成本与延迟估算

模型调用成本通常由输入 Token 和输出 Token 分别计费，不同模型、上下文长度和缓存状态价格不同。Agent 系统还要计算工具调用、嵌入模型、重排模型、向量数据库和网络开销。延迟通常分为首 Token 延迟（TTFT）和生成延迟：TTFT 是从请求发出到收到第一个输出 Token 的时间，受网络、排队、输入处理影响；生成延迟与输出 Token 数、模型速度和并发有关。流式输出可以降低用户感知等待，但不会减少总生成时间。

| 指标 | 含义 | 优化手段 |
| --- | --- | --- |
| 输入 Token 成本 | 每次请求携带的上下文费用 | 精简提示、缓存前缀、摘要、裁剪 |
| 输出 Token 成本 | 生成内容的费用 | 限制 max_tokens、结构化输出、减少冗长 |
| TTFT | 首 Token 延迟 | 流式输出、减少输入、选择更快模型 |
| 总延迟 | 完整响应时间 | 控制输出长度、并发、模型路由 |
| 工具调用次数 | 多步 Agent 的额外成本 | 限制步数、合并调用、结果缓存 |
| 重试成本 | 失败重试的额外调用 | 幂等、退避、熔断、减少无效重试 |

```java
public record Usage(long inputTokens, long outputTokens) {}

public record ModelPrice(double inputPerMillion, double outputPerMillion) {
    public double cost(Usage usage) {
        return usage.inputTokens() / 1_000_000.0 * inputPerMillion
             + usage.outputTokens() / 1_000_000.0 * outputPerMillion;
    }
}

public class CostEstimator {
    private final ModelPrice price;
    public CostEstimator(ModelPrice price) { this.price = price; }

    // 示意：价格应来自官方文档并支持配置更新，不要写死在业务代码里
    public double estimate(Usage usage) {
        return price.cost(usage);
    }
}
```

上面的价格类只是结构示意，真实价格要放在配置中心并定期根据官方文档更新，不要凭记忆写死数字。成本治理还包括按租户、用户、会话和任务维度统计 Token 使用、设置日预算和单次任务上限、对高成本任务进行审批或降级到更便宜的模型、对重复查询做结果缓存。

## 六、生产实践与面试要点

生产实践中，第一，所有模型调用都要设置超时、最大输出和重试上限；第二，记录每次调用的模型、Token 用量、延迟、工具步数和结果状态，并做脱敏；第三，对提示词、工具定义和文档做缓存友好设计；第四，通过评测比较不同模型的质量、成本和延迟，不要只看单次调用价格；第五，关注上下文增长带来的成本和延迟非线性变化；第六，模型版本升级前做回归评测，防止行为漂移。面试中回答 LLM 基础，要能把 Token、上下文窗口、采样参数、成本和延迟串起来，说明它们如何影响 Agent 系统设计，并强调不确定性管理和预算控制。

## 参考来源

- [OpenAI API Documentation](https://platform.openai.com/docs/)
- [Anthropic API Documentation](https://docs.anthropic.com/)
- [Google Gemini API Documentation](https://ai.google.dev/gemini-api/docs)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
