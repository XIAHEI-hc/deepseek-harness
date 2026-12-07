# 基线差异与接口映射

`tools/check.py source` 对比开发包 `SOURCE_MAP.csv` 的 51 个基线文件。实施后以下六个基线文件被有意修改；其余 45 个文件的 git blob 仍与开发包一致。

| 基线文件 | 变更 | 真实符号/调用链 | 接口归属 |
|---|---|---|---|
| `services/platform/src/app.ts` | 组合资料服务、HTTP 路由、能力令牌与运行时环境注入 | `createPlatformApp` → `openSpaceService` → `new SpaceHttp` → `createGateway(GatewayDeps.space)`；`envForUser` 注入 `DSH_SPACE_API_URL`/`DSH_SPACE_CAPABILITY_TOKEN` | `PlatformApp.space` 为新增可选接口；`createPlatformApp` 保持原签名 |
| `services/platform/src/config.ts` | 增加 `PlatformConfig.space` 与覆盖项，复用 `runtimeRoot` | `loadPlatformConfig` → `loadSpaceConfig`；`createPlatformConfig` → `validateSpaceConfig` | `PlatformConfig.space` 新增；原有 runtime 字段不变 |
| `services/platform/src/gateway/index.ts` | 在代理前拦截 `/api/space/v1` 与 `/api/space/internal` | `createGateway` → `handleSpace` → `authenticate`/CSRF/Origin → `SpaceHttp`；内部前缀先验能力令牌 | `GatewayDeps.space`、`spaceCapability` 新增可选依赖；代理行为仅对这两个前缀改变 |
| `packages/bundle/web-app/cordis.patch.yml` | 注册 `ui-space` 行并默认禁用 | Loader 行 `id: ui-space`、`name: @deepseek-ai/dsh-client-ui-space` | 新增行；基础 Web/桌面不加载面板 |
| `packages/bundle/web-app/package.json` | 增加 `@deepseek-ai/dsh-api-space-bridge`、`@deepseek-ai/dsh-client-ui-space`；其余行为工作区依赖清单归一化 | 包解析通过 Loader 行名完成 | 新增依赖行；无导出改名 |
| `deploy/runtime/platform-runtime.patch.yml` | 平台覆盖层启用 `ui-space`，新增 `space-bridge` 行并由环境变量禁用 | `space-bridge` 读取 `DSH_SPACE_API_URL`/`DSH_SPACE_CAPABILITY_TOKEN`；`ui-space` 仅平台模式启用 | 新增插件行；个人 Web 覆盖层不变 |

## 映射结论

- 没有替换或伪造既有符号；所有新增接口均由现有调用点显式接线。
- `SpaceService`、`SpaceHttp`、`SpaceRuntimeCapability`、`ui-space` 与 `space-bridge` 是新增接口，已在上表标注；`createPlatformApp`、`createGateway`、`PlatformConfig` 仅做可选扩展。
- 基线中其余路径未改动，无需符号映射替代。

## 复现

```sh
python .w3devpack/W3_Space/tools/check.py source .
git diff --name-only 808a85b5a2..HEAD -- $(python - <<'PY'
import csv
print(' '.join(r['现有路径'] for r in csv.DictReader(open('.w3devpack/W3_Space/SOURCE_MAP.csv', encoding='utf-8-sig'))))
PY
)
```
