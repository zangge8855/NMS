import userStore from '../store/userStore.js';
import userPolicyStore from '../store/userPolicyStore.js';
import userGroupStore from '../store/userGroupStore.js';
import serverStore from '../store/serverStore.js';
import subscriptionTokenStore from '../store/subscriptionTokenStore.js';
import lifecycleStateStore from '../store/lifecycleStateStore.js';
import systemSettingsStore from '../store/systemSettingsStore.js';
import { getServerPanelSnapshots } from '../lib/serverPanelSnapshotService.js';
import { getCachedClusterStatusSnapshot, MAINTENANCE, UNREACHABLE } from '../lib/serverStatusService.js';
import inboundPortProbeService from '../lib/inboundPortProbeService.js';
import { resolveEffectivePolicy } from '../lib/userPolicyResolver.js';
import { parseInboundClients } from '../lib/panelApiCompat.js';
import { normalizeEmail } from '../lib/normalize.js';
import { createHttpError } from '../lib/httpError.js';

export type DiagnosticSeverity = 'ok' | 'warning' | 'error';

export interface UserDiagnosticCheck {
    id: string;
    severity: DiagnosticSeverity;
    titleZh: string;
    titleEn: string;
    detailZh: string;
    detailEn: string;
    actionType?: 'enable_user' | 'provision' | 'issue_token' | 'open_policy' | 'open_failover' | 'open_servers';
    meta?: Record<string, any>;
}

export interface UserConnectionDiagnosticsResult {
    userId: string;
    username: string;
    email: string;
    subscriptionEmail: string;
    status: 'healthy' | 'degraded' | 'blocked';
    checkedAt: string;
    summary: {
        totalServers: number;
        allowedServers: number;
        matchedClients: number;
        activeClients: number;
        excludedByFailover: number;
        offlineOrMaintenanceServers: number;
        activeTokens: number;
        usedBytes: number;
        trafficLimitBytes: number;
        expiryTime: number;
    };
    checks: UserDiagnosticCheck[];
}

