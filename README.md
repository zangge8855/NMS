# NMS

## English

NMS is a bilingual control plane for managing multiple **3x-ui (Xray)** and **s-ui (sing-box)** nodes from one interface. It brings node onboarding, inbound maintenance, user and quota automation, subscription delivery, port-level failover, audit trails, and backups into a single deployment.

It runs out of the box on local JSON files and can switch to PostgreSQL (`dual` or `db` mode) or Docker when the deployment grows.

### Core Capabilities

**Multi-Node & Panel Operations**
- Manage multiple 3x-ui (including v3.11+ features: Panel API Tokens, Client Groups, paged Client Directory with `SubID`/`TG ID` lookup, Subscription Hosts, Sub Balancers, Outbound Subs, Panel Nodes, HWID devices) and s-ui nodes from one dashboard (see [s-ui Node Support](docs/SUI_SUPPORT.md))
- Edit inbounds, client credentials, IP limits, traffic quotas, expiry dates, and protocol settings across nodes
- Persist custom server and inbound display order; delivered subscription node lists follow this order without changing issued URLs
- Inspect protocol support in `Capabilities`, run diagnostics in `Tools`, and perform server maintenance from `Settings -> Node Console`

**User Lifecycle & Quota Automation**
- Schedule automatic traffic resets per user or user group on calendar (`hourly`/`daily`/`weekly`/`monthly` in a configurable timezone) or rolling schedules
- Aggregate traffic across all nodes for each user and suspend access automatically on quota exhaustion or expiry
- Isolate system auto-suspensions (`expired` / `quota_exhausted`) from manual admin disables so renewed or reset users restore automatically while manually banned accounts stay disabled
- Queue failed actions for temporarily offline nodes and replay them automatically when health checks detect recovery
- Start safely in dry-run observation mode by default, with an impact preview in `Settings -> Automation` before enabling automated writes

**Subscriptions, Rule Templates & Active Failover**
- Issue revocable token-based subscription links supporting Base64/raw, Clash / Mihomo (YAML), sing-box (JSON), Surge (CONF), and Happ
- Build and edit routing rule templates in `Subscriptions -> Rule Templates` using built-in presets (`Smart Routing`, `Global`, `Direct Nodes`), visual region/service/custom rules, DNS/TUN/IPv6 options, optional expert overrides, and live compiled preview
- Bind default rule templates per user or user group while allowing end users to switch among approved templates
- Probe TCP inbound ports periodically (exempting UDP protocols such as Hysteria2, TUIC, and WireGuard), debounce failures before excluding broken ports, hide maintenance/unreachable nodes from end users, and trip a global circuit breaker (default 70%) so a probe outage never serves an empty subscription
- Keep the end-user portal focused on choosing a client format, selecting a rule template, copying/scanning the link, and using separate `Downloads` and `Account` pages; staff can toggle `Preview as user` on `Subscriptions` to verify filtered output
- Support invite-only registration with batch invite codes, usage caps, auto-provisioned subscriptions, and email-verified password recovery

**Access Control & Security**
- Enforce 4-tier RBAC (`admin`, `operator`, `auditor`, `user`) across routes, panel proxy allowlists, staff-account protection, and UI actions
- Configure a custom UI access path (with random path generation) and an optional bilingual camouflage landing page (`corporate`, `blog`, `nginx` templates with randomized CSS classes) without altering public subscription routes
- Rate-limit public subscription endpoints independently from admin APIs, block common crawlers/scanners, send `noindex, nofollow` + `robots.txt`, redact tokens in logs, and support trusted proxy / Cloudflare edge IP verification
- Encrypt stored node credentials, secrets, certificates, and tokens at rest with `CREDENTIALS_SECRET`, rotate keys uniformly via `POST /api/system/credentials/rotate`, encrypt backups with AES-256-GCM + scrypt v3, and protect WebSocket connections with single-use tickets

