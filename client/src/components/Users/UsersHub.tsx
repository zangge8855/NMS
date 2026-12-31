import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useOptionalAuth } from '../../contexts/AuthContext';
import { useServer } from '../../contexts/ServerContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import {
    canManageStaffAccounts,
    canManageUserTarget,
    canMutateOperations,
    resolveOptionalAuthActor,
} from '../../utils/permissions';
import api from '../../api/client';
import Header from '../Layout/Header';
import { useI18n } from '../../contexts/LanguageContext';
import { copyToClipboard, formatBytes, formatDateOnly, getErrorMessage } from '../../utils/format';
import { getPasswordPolicyError, getPasswordPolicyHint } from '../../utils/passwordPolicy';
import PasswordStrengthMeter from '../UI/PasswordStrengthMeter';
import { buildSubscriptionProfileBundle } from '../../utils/subscriptionProfiles';
import { POLICY_PROTOCOL_OPTIONS, normalizeEmail } from '../../utils/protocol';
import {
    bytesPerSecondToKilobytesInput,
    bytesToGigabytesInput,
    gigabytesInputToBytes,
    kilobytesInputToBytesPerSecond,
    normalizeLimitIp,
} from '../../utils/entitlements';
import { generateSecurePassword } from '../../utils/crypto';
import {
    formatUsagePercentLabel,
    getClientDedupKey,
    mergeInboundClientStats,
    resolveClientQuota,
    resolveClientUsed,
    resolveUsageBarWidth,
    resolveUsagePercent,
    resolveUsageTone,
    safeNumber,
} from '../../utils/inboundClients';
import { resolveNodeFlag, resolveServerFlag } from '../../utils/accessGeo';
import { buildOnlineMatchMap, countClientOnlineSessions } from '../../utils/clientPresence';
import {
    applyManagedUsersSnapshot,
    fetchManagedUsers,
    getManagedUsersSnapshotMeta,
    invalidateManagedUsersCache,
} from '../../utils/managedUsersCache';
import { fetchServerPanelData, invalidateServerPanelDataCache } from '../../utils/serverPanelDataCache';
import { readSessionSnapshot, SESSION_SNAPSHOT_EVENT, writeSessionSnapshot } from '../../utils/sessionSnapshot';
import { handleRovingTabKeyDown } from '../../utils/rovingTabs';
import SubscriptionClientLinks from '../Subscriptions/SubscriptionClientLinks';
import ModalShell from '../UI/ModalShell';
import ModalDirtyBadge from '../UI/ModalDirtyBadge';
import ActionsDropdown from '../UI/ActionsDropdown';
import CountryFlag from '../UI/CountryFlag';
import toast from 'react-hot-toast';
import {
    HiOutlinePlusCircle,
    HiOutlineTrash,
    HiOutlinePencilSquare,
    HiOutlineArrowPath,
    HiOutlineChevronDown,
    HiOutlineChevronUp,
    HiOutlineMagnifyingGlass,
    HiOutlineClipboard,
    HiOutlineCheck,
    HiOutlineEye,
    HiOutlineEyeSlash,
    HiOutlineXMark,
    HiOutlineUsers,
    HiOutlineUserPlus,
    HiOutlineUserGroup,
    HiOutlineNoSymbol,
    HiOutlinePlayCircle,
    HiOutlineArrowDownTray,
    HiOutlineTicket,
} from 'react-icons/hi2';
import SkeletonTable from '../UI/SkeletonTable';
import EmptyState from '../UI/EmptyState';
import ListToolbar from '../UI/ListToolbar';
import Table from '../UI/Table';
import useMediaQuery from '../../hooks/useMediaQuery';

const PROTOCOL_OPTIONS = POLICY_PROTOCOL_OPTIONS;
const USERS_STATS_SNAPSHOT_TTL_MS = 2 * 60_000;

function buildUsersStatsSnapshotKey(serverInventoryKey = '') {
    const normalizedKey = String(serverInventoryKey || '').trim() || 'default';
    return `managed_user_stats_v1:${normalizedKey}`;
}

function readUsersStatsSnapshot(snapshotKey) {
    const snapshot = readSessionSnapshot(snapshotKey, {
        maxAgeMs: USERS_STATS_SNAPSHOT_TTL_MS,
        fallback: null,
    });
    if (!snapshot || typeof snapshot !== 'object') return null;

    return {
        clientsEntries: Array.isArray(snapshot?.clientsEntries) ? snapshot.clientsEntries : [],
        onlineEntries: Array.isArray(snapshot?.onlineEntries) ? snapshot.onlineEntries : [],
        inboundExpiries: Array.isArray(snapshot?.inboundExpiries) ? snapshot.inboundExpiries : [],
        allInbounds: Array.isArray(snapshot?.allInbounds) ? snapshot.allInbounds : [],
        partialErrors: Array.isArray(snapshot?.partialErrors) ? snapshot.partialErrors : [],
        statsReady: snapshot?.statsReady === true,
    };
}

function hasVisibleUsersList(users = []) {
    return Array.isArray(users) && users.length > 0;
}

function createUsersStatsStateSnapshot({
    statsReady = false,
    clientsMap = new Map(),
    onlineMap = new Map(),
    inboundExpiries = [],
    allInbounds = [],
    partialErrors = [],
} = {}) {
    return {
        statsReady: statsReady === true,
        clientsSize: clientsMap instanceof Map ? clientsMap.size : 0,
        onlineSize: onlineMap instanceof Map ? onlineMap.size : 0,
        inboundExpiryCount: Array.isArray(inboundExpiries) ? inboundExpiries.length : 0,
        inboundCount: Array.isArray(allInbounds) ? allInbounds.length : 0,
        partialErrorCount: Array.isArray(partialErrors) ? partialErrors.length : 0,
    };
}

function hasVisibleUsersStats(snapshot: any = {}) {
    return snapshot?.statsReady === true
        || Number(snapshot?.clientsSize || 0) > 0
        || Number(snapshot?.onlineSize || 0) > 0
        || Number(snapshot?.inboundExpiryCount || 0) > 0
        || Number(snapshot?.inboundCount || 0) > 0
        || Number(snapshot?.partialErrorCount || 0) > 0;
}

function buildProvisionSuccessMessage(deployment, t) {
    const dep = deployment && typeof deployment === 'object' ? deployment : {};
    if (Number(dep.failed || 0) > 0) {
        return t('comp.users.provisionPartiallyFailed', {
            created: dep.created || 0,
            updated: dep.updated || 0,
            skipped: dep.skipped || 0,
            failed: dep.failed || 0
        });
    }
    if (Number(dep.created || 0) > 0 || Number(dep.updated || 0) > 0) {
        return t('comp.users.provisionSyncedClients', {
            count: Number(dep.created || 0) + Number(dep.updated || 0)
        });
    }
    return t('comp.users.subscriptionReady');
}

