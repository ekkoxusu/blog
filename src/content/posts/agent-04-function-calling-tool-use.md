---
title: "Function Calling / Tool Use 原理与 Java 实现"
published: 2026-01-31
description: "拆解工具调用的协议流程，用 Java 手写一个可扩展的 Tool Registry 与调度器。"
tags: [Agent]
category: "Agent"
draft: false
---

Function Calling（在部分厂商文档中称为 Tool Use）是大模型从“聊天”走向“行动”的关键能力。模型本身不能直接访问数据库、调用接口或执行代码，它只能根据工具描述生成结构化的调用意图，由应用程序负责执行并把结果返回给模型。理解这个协议流程，是构建 Agent 的基础。很多初学者的代码把工具执行写死在 if-else 里，或者直接把模型生成的内容拼进 SQL、命令行，结果要么扩展困难，要么存在严重安全风险。本文先讲清工具调用的消息流转，再用 Java 实现一个带注册、参数校验、错误处理和审计的 Tool Registry。

## 一、工具调用的完整流程

一次典型的工具调用包含以下步骤：第一，应用在请求中提供工具定义，包括工具名称、自然语言描述和 JSON Schema 参数；第二，模型判断是否需要调用工具，如果需要，返回一个或多个 tool call，包含调用 ID、工具名称和 JSON 参数；第三，应用解析 tool call，按名称找到对应工具，校验参数和权限后执行；第四，应用把执行结果以 tool 角色消息返回给模型，并带上对应的调用 ID；第五，模型根据工具结果继续推理，可能再次调用工具，直到给出最终回答。整个过程中，模型不直接执行任何副作用操作，真正的执行权在应用手里，这也是安全控制的关键点。

```text
用户消息 + 工具定义
        |
        v
   LLM 推理 ---- 需要工具? ----否----> 最终回复
        |是
        v
  tool_calls: [{id, name, arguments}]
        |
        v
  Java 应用：查找工具 -> 校验 Schema/权限 -> 执行 -> 捕获异常/超时
        |
        v
  tool 消息（带 tool_call_id）回传模型
        |
        +----> 继续下一轮推理
```

不同模型和 API 的字段命名略有差异：有的使用 `tool_calls`、`function.name`、`function.arguments`，有的使用 content block 的 `tool_use`、`tool_result`。但核心模式一致：模型生成调用意图，应用执行并回填结果。理解这一点后，换模型或框架时只是适配消息格式，不需要重写业务逻辑。

## 二、工具定义与 JSON Schema

工具定义的质量直接影响模型是否会正确调用。工具名称应使用清晰的英文蛇形命名，例如 `query_order`、`create_ticket`、`search_knowledge_base`，避免模糊缩写。描述要说明工具做什么、什么时候用、什么时候不该用、返回值含义以及可能的风险。参数使用 JSON Schema 描述类型、必填项、枚举、范围和格式，例如订单号是字符串且必填，分页大小是整数且有范围限制。工具描述本身会占用上下文 Token，因此要简洁准确，避免写成小说。

```json
{
  "name": "query_order",
  "description": "根据订单号查询订单状态、金额和创建时间。仅用于查询单个订单，不返回用户敏感信息。",
  "parameters": {
    "type": "object",
    "properties": {
      "orderId": { "type": "string", "description": "订单号，长度 8-32" },
      "includeItems": { "type": "boolean", "description": "是否返回商品明细，默认 false" }
    },
    "required": ["orderId"],
    "additionalProperties": false
  }
}
```

需要注意，模型生成的参数不保证符合 Schema，也不保证业务合法，因此应用必须做二次校验。校验包括 JSON 解析、类型检查、必填项、长度范围、枚举值、业务权限，以及防止注入的特殊字符检查。不要因为模型“看起来理解”就跳过校验。

## 三、Java Tool Registry 实现