**Observability, Backups & Storage**
- Monitor node health, cluster KPIs, customizable dashboard cards, and UTF-8 BOM CSV exports
- Review admin actions, batch job logs, and geo/carrier-enriched subscription access logs in `Audit`, with filter-matched CSV export and severity/unread notification filters
- Deliver structured Telegram alerts, digests, and optional bot commands (`/status`, `/help`) alongside SMTP diagnostics and domain-change broadcasts
- Export/restore encrypted snapshots and manage `file`, `dual`, or `db` (PostgreSQL) storage modes in `Settings`

### Quick Start

Prerequisites:

- Node.js `22` (or Docker)
- A `.env` file copied from `.env.example` with production values for `JWT_SECRET`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`, and `CREDENTIALS_SECRET`

Production startup runs a preflight check and exits early if `.env` contains weak/default production credentials or `client/dist` has not been built.

Source build and run:

```bash
npm ci
npm run build
NODE_ENV=production node server/scripts/start_production.js
```

Run verification locally:

```bash
npm run lint
npm run typecheck
npm run test:server
npm run test:client
npm run build
```

Process supervision with PM2:

```bash
pm2 start ecosystem.config.cjs
pm2 save
```

Docker deployment:

```bash
docker build -t ghcr.io/<your-github-user-or-org>/nms:latest .
docker run -d \
  --name nms \
  -p 3001:3001 \
  --env-file .env \
  -v /opt/nms/data:/app/data \
  -v /opt/nms/logs:/app/logs \
  ghcr.io/<your-github-user-or-org>/nms:latest
```

Always mount `/app/data` to persistent storage; otherwise file-backed accounts, settings, audit logs, invite codes, rule templates, and tokens are lost when the container is recreated.

Default endpoints:

- Production server (API + built SPA): `http://127.0.0.1:3001` (API under `/api`)
- Frontend dev server: `http://127.0.0.1:5173`
- UI entry path defaults to `/` and can be changed in `Settings -> Access & Subscription` without affecting public subscription URLs

### Project Layout

```text
client/   React 18 + TypeScript + Vite SPA (src/**/*.ts, src/**/*.tsx)
server/   Express + TypeScript (tsx) API, WebSocket server, services, stores
docs/     Runbooks, user guide, architecture, and testing notes
data/     Default file-backed storage directory
```

### Key Environment Variables

- `JWT_SECRET`: JWT signing secret; leave empty to auto-generate into `${DATA_DIR}/runtime.env`
- `ADMIN_USERNAME` / `ADMIN_PASSWORD`: initial admin credentials; avoid defaults in production
- `CREDENTIALS_SECRET`: encryption key for stored panel credentials and secrets; auto-generated into `${DATA_DIR}/runtime.env` if empty
- `ENFORCE_STRICT_SECURITY`: refuse startup with weak credentials or secrets (default `true` in production)
- `DATA_DIR`: persistent directory for file storage (do not use `/tmp` or `/var/tmp` in production)
- `DB_ENABLED` / `DB_URL`: PostgreSQL toggle and connection string
- `SUB_PUBLIC_BASE_URL`: public base URL used when generating subscription links
- `SUB_LEGACY_SIGNATURE_ENABLED`: re-enable legacy non-expiring `/public/<email>/<sig>` links (default `false`)
- `SUB_CONVERTER_BASE_URL` and `SUB_CONVERTER_{CLASH,SINGBOX,SURGE}_CONFIG_URL`: optional external Subconverter settings
- `TRUST_PROXY`: trusted reverse-proxy hops/CIDRs for `X-Forwarded-*` (default `loopback`)
- `DB_SSL_MODE` / `DB_SSL_CA_FILE`: PostgreSQL TLS mode (`disable`, `require`, `verify-full`) and optional CA bundle
- `SECURITY_HSTS_ENABLED` / `SECURITY_HSTS_MAX_AGE_SECONDS`: HSTS header controls (enabled in production, default `15552000`)
- `AUDIT_RETENTION_DAYS`, `AUDIT_MAX_EVENTS`, `AUDIT_MAX_SUBSCRIPTION_ACCESS_RECORDS`, `AUDIT_LOG_MAX_MB`, `AUDIT_LOG_MAX_FILES`: audit retention and log rotation limits

### Documentation

