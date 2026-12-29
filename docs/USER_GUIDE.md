# User Guide

## English

### Roles and Permissions

NMS enforces four RBAC roles:

- **Admin (`admin`)**: full access to servers, Panel API Tokens, Panel Nodes, inbounds, users (including staff accounts), subscriptions and rule templates, audit clearing, Xray console (`/xray`), and system settings (`/settings`).
- **Operator (`operator`)**: operational access to Dashboard, Servers, Inbounds, Users (`user` accounts only; cannot create, edit, disable, or delete staff accounts), Subscriptions (distribution preview, link reset, manual port probe), Audit, Logs, Tools, and Capabilities. Cannot open `/settings` or `/xray`, clear audit logs, or call panel-admin proxy endpoints.
- **Auditor (`auditor`, legacy alias `viewer`)**: read-only staff access across Dashboard, Servers, Inbounds, Users, Subscriptions, Audit, Logs, Tools, and Capabilities. Write controls are hidden or disabled, `/settings` and `/xray` are inaccessible, and Panel Features exposes only read-only views (`Client Groups`, `Client Directory`, `Subscription Hosts`, `Sub Balancers`).
- **End user (`user`)**: self-service access limited to `Subscriptions`, `Downloads`, and `Account`.

### Main Pages

#### Global Command Search and Notifications

- Press `Ctrl K` / `Cmd K` (or click the header search field) to jump between pages, users, and nodes, or run quick actions such as refreshing the current view, creating a user, or adding a server.
- Open the header **Notification Bell** to filter alerts by severity (`All`, `Critical`, `Warning`, `Info`) and **Unread only**, or jump directly to the referenced server or audit record. Only `admin` and `operator` can mark alerts read.

#### Dashboard

- View node health, traffic summaries, active alerts, and online sessions (displaying both username and email).
- Use **Customize** to show or hide individual dashboard sections; preferences save per user in `localStorage` and can be reset to defaults.
- Use **Export** to download a UTF-8 BOM CSV snapshot of current cluster metrics, traffic windows, and node health.

#### Servers

- Add, edit, and remove 3x-ui or s-ui panel nodes (`admin` and `operator`; read-only for `auditor`).
- Open **Server Detail** to manage:
  - **API Tokens** (`admin` only): create, toggle, and delete panel API tokens (plaintext shown once at creation).
  - **Panel Features** (3x-ui v3): **Client Groups**, paged **Client Directory** (search plus exact lookup by `SubID` or `Telegram ID`), **Subscription Hosts**, **Sub Balancers**, **Outbound Subs**, and **Panel Nodes** (`admin` only). Older panels display a compatibility notice automatically.

#### Inbounds

- Inspect and edit inbounds across connected nodes, including protocol parameters, ports, and client lists.
- Reordering servers or inbounds controls the node order returned in user subscriptions without changing issued subscription URLs.

#### Users and User Groups

- Manage user accounts, group memberships, node allocations, quotas, expiry dates, and entitlement conflicts.
- In both the **Edit User** and **User Group** modals, configure:
  - **Traffic Reset Cycle** (`None`, `Hourly`, `Daily`, `Weekly`, `Monthly`)
  - **Reset Anchor** (`Calendar` using the configured system timezone, or `Rolling` anchored to the user/policy start time)
  - **Default Rule Template** (follow system default or bind a specific built-in/custom template)
- On **User Detail**, disabled accounts display whether they were **Auto-suspended (Expired / Quota Exhausted)** by the lifecycle engine or **Manually Disabled** by an administrator. The overview card also shows the active reset schedule, bound rule template, and last reset period.

#### Subscriptions

- **End users** see a streamlined self-service page: pick a client format, choose an allowed rule template, copy the URL, scan the QR code, or launch quick import. When maintenance or unhealthy nodes are automatically hidden by failover, a calm status badge summarizes available nodes (`X/Y nodes ready · N hidden`).
- **Staff (`admin`, `operator`, `auditor`)** have three workspace tabs:
  1. **Distribution & Preview**: inspect any user's links, switch client formats or rule templates, reset tokens, and toggle **Preview as user** to verify what end users receive after maintenance and port-failover filtering.
  2. **Rule Templates**: manage the three built-in presets (`Smart Routing`, `Global`, `Direct Nodes`) and create custom templates (`admin` to edit/delete). Configure region regex groups, AI/Streaming/Telegram groups, custom direct/proxy rules, DNS/TUN/IPv6 options, optional Mihomo YAML / sing-box JSON / Surge CONF overrides, and inspect live compiled output for any target user before saving.
  3. **Failover & Port Probe**: review per-inbound TCP probe latency, consecutive failures, excluded ports, and UDP-exempt protocols (`Hysteria2`, `TUIC`, `WireGuard`, `KCP`). Staff with write permission can trigger an immediate port probe. If failure ratio exceeds the circuit-breaker threshold (default 70%), an alert banner explains that automatic exclusion is paused to avoid empty subscriptions.

