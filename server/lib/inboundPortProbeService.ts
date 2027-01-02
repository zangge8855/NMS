import dns from 'dns/promises';
import net from 'net';
import config from '../config.js';
import serverStore from '../store/serverStore.js';
import systemSettingsStore from '../store/systemSettingsStore.js';
import { getServerPanelSnapshots } from './serverPanelSnapshotService.js';
import { isReservedOrPrivateIp, stripIpv6Brackets } from './ipGeoResolver.js';
import { isBlockedInternalHostname } from './ssrfProtection.js';
import notificationService, { SEVERITY } from './notifications.js';

const UDP_OR_NON_TCP_PROTOCOLS = new Set([
    'hysteria',
    'hysteria2',
    'hy2',
    'tuic',
    'wireguard',
    'amneziawg',
    'masque',
    'tun',
    'redirect',
    'tproxy',
    'cloudflared',
]);

const UDP_TRANSPORTS = new Set(['kcp', 'mkcp', 'quic']);

export type ManualFailoverOverride = 'exclude' | 'include';

export interface InboundProbeItem {
    key: string;
    serverId: string;
    serverName: string;
    inboundId: string;
    remark: string;
    protocol: string;
    host: string;
    port: number;
    probeable: boolean;
    skippedReason: string;
    reachable: boolean | null;
    latencyMs: number;
    consecutiveFailures: number;
    excluded: boolean;
    manualOverride: ManualFailoverOverride | null;
    serverHealth: string;
    lastCheckedAt: string | null;
    lastFailedAt: string | null;
    lastError: string;
}

export interface PortProbeSummary {
    totalInbounds: number;
    probeableInbounds: number;
    udpSkippedInbounds: number;
    reachableInbounds: number;
    failedInbounds: number;
    excludedInbounds: number;
    circuitBreakerOpen: boolean;
    circuitBreakerRatio: number;
    failureRatio: number;
    lastRunAt: string | null;
}

export interface InboundPortProbeDeps {
    serverStore?: any;
    systemSettingsStore?: any;
    getServerPanelSnapshots?: typeof getServerPanelSnapshots;
    notificationService?: any;
    tcpProbe?: (host: string, port: number, timeoutMs: number) => Promise<{ ok: boolean; latencyMs: number; error?: string }>;
    now?: () => number;
}

function startBackgroundInterval(fn: () => void, delayMs: number): NodeJS.Timeout {
    const timer = setInterval(fn, delayMs);
    if (typeof timer?.unref === 'function') {
        timer.unref();
    }
    return timer;
}

function extractStreamNetwork(inbound: any): string {
    try {
        const raw = inbound?.streamSettings;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return String(parsed?.network || '').trim().toLowerCase();
    } catch {
        return '';
    }
}

export function isUdpOrNonTcpInbound(inbound: any): { skip: boolean; reason: string } {
    const protocol = String(inbound?.protocol || '').trim().toLowerCase();
    if (!protocol) return { skip: true, reason: 'unknown_protocol' };
    if (UDP_OR_NON_TCP_PROTOCOLS.has(protocol)) {
        return { skip: true, reason: 'udp_protocol' };
    }
    const network = extractStreamNetwork(inbound);
    if (network && UDP_TRANSPORTS.has(network)) {
        return { skip: true, reason: 'udp_transport' };
    }
    const port = Number(inbound?.port || 0);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { skip: true, reason: 'invalid_port' };
    }
    if (inbound?.enable === false) {
        return { skip: true, reason: 'inbound_disabled' };
    }
    return { skip: false, reason: '' };
}

function resolveInboundProbeHost(server: any): string {
    try {
        const urlStr = String(server?.url || '').trim();
        if (!urlStr) return '';
        const normalized = urlStr.includes('://') ? urlStr : `http://${urlStr}`;
        const parsed = new URL(normalized);
        return stripIpv6Brackets(parsed.hostname).trim();
    } catch {
        return '';
    }
}

