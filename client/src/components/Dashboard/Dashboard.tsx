import React, { Suspense, lazy, useId, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useServer } from '../../contexts/ServerContext';
import api from '../../api/client';
import Header from '../Layout/Header';
import { formatBytes, formatUptime } from '../../utils/format';
import useWebSocket, { type WebSocketStatus } from '../../hooks/useWebSocket';
import { useAuth } from '../../contexts/AuthContext';
import toast from 'react-hot-toast';
import {
    HiOutlineCpuChip,
    HiOutlineCircleStack,
    HiOutlineArrowsUpDown,
    HiOutlineChartBarSquare,
    HiOutlineClock,
    HiOutlineUsers,
    HiOutlineSignal,
    HiOutlineArrowPath,
    HiOutlineServerStack,
    HiOutlineCloud,
    HiOutlineArrowRight,
    HiOutlineAdjustmentsHorizontal,
    HiOutlineArrowDownTray,
    HiOutlinePauseCircle,
    HiOutlinePlayCircle,
} from 'react-icons/hi2';
import NodeHealthGrid from './NodeHealthGrid';
import useAnimatedCounter from '../../hooks/useAnimatedCounter';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '../../contexts/LanguageContext';
import { getOpsUiCopy, type OpsUiCopy } from '../../i18n/opsUiCopy';
import EmptyState from '../UI/EmptyState';
import SectionHeader from '../UI/SectionHeader';
import useMediaQuery from '../../hooks/useMediaQuery';
import { readSessionSnapshot, SESSION_SNAPSHOT_EVENT, writeSessionSnapshot } from '../../utils/sessionSnapshot';
import { lazyWithRetry } from '../../utils/lazyWithRetry';

const CpuHistoryChart = lazyWithRetry(() => import('./CpuHistoryChart'), 'CpuHistoryChart');

const AUTO_REFRESH_INTERVAL = 30_000;
const GLOBAL_WS_GRACE_MS = 150;
const MAX_SINGLE_ONLINE_ROWS = 10000;
const MAX_GLOBAL_ONLINE_ROWS = 10000;
const MAX_NODE_TREND_POINTS = 12;
const DASHBOARD_SNAPSHOT_KEY = 'dashboard_global_v1';
const DASHBOARD_SNAPSHOT_TTL_MS = 90_000;
const DASHBOARD_SECTIONS_STORAGE_PREFIX = 'nms_dashboard_sections_v1';

export type DashboardSectionKey = 'kpis' | 'trafficWindows' | 'systemTrends' | 'nodeHealth' | 'onlineSessions';
export type DashboardSectionVisibility = Record<DashboardSectionKey, boolean>;

const DASHBOARD_SECTION_KEYS: DashboardSectionKey[] = [
    'kpis',
    'trafficWindows',
    'systemTrends',
    'nodeHealth',
    'onlineSessions',
];

const DEFAULT_DASHBOARD_SECTIONS: DashboardSectionVisibility = {
    kpis: true,
    trafficWindows: true,
    systemTrends: true,
    nodeHealth: true,
    onlineSessions: true,
};

function getDashboardSectionsStorageKey(username?: string | null): string {
    const normalized = String(username || '').trim() || 'default';
    return `${DASHBOARD_SECTIONS_STORAGE_PREFIX}:${normalized}`;
}

function readDashboardSections(storageKey: string): DashboardSectionVisibility {
    try {
        const raw = localStorage.getItem(storageKey);
        if (!raw) return { ...DEFAULT_DASHBOARD_SECTIONS };
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_DASHBOARD_SECTIONS };
        return {
            kpis: parsed.kpis !== false,
            trafficWindows: parsed.trafficWindows !== false,
            systemTrends: parsed.systemTrends !== false,
            nodeHealth: parsed.nodeHealth !== false,
            onlineSessions: parsed.onlineSessions !== false,
        };
    } catch {
        return { ...DEFAULT_DASHBOARD_SECTIONS };
    }
}

function writeDashboardSections(storageKey: string, sections: DashboardSectionVisibility): void {
    try {
        localStorage.setItem(storageKey, JSON.stringify(sections));
    } catch {
        // Ignore storage quota or restricted context errors
    }
}

function escapeCsvCell(value: unknown): string {
    const raw = value === null || value === undefined ? '' : String(value);
    const neutralized = /^[=+\-@\t\r]/.test(raw) && !/^-?\d+(\.\d+)?$/.test(raw)
        ? `'${raw}`
        : raw;
    if (/[",\r\n]/.test(neutralized)) {
        return `"${neutralized.replace(/"/g, '""')}"`;
    }
    return neutralized;
}

function summarizeClusterSystemTrends(
    serverStatuses: Record<string, any> = {},
    serverTrendHistory: Record<string, any[]> = {},
) {
    const entries = Object.values(serverStatuses || {});
    const onlineEntries = entries.filter((item) => item?.online === true);
    const cpuValues = onlineEntries
        .map((item) => Number(item?.status?.cpu))
        .filter((value) => Number.isFinite(value));
    const memValues = onlineEntries
        .map((item) => {
            const mem = item?.status?.mem;
            const total = Number(mem?.total || 0);
            if (!(total > 0)) return NaN;
            return (Number(mem?.current || 0) / total) * 100;
        })
        .filter((value) => Number.isFinite(value));

    const histories = Object.values(serverTrendHistory || {}).filter((list) => Array.isArray(list) && list.length > 0);
    const maxLen = histories.reduce((max, list) => Math.max(max, list.length), 0);
    const cpuSparkline: number[] = [];
    for (let idx = 0; idx < maxLen; idx += 1) {
        const samplesAtIdx = histories
            .map((list) => list[list.length - maxLen + idx])
            .filter((sample) => sample && sample.online !== false && Number.isFinite(Number(sample.cpu)));
        if (samplesAtIdx.length > 0) {
            const avg = samplesAtIdx.reduce((sum, s) => sum + Number(s.cpu), 0) / samplesAtIdx.length;
            cpuSparkline.push(Number(avg.toFixed(1)));
        }
    }

    return {
        avgCpu: cpuValues.length > 0 ? cpuValues.reduce((sum, v) => sum + v, 0) / cpuValues.length : null,
        avgMem: memValues.length > 0 ? memValues.reduce((sum, v) => sum + v, 0) / memValues.length : null,
        cpuSparkline,
    };
}
const INITIAL_GLOBAL_STATS = {
    totalUp: 0,
    totalDown: 0,
    totalOnline: 0,
    totalInbounds: 0,
    activeInbounds: 0,
    serverCount: 0,
    onlineServers: 0,
};
const INITIAL_TRAFFIC_WINDOW_TOTAL = {
    totalUp: 0,
    totalDown: 0,
    ready: false,
    attributionComplete: true,
    unattributedUp: 0,
    unattributedDown: 0,
    unattributedTotal: 0,
};
const EMPTY_THROUGHPUT_SUMMARY = {
    up: 0,
    down: 0,
    total: 0,
    ready: false,
};

function buildInitialTrafficWindowTotals({ ready = false }: any = {}) {
    return {
        day: { ...INITIAL_TRAFFIC_WINDOW_TOTAL, ready },
        week: { ...INITIAL_TRAFFIC_WINDOW_TOTAL, ready },
        month: { ...INITIAL_TRAFFIC_WINDOW_TOTAL, ready },
    };
}

function normalizeGlobalStatsSnapshot(stats: any = {}) {
    return {
        totalUp: Number(stats?.totalUp || 0),
        totalDown: Number(stats?.totalDown || 0),
        totalOnline: Number(stats?.totalOnline || 0),
        totalInbounds: Number(stats?.totalInbounds || 0),
        activeInbounds: Number(stats?.activeInbounds || 0),
        serverCount: Number(stats?.serverCount || 0),
        onlineServers: Number(stats?.onlineServers || 0),
    };
}

function finiteNumberOrFallback(value: any, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeStoredTrafficWindowTotals(windows: any = {}) {
    const normalizeWindow = (key: any) => {
        const unattributedUp = Number(windows?.[key]?.unattributedUp || 0);
        const unattributedDown = Number(windows?.[key]?.unattributedDown || 0);
        const unattributedTotal = Number.isFinite(Number(windows?.[key]?.unattributedTotal))
            ? Number(windows?.[key]?.unattributedTotal)
            : (unattributedUp + unattributedDown);
        return {
            totalUp: Number(windows?.[key]?.totalUp || 0),
            totalDown: Number(windows?.[key]?.totalDown || 0),
            ready: windows?.[key]?.ready === true,
            attributionComplete: windows?.[key]?.attributionComplete !== false,
            unattributedUp,
            unattributedDown,
            unattributedTotal,
        };
    };
    return {
        day: normalizeWindow('day'),
        week: normalizeWindow('week'),
        month: normalizeWindow('month'),
    };
}

function normalizeThroughputSummary(summary = null) {
    if (!summary || typeof summary !== 'object') return { ...EMPTY_THROUGHPUT_SUMMARY };
    const up = Number(summary?.upPerSecond ?? summary?.up ?? 0);
    const down = Number(summary?.downPerSecond ?? summary?.down ?? 0);
    const total = Number(summary?.totalPerSecond ?? summary?.total ?? (up + down));
    return {
        up: Number.isFinite(up) ? up : 0,
        down: Number.isFinite(down) ? down : 0,
        total: Number.isFinite(total) ? total : 0,
        ready: summary?.ready === true,
    };
}

function normalizeManagedOnlineCount(value, fallback = null) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizeGlobalOnlineUsers(items: any = []): any[] {
    if (!Array.isArray(items)) return [];
    return items.map((item) => ({
        ...item,
        nodeLabels: Array.isArray(item?.nodeLabels) ? item.nodeLabels : [],
    }));
}

function readDashboardBootstrapSnapshot() {
    const snapshot = readSessionSnapshot(DASHBOARD_SNAPSHOT_KEY, {
        maxAgeMs: DASHBOARD_SNAPSHOT_TTL_MS,
        fallback: null,
    });
    if (!snapshot || typeof snapshot !== 'object') return null;

    const serverStatuses = snapshot?.serverStatuses && typeof snapshot.serverStatuses === 'object'
        ? snapshot.serverStatuses
        : {};
    const globalStats = normalizeGlobalStatsSnapshot(snapshot?.globalStats || {});
    const globalAccountSummary = {
        totalUsers: Number(snapshot?.globalAccountSummary?.totalUsers || 0),
        pendingUsers: Number(snapshot?.globalAccountSummary?.pendingUsers || 0),
    };
    const globalOnlineUsers = normalizeGlobalOnlineUsers(snapshot?.globalOnlineUsers);
    const fallbackManagedOnlineCount = snapshot?.globalPresenceReady === true
        ? normalizeManagedOnlineCount(globalStats.totalOnline, globalOnlineUsers.length)
        : null;
    const globalManagedOnlineCount = normalizeManagedOnlineCount(
        snapshot?.globalManagedOnlineCount,
        fallbackManagedOnlineCount
    );
    const globalOnlineSessionCount = Number(snapshot?.globalOnlineSessionCount || 0);
    const throughputSummary = normalizeThroughputSummary(snapshot?.throughputSummary || null);
    const trafficWindowTotals = normalizeStoredTrafficWindowTotals(snapshot?.trafficWindowTotals || {});
    const hasRenderableData = (
        Object.keys(serverStatuses).length > 0
        || globalStats.serverCount > 0
        || globalAccountSummary.totalUsers > 0
        || globalManagedOnlineCount !== null
        || throughputSummary.ready === true
        || Object.values(trafficWindowTotals).some((window) => window?.ready === true)
    );

    return {
        serverStatuses,
        globalStats,
        globalAccountSummary,
        globalOnlineUsers,
        globalManagedOnlineCount,
        globalOnlineSessionCount,
        throughputSummary,
        trafficWindowTotals,
        globalPresenceReady: snapshot?.globalPresenceReady === true && Array.isArray(snapshot?.globalOnlineUsers),
        hasRenderableData,
        issuedAt: String(snapshot?.issuedAt || '').trim(),
    };
}

function toSnapshotIssuedAtMs(value) {
    const timestamp = new Date(String(value || '').trim()).getTime();
    return Number.isFinite(timestamp) ? timestamp : 0;
}

function buildDashboardSnapshotServerStatuses(serverStatuses: any = {}) {
    return Object.entries(serverStatuses || {}).reduce((acc: any, [serverId, serverData]: [string, any]) => {
        acc[serverId] = {
            serverId: serverData?.serverId || serverId,
            name: serverData?.name || '',
            online: serverData?.online === true,
            error: serverData?.error || '',
            inboundCount: Number(serverData?.inboundCount || 0),
            activeInbounds: Number(serverData?.activeInbounds || 0),
            managedOnlineCount: Number(serverData?.managedOnlineCount || 0),
            onlineCount: Number(serverData?.onlineCount || 0),
            onlineSessionCount: Number(serverData?.onlineSessionCount || 0),
            managedTrafficTotal: Number(serverData?.managedTrafficTotal || 0),
            managedTrafficReady: serverData?.managedTrafficReady === true,
            nodeRemarks: Array.isArray(serverData?.nodeRemarks) ? serverData.nodeRemarks : [],
            nodeRemarkPreview: Array.isArray(serverData?.nodeRemarkPreview) ? serverData.nodeRemarkPreview : [],
            nodeRemarkCount: Number(serverData?.nodeRemarkCount || 0),
            status: serverData?.status && typeof serverData.status === 'object'
                ? serverData.status
                : null,
        };
        return acc;
    }, {});
}

function normalizeTrafficWindowPayload(windows: any = {}) {
    const readWindow = (...keys: any[]) => {
        const payload = keys
            .map((key) => windows?.[key])
            .find(Boolean) || {};
        const totals = payload?.managedTotals || payload?.totals || payload;
        const unattributedTotals = payload?.unattributedTotals || {};
        const sampleCount = Number(payload?.sampleCount || 0);
        const unattributedUp = Number(unattributedTotals?.upBytes || 0);
        const unattributedDown = Number(unattributedTotals?.downBytes || 0);
        const unattributedTotal = Number(unattributedTotals?.totalBytes || 0);
        return {
            totalUp: Number(totals?.upBytes || 0),
            totalDown: Number(totals?.downBytes || 0),
            ready: payload?.ready === true || payload?.baselineReady === true || sampleCount > 0,
            attributionComplete: payload?.attributionComplete !== false
                && payload?.userLevelSupported !== false
                && unattributedTotal <= 0,
            unattributedUp,
            unattributedDown,
            unattributedTotal,
        };
    };

    return {
        day: readWindow('day', 'today'),
        week: readWindow('week', '7'),
        month: readWindow('month', '30'),
    };
}

function buildTrafficWindowSubtitle(window: any = {}, t: any) {
    if (window?.ready !== true) {
        return t('pages.dashboardCommon.trafficPending');
    }

    return t('pages.dashboardCommon.trafficSplit', {
        up: formatBytes(window?.totalUp || 0),
        down: formatBytes(window?.totalDown || 0),
    });
}

const DASHBOARD_ACCENT = {
    primary: { tone: 'primary' },
    info: { tone: 'info' },
    warning: { tone: 'warning' },
    success: { tone: 'success' },
};

function buildSparklinePath(points = [], width = 180, height = 38, domain = null) {
    const values = points
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value));
    if (values.length < 2) return null;

    const min = Array.isArray(domain) && Number.isFinite(domain[0]) ? domain[0] : Math.min(...values);
    const max = Array.isArray(domain) && Number.isFinite(domain[1]) ? domain[1] : Math.max(...values);
    const range = Math.max(1, max - min);
    const step = width / Math.max(1, values.length - 1);
    const coordinates = values.map((value, index) => {
        const x = index * step;
        const y = height - (((value - min) / range) * height);
        return `${x},${Math.max(0, Math.min(height, y))}`;
    });

    return {
        polyline: coordinates.join(' '),
        last: coordinates[coordinates.length - 1]?.split(',').map(Number) || [0, height],
    };
}

