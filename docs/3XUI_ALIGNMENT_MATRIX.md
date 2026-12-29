# 3x-ui Alignment Matrix

## 中文

### 目的

本矩阵用于说明 NMS 与 3x-ui 面板能力之间的对齐关系，帮助开发、测试和运维判断哪些能力已经稳定映射，哪些能力仍然依赖面板差异或需要额外适配。

### 对齐矩阵

| NMS 侧能力 | 3x-ui 侧能力 | 当前状态 | 说明 |
| --- | --- | --- | --- |
| 节点接入 | 面板登录、会话保持 | 已对齐 | 由 `panelGateway` 与 `panelClient` 负责 |
| 能力探测 | 不同版本面板字段差异 | 已对齐 | `Capabilities` 页面用于显式展示探测结果 |
| 入站读取 | 入站列表与详情 | 已对齐 | 主要差异由协议目录与 schema 处理 |
| 用户 / 客户端管理 | client 增删改查 | 基本对齐 | 字段命名和协议细节仍可能因面板版本不同而有差异 |
| 入站协议覆盖 | vmess/vless/trojan/ss/http/tunnel/mixed/wireguard/tun/mtproto/hysteria/tuic/amneziawg/masque | 已对齐（v3.13.0） | 3x-ui 没有 `hysteria2` 协议：NMS 创建 Hysteria2 入站时会转换为 `protocol: "hysteria"` + `version: 2`，客户端凭据写入 `auth`；支持 VMess REALITY、Shadowsocks `aes-128-gcm` 与 REALITY over TCP、MASQUE `masque://` 分享链接、WireGuard / AmneziaWG `clientAllowedIPs` 与 AWG 1.0/2.0/3.1 混淆预设、XHTTP `h2Params` / `downloadSettings`；s-ui 节点保持 `hysteria2` |
| Hysteria2 / TUIC 客户端 | `auth`（Hysteria）、原生 TUIC `uuid` + `password` | 已对齐 | 托管用户会为这两类入站写入凭据；订阅链接读取 `finalmask` 中的 salamander、gecko (`packetSize`) 与 udphop 端口跳跃，以及 TUIC 的 `settings.server` |
| 入站更新语义 | v3.9.0 起 `/inbounds/update` 不再修改客户端与启用状态 | 已对齐 | 启用/禁用优先走 `/inbounds/setEnable/:id`（单个与批量都是），客户端走 `/panel/api/clients/*`，旧接口仅作回退 |
| 客户端扩展字段 | `group`、按月/按周续期 `resetDay`/`resetWeekday`/`resetMax`、单用户流量清零 `trafficReset`/`trafficResetDay` | 已对齐 | 客户端表单可编辑；单个和批量保存都会带上，未设置时不发送，旧版面板不受影响。按周续期不能和 `reset` 周期或按月续期同时使用 |
| 面板 API Token | `setting/apiTokens`：名称、`scope`（admin/monitor/node-sync/node-admin）、`expiresAt`（毫秒，0 为永久）；v3.12+ MCP 接口地址展示 | 已对齐 | 节点详情页「API Token」标签（仅管理员）。删除和启停会带上面板要求的 `expectedScope`，明文只在创建后显示一次，并支持一键复制 3x-ui 内置 MCP 接口地址（`/panel/api/mcp` 仅管理员代理访问） |
| 面板功能（v3） | 客户端分组 `clients/groups*`（含分组主机规则 `groups/:name/hosts`）、分页客户端目录与按 SubID/TG ID 精确查询（`clients/list/paged`、`clients/get/subId/*`、`clients/get/tgId/*`）、订阅主机 `hosts/*`（含远端证书指纹读取 `getRemoteCertHash`、`echConfigList`、`keepSniBlank`）、订阅均衡器 `sub-balancers*`（含 `problems[]` 诊断与 `observatory` 探测覆盖）、Xray 出站订阅 `xray/outbound-subs*`、面板多节点 `nodes/*`（含实时带宽、远程重启 Xray / 面板、`nodes/routing` 共享节点路由）、HWID 设备与单设备封禁（`clients/hwids/*`、`hwids/:email/:id/block`） | 已对齐（v3.13.0） | 节点详情页「面板功能」标签。审计员只能查看分组、客户端目录（含 SubID/TG ID 查询）、主机和均衡器；出站订阅链接通常带访问令牌，只对管理员和运维开放；面板节点（含重启与共享路由）和 MCP 仅对管理员开放。HWID 设备与封禁在「节点 IP」对话框中管理。面板版本过旧（接口返回 404/405/501）时显示“这台面板不支持此功能” |
| Xray 路由 / 出站 / DNS / 负载均衡 | v3.0 Xray Settings 页 | 已对齐 | 通过 `server/services/xrayConfigService.ts` + `/xray` 页面读写，api 规则强制保持第一条 |
| 订阅生成 | 节点信息、用户映射、token 访问 | 已扩展 | NMS 在 3x-ui 之上增加了独立 token 与公开订阅入口 |
| 日志与审计 | 面板日志、系统操作日志 | 已扩展 | NMS 增加了独立审计中心，不仅依赖面板原生日志 |
| 流量统计 | 节点与用户流量 | 基本对齐 | 展示聚合维度由 NMS 自定义 |
| 批量任务 | 面板原生无统一批量模型 | NMS 自建 | 批量任务与结果持久化完全由 NMS 提供 |
| 多节点部署 | v3.0 `runtime/{local,manager,remote}` | NMS 自建 | NMS 沿用自有多节点架构，不跟随上游协议 |

