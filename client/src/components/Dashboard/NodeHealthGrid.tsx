/**
 * NodeHealthGrid — 节点健康状态网格
 *
 * 以色彩编码的磁贴展示每个节点的实时状态，
 * 支持 hover 显示详细信息，点击可导航到节点管理。
 */

import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { formatBytes, getErrorMessage } from '../../utils/format';
import { resolveNodeFlag, resolveServerFlag } from '../../utils/accessGeo';
import { useI18n } from '../../contexts/LanguageContext';
import EmptyState from '../UI/EmptyState';
import CountryFlag from '../UI/CountryFlag';
import api from '../../api/client';
import toast from 'react-hot-toast';
import {
    HiOutlineServerStack,
    HiOutlineSignal,
    HiOutlineXMark,
    HiOutlineBolt,
    HiOutlineArrowPath,
} from 'react-icons/hi2';

// 6 is the LCM of desktop (3 cols), tablet (2 cols), and mobile (1 col),
// so collapsed priority view always fills complete grid rows with no trailing blank slots.
const NODE_HEALTH_INITIAL_LIMIT = 6;
const NODE_HEALTH_DENSE_LIMIT = 6;
const NODE_HEALTH_DENSE_THRESHOLD = 8;
const NODE_HEALTH_SORT_STORAGE_KEY = 'nms_node_health_sort_v1';

type NodeHealthStatusBucket = 'healthy' | 'warning' | 'critical' | 'offline';
type NodeHealthSortKey = 'priority' | 'cpu' | 'memory' | 'online' | 'name';

function readStoredNodeSort(): NodeHealthSortKey {
    try {
        const stored = sessionStorage.getItem(NODE_HEALTH_SORT_STORAGE_KEY);
        if (stored === 'priority' || stored === 'cpu' || stored === 'memory' || stored === 'online' || stored === 'name') {
            return stored;
        }
    } catch {
        // Ignore restricted storage
    }
    return 'priority';
}

interface NodeHealthCopy {
    searchPlaceholder: string;
    healthy: string;
    warning: string;
    offline: string;
    critical: string;
    shown: string;
    showAll: string;
    collapse: string;
    denseMode: string;
    noMatch: string;
    addNode: string;
    clearFilter: string;
    authFailed: string;
    connectionRefused: string;
    connectTimeout: string;
    networkError: string;
    panelRequestFailed: string;
    inspectHint: string;
    filterByStatus: string;
    sortLabel: string;
    sortPriority: string;
    sortCpu: string;
    sortMemory: string;
    sortOnline: string;
    sortName: string;
}

function getNodeHealthCopy(locale: string): NodeHealthCopy {
    return locale === 'en-US'
        ? {
            searchPlaceholder: 'Search nodes',
            healthy: 'Healthy',
            warning: 'Watch',
            offline: 'Offline',
            critical: 'Critical',
            shown: 'Showing {shown}/{total}',
            showAll: 'Show all',
            collapse: 'Collapse',
            denseMode: 'Priority view',
            noMatch: 'No matching nodes',
            addNode: 'Add Node',
            clearFilter: 'Clear filter',
            authFailed: 'Credentials rejected',
            connectionRefused: 'Connection refused',
            connectTimeout: 'Connection timed out',
            networkError: 'Network error',
            panelRequestFailed: 'Panel request failed',
            inspectHint: 'Open node details to inspect and retry.',
            filterByStatus: 'Filter nodes by status',
            sortLabel: 'Sort nodes',
            sortPriority: 'Priority',
            sortCpu: 'CPU: High to Low',
            sortMemory: 'Memory: High to Low',
            sortOnline: 'Online users',
            sortName: 'Name: A–Z',
        }
        : {
            searchPlaceholder: '搜索节点',
            healthy: '正常',
            warning: '关注',
            offline: '离线',
            critical: '异常',
            shown: '显示 {shown}/{total}',
            showAll: '展开全部',
            collapse: '收起',
            denseMode: '重点视图',
            noMatch: '没有匹配节点',
            addNode: '前往添加节点',
            clearFilter: '清空筛选',
            authFailed: '凭据无效',
            connectionRefused: '节点拒绝连接',
            connectTimeout: '连接超时',
            networkError: '网络异常',
            panelRequestFailed: '面板请求失败',
            inspectHint: '打开节点详情检查配置并重试。',
            filterByStatus: '按节点状态筛选',
            sortLabel: '节点排序',
            sortPriority: '优先异常',
            sortCpu: 'CPU 降序',
            sortMemory: '内存降序',
            sortOnline: '在线用户',
            sortName: '名称排序',
        };
}

