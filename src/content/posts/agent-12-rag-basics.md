---
title: "RAG 基础：切分、Embedding、向量检索与重排"
published: 2026-04-21
description: "从文档切分、Embedding 到向量检索和重排，搭建完整 RAG 基础链路。"
tags: [Agent]
category: "Agent"
draft: false
---

RAG（Retrieval-Augmented Generation，检索增强生成）是在不微调模型的情况下，让模型基于外部知识回答问题的主流方案。它的基本流程是：把文档切分、向量化并存入向量库；用户提问时检索相关内容，拼接到提示词中，让模型基于检索结果生成回答。听起来简单，但真正决定效果的是切分策略、Embedding 模型选择、检索方式、重排和上下文组织。很多 RAG Demo 能回答几个预设问题，换成真实企业文档就出现答非所问、引用错误、找不到最新版本或回答与文档矛盾。本文从零梳理 RAG 的基础链路和关键决策点，为下一篇生产化与评测打基础。

## 一、RAG 的完整链路

一个基础 RAG 系统包含离线索引和在线查询两条链路。离线阶段：文档采集与解析，去除页眉页脚、目录和无关 HTML；按语义或结构切分成块；为每个块生成 Embedding；把文本、向量和元数据写入向量库或支持向量检索的数据库；建立全文索引以支持关键词检索。在线阶段：对用户问题做改写或扩展；生成问题向量；在向量库中检索 Top-K 相关块；可选地做关键词检索和混合检索；对结果去重、重排和过滤权限；把选中的片段按预算拼入提示词；模型生成答案并给出引用；最后记录日志和反馈。

```text
离线索引：
文档 -> 解析清洗 -> 切分 -> Embedding -> 向量库/全文索引 + 元数据
在线查询：
问题 -> 改写/向量化 -> 向量检索 + 关键词检索 -> 合并去重 -> 重排
     -> 权限与新鲜度过滤 -> 上下文组装 -> LLM 生成 -> 引用与评测
```

## 二、文档切分策略

切分是把长文档拆成适合检索和模型阅读的片段。切分粒度太粗，一个片段包含多个主题，检索精度低且占用上下文；切分太细，片段缺少上下文，模型难以理解。常见策略包括：固定长度切分，按 Token 或字符数加重叠窗口；按结构切分，例如标题、章节、段落、列表和表格；按语义切分，用模型判断段落边界；递归切分，优先按标题和段落切，再按句子，最后按长度兜底。

| 切分策略 | 优点 | 缺点 | 适用场景 |
| --- | --- | --- | --- |
| 固定长度+重叠 | 实现简单、块大小可控 | 可能切断语义 | 通用文本、快速原型 |
| 按标题/章节 | 结构清晰、上下文完整 | 章节长度不均 | 文档、手册、规范 |
| 按段落/句子 | 语义较完整 | 短段落可能信息不足 | 文章、FAQ |
| 语义切分 | 主题边界准确 | 成本高、速度慢 | 高质量知识库 |
| 父子块 | 检索小块、返回大块 | 实现复杂 | 长文档问答 |

生产 RAG 常用“父子块”或“小块检索、大块生成”：把文档切成较小的子块用于向量检索，同时保存其所属的父块或章节；命中子块后，把父块或相邻块一起提供给模型，既保证检索精度又保留上下文。每个块应保存元数据：文档 ID、标题、章节路径、版本、更新时间、权限标签、来源 URL、页码等，用于过滤、引用和更新。重叠窗口可以缓解边界切断问题，但重叠过大会增加索引体积和重复召回，通常设置 10% 到 20% 左右并根据效果调整。

```java
public record Chunk(
    String chunkId,
    String docId,
    String title,
    String sectionPath,
    String content,
    int startOffset,
    int endOffset,
    java.util.Map<String, String> metadata
) {}

public class HeadingChunker {
    private final int maxChars;
    private final int overlap;

    public HeadingChunker(int maxChars, int overlap) {
        this.maxChars = maxChars;
        this.overlap = overlap;
    }

    // 简化示例：实际需解析 Markdown/HTML/PDF 结构并处理表格、代码块和页眉页脚
    public java.util.List<Chunk> split(String docId, String title, String text) {
        var chunks = new java.util.ArrayList<Chunk>();
        String[] sections = text.split("(?m)(?=^#{1,6}\\s)");
        int seq = 0;
        for (String section : sections) {
            String trimmed = section.trim();
            if (trimmed.isEmpty()) continue;
            int start = 0;
            while (start < trimmed.length()) {
                int end = Math.min(trimmed.length(), start + maxChars);
                String piece = trimmed.substring(start, end);
                chunks.add(new Chunk(docId + "-" + seq, docId, title, extractHeading(trimmed),
                    piece, start, end, java.util.Map.of("seq", String.valueOf(seq))));
                seq++;
                if (end == trimmed.length()) break;
                start = Math.max(end - overlap, start + 1);
            }
        }
        return chunks;
    }

    private String extractHeading(String section) {
        int idx = section.indexOf('\n');
        return idx > 0 ? section.substring(0, idx).trim() : "";
    }
}
```

真实切分还要处理表格（按行列或 Markdown 表示保留结构）、代码块（不要从中间截断）、PDF 解析质量、扫描件的 OCR 以及多语言混排。切分质量往往比换一个更贵的模型更能影响 RAG 效果。