export function resolveInboundProbeTarget(server: any, inbound: any): { host: string; port: number } {
    const fallbackHost = resolveInboundProbeHost(server);
    const fallbackPort = Number(inbound?.port || 0);
    try {
        const raw = inbound?.streamSettings;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const extList = Array.isArray(parsed?.externalProxy) ? parsed.externalProxy : [];
        const firstExt = extList.find((item: any) => String(item?.dest || '').trim());
        if (firstExt) {
            const extHost = stripIpv6Brackets(String(firstExt.dest || '').trim());
            const extPort = Number(firstExt.port || 0);
            return {
                host: extHost || fallbackHost,
                port: Number.isInteger(extPort) && extPort >= 1 && extPort <= 65535 ? extPort : fallbackPort,
            };
        }
    } catch {
        // Fall back to server host + inbound port
    }
    return { host: fallbackHost, port: fallbackPort };
}

async function defaultTcpProbe(
    host: string,
    port: number,
    timeoutMs: number
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const cleanHost = stripIpv6Brackets(String(host || '').trim());
    if (!cleanHost || !Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, latencyMs: -1, error: 'Invalid target host or port' };
    }

    const candidateAddresses: string[] = [];
    if (!config.servers?.allowPrivateServerUrl) {
        const literalFamily = net.isIP(cleanHost);
        if (literalFamily !== 0) {
            if (isReservedOrPrivateIp(cleanHost)) {
                return { ok: false, latencyMs: -1, error: 'Private IP blocked by SSRF policy' };
            }
            candidateAddresses.push(cleanHost);
        } else {
            if (isBlockedInternalHostname(cleanHost)) {
                return { ok: false, latencyMs: -1, error: 'Internal hostname blocked by SSRF policy' };
            }
            try {
                const records = await dns.lookup(cleanHost, { all: true, verbatim: true });
                if (!Array.isArray(records) || records.length === 0) {
                    return { ok: false, latencyMs: -1, error: 'DNS lookup returned no records' };
                }
                for (const rec of records) {
                    const addr = stripIpv6Brackets(String(rec?.address || '').trim());
                    if (!addr || net.isIP(addr) === 0 || isReservedOrPrivateIp(addr)) {
                        return { ok: false, latencyMs: -1, error: 'Resolved private IP blocked by SSRF policy' };
                    }
                    if (!candidateAddresses.includes(addr)) {
                        candidateAddresses.push(addr);
                    }
                }
            } catch (err: any) {
                return { ok: false, latencyMs: -1, error: err?.message || 'DNS resolution failed' };
            }
        }
    } else {
        candidateAddresses.push(cleanHost);
    }

    const probeSingleAddress = (connectAddress: string, budgetMs: number): Promise<{ ok: boolean; latencyMs: number; error?: string }> => {
        const start = Date.now();
        return new Promise((resolve) => {
            const socket = new net.Socket();
            let settled = false;
            const finish = (ok: boolean, error = '') => {
                if (settled) return;
                settled = true;
                try { socket.destroy(); } catch { /* ignore */ }
                resolve({
                    ok,
                    latencyMs: ok ? Math.max(1, Date.now() - start) : -1,
                    error: ok ? '' : error,
                });
            };

            socket.setTimeout(Math.max(500, budgetMs));
            socket.once('connect', () => finish(true));
            socket.once('timeout', () => finish(false, `TCP connect timed out (${budgetMs}ms)`));
            socket.once('error', (err: any) => finish(false, err?.code || err?.message || 'TCP connect error'));
            try {
                socket.connect(port, connectAddress);
            } catch (err: any) {
                finish(false, err?.message || 'TCP connect failed');
            }
        });
    };

    const totalBudgetMs = Math.max(500, timeoutMs);
    const deadline = Date.now() + totalBudgetMs;
    let lastResult: { ok: boolean; latencyMs: number; error?: string } = { ok: false, latencyMs: -1, error: 'TCP connect failed' };
    for (let i = 0; i < candidateAddresses.length; i += 1) {
        const remaining = deadline - Date.now();
        if (i > 0 && remaining < 250) break;
        const perAttemptTimeout = candidateAddresses.length > 1
            ? Math.max(500, Math.floor(Math.max(remaining, 500) / (candidateAddresses.length - i)))
            : totalBudgetMs;
        lastResult = await probeSingleAddress(candidateAddresses[i], perAttemptTimeout);
        if (lastResult.ok) return lastResult;
    }
    return lastResult;
}

async function runWithConcurrency<T, R>(
    items: T[],
    concurrency: number,
    worker: (item: T) => Promise<R>
): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, items.length)) }, async () => {
        while (cursor < items.length) {
            const idx = cursor;
            cursor += 1;
            results[idx] = await worker(items[idx]);
        }
    });
    await Promise.all(workers);
    return results;
}

