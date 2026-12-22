#!/usr/bin/env node
// 确定性内容计划：生成 2024 Java（36 篇）与 2026 Agent（35 篇）发布日期并断言约束。
// 用法：node scripts/content-plan.mjs [--write]
//   --write 把计划写入仓库根目录 content-plan.json（默认只打印）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLAN_FILE = path.join(ROOT, "content-plan.json");

// 日期完全由固定起点 + 固定间隔序列推导，不手算、不依赖当前时间。
const START_2024 = "2024-01-05";
const GAP_CYCLE_2024 = [9, 11, 7, 13, 8, 10, 6, 12, 5, 14];
const START_2026 = "2026-01-01";
const GAP_CYCLE_2026 = [10, 9, 11, 8, 12, 10, 9, 11, 8, 12];

function addDays(isoDate, days) {
	const d = new Date(`${isoDate}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

function buildDates(start, gapCycle, count) {
	const dates = [start];
	for (let i = 0; i < count - 1; i++) {
		dates.push(addDays(dates[dates.length - 1], gapCycle[i % gapCycle.length]));
	}
	return dates;
}

const concurrency = [
	["java-concurrency-01-thread-jmm", "并发基础：线程生命周期、JMM 与 happens-before", "从线程状态、Java 内存模型到 happens-before 规则，打牢高并发编程的理论地基。"],
	["java-concurrency-02-synchronized-monitor", "synchronized 与对象 Monitor、锁升级原理", "结合对象头与 Monitor 机制，讲透 synchronized 的锁升级、偏斜与性能取舍。"],
	["java-concurrency-03-volatile-cas-atomic", "volatile、CAS 与原子类：无锁并发实战", "理解可见性、有序性与 CAS 的 ABA 问题，掌握 Atomic 与 LongAdder 的工程用法。"],
	["java-concurrency-04-aqs-reentrantlock", "AQS 与 ReentrantLock 源码剖析", "从 state、CLH 队列到 Condition，逐段拆解 AQS 与 ReentrantLock 的实现。"],
	["java-concurrency-05-thread-pool-tuning", "线程池 ThreadPoolExecutor 参数、拒绝策略与生产调优", "讲清线程池执行流程、队列与拒绝策略，给出可落地的容量估算和监控方案。"],
	["java-concurrency-06-concurrent-collections", "并发容器：ConcurrentHashMap、BlockingQueue 与 CopyOnWrite", "对比常用并发容器的内部结构、适用场景与常见误用，帮助你在高并发场景下正确选型与避坑。"],
	["java-concurrency-07-sync-tools-completablefuture", "并发工具实战：CountDownLatch、CyclicBarrier、Semaphore 与 CompletableFuture", "用真实业务场景串起同步器与异步编排，掌握异常处理和线程池隔离。"],
	["java-concurrency-08-troubleshooting-arthas", "并发故障排查：死锁、线程泄漏、CPU 飙高与 Arthas", "整理线程类故障的定位路径与 Arthas 命令，附生产排查案例。"],
	["java-concurrency-09-high-concurrency-architecture", "高并发架构选型：限流、异步与 Disruptor/Reactor/Netty", "从单机并发到架构并发，比较队列、Reactor 与 Netty 的选型和落地要点。"],
];

const ha = [
	["java-ha-01-ha-basics", "高可用基础：SLA、故障域、冗余与容错设计", "从 SLA 与故障域出发，建立冗余、隔离、降级和恢复的高可用设计框架。"],
	["java-ha-02-service-governance", "服务治理：超时、重试、幂等与指数退避", "梳理 RPC 治理四件套，讲清重试风暴、幂等键设计与退避策略。"],
	["java-ha-03-rate-limit-circuit-breaker", "限流与熔断：令牌桶、漏桶、滑动窗口与 Sentinel/Resilience4j", "对比常见限流算法与熔断状态机，给出 Java 组件选型与参数经验。"],
	["java-ha-04-degrade-isolation-bulkhead", "降级、隔离与舱壁模式", "用舱壁、线程池隔离和降级开关把故障关进笼子，守住核心链路与关键业务。"],
	["java-ha-05-cache-high-availability", "缓存高可用：穿透、击穿、雪崩、热 key 与多级缓存一致性", "系统梳理缓存三大经典问题、热 key 治理以及多级缓存一致性方案。"],
	["java-ha-06-message-queue-ha", "消息队列高可用：Kafka/RocketMQ 可靠性、顺序、幂等与积压治理", "从生产、存储到消费全链路分析 Kafka/RocketMQ 消息可靠性、顺序与积压处理。"],
	["java-ha-07-distributed-lock-transaction", "分布式锁与分布式事务：Redis/etcd/ZooKeeper 与 Seata/Saga/TCC", "比较 Redis/etcd/ZooKeeper 分布式锁与 Seata/Saga/TCC 事务模式，明确一致性边界与取舍。"],
	["java-ha-08-database-ha", "数据库高可用：读写分离、主从延迟与分库分表", "讲透读写分离、主从延迟处理、分库分表与数据迁移的高可用实践。"],
	["java-ha-09-observability-chaos", "全链路可观测性与故障演练：日志、指标、链路、混沌工程与预案", "建立指标、日志、链路三位一体的观测体系，用混沌工程验证预案。"],
];

const jvm = [
	["jvm-01-memory-layout", "JVM 内存结构与对象布局", "拆解运行时数据区、对象头与对齐填充，理解堆、栈、元空间的分工。"],
	["jvm-02-gc-basics", "垃圾回收基础：可达性、引用类型、分代与收集算法", "从可达性分析到分代假说，系统掌握引用类型与常见垃圾收集算法的原理和取舍。"],
	["jvm-03-gc-collectors", "垃圾收集器：Serial、Parallel、CMS、G1 与 ZGC 演进选型", "梳理 Serial、Parallel、CMS、G1 与 ZGC 的停顿模型和适用场景，给出选型与参数建议。"],
	["jvm-04-classloading-spi", "类加载机制、双亲委派、SPI 与热部署", "理解类加载过程、双亲委派破坏案例、SPI 机制与热部署的边界。"],
	["jvm-05-jit-escape-analysis", "编译执行：解释器、JIT 与逃逸分析", "讲清解释执行、分层编译、内联与逃逸分析的工作原理，以及它们对性能的实际影响。"],
	["jvm-06-jvm-tuning-containers", "JVM 参数调优与容器内存限制", "围绕容器 CPU/内存限额讲清堆、元空间、线程栈与 GC 参数配置。"],
	["jvm-07-oom-memory-leak", "线上 OOM 与内存泄漏排查：jmap、MAT 与 Arthas", "整理 OOM 类型、堆转储采集与 MAT/Arthas 分析流程及案例。"],
	["jvm-08-cpu-high-gc-pause", "CPU 飙高与 GC 卡顿生产排查案例", "从监控指标和现场命令入手，还原 CPU 飙高与 GC 卡顿的排查过程。"],
	["jvm-09-profiling-tools", "字节码与性能诊断工具全景：JFR、async-profiler 等", "盘点 javap、JFR、async-profiler 等工具，建立性能诊断工具箱。"],
];

const mysql = [
	["mysql-01-architecture-sql-execution", "MySQL 架构与一条 SQL 的执行过程", "从连接器、解析器、优化器到执行引擎，跟踪一条 SQL 的完整旅程。"],
	["mysql-02-innodb-btree-index", "InnoDB 存储引擎与 B+ 树索引原理", "理解 InnoDB 页结构、聚簇索引与二级索引，讲透 B+ 树为何适合磁盘。"],
	["mysql-03-index-optimization-explain", "索引优化、执行计划、覆盖索引与索引失效", "结合 EXPLAIN 字段与真实 SQL，总结索引设计原则和失效场景。"],
	["mysql-04-mvcc-transaction", "事务 ACID、MVCC 与 undo 版本链", "从隔离级别、ReadView 到 undo 版本链，讲清 MVCC 如何实现读写不阻塞。"],
	["mysql-05-locks-gap-next-key-deadlock", "锁机制：行锁、间隙锁、临键锁与死锁分析", "梳理 InnoDB 各类锁的加锁规则，复盘典型死锁日志与规避手段。"],
	["mysql-06-redo-undo-binlog-2pc", "redo log、undo log、binlog 与两阶段提交、崩溃恢复", "讲透三种日志的职责、两阶段提交流程以及崩溃恢复与主从一致性。"],
	["mysql-07-replication-ha", "主从复制、半同步、组复制与读写分离", "从 binlog 复制到 MGR，分析复制延迟、故障切换与读写分离方案。"],
	["mysql-08-sharding-ddl-hot-cold", "分库分表、在线 DDL、分页与冷热分离", "讨论分片键选择、跨片查询、在线变更与冷热数据治理的工程实践。"],
	["mysql-09-slow-query-tuning", "慢查询排查与 MySQL 生产调优实战", "从慢日志、锁等待到参数与 SQL 改写，形成一套可复用的调优清单。"],
];

const agentModules = [
	["M1 基础认知", [
		["agent-01-from-java-to-agent-engineer", "从 Java 开发到 Agent 工程师：能力地图与学习路线", "为 Java 开发者画出 Agent 工程师能力地图，给出 35 篇体系的学习路径与阶段目标。"],
		["agent-02-llm-basics-tokens-context", "LLM 基础：Token、上下文窗口、采样参数、成本与延迟", "用工程视角理解 Token、上下文窗口、采样参数，以及成本和延迟的估算方法。"],
		["agent-03-prompt-engineering-structured-output", "Prompt Engineering 与结构化输出", "系统讲解提示词设计、少样本示例与 JSON Schema 结构化输出在 Java 里的落地。"],
		["agent-04-function-calling-tool-use", "Function Calling / Tool Use 原理与 Java 实现", "拆解工具调用的协议流程，用 Java 手写一个可扩展的 Tool Registry 与调度器。"],
	]],
	["M2 核心范式", [
		["agent-05-react-loop", "ReAct：推理与行动循环的原理及从零实现", "理解 Thought-Action-Observation 循环，用 Java 从零实现一个带终止条件的 ReAct Agent。"],
		["agent-06-plan-and-execute", "Plan-and-Execute 与任务分解：含 Plan 模式", "对比 ReAct 与 Plan-and-Execute，讲清任务分解、计划校验与动态重规划。"],
		["agent-07-reflection-self-critique", "Reflection / Self-Critique 与 Agent 自修正", "介绍反思、自我批评与修正循环，给出避免无限自纠的工程约束和示例。"],
		["agent-08-agent-loop-state-hitl", "Agent Loop、状态机、暂停恢复与 Human-in-the-loop", "用状态机建模 Agent 生命周期，实现可持久化、可暂停恢复与人工介入的控制流。"],
		["agent-09-tool-retry-timeout-idempotency", "多步工具调用：错误重试、超时、熔断与幂等", "为多步工具调用加上超时、重试退避、熔断和幂等键，保证 Agent 执行可靠。"],
	]],
	["M3 上下文与记忆", [
		["agent-10-context-engineering", "上下文工程：裁剪、摘要、压缩与 Prompt Cache", "讲清上下文预算管理、历史裁剪、滚动摘要与 Prompt Cache 的命中优化。"],
		["agent-11-session-memory-persistence", "会话记忆与持久化：Java 存储设计", "设计多轮会话记忆模型，用 Java 与关系库/Redis 实现持久化与恢复。"],
		["agent-12-rag-basics", "RAG 基础：切分、Embedding、向量检索与重排", "从文档切分、Embedding 到向量检索和重排，搭建完整 RAG 基础链路。"],
		["agent-13-enterprise-rag-production-eval", "企业知识库 RAG 生产化与评测", "讨论权限过滤、增量索引、混合检索、幻觉控制与 RAG 评测体系。"],
	]],
	["M4 协议与工具生态", [
		["agent-14-mcp-java-spring", "MCP（Model Context Protocol）原理与 Java/Spring 实战", "讲清 MCP 的 Host/Client/Server 架构与传输方式，动手实现 Java MCP 工具服务。"],
		["agent-15-tool-design-permission-sandbox", "工具设计规范、权限控制与沙箱", "总结工具命名、参数 Schema、最小权限、审批流与执行沙箱的设计规范。"],
		["agent-16-ag-ui-a2a-protocols", "AG-UI / A2A 等 Agent 交互协议", "对比 AG-UI 与 A2A 的定位、消息模型和互操作方式，理解 Agent 协议生态。"],
		["agent-17-browser-code-executor-workflow-tools", "浏览器、代码执行器与工作流工具集成", "讲解浏览器自动化、代码执行器与工作流工具的接入方式及安全边界。"],
	]],
	["M5 Java Agent 技术栈", [
		["agent-18-spring-ai-chatclient-advisor", "Spring AI 入门：ChatClient、Advisor 与流式输出", "用 Spring AI 构建第一个对话服务，掌握 ChatClient、Advisor 与 SSE 流式输出。"],
		["agent-19-spring-ai-tool-rag-mcp", "Spring AI Tool Calling / RAG / MCP 实战", "把工具调用、向量检索和 MCP 客户端串起来，完成一个企业级 Spring AI 示例。"],
		["agent-20-langchain4j-agent", "LangChain4j 核心 API 与 Agent 实战", "掌握 LangChain4j 的 AiServices、工具、记忆与 RAG API，并实现一个业务 Agent。"],
		["agent-21-java-service-agent-async-sse", "Java 服务集成 Agent：异步、SSE、超时、限流与容错", "在既有 Java 服务中集成 Agent，处理好异步任务、SSE、超时、限流与降级。"],
		["agent-22-agent-observability-token-cost", "Agent 可观测性：Tracing、日志与 Token 成本治理", "建立 Agent 的链路追踪、结构化日志和 Token 成本归集与预算控制。"],
	]],
	["M6 高级模式", [
		["agent-23-workflow-dag-queue-state-machine", "工作流编排：DAG、队列、状态机与持久化执行", "用 DAG、任务队列和持久化状态机编排复杂 Agent 工作流，保证可恢复。"],
		["agent-24-multi-agent-supervisor-swarm", "多 Agent 协作：Supervisor、Swarm、角色分工与辩论", "比较 Supervisor、Swarm 等协作拓扑，给出角色分工和通信协议设计。"],
		["agent-25-long-running-background-agent", "长任务 / 后台 Agent 与定时任务", "设计长时运行 Agent 的任务拆分、检查点、定时调度与失败恢复机制。"],
		["agent-26-long-term-memory-personalization", "长期记忆与个性化", "设计长期记忆的抽取、存储、检索、遗忘与个性化注入策略，让 Agent 越用越懂用户。"],
		["agent-27-coding-agent-design-security", "Coding Agent / 代码执行 Agent 设计与安全", "拆解编码 Agent 的上下文收集、补丁生成与验证闭环，并守住执行安全。"],
	]],
	["M7 质量安全评测", [
		["agent-28-prompt-injection-hallucination-guardrails", "Prompt Injection、幻觉、越权与防护", "识别提示注入、工具越权和幻觉风险，构建输入输出护栏与最小权限防线。"],
		["agent-29-agent-evaluation-golden-set", "Agent 评测：Golden Set、LLM-as-judge 与回归测试", "建立可重复的 Agent 评测体系，覆盖黄金集、自动评分、轨迹检查和回归门禁。"],
		["agent-30-sandbox-redaction-audit-compliance", "安全沙箱、数据脱敏、审计与合规", "从沙箱隔离、敏感数据脱敏到审计留痕，梳理 Agent 上线的安全合规清单。"],
		["agent-31-production-monitoring-degrade-rollback", "生产监控、降级、回滚与配额治理", "设计 Agent 生产监控指标、降级开关、灰度回滚与租户配额治理方案。"],
	]],
	["M8 实战与求职", [
		["agent-32-project-java-knowledge-base-qa", "实战：Java 知识库问答 Agent", "完整实现一个面向 Java 团队的知识库问答 Agent，覆盖索引、检索、工具与评测。"],
		["agent-33-project-ops-ticket-automation", "实战：运维 / 工单自动化 Agent", "实现运维工单分类、信息补全、审批与自动处置的 Agent 工作流及安全控制。"],
		["agent-34-project-data-analysis-report", "实战：数据分析 / 报表 Agent", "实现自然语言转 SQL、结果校验与报表生成的 Agent，并处理只读与权限问题。"],
		["agent-36-interview-system-design-roadmap", "面试题库、系统设计题与后续学习路线", "整理 Agent 工程师高频面试题、系统设计题框架与持续学习路线图。"],
	]],
];

const javaSeries = [
	["Java 高并发", "Java", ["Java", "高并发"], concurrency],
	["Java 高可用", "Java", ["Java", "高可用"], ha],
	["JVM 深入", "JVM", ["JVM"], jvm],
	["MySQL 深入", "MySQL", ["MySQL"], mysql],
];

const dates2024 = buildDates(START_2024, GAP_CYCLE_2024, 36);
// 保留原 36 槽日期序列，跳过已删除的 agent-35 槽位，使后续 agent-36 原日期不变
const dates2026 = buildDates(START_2026, GAP_CYCLE_2026, 36);

const plan = [];
let idx = 0;
for (const [series, category, tags, articles] of javaSeries) {
	for (const [slug, title, description] of articles) {
		plan.push({ slug, title, description, category, tags: [...tags], series, year: 2024, published: dates2024[idx++] });
	}
}
idx = 0;
for (const [module, articles] of agentModules) {
	for (const [slug, title, description] of articles) {
		// agent-35 已删除：idx=34 起跳过其原日期槽位
		const published = dates2026[idx < 34 ? idx : idx + 1];
		plan.push({ slug, title, description, category: "Agent", tags: ["Agent"], series: module, year: 2026, published });
		idx++;
	}
}

function assert(cond, message) {
	if (!cond) throw new Error(`content-plan 校验失败：${message}`);
}

assert(plan.length === 71, `总篇数应为 71，实际 ${plan.length}`);
assert(new Set(plan.map((p) => p.slug)).size === 71, "slug 必须唯一");
assert(new Set(plan.map((p) => p.title)).size === 71, "标题必须唯一");

for (const year of [2024, 2026]) {
	const items = plan.filter((p) => p.year === year);
	const expectedCount = year === 2024 ? 36 : 35;
	assert(items.length === expectedCount, `${year} 年应为 ${expectedCount} 篇`);
	for (let i = 0; i < items.length; i++) {
		const p = items[i];
		assert(p.published.startsWith(`${year}-`), `${p.slug} 日期不在 ${year} 年`);
		assert(p.published >= `${year}-01-01`, `${p.slug} 早于 ${year}-01-01`);
		const minLen = year === 2024 ? 3 : 2;
		const maxLen = year === 2024 ? 15 : 30;
		if (i > 0) {
			const prev = items[i - 1];
			assert(p.published > prev.published, `${p.slug} 日期未严格升序`);
			const days = (Date.parse(`${p.published}T00:00:00Z`) - Date.parse(`${prev.published}T00:00:00Z`)) / 86400000;
			assert(days >= minLen && days <= maxLen, `${prev.slug} -> ${p.slug} 间隔 ${days} 天不在 [${minLen},${maxLen}]`);
		}
	}
}
const last2026 = plan.filter((p) => p.year === 2026).at(-1);
assert(last2026.published <= "2026-12-21", `2026 末篇 ${last2026.published} 超过 2026-12-21`);
const last2024 = plan.filter((p) => p.year === 2024).at(-1);
assert(last2024.published <= "2024-12-31", `2024 末篇 ${last2024.published} 超过 2024-12-31`);

const descProblems = plan
	.filter((p) => p.description.length < 30 || p.description.length > 80)
	.map((p) => `${p.slug}(${p.description.length})`);
assert(descProblems.length === 0, `description 长度不在 30-80：${descProblems.join(", ")}`);

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const write = process.argv.includes("--write");
	const payload = {
		rule: {
			java2024: { start: START_2024, gapCycle: GAP_CYCLE_2024, gapRange: [3, 15], range: ["2024-01-01", "2024-12-31"] },
			agent2026: { start: START_2026, gapCycle: GAP_CYCLE_2026, gapRange: [2, 30], range: ["2026-01-01", "2026-12-21"] },
		},
		count: plan.length,
		articles: plan,
	};
	if (write) fs.writeFileSync(PLAN_FILE, `${JSON.stringify(payload, null, 2)}\n`);
	for (const year of [2024, 2026]) {
		const items = plan.filter((p) => p.year === year);
		console.log(`\n== ${year} 序列（${items.length} 篇，${items[0].published} ~ ${items.at(-1).published}）==`);
		items.forEach((p, i) => {
			const gap = i === 0 ? "-" : String((Date.parse(`${p.published}T00:00:00Z`) - Date.parse(`${items[i - 1].published}T00:00:00Z`)) / 86400000);
			console.log(`${String(i + 1).padStart(2, "0")} ${p.published} gap=${gap.padStart(2)} ${p.category.padEnd(5)} ${p.slug}`);
		});
	}
	console.log(`\nOK: 71 篇计划通过所有日期/间隔/唯一性/描述长度断言${write ? `，已写入 ${path.relative(ROOT, PLAN_FILE)}` : ""}`);
}

export { plan, assert };
