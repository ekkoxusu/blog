---
title: "消息队列高可用：Kafka/RocketMQ 可靠性、顺序、幂等与积压治理"
published: 2024-05-19
description: "从生产、存储到消费全链路分析 Kafka/RocketMQ 消息可靠性、顺序与积压处理。"
tags: [Java, 高可用]
category: "Java"
draft: false
---

消息队列是异步解耦、削峰填谷和最终一致性的核心组件，但它一旦不可靠，问题往往比同步调用更隐蔽：消息丢了没人报错，重复消费导致数据翻倍，顺序错乱让状态机进入非法状态，积压几百万条后消费端追不回来。消息高可用需要从生产者、Broker 存储、消费者和运维监控四个环节共同保证，任何单点优化都不足以覆盖全链路。本文以 Kafka 和 RocketMQ 为例，讲清可靠投递、顺序消费、幂等去重和积压治理的工程实践。

## 一、消息丢失的三种可能

消息丢失可能发生在生产、存储和消费三个阶段。生产阶段，生产者发送消息后没有等待 Broker 确认，或者确认超时后没有重试，导致消息未写入 Broker；网络抖动、Broker 切换、消息体过大或序列化失败都可能导致发送失败。存储阶段，Broker 收到消息后写入页缓存但尚未刷盘就宕机，或者副本同步未完成时 Leader 宕机，导致数据丢失。消费阶段，消费者先提交位点再处理业务，处理过程中进程崩溃或抛异常，消息就再也消费不到；或者消费失败被吞掉，没有进入重试队列或死信队列。

| 阶段 | 丢失原因 | Kafka 对策 | RocketMQ 对策 |
| --- | --- | --- | --- |
| 生产 | 未确认/重试失败 | acks=all、重试、幂等生产者 | 同步发送、重试、事务消息 |
| 存储 | 刷盘/副本不足 | 多副本、min.insync.replicas | 同步刷盘、主从同步复制 |
| 消费 | 先提交后处理/异常吞掉 | 手动提交位点、业务幂等 | 手动 ack、重试队列、死信队列 |

对于强一致要求高的业务，生产者应使用同步发送或带回调的异步发送，并等待 Broker 确认；Kafka 设置 `acks=all` 和 `min.insync.replicas` 大于一，确保消息至少写入多个同步副本；RocketMQ 根据可靠性要求选择同步刷盘和同步复制。消费者应处理完业务后再提交位点，失败时抛出异常或显式重试，避免位点前移导致消息丢失。需要强调的是，开启这些配置会降低吞吐、增加延迟，必须结合业务分级：日志、监控类消息可以容忍少量丢失以换取高吞吐，交易、资金类消息必须以可靠为先。

## 二、顺序消费

消息顺序分为全局有序和分区有序。全局有序要求所有消息进入同一个队列并由同一个消费者串行处理，会严重限制吞吐，绝大多数场景并不需要。分区有序要求同一业务实体（如订单 ID、用户 ID）的消息进入同一个分区，消费者按分区顺序处理。Kafka 中分区是并行和有序的基本单位，生产者通过 key 的哈希选择分区，同一 key 默认进入同一分区；消费者组中一个分区只能被一个消费者实例消费，因此同一分区内的消息天然按偏移量顺序处理。

RocketMQ 的顺序消息通过 MessageQueueSelector 将同一业务键路由到同一个队列，消费者使用 MessageListenerOrderly 串行消费该队列。需要注意，顺序消费的前提是生产端路由稳定、消费端不并发处理同一分区，并且重试不能破坏顺序。如果业务处理失败进入重试队列，后续消息需要等待前一条成功，否则会出现乱序；这时要控制重试次数和阻塞时间，避免一条坏消息卡住整个分区。生产环境中还要考虑分区扩容或队列数量变化导致的路由变化，尽量在业务初期规划足够的分区数。

```java
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import java.util.Properties;

public class OrderedProducer {
    private final KafkaProducer<String, String> producer;

    public OrderedProducer(Properties props) {
        this.producer = new KafkaProducer<>(props);
    }

    public void sendOrderEvent(String orderId, String payload) {
        // 使用业务键作为 key，保证同一订单的消息进入同一分区
        producer.send(new ProducerRecord<>("order-events", orderId, payload), (meta, ex) -> {
            if (ex != null) {
                System.err.println("send failed for order " + orderId + ": " + ex.getMessage());
            }
        });
    }
}
```

即使生产端保证了同一 key 进入同一分区，消费端如果使用线程池并发处理同一分区的消息，仍然会破坏顺序。正确的做法是单线程消费单个分区，或者在分区内部按业务键再分发到固定线程，并保证同一业务键串行。对于需要并发度的场景，可以通过增加分区数提升整体吞吐，而不是在单个分区内并发乱序处理。

## 三、消费幂等与重复消息

可靠投递通常意味着“至少一次”而不是“恰好一次”。网络超时、消费者重启、位点提交失败、生产者重试都可能导致同一消息被多次投递。因此消费者必须实现幂等，常见方案有：使用业务唯一键在数据库建立唯一约束，重复插入时忽略或更新；使用去重表记录已处理的消息 ID，处理前检查，处理完成后写入；使用 Redis 的 SETNX 做短期去重；通过状态机约束状态流转，例如支付成功回调只允许从待支付变为已支付；使用乐观锁版本号更新。选择哪种方案取决于业务对一致性的要求和存储成本。

