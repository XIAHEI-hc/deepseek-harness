# 资料空间升级与回退

## 数据布局

| 路径 | 内容 |
|---|---|
| `<dataDir>/identity.sqlite` | 平台身份、会话、权限版本 |
| `<dataDir>/space.sqlite` | 资料元数据：资产、版本、绑定、outbox、运行清单、选择、迁移台账 |
| `<spaceRoot>/objects` | 已提交对象，按 owner HMAC、shard、blob id 命名 |
| `<spaceRoot>/staging` | 未提交上传，启动后可清理 |
| `<spaceRoot>/snapshots` | 归档前快照 |
| `<spaceRoot>/ops` | 导入/回退批次记录 |

`schema` 迁移为单调版本 1→5，全部为新增表、索引或列，不删除旧数据。版本 3 增加旧数据映射，版本 4 增加草稿选择，版本 5 为运行清单增加名称与类型。

## 升级步骤

1. 停止平台进程，确认没有运行中的运行时子进程。
2. 备份 `dataDir` 与 `spaceRoot`，记录文件清单与 SHA-256。
3. 部署新代码与 `deploy/runtime/platform-runtime.patch.yml`，保持 `DSH_SPACE_ENABLED=true`。
4. 启动平台；迁移在打开 `space.sqlite` 时自动执行。
5. 验证登录、`/api/space/v1/capabilities`、资产列表与一个下载哈希。
6. 观察 outbox 是否有积压或失败；需要时暂停重放。

## 配置示例

| 变量 | 默认 | 作用 |
|---|---|---|
| `DSH_SPACE_ENABLED` | `false` | 关闭时资料 API 返回 503，认证与其余站点不受影响 |
| `DSH_SPACE_ROOT` | `<dataDir>/space` | 对象与快照根目录 |
| `DSH_SPACE_MAX_ASSET_MIB` | 包内默认 | 单文件上限 |
| `DSH_SPACE_QUOTA_MIB` | 包内默认 | 每用户配额 |
| `DSH_SPACE_UPLOAD_TTL_MINUTES` | 包内默认 | 上传预留有效期 |
| `DSH_SPACE_SELECTION_TTL_MINUTES` | 60 | 草稿选择有效期 |
| `DSH_SPACE_RUN_TTL_MINUTES` | 15 | 运行清单有效期 |
| `DSH_SPACE_ARCHIVE_WORKER` | `true` | 是否运行归档 worker |
| `DSH_SPACE_ARCHIVE_INTERVAL_SECONDS` | 15 | 归档扫描间隔 |
| `DSH_SPACE_OUTBOX_PAUSED` | `false` | 暂停新归档，保留 pending 队列 |
| `DSH_SPACE_INLINE_PREVIEW` | `true` | 文本与安全图片内联预览 |
| `DSH_SPACE_ALERT_WEBHOOK_URL` | 空 | 接收脱敏告警 JSON 的外部 webhook |
| `DSH_SPACE_BACKLOG_ALERT_THRESHOLD` | 0 | pending 达到该值时告警并自动暂停，0 关闭 |
| `DSH_SPACE_LIST_DEFAULT_LIMIT` | 50 | 列表默认页大小 |
| `DSH_SPACE_LIST_MAX_LIMIT` | 200 | 列表最大页大小 |
| `DSH_PLATFORM_SPACE_KEY_SECRET` | 必填 | owner HMAC 密钥，不得与运行时共享 |

运行时覆盖层 `deploy/runtime/platform-runtime.patch.yml` 在平台模式下启用 `ui-space` 并注入 `space-bridge`；基础 Web 包保持 `ui-space: disabled: true`，不影响个人 Web 与桌面。

## 关闭开关

设置 `DSH_SPACE_ENABLED=false` 并重启。资料 API 返回 503，登录和其余站点继续工作；数据库、对象与 outbox 原样保留。重新启用后队列继续处理。

## 回退

1. 停止平台。
2. 恢复升级前的 `dataDir` 与 `spaceRoot` 快照；不要只回退代码而保留新 schema，避免旧代码读到新列。
3. 部署上一版代码与覆盖层。
4. 启动并验证资产数量、样例哈希与登录。
5. 如果只回退功能而不回退数据，保持 `DSH_SPACE_ENABLED=false`，先冻结读写。

`reports/S09.md` 记录了关闭开关、队列恢复、重启与回退演练的实际结果。

## 队列与完整性

- 积压：`DSH_SPACE_OUTBOX_PAUSED=true` 或运行时 `setOutboxPaused(actor,true)` 暂停；恢复后按 pending 重放，审计记录处置人。
- 哈希不符：内部版本读取校验 SHA-256，不符时写入 `space.integrity.halt` 并返回 500；此后资料调用返回 503，重启进程恢复。
- 权限：所有浏览器与内部读取按 owner 作用域，跨用户请求返回 404。

## 备份恢复命令（PowerShell）

```powershell
$data = '<dataDir>'
$space = '<spaceRoot>'
$backup = '<backupDir>'
Copy-Item $data $backup\data -Recurse
Copy-Item $space $backup\space -Recurse
# 恢复时反向复制；平台必须在停止状态执行
```
