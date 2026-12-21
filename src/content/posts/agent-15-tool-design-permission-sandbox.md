---
title: "工具设计规范、权限控制与沙箱"
published: 2026-05-19
description: "总结工具命名、参数 Schema、最小权限、审批流与执行沙箱的设计规范。"
tags: [Agent]
category: "Agent"
draft: false
---

Agent 的能力边界由它可用的工具决定。工具设计得好，模型容易理解、调用准确、失败可解释；工具设计得差，模型会频繁选错、传错参数，甚至因为一个权限过大的工具造成生产事故。很多团队把工具当成“把后端接口包一层给模型”，结果暴露出过多细粒度接口、参数缺乏约束、错误信息晦涩，或者把高风险写接口直接开放给模型。工具设计既是接口设计，也是安全设计。本文从工具粒度、命名描述、参数 Schema、返回值、错误处理、权限控制、审批流程和执行沙箱几个方面总结规范。

## 一、工具粒度与命名

工具应该围绕业务能力设计，而不是把每个数据库表或内部 API 原样暴露。一个好的工具通常完成一个清晰的业务动作，例如“查询订单状态”“创建退款申请”“检索知识库”“发送告警通知”，而不是“执行 SQL”“调用任意 HTTP”“读取任意文件”。工具太少会让模型难以完成任务，工具太多会增加上下文占用和选择难度；建议按场景动态加载工具子集，并为每个工具写清楚适用和不适用的情况。

命名使用清晰的英文动词加对象，例如 `query_order_status`、`create_refund_request`、`search_knowledge_base`，避免模糊缩写和泛化名称。描述要说明：这个工具做什么、什么时候使用、什么时候不要使用、输入参数含义、返回结果格式、是否有副作用、失败时返回什么。对于写工具，名称或描述中应明确标注写操作和影响范围，让模型在规划时更加谨慎。

| 规范项 | 推荐做法 | 反例 |
| --- | --- | --- |
| 粒度 | 业务动作级 | `execute_sql`、`http_request` |
| 命名 | 动词+对象，蛇形 | `doIt`、`tool1` |
| 描述 | 用途、边界、副作用、返回 | 只写“查询数据” |
| 参数 | JSON Schema、必填、范围 | 全字符串、无约束 |
| 返回 | 结构化、简洁、稳定 | 返回整张表或原始日志 |
| 错误 | 明确错误码和可重试性 | 返回“出错了” |
| 幂等 | 写操作带幂等键 | 重试直接重复执行 |

## 二、参数 Schema 与校验

参数使用 JSON Schema 描述，尽量使用明确类型、枚举、范围、长度和格式约束。例如订单号限定字符串长度和字符集，分页大小限定整数范围，日期使用 ISO 格式。对于模型容易填错的字段，可以在描述中给出示例，但不要依赖模型“自觉”遵守。服务端必须在执行前再次校验：JSON 解析是否正确、必填字段是否齐全、类型是否匹配、值是否在业务允许范围内、参数组合是否合法、是否存在注入风险。校验失败返回结构化错误，告诉模型哪个字段有问题、应该怎样修正，而不是只抛出异常堆栈。

对于复杂参数，可以把多个字段组合成领域对象，也可以拆成多个工具避免模型在单个大 JSON 中迷失。对于枚举值，尽量提供明确的可选值，避免模型自由发挥。对于金额、数量、时间等敏感字段，要明确单位、精度、时区和上下界，防止单位混淆导致业务错误。工具参数不应该接受用户 ID、租户 ID、权限标记等身份信息由模型自由指定，身份应从调用上下文和服务端鉴权中获取。

## 三、返回值与错误语义

工具返回值直接进入模型上下文，因此要简洁、结构化、稳定。建议返回 JSON 对象，包含 `ok`、`data` 或 `error`、`code`、`message` 等字段，避免返回 HTML、冗长日志和无关字段。对于列表类结果，返回总数、当前页和有限条目，不要一次性返回几万行。对于敏感字段，返回前做脱敏；对于大文本，返回摘要或引用，必要时提供分页读取工具。返回值中的字段命名要保持一致，避免同一工具不同请求返回不同结构，导致模型解析困难。

错误要区分业务错误、参数错误、权限错误、瞬时错误和系统错误，并给出可重试标记或建议动作。例如 `ORDER_NOT_FOUND` 表示业务不存在，不应重试；`RATE_LIMITED` 可带 `retryAfterMs`；`PERMISSION_DENIED` 应提示联系管理员或检查权限；`OUTPUT_TOO_LARGE` 应提示缩小查询范围。错误消息不要暴露内部表名、SQL、路径、堆栈和密钥，同时要记录到服务端日志供排查。

```java
import com.fasterxml.jackson.databind.JsonNode;

public record ToolOutcome(boolean ok, String code, String message, JsonNode data, boolean retryable) {
    public static ToolOutcome success(JsonNode data) {
        return new ToolOutcome(true, "OK", "", data, false);
    }
    public static ToolOutcome failure(String code, String message, boolean retryable) {
        return new ToolOutcome(false, code, message, null, retryable);
    }
}

public class ToolValidator {
    public ToolOutcome validateCreateRefund(JsonNode args) {
        JsonNode orderId = args.path("orderId");
        if (!orderId.isTextual() || !orderId.asText().matches("[A-Za-z0-9-]{8,32}")) {
            return ToolOutcome.failure("INVALID_ARGUMENT", "orderId 必须是 8-32 位字母数字或连字符", false);
        }
        JsonNode amount = args.path("amount");
        if (!amount.isNumber() || amount.asDouble() <= 0 || amount.asDouble() > 100000) {
            return ToolOutcome.failure("INVALID_ARGUMENT", "amount 必须在 0 到 100000 之间", false);
        }
        return ToolOutcome.success(args);
    }
}
```

