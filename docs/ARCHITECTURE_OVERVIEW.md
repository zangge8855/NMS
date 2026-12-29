# Architecture Overview

## 中文

### 系统组成

NMS 由三层构成：

- **前端**：`client/` 下的 React 18 + TypeScript + Vite 单页应用，类型定义位于 `client/src/types/index.ts`。
- **后端**：`server/index.ts`（兼容 `server/index.js` 入口）启动的 Express + TypeScript 应用，提供 REST API、WebSocket 服务、静态资源托管与统一错误处理，类型定义位于 `server/types/index.ts`。
- **数据层**：默认使用 `data/` 下的本地 JSON 文件存储，可按配置切换到 PostgreSQL（`dual` 双写或 `db` 模式）。

### 请求链路

1. 浏览器请求前端页面或静态资源；生产模式下由系统设置 `site.accessPath` 决定真实入口，未命中时可按 `site.camouflageEnabled` 返回伪装首页。
2. 前端通过 `/api/*` 调用后端接口。
3. 请求依次经过认证、权限守卫、路由、业务服务与存储层。
4. 实时监控页先通过 `/api/ws/ticket` 换取单次票据，再建立 WebSocket 连接。
5. 涉及远程面板的数据读写由服务层经面板网关（`services/panelGateway.ts`）与客户端（`lib/panelClient.ts`）转发。

### 后端分层

- `routes/`：HTTP 路由入口，处理参数校验、RBAC 权限与统一响应格式（`routes/*.ts`）。
- `services/`：业务编排，涵盖用户治理、订阅同步、邮件认证、日志聚合（`services/*.ts`）。
- `repositories/` / `store/`：文件与数据库双后端的持久化抽象（`repositories/*.ts`、`store/*.ts`）。
- `lib/`：后台调度与核心领域库，包括健康巡检、生命周期自动化、端口探测、规则编译、审计与通知（`lib/*.ts`）。
- `db/`：PostgreSQL 初始化、表结构迁移与运行模式切换（`db/*.ts`）。
- `types/`：领域实体与接口契约（`types/*.ts`）。

### 核心模块

- **认证与会话**：`routes/auth.ts`、`middleware/auth.ts`、`services/authSessionService.ts`、`services/emailAuthService.ts`
- **节点与面板代理**：`routes/servers.ts`、`services/panelGateway.ts`、`lib/panelClient.ts`、`lib/proxyAccessPolicy.ts`、`lib/serverHealthMonitor.ts`、`lib/serverStatusService.ts`
- **用户与策略解析**：`routes/users.ts`、`routes/clients.ts`、`routes/userPolicy.ts`、`routes/userGroups.ts`、`services/userAdminService.ts`、`lib/userPolicyResolver.ts`、`lib/clientEntitlements.ts`
- **生命周期与配额自动化**：`lib/userLifecycleService.ts`、`store/lifecycleStateStore.ts`、`routes/system.ts`（`/api/system/automation/*`），并与 `serverHealthMonitor.onServerRecovered` 挂钩自动重放离线节点补偿队列
- **订阅分发、规则编译与主动容灾**：`routes/subscriptions.ts`、`lib/inboundPortProbeService.ts`、`lib/subscriptionRuleCompiler.ts`、`store/subscriptionRuleTemplateStore.ts`、`services/subscriptionSyncService.ts`、`services/subscriptionAuditService.ts`、`lib/subscriptionAlias.ts`
- **审计与流量**：`routes/audit.ts`、`routes/traffic.ts`、`store/trafficStatsStore.ts`、`lib/auditEventEnrichment.ts`
- **系统设置与通知**：`routes/system.ts`、`store/systemSettingsStore.ts`、`store/inviteCodeStore.ts`、`lib/telegramAlertService.ts`、`lib/notifications.ts`、`lib/subscriptionExpiryNotifier.ts`、`lib/alertEngine.ts`
- **安全与伪装**：`lib/securityAudit.ts`、`lib/batchRiskControl.ts`、`lib/taskQueue.ts`、`lib/requestIp.ts`、`lib/ipGeoResolver.ts`、`lib/ipIspResolver.ts`、`lib/siteCamouflage.ts`、`middleware/siteCamouflage.ts`、`middleware/searchBotProtection.ts`

### 存储模式

