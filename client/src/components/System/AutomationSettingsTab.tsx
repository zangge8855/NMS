import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
    HiOutlineArrowPath,
    HiOutlineArrowTopRightOnSquare,
    HiOutlineBolt,
    HiOutlineCheck,
    HiOutlineExclamationTriangle,
    HiOutlineEye,
    HiOutlinePlay,
    HiOutlineTrash,
} from 'react-icons/hi2';
import toast from 'react-hot-toast';
import api from '../../api/client';
import { useI18n } from '../../contexts/LanguageContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import EmptyState from '../UI/EmptyState';
import { formatBytes, formatDateTime, getErrorMessage } from '../../utils/format';

export interface AutomationSettingsTabProps {
    onDirtyChange?: (dirty: boolean) => void;
}

interface AutomationSettingsForm {
    lifecycleEnabled: boolean;
    lifecycleDryRunOnly: boolean;
    lifecycleIntervalMinutes: number;
    lifecycleTimezone: string;
    enableTrafficReset: boolean;
    enableExpiryDisable: boolean;
    enableQuotaDisable: boolean;
    enableAutoRestore: boolean;
    failoverEnabled: boolean;
    failoverProbeIntervalSeconds: number;
    failoverProbeTimeoutMs: number;
    failoverFailureThreshold: number;
    failoverCircuitBreakerRatio: number;
    failoverHideMaintenanceNodes: boolean;
}

const DEFAULT_FORM: AutomationSettingsForm = {
    lifecycleEnabled: true,
    lifecycleDryRunOnly: true,
    lifecycleIntervalMinutes: 15,
    lifecycleTimezone: 'Asia/Shanghai',
    enableTrafficReset: true,
    enableExpiryDisable: true,
    enableQuotaDisable: true,
    enableAutoRestore: true,
    failoverEnabled: true,
    failoverProbeIntervalSeconds: 120,
    failoverProbeTimeoutMs: 3000,
    failoverFailureThreshold: 2,
    failoverCircuitBreakerRatio: 0.7,
    failoverHideMaintenanceNodes: true,
};

const TIMEZONE_PRESETS = [
    'Asia/Shanghai',
    'Asia/Tokyo',
    'Asia/Singapore',
    'Asia/Hong_Kong',
    'UTC',
    'America/Los_Angeles',
    'America/New_York',
    'Europe/London',
    'Europe/Berlin',
];

function clampNumber(value: unknown, fallback: number, min: number, max: number, integer = true): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    const bounded = Math.max(min, Math.min(max, parsed));
    return integer ? Math.round(bounded) : Number(bounded.toFixed(2));
}

interface AutomationNumericDraft {
    lifecycleIntervalMinutes: string;
    failoverProbeIntervalSeconds: string;
    failoverProbeTimeoutMs: string;
    failoverFailureThreshold: string;
    failoverCircuitBreakerRatio: string;
}

function toNumericDraft(form: AutomationSettingsForm): AutomationNumericDraft {
    return {
        lifecycleIntervalMinutes: String(form.lifecycleIntervalMinutes),
        failoverProbeIntervalSeconds: String(form.failoverProbeIntervalSeconds),
        failoverProbeTimeoutMs: String(form.failoverProbeTimeoutMs),
        failoverFailureThreshold: String(form.failoverFailureThreshold),
        failoverCircuitBreakerRatio: String(form.failoverCircuitBreakerRatio),
    };
}

