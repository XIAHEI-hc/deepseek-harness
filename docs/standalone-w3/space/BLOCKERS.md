# 外部依赖与阻塞项

本文件列出当前环境无法完成的验收编号及缺少的具体配置或权限。恢复这些依赖后按编号重跑，不得用模拟结果替代。

## 真实 W3 身份

- 缺少：`W3_CLIENT_ID`、`W3_CLIENT_SECRET`、`W3_AUTHORIZE_URL`、`W3_TOKEN_URL`、`W3_USERINFO_URL`、`W3_REDIRECT_URI`。
- 缺少：可用的 W3 测试租户、已登记的回调域名与两个独立测试账号。
- 影响：S00-02 双身份同名项目与文件、S00-03 真实 W3 启动、S09-02 双身份端到端。
- 解除方式：在一次性测试环境设置上述变量（`AUTH_MODE=w3`），不得指向生产租户。

## 容器执行器与真实模型

- 已具备：`dsh-runtime:2026.11.23.7` 镜像、Docker daemon 与 Windows→WSL 路径转换脚本；真实容器用例已通过。
- 缺少：真实模型端点与 `DEEPSEEK_API_KEY`。
- 影响：S01-03、S01-04、S01-06 的容器模式端到端检查；S09-02 的模型读取随机标记；S05-05 的真实交付卡录像。
- S01-04 另有一个代码缺口：`buildTaskContainerArgs` 没有调用点，真实任务执行器尚未接入。
- 容器模式的真实运行时容器可以在 WSL 内启动，但 Windows 平台进程无法路由到 WSL 用户定义网桥，探针超时后容器被回收；需要在 Linux 主机执行该端到端检查。
- 本机 Windows 主机通过路径转换脚本运行了真实容器用例；Linux 生产主机不需要转换。
- 解除方式：用 `deploy/scripts/build-runtime-image.sh` 构建镜像，在隔离主机启动 `DSH_RUNTIME_KIND=container`，模型凭据只注入测试实例。

## 告警与灰度控制

- 缺少：外部告警通道、灰度批次控制器与处置人目录。
- 影响：S09-05 的外部告警与自动灰度停止。
- 已具备：哈希不符进程级停机、权限请求 404、outbox 暂停/恢复与审计；这些只是本地防护，不等于告警接入。

## 既有测试差异

- `packages/client/ui-deliverables` 的 `present-open` 符号链接拒绝用例在本机 Windows 返回 `EPERM`。
- `packages/client/ui-sidebar-documentpreview` 的 license-bundle 用例依赖 `pnpm pack`，在本机并发运行下超时。
- 两者属于未改动包，需在 Linux CI 复跑；不阻塞资料空间服务端与面板测试。

## 不受阻的独立工作

Mock 身份、进程运行时、SQLite/PostgreSQL、真实浏览器与 10k 资产性能验证均已执行；剩余工作集中在上述真实依赖和两个未改动包的 Windows 差异。