| 模式 | 读取 | 写入 | 适用场景 |
| --- | --- | --- | --- |
| `file` | 文件 | 文件 | 默认开发与轻量部署 |
| `dual` | 文件 | 文件 + PostgreSQL | 迁移与灰度验证 |
| `db` | PostgreSQL | PostgreSQL | 生产数据库模式 |

关键环境变量：`DB_ENABLED`、`DB_URL`、`STORE_READ_MODE`、`STORE_WRITE_MODE`、`DB_MIGRATION_AUTO`、`DB_BACKFILL_REDACT`。

`storeRegistry.ts` 统一注册全部持久化 Store（含 `lifecycle_state` 与 `subscription_rule_templates`），确保备份导入导出与数据库镜像一致。

### 前端结构

- **布局与样式**：`Sidebar` + `Header` + 主内容区 + 移动端底部导航；样式按 `tokens.css` -> `theme.css` -> `identity.css` -> 按功能拆分的模块化样式表（如 `automation-and-rules.css`）分层维护，遵循键盘无障碍（`rovingTabs.ts`）与移动端安全区适配。
- **管理工作区**：Dashboard、Servers（含 API Token 与 3x-ui v3 面板功能页签）、Inbounds、Users（含用户分组、重置策略与规则模板绑定）、Subscriptions（`分发与预览` / `规则模板` / `容灾与端口探测` 三个惰性加载工作区）、Audit、Capabilities、Tools。
- **系统工作区（仅 `admin`）**：Settings（入口与订阅、安全与注册、自动化与巡检、通知渠道、数据备份、存储与状态、节点控制台）与 Xray Console。
- **普通用户自助页**：Subscriptions（精简导入与规则模板切换）、Downloads、Account。

### 安全边界

- **四层 RBAC 路由守卫**：`/api/ws`、`/api/capabilities`、`/api/protocol-schemas`、`/api/audit`、`/api/traffic`、`/api/servers`、`/api/panel`、`/api/batch`、`/api/jobs`、`/api/user-policy`、`/api/user-groups`、`/api/users`、`/api/clients`、`/api/certificates` 与 `/api/system` 挂载在 `authMiddleware + auditorOrAbove` 之下；写操作按路由细分要求 `operatorOrAbove`（运维不得变更非 `user` 工作人员账号）或 `adminOnly`（`/api/xray`、`/api/system/settings`、`/api/system/automation/lifecycle/*`、规则模板增删改、凭据轮换与审计清空）。
- **面板代理白名单（`lib/proxyAccessPolicy.ts`）**：先对路径做解码和 POSIX 规范化再鉴权；`operator` 禁止访问面板设置、Token、数据库导入导出和多节点接口，`auditor` 仅允许白名单内的只读 GET/POST 路径。
- **订阅容灾与 SSRF 防护**：`inboundPortProbeService` 探测目标地址前会过滤回环、链路本地及私有保留网段；仅在端口连续失败达到阈值且全量故障比例未触发全局熔断（默认 70%）时才摘除入站。
- **静态加密与轮换**：节点凭据、Webhook/Bark 密钥、证书私钥、Cloudflare Token 与订阅令牌使用 `CREDENTIALS_SECRET` 加密存储，支持 `POST /api/system/credentials/rotate` 统一轮换；备份采用 AES-256-GCM + scrypt v3。
- **公开接口隔离**：公开订阅访问走独立令牌校验与 60 次/分钟限流；自定义入口路径和伪装首页不改写 `/api/subscriptions/public/*`。

### 后台调度与停机流程

- **后台服务**：`serverHealthMonitor`（节点健康采样与恢复事件）、`userLifecycleService`（周期流量重置、到期/超额自动停用与离线补偿重放）、`inboundPortProbeService`（TCP 入站端口探测与防抖熔断）、`telegramAlertService`、`subscriptionExpiryNotifier`。
- **WebSocket 防护**：`/api/ws/ticket` 签发带 `jti` 与 `tokenVersion` 的单次票据，防重放缓存上限 10,000，单帧载荷限制 64 KiB。
- **优雅停机**：收到 `SIGTERM`/`SIGINT` 后顺序停止上述后台调度，刷盘通知队列、审计缓冲、安全日志写入流与数据库快照队列，再关闭 WebSocket、HTTP、PostgreSQL 和 SQLite 连接。

