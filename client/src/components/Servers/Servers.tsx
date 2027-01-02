import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useOptionalAuth } from '../../contexts/AuthContext';
import { useServer } from '../../contexts/ServerContext';
import { useI18n } from '../../contexts/LanguageContext';
import { canMutateOperations, resolveOptionalAuthActor } from '../../utils/permissions';
import Header from '../Layout/Header';
import ModalShell from '../UI/ModalShell';
import ModalDirtyBadge from '../UI/ModalDirtyBadge';
import EmptyState from '../UI/EmptyState';
import ListToolbar from '../UI/ListToolbar';
import ActionsDropdown from '../UI/ActionsDropdown';
import ServerTelemetryCell from './ServerTelemetryCell';
import PanelTypeField from './PanelTypeField';
import { PANEL_TYPE_3XUI, isSuiServer, normalizePanelType } from '../../utils/panelType';
import { showAggregateToast } from '../UI/AggregateToast';
import toast from 'react-hot-toast';
import { getErrorMessage } from '../../utils/format';
import {
    COMMON_COUNTRY_OPTIONS,
    countryCodeToFlag,
    resolveServerCountryCode,
    resolveServerFlag,
} from '../../utils/accessGeo';
import CountryFlag from '../UI/CountryFlag';
import { invalidateServerPanelDataCache } from '../../utils/serverPanelDataCache';
import { useConfirm } from '../../contexts/ConfirmContext';
import api from '../../api/client';
import {
    HiOutlineArrowDown,
    HiOutlineArrowUp,
    HiOutlinePlusCircle,
    HiOutlineTrash,
    HiOutlinePencilSquare,
    HiOutlineSignal,
    HiOutlineEye,
    HiOutlineEyeSlash,
    HiOutlineXMark,
    HiOutlineGlobeAlt,
    HiOutlineWrenchScrewdriver,
} from 'react-icons/hi2';
import useMediaQuery from '../../hooks/useMediaQuery';
import useServerTelemetry from '../../hooks/useServerTelemetry';
import useBulkAction from '../../hooks/useBulkAction';

const PANEL_AUTH_REPAIR_CODES = new Set([
    'PANEL_CREDENTIAL_UNREADABLE',
    'PANEL_CREDENTIAL_MISSING',
    'PANEL_LOGIN_FAILED',
]);

const SERVER_ENV_LABELS_ZH = {
    prod: '生产',
    production: '生产',
    stage: '预发布',
    staging: '预发布',
    dev: '开发',
    development: '开发',
    test: '测试',
    testing: '测试',
    dr: '灾备',
    sandbox: '沙盒',
};

const SERVER_ENV_LABELS_EN = {
    prod: 'Production',
    production: 'Production',
    stage: 'Staging',
    staging: 'Staging',
    dev: 'Development',
    development: 'Development',
    test: 'Testing',
    testing: 'Testing',
    dr: 'Disaster Recovery',
    sandbox: 'Sandbox',
};

function formatServerEnvironment(value, locale = 'zh-CN') {
    const raw = String(value || '').trim();
    const normalized = raw.toLowerCase();
    const labels = locale === 'zh-CN' ? SERVER_ENV_LABELS_ZH : SERVER_ENV_LABELS_EN;
    if (!normalized || normalized === 'unknown') return '';
    return labels[normalized] || raw;
}

function resolveServerLiveStatus(server, telemetry) {
    const declaredHealth = String(server?.health || '').trim().toLowerCase();
    if (declaredHealth === 'maintenance') {
        return 'maintenance';
    }
    const reasonCode = String(telemetry?.current?.reasonCode || '').trim().toLowerCase();
    if (reasonCode === 'auth_failed' || reasonCode === 'credentials_missing' || reasonCode === 'panel_login_failed') {
        return 'auth_failed';
    }
    if (!telemetry?.checkedAt) {
        if (declaredHealth === 'auth_failed') return 'auth_failed';
        return 'unknown';
    }
    return telemetry?.current?.online === true ? 'online' : 'offline';
}

function getLiveStatusBadge(status: any, copy: any = {}) {
    switch (status) {
        case 'online':
            return { cls: 'badge-success', text: copy.statusOnline || 'Online' };
        case 'auth_failed':
            return { cls: 'badge-warning', text: copy.statusAuthFailed || 'Auth Failed' };
        case 'offline':
            return { cls: 'badge-danger', text: copy.statusOffline || 'Offline' };
        case 'maintenance':
            return { cls: 'badge-warning', text: copy.statusMaintenance || 'Maintenance' };
        default:
            return { cls: 'badge-neutral', text: copy.statusUnknown || 'Unsampled' };
    }
}