function StatSparkline({ points = [], domain = null }) {
    const path = buildSparklinePath(points, 180, 38, domain);
    if (!path) return null;

    return (
        <div className="dashboard-stat-card-sparkline" aria-hidden="true">
            <svg viewBox="0 0 180 38" preserveAspectRatio="none">
                <polyline className="dashboard-stat-card-sparkline-line" points={path.polyline} />
                <circle className="dashboard-stat-card-sparkline-end" cx={path.last[0]} cy={path.last[1]} r="2.8" />
            </svg>
        </div>
    );
}

// "35.03 GB" -> figure plus a smaller unit, so the number carries the weight.
function renderFigure(value) {
    if (typeof value !== 'string') return value;
    const match = value.match(/^(.*\d)\s+([A-Za-z]{1,4}(?:\/s)?)$/);
    if (!match) return value;
    return (
        <>
            {match[1]}
            <span className="dashboard-stat-card-unit"> {match[2]}</span>
        </>
    );
}

function StatCard({ card, loading }) {
    const clickable = typeof card.onClick === 'function';
    const animatedValue = useAnimatedCounter(card.animateValue ?? 0);
    const hasHead = Boolean(card.label || card.kicker);
    const renderedValue = loading
        ? null
        : card.animateValue !== undefined
            ? (
                card.renderAnimatedValue
                    ? card.renderAnimatedValue(animatedValue)
                    : `${animatedValue}${card.animateSuffix || ''}`
            )
            : card.value;
    const renderedValueTitle = typeof renderedValue === 'string' || typeof renderedValue === 'number'
        ? String(renderedValue)
        : undefined;
    const handleKeyDown = (event) => {
        if (!clickable) return;
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            card.onClick();
        }
    };

    const hasUpDown = Number.isFinite(card.upBytes) && Number.isFinite(card.downBytes) && (card.upBytes + card.downBytes) > 0;
    const upShare = hasUpDown ? Math.max(4, Math.min(96, Math.round((card.upBytes / (card.upBytes + card.downBytes)) * 100))) : 0;

    if (clickable) {
        return (
            <div
                className="card dashboard-stat-card clickable"
                data-tone={card.tone || 'neutral'}
                onClick={card.onClick}
                onKeyDown={handleKeyDown}
                role="button"
                tabIndex={0}
            >
                {hasHead && (
                    <div className="dashboard-stat-card-head">
                        <div className="dashboard-stat-card-copy">
                            {card.label && <span className="dashboard-stat-card-label">{card.label}</span>}
                            {card.kicker && <span className="dashboard-stat-card-kicker">{card.kicker}</span>}
                        </div>
                    </div>
                )}
                <div className="dashboard-stat-card-body">
                    <div className="dashboard-stat-card-primary">
                        <div className="card-value dashboard-stat-card-value" title={renderedValueTitle}>
                            {loading ? (
                                <div
                                    className="skeleton dashboard-stat-card-skeleton mt-1"
                                    style={{ width: card.skeletonWidth || 'clamp(7.5rem, 44%, 11rem)', height: '2.35rem' }}
                                />
                            ) : (
                                renderedValue
                            )}
                        </div>
                        {card.delta ? (
                            <span className="dashboard-stat-card-delta" data-tone={card.deltaTone || card.tone || 'neutral'}>
                                {card.delta}
                            </span>
                        ) : null}
                    </div>
                    {hasUpDown && !loading ? (
                        <div className="dashboard-stat-card-split" aria-label={card.sub}>
                            <div className="dashboard-stat-card-split-bar">
                                <span className="dashboard-stat-card-split-up" style={{ width: `${upShare}%` }} />
                                <span className="dashboard-stat-card-split-down" style={{ width: `${100 - upShare}%` }} />
                            </div>
                        </div>
                    ) : null}
                    {card.sub ? <div className="card-subtitle dashboard-stat-card-sub" title={card.sub}>{card.sub}</div> : null}
                </div>
            </div>
        );
    }

    return (
        <div
            className="card dashboard-stat-card"
            data-tone={card.tone || 'neutral'}
        >
            {hasHead && (
                <div className="dashboard-stat-card-head">
                    <div className="dashboard-stat-card-copy">
                        {card.label && <span className="dashboard-stat-card-label">{card.label}</span>}
                        {card.kicker && <span className="dashboard-stat-card-kicker">{card.kicker}</span>}
                    </div>
                </div>
            )}
            <div className="dashboard-stat-card-body">
                <div className="dashboard-stat-card-primary">
                    <div className="card-value dashboard-stat-card-value" title={renderedValueTitle}>
                        {loading ? (
                            <div
                                className="skeleton dashboard-stat-card-skeleton mt-1"
                                style={{ width: card.skeletonWidth || 'clamp(7.5rem, 44%, 11rem)', height: '2.35rem' }}
                            />
                        ) : (
                            <span className="dashboard-stat-card-value-text">{renderFigure(renderedValue)}</span>
                        )}
                    </div>
                    {Array.isArray(card.sparkline) && card.sparkline.length > 1 && (
                        <StatSparkline points={card.sparkline} domain={card.sparklineDomain} />
                    )}
                </div>
                {hasUpDown && (
                    <div className="dashboard-traffic-split-bar" aria-hidden="true">
                        <span className="dashboard-traffic-split-up" style={{ width: `${upShare}%` }} />
                        <span className="dashboard-traffic-split-down" style={{ width: `${100 - upShare}%` }} />
                    </div>
                )}
                {card.sub && (
                    <div className="dashboard-stat-card-subtitle">
                        {card.sub}
                    </div>
                )}
                {clickable && (
                    <span className="dashboard-stat-card-hint" aria-hidden="true">
                        <HiOutlineArrowRight />
                    </span>
                )}
            </div>
            <div className="card-icon dashboard-stat-card-icon" aria-hidden="true">
                <card.icon />
            </div>
        </div>
    );
}

function OnlineUsersMobileList({ rows = [], showNodes = false, limit, t, keyPrefix = 'online' }) {
    return (
        <div className="dashboard-online-mobile-list">
            {rows.slice(0, limit).map((row, index) => (
                <div key={`${keyPrefix}-${row.userId || row.label || index}`} className="dashboard-online-mobile-card">
                    <div className="dashboard-online-mobile-head">
                        <div className="dashboard-online-mobile-copy">
                            <div className="dashboard-online-mobile-name">{row.displayName}</div>
                            {row.email && row.email !== row.displayName && (
                                <div className="dashboard-online-mobile-email">{row.email}</div>
                            )}
                        </div>
                        <div className="dashboard-online-mobile-meta">
                            <span className="dashboard-online-mobile-meta-label">{t('pages.dashboardCommon.sessions')}</span>
                            <span className="badge badge-success">{row.sessions}</span>
                        </div>
                    </div>

                    {showNodes ? (() => {
                        const nodeLabels = Array.isArray(row?.nodeLabels) ? row.nodeLabels : [];
                        return (
                            <div className="dashboard-online-mobile-nodes">
                                {nodeLabels.length === 0 ? (
                                    <span className="badge badge-neutral">{t('pages.dashboardCommon.unknownNode')}</span>
                                ) : (
                                    nodeLabels.slice(0, 4).map((nodeLabel) => (
                                        <span key={`${row.userId || row.label || index}-${nodeLabel}`} className="badge badge-info">
                                            {nodeLabel}
                                        </span>
                                    ))
                                )}
                                {nodeLabels.length > 4 ? (
                                    <span className="badge badge-neutral">+{nodeLabels.length - 4}</span>
                                ) : null}
                            </div>
                        );
                    })() : null}
                </div>
            ))}
            {rows.length > limit ? (
                <div className="dashboard-online-mobile-note">{t('pages.dashboardCommon.limitNote', { count: limit })}</div>
            ) : null}
        </div>
    );
}

function InboundSummaryMobileList({ inbounds = [], loading, t }) {
    return (
        <div className="dashboard-inbound-mobile-list">
            {inbounds.slice(0, 10).map((ib) => (
                <div key={ib.id} className="dashboard-inbound-mobile-card">
                    <div className="dashboard-inbound-mobile-head">
                        <div className="dashboard-inbound-mobile-copy">
                            <div className="dashboard-inbound-mobile-title">{ib.remark || '—'}</div>
                            <div className="dashboard-inbound-mobile-kicker">
                                <span className="badge badge-info">{ib.protocol}</span>
                                <span className="dashboard-inbound-mobile-port">:{ib.port}</span>
                            </div>
                        </div>
                        <span className={`badge ${ib.enable ? 'badge-success' : 'badge-danger'}`}>
                            {ib.enable ? t('pages.dashboardNode.statusEnabled') : t('pages.dashboardNode.statusDisabled')}
                        </span>
                    </div>
                    <div className="dashboard-inbound-mobile-stats">
                        <div className="dashboard-inbound-mobile-stat">
                            <span className="dashboard-inbound-mobile-label">{t('pages.dashboardNode.tableUp')}</span>
                            <span className="dashboard-inbound-mobile-value">
                                {loading
                                    ? <span className="skeleton dashboard-inline-skeleton" />
                                    : formatBytes(ib.up)}
                            </span>
                        </div>
                        <div className="dashboard-inbound-mobile-stat">
                            <span className="dashboard-inbound-mobile-label">{t('pages.dashboardNode.tableDown')}</span>
                            <span className="dashboard-inbound-mobile-value">
                                {loading
                                    ? <span className="skeleton dashboard-inline-skeleton" />
                                    : formatBytes(ib.down)}
                            </span>
                        </div>
                    </div>
                </div>
            ))}
        </div>
    );
}

