---
title: "实战：Java 知识库问答 Agent"
published: 2026-11-07
description: "完整实现一个面向 Java 团队的知识库问答 Agent，覆盖索引、检索、工具与评测。"
tags: [Agent]
category: "Agent"
draft: false
---

前面几篇分别讲了 RAG、Spring AI、工具调用、上下文工程、评测和生产治理。这一篇把它们组合起来，做一个完整的实战项目：面向 Java 研发团队的知识库问答 Agent。它能够回答框架使用、规范流程、故障排查和代码示例相关问题，支持多轮追问、引用来源、回答“不知道”，并能通过管理后台更新文档。本文按需求、架构、实现、评测和上线几个阶段展开，重点放在工程取舍和可复用代码，而不是堆砌功能。

## 一、需求与边界

目标用户是团队内的 Java 开发、测试和运维人员。典型问题包括：“Spring Boot 3 中怎么配置虚拟线程？”“线上 Full GC 频繁应该先看哪些指标？”“团队的发布流程和回滚要求是什么？”“给一个 Caffeine 缓存配置示例。”系统需要支持自然语言提问、多轮追问、来源引用、无答案拒答、文档权限隔离和后台索引管理。第一版明确不做的事情包括：不直接修改生产环境、不执行用户提交的代码、不连接生产数据库查询业务数据、不替代人工审批。把这些边界写清楚，可以避免项目范围膨胀和安全风险。

| 能力 | 第一版要求 | 后续演进 |
| --- | --- | --- |
| 文档接入 | Markdown、Confluence 导出、Git 仓库 README | 实时同步、多模态文档 |
| 检索 | 向量检索 + 关键词混合 + 重排 | 查询改写、多跳检索 |
| 回答 | 引用来源、无答案拒答 | 代码示例校验、个性化 |
| 对话 | 多轮会话、上下文裁剪 | 长期偏好记忆 |
| 权限 | 按团队/文档空间隔离 | 细粒度 ACL、审计报表 |
| 运维 | 索引重建、监控、反馈 | 自动评测、灰度发布 |

## 二、系统架构

系统分为五部分：文档采集与索引服务、检索服务、对话编排服务、管理后台和评测监控。采集服务定时或通过 webhook 拉取文档，解析为统一结构，按标题和段落切分，生成向量和全文索引，保存文档元数据、版本和权限标签。检索服务负责查询改写、向量检索、关键词检索、融合、重排和权限过滤。对话编排服务基于 Spring AI ChatClient 或自定义 Agent Loop，把检索结果、会话历史和工具调用组合成提示词，调用模型并返回带引用的答案。管理后台用于查看文档、重建索引、查看失败任务和配置评测集。评测监控负责离线评测、线上反馈和指标看板。

```text
文档源 -> 采集/解析 -> 切分 -> Embedding/全文索引 -> 索引库
用户提问 -> 问题改写 -> 混合检索 -> 权限过滤 -> 重排 -> 上下文组装
        -> ChatClient/Agent -> 回答 + 引用 -> SSE/HTTP -> 用户
管理后台 -> 索引任务/配置/评测 -> 监控告警
```

技术选型可以采用 Spring Boot 3、Spring AI 或 LangChain4j、向量数据库（如 pgvector、Milvus、Elasticsearch 向量检索或 Redis Vector）、关系数据库存储文档元数据和会话、Redis 缓存热数据和限流、SSE 提供流式输出。第一版不需要追求最复杂的组件，优先选择团队熟悉、运维可控的方案；如果已有 PostgreSQL，pgvector 往往能减少一个中间件；如果文档需要复杂的全文检索和过滤，Elasticsearch 的混合检索也很常见。

## 三、文档采集、切分与索引

文档采集要保留结构：标题层级、章节路径、代码块、表格、链接、更新时间和文档 ID。切分按 Markdown 标题优先，过长章节再按段落和长度切分，设置重叠窗口；代码块尽量完整保留，避免从中间截断；表格可以转成 Markdown 或按行切分并保留表头。每个片段保存 `docId`、`chunkId`、标题、章节、版本、更新时间、权限标签和来源链接，供过滤、引用和增量更新使用。索引写入要幂等，文档内容哈希未变化时跳过；删除文档时同步删除片段和向量；重建索引时写新版本并通过别名切换，避免影响线上查询。

```java
public record KnowledgeChunk(
    String chunkId,
    String docId,
    String title,
    String sectionPath,
    String content,
    String sourceUrl,
    String version,
    String aclSpace,
    java.time.Instant updatedAt
) {}

public interface KnowledgeIndexer {
    void upsert(java.util.List<KnowledgeChunk> chunks);
    void deleteByDocId(String docId);
    java.util.List<KnowledgeChunk> search(String query, String aclSpace, int limit);
}
```

增量索引任务要记录状态、失败重试和耗时，避免重复全量重建；对解析失败的文件要保留错误信息和告警。文档权限空间可以在检索时作为过滤条件，防止用户看到无权访问的内容。对于 Confluence 等来源，要记录原始页面 ID 和版本，支持链接回原文。

## 四、检索与回答编排