export default function Servers() {
    const auth = useOptionalAuth();
    const { role: actorRole } = resolveOptionalAuthActor(auth);
    const canMutate = canMutateOperations(actorRole);
    const { locale, t } = useI18n();
    const isCompactLayout = useMediaQuery('(max-width: 1100px)');
    const isCondensedLayout = useMediaQuery('(min-width: 769px) and (max-width: 1100px)');
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const {
        servers,
        addServer, addServersBatch, updateServer, removeServer, testConnection, fetchServers,
    } = useServer();

    const [pingResults, setPingResults] = useState<Record<string, { latencyMs: number, online: boolean, httpStatus?: number }>>({});
    const [pingingAll, setPingingAll] = useState(false);
    const handlePingAll = async () => {
        setPingingAll(true);
        try {
            const res = await api.post('/servers/ping-all');
            if (res?.data?.success) {
                setPingResults(res.data.results || {});
            }
        } catch (err) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Ping all failed' : '全部测速失败', locale));
        } finally {
            setPingingAll(false);
        }
    };

    const [showForm, setShowForm] = useState(false);
    const [showBatchForm, setShowBatchForm] = useState(false);
    const [formDirty, setFormDirty] = useState(false);
    const [testingFormConn, setTestingFormConn] = useState(false);
    const [formTestResult, setFormTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
    const [batchFormDirty, setBatchFormDirty] = useState(false);
    const [repairDirty, setRepairDirty] = useState(false);
    const formCloseRef = useRef<(() => void) | null>(null);
    const batchCloseRef = useRef<(() => void) | null>(null);
    const repairCloseRef = useRef<(() => void) | null>(null);
    const [editingId, setEditingId] = useState(null);
    const [form, setForm] = useState({
        name: '',
        url: '',
        username: '',
        password: '',
        apiToken: '',
        group: '',
        countryCode: '',
        tags: '',
        environment: 'unknown',
        health: 'unknown',
        panelType: PANEL_TYPE_3XUI,
    });
    const [detectingCountry, setDetectingCountry] = useState(false);
    const [batchForm, setBatchForm] = useState({
        username: '',
        password: '',
        apiToken: '',
        group: '',
        environment: 'unknown',
        health: 'unknown',
        panelType: PANEL_TYPE_3XUI,
        entries: '',
        testConnection: true,
    });
    const [batchResult, setBatchResult] = useState<any>(null);
    const [testResults, setTestResults] = useState<Record<string, any>>({});
    const [loading, setLoading] = useState<Record<string, any>>({});
    const [serverOrder, setServerOrder] = useState<string[]>([]);
    const [showFormPassword, setShowFormPassword] = useState(false);
    const [showFormApiToken, setShowFormApiToken] = useState(false);
    const [showBatchFormPassword, setShowBatchFormPassword] = useState(false);
    const [showBatchFormApiToken, setShowBatchFormApiToken] = useState(false);
    const [showRepairPassword, setShowRepairPassword] = useState(false);
    const [showRepairApiToken, setShowRepairApiToken] = useState(false);
    const [credentialRepair, setCredentialRepair] = useState({
        open: false,
        serverId: '',
        username: '',
        password: '',
        apiToken: '',
        applyToSelected: false,
        reason: '',
    });

    // Batch Selection
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [searchKeyword, setSearchKeyword] = useState('');
    const deferredSearchKeyword = useDeferredValue(searchKeyword);
    const [filterGroup, setFilterGroup] = useState('all');
    const [statusFilter, setStatusFilter] = useState('all');
    const [credentialFilter, setCredentialFilter] = useState('all');
    const [latencyFilter, setLatencyFilter] = useState('all');
    const confirmAction = useConfirm();
    const {
        telemetryByServerId,
        telemetryLoading,
        refreshTelemetry,
    } = useServerTelemetry({
        enabled: servers.length > 0,
        hours: 24,
        points: 12,
        refreshIntervalMs: 120_000,
    });
    const serverNameById = useMemo(
        () => Object.fromEntries(servers.map((item) => [String(item?.id || '').trim(), String(item?.name || '').trim()])),
        [servers]
    );
    const bulkTestAction = useBulkAction({
        getId: (id) => String(id || ''),
        getLabel: (id) => serverNameById[String(id || '').trim()] || String(id || ''),
    });
    const bulkDeleteAction = useBulkAction({
        getId: (id) => String(id || ''),
        getLabel: (id) => serverNameById[String(id || '').trim()] || String(id || ''),
    });

    const resetForm = () => {
        setForm({
            name: '',
            url: '',
            username: '',
            password: '',
            apiToken: '',
            group: '',
            countryCode: '',
            tags: '',
            environment: 'unknown',
            health: 'unknown',
            panelType: PANEL_TYPE_3XUI,
        });
        setDetectingCountry(false);
        setEditingId(null);
        setFormDirty(false);
        setShowForm(false);
    };

    const openCreateServerModal = () => {
        setForm({
            name: '',
            url: '',
            username: '',
            password: '',
            apiToken: '',
            group: '',
            countryCode: '',
            tags: '',
            environment: 'unknown',
            health: 'unknown',
            panelType: PANEL_TYPE_3XUI,
        });
        setDetectingCountry(false);
        setEditingId(null);
        setFormDirty(false);
        setShowForm(true);
    };

    const resetBatchForm = () => {
        setBatchForm({
            username: '',
            password: '',
            apiToken: '',
            group: '',
            environment: 'unknown',
            health: 'unknown',
            panelType: PANEL_TYPE_3XUI,
            entries: '',
            testConnection: true,
        });
        setBatchResult(null);
        setBatchFormDirty(false);
        setShowBatchForm(false);
    };

    const closeCredentialRepair = () => {
        setRepairDirty(false);
        setCredentialRepair({
            open: false,
            serverId: '',
            username: '',
            password: '',
            apiToken: '',
            applyToSelected: false,
            reason: '',
        });
    };

    useEffect(() => {
        let disposed = false;
        const loadServerOrder = async () => {
            try {
                const res = await api.get('/system/servers/order');
                if (disposed) return;
                const ids = Array.isArray(res.data?.obj) ? res.data.obj.map((item) => String(item || '').trim()).filter(Boolean) : [];
                setServerOrder(ids);
            } catch (err) {
                if (!disposed) {
                    console.error('Failed to load server order:', err);
                }
            }
        };
        loadServerOrder();
        return () => {
            disposed = true;
        };
    }, []);

    useEffect(() => {
        const knownIds = servers.map((item) => String(item?.id || '').trim()).filter(Boolean);
        setServerOrder((prev) => {
            const next = prev.filter((id) => knownIds.includes(id));
            knownIds.forEach((id) => {
                if (!next.includes(id)) next.push(id);
            });
            return next.length === prev.length && next.every((id, index) => id === prev[index]) ? prev : next;
        });
    }, [servers]);

    useEffect(() => {
        if (!canMutate) return;
        const actionParam = searchParams.get('action');
        const editParam = searchParams.get('edit');
        if (actionParam === 'create') {
            openCreateServerModal();
            const nextParams = new URLSearchParams(searchParams);
            nextParams.delete('action');
            setSearchParams(nextParams, { replace: true });
            return;
        }
        if (editParam) {
            const target = servers.find((item) => String(item.id) === String(editParam));
            if (target) {
                const baseUrl = String(target.url || '').trim();
                const basePath = String(target.basePath || '/').trim();
                const panelUrl = !baseUrl ? '' : (!basePath || basePath === '/' ? baseUrl : `${baseUrl}${basePath.startsWith('/') ? basePath : `/${basePath}`}`);
                setForm({
                    name: target.name,
                    url: panelUrl,
                    username: target.username,
                    password: '',
                    apiToken: '',
                    group: target.group || '',
                    countryCode: target.countryCode || '',
                    tags: Array.isArray(target.tags) ? target.tags.join(', ') : '',
                    environment: target.environment || 'unknown',
                    health: target.health || 'unknown',
                    panelType: normalizePanelType(target.panelType),
                });
                setEditingId(target.id);
                setFormDirty(false);
                setShowForm(true);
                const nextParams = new URLSearchParams(searchParams);
                nextParams.delete('edit');
                setSearchParams(nextParams, { replace: true });
            }
        }
    }, [canMutate, searchParams, servers, setSearchParams]);

    useEffect(() => {
        const handlePageRefresh = (event) => {
            event.preventDefault();
            fetchServers({ force: true });
            refreshTelemetry({ preserveCurrent: true });
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, [fetchServers, refreshTelemetry]);

    const openCredentialRepair = (serverId, reason = '') => {
        const target = servers.find((item) => item.id === serverId);
        setRepairDirty(false);
        setCredentialRepair({
            open: true,
            serverId,
            username: String(target?.username || '').trim(),
            password: '',
            apiToken: '',
            applyToSelected: selectedIds.size > 1 && selectedIds.has(serverId),
            reason: String(reason || ''),
        });
    };

    const parseBatchEntries = (text) => {
        const lines = String(text || '').split(/\r?\n/);
        const items = [];

        for (let i = 0; i < lines.length; i++) {
            const rawLine = lines[i];
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;

            const parts = rawLine.split(/[\t,]/).map((item) => item.trim());
            if (parts.length === 1) {
                items.push({ line: i + 1, url: parts[0] });
                continue;
            }

            if (parts.length === 2) {
                items.push({ line: i + 1, name: parts[0], url: parts[1] });
                continue;
            }

            if (parts.length === 3) {
                items.push({ line: i + 1, name: parts[0], url: parts[1], basePath: parts[2] });
                continue;
            }

            throw new Error(locale === 'en-US' ? `Line ${i + 1}: Invalid format (expected 1-3 comma or tab separated columns)` : `第 ${i + 1} 行格式错误，请使用 1~3 列（逗号或 TAB 分隔）`);
        }

        return items;
    };

    const getPanelUrl = (server) => {
        const baseUrl = String(server?.url || '').trim();
        const basePath = String(server?.basePath || '/').trim();
        if (!baseUrl) return '';
        if (!basePath || basePath === '/') return baseUrl;
        return `${baseUrl}${basePath.startsWith('/') ? basePath : `/${basePath}`}`;
    };



    const handleDetectCountry = async () => {
        if (detectingCountry) return;
        const url = String(form.url || '').trim();
        const name = String(form.name || '').trim();
        if (!url && !name) {
            toast.error(locale === 'en-US' ? 'Enter a panel URL or server name first' : '请先填写面板地址或服务器名称');
            return;
        }
        setDetectingCountry(true);
        try {
            const res = await api.post('/servers/detect-country', { url, name });
            const code = String(res.data?.obj?.countryCode || '').trim().toUpperCase();
            if (code) {
                setForm((prev) => ({ ...prev, countryCode: code }));
                const flag = countryCodeToFlag(code);
                toast.success(
                    locale === 'en-US'
                        ? `Detected country: ${flag ? `${flag} ` : ''}${code}`
                        : `已识别地区：${flag ? `${flag} ` : ''}${code}`
                );
            } else {
                toast.error(locale === 'en-US' ? 'Unable to detect country automatically' : '未能自动识别所属地区，请手动选择');
            }
        } catch (err) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Country detection failed' : '地区识别失败', locale));
        } finally {
            setDetectingCountry(false);
        }
    };

    const handleTestFormConnection = async () => {
        if (testingFormConn) return;
        const url = String(form.url || '').trim();
        if (!url) {
            toast.error(t('comp.servers.fillComplete'));
            return;
        }
        setTestingFormConn(true);
        setFormTestResult(null);
        try {
            const hasManualCreds = Boolean(String(form.apiToken || '').trim())
                || (Boolean(String(form.username || '').trim()) && Boolean(String(form.password || '')));
            let res: any;
            if (editingId && !hasManualCreds) {
                res = await api.post(`/servers/${encodeURIComponent(editingId)}/test`, { persistCredentials: false });
            } else {
                res = await api.post('/servers/test-connection', {
                    name: form.name,
                    url,
                    panelType: form.panelType,
                    username: form.username,
                    password: form.password,
                    apiToken: form.apiToken,
                });
            }
            const latency = Number(res.data?.obj?.latencyMs || 0);
            const okMsg = latency > 0
                ? (locale === 'en-US' ? `Connected (${latency} ms)` : `连通正常（${latency} ms）`)
                : (locale === 'en-US' ? 'Connection succeeded' : '连通性测试成功');
            setFormTestResult({ ok: true, msg: okMsg });
            toast.success(okMsg);
        } catch (err) {
            const errMsg = getErrorMessage(err, locale === 'en-US' ? 'Connection test failed' : '连接测试失败', locale);
            setFormTestResult({ ok: false, msg: errMsg });
            toast.error(errMsg);
        } finally {
            setTestingFormConn(false);
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        const editingServer = editingId ? servers.find((item) => item.id === editingId) : null;
        const hasApiToken = String(form.apiToken || '').trim() !== '' || Boolean(editingServer?.apiTokenConfigured);
        const hasPasswordAuth = String(form.username || '').trim() !== '' && (editingId || String(form.password || '') !== '');
        if (!form.url || (!hasApiToken && !hasPasswordAuth)) {
            toast.error(t('comp.servers.fillComplete'));
            return;
        }
        setLoading(prev => ({ ...prev, submit: true }));
        try {
            const payload: Record<string, any> = {
                ...form,
                tags: String(form.tags || '')
                    .split(',')
                    .map((item) => item.trim())
                    .filter(Boolean),
                group: String(form.group || '').trim(),
                countryCode: String(form.countryCode || '').trim().toUpperCase(),
            };
            if (editingId) {
                // Keep existing passwords and tokens if edit form leaves them blank.
                if (!payload.password) {
                    delete payload.password;
                }
                if (!payload.apiToken) {
                    delete payload.apiToken;
                }
                const res = await updateServer(editingId, payload);
                toast.success(res.msg || t('comp.servers.serverUpdated'));
            } else {
                const res = await addServer(payload);
                toast.success(res.msg || t('comp.servers.serverAdded'));
            }
            resetForm();
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.common.operationFailed'), locale));
        }
        setLoading(prev => ({ ...prev, submit: false }));
    };

    const handleBatchSubmit = async (e) => {
        e.preventDefault();
        const username = String(batchForm.username || '').trim();
        const password = String(batchForm.password || '').trim();
        const apiToken = String(batchForm.apiToken || '').trim();
        if ((!username || !password) && !apiToken) {
            toast.error(t('comp.servers.fillCredentials'));
            return;
        }

        let items = [];
        try {
            items = parseBatchEntries(batchForm.entries);
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.servers.batchFormatError'), locale));
            return;
        }

        if (items.length === 0) {
            toast.error(t('comp.servers.fillAtLeastOne'));
            return;
        }

        setLoading(prev => ({ ...prev, batchSubmit: true }));
        setBatchResult(null);
        try {
            const payload = {
                common: {
                    username,
                    password,
                    apiToken,
                    group: String(batchForm.group || '').trim(),
                    environment: batchForm.environment,
                    health: batchForm.health,
                    panelType: batchForm.panelType,
                },
                testConnection: batchForm.testConnection,
                items,
            };
            const res = await addServersBatch(payload);
            setBatchResult(res.obj || null);
            toast.success(res.msg || t('comp.servers.batchAddDone'));
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.servers.batchAddFailed'), locale));
        }
        setLoading(prev => ({ ...prev, batchSubmit: false }));
    };

    const handleToggleMaintenance = async (server) => {
        if (!server?.id) return;
        const isCurrentlyMaintenance = String(server.health || '').trim().toLowerCase() === 'maintenance';
        const nextHealth = isCurrentlyMaintenance ? 'healthy' : 'maintenance';
        setLoading((prev) => ({ ...prev, [server.id]: true }));
        try {
            await updateServer(server.id, { health: nextHealth });
            toast.success(
                isCurrentlyMaintenance
                    ? (locale === 'en-US' ? `${server.name} exited maintenance mode` : `${server.name} 已退出维护模式`)
                    : (locale === 'en-US' ? `${server.name} entered maintenance mode` : `${server.name} 已进入维护模式`)
            );
        } catch (err) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Failed to toggle maintenance mode' : '切换维护模式失败', locale));
        } finally {
            setLoading((prev) => ({ ...prev, [server.id]: false }));
        }
    };

    const handleEdit = (server) => {
        setForm({
            name: server.name, url: getPanelUrl(server),
            username: server.username,
            password: '',
            apiToken: '',
            group: server.group || '',
            countryCode: server.countryCode || '',
            tags: Array.isArray(server.tags) ? server.tags.join(', ') : '',
            environment: server.environment || 'unknown',
            health: server.health || 'unknown',
            panelType: normalizePanelType(server.panelType),
        });
        setEditingId(server.id);
        setFormDirty(false);
        setShowForm(true);
    };

    function getAuthRepairCode(errorLike) {
        const code = String(errorLike?.code || errorLike?.response?.data?.code || '').trim();
        if (!code) return '';
        return PANEL_AUTH_REPAIR_CODES.has(code) ? code : '';
    }

    const showBatchToast = (title, report, onRetry = null) => {
        showAggregateToast({
            title,
            report,
            successLabel: uiText.toastSuccess,
            failureLabel: uiText.toastFailed,
            detailsLabel: uiText.toastDetails,
            retryLabel: uiText.toastRetry,
            closeLabel: uiText.toastClose,
            onRetry,
        });
    };

    const handleDelete = async (id) => {
        const ok = await confirmAction({
            title: t('comp.servers.deleteTitle'),
            message: t('comp.servers.deleteMessage'),
            details: t('comp.servers.deleteDetails'),
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;
        setLoading((prev) => ({ ...prev, [`delete-${id}`]: true }));
        try {
            await removeServer(id);
            toast.success(t('comp.servers.serverDeleted'));
            refreshTelemetry({ quiet: true });
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.common.deleteFailed'), locale));
        }
        setLoading((prev) => ({ ...prev, [`delete-${id}`]: false }));
    };

    // Batch Actions
    const toggleSelect = (id) => {
        const newSet = new Set(selectedIds);
        if (newSet.has(id)) newSet.delete(id);
        else newSet.add(id);
        setSelectedIds(newSet);
    };

    const toggleSelectAll = () => {
        const visibleIds = filteredServers.map((item) => item.id);
        if (visibleIds.length === 0) return;
        const everySelected = visibleIds.every((id) => selectedIds.has(id));
        if (everySelected) {
            const next = new Set(selectedIds);
            visibleIds.forEach((id) => next.delete(id));
            setSelectedIds(next);
            return;
        }
        setSelectedIds((prev) => new Set([...prev, ...visibleIds]));
    };

    const handleBulkDelete = async () => {
        const targetIds = Array.from(selectedIds).filter((id) => visibleServerIdSet.has(id));
        if (targetIds.length === 0) return;
        const ok = await confirmAction({
            title: t('comp.servers.batchDeleteTitle'),
            message: t('comp.servers.batchDeleteMessage', { count: targetIds.length }),
            details: t('comp.servers.batchDeleteDetails'),
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;
        const executeDelete = async (id) => {
            const res = await api.delete(`/servers/${encodeURIComponent(id)}`);
            return {
                message: res.data?.msg || t('comp.servers.serverDeleted'),
            };
        };
        const runDelete = async (ids) => {
            const report = await bulkDeleteAction.run(ids, executeDelete, {
                mapError: (error) => ({
                    message: getErrorMessage(error, t('comp.common.deleteFailed'), locale),
                }),
            });
            if (report.successCount > 0) {
                invalidateServerPanelDataCache();
                await fetchServers({ force: true });
                refreshTelemetry({ quiet: true });
            }
            setSelectedIds((previous) => {
                const next = new Set(previous);
                report.successItems.forEach((item) => next.delete(item.id));
                return next;
            });
            showBatchToast(
                uiText.bulkDeleteTitle,
                report,
                report.failureCount > 0 ? () => runDelete(report.failureItems.map((item) => item.item)) : null
            );
            return report;
        };
        await runDelete(targetIds);
    };

    const handleBulkTest = async () => {
        const targetIds = Array.from(selectedIds).filter((id) => visibleServerIdSet.has(id));
        if (targetIds.length === 0) return;
        const executeTest = async (id) => {
            const res = await testConnection(id);
            const authCode = getAuthRepairCode(res);
            if (!res?.success) {
                const error: any = new Error(res?.msg || t('comp.common.connectFailed'));
                error.code = authCode || res?.code || '';
                error.meta = { authCode };
                throw error;
            }
            return {
                message: res.msg || t('comp.servers.connectSuccess'),
                meta: { authCode },
            };
        };
        const runTest = async (ids) => {
            const report = await bulkTestAction.run(ids, executeTest, {
                mapError: (error) => ({
                    message: getErrorMessage(error, t('comp.common.connectFailed'), locale),
                    meta: error?.meta || { authCode: getAuthRepairCode(error) },
                }),
                onItemSettled: (result) => {
                    setTestResults((previous) => ({
                        ...previous,
                        [result.id]: result.success ? 'success' : 'error',
                    }));
                },
            });
            refreshTelemetry({ quiet: true });
            const repairTarget = report.failureItems.find((item) => item?.meta?.authCode || getAuthRepairCode(item?.error));
            if (repairTarget) {
                openCredentialRepair(repairTarget.id, repairTarget.message || t('comp.common.authFailed'));
            }
            showBatchToast(
                uiText.bulkTestTitle,
                report,
                report.failureCount > 0 ? () => runTest(report.failureItems.map((item) => item.item)) : null
            );
            return report;
        };
        await runTest(targetIds);
    };

    const handleCredentialRepairSubmit = async (e) => {
        e.preventDefault();
        const username = String(credentialRepair.username || '').trim();
        const password = String(credentialRepair.password || '');
        const apiToken = String(credentialRepair.apiToken || '').trim();
        if ((!username || !password) && !apiToken) {
            toast.error(t('comp.servers.enterCredentials'));
            return;
        }

        const selectedTargetIds = credentialRepair.applyToSelected
            ? Array.from(selectedIds).filter((id) => visibleServerIdSet.has(id))
            : [];
        const baseTarget = credentialRepair.serverId ? [credentialRepair.serverId] : [];
        const targetIds = Array.from(new Set([...(selectedTargetIds.length > 0 ? selectedTargetIds : baseTarget)]));
        if (targetIds.length === 0) {
            toast.error(t('comp.servers.noRepairNeeded'));
            return;
        }

        setLoading((prev) => ({ ...prev, repairCredentials: true }));
        const failures = [];
        let successCount = 0;

        for (const id of targetIds) {
            try {
                const res = await testConnection(id, {
                    ...(apiToken ? { apiToken } : { username, password }),
                    persistCredentials: true,
                });
                if (res?.success) {
                    successCount += 1;
                    setTestResults((prev) => ({ ...prev, [id]: 'success' }));
                } else {
                    failures.push({ id, msg: res?.msg || t('comp.common.connectFailed') });
                    setTestResults((prev) => ({ ...prev, [id]: 'error' }));
                }
            } catch (err) {
                failures.push({ id, msg: getErrorMessage(err, t('comp.common.connectFailed'), locale) });
                setTestResults((prev) => ({ ...prev, [id]: 'error' }));
            }
        }

        invalidateServerPanelDataCache();
        await fetchServers({ force: true });
        setLoading((prev) => ({ ...prev, repairCredentials: false }));

        if (successCount > 0) {
            closeCredentialRepair();
            const successMsg = locale === 'en-US'
                ? `Credentials saved: ${successCount}/${targetIds.length} nodes repaired`
                : `凭据已保存：${successCount}/${targetIds.length} 节点修复成功`;
            toast.success(successMsg);
            if (failures.length > 0) {
                const failMsg = locale === 'en-US'
                    ? `Still ${failures.length} nodes failed to connect. Please verify passwords.`
                    : `仍有 ${failures.length} 个节点连接失败，请核对密码是否一致`;
                toast.error(failMsg);
            }
            return;
        }
        toast.error(t('comp.servers.credentialCheckFailed'));
    };

    const handleTest = async (id) => {
        setLoading(prev => ({ ...prev, [`test-${id}`]: true }));
        try {
            const res = await testConnection(id);
            setTestResults(prev => ({ ...prev, [id]: res.success ? 'success' : 'error' }));
            if (res.success) {
                toast.success(t('comp.servers.connectSuccess'));
            } else {
                toast.error(res.msg || t('comp.common.connectFailed'));
                const authCode = getAuthRepairCode(res);
                if (authCode) {
                    openCredentialRepair(id, res.msg || t('comp.common.authFailed'));
                }
            }
        } catch (err) {
            setTestResults(prev => ({ ...prev, [id]: 'error' }));
            const authCode = getAuthRepairCode(err);
            if (authCode) {
                const reason = err?.response?.data?.msg || t('comp.servers.authFailedUpdate');
                openCredentialRepair(id, reason);
                toast.error(reason);
            } else {
                toast.error(getErrorMessage(err, t('comp.common.connectFailed'), locale));
            }
        }
        refreshTelemetry({ quiet: true });
        setLoading(prev => ({ ...prev, [`test-${id}`]: false }));
    };

    const orderedServers = useMemo(() => {
        const orderMap = new Map();
        serverOrder.forEach((id, index) => orderMap.set(id, index));
        return servers.toSorted((a, b) => {
            const aId = String(a?.id || '').trim();
            const bId = String(b?.id || '').trim();
            const aIndex = orderMap.has(aId) ? orderMap.get(aId) : Number.MAX_SAFE_INTEGER;
            const bIndex = orderMap.has(bId) ? orderMap.get(bId) : Number.MAX_SAFE_INTEGER;
            if (aIndex !== bIndex) return aIndex - bIndex;
            return String(a?.name || '').localeCompare(String(b?.name || ''), locale, { sensitivity: 'base' });
        });
    }, [locale, serverOrder, servers]);

    const groupOptions = useMemo(() => {
        const set = new Set(
            orderedServers
                .map((item) => String(item.group || '').trim())
                .filter(Boolean)
        );
        return Array.from(set).sort((a, b) => a.localeCompare(b));
    }, [orderedServers]);

    const filteredServers = useMemo(() => {
        const keyword = String(deferredSearchKeyword || '').trim().toLowerCase();
        return orderedServers.filter((server) => {
            if (filterGroup !== 'all' && String(server.group || '') !== filterGroup) return false;
            const telemetry = telemetryByServerId[String(server.id || '').trim()] || null;
            const liveStatus = resolveServerLiveStatus(server, telemetry);
            const credentialStatus = String(server.credentialStatus || 'configured');
            const currentLatency = Number(telemetry?.current?.latencyMs);
            if (statusFilter !== 'all' && liveStatus !== statusFilter) return false;
            if (credentialFilter !== 'all' && credentialStatus !== credentialFilter) return false;
            if (latencyFilter === 'slow' && !(Number.isFinite(currentLatency) && currentLatency >= 150)) return false;
            if (latencyFilter === 'critical' && !(Number.isFinite(currentLatency) && currentLatency >= 300)) return false;
            if (!keyword) return true;
            const tagsText = Array.isArray(server.tags) ? server.tags.join(' ') : '';
            const text = [
                server.name,
                server.url,
                server.username,
                server.apiTokenConfigured ? 'api token bearer' : '',
                server.group,
                server.countryCode,
                server.environment,
                server.health,
                liveStatus,
                credentialStatus,
                tagsText,
            ]
                .map((item) => String(item || '').toLowerCase())
                .join(' ');
            return text.includes(keyword);
        });
    }, [orderedServers, deferredSearchKeyword, filterGroup, telemetryByServerId, statusFilter, credentialFilter, latencyFilter]);
    const visibleServerIdSet = useMemo(
        () => new Set(filteredServers.map((item) => item.id)),
        [filteredServers]
    );
    const visibleSelectedCount = useMemo(
        () => filteredServers.filter((item) => selectedIds.has(item.id)).length,
        [filteredServers, selectedIds]
    );

    useEffect(() => {
        setSelectedIds((prev) => {
            if (prev.size === 0) return prev;
            let changed = false;
            const next = new Set<string>();
            prev.forEach((id) => {
                if (visibleServerIdSet.has(id)) {
                    next.add(id);
                } else {
                    changed = true;
                }
            });
            return changed ? next : prev;
        });
    }, [visibleServerIdSet]);

    const allVisibleSelected = filteredServers.length > 0 && filteredServers.every((item) => selectedIds.has(item.id));
    const repairTargetServer = servers.find((item) => item.id === credentialRepair.serverId) || null;
    const uiText = useMemo(() => (
        locale === 'zh-CN'
            ? {
                total: '服务器',
                groups: '分组',
                current: '运维视角',
                global: '全局运维',
                filterSummary: `显示 ${filteredServers.length} / ${servers.length}`,
                searchPlaceholder: '搜索名称 / URL / 标签',
                allGroups: '全部分组',
                allStatus: '全部状态',
                statusOnline: '在线',
                statusAuthFailed: '认证失败',
                statusOffline: '离线',
                statusMaintenance: '维护',
                statusUnknown: '未采样',
                allCredentials: '全部凭据',
                credentialReady: '凭据正常',
                credentialMissing: '缺失',
                credentialBroken: '损坏',
                allLatency: '全部延迟',
                latencySlow: 'RTT ≥ 150ms',
                latencyCritical: 'RTT ≥ 300ms',
                noMatchTitle: '没有匹配的服务器',
                noMatchSubtitle: '请调整搜索关键词或分组筛选条件',
                bulkTestTitle: '批量连通性检测',
                bulkDeleteTitle: '批量删除服务器',
                toastSuccess: '成功',
                toastFailed: '失败',
                toastDetails: '展开失败详情',
                toastRetry: '重试失败项',
                toastClose: '关闭',
            }
            : {
                total: 'Servers',
                groups: 'Groups',
                current: 'Ops scope',
                global: 'Global operations',
                filterSummary: `Showing ${filteredServers.length} / ${servers.length}`,
                searchPlaceholder: 'Search by name / URL / tag',
                allGroups: 'All groups',
                allStatus: 'All status',
                statusOnline: 'Online',
                statusAuthFailed: 'Auth Failed',
                statusOffline: 'Offline',
                statusMaintenance: 'Maintenance',
                statusUnknown: 'Unsampled',
                allCredentials: 'All credentials',
                credentialReady: 'Configured',
                credentialMissing: 'Missing',
                credentialBroken: 'Broken',
                allLatency: 'All latency',
                latencySlow: 'RTT ≥ 150ms',
                latencyCritical: 'RTT ≥ 300ms',
                noMatchTitle: 'No matching servers',
                noMatchSubtitle: 'Adjust the search keyword or group filter.',
                bulkTestTitle: 'Batch connectivity check',
                bulkDeleteTitle: 'Batch node delete',
                toastSuccess: 'Succeeded',
                toastFailed: 'Failed',
                toastDetails: 'Show failed details',
                toastRetry: 'Retry failed items',
                toastClose: 'Close',
            }
    ), [filteredServers.length, locale, servers.length]);
    const activeScopeLabel = filterGroup !== 'all' ? filterGroup : uiText.global;
    const orderedServerIds = useMemo(
        () => orderedServers.map((item) => String(item?.id || '').trim()).filter(Boolean),
        [orderedServers]
    );
    const bulkActionBusy = bulkTestAction.pendingIds.length > 0 || bulkDeleteAction.pendingIds.length > 0;
    const isServerBusy = (serverId) => (
        Boolean(loading[`test-${serverId}`])
        || Boolean(loading[`delete-${serverId}`])
        || bulkTestAction.isPending(serverId)
        || bulkDeleteAction.isPending(serverId)
    );

    const moveServer = async (serverId, direction) => {
        const visibleIds = filteredServers.map((item) => String(item.id || '').trim()).filter(Boolean);
        const currentVisibleIndex = visibleIds.indexOf(serverId);
        const swapWithId = visibleIds[currentVisibleIndex + direction];
        if (currentVisibleIndex === -1 || !swapWithId) return;

        const nextOrder = [...orderedServerIds];
        const currentIndex = nextOrder.indexOf(serverId);
        const swapIndex = nextOrder.indexOf(swapWithId);
        if (currentIndex === -1 || swapIndex === -1) return;
        [nextOrder[currentIndex], nextOrder[swapIndex]] = [nextOrder[swapIndex], nextOrder[currentIndex]];

        setLoading((prev) => ({ ...prev, serverOrder: true }));
        try {
            const res = await api.put('/system/servers/order', { serverIds: nextOrder });
            const persistedOrder = Array.isArray(res.data?.obj?.serverIds)
                ? res.data.obj.serverIds.map((item) => String(item || '').trim()).filter(Boolean)
                : nextOrder;
            setServerOrder(persistedOrder);
            toast.success(t('comp.servers.serverOrderUpdated'));
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.servers.serverOrderUpdateFailed'), locale));
        }
        setLoading((prev) => ({ ...prev, serverOrder: false }));
    };

    const renderMobileServerCard = (server, index) => {
        const isSelected = selectedIds.has(server.id);
        const isActive = false;
        const telemetry = telemetryByServerId[String(server.id || '').trim()] || null;
        const liveStatus = resolveServerLiveStatus(server, telemetry);
        const liveStatusBadge = getLiveStatusBadge(liveStatus, uiText);
        const rowBusy = isServerBusy(server.id);
        const credentialStatus = String(server.credentialStatus || 'configured');
        const serverGroup = server.group || t('comp.servers.ungrouped');
        const serverTags = Array.isArray(server.tags) ? server.tags : [];
        const serverEnvironment = formatServerEnvironment(server.environment, locale);
        const authLabel = server.apiTokenConfigured ? 'API Token' : (server.username || '—');
        const testState = testResults[server.id];
        const testStateText = testState === 'success'
            ? t('comp.servers.testOk')
            : testState === 'error'
                ? t('comp.servers.testFail')
                : t('pages.servers.notTested');
        const testStateBadge = testState === 'success'
            ? 'badge-success'
            : testState === 'error'
                ? 'badge-danger'
                : 'badge-neutral';
        const credentialBadge = credentialStatus === 'unreadable'
            ? { cls: 'badge-danger', text: t('comp.servers.credBroken') }
            : (credentialStatus === 'missing'
                ? { cls: 'badge-warning', text: t('comp.servers.credMissing') }
                : { cls: 'badge-success', text: t('comp.servers.credSaved') });

        return (
            <article
                key={server.id}
                className={`card servers-mobile-card${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}${rowBusy ? ' is-pending' : ''}`}
                onClick={() => {
                    if (canMutate && !rowBusy) {
                        toggleSelect(server.id);
                    }
                }}
                onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && canMutate && !rowBusy) {
                        e.preventDefault();
                        toggleSelect(server.id);
                    }
                }}
                tabIndex={canMutate ? 0 : undefined}
                aria-busy={rowBusy}
            >
                <div className="servers-mobile-card-top">
                    {canMutate ? (
                        <label className="servers-mobile-check">
                            <input name="serversField"
                                type="checkbox"
                                aria-label={t('pages.servers.selectServer', { name: server.name || server.id })}
                                className="checkbox"
                                checked={isSelected}
                                disabled={rowBusy}
                                onClick={(e) => e.stopPropagation()}
                                onChange={() => toggleSelect(server.id)}
                            />
                        </label>
                    ) : <span />}
                    <div className="servers-mobile-order">
                        <span className="servers-mobile-order-number">#{index + 1}</span>
                        {canMutate ? (
                            <div className="servers-mobile-order-actions">
                                <button
                                    type="button"
                                    className="btn btn-ghost btn-xs btn-icon"
                                    aria-label={t('pages.servers.moveUp') + ' ' + server.name}
                                    title={t('pages.servers.moveUp')}
                                    disabled={index === 0 || loading.serverOrder || rowBusy}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        moveServer(server.id, -1);
                                    }}
                                >
                                    <HiOutlineArrowUp />
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-ghost btn-xs btn-icon"
                                    aria-label={t('pages.servers.moveDown') + ' ' + server.name}
                                    title={t('pages.servers.moveDown')}
                                    disabled={index === filteredServers.length - 1 || loading.serverOrder || rowBusy}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        moveServer(server.id, 1);
                                    }}
                                >
                                    <HiOutlineArrowDown />
                                </button>
                            </div>
                        ) : null}
                    </div>
                </div>

                <div className="servers-mobile-card-main">
                    <button
                        type="button"
                        className={`table-cell-link-button servers-mobile-title ${isActive ? 'text-glow' : ''}`}
                        title={server.name}
                        onClick={(e) => { e.stopPropagation(); navigate(`/servers/${server.id}`); }}
                    >
                        <CountryFlag flag={resolveServerFlag(server)} label={server.name} />
                        {server.name}
                    </button>
                </div>

                <div className="servers-mobile-badges">
                    <span className="badge badge-neutral">{serverGroup}</span>
                    {serverEnvironment ? <span className="badge badge-info">{serverEnvironment}</span> : null}
                    <span className={`badge ${liveStatusBadge.cls}`}>{liveStatusBadge.text}</span>
                    {pingResults[server.id] && (
                        pingResults[server.id].online && Number(pingResults[server.id].latencyMs) > 0 ? (
                            pingResults[server.id].latencyMs < 100 ? (
                                <span className="badge badge-success">{pingResults[server.id].latencyMs}ms</span>
                            ) : pingResults[server.id].latencyMs <= 300 ? (
                                <span className="badge badge-warning">{pingResults[server.id].latencyMs}ms</span>
                            ) : (
                                <span className="badge badge-danger">{pingResults[server.id].latencyMs}ms</span>
                            )
                        ) : (
                            <span className="badge badge-danger">{locale === 'en-US' ? 'Timeout' : '超时'}</span>
                        )
                    )}
                    {(server.credentialStatus === 'missing' || server.credentialStatus === 'broken' || server.credentialStatus === 'unreadable') && (
                        <span className={`badge ${credentialBadge.cls}`}>{credentialBadge.text}</span>
                    )}
                </div>

                <div className="servers-mobile-meta-inline">
                    <span className="servers-mobile-meta-label">{t('comp.servers.account')}</span>
                    <span className="servers-mobile-meta-value">{authLabel}</span>
                </div>

                <ServerTelemetryCell
                    telemetry={telemetry}
                    loading={telemetryLoading}
                    locale={locale}
                />

                {serverTags.length > 0 ? (
                    <div className="servers-mobile-tags">
                        {serverTags.slice(0, 1).map((tag) => (
                            <span key={`${server.id}-${tag}`} className="badge badge-info">{tag}</span>
                        ))}
                        {serverTags.length > 1 ? (
                            <span className="badge badge-neutral" title={serverTags.slice(1).join(', ')}>+{serverTags.length - 1}</span>
                        ) : null}
                    </div>
                ) : null}

                <div className="servers-mobile-actions" role="presentation" onClick={(e) => e.stopPropagation()}>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate(`/servers/${server.id}`)} title={t('comp.servers.details')}>
                        <HiOutlineEye /> {t('comp.servers.details')}
                    </button>
                    {canMutate && (
                        <>
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => handleTest(server.id)}
                                disabled={rowBusy}
                            >
                                {rowBusy ? <span className="spinner" /> : <HiOutlineSignal />}
                                {testState === 'success' ? t('comp.servers.testOk') : testState === 'error' ? t('comp.servers.testFail') : t('comp.servers.testConnect')}
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleEdit(server)} aria-label={t('comp.common.edit')} disabled={rowBusy}>
                                <HiOutlinePencilSquare /> {t('comp.common.edit')}
                            </button>
                            <button type="button" className="btn btn-danger btn-sm" onClick={() => handleDelete(server.id)} aria-label={t('comp.common.delete')} disabled={rowBusy}>
                                <HiOutlineTrash /> {t('comp.common.delete')}
                            </button>
                        </>
                    )}
                </div>
            </article>
        );
    };

    return (
        <>
            <Header
                title={t('pages.servers.title')}
            />
            <div className="page-content page-content--wide page-enter servers-page">
                <ListToolbar
                    className="servers-toolbar glass-panel mb-6"
                    filters={(
                        <>
                            <input name="serversSearchKeyword"
                                className="form-input servers-filter-search"
                                aria-label={uiText.searchPlaceholder}
                                placeholder={uiText.searchPlaceholder}
                                value={searchKeyword}
                                onChange={(e) => setSearchKeyword(e.target.value)}
                            />
                            <select name="serversFilterGroup" className="form-select servers-filter-select" aria-label={uiText.allGroups} value={filterGroup} onChange={(e) => setFilterGroup(e.target.value)}>
                                <option value="all">{uiText.allGroups}</option>
                                {groupOptions.map((group) => <option key={group} value={group}>{group}</option>)}
                            </select>
                            <select name="serversStatusFilter" className="form-select servers-filter-select" aria-label={uiText.allStatus} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                                <option value="all">{uiText.allStatus}</option>
                                <option value="online">{uiText.statusOnline}</option>
                                <option value="auth_failed">{uiText.statusAuthFailed}</option>
                                <option value="offline">{uiText.statusOffline}</option>
                                <option value="maintenance">{uiText.statusMaintenance}</option>
                                <option value="unknown">{uiText.statusUnknown}</option>
                            </select>
                            <select name="serversCredentialFilter" className="form-select servers-filter-select" aria-label={uiText.allCredentials} value={credentialFilter} onChange={(e) => setCredentialFilter(e.target.value)}>
                                <option value="all">{uiText.allCredentials}</option>
                                <option value="configured">{uiText.credentialReady}</option>
                                <option value="missing">{uiText.credentialMissing}</option>
                                <option value="unreadable">{uiText.credentialBroken}</option>
                            </select>
                            <select name="serversLatencyFilter" className="form-select servers-filter-select" aria-label={uiText.allLatency} value={latencyFilter} onChange={(e) => setLatencyFilter(e.target.value)}>
                                <option value="all">{uiText.allLatency}</option>
                                <option value="slow">{uiText.latencySlow}</option>
                                <option value="critical">{uiText.latencyCritical}</option>
                            </select>
                        </>
                    )}
                    summary={canMutate && visibleSelectedCount > 0 ? (
                        <div className="flex gap-2 items-center animate-fade-in servers-selection-bar servers-selection-bar-takeover">
                            <span className="text-sm font-bold px-2 bulk-toolbar-count">{t('pages.servers.toolbar.selectedItems', { count: visibleSelectedCount })}</span>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={handleBulkTest} disabled={bulkActionBusy}>
                                {bulkTestAction.pendingIds.length > 0 ? <span className="spinner" /> : <HiOutlineSignal />} {t('pages.servers.toolbar.bulkTest')}
                            </button>
                            <button type="button" className="btn btn-danger btn-sm" onClick={handleBulkDelete} disabled={bulkActionBusy}>
                                <HiOutlineTrash /> {t('pages.servers.toolbar.bulkDelete')}
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedIds(new Set())} disabled={bulkActionBusy}>
                                {t('pages.servers.toolbar.cancelSelectAll')}
                            </button>
                        </div>
                    ) : (
                        <div className="servers-toolbar-summary" aria-label={uiText.current}>
                            <div className="servers-summary-pill">
                                <span className="servers-summary-label">{uiText.total}</span>
                                <span className="servers-summary-value">{servers.length}</span>
                            </div>
                            <div className="servers-summary-pill">
                                <span className="servers-summary-label">{uiText.groups}</span>
                                <span className="servers-summary-value">{groupOptions.length}</span>
                            </div>
                            <div className="servers-summary-pill">
                                <span className="servers-summary-label">{uiText.current}</span>
                                <span className="servers-summary-value" title={activeScopeLabel}>{activeScopeLabel}</span>
                            </div>
                            {filteredServers.length !== servers.length ? (
                                <span className="text-sm text-muted servers-filter-summary">{uiText.filterSummary}</span>
                            ) : null}
                        </div>
                    )}
                    actions={!canMutate || visibleSelectedCount > 0 ? null : (
                        <>
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={handlePingAll}
                                disabled={pingingAll}
                            >
                                {pingingAll ? <span className="spinner" /> : <HiOutlineSignal />} {t('pages.servers.toolbar.pingAll') || (locale === 'en-US' ? 'Ping All' : '全部测速')}
                            </button>
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => { setBatchResult(null); setShowBatchForm(true); }}
                            >
                                <HiOutlinePlusCircle /> {t('pages.servers.toolbar.bulkAdd')}
                            </button>
                            {isCompactLayout && (
                                <button type="button" className="btn btn-secondary btn-sm servers-select-all-btn" onClick={toggleSelectAll}>
                                    {allVisibleSelected ? t('comp.common.deselectAll') : t('comp.common.selectAll')}
                                </button>
                            )}
                            <button type="button" className="btn btn-primary btn-sm" onClick={openCreateServerModal}>
                                <HiOutlinePlusCircle /> {t('pages.servers.toolbar.addServer')}
                            </button>
                        </>
                    )}
                />

                {/* Server List */}
                {/* Empty states sit in the list's card, matching the user list. */}
                {servers.length === 0 ? (
                    <div className="table-container p-4">
                        <EmptyState
                            title={t('pages.servers.empty.noServersTitle')}
                            subtitle={t('pages.servers.empty.noServersSubtitle')}
                            action={canMutate ? <button type="button" className="btn btn-primary btn-sm" onClick={openCreateServerModal}><HiOutlinePlusCircle /> {t('pages.servers.empty.addAction')}</button> : undefined}
                        />
                    </div>
                ) : filteredServers.length === 0 ? (
                    <div className="table-container p-4">
                        <EmptyState
                            title={uiText.noMatchTitle}
                            subtitle={uiText.noMatchSubtitle}
                            action={(
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => {
                                        setSearchKeyword('');
                                        setFilterGroup('all');
                                        setStatusFilter('all');
                                        setCredentialFilter('all');
                                        setLatencyFilter('all');
                                    }}
                                >
                                    {t('pages.servers.empty.clearFilters')}
                                </button>
                            )}
                        />
                    </div>
                ) : isCompactLayout ? (
                    <div className="servers-mobile-list">
                        {filteredServers.map((server, index) => renderMobileServerCard(server, index))}
                    </div>
                ) : (
                    <div className="table-container" role="region" aria-label={t('comp.common.dataTable')} tabIndex={0}>
                        <table className="table servers-table">
                            <thead>
                                <tr>
                                    {canMutate && (
                                        <th className="table-cell-center servers-select-column">
                                            <input
                                                name="serversSelectAllRows"
                                                type="checkbox"
                                                className="checkbox"
                                                aria-label={allVisibleSelected ? t('comp.common.deselectAll') : t('comp.common.selectAll')}
                                                checked={allVisibleSelected}
                                                onChange={toggleSelectAll}
                                            />
                                        </th>
                                    )}
                                    {canMutate && <th className="table-cell-center servers-move-column">{t('pages.servers.cols.move')}</th>}
                                    <th className="table-cell-center servers-order-column">{t('pages.servers.cols.sequence')}</th>
                                    <th className="servers-name-column">{t('pages.servers.cols.server')}</th>
                                    <th className="servers-telemetry-column">{t('pages.servers.cols.telemetry')}</th>
                                    <th className="servers-group-column">{t('pages.servers.cols.group')}</th>
                                    <th className="servers-account-column">{t('pages.servers.cols.account')}</th>
                                    <th className="servers-status-column">{t('pages.servers.cols.status')}</th>
                                    <th className="table-cell-actions servers-actions-column">{t('pages.servers.cols.actions')}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {filteredServers.map((server, index) => {
                            const isSelected = selectedIds.has(server.id);
                            const isActive = false;
                            const telemetry = telemetryByServerId[String(server.id || '').trim()] || null;
                            const liveStatus = resolveServerLiveStatus(server, telemetry);
                            const liveStatusBadge = getLiveStatusBadge(liveStatus, uiText);
                            const rowBusy = isServerBusy(server.id);
                            const credentialStatus = String(server.credentialStatus || 'configured');
                            const serverGroup = server.group || t('comp.servers.ungrouped');
                            const serverTags = Array.isArray(server.tags) ? server.tags : [];
                            const serverEnvironment = formatServerEnvironment(server.environment, locale);
                            const authLabel = server.apiTokenConfigured ? 'API Token' : (server.username || '—');
                            const testState = testResults[server.id];
                            const testStateText = testState === 'success'
                                ? t('comp.servers.testOk')
                                : testState === 'error'
                                    ? t('comp.servers.testFail')
                                    : t('pages.servers.notTested');
                            const testStateBadge = testState === 'success'
                                ? 'badge-success'
                                : testState === 'error'
                                    ? 'badge-danger'
                                    : 'badge-neutral';
                            const credentialBadge = credentialStatus === 'unreadable'
                                ? { cls: 'badge-danger', text: t('comp.servers.credBroken') }
                                : (credentialStatus === 'missing'
                                    ? { cls: 'badge-warning', text: t('comp.servers.credMissing') }
                                    : { cls: 'badge-success', text: t('comp.servers.credSaved') });
                            return (
                                <tr
                                    key={server.id}
                                    className={`servers-table-row ${isSelected ? 'server-card-selected' : ''} ${isActive ? 'active' : ''}${rowBusy ? ' is-pending' : ''}`}
                                    onClick={() => {
                                        if (canMutate && !rowBusy) {
                                            toggleSelect(server.id);
                                        }
                                    }}
                                    aria-busy={rowBusy}
                                >
                                    {canMutate && (
                                        <td className="table-cell-center mobile-checkbox-cell" data-label="" onClick={(e) => e.stopPropagation()}>
                                            <input name={`serversField2-${index}`}
                                                type="checkbox"
                                                aria-label={t('pages.servers.selectServer', { name: server.name || server.id })}
                                                className="checkbox"
                                                checked={isSelected}
                                                disabled={rowBusy}
                                                onChange={() => toggleSelect(server.id)}
                                            />
                                        </td>
                                    )}
                                    {canMutate && (
                                        <td className="table-cell-center servers-move-cell" data-label={t('pages.servers.cols.move')} onClick={(e) => e.stopPropagation()}>
                                            <div className="servers-order-actions">
                                                <button
                                                    type="button"
                                                    className="btn btn-ghost btn-xs btn-icon"
                                                    aria-label={t('pages.servers.moveUp') + ' ' + server.name}
                                                    title={t('pages.servers.moveUp')}
                                                    disabled={index === 0 || loading.serverOrder || rowBusy}
                                                    onClick={() => moveServer(server.id, -1)}
                                                >
                                                    <HiOutlineArrowUp />
                                                </button>
                                                <button
                                                    type="button"
                                                    className="btn btn-ghost btn-xs btn-icon"
                                                    aria-label={t('pages.servers.moveDown') + ' ' + server.name}
                                                    title={t('pages.servers.moveDown')}
                                                    disabled={index === filteredServers.length - 1 || loading.serverOrder || rowBusy}
                                                    onClick={() => moveServer(server.id, 1)}
                                                >
                                                    <HiOutlineArrowDown />
                                                </button>
                                            </div>
                                        </td>
                                    )}
                                    <td className="table-cell-center servers-order-cell" data-label={t('pages.servers.cols.sequence')} onClick={(e) => e.stopPropagation()}>
                                        <div className="servers-order-stack">
                                            <span className="servers-order-number">{index + 1}</span>
                                        </div>
                                    </td>
                                    <td className="servers-name-cell" data-label={t('pages.servers.cols.server')}>
                                        <div className="servers-name-stack">
                                            <div className="servers-name-head">
                                                <button
                                                    type="button"
                                                    className={`table-cell-link-button server-card-name-trigger ${isActive ? 'text-glow' : ''}`}
                                                    title={server.name}
                                                    onClick={(e) => { e.stopPropagation(); navigate(`/servers/${server.id}`); }}
                                                >
                                                    <span className="server-card-name">
                                                        <CountryFlag flag={resolveServerFlag(server)} label={server.name} />
                                                        {server.name}
                                                    </span>
                                                </button>
                                                <span
                                                    className={`badge servers-panel-badge ${isSuiServer(server) ? 'badge-info' : 'badge-neutral'}`}
                                                    title={t('comp.servers.panelType')}
                                                >
                                                    {normalizePanelType(server.panelType)}
                                                </span>
                                                {pingResults[server.id] && (
                                                    pingResults[server.id].online && Number(pingResults[server.id].latencyMs) > 0 ? (
                                                        pingResults[server.id].latencyMs < 100 ? (
                                                            <span className="badge badge-success">{pingResults[server.id].latencyMs}ms</span>
                                                        ) : pingResults[server.id].latencyMs <= 300 ? (
                                                            <span className="badge badge-warning">{pingResults[server.id].latencyMs}ms</span>
                                                        ) : (
                                                            <span className="badge badge-danger">{pingResults[server.id].latencyMs}ms</span>
                                                        )
                                                    ) : (
                                                        <span className="badge badge-danger">{locale === 'en-US' ? 'Timeout' : '超时'}</span>
                                                    )
                                                )}
                                            </div>
                                            {isCondensedLayout ? (
                                                <div className="servers-mobile-summary servers-condensed-summary">
                                                    <div className="servers-mobile-summary-row">
                                                        <span className="badge badge-neutral">{t('comp.servers.groupPrefix')}: {serverGroup}</span>
                                                        {serverEnvironment ? <span className="badge badge-info">{serverEnvironment}</span> : null}
                                                        {serverTags.slice(0, 1).map((tag) => (
                                                            <span key={`${server.id}-mobile-${tag}`} className="badge badge-info">{tag}</span>
                                                        ))}
                                                        {serverTags.length > 1 ? (
                                                            <span className="badge badge-neutral" title={serverTags.slice(1).join(', ')}>+{serverTags.length - 1}</span>
                                                        ) : null}
                                                    </div>
                                                    <div className="servers-mobile-summary-row servers-mobile-summary-row--account">
                                                        <span className="servers-mobile-account-name">{authLabel}</span>
                                                        <span className={`badge ${credentialBadge.cls}`}>{credentialBadge.text}</span>
                                                    </div>
                                                    <div className="servers-mobile-summary-row">
                                                        <span className={`badge ${liveStatusBadge.cls}`}>{liveStatusBadge.text}</span>
                                                        <span className={`badge ${testStateBadge}`}>{testStateText}</span>
                                                    </div>
                                                </div>
                                            ) : null}
                                        </div>
                                    </td>
                                    <td className="servers-telemetry-column" data-label={t('pages.servers.cols.telemetry')}>
                                        <ServerTelemetryCell
                                            telemetry={telemetry}
                                            loading={telemetryLoading}
                                            locale={locale}
                                        />
                                    </td>
                                    <td className="servers-tags-cell" data-label={t('pages.servers.cols.group')}>
                                        <div className="servers-group-tags-stack">
                                            <span className="servers-group-primary" title={serverGroup}>{serverGroup}</span>
                                            {serverTags.length > 0 ? (
                                                <div className="servers-tags-inline">
                                                    {serverTags.slice(0, 2).map((tag) => (
                                                        <span key={`${server.id}-${tag}`} className="servers-tag-chip">{tag}</span>
                                                    ))}
                                                    {serverTags.length > 2 ? (
                                                        <span
                                                            className="servers-tag-chip servers-tag-chip--muted"
                                                            title={serverTags.slice(2).join(', ')}
                                                            aria-label={serverTags.slice(2).join(', ')}
                                                        >
                                                            +{serverTags.length - 2}
                                                        </span>
                                                    ) : null}
                                                </div>
                                            ) : null}
                                        </div>
                                    </td>
                                    <td className="servers-account-cell" data-label={t('pages.servers.cols.account')}>
                                        <div className="servers-account-stack">
                                            <span className="font-medium text-primary servers-account-name" title={authLabel}>{authLabel}</span>
                                            {credentialStatus !== 'configured' ? (
                                                <span className={`badge ${credentialBadge.cls}`}>{credentialBadge.text}</span>
                                            ) : null}
                                            {serverEnvironment ? (
                                                <span className="text-xs text-muted">{t('comp.servers.environmentLabel', { value: serverEnvironment })}</span>
                                            ) : credentialStatus === 'configured' ? (
                                                <span className="text-xs text-muted">{t('comp.servers.credSaved')}</span>
                                            ) : null}
                                        </div>
                                    </td>
                                    <td className="servers-status-cell" data-label={t('pages.servers.cols.status')}>
                                        <div className="servers-status-stack">
                                            <span className={`badge ${liveStatusBadge.cls}`}>{liveStatusBadge.text}</span>
                                            {testState ? (
                                                <span className="text-xs text-muted servers-status-meta" data-test={testState}>
                                                    {testStateText}
                                                </span>
                                            ) : null}
                                        </div>
                                    </td>
                                    <td className="table-cell-actions servers-actions-cell" data-label={t('pages.servers.cols.actions')} onClick={(e) => e.stopPropagation()}>
                                        <div className="table-row-actions servers-row-actions">
                                            <button type="button" className="btn btn-secondary btn-sm servers-row-action-main" onClick={() => navigate(`/servers/${server.id}`)} title={t('comp.servers.details')} disabled={rowBusy}>
                                                <HiOutlineEye /> {t('comp.servers.details')}
                                            </button>
                                            {canMutate && (
                                                <>
                                                    <button
                                                        type="button"
                                                        className="btn btn-secondary btn-sm servers-row-action-main"
                                                        onClick={() => handleTest(server.id)}
                                                        disabled={rowBusy}
                                                    >
                                                        {rowBusy ? <span className="spinner" /> : <HiOutlineSignal />}
                                                        {testState === 'success' ? t('comp.servers.testOk') : testState === 'error' ? t('comp.servers.testFail') : t('comp.servers.testConnect')}
                                                    </button>
                                                    <ActionsDropdown
                                                        actions={[
                                                            {
                                                                label: String(server.health || '').toLowerCase() === 'maintenance'
                                                                    ? (locale === 'en-US' ? 'Exit Maintenance' : '退出维护模式')
                                                                    : (locale === 'en-US' ? 'Set Maintenance' : '设为维护模式'),
                                                                icon: HiOutlineWrenchScrewdriver,
                                                                onClick: () => handleToggleMaintenance(server),
                                                                disabled: rowBusy,
                                                            },
                                                            {
                                                                label: t('comp.common.edit'),
                                                                icon: HiOutlinePencilSquare,
                                                                onClick: () => handleEdit(server),
                                                                disabled: rowBusy,
                                                            },
                                                            {
                                                                label: t('comp.common.delete'),
                                                                icon: HiOutlineTrash,
                                                                onClick: () => handleDelete(server.id),
                                                                disabled: rowBusy,
                                                                isDanger: true,
                                                            },
                                                        ]}
                                                    />
                                                </>
                                            )}
                                        </div>
                                    </td>
                                </tr>
                            );
                        })}
                            </tbody>
                        </table>
                    </div>
                )}

                {/* Add/Edit Modal */}
                {canMutate && showForm && (
                    <ModalShell isOpen={showForm} onClose={resetForm} isDirty={formDirty} closeRef={formCloseRef}>
                        <div className="modal modal-lg glass-panel">
                            <div className="modal-header">
                                <div className="modal-title-group">
                                    <h3 className="modal-title text-glow">{editingId ? t('comp.servers.editServer') : t('comp.servers.addServer')}</h3>
                                    <ModalDirtyBadge show={formDirty} />
                                </div>
                                <button type="button" className="modal-close" onClick={() => (formCloseRef.current ? formCloseRef.current() : resetForm())} aria-label={t('comp.common.close')} title={t('comp.common.close')}><HiOutlineXMark /></button>
                            </div>
                            <form onSubmit={handleSubmit} onChange={() => setFormDirty(true)}>
                                <div className="modal-body">
                                    <PanelTypeField
                                        name="server-panel-type"
                                        value={form.panelType}
                                        onChange={(panelType) => setForm({ ...form, panelType })}
                                    />
                                    <div className="form-group">
                                        <label htmlFor="servers-servers-server-name" className="form-label">{t('comp.servers.serverName')}</label>
                                        <input id="servers-servers-server-name" name="serversServersServerName" className="form-input" placeholder={t('comp.servers.serverNamePlaceholder')}
                                            value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="servers-servers-panel-url" className="form-label">{t('comp.servers.panelUrl')} *</label>
                                        <input id="servers-servers-panel-url" name="serversServersPanelUrl" className="form-input" placeholder={t(isSuiServer(form) ? 'comp.servers.panelUrlPlaceholderSui' : 'comp.servers.panelUrlPlaceholder')}
                                            value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} required />
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="servers-country-code" className="form-label">
                                            {locale === 'en-US' ? 'Country / Region' : '国家 / 地区'}
                                        </label>
                                        <div className="servers-country-row">
                                            <select
                                                id="servers-country-code"
                                                name="serversCountryCode"
                                                className="form-select"
                                                value={form.countryCode}
                                                onChange={(e) => setForm({ ...form, countryCode: e.target.value })}
                                            >
                                                <option value="">
                                                    {(() => {
                                                        const inferred = resolveServerCountryCode({
                                                            name: form.name,
                                                            group: form.group,
                                                            tags: String(form.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
                                                        });
                                                        const inferredFlag = inferred ? countryCodeToFlag(inferred) : '';
                                                        if (locale === 'en-US') {
                                                            return inferred ? `Auto (${inferredFlag} ${inferred})` : 'Auto';
                                                        }
                                                        return inferred ? `自动（${inferredFlag} ${inferred}）` : '自动';
                                                    })()}
                                                </option>
                                                {form.countryCode && !COMMON_COUNTRY_OPTIONS.some((opt) => opt.code === form.countryCode) ? (
                                                    <option value={form.countryCode}>
                                                        {`${countryCodeToFlag(form.countryCode)} ${form.countryCode}`.trim()}
                                                    </option>
                                                ) : null}
                                                {COMMON_COUNTRY_OPTIONS.map((opt) => (
                                                    <option key={opt.code} value={opt.code}>
                                                        {`${opt.flag} ${locale === 'en-US' ? opt.en : opt.zh} (${opt.code})`}
                                                    </option>
                                                ))}
                                            </select>
                                            <button
                                                type="button"
                                                className="btn btn-secondary btn-sm shrink-0"
                                                onClick={handleDetectCountry}
                                                disabled={detectingCountry || (!form.url.trim() && !form.name.trim())}
                                            >
                                                {detectingCountry ? <span className="spinner" /> : <HiOutlineGlobeAlt aria-hidden="true" />}
                                                <span>{locale === 'en-US' ? 'Detect' : '自动识别'}</span>
                                            </button>
                                        </div>
                                    </div>
                                    <div className="grid-auto-220">
                                        <div className="form-group">
                                            <label htmlFor="servers-servers-node-group" className="form-label">{t('comp.servers.nodeGroup')}</label>
                                            <input id="servers-servers-node-group" name="serversServersNodeGroup"
                                                className="form-input"
                                                placeholder={t('comp.servers.nodeGroupPlaceholder')}
                                                value={form.group}
                                                onChange={(e) => setForm({ ...form, group: e.target.value })}
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label htmlFor="servers-hk-core-vip" className="form-label">{t('comp.servers.tagsCommaSeparated')}</label>
                                            <input id="servers-hk-core-vip" name="serversHkCoreVip"
                                                className="form-input"
                                                placeholder="hk, core, vip"
                                                value={form.tags}
                                                onChange={(e) => setForm({ ...form, tags: e.target.value })}
                                            />
                                        </div>
                                    </div>
                                    <div className="grid-auto-220">
                                        <div className="form-group">
                                            <label htmlFor="servers-environment" className="form-label">
                                                {locale === 'en-US' ? 'Environment' : '环境标签'}
                                            </label>
                                            <select
                                                id="servers-environment"
                                                name="serversEnvironment"
                                                className="form-select"
                                                value={form.environment || 'unknown'}
                                                onChange={(e) => setForm({ ...form, environment: e.target.value })}
                                            >
                                                <option value="unknown">{locale === 'en-US' ? 'Unspecified' : '未指定'}</option>
                                                <option value="production">{locale === 'en-US' ? 'Production' : '生产环境'}</option>
                                                <option value="staging">{locale === 'en-US' ? 'Staging' : '预发环境'}</option>
                                                <option value="development">{locale === 'en-US' ? 'Development' : '开发环境'}</option>
                                            </select>
                                        </div>
                                        <div className="form-group">
                                            <label htmlFor="servers-health-mode" className="form-label">
                                                {locale === 'en-US' ? 'Operational State' : '运行状态'}
                                            </label>
                                            <select
                                                id="servers-health-mode"
                                                name="serversHealthMode"
                                                className="form-select"
                                                value={form.health === 'maintenance' ? 'maintenance' : 'healthy'}
                                                onChange={(e) => setForm({ ...form, health: e.target.value })}
                                            >
                                                <option value="healthy">{locale === 'en-US' ? 'Active (Auto Health Check)' : '正常（自动健康巡检）'}</option>
                                                <option value="maintenance">{locale === 'en-US' ? 'Maintenance (Hidden from End Users)' : '维护模式（对终端用户隐藏）'}</option>
                                            </select>
                                        </div>
                                    </div>
                                    <div className="grid-auto-220">
                                        <div className="form-group">
                                            <label htmlFor="servers-admin" className="form-label">{t('comp.servers.username')}</label>
                                            <input id="servers-admin" name="serversAdmin" className="form-input" placeholder="admin"
                                                autoComplete="off"
                                                value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
                                        </div>
                                        <div className="form-group">
                                            <label htmlFor="servers-servers-password" className="form-label">{t('comp.servers.password')}</label>
                                            <div className="input-icon-wrapper">
                                                <input id="servers-servers-password" name="serversServersPassword"
                                                    className="form-input input-with-trailing-action"
                                                    autoComplete="new-password"
                                                    type={showFormPassword ? 'text' : 'password'}
                                                    placeholder={t('comp.servers.password')}
                                                    value={form.password}
                                                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                                                />
                                                <button
                                                    type="button"
                                                    className="input-trailing-action-btn"
                                                    onClick={() => setShowFormPassword((prev) => !prev)}
                                                    aria-pressed={showFormPassword}
                                                    aria-label={t(showFormPassword ? 'comp.common.hidePassword' : 'comp.common.showPassword')}
                                                >
                                                    {showFormPassword ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="servers-servers-token-keep-placeholder" className="form-label">API Token</label>
                                        <div className="input-icon-wrapper">
                                            <input id="servers-servers-token-keep-placeholder" name="serversServersTokenKeepPlaceholder"
                                                className="form-input input-with-trailing-action"
                                                autoComplete="new-password"
                                                type={showFormApiToken ? 'text' : 'password'}
                                                placeholder={editingId ? t('comp.servers.tokenKeepPlaceholder') : t('comp.servers.tokenPlaceholder')}
                                                value={form.apiToken}
                                                onChange={(e) => setForm({ ...form, apiToken: e.target.value })}
                                            />
                                            <button
                                                type="button"
                                                className="input-trailing-action-btn"
                                                onClick={() => setShowFormApiToken((prev) => !prev)}
                                                aria-pressed={showFormApiToken}
                                                aria-label={locale === 'en-US' ? (showFormApiToken ? 'Hide token' : 'Show token') : (showFormApiToken ? '隐藏令牌' : '显示令牌')}
                                            >
                                                {showFormApiToken ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                            </button>
                                        </div>
                                        <div className="text-xs text-muted mt-1">
                                            {isSuiServer(form)
                                                ? (locale === 'en-US'
                                                    ? 's-ui tip: Username + password enables full session API (including panel API token management); API Token uses /apiv2.'
                                                    : 's-ui 提示：使用用户名+密码可启用完整会话接口（含面板 API Token 管理）；API Token 走 /apiv2 令牌接口。')
                                                : t('comp.servers.credentialModeHint')}
                                        </div>
                                    </div>
                                    {formTestResult && (
                                        <div className={`text-xs mt-2 ${formTestResult.ok ? 'text-success' : 'text-danger'}`} role="status">
                                            {formTestResult.msg}
                                        </div>
                                    )}
                                </div>
                                <div className="modal-footer">
                                    <button type="button" className="btn btn-secondary" onClick={() => (formCloseRef.current ? formCloseRef.current() : resetForm())}>{t('comp.common.cancel')}</button>
                                    <button
                                        type="button"
                                        className="btn btn-secondary"
                                        onClick={handleTestFormConnection}
                                        disabled={testingFormConn || loading.submit || !form.url.trim()}
                                    >
                                        {testingFormConn ? <span className="spinner" /> : <HiOutlineSignal />}
                                        {locale === 'en-US' ? 'Test Connection' : '测试连接'}
                                    </button>
                                    <button type="submit" className="btn btn-primary" disabled={loading.submit}>
                                        {loading.submit ? <span className="spinner" /> : editingId ? t('comp.servers.saveBtn') : t('comp.servers.addBtn')}
                                    </button>
                                </div>
                            </form>
                        </div>
                    </ModalShell>
                )}

                {/* Batch Add Modal */}
                {canMutate && showBatchForm && (
                    <ModalShell isOpen={showBatchForm} onClose={resetBatchForm} isDirty={batchFormDirty} closeRef={batchCloseRef}>
                        <div className="modal modal-lg glass-panel servers-batch-modal">
                            <div className="modal-header">
                                <div className="modal-title-group">
                                    <h3 className="modal-title text-glow">{t('comp.servers.batchAddTitle')}</h3>
                                    <ModalDirtyBadge show={batchFormDirty} />
                                </div>
                                <button type="button" className="modal-close" onClick={() => (batchCloseRef.current ? batchCloseRef.current() : resetBatchForm())} aria-label={t('comp.common.close')} title={t('comp.common.close')}><HiOutlineXMark /></button>
                            </div>
                            <form onSubmit={handleBatchSubmit} onChange={() => setBatchFormDirty(true)}>
                                <div className="modal-body">
                                    <div className="server-batch-form-shell">
                                        <PanelTypeField
                                            name="batch-panel-type"
                                            value={batchForm.panelType}
                                            onChange={(panelType) => setBatchForm((prev) => ({ ...prev, panelType }))}
                                        />
                                        <div className="grid-auto-220">
                                            <div className="form-group">
                                                <label htmlFor="servers-root" className="form-label">{t('comp.servers.sharedUsername')}</label>
                                                <input id="servers-root" name="serversRoot"
                                                    className="form-input"
                                                    autoComplete="off"
                                                    placeholder="root"
                                                    value={batchForm.username}
                                                    onChange={(e) => setBatchForm((prev) => ({ ...prev, username: e.target.value }))}
                                                />
                                            </div>
                                            <div className="form-group">
                                                <label htmlFor="servers-servers-shared-password" className="form-label">{t('comp.servers.sharedPassword')}</label>
                                                <div className="input-icon-wrapper">
                                                    <input id="servers-servers-shared-password" name="serversServersSharedPassword"
                                                        className="form-input input-with-trailing-action"
                                                        autoComplete="new-password"
                                                        type={showBatchFormPassword ? 'text' : 'password'}
                                                        placeholder={t('comp.servers.password')}
                                                        value={batchForm.password}
                                                        onChange={(e) => setBatchForm((prev) => ({ ...prev, password: e.target.value }))}
                                                    />
                                                    <button
                                                        type="button"
                                                        className="input-trailing-action-btn"
                                                        onClick={() => setShowBatchFormPassword((prev) => !prev)}
                                                        aria-pressed={showBatchFormPassword}
                                                        aria-label={t(showBatchFormPassword ? 'comp.common.hidePassword' : 'comp.common.showPassword')}
                                                    >
                                                        {showBatchFormPassword ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                                    </button>
                                                </div>
                                            </div>
                                        </div>
                                        <div className="form-group">
                                            <label htmlFor="servers-servers-shared-api-token" className="form-label">{t('comp.servers.sharedApiToken')}</label>
                                            <div className="input-icon-wrapper">
                                                <input id="servers-servers-shared-api-token" name="serversServersSharedApiToken"
                                                    className="form-input input-with-trailing-action"
                                                    type={showBatchFormApiToken ? 'text' : 'password'}
                                                    placeholder={t('comp.servers.sharedTokenPlaceholder')}
                                                    value={batchForm.apiToken}
                                                    onChange={(e) => setBatchForm((prev) => ({ ...prev, apiToken: e.target.value }))}
                                                />
                                                <button
                                                    type="button"
                                                    className="input-trailing-action-btn"
                                                    onClick={() => setShowBatchFormApiToken((prev) => !prev)}
                                                    aria-pressed={showBatchFormApiToken}
                                                    aria-label={locale === 'en-US'
                                                        ? (showBatchFormApiToken ? 'Hide API token' : 'Show API token')
                                                        : (showBatchFormApiToken ? '隐藏 API Token' : '显示 API Token')}
                                                >
                                                    {showBatchFormApiToken ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                                </button>
                                            </div>
                                            <div className="text-xs text-muted mt-1">{t('comp.servers.batchCredentialHint')}</div>
                                        </div>
                                        <div className="form-group">
                                            <label htmlFor="servers-servers-default-group" className="form-label">{t('comp.servers.defaultGroup')}</label>
                                            <input id="servers-servers-default-group" name="serversServersDefaultGroup"
                                                className="form-input"
                                                placeholder={t('comp.servers.nodeGroupPlaceholder')}
                                                value={batchForm.group}
                                                onChange={(e) => setBatchForm((prev) => ({ ...prev, group: e.target.value }))}
                                            />
                                        </div>

                                        <div className="form-group mt-3 mb-0">
                                            <label className="form-check-label w-fit">
                                                <input name="serversField3"
                                                    type="checkbox"
                                                    checked={batchForm.testConnection}
                                                    onChange={(e) => setBatchForm((prev) => ({ ...prev, testConnection: e.target.checked }))}
                                                />
                                                <span>{t('comp.servers.autoTestAfterAdd')}</span>
                                            </label>
                                        </div>

                                        <div className="form-group mt-4">
                                            <label htmlFor="servers-servers-server-list" className="form-label">{t('comp.servers.serverList')} *</label>
                                            <textarea id="servers-servers-server-list" name="serversServersServerList"
                                                rows={9}
                                                placeholder={t('comp.servers.batchListPlaceholder')}
                                                value={batchForm.entries}
                                                onChange={(e) => setBatchForm((prev) => ({ ...prev, entries: e.target.value }))}
                                                required
                                                className="form-textarea textarea-mono-sm"
                                            />
                                        </div>
                                    </div>

                                    {batchResult && (
                                        <div className="card mt-4 p-3">
                                            <div className="flex gap-8 items-center mb-3 flex-wrap">
                                                <span className="badge badge-neutral">{t('comp.servers.total')} {batchResult.summary?.total || 0}</span>
                                                <span className="badge badge-success">{t('comp.servers.success')} {batchResult.summary?.success || 0}</span>
                                                <span className="badge badge-danger">{t('comp.servers.failed')} {batchResult.summary?.failed || 0}</span>
                                            </div>
                                            <div className="table-container table-scroll table-scroll-sm" role="region" aria-label={t('comp.servers.batchAddTitle')} tabIndex={0}>
                                                <table className="table servers-batch-result-table">
                                                    <thead>
                                                        <tr>
                                                            <th className="table-cell-right servers-batch-line-column">{t('comp.servers.lineNumber')}</th>
                                                            <th>{t('comp.servers.name')}</th>
                                                            <th>{t('comp.servers.address')}</th>
                                                            <th>Path</th>
                                                            <th className="table-cell-center servers-batch-status-column">{t('comp.servers.status')}</th>
                                                            <th>{t('comp.servers.result')}</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        {(batchResult.results || []).map((item) => (
                                                            <tr key={`batch-add-${item.line}-${item.url || item.name || ''}`}>
                                                                <td data-label={t('comp.servers.lineNumber')} className="table-cell-right cell-mono-right servers-batch-line-cell">{item.line || '—'}</td>
                                                                <td data-label={t('comp.servers.name')}>{item.name || '—'}</td>
                                                                <td data-label={t('comp.servers.address')} className="table-word-220 cell-mono">
                                                                    {item.url || '—'}
                                                                </td>
                                                                <td data-label="Path" className="cell-mono">{item.basePath || '—'}</td>
                                                                <td data-label={t('comp.servers.status')} className="table-cell-center servers-batch-status-cell">
                                                                    <span className={`badge ${item.success ? 'badge-success' : 'badge-danger'}`}>
                                                                        {item.success ? t('comp.common.success') : t('comp.common.failed')}
                                                                    </span>
                                                                </td>
                                                                <td data-label={t('comp.servers.result')} className="table-word-280">
                                                                    {item.msg || '—'}
                                                                </td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        </div>
                                    )}
                                </div>
                                <div className="modal-footer">
                                    <button type="button" className="btn btn-secondary" onClick={() => (batchCloseRef.current ? batchCloseRef.current() : resetBatchForm())}>{t('comp.common.cancel')}</button>
                                    <button type="submit" className="btn btn-primary" disabled={loading.batchSubmit}>
                                        {loading.batchSubmit ? <span className="spinner" /> : t('comp.servers.startBatchAdd')}
                                    </button>
                                </div>
                            </form>
                        </div>
                    </ModalShell>
                )}

                {canMutate && credentialRepair.open && (
                    <ModalShell isOpen={credentialRepair.open} onClose={closeCredentialRepair} isDirty={repairDirty} closeRef={repairCloseRef}>
                        <div className="modal glass-panel">
                            <div className="modal-header">
                                <div className="modal-title-group">
                                    <h3 className="modal-title text-glow">{t('comp.servers.repairCredentialsTitle')}</h3>
                                    <ModalDirtyBadge show={repairDirty} />
                                </div>
                                <button type="button" className="modal-close" onClick={() => (repairCloseRef.current ? repairCloseRef.current() : closeCredentialRepair())} aria-label={t('comp.common.close')} title={t('comp.common.close')}><HiOutlineXMark /></button>
                            </div>
                            <form onSubmit={handleCredentialRepairSubmit} onChange={() => setRepairDirty(true)}>
                                <div className="modal-body">
                                    <div className="text-sm text-muted mb-3">
                                        {t('comp.servers.nodePrefix')}{repairTargetServer?.name || credentialRepair.serverId || '—'}
                                    </div>
                                    {credentialRepair.reason && (
                                        <div className="badge badge-danger mb-3 w-fit">{credentialRepair.reason}</div>
                                    )}
                                    <div className="form-group">
                                        <label htmlFor="servers-root-2" className="form-label">{t('comp.servers.xuiUsername')}</label>
                                        <input id="servers-root-2" name="serversRoot2"
                                            className="form-input"
                                            autoComplete="off"
                                            value={credentialRepair.username}
                                            onChange={(e) => setCredentialRepair((prev) => ({ ...prev, username: e.target.value }))}
                                            placeholder="root"
                                        />
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="servers-servers-xui-password" className="form-label">{t('comp.servers.xuiPassword')}</label>
                                        <div className="input-icon-wrapper">
                                            <input id="servers-servers-xui-password" name="serversServersXuiPassword"
                                                className="form-input input-with-trailing-action"
                                                autoComplete="new-password"
                                                type={showRepairPassword ? 'text' : 'password'}
                                                value={credentialRepair.password}
                                                onChange={(e) => setCredentialRepair((prev) => ({ ...prev, password: e.target.value }))}
                                                placeholder={t('comp.servers.passwordRepairPlaceholder')}
                                            />
                                            <button
                                                type="button"
                                                className="input-trailing-action-btn"
                                                onClick={() => setShowRepairPassword((prev) => !prev)}
                                                aria-pressed={showRepairPassword}
                                                aria-label={t(showRepairPassword ? 'comp.common.hidePassword' : 'comp.common.showPassword')}
                                            >
                                                {showRepairPassword ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                            </button>
                                        </div>
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="servers-credential-repair-api-token" className="form-label">API Token</label>
                                        <div className="input-icon-wrapper">
                                            <input id="servers-credential-repair-api-token" name="serversCredentialRepairApiToken"
                                                className="form-input input-with-trailing-action"
                                                type={showRepairApiToken ? 'text' : 'password'}
                                                value={credentialRepair.apiToken}
                                                onChange={(e) => setCredentialRepair((prev) => ({ ...prev, apiToken: e.target.value }))}
                                                placeholder={t('comp.servers.tokenRepairPlaceholder')}
                                            />
                                            <button
                                                type="button"
                                                className="input-trailing-action-btn"
                                                onClick={() => setShowRepairApiToken((prev) => !prev)}
                                                aria-pressed={showRepairApiToken}
                                                aria-label={locale === 'en-US'
                                                    ? (showRepairApiToken ? 'Hide API token' : 'Show API token')
                                                    : (showRepairApiToken ? '隐藏 API Token' : '显示 API Token')}
                                            >
                                                {showRepairApiToken ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                            </button>
                                        </div>
                                        <div className="text-xs text-muted mt-1">{t('comp.servers.tokenRepairHint')}</div>
                                    </div>
                                    {selectedIds.size > 1 && (
                                        <label className="form-check-label w-fit mt-2">
                                            <input name="serversField4"
                                                type="checkbox"
                                                checked={credentialRepair.applyToSelected}
                                                onChange={(e) => setCredentialRepair((prev) => ({ ...prev, applyToSelected: e.target.checked }))}
                                            />
                                            <span>{t('comp.servers.applyToSelected', { count: selectedIds.size })}</span>
                                        </label>
                                    )}
                                </div>
                                <div className="modal-footer">
                                    <button type="button" className="btn btn-secondary" onClick={() => (repairCloseRef.current ? repairCloseRef.current() : closeCredentialRepair())}>{t('comp.common.cancel')}</button>
                                    <button type="submit" className="btn btn-primary" disabled={loading.repairCredentials}>
                                        {loading.repairCredentials ? <span className="spinner" /> : t('comp.servers.saveAndTest')}
                                    </button>
                                </div>
                            </form>
                        </div>
                    </ModalShell>
                )}
            </div>
        </>
    );
}
