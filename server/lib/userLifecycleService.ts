import serverStore from '../store/serverStore.js';
import userStore from '../store/userStore.js';
import userPolicyStore from '../store/userPolicyStore.js';
import userGroupStore from '../store/userGroupStore.js';
import systemSettingsStore from '../store/systemSettingsStore.js';
import lifecycleStateStore, {
    type AutoSuspendReason,
    type LifecycleRunSummary,
    type PendingLifecycleActionType,
    type PendingNodeLifecycleAction,
} from '../store/lifecycleStateStore.js';
import auditStore from '../store/auditStore.js';
import jobStore from '../store/jobStore.js';
import notificationService, { SEVERITY } from './notifications.js';
import { ensureAuthenticated } from './panelClient.js';
import { isUnsupportedPanelEndpointError, parseInboundClients } from './panelApiCompat.js';
import { getServerPanelSnapshots, invalidateServerPanelSnapshotCache } from './serverPanelSnapshotService.js';
import { resolveEffectivePolicy } from './userPolicyResolver.js';
import { autoSetManagedClientsEnabled } from '../services/subscriptionSyncService.js';
import { invalidatePublicSubCache } from '../routes/subscriptions.js';
import { HEALTHY } from './serverStatusService.js';

export interface LifecyclePlannedAction {
    email: string;
    username: string;
    userId: string;
    action: PendingLifecycleActionType;
    reason: string;
    periodKey: string;
    usedBytes: number;
    trafficLimitBytes: number;
    expiryTime: number;
    targetServerIds: string[];
    targetServerNames: string[];
}

export interface LifecycleEvaluationResult {
    evaluatedAt: string;
    dryRun: boolean;
    dryRunOnlySetting: boolean;
    evaluatedUsers: number;
    manuallyDisabledSkipped: number;
    actions: LifecyclePlannedAction[];
    pendingReplays: PendingNodeLifecycleAction[];
    counts: {
        resets: number;
        disabledExpired: number;
        disabledQuota: number;
        restored: number;
        pendingCount: number;
    };
}

export interface LifecycleServiceDeps {
    serverStore?: any;
    userStore?: any;
    userPolicyStore?: any;
    userGroupStore?: any;
    systemSettingsStore?: any;
    lifecycleStateStore?: any;
    auditStore?: any;
    jobStore?: any;
    notificationService?: any;
    getServerPanelSnapshots?: typeof getServerPanelSnapshots;
    invalidateServerPanelSnapshotCache?: typeof invalidateServerPanelSnapshotCache;
    invalidatePublicSubCache?: typeof invalidatePublicSubCache;
    resetClientTrafficOnServer?: (server: any, email: string, inbounds?: any[], extraClients?: any[]) => Promise<void>;
    setClientEnabledOnServer?: (server: any, email: string, enabled: boolean, policy: any, extraClients?: any[]) => Promise<void>;
    now?: () => number;
}

const CYCLE_DURATION_MS: Record<string, number> = {
    hourly: 60 * 60 * 1000,
    daily: 24 * 60 * 60 * 1000,
    weekly: 7 * 24 * 60 * 60 * 1000,
    monthly: 30 * 24 * 60 * 60 * 1000,
};

function startBackgroundInterval(fn: () => void, delayMs: number): NodeJS.Timeout {
    const timer = setInterval(fn, delayMs);
    if (typeof timer?.unref === 'function') {
        timer.unref();
    }
    return timer;
}

function normalizeEmail(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

function getZonedDateParts(nowMs: number, timeZone: string): { year: number; month: number; day: number; hour: number; weekday: number } {
    const safeTz = (() => {
        try {
            Intl.DateTimeFormat('en-US', { timeZone });
            return timeZone;
        } catch {
            return 'UTC';
        }
    })();

    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: safeTz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hour12: false,
        weekday: 'short',
    });
    const parts = formatter.formatToParts(new Date(nowMs));
    const lookup = (type: string) => parts.find((p) => p.type === type)?.value || '';
    const weekdayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
    const rawHour = Number(lookup('hour')) || 0;
    return {
        year: Number(lookup('year')) || 1970,
        month: Number(lookup('month')) || 1,
        day: Number(lookup('day')) || 1,
        hour: rawHour === 24 ? 0 : rawHour,
        weekday: weekdayMap[lookup('weekday')] || 1,
    };
}

function pad2(value: number): string {
    return String(value).padStart(2, '0');
}

