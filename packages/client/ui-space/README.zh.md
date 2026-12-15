---
description: "W3 个人资料空间：侧栏入口、按来源/文件夹/回收站查看的资料列表、详情抽屉、上传，以及项目主页的固定版本成果与资料名搜索。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-space

[English](README.md) | 中文

W3 个人资料空间：持久的侧栏入口、按来源、文件夹和回收站视图查看的资料列表、详情抽屉以及直接上传。所有请求都发往经过认证的平台接口 `/api/space/v1`；该插件只在 W3 平台 overlay 中启用。

## 概述

该面板是用户已归档上传与已完成 AI 交付的 Web 管理视图。它按当前版本列出资料，支持按名称、来源、文件夹、收藏和回收站筛选，预览安全的文本与图片，以附件形式下载每个版本，并通过预留/提交协议上传本地文件。它还用 Host 当前计入该项目的对话的固定版本交付填充项目主页的成果页签。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

该行在 [`packages/bundle/web-app/cordis.patch.yml`](../../bundle/web-app/cordis.patch.yml) 中注册为 `disabled: true`，仅由 [`deploy/runtime/platform-runtime.patch.yml`](../../../deploy/runtime/platform-runtime.patch.yml) 启用。插件依赖 `slots` 与 `locale` 服务及平台身份会话；当 `/api/space/v1/capabilities` 返回 `enabled: false` 时，它不会渲染出可用内容。

<a id="surfaces"></a>
### 接口

- `sidebar.panellist` 行 `space`，order 5，打开带 key 的 `main` 面板。
- `main` key `space`：资料列表、文件夹筛选、搜索、上传与详情抽屉。
- `w3.project.outputs` 根级单 seat：项目主页的成果页签，按最新优先列出该项目的固定版本交付并支持游标翻页、固定版本下载、定位原消息以及在新项目对话中引用。
- `w3AssetSearch` Cordis 服务：V2 统一搜索对话框的个人资料名提供方。`search(query, limit, signal)` 在能力关闭时返回 ready 资料名或不可用标记；`openAsset(assetId, versionId)` 选中资料空间面板并打开该固定版本的详情抽屉。

<a id="pages-and-state"></a>
### 页面与状态

页面只拥有视图状态：当前页签、搜索文本、文件夹选择、详情选择、预览和上传进度。项目成果页签拥有已加载行、续页游标以及每行的引用/定位状态；它从平台项目列表读取分页，从不接收宿主路径或所有者 id。资料搜索提供方针对非空名称查询请求一页 ready 资料，并先读取能力，因此关闭的资料空间会被报告为不可用，而不是空结果。能力、文件夹、资料与预览都通过注入面传入。

<a id="model-experience"></a>
## 模型体验

无。该插件只读写平台资料 API，不增加工具、提示文本或模型可见输入。

#### KV 缓存影响

无；模型请求内容不发生变化。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 只注册了简体中文和英文词典；其余语言在翻译落地前回退到英文。
- 列表只加载一页，尚不追加下一游标；分页随批量选择工作一起实现。
- 文件夹创建仅支持当前文件夹下的一级；从面板移动文件夹延期。
- 详情抽屉只预览文本和图片；PDF 与压缩包按设计只提供下载。
- 项目成果页签依赖 `GET /api/space/v1/projects/{workspaceId}/outputs`；定位成果会打开其源对话并高亮该 Turn 的交付卡（成果对应的原始消息），而引用会打开一个新的项目对话并把固定版本放入草稿。通过回收站撤销资料会把项目成果行更新为不可用并移除其下载与引用操作；已提交的运行输入来源保留为已准备引用。
- 个人资料名搜索没有项目过滤：`assets({ q, status: 'ready' })` 返回所有者跨来源的 ready 资料，因此项目范围搜索排除该提供方，改为读取显式项目资料。该提供方只返回一页资料，不会继续翻页。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
