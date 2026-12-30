import React, { Suspense, useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useOptionalAuth } from '../../contexts/AuthContext';
import { useServer } from '../../contexts/ServerContext';
import { useI18n } from '../../contexts/LanguageContext';
import { canMutateOperations, resolveOptionalAuthActor } from '../../utils/permissions';
import api from '../../api/client';
import Header from '../Layout/Header';
import { copyToClipboard, formatBytes, getErrorMessage } from '../../utils/format';
import { attachBatchRiskToken } from '../../utils/riskConfirm';
import { getClientIdentifier } from '../../utils/protocol';
import {
    bytesPerSecondToKilobytesInput,
    bytesToGigabytesInput,
    gigabytesInputToBytes,
    kilobytesInputToBytesPerSecond,
    normalizeLimitIp,
} from '../../utils/entitlements';
import toast from 'react-hot-toast';
import { useConfirm } from '../../contexts/ConfirmContext';
import {
    HiChevronRight,
    HiOutlineChevronDown,
    HiOutlineChevronUp,
    HiOutlinePlusCircle,
    HiOutlineTrash,
    HiOutlinePencilSquare,
    HiOutlineArrowPath,
    HiOutlineServer,
    HiOutlineSignal,
    HiOutlineCheck,
    HiOutlineClipboard,
    HiOutlineInbox,
    HiOutlineXMark,
    HiOutlineCalendarDays,
    HiOutlineTag,
    HiOutlineEye,
    HiOutlineEyeSlash,
} from 'react-icons/hi2';
import {
    normalizeInboundOrderMap,
    moveInboundWithinServerToPosition,
    moveServerGroupToPosition,
    sortServersByOrder,
    sortInboundsByOrder,
} from '../../utils/inboundOrder';
import {
    safeNumber,
    mergeInboundClientStats,
    resolveClientQuota,
    resolveClientUsed,
    resolveUsagePercent,
    resolveUsageTone,
} from '../../utils/inboundClients';

import { lazyWithRetry } from '../../utils/lazyWithRetry';
import ModalShell from '../UI/ModalShell';
import ActionsDropdown from '../UI/ActionsDropdown';

const InboundModal = lazyWithRetry(() => import('./InboundModal'), 'InboundModal');
const ClientModal = lazyWithRetry(() => import('../Clients/ClientModal'), 'ClientModal');
const BatchResultModal = lazyWithRetry(() => import('../Batch/BatchResultModal'), 'BatchResultModal');
import EmptyState from '../UI/EmptyState';
import ListToolbar from '../UI/ListToolbar';
import SkeletonTable from '../UI/SkeletonTable';
import InboundRemarkPill from '../UI/InboundRemarkPill';
import CountryFlag from '../UI/CountryFlag';
import { formatOptionWithFlag, resolveNodeFlag, resolveServerFlag } from '../../utils/accessGeo';
import useMediaQuery from '../../hooks/useMediaQuery';
import { readSessionSnapshot, writeSessionSnapshot } from '../../utils/sessionSnapshot';
import { fetchServerPanelData, invalidateServerPanelDataCache } from '../../utils/serverPanelDataCache';

const INBOUNDS_SNAPSHOT_KEY = 'inbounds_page_bootstrap_v1';
const INBOUNDS_SNAPSHOT_TTL_MS = 2 * 60_000;

function readInboundsSnapshot() {
    const snapshot = readSessionSnapshot(INBOUNDS_SNAPSHOT_KEY, {
        maxAgeMs: INBOUNDS_SNAPSHOT_TTL_MS,
        fallback: null,
    });
    if (!snapshot || typeof snapshot !== 'object') return null;

    return {
        inbounds: Array.isArray(snapshot?.inbounds) ? snapshot.inbounds : [],
        inboundOrder: snapshot?.inboundOrder && typeof snapshot.inboundOrder === 'object' ? snapshot.inboundOrder : {},
        serverOrder: Array.isArray(snapshot?.serverOrder) ? snapshot.serverOrder : [],
        overrideKeys: Array.isArray(snapshot?.overrideKeys) ? snapshot.overrideKeys : [],
    };
}

function toLocalDateTimeString(timestamp) {
    if (!timestamp) return '';
    const d = new Date(timestamp);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildOverrideKey(serverId, inboundId, clientIdentifier) {
    return `${String(serverId || '').trim()}::${String(inboundId || '').trim()}::${String(clientIdentifier || '').trim()}`;
}

function buildClientActionKey(serverId, inboundId, clientIdentifier) {
    return `${String(serverId || '').trim()}::${String(inboundId || '').trim()}::${String(clientIdentifier || '').trim()}`;
}

function buildInboundClientSelectionKey(serverId, inboundId, clientIdentifier) {
    return `${String(serverId || '').trim()}::${String(inboundId || '').trim()}::${String(clientIdentifier || '').trim()}`;
}

function resolveInboundTrafficSummary(inbound, clients = []) {
    const clientList = Array.isArray(clients) ? clients : [];
    const hasPerClientTraffic = clientList.some((client) => (
        Object.prototype.hasOwnProperty.call(client || {}, 'up')
        || Object.prototype.hasOwnProperty.call(client || {}, 'down')
    ));

    if (hasPerClientTraffic) {
        return clientList.reduce((acc, client) => {
            acc.up += safeNumber(client?.up);
            acc.down += safeNumber(client?.down);
            return acc;
        }, { up: 0, down: 0 });
    }

    return {
        up: safeNumber(inbound?.up),
        down: safeNumber(inbound?.down),
    };
}

function maskSensitiveValue(value) {
    const text = String(value || '').trim();
    if (!text) return '—';
    if (text.length <= 8) {
        return `${text.slice(0, 2)}***${text.slice(-2)}`;
    }
    return `${text.slice(0, 6)}...${text.slice(-4)}`;
}

function normalizeOnlineEntry(entry) {
    if (typeof entry === 'string') {
        return [String(entry).trim().toLowerCase()].filter(Boolean);
    }
    if (!entry || typeof entry !== 'object') return [];

    return [
        entry.email,
        entry.user,
        entry.username,
        entry.clientEmail,
        entry.client,
        entry.remark,
        entry.id,
        entry.password,
    ]
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean);
}

function buildClientOnlineKeys(client, protocol) {
    const keys = new Set();
    const email = String(client?.email || '').trim().toLowerCase();
    const identifier = String(getClientIdentifier(client, protocol) || '').trim().toLowerCase();
    const id = String(client?.id || '').trim().toLowerCase();
    const password = String(client?.password || '').trim().toLowerCase();

    if (email) keys.add(email);
    if (identifier) keys.add(identifier);
    if (id) keys.add(id);
    if (password) keys.add(password);

    return Array.from(keys);
}