- [User Guide](docs/USER_GUIDE.md)
- [Deployment Runbook](docs/DEPLOYMENT_RUNBOOK.md)
- [Architecture Overview](docs/ARCHITECTURE_OVERVIEW.md)
- [Testing](docs/TESTING.md)
- [DB Integration Guide](docs/DB_INTEGRATION_DEV.md)
- [Review Harness](docs/REVIEW_HARNESS.md)
- [Subscription Converter Notes](docs/SUBSCRIPTION_CONVERTER_NOTES.md)
- [3x-ui Alignment Matrix](docs/3XUI_ALIGNMENT_MATRIX.md)
- [s-ui Node Support](docs/SUI_SUPPORT.md)
- [UI Design System](docs/UI_DESIGN_SYSTEM.md)
- [UI Audit](docs/NMS_FEATURE_UI_AUDIT.md)
- [Gap Backlog](docs/NMS_GAP_BACKLOG.md)

### Security Notes

- Sample domains, emails, and image names in this repo are placeholders. Never commit real passwords, SMTP keys, database URLs, or node endpoints.
- Keep `.env`, `data/*.json`, `logs/`, `client/dist/`, and `server/dist/` out of Git.
- Back up `${DATA_DIR}/runtime.env` alongside `data/`. Losing generated secrets renders stored node credentials and encrypted backups unreadable.
- Configuration precedence is: process environment > `${DATA_DIR}/runtime.env` > `.env`.
- Repeated failed sign-ins trigger a temporary 15-minute lockout on the account, IP, or pair (see [Deployment Runbook](docs/DEPLOYMENT_RUNBOOK.md#security-behaviour)).

---

## 中文

NMS 是一套用于统一管理多个 **3x-ui（Xray）** 与 **s-ui（sing-box）** 节点的双语控制面板。它将节点接入、入站维护、用户配额自动化、订阅分发、端口级容灾、审计日志和加密备份集中在同一后台中，减少在多个面板和零散脚本间来回切换。

默认使用本地 JSON 文件存储，开箱即用；数据量或协作规模增长后，可平滑切换到 PostgreSQL（`dual` 双写或 `db` 模式）或 Docker 部署。

### 核心功能

**多节点与面板管理**
- 在同一后台纳管多台 3x-ui（兼容 v3.11+ 的面板 API Token、客户端分组、支持 `SubID`/`TG ID` 精确查询的分页目录、订阅 Hosts、订阅均衡器、出站订阅、面板多节点、HWID 设备管理）和 s-ui 节点（见 [s-ui 节点支持](docs/SUI_SUPPORT.md)）
- 跨节点维护入站配置、客户端凭据、IP 限制、流量配额、到期时间与协议参数
- 持久化服务器与入站排序，订阅下发的节点顺序直接跟随该排序，无需改动已发放的订阅链接
- 通过 `能力探测`、`节点工具` 和 `系统设置 -> 节点控制台` 进行协议兼容检查与集群维护

**用户生命周期与配额自动化**
- 支持按用户或用户分组配置流量自动重置，可选自然周期（按系统时区每小时/每日/每周/每月）或滚动周期（按开通锚点）
- 跨节点聚合单个用户的累计流量，超额或到期后自动停用对应节点客户端
- 严格区分系统自动暂停（`已到期` / `流量耗尽`）与管理员手动禁用：续期或周期重置后仅自动恢复系统暂停账号，不会误恢复人工封禁账号
- 当部分节点临时离线时，将未执行的停用/重置/恢复动作写入离线补偿队列，节点恢复健康后自动补齐
- 默认以观察/干跑模式冷启动；在 `系统设置 -> 自动化与巡检` 中可先生成影响预览，确认无误后再开启正式执行

**订阅分发、规则模板与主动容灾**
- 签发可随时撤销的 Token 订阅地址，支持 Base64/原始链接、Clash / Mihomo（YAML）、sing-box（JSON）、Surge（CONF）与 Happ
- 在 `订阅中心 -> 规则模板` 内置 `智能分流`、`全局代理`、`纯净节点（自动测速）` 三套模板，支持自定义地区分组、AI/流媒体/Telegram 策略组、直连/代理规则、DNS/TUN/IPv6、专家覆写片段与三端实时编译预览
- 支持在用户或用户分组上绑定默认规则模板，普通用户也可在开放模板中自行切换
- 后台定期对可探测的 TCP 入站端口执行连通性检查（自动跳过 Hysteria2、TUIC、WireGuard 等 UDP 协议），连续失败达到阈值后自动摘除，同时对终端用户隐藏维护/失联节点；异常比例超过全局熔断阈值（默认 70%）时暂停自动摘除，防止下发空订阅
- 普通用户页面保持简洁（选配置格式、选规则模板、复制/扫码/快捷导入），并提供独立的 `软件下载` 与 `账户中心`；管理员可在订阅页开启 `按用户视角预览` 核对过滤后的实际节点
- 支持邀请制注册（批量生成带次数和时长限制的邀请码、注册后自动开通订阅）及邮箱验证码找回密码

**权限与安全防护**
- 四层 RBAC 权限模型（`admin`、`operator`、`auditor`、`user`），覆盖接口路由、面板代理白名单、工作人员账号保护与前端操作控制
- 支持自定义后台访问路径（可随机生成）及可选双语伪装首页（三套模板，启动时随机化 CSS 类名），不影响已发放的订阅公开链接
- 公开订阅接口与管理 API 独立限流，内置常见爬虫/扫描器拦截、`noindex, nofollow` 与 `robots.txt`、日志敏感参数脱敏以及受控反向代理/Cloudflare 来源 IP 校验
- 使用 `CREDENTIALS_SECRET` 静态加密节点凭据、密钥、证书私钥与订阅令牌，支持通过 `POST /api/system/credentials/rotate` 统一轮换；备份采用 AES-256-GCM + scrypt v3 加密，WebSocket 使用单次 Ticket 防重放

**观测、备份与存储**
- 提供节点健康巡检、仪表盘卡片定制（按用户保存在 `localStorage`）以及 UTF-8 BOM CSV 快照导出
- 在 `审计中心` 查看操作记录、批量任务历史和带地区/运营商信息的订阅访问日志，支持按当前筛选条件导出 CSV；顶部通知铃铛支持按级别和未读状态筛选并跳转详情
- 支持结构化 Telegram 告警、周期摘要、常用查询命令（`/status`、`/help`），以及 SMTP 连通性测试和换域名邮件通知
- 支持在 `系统设置` 中导出/恢复加密备份，并管理 `file`、`dual`、`db`（PostgreSQL）运行模式

### 快速部署

环境要求：

- Node.js `22`（或 Docker）
- 从 `.env.example` 复制并填写 `.env`，在生产环境中配置强随机的 `JWT_SECRET`、`ADMIN_USERNAME`、`ADMIN_PASSWORD` 和 `CREDENTIALS_SECRET`

生产启动脚本会自动执行安全预检：如果 `.env` 存在弱口令/默认值，或未先构建 `client/dist`，启动会直接报错退出。

源码构建与运行：

```bash
npm ci
npm run build
NODE_ENV=production node server/scripts/start_production.js
```

本地验证命令：

```bash
npm run lint
npm run typecheck
npm run test:server
npm run test:client
npm run build
```

配合 PM2 常驻运行：

```bash
pm2 start ecosystem.config.cjs
pm2 save
```

Docker 部署：

```bash
docker build -t ghcr.io/<your-github-user-or-org>/nms:latest .
docker run -d \
  --name nms \
  -p 3001:3001 \
  --env-file .env \
  -v /opt/nms/data:/app/data \
  -v /opt/nms/logs:/app/logs \
  ghcr.io/<your-github-user-or-org>/nms:latest
```

容器镜像虽然声明了 `/app/data` 与 `/app/logs` 卷，但部署时仍建议显式挂载宿主机目录或命名卷；未持久化 `/app/data` 时，重建容器会导致文件模式下的用户、设置、审计日志、邀请码、规则模板和备份丢失。

默认访问地址：

- 生产模式（后端直接托管前端静态资源）：`http://127.0.0.1:3001`（接口位于 `/api`）
- 前端开发服务：`http://127.0.0.1:5173`
- 首页入口默认是 `/`，可在 `系统设置 -> 入口与订阅` 修改，已发放的订阅链接不受影响

### 目录结构

```text
client/   React 18 + TypeScript + Vite 前端应用 (src/**/*.ts, src/**/*.tsx)
server/   Express + TypeScript (tsx) 后端服务、WebSocket、业务服务与存储层
docs/     部署手册、使用说明、架构与测试文档
data/     默认本地文件存储目录
```

### 常用环境变量

- `JWT_SECRET`：JWT 签名密钥；留空时自动生成并写入 `${DATA_DIR}/runtime.env`
- `ADMIN_USERNAME` / `ADMIN_PASSWORD`：初始管理员账号与密码，生产环境请勿使用默认值
- `CREDENTIALS_SECRET`：节点凭据与敏感配置加密密钥；留空时自动生成并写入 `${DATA_DIR}/runtime.env`
- `ENFORCE_STRICT_SECURITY`：存在弱口令或弱密钥时拒绝启动（生产环境默认 `true`）
- `DATA_DIR`：文件存储目录，生产环境请使用持久化路径，不要指向 `/tmp` 或 `/var/tmp`
- `DB_ENABLED` / `DB_URL`：PostgreSQL 开关与连接串
- `SUB_PUBLIC_BASE_URL`：生成公开订阅链接时使用的对外域名
- `SUB_LEGACY_SIGNATURE_ENABLED`：是否启用旧版永不过期的 `/public/<email>/<sig>` 链接（默认 `false`）
- `SUB_CONVERTER_BASE_URL` 与 `SUB_CONVERTER_{CLASH,SINGBOX,SURGE}_CONFIG_URL`：可选的外部订阅转换器配置
- `TRUST_PROXY`：可信反向代理来源，用于解析 `X-Forwarded-*`（默认 `loopback`）
- `DB_SSL_MODE` / `DB_SSL_CA_FILE`：PostgreSQL TLS 模式（`disable`、`require`、`verify-full`）与可选 CA 证书路径
- `SECURITY_HSTS_ENABLED` / `SECURITY_HSTS_MAX_AGE_SECONDS`：HSTS 响应头开关与有效期（生产环境默认开启，`15552000`）
- `AUDIT_RETENTION_DAYS`、`AUDIT_MAX_EVENTS`、`AUDIT_MAX_SUBSCRIPTION_ACCESS_RECORDS`、`AUDIT_LOG_MAX_MB`、`AUDIT_LOG_MAX_FILES`：审计保留上限与日志轮转参数

### 文档索引

- [使用说明](docs/USER_GUIDE.md)
- [部署 Runbook](docs/DEPLOYMENT_RUNBOOK.md)
- [架构总览](docs/ARCHITECTURE_OVERVIEW.md)
- [测试说明](docs/TESTING.md)
- [数据库接入指南](docs/DB_INTEGRATION_DEV.md)
- [Review Harness](docs/REVIEW_HARNESS.md)
- [订阅转换器说明](docs/SUBSCRIPTION_CONVERTER_NOTES.md)
- [3x-ui 对齐矩阵](docs/3XUI_ALIGNMENT_MATRIX.md)
- [s-ui 节点支持](docs/SUI_SUPPORT.md)
- [UI 设计系统](docs/UI_DESIGN_SYSTEM.md)
- [UI 审计](docs/NMS_FEATURE_UI_AUDIT.md)
- [差距与待办](docs/NMS_GAP_BACKLOG.md)

### 安全注意事项

- 仓库中的示例域名、邮箱与镜像标签均为占位符，切勿提交真实口令、SMTP 密钥、数据库地址或节点凭据。
- `.env`、`data/*.json`、`logs/`、`client/dist/`、`server/dist/` 不应纳入 Git 跟踪。
- 备份 `data/` 时务必一并备份 `${DATA_DIR}/runtime.env`，自动生成的加密密钥保存在此文件中，丢失后将无法解密已存储的节点凭据与加密备份。
- 配置读取优先级：进程环境变量 > `${DATA_DIR}/runtime.env` > `.env`。
- 连续登录失败会对账号、IP 或组合触发 15 分钟临时锁定，节点代理按角色做路径白名单控制（详见 [部署 Runbook](docs/DEPLOYMENT_RUNBOOK.md#安全行为)）。
