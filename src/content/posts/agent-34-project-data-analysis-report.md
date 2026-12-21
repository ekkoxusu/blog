---
title: "实战：数据分析 / 报表 Agent"
published: 2026-11-27
description: "实现自然语言转 SQL、结果校验与报表生成的 Agent，并处理只读与权限问题。"
tags: [Agent]
category: "Agent"
draft: false
---

数据分析 Agent 是另一类高频落地的场景：业务人员用自然语言提问，例如“上个月各渠道的订单量和退款率是多少”“最近七天哪个省份客诉增长最快”“给我生成一份周报摘要”，Agent 需要理解口径、找到正确的数据表、生成查询、执行分析、校验结果并生成图表或报表。这个场景看起来像“自然语言转 SQL”，但生产难点远不止 SQL 生成：指标口径不一致、表结构复杂、权限和行级隔离、大查询拖垮数据库、SQL 注入和误操作、结果解释错误、数据隐私和报表可信度。本文讨论一个可落地的数据分析/报表 Agent 的设计与实现。

## 一、架构与数据边界

推荐架构分为语义层、查询执行层、分析编排层和展示层。语义层定义指标、维度、时间粒度、过滤条件和对应的物理表/SQL 模板，是业务口径的唯一来源；查询执行层负责 SQL 生成、校验、重写、只读执行、超时和结果集限制；分析编排层由 Agent 理解问题、选择指标和维度、调用查询工具、多步下钻、发现异常并生成结论；展示层负责表格、图表、报表模板和导出。数据源最好是只读副本、数仓或 BI 数据集市，绝不能把 Agent 直接连到生产主库。对于敏感字段，使用脱敏视图、列级权限和行级权限，查询前先在语义层校验用户可访问的数据范围。

| 数据层 | 职责 | 安全控制 |
| --- | --- | --- |
| 语义层 | 指标定义、维度、口径、权限 | 统一口径、租户/角色过滤 |
| SQL 生成 | 生成受约束查询 | 只允许 SELECT、AST 校验、表白名单 |
| 执行层 | 执行、超时、行数限制 | 只读账号、资源队列、查询超时 |
| 分析层 | 多步分析、异常检测 | 步数和成本限制、结论校验 |
| 展示层 | 表格、图表、报告 | 水印、脱敏、导出审批 |

## 二、语义层与工具设计

不要让模型直接面对几十张原始表自由生成 SQL，否则很容易选错表、用错口径、JOIN 错字段。更好的方式是建立语义层：为每个指标定义名称、业务含义、计算公式、可用维度、时间字段、过滤条件、数据源和负责人；为每个数据集定义表和字段的业务名称、类型、示例值和关联关系。模型通过工具查询指标目录和字段元数据，再调用 `query_metric` 或 `run_sql` 工具。对于高频问题，可以使用参数化查询模板，模型只填维度和时间范围，减少 SQL 生成错误。

```json
{
  "metric": "refund_rate",
  "name": "退款率",
  "description": "退款订单数除以支付订单数",
  "formula": "SUM(CASE WHEN refunded = 1 THEN 1 ELSE 0 END) / COUNT(DISTINCT paid_order_id)",
  "source": "dwd_order_daily",
  "timeColumn": "stat_date",
  "dimensions": ["channel", "province", "category"],
  "requiredFilters": ["stat_date"],
  "owner": "data-platform"
}
```

工具设计应包括：列出可用的数据集和指标；获取指标口径和字段说明；执行只读查询（限制 SQL 类型、超时、最大返回行数）；执行预定义报表模板；生成图表配置；保存报表草稿。写操作如保存看板、发送报表要经过权限和审批。工具返回结果应结构化，包含列名、类型、数据行、行数、查询耗时和警告；模型不需要看到完整的大结果集，只需看到摘要和必要样本，剩余数据由后端生成文件或表格。

## 三、NL2SQL 的安全与正确性

自然语言转 SQL 的风险包括：生成 DELETE/UPDATE/DROP 等非查询语句；访问未授权表或字段；生成笛卡尔积或无条件全表扫描；误用口径导致数字错误；SQL 注入绕过；返回过多数据或敏感信息。防护方式是：使用只读数据库账号和只读副本；通过 SQL 解析器（AST）校验只允许单条 SELECT、禁止多语句、禁止系统表和敏感表、强制时间范围或分区条件、强制 LIMIT；使用表白名单和字段权限；对生成的 SQL 做 EXPLAIN 或成本估算，超阈值拒绝；查询超时和并发限制；结果集大小限制和敏感字段过滤。绝不能仅靠提示词说“只生成查询”。

