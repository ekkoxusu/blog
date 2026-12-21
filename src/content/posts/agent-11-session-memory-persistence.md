---
title: "会话记忆与持久化：Java 存储设计"
published: 2026-04-11
description: "设计多轮会话记忆模型，用 Java 与关系库/Redis 实现持久化与恢复。"
tags: [Agent]
category: "Agent"
draft: false
---

如果 Agent 只能在单次请求内对话，它就无法完成多轮任务、记住用户偏好或从中断中恢复。会话记忆（Session Memory）是 Agent 与用户交互过程中保存的上下文，包括消息历史、任务状态、工具调用记录、用户偏好和临时状态。会话记忆不等于把全部历史无限追加到提示词里，也不是简单地把消息丢进 Redis。生产系统需要设计清晰的数据模型、持久化方案、过期与归档策略、多租户隔离、恢复机制和隐私保护。本文从数据模型讲起，讨论关系库与 Redis 的组合方案，并给出 Java 实现示例。

## 一、会话记忆的层次

会话记忆可以分为几个层次。短期工作记忆是当前任务执行所需的最近消息和工具结果，放在上下文窗口内，要求低延迟、强相关；会话记忆是同一会话跨多轮的数据，需要持久化，支持分页读取、摘要和恢复；长期记忆是跨会话的用户偏好、事实和历史经验，通常需要抽取、存储和检索；审计日志则记录完整交互和工具调用，用于合规和排障，保存期限较长，但不一定进入模型上下文。设计时要区分这些层次，不要把所有数据混在一张大表或一个 Redis key 里。

| 层次 | 生命周期 | 存储 | 是否进入上下文 | 关键要求 |
| --- | --- | --- | --- | --- |
| 工作记忆 | 单次请求/任务 | 内存 | 是 | 低延迟、受 Token 预算限制 |
| 会话记忆 | 会话期间/数天 | Redis + MySQL | 部分 | 可恢复、顺序、可摘要 |
| 长期记忆 | 跨会话 | 数据库 + 向量库 | 检索后部分 | 可检索、可更新、可遗忘 |
| 审计日志 | 数月至数年 | 日志/数仓/对象存储 | 否 | 完整、不可篡改、可检索 |

## 二、会话与消息的数据模型

一个典型的会话模型包括会话表（session）、消息表（message）、工具调用表（tool_invocation）和摘要表（summary）。会话表保存会话 ID、租户 ID、用户 ID、标题、状态、创建时间、更新时间、过期时间和元数据；消息表保存消息 ID、会话 ID、角色、内容或内容引用、序号、Token 数、创建时间；工具调用表保存调用 ID、会话 ID、工具名、参数摘要、结果摘要、状态、耗时；摘要表保存会话的滚动摘要、覆盖的消息范围、版本和生成时间。消息内容可能很长，可以放在大字段、对象存储或单独的内容表中，数据库只保存引用和摘要，避免主表膨胀。

```sql
CREATE TABLE chat_session (
    session_id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    title VARCHAR(255),
    status VARCHAR(32) NOT NULL,
    summary_version INT NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    expires_at DATETIME(3),
    INDEX idx_tenant_user_updated (tenant_id, user_id, updated_at)
) ENGINE=InnoDB;

CREATE TABLE chat_message (
    message_id VARCHAR(64) PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL,
    seq BIGINT NOT NULL,
    role VARCHAR(16) NOT NULL,
    content MEDIUMTEXT,
    tool_call_id VARCHAR(64),
    token_count INT,
    created_at DATETIME(3) NOT NULL,
    UNIQUE KEY uk_session_seq (session_id, seq),
    INDEX idx_session_created (session_id, created_at)
) ENGINE=InnoDB;
```

