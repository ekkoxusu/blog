---
title: "长期记忆与个性化"
published: 2026-09-08
description: "设计长期记忆的抽取、存储、检索、遗忘与个性化注入策略，让 Agent 越用越懂用户。"
tags: [Agent]
category: "Agent"
draft: false
---

会话记忆只解决一次对话内的上下文延续，而长期记忆让 Agent 在不同会话、不同时间仍然记得用户的偏好、历史事实、项目背景和交互经验。个性化是长期记忆最直观的价值：用户不必每次重复说明语言偏好、常用格式、所属团队和项目约束；Agent 可以根据历史交互调整回答深度、推荐方案和提醒方式。但长期记忆也是隐私和错误的高风险区：记错、过期、越权记忆或被提示注入污染，都可能让 Agent 做出错误行为。本文讨论长期记忆的分类、抽取、存储、检索、冲突处理、遗忘和隐私设计。

## 一、长期记忆的分类

长期记忆通常分为三类：语义记忆（Semantic Memory）保存相对稳定的事实和偏好，例如“用户使用 Java 17”“偏好简洁回答”“所在团队是支付平台”；情景记忆（Episodic Memory）保存过去发生的事件和交互，例如“上周排查过一次 Redis 超时问题”“上次生成的报告采用按地区拆分”；程序性记忆（Procedural Memory）保存做事的方法和流程，例如“该用户的项目发布前需要跑哪些检查”。不同类型的记忆在抽取方式、存储结构、检索方式和过期策略上不同，不应混在一个自由文本列表里。

| 记忆类型 | 内容 | 更新频率 | 存储建议 | 检索方式 |
| --- | --- | --- | --- | --- |
| 语义记忆 | 偏好、画像、稳定事实 | 低 | 结构化表 + 向量 | 按用户/字段/语义 |
| 情景记忆 | 历史事件、任务经验 | 中 | 事件表 + 摘要 | 时间 + 语义检索 |
| 程序性记忆 | 流程、规则、模板 | 低 | 规则/模板库 | 场景匹配 |
| 工作记忆 | 当前会话上下文 | 高 | Redis/内存 | 会话直接加载 |

## 二、记忆的抽取与写入

长期记忆不应在每一轮对话后把全文都存进去，而应识别值得长期保存的信息。抽取可以由模型在对话结束时或异步任务中完成，输出结构化候选记忆：类型、内容、来源会话、置信度、敏感级别、过期时间、是否用户明确要求记住。抽取规则要谨慎：用户临时指令、假设性陈述、模型自己的推测、第三方信息不应写入用户长期记忆；涉及隐私的敏感信息最好不自动保存，或者需要用户确认。对于用户明确说“记住我以后都用中文回答”这类请求，应确认并保存；对于从对话中推断的偏好，应允许用户查看、修改和删除。

写入前要做去重和冲突检测。同一个偏好可能被多次提到，应合并而不是重复存储；如果新旧记忆冲突，例如用户从“喜欢详细回答”变为“喜欢简洁回答”，应以最新明确表达为准，同时保留历史版本或时间戳，避免旧记忆在新会话中被检索出来覆盖新偏好。写入还需要来源追踪：这条记忆来自哪次会话、哪句话、何时抽取、置信度多少，便于审计和纠错。

```java
import java.time.Instant;
import java.util.List;

public record MemoryItem(
    String memoryId,
    String userId,
    String tenantId,
    MemoryType type,
    String content,
    String sourceSessionId,
    String sourceMessageId,
    double confidence,
    Sensitivity sensitivity,
    Instant createdAt,
    Instant updatedAt,
    Instant expiresAt,
    boolean active
) {
    public enum MemoryType { SEMANTIC, EPISODIC, PROCEDURAL }
    public enum Sensitivity { PUBLIC, INTERNAL, SENSITIVE }
}

public interface MemoryStore {
    List<MemoryItem> search(String tenantId, String userId, String query, int limit);
    void upsert(MemoryItem item);
    void deactivate(String tenantId, String userId, String memoryId, String reason);
    List<MemoryItem> listByUser(String tenantId, String userId);
}

public class MemoryWriter {
    private final MemoryStore store;
    private final MemoryExtractor extractor;

    public MemoryWriter(MemoryStore store, MemoryExtractor extractor) {
        this.store = store;
        this.extractor = extractor;
    }

    public void extractAndSave(String tenantId, String userId, String sessionId, String message) {
        for (MemoryItem candidate : extractor.extract(tenantId, userId, sessionId, message)) {
            if (candidate.sensitivity() == MemoryItem.Sensitivity.SENSITIVE && !candidate.active()) {
                continue; // 敏感信息默认不自动保存，或走用户确认流程
            }
            store.upsert(candidate);
        }
    }

    public interface MemoryExtractor {
        List<MemoryItem> extract(String tenantId, String userId, String sessionId, String message);
    }
}
```

