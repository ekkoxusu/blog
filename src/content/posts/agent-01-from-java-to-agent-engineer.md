---
title: "从 Java 开发到 Agent 工程师：能力地图与学习路线"
published: 2026-01-01
description: "为 Java 开发者画出 Agent 工程师能力地图，给出 35 篇体系的学习路径与阶段目标。"
tags: [Agent]
category: "Agent"
draft: false
---

过去十年，Java 开发者熟悉的是 Spring、MySQL、Redis、消息队列、微服务和稳定性治理。到了 2026 年，大模型和 Agent 正在把软件形态从“人操作界面”推向“人表达目标、系统规划并执行”。对 Java 工程师来说，这既是挑战也是机会：Agent 系统仍然需要服务治理、状态管理、数据持久化、权限安全、可观测性和高可用，而这些正是后端开发者的强项；同时，Agent 又引入了模型调用、上下文工程、工具协议、评测和不确定性管理等新问题。本文作为整个 35 篇体系的开篇，先讲清楚 Agent 工程师到底做什么、需要哪些能力，再给出一条适合 Java 开发者的系统学习路线。

## 一、Agent 工程师在做什么

Agent 并不是简单的“调用一次大模型接口”。一个可上线的 Agent 通常包含几个部分：模型或模型路由、提示词与系统指令、工具集合、上下文与记忆、规划与执行循环、状态存储、安全与权限、监控与评测。用户给出一个目标后，Agent 会理解意图、拆解任务、选择工具、观察结果、修正计划，必要时暂停等待人工确认，最终交付结果或把任务交给后台继续执行。与普通 CRUD 服务相比，Agent 的特点是输入输出不确定、调用链动态、外部副作用多、成本随上下文波动，而且错误可能以“看似合理的幻觉”形式出现。

| 维度 | 传统 Java 后端 | Agent 系统 |
| --- | --- | --- |
| 输入 | 结构化请求 | 自然语言、文件、多轮上下文 |
| 执行路径 | 代码确定 | 模型动态决定，路径不固定 |
| 依赖 | 数据库、缓存、RPC | 模型 API、向量库、工具服务、沙箱 |
| 正确性 | 确定性校验 | 概率输出，需要评测和护栏 |
| 性能指标 | QPS、P99 | 任务成功率、步数、Token 成本、延迟 |
| 状态 | 请求级或无状态 | 会话、任务、检查点、长期记忆 |

因此，Agent 工程师不是“会写提示词的人”，而是能够在不确定性条件下构建可靠系统的工程师。你需要把后端工程能力迁移到新的执行模型上：用状态机管理任务，用幂等和重试应对工具失败，用权限和沙箱控制副作用，用评测和监控保证质量，用成本治理控制每次调用的开销。

## 二、能力地图：六个能力域

可以把 Agent 工程师的能力拆成六个域。第一，模型基础：理解 Token、上下文窗口、采样参数、消息角色、结构化输出、函数调用、成本与延迟，知道不同模型的边界和限制。第二，Agent 范式：掌握 ReAct、Plan-and-Execute、Reflection、Agent Loop、状态机、Human-in-the-loop，以及多步工具调用的可靠性设计。第三，知识增强：掌握上下文工程、会话记忆、长期记忆、RAG 的切分、Embedding、向量检索、重排、权限过滤和评测。第四，工具与协议：理解 Function Calling、MCP、A2A、AG-UI、浏览器自动化、代码执行器和工具设计规范，能够设计安全可控的工具边界。第五，Java 技术栈：能够使用 Spring AI、LangChain4j、MCP Java SDK、SSE、异步任务、可观测性和容错组件构建服务。第六，工程化与质量：掌握工作流编排、多 Agent 协作、长任务、沙箱、脱敏、审计、监控、降级、评测集、回归测试和成本配额。

| 能力域 | 核心问题 | 对应模块 |
| --- | --- | --- |
| 模型基础 | 如何调用、如何控制成本与输出 | M1 基础认知 |
| Agent 范式 | 如何规划、行动、反思与暂停 | M2 核心范式 |
| 上下文与记忆 | 如何让模型看到正确信息 | M3 上下文与记忆 |
| 工具与协议 | 如何连接外部世界并保证安全 | M4 协议与工具生态 |
| Java 技术栈 | 如何落地到 Spring/Java 服务 | M5 Java Agent 技术栈 |
| 工程化与质量 | 如何编排、评测、监控和治理 | M6 高级模式、M7 质量安全评测 |

## 三、适合 Java 开发者的学习路线

整个系列分为 8 个模块共 35 篇，建议按顺序阅读，但不必等到全部学完再动手。第一阶段是建立认知和跑通最小闭环：学习 M1 的模型基础、提示词、结构化输出和函数调用，用 Java 写一个不依赖框架的单轮工具调用示例，理解消息协议和工具注册表。第二阶段是掌握 Agent 核心循环：学习 ReAct、Plan-and-Execute、Reflection 和状态机，把单轮工具调用扩展成多步循环，并加上超时、重试、幂等和人工确认。第三阶段是补齐上下文、记忆和 RAG：理解上下文预算、会话持久化、文档切分、向量检索和重排，做一个可用的知识库问答 Demo。