interface NodeColorInfo {
    tone: 'success' | 'warning' | 'danger';
    dot: string;
    label: string;
}

function getNodeColor(serverData: any, t: (key: string, params?: Record<string, any>) => string): NodeColorInfo {
    if (!serverData?.online) {
        if (serverData?.reasonCode === 'auth_failed') {
            return { tone: 'warning', dot: 'var(--accent-warning)', label: t('pages.nodeHealth.statusAuthFailed') };
        }
        return { tone: 'danger', dot: 'var(--accent-danger)', label: t('pages.nodeHealth.statusOffline') };
    }
    const cpu = serverData.status?.cpu ?? 0;
    if (cpu > 85) return { tone: 'danger', dot: 'var(--accent-danger)', label: t('pages.nodeHealth.statusHighLoad') };
    if (cpu > 70) return { tone: 'warning', dot: 'var(--accent-warning)', label: t('pages.nodeHealth.statusElevated') };
    return { tone: 'success', dot: 'var(--accent-success)', label: t('pages.nodeHealth.statusHealthy') };
}

function getNodeFailureCopy(serverData: any, copy: NodeHealthCopy): string {
    const labels: Record<string, string> = {
        auth_failed: copy.authFailed,
        connection_refused: copy.connectionRefused,
        connect_timeout: copy.connectTimeout,
        network_error: copy.networkError,
        dns_error: copy.networkError,
        panel_request_failed: copy.panelRequestFailed,
    };
    return labels[String(serverData?.reasonCode || '').trim()] || copy.offline;
}

interface SparklineData {
    path: string;
    fill: string;
    last: { x: number; y: number };
    lastValue: number;
}

function buildSparkline(points: any[], width = 132, height = 34, padding = 3): SparklineData | null {
    const values = (Array.isArray(points) ? points : [])
        .map((item) => Math.max(0, Math.min(100, Number(item?.cpu || 0))));
    if (values.length < 2) return null;

    const drawableWidth = Math.max(1, width - (padding * 2));
    const drawableHeight = Math.max(1, height - (padding * 2));
    const step = drawableWidth / (values.length - 1);
    const coords = values.map((value, index) => ({
        x: padding + (step * index),
        y: padding + (((100 - value) / 100) * drawableHeight),
    }));

    const path = coords
        .map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
        .join(' ');
    const first = coords[0];
    const last = coords[coords.length - 1];
    const fill = `${path} L ${last.x.toFixed(2)} ${(height - padding).toFixed(2)} L ${first.x.toFixed(2)} ${(height - padding).toFixed(2)} Z`;

    return {
        path,
        fill,
        last,
        lastValue: values[values.length - 1],
    };
}

function getNodePriority(entry: any): number {
    if (!entry?.serverData?.online) return 0;
    if (entry.tone === 'danger') return 1;
    if (entry.tone === 'warning') return 2;
    return 3;
}

interface NodeTileProps {
    server: any;
    serverData: any;
    trend?: any[];
    showSparkline?: boolean;
    ping?: { latencyMs: number; online: boolean };
}