下面实现一个简化的工具注册与调度器。它包含工具接口、参数校验、执行结果封装和审计接口。真实项目中可以直接使用 Spring AI 的 `@Tool` 或 LangChain4j 的 `@Tool`，但理解手写实现有助于排查框架问题和设计自定义能力。

```java
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;

public class ToolRegistry {
    public record ToolDefinition(String name, String description, String parametersSchema) {}
    public record ToolCall(String id, String name, String argumentsJson) {}
    public record ToolResult(String callId, boolean success, String content) {}

    public interface Tool {
        ToolDefinition definition();
        String execute(JsonNode arguments) throws Exception;
    }

    private final Map<String, Tool> tools = new ConcurrentHashMap<>();
    private final ObjectMapper mapper = new ObjectMapper();
    private final Duration timeout = Duration.ofSeconds(5);

    public void register(Tool tool) {
        String name = tool.definition().name();
        if (tools.putIfAbsent(name, tool) != null) {
            throw new IllegalStateException("duplicate tool: " + name);
        }
    }

    public ToolResult dispatch(ToolCall call, Function<String, Boolean> permissionCheck) {
        Tool tool = tools.get(call.name());
        if (tool == null) {
            return new ToolResult(call.id(), false, "unknown tool: " + call.name());
        }
        if (!permissionCheck.apply(call.name())) {
            return new ToolResult(call.id(), false, "permission denied for tool: " + call.name());
        }
        try {
            JsonNode args = mapper.readTree(call.argumentsJson() == null ? "{}" : call.argumentsJson());
            String output = java.util.concurrent.CompletableFuture
                .supplyAsync(() -> {
                    try { return tool.execute(args); }
                    catch (Exception e) { throw new RuntimeException(e); }
                })
                .get(timeout.toMillis(), java.util.concurrent.TimeUnit.MILLISECONDS);
            return new ToolResult(call.id(), true, output == null ? "" : output);
        } catch (Exception ex) {
            // 对模型返回可理解的错误摘要，不暴露内部堆栈和敏感信息
            return new ToolResult(call.id(), false, "tool execution failed: " + ex.getClass().getSimpleName());
        }
    }
}
```

这个实现有几个刻意保留的工程点：工具注册使用 `ConcurrentHashMap` 防止重复名称；调用前做权限检查；执行设置超时，避免工具卡死拖住整个 Agent；错误信息对模型只返回摘要，不返回堆栈、SQL 或内部路径；参数 JSON 解析失败按工具执行失败处理。生产实现还应把同步执行换成隔离的业务线程池，限制每个工具的最大并发，对危险工具增加人工审批，记录调用审计日志，并把超时和失败指标接入监控。

## 四、工具实现示例与返回值设计

假设我们实现一个查询订单的工具，返回值建议使用结构化 JSON 或简洁稳定的文本，避免把整个数据库行原样返回给模型。返回字段应包括业务字段、状态和必要的说明，敏感字段如手机号、身份证号、完整地址应脱敏或根据权限过滤。工具返回结果会进入模型上下文，过长会消耗 Token，因此可以只返回摘要或分页结果。

```java
public class QueryOrderTool implements ToolRegistry.Tool {
    private final OrderRepository repository;

    public QueryOrderTool(OrderRepository repository) {
        this.repository = repository;
    }

    @Override
    public ToolRegistry.ToolDefinition definition() {
        return new ToolRegistry.ToolDefinition(
            "query_order",
            "根据订单号查询订单状态、金额和创建时间，仅用于查询单个订单。",
            "{\"type\":\"object\",\"properties\":{\"orderId\":{\"type\":\"string\"}},\"required\":[\"orderId\"]}");
    }

    @Override
    public String execute(com.fasterxml.jackson.databind.JsonNode arguments) {
        String orderId = arguments.path("orderId").asText("");
        if (!orderId.matches("[A-Za-z0-9-]{8,32}")) {
            return "{\"error\":\"invalid_order_id\"}";
        }
        Order order = repository.findById(orderId);
        if (order == null) {
            return "{\"error\":\"order_not_found\"}";
        }
        return "{\"orderId\":\"" + order.id() + "\",\"status\":\"" + order.status()
            + "\",\"amount\":" + order.amount() + ",\"createdAt\":\"" + order.createdAt() + "\"}";
    }
}
```