### 重点差异

- 3x-ui 关注单节点管理，NMS 关注多节点统一运营
- 3x-ui 的公开订阅能力不等于 NMS 的 token 化订阅中心
- 面板不同版本返回字段可能不完全一致，NMS 通过能力探测与 schema 适配减少耦合
- 审计、批量任务、系统设置属于 NMS 的平台化扩展，不是面板原生能力

### v3.13.0 备注

- 对照版本：3x-ui v3.13.0（2026-12-22，Xray-core v26.12.22）及 2026-12 `main` 分支。
- v3.8.0 起无效 Bearer Token 返回 401（不再是 404），NMS 按认证失败处理。
- v3.11.0 起 `openapi.json` 需要登录，节点 API Token 只写不读；NMS 不依赖这两项。
- v3.12.0–v3.13.0 面板功能与能力对齐：
  - HWID 单设备封禁/解封（`POST /panel/api/clients/hwids/:email/:id/block`）、客户端分组主机规则（`POST /panel/api/clients/groups/:name/hosts`）、订阅均衡器诊断 `problems[]` 与 per-balancer `observatory` 覆盖、订阅主机远端证书 SHA-256 指纹抓取（`getRemoteCertHash`）、面板节点实时带宽 / Xray 状态告警 / 远程重启 Xray 与面板 / 共享节点路由（`GET/POST /panel/api/nodes/routing`）。
  - 能力探测与工具链已覆盖 `realityWatch`、`openvpnStatus`、`remoteCertHash`、`scanRealityTarget`、`sharedNodeRouting`、`hwidBlock`、`clientUsageHistory` 及 ECH 公共域名参数。
  - `/panel/api/mcp` 代理访问强制限定管理员，避免低权限角色通过代理调用面板 MCP 工具。
- 密码学工具链：`Capabilities` 与 `Tools` 已集成 `getNewUUID`、`getNewX25519Cert`、`getNewmldsa65`、`getNewmlkem768`、`getNewVlessEnc`、`getNewEchCert`（支持公共域名输入）、`getNewWireguardKeypair`。
- Xray 路由与配置：`/xray` 页面支持可视化编辑 `domainStrategy`、`outboundTag`、`domain`、`ip`、`inboundTag`、`protocol`、`port`、`network` 及完整 JSON 配置，适配 Xray-core v26.12.22 扁平化 Trojan/Shadowsocks 出站、`settings.multiplex`、OpenVPN 出站、`finalmask`（`turn` / `proxy-protocol` / `xmc`）与 Freedom `finalRules`（`delay` / `logLevel`）。
- 订阅分享链接与客户端配置生成：全面对齐 `vless`（含 XHTTP `xmux` / `downloadSettings` / `h2Params`、Post-Quantum `encryption`、REALITY `mldsa65Verify`/`spiderX`、ECH）、`vmess`（含 REALITY 与 XHTTP `mode`）、`trojan`、`shadowsocks`（含 `aes-128-gcm`、REALITY over TCP 与 2022 多用户中继密钥拼接）、`hysteria`（v1 & v2 `salamander` / `gecko` 混淆与 `udphop` 端口跳跃）、`tuic`、`masque`（`masque://`）、`anytls`、`naive`、`wireguard`，并支持 `format=happ` 与 `format=auto`（按客户端 User-Agent 自动选择格式）。
- 上下行限速 `speedLimitUp`/`speedLimitDown` 只有支持限速的面板分支会生效，官方 3x-ui 会忽略；客户端表单里有提示。