export class InboundPortProbeService {
    deps: InboundPortProbeDeps;
    running: boolean;
    inFlight: boolean;
    inFlightPromise: Promise<{ summary: PortProbeSummary; items: InboundProbeItem[] }> | null;
    onStateChanged: (() => void) | null;
    timer: NodeJS.Timeout | null;
    bootTimer: NodeJS.Timeout | null;
    currentIntervalMs: number;
    itemsByKey: Map<string, InboundProbeItem>;
    manualOverrides: Map<string, ManualFailoverOverride>;
    circuitBreakerOpen: boolean;
    lastRunAt: string | null;
    lastFailureRatio: number;

    constructor(deps: InboundPortProbeDeps = {}) {
        this.deps = deps;
        this.running = false;
        this.inFlight = false;
        this.inFlightPromise = null;
        this.onStateChanged = null;
        this.timer = null;
        this.bootTimer = null;
        this.currentIntervalMs = 120 * 1000;
        this.itemsByKey = new Map();
        this.manualOverrides = new Map();
        this.circuitBreakerOpen = false;
        this.lastRunAt = null;
        this.lastFailureRatio = 0;
    }

    setStateChangedListener(listener: (() => void) | null): void {
        this.onStateChanged = listener;
    }

    pruneServer(serverId: string): void {
        const prefix = `${String(serverId || '').trim()}:`;
        if (prefix === ':') return;
        let removed = false;
        for (const key of Array.from(this.itemsByKey.keys())) {
            if (key.startsWith(prefix)) {
                this.itemsByKey.delete(key);
                removed = true;
            }
        }
        for (const key of Array.from(this.manualOverrides.keys())) {
            if (key.startsWith(prefix)) {
                this.manualOverrides.delete(key);
                removed = true;
            }
        }
        if (removed) {
            this.onStateChanged?.();
        }
    }

    _getDeps() {
        return {
            serverStore: this.deps.serverStore || serverStore,
            systemSettingsStore: this.deps.systemSettingsStore || systemSettingsStore,
            getServerPanelSnapshots: this.deps.getServerPanelSnapshots || getServerPanelSnapshots,
            notificationService: this.deps.notificationService || notificationService,
            tcpProbe: this.deps.tcpProbe || defaultTcpProbe,
            now: this.deps.now || (() => Date.now()),
        };
    }

    _getConfig() {
        const { systemSettingsStore: settings } = this._getDeps();
        const automation = typeof settings.getAutomation === 'function'
            ? settings.getAutomation()
            : (settings.getAll?.()?.automation || {});
        return {
            failoverEnabled: automation.failoverEnabled !== false,
            probeIntervalSeconds: Math.max(15, Number(automation.failoverProbeIntervalSeconds || 120)),
            probeTimeoutMs: Math.max(500, Number(automation.failoverProbeTimeoutMs || 3000)),
            failureThreshold: Math.max(1, Number(automation.failoverFailureThreshold || 2)),
            circuitBreakerRatio: Math.max(0.3, Math.min(1, Number(automation.failoverCircuitBreakerRatio || 0.7))),
            hideMaintenanceNodes: automation.failoverHideMaintenanceNodes !== false,
        };
    }

    async probeAll(options: { force?: boolean } = {}): Promise<{ summary: PortProbeSummary; items: InboundProbeItem[] }> {
        if (this.inFlightPromise) {
            if (!options.force) {
                return this.getStatus();
            }
            await this.inFlightPromise.catch(() => {});
        }
        const run = this._runProbeAll();
        this.inFlightPromise = run;
        try {
            return await run;
        } finally {
            if (this.inFlightPromise === run) {
                this.inFlightPromise = null;
            }
        }
    }