function pushServerTrendSamples(previous: Record<string, any>, serverMap: Record<string, any>) {
    const next: Record<string, any> = {};
    for (const [serverId, serverData] of Object.entries<any>(serverMap || {})) {
        const current = Array.isArray(previous?.[serverId]) ? previous[serverId] : [];
        const now = Date.now();
        const mem = serverData?.status?.mem;
        const memPercent = mem?.total ? Math.max(0, Math.min(100, (Number(mem.current || 0) / Number(mem.total || 1)) * 100)) : 0;
        const { sentTotal, recvTotal } = resolveNetTrafficTotals(serverData);
        const last = current[current.length - 1];
        const elapsedSeconds = last ? Math.max(1, (now - Number(last.ts || 0)) / 1000) : 0;
        const upPerSecond = last && sentTotal >= Number(last.sentTotal || 0)
            ? Math.max(0, (sentTotal - Number(last.sentTotal || 0)) / elapsedSeconds)
            : 0;
        const downPerSecond = last && recvTotal >= Number(last.recvTotal || 0)
            ? Math.max(0, (recvTotal - Number(last.recvTotal || 0)) / elapsedSeconds)
            : 0;
        const sample = {
            ts: now,
            cpu: Math.max(0, Math.min(100, Number(serverData?.status?.cpu || 0))),
            mem: memPercent,
            online: serverData?.online !== false,
            sentTotal,
            recvTotal,
            upPerSecond,
            downPerSecond,
            throughputPerSecond: upPerSecond + downPerSecond,
            hasThroughputSample: Boolean(last),
        };
        const merged = last
            && last.cpu === sample.cpu
            && last.mem === sample.mem
            && last.online === sample.online
            && last.sentTotal === sample.sentTotal
            && last.recvTotal === sample.recvTotal
            ? [...current.slice(0, -1), { ...last, ts: sample.ts }]
            : [...current, sample];
        next[serverId] = merged.slice(-MAX_NODE_TREND_POINTS);
    }
    return next;
}

function resolveNetTrafficTotals(serverData) {
    const netTraffic = serverData?.status?.netTraffic || {};
    const sentTotal = Number(netTraffic.sent ?? netTraffic.up ?? netTraffic.upload ?? 0);
    const recvTotal = Number(netTraffic.recv ?? netTraffic.down ?? netTraffic.download ?? 0);

    return {
        sentTotal: Number.isFinite(sentTotal) ? sentTotal : 0,
        recvTotal: Number.isFinite(recvTotal) ? recvTotal : 0,
    };
}

function summarizeClusterThroughput(historyMap: Record<string, any>): { up: number; down: number; total: number; ready: boolean } {
    const histories = Object.values(historyMap || {}).filter((items: any): items is any[] => Array.isArray(items) && items.length > 0);
    return histories.reduce((summary: { up: number; down: number; total: number; ready: boolean }, items: any[]) => {
        const latest = items[items.length - 1] || null;
        if (!latest) return summary;
        const ready = items.length > 1 || latest.hasThroughputSample === true;
        summary.up += Number(latest.upPerSecond || 0);
        summary.down += Number(latest.downPerSecond || 0);
        summary.total += Number(latest.throughputPerSecond || 0);
        if (ready) {
            summary.ready = true;
        }
        return summary;
    }, { up: 0, down: 0, total: 0, ready: false });
}

// ── WebSocket URL builder ────────────────────────────────
function getWsUrl(ticket) {
    if (!ticket) return null;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const host = String(import.meta.env.VITE_WS_HOST || '').trim() || window.location.host;
    return `${proto}://${host}/ws?ticket=${encodeURIComponent(ticket)}`;
}

function DashboardHero({ title, kpis = [] }) {
    if (kpis.length === 0) return null;

    return (
        <section className="dashboard-hero dashboard-summary-band" aria-label={typeof title === 'string' ? title : undefined}>
            <div className="dashboard-hero-kpis">
                {kpis.map((kpi) => {
                    const KpiElement = kpi.onClick ? 'button' : 'div';
                    return (
                    <KpiElement
                        className={`dashboard-hero-kpi${kpi.onClick ? ' dashboard-hero-kpi--interactive' : ''}${kpi.expanded ? ' is-expanded' : ''}`}
                        data-tone={kpi.tone || undefined}
                        key={kpi.label}
                        {...(kpi.onClick ? {
                            type: 'button',
                            onClick: kpi.onClick,
                            'aria-expanded': kpi.expanded,
                        } : {})}
                    >
                        <span className="dashboard-hero-kpi-head">
                            <span className="dashboard-hero-kpi-label">{kpi.label}</span>
                            {kpi.onClick ? <HiOutlineArrowRight className="dashboard-hero-kpi-chevron" aria-hidden="true" /> : null}
                        </span>
                        <span className="dashboard-hero-kpi-value">{renderFigure(kpi.value)}</span>
                        {kpi.meta ? <span className="dashboard-hero-kpi-meta">{kpi.meta}</span> : null}
                    </KpiElement>
                    );
                })}
            </div>
        </section>
    );
}

function DashboardCustomizePanel({
    panelId,
    opsCopy,
    visibleSections,
    onToggle,
    onReset,
    onClose,
}: {
    panelId: string;
    opsCopy: OpsUiCopy;
    visibleSections: DashboardSectionVisibility;
    onToggle: (key: DashboardSectionKey) => void;
    onReset: () => void;
    onClose: () => void;
}) {
    return (
        <section
            id={panelId}
            className="card dashboard-customize-panel"
            aria-label={opsCopy.dashboard.customizePanelTitle}
            onKeyDown={(event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    onClose();
                }
            }}
        >
            <div className="dashboard-customize-head">
                <div className="dashboard-customize-copy">
                    <h2 className="dashboard-customize-title">{opsCopy.dashboard.customizePanelTitle}</h2>
                    <p className="dashboard-customize-subtitle">{opsCopy.dashboard.customizePanelSubtitle}</p>
                </div>
                <div className="dashboard-customize-actions">
                    <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={onReset}
                    >
                        {opsCopy.dashboard.resetDefault}
                    </button>
                    <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={onClose}
                        aria-label={opsCopy.dashboard.closeCustomizeAriaLabel}
                    >
                        {opsCopy.dashboard.closeCustomizeLabel}
                    </button>
                </div>
            </div>
            <div className="dashboard-customize-options">
                {DASHBOARD_SECTION_KEYS.map((key) => (
                    <label
                        key={key}
                        className={`dashboard-customize-option${visibleSections[key] ? ' is-checked' : ''}`}
                    >
                        <input
                            type="checkbox"
                            checked={visibleSections[key]}
                            onChange={() => onToggle(key)}
                        />
                        <span>{opsCopy.dashboard.sections[key]}</span>
                    </label>
                ))}
            </div>
        </section>
    );
}

function ClusterSystemTrendsCard({
    opsCopy,
    trends,
    throughput,
    clusterSummaryReady,
    onlineServers,
    clusterServerCount,
    throughputPendingLabel,
    clusterPendingLabel,
}: {
    opsCopy: OpsUiCopy;
    trends: { avgCpu: number | null; avgMem: number | null; cpuSparkline: number[] };
    throughput: { up: number; down: number; total: number; ready: boolean };
    clusterSummaryReady: boolean;
    onlineServers: number;
    clusterServerCount: number;
    throughputPendingLabel: string;
    clusterPendingLabel: string;
}) {
    const availabilityRatio = clusterSummaryReady && clusterServerCount > 0
        ? Math.round((onlineServers / clusterServerCount) * 100)
        : null;
    const availabilityPercent = availabilityRatio !== null ? `${availabilityRatio}%` : '—';
    const cpuTone = trends.avgCpu !== null ? (trends.avgCpu > 85 ? 'danger' : trends.avgCpu > 70 ? 'warning' : 'neutral') : 'neutral';
    const memTone = trends.avgMem !== null ? (trends.avgMem > 85 ? 'danger' : trends.avgMem > 75 ? 'warning' : 'neutral') : 'neutral';
    const availTone = availabilityRatio !== null ? (availabilityRatio < 60 ? 'danger' : availabilityRatio < 100 ? 'warning' : 'neutral') : 'neutral';

    return (
        <section className="card dashboard-trends-card mb-6" aria-label={opsCopy.dashboard.trendsTitle}>
            <SectionHeader
                className="dashboard-section-head"
                title={opsCopy.dashboard.trendsTitle}
            />
            <div className="dashboard-trends-grid">
                <div className="dashboard-trend-metric">
                    <span className="dashboard-trend-label">{opsCopy.dashboard.avgCpuLabel}</span>
                    <div className="dashboard-trend-primary">
                        <span className="dashboard-trend-value">
                            {trends.avgCpu !== null ? `${trends.avgCpu.toFixed(1)}%` : '—'}
                        </span>
                        {trends.cpuSparkline.length > 1 && (
                            <StatSparkline points={trends.cpuSparkline} domain={[0, 100]} />
                        )}
                    </div>
                    {trends.avgCpu !== null && (
                        <div className="dashboard-trend-meter" aria-hidden="true">
                            <span
                                className={`dashboard-trend-meter-fill is-${cpuTone}`}
                                style={{ width: `${Math.max(3, Math.min(100, trends.avgCpu))}%` }}
                            />
                        </div>
                    )}
                </div>
                <div className="dashboard-trend-metric">
                    <span className="dashboard-trend-label">{opsCopy.dashboard.avgMemoryLabel}</span>
                    <span className="dashboard-trend-value">
                        {trends.avgMem !== null ? `${trends.avgMem.toFixed(1)}%` : '—'}
                    </span>
                    {trends.avgMem !== null && (
                        <div className="dashboard-trend-meter" aria-hidden="true">
                            <span
                                className={`dashboard-trend-meter-fill is-${memTone}`}
                                style={{ width: `${Math.max(3, Math.min(100, trends.avgMem))}%` }}
                            />
                        </div>
                    )}
                </div>
                <div className="dashboard-trend-metric">
                    <span className="dashboard-trend-label">{opsCopy.dashboard.liveThroughputLabel}</span>
                    <span className="dashboard-trend-value">
                        {throughput.ready ? `${formatBytes(throughput.total)}/s` : '—'}
                    </span>
                    <span className="dashboard-trend-meta">
                        {throughput.ready
                            ? `↑ ${formatBytes(throughput.up)}/s · ↓ ${formatBytes(throughput.down)}/s`
                            : throughputPendingLabel}
                    </span>
                </div>
                <div className="dashboard-trend-metric">
                    <span className="dashboard-trend-label">{opsCopy.dashboard.availabilityLabel}</span>
                    <span className="dashboard-trend-value">{availabilityPercent}</span>
                    {availabilityRatio !== null && (
                        <div className="dashboard-trend-meter" aria-hidden="true">
                            <span
                                className={`dashboard-trend-meter-fill is-${availTone}`}
                                style={{ width: `${Math.max(3, Math.min(100, availabilityRatio))}%` }}
                            />
                        </div>
                    )}
                    <span className="dashboard-trend-meta">
                        {clusterSummaryReady
                            ? opsCopy.dashboard.onlineNodesSummary
                                .replace('{online}', String(onlineServers))
                                .replace('{total}', String(clusterServerCount))
                            : clusterPendingLabel}
                    </span>
                </div>
            </div>
        </section>
    );
}

export interface DashboardProps {
    wsStatus?: WebSocketStatus;
    wsLastMessage?: any;
}

