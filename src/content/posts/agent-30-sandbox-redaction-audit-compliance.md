---
title: "安全沙箱、数据脱敏、审计与合规"
published: 2026-10-16
description: "从沙箱隔离、敏感数据脱敏到审计留痕，梳理 Agent 上线的安全合规清单。"
tags: [Agent]
category: "Agent"
draft: false
---

Agent 系统进入企业生产环境，除了功能正确，还必须回答安全与合规问题：模型能不能看到客户手机号？工具能不能访问生产数据库？Agent 执行的命令会不会影响宿主机？谁在什么时候让 Agent 做了什么操作？数据保存多久、存在哪里、能否删除？这些问题没有统一的答案，取决于行业、地区、数据类型和业务场景，但有一套通用的工程实践：沙箱隔离、最小权限、数据分类与脱敏、审计留痕、保留与删除策略、供应商和模型合规评估。本文梳理这些实践，帮助你建立 Agent 上线前的安全合规清单。

## 一、沙箱与执行隔离

沙箱是防止 Agent 的工具和代码执行影响宿主环境和越权访问的最后一道防线。对于代码执行、命令执行、浏览器自动化、文件解析和插件运行，应在独立环境中执行：使用非特权用户和只读基础镜像，限制 CPU、内存、磁盘、进程数和执行时间，禁用不必要的能力和设备，限制网络访问，临时工作区在任务结束后销毁。容器是常见起点，但对不可信代码或高安全场景，应考虑微虚拟机或独立主机；Java 的 SecurityManager 已经不再是可靠沙箱方案，不能单独依赖。

| 控制维度 | 目标 | 实现方式 |
| --- | --- | --- |
| 身份 | 防止权限过大 | 非 root、独立服务账号、短期凭据 |
| 文件系统 | 防止读写敏感文件 | 只读根、临时目录、禁止挂载 |
| 网络 | 防止数据外泄和内网扫描 | 默认断网、域名白名单、代理审计 |
| 资源 | 防止资源耗尽 | CPU/内存/磁盘/进程/时间限制 |
| 生命周期 | 防止残留和逃逸 | 任务级实例、结束后销毁 |
| 审计 | 便于追溯 | 执行日志、命令记录、文件变更记录 |

除了执行沙箱，应用进程本身也要做隔离：不同租户的会话、缓存和向量索引逻辑隔离；敏感工具放在独立服务并做网络分段；生产数据库只授予只读或受限账号；模型 API 密钥放在密钥管理服务，不进入代码、镜像和日志。对于高风险操作，采用人工审批和双人复核，而不是完全依赖模型判断。

## 二、数据分类与脱敏

数据脱敏首先要识别和分类：公开数据、内部数据、机密数据和敏感个人信息，不同级别对应不同的访问、传输、存储和展示策略。Agent 的输入可能来自用户、文档、数据库、网页和工具结果，输出会发送给模型、前端、日志和下游系统。脱敏要做在正确的边界：敏感字段在进入模型上下文前脱敏或替换为令牌；日志中只记录脱敏后的摘要；前端按用户权限展示掩码；工具返回给模型的数据只包含完成任务所需的最少字段；审计和调试数据加密存储并限制访问。

常见脱敏方式包括：掩码（手机号保留前三后四）、哈希（用于关联但不能反推）、替换为占位符（如 `<PHONE_1>`）、格式保留加密、分词或泛化（如年龄范围代替精确年龄）。对于需要模型理解语义的字段，可以用占位符并在应用层维护映射，模型输出中的占位符在返回前再替换回真实值或按权限决定是否替换。脱敏不是万能的，多个字段组合仍可能重新识别个人身份，因此要结合 k-匿名、差分隐私或访问控制评估风险。

```java
import java.util.regex.Pattern;

public class SensitiveDataMasker {
    private static final Pattern PHONE = Pattern.compile("(?<!\\d)(1[3-9]\\d)\\d{4}(\\d{4})(?!\\d)");
    private static final Pattern ID_CARD = Pattern.compile("(?<!\\d)(\\d{4})\\d{10}([0-9Xx]{4})(?!\\d)");
    private static final Pattern EMAIL = Pattern.compile("([A-Za-z0-9._%+-]{1,2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)");

    public String mask(String text) {
        if (text == null) return null;
        String result = PHONE.matcher(text).replaceAll("$1****$2");
        result = ID_CARD.matcher(result).replaceAll("$1**********$2");
        result = EMAIL.matcher(result).replaceAll("$1***@$2");
        return result;
    }

    public boolean containsSensitive(String text) {
        return text != null && (PHONE.matcher(text).find() || ID_CARD.matcher(text).find());
    }
}
```