消息序号 `seq` 很重要，用于保证顺序、分页读取和幂等写入。客户端或服务端在追加消息时，应在一个事务中分配下一个序号；并发写入同一会话时，可以用会话行锁或乐观锁版本号串行化，避免消息乱序。消息的 `role` 和 `tool_call_id` 必须与模型协议匹配，工具调用消息和工具结果消息成对保存，恢复上下文时才能正确重建。对于多租户系统，所有查询都必须带 `tenant_id` 条件，防止越权访问。

## 三、Redis 与 MySQL 的组合

会话记忆常见架构是 Redis 加 MySQL：Redis 保存最近 N 条消息、会话元数据和摘要，提供低延迟读取；MySQL 保存完整消息和审计记录，用于恢复、查询和长期存储。读取时先查 Redis，未命中回源 MySQL 并回填；写入时可以先写 MySQL 再更新 Redis，或者通过消息队列异步同步。需要注意双写一致性：如果 Redis 写成功而 MySQL 失败，重启后可能丢失；如果 MySQL 成功而 Redis 失败，可能读到旧缓存。可以采用“数据库为准、缓存失效”的策略，写 MySQL 后删除 Redis key，下一次读取重建；或者使用版本号校验，避免旧数据覆盖新数据。

Redis 的 key 设计要包含租户、会话和版本，并设置合理的过期时间。热门会话可以缓存最近消息列表和摘要，但不要缓存无限长度；消息列表可以用 List 或 Stream 结构，但要注意裁剪和内存。对于会话中的工具调用状态、待审批信息等关键状态，应以 MySQL 为准，Redis 只做加速，避免 Redis 故障导致任务状态丢失。过期清理可以通过定时任务或数据库 TTL 策略执行，清理前要确认审计和合规要求。

```java
import java.util.List;

public interface SessionMemoryStore {
    SessionSnapshot load(String tenantId, String sessionId);
    void appendMessage(String tenantId, String sessionId, MessageRecord message);
    void updateSummary(String tenantId, String sessionId, String summary, long coveredSeq);
    void deleteExpired(int batchSize);
}

public record MessageRecord(String messageId, long seq, String role, String content, String toolCallId, int tokenCount) {}
public record SessionSnapshot(String sessionId, String tenantId, String userId, String summary,
                              List<MessageRecord> recentMessages, long lastSeq, String status) {}

public class CachedSessionMemoryStore implements SessionMemoryStore {
    private final SessionRepository repository;
    private final SessionCache cache;
    private final int recentLimit;

    public CachedSessionMemoryStore(SessionRepository repository, SessionCache cache, int recentLimit) {
        this.repository = repository;
        this.cache = cache;
        this.recentLimit = recentLimit;
    }

    @Override
    public SessionSnapshot load(String tenantId, String sessionId) {
        SessionSnapshot cached = cache.get(tenantId, sessionId);
        if (cached != null) return cached;
        SessionSnapshot snapshot = repository.loadRecent(tenantId, sessionId, recentLimit);
        if (snapshot != null) cache.put(tenantId, sessionId, snapshot, java.time.Duration.ofMinutes(30));
        return snapshot;
    }

    @Override
    public void appendMessage(String tenantId, String sessionId, MessageRecord message) {
        repository.appendWithSeq(tenantId, sessionId, message);
        cache.evict(tenantId, sessionId); // 简化：写后失效，读取时重建
    }

    @Override
    public void updateSummary(String tenantId, String sessionId, String summary, long coveredSeq) {
        repository.updateSummary(tenantId, sessionId, summary, coveredSeq);
        cache.evict(tenantId, sessionId);
    }

    @Override
    public void deleteExpired(int batchSize) {
        repository.deleteExpired(batchSize);
    }

    public interface SessionRepository {
        SessionSnapshot loadRecent(String tenantId, String sessionId, int limit);
        void appendWithSeq(String tenantId, String sessionId, MessageRecord message);
        void updateSummary(String tenantId, String sessionId, String summary, long coveredSeq);
        void deleteExpired(int batchSize);
    }
    public interface SessionCache {
        SessionSnapshot get(String tenantId, String sessionId);
        void put(String tenantId, String sessionId, SessionSnapshot snapshot, java.time.Duration ttl);
        void evict(String tenantId, String sessionId);
    }
}
```