export async function runUserConnectionDiagnostics(
    userId: string,
    deps: any = {}
): Promise<UserConnectionDiagnosticsResult> {
    const users = deps.userStore || userStore;
    const policies = deps.userPolicyStore || userPolicyStore;
    const groups = deps.userGroupStore || userGroupStore;
    const serversRepo = deps.serverStore || serverStore;
    const tokensRepo = deps.subscriptionTokenStore || subscriptionTokenStore;
    const lifecycleRepo = deps.lifecycleStateStore || lifecycleStateStore;
    const settingsRepo = deps.systemSettingsStore || systemSettingsStore;
    const getSnapshots = deps.getServerPanelSnapshots || getServerPanelSnapshots;
    const failoverService = deps.inboundPortProbeService || inboundPortProbeService;

    const user = users.getById(String(userId || '').trim());
    if (!user) {
        throw createHttpError(404, 'User not found');
    }

    const checks: UserDiagnosticCheck[] = [];
    const nowMs = Date.now();
    const loginEmail = normalizeEmail(user.email);
    const subscriptionEmail = normalizeEmail(user.subscriptionEmail || user.email);
    const rawPolicy = subscriptionEmail ? policies.get(subscriptionEmail) : null;
    const group = user.groupId && typeof groups.getById === 'function' ? groups.getById(user.groupId) : null;
    const policy = resolveEffectivePolicy(user, rawPolicy, group);
    const lifecycleState = subscriptionEmail ? lifecycleRepo.getUserState(subscriptionEmail) : null;
    const automationCfg = typeof settingsRepo.getAutomation === 'function' ? settingsRepo.getAutomation() : {};

    // 1. Account enabled & lifecycle auto-suspension check
    if (user.enabled === false) {
        checks.push({
            id: 'account_disabled',
            severity: 'error',
            titleZh: '账号已被人工禁用',
            titleEn: 'Account is manually disabled',
            detailZh: '该用户在 NMS 中处于停用状态，公开订阅接口会返回 403，且不会被自动化恢复。',
            detailEn: 'This account is disabled in NMS. Public subscriptions return 403 and automation will not auto-restore it.',
            actionType: 'enable_user',
        });
    } else if (lifecycleState?.autoSuspendedReason) {
        const reasonZh = lifecycleState.autoSuspendedReason === 'expired' ? '订阅到期' : '流量配额耗尽';
        const reasonEn = lifecycleState.autoSuspendedReason === 'expired' ? 'subscription expired' : 'traffic quota exhausted';
        checks.push({
            id: 'lifecycle_auto_suspended',
            severity: 'error',
            titleZh: `已被自动化暂停（${reasonZh}）`,
            titleEn: `Auto-suspended by lifecycle (${reasonEn})`,
            detailZh: '续期或重置周期流量后，生命周期引擎会自动恢复该用户在各节点上的客户端。',
            detailEn: 'Renewing expiry or resetting cycle traffic will automatically restore clients across nodes.',
            actionType: 'open_policy',
            meta: { reason: lifecycleState.autoSuspendedReason, suspendedAt: lifecycleState.autoSuspendedAt },
        });
    } else {
        checks.push({
            id: 'account_enabled',
            severity: 'ok',
            titleZh: '账号状态正常',
            titleEn: 'Account status active',
            detailZh: '账号已启用，未被手动禁用或自动化暂停。',
            detailEn: 'Account is enabled with no manual ban or auto-suspension.',
        });
    }

    // 2. Subscription email binding check
    if (!subscriptionEmail) {
        checks.push({
            id: 'missing_subscription_email',
            severity: 'error',
            titleZh: '未配置订阅绑定邮箱',
            titleEn: 'Subscription email not configured',
            detailZh: '没有绑定订阅邮箱，NMS 无法将面板入站客户端匹配到此账号。',
            detailEn: 'Without a subscription email, NMS cannot match panel inbound clients to this account.',
            actionType: 'provision',
        });
    } else if (loginEmail && subscriptionEmail !== loginEmail) {
        checks.push({
            id: 'email_binding_override',
            severity: 'warning',
            titleZh: '登录邮箱与订阅绑定邮箱不一致',
            titleEn: 'Login email differs from subscription email',
            detailZh: `登录邮箱为 ${loginEmail}，当前按 ${subscriptionEmail} 匹配节点客户端，请确认面板端配置一致。`,
            detailEn: `Login email is ${loginEmail}, while node clients are matched against ${subscriptionEmail}.`,
        });
    }

    // 3. Policy server/protocol scope check
    const allServers = serversRepo.getAll();
    const blockedServerSet = new Set<string>(Array.isArray(policy.blockedServerIds) ? policy.blockedServerIds.map(String) : []);
    const allowedServerSet = new Set<string>(Array.isArray(policy.allowedServerIds) ? policy.allowedServerIds.map(String) : []);
    const allowedServers = allServers.filter((srv: any) => {
        if (policy.serverScopeMode === 'none') return false;
        if (blockedServerSet.has(String(srv.id))) return false;
        if (policy.serverScopeMode === 'selected') return allowedServerSet.has(String(srv.id));
        return true;
    });

    if (allServers.length === 0) {
        checks.push({
            id: 'no_servers_registered',
            severity: 'error',
            titleZh: '集群尚未接入任何节点服务器',
            titleEn: 'No node servers registered',
            detailZh: '请先在「服务器管理」中添加并测试 3x-ui 或 s-ui 节点。',
            detailEn: 'Add and test at least one 3x-ui or s-ui node under Servers first.',
            actionType: 'open_servers',
        });
    } else if (allowedServers.length === 0) {
        checks.push({
            id: 'policy_blocks_all_servers',
            severity: 'error',
            titleZh: '访问策略屏蔽了全部节点',
            titleEn: 'Access policy excludes all servers',
            detailZh: `当前有效策略（${group?.name ? `分组：${group.name}` : '个人策略'}）允许的可访问节点数为 0。`,
            detailEn: `Effective policy (${group?.name ? `group: ${group.name}` : 'user policy'}) allows 0 servers.`,
            actionType: 'open_policy',
        });
    }

    if (policy.protocolScopeMode === 'none' || (policy.protocolScopeMode === 'selected' && (!Array.isArray(policy.allowedProtocols) || policy.allowedProtocols.length === 0))) {
        checks.push({
            id: 'policy_blocks_all_protocols',
            severity: 'error',
            titleZh: '访问策略未允许任何协议',
            titleEn: 'Access policy allows zero protocols',
            detailZh: '请检查用户或所属分组的允许协议配置。',
            detailEn: 'Review allowed protocols on the user or user group policy.',
            actionType: 'open_policy',
        });
    }

    // 4. Node health & maintenance status check
    const clusterItems = getCachedClusterStatusSnapshot()?.items || [];
    const statusById = new Map<string, any>(clusterItems.map((item: any) => [String(item.serverId), item]));
    const offlineNames: string[] = [];
    const maintenanceNames: string[] = [];
    for (const srv of allowedServers) {
        const live = statusById.get(String(srv.id));
        const effHealth = String(srv.health || '').toLowerCase() === MAINTENANCE
            ? MAINTENANCE
            : String(live?.health || srv.health || '').toLowerCase();
        if (effHealth === MAINTENANCE) maintenanceNames.push(srv.name || srv.id);
        else if (effHealth === UNREACHABLE) offlineNames.push(srv.name || srv.id);
    }

    if (offlineNames.length > 0 || maintenanceNames.length > 0) {
        const allUnavailable = (offlineNames.length + maintenanceNames.length) >= allowedServers.length && allowedServers.length > 0;
        checks.push({
            id: 'node_health_degraded',
            severity: allUnavailable ? 'error' : 'warning',
            titleZh: allUnavailable ? '可用范围节点全部离线或处于维护中' : '部分允许节点离线或处于维护中',
            titleEn: allUnavailable ? 'All allowed nodes are offline or in maintenance' : 'Some allowed nodes are offline or in maintenance',
            detailZh: [
                offlineNames.length > 0 ? `失联节点：${offlineNames.join('、')}` : '',
                maintenanceNames.length > 0 ? `维护节点：${maintenanceNames.join('、')}` : '',
            ].filter(Boolean).join('；'),
            detailEn: [
                offlineNames.length > 0 ? `Unreachable: ${offlineNames.join(', ')}` : '',
                maintenanceNames.length > 0 ? `Maintenance: ${maintenanceNames.join(', ')}` : '',
            ].filter(Boolean).join('; '),
            actionType: 'open_servers',
        });
    }

    // 5. Panel snapshots: matched clients, active clients, traffic, failover exclusions
    const snapshots = await getSnapshots({ servers: allowedServers, includeOnlines: false }).catch(() => []);
    const extraClients = Array.isArray(user.extraClients) ? user.extraClients : [];
    const candidateEmails = new Set<string>([
        subscriptionEmail,
        ...extraClients.map((item: any) => normalizeEmail(item?.clientEmail || item?.email)),
    ].filter(Boolean));
    const excludedInboundKeys = automationCfg.failoverEnabled !== false
        ? failoverService.getExcludedInboundKeys()
        : new Set<string>();

    let matchedClients = 0;
    let activeClients = 0;
    let excludedByFailover = 0;
    let usedBytes = 0;

    for (const snap of Array.isArray(snapshots) ? snapshots : []) {
        const serverId = String(snap?.server?.id || snap?.serverId || '').trim();
        const inbounds = Array.isArray(snap?.inbounds) ? snap.inbounds : [];
        const seenStats = new Set<string>();
        for (const inbound of inbounds) {
            const inboundKey = `${serverId}:${String(inbound?.id ?? '')}`;
            const clients = parseInboundClients(inbound);
            for (const client of clients) {
                const cEmail = normalizeEmail(client?.email);
                if (!cEmail || !candidateEmails.has(cEmail)) continue;
                matchedClients += 1;
                if (excludedInboundKeys.has(inboundKey)) {
                    excludedByFailover += 1;
                    continue;
                }
                const expiredClient = Number(client?.expiryTime || 0) > 0 && Number(client.expiryTime) <= nowMs;
                if (inbound?.enable !== false && client?.enable !== false && !expiredClient) {
                    activeClients += 1;
                }
            }
            const stats = Array.isArray(inbound?.clientStats) ? inbound.clientStats : [];
            for (const stat of stats) {
                const sEmail = normalizeEmail(stat?.email);
                if (!sEmail || !candidateEmails.has(sEmail)) continue;
                const dedupKey = `${serverId}:${inbound?.id}:${sEmail}`;
                if (seenStats.has(dedupKey)) continue;
                seenStats.add(dedupKey);
                usedBytes += Math.max(0, Number(stat?.up || 0)) + Math.max(0, Number(stat?.down || 0));
            }
        }
    }

    if (subscriptionEmail && matchedClients === 0 && allowedServers.length > 0) {
        checks.push({
            id: 'zero_provisioned_clients',
            severity: 'error',
            titleZh: '节点面板中未找到该用户的客户端配置',
            titleEn: 'No client configuration found on allowed panels',
            detailZh: `按订阅邮箱 ${subscriptionEmail} 扫描 ${allowedServers.length} 台允许节点后匹配到 0 个客户端，请执行一键开通/同步订阅。`,
            detailEn: `Scanned ${allowedServers.length} allowed server(s) for ${subscriptionEmail} and found 0 clients. Provision/sync subscription.`,
            actionType: 'provision',
        });
    } else if (matchedClients > 0 && activeClients === 0) {
        checks.push({
            id: 'all_clients_inactive',
            severity: 'error',
            titleZh: '所有已匹配客户端均已禁用、过期或被容灾摘除',
            titleEn: 'All matched clients are disabled, expired, or excluded by failover',
            detailZh: `共匹配 ${matchedClients} 个客户端，但可用节点数为 0（容灾摘除 ${excludedByFailover} 个）。`,
            detailEn: `Found ${matchedClients} matched client(s), but 0 are currently active (${excludedByFailover} excluded by failover).`,
            actionType: excludedByFailover > 0 ? 'open_failover' : 'provision',
        });
    } else if (excludedByFailover > 0) {
        checks.push({
            id: 'partial_failover_exclusions',
            severity: 'warning',
            titleZh: `${excludedByFailover} 个入站端口正处于容灾摘除状态`,
            titleEn: `${excludedByFailover} inbound port(s) currently excluded by failover`,
            detailZh: '用户仍有其他健康节点可用，可在「订阅中心 → 容灾探测」查看具体端口异常或手动恢复。',
            detailEn: 'Other healthy nodes remain available. Inspect port failures or manual overrides in Subscriptions → Failover.',
            actionType: 'open_failover',
        });
    }

    // 6. Expiry & quota check
    const expiryTime = Number(policy.expiryTime || 0);
    const trafficLimitBytes = Number(policy.trafficLimitBytes || 0);
    if (expiryTime > 0 && expiryTime <= nowMs) {
        checks.push({
            id: 'policy_expired',
            severity: 'error',
            titleZh: '用户策略已到期',
            titleEn: 'User subscription policy has expired',
            detailZh: `到期时间 ${new Date(expiryTime).toISOString()} 已过，请续期以恢复访问。`,
            detailEn: `Expiry timestamp ${new Date(expiryTime).toISOString()} has passed. Renew expiry to restore access.`,
            actionType: 'open_policy',
        });
    }
    if (trafficLimitBytes > 0 && usedBytes >= trafficLimitBytes) {
        checks.push({
            id: 'quota_exhausted',
            severity: 'error',
            titleZh: '聚合流量配额已耗尽',
            titleEn: 'Aggregated traffic quota exhausted',
            detailZh: '用户在所有节点累计流量已达到策略上限，需重置流量或调高限额。',
            detailEn: 'Aggregated traffic across nodes reached the policy cap. Reset traffic or increase the quota.',
            actionType: 'open_policy',
        });
    }

    // 7. Active subscription token check
    const userTokens = subscriptionEmail ? tokensRepo.listByEmail(subscriptionEmail, { includeRevoked: false }) : [];
    const activeTokens = userTokens.filter((t: any) => t?.status === 'active').length;
    if (subscriptionEmail && activeTokens === 0) {
        checks.push({
            id: 'no_active_token',
            severity: 'warning',
            titleZh: '暂无有效订阅 Token',
            titleEn: 'No active subscription token',
            detailZh: '用户尚未签发或全部订阅 Token 已过期/撤销，客户端刷新订阅将失败。',
            detailEn: 'No active token exists; client subscription updates will fail until a token is issued.',
            actionType: 'issue_token',
        });
    }

    const hasError = checks.some((c) => c.severity === 'error');
    const hasWarning = checks.some((c) => c.severity === 'warning');
    const status: 'healthy' | 'degraded' | 'blocked' = hasError ? 'blocked' : (hasWarning ? 'degraded' : 'healthy');

    return {
        userId: user.id,
        username: user.username,
        email: loginEmail,
        subscriptionEmail,
        status,
        checkedAt: new Date(nowMs).toISOString(),
        summary: {
            totalServers: allServers.length,
            allowedServers: allowedServers.length,
            matchedClients,
            activeClients,
            excludedByFailover,
            offlineOrMaintenanceServers: offlineNames.length + maintenanceNames.length,
            activeTokens,
            usedBytes,
            trafficLimitBytes,
            expiryTime,
        },
        checks,
    };
}