```java
public record SqlCheckResult(boolean allowed, String reason, String normalizedSql) {}

public class SqlGuard {
    private final java.util.Set<String> allowedTables;

    public SqlGuard(java.util.Set<String> allowedTables) {
        this.allowedTables = allowedTables;
    }

    public SqlCheckResult check(String sql) {
        if (sql == null || sql.isBlank()) return new SqlCheckResult(false, "empty sql", "");
        String normalized = sql.trim();
        String upper = normalized.toUpperCase();
        if (!upper.startsWith("SELECT") && !upper.startsWith("WITH")) {
            return new SqlCheckResult(false, "only select allowed", normalized);
        }
        for (String keyword : java.util.List.of(";", "DROP", "DELETE", "UPDATE", "INSERT", "ALTER", "TRUNCATE", "GRANT")) {
            if (upper.contains(keyword)) {
                return new SqlCheckResult(false, "forbidden keyword: " + keyword, normalized);
            }
        }
        // 实际应使用 SQL Parser 解析表名、函数、子查询和权限，而不是只做字符串匹配
        return new SqlCheckResult(true, "ok", normalized);
    }
}
```

上面的字符串校验只能作为演示，生产环境必须使用 SQL 解析器分析 AST，确认表名在白名单、字段有权限、没有危险的系统函数、没有多语句和注释绕过，并在数据库侧用只读账号和资源限制兜底。对于需要多步分析的问题，Agent 可以先生成分析计划，再逐步执行查询并检查中间结果，但每一步查询都要经过同样的校验，总查询次数、总扫描量和总耗时都要有预算。

## 四、分析、图表与报表生成

拿到查询结果后，Agent 需要判断结果是否合理：是否为空、行数是否异常、数值是否有负值或极端值、同比环比是否变化过大、维度是否缺失。发现异常时应检查 SQL、口径、时间和过滤条件，而不是直接解释结果。对于需要多步分析的问题，例如“为什么退款率上升”，Agent 可以按渠道、品类、时间段逐步下钻，每一轮查询都基于上一轮发现，最后给出带证据的结论。结论中应注明数据口径、时间范围、过滤条件、数据来源和查询结果摘要，避免业务人员误读。

图表生成应由代码根据结果结构选择合适类型，而不是让模型自由生成任意前端代码。表格适合明细，折线图适合趋势，柱状图适合分类对比，饼图适合占比但类别不宜过多。模型可以输出图表配置 JSON，后端校验字段和类型后渲染；对于报表，可以使用模板填充表格、图表和结论文本，再导出 PDF/Excel。所有报表应带数据截止时间、口径说明和生成时间，避免“看起来准确但口径不明”。

## 五、权限、隐私与审计

数据分析 Agent 必须遵守数据权限：不同用户和租户只能查询授权范围内的数据；敏感字段如手机号、身份证、地址默认不返回或脱敏；行级权限条件由服务端注入，不能依赖模型在 SQL 中自行添加；导出和分享报表要经过权限和审批。查询日志要记录用户、问题、生成的 SQL、查询耗时、扫描行数、返回行数和结果摘要，便于审计和优化；对于失败查询和可疑访问要告警。模型服务如果需要接收数据样本，应先评估数据敏感级别，必要时使用本地模型或只发送聚合后的数据。

## 六、评测与上线

评测集应覆盖指标口径题、多表关联题、时间范围题、权限题、无答案题、模糊需求题和异常数据题。指标包括 SQL 可执行率、结果正确率、口径正确率、工具调用步数、平均查询耗时、拒绝率和用户满意度。结果正确性最好通过与标准 SQL 或数据团队核对来验证，不能只看模型解释是否流畅。上线前先在数据副本和低峰期测试，观察数据库负载和慢查询；上线后限制并发、设置预算、监控失败和异常查询，定期复盘口径问题和失败样本。

## 七、面试要点小结

面试中回答数据分析 Agent，要能讲清语义层、SQL 生成与校验、只读执行、权限和脱敏、多步分析、图表报表生成、评测和审计。强调安全边界和口径一致性，能结合实际说明如何防止误操作、如何验证数字正确性，会比只展示“自然语言生成 SQL”更有说服力。

## 参考来源

- [Spring AI Reference Documentation](https://docs.spring.io/spring-ai/reference/)
- [OpenAI API Documentation: Function Calling](https://platform.openai.com/docs/guides/function-calling)
- [OWASP Top 10 for Large Language Model Applications](https://genai.owasp.org/llm-top-10/)
- [MySQL 8.0 Reference Manual](https://dev.mysql.com/doc/refman/8.0/en/)