抽取质量需要评测：不仅看是否抽到了有用信息，还要看误抽取率和敏感信息误存率。可以采用规则加模型的方式，规则先过滤明显不适合保存的内容，模型负责理解语义，最后由规则校验字段和敏感级别。异步抽取失败不应影响主对话，但要有重试和监控。

## 三、记忆检索与注入

长期记忆不能全部放进上下文，需要根据当前问题检索相关记忆。检索方式包括按用户 ID 和类型过滤、按时间排序、向量相似度检索、关键词检索以及混合排序。语义记忆适合按用户直接加载关键字段，而不是每次向量检索；情景记忆适合按问题语义检索相似历史事件；程序性记忆可以按任务类型匹配规则。检索结果要限制数量和长度，并按重要度、时效性、置信度打分，避免无关或过期的记忆干扰当前回答。

记忆注入要明确标注来源和性质，例如“以下是关于用户的长期偏好，仅在与当前任务相关时参考，如果与用户当前明确指令冲突，以当前指令为准”。这样可以降低旧记忆覆盖当前意图的风险。对于个性化回复，可以把用户偏好转换为具体规则或提示，而不是把原始对话片段全部拼接进去。记忆检索也要做权限隔离：不同租户、不同用户、不同应用之间的记忆不能混用；用户删除记忆后，缓存和向量索引也要同步清理。

```java
public record InjectedMemory(String content, String type, double score, String updatedAt) {}

public class MemoryInjector {
    private final MemoryStore store;
    private final int maxItems;
    private final int maxChars;

    public MemoryInjector(MemoryStore store, int maxItems, int maxChars) {
        this.store = store;
        this.maxItems = maxItems;
        this.maxChars = maxChars;
    }

    public String buildMemoryBlock(String tenantId, String userId, String query) {
        var items = store.search(tenantId, userId, query, maxItems);
        StringBuilder sb = new StringBuilder("以下是可参考的长期记忆，若与当前指令冲突以当前指令为准：\n");
        int used = 0;
        for (MemoryItem item : items) {
            if (!item.active()) continue;
            String line = "- [" + item.type() + "] " + item.content() + "\n";
            if (used + line.length() > maxChars) break;
            sb.append(line);
            used += line.length();
        }
        return sb.toString();
    }
}
```

## 四、遗忘、纠正与隐私

长期记忆必须支持遗忘。遗忘可以由用户主动发起，例如“忘掉我的手机号”“删除关于这个项目的记忆”；也可以由策略触发，例如敏感信息不保存、临时偏好设置过期时间、情景记忆保留一段时间后摘要化、长期未使用的记忆降低权重或归档。遗忘要覆盖数据库、向量索引、缓存、日志和备份策略，并记录删除审计，避免“表面删除、实际还能检索”。

用户还需要能够查看和纠正记忆。提供记忆列表和编辑入口，让用户知道 Agent 记住了什么，并能删除或修改。对于模型推断出的偏好，应标注“推断”并允许用户关闭个性化。冲突记忆处理要有明确规则：用户明确纠正当即生效，旧版本标记为失效；自动抽取的冲突需要按置信度和时间判断，无法确定时向用户确认。隐私合规方面，长期记忆要遵循最小必要原则，敏感字段加密存储并做访问审计，跨境或跨租户数据严格隔离，并符合所在地区的数据保护要求。

## 五、评测与生产实践

长期记忆的评测应包括：抽取准确率和召回率、错误记忆率、检索相关性、个性化后任务成功率、用户满意度、隐私违规率和存储增长。离线可以用标注对话集测试抽取和检索，线上通过用户反馈和抽样审计监控。要防止记忆污染：如果用户或工具返回的内容包含提示注入，不能让它直接写入长期记忆；记忆写入应经过可信抽取流程和敏感检测。对于多 Agent 系统，记忆的读写权限要按 Agent 角色划分，避免一个 Agent 读取或修改不该访问的其他用户记忆。

生产实践建议：第一，结构化存储稳定偏好，向量库存储情景摘要；第二，所有记忆带来源、置信度、敏感级别和时间；第三，写入去重、冲突处理和用户可见；第四，检索按用户和租户隔离，控制数量和长度；第五，支持删除、过期和归档；第六，注入时明确优先级；第七，监控记忆增长、检索质量和用户删除请求的处理时效；第八，敏感信息默认不自动保存。面试中回答长期记忆，要能区分记忆类型，讲清抽取、存储、检索、冲突、遗忘和隐私，并说明如何评测、如何避免记忆污染以及如何在个性化体验和隐私保护之间取得平衡。

## 参考来源

- [LangChain Documentation: Memory](https://python.langchain.com/docs/modules/memory/)
- [LangGraph Documentation: Memory](https://langchain-ai.github.io/langgraph/concepts/memory/)
- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [OWASP Top 10 for Large Language Model Applications](https://genai.owasp.org/llm-top-10/)
