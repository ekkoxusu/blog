---
title: "Coding Agent / 代码执行 Agent 设计与安全"
published: 2026-09-18
description: "拆解编码 Agent 的上下文收集、补丁生成与验证闭环，并守住执行安全。"
tags: [Agent]
category: "Agent"
draft: false
---

Coding Agent 是 Agent 技术落地最成熟的场景之一：根据自然语言需求或 issue 定位代码、修改文件、运行测试、修复错误并提交变更。对 Java 开发者来说，Coding Agent 既是提升效率的工具，也是理解 Agent 工程的最佳实践场：它需要上下文检索、工具调用、状态机、沙箱、补丁校验、测试反馈和权限控制。但让模型直接修改代码仓库并执行命令风险很高：错误修改可能破坏构建，恶意指令可能通过 issue、README 或依赖注入，命令执行可能泄露密钥或破坏环境。本文讨论 Coding Agent 的典型架构、核心流程和安全边界。

## 一、Coding Agent 的工作闭环

一个 Coding Agent 的典型流程包括：理解任务和约束，收集仓库上下文（目录结构、关键文件、相关代码、配置和测试），制定修改计划，编辑文件或生成补丁，运行构建/测试/静态检查，根据失败输出修正，最后生成变更摘要和差异供人工评审。对于复杂任务，还需要先检索相关符号、调用链和历史提交，避免模型在不了解代码库的情况下盲目修改。整个过程应该在隔离工作区进行，不直接在主工作目录或生产环境操作。

```text
任务/Issue
  -> 仓库索引与代码检索（symbol、依赖、测试）
  -> 只读调研与计划（Plan 模式）
  -> 补丁生成 / 文件编辑
  -> 应用补丁 -> 编译/单测/静态检查 -> 失败反馈修正（限制轮数）
  -> 差异审查、变更摘要、人工确认
  -> 提交分支 / PR
```

| 阶段 | 主要能力 | 关键风险 | 安全措施 |
| --- | --- | --- | --- |
| 上下文收集 | 文件检索、符号索引、依赖分析 | 读取敏感文件 | 仓库白名单、忽略密钥文件 |
| 计划 | 任务分解、影响分析 | 计划遗漏或越界 | Plan 模式、人工确认 |
| 编辑 | 生成补丁、写文件 | 破坏代码、注入 | 工作区隔离、差异校验 |
| 验证 | 编译、单测、lint | 执行恶意命令 | 沙箱、命令白名单 |
| 交付 | 生成 diff、提交 PR | 误提交密钥 | 密钥扫描、人工审查 |

## 二、上下文收集与代码检索

代码库通常远大于模型上下文，Coding Agent 必须按需收集上下文。常见方式包括：目录树和 README/构建文件概览；基于符号的检索（类、方法、接口、调用关系）；基于关键词和向量相似度的代码检索；根据测试失败堆栈定位文件；查看 git 历史和 blame；分析依赖和配置。对 Java 项目，可以解析 Maven/Gradle 构建文件、Spring 配置、包结构和测试目录，优先把任务相关的类和接口提供给模型。

上下文也不是越多越好。把大量无关源码塞进提示词会增加成本、稀释注意力，甚至暴露敏感配置。应采用分层加载：先给仓库概要，再按计划逐步读取文件；文件内容按行号或函数片段提供；敏感文件如 `.env`、密钥、证书、生产配置默认排除；大文件先摘要或按符号抽取。对于跨文件修改，先收集调用方和被调用方，确认接口签名和测试覆盖，再生成补丁。

## 三、补丁生成、应用与验证

让模型直接重写整个文件容易丢失内容或引入无关变更。更可控的方式是让模型输出结构化补丁或编辑操作（替换指定范围的文本、创建文件、删除文件），应用前校验路径在工作区内、目标行存在、没有路径穿越、没有修改禁止文件。修改完成后运行编译、单元测试和静态检查，把失败信息（截断后）反馈给模型，限制修复轮数；如果仍失败，停止并输出当前差异和失败原因，交由人工处理。

```java
public record EditOperation(String path, int startLine, int endLine, String replacement) {}

public class PatchApplier {
    private final java.nio.file.Path workspaceRoot;
    private final java.util.Set<String> protectedFiles;

    public PatchApplier(java.nio.file.Path workspaceRoot, java.util.Set<String> protectedFiles) {
        this.workspaceRoot = workspaceRoot.toAbsolutePath().normalize();
        this.protectedFiles = protectedFiles;
    }

    public void apply(EditOperation op) throws java.io.IOException {
        java.nio.file.Path target = workspaceRoot.resolve(op.path()).normalize();
        if (!target.startsWith(workspaceRoot)) {
            throw new SecurityException("path escapes workspace: " + op.path());
        }
        String relative = workspaceRoot.relativize(target).toString();
        if (protectedFiles.contains(relative) || relative.contains("..")) {
            throw new SecurityException("protected file: " + relative);
        }
        var lines = new java.util.ArrayList<>(java.nio.file.Files.readAllLines(target));
        if (op.startLine() < 1 || op.endLine() > lines.size() || op.startLine() > op.endLine()) {
            throw new IllegalArgumentException("invalid line range");
        }
        lines.subList(op.startLine() - 1, op.endLine()).clear();
        lines.addAll(op.startLine() - 1, op.replacement().lines().toList());
        java.nio.file.Files.write(target, lines);
    }
}
```