### 验证建议

- 每次适配新的面板版本后，先检查 `Capabilities`
- 新增协议或字段时，同步更新协议 schema 与 UI 展示
- 对齐测试不要只看单次请求，还要看批量操作、订阅生成和回滚路径

## English

### Purpose

This matrix describes how NMS aligns with 3x-ui panel capabilities. It helps developers, testers, and operators understand which integrations are stable and which still depend on panel-version differences or additional adapters.

### Alignment matrix

| NMS capability | 3x-ui capability | Current state | Notes |
| --- | --- | --- | --- |
| Server onboarding | panel login and session handling | aligned | handled by `panelGateway` and `panelClient` |
| Capability detection | version-specific field differences | aligned | surfaced explicitly in the `Capabilities` page |
| Inbound reads | inbound list and detail | aligned | protocol catalog and schema mapping absorb most differences |
| User / client admin | client CRUD | mostly aligned | field naming and protocol detail can still vary by panel version |
| Inbound protocol coverage | vmess/vless/trojan/ss/http/tunnel/mixed/wireguard/tun/mtproto/hysteria/tuic/amneziawg/masque | aligned (v3.13.0) | 3x-ui has no `hysteria2` protocol: NMS sends Hysteria2 inbounds as `protocol: "hysteria"` with `version: 2` and client `auth`; supports VMess REALITY, Shadowsocks `aes-128-gcm` & REALITY over TCP, `masque://` share links, WireGuard/AmneziaWG `clientAllowedIPs` & AWG 1.0/2.0/3.1 presets, XHTTP `h2Params`/`downloadSettings`; s-ui nodes keep `hysteria2` |
| Hysteria2 / TUIC clients | `auth` (Hysteria), native TUIC `uuid` + `password` | aligned | managed users get credentials on these inbounds; share links read salamander, gecko (`packetSize`), and udphop port hopping from `finalmask`, and TUIC options from `settings.server` |
| Inbound update semantics | since v3.9.0 `/inbounds/update` no longer changes clients or the enable flag | aligned | enable toggles (single and batch) use `/inbounds/setEnable/:id` first and clients use `/panel/api/clients/*`; legacy routes are fallbacks only |
| Client extra fields | `group`, calendar renewal `resetDay`/`resetWeekday`/`resetMax`, per-client traffic reset `trafficReset`/`trafficResetDay` | aligned | editable in the client form and carried by single and batch saves; left out when unset so older panels are unaffected. Weekly renewal cannot be combined with a `reset` period or a monthly renewal day |
| Panel API tokens | `setting/apiTokens`: name, `scope` (admin/monitor/node-sync/node-admin), `expiresAt` (ms, 0 = never); v3.12+ MCP endpoint copy | aligned | the "API Tokens" tab on the server page (admins only). Delete and enable/disable send the `expectedScope` the panel requires; plaintext is shown once after creation, and the 3x-ui MCP endpoint (`/panel/api/mcp`) can be copied directly (proxied access is admin-only) |
| Panel features (v3) | client groups `clients/groups*` (with per-group host rules `groups/:name/hosts`), paged client directory & SubID/TG ID exact lookup (`clients/list/paged`, `clients/get/subId/*`, `clients/get/tgId/*`), subscription hosts `hosts/*` (with remote cert pin fetch `getRemoteCertHash`, `echConfigList`, `keepSniBlank`), subscription balancers `sub-balancers*` (with `problems[]` diagnostics and per-balancer `observatory` overrides), Xray outbound subscriptions `xray/outbound-subs*`, the panel's multi-node `nodes/*` (with live throughput, remote Xray/panel restart, and `nodes/routing` shared routing), HWID devices & bans (`clients/hwids/*`, `hwids/:email/:id/block`) | aligned (v3.13.0) | the "Panel features" tab on the server page. Auditors can view groups, the Client Directory (including SubID/TG ID lookup), hosts and balancers only; outbound subscription URLs usually carry access tokens, so they are limited to admins and operators; panel nodes (including restart and shared routing) and MCP are admin-only. HWID devices and bans are managed from the node IP dialog. Panels too old for a feature (404/405/501) show "This panel does not have this feature" |
| Xray routing / outbounds / DNS / balancers | v3.0 Xray Settings page | aligned | reads and writes via `server/services/xrayConfigService.ts` and the `/xray` console; the api rule is forced first |
| Subscription generation | node info, user mapping, token access | extended | NMS adds independent tokenized public subscription access |
| Logs and audit | panel logs and system actions | extended | NMS adds its own audit center beyond panel-native logs |
| Traffic analytics | node and user traffic | mostly aligned | aggregation and presentation are defined by NMS |
| Batch jobs | no consistent native batch model | NMS-owned | job orchestration and persistence are native NMS features |
| Multi-node deployment | v3.0 `runtime/{local,manager,remote}` | NMS-owned | NMS keeps its own multi-node design rather than adopting the upstream protocol |