第四阶段是工具生态和 Java 技术栈：学习 MCP、工具权限、沙箱、AG-UI/A2A，再用 Spring AI 和 LangChain4j 把前面的原理落到框架里，接入流式输出、异步任务、可观测性和成本统计。第五阶段是高级模式和工程化：学习工作流编排、多 Agent 协作、长任务、长期记忆、编码 Agent，并重点补上 Prompt Injection 防护、评测、沙箱、审计、监控和降级。第六阶段是实战和求职：完成三个可展示的项目，整理架构演进故事和作品集，准备系统设计题和面试题。

```java
import java.util.List;
import java.util.Map;

// 开篇示例：一个最小的 Agent 循环骨架，具体模型调用与工具执行由后续文章展开
public class MinimalAgentLoop {
    private final ModelClient model;
    private final Map<String, Tool> tools;
    private final int maxSteps;

    public MinimalAgentLoop(ModelClient model, Map<String, Tool> tools, int maxSteps) {
        this.model = model;
        this.tools = tools;
        this.maxSteps = maxSteps;
    }

    public String run(String goal) {
        List<Message> messages = new java.util.ArrayList<>();
        messages.add(Message.system("你是一个谨慎的任务助手，必要时调用工具，并在完成后给出结论。"));
        messages.add(Message.user(goal));
        for (int step = 0; step < maxSteps; step++) {
            ModelResponse response = model.chat(messages);
            messages.add(response.assistantMessage());
            if (!response.hasToolCalls()) {
                return response.content();
            }
            for (ToolCall call : response.toolCalls()) {
                Tool tool = tools.get(call.name());
                String observation = tool == null ? "unknown tool" : tool.execute(call.arguments());
                messages.add(Message.tool(call.id(), observation));
            }
        }
        return "达到最大步数仍未完成，请缩小任务范围或请求人工协助。";
    }

    public interface ModelClient { ModelResponse chat(List<Message> messages); }
    public interface Tool { String execute(String argumentsJson); }
    public record Message(String role, String content, String toolCallId) {
        static Message system(String c) { return new Message("system", c, null); }
        static Message user(String c) { return new Message("user", c, null); }
        static Message tool(String id, String c) { return new Message("tool", c, id); }
    }
    public record ToolCall(String id, String name, String arguments) {}
    public record ModelResponse(String content, java.util.List<ToolCall> toolCalls) {
        boolean hasToolCalls() { return toolCalls != null && !toolCalls.isEmpty(); }
        Message assistantMessage() { return new Message("assistant", content, null); }
    }
}
```

这段代码没有绑定任何厂商 SDK，目的是先建立“模型输出—工具调用—观察结果—继续推理”的心智模型。后续文章会把这里的 `ModelClient` 替换成真实的 Spring AI 或 LangChain4j 调用，把工具注册表、权限校验、重试、超时、状态持久化和可观测性逐步补齐。

## 四、如何避免学习走偏

第一，不要只学提示词技巧而忽视工程能力。提示词很重要，但生产系统的稳定性来自状态管理、工具权限、评测、监控和成本治理。第二，不要一开始就追求多 Agent 和复杂工作流。单个 Agent 加两三个可靠工具，能解决真实问题并做好评测，比十个互相调用的 Agent 更有价值。第三，不要忽略传统后端能力。事务、幂等、消息队列、缓存、限流、熔断、日志和链路追踪在 Agent 系统中仍然适用，而且往往决定系统能否上线。第四，保持对模型和框架变化的敏感度。2026 年模型 API、MCP、A2A、Spring AI 和 LangChain4j 都在快速演进，学习时以官方文档为准，不迷信过时教程，也不要编造不存在的接口。第五，尽早做项目和写复盘。每学完一个模块，就把能力落到一个小项目里，记录问题、取舍和效果数据，这些最终会成为作品集和面试素材。

## 五、面试与求职视角

从 Java 后端转向 Agent 工程师，简历上最有说服力的不是“熟悉 Prompt”，而是“做过什么 Agent 系统、解决了什么业务问题、如何评测和治理”。例如：为一个知识库问答系统设计 RAG 链路，命中率从多少提升到多少；为工单自动化 Agent 设计工具权限和人工审批，减少多少人工处理时间；为多步任务加上幂等、重试和检查点，任务成功率提升多少；通过缓存、上下文裁剪和模型路由把单次任务成本降低多少。面试官通常关心你能否在不确定环境下做工程取舍，因此要把传统后端的稳定性经验和大模型应用的新问题结合起来讲。

## 六、本篇小结

Agent 工程师的核心竞争力，是“模型能力理解 + Agent 范式掌握 + Java 工程落地 + 质量安全治理”的组合。接下来的 34 篇会沿着基础认知、核心范式、上下文与记忆、协议与工具、Java 技术栈、高级模式、质量评测和实战求职逐步展开。建议你边读边写代码，每篇至少完成一个可运行示例或设计文档，最后把三个实战项目打磨成可演示、可讲解、可量化的作品。

## 参考来源

- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [LangChain4j Documentation](https://docs.langchain4j.dev/)
- [Model Context Protocol Documentation](https://modelcontextprotocol.io/)
- [OpenAI API Documentation](https://platform.openai.com/docs/)