### CI/CD

- `.github/workflows/ci.yml`：每次 push/PR 运行服务端测试、客户端 lint/typecheck/测试/构建与生产依赖漏洞扫描。
- `.github/workflows/docker.yml`：CI 通过后构建并推送镜像到 GHCR，支持手动触发。

### 扩展约定

- 新增功能保持 `route -> service -> store/repository` 分层，不直接在路由里写磁盘或 SQL。
- 新增持久化数据时同步在 `storeRegistry.ts` 注册，以接入统一备份与数据库双写。
- 新增界面优先拆分为独立惰性加载组件，并复用 `tokens.css` 变量。

---

## English

### System Layers

NMS consists of three layers:

- **Frontend**: React 18 + TypeScript + Vite SPA in `client/`, with shared types in `client/src/types/index.ts`.
- **Backend**: Express + TypeScript service started via `server/index.ts` (with `server/index.js` entry shim), serving REST APIs, WebSocket updates, built SPA assets, and centralized error handling.
- **Persistence**: local JSON files in `data/` by default, with optional PostgreSQL (`dual` or `db` runtime modes).

### Request Flow

1. Browser requests hit the static SPA (entry path governed by `site.accessPath`, with optional camouflage landing page for non-matching document paths).
2. The SPA calls `/api/*` endpoints.
3. Requests pass through auth, RBAC middleware, route handlers, services, and stores/repositories.
4. Real-time views request a single-use ticket from `/api/ws/ticket` before opening a WebSocket.
5. Panel mutations and reads are forwarded through `services/panelGateway.ts` and `lib/panelClient.ts`.

### Backend Structure

- `routes/`: HTTP entry points, validation, RBAC guards, and response formatting.
- `services/`: business orchestration (user administration, subscription sync, email auth, log aggregation).
- `repositories/` / `store/`: persistence adapters shared by file and PostgreSQL modes.
- `lib/`: background workers and domain utilities (health checks, lifecycle automation, port probing, rule compilation, audit, alerts).
- `db/`: PostgreSQL bootstrap, migrations, and storage mode switching.
- `types/`: domain models and payload interfaces.

### Core Modules

- **Auth & Sessions**: `routes/auth.ts`, `middleware/auth.ts`, `services/authSessionService.ts`, `services/emailAuthService.ts`
- **Servers & Panel Proxy**: `routes/servers.ts`, `services/panelGateway.ts`, `lib/panelClient.ts`, `lib/proxyAccessPolicy.ts`, `lib/serverHealthMonitor.ts`, `lib/serverStatusService.ts`
- **Users & Policy Resolution**: `routes/users.ts`, `routes/clients.ts`, `routes/userPolicy.ts`, `routes/userGroups.ts`, `services/userAdminService.ts`, `lib/userPolicyResolver.ts`, `lib/clientEntitlements.ts`
- **Lifecycle & Quota Automation**: `lib/userLifecycleService.ts`, `store/lifecycleStateStore.ts`, `routes/system.ts` (`/api/system/automation/*`), hooked into `serverHealthMonitor.onServerRecovered` for offline compensation replay
- **Subscriptions, Rule Compilation & Failover**: `routes/subscriptions.ts`, `lib/inboundPortProbeService.ts`, `lib/subscriptionRuleCompiler.ts`, `store/subscriptionRuleTemplateStore.ts`, `services/subscriptionSyncService.ts`, `services/subscriptionAuditService.ts`, `lib/subscriptionAlias.ts`
- **Audit & Traffic**: `routes/audit.ts`, `routes/traffic.ts`, `store/trafficStatsStore.ts`, `lib/auditEventEnrichment.ts`
- **System Settings & Alerts**: `routes/system.ts`, `store/systemSettingsStore.ts`, `store/inviteCodeStore.ts`, `lib/telegramAlertService.ts`, `lib/notifications.ts`, `lib/subscriptionExpiryNotifier.ts`, `lib/alertEngine.ts`
- **Security & Camouflage**: `lib/securityAudit.ts`, `lib/batchRiskControl.ts`, `lib/taskQueue.ts`, `lib/requestIp.ts`, `lib/ipGeoResolver.ts`, `lib/ipIspResolver.ts`, `lib/siteCamouflage.ts`, `middleware/siteCamouflage.ts`, `middleware/searchBotProtection.ts`