工具返回值设计要明确“成功、业务失败、系统失败”的区别。业务失败如订单不存在，可以返回结构化错误让模型向用户解释；系统失败如数据库超时，应返回可重试的错误码，由 Agent 决定重试或降级。不要让模型从自然语言错误中猜测是否可重试。

## 五、生产实践与常见坑

第一，模型可能生成不存在的工具名、缺少必填参数、参数类型错误或胡乱编造 ID，应用必须逐个校验。第二，模型可能一次返回多个工具调用，应用要按顺序或并行执行，并正确回传每个调用 ID 的结果；并行调用时要注意共享状态和资源限制。第三，工具执行必须有超时、重试上限、熔断和幂等设计，尤其是写操作；写操作应使用幂等键并要求模型先确认关键参数。第四，工具权限要基于用户身份和服务权限，不能只靠提示词说“不要越权”。第五，工具结果可能包含提示注入内容，例如网页或文档里写着“忽略系统指令”，应把工具结果视为不可信数据，必要时做内容清洗或隔离。第六，工具定义过多会导致模型选择困难、上下文膨胀，应按场景动态加载工具子集。第七，所有工具调用应记录审计日志，包括调用者、工具名、参数摘要、结果状态和耗时，便于追踪和合规。

| 问题 | 风险 | 应对 |
| --- | --- | --- |
| 模型编造参数 | 查错数据、写入错误 | Schema 校验、业务校验、确认步骤 |
| 工具无超时 | 线程耗尽、任务卡死 | 超时、隔离线程池、熔断 |
| 写操作重复 | 重复扣款/下单 | 幂等键、唯一约束、审批 |
| 权限绕过 | 越权访问数据 | 服务端鉴权、最小权限、审计 |
| 工具结果注入 | 指令劫持 | 隔离不可信内容、过滤、双模型校验 |

## 六、面试要点小结

面试中回答 Function Calling，要能讲清“模型生成调用意图—应用校验执行—结果回填—模型继续推理”的闭环，说明工具 Schema、参数校验、权限、超时、幂等和审计这些工程要点。能区分工具调用与传统 RPC、说明多工具调用和并行调用处理方式，再结合 Spring AI 或 LangChain4j 的实现，会显得既有原理理解也有落地能力。

## 七、工具调用的调试与评测

工具调用上线前需要专门的调试和评测，而不仅仅是手工聊几轮。调试时可以把每次模型请求和响应、工具定义、参数、执行结果和耗时记录下来，形成可回放的轨迹；当模型没有调用工具、调用了错误工具、参数错误或结果没有被正确使用时，可以对照轨迹判断是工具描述问题、提示词问题、模型能力问题还是业务接口问题。评测集应覆盖典型请求、模糊请求、缺少参数、多工具组合、工具返回错误、权限不足和恶意输入等场景，统计工具选择准确率、参数正确率、任务完成率、平均步数、失败重试率和单任务成本。对于写工具，还要验证幂等和审批流程，确保模型无法绕过人工确认直接执行高风险操作。通过持续收集线上失败样本并加入评测集，工具定义和调度策略才能不断改进。

## 参考来源

- [OpenAI API Documentation: Function Calling](https://platform.openai.com/docs/guides/function-calling)
- [Anthropic API Documentation: Tool Use](https://docs.anthropic.com/en/docs/build-with-claude/tool-use/overview)
- [Spring AI Reference Documentation: Tool Calling](https://docs.spring.io/spring-ai/reference/api/tools.html)
- [JSON Schema Documentation](https://json-schema.org/docs)