```java
public class IdempotentConsumer {
    private final MessageDedupRepository dedupRepository;

    public IdempotentConsumer(MessageDedupRepository dedupRepository) {
        this.dedupRepository = dedupRepository;
    }

    public void consume(String messageId, Runnable business) {
        // 依赖数据库唯一键保证并发下只有一次插入成功
        boolean first = dedupRepository.tryInsert(messageId);
        if (!first) {
            return; // 已处理过，直接确认消息
        }
        try {
            business.run();
        } catch (RuntimeException ex) {
            // 处理失败时删除去重记录，允许消息重试；或把状态标记为失败
            dedupRepository.markFailed(messageId);
            throw ex;
        }
    }
}
```

幂等方案要考虑并发重复消息：两个消费者实例同时收到同一消息，如果只是“先查询再插入”会有竞态，必须使用数据库唯一索引、Redis 原子命令或分布式锁。还要考虑去重记录的清理策略，避免去重表无限增长；可以根据消息保留时间和业务窗口定期归档清理。Kafka 还提供幂等生产者和事务机制，保证生产者重试不产生重复消息以及跨分区事务的原子性，但它不能替代消费端幂等，因为消费失败重试和位点回放仍然可能重复处理。

## 四、积压治理与容量规划

消息积压是线上最常见的问题之一。原因可能是消费者宕机、消费逻辑变慢、下游依赖超时、消息量突发增长、分区数不足或消费线程数不够。处理积压前先判断是“消费能力不足”还是“消费逻辑卡住”：看消费延迟指标、消费者存活状态、单条消息处理耗时和下游监控。如果是消费者挂掉或卡死，先恢复实例；如果是下游变慢，先做超时、降级或扩容下游；如果是消息量突增，临时扩容消费者实例，但要注意 Kafka 中消费者实例数超过分区数时多余的实例不会分担消费，因此需要先确认分区数是否足够。

| 原因 | 识别方式 | 处理方式 |
| --- | --- | --- |
| 消费者宕机 | 实例离线、无消费速率 | 重启或扩容实例 |
| 消费逻辑慢 | 单条耗时升高、CPU 高 | 优化逻辑、异步化、加分区 |
| 下游超时 | 下游 P99 升高 | 超时降级、扩容下游 |
| 消息暴增 | 生产速率突然上升 | 限流生产、临时扩容 |
| 分区不足 | 实例数大于分区数 | 提前规划分区数、扩分区 |

对于严重积压，可以临时启动专门的“搬运消费者”，把堆积消息快速转发到新的临时 topic 和更多分区中，再由扩容后的消费者处理；或者将消费逻辑改为批量处理，减少逐条 IO 开销。处理完后要评估是否需要重置位点、补发遗漏消息。容量规划上，分区数要在业务初期留出余量，消费者实例数按峰值吞吐和单实例处理能力估算，同时监控消费延迟、生产速率、消费速率和失败重试率，设置积压告警。

## 五、Broker 高可用与运维要点

Kafka 的可靠性依赖多副本机制：每个分区有一个 Leader 和多个 Follower，Leader 负责读写，Follower 同步数据；ISR 是保持同步的副本集合，Leader 故障时从 ISR 中选举新 Leader。要避免数据丢失，需要设置 `replication.factor >= 3`、`min.insync.replicas >= 2`、生产者 `acks=all`，并关闭不安全的 Leader 选举。RocketMQ 通过 NameServer 管理路由，Broker 分为 Master 和 Slave，支持同步复制和异步复制，高可靠场景应使用同步双写和主从部署。Consumer 的负载均衡、重平衡也是高可用的一部分：Kafka 消费者组重平衡期间会暂停消费，频繁重平衡会显著影响吞吐，应合理设置 `session.timeout.ms`、`heartbeat.interval.ms` 和 `max.poll.interval.ms`，避免单次 poll 处理时间过长导致被踢出消费者组。

运维层面要监控 Broker 磁盘、网络、请求延迟、副本同步延迟、UnderReplicatedPartitions、Controller 状态和消费者组延迟；定期演练 Broker 宕机、Leader 切换和消费者重启，验证副本切换和重平衡行为。对于关键业务，消息队列本身也要做多可用区部署或跨集群容灾，并明确消息保留时间、死信处理和数据补偿流程。

## 六、面试要点小结

消息队列高可用是高频面试题，建议按“生产可靠、存储可靠、消费可靠、顺序、幂等、积压治理”六个维度展开。回答时结合具体参数和业务场景，说明为什么选择同步/异步、如何保证不丢不重、如何处理顺序与并发的矛盾，以及积压时的排查顺序和应急手段。最后补充监控告警和容量规划，体现你对生产系统的完整认识。

## 参考来源

- [Apache Kafka Documentation](https://kafka.apache.org/documentation/)
- [Apache RocketMQ Documentation](https://rocketmq.apache.org/docs/)
- [Spring for Apache Kafka Reference](https://docs.spring.io/spring-kafka/reference/)