export default function Inbounds() {
    const auth = useOptionalAuth();
    const { role: actorRole } = resolveOptionalAuthActor(auth);
    const canMutate = canMutateOperations(actorRole);
    const { servers, activeServerId } = useServer();
    const { locale, t } = useI18n();
    const deepCopy = useMemo(() => locale === 'en-US' ? {
        limited: 'Limited', copyCredential: 'Copy full ID / password', total: 'Total', ipLimit: 'IP limit', expiry: 'Expiry', traffic: 'Up / Down',
        noServersTitle: 'Add a node in Server Management first', noServersSubtitle: 'Connect at least one 3x-ui or s-ui node before managing inbounds and clients.', goServers: 'Open Server Management',
        maskedCredential: 'ID / Password (masked)', usedTraffic: 'Used traffic', status: 'Status', actions: 'Actions', delete: 'Delete', reset: 'Reset',
        batchAdjust: 'Batch Adjust Expiry / Traffic', node: 'Node', inbound: 'Inbound', selectedUsers: 'Selected users', selectedUsersCount: 'Selected {count} users', expiryDelta: 'Expiry change in days',
        expiryPlaceholder: 'e.g. 30 or -7', expiryHint: 'Positive values extend and negative values subtract. Clients that never expire are skipped.', trafficDelta: 'Traffic change',
        trafficPlaceholder: 'e.g. 100 or -20', trafficHint: 'Positive values add and negative values subtract. Unlimited clients are skipped.', execute: 'Apply adjustment',
        individualLimit: 'Individual limits', user: 'User', saveLimit: 'Save limits', restorePolicy: 'Restore unified policy', limit: 'Limits',
        limitSetTitle: 'Individual limits are set; click to edit', limitUnsetTitle: 'Set individual limits', bulkDelete: 'Batch Delete', addClient: 'Add Client',
    } : {
        limited: '已限制', copyCredential: '复制完整 ID / 密码', total: '总量', ipLimit: 'IP 限制', expiry: '到期时间', traffic: '上 / 下行',
        noServersTitle: '请先在「服务器管理」添加节点', noServersSubtitle: '添加 3x-ui 或 s-ui 节点后即可管理入站和客户端。', goServers: '前往服务器管理',
        maskedCredential: 'ID / 密码（脱敏）', usedTraffic: '已用流量', status: '状态', actions: '操作', delete: '删除', reset: '重置',
        batchAdjust: '批量调整到期 / 流量', node: '节点', inbound: '入站', selectedUsers: '已选用户', selectedUsersCount: '已选 {count} 位用户', expiryDelta: '到期天数变化',
        expiryPlaceholder: '例如：30 或 -7', expiryHint: '正数延长，负数扣减；永不过期用户会跳过到期调整。', trafficDelta: '流量变化',
        trafficPlaceholder: '例如：100 或 -20', trafficHint: '正数增加，负数扣减；不限流量用户会跳过流量调整。', execute: '执行调整',
        individualLimit: '单独限制', user: '用户', saveLimit: '保存限制', restorePolicy: '恢复统一策略', limit: '限制',
        limitSetTitle: '已设置单独限制，点击修改', limitUnsetTitle: '设置单独限制', bulkDelete: '批量删除', addClient: '添加用户',
    }, [locale]);
    const isCompactLayout = useMediaQuery('(max-width: 1100px), (max-width: 768px)');
    const isCondensedLayout = useMediaQuery('(min-width: 769px) and (max-width: 1100px)');
    const navigate = useNavigate();
    const confirmAction = useConfirm();
    const bootstrapRef = useRef(readInboundsSnapshot());
    const hasHydratedLiveRef = useRef(false);
    const inboundsRequestIdRef = useRef(0);
    const resolvedActiveFilterServerId = activeServerId && activeServerId !== 'global' ? activeServerId : 'all';
    const isServerFilterLocked = Boolean(activeServerId && activeServerId !== 'global');

    const [inbounds, setInbounds] = useState(() => bootstrapRef.current?.inbounds || []);
    const [loading, setLoading] = useState(() => bootstrapRef.current == null);
    const [expandedId, setExpandedId] = useState(null);
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [editingInbound, setEditingInbound] = useState(null);
    const [filterServerId, setFilterServerId] = useState(resolvedActiveFilterServerId);
    const [searchKeyword, setSearchKeyword] = useState('');
    const [filterStatus, setFilterStatus] = useState<'all' | 'enabled' | 'disabled' | 'online'>('all');
    const [inboundOrder, setInboundOrder] = useState(() => bootstrapRef.current?.inboundOrder || {});
    const [serverOrder, setServerOrder] = useState(() => bootstrapRef.current?.serverOrder || []);
    const [savingOrderServerId, setSavingOrderServerId] = useState('');
    const [inboundOrderDrafts, setInboundOrderDrafts] = useState({});
    const [editingRemarkKey, setEditingRemarkKey] = useState('');
    const [remarkDraft, setRemarkDraft] = useState('');
    const [savingRemarkKey, setSavingRemarkKey] = useState('');
    const [savingVisibilityKey, setSavingVisibilityKey] = useState('');
    const [unhealthyServerIds, setUnhealthyServerIds] = useState<string[]>([]);

    // Batch Selection State
    const [selectedKeys, setSelectedKeys] = useState(new Set());

    // Batch Client Add State
    const [isClientModalOpen, setIsClientModalOpen] = useState(false);
    const [clientTargets, setClientTargets] = useState([]);
    const [batchResultData, setBatchResultData] = useState(null);
    const [batchResultTitle, setBatchResultTitle] = useState(t('comp.common.batchResult'));
    const [entitlementOpen, setEntitlementOpen] = useState(false);
    const [entitlementTarget, setEntitlementTarget] = useState(null);
    const [entitlementExpiryDate, setEntitlementExpiryDate] = useState('');
    const [entitlementLimitIp, setEntitlementLimitIp] = useState('0');
    const [entitlementTrafficLimitGb, setEntitlementTrafficLimitGb] = useState('0');
    const [entitlementSpeedLimitUp, setEntitlementSpeedLimitUp] = useState('0');
    const [entitlementSpeedLimitDown, setEntitlementSpeedLimitDown] = useState('0');
    const [entitlementTgId, setEntitlementTgId] = useState('0');
    const [entitlementGroup, setEntitlementGroup] = useState('');
    const [entitlementComment, setEntitlementComment] = useState('');
    const [entitlementReset, setEntitlementReset] = useState('0');
    const [entitlementSaving, setEntitlementSaving] = useState(false);
    const [overrideKeySet, setOverrideKeySet] = useState(() => new Set(bootstrapRef.current?.overrideKeys || []));
    const [clientActionKey, setClientActionKey] = useState('');
    const [selectedClientKeys, setSelectedClientKeys] = useState(new Set());
    const [clientAdjustOpen, setClientAdjustOpen] = useState(false);
    const [clientAdjustTarget, setClientAdjustTarget] = useState(null);
    const [clientAdjustDays, setClientAdjustDays] = useState('');
    const [clientAdjustTrafficGb, setClientAdjustTrafficGb] = useState('');
    const [clientAdjustSaving, setClientAdjustSaving] = useState(false);
    const orderedServerOptions = useMemo(
        () => sortServersByOrder(servers, serverOrder),
        [servers, serverOrder]
    );
    const serverById = useMemo(
        () => new Map(servers.map((srv) => [String(srv?.id || '').trim(), srv])),
        [servers]
    );

    const sortVisibleInbounds = (items, orderMap, nextServerOrder = serverOrder) => sortInboundsByOrder(items, orderMap, {
        serverOrder: nextServerOrder,
    });

    const fetchAllInbounds = async (options: any = {}) => {
        const preserveCurrent = options.preserveCurrent === true || (options.preserveCurrent == null && inbounds.length > 0);
        const force = options.force === true;
        if (force) {
            invalidateServerPanelDataCache();
        }
        if (servers.length === 0) {
            inboundsRequestIdRef.current += 1;
            if (!preserveCurrent) {
                setInbounds([]);
            }
            setLoading(false);
            return;
        }
        const requestId = inboundsRequestIdRef.current + 1;
        inboundsRequestIdRef.current = requestId;
        if (!preserveCurrent) {
            setLoading(true);
        }
        const allResults = [];
        const failedInboundServerNames = [];
        const failedInboundServerIds: string[] = [];
        if (!preserveCurrent) {
            setSelectedKeys(new Set());
            setSelectedClientKeys(new Set());
            setInboundOrderDrafts({});
            setEditingRemarkKey('');
            setRemarkDraft('');
        }
        let orderMap = inboundOrder;
        let nextServerOrder = serverOrder;
        const previousInboundsByServer = preserveCurrent
            ? servers.reduce((acc, server) => {
                acc[server.id] = inbounds.filter((item) => item.serverId === server.id);
                return acc;
            }, {})
            : {};

        try {
            const [orderRes, serverOrderRes] = await Promise.all([
                api.get('/system/inbounds/order'),
                api.get('/system/servers/order'),
            ]);
            if (requestId !== inboundsRequestIdRef.current) return;
            orderMap = normalizeInboundOrderMap(orderRes.data?.obj || {});
            nextServerOrder = Array.isArray(serverOrderRes.data?.obj)
                ? serverOrderRes.data.obj.map((item) => String(item || '').trim()).filter(Boolean)
                : [];
            setInboundOrder(orderMap);
            setServerOrder(nextServerOrder);
        } catch (err) {
            if (requestId !== inboundsRequestIdRef.current) return;
            console.error('Failed to load inbound or server order:', err);
        }

        try {
            const overrideRes = await api.get('/clients/entitlement-overrides');
            if (requestId !== inboundsRequestIdRef.current) return;
            const items = Array.isArray(overrideRes.data?.obj) ? overrideRes.data.obj : [];
            setOverrideKeySet(new Set(items.map((item) => buildOverrideKey(item.serverId, item.inboundId, item.clientIdentifier))));
        } catch (err) {
            if (requestId !== inboundsRequestIdRef.current) return;
            console.error('Failed to load entitlement overrides:', err);
            if (!preserveCurrent) {
                setOverrideKeySet(new Set());
            }
        }

        try {
            const serverResults = await fetchServerPanelData(api, servers, {
                includeOnlines: true,
                force,
            });
            if (requestId !== inboundsRequestIdRef.current) return;

            serverResults.forEach((result) => {
                const server = result.server;
                try {
                    const onlineEntries = Array.isArray(result?.onlines) ? result.onlines : [];
                    const onlineCounter = new Map();
                    let serverInbounds = [];
                    onlineEntries.forEach((entry) => {
                        normalizeOnlineEntry(entry).forEach((key) => {
                            onlineCounter.set(key, (onlineCounter.get(key) || 0) + 1);
                        });
                    });

                    if (Array.isArray(result?.inbounds)) {
                        serverInbounds = result.inbounds.map((ib: any) => {
                            const inboundClients = mergeInboundClientStats(ib).map((client: any) => {
                                const matchedSessions = Number(buildClientOnlineKeys(client, ib.protocol).reduce((total: number, key: string) => {
                                    return total + Number(onlineCounter.get(key) || 0);
                                }, 0));
                                return {
                                    ...client,
                                    onlineSessionCount: matchedSessions,
                                    isOnline: matchedSessions > 0,
                                };
                            });
                            let onlineSessionCount = 0;
                            let onlineUserCount = 0;

                            inboundClients.forEach((client) => {
                                if (client.onlineSessionCount > 0) {
                                    onlineUserCount += 1;
                                    onlineSessionCount += client.onlineSessionCount;
                                }
                            });
                            const trafficSummary = resolveInboundTrafficSummary(ib, inboundClients);

                            return {
                                ...ib,
                                clients: inboundClients,
                                serverId: server.id,
                                serverName: server.name,
                                uiKey: `${server.id}-${ib.id}`,
                                onlineSessionCount,
                                onlineUserCount,
                                hasOnlineUsers: onlineSessionCount > 0,
                                trafficUp: trafficSummary.up,
                                trafficDown: trafficSummary.down,
                            };
                        });
                        allResults.push(...serverInbounds);
                    }
                    if (result?.inboundsError && serverInbounds.length === 0) {
                        failedInboundServerNames.push(server.name || server.id);
                        failedInboundServerIds.push(String(server.id || '').trim());
                    }
                } catch (err) {
                    console.error(`Failed to normalize inbounds from ${server.name}`, err);
                    if (preserveCurrent && Array.isArray(previousInboundsByServer[server.id])) {
                        allResults.push(...previousInboundsByServer[server.id]);
                    }
                }
            });
        } catch (err) {
            if (requestId !== inboundsRequestIdRef.current) return;
            console.error('Failed to load aggregated inbound snapshot:', err);
            if (preserveCurrent) {
                Object.values(previousInboundsByServer).forEach((items) => {
                    if (Array.isArray(items)) {
                        allResults.push(...items);
                    }
                });
            } else {
                toast.error(t('comp.common.loadFailed'));
            }
        }

        if (requestId === inboundsRequestIdRef.current) {
            setUnhealthyServerIds(failedInboundServerIds.filter(Boolean));
        }

        if (failedInboundServerNames.length > 0) {
            toast.error(t('comp.inbounds.nodesInboundsReadFailed', {
                count: failedInboundServerNames.length,
                names: failedInboundServerNames.join(', '),
            }), { id: 'inbounds-node-read-failures' });
        }

        if (requestId !== inboundsRequestIdRef.current) return;

        const sortedItems = sortVisibleInbounds(allResults, orderMap, nextServerOrder);
        const nextOrderMap = { ...orderMap };
        let seededOrder = false;

        sortedItems.forEach((item) => {
            const serverId = String(item?.serverId || '').trim();
            const inboundId = String(item?.id || '').trim();
            if (!serverId || !inboundId) return;
            if (!Array.isArray(nextOrderMap[serverId])) {
                nextOrderMap[serverId] = [];
            }
            if (!nextOrderMap[serverId].includes(inboundId)) {
                nextOrderMap[serverId].push(inboundId);
                seededOrder = true;
            }
        });

        if (seededOrder) {
            setInboundOrder(nextOrderMap);
        }
        hasHydratedLiveRef.current = true;
        setInbounds(sortVisibleInbounds(allResults, nextOrderMap, nextServerOrder));
        setLoading(false);
    };
    const fetchAllInboundsRef = useRef(fetchAllInbounds);
    fetchAllInboundsRef.current = fetchAllInbounds;

    useEffect(() => {
        if (!Array.isArray(servers)) return;
        fetchAllInboundsRef.current({ preserveCurrent: bootstrapRef.current?.inbounds?.length > 0 });
    }, [servers]);

    useEffect(() => {
        const handlePageRefresh = (event?: Event) => {
            event?.preventDefault?.();
            fetchAllInboundsRef.current({ preserveCurrent: true, force: true });
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, []);

    useEffect(() => {
        if (!hasHydratedLiveRef.current) return;
        writeSessionSnapshot(INBOUNDS_SNAPSHOT_KEY, {
            inbounds,
            inboundOrder,
            serverOrder,
            overrideKeys: Array.from(overrideKeySet),
        }, { defer: true, includeEventValue: false });
    }, [inbounds, inboundOrder, overrideKeySet, serverOrder]);

    useEffect(() => {
        if (filterServerId !== 'all' && servers.length > 0 && !servers.some(s => s.id === filterServerId)) {
            setFilterServerId(resolvedActiveFilterServerId);
        }
    }, [filterServerId, servers, resolvedActiveFilterServerId]);

    useEffect(() => {
        setFilterServerId(resolvedActiveFilterServerId);
    }, [resolvedActiveFilterServerId]);

    useEffect(() => {
        setInbounds((prev) => sortInboundsByOrder(prev, inboundOrder, { serverOrder }));
    }, [inboundOrder, serverOrder]);

    useEffect(() => {
        // Avoid accidental cross-node batch actions after changing filter tabs.
        setSelectedKeys(new Set());
        setInboundOrderDrafts({});
    }, [filterServerId]);

    // Batch Actions
    const toggleSelect = (key) => {
        const newSet = new Set(selectedKeys);
        if (newSet.has(key)) newSet.delete(key);
        else newSet.add(key);
        setSelectedKeys(newSet);
    };

    const toggleSelectAll = () => {
        if (selectedVisibleCount === filteredInbounds.length) setSelectedKeys(new Set());
        else setSelectedKeys(new Set(filteredInbounds.map(i => i.uiKey)));
    };

    const handleBulkDelete = async () => {
        const ok = await confirmAction({
            title: t('comp.inbounds.batchDeleteTitle'),
            message: t('comp.inbounds.confirmBulkDelete', { count: selectedVisibleCount }),
            details: t('comp.inbounds.batchDeleteDetails'),
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;

        const targets = selectedVisibleInbounds.map((target) => ({
            serverId: target.serverId,
            serverName: target.serverName,
            id: target.id,
            remark: target.remark,
            protocol: target.protocol,
            port: target.port,
        }));

        try {
            const payload = await attachBatchRiskToken({
                action: 'delete',
                targets,
            }, {
                type: 'inbounds',
                action: 'delete',
                targetCount: targets.length,
            });
            const res = await api.post('/batch/inbounds', payload);
            const output = res.data?.obj;
            const summary = output?.summary || { success: 0, total: targets.length, failed: targets.length };
            setBatchResultTitle(t('comp.inbounds.batchDeleteResult'));
            setBatchResultData(output || null);
            const deleteDoneMsg = t('comp.inbounds.batchDeleteDone', {
                success: summary.success,
                total: summary.total,
            });
            if (Number(summary.failed || 0) > 0) {
                toast.error(deleteDoneMsg);
            } else {
                toast.success(deleteDoneMsg);
            }
            setSelectedKeys(new Set());
            fetchAllInbounds({ force: true });
        } catch (err) {
            console.error(err);
            const msg = getErrorMessage(err, t('comp.inbounds.batchDeleteFailed'), locale);
            toast.error(msg);
        }
    };

    const handleBulkReset = async () => {
        const ok = await confirmAction({
            title: t('comp.inbounds.batchResetTitle'),
            message: t('comp.inbounds.confirmResetTraffic', { count: selectedVisibleCount }),
            confirmText: t('comp.common.confirmReset'),
            tone: 'secondary',
        });
        if (!ok) return;

        const targets = selectedVisibleInbounds.map((target) => ({
            serverId: target.serverId,
            serverName: target.serverName,
            id: target.id,
            remark: target.remark,
            protocol: target.protocol,
            port: target.port,
        }));

        try {
            const payload = await attachBatchRiskToken({
                action: 'resetTraffic',
                targets,
            }, {
                type: 'inbounds',
                action: 'resetTraffic',
                targetCount: targets.length,
            });
            const res = await api.post('/batch/inbounds', payload);
            const output = res.data?.obj;
            const summary = output?.summary || { success: 0, total: targets.length, failed: targets.length };
            setBatchResultTitle(t('comp.inbounds.batchResetResult'));
            setBatchResultData(output || null);
            const resetDoneMsg = t('comp.inbounds.trafficResetDone', {
                success: summary.success,
                total: summary.total,
            });
            if (Number(summary.failed || 0) > 0) {
                toast.error(resetDoneMsg);
            } else {
                toast.success(resetDoneMsg);
            }
            setSelectedKeys(new Set());
            fetchAllInbounds({ force: true });
        } catch (err) {
            console.error(err);
            const msg = getErrorMessage(err, t('comp.inbounds.batchResetFailed'), locale);
            toast.error(msg);
        }
    };

    const handleBulkSyncExistingUsers = async () => {
        const ok = await confirmAction({
            title: t('comp.inbounds.batchSyncUsersTitle'),
            message: t('comp.inbounds.confirmBulkSyncUsers', { count: selectedVisibleCount }),
            details: t('comp.inbounds.batchSyncUsersDetails'),
            confirmText: t('comp.inbounds.batchSyncUsersAction'),
            tone: 'secondary',
        });
        if (!ok) return;

        const targets = selectedVisibleInbounds.map((target) => ({
            serverId: target.serverId,
            serverName: target.serverName,
            id: target.id,
            remark: target.remark,
            protocol: target.protocol,
            port: target.port,
        }));

        try {
            const payload = await attachBatchRiskToken({
                action: 'syncExistingUsers',
                targets,
            }, {
                type: 'inbounds',
                action: 'syncExistingUsers',
                targetCount: targets.length,
            });
            const res = await api.post('/batch/inbounds', payload);
            const output = res.data?.obj;
            const syncSummary = output?.subscriptionSync || null;
            setBatchResultTitle(t('comp.inbounds.batchSyncUsersResult'));
            setBatchResultData(output || null);

            const summaryParams = {
                done: t('comp.inbounds.batchSyncUsersDone'),
                synced: syncSummary?.syncedUsers || 0,
                skipped: syncSummary?.skippedUsers || 0,
                failed: syncSummary?.failedUsers || 0,
            };
            if (Number(syncSummary?.failedUsers || 0) > 0) {
                toast.error(t('comp.inbounds.batchSyncUsersSummaryFail', summaryParams));
            } else {
                toast.success(t('comp.inbounds.batchSyncUsersSummaryOk', summaryParams));
            }
            setSelectedKeys(new Set());
            fetchAllInbounds({ force: true });
        } catch (err) {
            console.error(err);
            const msg = getErrorMessage(err, t('comp.inbounds.batchSyncUsersFailed'), locale);
            toast.error(msg);
        }
    };

    const handleBulkSetEnable = async (enable) => {
        const ok = await confirmAction({
            title: enable ? t('comp.inbounds.batchEnableTitle') : t('comp.inbounds.batchDisableTitle'),
            message: enable
                ? t('comp.inbounds.confirmBulkEnable', { count: selectedVisibleCount })
                : t('comp.inbounds.confirmBulkDisable', { count: selectedVisibleCount }),
            confirmText: enable ? t('comp.common.confirmEnable') : t('comp.common.confirmDisable'),
            tone: enable ? 'success' : 'danger',
        });
        if (!ok) return;

        const targets = selectedVisibleInbounds.map((target) => ({
            serverId: target.serverId,
            serverName: target.serverName,
            id: target.id,
            remark: target.panelRemark ?? target.remark,
            protocol: target.protocol,
            port: target.port,
            listen: target.listen,
            total: target.total,
            expiryTime: target.expiryTime,
            settings: target.settings,
            streamSettings: target.streamSettings,
            sniffing: target.sniffing,
            enable: target.enable,
        }));

        try {
            const action = enable ? 'enable' : 'disable';
            const payload = await attachBatchRiskToken({
                action,
                targets,
            }, {
                type: 'inbounds',
                action,
                targetCount: targets.length,
            });
            const res = await api.post('/batch/inbounds', payload);
            const output = res.data?.obj;
            const summary = output?.summary || { success: 0, total: targets.length, failed: targets.length };
            setBatchResultTitle(enable ? t('comp.inbounds.batchEnableResult') : t('comp.inbounds.batchDisableResult'));
            setBatchResultData(output || null);
            const toggleDoneMsg = t('comp.inbounds.batchToggleDone', {
                action: enable ? t('comp.inbounds.batchEnableDone') : t('comp.inbounds.batchDisableDone'),
                success: summary.success,
                total: summary.total,
            });
            if (Number(summary.failed || 0) > 0) {
                toast.error(toggleDoneMsg);
            } else {
                toast.success(toggleDoneMsg);
            }
            setSelectedKeys(new Set());
            fetchAllInbounds({ force: true });
        } catch (err) {
            console.error(err);
            const msg = getErrorMessage(err, t('comp.inbounds.batchToggleFailed'), locale);
            toast.error(msg);
        }
    };

    const handleDelete = async (inbound) => {
        const ok = await confirmAction({
            title: t('comp.inbounds.deleteTitle'),
            message: t('comp.inbounds.confirmDeleteInbound', { server: inbound.serverName }),
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;
        try {
            const res = await api.post(`/panel/${inbound.serverId}/panel/api/inbounds/del/${inbound.id}`);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || res.data?.message || t('comp.common.deleteFailed'));
            }
            toast.success(t('comp.inbounds.inboundDeleted'));
            fetchAllInbounds({ force: true });
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.common.deleteFailed'), locale));
        }
    };

    const handleToggleInboundEnabled = async (inbound) => {
        const nextEnable = inbound.enable === false;
        const ok = await confirmAction({
            title: t('comp.inbounds.toggleInboundTitle'),
            message: nextEnable
                ? t('comp.inbounds.confirmEnableInbound', { server: inbound.serverName })
                : t('comp.inbounds.confirmDisableInbound', { server: inbound.serverName }),
            confirmText: nextEnable ? t('comp.common.confirmEnable') : t('comp.common.confirmDisable'),
            tone: nextEnable ? 'success' : 'danger',
        });
        if (!ok) return;

        try {
            const action = nextEnable ? 'enable' : 'disable';
            const payload = await attachBatchRiskToken({
                action,
                targets: [{
                    serverId: inbound.serverId,
                    serverName: inbound.serverName,
                    id: inbound.id,
                    remark: inbound.panelRemark ?? inbound.remark,
                    protocol: inbound.protocol,
                    port: inbound.port,
                    listen: inbound.listen,
                    total: inbound.total,
                    expiryTime: inbound.expiryTime,
                    settings: inbound.settings,
                    streamSettings: inbound.streamSettings,
                    sniffing: inbound.sniffing,
                    enable: inbound.enable,
                }],
            }, {
                type: 'inbounds',
                action,
                targetCount: 1,
            });
            const res = await api.post('/batch/inbounds', payload);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || res.data?.message || t('comp.inbounds.toggleFailed'));
            }
            toast.success(nextEnable ? t('comp.inbounds.inboundEnabled') : t('comp.inbounds.inboundDisabled'));
            fetchAllInbounds({ force: true });
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.toggleFailed'), locale));
        }
    };

    const handleCleanupDepletedClients = async (inbound) => {
        const targetLabel = `${inbound.serverName} / ${inbound.remark || inbound.protocol}:${inbound.port}`;
        const ok = await confirmAction({
            title: t('comp.inbounds.cleanupDepletedTitle'),
            message: t('comp.inbounds.confirmCleanupDepleted', { target: targetLabel }),
            details: t('comp.inbounds.cleanupDepletedDetails'),
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;

        try {
            const res = await api.post(`/panel/${inbound.serverId}/panel/api/inbounds/delDepletedClients/${inbound.id}`);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || res.data?.message || t('comp.inbounds.cleanupDepletedFailed'));
            }
            toast.success(t('comp.inbounds.cleanupDepletedDone'));
            fetchAllInbounds({ force: true });
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.cleanupDepletedFailed'), locale));
        }
    };

    const handleEdit = (inbound) => {
        setEditingInbound(inbound);
        setIsModalOpen(true);
    };

    const handleAdd = () => {
        setEditingInbound(null);
        setIsModalOpen(true);
    };

    const persistInboundOrder = async (serverId, inboundIds) => {
        setSavingOrderServerId(serverId);
        try {
            const res = await api.put('/system/inbounds/order', {
                serverId,
                inboundIds,
            });
            const savedIds = Array.isArray(res.data?.obj?.inboundIds) ? res.data.obj.inboundIds : inboundIds;
            const nextOrder = {
                ...inboundOrder,
                [serverId]: savedIds,
            };
            setInboundOrder(nextOrder);
            setInbounds((prev) => sortVisibleInbounds(prev, nextOrder));
            toast.success(t('comp.inbounds.orderSaved'));
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.orderSaveFailed'), locale));
            fetchAllInbounds({ force: true });
        }
        setSavingOrderServerId('');
    };

    const persistServerOrder = async (serverIds) => {
        setSavingOrderServerId('global');
        try {
            const res = await api.put('/system/servers/order', {
                serverIds,
            });
            const savedIds = Array.isArray(res.data?.obj?.serverIds) ? res.data.obj.serverIds : serverIds;
            setServerOrder(savedIds);
            setInbounds((prev) => sortVisibleInbounds(prev, inboundOrder, savedIds));
            toast.success(t('comp.inbounds.serverOrderSaved'));
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.serverOrderSaveFailed'), locale));
            fetchAllInbounds({ force: true });
        }
        setSavingOrderServerId('');
    };

    const handleMoveInbound = async (inbound, position) => {
        if (filterServerId === 'all' || savingOrderServerId === inbound?.serverId) return;
        const next = moveInboundWithinServerToPosition(inbounds, inbound?.uiKey, position);
        if (!next.changed) return;
        setInbounds(next.items);
        await persistInboundOrder(next.serverId, next.inboundIds);
    };

    const handleMoveServerGroup = async (serverId, position) => {
        if (filterServerId !== 'all' || savingOrderServerId) return;
        const next = moveServerGroupToPosition(inbounds, serverId, position);
        if (!next.changed) return;
        setInbounds(next.items);
        await persistServerOrder(next.serverIds);
    };

    const handleInboundOrderDraftChange = (inboundKey, value) => {
        setInboundOrderDrafts((prev) => ({
            ...prev,
            [inboundKey]: value,
        }));
    };

    const handleInboundOrderCommit = async (inbound) => {
        if (filterServerId === 'all' || savingOrderServerId === inbound?.serverId) return;
        const inboundKey = String(inbound?.uiKey || '').trim();
        if (!inboundKey) return;

        const rawValue = String(inboundOrderDrafts[inboundKey] ?? '').trim();
        if (!rawValue) {
            setInboundOrderDrafts((prev) => {
                const next = { ...prev };
                delete next[inboundKey];
                return next;
            });
            return;
        }

        const nextPosition = Number.parseInt(rawValue, 10);
        if (!Number.isInteger(nextPosition) || nextPosition <= 0) {
            toast.error(t('comp.inbounds.invalidOrder'));
            return;
        }

        setInboundOrderDrafts((prev) => {
            const next = { ...prev };
            delete next[inboundKey];
            return next;
        });

        await handleMoveInbound(inbound, nextPosition - 1);
    };

    const startEditingRemark = (inbound) => {
        if (!canMutate || !inbound?.uiKey) return;
        setEditingRemarkKey(inbound.uiKey);
        setRemarkDraft(String(inbound.remark || ''));
    };

    const cancelEditingRemark = () => {
        if (savingRemarkKey) return;
        setEditingRemarkKey('');
        setRemarkDraft('');
    };

    const commitEditingRemark = async (inbound, overrideValue?: string) => {
        if (!canMutate || !inbound?.serverId || inbound?.id === undefined || inbound?.id === null) return;
        const rowKey = String(inbound.uiKey || '').trim();
        if (!rowKey || savingRemarkKey === rowKey) return;

        const panelRemark = String(inbound.panelRemark ?? inbound.remark ?? '').trim();
        const nextDraft = overrideValue !== undefined ? overrideValue : remarkDraft;
        const trimmed = String(nextDraft || '').trim();
        const nextOverride = trimmed === panelRemark ? '' : trimmed;

        setSavingRemarkKey(rowKey);
        try {
            const res = await api.put('/system/inbounds/remarks', {
                serverId: inbound.serverId,
                inboundId: inbound.id,
                remark: nextOverride,
            });
            if (res?.data?.success === false) {
                throw new Error(res?.data?.msg || res?.data?.message || t('comp.inbounds.remarkSaveFailed'));
            }
            const savedOverride = String(res?.data?.obj?.remark ?? nextOverride).trim();
            const effectiveRemark = savedOverride || panelRemark;
            setInbounds((prev) => prev.map((item) => (
                item.uiKey === rowKey
                    ? {
                        ...item,
                        remark: effectiveRemark,
                        panelRemark,
                        nmsRemark: savedOverride,
                        hasCustomRemark: Boolean(savedOverride),
                    }
                    : item
            )));
            invalidateServerPanelDataCache();
            setEditingRemarkKey('');
            setRemarkDraft('');
            toast.success(savedOverride ? t('comp.inbounds.remarkSaved') : t('comp.inbounds.remarkReset'));
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.remarkSaveFailed'), locale));
        }
        setSavingRemarkKey('');
    };

    const handleToggleInboundVisibility = async (inbound) => {
        if (!canMutate || !inbound?.serverId || inbound?.id === undefined || inbound?.id === null) return;
        const rowKey = String(inbound.uiKey || '').trim();
        if (!rowKey || savingVisibilityKey === rowKey) return;

        const nextHidden = inbound.hiddenFromUsers !== true;
        setSavingVisibilityKey(rowKey);
        try {
            const res = await api.put('/system/inbounds/visibility', {
                serverId: inbound.serverId,
                inboundId: inbound.id,
                hidden: nextHidden,
            });
            if (res?.data?.success === false) {
                throw new Error(res?.data?.msg || res?.data?.message || t('comp.inbounds.visibilitySaveFailed'));
            }
            const savedHidden = typeof res?.data?.obj?.hidden === 'boolean' ? res.data.obj.hidden : nextHidden;
            setInbounds((prev) => prev.map((item) => (
                item.uiKey === rowKey
                    ? { ...item, hiddenFromUsers: savedHidden }
                    : item
            )));
            invalidateServerPanelDataCache();
            toast.success(savedHidden ? t('comp.inbounds.inboundHiddenSuccess') : t('comp.inbounds.inboundShownSuccess'));
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.visibilitySaveFailed'), locale));
        }
        setSavingVisibilityKey('');
    };

    const handleBulkSetVisibility = async (hidden: boolean) => {
        if (!canMutate || selectedVisibleCount === 0 || savingVisibilityKey) return;

        const targets = selectedVisibleInbounds.map((target) => ({
            serverId: target.serverId,
            inboundId: target.id,
        }));
        const targetKeySet = new Set(selectedVisibleInbounds.map((target) => target.uiKey));

        setSavingVisibilityKey('batch');
        try {
            const res = await api.put('/system/inbounds/visibility', {
                targets,
                hidden,
            });
            if (res?.data?.success === false) {
                throw new Error(res?.data?.msg || res?.data?.message || t('comp.inbounds.visibilitySaveFailed'));
            }
            setInbounds((prev) => prev.map((item) => (
                targetKeySet.has(item.uiKey)
                    ? { ...item, hiddenFromUsers: hidden }
                    : item
            )));
            invalidateServerPanelDataCache();
            setSelectedKeys(new Set());
            toast.success(hidden
                ? t('comp.inbounds.batchHiddenSuccess', { count: targets.length })
                : t('comp.inbounds.batchShownSuccess', { count: targets.length }));
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.visibilitySaveFailed'), locale));
        }
        setSavingVisibilityKey('');
    };

    const parseClients = (ib) => {
        if (Array.isArray(ib?.clients)) {
            return ib.clients.map((client) => ({
                ...client,
                protocol: ib.protocol,
                inboundId: ib.id,
                serverId: ib.serverId,
                serverName: ib.serverName,
            }));
        }
        return mergeInboundClientStats(ib).map((client) => ({
            ...client,
            protocol: ib.protocol,
            inboundId: ib.id,
            serverId: ib.serverId,
            serverName: ib.serverName,
        }));
    };

    const handleDeleteClient = async (inbound, client) => {
        const identifier = String(getClientIdentifier(client, inbound.protocol) || '').trim();
        const displayName = client.email || identifier || t('comp.inbounds.thisUser');
        const ok = await confirmAction({
            title: t('comp.inbounds.deleteClientTitle'),
            message: t('comp.inbounds.confirmDeleteClient', { name: displayName }),
            details: `${inbound.serverName} / ${inbound.remark || inbound.protocol}:${inbound.port}`,
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;

        try {
            const payload = await attachBatchRiskToken({
                action: 'delete',
                targets: [{
                    serverId: inbound.serverId,
                    serverName: inbound.serverName,
                    inboundId: inbound.id,
                    email: client.email || '',
                    clientIdentifier: identifier,
                    id: client.id || '',
                    password: client.password || '',
                }],
            }, {
                type: 'clients',
                action: 'delete',
                targetCount: 1,
            });
            const res = await api.post('/batch/clients', payload);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || res.data?.message || t('comp.common.deleteFailed'));
            }
            toast.success(t('comp.inbounds.clientDeleted'));
            fetchAllInbounds({ force: true });
        } catch (err) {
            console.error(err);
            toast.error(getErrorMessage(err, t('comp.common.deleteFailed'), locale));
        }
    };

    const toggleClientSelect = (selectionKey) => {
        if (!selectionKey) return;
        setSelectedClientKeys((prev) => {
            const next = new Set(prev);
            if (next.has(selectionKey)) next.delete(selectionKey);
            else next.add(selectionKey);
            return next;
        });
    };

    const clearInboundClientSelection = (inbound, clients = []) => {
        const keys = new Set(
            (Array.isArray(clients) ? clients : [])
                .map((client) => buildInboundClientSelectionKey(inbound?.serverId, inbound?.id, getClientIdentifier(client, inbound?.protocol)))
                .filter(Boolean)
        );
        if (keys.size === 0) return;
        setSelectedClientKeys((prev) => {
            const next = new Set(prev);
            keys.forEach((key) => next.delete(key));
            return next;
        });
    };

    const toggleSelectAllInboundClients = (inbound, clients = []) => {
        const keys = (Array.isArray(clients) ? clients : [])
            .map((client) => buildInboundClientSelectionKey(inbound?.serverId, inbound?.id, getClientIdentifier(client, inbound?.protocol)))
            .filter(Boolean);
        if (keys.length === 0) return;

        setSelectedClientKeys((prev) => {
            const next = new Set(prev);
            const allSelected = keys.every((key) => next.has(key));
            if (allSelected) {
                keys.forEach((key) => next.delete(key));
            } else {
                keys.forEach((key) => next.add(key));
            }
            return next;
        });
    };

    const handleBulkDeleteInboundClients = async (inbound, clients = []) => {
        const selectedClients = (Array.isArray(clients) ? clients : []).filter((client) => {
            const key = buildInboundClientSelectionKey(inbound?.serverId, inbound?.id, getClientIdentifier(client, inbound?.protocol));
            return key && selectedClientKeys.has(key);
        });

        if (selectedClients.length === 0) {
            toast.error(t('comp.inbounds.selectClientsFirst'));
            return;
        }

        const ok = await confirmAction({
            title: t('comp.inbounds.batchDeleteClientTitle'),
            message: t('comp.inbounds.confirmBulkDeleteClients', { count: selectedClients.length }),
            details: `${inbound?.serverName || '—'} / ${inbound?.remark || inbound?.protocol || '—'}:${inbound?.port || '—'}`,
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;

        const targets = selectedClients.map((client) => ({
            serverId: inbound.serverId,
            serverName: inbound.serverName,
            inboundId: inbound.id,
            email: client.email || '',
            clientIdentifier: getClientIdentifier(client, inbound.protocol),
            id: client.id || '',
            password: client.password || '',
        }));

        try {
            const payload = await attachBatchRiskToken({
                action: 'delete',
                targets,
            }, {
                type: 'clients',
                action: 'delete',
                targetCount: targets.length,
            });
            const res = await api.post('/batch/clients', payload);
            const output = res.data?.obj;
            const summary = output?.summary || { success: 0, total: targets.length, failed: targets.length };
            setBatchResultTitle(t('comp.inbounds.batchDeleteClientResult'));
            setBatchResultData(output || null);
            const clientDeleteDoneMsg = t('comp.inbounds.batchDeleteDone', {
                success: summary.success,
                total: summary.total,
            });
            if (Number(summary.failed || 0) > 0) {
                toast.error(clientDeleteDoneMsg);
            } else {
                toast.success(clientDeleteDoneMsg);
            }
            clearInboundClientSelection(inbound, selectedClients);
            fetchAllInbounds({ force: true });
        } catch (err) {
            console.error(err);
            toast.error(getErrorMessage(err, t('comp.inbounds.batchDeleteFailed'), locale));
        }
    };

    const getSelectedInboundClients = (inbound, clients = []) => (Array.isArray(clients) ? clients : []).filter((client) => {
        const key = buildInboundClientSelectionKey(inbound?.serverId, inbound?.id, getClientIdentifier(client, inbound?.protocol));
        return key && selectedClientKeys.has(key);
    });

    const openClientAdjustModal = (inbound, clients = []) => {
        const selectedClients = getSelectedInboundClients(inbound, clients);
        if (selectedClients.length === 0) {
            toast.error(t('comp.inbounds.selectClientsFirst'));
            return;
        }
        setClientAdjustTarget({
            inbound,
            clients: selectedClients,
        });
        setClientAdjustDays('');
        setClientAdjustTrafficGb('');
        setClientAdjustOpen(true);
    };

    const closeClientAdjustModal = () => {
        if (clientAdjustSaving) return;
        setClientAdjustOpen(false);
        setClientAdjustTarget(null);
        setClientAdjustDays('');
        setClientAdjustTrafficGb('');
    };

    const submitClientAdjust = async (event) => {
        event.preventDefault();
        const inbound = clientAdjustTarget?.inbound;
        const selectedClients = Array.isArray(clientAdjustTarget?.clients) ? clientAdjustTarget.clients : [];
        const addDays = Number.isFinite(Number(clientAdjustDays)) ? Math.trunc(Number(clientAdjustDays)) : 0;
        const rawGb = Number(clientAdjustTrafficGb);
        const addBytes = Number.isFinite(rawGb) ? Math.trunc(rawGb * 1024 * 1024 * 1024) : 0;
        if (addDays === 0 && addBytes === 0) {
            toast.error(t('comp.inbounds.adjustNeedValues'));
            return;
        }
        if (!inbound || selectedClients.length === 0) {
            toast.error(t('comp.inbounds.selectClientsFirst'));
            return;
        }

        const targets = selectedClients.map((client) => ({
            serverId: inbound.serverId,
            serverName: inbound.serverName,
            inboundId: inbound.id,
            inboundRemark: inbound.remark || '',
            protocol: inbound.protocol,
            email: client.email || '',
            clientIdentifier: getClientIdentifier(client, inbound.protocol),
            id: client.id || '',
            password: client.password || '',
        }));

        setClientAdjustSaving(true);
        try {
            const payload = await attachBatchRiskToken({
                action: 'adjust',
                targets,
                payload: {
                    addDays,
                    addBytes,
                },
            }, {
                type: 'clients',
                action: 'adjust',
                targetCount: targets.length,
            });
            const res = await api.post('/batch/clients', payload);
            const output = res.data?.obj;
            const summary = output?.summary || { success: 0, total: targets.length, failed: targets.length };
            setBatchResultTitle(t('comp.inbounds.batchAdjustResult'));
            setBatchResultData(output || null);
            toast.success(t('comp.inbounds.batchAdjustDone', {
                success: summary.success,
                total: summary.total,
            }));
            clearInboundClientSelection(inbound, selectedClients);
            setClientAdjustOpen(false);
            setClientAdjustTarget(null);
            fetchAllInbounds({ force: true });
        } catch (err) {
            console.error(err);
            toast.error(getErrorMessage(err, t('comp.inbounds.batchAdjustFailed'), locale));
        }
        setClientAdjustSaving(false);
    };

    const handleToggleClientEnabled = async (inbound, client) => {
        const identifier = String(getClientIdentifier(client, inbound.protocol) || '').trim();
        if (!identifier) {
            toast.error(t('comp.inbounds.missingClientId'));
            return;
        }

        const nextAction = client.enable !== false ? 'disable' : 'enable';
        const actionKey = buildClientActionKey(inbound.serverId, inbound.id, identifier);
        setClientActionKey(actionKey);
        try {
            const payload = await attachBatchRiskToken({
                action: nextAction,
                targets: [{
                    serverId: inbound.serverId,
                    serverName: inbound.serverName,
                    inboundId: inbound.id,
                    protocol: inbound.protocol,
                    email: client.email || '',
                    clientIdentifier: identifier,
                    client,
                }],
            }, {
                type: 'clients',
                action: nextAction,
                targetCount: 1,
            });
            const res = await api.post('/batch/clients', payload);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || res.data?.message || t('comp.inbounds.toggleFailed'));
            }
            toast.success(nextAction === 'enable' ? t('comp.inbounds.clientEnabled') : t('comp.inbounds.clientDisabled'));
            fetchAllInbounds({ force: true });
        } catch (err) {
            console.error(err);
            toast.error(getErrorMessage(err, t('comp.inbounds.toggleFailed'), locale));
        } finally {
            setClientActionKey('');
        }
    };

    const openEntitlementModal = (inbound, client) => {
        setEntitlementTarget({
            inbound,
            client,
            clientIdentifier: String(getClientIdentifier(client, inbound.protocol) || '').trim(),
        });
        setEntitlementExpiryDate(toLocalDateTimeString(client.expiryTime));
        setEntitlementLimitIp(String(normalizeLimitIp(client.limitIp)));
        setEntitlementTrafficLimitGb(bytesToGigabytesInput(resolveClientQuota(client)));
        setEntitlementSpeedLimitUp(bytesPerSecondToKilobytesInput(client.speedLimitUp));
        setEntitlementSpeedLimitDown(bytesPerSecondToKilobytesInput(client.speedLimitDown));
        setEntitlementTgId(String(client.tgId || 0));
        setEntitlementGroup(client.group || '');
        setEntitlementComment(client.comment || '');
        setEntitlementReset(String(client.reset || 0));
        setEntitlementSaving(false);
        setEntitlementOpen(true);
    };

    const closeEntitlementModal = () => {
        setEntitlementOpen(false);
        setEntitlementTarget(null);
        setEntitlementExpiryDate('');
        setEntitlementLimitIp('0');
        setEntitlementTrafficLimitGb('0');
        setEntitlementSpeedLimitUp('0');
        setEntitlementSpeedLimitDown('0');
        setEntitlementTgId('0');
        setEntitlementGroup('');
        setEntitlementComment('');
        setEntitlementReset('0');
        setEntitlementSaving(false);
    };

    const submitEntitlementOverride = async (event) => {
        event.preventDefault();
        if (!entitlementTarget?.inbound || !entitlementTarget?.clientIdentifier) return;
        setEntitlementSaving(true);
        try {
            await api.put('/clients/entitlement', {
                serverId: entitlementTarget.inbound.serverId,
                inboundId: String(entitlementTarget.inbound.id),
                protocol: entitlementTarget.inbound.protocol,
                email: entitlementTarget.client?.email || '',
                clientIdentifier: entitlementTarget.clientIdentifier,
                mode: 'override',
                expiryTime: (() => {
                    const parsed = entitlementExpiryDate ? new Date(entitlementExpiryDate).getTime() : 0;
                    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
                })(),
                limitIp: normalizeLimitIp(entitlementLimitIp),
                trafficLimitBytes: gigabytesInputToBytes(entitlementTrafficLimitGb),
                speedLimitUp: kilobytesInputToBytesPerSecond(entitlementSpeedLimitUp),
                speedLimitDown: kilobytesInputToBytesPerSecond(entitlementSpeedLimitDown),
                tgId: Number(entitlementTgId) || 0,
                group: entitlementGroup.trim(),
                comment: entitlementComment.trim(),
                reset: Number(entitlementReset) || 0,
            });
            toast.success(t('comp.inbounds.entitlementSaved'));
            closeEntitlementModal();
            fetchAllInbounds({ force: true });
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.entitlementSaveFailed'), locale));
        } finally {
            setEntitlementSaving(false);
        }
    };

    const restoreEntitlementPolicy = async () => {
        if (!entitlementTarget?.inbound || !entitlementTarget?.clientIdentifier) return;
        setEntitlementSaving(true);
        try {
            await api.put('/clients/entitlement', {
                serverId: entitlementTarget.inbound.serverId,
                inboundId: String(entitlementTarget.inbound.id),
                protocol: entitlementTarget.inbound.protocol,
                email: entitlementTarget.client?.email || '',
                clientIdentifier: entitlementTarget.clientIdentifier,
                mode: 'follow_policy',
            });
            toast.success(t('comp.inbounds.policyRestored'));
            closeEntitlementModal();
            fetchAllInbounds({ force: true });
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.inbounds.policyRestoreFailed'), locale));
            setEntitlementSaving(false);
        }
    };

    const renderMobileClientCards = (ib, clients = []) => (
        <div className="inbounds-client-mobile-list">
            {clients.map((cl, idx) => {
                const usedBytes = resolveClientUsed(cl);
                const totalBytes = resolveClientQuota(cl);
                const usagePercent = resolveUsagePercent(usedBytes, totalBytes);
                const usageTone = resolveUsageTone(usagePercent);
                const remainingBytes = totalBytes > 0
                    ? Math.max(0, totalBytes - usedBytes)
                    : 0;
                const clientIdentifier = String(getClientIdentifier(cl, ib.protocol) || '').trim();
                const hasOverride = overrideKeySet.has(buildOverrideKey(ib.serverId, ib.id, clientIdentifier));
                const rowActionKey = buildClientActionKey(ib.serverId, ib.id, clientIdentifier);
                const isActioning = clientActionKey === rowActionKey;
                const rawCredential = cl.id || cl.password || '';
                const maskedCredential = maskSensitiveValue(rawCredential);
                const toggleLabel = cl.enable !== false ? t('comp.common.disable') : t('comp.common.enable');
                const toggleTitle = cl.enable !== false ? t('comp.inbounds.disableUser') : t('comp.inbounds.enableUser');
                const selectionKey = buildInboundClientSelectionKey(ib.serverId, ib.id, clientIdentifier);
                const isClientSelected = Boolean(selectionKey) && selectedClientKeys.has(selectionKey);

                return (
                    <article key={`${clientIdentifier || cl.email || 'client'}-${idx}`} className={`inbounds-client-mobile-card${isClientSelected ? ' is-selected' : ''}`}>
                        <div className="inbounds-client-mobile-head">
                            {canMutate ? (
                                <label className="inbounds-client-mobile-check">
                                    <input name={`inboundsField-${idx}`}
                                        type="checkbox"
                                        aria-label={t('pages.inbounds.selectClient', { name: cl.email || clientIdentifier || idx + 1 })}
                                        checked={isClientSelected}
                                        onChange={() => toggleClientSelect(selectionKey)}
                                        className="cursor-pointer"
                                    />
                                </label>
                            ) : null}
                            <div className="inbounds-client-mobile-copy">
                                <div className="inbounds-client-mobile-email">
                                    <span>{cl.email || '—'}</span>
                                    {hasOverride ? <span className="badge badge-warning">{deepCopy.limited}</span> : null}
                                </div>
                                <div className="inbounds-client-mobile-credential cell-mono">
                                    <span>{maskedCredential}</span>
                                    {rawCredential ? (
                                        <button
                                            type="button"
                                            className="btn btn-ghost btn-xs btn-icon"
                                            title={deepCopy.copyCredential}
                                            disabled={isActioning}
                                            onClick={async () => {
                                                const copied = await copyToClipboard(rawCredential);
                                                if (copied) {
                                                    toast.success(t('comp.inbounds.idCopied'));
                                                } else {
                                                    toast.error(t('comp.common.copyFailed'));
                                                }
                                            }}
                                        >
                                            <HiOutlineClipboard />
                                        </button>
                                    ) : null}
                                </div>
                            </div>
                        </div>

                        <div className="inbound-client-usage inbounds-client-mobile-usage">
                            <div className="inbound-client-usage-head">
                                <span className="font-medium">{formatBytes(usedBytes)}</span>
                                <span className={`inbound-client-usage-badge ${usageTone}`}>
                                    {usagePercent === null ? t('comp.common.unlimited') : `${usagePercent}%`}
                                </span>
                            </div>
                            <div className="inbound-client-usage-track">
                                <div
                                    className={`inbound-client-usage-fill ${usageTone}`}
                                    style={{ width: `${usagePercent === null ? 18 : usagePercent}%` }}
                                />
                            </div>
                            <div className="inbound-client-usage-meta">
                                {totalBytes > 0 ? t('comp.inbounds.remaining', { size: formatBytes(remainingBytes) }) : t('comp.inbounds.totalUnlimited')}
                            </div>
                        </div>

                        <div className="inbounds-client-mobile-metrics">
                            <div className="inbounds-client-mobile-metric">
                                <span className="inbounds-client-mobile-label">{deepCopy.total}</span>
                                <span>{totalBytes > 0 ? formatBytes(totalBytes) : '∞'}</span>
                            </div>
                            <div className="inbounds-client-mobile-metric">
                                <span className="inbounds-client-mobile-label">{deepCopy.ipLimit}</span>
                                <span>{Number(cl.limitIp || 0) > 0 ? cl.limitIp : '∞'}</span>
                            </div>
                            <div className="inbounds-client-mobile-metric">
                                <span className="inbounds-client-mobile-label">{deepCopy.expiry}</span>
                                <span>{cl.expiryTime ? new Date(cl.expiryTime).toLocaleDateString() : t('comp.common.permanent')}</span>
                            </div>
                            <div className="inbounds-client-mobile-metric">
                                <span className="inbounds-client-mobile-label">{deepCopy.traffic}</span>
                                <span className="inbounds-client-traffic-stack">
                                    <span className="text-success">↑{formatBytes(safeNumber(cl.up))}</span>
                                    <span className="text-info">↓{formatBytes(safeNumber(cl.down))}</span>
                                </span>
                            </div>
                        </div>

                        <div className="inbounds-client-mobile-status">
                            <span className={`badge ${cl.enable !== false ? 'badge-success' : 'badge-danger'}`}>
                                {cl.enable !== false ? t('comp.common.enable') : t('comp.common.disable')}
                            </span>
                            <span
                                className={`inbounds-client-online-status ${cl.isOnline ? 'is-online' : 'is-offline'}`}
                                title={cl.isOnline ? (locale === 'en-US' ? `${cl.onlineSessionCount || 0} active session(s)` : `当前 ${cl.onlineSessionCount || 0} 个会话在线`) : (locale === 'en-US' ? 'No active sessions' : '当前无在线会话')}
                            >
                                <span className="inbounds-client-online-dot-shell" aria-hidden="true">
                                    <span className="inbounds-client-online-dot-ping" />
                                    <span className="inbounds-client-online-dot" />
                                </span>
                                {cl.isOnline ? t('comp.common.online') : t('comp.common.offline')}
                            </span>
                        </div>

                        {canMutate && (
                            <div className="inbounds-client-actions inbounds-client-mobile-actions flex gap-2">
                                <button
                                    type="button"
                                    className={`btn btn-secondary btn-sm inbounds-client-action-btn inbounds-client-limit-btn ${hasOverride ? 'is-active' : ''}`}
                                    title={hasOverride ? deepCopy.limitSetTitle : deepCopy.limitUnsetTitle}
                                    disabled={isActioning}
                                    onClick={() => openEntitlementModal(ib, cl)}
                                >
                                    {deepCopy.limit}
                                </button>
                                <ActionsDropdown
                                    actions={[
                                        {
                                            label: toggleLabel,
                                            title: toggleTitle,
                                            icon: cl.enable !== false ? HiOutlineXMark : HiOutlineCheck,
                                            onClick: () => handleToggleClientEnabled(ib, cl),
                                            disabled: isActioning,
                                        },
                                        {
                                            label: deepCopy.delete,
                                            icon: HiOutlineTrash,
                                            onClick: () => handleDeleteClient(ib, cl),
                                            isDanger: true,
                                            disabled: isActioning,
                                        }
                                    ]}
                                />
                            </div>
                        )}
                    </article>
                );
            })}
        </div>
    );

    const serverScopedInbounds = filterServerId === 'all'
        ? inbounds
        : inbounds.filter(i => i.serverId === filterServerId);
    const normalizedInboundQuery = searchKeyword.trim().toLowerCase();
    const hasInboundFacetFilter = Boolean(normalizedInboundQuery) || filterStatus !== 'all';
    const filteredInbounds = serverScopedInbounds.filter((item) => {
        if (filterStatus === 'enabled' && item?.enable === false) return false;
        if (filterStatus === 'disabled' && item?.enable !== false) return false;
        if (filterStatus === 'online' && !item?.hasOnlineUsers) return false;
        if (normalizedInboundQuery) {
            const haystack = [
                item?.remark,
                item?.panelRemark,
                item?.protocol,
                item?.port,
                item?.listen,
                item?.serverName,
            ].filter(Boolean).join(' ').toLowerCase();
            if (!haystack.includes(normalizedInboundQuery)) return false;
        }
        return true;
    });
    const clearInboundFilters = () => {
        setSearchKeyword('');
        setFilterStatus('all');
    };
    const selectedVisibleInbounds = filteredInbounds.filter(i => selectedKeys.has(i.uiKey));
    const selectedVisibleCount = selectedVisibleInbounds.length;
    const bulkToggleEnable = selectedVisibleCount > 0
        ? !selectedVisibleInbounds.every((item) => item.enable !== false)
        : true;
    const bulkToggleLabel = bulkToggleEnable ? t('comp.inbounds.enableSelected') : t('comp.inbounds.disableSelected');
    const bulkToggleIcon = bulkToggleEnable ? <HiOutlineCheck /> : <HiOutlineXMark />;
    const bulkToggleClassName = bulkToggleEnable ? 'btn btn-success btn-sm' : 'btn btn-danger btn-sm';
    const bulkToggleHide = selectedVisibleCount > 0
        ? !selectedVisibleInbounds.every((item) => item.hiddenFromUsers === true)
        : true;
    const bulkVisibilityLabel = bulkToggleHide ? t('comp.inbounds.hideSelected') : t('comp.inbounds.showSelected');
    const bulkVisibilityIcon = bulkToggleHide ? <HiOutlineEyeSlash /> : <HiOutlineEye />;
    const visibleServerIds = Array.from(new Set(filteredInbounds.map((item) => String(item?.serverId || '').trim()).filter(Boolean)));
    const visibleServerIndexMap = new Map(visibleServerIds.map((id, index) => [id, index]));
    const tableColSpan = (filterServerId === 'all' ? 11 : 10) - (canMutate ? 0 : 2);

    if (servers.length === 0) {
        return (
            <>
                <Header
                    title={t('pages.inbounds.title')}
                />
                <div className="page-content page-content--wide page-enter inbounds-page">
                    <EmptyState
                        title={deepCopy.noServersTitle}
                        subtitle={deepCopy.noServersSubtitle}
                        icon={<HiOutlineSignal className="empty-state-svg" />}
                        action={<button type="button" className="btn btn-primary" onClick={() => navigate('/servers')}><HiOutlineServer /> {deepCopy.goServers}</button>}
                    />
                </div>
            </>
        );
    }

    return (
        <>
            <Header
                title={t('pages.inbounds.title')}
            />
            <div className="page-content page-content--wide page-enter inbounds-page">
                <ListToolbar
                    className="inbounds-toolbar glass-panel mb-6"
                    filters={(
                        <>
                        <select name="inboundsFilterServerId"
                            className="form-select inbounds-filter-select"
                            aria-label={locale === 'en-US' ? 'Filter by server' : '按节点筛选'}
                            value={filterServerId}
                            onChange={(e) => setFilterServerId(e.target.value)}
                            disabled={isServerFilterLocked}
                        >
                            <option value="all">{t('pages.inbounds.toolbar.allServers', { count: servers.length })}</option>
                            {orderedServerOptions.map(s => (
                                <option key={s.id} value={s.id}>{formatOptionWithFlag(s.name, s)}</option>
                            ))}
                        </select>
                        <input
                            name="inboundsSearchKeyword"
                            type="search"
                            className="form-input inbounds-filter-search"
                            aria-label={locale === 'en-US' ? 'Search remark, port, protocol, or node' : '搜索备注、端口、协议或节点'}
                            placeholder={locale === 'en-US' ? 'Search remark, port, protocol...' : '搜索备注、端口、协议...'}
                            value={searchKeyword}
                            onChange={(e) => setSearchKeyword(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Escape' && hasInboundFacetFilter) {
                                    e.preventDefault();
                                    clearInboundFilters();
                                }
                            }}
                        />
                        <div
                            className="inbounds-status-segment"
                            role="group"
                            aria-label={locale === 'en-US' ? 'Filter by status' : '按状态筛选'}
                        >
                            {([
                                { key: 'all' as const, label: locale === 'en-US' ? 'All' : '全部' },
                                { key: 'enabled' as const, label: t('comp.common.enabled') },
                                { key: 'disabled' as const, label: t('comp.common.disabled') },
                                { key: 'online' as const, label: t('comp.users.online') },
                            ]).map((item) => (
                                <button
                                    key={item.key}
                                    type="button"
                                    className={`inbounds-status-segment-btn${filterStatus === item.key ? ' is-active' : ''}`}
                                    aria-pressed={filterStatus === item.key}
                                    onClick={() => setFilterStatus(item.key)}
                                >
                                    {item.label}
                                </button>
                            ))}
                        </div>
                        {hasInboundFacetFilter && (
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={clearInboundFilters}
                            >
                                {locale === 'en-US' ? 'Clear filters' : '清空筛选'}
                            </button>
                        )}
                        </>
                    )}
                    summary={<span className="text-sm text-muted inbounds-toolbar-summary">{t('pages.inbounds.toolbar.summary', { count: filteredInbounds.length })}</span>}
                    actions={canMutate && selectedVisibleCount > 0 ? (
                        <div className="flex flex-wrap gap-2 items-center animate-fade-in inbounds-selection-bar">
                            <span className="text-sm font-bold px-2 text-primary">{t('pages.inbounds.toolbar.selected', { count: selectedVisibleCount })}</span>
                            <button type="button" className={bulkToggleClassName} onClick={() => handleBulkSetEnable(bulkToggleEnable)}>
                                {bulkToggleIcon}
                                {bulkToggleLabel}
                            </button>
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={Boolean(savingVisibilityKey)}
                                onClick={() => handleBulkSetVisibility(bulkToggleHide)}
                            >
                                {bulkVisibilityIcon}
                                {bulkVisibilityLabel}
                            </button>
                            <button type="button" className="btn btn-danger btn-sm" onClick={handleBulkDelete}>
                                <HiOutlineTrash /> {t('pages.inbounds.toolbar.delete')}
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={handleBulkReset}>
                                <HiOutlineArrowPath /> {t('pages.inbounds.toolbar.reset')}
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={handleBulkSyncExistingUsers}>
                                <HiOutlineArrowPath /> {t('comp.inbounds.syncExistingUsersButton')}
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedKeys(new Set())}>
                                {t('comp.common.cancel')}
                            </button>
                        </div>
                    ) : (
                        <>
                        {canMutate && (
                            <button type="button" className="btn btn-primary btn-sm" onClick={handleAdd}>
                                <HiOutlinePlusCircle /> {t('pages.inbounds.toolbar.add')}
                            </button>
                        )}
                        <button
                            type="button"
                            className="btn btn-secondary btn-sm btn-icon inbounds-refresh-btn"
                            onClick={() => fetchAllInbounds({ force: true })}
                            title={t('pages.inbounds.toolbar.refresh')}
                            aria-label={t('pages.inbounds.toolbar.refresh')}
                        >
                            <HiOutlineArrowPath />
                        </button>
                        </>
                    )}
                />

                {savingOrderServerId && (
                    <div className="text-xs text-muted mb-3 inbounds-saving-note">
                        {savingOrderServerId === 'global'
                            ? t('pages.inbounds.savingOrderGlobal')
                            : t('pages.inbounds.savingOrderServer', { name: servers.find((item) => item.id === savingOrderServerId)?.name || savingOrderServerId })}
                    </div>
                )}

                {loading ? (
                    <div className="table-container p-4">
                        <SkeletonTable rows={5} cols={tableColSpan} />
                    </div>
                ) : filteredInbounds.length === 0 ? (
                    <div className="table-container p-6">
                        <EmptyState
                            icon={<HiOutlineInbox />}
                            title={hasInboundFacetFilter
                                ? (locale === 'en-US' ? 'No matching inbounds' : '没有匹配的入站规则')
                                : t('pages.inbounds.emptyTitle')}
                            subtitle={hasInboundFacetFilter
                                ? (locale === 'en-US' ? 'Try adjusting or clearing the current search and filter criteria.' : '调整或清空当前搜索与筛选条件后查看全部规则。')
                                : t('pages.inbounds.emptySubtitle')}
                            action={hasInboundFacetFilter ? (
                                <button type="button" className="btn btn-secondary" onClick={clearInboundFilters}>
                                    {locale === 'en-US' ? 'Clear filters' : '清空筛选'}
                                </button>
                            ) : canMutate ? (
                                <button type="button" className="btn btn-primary" onClick={handleAdd}>
                                    <HiOutlinePlusCircle /> {t('pages.inbounds.addAction')}
                                </button>
                            ) : undefined}
                        />
                    </div>
                ) : (
                    <div className="table-container" role="region" aria-label={t('comp.common.dataTable')} tabIndex={0}>
                        <table className="table inbounds-table">
                            <thead>
                                <tr>
                                    {canMutate && (
                                        <th className="cell-checkbox">
                                            <input name="inboundsInboundsSelectAllRows"
                                                type="checkbox"
                                                aria-label={t('pages.inbounds.selectAllRows')}
                                                checked={filteredInbounds.length > 0 && selectedVisibleCount === filteredInbounds.length}
                                                onChange={toggleSelectAll}
                                                className="cursor-pointer"
                                            />
                                        </th>
                                    )}
                                    <th className="inbounds-expand-col" aria-hidden="true" />
                                    <th className={`inbounds-sequence-col${filterServerId === 'all' ? ' is-compact' : ''}`}>{t('pages.inbounds.cols.sequence')}</th>
                                    {filterServerId === 'all' && (
                                        <th className="inbounds-node-col">{t('pages.inbounds.cols.node')}</th>
                                    )}
                                    <th className="inbounds-remark-col">{t('pages.inbounds.cols.remark')}</th>
                                    <th className="table-cell-center inbounds-protocol-col">{t('pages.inbounds.cols.protocol')}</th>
                                    <th className="table-cell-right inbounds-port-col">{t('pages.inbounds.cols.listenPort')}</th>
                                    <th className="table-cell-center inbounds-users-col">{t('pages.inbounds.cols.users')}</th>
                                    <th className="table-cell-right inbounds-traffic-col">{t('pages.inbounds.cols.traffic')}</th>
                                    <th className="table-cell-center inbounds-status-col">{t('pages.inbounds.cols.status')}</th>
                                    {canMutate && <th className="table-cell-actions inbounds-actions-col">{t('pages.inbounds.cols.actions')}</th>}
                                </tr>
                            </thead>
                            <tbody>
                                {filteredInbounds.map((ib, index) => {
                                    const clients = parseClients(ib);
                                    const isExpanded = expandedId === ib.uiKey;
                                    const isSelected = selectedKeys.has(ib.uiKey);
                                    const canAdjustOrder = canMutate && filterServerId !== 'all';
                                    const isFirstInServerGroup = filterServerId !== 'all' || index === 0 || filteredInbounds[index - 1]?.serverId !== ib.serverId;
                                    const serverGroupIndex = visibleServerIndexMap.get(String(ib.serverId || '').trim()) ?? 0;
                                    const canMoveServerUp = filterServerId === 'all' && isFirstInServerGroup && serverGroupIndex > 0 && !savingOrderServerId;
                                    const canMoveServerDown = filterServerId === 'all' && isFirstInServerGroup && serverGroupIndex < visibleServerIds.length - 1 && !savingOrderServerId;
                                    const isSavingOrder = savingOrderServerId === ib.serverId;
                                    const canMoveUp = canAdjustOrder && index > 0 && !isSavingOrder;
                                    const canMoveDown = canAdjustOrder && index < filteredInbounds.length - 1 && !isSavingOrder;
                                    const inboundLabel = `${ib.remark || ib.protocol}:${ib.port}`;
                                    const sequenceValue = inboundOrderDrafts[ib.uiKey] ?? String(index + 1);
                                    const selectableClientKeys = clients
                                        .map((client) => buildInboundClientSelectionKey(ib.serverId, ib.id, getClientIdentifier(client, ib.protocol)))
                                        .filter(Boolean);
                                    const selectedClientCount = selectableClientKeys.filter((key) => selectedClientKeys.has(key)).length;
                                    const allInboundClientsSelected = selectableClientKeys.length > 0 && selectedClientCount === selectableClientKeys.length;
                                    const showNodeMoveControls = canMutate && filterServerId === 'all' && isFirstInServerGroup;
                                    const renderNodeMoveControls = (layout = 'row') => (
                                        <div className={`inbounds-node-order-actions${layout === 'column' ? ' is-inline' : ''}`}>
                                            <div
                                                className={`inbounds-sequence-actions${layout === 'column' ? ' is-vertical' : ''}`}
                                                aria-label={t('comp.inbounds.adjustNodeOrder', { name: ib.serverName })}
                                            >
                                                <button
                                                    type="button"
                                                    className="inbounds-sequence-btn"
                                                    aria-label={t('comp.inbounds.moveNodeUp', { name: ib.serverName })}
                                                    disabled={!canMoveServerUp}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        handleMoveServerGroup(ib.serverId, serverGroupIndex - 1);
                                                    }}
                                                >
                                                    <HiOutlineChevronUp />
                                                </button>
                                                <button
                                                    type="button"
                                                    className="inbounds-sequence-btn"
                                                    aria-label={t('comp.inbounds.moveNodeDown', { name: ib.serverName })}
                                                    disabled={!canMoveServerDown}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        handleMoveServerGroup(ib.serverId, serverGroupIndex + 1);
                                                    }}
                                                >
                                                    <HiOutlineChevronDown />
                                                </button>
                                            </div>
                                        </div>
                                    );
                                    const isHiddenFromUsers = ib.hiddenFromUsers === true || ib.excludeFromSub === true;
                                    return (
                                        <React.Fragment key={ib.uiKey}>
                                            <tr
                                                className={`cursor-pointer transition-colors inbounds-row${isSelected ? ' inbounds-row-selected' : ''}${isHiddenFromUsers ? ' inbounds-row-hidden' : ''}`}
                                                onClick={() => setExpandedId(isExpanded ? null : ib.uiKey)}
                                            >
                                                {canMutate && (
                                                    <td data-label="" onClick={e => e.stopPropagation()} className="text-center mobile-checkbox-cell">
                                                        <input name={`inboundsField2-${index}`}
                                                            type="checkbox"
                                                            aria-label={t('pages.inbounds.selectInboundRow', { name: ib.remark || ib.port || ib.id })}
                                                            checked={isSelected}
                                                            onChange={() => toggleSelect(ib.uiKey)}
                                                            className="cursor-pointer"
                                                        />
                                                    </td>
                                                )}
                                                <td
                                                    className="inbounds-expand-cell"
                                                    data-label=""
                                                    aria-hidden={showNodeMoveControls && !isCompactLayout ? undefined : 'true'}
                                                >
                                                    <div className="inbounds-expand-stack">
                                                        <span className={`inbounds-expand-indicator transition-transform duration-200${isExpanded ? ' rotate-90' : ''}`}>
                                                            <HiChevronRight />
                                                        </span>
                                                        {showNodeMoveControls && !isCompactLayout && renderNodeMoveControls('column')}
                                                    </div>
                                                </td>
                                                <td
                                                    data-label={t('pages.inbounds.cols.sequence')}
                                                    onClick={(e) => e.stopPropagation()}
                                                    className={`inbounds-sequence-cell-td${filterServerId === 'all' ? ' is-compact' : ''}`}
                                                >
                                                    <div className="inbounds-sequence-cell">
                                                        {canAdjustOrder ? (
                                                            <input name={`inboundsField3-${index}`}
                                                                type="number"
                                                                min="1"
                                                                inputMode="numeric"
                                                                aria-label={t('comp.inbounds.setInboundOrder', { name: inboundLabel })}
                                                                className="form-input form-input-sm cell-mono inbound-order-input"
                                                                value={sequenceValue}
                                                                disabled={isSavingOrder}
                                                                onChange={(event) => handleInboundOrderDraftChange(ib.uiKey, event.target.value)}
                                                                onBlur={() => handleInboundOrderCommit(ib)}
                                                                onKeyDown={(event) => {
                                                                    if (event.key === 'Enter') {
                                                                        if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                                                                        event.preventDefault();
                                                                        handleInboundOrderCommit(ib);
                                                                    }
                                                                    if (event.key === 'Escape') {
                                                                        event.preventDefault();
                                                                        setInboundOrderDrafts((prev) => {
                                                                            const next = { ...prev };
                                                                            delete next[ib.uiKey];
                                                                            return next;
                                                                        });
                                                                    }
                                                                }}
                                                            />
                                                        ) : (
                                                            <span className="cell-mono inbounds-sequence-number">{index + 1}</span>
                                                        )}
                                                        {canAdjustOrder && (
                                                            <div className="inbounds-sequence-actions" aria-label={t('comp.inbounds.adjustInboundOrder', { name: inboundLabel })}>
                                                                <button
                                                                    type="button"
                                                                    className="inbounds-sequence-btn"
                                                                    aria-label={t('comp.inbounds.moveInboundUp', { name: inboundLabel })}
                                                                    disabled={!canMoveUp}
                                                                    onClick={(event) => {
                                                                        event.stopPropagation();
                                                                        handleMoveInbound(ib, index - 1);
                                                                    }}
                                                                >
                                                                    <HiOutlineChevronUp />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className="inbounds-sequence-btn"
                                                                    aria-label={t('comp.inbounds.moveInboundDown', { name: inboundLabel })}
                                                                    disabled={!canMoveDown}
                                                                    onClick={(event) => {
                                                                        event.stopPropagation();
                                                                        handleMoveInbound(ib, index + 1);
                                                                    }}
                                                                >
                                                                    <HiOutlineChevronDown />
                                                                </button>
                                                            </div>
                                                        )}
                                                    </div>
                                                </td>
                                                {filterServerId === 'all' && (
                                                    <td data-label={t('pages.inbounds.cols.node')} onClick={(event) => event.stopPropagation()} className="inbounds-node-cell">
                                                        <div className="inbounds-node-cell-inner">
                                                            <span className="badge badge-neutral inbounds-node-badge">
                                                                <HiOutlineServer size={10} />
                                                                <CountryFlag
                                                                    flag={resolveServerFlag(serverById.get(String(ib.serverId || '').trim()) || { name: ib.serverName })}
                                                                    label={ib.serverName}
                                                                />
                                                                <span className="inbounds-node-name" title={ib.serverName}>{ib.serverName}</span>
                                                            </span>
                                                            {showNodeMoveControls && isCompactLayout && renderNodeMoveControls('row')}
                                                        </div>
                                                    </td>
                                                )}
                                                <td
                                                    data-label={t('pages.inbounds.cols.remark')}
                                                    className="inbounds-remark-cell"
                                                    onClick={editingRemarkKey === ib.uiKey ? (e) => e.stopPropagation() : undefined}
                                                >
                                                    {(() => {
                                                        const panelRemark = String(ib.panelRemark ?? '').trim();
                                                        const customRemark = String(ib.nmsRemark ?? (ib.hasCustomRemark ? ib.remark : '')).trim();
                                                        const hasDifferentPanelRemark = Boolean(ib.hasCustomRemark) && customRemark !== panelRemark;
                                                        const remarkTooltip = hasDifferentPanelRemark
                                                            ? t('comp.inbounds.remarkCustomTooltip', {
                                                                remark: ib.remark || customRemark,
                                                                panelRemark: panelRemark || '—',
                                                            })
                                                            : undefined;
                                                        const isSavingThisRemark = savingRemarkKey === ib.uiKey;
                                                        if (editingRemarkKey === ib.uiKey) {
                                                            return (
                                                                <div className="inbounds-remark-editor" onClick={(e) => e.stopPropagation()}>
                                                                    <input
                                                                        name={`inboundRemark-${index}`}
                                                                        type="text"
                                                                        maxLength={120}
                                                                        autoFocus
                                                                        disabled={isSavingThisRemark}
                                                                        aria-label={t('comp.inbounds.editLocalRemarkAria', { name: inboundLabel })}
                                                                        placeholder={t('comp.inbounds.remarkPlaceholder')}
                                                                        className="form-input form-input-sm inbounds-remark-inline-input"
                                                                        value={remarkDraft}
                                                                        onChange={(e) => setRemarkDraft(e.target.value)}
                                                                        onKeyDown={(event) => {
                                                                            if (event.key === 'Enter') {
                                                                                if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                                                                                event.preventDefault();
                                                                                commitEditingRemark(ib);
                                                                            }
                                                                            if (event.key === 'Escape') {
                                                                                event.preventDefault();
                                                                                cancelEditingRemark();
                                                                            }
                                                                        }}
                                                                    />
                                                                    <button
                                                                        type="button"
                                                                        className="inbounds-remark-inline-btn is-save"
                                                                        aria-label={t('comp.inbounds.saveLocalRemarkAria')}
                                                                        title={t('comp.inbounds.saveLocalRemarkAria')}
                                                                        disabled={isSavingThisRemark}
                                                                        onClick={() => commitEditingRemark(ib)}
                                                                    >
                                                                        <HiOutlineCheck aria-hidden="true" />
                                                                    </button>
                                                                    {ib.hasCustomRemark && (
                                                                        <button
                                                                            type="button"
                                                                            className="inbounds-remark-inline-btn"
                                                                            aria-label={t('comp.inbounds.remarkResetToPanel')}
                                                                            title={t('comp.inbounds.remarkResetToPanel')}
                                                                            disabled={isSavingThisRemark}
                                                                            onClick={() => commitEditingRemark(ib, '')}
                                                                        >
                                                                            <HiOutlineArrowPath aria-hidden="true" />
                                                                        </button>
                                                                    )}
                                                                    <button
                                                                        type="button"
                                                                        className="inbounds-remark-inline-btn"
                                                                        aria-label={t('comp.inbounds.cancelLocalRemarkAria')}
                                                                        title={t('comp.inbounds.cancelLocalRemarkAria')}
                                                                        disabled={isSavingThisRemark}
                                                                        onClick={cancelEditingRemark}
                                                                    >
                                                                        <HiOutlineXMark aria-hidden="true" />
                                                                    </button>
                                                                </div>
                                                            );
                                                        }
                                                        return (
                                                            <div className="inbounds-remark-display">
                                                                <InboundRemarkPill
                                                                    remark={ib.remark}
                                                                    protocol={ib.protocol}
                                                                    flag={resolveNodeFlag(ib.remark, serverById.get(String(ib.serverId || '').trim()) || { name: ib.serverName })}
                                                                    title={remarkTooltip}
                                                                />
                                                                {hasDifferentPanelRemark && (
                                                                    <span className="inbounds-remark-origin-tag" title={remarkTooltip}>
                                                                        {t('comp.inbounds.remarkBadgeLabel')}
                                                                    </span>
                                                                )}
                                                                {canMutate && (
                                                                    <button
                                                                        type="button"
                                                                        className="inbounds-remark-edit-btn"
                                                                        aria-label={t('comp.inbounds.editLocalRemarkAria', { name: inboundLabel })}
                                                                        title={t('comp.inbounds.editLocalRemarkTitle')}
                                                                        onClick={(e) => {
                                                                            e.stopPropagation();
                                                                            startEditingRemark(ib);
                                                                        }}
                                                                    >
                                                                        <HiOutlinePencilSquare aria-hidden="true" />
                                                                    </button>
                                                                )}
                                                            </div>
                                                        );
                                                    })()}
                                                    {isCondensedLayout ? <div className="inbounds-condensed-summary">
                                                        <span className="badge badge-info" title={t('pages.inbounds.cols.protocol')}>{ib.protocol}</span>
                                                        <span className="inbounds-condensed-meta cell-mono" title={t('pages.inbounds.cols.listenPort')}>
                                                            {ib.listen || '*'}:{ib.port}
                                                        </span>
                                                        <span className="inbounds-condensed-meta" title={t('pages.inbounds.cols.users')}>
                                                            {t('pages.inbounds.cols.users')}: <span className="cell-mono">{clients.length}</span>
                                                        </span>
                                                        <span className="inbounds-condensed-traffic" title={t('pages.inbounds.cols.traffic')}>
                                                            <span className="text-success">↑{formatBytes(ib.trafficUp)}</span>
                                                            <span className="text-info">↓{formatBytes(ib.trafficDown)}</span>
                                                        </span>
                                                    </div> : null}
                                                </td>
                                                <td data-label={t('pages.inbounds.cols.protocol')} className="table-cell-center whitespace-nowrap inbounds-protocol-cell"><span className="badge badge-info" title={ib.protocol}>{ib.protocol}</span></td>
                                                <td data-label={t('pages.inbounds.cols.listenPort')} className="table-cell-right cell-mono text-sm whitespace-nowrap inbounds-port-cell">{ib.listen || '*'}:{ib.port}</td>
                                                <td data-label={t('pages.inbounds.cols.users')} className="table-cell-center inbounds-users-cell">
                                                    <span className="cell-mono inbounds-user-count" title={t('pages.inbounds.toolbar.summary', { count: clients.length })}>
                                                        {clients.length}
                                                    </span>
                                                </td>
                                                <td data-label={t('pages.inbounds.cols.traffic')} className="table-cell-right text-sm inbounds-traffic-cell">
                                                    <div className="inbounds-traffic-stack">
                                                        <span className="text-success">↑{formatBytes(ib.trafficUp)}</span>
                                                        <span className="text-info">↓{formatBytes(ib.trafficDown)}</span>
                                                    </div>
                                                </td>
                                                <td data-label={t('pages.inbounds.cols.status')} className="table-cell-center inbounds-status-cell-wrap">
                                                    <div className="inbounds-status-cell">
                                                        {ib.enable && ib.hasOnlineUsers ? (
                                                            <span
                                                                className="inbounds-online-indicator"
                                                                title={t('comp.inbounds.onlineUsersTitle', { users: ib.onlineUserCount || 0, sessions: ib.onlineSessionCount || 0 })}
                                                            >
                                                                <span className="inbounds-online-dot-shell" aria-hidden="true">
                                                                    <span className="inbounds-online-dot-ping" />
                                                                    <span className="inbounds-online-dot" />
                                                                </span>
                                                                {t('comp.users.online')}
                                                            </span>
                                                        ) : (
                                                            <span className={`badge ${ib.enable ? 'badge-success' : 'badge-danger'}`}>
                                                                {ib.enable ? t('comp.common.enabled') : t('comp.common.disabled')}
                                                            </span>
                                                        )}
                                                        {isHiddenFromUsers && (
                                                            <span
                                                                className="badge badge-warning inbounds-hidden-badge"
                                                                title={t('comp.inbounds.hiddenFromUsersTitle')}
                                                            >
                                                                <HiOutlineEyeSlash size={11} aria-hidden="true" />
                                                                {t('comp.inbounds.hiddenFromUsers')}
                                                            </span>
                                                        )}
                                                    </div>
                                                </td>
                                                {canMutate && (
                                                    <td data-label={t('pages.inbounds.cols.actions')} className="table-cell-actions inbounds-actions-cell" onClick={(e) => e.stopPropagation()}>
                                                        <div className="flex gap-2 items-center inbounds-row-actions">
                                                            <button
                                                                type="button"
                                                                className="btn btn-secondary btn-sm btn-icon table-action-btn inbounds-action-btn"
                                                                title={t('comp.common.edit')}
                                                                aria-label={t('comp.common.edit')}
                                                                onClick={() => handleEdit(ib)}
                                                            >
                                                                <HiOutlinePencilSquare />
                                                                <span className="inbounds-action-mobile-label">{t('comp.common.edit')}</span>
                                                            </button>
                                                            <ActionsDropdown
                                                                actions={[
                                                                    {
                                                                        label: deepCopy.addClient,
                                                                        icon: HiOutlinePlusCircle,
                                                                        onClick: () => {
                                                                            setClientTargets([ib]);
                                                                            setIsClientModalOpen(true);
                                                                        },
                                                                    },
                                                                    {
                                                                        label: t('comp.inbounds.editLocalRemarkAction'),
                                                                        icon: HiOutlineTag,
                                                                        onClick: () => startEditingRemark(ib),
                                                                    },
                                                                    {
                                                                        label: ib.hiddenFromUsers === true
                                                                            ? t('comp.inbounds.showToUsersAction')
                                                                            : t('comp.inbounds.hideFromUsersAction'),
                                                                        icon: ib.hiddenFromUsers === true ? HiOutlineEye : HiOutlineEyeSlash,
                                                                        onClick: () => handleToggleInboundVisibility(ib),
                                                                        disabled: savingVisibilityKey === ib.uiKey,
                                                                    },
                                                                    {
                                                                        label: ib.enable ? t('comp.common.disable') : t('comp.common.enable'),
                                                                        icon: ib.enable ? HiOutlineXMark : HiOutlineCheck,
                                                                        onClick: () => handleToggleInboundEnabled(ib),
                                                                    },
                                                                    {
                                                                        label: t('comp.inbounds.cleanupDepletedTitle'),
                                                                        icon: HiOutlineArrowPath,
                                                                        onClick: () => handleCleanupDepletedClients(ib),
                                                                    },
                                                                    {
                                                                        label: t('comp.common.delete'),
                                                                        icon: HiOutlineTrash,
                                                                        onClick: () => handleDelete(ib),
                                                                        isDanger: true,
                                                                    }
                                                                ]}
                                                            />
                                                        </div>
                                                    </td>
                                                )}
                                            </tr>
                                            {isExpanded && clients.length > 0 && (
                                                <tr>
                                                    <td colSpan={tableColSpan} className="p-0 bg-surface-subtle inbounds-clients-cell">
                                                        <div className="p-4 inbounds-clients-panel">
                                                            <div className="inbounds-clients-toolbar">
                                                                <div className="text-xs font-bold text-muted inbounds-clients-label">
                                                                    {locale === 'en-US' ? `Users (${clients.length})` : `用户列表（${clients.length}）`}
                                                                </div>
                                                                {canMutate && selectedClientCount > 0 && (
                                                                    <div className="inbounds-clients-selection-bar">
                                                                        <span className="text-xs font-semibold text-primary">{deepCopy.selectedUsersCount ? deepCopy.selectedUsersCount.replace('{count}', String(selectedClientCount)) : (locale === 'en-US' ? `Selected ${selectedClientCount} users` : `已选 ${selectedClientCount} 位用户`)}</span>
                                                                        <button
                                                                            type="button"
                                                                            className="btn btn-danger btn-sm"
                                                                            onClick={(e) => {
                                                                                e.stopPropagation();
                                                                                handleBulkDeleteInboundClients(ib, clients);
                                                                            }}
                                                                        >
                                                                            <HiOutlineTrash /> {deepCopy.bulkDelete || (locale === 'en-US' ? 'Batch Delete' : '批量删除')}
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            className="btn btn-secondary btn-sm"
                                                                            onClick={(e) => {
                                                                                e.stopPropagation();
                                                                                openClientAdjustModal(ib, clients);
                                                                            }}
                                                                        >
                                                                            <HiOutlineCalendarDays /> {deepCopy.batchAdjust || (locale === 'en-US' ? 'Adjust Expiry/Traffic' : '调整到期/流量')}
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            className="btn btn-secondary btn-sm"
                                                                            onClick={(e) => {
                                                                                e.stopPropagation();
                                                                                clearInboundClientSelection(ib, clients);
                                                                            }}
                                                                        >
                                                                            {t('comp.common.deselectAll')}
                                                                        </button>
                                                                    </div>
                                                                )}
                                                            </div>
                                                            {isCompactLayout ? renderMobileClientCards(ib, clients) : (
                                                            <div className="table-container" role="region" aria-label={t('comp.common.dataTable')} tabIndex={0}>
                                                                <table className="table w-full text-xs inbounds-clients-table">
                                                                <thead>
                                                                    <tr>
                                                                        {canMutate && (
                                                                            <th className="cell-checkbox">
                                                                                <input name={`inboundsInboundsSelectAllClients-${index}`}
                                                                                    type="checkbox"
                                                                                    aria-label={t('pages.inbounds.selectAllClients')}
                                                                                    checked={allInboundClientsSelected}
                                                                                    onChange={() => toggleSelectAllInboundClients(ib, clients)}
                                                                                    className="cursor-pointer"
                                                                                />
                                                                            </th>
                                                                        )}
                                                                        <th className="inbounds-clients-col-email">{deepCopy.user}</th>
                                                                        <th className="inbounds-clients-col-id">{deepCopy.maskedCredential}</th>
                                                                        <th className="inbounds-clients-col-usage">{deepCopy.usedTraffic}</th>
                                                                        <th className="table-cell-right inbounds-clients-col-total">{deepCopy.total}</th>
                                                                        <th className="table-cell-right inbounds-clients-col-ip">{deepCopy.ipLimit}</th>
                                                                        <th className="table-cell-right inbounds-clients-col-traffic">{deepCopy.traffic}</th>
                                                                        <th className="table-cell-center inbounds-clients-col-expiry">{deepCopy.expiry}</th>
                                                                        <th className="table-cell-center inbounds-clients-col-status">{deepCopy.status}</th>
                                                                        {canMutate && <th className="table-cell-actions inbounds-clients-col-actions">{deepCopy.actions}</th>}
                                                                    </tr>
                                                                </thead>
                                                                <tbody>
                                                                    {clients.map((cl, idx) => {
                                                                        const usedBytes = resolveClientUsed(cl);
                                                                        const totalBytes = resolveClientQuota(cl);
                                                                        const usagePercent = resolveUsagePercent(usedBytes, totalBytes);
                                                                        const usageTone = resolveUsageTone(usagePercent);
                                                                        const remainingBytes = totalBytes > 0
                                                                            ? Math.max(0, totalBytes - usedBytes)
                                                                            : 0;
                                                                        const clientIdentifier = String(getClientIdentifier(cl, ib.protocol) || '').trim();
                                                                        const hasOverride = overrideKeySet.has(buildOverrideKey(ib.serverId, ib.id, clientIdentifier));
                                                                        const rowActionKey = buildClientActionKey(ib.serverId, ib.id, clientIdentifier);
                                                                        const isActioning = clientActionKey === rowActionKey;
                                                                        const rawCredential = cl.id || cl.password || '';
                                                                        const maskedCredential = maskSensitiveValue(rawCredential);
                                                                        const toggleLabel = cl.enable !== false ? t('comp.common.disable') : t('comp.common.enable');
                                                                        const toggleTitle = cl.enable !== false ? t('comp.inbounds.disableUser') : t('comp.inbounds.enableUser');
                                                                        const selectionKey = buildInboundClientSelectionKey(ib.serverId, ib.id, clientIdentifier);
                                                                        const isClientSelected = Boolean(selectionKey) && selectedClientKeys.has(selectionKey);
                                                                        return (
                                                                        <tr key={idx}>
                                                                            {canMutate && (
                                                                                <td data-label="" onClick={(e) => e.stopPropagation()} className="text-center mobile-checkbox-cell">
                                                                                    <input name={`inboundsField4-${idx}`}
                                                                                        type="checkbox"
                                                                                        aria-label={t('pages.inbounds.selectClient', { name: cl.email || clientIdentifier || idx + 1 })}
                                                                                        checked={isClientSelected}
                                                                                        onChange={() => toggleClientSelect(selectionKey)}
                                                                                        className="cursor-pointer"
                                                                                    />
                                                                                </td>
                                                                            )}
                                                                            <td data-label={deepCopy.user} className="inbounds-clients-col-email">
                                                                                <div className="inbounds-client-email-row">
                                                                                    <span>{cl.email || '—'}</span>
                                                                                    {hasOverride && (
                                                                                        <span className="badge badge-warning">{deepCopy.limited}</span>
                                                                                    )}
                                                                                </div>
                                                                            </td>
                                                                            <td data-label={deepCopy.maskedCredential} className="cell-mono inbounds-clients-col-id">
                                                                                <div className="inbounds-client-id-row">
                                                                                    <span className="inbounds-client-id-text">
                                                                                        {maskedCredential}
                                                                                    </span>
                                                                                    {rawCredential && (
                                                                                        <button
                                                                                            type="button"
                                                                                            className="btn btn-ghost btn-xs btn-icon"
                                                                                            title={deepCopy.copyCredential}
                                                                                            disabled={isActioning}
                                                                                            onClick={async (e) => {
                                                                                                e.stopPropagation();
                                                                                                const copied = await copyToClipboard(rawCredential);
                                                                                                if (copied) {
                                                                                                    toast.success(t('comp.inbounds.idCopied'));
                                                                                                } else {
                                                                                                    toast.error(t('comp.common.copyFailed'));
                                                                                                }
                                                                                            }}
                                                                                        >
                                                                                            <HiOutlineClipboard />
                                                                                        </button>
                                                                                    )}
                                                                                </div>
                                                                            </td>
                                                                            <td data-label={deepCopy.usedTraffic} className="inbounds-clients-col-usage">
                                                                                <div className="inbound-client-usage">
                                                                                    <div className="inbound-client-usage-head">
                                                                                        <span className="font-medium">{formatBytes(usedBytes)}</span>
                                                                                        <span className={`inbound-client-usage-badge ${usageTone}`}>
                                                                                            {usagePercent === null ? t('comp.common.unlimited') : `${usagePercent}%`}
                                                                                        </span>
                                                                                    </div>
                                                                                    <div className="inbound-client-usage-track">
                                                                                        <div
                                                                                            className={`inbound-client-usage-fill ${usageTone}`}
                                                                                            style={{ width: `${usagePercent === null ? 18 : usagePercent}%` }}
                                                                                        />
                                                                                    </div>
                                                                                    <div className="inbound-client-usage-meta">
                                                                                        {totalBytes > 0 ? t('comp.inbounds.remaining', { size: formatBytes(remainingBytes) }) : t('comp.inbounds.totalUnlimited')}
                                                                                    </div>
                                                                                </div>
                                                                            </td>
                                                                            <td data-label={deepCopy.total} className="table-cell-right cell-mono-right inbounds-clients-col-total">{totalBytes > 0 ? formatBytes(totalBytes) : '∞'}</td>
                                                                            <td data-label={deepCopy.ipLimit} className="table-cell-right cell-mono-right inbounds-clients-col-ip">{Number(cl.limitIp || 0) > 0 ? cl.limitIp : '∞'}</td>
                                                                            <td data-label={deepCopy.traffic} className="table-cell-right inbounds-clients-col-traffic">
                                                                                <div className="inbounds-client-traffic-stack">
                                                                                    <span className="text-success">↑{formatBytes(safeNumber(cl.up))}</span>
                                                                                    <span className="text-info">↓{formatBytes(safeNumber(cl.down))}</span>
                                                                                </div>
                                                                            </td>
                                                                            <td data-label={deepCopy.expiry} className="table-cell-center cell-mono inbounds-clients-col-expiry">{cl.expiryTime ? new Date(cl.expiryTime).toLocaleDateString() : t('comp.common.permanent')}</td>
                                                                            <td data-label={deepCopy.status} className="table-cell-center inbounds-clients-col-status">
                                                                                <div className="inbounds-client-status-stack">
                                                                                    <span className={`badge ${cl.enable !== false ? 'badge-success' : 'badge-danger'}`}>
                                                                                        {cl.enable !== false ? t('comp.common.enable') : t('comp.common.disable')}
                                                                                    </span>
                                                                                    <span
                                                                                        className={`inbounds-client-online-status ${cl.isOnline ? 'is-online' : 'is-offline'}`}
                                                                                        title={cl.isOnline ? (locale === 'en-US' ? `${cl.onlineSessionCount || 0} active session(s)` : `当前 ${cl.onlineSessionCount || 0} 个会话在线`) : (locale === 'en-US' ? 'No active sessions' : '当前无在线会话')}
                                                                                    >
                                                                                        <span className="inbounds-client-online-dot-shell" aria-hidden="true">
                                                                                            <span className="inbounds-client-online-dot-ping" />
                                                                                            <span className="inbounds-client-online-dot" />
                                                                                        </span>
                                                                                        {cl.isOnline ? t('comp.common.online') : t('comp.common.offline')}
                                                                                    </span>
                                                                                </div>
                                                                            </td>
                                                                            {canMutate && (
                                                                                <td data-label={deepCopy.actions} className="table-cell-actions inbounds-clients-col-actions">
                                                                                    <div className="inbounds-client-actions flex items-center gap-2">
                                                                                        <button
                                                                                            type="button"
                                                                                            className={`btn btn-secondary btn-sm inbounds-client-action-btn inbounds-client-limit-btn ${hasOverride ? 'is-active' : ''}`}
                                                                                            title={hasOverride ? deepCopy.limitSetTitle : deepCopy.limitUnsetTitle}
                                                                                            disabled={isActioning}
                                                                                            onClick={(e) => {
                                                                                                e.stopPropagation();
                                                                                                openEntitlementModal(ib, cl);
                                                                                            }}
                                                                                        >
                                                                                            {deepCopy.limit}
                                                                                        </button>
                                                                                        <ActionsDropdown
                                                                                            actions={[
                                                                                                {
                                                                                                    label: toggleLabel,
                                                                                                    title: toggleTitle,
                                                                                                    icon: cl.enable !== false ? HiOutlineXMark : HiOutlineCheck,
                                                                                                    onClick: () => handleToggleClientEnabled(ib, cl),
                                                                                                    disabled: isActioning,
                                                                                                },
                                                                                                {
                                                                                                    label: deepCopy.delete,
                                                                                                    icon: HiOutlineTrash,
                                                                                                    onClick: () => handleDeleteClient(ib, cl),
                                                                                                    isDanger: true,
                                                                                                    disabled: isActioning,
                                                                                                }
                                                                                            ]}
                                                                                        />
                                                                                    </div>
                                                                                </td>
                                                                            )}
                                                                        </tr>
                                                                    );
                                                                    })}
                                                                </tbody>
                                                            </table>
                                                            </div>
                                                            )}
                                                        </div>
                                                    </td>
                                                </tr>
                                            )}
                                        </React.Fragment>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}

                {canMutate && isModalOpen && (
                    <Suspense fallback={null}>
                        <InboundModal
                            isOpen={isModalOpen}
                            onClose={() => setIsModalOpen(false)}
                            editingInbound={editingInbound}
                            onSuccess={() => fetchAllInbounds({ force: true })}
                            servers={servers}
                            unhealthyServerIds={unhealthyServerIds}
                            onBatchResult={(title, data) => {
                                if (!data) return;
                                setBatchResultTitle(title);
                                setBatchResultData(data);
                            }}
                        />
                    </Suspense>
                )}

                {canMutate && isClientModalOpen && (
                    <Suspense fallback={null}>
                        <ClientModal
                            isOpen={isClientModalOpen}
                            onClose={() => setIsClientModalOpen(false)}
                            targets={clientTargets}
                            onSuccess={() => fetchAllInbounds({ force: true })}
                            onBatchResult={(title, data) => {
                                if (!data) return;
                                setBatchResultTitle(title || t('comp.inbounds.batchUserResult'));
                                setBatchResultData(data);
                            }}
                        />
                    </Suspense>
                )}

                {canMutate && selectedVisibleCount > 0 && (
                    <div className="mobile-batch-bar">
                        <div className="batch-count">{t('comp.inbounds.selectedCount', { count: selectedVisibleCount })}</div>
                        <button type="button" className={bulkToggleClassName} onClick={() => handleBulkSetEnable(bulkToggleEnable)}>
                            {bulkToggleIcon}
                            {bulkToggleLabel}
                        </button>
                        <button type="button" className="btn btn-danger btn-sm" onClick={handleBulkDelete}><HiOutlineTrash /> {deepCopy.delete}</button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={handleBulkReset}><HiOutlineArrowPath /> {deepCopy.reset}</button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={handleBulkSyncExistingUsers}><HiOutlineArrowPath /> {t('comp.inbounds.syncExistingUsersButton')}</button>
                    </div>
                )}

                {batchResultData && (
                    <Suspense fallback={null}>
                        <BatchResultModal
                            isOpen={!!batchResultData}
                            onClose={() => setBatchResultData(null)}
                            title={batchResultTitle}
                            data={batchResultData}
                        />
                    </Suspense>
                )}

                {canMutate && clientAdjustOpen && clientAdjustTarget && (
                    <ModalShell isOpen={clientAdjustOpen} onClose={closeClientAdjustModal}>
                        <div className="modal modal-md" onClick={(e) => e.stopPropagation()}>
                            <div className="modal-header">
                                <h3 className="modal-title">{deepCopy.batchAdjust}</h3>
                                <button type="button" className="modal-close" onClick={closeClientAdjustModal} aria-label={t('comp.common.close')} title={t('comp.common.close')}>
                                    <HiOutlineXMark />
                                </button>
                            </div>
                            <form onSubmit={submitClientAdjust}>
                                <div className="modal-body">
                                    <div className="mb-4 p-3 rounded bg-surface-soft border border-stroke-soft text-sm">
                                        <div>{deepCopy.node}: <strong>{clientAdjustTarget.inbound.serverName}</strong></div>
                                        <div>{deepCopy.inbound}: <strong>{clientAdjustTarget.inbound.remark || clientAdjustTarget.inbound.protocol}</strong></div>
                                        <div>{deepCopy.selectedUsers}: <strong>{clientAdjustTarget.clients.length}</strong></div>
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="inbounds-expiry-delta" className="form-label">{deepCopy.expiryDelta}</label>
                                        <input id="inbounds-expiry-delta" name="inboundsExpiryDelta"
                                            type="number"
                                            className="form-input"
                                            step="1"
                                            value={clientAdjustDays}
                                            onChange={(e) => setClientAdjustDays(e.target.value)}
                                            placeholder={deepCopy.expiryPlaceholder}
                                        />
                                        <p className="text-xs text-muted mt-1">{deepCopy.expiryHint}</p>
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="inbounds-traffic-delta" className="form-label">{deepCopy.trafficDelta}</label>
                                        <div className="flex items-center gap-2">
                                            <input id="inbounds-traffic-delta" name="inboundsTrafficDelta"
                                                type="number"
                                                className="form-input"
                                                step="0.5"
                                                value={clientAdjustTrafficGb}
                                                onChange={(e) => setClientAdjustTrafficGb(e.target.value)}
                                                placeholder={deepCopy.trafficPlaceholder}
                                            />
                                            <span className="text-sm text-muted">GB</span>
                                        </div>
                                        <p className="text-xs text-muted mt-1">{deepCopy.trafficHint}</p>
                                    </div>
                                </div>
                                <div className="modal-footer">
                                    <button type="button" className="btn btn-secondary" onClick={closeClientAdjustModal}>{t('comp.common.cancel')}</button>
                                    <button type="submit" className="btn btn-primary" disabled={clientAdjustSaving}>
                                        {clientAdjustSaving ? <span className="spinner" /> : <><HiOutlineCheck /> {deepCopy.execute}</>}
                                    </button>
                                </div>
                            </form>
                        </div>
                    </ModalShell>
                )}

                {canMutate && entitlementOpen && entitlementTarget && (
                    <ModalShell isOpen={entitlementOpen} onClose={closeEntitlementModal}>
                        <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
                            <div className="modal-header">
                                <h3 className="modal-title">{deepCopy.individualLimit}</h3>
                                <button type="button" className="modal-close" onClick={closeEntitlementModal} aria-label={t('comp.common.close')} title={t('comp.common.close')}>
                                    <HiOutlineXMark />
                                </button>
                            </div>
                            <form onSubmit={submitEntitlementOverride}>
                                <div className="modal-body">
                                    <div className="mb-4 p-3 rounded bg-surface-soft border border-stroke-soft text-sm">
                                        <div>{deepCopy.node}: <strong>{entitlementTarget.inbound.serverName}</strong></div>
                                        <div>{deepCopy.inbound}: <strong>{entitlementTarget.inbound.remark || entitlementTarget.inbound.protocol}</strong></div>
                                        <div>{deepCopy.user}: <strong>{entitlementTarget.client.email || entitlementTarget.clientIdentifier || '—'}</strong></div>
                                    </div>
                                    <div className="grid-auto-280-tight">
                                        <div className="form-group mb-0">
                                            <label htmlFor="inbounds-users-provision-expiry-label" className="form-label">{t('comp.users.provisionExpiryLabel')}</label>
                                            <input id="inbounds-users-provision-expiry-label" name="inboundsUsersProvisionExpiryLabel"
                                                type="datetime-local"
                                                className="form-input"
                                                value={entitlementExpiryDate}
                                                onChange={(e) => setEntitlementExpiryDate(e.target.value)}
                                            />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionExpiryHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="inbounds-users-provision-ip-limit-label" className="form-label">{t('comp.users.provisionIpLimitLabel')}</label>
                                            <input id="inbounds-users-provision-ip-limit-label" name="inboundsUsersProvisionIpLimitLabel"
                                                type="number"
                                                className="form-input"
                                                min={0}
                                                value={entitlementLimitIp}
                                                onChange={(e) => setEntitlementLimitIp(e.target.value)}
                                            />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionIpLimitHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="inbounds-users-provision-traffic-limit-label" className="form-label">{t('comp.users.provisionTrafficLimitLabel')}</label>
                                            <div className="flex items-center gap-2">
                                                <input id="inbounds-users-provision-traffic-limit-label" name="inboundsUsersProvisionTrafficLimitLabel"
                                                    type="number"
                                                    className="form-input"
                                                    min={0}
                                                    step="0.5"
                                                    value={entitlementTrafficLimitGb}
                                                    onChange={(e) => setEntitlementTrafficLimitGb(e.target.value)}
                                                />
                                                <span className="text-sm text-muted">GB</span>
                                            </div>
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionTrafficLimitHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="inbounds-users-provision-reset-label" className="form-label">{t('comp.users.provisionResetLabel')}</label>
                                            <input id="inbounds-users-provision-reset-label" name="inboundsUsersProvisionResetLabel"
                                                type="number"
                                                className="form-input"
                                                min={0}
                                                value={entitlementReset}
                                                onChange={(e) => setEntitlementReset(e.target.value)}
                                            />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionResetHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="inbounds-users-provision-speed-limit-up-label" className="form-label">{t('comp.users.provisionSpeedLimitUpLabel')}</label>
                                            <input id="inbounds-users-provision-speed-limit-up-label" name="inboundsUsersProvisionSpeedLimitUpLabel"
                                                type="number"
                                                className="form-input"
                                                min={0}
                                                value={entitlementSpeedLimitUp}
                                                onChange={(e) => setEntitlementSpeedLimitUp(e.target.value)}
                                            />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionSpeedLimitUpHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="inbounds-users-provision-speed-limit-down-label" className="form-label">{t('comp.users.provisionSpeedLimitDownLabel')}</label>
                                            <input id="inbounds-users-provision-speed-limit-down-label" name="inboundsUsersProvisionSpeedLimitDownLabel"
                                                type="number"
                                                className="form-input"
                                                min={0}
                                                value={entitlementSpeedLimitDown}
                                                onChange={(e) => setEntitlementSpeedLimitDown(e.target.value)}
                                            />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionSpeedLimitDownHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="inbounds-users-provision-tg-id-label" className="form-label">{t('comp.users.provisionTgIdLabel')}</label>
                                            <input id="inbounds-users-provision-tg-id-label" name="inboundsUsersProvisionTgIdLabel"
                                                type="number"
                                                className="form-input"
                                                min={0}
                                                value={entitlementTgId}
                                                onChange={(e) => setEntitlementTgId(e.target.value)}
                                            />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionTgIdHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="inbounds-users-provision-group-label" className="form-label">{t('comp.users.provisionGroupLabel')}</label>
                                            <input id="inbounds-users-provision-group-label" name="inboundsUsersProvisionGroupLabel"
                                                type="text"
                                                className="form-input"
                                                value={entitlementGroup}
                                                onChange={(e) => setEntitlementGroup(e.target.value)}
                                                placeholder={locale === 'en-US' ? 'e.g. VipGroup' : '例如：VipGroup'}
                                            />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionGroupHint')}</p>
                                        </div>
                                    </div>
                                    <div className="form-group mt-4">
                                        <label htmlFor="inbounds-users-provision-comment-label" className="form-label">{t('comp.users.provisionCommentLabel')}</label>
                                        <input id="inbounds-users-provision-comment-label" name="inboundsUsersProvisionCommentLabel"
                                            type="text"
                                            className="form-input"
                                            value={entitlementComment}
                                            onChange={(e) => setEntitlementComment(e.target.value)}
                                            placeholder={locale === 'en-US' ? 'e.g. My private note' : '例如：内部备注'}
                                        />
                                        <p className="text-xs text-muted mt-1">{t('comp.users.provisionCommentHint')}</p>
                                    </div>
                                </div>
                                <div className="modal-footer">
                                    <button type="button" className="btn btn-secondary" onClick={closeEntitlementModal}>{t('comp.common.cancel')}</button>
                                    <button type="button" className="btn btn-secondary" onClick={restoreEntitlementPolicy} disabled={entitlementSaving}>
                                        {entitlementSaving ? <span className="spinner" /> : deepCopy.restorePolicy}
                                    </button>
                                    <button type="submit" className="btn btn-primary" disabled={entitlementSaving}>
                                        {entitlementSaving ? <span className="spinner" /> : <><HiOutlineCheck /> {deepCopy.saveLimit}</>}
                                    </button>
                                </div>
                            </form>
                        </div>
                    </ModalShell>
                )}
            </div >
        </>
    );
}
