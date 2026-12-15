---
description: "W3 资料空间的运行时侧桥：归档交付的成果，并把已授权的固定版本物化为只读运行输入。"
kind: "package-reference"
---

# @deepseek-ai/dsh-api-space-bridge

[English](README.md) | 中文

W3 资料空间的运行时侧桥。在平台运行时中，它监听 `deliverables/presented`，精确快照声明的文件，并用短期运行时能力令牌把它们提交到 `/api/space/internal/deliveries/stage`。个人构建从不加载它。

## 概述

该桥是交付归档的可信半边：平台从不扫描工作区，运行时从不发送宿主路径。每个已呈现文件只打开一次，按普通单链接文件校验、按大小设限，并连同事件的会话、序号与索引 staged。重放事件由平台去重。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

平台 overlay 用 supervisor 提供的 `DSH_SPACE_API_URL` 与 `DSH_SPACE_CAPABILITY_TOKEN` 插入该行。任一变量缺失时该行被禁用，因此个人或关闭资料空间的运行时保持原样启动。

<a id="surfaces"></a>
### 接口

- 对 `deliverables/presented` 使用 `ctx.on('session/event')`。
- 通过平台网关向外的 `POST /api/space/internal/deliveries/stage`。
- 运行输入的 `agent/pre-step`：获取平台运行清单，校验每个固定版本的摘要与大小，在会话工作区的 `.dsh-space-inputs/<alias>/` 下写入只读副本，再在日志中前置 `space-inputs` 消息。每个别名目录在写入前会被清空，因此后续轮次可以替换同一路径上的只读副本。

<a id="model-experience"></a>
## 模型体验

### 运行输入

#### 模型看到什么

当运行清单授权固定版本时，该桥会前置一条带 `space-inputs` 来源的已记录用户消息；它按 `.dsh-space-inputs/<alias>/<name>` 列出每个已物化的只读副本及其 sha256。它不添加工具、提示段或其他消息。

#### Token 影响

每个存在已授权输入的轮次一条用户消息，每个已物化版本一行；令牌数随文件数与摘要文本增长。

#### KV 缓存影响

前置的运行输入消息会随已授权版本变化而逐轮变化，因此后续对话内容之前的请求前缀可能改变；该桥不会重写更早历史。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 只归档正式的 `deliverables/presented` 事件；聊天附件回执和已保存回答属于独立阶段。
- 该桥通过运行时日志与平台交付行报告失败；交付卡状态和重试按钮属于客户端工作。
- 每个文件一次 staging 请求；大型交付按顺序处理而非并行。
- 运行输入物化共享工作区级 `.dsh-space-inputs/<alias>/` 路径；同一项目中并发 Session 使用相同别名时可能互相替换副本，且已完成的运行输入不会自动从工作区清理。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