function toLocalDateTimeString(timestamp) {
    const d = new Date(timestamp);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function getUserStatus(user, clientCount, t) {
    if (!user.enabled && user.emailVerified !== true && clientCount === 0) {
        return { key: 'pending', label: t('comp.users.statusPending'), badge: 'badge-warning' };
    }
    if (!user.enabled) return { key: 'disabled', label: t('comp.users.statusDisabled'), badge: 'badge-danger' };
    if (clientCount > 0) return { key: 'active', label: t('comp.users.statusActive'), badge: 'badge-success' };
    return { key: 'enabled', label: t('comp.users.statusEnabled'), badge: 'badge-info' };
}

function getEffectiveUserExpiry(user: any): number {
    if (user?.expiresAt) {
        const ts = new Date(user.expiresAt).getTime();
        if (ts > 0) return ts;
    }
    if (user?.guestExpiresAt) {
        const ts = new Date(user.guestExpiresAt).getTime();
        if (ts > 0) return ts;
    }
    if (user?.expiryTime && Number(user.expiryTime) > 0) {
        return Number(user.expiryTime);
    }
    if (Array.isArray(user?.clientData?.expiryValues) && user.clientData.expiryValues.length > 0) {
        const valid = user.clientData.expiryValues.map((v: any) => Number(v || 0)).filter((v: number) => v > 0);
        if (valid.length > 0) return Math.min(...valid);
    }
    return 0;
}

function resolveEffectiveTrafficLimit(user: any): number {
    const clientLimit = safeNumber(user?.clientData?.totalLimit);
    if (clientLimit > 0) return clientLimit;
    return safeNumber(user?.trafficLimitBytes || user?.trafficLimit);
}

function formatExpiryLabel(expiryValues, t) {
    if (!expiryValues || expiryValues.length === 0) return t('comp.common.permanent');
    const earliest = Math.min(...expiryValues);
    return formatDateOnly(earliest);
}

function getOnlineStatus(clientCount, sessions, t) {
    if (Number(sessions || 0) > 0) {
        return {
            key: 'online',
            label: t('comp.users.online'),
            badge: 'badge-success',
            detail: t('comp.users.sessionsCount', { count: sessions }),
        };
    }
    if (Number(clientCount || 0) > 0) {
        return {
            key: 'offline',
            label: t('comp.users.offline'),
            badge: 'badge-neutral',
            detail: '',
        };
    }
    return {
        key: 'unassigned',
        label: t('comp.users.notConnected'),
        badge: 'badge-neutral',
        detail: '',
    };
}

function createEmptyUserClientData() {
    return {
        count: 0,
        totalUsed: 0,
        totalUp: 0,
        totalDown: 0,
        totalLimit: 0,
        expiryValues: [],
        onlineSessions: 0,
    };
}

function resolveTrackedUserEmails(user) {
    const extraEmails = Array.isArray(user?.extraClients)
        ? user.extraClients.map((item) => item?.clientEmail)
        : [];
    return Array.from(new Set(
        [user?.subscriptionEmail, user?.email, ...extraEmails]
            .map((value) => normalizeEmail(value))
            .filter(Boolean)
    ));
}

function mergeUserClientDataRecords(records = []) {
    const merged = createEmptyUserClientData();
    const expiryValues = [];

    records.forEach((record) => {
        if (!record || typeof record !== 'object') return;
        merged.count += Number(record.count || 0);
        merged.totalUsed += Number(record.totalUsed || 0);
        merged.totalUp += Number(record.totalUp || 0);
        merged.totalDown += Number(record.totalDown || 0);
        merged.totalLimit += Number(record.totalLimit || 0);
        merged.onlineSessions += Number(record.onlineSessions || 0);
        if (Array.isArray(record.expiryValues)) {
            expiryValues.push(...record.expiryValues.map((value) => Number(value || 0)).filter((value) => value > 0));
        }
    });

    merged.expiryValues = Array.from(new Set(expiryValues)).sort((left, right) => left - right);
    return merged;
}

function resolveUserClientData(user, clientsMap, onlineMap) {
    const emails = resolveTrackedUserEmails(user);
    const matchedClientData = emails
        .map((email) => clientsMap.get(email))
        .filter(Boolean);
    const mergedClientData = mergeUserClientDataRecords(matchedClientData);
    if (mergedClientData.onlineSessions === 0) {
        mergedClientData.onlineSessions = emails.reduce(
            (total, email) => total + Number(onlineMap.get(email) || 0),
            0
        );
    }
    return mergedClientData;
}

function compareUsersFallback(a: any, b: any) {
    const order: Record<string, number> = { pending: 0, enabled: 1, active: 2, disabled: 3 };
    const aOrder = order[a.status?.key] ?? 4;
    const bOrder = order[b.status?.key] ?? 4;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
}

function summarizePartialErrors(partialErrors, t) {
    if (!Array.isArray(partialErrors) || partialErrors.length === 0) return '';

    const inboundsServers = partialErrors
        .filter((item) => item.kind === 'inbounds')
        .map((item) => item.serverName);
    const presenceServers = partialErrors
        .filter((item) => item.kind === 'presence')
        .map((item) => item.serverName);

    const parts = [];
    if (inboundsServers.length > 0) {
        parts.push(t('comp.users.inboundsSyncFailedOn', { nodes: inboundsServers.join(', ') }));
    }
    if (presenceServers.length > 0) {
        parts.push(t('comp.users.presenceSyncFailedOn', { nodes: presenceServers.join(', ') }));
    }
    return parts.join('; ');
}

const EXPIRY_PRESET_DAYS = [1, 7, 30, 90, 365] as const;

function formatExpiryPresetLabel(days: number, locale: string) {
    if (locale === 'en-US') {
        return days === 365 ? '+1y' : `+${days}d`;
    }
    return days === 365 ? '+1 年' : `+${days} 天`;
}

function formatRuleTemplateOptionLabel(tpl: { id: string; name: string }, locale: string) {
    if (locale === 'en-US') {
        if (tpl.id === 'smart-routing') return 'Smart Routing (Region + AI/Streaming)';
        if (tpl.id === 'global') return 'Global Proxy';
        if (tpl.id === 'direct-nodes') return 'Minimal Auto-Select';
    } else {
        if (tpl.id === 'smart-routing') return '智能分流（地区 + AI/流媒体）';
        if (tpl.id === 'global') return '全局代理';
        if (tpl.id === 'direct-nodes') return '纯净节点（自动测速）';
    }
    return tpl.name || tpl.id;
}

function getDefaultGuestNote(locale: string) {
    return locale === 'en-US' ? 'Guest temporary pass' : '访客临时体验';
}

export default function UsersHub() {
    const auth = useOptionalAuth();
    const { role: actorRole } = resolveOptionalAuthActor(auth);
    const canMutate = canMutateOperations(actorRole);
    const canManageStaff = canManageStaffAccounts(actorRole);
    const { servers } = useServer();
    const confirmAction = useConfirm();
    const { locale, t } = useI18n();
    const isCompactLayout = useMediaQuery('(max-width: 1100px)');
    const syncingCopy = useMemo(() => ({
        status: t('comp.users.statusSyncing'),
        detail: t('comp.users.detailSyncing'),
        summary: t('comp.users.summarySyncing'),
    }), [t]);
    const requestIdRef = useRef(0);
    const editPolicyRequestIdRef = useRef(0);
    const initialUsersSnapshotMeta = useMemo(() => getManagedUsersSnapshotMeta(), []);
    const usersBootstrapRef = useRef(initialUsersSnapshotMeta.users);
    const serverInventoryKey = useMemo(
        () => servers.map((server) => String(server?.id || '')).filter(Boolean).join('|'),
        [servers]
    );
    const usersStatsSnapshotKey = useMemo(
        () => buildUsersStatsSnapshotKey(serverInventoryKey),
        [serverInventoryKey]
    );
    const statsBootstrapRef = useRef(readUsersStatsSnapshot(usersStatsSnapshotKey));
    const usersStateRef = useRef(Array.isArray(usersBootstrapRef.current) ? usersBootstrapRef.current : []);
    const liveUsersLoadedRef = useRef(initialUsersSnapshotMeta.source === 'live');
    const statsStateRef = useRef(createUsersStatsStateSnapshot({
        statsReady: statsBootstrapRef.current?.statsReady === true,
        clientsMap: new Map(statsBootstrapRef.current?.clientsEntries || []),
        onlineMap: new Map(statsBootstrapRef.current?.onlineEntries || []),
        inboundExpiries: statsBootstrapRef.current?.inboundExpiries || [],
        allInbounds: statsBootstrapRef.current?.allInbounds || [],
        partialErrors: statsBootstrapRef.current?.partialErrors || [],
    }));

    const [users, setUsers] = useState(() => usersBootstrapRef.current);
    const [clientsMap, setClientsMap] = useState(() => new Map(statsBootstrapRef.current?.clientsEntries || []));
    const [onlineMap, setOnlineMap] = useState(() => new Map(statsBootstrapRef.current?.onlineEntries || []));
    const [loading, setLoading] = useState(() => usersBootstrapRef.current.length === 0);
    const [statsLoading, setStatsLoading] = useState(false);
    const [statsReady, setStatsReady] = useState(() => statsBootstrapRef.current?.statsReady === true);
    const [primaryError, setPrimaryError] = useState('');
    const [partialErrors, setPartialErrors] = useState(() => statsBootstrapRef.current?.partialErrors || []);
    const [searchTerm, setSearchTerm] = useState('');
    const deferredSearchTerm = useDeferredValue(searchTerm);
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const [statusFilter, setStatusFilter] = useState('all');
    const [sortBy, setSortBy] = useState<'sequence' | 'account' | 'traffic' | 'expiry'>('sequence');
    const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
    const [sequenceDirection, setSequenceDirection] = useState<'asc' | 'desc'>('asc');

    const handleSort = (field: 'sequence' | 'account' | 'traffic' | 'expiry') => {
        if (field === 'sequence') {
            setSortBy('sequence');
            setSequenceDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
        } else if (sortBy === field) {
            setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
        } else {
            setSortBy(field);
            setSortDirection(field === 'traffic' || field === 'expiry' ? 'desc' : 'asc');
        }
    };
    const [selectedIds, setSelectedIds] = useState(new Set());
    const [bulkLoading, setBulkLoading] = useState(false);
    const [activeDirectoryView, setActiveDirectoryView] = useState('users');
    const [userGroups, setUserGroups] = useState([]);
    const [groupsLoading, setGroupsLoading] = useState(false);
    const [groupModalOpen, setGroupModalOpen] = useState(false);
    const [groupFormDirty, setGroupFormDirty] = useState(false);
    const groupCloseRef = useRef<(() => void) | null>(null);
    const createCloseRef = useRef<(() => void) | null>(null);
    const editCloseRef = useRef<(() => void) | null>(null);
    const [editingGroup, setEditingGroup] = useState(null);
    const [groupSaving, setGroupSaving] = useState(false);
    const [groupName, setGroupName] = useState('');
    const [groupDescription, setGroupDescription] = useState('');
    const [groupEnabled, setGroupEnabled] = useState(true);
    const [groupAllowedInboundKeys, setGroupAllowedInboundKeys] = useState([]);
    const [groupLimitIp, setGroupLimitIp] = useState('0');
    const [groupTrafficLimitGb, setGroupTrafficLimitGb] = useState('0');
    const [groupTrafficResetCycle, setGroupTrafficResetCycle] = useState('none');
    const [groupTrafficResetAnchor, setGroupTrafficResetAnchor] = useState('calendar');
    const [groupRuleTemplateId, setGroupRuleTemplateId] = useState('');
    const [groupMemberIds, setGroupMemberIds] = useState([]);
    const [groupMemberQuery, setGroupMemberQuery] = useState('');
    const [ruleTemplateOptions, setRuleTemplateOptions] = useState<Array<{ id: string; name: string }>>(() => (
        locale === 'en-US'
            ? [
                { id: 'smart-routing', name: 'Smart Routing (Region + AI/Streaming)' },
                { id: 'global', name: 'Global Proxy' },
                { id: 'direct-nodes', name: 'Minimal Auto-Select' },
            ]
            : [
                { id: 'smart-routing', name: '智能分流（地区 + AI/流媒体）' },
                { id: 'global', name: '全局代理' },
                { id: 'direct-nodes', name: '纯净节点（自动测速）' },
            ]
    ));

    useEffect(() => {
        setSelectedIds(new Set());
    }, [deferredSearchTerm, statusFilter]);

    // Provision modal
    const [provisionOpen, setProvisionOpen] = useState(false);
    const [provisionTargetUser, setProvisionTargetUser] = useState(null);
    const [provisionInitLoading, setProvisionInitLoading] = useState(false);
    const [provisionSaving, setProvisionSaving] = useState(false);
    const [provisionEmail, setProvisionEmail] = useState('');
    const [provisionExpiryDate, setProvisionExpiryDate] = useState('');
    const [provisionLimitIp, setProvisionLimitIp] = useState('0');
    const [provisionTrafficLimitGb, setProvisionTrafficLimitGb] = useState('0');
    const [provisionSpeedLimitUp, setProvisionSpeedLimitUp] = useState('0');
    const [provisionSpeedLimitDown, setProvisionSpeedLimitDown] = useState('0');
    const [provisionTgId, setProvisionTgId] = useState('0');
    const [provisionGroup, setProvisionGroup] = useState('');
    const [provisionComment, setProvisionComment] = useState('');
    const [provisionReset, setProvisionReset] = useState('0');
    const [provisionResult, setProvisionResult] = useState(null);
    const [provisionSelectedInboundKeys, setProvisionSelectedInboundKeys] = useState(new Set());
    const [inboundExpiries, setInboundExpiries] = useState(() => statsBootstrapRef.current?.inboundExpiries || []);
    const [allInbounds, setAllInbounds] = useState(() => statsBootstrapRef.current?.allInbounds || []);

    // Guest pass modal
    const [guestModalOpen, setGuestModalOpen] = useState(false);
    const [guestDuration, setGuestDuration] = useState(24);
    const [guestTrafficGb, setGuestTrafficGb] = useState(2);
    const [guestNote, setGuestNote] = useState(() => getDefaultGuestNote(locale));
    const [guestCreating, setGuestCreating] = useState(false);
    const [guestResult, setGuestResult] = useState<any>(null);

    useEffect(() => {
        setGuestNote((prev) => (
            !prev || prev === '访客临时体验' || prev === 'Guest temporary pass'
                ? getDefaultGuestNote(locale)
                : prev
        ));
    }, [locale]);

    // Edit user modal
    const [editOpen, setEditOpen] = useState(false);
    const [editFormDirty, setEditFormDirty] = useState(false);
    const [editUser, setEditUser] = useState(null);
    const [editUsername, setEditUsername] = useState('');
    const [editEmail, setEditEmail] = useState('');
    const [editSubscriptionEmail, setEditSubscriptionEmail] = useState('');
    const [editSubscriptionFollowLogin, setEditSubscriptionFollowLogin] = useState(false);
    const [editEnabled, setEditEnabled] = useState(true);
    const [editGroupId, setEditGroupId] = useState('');
    const [editInheritGroup, setEditInheritGroup] = useState(false);
    const [editPassword, setEditPassword] = useState('');
    const [showEditPassword, setShowEditPassword] = useState(false);
    const [editExpiryDate, setEditExpiryDate] = useState('');
    const [editExpiryInitial, setEditExpiryInitial] = useState('');
    const [editSaving, setEditSaving] = useState(false);
    // Policy fields in edit modal
    const [editPolicyLoading, setEditPolicyLoading] = useState(false);
    const [editPolicyError, setEditPolicyError] = useState('');
    const [editNoServerLimit, setEditNoServerLimit] = useState(true);
    const [editNoProtocolLimit, setEditNoProtocolLimit] = useState(true);
    const [editServerIds, setEditServerIds] = useState([]);
    const [editProtocols, setEditProtocols] = useState([]);
    const [editLimitIp, setEditLimitIp] = useState('0');
    const [editTrafficLimitGb, setEditTrafficLimitGb] = useState('0');
    const [editSpeedLimitUp, setEditSpeedLimitUp] = useState('0');
    const [editSpeedLimitDown, setEditSpeedLimitDown] = useState('0');
    const [editTgId, setEditTgId] = useState('0');
    const [editGroup, setEditGroup] = useState('');
    const [editComment, setEditComment] = useState('');
    const [editReset, setEditReset] = useState('0');
    const [editTrafficResetCycle, setEditTrafficResetCycle] = useState('none');
    const [editTrafficResetAnchor, setEditTrafficResetAnchor] = useState('calendar');
    const [editRuleTemplateId, setEditRuleTemplateId] = useState('');
    const [editOverrideFields, setEditOverrideFields] = useState([]);

    // Create user modal
    const [createOpen, setCreateOpen] = useState(false);
    const [createFormDirty, setCreateFormDirty] = useState(false);
    const [createSaving, setCreateSaving] = useState(false);
    const [createUsername, setCreateUsername] = useState('');
    const [createEmail, setCreateEmail] = useState('');
    const [createPassword, setCreatePassword] = useState('');
    const [createGroupId, setCreateGroupId] = useState('');
    const [createRole, setCreateRole] = useState<'admin' | 'operator' | 'auditor' | 'user'>('user');
    const [showCreatePassword, setShowCreatePassword] = useState(true);
    const [createProvisionAfterCreate, setCreateProvisionAfterCreate] = useState(true);

    useEffect(() => {
        usersStateRef.current = Array.isArray(users) ? users : [];
    }, [users]);

    useEffect(() => {
        statsStateRef.current = createUsersStatsStateSnapshot({
            statsReady,
            clientsMap,
            onlineMap,
            inboundExpiries,
            allInbounds,
            partialErrors,
        });
    }, [allInbounds, clientsMap, inboundExpiries, onlineMap, partialErrors, statsReady]);

    useEffect(() => {
        const handleSnapshotUpdate = (event) => {
            if (event?.detail?.source !== 'app-bootstrap' || event?.detail?.action !== 'write' || event?.detail?.key !== 'managed_users_v1') {
                return;
            }
            if (liveUsersLoadedRef.current) return;
            const snapshot = readSessionSnapshot('managed_users_v1', { fallback: null });
            if (!Array.isArray(snapshot)) return;
            const nextUsers = applyManagedUsersSnapshot(snapshot, { source: 'bootstrap' });
            usersBootstrapRef.current = nextUsers;
            usersStateRef.current = nextUsers;
            setUsers(nextUsers);
            setSelectedIds((previous) => new Set(
                Array.from(previous).filter((id) => nextUsers.some((user) => user.id === id))
            ));
            setPrimaryError('');
            setLoading(false);
        };

        window.addEventListener(SESSION_SNAPSHOT_EVENT, handleSnapshotUpdate);
        return () => window.removeEventListener(SESSION_SNAPSHOT_EVENT, handleSnapshotUpdate);
    }, []);

    useEffect(() => {
        const queryValue = String(searchParams.get('q') || '').trim();
        if (!queryValue) return;
        setSearchTerm(queryValue);
    }, [searchParams]);

    useEffect(() => {
        const snapshot = readUsersStatsSnapshot(usersStatsSnapshotKey);
        statsBootstrapRef.current = snapshot;
        if (!snapshot) return;
        setClientsMap(new Map(snapshot.clientsEntries));
        setOnlineMap(new Map(snapshot.onlineEntries));
        setInboundExpiries(snapshot.inboundExpiries);
        setAllInbounds(snapshot.allInbounds);
        setPartialErrors(snapshot.partialErrors);
        setStatsReady(snapshot.statsReady === true);
    }, [usersStatsSnapshotKey]);

    const hydrateNodeStats = async (requestId: any, options: any = {}) => {
        const forceStats = options.forceStats === true;
        const preserveCurrentStats = hasVisibleUsersStats(statsStateRef.current);
        setStatsLoading(true);
        if (!preserveCurrentStats) {
            setStatsReady(false);
            setPartialErrors([]);
        }

        if (servers.length === 0) {
            if (requestId !== requestIdRef.current) return;
            setClientsMap(new Map());
            setOnlineMap(new Map());
            setInboundExpiries([]);
            setAllInbounds([]);
            setStatsLoading(false);
            setStatsReady(true);
            return;
        }

        try {
            const serverResults = await fetchServerPanelData(api, servers, {
                force: forceStats,
                includeOnlines: true,
            });
            if (requestId !== requestIdRef.current) return;

            const nextPartialErrors = [];
            const emailMap = new Map();
            const onlineEmailMap = new Map();
            const expiryRef = [];
            const inboundList = [];

            serverResults.forEach((result) => {
                const server = result.server;
                const inbounds = Array.isArray(result?.inbounds) ? result.inbounds : [];
                const onlines = Array.isArray(result?.onlines) ? result.onlines : [];
                const onlineMatchMap = buildOnlineMatchMap(onlines);

                if (result?.inboundsError) {
                    nextPartialErrors.push({
                        kind: 'inbounds',
                        serverId: server.id,
                        serverName: server.name,
                        message: result.inboundsError?.response?.data?.msg || result.inboundsError?.message || 'inbounds unavailable',
                    });
                }
                if (result?.onlinesError) {
                    nextPartialErrors.push({
                        kind: 'presence',
                        serverId: server.id,
                        serverName: server.name,
                        message: result.onlinesError?.response?.data?.msg || result.onlinesError?.message || 'presence unavailable',
                    });
                }

                onlines.forEach((entry) => {
                    const email = normalizeEmail(entry?.email || entry?.user || entry?.username || entry?.clientEmail || entry?.client || entry?.remark || entry);
                    if (email) {
                        onlineEmailMap.set(email, (onlineEmailMap.get(email) || 0) + 1);
                    }
                });

                const supportedProtocolKeys = new Set(PROTOCOL_OPTIONS.map((p) => p.key));
                const seenSuiClientKeys = new Set<string>();
                inbounds.forEach((ib) => {
                    const protocol = String(ib.protocol || '').toLowerCase();
                    if (!supportedProtocolKeys.has(protocol)) return;
                    if (ib.enable === false) return;

                    const ibClients = mergeInboundClientStats(ib);
                    const ibKey = `${server.id}:${ib.id}`;
                    const ibExpiries = ibClients
                        .map((cl) => Number(cl.expiryTime || 0))
                        .filter((value) => value > 0);
                    let representativeExpiry = 0;
                    if (ibExpiries.length > 0) {
                        ibExpiries.sort((a, b) => a - b);
                        representativeExpiry = ibExpiries[Math.floor(ibExpiries.length / 2)];
                        expiryRef.push({
                            serverName: server.name,
                            inboundRemark: ib.remark || protocol,
                            expiryTime: representativeExpiry,
                            clientCount: ibClients.length,
                        });
                    }

                    inboundList.push({
                        key: ibKey,
                        serverId: server.id,
                        serverName: server.name,
                        serverCountryCode: server.countryCode || '',
                        inboundId: ib.id,
                        remark: ib.remark || '',
                        protocol,
                        port: ib.port,
                        clientCount: ibClients.length,
                        expiryTime: representativeExpiry,
                    });

                    ibClients.forEach((cl) => {
                        const email = normalizeEmail(cl.email);
                        if (!email) return;
                        if (!emailMap.has(email)) {
                            emailMap.set(email, { count: 0, totalUsed: 0, totalUp: 0, totalDown: 0, totalLimit: 0, expiryValues: [], onlineSessions: 0 });
                        }
                        const entry = emailMap.get(email);
                        const suiDedupKey = getClientDedupKey(server.id, cl);
                        const isDuplicateSui = Boolean(suiDedupKey && seenSuiClientKeys.has(suiDedupKey));
                        if (suiDedupKey) {
                            seenSuiClientKeys.add(suiDedupKey);
                        }
                        entry.count += 1;
                        if (!isDuplicateSui) {
                            const onlineSessions = countClientOnlineSessions(cl, protocol, onlineMatchMap);
                            entry.totalUsed += resolveClientUsed(cl);
                            entry.totalUp += safeNumber(cl?.up);
                            entry.totalDown += safeNumber(cl?.down);
                            entry.totalLimit += resolveClientQuota(cl);
                            entry.onlineSessions += onlineSessions;
                        }
                        if (Number(cl.expiryTime || 0) > 0) {
                            entry.expiryValues.push(Number(cl.expiryTime));
                        }
                    });
                });
            });

            setClientsMap(emailMap);
            setOnlineMap(onlineEmailMap);
            setInboundExpiries(expiryRef);
            setAllInbounds(inboundList);
            setPartialErrors(nextPartialErrors);
        } catch (err) {
            if (requestId !== requestIdRef.current) return;
            console.error('Failed to hydrate users node stats', err);
            if (!hasVisibleUsersStats(statsStateRef.current)) {
                setClientsMap(new Map());
                setOnlineMap(new Map());
                setInboundExpiries([]);
                setAllInbounds([]);
                setPartialErrors([]);
            }
        }

        if (requestId !== requestIdRef.current) return;
        setStatsLoading(false);
        setStatsReady(true);
    };

    const fetchData = async (options: any = {}) => {
        const forceUsers = options.forceUsers === true;
        const forceStats = options.forceStats === true || forceUsers;
        const requestId = requestIdRef.current + 1;
        requestIdRef.current = requestId;
        const hasVisibleUsers = hasVisibleUsersList(usersStateRef.current);
        const hasVisibleStats = hasVisibleUsersStats(statsStateRef.current);

        setLoading(!hasVisibleUsers);
        setPrimaryError('');
        setStatsLoading(true);
        if (!hasVisibleStats) {
            setStatsReady(false);
            setPartialErrors([]);
        }
        try {
            const result = await fetchManagedUsers(api, {
                force: forceUsers,
                returnMeta: true,
            });
            if (requestId !== requestIdRef.current) return;
            const userList = Array.isArray(result?.users) ? result.users : [];
            liveUsersLoadedRef.current = String(result?.source || '').trim() === 'live';
            setUsers(userList);
            setSelectedIds((previous) => new Set(
                Array.from(previous).filter((id) => userList.some((user) => user.id === id))
            ));
            setLoading(false);
            hydrateNodeStats(requestId, { forceStats });
        } catch (err) {
            if (requestId !== requestIdRef.current) return;
            console.error('Failed to fetch users data', err);
            const message = err?.response?.data?.msg || err?.message || t('comp.users.loadFailed');
            if (!hasVisibleUsersList(usersStateRef.current)) {
                setPrimaryError(message);
                setUsers([]);
                setSelectedIds(new Set());
                setClientsMap(new Map());
                setOnlineMap(new Map());
                setInboundExpiries([]);
                setAllInbounds([]);
            }
            setStatsLoading(false);
            setStatsReady(false);
            setLoading(false);
            toast.error(t('comp.users.loadFailed'));
        }
    };

    const fetchGroups = async () => {
        setGroupsLoading(true);
        try {
            const res = await api.get('/user-groups');
            setUserGroups(Array.isArray(res.data?.obj) ? res.data.obj : []);
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.users.groupLoadFailed'));
        }
        setGroupsLoading(false);
    };

    const fetchDataRef = useRef(fetchData);
    fetchDataRef.current = fetchData;
    const fetchGroupsRef = useRef(fetchGroups);
    fetchGroupsRef.current = fetchGroups;

    useEffect(() => {
        if (serverInventoryKey === undefined) return;
        fetchDataRef.current();
        fetchGroupsRef.current();
    }, [serverInventoryKey]);

    useEffect(() => {
        const handlePageRefresh = (event) => {
            event.preventDefault();
            fetchDataRef.current({ forceUsers: true, forceStats: true });
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, []);

    useEffect(() => {
        const hasStatsSnapshot = (
            statsReady
            || clientsMap.size > 0
            || onlineMap.size > 0
            || inboundExpiries.length > 0
            || allInbounds.length > 0
            || partialErrors.length > 0
        );
        if (!hasStatsSnapshot || statsLoading) return;
        writeSessionSnapshot(usersStatsSnapshotKey, {
            clientsEntries: Array.from(clientsMap.entries()),
            onlineEntries: Array.from(onlineMap.entries()),
            inboundExpiries,
            allInbounds,
            partialErrors,
            statsReady,
        }, { defer: true, includeEventValue: false });
    }, [allInbounds, clientsMap, inboundExpiries, onlineMap, partialErrors, statsLoading, statsReady, usersStatsSnapshotKey]);

    const allOrderedUsers = useMemo(() => {
        return users
            .map((user) => {
                const clientData = resolveUserClientData(user, clientsMap, onlineMap);
                const onlineSessions = statsReady ? Number(clientData.onlineSessions || 0) : 0;
                const status = statsReady
                    ? getUserStatus(user, clientData.count, t)
                    : { key: 'syncing', label: syncingCopy.status, badge: 'badge-neutral' };
                const onlineStatus = statsReady
                    ? getOnlineStatus(clientData.count, onlineSessions, t)
                    : { key: 'syncing', label: syncingCopy.status, badge: 'badge-neutral', detail: syncingCopy.detail };
                return { ...user, clientData, status, onlineSessions, onlineStatus, statsPending: !statsReady };
            })
            .sort(compareUsersFallback);
    }, [users, clientsMap, onlineMap, statsReady, syncingCopy.detail, syncingCopy.status, t]);

    const statusCounts = useMemo(() => {
        let total = allOrderedUsers.length;
        let active = 0;
        let warningTraffic = 0;
        let expiring = 0;
        let expired = 0;
        let disabled = 0;

        const now = Date.now();
        const sevenDays = 7 * 86400000;

        for (const user of allOrderedUsers) {
            if (user.status.key === 'active' || user.status.key === 'enabled') active++;
            if (user.status.key === 'disabled') disabled++;
            const trafficLimit = resolveEffectiveTrafficLimit(user);
            const trafficUsed = resolveClientUsed(user.clientData);
            if (trafficLimit > 0 && (trafficUsed / trafficLimit) >= 0.8) {
                warningTraffic++;
            }
            const exp = getEffectiveUserExpiry(user);
            if (exp > now && exp <= now + sevenDays) {
                expiring++;
            }
            if (exp > 0 && exp <= now) {
                expired++;
            }
        }

        return { total, active, warningTraffic, expiring, expired, disabled };
    }, [allOrderedUsers]);

    const filteredUsers = useMemo(() => {
        const search = String(deferredSearchTerm || '').trim().toLowerCase();
        const now = Date.now();
        const sevenDays = 7 * 86400000;

        return allOrderedUsers
            .filter((user) => {
                if (statusFilter === 'active') {
                    if (user.status.key !== 'active' && user.status.key !== 'enabled') return false;
                } else if (statusFilter === 'disabled') {
                    if (user.status.key !== 'disabled') return false;
                } else if (statusFilter === 'warning_traffic') {
                    const trafficLimit = resolveEffectiveTrafficLimit(user);
                    const trafficUsed = resolveClientUsed(user.clientData);
                    if (!(trafficLimit > 0 && (trafficUsed / trafficLimit) >= 0.8)) return false;
                } else if (statusFilter === 'expiring') {
                    const exp = getEffectiveUserExpiry(user);
                    if (!(exp > now && exp <= now + sevenDays)) return false;
                } else if (statusFilter === 'expired') {
                    const exp = getEffectiveUserExpiry(user);
                    if (!(exp > 0 && exp <= now)) return false;
                } else if (statusFilter !== 'all' && user.status.key !== statusFilter) {
                    return false;
                }

                if (!search) return true;
                return [user.username, user.email, user.subscriptionEmail, user.status.label, user.onlineStatus.label]
                    .some((v) => String(v || '').toLowerCase().includes(search));
            });
    }, [allOrderedUsers, deferredSearchTerm, statusFilter]);

    const enrichedUsers = useMemo(() => {
        const list = [...filteredUsers];
        if (sortBy === 'sequence') {
            return sequenceDirection === 'desc' ? list.reverse() : list;
        }
        return list.sort((a, b) => {
            let res = 0;
            if (sortBy === 'account') {
                const nameA = String(a.username || a.email || '').toLowerCase();
                const nameB = String(b.username || b.email || '').toLowerCase();
                res = nameA.localeCompare(nameB);
            } else if (sortBy === 'traffic') {
                const usedA = resolveClientUsed(a.clientData);
                const usedB = resolveClientUsed(b.clientData);
                res = usedA - usedB;
            } else if (sortBy === 'expiry') {
                const expA = getEffectiveUserExpiry(a);
                const expB = getEffectiveUserExpiry(b);
                const valA = expA === 0 ? Number.MAX_SAFE_INTEGER : expA;
                const valB = expB === 0 ? Number.MAX_SAFE_INTEGER : expB;
                res = valA - valB;
            }
            return sortDirection === 'desc' ? -res : res;
        });
    }, [filteredUsers, sequenceDirection, sortBy, sortDirection]);
    const selectedUsers = useMemo(
        () => enrichedUsers.filter((user) => selectedIds.has(user.id)),
        [enrichedUsers, selectedIds]
    );
    const userGroupMap = useMemo(() => new Map(
        userGroups.map((group) => [String(group?.id || ''), group])
    ), [userGroups]);
    const inboundByKey = useMemo(() => new Map<string, any>(
        allInbounds.map((inbound: any) => [String(inbound?.key || ''), inbound])
    ), [allInbounds]);
    const serverById = useMemo(() => new Map<string, any>(
        servers.map((srv: any) => [String(srv?.id || '').trim(), srv])
    ), [servers]);
    const groupMemberCandidates = useMemo(() => (
        users
            .filter((user) => user?.role !== 'admin' && canManageUserTarget(actorRole, user?.role))
            .toSorted((a, b) => String(a?.username || '').localeCompare(String(b?.username || '')))
    ), [actorRole, users]);
    const visibleGroupMemberCandidates = useMemo(() => {
        const query = String(groupMemberQuery || '').trim().toLowerCase();
        if (!query) return groupMemberCandidates;
        return groupMemberCandidates.filter((user) => [
            user.username,
            user.email,
            user.subscriptionEmail,
            user.groupName,
        ].some((value) => String(value || '').toLowerCase().includes(query)));
    }, [groupMemberCandidates, groupMemberQuery]);
    const bulkToggleEnable = selectedUsers.length > 0
        ? !selectedUsers.every((user) => user.enabled !== false)
        : true;
    const bulkToggleLabel = bulkToggleEnable ? t('comp.inbounds.enableSelected') : t('comp.inbounds.disableSelected');
    const bulkToggleIcon = bulkToggleEnable ? <HiOutlinePlayCircle /> : <HiOutlineNoSymbol />;
    const bulkToggleClassName = bulkToggleEnable ? 'btn btn-success btn-sm' : 'btn btn-danger btn-sm';

    // --- Set enabled ---
    const handleSetEnabled = async (user, enabled) => {
        if (!canManageUserTarget(actorRole, user?.role)) return;
        const action = enabled ? t('comp.common.enable') : t('comp.common.disable');
        const ok = await confirmAction({
            title: `${action}${t('comp.users.user')}`,
            message: t('comp.users.confirmToggleUserStatus', { action, username: user.username }),
            details: enabled ? undefined : t('comp.users.disableDetails'),
            confirmText: t('comp.users.confirmActionWith', { action }),
            tone: enabled ? 'success' : 'danger',
        });
        if (!ok) return;

        try {
            const res = await api.put(`/auth/users/${encodeURIComponent(user.id)}/set-enabled`, { enabled });
            if (res.data?.success) {
                const message = res.data?.msg || t('comp.users.userStatusUpdatedSuccess', { username: user.username, action });
                if (res.data?.obj?.partialFailure) {
                    toast.error(message);
                } else {
                    toast.success(message);
                }
                invalidateServerPanelDataCache();
                invalidateManagedUsersCache();
                await fetchData({ forceUsers: true });
            } else {
                toast.error(res.data?.msg || t('comp.common.operationFailed'));
            }
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.common.operationFailed'));
        }
    };

    // --- Kick online sessions ---
    const handleKickOnlineSessions = async (user: any) => {
        if (!canManageUserTarget(actorRole, user?.role)) return;
        const targetEmail = user.subscriptionEmail || user.email;
        if (!targetEmail) return;
        const ok = await confirmAction({
            title: locale === 'en-US' ? 'Kick Online Sessions' : '强制断开在线连接',
            message: locale === 'en-US'
                ? `Disconnect all active proxy sessions for "${user.username || targetEmail}" (${targetEmail})?`
                : `确定强制断开用户 "${user.username || targetEmail}" (${targetEmail}) 的所有在线连接吗？`,
            confirmText: locale === 'en-US' ? 'Kick Sessions' : '确认断开',
            tone: 'danger',
        });
        if (!ok) return;

        try {
            const res = await api.post('/subscriptions/concurrency-sentinel/kick', { email: targetEmail });
            if (res.data?.success) {
                toast.success(locale === 'en-US' ? 'Online sessions kicked' : '已断开用户在线连接');
                await fetchData({ forceStats: true });
            } else {
                toast.error(res.data?.msg || (locale === 'en-US' ? 'Action failed' : '操作失败'));
            }
        } catch (err: any) {
            toast.error(err.response?.data?.msg || err.message || (locale === 'en-US' ? 'Action failed' : '操作失败'));
        }
    };

    // --- Delete user ---
    const handleDelete = async (user) => {
        if (!canManageUserTarget(actorRole, user?.role)) return;
        const ok = await confirmAction({
            title: t('comp.users.deleteUser'),
            message: t('comp.users.confirmDeleteUser', { username: user.username }),
            details: t('comp.users.deleteDetails'),
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;

        try {
            const res = await api.delete(`/auth/users/${encodeURIComponent(user.id)}`);
            if (res.data?.success) {
                toast.success(t('comp.users.userDeletedSuccess', { username: user.username }));
                invalidateServerPanelDataCache();
                invalidateManagedUsersCache();
                await fetchGroups();
                await fetchData({ forceUsers: true });
            } else {
                toast.error(res.data?.msg || t('comp.common.deleteFailed'));
            }
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.common.deleteFailed'));
        }
    };

    // --- Bulk operations ---
    const handleBulkSetEnabled = async (enabled) => {
        if (!canMutate) return;
        const manageableSelectedIds = selectedUsers
            .filter((user) => canManageUserTarget(actorRole, user?.role))
            .map((user) => user.id);
        if (manageableSelectedIds.length === 0) return;
        setBulkLoading(true);
        try {
            const res = await api.post('/auth/users/bulk-set-enabled', {
                userIds: manageableSelectedIds,
                enabled,
            });
            if (res.data?.success) {
                const resultItems = Array.isArray(res.data?.obj)
                    ? res.data.obj
                    : (Array.isArray(res.data?.obj?.items) ? res.data.obj.items : []);
                const hasPartialFailure = resultItems.some((item) => item?.partialFailure === true);
                if (hasPartialFailure) {
                    toast.error(res.data.msg);
                } else {
                    toast.success(res.data.msg);
                }
                setSelectedIds(new Set());
                invalidateServerPanelDataCache();
                invalidateManagedUsersCache();
                await fetchData({ forceUsers: true });
            } else {
                toast.error(res.data?.msg || t('comp.common.operationFailed'));
            }
        } catch (err) {
            toast.error(err.response?.data?.msg || t('comp.users.batchFailed'));
        }
        setBulkLoading(false);
    };

    const handleExportCSV = async () => {
        try {
            const res = await api.get('/auth/users/export', { responseType: 'blob' });
            const url = URL.createObjectURL(res.data);
            const a = document.createElement('a');
            a.href = url;
            a.download = `users_${new Date().toISOString().slice(0, 10)}.csv`;
            a.click();
            URL.revokeObjectURL(url);
            toast.success(t('comp.users.csvExported'));
        } catch {
            toast.error(t('comp.users.exportFailed'));
        }
    };

    const selectableUsers = useMemo(
        () => enrichedUsers.filter((user) => canManageUserTarget(actorRole, user?.role)),
        [actorRole, enrichedUsers]
    );

    const toggleSelect = (id) => {
        if (!canMutate) return;
        const target = enrichedUsers.find((user) => user.id === id) || users.find((user) => user.id === id);
        if (!canManageUserTarget(actorRole, target?.role)) return;
        setSelectedIds(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const toggleSelectAll = () => {
        if (!canMutate) return;
        const allVisibleSelected = selectableUsers.length > 0 && selectableUsers.every((u) => selectedIds.has(u.id));
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (allVisibleSelected) {
                selectableUsers.forEach((u) => next.delete(u.id));
            } else {
                selectableUsers.forEach((u) => next.add(u.id));
            }
            return next;
        });
    };

    const renderUserActionButtons = (user) => {
        const canManageTarget = canManageUserTarget(actorRole, user?.role);
        if (!canManageTarget) {
            return (
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        className="btn btn-secondary btn-sm btn-icon table-action-btn users-action-btn"
                        title={t('comp.users.details')}
                        aria-label={t('comp.users.details')}
                        onClick={() => navigate(`/clients/${user.id}`)}
                    >
                        <HiOutlineEye />
                        <span className="users-action-mobile-label">{t('comp.users.details')}</span>
                    </button>
                </div>
            );
        }

        const dropdownActions = [];

        if (user.status.key === 'pending') {
            dropdownActions.push({
                label: t('comp.users.details'),
                icon: HiOutlineEye,
                onClick: () => navigate(`/clients/${user.id}`),
            });
            dropdownActions.push({
                label: t('comp.common.delete'),
                icon: HiOutlineTrash,
                onClick: () => handleDelete(user),
                isDanger: true,
            });

            return (
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        className="btn btn-secondary btn-sm btn-icon table-action-btn users-action-btn is-success"
                        title={t('comp.users.approve')}
                        aria-label={t('comp.users.approve')}
                        onClick={() => handleSetEnabled(user, true)}
                    >
                        <HiOutlineCheck />
                        <span className="users-action-mobile-label">{t('comp.users.approveShort')}</span>
                    </button>
                    <ActionsDropdown actions={dropdownActions} />
                </div>
            );
        }

        if (user.status.key === 'enabled') {
            dropdownActions.push({
                label: t('comp.users.details'),
                icon: HiOutlineEye,
                onClick: () => navigate(`/clients/${user.id}`),
            });
            dropdownActions.push({
                label: t('comp.users.editOrStatus'),
                icon: HiOutlinePencilSquare,
                onClick: () => openEditModal(user),
            });
            dropdownActions.push({
                label: locale === 'en-US' ? 'Kick Online Sessions' : '强制断开在线连接',
                icon: HiOutlineArrowPath,
                onClick: () => void handleKickOnlineSessions(user),
            });
            dropdownActions.push({
                label: t('comp.common.delete'),
                icon: HiOutlineTrash,
                onClick: () => handleDelete(user),
                isDanger: true,
            });

            return (
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        className="btn btn-secondary btn-sm btn-icon table-action-btn users-action-btn is-primary"
                        title={t('comp.users.provisionAction')}
                        aria-label={t('comp.users.provisionAction')}
                        onClick={() => openProvisionModal(user)}
                    >
                        <HiOutlinePlusCircle />
                        <span className="users-action-mobile-label">{t('comp.users.provisionShort')}</span>
                    </button>
                    <ActionsDropdown actions={dropdownActions} />
                </div>
            );
        }

        // active or disabled
        dropdownActions.push({
            label: t('comp.users.editOrStatus'),
            icon: HiOutlinePencilSquare,
            onClick: () => openEditModal(user),
        });
        if (user.status.key === 'active') {
            dropdownActions.push({
                label: t('comp.users.provisionAction'),
                icon: HiOutlinePlusCircle,
                onClick: () => openProvisionModal(user),
            });
            dropdownActions.push({
                label: locale === 'en-US' ? 'Kick Online Sessions' : '强制断开在线连接',
                icon: HiOutlineArrowPath,
                onClick: () => void handleKickOnlineSessions(user),
            });
        }
        dropdownActions.push({
            label: t('comp.common.delete'),
            icon: HiOutlineTrash,
            onClick: () => handleDelete(user),
            isDanger: true,
        });

        return (
            <div className="flex items-center gap-2">
                <button
                    type="button"
                    className="btn btn-secondary btn-sm btn-icon table-action-btn users-action-btn"
                    title={t('comp.users.details')}
                    aria-label={t('comp.users.details')}
                    onClick={() => navigate(`/clients/${user.id}`)}
                >
                    <HiOutlineEye />
                    <span className="users-action-mobile-label">{t('comp.users.details')}</span>
                </button>
                <ActionsDropdown actions={dropdownActions} />
            </div>
        );
    };

    const renderUserTrafficCell = (user: any, variant: 'table' | 'mobile' = 'table') => {
        if (user.statsPending) {
            return <span className="text-xs text-muted">{syncingCopy.detail}</span>;
        }
        const totalUsed = resolveClientUsed(user.clientData);
        const totalUp = safeNumber(user.clientData?.totalUp);
        const totalDown = safeNumber(user.clientData?.totalDown);
        const effectiveLimit = resolveEffectiveTrafficLimit(user);
        const hasTrafficOrQuota = totalUsed > 0 || effectiveLimit > 0;
        if (!hasTrafficOrQuota) {
            return variant === 'mobile' ? t('comp.users.unusedTraffic') : '—';
        }
        const percentLabel = formatUsagePercentLabel(totalUsed, effectiveLimit);
        const usagePercent = resolveUsagePercent(totalUsed, effectiveLimit);
        const usageTone = resolveUsageTone(usagePercent);
        const barWidth = resolveUsageBarWidth(totalUsed, effectiveLimit);

        return (
            <div className={`users-traffic-stack${variant === 'mobile' ? ' is-mobile' : ''}`}>
                <div className="users-traffic-head font-mono">
                    <span className="users-traffic-ratio">
                        {effectiveLimit > 0
                            ? `${formatBytes(totalUsed)} / ${formatBytes(effectiveLimit)}`
                            : `${formatBytes(totalUsed)} / ∞`}
                    </span>
                    {percentLabel ? (
                        <span className={`users-traffic-pct is-${usageTone}`}>{percentLabel}</span>
                    ) : null}
                </div>
                {effectiveLimit > 0 ? (
                    <div
                        className="users-traffic-bar"
                        role="progressbar"
                        aria-valuenow={usagePercent ?? 0}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${formatBytes(totalUsed)} / ${formatBytes(effectiveLimit)} (${percentLabel})`}
                    >
                        <div
                            className={`users-traffic-bar-fill is-${usageTone}`}
                            style={{ width: `${barWidth}%` }}
                        />
                    </div>
                ) : null}
                <div className="users-traffic-split font-mono">
                    <span className="text-success">↑ {formatBytes(totalUp)}</span>
                    <span className="users-traffic-split-sep" aria-hidden="true">·</span>
                    <span className="text-info">↓ {formatBytes(totalDown)}</span>
                </div>
            </div>
        );
    };

    const renderMobileUserCard = (user, index) => {
        const sequenceNumber = sequenceDirection === 'asc'
            ? index + 1
            : enrichedUsers.length - index;
        const displayEmail = user.email || user.subscriptionEmail || '';
        const effectiveExpiry = getEffectiveUserExpiry(user);
        const userExpiryLabel = user.statsPending
            ? syncingCopy.detail
            : effectiveExpiry > 0
                ? formatDateOnly(effectiveExpiry)
                : user.clientData.count > 0
                    ? formatExpiryLabel(user.clientData.expiryValues, t)
                    : t('pages.usersHub.notProvisioned');
        const groupLabel = user.groupName || userGroupMap.get(String(user.groupId || ''))?.name || '';

        return (
            <div
                key={user.id}
                className={`users-mobile-card ${selectedIds.has(user.id) ? 'users-mobile-card--selected' : ''}`}
            >
                <div className="users-mobile-card-head">
                    {canMutate ? (
                        <label className="users-mobile-check">
                            <input name="usersHubField"
                                type="checkbox"
                                aria-label={t('pages.usersHub.selectUser', { name: user.username || user.email || user.id })}
                                checked={selectedIds.has(user.id)}
                                disabled={!canManageUserTarget(actorRole, user?.role)}
                                onChange={() => toggleSelect(user.id)}
                            />
                            <span className="users-mobile-sequence">#{sequenceNumber}</span>
                        </label>
                    ) : (
                        <span className="users-mobile-sequence">#{sequenceNumber}</span>
                    )}
                    <div className="users-mobile-card-badges">
                        <span className={`badge ${user.status.badge}`}>{user.status.label}</span>
                        <span className={`badge ${user.onlineStatus.badge}`}>{user.onlineStatus.label}</span>
                    </div>
                </div>

                <button
                    type="button"
                    className="users-mobile-identity"
                    onClick={() => navigate(`/clients/${user.id}`)}
                    title={displayEmail ? `${user.username}\n${displayEmail}` : user.username}
                >
                    <span className="users-mobile-name">{user.username}</span>
                    <span className={`users-mobile-email${displayEmail ? '' : ' is-empty'}`}>
                        {displayEmail || t('comp.users.unsetEmail')}
                    </span>
                    {groupLabel ? <span className="badge badge-info text-xs mt-1">{groupLabel}</span> : null}
                </button>

                <div className="users-mobile-metrics">
                    <div className="users-mobile-metric">
                        <span className="users-mobile-metric-label">{t('pages.usersHub.cols.online')}</span>
                        <span className="users-mobile-metric-value">
                            {user.onlineStatus.detail || user.onlineStatus.label}
                        </span>
                    </div>
                    <div className="users-mobile-metric">
                        <span className="users-mobile-metric-label">{t('pages.usersHub.cols.nodeCount')}</span>
                        <span className="users-mobile-metric-value">
                            {user.statsPending ? syncingCopy.status : (user.clientData.count || 0)}
                        </span>
                    </div>
                    <div className="users-mobile-metric">
                        <span className="users-mobile-metric-label">{t('pages.usersHub.cols.expiry')}</span>
                        <span className="users-mobile-metric-value">{userExpiryLabel}</span>
                    </div>
                    <div className="users-mobile-metric users-mobile-metric--full">
                        <span className="users-mobile-metric-label">{t('pages.usersHub.cols.traffic')}</span>
                        <div className="users-mobile-metric-value users-mobile-metric-value--traffic">
                            {renderUserTrafficCell(user, 'mobile')}
                        </div>
                    </div>
                </div>

                <div className="users-row-actions users-row-actions--mobile-card">
                    {renderUserActionButtons(user)}
                </div>
            </div>
        );
    };

    // --- Provision modal ---
    const closeProvisionModal = () => {
        setProvisionOpen(false);
        setProvisionTargetUser(null);
        setProvisionInitLoading(false);
        setProvisionSaving(false);
        setProvisionEmail('');
        setProvisionExpiryDate('');
        setProvisionLimitIp('0');
        setProvisionTrafficLimitGb('0');
        setProvisionResult(null);
        setProvisionSelectedInboundKeys(new Set());
    };

    const openProvisionModal = async (user) => {
        if (!canManageUserTarget(actorRole, user?.role)) return;
        const suggestedEmail = normalizeEmail(user?.subscriptionEmail || user?.email);
        if (!suggestedEmail) {
            toast.error(t('comp.users.noEmailForSubscription'));
            return;
        }
        setProvisionTargetUser(user);
        setProvisionEmail(suggestedEmail);
        setProvisionResult(null);
        setProvisionInitLoading(true);
        setProvisionLimitIp('0');
        setProvisionTrafficLimitGb('0');

        // Default: select all inbounds
        setProvisionSelectedInboundKeys(new Set(allInbounds.map((ib) => ib.key)));

        // Default expiry: use the most common expiry from inbound reference
        if (inboundExpiries.length > 0) {
            const futureExpiries = inboundExpiries
                .map((e) => e.expiryTime)
                .filter((t) => t > Date.now());
            if (futureExpiries.length > 0) {
                futureExpiries.sort((a, b) => a - b);
                const representative = futureExpiries[Math.floor(futureExpiries.length / 2)];
                setProvisionExpiryDate(toLocalDateTimeString(representative));
            } else {
                setProvisionExpiryDate('');
            }
        } else {
            setProvisionExpiryDate('');
        }

        setProvisionOpen(true);
        try {
            const policyRes = await api.get(`/user-policy/${encodeURIComponent(suggestedEmail)}`);
            const policy = policyRes.data?.obj || {};
            setProvisionLimitIp(String(normalizeLimitIp(policy.limitIp)));
            setProvisionTrafficLimitGb(bytesToGigabytesInput(policy.trafficLimitBytes));
            setProvisionSpeedLimitUp(bytesPerSecondToKilobytesInput(policy.speedLimitUp));
            setProvisionSpeedLimitDown(bytesPerSecondToKilobytesInput(policy.speedLimitDown));
            setProvisionTgId(String(policy.tgId || 0));
            setProvisionGroup(policy.group || '');
            setProvisionComment(policy.comment || '');
            setProvisionReset(String(policy.reset || 0));
        } catch {
            setProvisionLimitIp('0');
            setProvisionTrafficLimitGb('0');
            setProvisionSpeedLimitUp('0');
            setProvisionSpeedLimitDown('0');
            setProvisionTgId('0');
            setProvisionGroup('');
            setProvisionComment('');
            setProvisionReset('0');
        }

        setProvisionInitLoading(false);
    };

    const submitProvision = async (event) => {
        event.preventDefault();
        if (!provisionTargetUser?.id) return;

        const provisionNormalizedEmail = normalizeEmail(provisionEmail);
        if (!provisionNormalizedEmail) {
            toast.error(t('comp.users.subEmailEmpty'));
            return;
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(provisionNormalizedEmail)) {
            toast.error(t('comp.users.subEmailInvalid'));
            return;
        }
        if (provisionSelectedInboundKeys.size === 0) {
            toast.error(t('comp.users.selectAtLeastOneInbound'));
            return;
        }

        setProvisionSaving(true);
        try {
            const expiryTime = provisionExpiryDate
                ? new Date(provisionExpiryDate).getTime()
                : 0;

            const res = await api.post(`/auth/users/${encodeURIComponent(provisionTargetUser.id)}/provision-subscription`, {
                subscriptionEmail: provisionNormalizedEmail,
                serverScopeMode: 'all',
                protocolScopeMode: 'all',
                allowedServerIds: [],
                allowedProtocols: [],
                allowedInboundKeys: Array.from(provisionSelectedInboundKeys),
                expiryTime,
                limitIp: normalizeLimitIp(provisionLimitIp),
                trafficLimitBytes: gigabytesInputToBytes(provisionTrafficLimitGb),
                speedLimitUp: kilobytesInputToBytesPerSecond(provisionSpeedLimitUp),
                speedLimitDown: kilobytesInputToBytesPerSecond(provisionSpeedLimitDown),
                tgId: Number(provisionTgId) || 0,
                group: provisionGroup.trim(),
                comment: provisionComment.trim(),
                reset: Number(provisionReset) || 0,
            });
            if (!res.data?.success) {
                toast.error(res.data?.msg || t('comp.users.provisionFailed'));
                setProvisionSaving(false);
                return;
            }
            const dep = res.data?.obj?.deployment || null;
            const successMessage = buildProvisionSuccessMessage(dep, t);
            toast.success(successMessage);

            const boundEmail = normalizeEmail(res.data?.obj?.subscription?.email || provisionNormalizedEmail);
            let subscriptionPayload = null;
            try {
                const subRes = await api.get(`/subscriptions/${encodeURIComponent(boundEmail)}`);
                subscriptionPayload = subRes.data?.obj || null;
            } catch {
                toast(t('comp.users.provisionLoadFailed'));
            }

            setProvisionResult({
                email: boundEmail,
                deployment: dep,
                successMessage,
                bundle: buildSubscriptionProfileBundle(subscriptionPayload || {}, locale),
            });

            try {
                invalidateServerPanelDataCache();
                invalidateManagedUsersCache();
                await fetchData({ forceUsers: true });
            } catch (refreshErr) {
                console.error('Failed to refresh users hub after provisioning:', refreshErr);
            }
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.users.provisionFailed'));
        }
        setProvisionSaving(false);
    };

    const provisionLinks = useMemo(() => {
        if (!provisionResult) return [];
        const available = Array.isArray(provisionResult.bundle?.availableProfiles)
            ? provisionResult.bundle.availableProfiles
            : [];
        const preferredKeys = new Set(['v2rayn', 'clash', 'singbox', 'raw']);
        return available.filter((item) => preferredKeys.has(item.key));
    }, [provisionResult]);

    // --- Edit user modal ---
    const handleEditEmailChange = (value) => {
        setEditEmail(value);
        if (editSubscriptionFollowLogin) {
            setEditSubscriptionEmail(value);
        }
    };

    const handleEditSubscriptionEmailChange = (value) => {
        setEditSubscriptionEmail(value);
        setEditSubscriptionFollowLogin(normalizeEmail(value) === normalizeEmail(editEmail));
    };

    const loadEditUserPolicy = async (targetUser: any, prefilledExpiry = '') => {
        const requestId = editPolicyRequestIdRef.current + 1;
        editPolicyRequestIdRef.current = requestId;
        const policyEmail = normalizeEmail(targetUser?.subscriptionEmail || targetUser?.email);
        setEditPolicyError('');
        setEditNoServerLimit(true);
        setEditNoProtocolLimit(true);
        setEditServerIds([]);
        setEditProtocols([]);
        setEditLimitIp('0');
        setEditTrafficLimitGb('0');
        setEditSpeedLimitUp('0');
        setEditSpeedLimitDown('0');
        setEditTgId('0');
        setEditGroup('');
        setEditComment('');
        setEditReset('0');
        setEditTrafficResetCycle('none');
        setEditTrafficResetAnchor('calendar');
        setEditRuleTemplateId('');
        setEditOverrideFields([]);

        if (!policyEmail) {
            setEditPolicyLoading(false);
            return;
        }

        setEditPolicyLoading(true);
        try {
            const res = await api.get(`/user-policy/${encodeURIComponent(policyEmail)}`);
            if (requestId !== editPolicyRequestIdRef.current) return;
            const p = res.data?.obj || {};
            const rawIds = Array.isArray(p.allowedServerIds) ? p.allowedServerIds : [];
            const validIds = new Set(servers.map((s) => s.id));
            setEditServerIds(rawIds.filter((id) => validIds.has(id)));
            const supportedProtoKeys = new Set(PROTOCOL_OPTIONS.map((item) => item.key));
            const protos = (Array.isArray(p.allowedProtocols) ? p.allowedProtocols : [])
                .map((v) => String(v || '').trim().toLowerCase())
                .filter((v) => supportedProtoKeys.has(v));
            setEditProtocols(protos);
            const sMode = String(p.serverScopeMode || '').toLowerCase();
            const pMode = String(p.protocolScopeMode || '').toLowerCase();
            setEditNoServerLimit(sMode !== 'selected' && sMode !== 'none');
            setEditNoProtocolLimit(pMode !== 'selected' && pMode !== 'none');
            setEditLimitIp(String(normalizeLimitIp(p.limitIp)));
            setEditTrafficLimitGb(bytesToGigabytesInput(p.trafficLimitBytes));
            setEditSpeedLimitUp(bytesPerSecondToKilobytesInput(p.speedLimitUp));
            setEditSpeedLimitDown(bytesPerSecondToKilobytesInput(p.speedLimitDown));
            setEditTgId(String(p.tgId || 0));
            setEditGroup(p.group || '');
            setEditComment(p.comment || '');
            setEditReset(String(p.reset || 0));
            const isInheriting = p.inheritGroup === true || (String(targetUser?.groupId || '') && !p.updatedAt);
            const overrideSet = new Set(Array.isArray(p.overrideFields) ? p.overrideFields : []);
            const group = userGroups.find((g) => String(g.id) === String(targetUser?.groupId));
            setEditTrafficResetCycle(
                isInheriting && group && !overrideSet.has('trafficResetCycle')
                    ? String(group.trafficResetCycle || 'none').toLowerCase()
                    : String(p.trafficResetCycle || 'none').toLowerCase()
            );
            setEditTrafficResetAnchor(
                isInheriting && group && !overrideSet.has('trafficResetAnchor')
                    ? String(group.trafficResetAnchor || 'calendar').toLowerCase()
                    : String(p.trafficResetAnchor || 'calendar').toLowerCase()
            );
            setEditRuleTemplateId(
                isInheriting && group && !overrideSet.has('subscriptionRuleTemplateId')
                    ? ''
                    : String(p.subscriptionRuleTemplateId || '')
            );
            setEditInheritGroup(isInheriting);
            setEditOverrideFields(Array.isArray(p.overrideFields) ? p.overrideFields.slice() : []);
            let fallbackExpiry = 0;
            if (isInheriting && group && !overrideSet.has('expiryTime')) {
                fallbackExpiry = Number(group.expiryTime || 0);
            } else {
                fallbackExpiry = Number(p.expiryTime || 0);
            }
            if (!prefilledExpiry && fallbackExpiry > 0) {
                const fromPolicy = toLocalDateTimeString(fallbackExpiry);
                setEditExpiryDate(fromPolicy);
                setEditExpiryInitial(fromPolicy);
            }
        } catch (err: any) {
            if (requestId !== editPolicyRequestIdRef.current) return;
            const msg = getErrorMessage(err, t('comp.common.loadFailed'), locale);
            setEditPolicyError(msg);
            toast.error(msg);
        } finally {
            if (requestId === editPolicyRequestIdRef.current) {
                setEditPolicyLoading(false);
            }
        }
    };

    const loadRuleTemplates = async () => {
        try {
            const res = await api.get('/subscriptions/rule-templates');
            const items = Array.isArray(res.data?.obj?.items) ? res.data.obj.items : [];
            if (items.length > 0) {
                setRuleTemplateOptions(items.map((item: any) => ({
                    id: String(item.id || ''),
                    name: String(item.name || item.id || ''),
                })).filter((item) => item.id));
            }
        } catch {
            // Keep default built-in preset options when endpoint is unavailable.
        }
    };

    const openEditModal = (user) => {
        if (!canManageUserTarget(actorRole, user?.role)) return;
        try {
            setEditUser(user);
            setEditUsername(user.username || '');
            setEditEmail(user.email || '');
            const initialSubscriptionEmail = user.subscriptionEmail || user.email || '';
            setEditSubscriptionEmail(initialSubscriptionEmail);
            setEditSubscriptionFollowLogin(
                normalizeEmail(initialSubscriptionEmail) === normalizeEmail(user.email || '')
            );
            setEditEnabled(user.enabled !== false);
            setEditGroupId(String(user.groupId || ''));
            setEditInheritGroup(Boolean(user.groupId));
            setEditPassword('');
            setShowEditPassword(false);
            setEditSaving(false);

            // Pre-fill expiry: prefer earliest client expiry, else policy expiryTime (loaded below), else empty
            const cd = resolveUserClientData(user, clientsMap, onlineMap);
            let prefilled = '';
            if (cd && cd.expiryValues && cd.expiryValues.length > 0) {
                const earliest = Math.min(...cd.expiryValues);
                if (earliest > 0) prefilled = toLocalDateTimeString(earliest);
            }
            setEditExpiryDate(prefilled);
            setEditExpiryInitial(prefilled);

            void loadRuleTemplates();
            void loadEditUserPolicy(user, prefilled);

            setEditFormDirty(false);
            setEditOpen(true);
        } catch (err) {
            console.error('openEditModal failed:', err);
        }
    };

    const closeEditModal = () => {
        editPolicyRequestIdRef.current += 1;
        setEditOpen(false);
        setEditFormDirty(false);
        setEditUser(null);
        setEditSubscriptionEmail('');
        setEditSubscriptionFollowLogin(false);
        setEditSaving(false);
        setEditPolicyLoading(false);
        setEditPolicyError('');
    };

    const submitEdit = async (event) => {
        event.preventDefault();
        if (!editUser?.id || editPolicyLoading || editPolicyError) return;

        const username = String(editUsername || '').trim();
        if (!username) {
            toast.error(t('comp.users.usernameEmpty'));
            return;
        }

        const email = normalizeEmail(editEmail);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            toast.error(t('comp.users.emailInvalid'));
            return;
        }

        const subscriptionEmail = normalizeEmail(editSubscriptionEmail);
        if (subscriptionEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(subscriptionEmail)) {
            toast.error(t('comp.users.subEmailInvalid'));
            return;
        }

        const payload: any = { username, email, subscriptionEmail, groupId: editGroupId };
        const enabledChanged = editEnabled !== (editUser.enabled !== false);
        if (editPassword) {
            const passwordError = getPasswordPolicyError(editPassword, locale);
            if (passwordError) {
                toast.error(passwordError);
                return;
            }
            payload.password = editPassword;
        }

        setEditSaving(true);
        try {
            const res = await api.put(`/auth/users/${encodeURIComponent(editUser.id)}`, payload);
            if (!res.data?.success) {
                toast.error(res.data?.msg || t('comp.users.updateFailed'));
                setEditSaving(false);
                return;
            }

            // Update policy
            const updatedUser = res.data?.obj || {};
            const policyEmail = normalizeEmail(
                updatedUser.subscriptionEmail
                || updatedUser.email
                || editUser.subscriptionEmail
                || editUser.email
            );
            let policySyncFailedMessage = '';
            let policySyncPartialFailure = false;
            const newExpiryTime = editExpiryDate ? new Date(editExpiryDate).getTime() : 0;
            const expiryChanged = editExpiryDate !== editExpiryInitial;
            // Preserve overrideFields; add fields if the user has set a custom value while inheriting from a group
            const overrideFieldsNext = new Set(editOverrideFields || []);
            if (editGroupId && editInheritGroup) {
                if (expiryChanged) {
                    overrideFieldsNext.add('expiryTime');
                }
                const group = userGroups.find(g => String(g.id) === String(editGroupId));
                if (Number(editLimitIp) !== Number(group?.limitIp ?? 0)) overrideFieldsNext.add('limitIp');
                if (gigabytesInputToBytes(editTrafficLimitGb) !== Number(group?.trafficLimitBytes ?? 0)) overrideFieldsNext.add('trafficLimitBytes');
                if (kilobytesInputToBytesPerSecond(editSpeedLimitUp) !== Number(group?.speedLimitUp ?? 0)) overrideFieldsNext.add('speedLimitUp');
                if (kilobytesInputToBytesPerSecond(editSpeedLimitDown) !== Number(group?.speedLimitDown ?? 0)) overrideFieldsNext.add('speedLimitDown');
                if (Number(editTgId) !== Number(group?.tgId ?? 0)) overrideFieldsNext.add('tgId');
                if (editGroup.trim() !== String(group?.group || '').trim()) overrideFieldsNext.add('group');
                if (editComment.trim() !== String(group?.comment || '').trim()) overrideFieldsNext.add('comment');
                if (Number(editReset) !== Number(group?.reset ?? 0)) overrideFieldsNext.add('reset');
                if (editTrafficResetCycle !== String(group?.trafficResetCycle || 'none').toLowerCase()) {
                    overrideFieldsNext.add('trafficResetCycle');
                } else {
                    overrideFieldsNext.delete('trafficResetCycle');
                }
                if (editTrafficResetAnchor !== String(group?.trafficResetAnchor || 'calendar').toLowerCase()) {
                    overrideFieldsNext.add('trafficResetAnchor');
                } else {
                    overrideFieldsNext.delete('trafficResetAnchor');
                }
                const nextRuleTemplateId = editRuleTemplateId.trim();
                const groupRuleTemplateId = String(group?.subscriptionRuleTemplateId || '').trim();
                if (!nextRuleTemplateId || nextRuleTemplateId === groupRuleTemplateId) {
                    overrideFieldsNext.delete('subscriptionRuleTemplateId');
                } else {
                    overrideFieldsNext.add('subscriptionRuleTemplateId');
                }
            }
            if (policyEmail) {
                const serverScopeMode = editNoServerLimit ? 'all' : (editServerIds.length > 0 ? 'selected' : 'none');
                const protocolScopeMode = editNoProtocolLimit ? 'all' : (editProtocols.length > 0 ? 'selected' : 'none');
                try {
                    const policyPayload = {
                        inheritGroup: Boolean(editGroupId && editInheritGroup),
                        overrideFields: Array.from(overrideFieldsNext),
                        allowedServerIds: serverScopeMode === 'selected' ? editServerIds : [],
                        allowedProtocols: protocolScopeMode === 'selected' ? editProtocols : [],
                        serverScopeMode,
                        protocolScopeMode,
                        limitIp: normalizeLimitIp(editLimitIp),
                        trafficLimitBytes: gigabytesInputToBytes(editTrafficLimitGb),
                        expiryTime: newExpiryTime,
                        speedLimitUp: kilobytesInputToBytesPerSecond(editSpeedLimitUp),
                        speedLimitDown: kilobytesInputToBytesPerSecond(editSpeedLimitDown),
                        tgId: Number(editTgId) || 0,
                        group: editGroup.trim(),
                        comment: editComment.trim(),
                        reset: Number(editReset) || 0,
                        trafficResetCycle: editTrafficResetCycle || 'none',
                        trafficResetAnchor: editTrafficResetAnchor || 'calendar',
                        subscriptionRuleTemplateId: editRuleTemplateId.trim(),
                    };
                    const policyRes = await api.put(`/user-policy/${encodeURIComponent(policyEmail)}`, policyPayload);
                    policySyncPartialFailure = policyRes.data?.obj?.partialFailure === true;
                } catch (policyErr) {
                    policySyncFailedMessage = policyErr.response?.data?.msg || policyErr.message || t('comp.users.policySyncFailed');
                }
            }

            let statusSyncFailedMessage = '';
            let statusSyncPartialFailure = false;
            if (enabledChanged) {
                try {
                    const enabledRes = await api.put(`/auth/users/${encodeURIComponent(editUser.id)}/set-enabled`, {
                        enabled: editEnabled,
                    });
                    if (!enabledRes.data?.success) {
                        toast.error(enabledRes.data?.msg || t('comp.users.updateStatusFailed'));
                        setEditSaving(false);
                        return;
                    }
                    statusSyncPartialFailure = enabledRes.data?.obj?.partialFailure === true;
                } catch (enabledErr) {
                    statusSyncFailedMessage = enabledErr.response?.data?.msg || enabledErr.message || t('comp.users.updateStatusFailed');
                }
            }

            // Always push the expiry to the panel (server is no-op if user has no clients yet)
            let expiryUpdateMessage = '';
            let expirySyncCount = 0;
            let expirySyncTotal = 0;
            let expirySyncPartialFailure = false;
            if (expiryChanged) {
                try {
                    const expiryRes = await api.put(`/auth/users/${encodeURIComponent(editUser.id)}/update-expiry`, {
                        expiryTime: newExpiryTime,
                    });
                    if (expiryRes.data?.success) {
                        const r = expiryRes.data.obj || {};
                        expirySyncCount = Number(r.updated || 0);
                        expirySyncTotal = Number(r.total || 0);
                        expirySyncPartialFailure = Number(r.failed || 0) > 0;
                    } else {
                        expiryUpdateMessage = expiryRes.data?.msg || t('comp.users.expiryUpdateFailed');
                    }
                } catch (expiryErr) {
                    expiryUpdateMessage = expiryErr.response?.data?.msg || expiryErr.message || t('comp.users.expiryUpdateFailed');
                }
            }

            // Aggregate toast
            const errorMessages = [policySyncFailedMessage, statusSyncFailedMessage, expiryUpdateMessage].filter(Boolean);
            if (errorMessages.length > 0) {
                toast.error(t('comp.users.userUpdatedWithErrors', { errors: errorMessages.join(locale === 'en-US' ? '; ' : '；') }));
            } else if (policySyncPartialFailure || statusSyncPartialFailure || expirySyncPartialFailure) {
                const statusPart = enabledChanged ? t('comp.users.statusPart') : '';
                toast.success(t('comp.users.userUpdatedWithSyncFailed', { statusPart }));
            } else if (expiryChanged && expirySyncTotal > 0) {
                const statusPart = enabledChanged ? t('comp.users.statusPart') : '';
                toast.success(t('comp.users.userUpdatedFullSuccess', { statusPart, count: expirySyncCount }));
            } else {
                const statusPart = enabledChanged ? t('comp.users.statusPartAnd') : '';
                toast.success(t('comp.users.userUpdatedSuccessPart', { statusPart }));
            }

            closeEditModal();
            invalidateServerPanelDataCache();
            invalidateManagedUsersCache();
            await fetchGroups();
            await fetchData({ forceUsers: true });
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.users.updateFailed'));
        }
        setEditSaving(false);
    };

    const resetGroupForm = () => {
        setEditingGroup(null);
        setGroupName('');
        setGroupDescription('');
        setGroupEnabled(true);
        setGroupAllowedInboundKeys([]);
        setGroupLimitIp('0');
        setGroupTrafficLimitGb('0');
        setGroupTrafficResetCycle('none');
        setGroupTrafficResetAnchor('calendar');
        setGroupRuleTemplateId('');
        setGroupMemberIds([]);
        setGroupMemberQuery('');
        setGroupSaving(false);
    };

    const formatInboundAssignmentLabel = (inboundKey) => {
        const inbound = inboundByKey.get(String(inboundKey || '').trim());
        if (!inbound) return String(inboundKey || '').trim();
        const remark = inbound.remark || inbound.protocol || inbound.inboundId;
        return `${inbound.serverName} / ${remark}`;
    };

    const openGroupModal = (group = null) => {
        if (!canMutate) return;
        resetGroupForm();
        void loadRuleTemplates();
        if (group) {
            setEditingGroup(group);
            setGroupName(group.name || '');
            setGroupDescription(group.description || '');
            setGroupEnabled(group.enabled !== false);
            setGroupAllowedInboundKeys(Array.isArray(group.allowedInboundKeys) ? group.allowedInboundKeys : []);
            setGroupLimitIp(String(normalizeLimitIp(group.limitIp)));
            setGroupTrafficLimitGb(bytesToGigabytesInput(group.trafficLimitBytes));
            setGroupTrafficResetCycle(String(group.trafficResetCycle || 'none').toLowerCase());
            setGroupTrafficResetAnchor(String(group.trafficResetAnchor || 'calendar').toLowerCase());
            setGroupRuleTemplateId(String(group.subscriptionRuleTemplateId || ''));
            const memberIds = Array.isArray(group.memberIds) && group.memberIds.length > 0
                ? group.memberIds
                : users
                    .filter((user) => String(user?.groupId || '') === String(group.id || ''))
                    .map((user) => user.id);
            setGroupMemberIds(memberIds);
        }
        setGroupFormDirty(false);
        setGroupModalOpen(true);
    };

    const closeGroupModal = () => {
        setGroupModalOpen(false);
        setGroupFormDirty(false);
        resetGroupForm();
    };

    const toggleGroupArrayValue = (setter, value, checked) => {
        setter((prev) => {
            const current = Array.isArray(prev) ? prev : [];
            if (checked) return Array.from(new Set([...current, value]));
            return current.filter((item) => item !== value);
        });
    };

    const toggleGroupAllowedInbound = (inboundKey, checked) => {
        toggleGroupArrayValue(setGroupAllowedInboundKeys, inboundKey, checked);
    };

    const toggleGroupMember = (userId, checked) => {
        toggleGroupArrayValue(setGroupMemberIds, userId, checked);
    };

    const submitGroup = async (event) => {
        event.preventDefault();
        const allowedInboundKeys = groupAllowedInboundKeys;
        if (allowedInboundKeys.length === 0) {
            toast.error(t('comp.users.selectInbound'));
            return;
        }
        const name = String(groupName || '').trim() || formatInboundAssignmentLabel(allowedInboundKeys[0]);
        const payload = {
            name,
            description: groupDescription,
            enabled: groupEnabled,
            serverScopeMode: 'all',
            allowedServerIds: [],
            blockedServerIds: [],
            protocolScopeMode: 'all',
            allowedProtocols: [],
            allowedInboundKeys,
            blockedInboundKeys: [],
            limitIp: normalizeLimitIp(groupLimitIp),
            trafficLimitBytes: gigabytesInputToBytes(groupTrafficLimitGb),
            trafficResetCycle: groupTrafficResetCycle || 'none',
            trafficResetAnchor: groupTrafficResetAnchor || 'calendar',
            subscriptionRuleTemplateId: groupRuleTemplateId.trim(),
            memberUserIds: groupMemberIds,
        };

        setGroupSaving(true);
        try {
            const res = editingGroup?.id
                ? await api.put(`/user-groups/${encodeURIComponent(editingGroup.id)}`, payload)
                : await api.post('/user-groups', payload);
            if (!res.data?.success) {
                toast.error(res.data?.msg || t('comp.users.saveGroupFailed'));
                setGroupSaving(false);
                return;
            }
            const sync = res.data?.obj?.sync;
            if (Number(sync?.failedUsers || 0) > 0) {
                toast.error(res.data?.msg || t('comp.users.groupSavedWithSyncFailed'));
            } else {
                const syncedCount = sync?.syncedUsers || 0;
                toast.success(res.data?.msg || t('comp.users.groupSavedSuccess', { count: syncedCount }));
            }
            closeGroupModal();
            await fetchGroups();
            invalidateServerPanelDataCache();
            invalidateManagedUsersCache();
            await fetchData({ forceUsers: true, forceStats: true });
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.users.saveGroupFailed'));
        }
        setGroupSaving(false);
    };

    const handleDeleteGroup = async (group) => {
        if (!canMutate) return;
        const ok = await confirmAction({
            title: t('comp.users.deleteGroupTitle'),
            message: t('comp.users.deleteGroupMessage', { name: group.name }),
            details: t('comp.users.deleteGroupDetails'),
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;
        try {
            const res = await api.delete(`/user-groups/${encodeURIComponent(group.id)}`);
            if (res.data?.success) {
                toast.success(res.data?.msg || t('comp.users.groupDeletedSuccess'));
                await fetchGroups();
                invalidateServerPanelDataCache();
                invalidateManagedUsersCache();
                await fetchData({ forceUsers: true, forceStats: true });
            } else {
                toast.error(res.data?.msg || t('comp.users.deleteGroupFailed'));
            }
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.users.deleteGroupFailed'));
        }
    };

    const handleSyncGroup = async (group) => {
        if (!canMutate) return;
        try {
            const res = await api.post(`/user-groups/${encodeURIComponent(group.id)}/sync`);
            const syncResult = res.data?.obj?.sync || {};
            if (Number(syncResult.failedUsers || 0) > 0) {
                toast.error(res.data?.msg || t('comp.users.groupSyncFailed'));
            } else {
                const syncedCount = syncResult.syncedUsers || 0;
                toast.success(res.data?.msg || t('comp.users.groupSyncSuccess', { count: syncedCount }));
            }
            await fetchGroups();
            invalidateServerPanelDataCache();
            invalidateManagedUsersCache();
            await fetchData({ forceUsers: true, forceStats: true });
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.users.groupSyncFailedTotal'));
        }
    };

    // --- Create user modal ---
    const openCreateModal = () => {
        if (!canMutate) return;
        setCreateUsername('');
        setCreateEmail('');
        setCreatePassword(generateSecurePassword());
        setCreateGroupId('');
        setCreateRole('user');
        setCreateProvisionAfterCreate(true);
        setCreateSaving(false);
        setCreateFormDirty(false);
        setCreateOpen(true);
    };

    const closeCreateModal = () => {
        setCreateOpen(false);
        setCreateFormDirty(false);
        setCreateSaving(false);
    };

    const openCreateModalRef = useRef(openCreateModal);
    openCreateModalRef.current = openCreateModal;

    useEffect(() => {
        if (!canMutate) return;
        if (searchParams.get('action') !== 'create') return;
        openCreateModalRef.current();
        const nextParams = new URLSearchParams(searchParams);
        nextParams.delete('action');
        setSearchParams(nextParams, { replace: true });
    }, [canMutate, searchParams, setSearchParams]);

    const submitCreate = async (event) => {
        event.preventDefault();
        const username = String(createUsername || '').trim();
        const email = normalizeEmail(createEmail);
        const password = String(createPassword || '');

        if (!username) { toast.error(t('comp.users.usernameEmpty')); return; }
        if (!password) { toast.error(t('comp.users.passwordEmpty')); return; }
        const passwordError = getPasswordPolicyError(password, locale);
        if (passwordError) { toast.error(passwordError); return; }
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            toast.error(t('comp.users.emailInvalid'));
            return;
        }

        setCreateSaving(true);
        try {
            const res = await api.post('/auth/users', {
                username,
                password,
                role: canManageStaff ? createRole : 'user',
                email,
                subscriptionEmail: email,
                groupId: createGroupId,
            });
            if (!res.data?.success || !res.data?.obj) {
                toast.error(res.data?.msg || t('comp.users.createFailed'));
                setCreateSaving(false);
                return;
            }

            const createdUser = res.data.obj;
            toast.success(t('comp.users.userCreatedSuccess', { username: createdUser.username || username }));
            closeCreateModal();
            invalidateServerPanelDataCache();
            invalidateManagedUsersCache();
            await fetchGroups();
            await fetchData({ forceUsers: true });

            if (createProvisionAfterCreate) {
                const targetEmail = normalizeEmail(createdUser.subscriptionEmail || createdUser.email);
                if (!targetEmail) {
                    toast(t('comp.users.createdNoEmail'));
                } else {
                    openProvisionModal(createdUser);
                }
            }
        } catch (err) {
            toast.error(err.response?.data?.msg || err.message || t('comp.users.createFailed'));
            setCreateSaving(false);
        }
    };

    const openEditModalRef = useRef(openEditModal);
    openEditModalRef.current = openEditModal;

    // Auto-open edit modal from URL query param
    useEffect(() => {
        const editId = searchParams.get('edit');
        if (editId && users.length > 0 && !loading) {
            const targetUser = users.find(u => u.id === editId);
            if (targetUser && canManageUserTarget(actorRole, targetUser.role)) {
                openEditModalRef.current(targetUser);
                setSearchParams({}, { replace: true });
            }
        }
    }, [actorRole, users, loading, searchParams, setSearchParams]);

    const openGuestModal = () => {
        if (!canMutate) return;
        setGuestResult(null);
        setGuestNote((prev) => (
            !prev || prev === '访客临时体验' || prev === 'Guest temporary pass'
                ? getDefaultGuestNote(locale)
                : prev
        ));
        setGuestModalOpen(true);
    };

    const handleCreateGuestPass = async () => {
        setGuestCreating(true);
        try {
            const res = await api.post('/users/guest-pass', {
                durationHours: guestDuration,
                trafficLimitGb: guestTrafficGb,
                note: guestNote,
            });
            if (res.data?.success && res.data?.obj) {
                setGuestResult(res.data.obj);
                toast.success(locale === 'en-US' ? 'Guest pass created' : '访客试用码已创建');
                fetchData({ forceUsers: true });
            } else {
                throw new Error(res.data?.msg || (locale === 'en-US' ? 'Failed to create guest pass' : '创建失败'));
            }
        } catch (err: any) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Failed to create guest pass' : '创建访客试用码失败', locale));
        } finally {
            setGuestCreating(false);
        }
    };

    return (
        <>
            <Header
                title={t('pages.usersHub.title')}
            />
            <div className="page-content page-enter page-content--wide users-page">
                <div
                    className="tabs users-tabs mb-6"
                    role="tablist"
                    aria-label={t('pages.usersHub.tabs.ariaLabel')}
                    onKeyDown={(e) => handleRovingTabKeyDown(
                        e,
                        [{ id: 'users' }, { id: 'groups' }],
                        activeDirectoryView,
                        setActiveDirectoryView
                    )}
                >
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeDirectoryView === 'users'}
                        tabIndex={activeDirectoryView === 'users' ? 0 : -1}
                        className={`tab users-tab ${activeDirectoryView === 'users' ? 'active' : ''}`}
                        onClick={() => setActiveDirectoryView('users')}
                    >
                        <HiOutlineUsers /> {t('pages.usersHub.tabs.users')}
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeDirectoryView === 'groups'}
                        tabIndex={activeDirectoryView === 'groups' ? 0 : -1}
                        className={`tab users-tab ${activeDirectoryView === 'groups' ? 'active' : ''}`}
                        onClick={() => setActiveDirectoryView('groups')}
                    >
                        <HiOutlineUserGroup /> {t('pages.usersHub.tabs.groups')}
                    </button>
                </div>
                {activeDirectoryView === 'users' ? (
                <>
                <ListToolbar
                    className="users-toolbar glass-panel mb-6"
                    filters={(
                        <div className="users-filter-composite">
                            <div className="account-search-shell flex-1 max-w-sm">
                                <HiOutlineMagnifyingGlass className="account-search-icon" />
                                <input name="usersHubToolbarSearchPlaceholder"
                                    className="form-input account-search-input"
                                    aria-label={t('pages.usersHub.toolbar.searchPlaceholder')}
                                    placeholder={t('pages.usersHub.toolbar.searchPlaceholder')}
                                    value={searchTerm}
                                    onChange={(e) => setSearchTerm(e.target.value)}
                                />
                            </div>
                            <div className="filter-chips-bar" role="group" aria-label={locale === 'en-US' ? 'Status filter' : '状态筛选'}>
                                <button
                                    type="button"
                                    className={`filter-chip ${statusFilter === 'all' ? 'active' : ''}`}
                                    onClick={() => setStatusFilter('all')}
                                >
                                    <span>{t('pages.usersHub.toolbar.allStatus')}</span>
                                    <span className="filter-chip-count">{statusCounts.total}</span>
                                </button>
                                <button
                                    type="button"
                                    className={`filter-chip ${statusFilter === 'active' || statusFilter === 'enabled' ? 'active' : ''}`}
                                    onClick={() => setStatusFilter('active')}
                                >
                                    <span className="filter-chip-dot dot-success" />
                                    <span>{t('pages.usersHub.toolbar.statusActive')}</span>
                                    <span className="filter-chip-count count-success">{statusCounts.active}</span>
                                </button>
                                <button
                                    type="button"
                                    className={`filter-chip ${statusFilter === 'warning_traffic' ? 'active' : ''} ${statusCounts.warningTraffic === 0 ? 'is-empty' : ''}`}
                                    onClick={() => setStatusFilter('warning_traffic')}
                                >
                                    <span className="filter-chip-dot dot-warning" />
                                    <span>{locale === 'en-US' ? 'Traffic >80%' : '流量预警'}</span>
                                    <span className="filter-chip-count count-warning">{statusCounts.warningTraffic}</span>
                                </button>
                                <button
                                    type="button"
                                    className={`filter-chip ${statusFilter === 'expiring' ? 'active' : ''} ${statusCounts.expiring === 0 ? 'is-empty' : ''}`}
                                    onClick={() => setStatusFilter('expiring')}
                                >
                                    <span className="filter-chip-dot dot-warning" />
                                    <span>{locale === 'en-US' ? 'Expiring <7d' : '即将到期'}</span>
                                    <span className="filter-chip-count count-warning">{statusCounts.expiring}</span>
                                </button>
                                <button
                                    type="button"
                                    className={`filter-chip ${statusFilter === 'expired' ? 'active' : ''} ${statusCounts.expired === 0 ? 'is-empty' : ''}`}
                                    onClick={() => setStatusFilter('expired')}
                                >
                                    <span className="filter-chip-dot dot-danger" />
                                    <span>{locale === 'en-US' ? 'Expired' : '已过期'}</span>
                                    <span className="filter-chip-count count-danger">{statusCounts.expired}</span>
                                </button>
                                <button
                                    type="button"
                                    className={`filter-chip ${statusFilter === 'disabled' ? 'active' : ''}`}
                                    onClick={() => setStatusFilter('disabled')}
                                >
                                    <span className="filter-chip-dot dot-muted" />
                                    <span>{t('pages.usersHub.toolbar.statusDisabled')}</span>
                                    <span className="filter-chip-count">{statusCounts.disabled}</span>
                                </button>
                            </div>
                        </div>
                    )}
                    summary={(
                        <div className="text-sm text-muted users-toolbar-summary">
                            {statsLoading
                                ? t('pages.usersHub.toolbar.summaryWithSync', { sync: syncingCopy.summary, visible: enrichedUsers.length, total: users.length })
                                : t('pages.usersHub.toolbar.summary', { visible: enrichedUsers.length, total: users.length })}
                        </div>
                    )}
                    actions={(
                        <>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportCSV} title={t('pages.usersHub.toolbar.exportTitle')}>
                            <HiOutlineArrowDownTray /> {t('pages.usersHub.toolbar.export')}
                        </button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => fetchData({ forceUsers: true })} title={t('pages.usersHub.toolbar.refreshTitle')}>
                            <HiOutlineArrowPath /> {t('pages.usersHub.toolbar.refresh')}
                        </button>
                        {canMutate && (
                            <>
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm flex items-center gap-1"
                                    onClick={openGuestModal}
                                    title={locale === 'en-US' ? 'Guest Pass (Temporary Trial)' : '生成临时访客试用码'}
                                >
                                    <HiOutlineTicket />
                                    <span>{locale === 'en-US' ? 'Guest Pass' : '访客试用码'}</span>
                                </button>
                                <button type="button" className="btn btn-primary btn-sm" onClick={openCreateModal} title={t('pages.usersHub.toolbar.addAccountTitle')}>
                                    <HiOutlineUserPlus /> {t('pages.usersHub.toolbar.addAccount')}
                                </button>
                            </>
                        )}
                        </>
                    )}
                />

                {partialErrors.length > 0 && !primaryError && !loading && (
                    <div className="glass-panel mb-4 users-degraded-panel" role="status">
                        <div className="text-sm font-semibold users-degraded-title">{t('comp.users.degradedDataTitle')}</div>
                        <div className="text-sm text-muted users-degraded-copy">{t('comp.users.degradedDataIntro')}</div>
                        <div className="text-xs text-muted users-degraded-detail">{summarizePartialErrors(partialErrors, t)}</div>
                    </div>
                )}

                {canMutate && selectedIds.size > 0 && (
                    <div className="bulk-toolbar mb-4 users-bulk-toolbar">
                        <span className="bulk-toolbar-count">{t('pages.usersHub.toolbar.selected', { count: selectedIds.size })}</span>
                        <button type="button" className={bulkToggleClassName} onClick={() => handleBulkSetEnabled(bulkToggleEnable)} disabled={bulkLoading}>
                            {bulkLoading ? <span className="spinner" /> : bulkToggleIcon} {bulkToggleLabel}
                        </button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedIds(new Set())} disabled={bulkLoading}>
                            {t('pages.usersHub.toolbar.deselect')}
                        </button>
                    </div>
                )}

                {isCompactLayout ? (
                    <div className="users-mobile-list">
                        <div className="users-mobile-list-head glass-panel">
                            {canMutate ? (
                                <label className="users-mobile-list-toggle">
                                    <input name="usersHubUsersHubSelectAllRows"
                                        type="checkbox"
                                        aria-label={t('pages.usersHub.selectAllRows')}
                                        checked={selectableUsers.length > 0 && selectableUsers.every((u) => selectedIds.has(u.id))}
                                        disabled={selectableUsers.length === 0}
                                        onChange={toggleSelectAll}
                                    />
                                    <span>{t('pages.usersHub.mobileSelectAll')}</span>
                                </label>
                            ) : <span />}
                            <button
                                type="button"
                                className="table-sort-button users-sequence-sort-button"
                                onClick={() => setSequenceDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
                                aria-label={sequenceDirection === 'asc' ? t('pages.usersHub.sortDesc') : t('pages.usersHub.sortAsc')}
                            >
                                <span>{t('pages.usersHub.cols.sequence')}</span>
                                <span className="table-sort-button-icon" aria-hidden="true">
                                    {sequenceDirection === 'asc' ? <HiOutlineChevronUp /> : <HiOutlineChevronDown />}
                                </span>
                            </button>
                        </div>
                        {loading ? (
                            <div className="glass-panel p-4"><SkeletonTable rows={5} cols={1} /></div>
                        ) : primaryError ? (
                            <div className="table-container p-4">
                                <EmptyState
                                    title={t('comp.users.userListLoadFailedTitle')}
                                    subtitle={primaryError}
                                    action={<button type="button" className="btn btn-secondary btn-sm" onClick={() => fetchData({ forceUsers: true })}><HiOutlineArrowPath /> {t('pages.usersHub.retryAfterRefresh')}</button>}
                                />
                            </div>
                        ) : enrichedUsers.length === 0 ? (
                            <div className="table-container p-4">
                                <EmptyState
                                    title={searchTerm ? t('comp.users.noMatchUsersTitle') : t('comp.users.noUsersTitle')}
                                    subtitle={searchTerm ? t('comp.users.noMatchUsersSubtitle') : t('comp.users.noUsersSubtitle')}
                                    action={searchTerm || statusFilter !== 'all'
                                        ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setSearchTerm(''); setStatusFilter('all'); }}>{t('pages.usersHub.clearFilters')}</button>
                                        : canMutate
                                            ? <button type="button" className="btn btn-primary btn-sm" onClick={openCreateModal}><HiOutlineUserPlus /> {t('pages.usersHub.toolbar.addAccount')}</button>
                                            : undefined}
                                />
                            </div>
                        ) : (
                            enrichedUsers.map((user, index) => renderMobileUserCard(user, index))
                        )}
                    </div>
                ) : loading ? (
                    <div className="table-container p-4">
                        <SkeletonTable rows={8} cols={canMutate ? 9 : 8} colTemplate={canMutate ? '40px 88px 236px 120px 170px 90px 120px 144px 144px' : '88px 236px 120px 170px 90px 120px 144px 144px'} />
                    </div>
                ) : primaryError ? (
                    <div className="table-container p-4">
                        <EmptyState
                            title={t('comp.users.userListLoadFailedTitle')}
                            subtitle={primaryError}
                            action={<button type="button" className="btn btn-secondary btn-sm" onClick={() => fetchData({ forceUsers: true })}><HiOutlineArrowPath /> {t('pages.usersHub.retryAfterRefresh')}</button>}
                        />
                    </div>
                ) : enrichedUsers.length === 0 ? (
                    <div className="table-container p-4">
                        <EmptyState
                            title={searchTerm ? t('comp.users.noMatchUsersTitle') : t('comp.users.noUsersTitle')}
                            subtitle={searchTerm ? t('comp.users.noMatchUsersSubtitle') : t('comp.users.noUsersSubtitle')}
                            action={searchTerm || statusFilter !== 'all'
                                ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setSearchTerm(''); setStatusFilter('all'); }}>{t('pages.usersHub.clearFilters')}</button>
                                : canMutate
                                    ? <button type="button" className="btn btn-primary btn-sm" onClick={openCreateModal}><HiOutlineUserPlus /> {t('pages.usersHub.toolbar.addAccount')}</button>
                                    : undefined}
                        />
                    </div>
                ) : (
                    <div className="table-container" role="region" aria-label={t('comp.common.dataTable')} tabIndex={0}>
                        <table className="table users-table">
                            <thead>
                                <tr>
                                    {canMutate && (
                                        <th className="users-select-column">
                                            <input name="usersHubUsersHubSelectAllRows2"
                                                type="checkbox"
                                                aria-label={t('pages.usersHub.selectAllRows')}
                                                checked={selectableUsers.length > 0 && selectableUsers.every((u) => selectedIds.has(u.id))}
                                                disabled={selectableUsers.length === 0}
                                                onChange={toggleSelectAll}
                                            />
                                        </th>
                                    )}
                                    <th className="users-sequence-column">
                                        <button
                                            type="button"
                                            className="table-sort-button users-sequence-sort-button"
                                            onClick={() => handleSort('sequence')}
                                            aria-label={sequenceDirection === 'asc' ? t('pages.usersHub.sortDesc') : t('pages.usersHub.sortAsc')}
                                        >
                                            <span>{t('pages.usersHub.cols.sequence')}</span>
                                            <span className="table-sort-button-icon" aria-hidden="true">
                                                {sequenceDirection === 'asc' ? <HiOutlineChevronUp /> : <HiOutlineChevronDown />}
                                            </span>
                                        </button>
                                    </th>
                                    <th className="users-identity-column">
                                        <button
                                            type="button"
                                            className="table-sort-button"
                                            onClick={() => handleSort('account')}
                                        >
                                            <span>{t('pages.usersHub.cols.account')}</span>
                                            {sortBy === 'account' && (
                                                <span className="table-sort-button-icon" aria-hidden="true">
                                                    {sortDirection === 'asc' ? <HiOutlineChevronUp /> : <HiOutlineChevronDown />}
                                                </span>
                                            )}
                                        </button>
                                    </th>
                                    <th className="table-cell-center users-status-column">{t('pages.usersHub.cols.status')}</th>
                                    <th className="table-cell-center users-online-column">{t('pages.usersHub.cols.online')}</th>
                                    <th className="table-cell-center users-node-count-column">{t('pages.usersHub.cols.nodeCount')}</th>
                                    <th className="users-traffic-column">
                                        <button
                                            type="button"
                                            className="table-sort-button"
                                            onClick={() => handleSort('traffic')}
                                        >
                                            <span>{t('pages.usersHub.cols.traffic')}</span>
                                            {sortBy === 'traffic' && (
                                                <span className="table-sort-button-icon" aria-hidden="true">
                                                    {sortDirection === 'asc' ? <HiOutlineChevronUp /> : <HiOutlineChevronDown />}
                                                </span>
                                            )}
                                        </button>
                                    </th>
                                    <th className="table-cell-center users-expiry-column">
                                        <button
                                            type="button"
                                            className="table-sort-button mx-auto"
                                            onClick={() => handleSort('expiry')}
                                        >
                                            <span>{t('pages.usersHub.cols.expiry')}</span>
                                            {sortBy === 'expiry' && (
                                                <span className="table-sort-button-icon" aria-hidden="true">
                                                    {sortDirection === 'asc' ? <HiOutlineChevronUp /> : <HiOutlineChevronDown />}
                                                </span>
                                            )}
                                        </button>
                                    </th>
                                    <th className="table-cell-actions users-actions-column">{t('pages.usersHub.cols.actions')}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {enrichedUsers.map((user, index) => {
                                    const sequenceNumber = sequenceDirection === 'asc'
                                        ? index + 1
                                        : enrichedUsers.length - index;
                                    const displayEmail = user.email || user.subscriptionEmail || '';
                                    const groupLabel = user.groupName || userGroupMap.get(String(user.groupId || ''))?.name || '';
                                    const effectiveExpiry = getEffectiveUserExpiry(user);
                                    const userExpiryLabel = user.statsPending
                                        ? syncingCopy.detail
                                        : effectiveExpiry > 0
                                            ? formatDateOnly(effectiveExpiry)
                                            : user.clientData.count > 0
                                                ? formatExpiryLabel(user.clientData.expiryValues, t)
                                                : t('pages.usersHub.notProvisioned');
                                    const effectiveLimit = resolveEffectiveTrafficLimit(user);
                                    const totalUsed = resolveClientUsed(user.clientData);
                                    const trafficTitle = user.statsPending
                                        ? syncingCopy.detail
                                        : (totalUsed > 0 || effectiveLimit > 0)
                                            ? (effectiveLimit > 0
                                                ? `${formatBytes(totalUsed)} / ${formatBytes(effectiveLimit)} (${formatUsagePercentLabel(totalUsed, effectiveLimit)})`
                                                : t('comp.users.totalTrafficTitle', { total: formatBytes(totalUsed) }))
                                            : '—';
                                    const canManageTarget = canManageUserTarget(actorRole, user.role);
                                    return (
                                        <tr
                                            key={user.id}
                                            className={`users-row ${selectedIds.has(user.id) ? 'users-row-selected table-row-selected' : ''}${canMutate && canManageTarget && selectedIds.size > 0 ? ' table-row-selectable' : ''}`}
                                            onClick={canMutate && canManageTarget && selectedIds.size > 0 ? () => toggleSelect(user.id) : undefined}
                                        >
                                                {canMutate && (
                                                    <td className="mobile-checkbox-cell users-select-cell" data-label="" onClick={(e) => e.stopPropagation()}>
                                                        <input name={`usersHubField2-${index}`}
                                                            type="checkbox"
                                                            aria-label={t('pages.usersHub.selectUser', { name: user.username || user.email || user.id })}
                                                            checked={selectedIds.has(user.id)}
                                                            disabled={!canManageTarget}
                                                            onChange={() => toggleSelect(user.id)}
                                                        />
                                                    </td>
                                                )}
                                                <td data-label={t('pages.usersHub.cols.sequence')} onClick={(e) => e.stopPropagation()}>
                                                    <span className="cell-mono users-sequence-number">{sequenceNumber}</span>
                                                </td>
                                                <td
                                                    data-label={t('pages.usersHub.cols.account')}
                                                    className="users-identity-cell"
                                                >
                                                    <button
                                                        type="button"
                                                        className="table-cell-link table-cell-link-button users-identity-link"
                                                        title={displayEmail ? `${user.username}\n${displayEmail}` : user.username}
                                                        onClick={(e) => { e.stopPropagation(); navigate(`/clients/${user.id}`); }}
                                                    >
                                                        <span className="user-avatar-badge" aria-hidden="true">
                                                            {String(user.username || user.email || 'U').slice(0, 1).toUpperCase()}
                                                        </span>
                                                        <span className="users-identity-copy">
                                                            <span className="users-identity-primary">{user.username}</span>
                                                            <span className={`users-identity-secondary${displayEmail ? '' : ' is-empty'}`}>
                                                                {displayEmail || t('comp.users.unsetEmail')}
                                                            </span>
                                                            {groupLabel ? <span className="badge badge-info text-xs mt-1">{groupLabel}</span> : null}
                                                        </span>
                                                    </button>
                                                </td>
                                                <td data-label={t('pages.usersHub.cols.status')} className="table-cell-center users-status-cell">
                                                    <span className={`badge ${user.status.badge}`}>{user.status.label}</span>
                                                </td>
                                                <td data-label={t('pages.usersHub.cols.online')} className="table-cell-center users-online-cell">
                                                    <div className="flex items-center justify-center gap-2 flex-wrap users-online-stack">
                                                        <span className={`badge ${user.onlineStatus.badge}`}>{user.onlineStatus.label}</span>
                                                        {user.onlineStatus.detail ? <span className="text-xs text-muted font-mono whitespace-nowrap">{user.onlineStatus.detail}</span> : null}
                                                    </div>
                                                </td>
                                                <td data-label={t('pages.usersHub.cols.nodeCount')} className="table-cell-center users-node-count-cell">
                                                    {user.statsPending ? (
                                                        <span className="text-xs text-muted">{syncingCopy.status}</span>
                                                    ) : (user.clientData.count || '—')}
                                                </td>
                                                <td
                                                    data-label={t('pages.usersHub.cols.traffic')}
                                                    className="table-cell-right users-traffic-cell"
                                                    title={trafficTitle}
                                                >
                                                    {renderUserTrafficCell(user, 'table')}
                                                </td>
                                                <td
                                                    data-label={t('pages.usersHub.cols.expiry')}
                                                    className="cell-mono table-cell-center users-expiry-cell"
                                                    title={user.statsPending ? syncingCopy.detail : (user.clientData.count > 0 ? userExpiryLabel : '—')}
                                                >
                                                    {user.statsPending ? (
                                                        <span className="text-xs text-muted">{syncingCopy.detail}</span>
                                                    ) : (user.clientData.count > 0 ? userExpiryLabel : '—')}
                                                </td>
                                                <td data-label={t('pages.usersHub.cols.actions')} className="table-cell-actions users-actions-cell" onClick={(e) => e.stopPropagation()}>
                                                    <div className="flex items-center justify-end gap-2 flex-wrap users-row-actions">
                                                        {renderUserActionButtons(user)}
                                                    </div>
                                                </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
                </>
                ) : (
                    <>
                    <ListToolbar
                        className="groups-toolbar glass-panel mb-6"
                        filters={(
                            <div>
                                <div className="text-sm font-semibold">{t('pages.usersHub.groups.toolbarTitle')}</div>
                                <div className="text-xs text-muted">{t('pages.usersHub.groups.toolbarSubtitle')}</div>
                            </div>
                        )}
                        actions={canMutate ? (
                            <button type="button" className="btn btn-primary btn-sm" onClick={() => openGroupModal()}>
                                <HiOutlineUserGroup /> {t('pages.usersHub.groups.newGroup')}
                            </button>
                        ) : null}
                    />
                    <Table
                        loading={groupsLoading}
                        rows={4}
                        cols={canMutate ? 5 : 4}
                        empty={userGroups.length === 0}
                        emptyStateProps={{
                            title: t('pages.usersHub.groups.emptyTitle'),
                            subtitle: t('pages.usersHub.groups.emptySubtitle'),
                            action: canMutate ? (
                                <button type="button" className="btn btn-primary btn-sm" onClick={() => openGroupModal()}>
                                    <HiOutlineUserGroup /> {t('pages.usersHub.groups.newGroup')}
                                </button>
                            ) : undefined,
                        }}
                        headers={canMutate ? [
                            t('pages.usersHub.groups.cols.name'),
                            t('pages.usersHub.groups.cols.inbounds'),
                            t('pages.usersHub.groups.cols.members'),
                            t('pages.usersHub.groups.cols.limits'),
                            <th key="actions" className="table-cell-actions">{t('pages.usersHub.groups.cols.actions')}</th>
                        ] : [
                            t('pages.usersHub.groups.cols.name'),
                            t('pages.usersHub.groups.cols.inbounds'),
                            t('pages.usersHub.groups.cols.members'),
                            t('pages.usersHub.groups.cols.limits'),
                        ]}
                    >
                        {userGroups.map((group) => {
                            const inboundKeys = Array.isArray(group.allowedInboundKeys) ? group.allowedInboundKeys : [];
                            const inboundLabels = inboundKeys.slice(0, 3).map(formatInboundAssignmentLabel);
                            const memberPreview = Array.isArray(group.members)
                                ? group.members.slice(0, 3).map((member) => member.username).filter(Boolean)
                                : [];
                            const separator = locale === 'en-US' ? ', ' : '，';
                            return (
                                <tr key={group.id}>
                                    <td>
                                        <div className="font-medium">{group.name}</div>
                                        <div className="text-xs text-muted">
                                            {group.description || (group.enabled === false ? t('pages.usersHub.groups.statusDisabled') : t('pages.usersHub.groups.statusActive'))}
                                        </div>
                                    </td>
                                    <td>
                                        <div className="flex flex-col gap-1">
                                            <span className="badge badge-info w-fit">{t('pages.usersHub.groups.inboundsCount', { count: inboundKeys.length })}</span>
                                            <span className="text-xs text-muted">
                                                {inboundLabels.length > 0
                                                    ? `${inboundLabels.join(separator)}${inboundKeys.length > inboundLabels.length ? t('pages.usersHub.groups.inboundsMore', { count: inboundKeys.length - inboundLabels.length }) : ''}`
                                                    : t('pages.usersHub.groups.noInbounds')}
                                            </span>
                                        </div>
                                    </td>
                                    <td>
                                        <div className="flex flex-col gap-1">
                                            <span>{group.memberCount || 0}</span>
                                            {memberPreview.length > 0 ? (
                                                <span className="text-xs text-muted">
                                                    {memberPreview.join(separator)}{group.memberCount > memberPreview.length ? t('pages.usersHub.groups.membersMore', { count: group.memberCount - memberPreview.length }) : ''}
                                                </span>
                                            ) : <span className="text-xs text-muted">{t('pages.usersHub.groups.noMembers')}</span>}
                                        </div>
                                    </td>
                                    <td>
                                        <div className="flex gap-2 flex-wrap">
                                            <span className="badge badge-neutral">{t('pages.usersHub.groups.limitIp', { count: group.limitIp || 0 })}</span>
                                            <span className="badge badge-neutral">
                                                {t('pages.usersHub.groups.limitTraffic', { limit: group.trafficLimitBytes ? formatBytes(group.trafficLimitBytes) : t('pages.usersHub.groups.limitTrafficNone') })}
                                            </span>
                                        </div>
                                    </td>
                                    {canMutate && (
                                        <td className="table-cell-actions">
                                            <div className="flex gap-2 flex-wrap justify-end">
                                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleSyncGroup(group)}><HiOutlineArrowPath /> {t('pages.usersHub.groups.actionSync')}</button>
                                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => openGroupModal(group)}><HiOutlinePencilSquare /> {t('pages.usersHub.groups.actionEdit')}</button>
                                                <button type="button" className="btn btn-danger btn-sm" onClick={() => handleDeleteGroup(group)}><HiOutlineTrash /> {t('pages.usersHub.groups.actionDelete')}</button>
                                            </div>
                                        </td>
                                    )}
                                </tr>
                            );
                        })}
                    </Table>
                    </>
                )}
            </div>

            {canMutate && groupModalOpen && (
                <ModalShell isOpen={groupModalOpen} onClose={groupSaving ? () => {} : closeGroupModal} isDirty={groupFormDirty} closeRef={groupCloseRef}>
                    <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <div className="modal-title-group">
                                <h3 className="modal-title">{editingGroup ? t('pages.usersHub.groups.modal.titleEdit') : t('pages.usersHub.groups.modal.titleNew')}</h3>
                                <ModalDirtyBadge show={groupFormDirty} />
                            </div>
                            <button type="button" className="modal-close" onClick={() => (groupCloseRef.current ? groupCloseRef.current() : closeGroupModal())} disabled={groupSaving} aria-label={t('pages.usersHub.groups.modal.close')} title={t('pages.usersHub.groups.modal.close')}><HiOutlineXMark /></button>
                        </div>
                        <form
                            onSubmit={submitGroup}
                            onChange={(e) => {
                                const target = e.target as HTMLInputElement | null;
                                if (target?.name === 'usersHubGroupMemberQuery') return;
                                setGroupFormDirty(true);
                            }}
                        >
                            <div className="modal-body">
                                <div className="grid-auto-280-tight">
                                    <div className="form-group">
                                        <label htmlFor="users-hub-modal-name-label" className="form-label">{t('pages.usersHub.groups.modal.nameLabel')}</label>
                                        <input id="users-hub-modal-name-label" name="usersHubModalNameLabel" className="form-input" value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder={t('pages.usersHub.groups.modal.namePlaceholder')} />
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="users-hub-modal-status-label" className="form-label">{t('pages.usersHub.groups.modal.statusLabel')}</label>
                                        <select id="users-hub-modal-status-label" name="usersHubModalStatusLabel" className="form-select" value={groupEnabled ? 'enabled' : 'disabled'} onChange={(e) => setGroupEnabled(e.target.value === 'enabled')}>
                                            <option value="enabled">{t('pages.usersHub.groups.modal.statusEnable')}</option>
                                            <option value="disabled">{t('pages.usersHub.groups.modal.statusDisable')}</option>
                                        </select>
                                    </div>
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-modal-description-label" className="form-label">{t('pages.usersHub.groups.modal.descriptionLabel')}</label>
                                    <input id="users-hub-modal-description-label" name="usersHubModalDescriptionLabel" className="form-input" value={groupDescription} onChange={(e) => setGroupDescription(e.target.value)} placeholder={t('pages.usersHub.groups.modal.descriptionPlaceholder')} />
                                </div>

                                <div className="mb-3">
                                    <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
                                        <div>
                                            <div className="text-sm font-medium">{t('pages.usersHub.groups.modal.stepInbounds')}</div>
                                            <div className="text-xs text-muted">{t('pages.usersHub.groups.modal.stepInboundsHint')}</div>
                                        </div>
                                        <span className="badge badge-info">{t('pages.usersHub.groups.modal.selectedCount', { count: groupAllowedInboundKeys.length })}</span>
                                    </div>
                                    <div className="list-selection-container">
                                        {allInbounds.length === 0 ? (
                                            <EmptyState title={t('pages.usersHub.groups.modal.noAvailableInbounds')} size="compact" />
                                        ) : allInbounds.map((inbound) => {
                                            const srv = serverById.get(String(inbound.serverId || '').trim()) || { name: inbound.serverName, countryCode: inbound.serverCountryCode };
                                            const inboundName = inbound.remark || inbound.protocol;
                                            return (
                                                <label key={inbound.key} className="list-selection-item">
                                                    <input name="usersHubField3"
                                                        type="checkbox"
                                                        checked={groupAllowedInboundKeys.includes(inbound.key)}
                                                        onChange={(e) => toggleGroupAllowedInbound(inbound.key, e.target.checked)}
                                                        aria-label={`${t('pages.usersHub.groups.modal.assignAction')} ${inboundName}`}
                                                    />
                                                    <span className="list-selection-text">
                                                        <span className="font-medium text-sm">
                                                            <CountryFlag flag={resolveNodeFlag(inboundName, srv)} label={inboundName} />
                                                            {inboundName}
                                                        </span>
                                                        <span className="text-xs text-muted">
                                                            <CountryFlag flag={resolveServerFlag(srv)} label={inbound.serverName} />
                                                            {inbound.serverName}
                                                        </span>
                                                    </span>
                                                    <span className="badge badge-neutral text-xs ml-auto">{inbound.protocol}:{inbound.port}</span>
                                                </label>
                                            );
                                        })}
                                    </div>
                                </div>

                                <div className="mb-3">
                                    <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
                                        <div>
                                            <div className="text-sm font-medium">{t('pages.usersHub.groups.modal.stepMembers')}</div>
                                            <div className="text-xs text-muted">{t('pages.usersHub.groups.modal.stepMembersHint')}</div>
                                        </div>
                                        <span className="badge badge-info">{t('pages.usersHub.groups.modal.selectedCount', { count: groupMemberIds.length })}</span>
                                    </div>
                                    <div className="flex items-center flex-wrap gap-2 mb-2">
                                        <input name="usersHubGroupMemberQuery"
                                            className="form-input"
                                            value={groupMemberQuery}
                                            onChange={(e) => setGroupMemberQuery(e.target.value)}
                                            placeholder={t('pages.usersHub.groups.modal.memberSearchPlaceholder')}
                                        />
                                        <button
                                            type="button"
                                            className="btn btn-secondary btn-sm"
                                            onClick={() => {
                                                setGroupFormDirty(true);
                                                setGroupMemberIds(Array.from(new Set([
                                                    ...groupMemberIds,
                                                    ...visibleGroupMemberCandidates.map((user) => user.id),
                                                ])));
                                            }}
                                        >
                                            {t('pages.usersHub.groups.modal.selectAllCurrent')}
                                        </button>
                                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setGroupFormDirty(true); setGroupMemberIds([]); }}>
                                            {t('pages.usersHub.groups.modal.clearAll')}
                                        </button>
                                    </div>
                                    <div className="list-selection-container">
                                        {visibleGroupMemberCandidates.length === 0 ? (
                                            <EmptyState title={t('pages.usersHub.groups.modal.noMatchingUsers')} size="compact" />
                                        ) : visibleGroupMemberCandidates.map((user) => {
                                            const currentGroupName = user.groupName || userGroupMap.get(String(user.groupId || ''))?.name || '';
                                            const movingFromOtherGroup = currentGroupName && String(user.groupId || '') !== String(editingGroup?.id || '');
                                            return (
                                                <label key={user.id} className="list-selection-item">
                                                    <input name="usersHubField4"
                                                        type="checkbox"
                                                        checked={groupMemberIds.includes(user.id)}
                                                        onChange={(e) => toggleGroupMember(user.id, e.target.checked)}
                                                    />
                                                    <span className="list-selection-text">
                                                        <span className="font-medium text-sm">{user.username}</span>
                                                        <span className="text-xs text-muted">{user.subscriptionEmail || user.email || t('pages.usersHub.groups.modal.noSubEmail')}</span>
                                                    </span>
                                                    {currentGroupName ? (
                                                        <span className={`badge ${movingFromOtherGroup ? 'badge-warning' : 'badge-neutral'} text-xs ml-auto`}>
                                                            {movingFromOtherGroup ? t('pages.usersHub.groups.modal.moveFromGroup', { name: currentGroupName }) : currentGroupName}
                                                        </span>
                                                    ) : <span className="badge badge-neutral text-xs ml-auto">{t('pages.usersHub.groups.modal.ungrouped')}</span>}
                                                </label>
                                            );
                                        })}
                                    </div>
                                </div>

                                <div>
                                    <div className="text-sm font-medium mb-2">{t('pages.usersHub.groups.modal.limitsLabel')}</div>
                                    <div className="grid-auto-280-tight">
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-modal-limit-ip-label" className="form-label">{t('pages.usersHub.groups.modal.limitIpLabel')}</label>
                                            <input id="users-hub-modal-limit-ip-label" name="usersHubModalLimitIpLabel" className="form-input" type="number" min={0} value={groupLimitIp} onChange={(e) => setGroupLimitIp(e.target.value)} />
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-modal-limit-traffic-label" className="form-label">{t('pages.usersHub.groups.modal.limitTrafficLabel')}</label>
                                            <div className="flex items-center gap-2">
                                                <input id="users-hub-modal-limit-traffic-label" name="usersHubModalLimitTrafficLabel" className="form-input" type="number" min={0} step="0.5" value={groupTrafficLimitGb} onChange={(e) => setGroupTrafficLimitGb(e.target.value)} />
                                                <span className="text-sm text-muted">GB</span>
                                            </div>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-group-reset-cycle" className="form-label">
                                                {locale === 'en-US' ? 'Traffic Reset Cycle' : '自动流量重置周期'}
                                            </label>
                                            <select
                                                id="users-hub-group-reset-cycle"
                                                name="usersHubGroupResetCycle"
                                                className="form-select"
                                                value={groupTrafficResetCycle}
                                                onChange={(e) => setGroupTrafficResetCycle(e.target.value)}
                                            >
                                                <option value="none">{locale === 'en-US' ? 'None' : '不重置'}</option>
                                                <option value="hourly">{locale === 'en-US' ? 'Hourly' : '每小时'}</option>
                                                <option value="daily">{locale === 'en-US' ? 'Daily' : '每日'}</option>
                                                <option value="weekly">{locale === 'en-US' ? 'Weekly' : '每周'}</option>
                                                <option value="monthly">{locale === 'en-US' ? 'Monthly' : '每月'}</option>
                                            </select>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-group-reset-anchor" className="form-label">
                                                {locale === 'en-US' ? 'Reset Anchor' : '重置基准'}
                                            </label>
                                            <select
                                                id="users-hub-group-reset-anchor"
                                                name="usersHubGroupResetAnchor"
                                                className="form-select"
                                                value={groupTrafficResetAnchor}
                                                onChange={(e) => setGroupTrafficResetAnchor(e.target.value)}
                                            >
                                                <option value="calendar">{locale === 'en-US' ? 'Calendar (natural period)' : '自然周期（按系统时区）'}</option>
                                                <option value="rolling">{locale === 'en-US' ? 'Rolling (from join/anchor)' : '滚动周期（按开通日锚点）'}</option>
                                            </select>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-group-rule-template" className="form-label">
                                                {locale === 'en-US' ? 'Default Rule Template' : '默认订阅规则模板'}
                                            </label>
                                            <select
                                                id="users-hub-group-rule-template"
                                                name="usersHubGroupRuleTemplate"
                                                className="form-select"
                                                value={groupRuleTemplateId}
                                                onChange={(e) => setGroupRuleTemplateId(e.target.value)}
                                            >
                                                <option value="">{locale === 'en-US' ? 'Follow system default' : '跟随系统默认'}</option>
                                                {ruleTemplateOptions.map((tpl) => (
                                                    <option key={tpl.id} value={tpl.id}>{formatRuleTemplateOptionLabel(tpl, locale)}</option>
                                                ))}
                                            </select>
                                        </div>
                                    </div>
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button type="button" className="btn btn-secondary" onClick={() => (groupCloseRef.current ? groupCloseRef.current() : closeGroupModal())} disabled={groupSaving}>{t('pages.usersHub.groups.modal.cancel')}</button>
                                <button type="submit" className="btn btn-primary" disabled={groupSaving}>
                                    {groupSaving ? <span className="spinner" /> : <><HiOutlineCheck /> {t('pages.usersHub.groups.modal.saveAndSync')}</>}
                                </button>
                            </div>
                        </form>
                    </div>
                </ModalShell>
            )}

            {/* Create User Modal */}
            {canMutate && createOpen && (
                <ModalShell isOpen={createOpen} onClose={createSaving ? () => {} : closeCreateModal} isDirty={createFormDirty} closeRef={createCloseRef}>
                    <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <div className="modal-title-group">
                                <h3 className="modal-title">{t('pages.usersHub.createModal.title')}</h3>
                                <ModalDirtyBadge show={createFormDirty} />
                            </div>
                            <button type="button" className="modal-close" onClick={() => (createCloseRef.current ? createCloseRef.current() : closeCreateModal())} disabled={createSaving} aria-label={t('pages.usersHub.groups.modal.close')} title={t('pages.usersHub.groups.modal.close')}><HiOutlineXMark /></button>
                        </div>
                        <form onSubmit={submitCreate} onChange={() => setCreateFormDirty(true)}>
                            <div className="modal-body">
                                <div className="page-field-grid">
                                    <div className="form-group">
                                    <label htmlFor="users-hub-create-modal-username" className="form-label">{t('pages.usersHub.createModal.username')}</label>
                                    <input id="users-hub-create-modal-username" name="usersHubCreateModalUsername"
                                        className="form-input"
                                        value={createUsername}
                                        onChange={(e) => setCreateUsername(e.target.value)}
                                        placeholder={t('comp.users.usernamePlaceholder')}
                                        autoComplete="off"
                                    />
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-create-modal-email" className="form-label">{t('pages.usersHub.createModal.email')}</label>
                                    <input id="users-hub-create-modal-email" name="usersHubCreateModalEmail"
                                        type="email"
                                        className="form-input"
                                        value={createEmail}
                                        onChange={(e) => setCreateEmail(e.target.value)}
                                        placeholder={t('pages.usersHub.createModal.emailHint')}
                                    />
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-create-modal-user-group" className="form-label">{t('pages.usersHub.createModal.userGroup')}</label>
                                    <select id="users-hub-create-modal-user-group" name="usersHubCreateModalUserGroup"
                                        className="form-select"
                                        value={createGroupId}
                                        onChange={(e) => setCreateGroupId(e.target.value)}
                                    >
                                        <option value="">{t('pages.usersHub.createModal.noGroup')}</option>
                                        {userGroups.map((group) => (
                                            <option key={group.id} value={group.id}>{group.name}</option>
                                        ))}
                                    </select>
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-shell-role-user" className="form-label">{locale === 'en-US' ? 'Account Role' : '账号角色'}</label>
                                    <select id="users-hub-shell-role-user" name="usersHubShellRoleUser"
                                        className="form-select"
                                        value={canManageStaff ? createRole : 'user'}
                                        onChange={(e) => setCreateRole(canManageStaff ? (e.target.value as any) : 'user')}
                                    >
                                        <option value="user">{t('shell.roleUser')}</option>
                                        {canManageStaff && (
                                            <>
                                                <option value="operator">{t('shell.roleOperator')}</option>
                                                <option value="auditor">{t('shell.roleAuditor')}</option>
                                                <option value="admin">{t('shell.roleAdmin')}</option>
                                            </>
                                        )}
                                    </select>
                                </div>
                                <div className="form-group page-field-wide">
                                    <label htmlFor="users-hub-create-modal-initial-password" className="form-label">{t('pages.usersHub.createModal.initialPassword')}</label>
                                    <div className="password-field">
                                        <input id="users-hub-create-modal-initial-password" name="usersHubCreateModalInitialPassword"
                                            type={showCreatePassword ? 'text' : 'password'}
                                            autoComplete="new-password"
                                            className="form-input font-mono"
                                            value={createPassword}
                                            onChange={(e) => setCreatePassword(e.target.value)}
                                            placeholder={t('comp.users.passwordPlaceholder')}
                                        />
                                        <button
                                            type="button"
                                            className="btn btn-secondary btn-sm btn-icon"
                                            onClick={() => setShowCreatePassword((v) => !v)}
                                            title={showCreatePassword ? t('comp.users.hidePassword') : t('comp.users.showPassword')}
                                            aria-label={showCreatePassword ? t('comp.users.hidePassword') : t('comp.users.showPassword')}
                                        >
                                            {showCreatePassword ? <HiOutlineEyeSlash /> : <HiOutlineEye />}
                                        </button>
                                        <button
                                            type="button"
                                            className="btn btn-secondary btn-sm btn-icon"
                                            onClick={async () => {
                                                const ok = await copyToClipboard(createPassword);
                                                if (ok) {
                                                    toast.success(t('comp.users.passwordCopied'));
                                                } else {
                                                    toast.error(t('comp.common.copyFailed'));
                                                }
                                            }}
                                            title={t('comp.users.copyPassword')}
                                            aria-label={t('comp.users.copyPassword')}
                                        >
                                            <HiOutlineClipboard />
                                        </button>
                                        <button
                                            type="button"
                                            className="btn btn-secondary btn-sm btn-icon"
                                            onClick={() => {
                                                setCreateFormDirty(true);
                                                setCreatePassword(generateSecurePassword());
                                            }}
                                            title={t('comp.users.genPassword')}
                                            aria-label={t('comp.users.genPassword')}
                                        >
                                            <HiOutlineArrowPath />
                                        </button>
                                    </div>
                                    <PasswordStrengthMeter password={createPassword} locale={locale} />
                                    <p className="text-muted text-sm mt-1">{getPasswordPolicyHint(locale)}</p>
                                </div>
                                </div>
                                <div className="form-group mt-4">
                                    <label className="form-check-label">
                                        <input name="usersHubField5"
                                            type="checkbox"
                                            checked={createProvisionAfterCreate}
                                            onChange={(e) => setCreateProvisionAfterCreate(e.target.checked)}
                                        />
                                        {t('comp.users.createProvisionToggle')}
                                    </label>
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button type="button" className="btn btn-secondary" onClick={() => (createCloseRef.current ? createCloseRef.current() : closeCreateModal())} disabled={createSaving}>{t('pages.usersHub.groups.modal.cancel')}</button>
                                <button type="submit" className="btn btn-primary" disabled={createSaving}>
                                    {createSaving ? <span className="spinner" /> : <><HiOutlineCheck /> {t('comp.users.createAccountBtn')}</>}
                                </button>
                            </div>
                        </form>
                    </div>
                </ModalShell>
            )}

            {/* Edit User Modal */}
            {editOpen && editUser && canManageUserTarget(actorRole, editUser.role) && (
                <ModalShell isOpen={editOpen} onClose={editSaving ? () => {} : closeEditModal} isDirty={editFormDirty} closeRef={editCloseRef}>
                    <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <div className="modal-title-group">
                                <h3 className="modal-title">{t('comp.users.editTitle', { username: editUser.username })}</h3>
                                <ModalDirtyBadge show={editFormDirty} />
                            </div>
                            <button type="button" className="modal-close" onClick={() => (editCloseRef.current ? editCloseRef.current() : closeEditModal())} disabled={editSaving} aria-label={t('comp.users.close')} title={t('comp.users.close')}><HiOutlineXMark /></button>
                        </div>
                        <form onSubmit={submitEdit} onChange={() => setEditFormDirty(true)}>
                            <div className="modal-body">
                                <div className="page-field-grid">
                                    <div className="form-group">
                                    <label htmlFor="users-hub-users-edit-username" className="form-label">{t('comp.users.editUsername')}</label>
                                    <input id="users-hub-users-edit-username" name="usersHubUsersEditUsername"
                                        className="form-input"
                                        value={editUsername}
                                        onChange={(e) => setEditUsername(e.target.value)}
                                    />
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-users-edit-email" className="form-label">{t('comp.users.editEmail')}</label>
                                    <input id="users-hub-users-edit-email" name="usersHubUsersEditEmail"
                                        type="email"
                                        className="form-input"
                                        value={editEmail}
                                        onChange={(e) => handleEditEmailChange(e.target.value)}
                                    />
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-users-provision-email-label" className="form-label">{t('comp.users.provisionEmailLabel')}</label>
                                    <input id="users-hub-users-provision-email-label" name="usersHubUsersProvisionEmailLabel"
                                        type="email"
                                        className="form-input"
                                        value={editSubscriptionEmail}
                                        onChange={(e) => handleEditSubscriptionEmailChange(e.target.value)}
                                        placeholder={t('comp.users.editSubEmailHintNoBind')}
                                    />
                                    <p className="text-muted text-sm mt-1">
                                        {editSubscriptionFollowLogin
                                            ? t('comp.users.editSubEmailFollow')
                                            : t('comp.users.editSubEmailCustom')}
                                    </p>
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-users-edit-group" className="form-label">{t('comp.users.editGroup')}</label>
                                    <select id="users-hub-users-edit-group" name="usersHubUsersEditGroup"
                                        className="form-select"
                                        value={editGroupId}
                                        onChange={(e) => {
                                            const nextGroupId = e.target.value;
                                            setEditGroupId(nextGroupId);
                                            setEditInheritGroup(Boolean(nextGroupId));
                                        }}
                                    >
                                        <option value="">{t('comp.users.editGroupNone')}</option>
                                        {userGroups.map((group) => (
                                            <option key={group.id} value={group.id}>{group.name}</option>
                                        ))}
                                    </select>
                                    {editGroupId && (
                                        <label className="badge badge-info flex items-center gap-2 cursor-pointer mt-2">
                                            <input name="usersHubField6"
                                                type="checkbox"
                                                checked={editInheritGroup}
                                                onChange={(e) => setEditInheritGroup(e.target.checked)}
                                            />
                                            {t('comp.users.editGroupInherit')}
                                        </label>
                                    )}
                                </div>
                                <div className="form-group">
                                    <span className="form-label">{t('comp.users.editStatus')}</span>
                                    <div className="users-edit-status-toggle" role="group" aria-label={t('comp.users.editStatus')}>
                                        <button
                                            type="button"
                                            className={`users-edit-status-option${editEnabled ? ' is-active is-success' : ''}`}
                                            onClick={() => { setEditFormDirty(true); setEditEnabled(true); }}
                                            aria-pressed={editEnabled}
                                        >
                                            <HiOutlinePlayCircle />
                                            <span>{t('comp.users.editStatusEnable')}</span>
                                        </button>
                                        <button
                                            type="button"
                                            className={`users-edit-status-option${!editEnabled ? ' is-active is-danger' : ''}`}
                                            onClick={() => { setEditFormDirty(true); setEditEnabled(false); }}
                                            aria-pressed={!editEnabled}
                                        >
                                            <HiOutlineNoSymbol />
                                            <span>{t('comp.users.editStatusDisable')}</span>
                                        </button>
                                    </div>
                                    <p className="text-muted text-sm mt-1">
                                        {editEnabled ? t('comp.users.editStatusEnableDesc') : t('comp.users.editStatusDisableDesc')}
                                    </p>
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-users-edit-password" className="form-label">{t('comp.users.editPassword')}</label>
                                    <div className="flex gap-2">
                                        <input id="users-hub-users-edit-password" name="usersHubUsersEditPassword"
                                            type={showEditPassword ? 'text' : 'password'}
                                            autoComplete="new-password"
                                            className="form-input font-mono"
                                            value={editPassword}
                                            onChange={(e) => setEditPassword(e.target.value)}
                                            placeholder={t('comp.users.editPasswordHint')}
                                        />
                                        <button
                                            type="button"
                                            className="btn btn-secondary btn-sm btn-icon"
                                            onClick={() => setShowEditPassword((v) => !v)}
                                            title={showEditPassword ? t('comp.users.hidePassword') : t('comp.users.showPassword')}
                                            aria-label={showEditPassword ? t('comp.users.hidePassword') : t('comp.users.showPassword')}
                                        >
                                            {showEditPassword ? <HiOutlineEyeSlash /> : <HiOutlineEye />}
                                        </button>
                                        <button
                                            type="button"
                                            className="btn btn-secondary btn-sm btn-icon"
                                            onClick={() => {
                                                const p = generateSecurePassword();
                                                setEditFormDirty(true);
                                                setEditPassword(p);
                                                setShowEditPassword(true);
                                            }}
                                            title={t('comp.users.genPassword')}
                                            aria-label={t('comp.users.genPassword')}
                                        >
                                            <HiOutlineArrowPath />
                                        </button>
                                    </div>
                                    <PasswordStrengthMeter password={editPassword} locale={locale} />
                                    <p className="text-muted text-sm mt-1">{getPasswordPolicyHint(locale)}</p>
                                </div>
                                <div className="form-group">
                                    <div className="flex items-center justify-between mb-1">
                                        <label htmlFor="users-hub-users-provision-expiry-label" className="form-label mb-0">{t('comp.users.provisionExpiryLabel')}</label>
                                        <div className="flex items-center gap-1 flex-wrap">
                                            {EXPIRY_PRESET_DAYS.map((days) => (
                                                <button
                                                    key={days}
                                                    type="button"
                                                    className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5"
                                                    onClick={() => {
                                                        const base = editExpiryDate ? new Date(editExpiryDate).getTime() : Date.now();
                                                        const start = base > Date.now() ? base : Date.now();
                                                        setEditFormDirty(true);
                                                        setEditExpiryDate(toLocalDateTimeString(start + days * 86400000));
                                                    }}
                                                >
                                                    {formatExpiryPresetLabel(days, locale)}
                                                </button>
                                            ))}
                                            <button
                                                type="button"
                                                className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5 text-danger"
                                                onClick={() => { setEditFormDirty(true); setEditExpiryDate(''); }}
                                                title={locale === 'en-US' ? 'Clear (Permanent)' : '清除到期时间（设为永久）'}
                                            >
                                                {locale === 'en-US' ? 'Clear' : '永久'}
                                            </button>
                                        </div>
                                    </div>
                                    <input id="users-hub-users-provision-expiry-label" name="usersHubUsersProvisionExpiryLabel"
                                        type="datetime-local"
                                        className="form-input"
                                        value={editExpiryDate}
                                        onChange={(e) => setEditExpiryDate(e.target.value)}
                                    />
                                    <p className="text-muted text-sm mt-1">{t('comp.users.editExpiryHint')}</p>
                                </div>
                                </div>
                                <div className="form-group">
                                    <span className="form-label">{t('comp.users.editPolicy')}</span>
                                    {editPolicyLoading ? (
                                        <div className="text-center p-4"><span className="spinner" /></div>
                                    ) : editPolicyError ? (
                                        <div className="card p-4 text-center space-y-2">
                                            <div className="text-sm text-danger">{editPolicyError}</div>
                                            <button
                                                type="button"
                                                className="btn btn-secondary btn-sm"
                                                onClick={() => void loadEditUserPolicy(editUser, editExpiryDate || editExpiryInitial)}
                                            >
                                                <HiOutlineArrowPath /> {locale === 'en-US' ? 'Retry' : '重试'}
                                            </button>
                                        </div>
                                    ) : editGroupId && editInheritGroup ? (
                                        <div className="card">
                                            <div className="text-sm font-medium mb-2">
                                                {t('comp.users.editGroupInherit')}: {userGroupMap.get(editGroupId)?.name || t('comp.users.editGroup')}
                                            </div>
                                            <div className="text-xs text-muted">
                                                {t('comp.users.editPolicyInheritDesc')}
                                            </div>
                                        </div>
                                    ) : (
                                        <>
                                            <div className="card mb-3">
                                                <div className="flex items-center justify-between mb-2">
                                                    <span className="text-sm font-medium">{t('comp.users.editServerAccess')}</span>
                                                    <label className="flex items-center gap-2 text-xs cursor-pointer">
                                                        <input name="usersHubField7"
                                                            type="checkbox"
                                                            checked={editNoServerLimit}
                                                            onChange={(e) => setEditNoServerLimit(e.target.checked)}
                                                        />
                                                        {t('comp.users.editNoLimit')}
                                                    </label>
                                                </div>
                                                <div className="flex flex-wrap gap-2">
                                                    {servers.map((s) => (
                                                        <label key={s.id} className="badge badge-neutral flex items-center gap-2 cursor-pointer text-xs">
                                                            <input name="usersHubField8"
                                                                type="checkbox"
                                                                disabled={editNoServerLimit}
                                                                checked={editServerIds.includes(s.id)}
                                                                onChange={(e) => {
                                                                    setEditServerIds((prev) =>
                                                                        e.target.checked
                                                                            ? Array.from(new Set([...prev, s.id]))
                                                                            : prev.filter((x) => x !== s.id)
                                                                    );
                                                                }}
                                                            />
                                                            <CountryFlag flag={resolveServerFlag(s)} label={s.name} />
                                                            {s.name}
                                                        </label>
                                                    ))}
                                                </div>
                                            </div>
                                            <div className="card">
                                                <div className="flex items-center justify-between mb-2">
                                                    <span className="text-sm font-medium">{t('comp.users.editProtocolAccess')}</span>
                                                    <label className="flex items-center gap-2 text-xs cursor-pointer">
                                                        <input name="usersHubField9"
                                                            type="checkbox"
                                                            checked={editNoProtocolLimit}
                                                            onChange={(e) => setEditNoProtocolLimit(e.target.checked)}
                                                        />
                                                        {t('comp.users.editNoLimit')}
                                                    </label>
                                                </div>
                                                <div className="flex flex-wrap gap-2">
                                                    {PROTOCOL_OPTIONS.map((p) => (
                                                        <label key={p.key} className="badge badge-neutral flex items-center gap-2 cursor-pointer text-xs">
                                                            <input name="usersHubField10"
                                                                type="checkbox"
                                                                disabled={editNoProtocolLimit}
                                                                checked={editProtocols.includes(p.key)}
                                                                onChange={(e) => {
                                                                    setEditProtocols((prev) =>
                                                                        e.target.checked
                                                                            ? Array.from(new Set([...prev, p.key]))
                                                                            : prev.filter((x) => x !== p.key)
                                                                    );
                                                                }}
                                                            />
                                                            {p.label}
                                                        </label>
                                                    ))}
                                                </div>
                                            </div>
                                            <div className="card mt-3">
                                                <div className="text-sm font-medium mb-2">{t('comp.users.provisionLimitTitle')}</div>
                                                <div className="text-xs text-muted mb-3">{t('comp.users.editLimitDesc')}</div>
                                                <div className="grid-auto-280-tight">
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-users-provision-ip-limit-label" className="form-label">{t('comp.users.provisionIpLimitLabel')}</label>
                                                        <input id="users-hub-users-provision-ip-limit-label" name="usersHubUsersProvisionIpLimitLabel"
                                                            type="number"
                                                            className="form-input"
                                                            min={0}
                                                            value={editLimitIp}
                                                            onChange={(e) => setEditLimitIp(e.target.value)}
                                                        />
                                                        <p className="text-muted text-sm mt-1">{t('comp.users.provisionIpLimitHint')}</p>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-users-provision-traffic-limit-label" className="form-label">{t('comp.users.provisionTrafficLimitLabel')}</label>
                                                        <div className="flex items-center gap-2">
                                                            <input id="users-hub-users-provision-traffic-limit-label" name="usersHubUsersProvisionTrafficLimitLabel"
                                                                type="number"
                                                                className="form-input"
                                                                min={0}
                                                                step="0.5"
                                                                value={editTrafficLimitGb}
                                                                onChange={(e) => setEditTrafficLimitGb(e.target.value)}
                                                            />
                                                            <span className="text-sm text-muted">GB</span>
                                                        </div>
                                                        <p className="text-muted text-sm mt-1">{t('comp.users.provisionTrafficLimitHint')}</p>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-users-provision-speed-limit-up-label" className="form-label">{t('comp.users.provisionSpeedLimitUpLabel')}</label>
                                                        <input id="users-hub-users-provision-speed-limit-up-label" name="usersHubUsersProvisionSpeedLimitUpLabel"
                                                            type="number"
                                                            className="form-input"
                                                            min={0}
                                                            value={editSpeedLimitUp}
                                                            onChange={(e) => setEditSpeedLimitUp(e.target.value)}
                                                        />
                                                        <p className="text-muted text-sm mt-1">{t('comp.users.provisionSpeedLimitUpHint')}</p>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-users-provision-speed-limit-down-label" className="form-label">{t('comp.users.provisionSpeedLimitDownLabel')}</label>
                                                        <input id="users-hub-users-provision-speed-limit-down-label" name="usersHubUsersProvisionSpeedLimitDownLabel"
                                                            type="number"
                                                            className="form-input"
                                                            min={0}
                                                            value={editSpeedLimitDown}
                                                            onChange={(e) => setEditSpeedLimitDown(e.target.value)}
                                                        />
                                                        <p className="text-muted text-sm mt-1">{t('comp.users.provisionSpeedLimitDownHint')}</p>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-users-provision-tg-id-label" className="form-label">{t('comp.users.provisionTgIdLabel')}</label>
                                                        <input id="users-hub-users-provision-tg-id-label" name="usersHubUsersProvisionTgIdLabel"
                                                            type="number"
                                                            className="form-input"
                                                            min={0}
                                                            value={editTgId}
                                                            onChange={(e) => setEditTgId(e.target.value)}
                                                        />
                                                        <p className="text-muted text-sm mt-1">{t('comp.users.provisionTgIdHint')}</p>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-users-provision-reset-label" className="form-label">{t('comp.users.provisionResetLabel')}</label>
                                                        <input id="users-hub-users-provision-reset-label" name="usersHubUsersProvisionResetLabel"
                                                            type="number"
                                                            className="form-input"
                                                            min={0}
                                                            value={editReset}
                                                            onChange={(e) => setEditReset(e.target.value)}
                                                        />
                                                        <p className="text-muted text-sm mt-1">{t('comp.users.provisionResetHint')}</p>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-users-provision-group-label" className="form-label">{t('comp.users.provisionGroupLabel')}</label>
                                                        <input id="users-hub-users-provision-group-label" name="usersHubUsersProvisionGroupLabel"
                                                            type="text"
                                                            className="form-input"
                                                            value={editGroup}
                                                            onChange={(e) => setEditGroup(e.target.value)}
                                                        />
                                                        <p className="text-muted text-sm mt-1">{t('comp.users.provisionGroupHint')}</p>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-users-provision-comment-label" className="form-label">{t('comp.users.provisionCommentLabel')}</label>
                                                        <input id="users-hub-users-provision-comment-label" name="usersHubUsersProvisionCommentLabel"
                                                            type="text"
                                                            className="form-input"
                                                            value={editComment}
                                                            onChange={(e) => setEditComment(e.target.value)}
                                                        />
                                                        <p className="text-muted text-sm mt-1">{t('comp.users.provisionCommentHint')}</p>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-edit-reset-cycle" className="form-label">
                                                            {locale === 'en-US' ? 'Traffic Reset Cycle' : '自动流量重置周期'}
                                                        </label>
                                                        <select
                                                            id="users-hub-edit-reset-cycle"
                                                            name="usersHubEditResetCycle"
                                                            className="form-select"
                                                            value={editTrafficResetCycle}
                                                            onChange={(e) => setEditTrafficResetCycle(e.target.value)}
                                                        >
                                                            <option value="none">{locale === 'en-US' ? 'None' : '不重置'}</option>
                                                            <option value="hourly">{locale === 'en-US' ? 'Hourly' : '每小时'}</option>
                                                            <option value="daily">{locale === 'en-US' ? 'Daily' : '每日'}</option>
                                                            <option value="weekly">{locale === 'en-US' ? 'Weekly' : '每周'}</option>
                                                            <option value="monthly">{locale === 'en-US' ? 'Monthly' : '每月'}</option>
                                                        </select>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-edit-reset-anchor" className="form-label">
                                                            {locale === 'en-US' ? 'Reset Anchor' : '重置基准'}
                                                        </label>
                                                        <select
                                                            id="users-hub-edit-reset-anchor"
                                                            name="usersHubEditResetAnchor"
                                                            className="form-select"
                                                            value={editTrafficResetAnchor}
                                                            onChange={(e) => setEditTrafficResetAnchor(e.target.value)}
                                                        >
                                                            <option value="calendar">{locale === 'en-US' ? 'Calendar (natural period)' : '自然周期（按系统时区）'}</option>
                                                            <option value="rolling">{locale === 'en-US' ? 'Rolling (from join/anchor)' : '滚动周期（按开通日锚点）'}</option>
                                                        </select>
                                                    </div>
                                                    <div className="form-group mb-0">
                                                        <label htmlFor="users-hub-edit-rule-template" className="form-label">
                                                            {locale === 'en-US' ? 'Default Rule Template' : '默认订阅规则模板'}
                                                        </label>
                                                        <select
                                                            id="users-hub-edit-rule-template"
                                                            name="usersHubEditRuleTemplate"
                                                            className="form-select"
                                                            value={editRuleTemplateId}
                                                            onChange={(e) => setEditRuleTemplateId(e.target.value)}
                                                        >
                                                            <option value="">{locale === 'en-US' ? 'Follow group / system default' : '跟随分组 / 系统默认'}</option>
                                                            {ruleTemplateOptions.map((tpl) => (
                                                                <option key={tpl.id} value={tpl.id}>{formatRuleTemplateOptionLabel(tpl, locale)}</option>
                                                            ))}
                                                        </select>
                                                    </div>
                                                </div>
                                            </div>
                                        </>
                                    )}
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button type="button" className="btn btn-secondary" onClick={() => (editCloseRef.current ? editCloseRef.current() : closeEditModal())} disabled={editSaving}>{t('comp.users.cancel')}</button>
                                <button type="submit" className="btn btn-primary" disabled={editSaving || editPolicyLoading || Boolean(editPolicyError)}>
                                    {editSaving ? <span className="spinner" /> : <><HiOutlineCheck /> {t('comp.users.save')}</>}
                                </button>
                            </div>
                        </form>
                    </div>
                </ModalShell>
            )}

            {/* Provision Modal */}
            {provisionOpen && provisionTargetUser && canManageUserTarget(actorRole, provisionTargetUser.role) && (
                <ModalShell isOpen={provisionOpen} onClose={closeProvisionModal}>
                    <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3 className="modal-title">{t('comp.users.provisionModalTitle')} - {provisionTargetUser.username}</h3>
                            <button type="button" className="modal-close" onClick={closeProvisionModal} aria-label={t('comp.users.close')} title={t('comp.users.close')}><HiOutlineXMark /></button>
                        </div>
                        <form onSubmit={submitProvision}>
                            <div className="modal-body">
                                {provisionInitLoading ? (
                                    <div className="text-center p-6"><span className="spinner" /></div>
                                ) : (
                                    <>
                                        <div className="form-group">
                                            <label htmlFor="users-hub-users-provision-email-label-2" className="form-label">{t('comp.users.provisionEmailLabel')}</label>
                                            <input id="users-hub-users-provision-email-label-2" name="usersHubUsersProvisionEmailLabel2"
                                                type="email"
                                                className="form-input"
                                                value={provisionEmail}
                                                onChange={(e) => setProvisionEmail(e.target.value)}
                                                placeholder={t('comp.users.provisionEmailPlaceholder')}
                                            />
                                        </div>

                                        <div className="card mb-4">
                                            <div className="text-sm font-medium mb-2">{t('comp.users.provisionLimitTitle')}</div>
                                            <div className="text-xs text-muted mb-3">{t('comp.users.provisionLimitDesc')}</div>
                                            <div className="grid-auto-280-tight">
                                                <div className="form-group mb-0">
                                                    <div className="flex items-center justify-between mb-1">
                                                        <label htmlFor="users-hub-users-provision-expiry-label-2" className="form-label mb-0">{t('comp.users.provisionExpiryLabel')}</label>
                                                        <div className="flex items-center gap-1 flex-wrap">
                                                            {EXPIRY_PRESET_DAYS.map((days) => (
                                                                <button
                                                                    key={days}
                                                                    type="button"
                                                                    className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5"
                                                                    onClick={() => {
                                                                        const base = provisionExpiryDate ? new Date(provisionExpiryDate).getTime() : Date.now();
                                                                        const start = base > Date.now() ? base : Date.now();
                                                                        setProvisionExpiryDate(toLocalDateTimeString(start + days * 86400000));
                                                                    }}
                                                                >
                                                                    {formatExpiryPresetLabel(days, locale)}
                                                                </button>
                                                            ))}
                                                            <button
                                                                type="button"
                                                                className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5 text-danger"
                                                                onClick={() => setProvisionExpiryDate('')}
                                                                title={locale === 'en-US' ? 'Clear (Permanent)' : '清除到期时间（设为永久）'}
                                                            >
                                                                {locale === 'en-US' ? 'Clear' : '永久'}
                                                            </button>
                                                        </div>
                                                    </div>
                                                    <input id="users-hub-users-provision-expiry-label-2" name="usersHubUsersProvisionExpiryLabel2"
                                                        type="datetime-local"
                                                        className="form-input"
                                                        value={provisionExpiryDate}
                                                        onChange={(e) => setProvisionExpiryDate(e.target.value)}
                                                    />
                                                    <p className="text-muted text-sm mt-1">{t('comp.users.provisionExpiryHint')}</p>
                                                    {inboundExpiries.length > 0 && (
                                                        <div className="mt-2">
                                                            <div className="text-xs text-muted mb-1">{t('comp.users.provisionExpiryRef')}</div>
                                                            <div className="flex flex-wrap gap-2">
                                                                {inboundExpiries
                                                                    .filter((e) => e.expiryTime > Date.now())
                                                                    .slice(0, 6)
                                                                    .map((e, i) => {
                                                                        const dateStr = formatDateOnly(e.expiryTime, locale);
                                                                        return (
                                                                            <button
                                                                                key={i}
                                                                                type="button"
                                                                                className="badge badge-neutral cursor-pointer"
                                                                                title={`${e.serverName} / ${e.inboundRemark}（${e.clientCount} clients）`}
                                                                                onClick={() => setProvisionExpiryDate(toLocalDateTimeString(e.expiryTime))}
                                                                            >
                                                                                {e.serverName}/{e.inboundRemark}: {dateStr}
                                                                            </button>
                                                                        );
                                                                    })}
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>
                                                <div className="form-group mb-0">
                                                    <label htmlFor="users-hub-users-provision-ip-limit-label-2" className="form-label">{t('comp.users.provisionIpLimitLabel')}</label>
                                                    <input id="users-hub-users-provision-ip-limit-label-2" name="usersHubUsersProvisionIpLimitLabel2"
                                                        type="number"
                                                        className="form-input"
                                                        min={0}
                                                        value={provisionLimitIp}
                                                        onChange={(e) => setProvisionLimitIp(e.target.value)}
                                                    />
                                                    <p className="text-xs text-muted mt-1">{t('comp.users.provisionIpLimitHint')}</p>
                                                </div>
                                                <div className="form-group mb-0">
                                                    <label htmlFor="users-hub-users-provision-traffic-limit-label-2" className="form-label">{t('comp.users.provisionTrafficLimitLabel')}</label>
                                                    <div className="flex items-center gap-2">
                                                        <input id="users-hub-users-provision-traffic-limit-label-2" name="usersHubUsersProvisionTrafficLimitLabel2"
                                                            type="number"
                                                            className="form-input"
                                                            min={0}
                                                            step="0.5"
                                                            value={provisionTrafficLimitGb}
                                                            onChange={(e) => setProvisionTrafficLimitGb(e.target.value)}
                                                        />
                                                        <span className="text-sm text-muted">GB</span>
                                                    </div>
                                                    <p className="text-xs text-muted mt-1">{t('comp.users.provisionTrafficLimitHint')}</p>
                                                </div>
                                                <div className="form-group mb-0">
                                                    <label htmlFor="users-hub-users-provision-speed-limit-up-label-2" className="form-label">{t('comp.users.provisionSpeedLimitUpLabel')}</label>
                                                    <input id="users-hub-users-provision-speed-limit-up-label-2" name="usersHubUsersProvisionSpeedLimitUpLabel2"
                                                        type="number"
                                                        className="form-input"
                                                        min={0}
                                                        value={provisionSpeedLimitUp}
                                                        onChange={(e) => setProvisionSpeedLimitUp(e.target.value)}
                                                    />
                                                    <p className="text-xs text-muted mt-1">{t('comp.users.provisionSpeedLimitUpHint')}</p>
                                                </div>
                                                <div className="form-group mb-0">
                                                    <label htmlFor="users-hub-users-provision-speed-limit-down-label-2" className="form-label">{t('comp.users.provisionSpeedLimitDownLabel')}</label>
                                                    <input id="users-hub-users-provision-speed-limit-down-label-2" name="usersHubUsersProvisionSpeedLimitDownLabel2"
                                                        type="number"
                                                        className="form-input"
                                                        min={0}
                                                        value={provisionSpeedLimitDown}
                                                        onChange={(e) => setProvisionSpeedLimitDown(e.target.value)}
                                                    />
                                                    <p className="text-xs text-muted mt-1">{t('comp.users.provisionSpeedLimitDownHint')}</p>
                                                </div>
                                                <div className="form-group mb-0">
                                                    <label htmlFor="users-hub-users-provision-tg-id-label-2" className="form-label">{t('comp.users.provisionTgIdLabel')}</label>
                                                    <input id="users-hub-users-provision-tg-id-label-2" name="usersHubUsersProvisionTgIdLabel2"
                                                        type="number"
                                                        className="form-input"
                                                        min={0}
                                                        value={provisionTgId}
                                                        onChange={(e) => setProvisionTgId(e.target.value)}
                                                    />
                                                    <p className="text-xs text-muted mt-1">{t('comp.users.provisionTgIdHint')}</p>
                                                </div>
                                                <div className="form-group mb-0">
                                                    <label htmlFor="users-hub-users-provision-reset-label-2" className="form-label">{t('comp.users.provisionResetLabel')}</label>
                                                    <input id="users-hub-users-provision-reset-label-2" name="usersHubUsersProvisionResetLabel2"
                                                        type="number"
                                                        className="form-input"
                                                        min={0}
                                                        value={provisionReset}
                                                        onChange={(e) => setProvisionReset(e.target.value)}
                                                    />
                                                    <p className="text-xs text-muted mt-1">{t('comp.users.provisionResetHint')}</p>
                                                </div>
                                                <div className="form-group mb-0">
                                                    <label htmlFor="users-hub-users-provision-group-label-2" className="form-label">{t('comp.users.provisionGroupLabel')}</label>
                                                    <input id="users-hub-users-provision-group-label-2" name="usersHubUsersProvisionGroupLabel2"
                                                        type="text"
                                                        className="form-input"
                                                        value={provisionGroup}
                                                        onChange={(e) => setProvisionGroup(e.target.value)}
                                                    />
                                                    <p className="text-xs text-muted mt-1">{t('comp.users.provisionGroupHint')}</p>
                                                </div>
                                                <div className="form-group mb-0">
                                                    <label htmlFor="users-hub-users-provision-comment-label-2" className="form-label">{t('comp.users.provisionCommentLabel')}</label>
                                                    <input id="users-hub-users-provision-comment-label-2" name="usersHubUsersProvisionCommentLabel2"
                                                        type="text"
                                                        className="form-input"
                                                        value={provisionComment}
                                                        onChange={(e) => setProvisionComment(e.target.value)}
                                                    />
                                                    <p className="text-xs text-muted mt-1">{t('comp.users.provisionCommentHint')}</p>
                                                </div>
                                            </div>
                                        </div>

                                        <div className="form-group">
                                            <div id="users-hub-users-provision-inbound-label" className="form-label">
                                                {t('comp.users.provisionInboundLabel')}
                                                <span className="text-muted text-xs ml-2">
                                                    {t('comp.users.provisionInboundSelected', { count: provisionSelectedInboundKeys.size, total: allInbounds.length })}
                                                </span>
                                            </div>
                                            <div className="flex gap-2 mb-2">
                                                <button
                                                    type="button"
                                                    className="btn btn-secondary btn-sm"
                                                    onClick={() => setProvisionSelectedInboundKeys(new Set(allInbounds.map((ib) => ib.key)))}
                                                >
                                                    {t('comp.users.selectAll')}
                                                </button>
                                                <button
                                                    type="button"
                                                    className="btn btn-secondary btn-sm"
                                                    onClick={() => setProvisionSelectedInboundKeys(new Set())}
                                                >
                                                    {t('comp.users.selectNone')}
                                                </button>
                                            </div>
                                            <div
                                                className="list-selection-container"
                                                role="group"
                                                aria-labelledby="users-hub-users-provision-inbound-label"
                                                style={{ maxHeight: '240px' }}
                                            >
                                                {allInbounds.length === 0 ? (
                                                    <EmptyState title={t('comp.users.provisionNoInbounds')} size="compact" />
                                                ) : allInbounds.map((ib) => {
                                                    const checked = provisionSelectedInboundKeys.has(ib.key);
                                                    const inboundCheckboxId = `users-hub-users-provision-inbound-${ib.key}`;
                                                    const expiryLabel = ib.expiryTime > 0
                                                        ? formatDateOnly(ib.expiryTime, locale)
                                                        : t('comp.users.permanent');
                                                    return (
                                                        <label
                                                            key={ib.key}
                                                            htmlFor={inboundCheckboxId}
                                                            className={`list-selection-item ${checked ? 'is-selected' : ''}`}
                                                        >
                                                            <input
                                                                id={inboundCheckboxId}
                                                                name={inboundCheckboxId}
                                                                type="checkbox"
                                                                checked={checked}
                                                                onChange={(e) => {
                                                                    setProvisionSelectedInboundKeys((prev) => {
                                                                        const next = new Set(prev);
                                                                        if (e.target.checked) next.add(ib.key);
                                                                        else next.delete(ib.key);
                                                                        return next;
                                                                    });
                                                                }}
                                                            />
                                                            <span className="font-medium">
                                                                <CountryFlag
                                                                    flag={resolveServerFlag(serverById.get(String(ib.serverId || '').trim()) || { name: ib.serverName, countryCode: ib.serverCountryCode })}
                                                                    label={ib.serverName}
                                                                />
                                                                {ib.serverName}
                                                            </span>
                                                            <span className="text-muted">{ib.remark || ib.protocol}</span>
                                                            <span className="badge badge-neutral text-xs">{ib.protocol}:{ib.port}</span>
                                                            <span className="text-muted text-xs ml-auto">{t('comp.users.expiresAt')}{expiryLabel}</span>
                                                        </label>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    </>
                                )}

                                {provisionResult && (
                                    <div className="card">
                                        <div className="card-header">
                                            <span className="card-title">{t('comp.users.provisionResultTitle')}</span>
                                        </div>
                                        <div className="text-sm text-success mb-3">
                                            {provisionResult.successMessage || t('comp.users.provisionResultSuccess')}
                                        </div>
                                        {provisionResult.deployment && provisionResult.deployment.total > 0 && (
                                            <div className="mb-3">
                                                <div className="text-sm mb-2">
                                                    <span className="font-medium">{t('comp.users.provisionNodeDeploy')}</span>
                                                    <span className="badge badge-success mr-1">{t('comp.users.provisionDeployCreated', { count: provisionResult.deployment.created })}</span>
                                                    <span className="badge badge-info mr-1">{t('comp.users.provisionDeployUpdated', { count: provisionResult.deployment.updated || 0 })}</span>
                                                    <span className="badge badge-neutral mr-1">{t('comp.users.provisionDeploySkipped', { count: provisionResult.deployment.skipped })}</span>
                                                    {provisionResult.deployment.failed > 0 && (
                                                        <span className="badge badge-danger">{t('comp.users.provisionDeployFailed', { count: provisionResult.deployment.failed })}</span>
                                                    )}
                                                </div>
                                            </div>
                                        )}
                                        <div className="flex flex-col gap-2">
                                            {provisionLinks.map((item) => (
                                                <div key={item.key} className="flex gap-2">
                                                    <input name="usersHubItemUrl" className="form-input font-mono text-xs" value={item.url} readOnly />
                                                    <button
                                                        type="button"
                                                        className="btn btn-secondary btn-sm"
                                                        onClick={async () => {
                                                            const ok = await copyToClipboard(item.url);
                                                            if (ok) {
                                                                toast.success(t('comp.users.linkCopied', { label: item.label }));
                                                            } else {
                                                                toast.error(t('comp.common.copyFailed'));
                                                            }
                                                        }}
                                                    >
                                                        <HiOutlineClipboard /> {t('comp.users.copyLink', { label: item.label })}
                                                    </button>
                                                </div>
                                            ))}
                                        </div>
                                        <SubscriptionClientLinks bundle={provisionResult.bundle} />
                                    </div>
                                )}
                            </div>
                            <div className="modal-footer">
                                <button type="button" className="btn btn-secondary" onClick={closeProvisionModal} disabled={provisionSaving}>{t('comp.users.close')}</button>
                                <button type="submit" className="btn btn-primary" disabled={provisionSaving || provisionInitLoading}>
                                    {provisionSaving ? <span className="spinner" /> : <><HiOutlineCheck /> {t('comp.users.confirmProvision')}</>}
                                </button>
                            </div>
                        </form>
                    </div>
                </ModalShell>
            )}

            {/* Modal: Guest Temporary Pass */}
            {canMutate && guestModalOpen && (
                <ModalShell
                    isOpen={guestModalOpen}
                    onClose={() => setGuestModalOpen(false)}
                >
                    <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3 className="modal-title flex items-center gap-2">
                                <HiOutlineTicket className="w-5 h-5" />
                                {locale === 'en-US' ? 'Generate Guest Temporary Pass' : '生成访客临时试用订阅码'}
                            </h3>
                            <button
                                type="button"
                                className="modal-close"
                                onClick={() => setGuestModalOpen(false)}
                                aria-label={t('pages.usersHub.groups.modal.close')}
                                title={t('pages.usersHub.groups.modal.close')}
                            >
                                <HiOutlineXMark />
                            </button>
                        </div>
                        {!guestResult ? (
                            <form
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    handleCreateGuestPass();
                                }}
                            >
                                <div className="modal-body space-y-4 pt-2">
                                    <div className="text-xs text-muted leading-relaxed">
                                        {locale === 'en-US'
                                            ? 'Generate a temporary trial account with limited duration and traffic limit. The account will automatically expire when duration ends.'
                                            : '生成一个具有限时时长与限额流量的临时体验账号，到期后系统将自动失效回收，无需手动清理。'}
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                        <div className="form-group">
                                            <label htmlFor="users-hub-guest-duration" className="form-label">{locale === 'en-US' ? 'Valid Duration' : '有效时长'}</label>
                                            <select id="users-hub-guest-duration" name="usersHubGuestDuration"
                                                className="form-select"
                                                value={guestDuration}
                                                onChange={(e) => setGuestDuration(Number(e.target.value))}
                                            >
                                                <option value={6}>{locale === 'en-US' ? '6 Hours' : '6 小时'}</option>
                                                <option value={24}>{locale === 'en-US' ? '24 Hours (1 Day)' : '24 小时 (1 天)'}</option>
                                                <option value={72}>{locale === 'en-US' ? '72 Hours (3 Days)' : '72 小时 (3 天)'}</option>
                                                <option value={168}>{locale === 'en-US' ? '7 Days' : '7 天'}</option>
                                            </select>
                                        </div>
                                        <div className="form-group">
                                            <label htmlFor="users-hub-guest-traffic-gb" className="form-label">{locale === 'en-US' ? 'Traffic Quota (GB)' : '流量限额 (GB)'}</label>
                                            <select id="users-hub-guest-traffic-gb" name="usersHubGuestTrafficGb"
                                                className="form-select"
                                                value={guestTrafficGb}
                                                onChange={(e) => setGuestTrafficGb(Number(e.target.value))}
                                            >
                                                <option value={1}>1 GB</option>
                                                <option value={2}>2 GB</option>
                                                <option value={5}>5 GB</option>
                                                <option value={10}>10 GB</option>
                                                <option value={20}>20 GB</option>
                                            </select>
                                        </div>
                                    </div>

                                    <div className="form-group">
                                        <label htmlFor="users-hub-guest-note" className="form-label">{locale === 'en-US' ? 'Remarks / Note' : '备注说明'}</label>
                                        <input id="users-hub-guest-note" name="usersHubGuestNote"
                                            type="text"
                                            className="form-input"
                                            value={guestNote}
                                            onChange={(e) => setGuestNote(e.target.value)}
                                            placeholder={locale === 'en-US' ? 'e.g. Trial for friend' : '例如: 朋友临时测速体验'}
                                        />
                                    </div>
                                </div>

                                <div className="modal-footer">
                                    <button
                                        type="button"
                                        className="btn btn-secondary"
                                        onClick={() => setGuestModalOpen(false)}
                                    >
                                        {t('comp.common.cancel')}
                                    </button>
                                    <button
                                        type="submit"
                                        className="btn btn-primary"
                                        disabled={guestCreating}
                                    >
                                        {guestCreating ? <span className="spinner" /> : <><HiOutlineTicket /> {locale === 'en-US' ? 'Generate Pass' : '生成试用码'}</>}
                                    </button>
                                </div>
                            </form>
                        ) : (
                            <>
                                <div className="modal-body space-y-4 pt-2 animate-fade-in">
                                    <div className="p-4 rounded-xl bg-surface-panel border border-stroke-soft text-primary text-xs font-semibold flex items-center gap-2">
                                        <span className="status-dot is-online shrink-0" aria-hidden="true" />
                                        <span>{locale === 'en-US' ? 'Guest pass created' : '访客账号已生成'}</span>
                                    </div>

                                    <div className="p-4 rounded-xl bg-surface-panel border border-stroke-soft space-y-3 text-xs">
                                        <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-500 text-[11px] font-medium leading-relaxed">
                                            {locale === 'en-US'
                                                ? 'Guest accounts are limited to subscription access and cannot sign in to the panel.'
                                                : '访客账号仅限订阅使用，无法登录管理后台。'}
                                        </div>

                                        {guestResult.subscriptionUrl && (
                                            <div className="space-y-1.5 pt-1">
                                                <div className="text-muted font-semibold">{locale === 'en-US' ? 'Subscription URL' : '订阅链接'}</div>
                                                <div className="flex gap-2">
                                                    <input
                                                        name="usersHubGuestResultSubscriptionUrl"
                                                        aria-label={locale === 'en-US' ? 'Subscription URL' : '订阅链接'}
                                                        className="form-input font-mono text-xs"
                                                        value={guestResult.subscriptionUrl}
                                                        readOnly
                                                    />
                                                    <button
                                                        type="button"
                                                        className="btn btn-secondary btn-sm shrink-0"
                                                        onClick={async () => {
                                                            const ok = await copyToClipboard(guestResult.subscriptionUrl);
                                                            if (ok) {
                                                                toast.success(locale === 'en-US' ? 'Subscription URL copied' : '已复制订阅链接');
                                                            } else {
                                                                toast.error(t('comp.common.copyFailed'));
                                                            }
                                                        }}
                                                    >
                                                        <HiOutlineClipboard /> {locale === 'en-US' ? 'Copy Link' : '复制链接'}
                                                    </button>
                                                </div>
                                            </div>
                                        )}

                                        <div className="flex justify-between py-1.5 border-t border-b border-stroke-soft">
                                            <span className="text-muted">{locale === 'en-US' ? 'Username' : '临时用户识别码'}</span>
                                            <span className="font-mono font-bold text-primary">{guestResult.username}</span>
                                        </div>
                                        <div className="flex justify-between py-1 border-b border-stroke-soft">
                                            <span className="text-muted">{locale === 'en-US' ? 'Traffic Quota' : '流量限额'}</span>
                                            <span className="font-bold text-primary">{guestResult.trafficLimitGb} GB</span>
                                        </div>
                                        <div className="flex justify-between py-1">
                                            <span className="text-muted">{locale === 'en-US' ? 'Expires At' : '有效期至'}</span>
                                            <span className="font-mono text-warning font-semibold">{formatDateOnly(guestResult.expiresAt, locale)}</span>
                                        </div>
                                    </div>
                                </div>

                                <div className="modal-footer">
                                    <button
                                        type="button"
                                        className="btn btn-secondary"
                                        onClick={async () => {
                                            const copyText = locale === 'en-US'
                                                ? `[NMS Guest Pass]\nSubscription URL: ${guestResult.subscriptionUrl || 'See panel'}\nID: ${guestResult.username}\nTraffic Limit: ${guestResult.trafficLimitGb} GB\nExpires At: ${guestResult.expiresAt}\n(Subscription access only; panel login is disabled.)`
                                                : `【NMS 临时访客节点】\n订阅链接：${guestResult.subscriptionUrl || '见管理面板'}\n识别码：${guestResult.username}\n流量上限：${guestResult.trafficLimitGb} GB\n有效期至：${guestResult.expiresAt}\n（仅限客户端导入订阅，无法登录后台）`;
                                            const ok = await copyToClipboard(copyText);
                                            if (ok) {
                                                toast.success(locale === 'en-US' ? 'Guest pass copied' : '已复制访客信息');
                                            } else {
                                                toast.error(t('comp.common.copyFailed'));
                                            }
                                        }}
                                    >
                                        <HiOutlineClipboard /> {locale === 'en-US' ? 'Copy All Info' : '复制完整信息'}
                                    </button>
                                    <button
                                        type="button"
                                        className="btn btn-primary"
                                        onClick={() => setGuestModalOpen(false)}
                                    >
                                        {t('comp.users.close')}
                                    </button>
                                </div>
                            </>
                        )}
                    </div>
                </ModalShell>
            )}
        </>
    );
}