export default function Dashboard({
    wsStatus: sharedWsStatus,
    wsLastMessage: sharedWsLastMessage,
}: DashboardProps = {}) {
    const { activeServerId, activeServer, servers, loading: serverContextLoading } = useServer();
    const { token, user } = useAuth();
    const { t, locale } = useI18n();
    const opsCopy = useMemo(() => getOpsUiCopy(locale), [locale]);
    const navigate = useNavigate();
    const isCompactLayout = useMediaQuery('(max-width: 768px)');
    const customizePanelId = useId();
    const customizeBtnRef = useRef<HTMLButtonElement | null>(null);
    const sectionsStorageKey = getDashboardSectionsStorageKey(user?.username);
    const [visibleSections, setVisibleSections] = useState<DashboardSectionVisibility>(
        () => readDashboardSections(sectionsStorageKey)
    );
    const lastSectionsStorageKeyRef = useRef(sectionsStorageKey);
    const [customizeOpen, setCustomizeOpen] = useState(false);
    const hasSharedWs = sharedWsStatus !== undefined || sharedWsLastMessage !== undefined;
    const [wsTicket, setWsTicket] = useState('');
    const lastWsTicketFetchAtRef = useRef(0);
    const wsTicketFailedRef = useRef(false);
    const dashboardBootstrapRef = useRef(readDashboardBootstrapSnapshot());

    // Single Server State
    const [status, setStatus] = useState(null);
    const [cpuHistory, setCpuHistory] = useState([]);
    const [inbounds, setInbounds] = useState([]);
    const [onlineCount, setOnlineCount] = useState(0);
    const [onlineUsers, setOnlineUsers] = useState([]);
    const [onlineSessionCount, setOnlineSessionCount] = useState(0);
    const [singleServerTrafficTotals, setSingleServerTrafficTotals] = useState({ totalUp: 0, totalDown: 0 });

    // Global State
    const [globalStats, setGlobalStats] = useState(() => (
        dashboardBootstrapRef.current?.globalStats || { ...INITIAL_GLOBAL_STATS }
    ));
    const [serverStatuses, setServerStatuses] = useState(() => (
        dashboardBootstrapRef.current?.serverStatuses || {}
    ));
    const [serverTrendHistory, setServerTrendHistory] = useState({});
    const [globalOnlineUsers, setGlobalOnlineUsers] = useState(() => (
        dashboardBootstrapRef.current?.globalOnlineUsers || []
    ));
    const [globalManagedOnlineCount, setGlobalManagedOnlineCount] = useState(() => (
        dashboardBootstrapRef.current?.globalManagedOnlineCount ?? null
    ));
    const [globalOnlineSessionCount, setGlobalOnlineSessionCount] = useState(() => (
        dashboardBootstrapRef.current?.globalOnlineSessionCount || 0
    ));
    const [globalAccountSummary, setGlobalAccountSummary] = useState(() => (
        dashboardBootstrapRef.current?.globalAccountSummary || { totalUsers: 0, pendingUsers: 0 }
    ));
    const [hasLiveClusterSnapshot, setHasLiveClusterSnapshot] = useState(false);
    const [globalPresenceLoading, setGlobalPresenceLoading] = useState(false);
    const [globalPresenceReady, setGlobalPresenceReady] = useState(() => (
        dashboardBootstrapRef.current?.globalPresenceReady === true
    ));
    const [trafficWindowTotals, setTrafficWindowTotals] = useState(() => (
        dashboardBootstrapRef.current?.trafficWindowTotals || buildInitialTrafficWindowTotals()
    ));
    const [throughputSummary, setThroughputSummary] = useState(() => (
        dashboardBootstrapRef.current?.throughputSummary || { ...EMPTY_THROUGHPUT_SUMMARY }
    ));
    const liveGlobalDataAtRef = useRef(0);
    const globalFallbackInFlightRef = useRef(false);
    const isMountedRef = useRef(true);
    const singleRequestIdRef = useRef(0);
    const globalRequestIdRef = useRef(0);

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            singleRequestIdRef.current += 1;
            globalRequestIdRef.current += 1;
        };
    }, []);

    // Shared State
    const [loading, setLoading] = useState(() => dashboardBootstrapRef.current?.hasRenderableData !== true);
    const [manualRefreshing, setManualRefreshing] = useState(false);
    const [lastUpdatedAt, setLastUpdatedAt] = useState<number>(() => {
        const ts = toSnapshotIssuedAtMs(dashboardBootstrapRef.current?.issuedAt);
        return ts > 0 ? ts : (dashboardBootstrapRef.current?.hasRenderableData ? Date.now() : 0);
    });
    const [autoRefresh, setAutoRefresh] = useState(() => {
        try {
            const stored = localStorage.getItem('nms_dashboard_autorefresh');
            return stored === null ? true : stored !== 'false';
        } catch {
            return true;
        }
    });
    const [showOnlineDetail, setShowOnlineDetail] = useState(false);

    useEffect(() => {
        if (lastSectionsStorageKeyRef.current === sectionsStorageKey) return;
        lastSectionsStorageKeyRef.current = sectionsStorageKey;
        setVisibleSections(readDashboardSections(sectionsStorageKey));
    }, [sectionsStorageKey]);

    const toggleDashboardSection = useCallback((sectionKey: DashboardSectionKey) => {
        setVisibleSections((current) => {
            const nextEnabled = !current[sectionKey];
            const next = {
                ...current,
                [sectionKey]: nextEnabled,
            };
            writeDashboardSections(sectionsStorageKey, next);
            if (sectionKey === 'onlineSessions' && nextEnabled) {
                setShowOnlineDetail(true);
            }
            return next;
        });
    }, [sectionsStorageKey]);

    const resetDashboardSections = useCallback(() => {
        const next = { ...DEFAULT_DASHBOARD_SECTIONS };
        setVisibleSections(next);
        writeDashboardSections(sectionsStorageKey, next);
    }, [sectionsStorageKey]);

    const closeCustomizePanel = useCallback(() => {
        setCustomizeOpen(false);
        requestAnimationFrame(() => customizeBtnRef.current?.focus());
    }, []);

    useEffect(() => {
        if (!customizeOpen) return undefined;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeCustomizePanel();
            }
        };
        const handleClosePopovers = () => setCustomizeOpen(false);
        document.addEventListener('keydown', handleKeyDown);
        window.addEventListener('nms:close-popovers', handleClosePopovers);
        return () => {
            document.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('nms:close-popovers', handleClosePopovers);
        };
    }, [customizeOpen, closeCustomizePanel]);

    const clusterSystemTrends = useMemo(
        () => summarizeClusterSystemTrends(serverStatuses, serverTrendHistory),
        [serverStatuses, serverTrendHistory]
    );
    const singleServerCpuSparkline = useMemo(
        () => cpuHistory.map((item) => Number(item?.cpu)).filter((value) => Number.isFinite(value)),
        [cpuHistory]
    );
    const clusterThroughput = useMemo(
        () => summarizeClusterThroughput(serverTrendHistory),
        [serverTrendHistory]
    );
    const hasAnyServerStatus = useMemo(
        () => Object.keys(serverStatuses || {}).length > 0,
        [serverStatuses]
    );
    const hasAnyReadyTrafficWindow = useMemo(
        () => Object.values(trafficWindowTotals || {}).some((window) => window?.ready === true),
        [trafficWindowTotals]
    );
    const hasRenderableGlobalData = (
        hasAnyServerStatus
        || globalAccountSummary.totalUsers > 0
        || globalManagedOnlineCount !== null
        || globalOnlineUsers.length > 0
        || throughputSummary.ready === true
        || hasAnyReadyTrafficWindow
    );
    const resetTrafficWindows = useCallback(() => {
        setTrafficWindowTotals(buildInitialTrafficWindowTotals());
    }, []);
    const syncTrafficWindowTotals = useCallback((windows) => {
        setTrafficWindowTotals((previous) => ({
            ...previous,
            ...normalizeStoredTrafficWindowTotals(windows),
        }));
    }, []);
    const markGlobalDataLive = useCallback((updatedAt = Date.now()) => {
        const nextTs = Number(updatedAt) || Date.now();
        liveGlobalDataAtRef.current = Math.max(liveGlobalDataAtRef.current, nextTs);
        setLastUpdatedAt(nextTs);
    }, []);
    const applyGlobalDashboardSnapshot = useCallback((payload: any = {}) => {
        const nextServerStatuses = buildDashboardSnapshotServerStatuses(payload?.serverStatuses || {});
        const nextGlobalStats = normalizeGlobalStatsSnapshot(payload?.globalStats || {});
        const nextGlobalOnlineUsers = normalizeGlobalOnlineUsers(payload?.globalOnlineUsers);
        const nextGlobalManagedOnlineCount = normalizeManagedOnlineCount(
            payload?.globalManagedOnlineCount,
            payload?.globalPresenceReady === true ? nextGlobalOnlineUsers.length : null
        );
        const nextGlobalOnlineSessionCount = Number(payload?.globalOnlineSessionCount || 0);
        const nextGlobalAccountSummary = {
            totalUsers: Number(payload?.globalAccountSummary?.totalUsers || 0),
            pendingUsers: Number(payload?.globalAccountSummary?.pendingUsers || 0),
        };
        const nextThroughputSummary = normalizeThroughputSummary(payload?.throughputSummary || null);
        const nextTrafficWindowTotals = normalizeStoredTrafficWindowTotals(payload?.trafficWindowTotals || {});

        setServerStatuses(nextServerStatuses);
        setServerTrendHistory((previous) => pushServerTrendSamples(previous, nextServerStatuses));
        setGlobalStats(nextGlobalStats);
        setGlobalOnlineUsers(nextGlobalOnlineUsers);
        setGlobalManagedOnlineCount(nextGlobalManagedOnlineCount);
        setGlobalOnlineSessionCount(nextGlobalOnlineSessionCount);
        setGlobalAccountSummary(nextGlobalAccountSummary);
        setThroughputSummary(nextThroughputSummary);
        setTrafficWindowTotals(nextTrafficWindowTotals);
        setGlobalPresenceReady(payload?.globalPresenceReady === true);
    }, []);

    const localWsRetryTimerRef = useRef<number | null>(null);
    const localWsRetryAttemptRef = useRef(0);
    const clearLocalWsRetryTimer = useCallback(() => {
        if (localWsRetryTimerRef.current !== null) {
            window.clearTimeout(localWsRetryTimerRef.current);
            localWsRetryTimerRef.current = null;
        }
    }, []);

    const fetchWsTicket = useCallback(async ({ force = false }: any = {}) => {
        if (hasSharedWs || !token || wsTicketFailedRef.current) {
            clearLocalWsRetryTimer();
            setWsTicket('');
            return;
        }
        const now = Date.now();
        if (!force && now - lastWsTicketFetchAtRef.current < 5_000) {
            return;
        }
        clearLocalWsRetryTimer();
        lastWsTicketFetchAtRef.current = now;
        try {
            const res = await api.post('/ws/ticket');
            const issued = res?.data?.obj || {};
            const ticket = String(issued.ticket || '').trim();
            if (!ticket) {
                throw new Error('Empty websocket ticket');
            }
            setWsTicket(ticket);
        } catch (err: any) {
            const status = Number(err?.response?.status || 0);
            if (status === 401 || status === 403) {
                wsTicketFailedRef.current = true;
                setWsTicket('');
                return;
            }
            console.error('Failed to fetch websocket ticket:', err?.response?.data || err?.message || err);
            localWsRetryAttemptRef.current += 1;
            const delay = Math.min(5_000 * (2 ** Math.min(localWsRetryAttemptRef.current - 1, 4)), 60_000);
            localWsRetryTimerRef.current = window.setTimeout(() => {
                localWsRetryTimerRef.current = null;
                void fetchWsTicket({ force: true });
            }, delay);
        }
    }, [clearLocalWsRetryTimer, hasSharedWs, token]);

    useEffect(() => {
        wsTicketFailedRef.current = false;
        localWsRetryAttemptRef.current = 0;
        if (hasSharedWs || !token) {
            clearLocalWsRetryTimer();
            setWsTicket('');
            return undefined;
        }
        void fetchWsTicket({ force: true });
        return () => {
            clearLocalWsRetryTimer();
        };
    }, [clearLocalWsRetryTimer, fetchWsTicket, hasSharedWs, token]);

    // ── WebSocket Connection ─────────────────────────────
    const wsUrl = useMemo(() => (hasSharedWs ? null : getWsUrl(wsTicket)), [hasSharedWs, wsTicket]);
    const handleLocalWsOpen = useCallback(() => {
        localWsRetryAttemptRef.current = 0;
    }, []);
    const handleLocalWsClose = useCallback((details: { didOpen: boolean }) => {
        if (hasSharedWs || !token || wsTicketFailedRef.current) return;
        // Single-use ticket: always invalidate consumed ticket and fetch a fresh one
        setWsTicket('');
        if (details.didOpen) {
            localWsRetryAttemptRef.current = 0;
        } else {
            localWsRetryAttemptRef.current += 1;
        }
        const delay = details.didOpen
            ? 2_000
            : Math.min(5_000 * (2 ** Math.min(localWsRetryAttemptRef.current - 1, 4)), 60_000);
        clearLocalWsRetryTimer();
        localWsRetryTimerRef.current = window.setTimeout(() => {
            localWsRetryTimerRef.current = null;
            void fetchWsTicket({ force: true });
        }, delay);
    }, [clearLocalWsRetryTimer, fetchWsTicket, hasSharedWs, token]);
    const shouldReconnectLocalWs = useCallback(() => false, []);
    const { status: localWsStatus, lastMessage: localLastMessage } = useWebSocket(wsUrl, {
        onOpen: handleLocalWsOpen,
        onClose: handleLocalWsClose,
        shouldReconnect: shouldReconnectLocalWs,
    });
    const wsStatus = hasSharedWs ? (sharedWsStatus ?? 'disconnected') : localWsStatus;
    const lastMessage = hasSharedWs ? (sharedWsLastMessage ?? null) : localLastMessage;

    // Process WebSocket messages for global view
    useEffect(() => {
        if (!lastMessage || lastMessage.type !== 'cluster_status') return;
        if (activeServerId !== 'global') return;

        const { data } = lastMessage;
        if (!data) return;

        // Update global stats from WS push
        const statusMap: Record<string, any> = {};
        let derivedTotalInbounds = 0;
        let derivedActiveInbounds = 0;
        for (const [serverId, sData] of Object.entries<any>(data.servers || {})) {
            statusMap[serverId] = sData;
            if (sData?.online) {
                derivedTotalInbounds += Number(sData?.inboundCount || 0);
                derivedActiveInbounds += Number(sData?.activeInbounds || 0);
            }
        }

        const totalInbounds = Number.isFinite(Number(data.totalInbounds))
            ? Number(data.totalInbounds)
            : derivedTotalInbounds;
        const activeInbounds = Number.isFinite(Number(data.activeInbounds))
            ? Number(data.activeInbounds)
            : derivedActiveInbounds;
        const managedPresenceReady = data?.managedPresenceReady === true;
        const wsManagedOnlineCount = Number(data?.managedOnlineUserCount);
        const shouldApplyManagedOnlineCount = managedPresenceReady
            || (Number.isFinite(wsManagedOnlineCount) && wsManagedOnlineCount > 0);
        setHasLiveClusterSnapshot(true);
        setServerStatuses((previous) => {
            const next = {};
            Object.entries(statusMap).forEach(([serverId, serverData]) => {
                const previousServerData = previous?.[serverId] || {};
                const wsManagedOnlineCount = Number(serverData?.managedOnlineCount);
                const wsManagedTrafficTotal = Number(serverData?.managedTrafficTotal);
                next[serverId] = {
                    ...serverData,
                    managedOnlineCount: Number.isFinite(wsManagedOnlineCount)
                        ? wsManagedOnlineCount
                        : previousServerData.managedOnlineCount,
                    managedTrafficTotal: Number.isFinite(wsManagedTrafficTotal)
                        ? wsManagedTrafficTotal
                        : previousServerData.managedTrafficTotal,
                    managedTrafficReady: serverData?.managedTrafficReady === true || previousServerData.managedTrafficReady === true,
                    nodeRemarks: serverData?.nodeRemarks || previousServerData.nodeRemarks || [],
                    nodeRemarkPreview: serverData?.nodeRemarkPreview || previousServerData.nodeRemarkPreview || [],
                    nodeRemarkCount: serverData?.nodeRemarkCount || previousServerData.nodeRemarkCount || 0,
                };
            });
            return next;
        });
        setServerTrendHistory((previous) => pushServerTrendSamples(previous, statusMap));
        setGlobalStats((previous) => ({
            totalUp: Number(data.totalUp || 0),
            totalDown: Number(data.totalDown || 0),
            totalOnline: Number(
                shouldApplyManagedOnlineCount
                    ? finiteNumberOrFallback(data.managedOnlineUserCount, data.totalOnline ?? previous.totalOnline)
                    : (data.totalOnline !== undefined ? data.totalOnline : previous.totalOnline)
            ),
            totalInbounds,
            activeInbounds,
            serverCount: finiteNumberOrFallback(data.serverCount, previous.serverCount),
            onlineServers: finiteNumberOrFallback(data.onlineServers, previous.onlineServers),
        }));
        if (data?.accountSummary && typeof data.accountSummary === 'object') {
            setGlobalAccountSummary({
                totalUsers: Number(data.accountSummary.totalUsers || 0),
                pendingUsers: Number(data.accountSummary.pendingUsers || 0),
            });
        }
        if (data?.throughputSummary && typeof data.throughputSummary === 'object') {
            setThroughputSummary(normalizeThroughputSummary(data.throughputSummary));
        }
        if (data?.trafficWindows && typeof data.trafficWindows === 'object') {
            syncTrafficWindowTotals(normalizeTrafficWindowPayload(data.trafficWindows));
        }
        if (shouldApplyManagedOnlineCount) {
            setGlobalManagedOnlineCount(finiteNumberOrFallback(data.managedOnlineUserCount, 0));
        }
        if (Array.isArray(data?.managedOnlineUsers) && (managedPresenceReady || data.managedOnlineUsers.length > 0)) {
            setGlobalOnlineUsers(data.managedOnlineUsers);
        }
        const nextGlobalOnlineSessionCount = Number(
            data?.totalOnlineSessionCount !== undefined
                ? data.totalOnlineSessionCount
                : (data?.managedOnlineSessionCount !== undefined ? data.managedOnlineSessionCount : 0)
        );
        setGlobalOnlineSessionCount(nextGlobalOnlineSessionCount);
        setGlobalPresenceReady(managedPresenceReady);
        markGlobalDataLive();
        setLoading(false);
    }, [activeServerId, lastMessage, markGlobalDataLive, syncTrafficWindowTotals]);

    useEffect(() => {
        if (activeServerId !== 'global') return;
        const hasSnapshotData = hasAnyServerStatus || globalAccountSummary.totalUsers > 0 || hasAnyReadyTrafficWindow;
        if (!hasSnapshotData) return;
        writeSessionSnapshot(DASHBOARD_SNAPSHOT_KEY, {
            globalStats,
            serverStatuses: buildDashboardSnapshotServerStatuses(serverStatuses),
            globalAccountSummary,
            globalOnlineUsers,
            globalManagedOnlineCount,
            globalOnlineSessionCount,
            throughputSummary,
            trafficWindowTotals,
            globalPresenceReady,
        });
    }, [
        activeServerId,
        globalAccountSummary,
        globalManagedOnlineCount,
        globalOnlineSessionCount,
        globalOnlineUsers,
        globalPresenceReady,
        globalStats,
        hasAnyReadyTrafficWindow,
        hasAnyServerStatus,
        serverStatuses,
        throughputSummary,
        trafficWindowTotals,
    ]);

    // ── REST Fetchers (fallback / single server) ─────────
    const fetchSingleData = useCallback(async (options: any = {}) => {
        if (!activeServerId || activeServerId === 'global') {
            singleRequestIdRef.current += 1;
            return;
        }
        const requestId = ++singleRequestIdRef.current;
        try {
            const res = await api.get(`/servers/${activeServerId}/dashboard/snapshot`, {
                params: options.force === true ? { refresh: true } : undefined,
            });
            if (!isMountedRef.current || requestId !== singleRequestIdRef.current) return;
            const payload = res.data?.obj || {};
            setStatus(payload?.status && typeof payload.status === 'object' ? payload.status : null);
            setCpuHistory(Array.isArray(payload?.cpuHistory) ? payload.cpuHistory : []);
            setInbounds(Array.isArray(payload?.inbounds) ? payload.inbounds : []);
            const nextOnlineUsers = Array.isArray(payload?.onlineUsers) ? payload.onlineUsers : [];
            setOnlineUsers(nextOnlineUsers);
            setOnlineSessionCount(Number(payload?.onlineSessionCount || 0));
            setOnlineCount(Number(payload?.onlineCount || nextOnlineUsers.length || 0));
            setSingleServerTrafficTotals({
                totalUp: Number(payload?.singleServerTrafficTotals?.totalUp || 0),
                totalDown: Number(payload?.singleServerTrafficTotals?.totalDown || 0),
            });
            setLastUpdatedAt(Date.now());
        } catch (err) {
            if (!isMountedRef.current || requestId !== singleRequestIdRef.current) return;
            console.error('Dashboard fetch error:', err);
        } finally {
            if (isMountedRef.current && requestId === singleRequestIdRef.current) {
                setLoading(false);
            }
        }
    }, [activeServerId]);

    const fetchGlobalData = useCallback(async (options: any = {}) => {
        const requestId = ++globalRequestIdRef.current;
        if (servers.length === 0) {
            setGlobalOnlineUsers([]);
            setGlobalManagedOnlineCount(0);
            setGlobalOnlineSessionCount(0);
            setGlobalAccountSummary({ totalUsers: 0, pendingUsers: 0 });
            setGlobalPresenceReady(true);
            setThroughputSummary({ ...EMPTY_THROUGHPUT_SUMMARY });
            setTrafficWindowTotals(buildInitialTrafficWindowTotals({ ready: true }));
            markGlobalDataLive();
            setLoading(false);
            return;
        }
        setGlobalPresenceLoading(true);
        try {
            const res = await api.get('/servers/dashboard/snapshot', {
                params: options.force === true ? { refresh: true } : undefined,
            });
            if (!isMountedRef.current || requestId !== globalRequestIdRef.current) return;
            applyGlobalDashboardSnapshot(res.data?.obj || {});
            markGlobalDataLive();
        } catch (err) {
            if (!isMountedRef.current || requestId !== globalRequestIdRef.current) return;
            console.error('Global fetch error:', err);
            if (!options.preserveCurrent) {
                setGlobalPresenceReady(false);
            }
        } finally {
            if (isMountedRef.current && requestId === globalRequestIdRef.current) {
                setGlobalPresenceLoading(false);
                setLoading(false);
            }
        }
    }, [applyGlobalDashboardSnapshot, markGlobalDataLive, servers.length]);

    const hydrateGlobalPresence = useCallback(async (options: any = {}) => {
        return fetchGlobalData({
            force: options.force === true,
            preserveCurrent: true,
        });
    }, [fetchGlobalData]);

    useEffect(() => {
        if (activeServerId === 'global') return;
        resetTrafficWindows();
    }, [activeServerId, resetTrafficWindows]);

    useEffect(() => {
        if (activeServerId === 'global') return;
        setGlobalPresenceReady(false);
        setGlobalPresenceLoading(false);
        setGlobalOnlineUsers([]);
        setGlobalManagedOnlineCount(null);
        setGlobalOnlineSessionCount(0);
    }, [activeServerId]);

    useEffect(() => {
        if (activeServerId !== 'global') {
            globalFallbackInFlightRef.current = false;
            return undefined;
        }
        setLoading(!hasRenderableGlobalData);
        if (hasRenderableGlobalData) {
            globalFallbackInFlightRef.current = false;
            return undefined;
        }
        if (hasLiveClusterSnapshot) {
            globalFallbackInFlightRef.current = false;
            setLoading(false);
            return undefined;
        }
        const runFallbackFetch = () => {
            if (globalFallbackInFlightRef.current) return;
            globalFallbackInFlightRef.current = true;
            fetchGlobalData().finally(() => {
                globalFallbackInFlightRef.current = false;
            });
        };
        if (wsStatus !== 'connected') {
            runFallbackFetch();
            return undefined;
        }
        const timer = window.setTimeout(() => {
            if (!hasLiveClusterSnapshot) {
                runFallbackFetch();
            }
        }, GLOBAL_WS_GRACE_MS);
        return () => window.clearTimeout(timer);
    }, [
        activeServerId,
        fetchGlobalData,
        hasRenderableGlobalData,
        hasLiveClusterSnapshot,
        wsStatus,
    ]);

    useEffect(() => {
        const handleSnapshotUpdate = (event) => {
            const detail = event?.detail && typeof event.detail === 'object' ? event.detail : null;
            if (!detail || detail.key !== DASHBOARD_SNAPSHOT_KEY || detail.source !== 'app-bootstrap') return;
            const snapshot = readDashboardBootstrapSnapshot();
            if (!snapshot) return;
            const snapshotIssuedAtMs = toSnapshotIssuedAtMs(snapshot.issuedAt);
            if (
                liveGlobalDataAtRef.current > 0
                && (snapshotIssuedAtMs === 0 || snapshotIssuedAtMs <= liveGlobalDataAtRef.current)
            ) {
                return;
            }
            applyGlobalDashboardSnapshot(snapshot);
            if (snapshot.hasRenderableData) {
                setLoading(false);
            }
        };

        window.addEventListener(SESSION_SNAPSHOT_EVENT, handleSnapshotUpdate);
        return () => window.removeEventListener(SESSION_SNAPSHOT_EVENT, handleSnapshotUpdate);
    }, [applyGlobalDashboardSnapshot]);

    useEffect(() => {
        if (activeServerId === 'global') return;
        globalRequestIdRef.current += 1;
        setStatus(null);
        setCpuHistory([]);
        setInbounds([]);
        setOnlineUsers([]);
        setOnlineCount(0);
        setOnlineSessionCount(0);
        setSingleServerTrafficTotals({ totalUp: 0, totalDown: 0 });
        if (activeServerId) {
            setHasLiveClusterSnapshot(false);
            setLoading(true);
            fetchSingleData();
            return;
        }
        setHasLiveClusterSnapshot(false);
        setLoading(false);
    }, [activeServerId, fetchSingleData]);

    useEffect(() => {
        if (activeServerId !== 'global') return;
        if (!hasLiveClusterSnapshot) return;
        if (globalPresenceLoading) return;
        if (globalPresenceReady) return;
        hydrateGlobalPresence();
    }, [activeServerId, globalPresenceLoading, globalPresenceReady, hasLiveClusterSnapshot, hydrateGlobalPresence]);

    useEffect(() => {
        if (!autoRefresh) return undefined;
        if (activeServerId === 'global' && wsStatus === 'connected') {
            return undefined;
        }
        const interval = setInterval(() => {
            if (activeServerId === 'global') {
                fetchGlobalData();
                return;
            }
            if (activeServerId) {
                fetchSingleData();
            }
        }, AUTO_REFRESH_INTERVAL);
        return () => clearInterval(interval);
    }, [activeServerId, autoRefresh, fetchGlobalData, fetchSingleData, hydrateGlobalPresence, wsStatus]);

    const refresh = useCallback(() => {
        setManualRefreshing(true);
        const task = activeServerId !== 'global'
            ? fetchSingleData({ force: true })
            : wsStatus === 'connected'
                ? hydrateGlobalPresence({ force: true })
                : fetchGlobalData({ force: true });
        return Promise.resolve(task).finally(() => {
            if (isMountedRef.current) {
                setManualRefreshing(false);
            }
        });
    }, [activeServerId, fetchGlobalData, fetchSingleData, hydrateGlobalPresence, wsStatus]);

    useEffect(() => {
        const handlePageRefresh = (event) => {
            event.preventDefault();
            refresh();
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, [refresh]);

    const toggleAutoRefresh = () => {
        const next = !autoRefresh;
        setAutoRefresh(next);
        try { localStorage.setItem('nms_dashboard_autorefresh', String(next)); } catch { /* ignore */ }
        if (next) {
            void refresh();
        }
    };
    const cpuChartEndTick = cpuHistory.length > 0 ? cpuHistory[cpuHistory.length - 1].time : 0;

    const handleExportSnapshot = () => {
        try {
            const csv = opsCopy.dashboard.csv;
            const rows: string[][] = [
                [csv.section, csv.metric, csv.value, csv.detail],
                [csv.generatedAt, csv.generatedAt, new Date().toISOString(), locale],
            ];

            if (activeServerId === 'global') {
                const clusterSummaryReady = hasLiveClusterSnapshot || Object.keys(serverStatuses || {}).length > 0;
                const isOnlineCountReady = globalPresenceReady || globalManagedOnlineCount !== null;
                const clusterServerCount = globalStats.serverCount || servers.length;
                const effectiveManagedOnlineCount = globalManagedOnlineCount ?? (globalPresenceReady ? globalOnlineUsers.length : null);
                const effectiveThroughput = throughputSummary.ready ? throughputSummary : clusterThroughput;
                const onlineSummary = globalPresenceReady
                    ? t('pages.dashboardCommon.registeredSessionSummary', {
                        users: globalAccountSummary.totalUsers,
                        sessions: globalOnlineSessionCount,
                    })
                    : globalAccountSummary.totalUsers > 0
                        ? t('pages.dashboardCommon.registeredPendingSummary', {
                            users: globalAccountSummary.totalUsers,
                        })
                        : t('pages.dashboardCommon.onlineUsersPending');

                rows.push([csv.scope, csv.scope, csv.globalScope, `${clusterServerCount}`]);
                rows.push([
                    csv.kpiSection,
                    csv.onlineUsers,
                    isOnlineCountReady ? String(effectiveManagedOnlineCount ?? globalStats.totalOnline ?? 0) : csv.pending,
                    onlineSummary,
                ]);
                rows.push([
                    csv.kpiSection,
                    csv.nodesOnline,
                    clusterSummaryReady ? `${globalStats.onlineServers}/${clusterServerCount}` : csv.pending,
                    clusterSummaryReady
                        ? t('pages.dashboardGlobal.inboundSummary', {
                            active: globalStats.activeInbounds,
                            total: globalStats.totalInbounds,
                        })
                        : t('pages.dashboardCommon.clusterPending'),
                ]);
                rows.push([
                    csv.kpiSection,
                    csv.totalTraffic,
                    formatBytes((globalStats.totalUp || 0) + (globalStats.totalDown || 0)),
                    `↑ ${formatBytes(globalStats.totalUp || 0)} · ↓ ${formatBytes(globalStats.totalDown || 0)}`,
                ]);
                rows.push([
                    csv.kpiSection,
                    csv.liveThroughput,
                    effectiveThroughput.ready ? `${formatBytes(effectiveThroughput.total)}/s` : csv.pending,
                    effectiveThroughput.ready
                        ? `↑ ${formatBytes(effectiveThroughput.up)}/s · ↓ ${formatBytes(effectiveThroughput.down)}/s`
                        : t('pages.dashboardCommon.throughputPending'),
                ]);

                const windows: Array<{ key: 'day' | 'week' | 'month'; label: string }> = [
                    { key: 'day', label: csv.todayTraffic },
                    { key: 'week', label: csv.weekTraffic },
                    { key: 'month', label: csv.monthTraffic },
                ];
                for (const win of windows) {
                    const data = trafficWindowTotals[win.key];
                    rows.push([
                        csv.trafficWindowSection,
                        win.label,
                        data?.ready ? formatBytes((data.totalUp || 0) + (data.totalDown || 0)) : csv.pending,
                        buildTrafficWindowSubtitle(data, t),
                    ]);
                }

                for (const server of servers) {
                    const sData = serverStatuses?.[server.id];
                    const isOnline = sData?.online === true;
                    const history = Array.isArray(serverTrendHistory?.[server.id]) ? serverTrendHistory[server.id] : [];
                    const latestSample = history[history.length - 1] || null;
                    const cpuText = isOnline && Number.isFinite(Number(sData?.status?.cpu))
                        ? `${Number(sData.status.cpu).toFixed(1)}%`
                        : csv.pending;
                    const mem = sData?.status?.mem;
                    const memText = isOnline && Number(mem?.total || 0) > 0
                        ? `${((Number(mem.current || 0) / Number(mem.total)) * 100).toFixed(1)}%`
                        : csv.pending;
                    const onlineVal = sData
                        ? String(sData?.managedOnlineCount ?? sData?.onlineCount ?? sData?.onlineSessionCount ?? 0)
                        : csv.pending;
                    const trafficVal = sData?.managedTrafficReady
                        ? formatBytes(Number(sData?.managedTrafficTotal || 0))
                        : csv.pending;
                    const throughputVal = latestSample?.hasThroughputSample
                        ? `↑ ${formatBytes(latestSample.upPerSecond || 0)}/s · ↓ ${formatBytes(latestSample.downPerSecond || 0)}/s`
                        : csv.pending;

                    rows.push([
                        csv.nodeHealthSection,
                        String(server?.name || server?.id || ''),
                        isOnline ? csv.onlineStatus : csv.offlineStatus,
                        `CPU ${cpuText} | Mem ${memText} | Online ${onlineVal} | Traffic ${trafficVal} | Throughput ${throughputVal}`,
                    ]);
                }
            } else {
                const totalUp = Number(singleServerTrafficTotals.totalUp || 0);
                const totalDown = Number(singleServerTrafficTotals.totalDown || 0);
                const activeCount = inbounds.filter((ib) => ib.enable).length;
                rows.push([csv.scope, csv.scope, String(activeServer?.name || activeServerId || ''), String(activeServerId || '')]);
                rows.push([
                    csv.kpiSection,
                    csv.cpuUsage,
                    Number.isFinite(status?.cpu) ? `${status.cpu.toFixed(1)}%` : csv.pending,
                    '',
                ]);
                rows.push([
                    csv.kpiSection,
                    csv.memoryUsage,
                    status?.mem && Number(status.mem.total) > 0
                        ? `${((Number(status.mem.current || 0) / Number(status.mem.total)) * 100).toFixed(1)}%`
                        : csv.pending,
                    status?.mem && Number(status.mem.total) > 0
                        ? `${formatBytes(status.mem.current)} / ${formatBytes(status.mem.total)}`
                        : '',
                ]);
                rows.push([
                    csv.kpiSection,
                    csv.runtime,
                    status ? formatUptime(status.uptime, locale) : csv.pending,
                    '',
                ]);
                rows.push([
                    csv.kpiSection,
                    csv.totalTraffic,
                    formatBytes(totalUp + totalDown),
                    `↑ ${formatBytes(totalUp)} · ↓ ${formatBytes(totalDown)}`,
                ]);
                rows.push([
                    csv.kpiSection,
                    csv.inbounds,
                    `${activeCount}/${inbounds.length}`,
                    t('pages.dashboardCommon.enabledTotal'),
                ]);
                rows.push([
                    csv.kpiSection,
                    csv.onlineUsers,
                    String(onlineCount),
                    t('pages.dashboardCommon.userSessionSummary', {
                        users: onlineUsers.length,
                        sessions: onlineSessionCount,
                    }),
                ]);
                for (const ib of inbounds) {
                    rows.push([
                        csv.inboundSection,
                        String(ib.remark || ib.id || ''),
                        ib.enable ? csv.enabled : csv.disabled,
                        `${String(ib.protocol || '')}:${String(ib.port || '')} | ↑ ${formatBytes(ib.up)} · ↓ ${formatBytes(ib.down)}`,
                    ]);
                }
            }

            const csvBody = rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
            const blob = new Blob([`\uFEFF${csvBody}`], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            const scopeSlug = activeServerId === 'global'
                ? 'global'
                : String(activeServerId || 'node').replace(/[^a-zA-Z0-9_-]+/g, '-');
            anchor.href = url;
            anchor.download = `nms-dashboard-${scopeSlug}-${new Date().toISOString().slice(0, 10)}.csv`;
            document.body.appendChild(anchor);
            anchor.click();
            document.body.removeChild(anchor);
            URL.revokeObjectURL(url);
            toast.success(opsCopy.dashboard.exportSuccess);
        } catch {
            toast.error(opsCopy.dashboard.exportError);
        }
    };

    const formattedLastUpdated = useMemo(() => {
        if (!lastUpdatedAt) return '';
        try {
            return new Intl.DateTimeFormat(locale === 'en-US' ? 'en-US' : 'zh-CN', {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false,
            }).format(new Date(lastUpdatedAt));
        } catch {
            return '';
        }
    }, [lastUpdatedAt, locale]);

    const renderDashboardHeaderActions = () => (
        <>
            {formattedLastUpdated ? (
                <span
                    className={`dashboard-freshness-note${autoRefresh ? '' : ' is-paused'}`}
                    title={locale === 'en-US'
                        ? (autoRefresh ? `Last updated at ${formattedLastUpdated}` : `Paused · last updated at ${formattedLastUpdated}`)
                        : (autoRefresh ? `最近更新于 ${formattedLastUpdated}` : `已暂停 · 更新于 ${formattedLastUpdated}`)}
                >
                    {locale === 'en-US'
                        ? (autoRefresh ? `Updated ${formattedLastUpdated}` : `Paused · ${formattedLastUpdated}`)
                        : (autoRefresh ? `更新于 ${formattedLastUpdated}` : `已暂停 · ${formattedLastUpdated}`)}
                </span>
            ) : null}
            <button
                ref={customizeBtnRef}
                type="button"
                className={`btn btn-sm btn-secondary dashboard-customize-btn${customizeOpen ? ' is-open' : ''}`}
                onClick={() => setCustomizeOpen((value) => !value)}
                aria-expanded={customizeOpen}
                aria-controls={customizeOpen ? customizePanelId : undefined}
                aria-label={opsCopy.dashboard.customizeAriaLabel}
                title={opsCopy.dashboard.customizeAriaLabel}
            >
                <HiOutlineAdjustmentsHorizontal aria-hidden="true" style={{ fontSize: '14px' }} />
                <span className="hidden sm:inline-block ml-1">{opsCopy.dashboard.customizeButton}</span>
            </button>
            <button
                type="button"
                className="btn btn-sm btn-secondary dashboard-export-btn"
                onClick={handleExportSnapshot}
                aria-label={opsCopy.dashboard.exportAriaLabel}
                title={opsCopy.dashboard.exportAriaLabel}
            >
                <HiOutlineArrowDownTray aria-hidden="true" style={{ fontSize: '14px' }} />
                <span className="hidden sm:inline-block ml-1">{opsCopy.dashboard.exportButton}</span>
            </button>
            <div className="dashboard-refresh-group" role="group" aria-label={t('pages.dashboardCommon.refresh')}>
                <button
                    type="button"
                    className={`btn btn-sm btn-secondary dashboard-refresh-btn${autoRefresh ? ' is-on' : ''}`}
                    onClick={toggleAutoRefresh}
                    aria-pressed={autoRefresh}
                    aria-label={autoRefresh ? t('pages.dashboardCommon.autoRefreshOn') : t('pages.dashboardCommon.autoRefreshOff')}
                    title={autoRefresh ? t('pages.dashboardCommon.autoRefreshOffTitle') : t('pages.dashboardCommon.autoRefreshOnTitle')}
                >
                    {autoRefresh ? (
                        <>
                            <HiOutlinePauseCircle className="dashboard-refresh-compact-icon" aria-hidden="true" style={{ fontSize: '14px' }} />
                            <span className="dashboard-live-dot" aria-hidden="true" />
                        </>
                    ) : (
                        <HiOutlinePlayCircle aria-hidden="true" style={{ fontSize: '14px' }} />
                    )}
                    <span>
                        {autoRefresh ? t('pages.dashboardCommon.autoRefreshOn') : t('pages.dashboardCommon.autoRefreshOff')}
                    </span>
                </button>
                <button
                    type="button"
                    className="btn btn-sm btn-secondary btn-icon dashboard-manual-refresh-btn"
                    onClick={() => { void refresh(); }}
                    disabled={loading || manualRefreshing}
                    aria-label={t('pages.dashboardCommon.refresh')}
                    title={t('pages.dashboardCommon.refresh')}
                >
                    <HiOutlineArrowPath className={(loading || manualRefreshing) ? 'spinning' : ''} style={{ fontSize: '14px' }} />
                </button>
            </div>
        </>
    );

    // Empty State
    if (!serverContextLoading && !activeServerId && servers.length === 0 && activeServerId !== 'global') {
        return (
            <>
                <Header
                    title={t('pages.dashboardEmpty.title')}
                />
                
                <div className="page-content page-content--wide page-enter dashboard-page">
                    <EmptyState
                        title={t('pages.dashboardEmpty.bodyTitle')}
                        subtitle={t('pages.dashboardEmpty.bodySubtitle')}
                        icon={<HiOutlineServerStack className="empty-state-svg" />}
                        action={(
                            <button type="button" className="btn btn-primary" onClick={() => navigate('/servers')}>
                                {t('pages.dashboardEmpty.action')}
                            </button>
                        )}
                    />
                </div>
            </>
        );
    }

    // ── Global Dashboard ─────────────────────────────────
    if (activeServerId === 'global') {
        const clusterSummaryReady = hasLiveClusterSnapshot || Object.keys(serverStatuses || {}).length > 0;
        const isOnlineCountReady = globalPresenceReady || globalManagedOnlineCount !== null;
        const clusterServerCount = globalStats.serverCount || servers.length;
        const effectiveManagedOnlineCount = globalManagedOnlineCount ?? (globalPresenceReady ? globalOnlineUsers.length : null);
        const effectiveThroughput = throughputSummary.ready ? throughputSummary : clusterThroughput;
        const globalOnlineSummary = globalPresenceReady
            ? t('pages.dashboardCommon.registeredSessionSummary', {
                users: globalAccountSummary.totalUsers,
                sessions: globalOnlineSessionCount,
            })
            : effectiveManagedOnlineCount !== null
                ? t('pages.dashboardCommon.registeredPendingSummary', {
                    users: globalAccountSummary.totalUsers,
                })
                : globalAccountSummary.totalUsers > 0
                ? t('pages.dashboardCommon.registeredPendingSummary', {
                    users: globalAccountSummary.totalUsers,
                })
                : t('pages.dashboardCommon.onlineUsersPending');
        const trafficCards = [
            {
                icon: HiOutlineCloud,
                label: t('pages.dashboardGlobal.cards.todayTraffic'),
                ...(trafficWindowTotals.day.ready ? {
                    animateValue: trafficWindowTotals.day.totalUp + trafficWindowTotals.day.totalDown,
                    renderAnimatedValue: (value) => formatBytes(value),
                    sub: buildTrafficWindowSubtitle(trafficWindowTotals.day, t),
                    upBytes: trafficWindowTotals.day.totalUp,
                    downBytes: trafficWindowTotals.day.totalDown,
                } : {
                    value: '—',
                    sub: t('pages.dashboardCommon.trafficPending'),
                }),
                ...DASHBOARD_ACCENT.primary,
                onClick: () => navigate('/audit?tab=traffic&window=day'),
                skeletonWidth: '8.5rem',
            },
            {
                icon: HiOutlineClock,
                label: t('pages.dashboardGlobal.cards.weekTraffic'),
                ...(trafficWindowTotals.week.ready ? {
                    animateValue: trafficWindowTotals.week.totalUp + trafficWindowTotals.week.totalDown,
                    renderAnimatedValue: (value) => formatBytes(value),
                    sub: buildTrafficWindowSubtitle(trafficWindowTotals.week, t),
                    upBytes: trafficWindowTotals.week.totalUp,
                    downBytes: trafficWindowTotals.week.totalDown,
                } : {
                    value: '—',
                    sub: t('pages.dashboardCommon.trafficPending'),
                }),
                ...DASHBOARD_ACCENT.warning,
                onClick: () => navigate('/audit?tab=traffic&window=week'),
                skeletonWidth: '8.5rem',
            },
            {
                icon: HiOutlineChartBarSquare,
                label: t('pages.dashboardGlobal.cards.monthTraffic'),
                ...(trafficWindowTotals.month.ready ? {
                    animateValue: trafficWindowTotals.month.totalUp + trafficWindowTotals.month.totalDown,
                    renderAnimatedValue: (value) => formatBytes(value),
                    sub: buildTrafficWindowSubtitle(trafficWindowTotals.month, t),
                    upBytes: trafficWindowTotals.month.totalUp,
                    downBytes: trafficWindowTotals.month.totalDown,
                } : {
                    value: '—',
                    sub: t('pages.dashboardCommon.trafficPending'),
                }),
                ...DASHBOARD_ACCENT.primary,
                onClick: () => navigate('/audit?tab=traffic&window=month'),
                skeletonWidth: '8.5rem',
            },
        ];
        const hasOfflineNodes = clusterSummaryReady && clusterServerCount > 0 && globalStats.onlineServers < clusterServerCount;
        const globalHeroKpis = [
            {
                label: t('pages.dashboardHero.kpiOnlineUsers'),
                value: isOnlineCountReady
                    ? Number(effectiveManagedOnlineCount ?? globalStats.totalOnline ?? 0).toLocaleString()
                    : '—',
                meta: globalOnlineSummary,
                onClick: () => setShowOnlineDetail((value) => !value),
                expanded: showOnlineDetail,
            },
            {
                label: t('pages.dashboardHero.kpiNodesOnline'),
                value: clusterSummaryReady
                    ? `${globalStats.onlineServers}/${clusterServerCount}`
                    : `—/${clusterServerCount}`,
                meta: clusterSummaryReady
                    ? t('pages.dashboardGlobal.inboundSummary', {
                        active: globalStats.activeInbounds,
                        total: globalStats.totalInbounds,
                    })
                    : t('pages.dashboardCommon.clusterPending'),
                tone: hasOfflineNodes ? 'warning' : undefined,
                onClick: () => navigate('/servers'),
            },
            {
                label: t('pages.dashboardHero.kpiTotalTraffic'),
                value: formatBytes((globalStats.totalUp || 0) + (globalStats.totalDown || 0)),
                meta: effectiveThroughput.ready
                    ? t('pages.dashboardCommon.throughputSplit', {
                        up: formatBytes(effectiveThroughput.up),
                        down: formatBytes(effectiveThroughput.down),
                    })
                    : t('pages.dashboardCommon.throughputPending'),
                onClick: () => navigate('/audit?tab=traffic'),
            },
        ];

        const allGlobalSectionsHidden = (
            !visibleSections.kpis
            && !visibleSections.trafficWindows
            && !visibleSections.systemTrends
            && !visibleSections.nodeHealth
            && !(showOnlineDetail && visibleSections.onlineSessions)
        );

        return (
            <>
                <Header
                    title={t('pages.dashboardGlobal.title')}
                    icon={<HiOutlineCloud />}
                >
                    {renderDashboardHeaderActions()}
                </Header>
                <div className="page-content page-content--wide page-enter dashboard-page">
                    {isCompactLayout && (
                        <div className="dashboard-mobile-actions" aria-label={locale === 'en-US' ? 'Dashboard actions' : '仪表盘快捷操作'}>
                            <button
                                type="button"
                                className={`btn btn-sm btn-secondary${customizeOpen ? ' is-open' : ''}`}
                                onClick={() => setCustomizeOpen((value) => !value)}
                                aria-expanded={customizeOpen}
                            >
                                <HiOutlineAdjustmentsHorizontal aria-hidden="true" />
                                <span>{opsCopy.dashboard.customizeButton}</span>
                            </button>
                            <button
                                type="button"
                                className="btn btn-sm btn-secondary"
                                onClick={handleExportSnapshot}
                            >
                                <HiOutlineArrowDownTray aria-hidden="true" />
                                <span>{opsCopy.dashboard.exportButton}</span>
                            </button>
                            <button
                                type="button"
                                className={`btn btn-sm btn-secondary${autoRefresh ? ' is-on' : ''}`}
                                onClick={toggleAutoRefresh}
                                aria-pressed={autoRefresh}
                            >
                                <HiOutlineArrowPath aria-hidden="true" />
                                <span>{autoRefresh ? t('pages.dashboardCommon.autoRefreshOn') : t('pages.dashboardCommon.autoRefreshOff')}</span>
                            </button>
                        </div>
                    )}
                    {customizeOpen && (
                        <DashboardCustomizePanel
                            panelId={customizePanelId}
                            opsCopy={opsCopy}
                            visibleSections={visibleSections}
                            onToggle={toggleDashboardSection}
                            onReset={resetDashboardSections}
                            onClose={closeCustomizePanel}
                        />
                    )}
                    {allGlobalSectionsHidden && (
                        <div className="card">
                            <EmptyState
                                size="compact"
                                hideIcon
                                title={opsCopy.dashboard.allSectionsHiddenTitle}
                                subtitle={opsCopy.dashboard.allSectionsHiddenSubtitle}
                                action={(
                                    <button type="button" className="btn btn-secondary btn-sm" onClick={resetDashboardSections}>
                                        {opsCopy.dashboard.resetDefault}
                                    </button>
                                )}
                            />
                        </div>
                    )}
                    {visibleSections.kpis && (
                        <DashboardHero
                            title={t('pages.dashboardGlobal.title')}
                            kpis={globalHeroKpis}
                        />
                    )}
                    {visibleSections.trafficWindows && (
                        <div className="stats-grid dashboard-stats-grid dashboard-traffic-window-grid mb-8">
                            {trafficCards.map((card: any, index: number) => (
                                <StatCard
                                    key={`${card.label || card.kicker || 'global-card'}-${index}`}
                                    card={card}
                                    loading={false}
                                />
                            ))}
                        </div>
                    )}
                    {visibleSections.systemTrends && (
                        <ClusterSystemTrendsCard
                            opsCopy={opsCopy}
                            trends={clusterSystemTrends}
                            throughput={effectiveThroughput}
                            clusterSummaryReady={clusterSummaryReady}
                            onlineServers={globalStats.onlineServers}
                            clusterServerCount={clusterServerCount}
                            throughputPendingLabel={t('pages.dashboardCommon.throughputPending')}
                            clusterPendingLabel={t('pages.dashboardCommon.clusterPending')}
                        />
                    )}

                    {showOnlineDetail && visibleSections.onlineSessions && (
                        <div className="card mb-6">
                            <SectionHeader
                                className="dashboard-section-head"
                                title={t('pages.dashboardGlobal.onlineDetailTitle')}
                                meta={(
                                    <span className="text-sm text-muted">
                                        {t('pages.dashboardCommon.userSessionSummary', {
                                            users: globalOnlineUsers.length,
                                            sessions: globalOnlineSessionCount,
                                        })}
                                    </span>
                                )}
                            />
                            {globalPresenceLoading && !globalPresenceReady ? (
                                <EmptyState
                                    title={t('pages.dashboardCommon.onlineUsersPending')}
                                    size="compact"
                                    hideIcon
                                    action={<button type="button" className="btn btn-secondary btn-sm" onClick={refresh}><HiOutlineArrowPath /> {t('pages.dashboardCommon.refresh')}</button>}
                                />
                            ) : globalOnlineUsers.length === 0 ? (
                                <EmptyState
                                    title={t('pages.dashboardCommon.onlineEmpty')}
                                    size="compact"
                                    hideIcon
                                    action={<button type="button" className="btn btn-secondary btn-sm" onClick={refresh}><HiOutlineArrowPath /> {t('pages.dashboardCommon.refresh')}</button>}
                                />
                            ) : (
                                isCompactLayout ? (
                                    <OnlineUsersMobileList
                                        rows={globalOnlineUsers}
                                        showNodes
                                        limit={MAX_GLOBAL_ONLINE_ROWS}
                                        t={t}
                                        keyPrefix="global-online"
                                    />
                                ) : (
                                    <div className="table-container table-scroll table-scroll-lg overflow-x-auto" role="region" aria-label={t('pages.dashboardGlobal.onlineDetailTitle')} tabIndex={0}>
                                        <table className="table dashboard-online-table">
                                            <thead>
                                                <tr>
                                                    <th className="dashboard-online-label-cell">{t('pages.dashboardCommon.userIdentifier')}</th>
                                                    <th className="dashboard-online-nodes-cell">{t('pages.dashboardGlobal.onlineNodes')}</th>
                                                    <th className="table-cell-right dashboard-online-sessions-cell">{t('pages.dashboardCommon.sessions')}</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {globalOnlineUsers.slice(0, MAX_GLOBAL_ONLINE_ROWS).map((row) => (
                                                    <tr key={`global-online-${row.userId || row.label}`}>
                                                        <td data-label={t('pages.dashboardCommon.userIdentifier')} className="dashboard-online-label-cell">
                                                            <div className="dashboard-online-label" title={row.email ? `${row.displayName} · ${row.email}` : row.displayName}>
                                                                <div className="dashboard-online-name font-medium">{row.displayName}</div>
                                                                {row.email && row.email !== row.displayName && (
                                                                    <div className="dashboard-online-email">{row.email}</div>
                                                                )}
                                                            </div>
                                                        </td>
                                                        <td data-label={t('pages.dashboardGlobal.onlineNodes')} className="dashboard-online-nodes-cell">
                                                            {(() => {
                                                                const nodeLabels = Array.isArray(row?.nodeLabels) ? row.nodeLabels : [];
                                                                return (
                                                                    <div className="flex flex-wrap gap-1.5">
                                                                        {nodeLabels.length === 0 ? (
                                                                            <span className="badge badge-neutral">{t('pages.dashboardCommon.unknownNode')}</span>
                                                                        ) : (
                                                                            nodeLabels.slice(0, 4).map((nodeLabel) => (
                                                                                <span key={`${row.userId || row.label}-${nodeLabel}`} className="badge badge-info">{nodeLabel}</span>
                                                                            ))
                                                                        )}
                                                                        {nodeLabels.length > 4 && <span className="badge badge-neutral">+{nodeLabels.length - 4}</span>}
                                                                    </div>
                                                                );
                                                            })()}
                                                        </td>
                                                        <td data-label={t('pages.dashboardCommon.sessions')} className="table-cell-right font-mono dashboard-online-sessions-cell"><span className="badge badge-success">{row.sessions}</span></td>
                                                    </tr>
                                                ))}
                                                {globalOnlineUsers.length > MAX_GLOBAL_ONLINE_ROWS && (
                                                    <tr><td colSpan={3} className="table-note">{t('pages.dashboardCommon.limitNote', { count: MAX_GLOBAL_ONLINE_ROWS })}</td></tr>
                                                )}
                                            </tbody>
                                        </table>
                                    </div>
                                )
                            )}
                        </div>
                    )}

                    {/* 节点健康网格 */}
                    {visibleSections.nodeHealth && (
                        <div className="mb-6">
                            <SectionHeader
                                className="dashboard-section-head"
                                title={t('pages.dashboardGlobal.nodeHealthTitle')}
                                meta={<span className="text-sm text-muted">{t('pages.dashboardGlobal.nodeCount', { count: servers.length })}</span>}
                            />
                            <NodeHealthGrid servers={servers} serverStatuses={serverStatuses} trendHistory={serverTrendHistory} />
                        </div>
                    )}
                </div>
            </>
        );
    }

    // ── Single Server Dashboard ──────────────────────────
    const totalUp = Number(singleServerTrafficTotals.totalUp || 0);
    const totalDown = Number(singleServerTrafficTotals.totalDown || 0);
    const activeInbounds = inbounds.filter(i => i.enable).length;

    const statCards = [
        {
            icon: HiOutlineCpuChip,
            label: t('pages.dashboardNode.cards.cpuUsage'),
            value: Number.isFinite(status?.cpu) ? `${status.cpu.toFixed(1)}%` : '—',
            ...DASHBOARD_ACCENT.primary,
            skeletonWidth: '5.5rem',
            sparkline: singleServerCpuSparkline,
            sparklineDomain: [0, 100],
        },
        {
            icon: HiOutlineCircleStack,
            label: t('pages.dashboardNode.cards.memoryUsage'),
            value: status?.mem && Number(status.mem.total) > 0
                ? `${((Number(status.mem.current || 0) / Number(status.mem.total)) * 100).toFixed(1)}%`
                : '—',
            sub: status?.mem && Number(status.mem.total) > 0
                ? `${formatBytes(status.mem.current)} / ${formatBytes(status.mem.total)}`
                : '',
            ...DASHBOARD_ACCENT.primary,
            skeletonWidth: '7rem',
        },
        { icon: HiOutlineClock, label: t('pages.dashboardNode.cards.runtime'), value: status ? formatUptime(status.uptime, locale) : '—', ...DASHBOARD_ACCENT.success, skeletonWidth: '8rem' },
        {
            icon: HiOutlineArrowsUpDown,
            label: t('pages.dashboardNode.cards.totalTraffic'),
            animateValue: totalUp + totalDown,
            renderAnimatedValue: (value) => formatBytes(value),
            sub: t('pages.dashboardCommon.trafficSplit', { up: formatBytes(totalUp), down: formatBytes(totalDown) }),
            ...DASHBOARD_ACCENT.primary,
            skeletonWidth: '8rem',
        },
        { icon: HiOutlineSignal, label: t('pages.dashboardNode.cards.inbounds'), value: `${activeInbounds} / ${inbounds.length}`, sub: t('pages.dashboardCommon.enabledTotal'), ...DASHBOARD_ACCENT.warning, onClick: () => navigate('/inbounds'), skeletonWidth: '6.5rem' },
        {
            icon: HiOutlineUsers,
            label: t('pages.dashboardNode.cards.onlineUsers'),
            animateValue: onlineCount,
            renderAnimatedValue: (value) => String(value),
            sub: showOnlineDetail ? t('pages.dashboardCommon.hideDetail') : t('pages.dashboardCommon.showDetail'),
            onClick: () => setShowOnlineDetail((v) => !v),
            ...DASHBOARD_ACCENT.primary,
            skeletonWidth: '5.5rem',
        },
    ];
    return (
        <>
            <Header
                title={activeServer?.name || t('pages.dashboardNode.title')}
            >
                {renderDashboardHeaderActions()}
            </Header>
            <div className="page-content page-content--wide page-enter dashboard-page">
                {customizeOpen && (
                    <DashboardCustomizePanel
                        panelId={customizePanelId}
                        opsCopy={opsCopy}
                        visibleSections={visibleSections}
                        onToggle={toggleDashboardSection}
                        onReset={resetDashboardSections}
                        onClose={closeCustomizePanel}
                    />
                )}
                {visibleSections.kpis && (
                    <div className="stats-grid dashboard-stats-grid">
                        {statCards.map((card: any, index: number) => (
                            <StatCard
                                key={`${card.label || card.kicker || 'node-card'}-${index}`}
                                card={card}
                                loading={loading}
                            />
                        ))}
                    </div>
                )}

                {showOnlineDetail && visibleSections.onlineSessions && (
                    <div className="card mb-6">
                        <SectionHeader
                            className="dashboard-section-head"
                            title={t('pages.dashboardNode.onlineDetailTitle')}
                            meta={<span className="text-sm text-muted">{t('pages.dashboardCommon.userSessionSummary', { users: onlineUsers.length, sessions: onlineSessionCount })}</span>}
                        />
                        {loading && onlineUsers.length === 0 ? (
                            <div className="p-6 flex items-center justify-center">
                                <span className="spinner" />
                            </div>
                        ) : onlineUsers.length === 0 ? (
                            <EmptyState
                                title={t('pages.dashboardCommon.onlineEmpty')}
                                size="compact"
                                hideIcon
                                action={<button type="button" className="btn btn-secondary btn-sm" onClick={refresh}><HiOutlineArrowPath /> {t('pages.dashboardCommon.refresh')}</button>}
                            />
                        ) : (
                            isCompactLayout ? (
                                <OnlineUsersMobileList
                                    rows={onlineUsers}
                                    limit={MAX_SINGLE_ONLINE_ROWS}
                                    t={t}
                                    keyPrefix="single-online"
                                />
                            ) : (
                                <div className="table-container table-scroll table-scroll-md overflow-x-auto" role="region" aria-label={t('pages.dashboardHero.kpiOnlineUsers')} tabIndex={0}>
                                    <table className="table dashboard-online-table">
                                        <thead>
                                            <tr>
                                                <th className="dashboard-online-label-cell">{t('pages.dashboardCommon.userIdentifier')}</th>
                                                <th className="table-cell-right dashboard-online-sessions-cell">{t('pages.dashboardCommon.sessions')}</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                                {onlineUsers.slice(0, MAX_SINGLE_ONLINE_ROWS).map((row) => (
                                                    <tr key={`single-online-${row.userId || row.label}`}>
                                                        <td data-label={t('pages.dashboardCommon.userIdentifier')} className="dashboard-online-label-cell">
                                                            <div className="dashboard-online-label" title={row.email ? `${row.displayName} · ${row.email}` : row.displayName}>
                                                                <div className="dashboard-online-name font-medium">{row.displayName}</div>
                                                                {row.email && row.email !== row.displayName && (
                                                                    <div className="dashboard-online-email">{row.email}</div>
                                                                )}
                                                            </div>
                                                        </td>
                                                    <td data-label={t('pages.dashboardCommon.sessions')} className="table-cell-right font-mono dashboard-online-sessions-cell"><span className="badge badge-success">{row.sessions}</span></td>
                                                </tr>
                                            ))}
                                            {onlineUsers.length > MAX_SINGLE_ONLINE_ROWS && (
                                                <tr><td colSpan={2} className="table-note">{t('pages.dashboardCommon.limitNote', { count: MAX_SINGLE_ONLINE_ROWS })}</td></tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            )
                        )}
                    </div>
                )}

                {/* Inbound Summary */}
                <div className="card mb-6">
                    <SectionHeader
                        className="dashboard-section-head"
                        title={t('pages.dashboardNode.inboundsTitle')}
                        meta={<span className="text-sm text-muted">{t('pages.dashboardNode.inboundsCount', { count: inbounds.length })}</span>}
                    />
                    {loading && inbounds.length === 0 ? (
                        <div className="p-6 flex items-center justify-center">
                            <span className="spinner" />
                        </div>
                    ) : inbounds.length === 0 ? (
                        <div className="table-container border-none overflow-x-auto p-4">
                            <EmptyState
                                title={t('pages.dashboardNode.inboundsEmpty')}
                                subtitle={t('pages.dashboardNode.inboundsEmptySubtitle')}
                                size="compact"
                                action={<button type="button" className="btn btn-secondary btn-sm" onClick={refresh}><HiOutlineArrowPath /> {t('pages.dashboardCommon.refresh')}</button>}
                            />
                        </div>
                    ) : isCompactLayout ? (
                        <InboundSummaryMobileList inbounds={inbounds} loading={loading} t={t} />
                    ) : (
                        <div className="table-container border-none overflow-x-auto" role="region" aria-label={t('pages.dashboardNode.inboundsTitle')} tabIndex={0}>
                            <table className="table dashboard-inbound-summary-table">
                                <thead>
                                    <tr>
                                        <th>{t('pages.dashboardNode.tableRemark')}</th>
                                        <th className="table-cell-center dashboard-inbound-protocol-column">{t('pages.dashboardNode.tableProtocol')}</th>
                                        <th className="table-cell-right dashboard-inbound-port-column">{t('pages.dashboardNode.tablePort')}</th>
                                        <th className="table-cell-center dashboard-inbound-status-column">{t('pages.dashboardNode.tableStatus')}</th>
                                        <th className="table-cell-right dashboard-inbound-up-column">{t('pages.dashboardNode.tableUp')}</th>
                                        <th className="table-cell-right dashboard-inbound-down-column">{t('pages.dashboardNode.tableDown')}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {inbounds.slice(0, 10).map((ib) => (
                                        <tr key={ib.id}>
                                            <td data-label={t('pages.dashboardNode.tableRemark')} className="font-medium text-primary truncate max-w-[200px]">{ib.remark || '—'}</td>
                                            <td data-label={t('pages.dashboardNode.tableProtocol')} className="table-cell-center dashboard-inbound-protocol-cell"><span className="badge badge-info">{ib.protocol}</span></td>
                                            <td data-label={t('pages.dashboardNode.tablePort')} className="table-cell-right font-mono dashboard-inbound-port-cell">{ib.port}</td>
                                            <td data-label={t('pages.dashboardNode.tableStatus')} className="table-cell-center dashboard-inbound-status-cell">
                                                <span className={`badge ${ib.enable ? 'badge-success' : 'badge-danger'}`}>{ib.enable ? t('pages.dashboardNode.statusEnabled') : t('pages.dashboardNode.statusDisabled')}</span>
                                            </td>
                                            <td data-label={t('pages.dashboardNode.tableUp')} className="table-cell-right font-mono dashboard-inbound-up-cell">
                                                {loading ? <div className="skeleton ml-auto" style={{ width: '4.5rem', height: '1rem' }} /> : formatBytes(ib.up)}
                                            </td>
                                            <td data-label={t('pages.dashboardNode.tableDown')} className="table-cell-right font-mono dashboard-inbound-down-cell">
                                                {loading ? <div className="skeleton ml-auto" style={{ width: '4.5rem', height: '1rem' }} /> : formatBytes(ib.down)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>

                {/* CPU History Chart */}
                {visibleSections.systemTrends && (
                    <div className="card mb-6">
                        <SectionHeader
                            className="dashboard-section-head"
                            title={t('pages.dashboardNode.cpuChartTitle')}
                        />
                        <div className="w-full dashboard-chart py-5">
                            {loading && cpuHistory.length === 0 ? (
                                <div className="w-full h-full flex flex-col gap-4 px-6">
                                    <div className="skeleton w-full h-full opacity-10" />
                                </div>
                            ) : (
                                <Suspense fallback={<div className="skeleton w-full h-full opacity-10" />}>
                                    <CpuHistoryChart cpuHistory={cpuHistory} endTick={cpuChartEndTick} t={t} />
                                </Suspense>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </>
    );
}