export default function AutomationSettingsTab({ onDirtyChange }: AutomationSettingsTabProps = {}) {
    const { locale } = useI18n();
    const isEn = locale === 'en-US';
    const localeRef = useRef(locale);
    localeRef.current = locale;
    const confirmAction = useConfirm();

    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [previewing, setPreviewing] = useState(false);
    const [running, setRunning] = useState(false);
    const [replaying, setReplaying] = useState(false);
    const [form, setForm] = useState<AutomationSettingsForm>(DEFAULT_FORM);
    const [numDraft, setNumDraft] = useState<AutomationNumericDraft>(() => toNumericDraft(DEFAULT_FORM));
    const [savedFormJson, setSavedFormJson] = useState<string>('');
    const [status, setStatus] = useState<any>(null);
    const [previewData, setPreviewData] = useState<any>(null);

    const buildNormalizedForm = useCallback((baseForm: AutomationSettingsForm, nums: AutomationNumericDraft): AutomationSettingsForm => ({
        ...baseForm,
        lifecycleIntervalMinutes: clampNumber(nums.lifecycleIntervalMinutes, 15, 1, 1440),
        failoverProbeIntervalSeconds: clampNumber(nums.failoverProbeIntervalSeconds, 120, 15, 3600),
        failoverProbeTimeoutMs: clampNumber(nums.failoverProbeTimeoutMs, 3000, 500, 15000),
        failoverFailureThreshold: clampNumber(nums.failoverFailureThreshold, 2, 1, 10),
        failoverCircuitBreakerRatio: clampNumber(nums.failoverCircuitBreakerRatio, 0.7, 0.3, 1, false),
    }), []);

    const currentSnapshot = JSON.stringify({ ...form, ...numDraft });
    const isDirty = savedFormJson !== '' && currentSnapshot !== savedFormJson;

    useEffect(() => {
        onDirtyChange?.(isDirty);
    }, [isDirty, onDirtyChange]);

    useEffect(() => () => {
        onDirtyChange?.(false);
    }, [onDirtyChange]);

    const loadStatus = useCallback(async () => {
        setLoading(true);
        try {
            const [settingsRes, statusRes] = await Promise.all([
                api.get('/system/settings'),
                api.get('/system/automation/status'),
            ]);
            const automation = settingsRes.data?.obj?.automation;
            const hydrated: AutomationSettingsForm = (automation && typeof automation === 'object')
                ? { ...DEFAULT_FORM, ...automation }
                : DEFAULT_FORM;
            const nextNums = toNumericDraft(hydrated);
            setForm(hydrated);
            setNumDraft(nextNums);
            setSavedFormJson(JSON.stringify({ ...hydrated, ...nextNums }));
            setStatus(statusRes.data?.obj || null);
        } catch (err) {
            const activeLocale = localeRef.current;
            toast.error(getErrorMessage(err, activeLocale === 'en-US' ? 'Failed to load automation status' : '加载自动化状态失败', activeLocale));
        } finally {
            setLoading(false);
        }
    }, []);

    const refreshStatusOnly = useCallback(async () => {
        try {
            const statusRes = await api.get('/system/automation/status');
            setStatus(statusRes.data?.obj || null);
        } catch {
            // Best-effort status refresh without clobbering form edits
        }
    }, []);

    const handleRefreshClick = async () => {
        if (isDirty) {
            const ok = await confirmAction({
                title: isEn ? 'Discard unsaved changes?' : '放弃未保存的更改？',
                message: isEn
                    ? 'Refreshing will discard your unsaved automation settings.'
                    : '刷新将丢弃当前未保存的自动化策略修改。',
                confirmText: isEn ? 'Discard & Refresh' : '放弃并刷新',
                cancelText: isEn ? 'Keep editing' : '继续编辑',
                tone: 'danger',
            });
            if (!ok) return;
        }
        await loadStatus();
    };

    useEffect(() => {
        void loadStatus();
    }, [loadStatus]);

    const handleSave = async () => {
        setSaving(true);
        try {
            const normalized = buildNormalizedForm(form, numDraft);
            await api.put('/system/settings', {
                automation: normalized,
            });
            toast.success(isEn ? 'Automation policy saved' : '自动化与容灾策略已保存');
            await loadStatus();
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Failed to save automation policy' : '保存自动化策略失败', locale));
        } finally {
            setSaving(false);
        }
    };

    const handlePreview = async () => {
        if (isDirty) {
            const proceed = await confirmAction({
                title: isEn ? 'Unsaved policy changes' : '存在未保存的策略更改',
                message: isEn
                    ? 'Dry-run preview runs against the last saved policy on the server. Save first, or continue with the saved policy?'
                    : '干跑预览会按服务端上次已保存的策略执行，未保存修改不会生效。确认继续按已保存策略预览吗？',
                confirmText: isEn ? 'Continue Preview' : '按已保存策略预览',
                cancelText: isEn ? 'Cancel & Save First' : '先去保存',
                tone: 'warning',
            });
            if (!proceed) return;
        }
        setPreviewing(true);
        try {
            const res = await api.post('/system/automation/lifecycle/preview');
            setPreviewData(res.data?.obj || null);
            toast.success(isEn ? 'Dry-run impact preview updated' : '已生成本次影响干跑预览');
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Dry-run preview failed' : '生成干跑预览失败', locale));
        } finally {
            setPreviewing(false);
        }
    };

    const handleRunNow = async (replayPendingOnly = false) => {
        if (isDirty && !replayPendingOnly) {
            const proceed = await confirmAction({
                title: isEn ? 'Unsaved policy changes' : '存在未保存的策略更改',
                message: isEn
                    ? 'You have unsaved automation settings. Execution uses the previously saved policy. Continue anyway?'
                    : '当前表单存在未保存的策略更改，本次执行将按服务端已保存策略运行。是否继续？',
                confirmText: isEn ? 'Run with Saved Policy' : '按已保存策略执行',
                cancelText: isEn ? 'Cancel & Save First' : '先去保存',
                tone: 'warning',
            });
            if (!proceed) return;
        }
        const confirmed = await confirmAction({
            title: replayPendingOnly
                ? (isEn ? 'Replay offline compensation queue' : '立即重放离线节点补偿队列')
                : (isEn ? 'Run lifecycle automation now' : '立即执行一次生命周期自动化'),
            message: replayPendingOnly
                ? (isEn ? 'Pending reset/toggle operations for previously unreachable nodes will be retried now.' : '将对此前离线未完成的节点动作重新下发执行，单节点失败不会中断其余节点。')
                : (isEn ? 'This will execute pending quota resets, expiry/quota auto-suspensions, and eligible auto-restores on live nodes. Manually disabled accounts will never be auto-restored.' : '将对满足条件的用户在在线节点上执行周期重置、到期/超额停用或自动恢复。人工禁用账号绝不会被自动解封。'),
            confirmText: isEn ? 'Execute' : '确认执行',
            tone: replayPendingOnly ? 'primary' : 'warning',
        });
        if (!confirmed) return;

        if (replayPendingOnly) setReplaying(true);
        else setRunning(true);

        try {
            const res = await api.post('/system/automation/lifecycle/run', {
                dryRun: false,
                replayPendingOnly,
            });
            toast.success(res.data?.msg || (isEn ? 'Lifecycle execution finished' : '生命周期自动化执行完成'));
            await refreshStatusOnly();
            if (!replayPendingOnly) {
                const refreshed = await api.post('/system/automation/lifecycle/preview').catch(() => null);
                if (refreshed?.data?.obj) setPreviewData(refreshed.data.obj);
            }
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Lifecycle run failed' : '执行生命周期自动化失败', locale));
        } finally {
            setRunning(false);
            setReplaying(false);
        }
    };

    const handleDismissPending = async (actionId: string) => {
        try {
            await api.post(`/system/automation/pending/${encodeURIComponent(actionId)}/dismiss`);
            toast.success(isEn ? 'Pending action dismissed' : '已忽略该待补偿任务');
            await refreshStatusOnly();
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Failed to dismiss pending action' : '忽略待补偿任务失败', locale));
        }
    };

    const lifecycle = status?.lifecycle || {};
    const failover = status?.failover || {};
    const pendingActions: any[] = Array.isArray(lifecycle.pendingActions) ? lifecycle.pendingActions : [];
    const lastRun = lifecycle.lastRunSummary || null;
    const isInitialLoading = loading && !status;

    const actionBadge = (action: string, reason: string) => {
        if (action === 'reset_traffic') {
            return <span className="badge badge-info">{isEn ? 'Reset Traffic' : '周期重置'}</span>;
        }
        if (action === 'enable_client') {
            return <span className="badge badge-success">{isEn ? 'Auto Restore' : '自动恢复'}</span>;
        }
        if (reason === 'expired') {
            return <span className="badge badge-danger">{isEn ? 'Disable (Expired)' : '到期停用'}</span>;
        }
        return <span className="badge badge-warning">{isEn ? 'Disable (Quota)' : '超额停用'}</span>;
    };

    return (
        <div className="auto-panel-stack">
            {/* Top Status KPIs */}
            <div className="auto-kpi-grid">
                <div className="auto-kpi-card">
                    <span className="auto-kpi-label">{isEn ? 'Lifecycle Engine' : '生命周期引擎'}</span>
                    <span className="auto-kpi-value">
                        {!form.lifecycleEnabled
                            ? (isEn ? 'Paused' : '已暂停')
                            : form.lifecycleDryRunOnly
                                ? (isEn ? 'Observe Only' : '观察模式（仅预览）')
                                : (isEn ? 'Active' : '自动执行中')}
                    </span>
                    <span className="auto-kpi-sub">
                        {lastRun?.runAt
                            ? `${isEn ? 'Last check: ' : '上次巡检：'}${formatDateTime(lastRun.runAt, locale)}${
                                (lastRun.resets || lastRun.disabledExpired || lastRun.disabledQuota || lastRun.restored)
                                    ? (isEn
                                        ? ` · R:${lastRun.resets || 0} / D:${(lastRun.disabledExpired || 0) + (lastRun.disabledQuota || 0)} / +:${lastRun.restored || 0}`
                                        : ` · 重置${lastRun.resets || 0}/停用${(lastRun.disabledExpired || 0) + (lastRun.disabledQuota || 0)}/恢复${lastRun.restored || 0}`)
                                    : ''
                            }`
                            : (isEn ? 'Waiting for first check' : '等待首次巡检')}
                    </span>
                </div>

                <div className="auto-kpi-card">
                    <span className="auto-kpi-label">{isEn ? 'Auto-Suspended Accounts' : '系统自动暂停账号'}</span>
                    <span className="auto-kpi-value">{isInitialLoading ? '—' : (lifecycle.autoSuspendedCount ?? 0)}</span>
                    <span className="auto-kpi-sub">
                        {isEn ? 'Separate from manual bans' : '与人工禁用严格隔离'}
                    </span>
                </div>

                <div className="auto-kpi-card">
                    <span className="auto-kpi-label">{isEn ? 'Offline Compensation Queue' : '离线节点待补偿'}</span>
                    <span className="auto-kpi-value">{isInitialLoading ? '—' : pendingActions.length}</span>
                    <span className="auto-kpi-sub">
                        {isEn ? 'Auto-replays on node recovery' : '节点恢复上线后自动补齐'}
                    </span>
                </div>

                <div className="auto-kpi-card">
                    <span className="auto-kpi-label">{isEn ? 'Port-Level Failover' : '端口级订阅容灾'}</span>
                    <span className="auto-kpi-value">
                        {failover?.summary?.circuitBreakerOpen
                            ? (isEn ? 'Circuit Open' : '已熔断保护')
                            : form.failoverEnabled
                                ? `${failover?.summary?.excludedInbounds ?? 0} ${isEn ? 'Excluded' : '端口已摘除'}`
                                : (isEn ? 'Disabled' : '已关闭')}
                    </span>
                    <span className="auto-kpi-sub">
                        {isEn
                            ? `Circuit breaker ≥ ${Math.round((form.failoverCircuitBreakerRatio || 0.7) * 100)}%`
                            : `全局熔断阈值 ≥ ${Math.round((form.failoverCircuitBreakerRatio || 0.7) * 100)}%`}
                        {' · '}
                        <Link to="/subscriptions?tab=failover" className="text-accent hover:underline inline-flex items-center gap-1">
                            {isEn ? 'Open Failover Matrix' : '查看端口容灾矩阵'}
                            <HiOutlineArrowTopRightOnSquare aria-hidden="true" />
                        </Link>
                    </span>
                </div>
            </div>

            {form.lifecycleDryRunOnly && form.lifecycleEnabled && (
                <div className="auto-banner auto-banner--warning">
                    <div className="flex items-start gap-2">
                        <HiOutlineExclamationTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                        <span>
                            {isEn
                                ? 'Observe mode active: scheduled checks only preview impacts without changing panel clients. Review the preview below, then turn off Observe Mode to go live.'
                                : '当前处于安全冷启动观察模式：后台巡检仅生成影响预览，不修改节点状态。确认下方预览无误后关闭观察开关即可正式生效。'}
                        </span>
                    </div>
                </div>
            )}

            {/* Policy Configuration Card */}
            <div className="card">
                <div className="card-header">
                    <div>
                        <div className="modal-title-group">
                            <h2 className="card-title">{isEn ? 'Lifecycle & Quota Automation Policy' : '用户生命周期与配额自动化策略'}</h2>
                            {isDirty && (
                                <span className="modal-dirty-badge" role="status">
                                    {isEn ? 'Unsaved changes' : '未保存更改'}
                                </span>
                            )}
                        </div>
                        <p className="text-xs text-muted mt-1">
                            {isEn
                                ? 'Automates traffic resets, quota and expiry suspension, and safe auto-restore.'
                                : '自动执行周期重置、到期/超额停用与续期恢复。'}
                        </p>
                    </div>
                    <div className="auto-actions-row">
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleRefreshClick()} disabled={loading}>
                            <HiOutlineArrowPath /> {isEn ? 'Refresh' : '刷新'}
                        </button>
                        <button type="button" className="btn btn-primary btn-sm" onClick={handleSave} disabled={saving || loading}>
                            {saving ? <span className="spinner" /> : <><HiOutlineCheck /> {isEn ? 'Save Policy' : '保存自动化配置'}</>}
                        </button>
                    </div>
                </div>

                <div className="card-body auto-panel-stack">
                    <div className="auto-toggle-grid">
                        <label className="auto-toggle-item">
                            <input
                                type="checkbox"
                                checked={form.lifecycleEnabled}
                                onChange={(e) => setForm({ ...form, lifecycleEnabled: e.target.checked })}
                            />
                            <span className="auto-toggle-copy">
                                <span className="auto-toggle-title">{isEn ? 'Enable lifecycle scheduler' : '启用生命周期定时调度'}</span>
                                <span className="auto-toggle-desc">{isEn ? 'Periodically evaluates user reset cycles, expiry, and aggregated traffic.' : '按配置间隔自动巡检用户重置周期、有效期与跨节点聚合流量。'}</span>
                            </span>
                        </label>

                        <label className="auto-toggle-item">
                            <input
                                type="checkbox"
                                checked={form.lifecycleDryRunOnly}
                                onChange={(e) => setForm({ ...form, lifecycleDryRunOnly: e.target.checked })}
                            />
                            <span className="auto-toggle-copy">
                                <span className="auto-toggle-title">{isEn ? 'Observe Mode (Preview Only)' : '观察模式（仅预览，安全冷启动）'}</span>
                                <span className="auto-toggle-desc">{isEn ? 'Scheduled checks preview impacts only and never write to panels.' : '勾选时后台巡检仅生成预览，不修改节点客户端状态。'}</span>
                            </span>
                        </label>

                        <label className="auto-toggle-item">
                            <input
                                type="checkbox"
                                checked={form.enableTrafficReset}
                                onChange={(e) => setForm({ ...form, enableTrafficReset: e.target.checked })}
                            />
                            <span className="auto-toggle-copy">
                                <span className="auto-toggle-title">{isEn ? 'Scheduled traffic reset' : '自动执行周期流量重置'}</span>
                                <span className="auto-toggle-desc">{isEn ? 'Executes trafficResetCycle (calendar or rolling) idempotently across 3x-ui & s-ui.' : '按用户/分组策略的日/周/月周期幂等清零 3x-ui 与 s-ui 已用流量。'}</span>
                            </span>
                        </label>

                        <label className="auto-toggle-item">
                            <input
                                type="checkbox"
                                checked={form.enableExpiryDisable}
                                onChange={(e) => setForm({ ...form, enableExpiryDisable: e.target.checked })}
                            />
                            <span className="auto-toggle-copy">
                                <span className="auto-toggle-title">{isEn ? 'Auto-disable expired users' : '到期自动停用节点客户端'}</span>
                                <span className="auto-toggle-desc">{isEn ? 'Suspends panel clients once policy expiryTime has elapsed.' : '超过有效期后自动在全部关联节点停用对应客户端并标记原因。'}</span>
                            </span>
                        </label>

                        <label className="auto-toggle-item">
                            <input
                                type="checkbox"
                                checked={form.enableQuotaDisable}
                                onChange={(e) => setForm({ ...form, enableQuotaDisable: e.target.checked })}
                            />
                            <span className="auto-toggle-copy">
                                <span className="auto-toggle-title">{isEn ? 'Auto-disable on aggregated quota exhaustion' : '跨节点总流量耗尽自动停用'}</span>
                                <span className="auto-toggle-desc">{isEn ? 'Sums usage across all nodes against total trafficLimitBytes.' : '按全节点已用总流量与限额比对，耗尽后自动停用客户端。'}</span>
                            </span>
                        </label>

                        <label className="auto-toggle-item">
                            <input
                                type="checkbox"
                                checked={form.enableAutoRestore}
                                onChange={(e) => setForm({ ...form, enableAutoRestore: e.target.checked })}
                            />
                            <span className="auto-toggle-copy">
                                <span className="auto-toggle-title">{isEn ? 'Auto-restore after renewal or reset' : '续期或周期重置后自动恢复'}</span>
                                <span className="auto-toggle-desc">{isEn ? 'Strictly skips manually disabled accounts.' : '仅恢复系统自动暂停的账号，绝不解封管理员手工禁用账号。'}</span>
                            </span>
                        </label>
                    </div>

                    <div className="auto-form-grid">
                        <div className="form-group mb-0">
                            <label htmlFor="auto-lifecycle-interval" className="form-label">
                                {isEn ? 'Check interval (minutes)' : '巡检间隔（分钟）'}
                            </label>
                            <input
                                id="auto-lifecycle-interval"
                                type="number"
                                min={1}
                                max={1440}
                                className="form-input"
                                value={numDraft.lifecycleIntervalMinutes}
                                onChange={(e) => setNumDraft({ ...numDraft, lifecycleIntervalMinutes: e.target.value })}
                            />
                        </div>
                        <div className="form-group mb-0">
                            <label htmlFor="auto-lifecycle-tz" className="form-label">
                                {isEn ? 'Calendar reset timezone' : '自然周期重置时区'}
                            </label>
                            <select
                                id="auto-lifecycle-tz"
                                className="form-select"
                                value={form.lifecycleTimezone}
                                onChange={(e) => setForm({ ...form, lifecycleTimezone: e.target.value })}
                            >
                                {TIMEZONE_PRESETS.map((tz) => (
                                    <option key={tz} value={tz}>{tz}</option>
                                ))}
                            </select>
                        </div>
                    </div>

                    <div className="auto-section-divider" role="separator" />

                    <div>
                        <h3 className="text-sm font-semibold mb-3">{isEn ? 'Active Port-Level Failover Policy' : '订阅入站端口探测与熔断策略'}</h3>
                        <div className="auto-toggle-grid mb-3">
                            <label className="auto-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={form.failoverEnabled}
                                    onChange={(e) => setForm({ ...form, failoverEnabled: e.target.checked })}
                                />
                                <span className="auto-toggle-copy">
                                    <span className="auto-toggle-title">{isEn ? 'Enable TCP port failover probing' : '开启入站 TCP 端口定时探测容灾'}</span>
                                    <span className="auto-toggle-desc">{isEn ? 'Skips UDP protocols (Hysteria2/TUIC/WG) automatically.' : '按入站端口探测，自动跳过 Hysteria2/TUIC/WG 等 UDP 协议防误判。'}</span>
                                </span>
                            </label>
                            <label className="auto-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={form.failoverHideMaintenanceNodes}
                                    onChange={(e) => setForm({ ...form, failoverHideMaintenanceNodes: e.target.checked })}
                                />
                                <span className="auto-toggle-copy">
                                    <span className="auto-toggle-title">{isEn ? 'Hide maintenance nodes from end users' : '维护中节点自动对普通用户隐藏'}</span>
                                    <span className="auto-toggle-desc">{isEn ? 'Admins still see maintenance nodes in subscription preview.' : '标记为维护中的节点自动移出普通用户订阅，管理员预览仍可见。'}</span>
                                </span>
                            </label>
                        </div>

                        <div className="auto-form-grid">
                            <div className="form-group mb-0">
                                <label htmlFor="auto-failover-interval" className="form-label">
                                    {isEn ? 'Probe interval (seconds)' : '端口探测周期（秒）'}
                                </label>
                                <input
                                    id="auto-failover-interval"
                                    type="number"
                                    min={15}
                                    max={3600}
                                    className="form-input"
                                    value={numDraft.failoverProbeIntervalSeconds}
                                    onChange={(e) => setNumDraft({ ...numDraft, failoverProbeIntervalSeconds: e.target.value })}
                                />
                            </div>
                            <div className="form-group mb-0">
                                <label htmlFor="auto-failover-threshold" className="form-label">
                                    {isEn ? 'Consecutive failures to exclude' : '连续失败摘除阈值（次）'}
                                </label>
                                <input
                                    id="auto-failover-threshold"
                                    type="number"
                                    min={1}
                                    max={10}
                                    className="form-input"
                                    value={numDraft.failoverFailureThreshold}
                                    onChange={(e) => setNumDraft({ ...numDraft, failoverFailureThreshold: e.target.value })}
                                />
                            </div>
                            <div className="form-group mb-0">
                                <label htmlFor="auto-failover-timeout" className="form-label">
                                    {isEn ? 'TCP probe timeout (ms)' : '单次探测超时（毫秒）'}
                                </label>
                                <input
                                    id="auto-failover-timeout"
                                    type="number"
                                    min={500}
                                    max={15000}
                                    step={500}
                                    className="form-input"
                                    value={numDraft.failoverProbeTimeoutMs}
                                    onChange={(e) => setNumDraft({ ...numDraft, failoverProbeTimeoutMs: e.target.value })}
                                />
                            </div>
                            <div className="form-group mb-0">
                                <label htmlFor="auto-failover-breaker" className="form-label">
                                    {isEn ? 'Global circuit breaker ratio (0.30 - 1.00)' : '全局熔断比例阈值（0.30 - 1.00）'}
                                </label>
                                <input
                                    id="auto-failover-breaker"
                                    type="number"
                                    min={0.3}
                                    max={1}
                                    step={0.05}
                                    className="form-input"
                                    value={numDraft.failoverCircuitBreakerRatio}
                                    onChange={(e) => setNumDraft({ ...numDraft, failoverCircuitBreakerRatio: e.target.value })}
                                />
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* Dry-Run Preview & Manual Trigger */}
            <div className="card">
                <div className="card-header">
                    <div>
                        <h2 className="card-title">{isEn ? 'Dry-Run Impact Preview & Manual Execution' : '干跑影响预览与手动执行'}</h2>
                        <p className="text-xs text-muted mt-1">
                            {isEn
                                ? 'Preview every planned action safely before applying changes to live nodes.'
                                : '先预览本次将受影响的账号与节点清单，确认无误后再决定是否立即下发。'}
                        </p>
                    </div>
                    <div className="auto-actions-row">
                        <button type="button" className="btn btn-secondary btn-sm" onClick={handlePreview} disabled={previewing}>
                            {previewing ? <span className="spinner" /> : <><HiOutlineEye /> {isEn ? 'Generate Dry-Run Preview' : '生成本次影响预览'}</>}
                        </button>
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => handleRunNow(false)} disabled={running}>
                            {running ? <span className="spinner" /> : <><HiOutlinePlay /> {isEn ? 'Execute Now' : '立即执行一次'}</>}
                        </button>
                    </div>
                </div>
                <div className="card-body">
                    {!previewData ? (
                        <EmptyState
                            size="compact"
                            hideIcon
                            title={isEn ? 'No dry-run preview generated yet' : '尚未生成干跑影响预览'}
                            subtitle={isEn
                                ? 'Generate a dry-run preview to evaluate all managed users without writing to any panel.'
                                : '点击「生成本次影响预览」即可无副作用评估当前所有受管用户的配额重置、到期/超额停用与恢复计划。'}
                        />
                    ) : (
                        <div className="auto-panel-stack">
                            <div className="auto-actions-row text-xs text-muted flex-wrap">
                                <span>{isEn ? `Evaluated: ${previewData.evaluatedUsers}` : `已评估用户：${previewData.evaluatedUsers}`}</span>
                                <span>·</span>
                                <span>{isEn ? `Manual bans skipped: ${previewData.manuallyDisabledSkipped}` : `已保护人工禁用：${previewData.manuallyDisabledSkipped}`}</span>
                                <span>·</span>
                                <span>{isEn ? `Planned actions: ${previewData.actions?.length || 0}` : `待执行动作：${previewData.actions?.length || 0}`}</span>
                                {previewData.counts && (
                                    <>
                                        <span>·</span>
                                        <span>{isEn ? `Reset ${previewData.counts.resets || 0}` : `重置 ${previewData.counts.resets || 0}`}</span>
                                        <span>/</span>
                                        <span>{isEn ? `Expired ${previewData.counts.disabledExpired || 0}` : `到期 ${previewData.counts.disabledExpired || 0}`}</span>
                                        <span>/</span>
                                        <span>{isEn ? `Quota ${previewData.counts.disabledQuota || 0}` : `超额 ${previewData.counts.disabledQuota || 0}`}</span>
                                        <span>/</span>
                                        <span>{isEn ? `Restore ${previewData.counts.restored || 0}` : `恢复 ${previewData.counts.restored || 0}`}</span>
                                    </>
                                )}
                            </div>
                            {Array.isArray(previewData.actions) && previewData.actions.length > 0 ? (
                                <div
                                    className="auto-table-wrap"
                                    tabIndex={0}
                                    role="region"
                                    aria-label={isEn ? 'Dry-run planned actions' : '干跑影响清单'}
                                >
                                    <table className="table">
                                        <thead>
                                            <tr>
                                                <th>{isEn ? 'User' : '用户'}</th>
                                                <th>{isEn ? 'Action' : '计划动作'}</th>
                                                <th>{isEn ? 'Usage / Limit' : '聚合用量 / 限额'}</th>
                                                <th>{isEn ? 'Expiry' : '到期时间'}</th>
                                                <th>{isEn ? 'Target Nodes' : '涉及节点'}</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {previewData.actions.map((item: any, idx: number) => (
                                                <tr key={`${item.email}-${item.action}-${idx}`}>
                                                    <td>
                                                        {item.userId ? (
                                                            <Link to={`/clients/${encodeURIComponent(item.userId)}`} className="font-medium text-sm text-accent hover:underline">
                                                                {item.username}
                                                            </Link>
                                                        ) : (
                                                            <div className="font-medium text-sm">{item.username}</div>
                                                        )}
                                                        <div className="text-xs text-muted font-mono">{item.email}</div>
                                                    </td>
                                                    <td>{actionBadge(item.action, item.reason)}</td>
                                                    <td className="text-xs font-mono">
                                                        {formatBytes(item.usedBytes || 0)} / {item.trafficLimitBytes > 0 ? formatBytes(item.trafficLimitBytes) : '∞'}
                                                    </td>
                                                    <td className="text-xs font-mono">
                                                        {Number(item.expiryTime || 0) > 0 ? formatDateTime(item.expiryTime, locale) : '—'}
                                                    </td>
                                                    <td className="text-xs">
                                                        {(item.targetServerNames || []).join('、') || '—'}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            ) : (
                                <div className="auto-banner auto-banner--info">
                                    <span>{isEn ? 'All managed accounts are currently up to date — no lifecycle actions needed.' : '当前所有受管账号状态均正常，无需执行重置、停用或恢复动作。'}</span>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>

            {/* Offline Node Compensation Queue */}
            <div className="card">
                <div className="card-header">
                    <div>
                        <h2 className="card-title">{isEn ? 'Offline Node Compensation Queue' : '离线节点补偿队列'}</h2>
                        <p className="text-xs text-muted mt-1">
                            {isEn
                                ? 'Failed actions on temporarily offline nodes are queued here and replayed automatically once the node recovers.'
                                : '某台节点临时离线导致未执行的停用/重置/恢复动作会暂存于此，节点恢复健康后自动补齐。'}
                        </p>
                    </div>
                    <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => handleRunNow(true)}
                        disabled={replaying || pendingActions.length === 0}
                    >
                        {replaying ? <span className="spinner" /> : <><HiOutlineBolt /> {isEn ? 'Replay Pending Now' : '立即重放补偿'}</>}
                    </button>
                </div>
                <div className="card-body">
                    {pendingActions.length === 0 ? (
                        <EmptyState
                            size="compact"
                            hideIcon
                            title={isEn ? 'No pending offline node actions' : '当前无待补偿的离线节点任务'}
                            subtitle={isEn
                                ? 'All scheduled actions have been applied across reachable nodes.'
                                : '所有已调度的生命周期动作均已在在线节点执行完毕。'}
                        />
                    ) : (
                        <div
                            className="auto-table-wrap"
                            tabIndex={0}
                            role="region"
                            aria-label={isEn ? 'Offline node compensation queue' : '离线节点补偿队列'}
                        >
                            <table className="table">
                                <thead>
                                    <tr>
                                        <th>{isEn ? 'Node' : '节点'}</th>
                                        <th>{isEn ? 'User' : '用户'}</th>
                                        <th>{isEn ? 'Action' : '动作'}</th>
                                        <th>{isEn ? 'Attempts' : '重试次数'}</th>
                                        <th>{isEn ? 'Last Error' : '最近错误'}</th>
                                        <th className="table-cell-actions">{isEn ? 'Operations' : '操作'}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {pendingActions.map((item) => (
                                        <tr key={item.id}>
                                            <td className="font-medium text-sm">{item.serverName || item.serverId}</td>
                                            <td className="text-xs font-mono">{item.email}</td>
                                            <td>{actionBadge(item.action, item.reason)}</td>
                                            <td className="text-xs font-mono">{item.attempts ?? 0}/{item.maxAttempts ?? 24}</td>
                                            <td className="text-xs text-muted">{item.lastError || '—'}</td>
                                            <td className="table-cell-actions">
                                                <button
                                                    type="button"
                                                    className="btn btn-secondary btn-sm"
                                                    onClick={() => handleDismissPending(item.id)}
                                                    title={isEn ? 'Dismiss' : '忽略'}
                                                >
                                                    <HiOutlineTrash /> {isEn ? 'Dismiss' : '忽略'}
                                                </button>
                                            </td>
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