    async _runProbeAll(): Promise<{ summary: PortProbeSummary; items: InboundProbeItem[] }> {
        this.inFlight = true;
        try {
            const d = this._getDeps();
            const cfg = this._getConfig();
            const nowIso = new Date(d.now()).toISOString();

            const allServers = d.serverStore.getAll();
            const snapshots = await d.getServerPanelSnapshots({
                servers: allServers,
                includeOnlines: false,
                force: false,
            }).catch(() => []);

            const probeTargets: Array<{
                key: string;
                serverId: string;
                serverName: string;
                inboundId: string;
                remark: string;
                protocol: string;
                host: string;
                port: number;
                probeable: boolean;
                skippedReason: string;
            }> = [];

            for (const snap of (Array.isArray(snapshots) ? snapshots : [])) {
                const server = snap?.server;
                if (!server?.id) continue;
                const serverId = String(server.id).trim();
                const serverName = String(server.name || serverId);
                const inbounds = Array.isArray(snap?.inbounds) ? snap.inbounds : [];

                for (const inbound of inbounds) {
                    const inboundId = String(inbound?.id ?? '').trim();
                    if (!inboundId) continue;
                    const key = `${serverId}:${inboundId}`;
                    const protocol = String(inbound?.protocol || '').trim().toLowerCase();
                    const { host, port } = resolveInboundProbeTarget(server, inbound);
                    const remark = String(inbound?.remark || inbound?.tag || `${protocol}:${port}`).trim();
                    const skipCheck = isUdpOrNonTcpInbound({ ...inbound, port });

                    if (skipCheck.skip) {
                        probeTargets.push({
                            key,
                            serverId,
                            serverName,
                            inboundId,
                            remark,
                            protocol,
                            host,
                            port,
                            probeable: false,
                            skippedReason: skipCheck.reason,
                        });
                    } else if (!host) {
                        probeTargets.push({
                            key,
                            serverId,
                            serverName,
                            inboundId,
                            remark,
                            protocol,
                            host: '',
                            port,
                            probeable: false,
                            skippedReason: 'missing_host',
                        });
                    } else {
                        probeTargets.push({
                            key,
                            serverId,
                            serverName,
                            inboundId,
                            remark,
                            protocol,
                            host,
                            port,
                            probeable: true,
                            skippedReason: '',
                        });
                    }
                }
            }

            // Deduplicate TCP probes by host:port within one round
            const probeableTargets = probeTargets.filter((t) => t.probeable);
            const uniqueEndpoints = Array.from(new Set(probeableTargets.map((t) => `${t.host}:${t.port}`)));
            const endpointResults = new Map<string, { ok: boolean; latencyMs: number; error?: string }>();

            await runWithConcurrency(uniqueEndpoints, 8, async (endpoint) => {
                const lastColon = endpoint.lastIndexOf(':');
                const host = endpoint.slice(0, lastColon);
                const port = Number(endpoint.slice(lastColon + 1));
                const res = await d.tcpProbe(host, port, cfg.probeTimeoutMs);
                endpointResults.set(endpoint, res);
            });

            // Evaluate global circuit breaker BEFORE mutating consecutiveFailures / exclusions
            let failedThisRound = 0;
            for (const target of probeableTargets) {
                const res = endpointResults.get(`${target.host}:${target.port}`);
                if (!res?.ok) failedThisRound += 1;
            }
            const failureRatio = probeableTargets.length > 0 ? failedThisRound / probeableTargets.length : 0;
            const prevCircuitOpen = this.circuitBreakerOpen;
            // Cover both small clusters (1-2 ports: trip on 100% failure so NMS egress outage never
            // wipes all nodes) and larger clusters (>= threshold using inclusive >= comparison).
            const nextCircuitOpen = (probeableTargets.length >= 2 && failureRatio >= cfg.circuitBreakerRatio)
                || (probeableTargets.length === 1 && failureRatio >= 1);
            this.circuitBreakerOpen = nextCircuitOpen;
            this.lastFailureRatio = Number(failureRatio.toFixed(3));
            this.lastRunAt = nowIso;

            const serverById = new Map<string, any>(allServers.map((s: any) => [String(s.id), s]));
            const nextMap = new Map<string, InboundProbeItem>();
            const newlyExcluded: InboundProbeItem[] = [];
            const newlyRecovered: InboundProbeItem[] = [];

            for (const target of probeTargets) {
                const prev = this.itemsByKey.get(target.key);
                const manualOverride = this.manualOverrides.get(target.key) || null;
                const parentServer = serverById.get(target.serverId);
                const serverHealth = String(parentServer?.health || 'healthy').trim().toLowerCase() || 'healthy';

                if (!target.probeable) {
                    const isUdp = target.skippedReason === 'udp_protocol' || target.skippedReason === 'udp_transport';
                    // UDP/QUIC inbounds track parent node health + manual override (no active packet probing).
                    const udpNodeUnhealthy = isUdp && (serverHealth === 'unreachable' || serverHealth === 'maintenance');
                    const excluded = manualOverride === 'exclude'
                        ? true
                        : (manualOverride === 'include' ? false : udpNodeUnhealthy);
                    nextMap.set(target.key, {
                        ...target,
                        reachable: isUdp ? !udpNodeUnhealthy : null,
                        latencyMs: -1,
                        consecutiveFailures: 0,
                        excluded,
                        manualOverride,
                        serverHealth,
                        lastCheckedAt: nowIso,
                        lastFailedAt: prev?.lastFailedAt || null,
                        lastError: udpNodeUnhealthy ? `Node status: ${serverHealth}` : '',
                    });
                    continue;
                }

                const res = endpointResults.get(`${target.host}:${target.port}`) || { ok: false, latencyMs: -1, error: 'Probe missing' };
                const nextLastFailedAt = res.ok ? (prev?.lastFailedAt || null) : nowIso;

                if (nextCircuitOpen) {
                    // Circuit breaker tripped: freeze consecutive failure counters and NEVER auto-exclude ports
                    const excluded = manualOverride === 'exclude';
                    nextMap.set(target.key, {
                        ...target,
                        reachable: res.ok,
                        latencyMs: res.latencyMs,
                        consecutiveFailures: prev?.consecutiveFailures || 0,
                        excluded,
                        manualOverride,
                        serverHealth,
                        lastCheckedAt: nowIso,
                        lastFailedAt: nextLastFailedAt,
                        lastError: res.ok ? '' : String(res.error || 'TCP probe failed'),
                    });
                    continue;
                }

                const consecutiveFailures = res.ok ? 0 : (Number(prev?.consecutiveFailures || 0) + 1);
                const autoExcluded = !res.ok && consecutiveFailures >= cfg.failureThreshold;
                const excluded = manualOverride === 'exclude'
                    ? true
                    : (manualOverride === 'include' ? false : autoExcluded);
                const item: InboundProbeItem = {
                    ...target,
                    reachable: res.ok,
                    latencyMs: res.latencyMs,
                    consecutiveFailures,
                    excluded,
                    manualOverride,
                    serverHealth,
                    lastCheckedAt: nowIso,
                    lastFailedAt: nextLastFailedAt,
                    lastError: res.ok ? '' : String(res.error || 'TCP probe failed'),
                };
                nextMap.set(target.key, item);

                if (excluded && !prev?.excluded) {
                    newlyExcluded.push(item);
                } else if (!excluded && prev?.excluded) {
                    newlyRecovered.push(item);
                }
            }

            this.itemsByKey = nextMap;
            if (nextCircuitOpen !== prevCircuitOpen || newlyExcluded.length > 0 || newlyRecovered.length > 0) {
                this.onStateChanged?.();
            }

            // Emit aggregated / deduplicated failover alerts
            if (nextCircuitOpen && !prevCircuitOpen) {
                d.notificationService.notify({
                    type: 'subscription_failover_circuit_breaker',
                    severity: SEVERITY.WARNING,
                    title: '订阅端口容灾已触发全局熔断保护',
                    body: `本轮探测 ${failedThisRound}/${probeableTargets.length}（${Math.round(failureRatio * 100)}%）入站端口异常，疑似 NMS 本机出口或 DNS 抖动。已暂停自动摘除以防止推送空订阅。`,
                    meta: {
                        failedThisRound,
                        probeableCount: probeableTargets.length,
                        failureRatio: this.lastFailureRatio,
                        telegramTopics: ['system_status', 'emergency_alert'],
                    },
                    dedupKey: 'failover-circuit-breaker-open',
                });
            } else if (!nextCircuitOpen && prevCircuitOpen) {
                d.notificationService.notify({
                    type: 'subscription_failover_circuit_breaker_recovered',
                    severity: SEVERITY.INFO,
                    title: '订阅端口容灾全局熔断已解除',
                    body: `网络探测恢复正常（当前异常率 ${Math.round(failureRatio * 100)}%），端口级智能容灾已恢复工作。`,
                    meta: { failureRatio: this.lastFailureRatio, telegramTopics: ['system_status'] },
                    dedupKey: 'failover-circuit-breaker-closed',
                });
            }

            if (newlyExcluded.length > 0) {
                const labels = newlyExcluded.slice(0, 5).map((i) => `${i.serverName}:${i.port}`).join('、');
                d.notificationService.notify({
                    type: 'subscription_failover_excluded',
                    severity: SEVERITY.WARNING,
                    title: `已从用户订阅自动摘除 ${newlyExcluded.length} 个异常入站端口`,
                    body: `连续探测失败达到阈值（${cfg.failureThreshold} 次）：${labels}${newlyExcluded.length > 5 ? ' 等' : ''}。端口恢复后将自动加回订阅。`,
                    meta: {
                        excludedKeys: newlyExcluded.map((i) => i.key),
                        telegramTopics: ['system_status'],
                    },
                    dedupKey: `failover-excluded:${newlyExcluded.map((i) => i.key).sort().join(',')}`,
                });
            }

            if (newlyRecovered.length > 0) {
                const labels = newlyRecovered.slice(0, 5).map((i) => `${i.serverName}:${i.port}`).join('、');
                d.notificationService.notify({
                    type: 'subscription_failover_recovered',
                    severity: SEVERITY.INFO,
                    title: `${newlyRecovered.length} 个入站端口恢复并已自动重新加入订阅`,
                    body: `端口探测恢复正常：${labels}${newlyRecovered.length > 5 ? ' 等' : ''}。`,
                    meta: {
                        recoveredKeys: newlyRecovered.map((i) => i.key),
                        telegramTopics: ['system_status'],
                    },
                    dedupKey: `failover-recovered:${newlyRecovered.map((i) => i.key).sort().join(',')}`,
                });
            }

            return this.getStatus();
        } finally {
            this.inFlight = false;
        }
    }