#### Downloads and Account

- **Downloads**: lists recommended client apps and download links by platform for end users.
- **Account**: end-user profile, password update, and email change.

#### Capabilities, Tools, and Audit

- **Capabilities & Tools**: inspect protocol support across nodes and run protocol diagnostics.
- **Audit**: filter admin actions, batch jobs, and geo/carrier-enriched subscription access logs by date range, actor, target user, server, token, or IP, and export the filtered view to CSV.

#### Settings (`admin` only)

- **Access & Subscription**: configure the UI access path (or generate a random path), optional bilingual camouflage landing page, public subscription base URL, and optional external Subconverter URLs.
- **Automation (`Settings -> Automation`)**:
  - Starts in **Observe (Dry-Run)** mode by default so scheduled runs never modify remote panels until verified.
  - Click **Generate Dry-Run Preview** to inspect exactly which users would be reset, disabled, or restored without writing to any node.
  - Configure check interval, timezone, traffic reset, expiry/quota disable, auto-restore, and port-failover thresholds (`probe interval`, `timeout`, `failure debounce`, `circuit breaker ratio`, `hide maintenance nodes`).
  - Monitor and replay (or dismiss) the **Offline Node Compensation Queue** for actions that could not reach temporarily offline panels.
- **Security, Registration, Mail, Telegram, Backup, Storage & Node Console**: manage invite-only registration and batch invite codes, SMTP tests, domain-change mail broadcasts, Telegram alerts/commands, encrypted backup export/restore, `file`/`dual`/`db` storage controls, and the embedded Node Console.

### Common Workflows

#### Enabling Automated Lifecycle Management Safely

1. Open `Settings -> Automation`.
2. Verify the timezone and check interval, and configure reset cycles or quotas on users or user groups in `Users`.
3. Click **Generate Dry-Run Preview** and review the affected accounts and target nodes.
4. Once the preview matches expectations, disable **Dry-Run Only** and save.
5. Check the **Offline Node Compensation Queue** after node outages; queued actions replay automatically when a node recovers, or can be replayed manually.

#### Creating a Custom Subscription Rule Template

1. Open `Subscriptions -> Rule Templates`.
2. Click **New Custom Template** and pick a base preset (`Smart Routing`, `Global`, or `Direct Nodes`).
3. Adjust region auto-groups, service groups (AI / Streaming / Telegram), custom direct/proxy rules, DNS/TUN/IPv6 flags, and optional expert overrides.
4. Run **Live Compile Preview** across Mihomo YAML, sing-box JSON, and Surge CONF to confirm the output.
5. Save the template, then optionally assign it as default globally or on specific users/groups.

#### Issuing or Updating Subscriptions

1. Open `Users` -> target user detail -> `Subscription` tab (or `Subscriptions -> Distribution & Preview`).
2. Copy the link or reset it if the previous token was exposed.
3. Reordering nodes/inbounds or editing rule templates takes effect on the user's next subscription refresh without reissuing URLs.

#### Local Verification with Review Harness

Run `npm run review:fake-panel`, `npm run review:seed`, and `npm run review:server` from `server/` (see [Review Harness](REVIEW_HARNESS.md)). This spins up simulated 3x-ui v3, legacy 3x-ui, and s-ui panels so you can test RBAC, automation previews, rule compilation, and failover locally without touching production nodes.

### Operational Tips

- Set `SUB_PUBLIC_BASE_URL` before distributing links externally.
- The custom UI access path and camouflage landing page only affect browser UI entry; they do not change `/api/subscriptions/public/*`.
- Leave `noindex, nofollow` and `robots.txt` intact so search engines do not index the panel.
- Verify high-impact batch operations in `Audit` after execution.

---

## 中文

### 角色与权限

NMS 使用四层 RBAC 角色体系：