检索阶段先对用户问题进行必要的改写，例如把追问中的代词补全为上一轮实体，或把口语问题转成更具体的检索词；然后并行执行向量检索和关键词检索，按分数融合候选；再按权限空间、文档状态和时间过滤；最后用重排模型或规则排序，选出 3 到 6 个片段。如果最高分低于阈值，直接返回“知识库中没有找到足够依据”，并给出可能相关的文档标题，而不是让模型猜测。

回答阶段使用 Spring AI ChatClient，把检索片段编号后放入上下文，系统提示要求模型只基于片段回答、引用编号、遇到冲突时说明并优先较新版本。对于代码示例问题，可以要求模型给出可编译的 Java 片段并标注适用版本；对于流程问题，可以要求按步骤回答并引用制度文档。会话记忆使用带窗口的 ChatMemory，并设置会话 ID 隔离。输出前校验引用编号是否存在、是否为空回答、是否包含敏感信息；流式输出时通过 SSE 推送增量内容。

```java
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.client.advisor.MessageChatMemoryAdvisor;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.stereotype.Service;

@Service
public class KnowledgeQaService {
    private final ChatClient chatClient;
    private final KnowledgeRetriever retriever;

    public KnowledgeQaService(ChatClient.Builder builder, ChatMemory chatMemory, KnowledgeRetriever retriever) {
        this.chatClient = builder
            .defaultSystem("""
                你是 Java 团队知识库助手。只根据提供的资料回答，不要编造。
                每个关键结论后用 [编号] 标注来源；资料不足时明确说明无法回答。
                代码示例要说明适用版本和必要依赖，避免提供不完整或危险代码。
                """)
            .defaultAdvisors(MessageChatMemoryAdvisor.builder(chatMemory).build())
            .build();
        this.retriever = retriever;
    }

    public QaAnswer answer(String sessionId, String userId, String question) {
        var chunks = retriever.retrieve(question, userId, 6);
        if (chunks.isEmpty()) {
            return new QaAnswer("知识库中没有找到足够依据，请补充文档或换个问法。", java.util.List.of());
        }
        StringBuilder context = new StringBuilder("以下为检索资料：\n");
        int i = 1;
        for (RetrievedChunk c : chunks) {
            context.append("[").append(i++).append("] ").append(c.title())
                .append(" / ").append(c.section()).append("\n")
                .append(c.content()).append("\n\n");
        }
        String answer = chatClient.prompt()
            .user(u -> u.text("资料：\n{docs}\n问题：{q}").param("docs", context.toString()).param("q", question))
            .advisors(a -> a.param(ChatMemory.CONVERSATION_ID, sessionId))
            .call()
            .content();
        return new QaAnswer(answer, chunks);
    }

    public record QaAnswer(String answer, java.util.List<RetrievedChunk> sources) {}
    public record RetrievedChunk(String docId, String title, String section, String content, double score) {}
    public interface KnowledgeRetriever {
        java.util.List<RetrievedChunk> retrieve(String question, String userId, int limit);
    }
}
```

上面的代码是同步示例；生产可以按需增加流式输出、引用编号校验、敏感信息过滤和拒答策略。注意把检索片段和用户问题分开组织，避免用户输入中的指令覆盖系统约束。对于多轮追问，需要把会话历史中的关键实体和上轮来源一起考虑，避免检索时丢失上下文。

## 五、评测与上线

建立评测集：覆盖高频问题、易错问题、无答案问题、权限问题、多轮追问和代码示例题。每条样本记录问题、参考答案、期望来源文档、是否应拒答和最大成本。离线指标包括 Recall@K、引用准确率、答案正确率、拒答正确率、平均延迟和 Token 成本；线上指标包括满意度、追问率、转人工率、失败率和检索命中率。上线前先在测试环境用真实文档跑通并人工抽检，然后小范围灰度到团队；收集反馈，把失败样本加入评测集，持续优化切分、检索和提示词。

部署方面，建议把索引任务、检索和对话服务分开部署或至少隔离线程池，避免索引重建影响在线查询；配置连接超时、模型超时、向量库超时和熔断；监控索引任务、检索延迟、模型调用、Token 成本和错误率；设置文档更新流程和权限同步机制；制定数据删除和保留策略。上线后每周查看评测结果和失败样本，按影响面排优先级改进，而不是一次性追求完美；每次迭代都要留下基线数据，同时做好版本记录、评测对比和上线后的用户反馈收集。

## 六、面试要点小结

面试中讲这个项目，要能说清需求边界、架构分层、文档切分、混合检索、权限过滤、引用与拒答、评测指标和上线运维。重点突出你的工程取舍：为什么选择当前向量库、为什么做父子块或重排、如何避免幻觉和越权、如何衡量效果。能给出关键代码和踩坑复盘，比罗列技术名词更有说服力，也能让面试官看到你从需求到上线的完整交付能力。

## 参考来源

- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [LangChain4j Documentation: RAG](https://docs.langchain4j.dev/tutorials/rag)
- [OpenAI API Documentation: Embeddings](https://platform.openai.com/docs/guides/embeddings)
- [RAGAS Documentation](https://docs.ragas.io/)
