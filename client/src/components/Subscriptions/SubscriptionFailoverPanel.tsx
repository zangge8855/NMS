import React, { useCallback, useEffect, useState } from 'react';
import {
    HiOutlineArrowPath,
    HiOutlineExclamationTriangle,
    HiOutlineSignal,
} from 'react-icons/hi2';
import toast from 'react-hot-toast';
import api from '../../api/client';
import { useI18n } from '../../contexts/LanguageContext';
import EmptyState from '../UI/EmptyState';
import { formatDateTime, getErrorMessage } from '../../utils/format';

export interface SubscriptionFailoverPanelProps {
    canProbe?: boolean;
}

export default function SubscriptionFailoverPanel({ canProbe = false }: SubscriptionFailoverPanelProps) {
    const { locale } = useI18n();
    const isEn = locale === 'en-US';

    const [loading, setLoading] = useState(true);
    const [probing, setProbing] = useState(false);
    const [statusFilter, setStatusFilter] = useState<'all' | 'excluded' | 'failed' | 'udp'>('all');
    const [data, setData] = useState<any>(null);

    const loadStatus = useCallback(async () => {
        setLoading(true);
        try {
            const res = await api.get('/subscriptions/failover/status');
            setData(res.data?.obj || null);
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Failed to load failover status' : '加载容灾状态失败', locale));
        } finally {
            setLoading(false);
        }
    }, [isEn, locale]);

    useEffect(() => {
        loadStatus();
    }, [loadStatus]);

    const handleProbeNow = async () => {
        setProbing(true);
        try {
            const res = await api.post('/subscriptions/failover/probe');
            setData(res.data?.obj || null);
            toast.success(res.data?.msg || (isEn ? 'Inbound port probe completed' : '入站端口探测已完成'));
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Port probe failed' : '端口探测失败', locale));
        } finally {
            setProbing(false);
        }
    };

    const summary = data?.summary || {};
    const items: any[] = Array.isArray(data?.items) ? data.items : [];
    const filteredItems = items.filter((item) => {
        if (statusFilter === 'excluded') return item.excluded === true;
        if (statusFilter === 'failed') return item.probeable && item.reachable === false;
        if (statusFilter === 'udp') return item.skippedReason === 'udp_protocol' || item.skippedReason === 'udp_transport';
        return true;
    });

    const formatEndpoint = (host: unknown, port: unknown) => {
        const cleanHost = String(host || '').trim();
        if (!cleanHost) return `:${port}`;
        if (cleanHost.includes(':') && !cleanHost.startsWith('[')) {
            return `[${cleanHost}]:${port}`;
        }
        return `${cleanHost}:${port}`;
    };

    const renderProbeBadge = (item: any) => {
        if (!item.probeable) {
            const label = item.skippedReason === 'udp_protocol' || item.skippedReason === 'udp_transport'
                ? (isEn ? 'UDP (Heartbeat Only)' : 'UDP 免测（依面板心跳）')
                : (isEn ? 'Skipped' : '已跳过');
            return <span className="badge badge-neutral">{label}</span>;
        }
        if (item.excluded) {
            return (
                <span className="badge badge-danger">
                    {isEn ? `Excluded (${item.consecutiveFailures} fails)` : `已摘除（连续失败 ${item.consecutiveFailures} 次）`}
                </span>
            );
        }
        if (item.reachable === false) {
            return (
                <span className="badge badge-warning">
                    {isEn ? `Failing (${item.consecutiveFailures})` : `探测异常（${item.consecutiveFailures} 次）`}
                </span>
            );
        }
        if (item.reachable !== true) {
            return <span className="badge badge-neutral">{isEn ? 'Pending' : '待探测'}</span>;
        }
        const latencyLabel = typeof item.latencyMs === 'number' && Number.isFinite(item.latencyMs) && item.latencyMs >= 0
            ? ` · ${item.latencyMs}ms`
            : '';
        return (
            <span className="badge badge-success">
                {isEn ? `Healthy${latencyLabel}` : `在线${latencyLabel}`}
            </span>
        );
    };

    const formatDetailNote = (item: any) => {
        if (item.lastError) return item.lastError;
        if (!item.probeable) {
            if (item.skippedReason === 'udp_protocol' || item.skippedReason === 'udp_transport') {
                return isEn ? 'UDP protocol — tracked via panel heartbeat' : 'UDP 协议依面板心跳判断';
            }
            if (!String(item.host || '').trim() || item.skippedReason === 'private_host' || item.skippedReason === 'loopback') {
                return isEn ? 'Private or unset public host — TCP probe skipped' : '未配置公网地址或为内网地址，已跳过探测';
            }
            return isEn ? 'Skipped by probe policy' : '按探测策略跳过';
        }
        return '—';
    };

    const isInitialLoading = loading && !data;

    return (
        <div className="auto-panel-stack">
            {summary.circuitBreakerOpen && (
                <div className="auto-banner auto-banner--danger">
                    <div className="flex items-start gap-2">
                        <HiOutlineExclamationTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                        <span>
                            {isEn
                                ? `Global circuit breaker is OPEN (${Math.round((summary.failureRatio || 0) * 100)}% of probeable ports failed, exceeding ${Math.round((summary.circuitBreakerRatio || 0.7) * 100)}%). Automatic exclusion is temporarily paused to prevent serving empty subscriptions.`
                                : `全局熔断保护已触发（本轮 ${Math.round((summary.failureRatio || 0) * 100)}% 入站探测异常，超过 ${Math.round((summary.circuitBreakerRatio || 0.7) * 100)}% 阈值）。已暂停自动摘除，防止向终端用户推送空订阅。`}
                        </span>
                    </div>
                </div>
            )}

            <div className="auto-kpi-grid">
                <div className="auto-kpi-card">
                    <span className="auto-kpi-label">{isEn ? 'Probeable TCP Ports' : '可探测 TCP 入站'}</span>
                    <span className="auto-kpi-value">{isInitialLoading ? '—' : (summary.probeableInbounds ?? 0)}</span>
                    <span className="auto-kpi-sub">
                        {summary.lastRunAt ? formatDateTime(summary.lastRunAt, locale) : (isEn ? 'Not probed yet' : '尚未探测')}
                    </span>
                </div>
                <div className="auto-kpi-card">
                    <span className="auto-kpi-label">{isEn ? 'Reachable Ports' : '端口健康在线'}</span>
                    <span className="auto-kpi-value">{isInitialLoading ? '—' : (summary.reachableInbounds ?? 0)}</span>
                    <span className="auto-kpi-sub">{isEn ? 'Included in subscriptions' : '正常参与订阅下发'}</span>
                </div>
                <div className="auto-kpi-card">
                    <span className="auto-kpi-label">{isEn ? 'Excluded by Failover' : '已自动摘除端口'}</span>
                    <span className="auto-kpi-value">{isInitialLoading ? '—' : (summary.excludedInbounds ?? 0)}</span>
                    <span className="auto-kpi-sub">
                        {isEn ? 'Auto-restores after 1 pass' : '探测恢复后自动加回'}
                    </span>
                </div>
                <div className="auto-kpi-card">
                    <span className="auto-kpi-label">{isEn ? 'UDP Exempt Ports' : 'UDP 免测入站'}</span>
                    <span className="auto-kpi-value">{isInitialLoading ? '—' : (summary.udpSkippedInbounds ?? 0)}</span>
                    <span className="auto-kpi-sub">Hysteria2 / TUIC / WireGuard</span>
                </div>
            </div>

            <div className="card">
                <div className="card-header">
                    <div>
                        <h2 className="card-title">{isEn ? 'Inbound Port Health Matrix' : '入站代理端口健康与容灾明细'}</h2>
                        <p className="text-xs text-muted mt-1">
                            {isEn
                                ? 'Port-level isolation ensures a single blocked port never drops healthy sibling inbounds on the same server.'
                                : '精确到单个入站端口级容灾：同节点单个端口异常时自动摘除，不影响该节点其余可用入站。'}
                        </p>
                    </div>
                    <div className="auto-actions-row">
                        <select
                            className="form-select form-select-sm"
                            aria-label={isEn ? 'Filter probe status' : '按探测状态筛选'}
                            value={statusFilter}
                            onChange={(e) => setStatusFilter(e.target.value as any)}
                        >
                            <option value="all">{isEn ? 'All Inbounds' : '全部入站'}</option>
                            <option value="excluded">{isEn ? 'Excluded Only' : '仅已摘除'}</option>
                            <option value="failed">{isEn ? 'Failing' : '探测异常'}</option>
                            <option value="udp">{isEn ? 'UDP Exempt' : 'UDP 免测'}</option>
                        </select>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={loadStatus} disabled={loading}>
                            <HiOutlineArrowPath /> {isEn ? 'Refresh' : '刷新'}
                        </button>
                        {canProbe && (
                            <button type="button" className="btn btn-primary btn-sm" onClick={handleProbeNow} disabled={probing}>
                                {probing ? <span className="spinner" /> : <><HiOutlineSignal /> {isEn ? 'Probe Ports Now' : '立即执行端口探测'}</>}
                            </button>
                        )}
                    </div>
                </div>
                <div className="card-body">
                    {loading ? (
                        <div className="auto-loading-row text-sm text-muted">
                            <span className="spinner spinner-sm" aria-hidden="true" />
                            <span>{isEn ? 'Loading port probe results...' : '正在加载端口探测结果...'}</span>
                        </div>
                    ) : filteredItems.length === 0 ? (
                        <EmptyState
                            size="compact"
                            hideIcon
                            title={items.length === 0
                                ? (isEn ? 'No probe results yet' : '暂无端口探测记录')
                                : (isEn ? 'No matching inbound ports' : '当前筛选条件下无匹配入站端口')}
                            subtitle={items.length === 0
                                ? (canProbe
                                    ? (isEn ? 'Use "Probe Ports Now" above to run the first check and populate the failover matrix.' : '点击上方「立即执行端口探测」即可发起首次检查。')
                                    : (isEn ? 'Probe results will appear here once the scheduled monitor completes a check.' : '等待定时巡检完成首次探测后，结果将显示在此处。'))
                                : (isEn ? 'Try switching the status filter back to all inbounds.' : '可切换上方状态筛选以查看全部入站端口。')}
                        />
                    ) : (
                        <div
                            className="auto-table-wrap"
                            tabIndex={0}
                            role="region"
                            aria-label={isEn ? 'Inbound port health matrix' : '入站代理端口健康与容灾明细'}
                        >
                            <table className="table">
                                <thead>
                                    <tr>
                                        <th>{isEn ? 'Node' : '节点'}</th>
                                        <th>{isEn ? 'Inbound' : '入站'}</th>
                                        <th>{isEn ? 'Endpoint' : '探测目标'}</th>
                                        <th>{isEn ? 'Status' : '探测状态'}</th>
                                        <th>{isEn ? 'Detail' : '最近说明'}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {filteredItems.map((item) => (
                                        <tr key={item.key}>
                                            <td className="font-medium text-sm">{item.serverName}</td>
                                            <td>
                                                <div className="text-sm">{item.remark || `#${item.inboundId}`}</div>
                                                <div className="text-xs text-muted">{item.protocol}</div>
                                            </td>
                                            <td className="text-xs font-mono">
                                                {formatEndpoint(item.host, item.port)}
                                            </td>
                                            <td>{renderProbeBadge(item)}</td>
                                            <td className="text-xs text-muted">{formatDetailNote(item)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