### Storage Modes

| Mode | Read Path | Write Path | Typical Use |
| --- | --- | --- | --- |
| `file` | file | file | default development and small deployments |
| `dual` | file | file + PostgreSQL | migration and staged rollout |
| `db` | PostgreSQL | PostgreSQL | production database mode |

Environment variables: `DB_ENABLED`, `DB_URL`, `STORE_READ_MODE`, `STORE_WRITE_MODE`, `DB_MIGRATION_AUTO`, `DB_BACKFILL_REDACT`.

All stores—including `lifecycle_state` and `subscription_rule_templates`—are registered in `storeRegistry.ts` so backups and database mirroring stay consistent.

### Frontend Architecture

- **Layout & Styling**: Sidebar, Header, main content, and mobile bottom navigation. Styles layer `tokens.css`, `theme.css`, `identity.css`, and feature-scoped modules (such as `automation-and-rules.css`) with roving-tab keyboard navigation (`rovingTabs.ts`) and mobile safe-area handling.
- **Staff Workspaces**: Dashboard, Servers (with API Tokens and 3x-ui v3 Panel Features), Inbounds, Users (including user groups, reset schedules, and rule template bindings), Subscriptions (`Distribution & Preview`, lazy-loaded `Rule Templates`, and `Failover & Port Probe`), Audit, Capabilities, and Tools.
- **Admin System Workbench (`admin` only)**: Settings (including lazy-loaded `Automation` tab and embedded Node Console) and Xray Console.
- **End-User Self-Service**: Subscriptions, Downloads, and Account.

### Security Boundaries

- **4-tier RBAC**: staff routes mount behind `authMiddleware + auditorOrAbove`, with route-level `operatorOrAbove` for operational mutations (blocking operator edits on staff accounts) and `adminOnly` for `/api/xray`, `/api/system/settings`, lifecycle execution/preview, rule template writes, credential rotation, and audit clearing.
- **Panel Proxy Allowlist (`lib/proxyAccessPolicy.ts`)**: paths are URL-decoded and POSIX-normalized before checking. `operator` is blocked from panel settings, tokens, DB import/export, and multi-node endpoints; `auditor` is limited to read-only allowlists.
- **Failover SSRF Protection & Circuit Breaker**: `inboundPortProbeService` rejects loopback, link-local, and private network ranges before probing, debounces consecutive failures, and halts exclusion when the failure ratio exceeds the global threshold (default 70%).
- **Encryption & Rotation**: stored node credentials, webhook/Bark secrets, certificate private keys, Cloudflare tokens, and subscription tokens are encrypted with `CREDENTIALS_SECRET` and rotated together via `POST /api/system/credentials/rotate`. Backups use AES-256-GCM + scrypt v3.
- **Public Route Isolation**: public subscription endpoints use dedicated token validation and a 60 req/min rate limit; custom UI paths and camouflage landing pages never rewrite `/api/subscriptions/public/*`.

### Background Workers and Shutdown

- **Workers**: `serverHealthMonitor` (node health sampling and recovery events), `userLifecycleService` (scheduled resets, quota/expiry enforcement, compensation replay), `inboundPortProbeService` (TCP port checks and failover state), `telegramAlertService`, and `subscriptionExpiryNotifier`.
- **WebSocket Protection**: single-use `jti` + `tokenVersion` tickets with a 10,000-entry replay cache and 64 KiB payload cap.
- **Graceful Shutdown**: on `SIGTERM`/`SIGINT`, stops all background workers, flushes notification/audit/security/DB snapshot queues, and closes WebSocket, HTTP, PostgreSQL, and SQLite handles cleanly.

### CI/CD

- `.github/workflows/ci.yml`: runs server tests, client lint/typecheck/tests/build, and production dependency audits on push and PR.
- `.github/workflows/docker.yml`: builds and pushes images to GHCR after CI passes.

### Extension Guidelines

- Keep `route -> service -> store/repository` boundaries clear; avoid direct file/SQL access in route handlers.
- Register every new persistent store in `storeRegistry.ts` so backups and DB mirroring cover it automatically.
- Build new complex views as modular lazy-loaded components using existing `tokens.css` variables.