## 三、Embedding 与向量检索

Embedding 是把文本映射为高维向量，语义相近的文本在向量空间中距离更近。选择 Embedding 模型要考虑语言支持、维度、上下文长度、效果评测、调用成本和是否支持本地部署。中文场景要确认模型对中文语义和领域术语的效果；代码、表格、多语言文档也要选择匹配的模型。向量检索常用余弦相似度、内积或欧氏距离，具体取决于模型训练方式和向量库配置。检索时通常取 Top-K，例如 10 到 50 个候选，再通过重排和过滤缩小到 3 到 8 个片段进入上下文。

```java
import org.springframework.ai.document.Document;
import org.springframework.ai.embedding.EmbeddingModel;
import java.util.List;

public class IndexingService {
    private final EmbeddingModel embeddingModel;
    private final VectorStore vectorStore;

    public IndexingService(EmbeddingModel embeddingModel, VectorStore vectorStore) {
        this.embeddingModel = embeddingModel;
        this.vectorStore = vectorStore;
    }

    public void index(List<Chunk> chunks) {
        List<Document> docs = chunks.stream().map(c -> new Document(
            c.chunkId(),
            c.content(),
            java.util.Map.of("docId", c.docId(), "title", c.title(),
                "section", c.sectionPath(), "seq", String.valueOf(c.startOffset()))
        )).toList();
        // Spring AI VectorStore 会调用 EmbeddingModel 生成向量并写入底层向量库
        vectorStore.add(docs);
    }
}
```

向量检索的局限包括：对精确关键词、数字、编号、错误码、专有名词不敏感；不同语言的语义匹配效果可能不稳定；向量索引近似搜索可能召回不到最相关结果；元数据过滤如果做得晚，可能导致过滤后候选不足。因此生产系统通常结合关键词检索（BM25 或数据库全文索引）做混合检索，并对结果去重、重排和过滤。

## 四、重排与上下文组装

检索出 Top-K 候选后，直接全部塞给模型会造成噪声和成本。重排（Rerank）使用交叉编码器或专门的重排模型，对“问题—候选片段”逐一打分，再按分数排序，通常能把最相关的结果排到前面。重排模型比向量检索慢，但只对少量候选执行，因此整体可接受。除了模型重排，还可以做规则重排：标题命中加权、时间新鲜度加权、权威来源加权、关键词覆盖度加权、去重和多样性控制。

上下文组装要按 Token 预算选择片段，给每个片段编号并标注来源，要求模型在回答中引用编号。片段之间可以加分隔符，避免内容混淆；对于长文档，可以附上标题和章节路径帮助模型理解上下文。提示词应明确要求“如果检索内容不足以回答，请说明不知道，不要编造”，并尽量提供最新、权限允许的片段。对于多问题或复杂问题，可以做查询改写、子问题分解和多轮检索。

## 五、常见问题与实践建议

第一，切分不合理：片段缺少上下文或主题混杂。应结合父子块、标题路径和重叠窗口。第二，Embedding 与查询语言不匹配：中文知识库使用英文模型可能导致效果差，应做评测选择。第三，只做向量检索：精确编号和关键词可能查不到，应加入关键词检索和混合排序。第四，召回不足或噪声太多：增加候选数并重排，使用元数据过滤。第五，忽略文档版本：旧版本文档仍在库中导致回答过时，应保存版本并优先最新版本。第六，引用不可追溯：回答没有来源或来源错误，应保存文档 ID、标题、章节和链接。第七，没有评测：只凭感觉调参，应建立问答评测集，统计命中率、答案正确率和引用准确率。第八，权限问题：不同用户能看到的文档不同，检索和生成前必须做权限过滤。

## 六、从 Demo 到可用系统的检查清单

一个 RAG Demo 往往只需要几百行代码，但要成为可用系统，需要逐项检查：文档来源是否可追溯和更新，解析是否保留标题、表格和版本，切分是否覆盖长文档和代码块，向量模型是否适应当前语言和领域，索引重建是否支持增量更新和回滚，检索是否支持权限过滤和元数据过滤，是否具备关键词与向量混合检索，是否有重排和去重，上下文是否控制 Token 和引用编号，模型是否被要求只基于检索内容回答并承认不知道，答案是否带来源，失败样本是否进入评测集并持续迭代。把这些检查项固化到上线流程中，可以避免很多“Demo 看起来不错、上线后答非所问”的问题。

## 七、面试要点小结

面试中回答 RAG，可以按“离线索引—在线检索—重排—生成—评测”展开，重点讲清切分策略、Embedding 选型、向量检索与关键词检索的互补、重排的作用、权限和版本管理。能结合具体场景说明为什么选择父子块、混合检索和引用约束，并指出常见失败模式，会体现你对 RAG 全链路的理解。

## 参考来源

- [Spring AI Reference Documentation: Retrieval Augmented Generation](https://docs.spring.io/spring-ai/reference/api/retrieval-augmented-generation.html)
- [LangChain4j Documentation: RAG](https://docs.langchain4j.dev/tutorials/rag)
- [OpenAI API Documentation: Embeddings](https://platform.openai.com/docs/guides/embeddings)
- [Sentence Transformers Documentation](https://www.sbert.net/)