function NodeTile({ server, serverData, trend = [], showSparkline = false, ping }: NodeTileProps) {
    const navigate = useNavigate();
    const { t, locale } = useI18n();
    const copy = getNodeHealthCopy(locale);
    const color = getNodeColor(serverData, t);
    const isOnline = serverData?.online;
    const cpu = serverData?.status?.cpu ?? 0;
    const mem = serverData?.status?.mem;
    const memPercent = mem && mem.total > 0 ? ((mem.current / mem.total) * 100) : 0;
    const trafficReady = serverData?.managedTrafficReady === true;
    const traffic = trafficReady ? Number(serverData?.managedTrafficTotal || 0) : null;
    const remarkPreview = Array.isArray(serverData?.nodeRemarkPreview)
        ? serverData.nodeRemarkPreview
        : Array.isArray(serverData?.nodeRemarks)
            ? serverData.nodeRemarks.slice(0, 2)
            : [];
    const extraRemarkCount = Math.max(0, Number(serverData?.nodeRemarkCount || 0) - remarkPreview.length);
    const remarksTitle = Array.isArray(serverData?.nodeRemarks) ? serverData.nodeRemarks.join(' / ') : '';
    const nodeDisplayName = String(server?.name || server?.url || server?.id || '').trim();
    const isMaintenance = String(server?.health || '').trim().toLowerCase() === 'maintenance';
    const resolvedToneLabel = isMaintenance
        ? (locale === 'en-US' ? 'Maintenance' : '维护中')
        : (String(color.label || '').trim() || (isOnline ? copy.healthy : copy.offline));
    const failureHeadline = isMaintenance
        ? (locale === 'en-US' ? 'Scheduled maintenance' : '节点处于维护模式')
        : (() => {
            const raw = getNodeFailureCopy(serverData, copy);
            if (raw === resolvedToneLabel) {
                return locale === 'en-US' ? 'Panel unreachable' : '暂无法连接节点面板';
            }
            return raw;
        })();
    const failureHint = isMaintenance
        ? (locale === 'en-US' ? 'Hidden from end-user subscriptions. Click to manage.' : '已暂停普通用户调度，点击查看节点详情。')
        : copy.inspectHint;
    const statusLabel = nodeDisplayName ? `${nodeDisplayName} — ${resolvedToneLabel}` : resolvedToneLabel;
    const sparkline = buildSparkline(trend);
    const handleOpen = () => navigate(`/servers/${server.id}`);
    const handleKeyDown = (event: React.KeyboardEvent) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            handleOpen();
        } else if (event.key === ' ') {
            event.preventDefault();
        }
    };
    const handleKeyUp = (event: React.KeyboardEvent) => {
        if (event.key === ' ') {
            event.preventDefault();
            handleOpen();
        }
    };

    return (
        <div
            className="node-health-tile"
            onClick={handleOpen}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            role="button"
            tabIndex={0}
            aria-label={statusLabel}
            style={{
                ['--node-color' as any]: color.dot,
            }}
            data-tone={color.tone}
        >
            <div className="node-health-tile-head">
                <div className="node-health-tile-title">
                    {isOnline
                        ? <HiOutlineSignal className="w-4 h-4 shrink-0" style={{ color: color.dot }} />
                        : <HiOutlineXMark className="w-4 h-4 shrink-0" style={{ color: color.dot }} />
                    }
                    <div className="node-health-tile-heading">
                        <span className="node-health-tile-name">
                            <CountryFlag flag={resolveServerFlag(server)} label={server.name} />
                            {server.name}
                        </span>
                        {remarkPreview.length > 0 && (
                            <div className="node-health-tile-remarks" title={remarksTitle}>
                                {remarkPreview.map((remark: string) => (
                                    <span key={`${server.id}-${remark}`} className="node-health-tile-remark">
                                        <CountryFlag flag={resolveNodeFlag(remark, server)} label={remark} />
                                        {remark}
                                    </span>
                                ))}
                                {extraRemarkCount > 0 && (
                                    <span className="node-health-tile-remark node-health-tile-remark-muted">
                                        +{extraRemarkCount}
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                </div>
                <div className="flex items-center gap-1.5">
                    {ping && (
                        <span
                            className={`badge inline-flex items-center gap-1 ${ping.latencyMs > 0 && ping.latencyMs < 150 ? 'badge-success' : (ping.latencyMs > 0 && ping.latencyMs < 350 ? 'badge-warning' : 'badge-danger')}`}
                            title={ping.latencyMs > 0 ? (locale === 'en-US' ? `RTT Latency: ${ping.latencyMs}ms` : `实时探测延迟: ${ping.latencyMs}ms`) : (locale === 'en-US' ? 'Probe Timeout' : '探测超时')}
                        >
                            <HiOutlineBolt className="w-3.5 h-3.5 shrink-0" />
                            {ping.latencyMs > 0 ? `${ping.latencyMs}ms` : (locale === 'en-US' ? 'Timeout' : '超时')}
                        </span>
                    )}
                    <span className="node-health-tone-pill">{resolvedToneLabel}</span>
                </div>
            </div>

            {isOnline ? (
                <div className="node-health-tile-meta">
                    <div className="node-health-metric-cell">
                        <div className="node-health-metric-label">{t('pages.nodeHealth.cpu')}</div>
                        <div className={`node-health-tile-value ${cpu > 85 ? 'text-danger' : cpu > 70 ? 'text-warning' : 'text-primary'}`}>
                            {cpu.toFixed(1)}%
                        </div>
                        <div className="node-health-metric-bar" aria-hidden="true">
                            <span
                                className="node-health-metric-bar-fill"
                                style={{
                                    width: `${Math.max(3, Math.min(100, cpu))}%`,
                                    background: cpu > 85 ? 'var(--accent-danger)' : cpu > 70 ? 'var(--accent-warning)' : 'var(--meter-fill)',
                                }}
                            />
                        </div>
                    </div>
                    <div className="node-health-metric-cell">
                        <div className="node-health-metric-label">{t('pages.nodeHealth.memory')}</div>
                        <div className={`node-health-tile-value ${memPercent > 85 ? 'text-danger' : memPercent > 75 ? 'text-warning' : 'text-primary'}`}>
                            {memPercent.toFixed(1)}%
                        </div>
                        <div className="node-health-metric-bar" aria-hidden="true">
                            <span
                                className="node-health-metric-bar-fill"
                                style={{
                                    width: `${Math.max(3, Math.min(100, memPercent))}%`,
                                    background: memPercent > 85 ? 'var(--accent-danger)' : memPercent > 75 ? 'var(--accent-warning)' : 'var(--meter-fill)',
                                }}
                            />
                        </div>
                    </div>
                    <div className="node-health-metric-cell">
                        <div className="node-health-metric-label">{t('pages.nodeHealth.onlineUsers')}</div>
                        <div className="node-health-tile-value">
                            {serverData?.managedOnlineCount ?? serverData?.onlineCount ?? serverData?.onlineSessionCount ?? 0}
                        </div>
                    </div>
                    <div className="node-health-metric-cell">
                        <div className="node-health-metric-label">{t('pages.nodeHealth.traffic')}</div>
                        <div className="node-health-tile-value">
                            {trafficReady && traffic !== null ? formatBytes(traffic) : '—'}
                        </div>
                    </div>
                </div>
            ) : (
                <div className="node-health-tile-message">
                    <strong>{failureHeadline}</strong>
                    <span>{failureHint}</span>
                </div>
            )}

            {showSparkline && sparkline && (
                <div className="node-health-sparkline-shell" aria-hidden="true">
                    <div className="node-health-sparkline-copy">
                        <span>{t('pages.nodeHealth.cpuSamples')}</span>
                        <strong>{sparkline.lastValue.toFixed(1)}%</strong>
                    </div>
                    <svg
                        className="node-health-sparkline"
                        viewBox="0 0 132 34"
                        preserveAspectRatio="none"
                    >
                        <path className="node-health-sparkline-fill" d={sparkline.fill} />
                        <path className="node-health-sparkline-path" d={sparkline.path} />
                        <circle
                            className="node-health-sparkline-dot"
                            cx={sparkline.last.x}
                            cy={sparkline.last.y}
                            r="2.6"
                        />
                    </svg>
                </div>
            )}
        </div>
    );
}

function SkeletonTile() {
    return (
        <div className="node-health-skeleton">
            <div className="node-health-skeleton-head">
                <div className="node-health-skeleton-title">
                    <div className="skeleton node-health-skeleton-bar w-4 h-4 rounded" />
                    <div className="skeleton node-health-skeleton-bar w-20" />
                </div>
                <div className="skeleton node-health-skeleton-pill" />
            </div>
            <div className="node-health-skeleton-meta">
                {[1, 2, 3, 4].map(i => (
                    <div className="node-health-skeleton-metric" key={i}>
                        <div className="skeleton node-health-skeleton-metric-label" />
                        <div className="skeleton node-health-skeleton-metric-value" />
                    </div>
                ))}
            </div>
        </div>
    );
}

interface NodeHealthGridProps {
    servers: any[];
    serverStatuses?: Record<string, any>;
    trendHistory?: Record<string, any[]>;
}

export default function NodeHealthGrid({ servers, serverStatuses, trendHistory = {} }: NodeHealthGridProps) {
    const { t, locale } = useI18n();
    const navigate = useNavigate();
    const copy = getNodeHealthCopy(locale);
    const [expanded, setExpanded] = useState(false);
    const [query, setQuery] = useState('');
    const [statusFilter, setStatusFilter] = useState<NodeHealthStatusBucket | 'all'>('all');
    const [sortBy, setSortBy] = useState<NodeHealthSortKey>(() => readStoredNodeSort());
    const [pinging, setPinging] = useState(false);
    const [pingResults, setPingResults] = useState<Record<string, { latencyMs: number; online: boolean }>>({});

    const handleSortChange = (next: NodeHealthSortKey) => {
        setSortBy(next);
        try {
            sessionStorage.setItem(NODE_HEALTH_SORT_STORAGE_KEY, next);
        } catch {
            // Ignore storage errors
        }
    };

    const toggleStatusFilter = (bucket: NodeHealthStatusBucket) => {
        setStatusFilter((current) => (current === bucket ? 'all' : bucket));
    };

    const handlePingAll = async () => {
        setPinging(true);
        try {
            const res = await api.post('/servers/ping-all');
            if (res.data?.success && res.data?.results) {
                setPingResults(res.data.results);
            }
        } catch (err) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Failed to ping nodes' : '节点测速失败', locale));
        } finally {
            setPinging(false);
        }
    };
    const safeServers = useMemo(() => (Array.isArray(servers) ? servers : []), [servers]);
    const hasStatuses = Boolean(serverStatuses && Object.keys(serverStatuses).length > 0);
    const entries = useMemo(() => (
        safeServers.map((server) => {
            const serverData = serverStatuses?.[server.id];
            const color = getNodeColor(serverData, t);
            const remarks = Array.isArray(serverData?.nodeRemarks)
                ? serverData.nodeRemarks
                : [];
            let bucket: NodeHealthStatusBucket = 'healthy';
            if (!serverData?.online && color.tone === 'warning') {
                bucket = 'warning';
            } else if (!serverData?.online) {
                bucket = 'offline';
            } else if (color.tone === 'danger') {
                bucket = 'critical';
            } else if (color.tone === 'warning') {
                bucket = 'warning';
            }
            const cpuValue = serverData?.online ? Number(serverData?.status?.cpu ?? 0) : -1;
            const mem = serverData?.status?.mem;
            const memValue = serverData?.online && mem && Number(mem.total) > 0
                ? (Number(mem.current || 0) / Number(mem.total)) * 100
                : -1;
            const onlineValue = serverData?.online
                ? Number(serverData?.managedOnlineCount ?? serverData?.onlineCount ?? serverData?.onlineSessionCount ?? 0)
                : -1;
            return {
                server,
                serverData,
                tone: color.tone,
                bucket,
                cpuValue,
                memValue,
                onlineValue,
                label: color.label,
                searchable: [
                    server.name,
                    server.id,
                    serverData?.name,
                    serverData?.error,
                    ...remarks,
                ].filter(Boolean).join(' ').toLowerCase(),
            };
        }).sort((a, b) => {
            if (sortBy === 'cpu') {
                const delta = b.cpuValue - a.cpuValue;
                if (delta !== 0) return delta;
            } else if (sortBy === 'memory') {
                const delta = b.memValue - a.memValue;
                if (delta !== 0) return delta;
            } else if (sortBy === 'online') {
                const delta = b.onlineValue - a.onlineValue;
                if (delta !== 0) return delta;
            } else if (sortBy === 'name') {
                return String(a.server?.name || '').localeCompare(String(b.server?.name || ''), locale);
            } else {
                const priorityDelta = getNodePriority(a) - getNodePriority(b);
                if (priorityDelta !== 0) return priorityDelta;
            }
            return String(a.server?.name || '').localeCompare(String(b.server?.name || ''), locale);
        })
    ), [locale, serverStatuses, safeServers, sortBy, t]);
    const normalizedQuery = query.trim().toLowerCase();
    const hasActiveFilter = Boolean(normalizedQuery) || statusFilter !== 'all';
    const denseMode = entries.length > NODE_HEALTH_DENSE_THRESHOLD && !hasActiveFilter && !expanded;
    const initialLimit = denseMode ? NODE_HEALTH_DENSE_LIMIT : NODE_HEALTH_INITIAL_LIMIT;
    const filteredEntries = entries.filter((entry) => {
        if (statusFilter !== 'all' && entry.bucket !== statusFilter) return false;
        if (normalizedQuery && !entry.searchable.includes(normalizedQuery)) return false;
        return true;
    });
    const visibleEntries = expanded || hasActiveFilter
        ? filteredEntries
        : filteredEntries.slice(0, initialLimit);
    const summary = entries.reduce((acc, entry) => {
        acc[entry.bucket] += 1;
        return acc;
    }, { healthy: 0, warning: 0, critical: 0, offline: 0 });
    const canToggle = !hasActiveFilter && filteredEntries.length > initialLimit;
    const shownLabel = copy.shown
        .replace('{shown}', String(visibleEntries.length))
        .replace('{total}', String(filteredEntries.length));

    if (safeServers.length === 0) {
        return (
            <div className="card node-health-empty-shell">
                <EmptyState
                    title={t('pages.nodeHealth.empty')}
                    size="compact"
                    icon={<HiOutlineServerStack className="node-health-empty-icon" />}
                    action={(
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/servers')}>
                            {copy.addNode}
                        </button>
                    )}
                />
            </div>
        );
    }

    return (
        <div className="node-health-panel">
            <div className="node-health-workbench">
                <div className="node-health-summary-strip" role="group" aria-label={copy.filterByStatus}>
                    {([
                        { bucket: 'healthy' as const, tone: 'success', label: copy.healthy, count: summary.healthy },
                        { bucket: 'warning' as const, tone: 'warning', label: copy.warning, count: summary.warning },
                        { bucket: 'critical' as const, tone: 'danger', label: copy.critical, count: summary.critical },
                        { bucket: 'offline' as const, tone: 'neutral', label: copy.offline, count: summary.offline },
                    ]).map((item) => {
                        const isActive = statusFilter === item.bucket;
                        return (
                            <button
                                key={item.bucket}
                                type="button"
                                className={`node-health-summary-item${isActive ? ' is-active' : ''}`}
                                data-tone={item.tone}
                                aria-pressed={isActive}
                                disabled={!hasStatuses}
                                onClick={() => toggleStatusFilter(item.bucket)}
                            >
                                <span>{item.label}</span>
                                <strong>{hasStatuses ? item.count : '—'}</strong>
                            </button>
                        );
                    })}
                </div>

                <div className="node-health-toolbar">
                    <input name="nodeHealthGridSearchPlaceholder"
                        className="form-input node-health-search"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === 'Escape' && (query || statusFilter !== 'all')) {
                                event.preventDefault();
                                setQuery('');
                                setStatusFilter('all');
                            }
                        }}
                        placeholder={copy.searchPlaceholder}
                        aria-label={copy.searchPlaceholder}
                    />
                    <select
                        name="nodeHealthSortBy"
                        className="form-select node-health-sort"
                        aria-label={copy.sortLabel}
                        value={sortBy}
                        onChange={(event) => handleSortChange(event.target.value as NodeHealthSortKey)}
                    >
                        <option value="priority">{copy.sortPriority}</option>
                        <option value="cpu">{copy.sortCpu}</option>
                        <option value="memory">{copy.sortMemory}</option>
                        <option value="online">{copy.sortOnline}</option>
                        <option value="name">{copy.sortName}</option>
                    </select>
                    {denseMode && <span className="node-health-density-pill">{copy.denseMode}</span>}
                    <button
                        type="button"
                        className="btn btn-secondary btn-sm flex items-center gap-1"
                        onClick={handlePingAll}
                        disabled={pinging}
                        title={locale === 'en-US' ? 'Test Latency for All Nodes' : '测试全部节点延迟'}
                    >
                        {pinging ? <HiOutlineArrowPath className="spinning w-3.5 h-3.5" /> : <HiOutlineBolt className="w-3.5 h-3.5" />}
                        <span>{locale === 'en-US' ? 'Ping All' : '全部测速'}</span>
                    </button>
                    {(hasActiveFilter || expanded || visibleEntries.length !== entries.length) && (
                        <span className="node-health-visible-count">{shownLabel}</span>
                    )}
                    {hasActiveFilter && (
                        <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => {
                                setQuery('');
                                setStatusFilter('all');
                            }}
                        >
                            {copy.clearFilter}
                        </button>
                    )}
                    {canToggle && (
                        <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setExpanded((value) => !value)}
                        >
                            {expanded ? copy.collapse : copy.showAll}
                        </button>
                    )}
                </div>
            </div>

            <div className={`node-health-grid ${expanded || hasActiveFilter ? 'is-expanded' : 'is-compact'} ${denseMode ? 'is-dense' : ''} ${(hasStatuses ? visibleEntries.length : Math.min(safeServers.length, initialLimit)) === 2 || (hasStatuses ? visibleEntries.length : Math.min(safeServers.length, initialLimit)) === 4 ? 'node-health-grid--balanced-2' : ''}`}>
                {hasStatuses ? (
                    visibleEntries.length > 0 ? (
                        visibleEntries.map(({ server, serverData }) => (
                            <NodeTile
                                key={server.id}
                                server={server}
                                serverData={serverData}
                                ping={pingResults[server.id]}
                                trend={trendHistory?.[server.id] || []}
                                showSparkline={expanded}
                            />
                        ))
                    ) : (
                        <div className="card node-health-empty-shell">
                            <EmptyState
                                title={copy.noMatch}
                                size="compact"
                                hideIcon
                                action={(
                                    <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => {
                                            setQuery('');
                                            setStatusFilter('all');
                                        }}
                                    >
                                        {copy.clearFilter}
                                    </button>
                                )}
                            />
                        </div>
                    )
                ) : (
                    safeServers.slice(0, initialLimit).map(server => (
                        <SkeletonTile key={server.id} />
                    ))
                )}
            </div>
        </div>
    );
}