    isInboundExcluded(serverId: string, inboundId: string | number): boolean {
        const cfg = this._getConfig();
        const key = `${String(serverId || '').trim()}:${String(inboundId ?? '').trim()}`;
        const manual = this.manualOverrides.get(key);
        if (manual === 'exclude') return true;
        if (manual === 'include') return false;
        if (!cfg.failoverEnabled || this.circuitBreakerOpen) return false;
        return this.itemsByKey.get(key)?.excluded === true;
    }

    getExcludedInboundKeys(): Set<string> {
        const cfg = this._getConfig();
        const set = new Set<string>();
        for (const [key, mode] of this.manualOverrides.entries()) {
            if (mode === 'exclude') set.add(key);
        }
        if (!cfg.failoverEnabled || this.circuitBreakerOpen) return set;
        for (const item of this.itemsByKey.values()) {
            const manual = this.manualOverrides.get(item.key);
            if (manual === 'include') continue;
            if (item.excluded) set.add(item.key);
        }
        return set;
    }

    isCircuitBreakerOpen(): boolean {
        return this.circuitBreakerOpen === true;
    }

    setManualOverride(serverId: string, inboundId: string | number, mode: ManualFailoverOverride | null): InboundProbeItem | null {
        const key = `${String(serverId || '').trim()}:${String(inboundId ?? '').trim()}`;
        if (!key || key === ':') return null;
        if (mode === 'exclude' || mode === 'include') {
            this.manualOverrides.set(key, mode);
        } else {
            this.manualOverrides.delete(key);
        }
        const existing = this.itemsByKey.get(key);
        if (existing) {
            const cfg = this._getConfig();
            const isUdp = existing.skippedReason === 'udp_protocol' || existing.skippedReason === 'udp_transport';
            const autoExcluded = existing.probeable
                ? (!this.circuitBreakerOpen && existing.reachable === false && existing.consecutiveFailures >= cfg.failureThreshold)
                : (isUdp && (existing.serverHealth === 'unreachable' || existing.serverHealth === 'maintenance'));
            const nextExcluded = mode === 'exclude' ? true : (mode === 'include' ? false : autoExcluded);
            const updated: InboundProbeItem = {
                ...existing,
                manualOverride: mode || null,
                excluded: nextExcluded,
            };
            this.itemsByKey.set(key, updated);
            this.onStateChanged?.();
            return updated;
        }
        this.onStateChanged?.();
        return null;
    }