上面的正则只覆盖少量常见格式，真实系统应采用规则引擎、NER 模型和字段元数据结合的方式，覆盖姓名、地址、银行卡、证件号、邮箱、IP、密钥和业务自定义敏感字段。脱敏策略要版本化并测试误杀和漏杀；对于日志和监控，建议默认脱敏，只有授权排障场景才临时开启详细日志并记录审批。

## 三、审计日志与追溯

审计日志回答“谁在什么时候对什么做了什么，结果如何”。Agent 审计至少包含：请求 ID、traceId、租户、用户、会话、任务 ID、操作类型（对话、工具调用、检索、审批、配置变更）、工具名和版本、参数摘要（脱敏）、结果状态和错误码、模型名和版本、Token 用量、耗时、审批人和审批意见。审计日志应只追加、防篡改，写入独立存储，设置访问权限和保留期限；对高风险操作应实时告警或进入安全信息事件管理系统。

| 审计字段 | 说明 | 注意事项 |
| --- | --- | --- |
| 操作者 | 用户、服务账号、审批人 | 使用可信身份，不记录模型自报身份 |
| 操作时间 | 精确到毫秒并带时区 | 统一时钟源 |
| 操作对象 | 任务、会话、单据、工具 | 记录业务 ID 和摘要 |
| 参数与结果 | 脱敏后的摘要 | 不记录密钥和完整敏感数据 |
| 授权依据 | 角色、策略、审批单 | 便于合规核查 |
| 结果状态 | 成功/失败/拒绝/审批中 | 关联错误码 |

```java
public record AuditEvent(
    String eventId,
    String traceId,
    String tenantId,
    String actorId,
    String action,
    String resourceType,
    String resourceId,
    String detailDigest,
    String outcome,
    long timestampMillis
) {}

public class AuditService {
    private final AuditLogSink sink;

    public AuditService(AuditLogSink sink) { this.sink = sink; }

    public void record(AuditEvent event) {
        if (event.detailDigest() != null && event.detailDigest().length() > 512) {
            throw new IllegalArgumentException("detail digest too long");
        }
        sink.append(event); // 只追加写入，独立权限和保留策略
    }

    public interface AuditLogSink { void append(AuditEvent event); }
}
```

审计日志的保留期限要结合法规和业务要求，例如交易、权限变更、高风险操作通常需要保留更长时间；到期后按策略归档或删除，并记录删除操作。审计日志本身也是敏感数据，不能通过普通日志查询接口随意暴露；应做访问控制、脱敏和查询审计。

## 四、合规与供应商评估

合规要求因地区和行业而异，常见关注点包括个人信息保护、数据最小化、告知同意、跨境传输限制、数据主体权利（访问、更正、删除）、安全事件通知和审计留痕。接入大模型和云服务时，要评估数据是否会被服务商用于训练、数据存储位置、日志保留时间、子处理者、传输加密和访问控制、模型输出版权与安全政策。对于敏感业务，可以考虑私有化部署、专有实例或数据脱敏网关。

合同和流程层面，要明确模型和工具的供应商责任、数据保护协议、事件响应机制和退出时的数据删除。内部要建立 AI 使用规范，明确哪些数据可以发送给模型、哪些工具需要审批、哪些场景必须人工复核、安全事件如何上报。上线前进行风险评估和红队测试，上线后持续监控和定期复审；模型、提示词、工具或数据流发生变化时重新评估。

## 五、上线安全清单

上线前至少确认以下项目：输入输出和日志脱敏是否覆盖所有敏感字段；模型密钥和工具凭据是否安全存储并定期轮换；高风险工具是否最小权限、需要审批、可审计；代码执行和浏览器是否在沙箱中运行；是否限制网络出站和数据外泄；是否记录操作审计和模型调用元数据；是否支持数据删除和保留期限；是否对提示注入和越权进行了测试；是否有安全事件应急预案和值班联系人；第三方模型和工具是否完成合规评估。把这些清单固化为发布检查表，可以避免因赶进度而跳过关键控制。

## 六、面试要点小结

面试中回答安全沙箱、脱敏、审计与合规，要能讲清隔离边界、数据分类和脱敏时机、审计字段与保留、最小权限和审批、模型供应商评估。能够指出 Java 语言层沙箱的局限，并说明如何用容器、网络策略和密钥管理组合防护，再结合具体合规场景讨论数据主体权利和事件响应，会体现你的安全工程能力。

## 参考来源

- [OWASP Top 10 for Large Language Model Applications](https://genai.owasp.org/llm-top-10/)
- [NIST AI Risk Management Framework](https://www.nist.gov/itl/ai-risk-management-framework)
- [Kubernetes Documentation: Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/)
- [OpenTelemetry Documentation](https://opentelemetry.io/docs/)