## 四、权限控制与审批

工具权限控制要遵循最小权限原则：每个工具只授予完成业务所需的最小权限，使用独立的服务账号和数据库账号；读工具和写工具分离，查询工具只能访问只读副本或视图；生产环境和测试环境隔离；敏感操作需要更严格的角色授权。权限校验必须在服务端完成，基于调用者的真实身份、租户、角色和资源归属，不能信任模型传入的身份参数。对于多租户系统，每个工具都要强制带租户隔离条件，防止跨租户访问。

高风险工具需要审批或二次确认。哪些操作算高风险？通常包括资金相关、不可逆删除、对外发送消息、修改权限、执行生产命令、批量变更等。审批流程可以是同步等待用户确认，也可以是异步提交审批单，Agent 状态机进入等待审批状态。审批信息要展示工具名、参数摘要、影响范围、发起任务和理由；审批通过后校验参数未被篡改，使用幂等键执行；审批拒绝则让 Agent 重新规划或终止。除了工具级权限，还可以按工具参数做细粒度策略，例如金额超过阈值、影响的记录数超过阈值、目标环境是生产等。

```java
public interface ToolPolicy {
    Decision check(ToolRequest request, CallerContext caller);
    record CallerContext(String userId, String tenantId, java.util.Set<String> roles) {}
    record ToolRequest(String toolName, com.fasterxml.jackson.databind.JsonNode arguments, boolean write) {}
    enum Decision { ALLOW, DENY, REQUIRE_APPROVAL }
}

public class RefundToolPolicy implements ToolPolicy {
    @Override
    public Decision check(ToolRequest request, CallerContext caller) {
        if (!caller.roles().contains("refund_operator")) {
            return Decision.DENY;
        }
        double amount = request.arguments().path("amount").asDouble(0);
        if (amount > 1000) {
            return Decision.REQUIRE_APPROVAL;
        }
        return Decision.ALLOW;
    }
}
```

上面的策略只是示意：角色校验、金额阈值、审批要求都应在服务端统一执行，并把检查结果记录到审计日志。不要让模型决定是否需要审批，也不要只在提示词里写“金额大时要小心”。

## 五、执行沙箱

当 Agent 需要执行代码、运行命令、访问浏览器或处理不可信文件时，必须在沙箱中运行。沙箱的目标是限制资源、隔离文件系统、控制网络访问、防止逃逸和持久化。常见隔离强度从弱到强包括：语言层沙箱（受限解释器、白名单 API）、进程级隔离（独立用户、rlimit、seccomp）、容器隔离（只读文件系统、无特权、网络策略、临时目录）、微虚拟机（如轻量 VM）以及独立主机。Java 早期有 SecurityManager，但已被弃用并在新版本中移除/禁用，不能把它当作唯一的沙箱机制；生产环境应依赖操作系统、容器和虚拟化层隔离，并配合语言层校验。

| 沙箱层级 | 隔离内容 | 强度 | 成本 | 适用场景 |
| --- | --- | --- | --- | --- |
| 语言层 | API 白名单、超时 | 弱 | 低 | 简单表达式、模板 |
| 进程级 | 用户、文件、资源限制 | 中 | 低 | 受信代码执行器 |
| 容器 | 文件系统、网络、能力 | 中高 | 中 | 代码执行、工具运行 |
| 微虚拟机 | 内核级隔离 | 高 | 较高 | 不可信代码、多租户 |
| 独立主机 | 物理/网络隔离 | 最高 | 高 | 高敏感、强合规 |

代码执行沙箱的具体措施包括：以非特权用户运行，禁用网络或仅允许白名单域名，文件系统只读挂载并限制临时目录大小，设置 CPU、内存、执行时间、进程数和输出大小限制，禁止挂载宿主机敏感目录，禁止特权容器和设备访问，及时销毁实例。工具执行还需要设置最大并发、队列上限和超时，防止模型生成死循环或高消耗任务拖垮平台。对于浏览器工具，同样要隔离用户配置、限制下载和文件访问、防止访问内网元数据地址，并对页面内容做不可信处理。

## 六、面试要点小结

面试中回答工具设计、权限与沙箱，要按照“工具粒度与描述—参数 Schema 与校验—返回值与错误语义—最小权限与审批—沙箱隔离—审计与监控”的结构展开。能够结合具体工具说明如何避免提示注入、越权、重复副作用和资源耗尽，并指出 Java SecurityManager 的局限，展示你不仅会写工具，更懂得如何在生产中控制风险。

## 参考来源

- [Model Context Protocol Documentation](https://modelcontextprotocol.io/)
- [OpenAI API Documentation: Function Calling](https://platform.openai.com/docs/guides/function-calling)
- [OWASP Top 10 for Large Language Model Applications](https://genai.owasp.org/llm-top-10/)
- [Kubernetes Documentation: Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/)