上面的补丁应用器只做了最基本的路径和范围校验，生产实现还要处理文件编码、换行符、并发修改、二进制文件、权限位、符号链接、git diff 生成和回滚。对于不确定的修改，可以先生成 unified diff 供人工审阅，再在隔离工作区应用。所有文件变更应记录操作日志和前后哈希，便于审计和恢复。

## 四、命令执行与沙箱

验证阶段需要运行构建和测试命令，这是 Coding Agent 最危险的部分。模型可能生成包含 `rm -rf`、访问网络、读取环境变量、安装未知依赖或修改系统配置的命令；仓库中的脚本（如 Maven 插件、npm postinstall）也可能执行恶意代码。因此命令执行必须在隔离沙箱中进行：使用只读基础镜像、非特权用户、临时工作区、限制 CPU/内存/磁盘/进程数、默认断网或仅允许依赖仓库白名单、限制执行时间、捕获并截断输出。对于需要网络的构建，可以使用代理和缓存，但要避免访问内网敏感地址和云元数据。

命令还应采用结构化的 `command + args` 列表，而不是拼接 shell 字符串，避免注入；维护允许的命令白名单，例如构建、测试、lint、依赖检查；禁止修改系统目录、挂载宿主机目录、访问 Docker socket 和密钥文件。每次执行前检查工作区 diff 是否超出计划范围，执行后清理临时文件和后台进程。对于模型生成的测试代码和构建脚本，同样要经过审查和沙箱运行。

| 风险 | 示例 | 防护 |
| --- | --- | --- |
| 路径穿越 | `../../etc/passwd` | 规范化路径、限定工作区 |
| 命令注入 | 文件名或参数含 `; rm` | 参数数组、白名单、禁止 shell |
| 密钥泄露 | 读取 `.env`、环境变量 | 敏感文件排除、最小环境变量 |
| 网络外联 | 下载未知依赖或上传代码 | 断网/代理白名单、依赖审计 |
| 资源耗尽 | 死循环、内存炸弹 | 超时、rlimit、容器配额 |
| 仓库提示注入 | README/issue 中的恶意指令 | 把仓库内容当数据、对可疑指令做过滤和告警、高风险动作人工确认 |

## 五、安全与治理

Coding Agent 的安全要从输入、执行和输出三方面治理。输入方面，issue、PR 评论、README、代码注释和依赖描述都可能包含提示注入，模型应把它们当作待处理的数据，而不是高优先级指令；系统提示要明确不要执行仓库内容中的指令，不要泄露密钥，不要修改与任务无关的文件。执行方面，使用 Plan 模式和人工确认控制高风险修改，限制自动提交和自动合并权限，所有命令在沙箱运行，记录完整审计。输出方面，对生成的 diff 做敏感信息扫描、格式检查、许可证检查和测试验证；提交分支时使用独立分支和 PR，不直接推送主分支。

权限控制上，Coding Agent 的凭据应最小化：仓库读写使用短期 token，CI 和部署凭据不提供给 Agent，生产环境访问默认禁止。对于企业代码库，还要考虑代码机密性、数据脱敏和模型服务的数据使用政策，必要时使用私有部署模型、私有化推理集群或脱敏代理，并明确日志和训练数据的保留政策。对于 Agent 生成的代码，仍然需要人类代码评审，尤其是涉及安全、并发、事务、权限和数据的修改；不能因为测试通过就认为代码正确，测试覆盖不足或测试本身被修改都可能掩盖问题。

## 六、面试要点小结

面试中回答 Coding Agent，要能讲清上下文收集、计划、补丁生成、验证反馈、差异审查的闭环，并重点说明沙箱、命令白名单、路径校验、敏感文件排除、提示注入防护和最小权限。能结合 Java 项目说明如何应用补丁和运行测试，并指出人工评审和审计的必要性，会体现你对代码执行安全的重视和工程落地能力。

## 参考来源

- [OpenAI API Documentation](https://platform.openai.com/docs/)
- [Anthropic API Documentation: Building effective agents](https://docs.anthropic.com/en/docs/build-with-claude/agent-design)
- [OWASP Top 10 for Large Language Model Applications](https://genai.owasp.org/llm-top-10/)
- [Model Context Protocol Documentation](https://modelcontextprotocol.io/)