    async probeSingleInbound(serverId: string, inboundId: string | number): Promise<InboundProbeItem | null> {
        const d = this._getDeps();
        const cfg = this._getConfig();
        const key = `${String(serverId || '').trim()}:${String(inboundId ?? '').trim()}`;
        const existing = this.itemsByKey.get(key);
        if (!existing) {
            await this.probeAll({ force: true });
            return this.itemsByKey.get(key) || null;
        }
        const nowIso = new Date(d.now()).toISOString();
        if (!existing.probeable || !existing.host) {
            return existing;
        }
        const res = await d.tcpProbe(existing.host, existing.port, cfg.probeTimeoutMs);
        const manualOverride = this.manualOverrides.get(key) || null;
        const consecutiveFailures = res.ok ? 0 : (Number(existing.consecutiveFailures || 0) + 1);
        const autoExcluded = !this.circuitBreakerOpen && !res.ok && consecutiveFailures >= cfg.failureThreshold;
        const excluded = manualOverride === 'exclude'
            ? true
            : (manualOverride === 'include' ? false : autoExcluded);
        const updated: InboundProbeItem = {
            ...existing,
            reachable: res.ok,
            latencyMs: res.latencyMs,
            consecutiveFailures,
            excluded,
            manualOverride,
            lastCheckedAt: nowIso,
            lastFailedAt: res.ok ? existing.lastFailedAt : nowIso,
            lastError: res.ok ? '' : String(res.error || 'TCP probe failed'),
        };
        this.itemsByKey.set(key, updated);
        this.onStateChanged?.();
        return updated;
    }