- **管理员（`admin`）**：拥有完整权限，可管理节点与面板 API Token/多节点、入站、用户（含工作人员账号）、订阅与规则模板、审计清空、Xray 控制台（`/xray`）和系统设置（`/settings`）。
- **运维（`operator`）**：可使用仪表盘、服务器、入站、用户（仅限普通 `user` 账号，不可增删改或停用工作人员账号）、订阅分发/端口探测、审计、日志、节点工具和能力探测；不可访问 `/settings` 与 `/xray`，不可清空审计或调用面板底层管理接口。
- **审计员（`auditor`，兼容旧别名 `viewer`）**：只读工作人员角色，可查看仪表盘、服务器、入站、用户、订阅、审计、日志、工具和能力页面；所有写按钮隐藏或禁用，无法进入 `/settings` 与 `/xray`，在「面板功能」中仅开放只读视图。
- **普通用户（`user`）**：仅可访问 `订阅中心`、`软件下载` 和 `账户中心`。

### 主要功能页

#### 全局命令搜索与通知中心

- 按 `Ctrl K` / `Cmd K`（或点击顶部搜索栏）可快速跳转页面、用户和节点，有写权限的工作人员也可直接触发刷新、创建用户或添加服务器。
- 点击顶部**通知铃铛**可按级别（`全部`、`严重`、`警告`、`信息`）与`仅未读`筛选告警，并直接跳转关联节点或审计记录；标记已读仅对 `admin` 和 `operator` 开放。

#### 仪表盘（Dashboard）

- 查看节点健康、流量统计、告警摘要及在线会话（同时展示用户名与邮箱）。
- 点击**视图定制**可按个人偏好显隐各区块（保存在当前浏览器 `localStorage` 中），支持恢复默认。
- 点击**导出快照**可下载当前集群 KPI、流量周期和节点状态的 UTF-8 BOM CSV 文件。

#### 服务器（Servers）

- 添加、编辑和删除 3x-ui 或 s-ui 节点（`admin` / `operator` 可修改，`auditor` 只读）。
- 进入**节点详情**可管理：
  - **API Token**（仅 `admin`）：创建、启停与删除面板 API Token（明文仅展示一次）。
  - **面板功能**（3x-ui v3）：包含**客户端分组**、分页**客户端目录**（支持按关键字、入站、分组、状态筛选及按 `SubID` / `Telegram ID` 精确查询）、**订阅 Hosts**、**订阅均衡器**、**Xray 出站订阅**与**面板多节点**（仅 `admin`）。旧版面板不支持时会自动提示。

#### 入站管理（Inbounds）

- 跨节点查看和修改入站协议、端口、客户端列表与流量策略。
- 保存后的服务器顺序与入站顺序直接决定订阅中输出的节点顺序，无需更换已发放的订阅网址。

#### 用户与用户分组（Users）

- 维护用户账号、分组归属、节点分配、限额、到期时间与冲突排查。
- 在**编辑用户**和**用户分组**弹窗中均可配置：
  - **自动流量重置周期**（`不重置`、`每小时`、`每日`、`每周`、`每月`）
  - **重置基准**（`自然周期` 按系统时区切分，或 `滚动周期` 按开通/锚点日期计算）
  - **默认订阅规则模板**（跟随系统默认，或绑定指定内置/自定义模板）
- 在**用户详情**页中，停用状态的账号会明确标出属于**系统自动暂停（已到期 / 流量耗尽）**还是**人工禁用**；概览卡片同步展示当前重置策略、规则模板及最近重置周期。

#### 订阅中心（Subscriptions）

- **普通用户**看到精简自助页面：选择客户端配置格式、选择开放的规则模板，然后复制地址、扫码或快捷导入。若有维护中或端口异常节点被容灾自动屏蔽，状态栏会以中性提示展示可用节点数（如 `可用 X/Y 节点 · N 个维护/异常已自动屏蔽`）。
- **工作人员（`admin` / `operator` / `auditor`）**可切换三个工作区页签：
  1. **分发与预览**：按邮箱查看/重置订阅链接、切换配置格式和规则模板，并可开启**按用户视角预览**，核对屏蔽维护与异常端口后的实际下发结果。
  2. **规则模板**：查看三套内置模板（`智能分流`、`全局代理`、`纯净节点（自动测速）`）或维护自定义模板（`admin` 可增删改）。支持可视化配置地区正则分组、AI/流媒体/Telegram 分组、自定义直连与代理规则、DNS/TUN/IPv6 开关和专家覆写片段，并支持针对指定用户实时编译预览 Mihomo YAML / sing-box JSON / Surge CONF。
  3. **容灾与端口探测**：查看各入站 TCP 端口探测延迟、连续失败次数、自动摘除状态及 UDP 免测项（`Hysteria2`、`TUIC`、`WireGuard`、`KCP`）。有写权限的工作人员可点击**立即执行端口探测**。若单轮异常比例超过熔断阈值（默认 70%），顶部会提示全局熔断已触发并暂停自动摘除。