### Key differences

- 3x-ui focuses on single-node administration; NMS focuses on multi-node operations
- 3x-ui public links are not the same thing as the NMS token-based subscription center
- Panel versions may return different field shapes; NMS reduces coupling through capability detection and schema mapping
- Audit, batch jobs, and system settings are platform features implemented by NMS

### v3.13.0 notes

- Checked against 3x-ui v3.13.0 (2026-12-22, Xray-core v26.12.22) and Dec 2026 `main`.
- Since v3.8.0 a bad Bearer token returns 401 instead of 404; NMS treats it as an auth failure.
- Since v3.11.0 `openapi.json` requires login and node API tokens are write-only; NMS relies on neither.
- v3.12.0–v3.13.0 panel features & capabilities:
  - HWID device ban/unban (`POST /panel/api/clients/hwids/:email/:id/block`), per-group host rules (`POST /panel/api/clients/groups/:name/hosts`), balancer diagnostics `problems[]` & per-balancer `observatory` overrides, remote TLS cert SHA-256 pinning (`getRemoteCertHash`), panel node live throughput / Xray error surfacing / remote Xray & panel restarts / shared node routing (`GET/POST /panel/api/nodes/routing`).
  - Capability probes & tooling cover `realityWatch`, `openvpnStatus`, `remoteCertHash`, `scanRealityTarget`, `sharedNodeRouting`, `hwidBlock`, `clientUsageHistory`, and ECH public-name generation.
  - Proxied `/panel/api/mcp` requests are restricted to NMS admins.
- Cryptographic generators: `Capabilities` and `Tools` integrate `getNewUUID`, `getNewX25519Cert`, `getNewmldsa65`, `getNewmlkem768`, `getNewVlessEnc`, `getNewEchCert` (with optional public domain), and `getNewWireguardKeypair`.
- Xray routing & settings: `/xray` supports visual editing of `domainStrategy`, `outboundTag`, `domain`, `ip`, `inboundTag`, `protocol`, `port`, `network`, as well as full JSON blocks updated for Xray-core v26.12.22 (flat Trojan/Shadowsocks outbounds, `settings.multiplex`, OpenVPN outbounds, `finalmask` `turn`/`proxy-protocol`/`xmc`, and Freedom `finalRules` `delay`/`logLevel`).
- Subscription URI & client profile generation: aligned for `vless` (XHTTP `xmux` / `downloadSettings` / `h2Params`, Post-Quantum `encryption`, REALITY `mldsa65Verify`/`spiderX`, ECH), `vmess` (including REALITY and XHTTP `mode`), `trojan`, `shadowsocks` (`aes-128-gcm`, REALITY over TCP, and 2022 multi-user relay key concatenation), `hysteria` (v1 & v2 `salamander` / `gecko` obfs and `udphop` port hopping), `tuic`, `masque` (`masque://`), `anytls`, `naive`, and `wireguard`, plus `format=happ` and `format=auto` User-Agent detection.
- The `speedLimitUp`/`speedLimitDown` fields only take effect on panel forks that support per-client speed limits; official 3x-ui ignores them, and the client form says so.

### Validation guidance

- After supporting a new panel version, validate the `Capabilities` page first
- When adding protocols or fields, update both schema mapping and UI rendering
- Alignment testing should cover batch operations, subscription generation, and rollback paths, not only single requests