上面的代码体现了几个实践点：按租户隔离、只缓存最近消息、写后失效避免脏读、摘要更新带覆盖序号。真实实现中还要处理并发追加、消息幂等、序列化版本兼容、加密敏感字段和监控缓存命中率。

## 四、摘要、分页与恢复

会话变长后，全部历史无法进入上下文，需要滚动摘要。摘要表记录摘要内容和覆盖的消息序号范围，恢复时加载摘要和覆盖范围之后的消息，避免重复。分页读取历史消息时使用 `seq` 游标，而不是 `OFFSET`，保证性能稳定。会话恢复时，要区分“只恢复对话上下文”和“恢复未完成任务”：前者加载摘要和最近消息，后者还需要加载任务状态机、待审批信息和工具调用状态，由任务恢复逻辑继续推进。

会话标题、标签和搜索可以通过异步任务生成，不要阻塞主对话链路。对于用户删除会话或注销账号，要支持级联删除或匿名化处理，并清理缓存、摘要、向量索引和审计中的关联数据，满足隐私合规要求。

## 五、记忆边界与一致性设计

会话记忆设计中最容易出问题的是边界不清。哪些信息应该进入模型上下文，哪些只保存在数据库，哪些需要跨会话保留，必须明确规则。例如用户的临时指令“这次回答简短一点”只对当前轮有效，不应写入长期偏好；用户明确说“以后都用中文回答”则可以作为长期记忆候选，但也要允许用户查看和删除。工具返回的原始大结果通常只保留摘要和引用，完整数据放对象存储，避免会话表无限膨胀。对于敏感信息，例如证件号、银行卡号、手机号，应在写入前脱敏或加密，并在进入模型上下文前再次过滤。

一致性方面，会话消息写入和任务状态更新往往需要一起成功。例如用户发送一条消息后，系统创建任务、写入用户消息、更新会话更新时间；如果其中一步失败，恢复时可能出现消息存在但任务不存在，或者任务存在但用户看不到消息。解决方式是把关键写入放在同一数据库事务中，或者使用状态字段和补偿任务修复；对于跨 Redis 和 MySQL 的操作，以 MySQL 为准，通过删除缓存和异步重建保证最终一致。并发场景下，同一会话可能同时有多个请求进入，需要限制同一会话同时只允许一个活跃任务，或者使用消息队列顺序处理，避免上下文互相覆盖。

## 六、生产实践与面试要点

生产实践建议：第一，会话、消息、摘要、工具调用分表存储，按租户和会话建索引；第二，消息序号做唯一约束，保证顺序和幂等；第三，Redis 缓存热会话并设置 TTL，写后失效，以数据库为准；第四，摘要带覆盖范围，恢复时避免重复和遗漏；第五，敏感字段加密、日志脱敏、权限校验；第六，设置会话过期和归档策略，定期清理；第七，监控消息写入延迟、缓存命中率、会话大小和存储增长；第八，为长会话设置最大消息数和 Token 上限，超限时触发摘要或提示用户开启新会话。面试中回答会话记忆，要能区分工作记忆、会话记忆、长期记忆和审计日志，说明数据模型、缓存与数据库配合、并发与恢复、摘要和合规等设计点，并结合 Java 代码展示落地能力。

## 参考来源

- [LangChain Documentation: Memory](https://python.langchain.com/docs/modules/memory/)
- [Spring AI Reference Documentation: Chat Memory](https://docs.spring.io/spring-ai/reference/api/chat-memory.html)
- [Redis Documentation](https://redis.io/docs/latest/)
- [MySQL 8.0 Reference Manual](https://dev.mysql.com/doc/refman/8.0/en/)