export function computeResetPeriodKey(options: {
    cycle: string;
    anchor?: string;
    anchorAtMs?: number;
    nowMs?: number;
    timeZone?: string;
}): string {
    const cycle = String(options.cycle || 'none').trim().toLowerCase();
    if (!cycle || cycle === 'none' || !CYCLE_DURATION_MS[cycle]) return '';

    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const anchor = String(options.anchor || 'calendar').trim().toLowerCase();

    if (anchor === 'rolling') {
        const spanMs = CYCLE_DURATION_MS[cycle];
        const anchorAt = Number(options.anchorAtMs || 0);
        if (anchorAt > 0 && nowMs >= anchorAt) {
            const bucket = Math.floor((nowMs - anchorAt) / spanMs);
            return `rolling:${cycle}:${bucket}`;
        }
        return `rolling:${cycle}:0`;
    }

    const tz = String(options.timeZone || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
    const parts = getZonedDateParts(nowMs, tz);
    if (cycle === 'hourly') {
        return `cal:hourly:${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}`;
    }
    if (cycle === 'daily') {
        return `cal:daily:${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
    }
    if (cycle === 'weekly') {
        // Compute Monday of the local date in UTC arithmetic
        const localDateUtc = Date.UTC(parts.year, parts.month - 1, parts.day);
        const mondayUtc = new Date(localDateUtc - ((parts.weekday - 1) * 24 * 60 * 60 * 1000));
        return `cal:weekly:${mondayUtc.getUTCFullYear()}-${pad2(mondayUtc.getUTCMonth() + 1)}-${pad2(mondayUtc.getUTCDate())}`;
    }
    return `cal:monthly:${parts.year}-${pad2(parts.month)}`;
}

export function aggregateUserTrafficFromSnapshots(
    email: string,
    snapshots: any[] = [],
    extraClients: any[] = []
): { usedBytes: number; matchedServerIds: string[]; enabledOnAnyServer: boolean } {
    const normalizedEmail = normalizeEmail(email);
    const extraEmails = new Set<string>(
        (Array.isArray(extraClients) ? extraClients : [])
            .map((item) => normalizeEmail(item?.clientEmail || item?.email))
            .filter(Boolean)
    );
    if (normalizedEmail) extraEmails.add(normalizedEmail);

    let usedBytes = 0;
    const matchedServerIds = new Set<string>();
    let enabledOnAnyServer = false;

    for (const snapshot of (Array.isArray(snapshots) ? snapshots : [])) {
        const serverId = String(snapshot?.server?.id || snapshot?.serverId || '').trim();
        const inbounds = Array.isArray(snapshot?.inbounds) ? snapshot.inbounds : [];
        if (!serverId || inbounds.length === 0) continue;

        const seenTrafficKeys = new Set<string>();
        let serverMatched = false;

        for (const inbound of inbounds) {
            const clients = parseInboundClients(inbound);
            for (const client of clients) {
                const cEmail = normalizeEmail(client?.email);
                if (!cEmail || !extraEmails.has(cEmail)) continue;
                serverMatched = true;
                if (client?.enable !== false) {
                    enabledOnAnyServer = true;
                }
            }

            const stats = Array.isArray(inbound?.clientStats) ? inbound.clientStats : [];
            for (const stat of stats) {
                const sEmail = normalizeEmail(stat?.email);
                if (!sEmail || !extraEmails.has(sEmail)) continue;
                serverMatched = true;
                const dedupKey = stat?.id !== undefined && stat?.id !== null && String(stat.id) !== ''
                    ? `${serverId}:id:${stat.id}`
                    : `${serverId}:ib:${inbound?.id ?? ''}:${sEmail}`;
                if (seenTrafficKeys.has(dedupKey)) continue;
                seenTrafficKeys.add(dedupKey);
                const up = Math.max(0, Number(stat?.up || 0) || 0);
                const down = Math.max(0, Number(stat?.down || 0) || 0);
                usedBytes += up + down;
                if (stat?.enable !== false) {
                    enabledOnAnyServer = true;
                }
            }
        }

        if (serverMatched) {
            matchedServerIds.add(serverId);
        }
    }

    return {
        usedBytes,
        matchedServerIds: Array.from(matchedServerIds),
        enabledOnAnyServer,
    };
}

async function resetSingleEmailTrafficOnServer(client: any, email: string, inboundList: any[]): Promise<void> {
    const targetEmail = normalizeEmail(email);
    let exactEmail = String(email || '').trim();
    const matchedInbounds: Array<{ inbound: any; clientEmail: string }> = [];
    for (const inbound of inboundList) {
        const clients = parseInboundClients(inbound);
        const match = clients.find((c: any) => normalizeEmail(c?.email) === targetEmail);
        if (match) {
            const matchedEmail = String(match.email || email).trim() || exactEmail;
            if (!exactEmail || exactEmail === targetEmail) exactEmail = matchedEmail;
            matchedInbounds.push({ inbound, clientEmail: matchedEmail });
        }
    }

    const encodedPrimary = encodeURIComponent(exactEmail);
    let v3Error: any = null;
    try {
        const res = await client.post(`/panel/api/clients/resetTraffic/${encodedPrimary}`);
        if (res?.data && res.data.success !== false) {
            return;
        }
        v3Error = new Error(res?.data?.msg || 'Reset client traffic failed');
    } catch (error: any) {
        if (!isUnsupportedPanelEndpointError(error)) {
            throw error;
        }
        v3Error = error;
    }

    // Legacy 3x-ui fallback: reset client traffic on each matching inbound
    let lastError: any = null;
    for (const { inbound, clientEmail } of matchedInbounds) {
        try {
            const res = await client.post(
                `/panel/api/inbounds/${encodeURIComponent(String(inbound.id))}/resetClientTraffic/${encodeURIComponent(clientEmail)}`
            );
            if (res?.data?.success === false) {
                throw new Error(res.data.msg || 'Reset client traffic failed');
            }
        } catch (err: any) {
            lastError = err;
        }
    }

    if (matchedInbounds.length > 0 && lastError) {
        throw lastError;
    }
    if (matchedInbounds.length === 0 && v3Error) {
        throw v3Error;
    }
}

async function defaultResetClientTrafficOnServer(
    server: any,
    email: string,
    inbounds: any[] = [],
    extraClients: any[] = []
): Promise<void> {
    const client = await ensureAuthenticated(server.id);
    let inboundList = Array.isArray(inbounds) && inbounds.length > 0 ? inbounds : [];
    if (inboundList.length === 0) {
        const listRes = await client.get('/panel/api/inbounds/list').catch(() => null);
        inboundList = Array.isArray(listRes?.data?.obj) ? listRes.data.obj : [];
    }

    const emailsToReset = new Map<string, string>();
    const rawPrimary = String(email || '').trim();
    const normPrimary = normalizeEmail(rawPrimary);
    if (normPrimary) emailsToReset.set(normPrimary, rawPrimary);
    for (const item of (Array.isArray(extraClients) ? extraClients : [])) {
        if (item?.serverId && String(item.serverId) !== String(server.id)) continue;
        const rawExtra = String(item?.clientEmail || item?.email || '').trim();
        const normExtra = normalizeEmail(rawExtra);
        if (normExtra && !emailsToReset.has(normExtra)) {
            emailsToReset.set(normExtra, rawExtra);
        }
    }

    let firstError: any = null;
    for (const targetEmail of emailsToReset.values()) {
        try {
            await resetSingleEmailTrafficOnServer(client, targetEmail, inboundList);
        } catch (err: any) {
            if (!firstError) firstError = err;
        }
    }
    if (firstError) throw firstError;
}

async function defaultSetClientEnabledOnServer(
    server: any,
    email: string,
    enabled: boolean,
    policy: any,
    extraClients: any[] = []
): Promise<void> {
    const syncResult = await autoSetManagedClientsEnabled(email, enabled, {
        allServers: [server],
        policy,
        extraClients,
    });
    if (Number(syncResult?.failed || 0) > 0) {
        const firstErr = (Array.isArray(syncResult?.details) ? syncResult.details : [])
            .find((item: any) => item?.status === 'failed')?.error;
        throw new Error(firstErr || `Failed to ${enabled ? 'enable' : 'disable'} client on ${server.name || server.id}`);
    }
}

export class UserLifecycleService {
    deps: LifecycleServiceDeps;
    running: boolean;
    inFlight: boolean;
    pendingRecoveryServerIds: Set<string>;
    timer: NodeJS.Timeout | null;
    currentIntervalMs: number;

    constructor(deps: LifecycleServiceDeps = {}) {
        this.deps = deps;
        this.running = false;
        this.inFlight = false;
        this.pendingRecoveryServerIds = new Set();
        this.timer = null;
        this.currentIntervalMs = 15 * 60 * 1000;
    }

    _getDeps() {
        return {
            serverStore: this.deps.serverStore || serverStore,
            userStore: this.deps.userStore || userStore,
            userPolicyStore: this.deps.userPolicyStore || userPolicyStore,
            userGroupStore: this.deps.userGroupStore || userGroupStore,
            systemSettingsStore: this.deps.systemSettingsStore || systemSettingsStore,
            lifecycleStateStore: this.deps.lifecycleStateStore || lifecycleStateStore,
            auditStore: this.deps.auditStore || auditStore,
            jobStore: this.deps.jobStore || jobStore,
            notificationService: this.deps.notificationService || notificationService,
            getServerPanelSnapshots: this.deps.getServerPanelSnapshots || getServerPanelSnapshots,
            invalidateServerPanelSnapshotCache: this.deps.invalidateServerPanelSnapshotCache || invalidateServerPanelSnapshotCache,
            invalidatePublicSubCache: this.deps.invalidatePublicSubCache || invalidatePublicSubCache,
            resetClientTrafficOnServer: this.deps.resetClientTrafficOnServer || defaultResetClientTrafficOnServer,
            setClientEnabledOnServer: this.deps.setClientEnabledOnServer || defaultSetClientEnabledOnServer,
            now: this.deps.now || (() => Date.now()),
        };
    }

    _getAutomationConfig() {
        const { systemSettingsStore: settings } = this._getDeps();
        return typeof settings.getAutomation === 'function'
            ? settings.getAutomation()
            : (settings.getAll?.()?.automation || {});
    }

    async evaluate(options: { dryRun?: boolean; includeSnapshots?: boolean } = {}): Promise<{
        evaluation: LifecycleEvaluationResult;
        snapshotsByServerId: Map<string, any>;
        serversById: Map<string, any>;
        usersByEmail: Map<string, { user: any; policy: any }>;
        seedPeriodUsers: Array<{ email: string; periodKey: string }>;
    }> {
        const d = this._getDeps();
        const cfg = this._getAutomationConfig();
        const nowMs = d.now();
        const evaluatedAt = new Date(nowMs).toISOString();
        const dryRun = options.dryRun !== undefined
            ? options.dryRun === true
            : cfg.lifecycleDryRunOnly === true;

        const allServers = d.serverStore.getAll();
        const serversById = new Map<string, any>();
        allServers.forEach((s: any) => serversById.set(String(s.id), s));

        const snapshots = options.includeSnapshots === false
            ? []
            : await d.getServerPanelSnapshots({
                servers: allServers,
                includeOnlines: false,
                force: false,
            }).catch(() => []);

        const snapshotsByServerId = new Map<string, any>();
        (Array.isArray(snapshots) ? snapshots : []).forEach((snap: any) => {
            const sid = String(snap?.server?.id || snap?.serverId || '').trim();
            if (sid) snapshotsByServerId.set(sid, snap);
        });

        const allUsers = typeof d.userStore.getAll === 'function' ? d.userStore.getAll() : [];
        const managedUsers = allUsers.filter((u: any) => {
            const role = String(u?.role || 'user').trim().toLowerCase();
            return role === 'user' || Boolean(normalizeEmail(u?.subscriptionEmail));
        });

        const actions: LifecyclePlannedAction[] = [];
        const usersByEmail = new Map<string, { user: any; policy: any }>();
        const seedPeriodUsers: Array<{ email: string; periodKey: string }> = [];
        let manuallyDisabledSkipped = 0;

        for (const user of managedUsers) {
            const email = normalizeEmail(user?.subscriptionEmail || user?.email);
            if (!email) continue;

            const rawPolicy = d.userPolicyStore.get(email);
            const group = user?.groupId && typeof d.userGroupStore.getById === 'function'
                ? d.userGroupStore.getById(user.groupId)
                : null;
            const policy = resolveEffectivePolicy(user, rawPolicy, group);
            usersByEmail.set(email, { user, policy });

            const userState = d.lifecycleStateStore.getUserState(email);
            const isManuallyDisabled = user?.enabled === false && !userState.autoSuspendedReason;
            if (isManuallyDisabled) {
                manuallyDisabledSkipped += 1;
            }

            const extraClients = Array.isArray(user?.extraClients) ? user.extraClients : [];
            const trafficSummary = aggregateUserTrafficFromSnapshots(email, snapshots, extraClients);
            const policyAllowedServerIds = allServers
                .filter((s: any) => {
                    if (policy.serverScopeMode === 'none') return false;
                    if (policy.blockedServerIds?.includes(s.id)) return false;
                    if (policy.serverScopeMode === 'selected') {
                        return policy.allowedServerIds?.includes(s.id);
                    }
                    return true;
                })
                .map((s: any) => String(s.id));
            const unavailableAllowedServerIds = policyAllowedServerIds.filter((sid) => {
                const srv = serversById.get(sid);
                const snap = snapshotsByServerId.get(sid);
                const snapshotFailed = Boolean(snap && (snap.inboundsError || snap.error || snap.ok === false));
                const markedUnreachable = String(srv?.health || '').trim().toLowerCase() === 'unreachable';
                return snapshotFailed || markedUnreachable;
            });
            const targetServerIds = trafficSummary.matchedServerIds.length > 0
                ? Array.from(new Set([...trafficSummary.matchedServerIds, ...unavailableAllowedServerIds]))
                : policyAllowedServerIds;
            const targetServerNames = targetServerIds.map((sid) => String(serversById.get(sid)?.name || sid));

            // 1. Scheduled Traffic Reset
            let willResetThisRun = false;
            let currentPeriodKey = '';
            if (cfg.enableTrafficReset !== false && policy.trafficResetCycle && policy.trafficResetCycle !== 'none') {
                const anchor = policy.trafficResetAnchor || 'calendar';
                const anchorAtMs = Number(policy.trafficResetAnchorAt || 0)
                    || (user?.createdAt ? Date.parse(String(user.createdAt)) : 0)
                    || nowMs;
                currentPeriodKey = computeResetPeriodKey({
                    cycle: policy.trafficResetCycle,
                    anchor,
                    anchorAtMs,
                    nowMs,
                    timeZone: cfg.lifecycleTimezone || 'Asia/Shanghai',
                });

                if (currentPeriodKey) {
                    if (!userState.lastResetPeriodKey) {
                        // Safe first-observation seed: avoid wiping mid-period traffic on initial upgrade
                        if (anchor === 'rolling' && currentPeriodKey !== `rolling:${policy.trafficResetCycle}:0`) {
                            willResetThisRun = true;
                        } else {
                            seedPeriodUsers.push({ email, periodKey: currentPeriodKey });
                        }
                    } else if (userState.lastResetPeriodKey !== currentPeriodKey) {
                        willResetThisRun = true;
                    }
                }

                if (willResetThisRun && targetServerIds.length > 0) {
                    actions.push({
                        email,
                        username: String(user?.username || email),
                        userId: String(user?.id || ''),
                        action: 'reset_traffic',
                        reason: `cycle:${policy.trafficResetCycle}`,
                        periodKey: currentPeriodKey,
                        usedBytes: trafficSummary.usedBytes,
                        trafficLimitBytes: Number(policy.trafficLimitBytes || 0),
                        expiryTime: Number(policy.expiryTime || 0),
                        targetServerIds,
                        targetServerNames,
                    });
                }
            }

            // Never mutate client enable state for manually disabled accounts
            if (isManuallyDisabled) {
                continue;
            }

            const effectiveUsedBytes = willResetThisRun ? 0 : trafficSummary.usedBytes;
            const isExpired = cfg.enableExpiryDisable !== false
                && Number(policy.expiryTime || 0) > 0
                && nowMs >= Number(policy.expiryTime || 0);
            const isQuotaExhausted = cfg.enableQuotaDisable !== false
                && Number(policy.trafficLimitBytes || 0) > 0
                && effectiveUsedBytes >= Number(policy.trafficLimitBytes || 0);

            if (isExpired) {
                const needsDisable = userState.autoSuspendedReason !== 'expired' || trafficSummary.enabledOnAnyServer;
                if (needsDisable && targetServerIds.length > 0) {
                    actions.push({
                        email,
                        username: String(user?.username || email),
                        userId: String(user?.id || ''),
                        action: 'disable_client',
                        reason: 'expired',
                        periodKey: currentPeriodKey,
                        usedBytes: effectiveUsedBytes,
                        trafficLimitBytes: Number(policy.trafficLimitBytes || 0),
                        expiryTime: Number(policy.expiryTime || 0),
                        targetServerIds,
                        targetServerNames,
                    });
                }
            } else if (isQuotaExhausted) {
                const needsDisable = userState.autoSuspendedReason !== 'quota_exhausted' || trafficSummary.enabledOnAnyServer;
                if (needsDisable && targetServerIds.length > 0) {
                    actions.push({
                        email,
                        username: String(user?.username || email),
                        userId: String(user?.id || ''),
                        action: 'disable_client',
                        reason: 'quota_exhausted',
                        periodKey: currentPeriodKey,
                        usedBytes: effectiveUsedBytes,
                        trafficLimitBytes: Number(policy.trafficLimitBytes || 0),
                        expiryTime: Number(policy.expiryTime || 0),
                        targetServerIds,
                        targetServerNames,
                    });
                }
            } else if (cfg.enableAutoRestore !== false && userState.autoSuspendedReason !== null) {
                // Only auto-restore accounts explicitly suspended by NMS automation
                if (targetServerIds.length > 0) {
                    actions.push({
                        email,
                        username: String(user?.username || email),
                        userId: String(user?.id || ''),
                        action: 'enable_client',
                        reason: `restore_from_${userState.autoSuspendedReason}`,
                        periodKey: currentPeriodKey,
                        usedBytes: effectiveUsedBytes,
                        trafficLimitBytes: Number(policy.trafficLimitBytes || 0),
                        expiryTime: Number(policy.expiryTime || 0),
                        targetServerIds,
                        targetServerNames,
                    });
                }
            }
        }

        const pendingReplays = d.lifecycleStateStore.listPendingActions();
        const counts = {
            resets: actions.filter((a) => a.action === 'reset_traffic').length,
            disabledExpired: actions.filter((a) => a.action === 'disable_client' && a.reason === 'expired').length,
            disabledQuota: actions.filter((a) => a.action === 'disable_client' && a.reason === 'quota_exhausted').length,
            restored: actions.filter((a) => a.action === 'enable_client').length,
            pendingCount: pendingReplays.length,
        };

        return {
            evaluation: {
                evaluatedAt,
                dryRun,
                dryRunOnlySetting: cfg.lifecycleDryRunOnly === true,
                evaluatedUsers: managedUsers.length,
                manuallyDisabledSkipped,
                actions,
                pendingReplays,
                counts,
            },
            snapshotsByServerId,
            serversById,
            usersByEmail,
            seedPeriodUsers,
        };
    }

    async preview(): Promise<LifecycleEvaluationResult> {
        const { evaluation } = await this.evaluate({ dryRun: true });
        return evaluation;
    }

    async _executeServerAction(
        server: any,
        action: PendingLifecycleActionType,
        email: string,
        policy: any,
        extraClients: any[],
        inbounds: any[]
    ): Promise<void> {
        const d = this._getDeps();
        if (action === 'reset_traffic') {
            await d.resetClientTrafficOnServer(server, email, inbounds, extraClients);
            return;
        }
        const desiredEnabled = action === 'enable_client';
        await d.setClientEnabledOnServer(server, email, desiredEnabled, policy, extraClients);
    }

    async replayPendingActions(options: { serverId?: string; dryRun?: boolean; trigger?: 'scheduler' | 'manual' | 'recovery' } = {}): Promise<{
        attempted: number;
        succeeded: number;
        failed: number;
        skippedExhausted: number;
    }> {
        const d = this._getDeps();
        const pending = d.lifecycleStateStore.listPendingActions(
            options.serverId ? { serverId: options.serverId } : {}
        );
        const allServers = d.serverStore.getAll();
        const serversById = new Map<string, any>();
        allServers.forEach((s: any) => serversById.set(String(s.id), s));

        let attempted = 0;
        let succeeded = 0;
        let failed = 0;
        let skippedExhausted = 0;

        for (const item of pending) {
            // Allow server recovery triggers to retry even previously exhausted actions
            if (options.trigger !== 'recovery' && item.attempts >= item.maxAttempts) {
                skippedExhausted += 1;
                continue;
            }
            const server = serversById.get(item.serverId);
            if (!server) {
                d.lifecycleStateStore.removePendingAction(item.id);
                continue;
            }
            if (options.dryRun) {
                attempted += 1;
                continue;
            }

            attempted += 1;
            const user = d.userStore.getBySubscriptionEmail?.(item.email) || d.userStore.getByEmail?.(item.email) || null;
            const rawPolicy = d.userPolicyStore.get(item.email);
            const group = user?.groupId && typeof d.userGroupStore.getById === 'function'
                ? d.userGroupStore.getById(user.groupId)
                : null;
            const policy = resolveEffectivePolicy(user, rawPolicy, group);
            const extraClients = Array.isArray(user?.extraClients) ? user.extraClients : [];

            try {
                await this._executeServerAction(server, item.action, item.email, policy, extraClients, []);
                d.lifecycleStateStore.removePendingAction(item.id);
                // Synchronize user lifecycle state when a previously queued action succeeds on replay
                // (e.g., if every target node was offline during the original run so userState wasn't advanced).
                const nowIso = new Date(d.now()).toISOString();
                const currentUserState = d.lifecycleStateStore.getUserState(item.email);
                if (item.action === 'reset_traffic' && item.periodKey && currentUserState.lastResetPeriodKey !== item.periodKey) {
                    d.lifecycleStateStore.setUserState(item.email, {
                        lastResetPeriodKey: item.periodKey,
                        lastResetAt: nowIso,
                    });
                } else if (item.action === 'disable_client' && currentUserState.autoSuspendedReason === null) {
                    const suspendReason: AutoSuspendReason = item.reason === 'expired' ? 'expired' : 'quota_exhausted';
                    d.lifecycleStateStore.setUserState(item.email, {
                        autoSuspendedReason: suspendReason,
                        autoSuspendedAt: nowIso,
                    });
                } else if (item.action === 'enable_client' && currentUserState.autoSuspendedReason !== null) {
                    d.lifecycleStateStore.clearAutoSuspension(item.email);
                }
                d.invalidateServerPanelSnapshotCache(server.id);
                d.invalidatePublicSubCache(item.email);
                succeeded += 1;
            } catch (error: any) {
                d.lifecycleStateStore.markPendingAttempt(item.id, error?.message || 'Replay failed');
                failed += 1;
            }
        }

        return { attempted, succeeded, failed, skippedExhausted };
    }

    async replayPendingForServer(serverId: string): Promise<void> {
        const d = this._getDeps();
        const cfg = this._getAutomationConfig();
        if (cfg.lifecycleEnabled === false || cfg.lifecycleDryRunOnly === true) return;
        const pending = d.lifecycleStateStore.listPendingActions({ serverId });
        if (pending.length === 0) return;
        if (this.inFlight) {
            this.pendingRecoveryServerIds.add(serverId);
            return;
        }

        this.inFlight = true;
        try {
            await this._replayPendingForServerLocked(serverId);
        } finally {
            this.inFlight = false;
            this._drainQueuedRecoveryReplays();
        }
    }

    async _replayPendingForServerLocked(serverId: string): Promise<void> {
        const d = this._getDeps();
        const result = await this.replayPendingActions({ serverId, trigger: 'recovery' });
        if (result.succeeded > 0 || result.failed > 0) {
            const server = d.serverStore.getById?.(serverId);
            const appendAudit = d.auditStore?.appendEvent || d.auditStore?.append;
            if (typeof appendAudit === 'function') {
                appendAudit.call(d.auditStore, {
                    event: 'lifecycle_pending_replayed',
                    eventType: 'lifecycle_pending_replayed',
                    actor: 'system:lifecycle',
                    actorRole: 'system',
                    serverId,
                    outcome: result.failed > 0 ? 'partial' : 'success',
                    details: {
                        serverId,
                        serverName: server?.name || serverId,
                        ...result,
                    },
                });
            }
            d.notificationService.notify({
                type: 'lifecycle_recovery_replay',
                severity: result.failed > 0 ? SEVERITY.WARNING : SEVERITY.INFO,
                title: `节点恢复补偿完成：${server?.name || serverId}`,
                body: `节点重新上线后已自动补偿 ${result.succeeded} 项生命周期动作${result.failed > 0 ? `，另有 ${result.failed} 项仍失败` : ''}。`,
                meta: { serverId, ...result, telegramTopics: ['system_status'] },
                dedupKey: `lifecycle-replay:${serverId}:${result.succeeded}:${result.failed}`,
            });
        }
    }

    _drainQueuedRecoveryReplays(): void {
        if (this.inFlight || this.pendingRecoveryServerIds.size === 0) return;
        const nextServerId = this.pendingRecoveryServerIds.values().next().value;
        if (!nextServerId) return;
        this.pendingRecoveryServerIds.delete(nextServerId);
        void this.replayPendingForServer(nextServerId).catch((error: any) => {
            console.error('[UserLifecycleService] queued recovery replay failed:', error?.message || error);
        });
    }

    async run(options: {
        dryRun?: boolean;
        replayPendingOnly?: boolean;
        trigger?: 'scheduler' | 'manual' | 'recovery';
        actor?: string;
    } = {}): Promise<{
        summary: LifecycleRunSummary;
        evaluation: LifecycleEvaluationResult;
        failures: Array<{ serverId: string; serverName: string; email: string; action: string; error: string }>;
    }> {
        if (this.inFlight) {
            if (options.trigger === 'scheduler') {
                const emptyEval = await this.preview();
                return {
                    summary: this._getDeps().lifecycleStateStore.getLastRunSummary() || {
                        runAt: emptyEval.evaluatedAt,
                        dryRun: true,
                        trigger: 'scheduler',
                        evaluatedUsers: emptyEval.evaluatedUsers,
                        resets: 0,
                        disabledExpired: 0,
                        disabledQuota: 0,
                        restored: 0,
                        pendingQueued: 0,
                        replayedSucceeded: 0,
                        replayedFailed: 0,
                    },
                    evaluation: emptyEval,
                    failures: [],
                };
            }
            const busyError: any = new Error('Lifecycle automation run is already in progress');
            busyError.status = 409;
            throw busyError;
        }

        this.inFlight = true;
        try {
            const d = this._getDeps();
            const cfg = this._getAutomationConfig();
            const trigger = options.trigger || 'manual';
            const actor = String(options.actor || (trigger === 'scheduler' ? 'system:lifecycle' : 'admin'));
            const effectiveDryRun = options.dryRun !== undefined
                ? options.dryRun === true
                : (trigger === 'scheduler' ? cfg.lifecycleDryRunOnly === true : false);

            // First replay existing pending actions on currently reachable nodes
            // BEFORE evaluating fresh snapshots so evaluation observes post-replay state.
            const replayResult = effectiveDryRun
                ? { attempted: 0, succeeded: 0, failed: 0, skippedExhausted: 0 }
                : await this.replayPendingActions({ dryRun: false, trigger });

            if (options.replayPendingOnly === true) {
                const runAt = new Date(d.now()).toISOString();
                const remainingPending = d.lifecycleStateStore.listPendingActions();
                const emptyEvaluation: LifecycleEvaluationResult = {
                    evaluatedAt: runAt,
                    dryRun: effectiveDryRun,
                    dryRunOnlySetting: cfg.lifecycleDryRunOnly === true,
                    evaluatedUsers: 0,
                    manuallyDisabledSkipped: 0,
                    pendingReplays: remainingPending,
                    counts: {
                        resets: 0,
                        disabledExpired: 0,
                        disabledQuota: 0,
                        restored: 0,
                        pendingCount: remainingPending.length,
                    },
                    actions: [],
                };
                const replaySummary: LifecycleRunSummary = {
                    runAt,
                    dryRun: effectiveDryRun,
                    trigger,
                    evaluatedUsers: 0,
                    resets: 0,
                    disabledExpired: 0,
                    disabledQuota: 0,
                    restored: 0,
                    pendingQueued: 0,
                    replayedSucceeded: replayResult.succeeded,
                    replayedFailed: replayResult.failed,
                };
                if (!effectiveDryRun && (replayResult.succeeded > 0 || replayResult.failed > 0)) {
                    const appendAudit = d.auditStore?.appendEvent || d.auditStore?.append;
                    if (typeof appendAudit === 'function') {
                        appendAudit.call(d.auditStore, {
                            event: 'lifecycle_pending_replayed',
                            eventType: 'lifecycle_pending_replayed',
                            actor,
                            actorRole: trigger === 'scheduler' ? 'system' : 'admin',
                            outcome: replayResult.failed > 0 ? 'partial' : 'success',
                            details: replayResult,
                        });
                    }
                }
                return {
                    summary: replaySummary,
                    evaluation: emptyEvaluation,
                    failures: [],
                };
            }

            const { evaluation, snapshotsByServerId, serversById, usersByEmail, seedPeriodUsers } = await this.evaluate({
                dryRun: effectiveDryRun,
                includeSnapshots: true,
            });

            // Always persist first-observation period anchors when not dryRun
            if (!effectiveDryRun) {
                for (const seed of seedPeriodUsers) {
                    d.lifecycleStateStore.setUserState(seed.email, {
                        lastResetPeriodKey: seed.periodKey,
                    });
                }
            }

            let resets = 0;
            let disabledExpired = 0;
            let disabledQuota = 0;
            let restored = 0;
            let pendingQueued = 0;
            const failures: Array<{ serverId: string; serverName: string; email: string; action: string; error: string }> = [];
            const affectedEmails = new Set<string>();
            const affectedServerIds = new Set<string>();
            const failedResetEmails = new Set<string>();

            if (!effectiveDryRun) {
                for (const planned of evaluation.actions) {
                    // Guard against flapping: if an over-quota user's traffic reset failed on any
                    // required node in this same run, do not blindly re-enable them before reset completes.
                    if (
                        planned.action === 'enable_client'
                        && planned.reason === 'restore_from_quota_exhausted'
                        && failedResetEmails.has(planned.email)
                    ) {
                        continue;
                    }

                    const entry = usersByEmail.get(planned.email);
                    const policy = entry?.policy || {};
                    const extraClients = Array.isArray(entry?.user?.extraClients) ? entry.user.extraClients : [];

                    let serverSuccessCount = 0;
                    let serverFailureCount = 0;
                    for (const serverId of planned.targetServerIds) {
                        const server = serversById.get(serverId);
                        if (!server) continue;
                        const snap = snapshotsByServerId.get(serverId);
                        const inbounds = Array.isArray(snap?.inbounds) ? snap.inbounds : [];
                        try {
                            await this._executeServerAction(server, planned.action, planned.email, policy, extraClients, inbounds);
                            serverSuccessCount += 1;
                            affectedServerIds.add(serverId);
                        } catch (error: any) {
                            serverFailureCount += 1;
                            const errMsg = String(error?.message || 'Panel execution failed');
                            d.lifecycleStateStore.enqueuePendingAction({
                                serverId,
                                serverName: server.name || serverId,
                                email: planned.email,
                                action: planned.action,
                                reason: planned.reason,
                                periodKey: planned.periodKey,
                                lastError: errMsg,
                            });
                            pendingQueued += 1;
                            failures.push({
                                serverId,
                                serverName: server.name || serverId,
                                email: planned.email,
                                action: planned.action,
                                error: errMsg,
                            });
                        }
                    }

                    if (planned.action === 'reset_traffic' && planned.targetServerIds.length > 0 && serverSuccessCount === 0 && serverFailureCount > 0) {
                        failedResetEmails.add(planned.email);
                    }

                    // Only advance lifecycle state & succeeded counts when at least one
                    // target node applied the action (or there were no target nodes).
                    // If every node failed, pending retries remain queued without losing state.
                    const appliedAnywhere = serverSuccessCount > 0 || planned.targetServerIds.length === 0;
                    const nowIso = new Date(d.now()).toISOString();
                    if (appliedAnywhere) {
                        if (planned.action === 'reset_traffic') {
                            d.lifecycleStateStore.setUserState(planned.email, {
                                lastResetPeriodKey: planned.periodKey,
                                lastResetAt: nowIso,
                            });
                            resets += 1;
                            affectedEmails.add(planned.email);
                        } else if (planned.action === 'disable_client') {
                            const suspendReason: AutoSuspendReason = planned.reason === 'expired' ? 'expired' : 'quota_exhausted';
                            d.lifecycleStateStore.setUserState(planned.email, {
                                autoSuspendedReason: suspendReason,
                                autoSuspendedAt: nowIso,
                            });
                            if (suspendReason === 'expired') disabledExpired += 1;
                            else disabledQuota += 1;
                            affectedEmails.add(planned.email);
                        } else if (planned.action === 'enable_client') {
                            d.lifecycleStateStore.clearAutoSuspension(planned.email);
                            restored += 1;
                            affectedEmails.add(planned.email);
                        }
                    }
                }

                affectedServerIds.forEach((sid) => d.invalidateServerPanelSnapshotCache(sid));
                affectedEmails.forEach((email) => d.invalidatePublicSubCache(email));
            }

            const summary: LifecycleRunSummary = {
                runAt: evaluation.evaluatedAt,
                dryRun: effectiveDryRun,
                trigger,
                evaluatedUsers: evaluation.evaluatedUsers,
                resets: effectiveDryRun ? evaluation.counts.resets : resets,
                disabledExpired: effectiveDryRun ? evaluation.counts.disabledExpired : disabledExpired,
                disabledQuota: effectiveDryRun ? evaluation.counts.disabledQuota : disabledQuota,
                restored: effectiveDryRun ? evaluation.counts.restored : restored,
                pendingQueued,
                replayedSucceeded: replayResult.succeeded,
                replayedFailed: replayResult.failed,
            };

            const hasActivity = !effectiveDryRun && (
                resets > 0 || disabledExpired > 0 || disabledQuota > 0 || restored > 0
                || pendingQueued > 0 || replayResult.succeeded > 0 || replayResult.failed > 0
            );

            d.lifecycleStateStore.recordRunSummary(summary);

            if (hasActivity) {
                const appendAudit = d.auditStore?.appendEvent || d.auditStore?.append;
                if (typeof appendAudit === 'function') {
                    appendAudit.call(d.auditStore, {
                        event: 'lifecycle_automation_run',
                        eventType: 'lifecycle_automation_run',
                        actor,
                        actorRole: trigger === 'scheduler' ? 'system' : 'admin',
                        outcome: failures.length > 0 || replayResult.failed > 0 ? 'partial' : 'success',
                        details: {
                            ...summary,
                            failureCount: failures.length,
                        },
                    });
                }

                const totalOps = resets + disabledExpired + disabledQuota + restored + replayResult.attempted;
                const succeededOps = resets + disabledExpired + disabledQuota + restored + replayResult.succeeded;
                const failedOps = failures.length + replayResult.failed;
                if (typeof d.jobStore?.appendBatch === 'function') {
                    d.jobStore.appendBatch({
                        type: 'lifecycle_automation',
                        action: trigger === 'manual' ? 'manual_run' : 'scheduled_run',
                        actor,
                        output: {
                            summary: {
                                total: totalOps,
                                success: succeededOps,
                                failed: failedOps,
                                ...summary,
                            },
                            results: failures.slice(0, 50),
                        },
                        requestSnapshot: {
                            trigger,
                            dryRun: effectiveDryRun,
                        },
                    });
                } else if (typeof d.jobStore?.append === 'function') {
                    d.jobStore.append({
                        type: 'lifecycle_automation',
                        action: trigger === 'manual' ? 'manual_run' : 'scheduled_run',
                        actor,
                        total: totalOps,
                        succeeded: succeededOps,
                        failed: failedOps,
                        summary,
                        results: failures.slice(0, 50),
                    });
                }

                // Single batched digest notification to prevent alert storms
                const parts: string[] = [];
                if (resets > 0) parts.push(`重置流量 ${resets} 人`);
                if (disabledExpired > 0) parts.push(`到期停用 ${disabledExpired} 人`);
                if (disabledQuota > 0) parts.push(`超额停用 ${disabledQuota} 人`);
                if (restored > 0) parts.push(`自动恢复 ${restored} 人`);
                if (replayResult.succeeded > 0) parts.push(`离线补偿成功 ${replayResult.succeeded} 项`);
                if (pendingQueued > 0) parts.push(`待补偿入队 ${pendingQueued} 项`);
                d.notificationService.notify({
                    type: 'lifecycle_automation_digest',
                    severity: pendingQueued > 0 || replayResult.failed > 0 ? SEVERITY.WARNING : SEVERITY.INFO,
                    title: '用户生命周期自动化执行摘要',
                    body: parts.join(' · ') || '已完成巡检。',
                    meta: {
                        ...summary,
                        telegramTopics: ['system_status'],
                    },
                    dedupKey: `lifecycle-digest:${summary.runAt.slice(0, 16)}:${resets}:${disabledExpired}:${disabledQuota}:${restored}:${pendingQueued}`,
                });
            }

            return {
                summary,
                evaluation,
                failures,
            };
        } finally {
            this.inFlight = false;
            this._drainQueuedRecoveryReplays();
        }
    }

    getStatus() {
        const d = this._getDeps();
        const cfg = this._getAutomationConfig();
        const pending = d.lifecycleStateStore.listPendingActions();
        const userStates = d.lifecycleStateStore.getAllUserStates();
        const autoSuspendedCount = Object.values(userStates).filter((u: any) => Boolean(u?.autoSuspendedReason)).length;
        return {
            running: this.running,
            inFlight: this.inFlight,
            config: {
                lifecycleEnabled: cfg.lifecycleEnabled !== false,
                lifecycleDryRunOnly: cfg.lifecycleDryRunOnly !== false,
                lifecycleIntervalMinutes: cfg.lifecycleIntervalMinutes || 15,
                lifecycleTimezone: cfg.lifecycleTimezone || 'Asia/Shanghai',
                enableTrafficReset: cfg.enableTrafficReset !== false,
                enableExpiryDisable: cfg.enableExpiryDisable !== false,
                enableQuotaDisable: cfg.enableQuotaDisable !== false,
                enableAutoRestore: cfg.enableAutoRestore !== false,
            },
            autoSuspendedCount,
            pendingCount: pending.length,
            pendingActions: pending,
            lastRunSummary: d.lifecycleStateStore.getLastRunSummary(),
            runHistory: d.lifecycleStateStore.getRunHistory(10),
        };
    }

    start(): void {
        if (this.running) return;
        this.running = true;
        const cfg = this._getAutomationConfig();
        const intervalMin = Math.max(1, Number(cfg.lifecycleIntervalMinutes || 15));
        this.currentIntervalMs = intervalMin * 60 * 1000;

        this.timer = startBackgroundInterval(() => {
            const latestCfg = this._getAutomationConfig();
            if (latestCfg.lifecycleEnabled === false) return;
            const desiredMs = Math.max(1, Number(latestCfg.lifecycleIntervalMinutes || 15)) * 60 * 1000;
            if (desiredMs !== this.currentIntervalMs) {
                this.restart();
                return;
            }
            void this.run({ trigger: 'scheduler' }).catch((error: any) => {
                console.error('[UserLifecycleService] scheduled run failed:', error?.message || error);
            });
        }, this.currentIntervalMs);
    }

    restart(): void {
        this.stop();
        this.start();
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.running = false;
    }

    resetForTests(): void {
        this.stop();
        this.inFlight = false;
        this.pendingRecoveryServerIds.clear();
    }
}

const userLifecycleService = new UserLifecycleService();
export default userLifecycleService;