    getStatus(): { summary: PortProbeSummary; items: InboundProbeItem[]; config: any } {
        const cfg = this._getConfig();
        const items = Array.from(this.itemsByKey.values()).map((item) => (
            cfg.failoverEnabled ? item : { ...item, excluded: false }
        ));
        const probeable = items.filter((i) => i.probeable);
        const udpSkipped = items.filter((i) => i.skippedReason === 'udp_protocol' || i.skippedReason === 'udp_transport');
        const reachable = probeable.filter((i) => i.reachable === true);
        const failed = probeable.filter((i) => i.reachable === false);
        const excluded = cfg.failoverEnabled
            ? items.filter((i) => i.excluded && !this.circuitBreakerOpen)
            : [];

        return {
            config: cfg,
            summary: {
                totalInbounds: items.length,
                probeableInbounds: probeable.length,
                udpSkippedInbounds: udpSkipped.length,
                reachableInbounds: reachable.length,
                failedInbounds: failed.length,
                excludedInbounds: excluded.length,
                circuitBreakerOpen: this.circuitBreakerOpen,
                circuitBreakerRatio: cfg.circuitBreakerRatio,
                failureRatio: this.lastFailureRatio,
                lastRunAt: this.lastRunAt,
            },
            items,
        };
    }

    start(): void {
        if (this.running) return;
        this.running = true;
        const cfg = this._getConfig();
        this.currentIntervalMs = cfg.probeIntervalSeconds * 1000;

        // Run an initial warm probe shortly after boot without blocking startup
        if (this.bootTimer) {
            clearTimeout(this.bootTimer);
            this.bootTimer = null;
        }
        this.bootTimer = setTimeout(() => {
            this.bootTimer = null;
            if (!this.running) return;
            const latestCfg = this._getConfig();
            if (latestCfg.failoverEnabled) {
                void this.probeAll().catch(() => {});
            }
        }, 8000);
        if (typeof this.bootTimer?.unref === 'function') this.bootTimer.unref();

        this.timer = startBackgroundInterval(() => {
            const latestCfg = this._getConfig();
            if (!latestCfg.failoverEnabled) return;
            const desiredMs = latestCfg.probeIntervalSeconds * 1000;
            if (desiredMs !== this.currentIntervalMs) {
                this.restart();
                return;
            }
            void this.probeAll().catch((err: any) => {
                console.error('[InboundPortProbeService] probe failed:', err?.message || err);
            });
        }, this.currentIntervalMs);
    }

    restart(): void {
        this.stop();
        this.start();
    }

    stop(): void {
        if (this.bootTimer) {
            clearTimeout(this.bootTimer);
            this.bootTimer = null;
        }
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.running = false;
    }

    resetForTests(): void {
        this.stop();
        this.inFlight = false;
        this.itemsByKey.clear();
        this.manualOverrides.clear();
        this.circuitBreakerOpen = false;
        this.lastRunAt = null;
        this.lastFailureRatio = 0;
    }
}

const inboundPortProbeService = new InboundPortProbeService();
export default inboundPortProbeService;