#### 软件下载与账户中心

- **软件下载（Downloads）**：按平台提供客户端下载入口与推荐配置格式。
- **账户中心（Account）**：供普通用户查看资料、修改密码和更换邮箱。

#### 能力探测、节点工具与审计

- **能力探测与节点工具**：查看各节点协议支持范围并执行协议诊断。
- **审计中心（Audit）**：按时间范围、操作者、目标用户、节点、Token 或真实 IP 筛选操作日志与带归属地/运营商信息的订阅访问记录，支持按当前筛选条件导出 CSV。

#### 系统设置（仅 `admin`）

- **入口与订阅**：设置自定义首页访问路径（支持随机生成）、双语伪装首页、订阅公网基址及可选外部转换器地址。
- **自动化与巡检（`系统设置 -> 自动化与巡检`）**：
  - 默认以**观察/干跑模式**启动，定时巡检只评估不写入远程面板。
  - 点击**生成本次影响预览**即可无副作用查看待重置、待停用、待恢复的用户与涉及节点清单。
  - 配置巡检周期、时区、自动重置/到期停用/超额停用/自动恢复开关，以及端口探测间隔、超时、连续失败防抖次数、全局熔断比例和维护节点隐藏开关。
  - 查看、手动重放或忽略**离线节点补偿队列**中的待补齐任务。
- **安全、注册、邮件、Telegram、备份、存储与节点控制台**：管理邀请制注册与批量邀请码、SMTP 诊断、换域名广播邮件、Telegram 告警与命令、加密备份导入导出、`file`/`dual`/`db` 存储模式以及内嵌节点控制台。

### 常见工作流

#### 安全启用生命周期自动化

1. 进入 `系统设置 -> 自动化与巡检`。
2. 确认系统时区和巡检间隔，并在 `用户管理` 中为用户或用户分组设置流量配额、到期时间或重置周期。
3. 点击**生成本次影响预览**，核对预计执行的重置、停用与恢复列表。
4. 确认符合预期后，关闭**干跑模式**并保存配置。
5. 如遇节点临时离线，可在**离线节点补偿队列**查看待补齐记录；节点恢复健康后系统会自动重放，也可手动触发重放。

#### 创建自定义订阅规则模板

1. 进入 `订阅中心 -> 规则模板`。
2. 点击**新建自定义模板**，选择基础预设（`智能分流`、`全局代理` 或 `直连节点`）。
3. 调整地区分组、AI/流媒体/Telegram 策略组、直连与代理规则、DNS/TUN/IPv6 或专家覆写代码。
4. 点击**实时编译预览**，切换 Mihomo YAML、sing-box JSON 与 Surge CONF 核对生成结果。
5. 保存后可设为系统默认，或在 `用户管理` 中绑定给特定用户或分组。

#### 发放或调整订阅

1. 在 `用户管理 -> 用户详情 -> 订阅` 或 `订阅中心 -> 分发与预览` 中复制订阅链接；若链接泄露可直接重置。
2. 调整服务器/入站排序或修改规则模板后，用户端直接刷新订阅即可生效，无需重新分发网址。

#### 使用 Review Harness 本地演练

在 `server/` 目录下依次运行 `npm run review:fake-panel`、`npm run review:seed` 和 `npm run review:server`（详见 [Review Harness](REVIEW_HARNESS.md)），可在本地模拟 3x-ui v3、旧版 3x-ui 与 s-ui 节点，安全测试 RBAC 权限、自动化预览、规则模板编译与端口容灾。

### 使用建议

- 对外分发订阅前，先在配置或系统设置中确认 `SUB_PUBLIC_BASE_URL`。
- 自定义首页路径与伪装首页仅影响管理后台入口，不改变 `/api/subscriptions/public/*`。
- 请保留默认的 `noindex, nofollow` 与 `robots.txt` 设置，避免面板被搜索引擎收录。
- 执行批量变更后，建议在 `审计中心` 复核最终落盘与节点同步结果。
