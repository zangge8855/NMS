import React, { useEffect, useState, useMemo, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import api from '../../api/client';
import Header from '../Layout/Header';
import SkeletonTable from '../UI/SkeletonTable';
import EmptyState from '../UI/EmptyState';
import ClientIpModal from '../UI/ClientIpModal';
import ClientHwidSection from '../Servers/panelFeatures/ClientHwidSection';
import CopyFeedbackButton from '../UI/CopyFeedbackButton';
import VirtualList from '../UI/VirtualList';
import ModalShell from '../UI/ModalShell';
import BatchResultModal from '../Batch/BatchResultModal';
import useAnimatedCounter from '../../hooks/useAnimatedCounter';
import { formatBytes, formatDateOnly, formatDateTime, getErrorMessage } from '../../utils/format';
import { attachBatchRiskToken } from '../../utils/riskConfirm';
import {
    type AccessGeoDisplay,
    GEO_PLACEHOLDER,
    countryCodeToFlag,
    formatOptionWithFlag,
    resolveAccessGeoDisplay,
    resolveNodeFlag,
    resolveServerFlag,
} from '../../utils/accessGeo';
import {
    formatUsagePercentLabel,
    getClientDedupKey,
    mergeInboundClientStats,
    resolveClientUsed,
    resolveUsageBarWidth,
    resolveUsagePercent,
    resolveUsageTone,
    safeNumber,
} from '../../utils/inboundClients';
import {
    bytesToGigabytesInput,
    gigabytesInputToBytes,
    normalizeLimitIp,
} from '../../utils/entitlements';
import { buildOnlineMatchMap, countClientOnlineSessions } from '../../utils/clientPresence';
import { isUnsupportedPanelClientIpsError, normalizePanelClientIps } from '../../utils/panelClientIps';
import { buildSubscriptionProfileBundle, findSubscriptionProfile } from '../../utils/subscriptionProfiles';
import { getClientIdentifier } from '../../utils/protocol';
import SubscriptionClientLinks from '../Subscriptions/SubscriptionClientLinks';
import toast from 'react-hot-toast';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useOptionalAuth } from '../../contexts/AuthContext';
import { useI18n } from '../../contexts/LanguageContext';
import { useServer } from '../../contexts/ServerContext';
import { canManageUserTarget, canMutateOperations, resolveOptionalAuthActor } from '../../utils/permissions';
import SectionHeader from '../UI/SectionHeader';
import ExpandableQRCode from '../UI/ExpandableQRCode';
import CountryFlag from '../UI/CountryFlag';
import InboundRemarkPill from '../UI/InboundRemarkPill';
import useMediaQuery from '../../hooks/useMediaQuery';
import { fetchServerPanelData, invalidateServerPanelDataCache } from '../../utils/serverPanelDataCache';
import { invalidateManagedUsersCache } from '../../utils/managedUsersCache';
import { readSessionSnapshot, writeSessionSnapshot } from '../../utils/sessionSnapshot';
import { getAuditEventLabel } from '../../utils/auditEventLabels';
import { isSuiServer } from '../../utils/panelType';
import { handleRovingTabKeyDown } from '../../utils/rovingTabs';
import {
    HiOutlineArrowLeft,
    HiOutlineNoSymbol,
    HiOutlinePlayCircle,
    HiOutlineCalendarDays,
    HiOutlineClock,
    HiOutlineEnvelope,
    HiOutlineShieldCheck,
    HiOutlineKey,
    HiOutlineArrowPath,
    HiOutlinePencilSquare,
    HiOutlineGlobeAlt,
    HiOutlineXMark,
    HiOutlineDocumentDuplicate,
    HiOutlineAdjustmentsHorizontal,
    HiOutlineTrash,
    HiOutlineArrowTopRightOnSquare,
    HiOutlineWrenchScrewdriver,
    HiOutlineArrowsRightLeft,
    HiOutlineCheckCircle,
    HiOutlineExclamationTriangle,
} from 'react-icons/hi2';

function normalizeInactiveReason(reason: any, locale = 'zh-CN') {
    const text = String(reason || '').trim().toLowerCase();
    if (locale === 'en-US') {
        if (!text) return 'Available';
        if (text === 'expired' || text === 'subscription_expired' || text === 'all-expired-or-disabled') return 'All nodes have expired or are disabled';
        if (text === 'depleted' || text === 'traffic_depleted') return 'Traffic quota depleted';
        if (text === 'disabled' || text === 'user_disabled') return 'Account is disabled';
        if (text === 'blocked-by-policy') return 'Blocked by subscription policy';
        if (text === 'user-not-found') return 'User not found';
        if (text === 'no-links-found') return 'No usable node links were generated';
        return String(reason || '');
    }
    if (!text) return '可用';
    if (text === 'expired' || text === 'subscription_expired' || text === 'all-expired-or-disabled') return '全部节点已过期或禁用';
    if (text === 'depleted' || text === 'traffic_depleted') return '流量配额已耗尽';
    if (text === 'disabled' || text === 'user_disabled') return '用户已被停用';
    if (text === 'blocked-by-policy') return '被订阅权限策略限制';
    if (text === 'user-not-found') return '未找到该用户';
    if (text === 'no-links-found') return '未生成可用节点链接';
    return String(reason || '');
}

function clampProgress(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.min(100, numeric));
}

function pickProgressTone(progress, { inverse = false } = {}) {
    if (!inverse) {
        if (progress >= 85) return 'danger';
        if (progress >= 60) return 'warning';
        return 'info';
    }
    if (progress <= 15) return 'danger';
    if (progress <= 40) return 'warning';
    return 'success';
}

function buildExpiryProgress(expiryTime, locale = 'zh-CN') {
    const timestamp = Number(expiryTime || 0);
    if (!(timestamp > 0)) {
        return {
            progress: 100,
            tone: 'success',
            meta: '∞',
        };
    }

    const remainingMs = timestamp - Date.now();
    if (remainingMs <= 0) {
        return {
            progress: 0,
            tone: 'danger',
            meta: locale === 'en-US' ? 'Expired' : '已到期',
        };
    }

    const remainingDays = Math.max(1, Math.ceil(remainingMs / 86400000));
    return {
        progress: clampProgress((remainingDays / 30) * 100),
        tone: remainingDays <= 3 ? 'danger' : remainingDays <= 7 ? 'warning' : 'success',
        meta: locale === 'en-US' ? `${remainingDays}d` : `${remainingDays} 天`,
    };
}

function resolveClientPresence(client, copy) {
    const sessions = Number(client?.onlineSessions || 0);
    if (sessions > 0) {
        return {
            online: true,
            label: copy.labels.online,
            detail: copy.labels.onlineSessions.replace('{count}', String(sessions)),
        };
    }
    return {
        online: false,
        label: copy.labels.offline,
        detail: '',
    };
}

function toLocalDateTimeInput(timestamp: number): string {
    const ts = Number(timestamp || 0);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function collectTrackedUserEmails(user) {
    return Array.from(new Set(
        [user?.subscriptionEmail, user?.email]
            .map((value) => String(value || '').trim().toLowerCase())
            .filter(Boolean)
    ));
}

function getUserDetailCopy(locale = 'zh-CN') {
    if (locale === 'en-US') {
        return {
            unsetEmail: 'No email set',
            backToUsers: 'Back to Users',
            userMissingTitle: 'User not found',
            userMissingSubtitle: 'The user may have been deleted',
            tabs: {
                overview: 'Overview',
                subscription: 'Subscription',
                clients: 'Nodes',
                activity: 'Activity',
            },
            auditLabels: {
                login_success: 'Sign-in Succeeded',
                login_failed: 'Sign-in Failed',
                login_denied_email_unverified: 'Sign-in Denied',
                login_denied_user_disabled: 'Sign-in Denied',
                password_changed: 'Password Changed',
                account_email_updated: 'Account Updated',
                user_updated: 'User Updated',
                user_enabled: 'User Enabled',
                user_disabled: 'User Disabled',
                user_deleted: 'User Deleted',
                user_subscription_binding_updated: 'Subscription Binding Updated',
                user_subscription_provisioned: 'Subscription Enabled',
                user_expiry_updated: 'Expiry Updated',
                user_password_reset_by_admin: 'Password Reset by Admin',
                user_policy_updated: 'User Policy Updated',
                user_client_cloned: 'Client Cloned',
                user_client_clone_updated: 'Cloned Client Updated',
                user_client_clone_deleted: 'Cloned Client Deleted',
                subscription_token_issued: 'Subscription Token Issued',
                subscription_token_revoked: 'Subscription Token Revoked',
            },
            labels: {
                subscriptionAccess: 'Subscription Access',
                auditEvent: 'Audit Event',
                success: 'Success',
                expired: 'Expired',
                revoked: 'Revoked',
                failed: 'Failed',
                info: 'Info',
                unknown: 'Unknown',
                target: 'Target',
                subscriptionEmail: 'Subscription Email',
                statusEnabled: 'Status Enabled',
                statusDisabled: 'Status Disabled',
                expiry: 'Expiry',
                servers: 'Servers',
                protocols: 'Protocols',
                limitIp: 'IP Limit',
                trafficLimit: 'Traffic Limit',
                deployment: 'Deployment',
                cleanupError: 'Cleanup Error',
                mode: 'Mode',
                format: 'Format',
                userId: 'User ID',
                registeredAt: 'Registered',
                lastLoginAt: 'Last Sign-in',
                copiedUserId: 'User ID copied',
                loadUserFailed: 'Failed to load user detail',
                loadSubscriptionFailed: 'Failed to load subscription detail',
                noCopyableSubscription: 'No subscription address to copy',
                copiedSubscription: '{label} subscription address copied',
                resetTitle: 'Reset Subscription Link',
                resetMessage: 'Resetting invalidates the old address immediately. The client must import the new address again.',
                resetTarget: 'Target Email',
                resetConfirm: 'Reset Link',
                resetDone: 'Subscription link reset',
                resetFailed: 'Failed to reset subscription link',
                userEnabled: 'User enabled',
                userDisabled: 'User disabled',
                enableUser: 'Enable this user',
                disableUser: 'Disable this user',
                actionFailed: 'Action failed',
                clientIpTitle: 'Node Access IP - {server}',
                clientIpSubtitle: '{email} · Node-level record{inbound}',
                clientIpInbound: ' · Inbound {name}',
                clientIpLoadFailed: 'Failed to load node access IPs',
                clientIpUnsupported: 'This node uses an older 3x-ui version and does not support the clientIps API',
                clearClientIpTitle: 'Clear Node Access IPs',
                clearClientIpMessage: 'Clear node access IPs for {email} on {server}?',
                clearClientIpConfirm: 'Clear',
                clearClientIpDone: 'Node access IPs cleared',
                clearClientIpFailed: 'Failed to clear node access IPs',
                roleAdmin: 'Admin',
                roleOperator: 'Operator',
                roleAuditor: 'Auditor',
                roleUser: 'User',
                enabled: 'Enabled',
                disabled: 'Disabled',
                emailVerified: 'Email Verified',
                emailUnverified: 'Email Unverified',
                totalTraffic: 'Total Traffic',
                usedTraffic: 'Used Traffic',
                availableTraffic: 'Available Traffic',
                liveUsageSpeed: 'Live Speed',
                liveUsagePending: 'Calculating',
                nodeCount: 'Nodes',
                accessCount: 'Subscription Access',
                auditCount: 'Audit Records',
                clientSummaryLoading: 'Loading node summary...',
                upload: 'Upload',
                download: 'Download',
                online: 'Online',
                offline: 'Offline',
                onlineSessions: '{count} sessions',
                accessPolicy: 'Access Policy',
                unlimited: 'Unlimited',
                blocked: 'Blocked',
                available: 'Available',
                unavailable: 'Unavailable',
                refresh: 'Refresh',
                resetLink: 'Reset Link',
                copyAddress: 'Copy Address',
                noSubscriptionTitle: 'No subscription info',
                noSubscriptionSubtitle: 'This user does not have an available subscription address yet',
                subscriptionInfo: 'Subscription Details',
                subscriptionIntro: 'Choose a profile, copy the address, and import it.',
                selectedProfile: 'Current Profile',
                selectedProfileHint: 'Use this profile for direct import or copy the address below.',
                currentAddress: 'Current Address',
                noSubscriptionAddress: 'No address is available for this format',
                converterEnabled: 'External converter enabled',
                converterBuiltin: 'Generated by built-in NMS subscription service',
                matchedNodes: 'Active nodes {active} / matched nodes {raw}',
                filteredStats: 'Filtering',
                filteredSummary: 'Filtered: expired {expired} / disabled {disabled} / policy {policy}',
                justThreeSteps: 'Only these three steps',
                justThreeStepsText: 'Choose a profile, copy the address, and import it.',
                availableProfiles: '{count} profiles available',
                stepChooseProfileTitle: 'Choose Profile',
                stepChooseProfileText: 'Pick the format that matches the client you will use.',
                stepCopyAddressTitle: 'Copy Address',
                stepCopyAddressText: 'The address below is the core item the user actually needs.',
                stepImportClientTitle: 'Import Client',
                stepImportClientText: 'Use the QR code or the client suggestions below to finish import.',
                qrTitle: 'QR Code',
                qrHint: 'Scan with {label} to import',
                qrUnavailable: 'No QR code is available for this format',
                clientIpNotice: 'If the node runs an older 3x-ui build without the clientIps API, the Node IP button is disabled automatically.',
                batchAdjustClients: 'Batch Adjust Expiry / Traffic',
                noClientsTitle: 'No node records',
                noClientsSubtitle: 'This user is not linked to any node yet',
                server: 'Server',
                inbound: 'Inbound',
                protocol: 'Protocol',
                traffic: 'Traffic',
                expiryTime: 'Expiry Time',
                status: 'Status',
                actions: 'Actions',
                permanent: 'Permanent',
                nodeIp: 'Node IP',
                missingEmailForClient: 'This node record does not include an email identifier',
                viewNodeIp: 'View proxy access IPs for this user on the current node',
                noActivityTitle: 'No activity yet',
                noActivitySubtitle: 'This user has no audit or access records yet',
                actor: 'Actor',
                node: 'Node',
                ip: 'IP',
                ua: 'UA',
                location: 'Location',
                carrier: 'Carrier',
                requestPath: 'Path',
                requestMethod: 'Method',
                resource: 'Resource',
                redacted: 'Legacy-redacted',
            },
        };
    }

    return {
        unsetEmail: '未设置邮箱',
        backToUsers: '返回用户列表',
        userMissingTitle: '用户不存在',
        userMissingSubtitle: '该用户可能已被删除',
        tabs: {
            overview: '概览',
            subscription: '订阅',
            clients: '节点',
            activity: '活动日志',
        },
        auditLabels: {
            login_success: '登录成功',
            login_failed: '登录失败',
            login_denied_email_unverified: '登录被拒绝',
            login_denied_user_disabled: '登录被拒绝',
            password_changed: '修改密码',
            account_email_updated: '更新账号信息',
            user_updated: '更新用户资料',
            user_enabled: '启用用户',
            user_disabled: '停用用户',
            user_deleted: '删除用户',
            user_subscription_binding_updated: '更新订阅绑定',
            user_subscription_provisioned: '开通订阅',
            user_expiry_updated: '更新到期时间',
            user_password_reset_by_admin: '管理员重置密码',
            user_policy_updated: '更新用户策略',
            user_client_cloned: '复制客户端节点',
            user_client_clone_updated: '更新复制节点标签',
            user_client_clone_deleted: '删除复制客户端',
            subscription_token_issued: '签发订阅令牌',
            subscription_token_revoked: '撤销订阅令牌',
        },
        labels: {
            subscriptionAccess: '订阅访问',
            auditEvent: '审计事件',
            success: '成功',
            expired: '已过期',
            revoked: '已撤销',
            failed: '失败',
            info: '信息',
            unknown: '未知',
            target: '目标',
            subscriptionEmail: '订阅邮箱',
            statusEnabled: '状态 已启用',
            statusDisabled: '状态 已停用',
            expiry: '到期',
            servers: '服务器',
            protocols: '协议',
            limitIp: '限 IP',
            trafficLimit: '限流量',
            deployment: '部署',
            cleanupError: '清理异常',
            mode: '模式',
            format: '格式',
            userId: '用户 ID',
            registeredAt: '注册',
            lastLoginAt: '最后登录',
            copiedUserId: '用户 ID 已复制',
            loadUserFailed: '加载用户详情失败',
            loadSubscriptionFailed: '加载订阅详情失败',
            noCopyableSubscription: '暂无可复制订阅地址',
            copiedSubscription: '{label} 订阅地址已复制',
            resetTitle: '重置订阅链接',
            resetMessage: '重置后旧订阅地址会立即失效，客户端需要重新导入新地址。',
            resetTarget: '目标邮箱',
            resetConfirm: '确认重置',
            resetDone: '订阅链接已重置',
            resetFailed: '重置订阅链接失败',
            userEnabled: '用户已启用',
            userDisabled: '用户已停用',
            enableUser: '启用该用户',
            disableUser: '禁用该用户',
            actionFailed: '操作失败',
            clientIpTitle: '节点访问 IP — {server}',
            clientIpSubtitle: '{email} · 节点级记录{inbound}',
            clientIpInbound: ' · 入站 {name}',
            clientIpLoadFailed: '加载节点访问 IP 失败',
            clientIpUnsupported: '当前节点的 3x-ui 版本不支持节点 IP 接口',
            clearClientIpTitle: '清空节点访问 IP',
            clearClientIpMessage: '确定清空 {email} 在 {server} 的节点访问 IP 记录吗？',
            clearClientIpConfirm: '确认清空',
            clearClientIpDone: '节点访问 IP 记录已清空',
            clearClientIpFailed: '清空节点访问 IP 失败',
            roleAdmin: '管理员',
            roleOperator: '运维员',
            roleAuditor: '审计员',
            roleUser: '用户',
            enabled: '已启用',
            disabled: '已停用',
            emailVerified: '邮箱已验证',
            emailUnverified: '邮箱未验证',
            totalTraffic: '总流量',
            usedTraffic: '已用流量',
            availableTraffic: '可用流量',
            liveUsageSpeed: '实时速度',
            liveUsagePending: '计算中',
            nodeCount: '节点数',
            accessCount: '订阅访问',
            auditCount: '审计记录',
            clientSummaryLoading: '节点汇总加载中...',
            upload: '上行',
            download: '下行',
            online: '在线',
            offline: '离线',
            onlineSessions: '{count} 会话',
            accessPolicy: '访问策略',
            unlimited: '不限',
            blocked: '禁止',
            available: '可用',
            unavailable: '失效',
            refresh: '刷新',
            resetLink: '重置链接',
            copyAddress: '复制地址',
            noSubscriptionTitle: '暂无订阅信息',
            noSubscriptionSubtitle: '该用户尚未生成可用订阅地址',
            subscriptionInfo: '订阅资料',
            subscriptionIntro: '选类型，复制地址，导入客户端。',
            selectedProfile: '当前配置文件',
            selectedProfileHint: '按这个配置文件直接导入，或复制下面的地址即可。',
            currentAddress: '当前地址',
            noSubscriptionAddress: '当前格式暂无可用订阅地址',
            converterEnabled: '已启用外部订阅转换器',
            converterBuiltin: '使用 NMS 内置订阅生成',
            matchedNodes: '活跃节点 {active} / 匹配节点 {raw}',
            filteredStats: '过滤情况',
            filteredSummary: '已过滤：过期 {expired} / 禁用 {disabled} / 策略限制 {policy}',
            justThreeSteps: '就这三步',
            justThreeStepsText: '选类型，复制地址，导入客户端。',
            availableProfiles: '共 {count} 个配置文件',
            stepChooseProfileTitle: '选择配置文件',
            stepChooseProfileText: '先选和客户端对应的配置文件格式。',
            stepCopyAddressTitle: '复制订阅地址',
            stepCopyAddressText: '下面这条地址就是用户真正要用的核心信息。',
            stepImportClientTitle: '导入客户端',
            stepImportClientText: '扫码或按下面的客户端下载后导入。',
            qrTitle: '二维码',
            qrHint: '使用 {label} 扫码导入',
            qrUnavailable: '当前格式暂无二维码',
            clientIpNotice: '若节点 3x-ui 版本较低无 clientIps 接口，节点 IP 按钮会自动禁用。',
            batchAdjustClients: '批量调整到期 / 流量',
            noClientsTitle: '暂无节点记录',
            noClientsSubtitle: '该用户在各节点上还没有关联配置',
            server: '服务器',
            inbound: '入站',
            protocol: '协议',
            traffic: '流量',
            expiryTime: '到期时间',
            status: '状态',
            actions: '操作',
            permanent: '永久',
            nodeIp: '节点 IP',
            missingEmailForClient: '该节点记录缺少邮箱标识',
            viewNodeIp: '查看该用户在当前节点上的代理访问 IP',
            noActivityTitle: '暂无活动记录',
            noActivitySubtitle: '该用户尚无审计或访问记录',
            actor: '操作者',
            node: '节点',
            ip: 'IP',
            ua: 'UA',
            location: '地区',
            carrier: '运营商',
            requestPath: '路径',
            requestMethod: '方法',
            resource: '资源',
            redacted: '历史脱敏',
        },
    };
}

function UserAvatar({ username }) {
    const initial = String(username || '?').charAt(0).toUpperCase();
    return <div className="user-avatar user-avatar-lg">{initial}</div>;
}

function StatCard({ label, value }) {
    const isNum = typeof value === 'number';
    const animated = useAnimatedCounter(isNum ? value : 0);
    const displayValue = isNum ? String(animated) : (value || '...');
    return (
        <div className="stat-mini-card">
            <div className="stat-mini-value" title={displayValue}>
                <span className="stat-mini-value-text">{displayValue}</span>
            </div>
            <div className="stat-mini-label">{label}</div>
        </div>
    );
}

function formatTime(ts, locale = 'zh-CN') {
    return formatDateTime(ts, locale);
}

function timelineOutcomeClass(outcome) {
    if (outcome === 'success' || outcome === 'ok') return 'success';
    if (outcome === 'failed' || outcome === 'denied') return 'danger';
    if (outcome === 'info') return 'info';
    return '';
}

function normalizeAccessOutcome(status) {
    const value = String(status || '').trim().toLowerCase();
    if (value === 'success' || value === 'ok') return 'success';
    if (value === 'expired') return 'expired';
    if (value === 'revoked') return 'revoked';
    return 'failed';
}

function formatTimelineTitle(item, copy, locale) {
    if (item.type === 'access') return copy.labels.subscriptionAccess;
    return copy.auditLabels[item.eventKey]
        || getAuditEventLabel(item.eventKey, locale)
        || item.eventKey
        || copy.labels.auditEvent;
}

function formatOutcomeLabel(item, copy) {
    if (item.type === 'access') {
        if (item.accessStatus === 'success' || item.accessStatus === 'ok') return copy.labels.success;
        if (item.accessStatus === 'expired') return copy.labels.expired;
        if (item.accessStatus === 'revoked') return copy.labels.revoked;
        return copy.labels.failed;
    }
    if (item.outcome === 'success' || item.outcome === 'ok') return copy.labels.success;
    if (item.outcome === 'failed' || item.outcome === 'denied') return copy.labels.failed;
    if (item.outcome === 'info') return copy.labels.info;
    return copy.labels.unknown;
}

function resolveAccessGeoDisplayForLocale(item: any, locale = 'zh-CN'): AccessGeoDisplay {
    return (resolveAccessGeoDisplay as (entry: any, currentLocale?: string) => AccessGeoDisplay)(item, locale);
}

function formatSummaryText(item, copy, locale = 'zh-CN') {
    const parts = [];

    if (item.type === 'access') {
        const geoDisplay = resolveAccessGeoDisplayForLocale(item, locale);
        if (item.reason) parts.push(item.reason);
        if (item.mode) parts.push(`${copy.labels.mode} ${item.mode}`);
        if (item.format) parts.push(`${copy.labels.format} ${item.format}`);
        if (geoDisplay.location && geoDisplay.location !== GEO_PLACEHOLDER) parts.push(`${copy.labels.location} ${geoDisplay.location}`);
        if (geoDisplay.carrier) parts.push(`${copy.labels.carrier} ${geoDisplay.carrier}`);
        return parts.join(' · ');
    }

    if (item.summary) parts.push(item.summary);
    if (item.path) parts.push(item.path);
    return parts.join(' · ');
}

function formatTimelineIp(item, copy) {
    if (item.ip) return item.ip;
    if (item.ipMasked) return copy.labels.redacted;
    return '—';
}

function formatTimelineUserAgent(item, copy) {
    if (item.userAgent) return item.userAgent;
    if (item.userAgentMasked) return copy.labels.redacted;
    return '';
}

function buildTimelineFacts(item, copy, locale = 'zh-CN', serverNameById?: Map<string, string>) {
    const facts = [];
    const geoDisplay = resolveAccessGeoDisplayForLocale(item, locale);
    const userAgent = formatTimelineUserAgent(item, copy);
    const resource = [item.resourceType, item.resourceId].filter(Boolean).join(' / ');
    const resolvedServerName = item.serverId
        ? (serverNameById?.get(String(item.serverId).trim()) || item.serverId)
        : '';

    facts.push({ label: copy.labels.ip, value: formatTimelineIp(item, copy) });
    if (geoDisplay.location && geoDisplay.location !== GEO_PLACEHOLDER) {
        facts.push({ label: copy.labels.location, value: geoDisplay.location });
    }
    if (geoDisplay.carrier) {
        facts.push({ label: copy.labels.carrier, value: geoDisplay.carrier });
    }
    if (item.actor) {
        facts.push({ label: copy.labels.actor, value: item.actor });
    }
    if (resolvedServerName) {
        facts.push({ label: copy.labels.node, value: resolvedServerName });
    }
    if (item.method) {
        facts.push({ label: copy.labels.requestMethod, value: item.method });
    }
    if (item.path) {
        facts.push({ label: copy.labels.requestPath, value: item.path });
    }
    if (resource) {
        facts.push({ label: copy.labels.resource, value: resource });
    }
    if (userAgent) {
        facts.push({ label: copy.labels.ua, value: userAgent });
    }
    return facts;
}

function normalizeDetailTab(value) {
    const text = String(value || '').trim().toLowerCase();
    if (['overview', 'subscription', 'clients', 'activity'].includes(text)) {
        return text;
    }
    return 'overview';
}

function normalizeUserDetailPayload(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const nextUser = payload.user && typeof payload.user === 'object'
        ? {
            ...payload.user,
            enabled: payload.user.enabled !== false,
        }
        : payload.user;
    return {
        ...payload,
        user: nextUser,
    };
}

const USER_DETAIL_SNAPSHOT_TTL_MS = 2 * 60_000;
const USER_DETAIL_LIVE_TRAFFIC_POLL_MS = 15_000;
const EMPTY_LIVE_TRAFFIC_SUMMARY = Object.freeze({
    ready: false,
    upPerSecond: 0,
    downPerSecond: 0,
    totalPerSecond: 0,
});

function normalizeTrafficCounter(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function buildTrackedClientKey(client: any = {}) {
    const serverId = String(client?.serverId || '').trim();
    const inboundId = String(client?.inboundId || '').trim();
    const email = String(client?.email || '').trim().toLowerCase();
    const protocol = String(client?.protocol || '').trim().toLowerCase();
    const port = String(client?.port || '').trim();
    if (!serverId || !inboundId || !email) return '';
    return [serverId, inboundId, email, protocol, port].join('::');
}

function buildClientTrafficCounterMap(clients = []) {
    const counters = new Map();
    (Array.isArray(clients) ? clients : []).forEach((client) => {
        const key = buildTrackedClientKey(client);
        if (!key) return;
        const current = counters.get(key) || { up: 0, down: 0 };
        current.up += normalizeTrafficCounter(client?.up);
        current.down += normalizeTrafficCounter(client?.down);
        counters.set(key, current);
    });
    return counters;
}

function buildLiveTrafficSnapshot(clients = [], previousSnapshot = null, checkedAtMs = Date.now()) {
    const counters = buildClientTrafficCounterMap(clients);
    const previousCheckedAtMs = Number(previousSnapshot?.checkedAtMs || 0);
    const elapsedSeconds = previousCheckedAtMs > 0 && checkedAtMs > previousCheckedAtMs
        ? Math.max(1, (checkedAtMs - previousCheckedAtMs) / 1000)
        : 0;

    let upDelta = 0;
    let downDelta = 0;

    if (elapsedSeconds > 0 && previousSnapshot?.counters instanceof Map) {
        counters.forEach((counter, key) => {
            const previousCounter = previousSnapshot.counters.get(key);
            if (!previousCounter) return;
            upDelta += Math.max(0, normalizeTrafficCounter(counter.up) - normalizeTrafficCounter(previousCounter.up));
            downDelta += Math.max(0, normalizeTrafficCounter(counter.down) - normalizeTrafficCounter(previousCounter.down));
        });
    }

    const ready = elapsedSeconds > 0;
    const upPerSecond = ready ? upDelta / elapsedSeconds : 0;
    const downPerSecond = ready ? downDelta / elapsedSeconds : 0;

    return {
        checkedAtMs,
        counters,
        summary: {
            ready,
            upPerSecond,
            downPerSecond,
            totalPerSecond: upPerSecond + downPerSecond,
        },
    };
}

function buildUserDetailSnapshotKey(userId) {
    return `user_detail_v1:${String(userId || '').trim()}`;
}

function readUserDetailSnapshot(userId) {
    const normalizedUserId = String(userId || '').trim();
    if (!normalizedUserId) return null;

    const snapshot = readSessionSnapshot(buildUserDetailSnapshotKey(normalizedUserId), {
        maxAgeMs: USER_DETAIL_SNAPSHOT_TTL_MS,
        fallback: null,
    });
    if (!snapshot || typeof snapshot !== 'object') return null;

    return {
        detail: normalizeUserDetailPayload(snapshot?.detail || null),
        clientData: Array.isArray(snapshot?.clientData) ? snapshot.clientData : [],
        clientsFetched: snapshot?.clientsFetched === true,
        subscriptionResult: snapshot?.subscriptionResult && typeof snapshot.subscriptionResult === 'object'
            ? snapshot.subscriptionResult
            : null,
        subscriptionFetched: snapshot?.subscriptionFetched === true,
        subscriptionProfileKey: String(snapshot?.subscriptionProfileKey || 'v2rayn'),
    };
}

function TimelineEntry({ item, index, copy, locale, serverNameById }: { item: any; index: number; copy: any; locale: string; serverNameById?: Map<string, string> }) {
    const resolvedServerName = item.serverId
        ? (serverNameById?.get(String(item.serverId).trim()) || item.serverId)
        : '';
    return (
        <div key={item.id || index} className="timeline-item">
            <div className={`timeline-dot ${timelineOutcomeClass(item.outcome)}`} />
            <div className="timeline-content">
                <div className="timeline-head">
                    <span className="font-medium">{formatTimelineTitle(item, copy, locale)}</span>
                    <span className="timeline-time">{formatTime(item.ts, locale)}</span>
                </div>
                <div className="flex gap-2 flex-wrap mt-2">
                    <span className={`badge ${item.type === 'access' ? 'badge-info' : 'badge-neutral'}`}>
                        {item.type === 'access' ? copy.labels.subscriptionAccess : copy.labels.auditEvent}
                    </span>
                    <span className={`badge ${item.outcome === 'success' || item.outcome === 'ok' ? 'badge-success' : item.outcome === 'failed' || item.outcome === 'denied' ? 'badge-danger' : 'badge-neutral'}`}>
                        {formatOutcomeLabel(item, copy)}
                    </span>
                    {item.actor && <span className="badge badge-neutral">{copy.labels.actor} {item.actor}</span>}
                    {resolvedServerName && <span className="badge badge-info">{copy.labels.node} {resolvedServerName}</span>}
                    {item.tokenId && <span className="badge badge-neutral">Token {item.tokenId}</span>}
                </div>
                {formatSummaryText(item, copy, locale) && <div className="text-sm text-muted mt-2">{formatSummaryText(item, copy, locale)}</div>}
                <div className="timeline-fact-grid mt-3">
                    {buildTimelineFacts(item, copy, locale, serverNameById).map((fact) => (
                        <div key={`${item.id}-${fact.label}`} className="timeline-fact-card">
                            <div className="timeline-fact-label">{fact.label}</div>
                            <div className="timeline-fact-value">{fact.value}</div>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

export default function UserDetail() {
    const auth = useOptionalAuth();
    const { role: actorRole } = resolveOptionalAuthActor(auth);
    const canMutate = canMutateOperations(actorRole);
    const { locale, t } = useI18n();
    const copy = useMemo(() => getUserDetailCopy(locale), [locale]);
    const isCompactLayout = useMediaQuery('(max-width: 768px)');
    const { servers, loading: serversLoading } = useServer();
    const { userId } = useParams();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const confirmAction = useConfirm();
    const isMountedRef = useRef(true);
    const detailRequestIdRef = useRef(0);
    const clientRequestIdRef = useRef(0);
    const subscriptionRequestIdRef = useRef(0);
    const clientIpRequestIdRef = useRef(0);
    const detailBootstrapRef = useRef(readUserDetailSnapshot(userId));
    const preserveBootstrapClientsRef = useRef(detailBootstrapRef.current?.clientsFetched === true);
    const liveTrafficSnapshotRef = useRef(null);
    const lastClientFetchAtRef = useRef(0);
    const serverInventoryKey = useMemo(
        () => servers.map((server) => String(server?.id || '')).filter(Boolean).join('|'),
        [servers]
    );

    const [loading, setLoading] = useState(() => !detailBootstrapRef.current?.detail);
    const [detail, setDetail] = useState(() => detailBootstrapRef.current?.detail || null);
    const [activeTab, setActiveTab] = useState(() => normalizeDetailTab(searchParams.get('tab')));

    const [subscriptionLoading, setSubscriptionLoading] = useState(false);
    const [subscriptionResult, setSubscriptionResult] = useState(() => detailBootstrapRef.current?.subscriptionResult || null);
    const [subscriptionProfileKey, setSubscriptionProfileKey] = useState(() => detailBootstrapRef.current?.subscriptionProfileKey || 'v2rayn');
    const [subscriptionResetLoading, setSubscriptionResetLoading] = useState(false);

    // Client data from servers
    const [clientData, setClientData] = useState(() => detailBootstrapRef.current?.clientData || []);
    const [clientsLoading, setClientsLoading] = useState(false);
    const [clientsFetched, setClientsFetched] = useState(() => detailBootstrapRef.current?.clientsFetched === true);
    const [liveTrafficSummary, setLiveTrafficSummary] = useState<{ ready: boolean; upPerSecond: number; downPerSecond: number; totalPerSecond: number }>(() => ({ ...EMPTY_LIVE_TRAFFIC_SUMMARY }));
    const [clientIpSupportByServer, setClientIpSupportByServer] = useState<Record<string, any>>({});
    const [subscriptionFetched, setSubscriptionFetched] = useState(() => detailBootstrapRef.current?.subscriptionFetched === true);
    const [clientIpModal, setClientIpModal] = useState({
        open: false,
        serverId: '',
        serverName: '',
        email: '',
        title: '',
        subtitle: '',
        items: [],
        loading: false,
        clearing: false,
        error: '',
    });
    const [clientAdjustOpen, setClientAdjustOpen] = useState(false);
    const [clientAdjustDays, setClientAdjustDays] = useState('');
    const [clientAdjustTrafficGb, setClientAdjustTrafficGb] = useState('');
    const [clientAdjustSaving, setClientAdjustSaving] = useState(false);
    const [batchResultData, setBatchResultData] = useState(null);
    const [batchResultTitle, setBatchResultTitle] = useState(locale === 'en-US' ? 'Batch Adjust Result' : '批量调整结果');
    const [serverInboundsByServerId, setServerInboundsByServerId] = useState<Record<string, any[]>>({});
    const [cloneModalOpen, setCloneModalOpen] = useState(false);
    const [cloneSubmitting, setCloneSubmitting] = useState(false);
    const [cloneLoadingInbounds, setCloneLoadingInbounds] = useState(false);
    const [cloneResult, setCloneResult] = useState<any>(null);
    const [cloneForm, setCloneForm] = useState({
        serverId: '',
        inboundId: '',
        nodeLabel: '',
        clientEmail: '',
        trafficLimitGb: '0',
        expiryDate: '',
        limitIp: '0',
        sourceClientEmail: '',
        sourceClientIdentifier: '',
    });
    const [quotaModalTarget, setQuotaModalTarget] = useState<any>(null);
    const [quotaForm, setQuotaForm] = useState({
        trafficLimitGb: '0',
        expiryDate: '',
        limitIp: '0',
    });
    const [quotaSaving, setQuotaSaving] = useState(false);
    const [deletingBindingId, setDeletingBindingId] = useState('');
    const [ruleTemplateNameById, setRuleTemplateNameById] = useState<Record<string, string>>({});
    // Diagnostics state
    const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
    const [diagnosticsResult, setDiagnosticsResult] = useState<any>(null);
    const [diagnosticsError, setDiagnosticsError] = useState('');
    // Cross-node migration state
    const [migrateModalTarget, setMigrateModalTarget] = useState<any>(null);
    const [migrateForm, setMigrateForm] = useState({
        targetServerId: '',
        targetInboundId: '',
        sourceAction: 'disable' as 'keep' | 'disable' | 'delete',
        preserveRemainingQuota: true,
        rotateCredentials: false,
    });
    const [migrateSubmitting, setMigrateSubmitting] = useState(false);
    const [migrateResult, setMigrateResult] = useState<any>(null);
    // Inline user edit modal state
    const [inlineEditOpen, setInlineEditOpen] = useState(false);
    const [inlineEditSaving, setInlineEditSaving] = useState(false);
    const [inlineEditGroups, setInlineEditGroups] = useState<any[]>([]);
    const [inlineEditForm, setInlineEditForm] = useState({
        username: '',
        email: '',
        subscriptionEmail: '',
        groupId: '',
    });

    const activeRuleTemplateId = String(
        (detail?.effectivePolicy || detail?.policy)?.subscriptionRuleTemplateId || ''
    ).trim();

    useEffect(() => {
        if (!activeRuleTemplateId || activeRuleTemplateId === 'smart-routing' || activeRuleTemplateId === 'global' || activeRuleTemplateId === 'direct-nodes') {
            return;
        }
        if (ruleTemplateNameById[activeRuleTemplateId]) return;
        let cancelled = false;
        api.get('/subscriptions/rule-templates')
            .then((res) => {
                if (cancelled) return;
                const items = Array.isArray(res.data?.obj?.items) ? res.data.obj.items : [];
                const nextMap: Record<string, string> = {};
                items.forEach((item: any) => {
                    const id = String(item?.id || '').trim();
                    const name = String(item?.name || '').trim();
                    if (id && name) nextMap[id] = name;
                });
                if (Object.keys(nextMap).length > 0) {
                    setRuleTemplateNameById((prev) => ({ ...prev, ...nextMap }));
                }
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [activeRuleTemplateId, ruleTemplateNameById]);

    const serverById = useMemo(
        () => new Map(servers.map((srv: any) => [String(srv?.id || '').trim(), srv])),
        [servers]
    );

    const applyTab = (tabKey) => {
        const normalized = normalizeDetailTab(tabKey);
        setActiveTab(normalized);
        const nextParams = new URLSearchParams(searchParams);
        if (normalized === 'overview') {
            nextParams.delete('tab');
        } else {
            nextParams.set('tab', normalized);
        }
        setSearchParams(nextParams, { replace: true });
    };

    const fetchDetail = async (options: any = {}) => {
        const requestId = detailRequestIdRef.current + 1;
        detailRequestIdRef.current = requestId;
        const preserveCurrent = options.preserveCurrent === true || (options.preserveCurrent !== false && detail !== null);
        if (!preserveCurrent) {
            setLoading(true);
        }
        try {
            const res = await api.get(`/users/${encodeURIComponent(userId)}/detail`);
            if (!isMountedRef.current || requestId !== detailRequestIdRef.current) return null;
            if (res.data?.success) {
                const nextDetail = normalizeUserDetailPayload(res.data.obj);
                setDetail(nextDetail);
                return nextDetail;
            } else {
                toast.error(res.data?.msg || copy.labels.loadUserFailed);
            }
        } catch (err) {
            if (!isMountedRef.current || requestId !== detailRequestIdRef.current) return null;
            // A missing user on first load already gets the full-page "user not found" state.
            const isMissingOnFirstLoad = !preserveCurrent && Number(err?.response?.status || 0) === 404;
            if (!isMissingOnFirstLoad) {
                toast.error(err.response?.data?.msg || copy.labels.loadUserFailed);
            }
        } finally {
            if (isMountedRef.current && requestId === detailRequestIdRef.current) {
                setLoading(false);
            }
        }
        return null;
    };

    const loadSubscription = async (options: any = {}) => {
        const requestId = subscriptionRequestIdRef.current + 1;
        subscriptionRequestIdRef.current = requestId;
        const quiet = options.quiet === true;
        const email = String(
            detail?.user?.subscriptionEmail
            || detail?.user?.email
            || ''
        ).trim().toLowerCase();

        if (!email) {
            if (!isMountedRef.current || requestId !== subscriptionRequestIdRef.current) return;
            setSubscriptionResult(null);
            setSubscriptionFetched(true);
            setSubscriptionLoading(false);
            return;
        }

        setSubscriptionLoading(true);
        try {
            const res = await api.get(`/subscriptions/${encodeURIComponent(email)}`);
            if (!isMountedRef.current || requestId !== subscriptionRequestIdRef.current) return;
            const payload = res.data?.obj || {};
            const bundle = buildSubscriptionProfileBundle(payload, locale);
            setSubscriptionResult({
                email: payload.email || email,
                total: Number(payload.total || 0),
                sourceMode: payload.sourceMode || 'unknown',
                bundle,
                mergedUrl: bundle.mergedUrl,
                subscriptionActive: payload.subscriptionActive !== false,
                inactiveReason: normalizeInactiveReason(payload.inactiveReason, locale),
                filteredExpired: Number(payload.filteredExpired || 0),
                filteredDisabled: Number(payload.filteredDisabled || 0),
                filteredByPolicy: Number(payload.filteredByPolicy || 0),
                usedTrafficBytes: Number(payload.usedTrafficBytes || 0),
                trafficLimitBytes: Number(payload.trafficLimitBytes || 0),
                remainingTrafficBytes: Number(payload.remainingTrafficBytes || 0),
                expiryTime: Number(payload.expiryTime || 0),
                matchedClientsRaw: Number(payload.matchedClientsRaw || 0),
                matchedClientsActive: Number(payload.matchedClientsActive || 0),
                token: payload.token || null,
            });
            if (bundle.defaultProfileKey) {
                setSubscriptionProfileKey(bundle.defaultProfileKey);
            }
        } catch (err) {
            if (!isMountedRef.current || requestId !== subscriptionRequestIdRef.current) return;
            setSubscriptionResult(null);
            if (!quiet) {
                toast.error(err.response?.data?.msg || copy.labels.loadSubscriptionFailed);
            }
        } finally {
            if (isMountedRef.current && requestId === subscriptionRequestIdRef.current) {
                setSubscriptionFetched(true);
                setSubscriptionLoading(false);
            }
        }
    };

    const fetchClients = async (options: any = {}) => {
        const requestId = clientRequestIdRef.current + 1;
        clientRequestIdRef.current = requestId;
        const preserveCurrent = options.preserveCurrent === true;
        const background = options.background === true;
        const targetUser = options.userOverride || detail?.user;
        const trackedEmails = collectTrackedUserEmails(targetUser);
        const extraBindings = Array.isArray(targetUser?.extraClients) ? targetUser.extraClients : [];
        if (trackedEmails.length === 0 && extraBindings.length === 0) {
            if (!isMountedRef.current || requestId !== clientRequestIdRef.current) return;
            setClientData([]);
            setClientsFetched(true);
            setLiveTrafficSummary({ ...EMPTY_LIVE_TRAFFIC_SUMMARY });
            liveTrafficSnapshotRef.current = null;
            lastClientFetchAtRef.current = 0;
            return;
        }
        if (!background) {
            setClientsLoading(true);
        }
        try {
            if (servers.length === 0) {
                if (!isMountedRef.current || requestId !== clientRequestIdRef.current) return;
                setClientData([]);
                setClientsFetched(true);
                setLiveTrafficSummary({ ...EMPTY_LIVE_TRAFFIC_SUMMARY });
                liveTrafficSnapshotRef.current = null;
                lastClientFetchAtRef.current = 0;
                if (!background) {
                    setClientsLoading(false);
                }
                return;
            }
            const emailSet = new Set(trackedEmails);
            const clients = [];
            const nextInboundsByServer: Record<string, any[]> = {};
            const serverResults = await fetchServerPanelData(api, servers, {
                includeOnlines: true,
                force: options.force === true,
            });
            if (!isMountedRef.current || requestId !== clientRequestIdRef.current) return;

            serverResults.forEach((result) => {
                const server = result.server;
                const inbounds = Array.isArray(result?.inbounds) ? result.inbounds : [];
                nextInboundsByServer[String(server.id || '')] = inbounds;
                const onlineMatchMap = buildOnlineMatchMap(result?.onlines);
                const serverExtraBindings = extraBindings.filter(
                    (item: any) => String(item?.serverId || '').trim() === String(server.id || '').trim()
                );

                inbounds.forEach((ib) => {
                    const ibClients = mergeInboundClientStats(ib);
                    if (ibClients.length === 0) return;
                    const protocol = String(ib.protocol || '').toLowerCase();
                    ibClients.forEach((cl) => {
                        // Match case-insensitively, but keep the panel's spelling: it is the
                        // case-sensitive client name sent back for adjust / IP / HWID actions.
                        const clientEmail = String(cl.email || '').trim();
                        const normalizedClientEmail = clientEmail.toLowerCase();
                        const isPrimary = Boolean(normalizedClientEmail) && emailSet.has(normalizedClientEmail);
                        const matchedExtraBinding = !isPrimary && normalizedClientEmail
                            ? serverExtraBindings.find((binding: any) => (
                                String(binding?.clientEmail || '').trim().toLowerCase() === normalizedClientEmail
                                && (!binding?.inboundId || String(binding.inboundId) === String(ib.id))
                            )) || null
                            : null;
                        if (!isPrimary && !matchedExtraBinding) return;
                        const clientIdentifier = String(getClientIdentifier(cl, protocol) || '').trim();
                        clients.push({
                            serverId: server.id,
                            serverName: server.name,
                            inboundId: ib.id,
                            inboundRemark: ib.remark || '',
                            email: clientEmail,
                            clientIdentifier,
                            id: cl.id || '',
                            password: cl.password || '',
                            protocol,
                            port: ib.port,
                            up: Number(cl.up) || 0,
                            down: Number(cl.down) || 0,
                            totalGB: Number(cl.totalGB) || 0,
                            limitIp: Number(cl.limitIp) || 0,
                            expiryTime: Number(cl.expiryTime) || 0,
                            speedLimitUp: Number(cl.speedLimitUp) || 0,
                            speedLimitDown: Number(cl.speedLimitDown) || 0,
                            tgId: Number(cl.tgId) || 0,
                            group: String(cl.group || ''),
                            comment: String(cl.comment || ''),
                            reset: Number(cl.reset) || 0,
                            suiClientId: cl.suiClientId,
                            enable: cl.enable !== false,
                            onlineSessions: countClientOnlineSessions(cl, protocol, onlineMatchMap),
                            isCloned: Boolean(matchedExtraBinding),
                            bindingId: matchedExtraBinding?.id || '',
                            nodeLabel: matchedExtraBinding?.nodeLabel || '',
                        });
                    });
                });
            });

            if (!isMountedRef.current || requestId !== clientRequestIdRef.current) return;
            setServerInboundsByServerId((prev) => ({ ...prev, ...nextInboundsByServer }));
            setClientData(clients);
            const checkedAtMs = Date.now();
            const nextLiveTrafficSnapshot = buildLiveTrafficSnapshot(
                clients,
                liveTrafficSnapshotRef.current,
                checkedAtMs
            );
            liveTrafficSnapshotRef.current = nextLiveTrafficSnapshot;
            lastClientFetchAtRef.current = checkedAtMs;
            setLiveTrafficSummary(nextLiveTrafficSnapshot.summary);
        } catch {
            if (!isMountedRef.current || requestId !== clientRequestIdRef.current) return;
            if (!preserveCurrent) {
                setClientData([]);
                setLiveTrafficSummary({ ...EMPTY_LIVE_TRAFFIC_SUMMARY });
                liveTrafficSnapshotRef.current = null;
                lastClientFetchAtRef.current = 0;
            }
        }
        if (!isMountedRef.current || requestId !== clientRequestIdRef.current) return;
        setClientsFetched(true);
        if (!background) {
            setClientsLoading(false);
        }
    };

    const fetchActionsRef = useRef({
        fetchDetail,
        fetchClients,
        loadSubscription,
    });
    fetchActionsRef.current = {
        fetchDetail,
        fetchClients,
        loadSubscription,
    };

    useEffect(() => {
        const handlePageRefresh = (event: Event) => {
            event.preventDefault();
            fetchActionsRef.current.fetchDetail({ preserveCurrent: true });
            fetchActionsRef.current.fetchClients({ preserveCurrent: true, force: true });
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, []);

    const submitClientAdjust = async (event) => {
        event.preventDefault();
        const addDays = Number.isFinite(Number(clientAdjustDays)) ? Math.trunc(Number(clientAdjustDays)) : 0;
        const rawGb = Number(clientAdjustTrafficGb);
        const addBytes = Number.isFinite(rawGb) ? Math.trunc(rawGb * 1024 * 1024 * 1024) : 0;
        if (addDays === 0 && addBytes === 0) {
            toast.error(t('comp.users.adjustNeedValues'));
            return;
        }
        const targets = clientData
            .map((client) => ({
                serverId: client.serverId,
                serverName: client.serverName,
                inboundId: client.inboundId,
                inboundRemark: client.inboundRemark,
                protocol: client.protocol,
                email: client.email,
                clientIdentifier: client.clientIdentifier || getClientIdentifier(client, client.protocol),
                id: client.id || '',
                password: client.password || '',
            }))
            .filter((target) => target.serverId && target.inboundId && (target.clientIdentifier || target.email));
        if (targets.length === 0) {
            toast.error(t('comp.users.noAdjustableClients'));
            return;
        }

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
            toast.success(t('comp.users.batchAdjustDone', {
                success: summary.success,
                total: summary.total,
            }));
            setClientAdjustOpen(false);
            setClientAdjustDays('');
            setClientAdjustTrafficGb('');
            invalidateManagedUsersCache();
            invalidateServerPanelDataCache();
            fetchClients({ force: true, preserveCurrent: true });
            loadSubscription({ quiet: true });
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.users.batchAdjustFailed'), locale));
        }
        setClientAdjustSaving(false);
    };

    const ensureServerInboundsLoaded = async (serverId: string): Promise<any[]> => {
        const sid = String(serverId || '').trim();
        if (!sid) return [];
        const cached = serverInboundsByServerId[sid];
        if (Array.isArray(cached) && cached.length > 0) {
            return cached;
        }
        setCloneLoadingInbounds(true);
        try {
            const res = await api.get(`/panel/${encodeURIComponent(sid)}/panel/api/inbounds/list`);
            const list = Array.isArray(res.data?.obj) ? res.data.obj : [];
            if (isMountedRef.current) {
                setServerInboundsByServerId((prev) => ({ ...prev, [sid]: list }));
            }
            return list;
        } catch {
            return Array.isArray(cached) ? cached : [];
        } finally {
            if (isMountedRef.current) {
                setCloneLoadingInbounds(false);
            }
        }
    };

    const pickDefaultInboundId = (inbounds: any[] = [], preferredInboundId = ''): string => {
        const preferred = String(preferredInboundId || '').trim();
        if (preferred && inbounds.some((item) => String(item?.id) === preferred)) {
            return preferred;
        }
        const enabledInbound = inbounds.find((item) => item?.enable !== false);
        return enabledInbound ? String(enabledInbound.id) : (inbounds[0] ? String(inbounds[0].id) : '');
    };

    const openCloneModal = async (sourceClient: any = null) => {
        const defaultServerId = String(sourceClient?.serverId || clientData[0]?.serverId || servers[0]?.id || '').trim();
        const defaultLabel = locale === 'en-US' ? 'Clean IP' : '纯净 IP';
        const initialTrafficGb = sourceClient?.totalGB
            ? bytesToGigabytesInput(sourceClient.totalGB)
            : bytesToGigabytesInput(detail?.effectivePolicy?.trafficLimitBytes || detail?.policy?.trafficLimitBytes || 0);
        const initialExpiry = sourceClient?.expiryTime
            ? toLocalDateTimeInput(sourceClient.expiryTime)
            : toLocalDateTimeInput(detail?.effectivePolicy?.expiryTime || detail?.policy?.expiryTime || 0);
        const initialLimitIp = String(normalizeLimitIp(
            sourceClient?.limitIp ?? detail?.effectivePolicy?.limitIp ?? detail?.policy?.limitIp ?? 0
        ));

        setCloneResult(null);
        setCloneForm({
            serverId: defaultServerId,
            inboundId: String(sourceClient?.inboundId || ''),
            nodeLabel: defaultLabel,
            clientEmail: '',
            trafficLimitGb: initialTrafficGb,
            expiryDate: initialExpiry,
            limitIp: initialLimitIp,
            sourceClientEmail: String(sourceClient?.email || ''),
            sourceClientIdentifier: String(sourceClient?.clientIdentifier || ''),
        });
        setCloneModalOpen(true);

        if (defaultServerId) {
            const loaded = await ensureServerInboundsLoaded(defaultServerId);
            const resolvedInboundId = pickDefaultInboundId(loaded, sourceClient?.inboundId);
            if (isMountedRef.current && resolvedInboundId) {
                setCloneForm((prev) => (prev.serverId === defaultServerId ? { ...prev, inboundId: resolvedInboundId } : prev));
            }
        }
    };

    const closeCloneModal = () => {
        setCloneModalOpen(false);
        setCloneResult(null);
    };

    const handleCloneServerChange = async (nextServerId: string) => {
        setCloneForm((prev) => ({
            ...prev,
            serverId: nextServerId,
            inboundId: '',
            sourceClientEmail: '',
            sourceClientIdentifier: '',
        }));
        const loaded = await ensureServerInboundsLoaded(nextServerId);
        const matchedRow = clientData.find((item) => String(item.serverId) === String(nextServerId));
        const resolvedInboundId = pickDefaultInboundId(loaded, matchedRow?.inboundId);
        if (isMountedRef.current) {
            setCloneForm((prev) => (
                prev.serverId === nextServerId
                    ? {
                        ...prev,
                        inboundId: resolvedInboundId,
                        sourceClientEmail: String(matchedRow?.email || ''),
                        sourceClientIdentifier: String(matchedRow?.clientIdentifier || ''),
                    }
                    : prev
            ));
        }
    };

    const submitCloneClient = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!detail?.user?.id || cloneSubmitting) return;
        if (!cloneForm.serverId || !cloneForm.inboundId) {
            toast.error(locale === 'en-US' ? 'Please select a server and inbound' : '请选择目标服务器和入站');
            return;
        }
        setCloneSubmitting(true);
        try {
            const expiryTime = cloneForm.expiryDate ? new Date(cloneForm.expiryDate).getTime() : 0;
            const res = await api.post(`/users/${encodeURIComponent(detail.user.id)}/clients/clone`, {
                serverId: cloneForm.serverId,
                inboundId: cloneForm.inboundId,
                nodeLabel: cloneForm.nodeLabel.trim(),
                clientEmail: cloneForm.clientEmail.trim() || undefined,
                trafficLimitBytes: gigabytesInputToBytes(cloneForm.trafficLimitGb),
                expiryTime: Number.isFinite(expiryTime) && expiryTime > 0 ? expiryTime : 0,
                limitIp: normalizeLimitIp(cloneForm.limitIp),
                sourceClientEmail: cloneForm.sourceClientEmail || undefined,
                sourceClientIdentifier: cloneForm.sourceClientIdentifier || undefined,
            });
            if (res.data?.success) {
                toast.success(res.data?.msg || (locale === 'en-US' ? 'Client cloned and added to subscription' : '客户端已复制并加入订阅'));
                setCloneResult(res.data?.obj || null);
                invalidateManagedUsersCache();
                invalidateServerPanelDataCache();
                const updatedDetail = await fetchDetail({ preserveCurrent: true });
                await fetchClients({
                    force: true,
                    preserveCurrent: true,
                    userOverride: updatedDetail?.user,
                });
                loadSubscription({ quiet: true });
            } else {
                toast.error(res.data?.msg || (locale === 'en-US' ? 'Failed to clone client' : '复制客户端失败'));
            }
        } catch (err) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Failed to clone client' : '复制客户端失败', locale));
        } finally {
            if (isMountedRef.current) {
                setCloneSubmitting(false);
            }
        }
    };

    const handleDeleteClonedClient = async (clientRow: any) => {
        if (!detail?.user?.id || !clientRow?.bindingId || deletingBindingId) return;
        const ok = await confirmAction({
            title: locale === 'en-US' ? 'Remove Cloned Client' : '删除复制客户端',
            message: locale === 'en-US'
                ? `Delete cloned client "${clientRow.email}" on ${clientRow.serverName} and unlink it from this subscription?`
                : `确定删除 ${clientRow.serverName} 上的复制客户端「${clientRow.email}」并从订阅中移除吗？`,
            confirmText: t('comp.common.confirmDelete'),
            tone: 'danger',
        });
        if (!ok) return;

        setDeletingBindingId(clientRow.bindingId);
        try {
            const res = await api.delete(
                `/users/${encodeURIComponent(detail.user.id)}/clients/extra/${encodeURIComponent(clientRow.bindingId)}`
            );
            if (res.data?.success) {
                toast.success(res.data?.msg || (locale === 'en-US' ? 'Cloned client removed' : '已删除复制客户端'));
                invalidateManagedUsersCache();
                invalidateServerPanelDataCache();
                const updatedDetail = await fetchDetail({ preserveCurrent: true });
                await fetchClients({
                    force: true,
                    preserveCurrent: true,
                    userOverride: updatedDetail?.user,
                });
                loadSubscription({ quiet: true });
            } else {
                toast.error(res.data?.msg || t('comp.common.deleteFailed'));
            }
        } catch (err) {
            toast.error(getErrorMessage(err, t('comp.common.deleteFailed'), locale));
        } finally {
            if (isMountedRef.current) {
                setDeletingBindingId('');
            }
        }
    };

    const openQuotaModal = (clientRow: any) => {
        setQuotaModalTarget(clientRow);
        setQuotaForm({
            trafficLimitGb: bytesToGigabytesInput(clientRow?.totalGB || 0),
            expiryDate: toLocalDateTimeInput(clientRow?.expiryTime || 0),
            limitIp: String(normalizeLimitIp(clientRow?.limitIp || 0)),
        });
    };

    const runConnectionDiagnostics = async () => {
        if (!detail?.user?.id || diagnosticsLoading) return;
        setDiagnosticsLoading(true);
        setDiagnosticsError('');
        try {
            const res = await api.get(`/users/${encodeURIComponent(detail.user.id)}/diagnostics`);
            if (isMountedRef.current) {
                setDiagnosticsResult(res.data?.obj || null);
            }
        } catch (err) {
            if (isMountedRef.current) {
                const msg = getErrorMessage(err, locale === 'en-US' ? 'Diagnostics failed' : '连接诊断失败', locale);
                setDiagnosticsError(msg);
                toast.error(msg);
            }
        } finally {
            if (isMountedRef.current) {
                setDiagnosticsLoading(false);
            }
        }
    };

    const handleDiagnosticQuickAction = async (actionType?: string) => {
        if (!actionType || !detail?.user) return;
        if (actionType === 'enable_user') {
            await handleToggleEnabled();
            void runConnectionDiagnostics();
            return;
        }
        if (actionType === 'issue_token') {
            try {
                await api.post(`/users/${encodeURIComponent(detail.user.id)}/tokens`, { name: 'diagnostic-quick-issue' });
                toast.success(locale === 'en-US' ? 'Subscription token issued' : '已签发新的订阅令牌');
                void loadSubscription({ quiet: true });
                void runConnectionDiagnostics();
            } catch (err) {
                toast.error(getErrorMessage(err, copy.labels.actionFailed, locale));
            }
            return;
        }
        if (actionType === 'open_failover') {
            navigate('/subscriptions?tab=failover');
            return;
        }
        if (actionType === 'open_servers') {
            navigate('/servers');
            return;
        }
        if (actionType === 'provision' || actionType === 'open_policy') {
            navigate(`/clients?edit=${encodeURIComponent(detail.user.id)}`);
        }
    };

    const openMigrateModal = async (clientRow: any) => {
        const alternativeServers = servers.filter((srv: any) => String(srv?.id) !== String(clientRow?.serverId));
        const defaultTargetServerId = String(alternativeServers[0]?.id || servers[0]?.id || '');
        setMigrateResult(null);
        setMigrateModalTarget(clientRow);
        setMigrateForm({
            targetServerId: defaultTargetServerId,
            targetInboundId: '',
            sourceAction: 'disable',
            preserveRemainingQuota: true,
            rotateCredentials: false,
        });
        if (defaultTargetServerId) {
            const loaded = await ensureServerInboundsLoaded(defaultTargetServerId);
            const resolvedInboundId = pickDefaultInboundId(loaded);
            if (isMountedRef.current && resolvedInboundId) {
                setMigrateForm((prev) => (prev.targetServerId === defaultTargetServerId ? { ...prev, targetInboundId: resolvedInboundId } : prev));
            }
        }
    };

    const handleMigrateServerChange = async (nextServerId: string) => {
        setMigrateForm((prev) => ({ ...prev, targetServerId: nextServerId, targetInboundId: '' }));
        const loaded = await ensureServerInboundsLoaded(nextServerId);
        const resolvedInboundId = pickDefaultInboundId(loaded);
        if (isMountedRef.current) {
            setMigrateForm((prev) => (prev.targetServerId === nextServerId ? { ...prev, targetInboundId: resolvedInboundId } : prev));
        }
    };

    const submitMigrateClient = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!detail?.user?.id || !migrateModalTarget || migrateSubmitting) return;
        if (!migrateForm.targetServerId || !migrateForm.targetInboundId) {
            toast.error(locale === 'en-US' ? 'Select target server and inbound' : '请选择目标服务器与入站');
            return;
        }
        setMigrateSubmitting(true);
        try {
            const res = await api.post(`/users/${encodeURIComponent(detail.user.id)}/clients/migrate`, {
                sourceServerId: migrateModalTarget.serverId,
                sourceInboundId: String(migrateModalTarget.inboundId),
                sourceClientEmail: migrateModalTarget.email,
                targetServerId: migrateForm.targetServerId,
                targetInboundId: migrateForm.targetInboundId,
                sourceAction: migrateForm.sourceAction,
                preserveRemainingQuota: migrateForm.preserveRemainingQuota,
                rotateCredentials: migrateForm.rotateCredentials,
            });
            if (res.data?.success) {
                setMigrateResult(res.data?.obj || null);
                toast.success(res.data?.msg || (locale === 'en-US' ? 'Client migrated safely' : '客户端已安全迁移'));
                invalidateManagedUsersCache();
                invalidateServerPanelDataCache();
                await fetchClients({ force: true, preserveCurrent: true });
                loadSubscription({ quiet: true });
            } else {
                toast.error(res.data?.msg || copy.labels.actionFailed);
            }
        } catch (err) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Migration failed; source left untouched' : '跨节点迁移失败，源节点保持原状', locale));
        } finally {
            if (isMountedRef.current) {
                setMigrateSubmitting(false);
            }
        }
    };

    const openInlineEditModal = async () => {
        if (!detail?.user) return;
        setInlineEditForm({
            username: String(detail.user.username || ''),
            email: String(detail.user.email || ''),
            subscriptionEmail: String(detail.user.subscriptionEmail || detail.user.email || ''),
            groupId: String(detail.user.groupId || ''),
        });
        setInlineEditOpen(true);
        if (inlineEditGroups.length === 0) {
            try {
                const res = await api.get('/user-groups');
                if (isMountedRef.current && Array.isArray(res.data?.obj)) {
                    setInlineEditGroups(res.data.obj);
                }
            } catch {
                // optional group list
            }
        }
    };

    const submitInlineEdit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!detail?.user?.id || inlineEditSaving) return;
        const trimmedUsername = inlineEditForm.username.trim();
        if (!trimmedUsername) {
            toast.error(locale === 'en-US' ? 'Username is required' : '用户名不能为空');
            return;
        }
        setInlineEditSaving(true);
        try {
            const res = await api.put(`/auth/users/${encodeURIComponent(detail.user.id)}`, {
                username: trimmedUsername,
                email: inlineEditForm.email.trim(),
                subscriptionEmail: inlineEditForm.subscriptionEmail.trim(),
                groupId: inlineEditForm.groupId,
            });
            if (res.data?.success) {
                toast.success(res.data?.msg || (locale === 'en-US' ? 'User updated' : '用户资料已更新'));
                setInlineEditOpen(false);
                invalidateManagedUsersCache();
                invalidateServerPanelDataCache();
                const updatedDetail = await fetchDetail({ preserveCurrent: true });
                void fetchClients({ force: true, preserveCurrent: true, userOverride: updatedDetail?.user });
                void loadSubscription({ quiet: true });
            } else {
                toast.error(res.data?.msg || copy.labels.actionFailed);
            }
        } catch (err) {
            toast.error(getErrorMessage(err, copy.labels.actionFailed, locale));
        } finally {
            if (isMountedRef.current) {
                setInlineEditSaving(false);
            }
        }
    };

    const closeQuotaModal = () => {
        setQuotaModalTarget(null);
    };

    const submitQuotaUpdate = async (mode: 'override' | 'follow_policy') => {
        if (!quotaModalTarget || quotaSaving) return;
        setQuotaSaving(true);
        try {
            const expiryTime = quotaForm.expiryDate ? new Date(quotaForm.expiryDate).getTime() : 0;
            const res = await api.put('/clients/entitlement', {
                serverId: quotaModalTarget.serverId,
                inboundId: String(quotaModalTarget.inboundId),
                clientIdentifier: quotaModalTarget.clientIdentifier || getClientIdentifier(quotaModalTarget, quotaModalTarget.protocol),
                email: quotaModalTarget.email,
                protocol: quotaModalTarget.protocol,
                mode,
                ...(mode === 'override'
                    ? {
                        trafficLimitBytes: gigabytesInputToBytes(quotaForm.trafficLimitGb),
                        expiryTime: Number.isFinite(expiryTime) && expiryTime > 0 ? expiryTime : 0,
                        limitIp: normalizeLimitIp(quotaForm.limitIp),
                        speedLimitUp: Number(quotaModalTarget.speedLimitUp || 0),
                        speedLimitDown: Number(quotaModalTarget.speedLimitDown || 0),
                        tgId: Number(quotaModalTarget.tgId || 0),
                        group: String(quotaModalTarget.group || ''),
                        comment: String(quotaModalTarget.comment || ''),
                        reset: Number(quotaModalTarget.reset || 0),
                    }
                    : {}),
            });
            if (res.data?.success) {
                toast.success(
                    mode === 'follow_policy'
                        ? (locale === 'en-US' ? 'Restored to follow user policy' : '已恢复跟随用户策略')
                        : (locale === 'en-US' ? 'Node traffic quota updated' : '节点流量与配额已更新')
                );
                closeQuotaModal();
                invalidateManagedUsersCache();
                invalidateServerPanelDataCache();
                await fetchClients({ force: true, preserveCurrent: true });
                loadSubscription({ quiet: true });
            } else {
                toast.error(res.data?.msg || copy.labels.actionFailed);
            }
        } catch (err) {
            toast.error(getErrorMessage(err, copy.labels.actionFailed, locale));
        } finally {
            if (isMountedRef.current) {
                setQuotaSaving(false);
            }
        }
    };

    useEffect(() => {
        const snapshot = readUserDetailSnapshot(userId);
        preserveBootstrapClientsRef.current = snapshot?.clientsFetched === true;
        setDetail(snapshot?.detail || null);
        setLoading(!snapshot?.detail);
        setClientData(snapshot?.clientData || []);
        setClientsFetched(snapshot?.clientsFetched === true);
        setSubscriptionResult(snapshot?.subscriptionResult || null);
        setSubscriptionFetched(snapshot?.subscriptionFetched === true);
        setSubscriptionProfileKey(snapshot?.subscriptionProfileKey || 'v2rayn');
        setLiveTrafficSummary({ ...EMPTY_LIVE_TRAFFIC_SUMMARY });
        liveTrafficSnapshotRef.current = null;
        lastClientFetchAtRef.current = 0;
        setClientIpSupportByServer({});
        detailRequestIdRef.current += 1;
        clientRequestIdRef.current += 1;
        subscriptionRequestIdRef.current += 1;
        clientIpRequestIdRef.current += 1;
        fetchActionsRef.current.fetchDetail({ preserveCurrent: snapshot?.detail != null });
    }, [userId]);

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            detailRequestIdRef.current += 1;
            clientRequestIdRef.current += 1;
            subscriptionRequestIdRef.current += 1;
            clientIpRequestIdRef.current += 1;
        };
    }, []);

    const extraClientsSignature = Array.isArray(detail?.user?.extraClients)
        ? detail.user.extraClients.map((item: any) => `${item?.id || ''}:${item?.nodeLabel || ''}`).join(',')
        : '';
    const clientResetKey = detail
        ? `${detail.user?.id || ''}|${detail.user?.email || ''}|${detail.user?.subscriptionEmail || ''}|${extraClientsSignature}|${serverInventoryKey || ''}`
        : '';

    useEffect(() => {
        if (!clientResetKey) return;
        if (preserveBootstrapClientsRef.current) {
            preserveBootstrapClientsRef.current = false;
            return;
        }
        setClientData([]);
        setClientsFetched(false);
        setLiveTrafficSummary({ ...EMPTY_LIVE_TRAFFIC_SUMMARY });
        liveTrafficSnapshotRef.current = null;
        lastClientFetchAtRef.current = 0;
        clientRequestIdRef.current += 1;
    }, [clientResetKey]);

    useEffect(() => {
        const normalizedUserId = String(userId || '').trim();
        if (!normalizedUserId || !detail) return;
        writeSessionSnapshot(buildUserDetailSnapshotKey(normalizedUserId), {
            detail,
            clientData,
            clientsFetched,
            subscriptionResult,
            subscriptionFetched,
            subscriptionProfileKey,
        });
    }, [clientData, clientsFetched, detail, subscriptionFetched, subscriptionProfileKey, subscriptionResult, userId]);

    useEffect(() => {
        const nextTab = normalizeDetailTab(searchParams.get('tab'));
        setActiveTab((prev) => (prev === nextTab ? prev : nextTab));
    }, [searchParams]);

    useEffect(() => {
        if (!detail) return;
        if (serversLoading || serverInventoryKey == null) return;
        if (!clientsFetched && !clientsLoading && (activeTab === 'overview' || activeTab === 'clients')) {
            fetchActionsRef.current.fetchClients();
        }
    }, [detail, activeTab, clientsFetched, clientsLoading, serversLoading, serverInventoryKey]);

    useEffect(() => {
        if (!detail) return undefined;
        if (serversLoading || serverInventoryKey == null) return undefined;
        if (activeTab !== 'overview' && activeTab !== 'clients') return undefined;
        if (!clientsFetched || clientsLoading) return undefined;

        if (lastClientFetchAtRef.current === 0) {
            fetchActionsRef.current.fetchClients({
                background: true,
                force: true,
                preserveCurrent: true,
            });
        }

        // Resolve initial "Calculating" state promptly (~3.5s) instead of waiting a full 15s poll cycle.
        const quickDeltaTimer = !liveTrafficSnapshotRef.current?.summary?.ready
            ? window.setTimeout(() => {
                if (document.visibilityState === 'visible' && !liveTrafficSnapshotRef.current?.summary?.ready) {
                    fetchActionsRef.current.fetchClients({
                        background: true,
                        force: true,
                        preserveCurrent: true,
                    });
                }
            }, 3_500)
            : null;

        const timer = window.setInterval(() => (
            document.visibilityState === 'visible'
                ? fetchActionsRef.current.fetchClients({
                    background: true,
                    force: true,
                    preserveCurrent: true,
                })
                : undefined
        ), USER_DETAIL_LIVE_TRAFFIC_POLL_MS);

        const handleVisibilityChange = () => {
            if (document.visibilityState !== 'visible') return;
            fetchActionsRef.current.fetchClients({
                background: true,
                force: true,
                preserveCurrent: true,
            });
        };
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            if (quickDeltaTimer !== null) {
                window.clearTimeout(quickDeltaTimer);
            }
            window.clearInterval(timer);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, [activeTab, clientsFetched, clientsLoading, detail, serversLoading, serverInventoryKey]);

    useEffect(() => {
        if (!detail) return;
        if (!subscriptionFetched && !subscriptionLoading && activeTab === 'subscription') {
            fetchActionsRef.current.loadSubscription({ quiet: true });
        }
    }, [detail, activeTab, subscriptionFetched, subscriptionLoading]);

    const user = detail?.user;
    const recentAudit = useMemo(() => detail?.recentAudit?.items || [], [detail]);
    const subscriptionAccess = useMemo(() => detail?.subscriptionAccess?.items || [], [detail]);
    const clientsPanelLoading = !!detail && clientData.length === 0 && (clientsLoading || (serversLoading && !clientsFetched));
    const clientSummaryLoading = clientsPanelLoading && (activeTab === 'overview' || activeTab === 'clients');

    // Merge audit + subscription access into timeline
    const timeline = useMemo(() => {
        if (!detail) return [];
        const items = [];
        recentAudit.forEach(e => {
            const details = e.details || {};
            const auditUserAgent = typeof e.userAgent === 'string' ? e.userAgent : '';
            const summaryParts = [];
            if (details.targetUsername) summaryParts.push(`${copy.labels.target} ${details.targetUsername}`);
            if (details.subscriptionEmail && details.subscriptionEmail !== details.email) summaryParts.push(`${copy.labels.subscriptionEmail} ${details.subscriptionEmail}`);
            if (typeof details.enabled === 'boolean') summaryParts.push(details.enabled ? copy.labels.statusEnabled : copy.labels.statusDisabled);
            if (details.expiryTime > 0) summaryParts.push(`${copy.labels.expiry} ${formatDateOnly(details.expiryTime, locale)}`);
            if (typeof details.allowedServerCount === 'number') summaryParts.push(`${copy.labels.servers} ${details.allowedServerCount}`);
            if (typeof details.allowedProtocolCount === 'number') summaryParts.push(`${copy.labels.protocols} ${details.allowedProtocolCount}`);
            if (typeof details.limitIp === 'number' && details.limitIp > 0) summaryParts.push(`${copy.labels.limitIp} ${details.limitIp}`);
            if (typeof details.trafficLimitBytes === 'number' && details.trafficLimitBytes > 0) summaryParts.push(`${copy.labels.trafficLimit} ${formatBytes(details.trafficLimitBytes)}`);
            if (typeof details.updated === 'number' || typeof details.failed === 'number') {
                summaryParts.push(`${copy.labels.deployment} ${Number(details.updated || 0)} ${copy.labels.success} / ${Number(details.failed || 0)} ${copy.labels.failed}`);
            }
            if (details.cleanupError) summaryParts.push(`${copy.labels.cleanupError} ${details.cleanupError}`);

            items.push({
                id: `audit-${e.id || `${e.ts}-${e.eventType}`}`,
                ts: e.ts,
                type: 'audit',
                eventKey: e.eventType,
                outcome: e.outcome,
                path: e.path || '',
                method: e.method || '',
                ip: typeof e.ip === 'string' ? e.ip : '',
                ipMasked: e.ipMasked === true,
                actor: e.actor || '',
                serverId: e.serverId || '',
                tokenId: details.publicTokenId || details.tokenId || '',
                userAgent: auditUserAgent || (e.userAgentMasked === true ? '' : (details.userAgent || '')),
                userAgentMasked: e.userAgentMasked === true,
                ipLocation: e.ipLocation || '',
                ipCarrier: e.ipCarrier || '',
                resourceType: e.resourceType || '',
                resourceId: e.resourceId || '',
                summary: summaryParts.join(' · '),
            });
        });
        subscriptionAccess.forEach(e => {
            items.push({
                id: `access-${e.id || `${e.ts}-${e.tokenId || e.ip}`}`,
                ts: e.ts,
                type: 'access',
                eventKey: 'subscription_access',
                accessStatus: e.status,
                outcome: normalizeAccessOutcome(e.status),
                reason: e.reason || '',
                ip: e.clientIp || e.ip,
                tokenId: e.tokenId || '',
                serverId: e.serverId || '',
                userAgent: e.userAgent || '',
                ipLocation: e.ipLocation || '',
                ipCarrier: e.ipCarrier || '',
                cfCountry: e.cfCountry || '',
                mode: e.mode || '',
                format: e.format || '',
            });
        });
        return items.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime()).slice(0, 50);
    }, [detail, copy, locale, recentAudit, subscriptionAccess]);
    const shouldVirtualizeTimeline = timeline.length > 80;
    const serverNameById = useMemo(() => {
        const map = new Map<string, string>();
        (Array.isArray(servers) ? servers : []).forEach((srv: any) => {
            const id = String(srv?.id || '').trim();
            const name = String(srv?.name || '').trim();
            if (id && name) map.set(id, name);
        });
        return map;
    }, [servers]);

    // Stats
    const totalTraffic = useMemo(() => {
        const seenSui = new Set<string>();
        return clientData.reduce((sum, c) => {
            const key = getClientDedupKey(c.serverId, c);
            if (key) {
                if (seenSui.has(key)) return sum;
                seenSui.add(key);
            }
            return sum + resolveClientUsed(c);
        }, 0);
    }, [clientData]);
    const liveTrafficSummaryText = liveTrafficSummary.ready
        ? `${formatBytes(liveTrafficSummary.totalPerSecond)}/s`
        : copy.labels.liveUsagePending;
    const liveTrafficSplitText = liveTrafficSummary.ready
        ? `${copy.labels.upload} ${formatBytes(liveTrafficSummary.upPerSecond)}/s · ${copy.labels.download} ${formatBytes(liveTrafficSummary.downPerSecond)}/s`
        : '';
    const activeSubscriptionProfile = useMemo(
        () => findSubscriptionProfile(subscriptionResult?.bundle, subscriptionProfileKey),
        [subscriptionResult, subscriptionProfileKey]
    );
    const availableSubscriptionProfiles = Array.isArray(subscriptionResult?.bundle?.availableProfiles)
        ? subscriptionResult.bundle.availableProfiles
        : [];
    const hasSubscriptionFilters = Boolean(
        subscriptionResult?.filteredExpired
        || subscriptionResult?.filteredDisabled
        || subscriptionResult?.filteredByPolicy
    );
    const usedTrafficBytes = Number(subscriptionResult?.usedTrafficBytes || 0);
    const trafficLimitBytes = Number(subscriptionResult?.trafficLimitBytes || 0);
    const remainingTrafficBytes = Number(subscriptionResult?.remainingTrafficBytes || 0);
    const usedTrafficProgress = trafficLimitBytes > 0
        ? clampProgress((usedTrafficBytes / trafficLimitBytes) * 100)
        : 100;
    const availableTrafficProgress = trafficLimitBytes > 0
        ? clampProgress((remainingTrafficBytes / trafficLimitBytes) * 100)
        : 100;
    const expiryProgressState = buildExpiryProgress(subscriptionResult?.expiryTime, locale);
    const subscriptionStatusCards = [
        {
            key: 'used',
            label: copy.labels.usedTraffic,
            value: formatBytes(usedTrafficBytes),
            meta: trafficLimitBytes > 0 ? `${Math.round(usedTrafficProgress)}%` : '∞',
            tone: trafficLimitBytes > 0 ? pickProgressTone(usedTrafficProgress) : 'info',
        },
        {
            key: 'available',
            label: copy.labels.availableTraffic,
            value: trafficLimitBytes > 0 ? formatBytes(remainingTrafficBytes) : copy.labels.unlimited,
            meta: trafficLimitBytes > 0 ? `${Math.round(availableTrafficProgress)}%` : '∞',
            tone: trafficLimitBytes > 0 ? pickProgressTone(availableTrafficProgress, { inverse: true }) : 'success',
        },
        {
            key: 'expiry',
            label: copy.labels.expiryTime,
            value: Number(subscriptionResult?.expiryTime || 0) > 0
                ? formatDateOnly(Number(subscriptionResult.expiryTime), locale)
                : copy.labels.permanent,
            meta: expiryProgressState.meta,
            tone: expiryProgressState.tone,
        },
    ];
    const subscriptionFilterSummary = hasSubscriptionFilters
        ? copy.labels.filteredSummary
            .replace('{expired}', String(subscriptionResult?.filteredExpired || 0))
            .replace('{disabled}', String(subscriptionResult?.filteredDisabled || 0))
            .replace('{policy}', String(subscriptionResult?.filteredByPolicy || 0))
        : '';

    const handleResetSubscription = async () => {
        if (!canMutate) return;
        const targetEmail = String(subscriptionResult?.email || user?.subscriptionEmail || user?.email || '').trim().toLowerCase();
        if (!targetEmail) return;

        const ok = await confirmAction({
            title: copy.labels.resetTitle,
            message: copy.labels.resetMessage,
            details: `${copy.labels.resetTarget}: ${targetEmail}`,
            confirmText: copy.labels.resetConfirm,
            tone: 'danger',
        });
        if (!ok) return;

        setSubscriptionResetLoading(true);
        try {
            await api.post(`/subscriptions/${encodeURIComponent(targetEmail)}/reset-link`, {});
            toast.success(copy.labels.resetDone);
            invalidateManagedUsersCache();
            invalidateServerPanelDataCache();
            await Promise.all([
                loadSubscription({ quiet: true }),
                fetchDetail(),
            ]);
        } catch (err) {
            toast.error(getErrorMessage(err, copy.labels.resetFailed, locale));
        }
        setSubscriptionResetLoading(false);
    };

    const handleToggleEnabled = async () => {
        if (!user || !canManageUserTarget(actorRole, user.role)) return;
        const newEnabled = !user.enabled;
        try {
            const res = await api.put(`/auth/users/${encodeURIComponent(user.id)}/set-enabled`, { enabled: newEnabled });
            if (res.data?.success) {
                const confirmedEnabled = typeof res.data?.obj?.enabled === 'boolean'
                    ? res.data.obj.enabled
                    : newEnabled;
                setDetail((prev) => {
                    if (!prev?.user) return prev;
                    return {
                        ...prev,
                        user: {
                            ...prev.user,
                            enabled: confirmedEnabled,
                        },
                    };
                });
                const message = res.data?.msg || (newEnabled ? copy.labels.userEnabled : copy.labels.userDisabled);
                if (res.data?.obj?.partialFailure) {
                    toast.error(message);
                } else {
                    toast.success(message);
                }
                invalidateManagedUsersCache();
                invalidateServerPanelDataCache();
                await fetchDetail({ preserveCurrent: true });
            }
        } catch (err) {
            toast.error(getErrorMessage(err, copy.labels.actionFailed, locale));
        }
    };

    const closeClientIpModal = () => {
        setClientIpModal({
            open: false,
            serverId: '',
            serverName: '',
            email: '',
            title: '',
            subtitle: '',
            items: [],
            loading: false,
            clearing: false,
            error: '',
        });
    };

    const loadClientIps = async (target: any, options: any = {}) => {
        if (!target?.serverId || !target?.email) return;
        const supportState = clientIpSupportByServer[target.serverId];
        if (supportState?.supported === false) return;

        const requestId = clientIpRequestIdRef.current + 1;
        clientIpRequestIdRef.current = requestId;

        if (options.preserveOpen !== true) {
            setClientIpModal((prev) => ({
                ...prev,
                open: true,
                serverId: target.serverId,
                serverName: target.serverName || '',
                email: target.email,
                title: copy.labels.clientIpTitle.replace('{server}', target.serverName || target.serverId),
                subtitle: copy.labels.clientIpSubtitle
                    .replace('{email}', target.email)
                    .replace('{inbound}', target.inboundRemark ? copy.labels.clientIpInbound.replace('{name}', target.inboundRemark) : ''),
                items: [],
                loading: true,
                clearing: false,
                error: '',
            }));
        } else {
            setClientIpModal((prev) => ({
                ...prev,
                loading: true,
                error: '',
            }));
        }

        try {
            const res = await api.post(`/panel/${encodeURIComponent(target.serverId)}/panel/api/clients/ips/${encodeURIComponent(target.email)}`);
            if (!isMountedRef.current || requestId !== clientIpRequestIdRef.current) return;
            const items = normalizePanelClientIps(res.data?.obj);
            setClientIpSupportByServer((prev) => ({
                ...prev,
                [target.serverId]: { supported: true, reason: '' },
            }));
            setClientIpModal((prev) => ({
                ...prev,
                open: true,
                serverId: target.serverId,
                serverName: target.serverName || '',
                email: target.email,
                title: copy.labels.clientIpTitle.replace('{server}', target.serverName || target.serverId),
                subtitle: copy.labels.clientIpSubtitle
                    .replace('{email}', target.email)
                    .replace('{inbound}', target.inboundRemark ? copy.labels.clientIpInbound.replace('{name}', target.inboundRemark) : ''),
                items,
                loading: false,
                error: '',
            }));
        } catch (err) {
            if (!isMountedRef.current || requestId !== clientIpRequestIdRef.current) return;
            const msg = getErrorMessage(err, copy.labels.clientIpLoadFailed, locale);
            if (isUnsupportedPanelClientIpsError(err)) {
                setClientIpSupportByServer((prev) => ({
                    ...prev,
                    [target.serverId]: {
                        supported: false,
                        reason: msg || copy.labels.clientIpUnsupported,
                    },
                }));
            }
            setClientIpModal((prev) => ({
                ...prev,
                open: true,
                loading: false,
                error: msg,
                items: [],
            }));
            toast.error(msg);
        }
    };

    const clearClientIps = async () => {
        if (!canMutate || !clientIpModal.serverId || !clientIpModal.email) return;
        const ok = await confirmAction({
            title: copy.labels.clearClientIpTitle,
            message: copy.labels.clearClientIpMessage
                .replace('{email}', clientIpModal.email)
                .replace('{server}', clientIpModal.serverName || clientIpModal.serverId),
            confirmText: copy.labels.clearClientIpConfirm,
            tone: 'danger',
        });
        if (!ok) return;

        setClientIpModal((prev) => ({
            ...prev,
            clearing: true,
            error: '',
        }));

        try {
            await api.post(`/panel/${encodeURIComponent(clientIpModal.serverId)}/panel/api/clients/clearIps/${encodeURIComponent(clientIpModal.email)}`);
            toast.success(copy.labels.clearClientIpDone);
            await loadClientIps({
                serverId: clientIpModal.serverId,
                serverName: clientIpModal.serverName,
                email: clientIpModal.email,
                inboundRemark: '',
                inboundId: '',
            }, { preserveOpen: true });
        } catch (err) {
            const msg = getErrorMessage(err, copy.labels.clearClientIpFailed, locale);
            setClientIpModal((prev) => ({
                ...prev,
                clearing: false,
                error: msg,
            }));
            toast.error(msg);
            return;
        }

        setClientIpModal((prev) => ({
            ...prev,
            clearing: false,
        }));
    };

    if (loading) {
        return (
            <>
                <Header
                    title={t('pages.userDetail.title')}
                />
                <div className="page-content page-content--wide page-enter user-detail-page">
                    <div className="glass-panel p-6">
                        <SkeletonTable rows={3} cols={4} />
                    </div>
                </div>
            </>
        );
    }

    if (!user) {
        return (
            <>
                <Header
                    title={t('pages.userDetail.title')}
                />
                <div className="page-content page-content--wide page-enter user-detail-page">
                    <EmptyState title={copy.userMissingTitle} subtitle={copy.userMissingSubtitle} action={
                        <button type="button" className="btn btn-secondary" onClick={() => navigate('/clients')}>
                            <HiOutlineArrowLeft /> {copy.backToUsers}
                        </button>
                    } />
                </div>
            </>
        );
    }

    const tabs = [
        { key: 'overview', label: copy.tabs.overview },
        { key: 'subscription', label: copy.tabs.subscription },
        { key: 'clients', label: copy.tabs.clients },
        { key: 'activity', label: copy.tabs.activity },
    ];
    const rovingTabs = tabs.map((tabItem) => ({ id: tabItem.key }));

    const canManageThisUser = canMutate && canManageUserTarget(actorRole, user.role);

    const renderClientTrafficCell = (client: any, variant: 'table' | 'mobile' = 'table') => {
        const used = resolveClientUsed(client);
        const up = safeNumber(client?.up);
        const down = safeNumber(client?.down);
        const limit = safeNumber(client?.totalGB);
        const percentLabel = formatUsagePercentLabel(used, limit);
        const usagePercent = resolveUsagePercent(used, limit);
        const usageTone = resolveUsageTone(usagePercent);
        const barWidth = resolveUsageBarWidth(used, limit);

        if (limit > 0) {
            return (
                <div className={`users-traffic-stack${variant === 'mobile' ? ' is-mobile' : ''}`}>
                    <div className="users-traffic-head font-mono">
                        <span className="users-traffic-ratio">{`${formatBytes(used)} / ${formatBytes(limit)}`}</span>
                        {percentLabel ? <span className={`users-traffic-pct is-${usageTone}`}>{percentLabel}</span> : null}
                    </div>
                    <div
                        className="users-traffic-bar"
                        role="progressbar"
                        aria-valuenow={usagePercent ?? 0}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${formatBytes(used)} / ${formatBytes(limit)} (${percentLabel})`}
                    >
                        <div className={`users-traffic-bar-fill is-${usageTone}`} style={{ width: `${barWidth}%` }} />
                    </div>
                    <div className="users-traffic-split font-mono">
                        <span className="text-success">↑ {formatBytes(up)}</span>
                        <span className="users-traffic-split-sep" aria-hidden="true">·</span>
                        <span className="text-info">↓ {formatBytes(down)}</span>
                    </div>
                </div>
            );
        }

        if (used > 0) {
            return (
                <div className={`users-traffic-stack${variant === 'mobile' ? ' is-mobile' : ''}`}>
                    <div className="users-traffic-head font-mono">
                        <span className="users-traffic-ratio">{`${formatBytes(used)}/∞`}</span>
                    </div>
                    <div className="users-traffic-split font-mono">
                        <span className="text-success">↑{formatBytes(up)}</span>
                        <span className="text-info">↓{formatBytes(down)}</span>
                    </div>
                </div>
            );
        }

        return <span className="cell-mono">{formatBytes(0)}</span>;
    };

    const renderClientActionButton = (client, supportState) => {
        const clientIpUnsupported = supportState?.supported === false;
        const clientIpDisabled = !client.email || clientIpUnsupported;
        const clientIpTitle = !client.email
            ? copy.labels.missingEmailForClient
            : (clientIpUnsupported ? supportState.reason : copy.labels.viewNodeIp);

        return (
            <div className="user-detail-client-action-group">
                {canManageThisUser && (
                    <>
                        <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => openCloneModal(client)}
                            title={locale === 'en-US' ? 'Clone client' : '复制客户端'}
                        >
                            <HiOutlineDocumentDuplicate /> {locale === 'en-US' ? 'Clone' : '复制'}
                        </button>
                        {servers.length > 0 && (
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => void openMigrateModal(client)}
                                title={locale === 'en-US' ? 'Migrate to another node safely' : '安全跨节点迁移'}
                            >
                                <HiOutlineArrowsRightLeft /> {locale === 'en-US' ? 'Migrate' : '迁移'}
                            </button>
                        )}
                        <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => openQuotaModal(client)}
                            title={locale === 'en-US' ? 'Set quota' : '设置限额'}
                        >
                            <HiOutlineAdjustmentsHorizontal /> {locale === 'en-US' ? 'Quota' : '限额'}
                        </button>
                    </>
                )}
                <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => loadClientIps(client)}
                    disabled={clientIpDisabled}
                    title={clientIpTitle}
                >
                    <HiOutlineGlobeAlt /> {copy.labels.nodeIp}
                </button>
                {canManageThisUser && client.isCloned && client.bindingId && (
                    <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => handleDeleteClonedClient(client)}
                        disabled={deletingBindingId === client.bindingId}
                        title={locale === 'en-US' ? 'Delete' : '删除'}
                    >
                        {deletingBindingId === client.bindingId ? <span className="spinner" /> : <HiOutlineTrash />}
                        <span>{t('comp.common.delete')}</span>
                    </button>
                )}
            </div>
        );
    };

    return (
        <>
            <Header
                title={t('pages.userDetail.titleWithName', { name: user.username })}
                allowTitleWrap
            />
            <div className="page-content page-content--wide page-enter user-detail-page">
                <button type="button" className="btn btn-secondary btn-sm mb-4 page-back-link" onClick={() => navigate('/clients')}>
                    <HiOutlineArrowLeft /> {copy.backToUsers}
                </button>

                <div className="glass-panel mb-6 detail-hero-panel detail-hero-panel--user">
                    <div className="user-profile-card detail-hero-card">
                        <UserAvatar username={user.username} />
                        <div className="user-profile-info">
                            <div className="user-profile-name">{user.username}</div>
                            <div className="user-profile-email">{user.email || user.subscriptionEmail || copy.unsetEmail}</div>
                            <div className="user-profile-badges">
                                <span className={`badge ${user.role === 'admin' ? 'badge-info' : user.role === 'operator' ? 'badge-warning' : user.role === 'auditor' ? 'badge-accent' : 'badge-neutral'}`}>
                                    {user.role === 'admin' ? copy.labels.roleAdmin : user.role === 'operator' ? copy.labels.roleOperator : user.role === 'auditor' ? copy.labels.roleAuditor : copy.labels.roleUser}
                                </span>
                                <span className={`badge ${user.enabled ? 'badge-success' : 'badge-danger'}`}>{user.enabled ? copy.labels.enabled : copy.labels.disabled}</span>
                                {detail?.lifecycleState?.autoSuspendedReason === 'expired' ? (
                                    <span className="badge badge-warning">
                                        {locale === 'en-US' ? 'Auto-suspended · Expired' : '系统自动暂停 · 已到期'}
                                    </span>
                                ) : detail?.lifecycleState?.autoSuspendedReason === 'quota_exhausted' ? (
                                    <span className="badge badge-warning">
                                        {locale === 'en-US' ? 'Auto-suspended · Quota Exhausted' : '系统自动暂停 · 流量耗尽'}
                                    </span>
                                ) : !user.enabled ? (
                                    <span className="badge badge-neutral">
                                        {locale === 'en-US' ? 'Manual Disable' : '人工禁用'}
                                    </span>
                                ) : null}
                                <span className={`badge ${user.emailVerified ? 'badge-success' : 'badge-warning'}`}>{user.emailVerified ? copy.labels.emailVerified : copy.labels.emailUnverified}</span>
                            </div>
                            <div className="user-profile-meta">
                                <div className="user-profile-meta-item">
                                    <HiOutlineKey /> {copy.labels.userId}{locale === 'en-US' ? ': ' : '：'}{user.id}
                                    <CopyFeedbackButton
                                        text={user.id}
                                        successText={copy.labels.copiedUserId}
                                        className="btn btn-ghost btn-xs btn-icon"
                                        title={locale === 'en-US' ? 'Copy User ID' : '复制用户 ID'}
                                        ariaLabel={locale === 'en-US' ? 'Copy User ID' : '复制用户 ID'}
                                    />
                                </div>
                                <div className="user-profile-meta-item">
                                    <HiOutlineCalendarDays /> {copy.labels.registeredAt}{locale === 'en-US' ? ': ' : '：'}{formatTime(user.createdAt, locale)}
                                </div>
                                <div className="user-profile-meta-item">
                                    <HiOutlineClock /> {copy.labels.lastLoginAt}{locale === 'en-US' ? ': ' : '：'}{formatTime(user.lastLoginAt, locale)}
                                </div>
                                {user.subscriptionEmail && user.subscriptionEmail !== user.email && (
                                    <div className="user-profile-meta-item">
                                        <HiOutlineEnvelope /> {copy.labels.subscriptionEmail}{locale === 'en-US' ? ': ' : '：'}{user.subscriptionEmail}
                                    </div>
                                )}
                            </div>
                        </div>
                        <div className="user-profile-actions">
                            {canManageUserTarget(actorRole, user.role) && (
                                <>
                                    <button
                                        type="button"
                                        className={`btn btn-sm ${user.enabled ? 'btn-danger' : 'btn-success'}`}
                                        onClick={handleToggleEnabled}
                                    >
                                        {user.enabled ? <><HiOutlineNoSymbol /> {copy.labels.disableUser}</> : <><HiOutlinePlayCircle /> {copy.labels.enableUser}</>}
                                    </button>
                                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openInlineEditModal()}>
                                        <HiOutlinePencilSquare /> {t('comp.common.edit')}
                                    </button>
                                </>
                            )}
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void fetchDetail()}>
                                <HiOutlineArrowPath /> {copy.labels.refresh}
                            </button>
                        </div>
                    </div>
                </div>

                <div className="user-detail-tabs detail-tabs">
                    <div
                        className="tabs"
                        role="tablist"
                        aria-label={t('pages.userDetail.title')}
                        onKeyDown={(e) => handleRovingTabKeyDown(e, rovingTabs, activeTab, applyTab)}
                    >
                        {tabs.map((tabItem) => {
                            const isActive = activeTab === tabItem.key;
                            return (
                                <button
                                    key={tabItem.key}
                                    id={`user-detail-tab-${tabItem.key}`}
                                    type="button"
                                    role="tab"
                                    aria-selected={isActive}
                                    tabIndex={isActive ? 0 : -1}
                                    className={`tab ${isActive ? 'active' : ''}`}
                                    onClick={() => applyTab(tabItem.key)}
                                >
                                    {tabItem.label}
                                </button>
                            );
                        })}
                    </div>

                    <div
                        className="user-detail-tab-content tab-content-enter"
                        key={activeTab}
                        role="tabpanel"
                        aria-labelledby={`user-detail-tab-${activeTab}`}
                    >
                        {activeTab === 'overview' && (
                            <div>
                                <div className="stat-mini-grid detail-stats-grid">
                                    <StatCard label={copy.labels.totalTraffic} value={clientSummaryLoading ? null : formatBytes(totalTraffic)} />
                                    <StatCard label={copy.labels.nodeCount} value={clientSummaryLoading ? null : clientData.length} />
                                    <StatCard label={copy.labels.accessCount} value={detail?.subscriptionAccess?.total || 0} />
                                    <StatCard label={copy.labels.auditCount} value={detail?.recentAudit?.total || 0} />
                                </div>
                                {clientSummaryLoading && (
                                    <p className="text-muted text-sm mb-4">{copy.labels.clientSummaryLoading}</p>
                                )}
                                {!clientSummaryLoading && (
                                    <p className="text-muted text-sm mb-4">
                                        {copy.labels.liveUsageSpeed}{locale === 'en-US' ? ': ' : '：'}{liveTrafficSummaryText}
                                        {liveTrafficSplitText ? (locale === 'en-US' ? ` (${liveTrafficSplitText})` : `（${liveTrafficSplitText}）`) : ''}
                                    </p>
                                )}
                                {(detail?.effectivePolicy || detail?.policy) && (() => {
                                    const activePolicy = detail.effectivePolicy || detail.policy;
                                    const resetCycleLabels: Record<string, string> = locale === 'en-US'
                                        ? { hourly: 'Hourly', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }
                                        : { hourly: '每小时', daily: '每日', weekly: '每周', monthly: '每月' };
                                    const builtinTemplateLabels: Record<string, string> = locale === 'en-US'
                                        ? { 'smart-routing': 'Smart Routing', global: 'Global Proxy', 'direct-nodes': 'Minimal Auto-Select' }
                                        : { 'smart-routing': '智能分流', global: '全局代理', 'direct-nodes': '纯净节点（自动测速）' };
                                    const cycleKey = String(activePolicy.trafficResetCycle || 'none').toLowerCase();
                                    const templateId = String(activePolicy.subscriptionRuleTemplateId || '').trim();
                                    return (
                                        <div className="card user-detail-policy-card">
                                            <div className="user-detail-policy-title"><HiOutlineShieldCheck /> {copy.labels.accessPolicy}</div>
                                            <div className="user-detail-policy-items">
                                                <span>{copy.labels.server}{locale === 'en-US' ? ': ' : '：'}<strong>{activePolicy.serverScopeMode === 'all' ? copy.labels.unlimited : activePolicy.serverScopeMode === 'none' ? copy.labels.blocked : `${(activePolicy.allowedServerIds || []).length}`}</strong></span>
                                                <span>{copy.labels.protocol}{locale === 'en-US' ? ': ' : '：'}<strong>{activePolicy.protocolScopeMode === 'all' ? copy.labels.unlimited : activePolicy.protocolScopeMode === 'none' ? copy.labels.blocked : (activePolicy.allowedProtocols || []).join(', ')}</strong></span>
                                                {cycleKey && cycleKey !== 'none' && (
                                                    <span>
                                                        {locale === 'en-US' ? 'Traffic Reset: ' : '流量重置：'}
                                                        <strong>
                                                            {resetCycleLabels[cycleKey] || cycleKey}
                                                            {' · '}
                                                            {activePolicy.trafficResetAnchor === 'rolling'
                                                                ? (locale === 'en-US' ? 'Rolling' : '滚动周期')
                                                                : (locale === 'en-US' ? 'Calendar' : '自然周期')}
                                                        </strong>
                                                    </span>
                                                )}
                                                {templateId && (
                                                    <span>
                                                        {locale === 'en-US' ? 'Rule Template: ' : '订阅规则模板：'}
                                                        <strong>{builtinTemplateLabels[templateId] || ruleTemplateNameById[templateId] || templateId}</strong>
                                                    </span>
                                                )}
                                                {detail?.lifecycleState?.lastResetPeriodKey && (
                                                    <span>
                                                        {locale === 'en-US' ? 'Last Reset Period: ' : '最近重置周期：'}
                                                        <strong>{detail.lifecycleState.lastResetPeriodKey}</strong>
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    );
                                })()}

                                {/* One-click Connection Diagnostics */}
                                <div className="card mt-4">
                                    <div className="card-header">
                                        <div className="flex items-center gap-2">
                                            <HiOutlineWrenchScrewdriver />
                                            <h3 className="card-title text-sm">
                                                {locale === 'en-US' ? 'One-Click Connection Diagnostics' : '一键连接诊断'}
                                            </h3>
                                            {diagnosticsResult && (
                                                <span className={`badge ${diagnosticsResult.status === 'healthy' ? 'badge-success' : diagnosticsResult.status === 'degraded' ? 'badge-warning' : 'badge-danger'}`}>
                                                    {diagnosticsResult.status === 'healthy'
                                                        ? (locale === 'en-US' ? 'Healthy' : '正常')
                                                        : diagnosticsResult.status === 'degraded'
                                                            ? (locale === 'en-US' ? 'Degraded' : '部分异常')
                                                            : (locale === 'en-US' ? 'Blocked' : '不可用')}
                                                </span>
                                            )}
                                        </div>
                                        <button
                                            type="button"
                                            className="btn btn-primary btn-sm"
                                            onClick={() => void runConnectionDiagnostics()}
                                            disabled={diagnosticsLoading}
                                        >
                                            {diagnosticsLoading
                                                ? <span className="spinner" />
                                                : <><HiOutlineWrenchScrewdriver /> {diagnosticsResult ? (locale === 'en-US' ? 'Re-run Diagnostics' : '重新诊断') : (locale === 'en-US' ? 'Run Diagnostics' : '开始诊断')}</>}
                                        </button>
                                    </div>
                                    <div className="card-body">
                                        {diagnosticsError && (
                                            <div className="text-sm text-danger mb-2" role="alert">{diagnosticsError}</div>
                                        )}
                                        {!diagnosticsResult ? (
                                            <p className="text-xs text-muted mb-0">
                                                {locale === 'en-US'
                                                    ? 'Inspect account status, email binding, group/policy scope, node health, failover exclusions, traffic quota, and active tokens in one click.'
                                                    : '一键排查账号启停/自动暂停、邮箱绑定、分组策略、节点健康/维护、容灾摘除、配额到期与订阅令牌状态。'}
                                            </p>
                                        ) : (
                                            <div className="flex flex-col gap-3">
                                                <div className="flex flex-wrap gap-3 text-xs text-muted">
                                                    <span>{locale === 'en-US' ? 'Allowed Servers' : '允许节点'}: <strong>{diagnosticsResult.summary?.allowedServers ?? 0}/{diagnosticsResult.summary?.totalServers ?? 0}</strong></span>
                                                    <span>{locale === 'en-US' ? 'Active Clients' : '活跃客户端'}: <strong>{diagnosticsResult.summary?.activeClients ?? 0}/{diagnosticsResult.summary?.matchedClients ?? 0}</strong></span>
                                                    <span>{locale === 'en-US' ? 'Failover Excluded' : '容灾摘除'}: <strong>{diagnosticsResult.summary?.excludedByFailover ?? 0}</strong></span>
                                                    <span>{locale === 'en-US' ? 'Active Tokens' : '有效令牌'}: <strong>{diagnosticsResult.summary?.activeTokens ?? 0}</strong></span>
                                                </div>
                                                <div className="flex flex-col gap-2">
                                                    {(diagnosticsResult.checks || []).map((check: any) => (
                                                        <div
                                                            key={check.id}
                                                            className="p-3 rounded border border-stroke-soft bg-surface-soft flex items-start justify-between gap-3 flex-wrap"
                                                        >
                                                            <div className="flex items-start gap-2 flex-1">
                                                                {check.severity === 'ok'
                                                                    ? <HiOutlineCheckCircle className="text-success shrink-0 mt-0.5" />
                                                                    : <HiOutlineExclamationTriangle className={`${check.severity === 'error' ? 'text-danger' : 'text-warning'} shrink-0 mt-0.5`} />}
                                                                <div>
                                                                    <div className="text-sm font-medium">
                                                                        {locale === 'en-US' ? check.titleEn : check.titleZh}
                                                                    </div>
                                                                    <div className="text-xs text-muted mt-0.5">
                                                                        {locale === 'en-US' ? check.detailEn : check.detailZh}
                                                                    </div>
                                                                </div>
                                                            </div>
                                                            {check.actionType && canManageThisUser && (
                                                                <button
                                                                    type="button"
                                                                    className="btn btn-secondary btn-xs shrink-0"
                                                                    onClick={() => void handleDiagnosticQuickAction(check.actionType)}
                                                                >
                                                                    {check.actionType === 'enable_user'
                                                                        ? (locale === 'en-US' ? 'Enable User' : '立即启用')
                                                                        : check.actionType === 'issue_token'
                                                                            ? (locale === 'en-US' ? 'Issue Token' : '签发令牌')
                                                                            : check.actionType === 'open_failover'
                                                                                ? (locale === 'en-US' ? 'Open Failover' : '查看容灾')
                                                                                : check.actionType === 'open_servers'
                                                                                    ? (locale === 'en-US' ? 'Open Servers' : '查看节点')
                                                                                    : (locale === 'en-US' ? 'Edit Policy' : '调整策略')}
                                                                </button>
                                                            )}
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                        )}

                        {activeTab === 'subscription' && (
                            <div>
                                <SectionHeader
                                    className="mb-4"
                                    compact
                                    title={copy.labels.subscriptionInfo}
                                    meta={subscriptionResult && (
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <span className={`badge ${subscriptionResult.subscriptionActive ? 'badge-success' : 'badge-warning'}`}>
                                                {subscriptionResult.subscriptionActive ? copy.labels.available : copy.labels.unavailable}
                                            </span>
                                            {subscriptionResult.inactiveReason ? (
                                                <span className="text-xs text-muted">{subscriptionResult.inactiveReason}</span>
                                            ) : null}
                                        </div>
                                    )}
                                    actions={(
                                        <div className="flex gap-2 flex-wrap">
                                            <button
                                                type="button"
                                                className="btn btn-secondary btn-sm"
                                                onClick={() => navigate('/subscriptions?tab=templates')}
                                            >
                                                <HiOutlineArrowTopRightOnSquare /> {locale === 'en-US' ? 'Rule Templates' : '管理规则模板'}
                                            </button>
                                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => loadSubscription()} disabled={subscriptionLoading}>
                                                {subscriptionLoading ? <span className="spinner" /> : <><HiOutlineArrowPath /> {copy.labels.refresh}</>}
                                            </button>
                                        </div>
                                    )}
                                />

                                {subscriptionLoading && !subscriptionResult ? (
                                    <SkeletonTable rows={3} cols={3} />
                                ) : !subscriptionResult ? (
                                    <EmptyState
                                        title={copy.labels.noSubscriptionTitle}
                                        subtitle={copy.labels.noSubscriptionSubtitle}
                                        action={(
                                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => loadSubscription()}>
                                                <HiOutlineArrowPath /> {copy.labels.refresh}
                                            </button>
                                        )}
                                    />
                                ) : (
                                    <div className="user-detail-subscription-layout">
                                        <div className="subscription-link-with-qr user-detail-subscription-main">
                                            <div className="subscription-link-card subscription-link-card--import-focus user-detail-subscription-card">
                                                <div className="subscription-profile-switches" role="group" aria-label={copy.labels.selectedProfile}>
                                                    {availableSubscriptionProfiles.map((item) => (
                                                        <button
                                                            key={item.key}
                                                            type="button"
                                                            className="btn btn-sm btn-secondary"
                                                            aria-pressed={subscriptionProfileKey === item.key}
                                                            onClick={() => setSubscriptionProfileKey(item.key)}
                                                        >
                                                            {item.label}
                                                        </button>
                                                    ))}
                                                </div>

                                                <div className="subscription-profile-notes">
                                                    <div className="text-xs text-muted">
                                                        {copy.labels.availableProfiles.replace('{count}', String(availableSubscriptionProfiles.length || 0))}
                                                        {' · '}
                                                        {copy.labels.selectedProfileHint}
                                                    </div>
                                                    {hasSubscriptionFilters ? (
                                                        <div className="text-xs text-muted">{subscriptionFilterSummary}</div>
                                                    ) : null}
                                                </div>

                                                <div className="subscription-link-grid subscription-link-grid--compact">
                                                    <input name="userDetailActiveSubscriptionProfileUrl"
                                                        className="form-input font-mono subscription-url-input"
                                                        value={activeSubscriptionProfile?.url || ''}
                                                        readOnly
                                                        placeholder={copy.labels.noSubscriptionAddress}
                                                    />
                                                    <CopyFeedbackButton
                                                        className="btn btn-primary subscription-copy-btn"
                                                        text={activeSubscriptionProfile?.url || ''}
                                                        successText={copy.labels.copiedSubscription.replace(
                                                            '{label}',
                                                            activeSubscriptionProfile?.label || copy.labels.copyAddress
                                                        )}
                                                        errorText={copy.labels.noCopyableSubscription}
                                                        disabled={!activeSubscriptionProfile?.url || subscriptionResult.subscriptionActive === false}
                                                    >
                                                        {copy.labels.copyAddress}
                                                    </CopyFeedbackButton>
                                                </div>

                                                <div className="subscription-address-status-grid" aria-label={locale === 'en-US' ? 'Subscription status summary' : '订阅状态摘要'}>
                                                    {subscriptionStatusCards.map((item) => (
                                                        <div key={item.key} className={`subscription-address-status-card subscription-address-status-card--${item.tone}`}>
                                                            <div className="subscription-address-status-head">
                                                                <div className="subscription-address-status-label">{item.label}</div>
                                                                <div className="subscription-address-status-meta">{item.meta}</div>
                                                            </div>
                                                            <div className="subscription-address-status-value">{item.value}</div>
                                                        </div>
                                                    ))}
                                                </div>

                                                <div className="subscription-user-address-note">
                                                    {copy.labels.subscriptionEmail}{locale === 'en-US' ? ': ' : '：'}{subscriptionResult.email}
                                                    {subscriptionResult.bundle?.externalConverterConfigured ? ` · ${copy.labels.converterEnabled}` : ` · ${copy.labels.converterBuiltin}`}
                                                </div>

                                                {canMutate && (
                                                    <div className="subscription-user-address-foot">
                                                        <button
                                                            type="button"
                                                            className="btn btn-secondary subscription-user-reset-inline-btn"
                                                            onClick={handleResetSubscription}
                                                            disabled={subscriptionResetLoading || !subscriptionResult.email}
                                                        >
                                                            {subscriptionResetLoading ? <span className="spinner" /> : <><HiOutlineArrowPath /> {copy.labels.resetLink}</>}
                                                        </button>
                                                        <div className="subscription-user-reset-inline-copy">
                                                            <div className="subscription-user-reset-inline-text">{copy.labels.resetMessage}</div>
                                                        </div>
                                                    </div>
                                                )}
                                            </div>

                                            <div className="subscription-inline-qr subscription-inline-qr--featured user-detail-subscription-qr">
                                                {activeSubscriptionProfile?.url && subscriptionResult.subscriptionActive ? (
                                                    <>
                                                        <div className="subscription-inline-qr-title">{copy.labels.qrTitle}</div>
                                                        <div className="subscription-inline-qr-surface rounded-lg bg-white">
                                                            <ExpandableQRCode
                                                                value={activeSubscriptionProfile.url}
                                                                size={176}
                                                                label={activeSubscriptionProfile.label}
                                                                ariaLabel={copy.labels.qrHint.replace('{label}', activeSubscriptionProfile.label)}
                                                            />
                                                        </div>
                                                        <div className="subscription-inline-qr-text">
                                                            {copy.labels.qrHint.replace('{label}', activeSubscriptionProfile.label)}
                                                        </div>
                                                    </>
                                                ) : (
                                                    <div className="subscription-inline-qr-text">{copy.labels.qrUnavailable}</div>
                                                )}
                                            </div>
                                        </div>

                                        <div className="user-detail-subscription-guides">
                                            <div className="subscription-user-address-copy">
                                                <div className="subscription-user-address-label">{copy.labels.stepImportClientTitle}</div>
                                                <div className="subscription-user-address-note">
                                                    {copy.labels.matchedNodes
                                                        .replace('{active}', String(subscriptionResult.matchedClientsActive || 0))
                                                        .replace('{raw}', String(subscriptionResult.matchedClientsRaw || 0))}
                                                </div>
                                            </div>
                                            <SubscriptionClientLinks
                                                bundle={subscriptionResult.bundle}
                                                compact
                                                showHeading={false}
                                            />
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Clients Tab */}
                        {activeTab === 'clients' && (
                            <div>
                                {canManageThisUser && (servers.length > 0 || clientData.length > 0) && (
                                    <div className="flex justify-end flex-wrap gap-2 mb-3">
                                        {servers.length > 0 && (
                                            <button
                                                type="button"
                                                className="btn btn-primary btn-sm"
                                                onClick={() => openCloneModal(null)}
                                                disabled={clientsLoading}
                                            >
                                                <HiOutlineDocumentDuplicate /> {locale === 'en-US' ? 'Clone Client' : '复制客户端'}
                                            </button>
                                        )}
                                        {clientData.length > 0 && (
                                            <button
                                                type="button"
                                                className="btn btn-secondary btn-sm"
                                                onClick={() => setClientAdjustOpen(true)}
                                                disabled={clientsLoading}
                                            >
                                                <HiOutlineCalendarDays /> {copy.labels.batchAdjustClients}
                                            </button>
                                        )}
                                    </div>
                                )}
                                {Object.values(clientIpSupportByServer).some((item) => item?.supported === false) && (
                                    <div className="text-xs text-muted mb-3">{copy.labels.clientIpNotice}</div>
                                )}
                                {clientsPanelLoading ? (
                                    <SkeletonTable rows={4} cols={7} />
                                ) : clientData.length === 0 ? (
                                    <EmptyState
                                        title={copy.labels.noClientsTitle}
                                        subtitle={copy.labels.noClientsSubtitle}
                                        action={(
                                            <div className="flex flex-wrap justify-center gap-2">
                                                {canManageThisUser && servers.length > 0 && (
                                                    <button type="button" className="btn btn-primary btn-sm" onClick={() => openCloneModal(null)}>
                                                        <HiOutlineDocumentDuplicate /> {locale === 'en-US' ? 'Clone Client' : '复制客户端'}
                                                    </button>
                                                )}
                                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => fetchClients({ force: true })}>
                                                    <HiOutlineArrowPath /> {copy.labels.refresh}
                                                </button>
                                            </div>
                                        )}
                                    />
                                ) : isCompactLayout ? (
                                    <div className="user-detail-client-list">
                                        {clientData.map((client, index) => {
                                            const supportState = clientIpSupportByServer[client.serverId];
                                            const presence = resolveClientPresence(client, copy);
                                            const srv = serverById.get(String(client.serverId || '').trim()) || { name: client.serverName };
                                            const remarkLabel = client.inboundRemark || String(client.inboundId || '');
                                            return (
                                                <div key={`${client.serverId}-${client.inboundId}-${client.email || index}`} className="user-detail-client-card">
                                                    <div className="user-detail-client-head">
                                                        <div className="user-detail-client-copy">
                                                            <div className="user-detail-client-title-row">
                                                                <div className="user-detail-client-title">
                                                                    <CountryFlag flag={resolveServerFlag(srv)} label={client.serverName} />
                                                                    {client.serverName}
                                                                </div>
                                                                <span
                                                                    className={`user-detail-presence${presence.online ? ' is-online' : ''}`}
                                                                    title={presence.detail || presence.label}
                                                                >
                                                                    <span className="user-detail-presence-dot" aria-hidden="true" />
                                                                    <span className="user-detail-presence-label">{presence.label}</span>
                                                                    {presence.detail ? <span className="user-detail-presence-detail">{presence.detail}</span> : null}
                                                                </span>
                                                            </div>
                                                            <div className="user-detail-client-subtitle user-detail-inbound-stack">
                                                                <InboundRemarkPill
                                                                    remark={remarkLabel}
                                                                    protocol={client.protocol}
                                                                    flag={resolveNodeFlag(remarkLabel, srv)}
                                                                />
                                                                {client.isCloned && client.nodeLabel ? (
                                                                    <span className="badge badge-info">{client.nodeLabel}</span>
                                                                ) : null}
                                                            </div>
                                                            {client.isCloned && client.email ? (
                                                                <div className="user-detail-cloned-email-row">
                                                                    <code className="user-detail-cloned-email">{client.email}</code>
                                                                    <CopyFeedbackButton
                                                                        text={client.email}
                                                                        successText={locale === 'en-US' ? 'Client name copied' : '已复制客户端名'}
                                                                        className="btn btn-ghost btn-xs btn-icon"
                                                                        title={locale === 'en-US' ? 'Copy client name' : '复制客户端名'}
                                                                    />
                                                                </div>
                                                            ) : null}
                                                        </div>
                                                        <span className={`badge ${client.enable ? 'badge-success' : 'badge-danger'}`}>
                                                            {client.enable ? copy.labels.enabled : copy.labels.disabled}
                                                        </span>
                                                    </div>
                                                    <div className="user-detail-client-meta">
                                                        <span className="badge badge-neutral">{client.protocol}</span>
                                                        <span className="user-detail-client-meta-pill">:{client.port}</span>
                                                    </div>
                                                    <div className="user-detail-client-metrics">
                                                        <div className="user-detail-client-metric user-detail-client-metric--full">
                                                            <span className="user-detail-client-metric-label">{copy.labels.traffic}</span>
                                                            <div className="user-detail-client-metric-value">
                                                                {renderClientTrafficCell(client, 'mobile')}
                                                            </div>
                                                        </div>
                                                        <div className="user-detail-client-metric">
                                                            <span className="user-detail-client-metric-label">{copy.labels.expiryTime}</span>
                                                            <span className="user-detail-client-metric-value">
                                                                {client.expiryTime > 0 ? formatDateOnly(client.expiryTime, locale) : copy.labels.permanent}
                                                            </span>
                                                        </div>
                                                    </div>
                                                    <div className="user-detail-client-actions">
                                                        {renderClientActionButton(client, supportState)}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                ) : (
                                    <div className="table-container" role="region" aria-label={t('comp.common.dataTable')} tabIndex={0}>
                                        <table className="table user-detail-clients-table">
                                            <thead>
                                                <tr>
                                                    <th>{copy.labels.server}</th>
                                                    <th>{copy.labels.inbound}</th>
                                                    <th className="table-cell-center user-detail-protocol-column">{copy.labels.protocol}</th>
                                                    <th className="table-cell-right user-detail-traffic-column">{copy.labels.traffic}</th>
                                                    <th className="table-cell-center user-detail-expiry-column">{copy.labels.expiryTime}</th>
                                                    <th className="table-cell-center user-detail-status-column">{copy.labels.status}</th>
                                                    <th className="table-cell-actions user-detail-actions-column">{copy.labels.actions}</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {clientData.map((c, i) => {
                                                    const supportState = clientIpSupportByServer[c.serverId];
                                                    const presence = resolveClientPresence(c, copy);
                                                    const srv = serverById.get(String(c.serverId || '').trim()) || { name: c.serverName };
                                                    const remarkLabel = c.inboundRemark || String(c.inboundId || '');
                                                    return (
                                                    <tr key={`${c.serverId}-${c.inboundId}-${c.email || i}`}>
                                                        <td data-label={copy.labels.server} className="user-detail-server-cell">
                                                            <div className="user-detail-server-stack">
                                                                <span className="user-detail-server-name">
                                                                    <CountryFlag flag={resolveServerFlag(srv)} label={c.serverName} />
                                                                    {c.serverName}
                                                                </span>
                                                                <span
                                                                    className={`user-detail-presence${presence.online ? ' is-online' : ''}`}
                                                                    title={presence.detail || presence.label}
                                                                >
                                                                    <span className="user-detail-presence-dot" aria-hidden="true" />
                                                                    <span className="user-detail-presence-label">{presence.label}</span>
                                                                    {presence.detail ? <span className="user-detail-presence-detail">{presence.detail}</span> : null}
                                                                </span>
                                                            </div>
                                                        </td>
                                                        <td data-label={copy.labels.inbound} className="user-detail-inbound-cell">
                                                            <div className="user-detail-inbound-stack">
                                                                <InboundRemarkPill
                                                                    remark={remarkLabel}
                                                                    protocol={c.protocol}
                                                                    flag={resolveNodeFlag(remarkLabel, srv)}
                                                                />
                                                                {c.isCloned && c.nodeLabel ? (
                                                                    <span className="badge badge-info">{c.nodeLabel}</span>
                                                                ) : null}
                                                            </div>
                                                            {c.isCloned && c.email ? (
                                                                <div className="user-detail-cloned-email-row">
                                                                    <code className="user-detail-cloned-email">{c.email}</code>
                                                                    <CopyFeedbackButton
                                                                        text={c.email}
                                                                        successText={locale === 'en-US' ? 'Client name copied' : '已复制客户端名'}
                                                                        className="btn btn-ghost btn-xs btn-icon"
                                                                        title={locale === 'en-US' ? 'Copy client name' : '复制客户端名'}
                                                                    />
                                                                </div>
                                                            ) : null}
                                                        </td>
                                                        <td data-label={copy.labels.protocol} className="table-cell-center user-detail-protocol-cell"><span className="badge badge-neutral">{c.protocol}</span></td>
                                                        <td data-label={copy.labels.traffic} className="table-cell-right user-detail-traffic-cell">
                                                            {renderClientTrafficCell(c, 'table')}
                                                        </td>
                                                        <td data-label={copy.labels.expiryTime} className="table-cell-center cell-mono user-detail-expiry-cell">{c.expiryTime > 0 ? formatDateOnly(c.expiryTime, locale) : copy.labels.permanent}</td>
                                                        <td data-label={copy.labels.status} className="table-cell-center user-detail-status-cell"><span className={`badge ${c.enable ? 'badge-success' : 'badge-danger'}`}>{c.enable ? copy.labels.enabled : copy.labels.disabled}</span></td>
                                                        <td data-label={copy.labels.actions} className="table-cell-actions user-detail-actions-cell">
                                                            {renderClientActionButton(c, supportState)}
                                                        </td>
                                                    </tr>
                                                );
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Activity Tab */}
                        {activeTab === 'activity' && (
                            <div>
                                {timeline.length === 0 ? (
                                    <EmptyState
                                        title={copy.labels.noActivityTitle}
                                        subtitle={copy.labels.noActivitySubtitle}
                                        action={(
                                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => fetchDetail({ preserveCurrent: true })}>
                                                <HiOutlineArrowPath /> {copy.labels.refresh}
                                            </button>
                                        )}
                                    />
                                ) : (
                                    <div className={`timeline-list${shouldVirtualizeTimeline ? ' timeline-list--virtualized' : ''}`}>
                                        {shouldVirtualizeTimeline ? (
                                            <VirtualList
                                                className="timeline-virtual-list"
                                                innerClassName="timeline-virtual-list-inner"
                                                items={timeline}
                                                itemSize={220}
                                                overscan={4}
                                                ariaLabel={locale === 'en-US' ? 'User activity timeline' : '用户活动时间线'}
                                                renderItem={(item, index) => (
                                                    <TimelineEntry item={item} index={index} copy={copy} locale={locale} serverNameById={serverNameById} />
                                                )}
                                                getKey={(item, index) => item.id || `${item.ts}-${index}`}
                                            />
                                        ) : (
                                            timeline.map((item, i) => (
                                                <TimelineEntry key={item.id || i} item={item} index={i} copy={copy} locale={locale} serverNameById={serverNameById} />
                                            ))
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {canMutate && clientAdjustOpen && (
                <ModalShell isOpen={clientAdjustOpen} onClose={() => setClientAdjustOpen(false)}>
                    <div className="modal modal-md">
                        <div className="modal-header">
                            <h3 className="modal-title">{t('comp.users.batchAdjustTitle')}</h3>
                            <button
                                type="button"
                                className="modal-close"
                                onClick={() => setClientAdjustOpen(false)}
                                aria-label={t('comp.common.close')}
                                title={t('comp.common.close')}
                            >
                                <HiOutlineXMark />
                            </button>
                        </div>
                        <form onSubmit={submitClientAdjust}>
                            <div className="modal-body">
                                <div className="mb-4 p-3 rounded bg-surface-soft border border-stroke-soft text-sm">
                                    {t('comp.users.batchAdjustDescription', { count: clientData.length })}
                                </div>
                                <div className="form-group">
                                    <div className="flex items-center justify-between mb-1">
                                        <label htmlFor="user-detail-users-expiry-days-delta" className="form-label mb-0">{t('comp.users.expiryDaysDelta')}</label>
                                        <div className="flex items-center gap-1 flex-wrap">
                                            {[
                                                { label: locale === 'en-US' ? '+7d' : '+7 天', days: '7' },
                                                { label: locale === 'en-US' ? '+30d' : '+30 天', days: '30' },
                                                { label: locale === 'en-US' ? '+90d' : '+90 天', days: '90' },
                                                { label: locale === 'en-US' ? '+180d' : '+180 天', days: '180' },
                                                { label: locale === 'en-US' ? '+365d' : '+365 天', days: '365' },
                                            ].map((preset) => (
                                                <button
                                                    key={preset.days}
                                                    type="button"
                                                    className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5"
                                                    onClick={() => setClientAdjustDays(preset.days)}
                                                >
                                                    {preset.label}
                                                </button>
                                            ))}
                                            <button
                                                type="button"
                                                className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5 text-danger"
                                                onClick={() => setClientAdjustDays('0')}
                                            >
                                                {locale === 'en-US' ? 'Clear' : '清空'}
                                            </button>
                                        </div>
                                    </div>
                                    <input id="user-detail-users-expiry-days-delta" name="userDetailUsersExpiryDaysDelta"
                                        type="number"
                                        className="form-input"
                                        step="1"
                                        value={clientAdjustDays}
                                        onChange={(event) => setClientAdjustDays(event.target.value)}
                                        placeholder={t('comp.users.expiryDaysPlaceholder')}
                                    />
                                </div>
                                <div className="form-group">
                                    <label htmlFor="user-detail-users-traffic-delta" className="form-label">{t('comp.users.trafficDelta')}</label>
                                    <div className="flex items-center gap-2">
                                        <input id="user-detail-users-traffic-delta" name="userDetailUsersTrafficDelta"
                                            type="number"
                                            className="form-input"
                                            step="0.5"
                                            value={clientAdjustTrafficGb}
                                            onChange={(event) => setClientAdjustTrafficGb(event.target.value)}
                                            placeholder={t('comp.users.trafficDeltaPlaceholder')}
                                        />
                                        <span className="text-sm text-muted">GB</span>
                                    </div>
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button type="button" className="btn btn-secondary" onClick={() => setClientAdjustOpen(false)} disabled={clientAdjustSaving}>{t('comp.common.cancel')}</button>
                                <button type="submit" className="btn btn-primary" disabled={clientAdjustSaving}>
                                    {clientAdjustSaving ? <span className="spinner" /> : t('comp.users.executeAdjust')}
                                </button>
                            </div>
                        </form>
                    </div>
                </ModalShell>
            )}

            {canManageThisUser && cloneModalOpen && (
                <ModalShell isOpen={cloneModalOpen} onClose={closeCloneModal}>
                    <div className="modal modal-md">
                        <div className="modal-header">
                            <h3 className="modal-title">
                                {locale === 'en-US' ? 'Clone Client' : '复制客户端'}
                            </h3>
                            <button
                                type="button"
                                className="modal-close"
                                onClick={closeCloneModal}
                                aria-label={t('comp.common.close')}
                                title={t('comp.common.close')}
                            >
                                <HiOutlineXMark />
                            </button>
                        </div>
                        {cloneResult ? (
                            <div className="modal-body">
                                <div className="user-detail-clone-result-box">
                                    <div className="text-sm font-semibold mb-1">
                                        {locale === 'en-US' ? 'Created' : '已创建'}
                                    </div>
                                    <div className="text-xs text-muted mb-3">
                                        {locale === 'en-US'
                                            ? 'Use this client name in Xray routing rules.'
                                            : '可在 Xray 路由规则中按此客户端名分流。'}
                                    </div>
                                    <div className="user-detail-clone-result-kv">
                                        <span className="text-xs text-muted">
                                            {locale === 'en-US' ? 'Client Name' : '客户端名'}
                                        </span>
                                        <div className="user-detail-cloned-email-row mt-1">
                                            <code className="user-detail-cloned-email user-detail-cloned-email--lg">
                                                {cloneResult.clientEmail}
                                            </code>
                                            <CopyFeedbackButton
                                                text={cloneResult.clientEmail || ''}
                                                successText={locale === 'en-US' ? 'Client name copied' : '客户端名已复制'}
                                                className="btn btn-secondary btn-xs"
                                            >
                                                {locale === 'en-US' ? 'Copy' : '复制'}
                                            </CopyFeedbackButton>
                                        </div>
                                    </div>
                                    <div className="flex flex-wrap gap-2 mt-3 text-xs text-muted">
                                        <span>
                                            {locale === 'en-US' ? 'Server: ' : '服务器：'}
                                            <strong>{cloneResult.serverName || cloneResult.serverId}</strong>
                                        </span>
                                        <span>
                                            {locale === 'en-US' ? 'Inbound: ' : '入站：'}
                                            <strong>{cloneResult.inboundRemark || cloneResult.inboundId}</strong>
                                        </span>
                                        <span>
                                            {locale === 'en-US' ? 'Quota: ' : '流量限额：'}
                                            <strong>
                                                {Number(cloneResult.entitlement?.trafficLimitBytes || 0) > 0
                                                    ? formatBytes(cloneResult.entitlement.trafficLimitBytes)
                                                    : copy.labels.unlimited}
                                            </strong>
                                        </span>
                                    </div>
                                </div>
                                <div className="modal-footer px-0 pb-0 mt-4">
                                    <button
                                        type="button"
                                        className="btn btn-secondary"
                                        onClick={() => {
                                            closeCloneModal();
                                            navigate('/xray');
                                        }}
                                    >
                                        <HiOutlineArrowTopRightOnSquare />
                                        <span>{locale === 'en-US' ? 'Xray Routing' : 'Xray 路由'}</span>
                                    </button>
                                    <button type="button" className="btn btn-primary" onClick={closeCloneModal}>
                                        {locale === 'en-US' ? 'Done' : '完成'}
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <form onSubmit={submitCloneClient}>
                                <div className="modal-body">
                                    <div className="form-group">
                                        <label htmlFor="user-detail-clone-server" className="form-label">
                                            {copy.labels.server} *
                                        </label>
                                        <select
                                            id="user-detail-clone-server"
                                            className="form-select"
                                            value={cloneForm.serverId}
                                            onChange={(e) => handleCloneServerChange(e.target.value)}
                                            required
                                        >
                                            <option value="">{locale === 'en-US' ? 'Select a server' : '请选择服务器'}</option>
                                            {servers.map((srv: any) => (
                                                <option key={srv.id} value={srv.id}>
                                                    {formatOptionWithFlag(srv.name, srv)}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="user-detail-clone-inbound" className="form-label">
                                            {copy.labels.inbound} *
                                        </label>
                                        <select
                                            id="user-detail-clone-inbound"
                                            className="form-select"
                                            value={cloneForm.inboundId}
                                            onChange={(e) => setCloneForm((prev) => ({ ...prev, inboundId: e.target.value }))}
                                            disabled={!cloneForm.serverId || cloneLoadingInbounds}
                                            required
                                        >
                                            <option value="">
                                                {cloneLoadingInbounds
                                                    ? (locale === 'en-US' ? 'Loading inbounds...' : '正在加载入站列表...')
                                                    : (locale === 'en-US' ? 'Select an inbound' : '请选择目标入站')}
                                            </option>
                                            {(serverInboundsByServerId[cloneForm.serverId] || []).map((ib: any) => (
                                                <option key={String(ib.id)} value={String(ib.id)}>
                                                    {`${ib.remark || ib.protocol} (${String(ib.protocol || '').toUpperCase()}:${ib.port})`}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="grid-auto-220">
                                        <div className="form-group">
                                            <label htmlFor="user-detail-clone-label" className="form-label">
                                                {locale === 'en-US' ? 'Node Suffix' : '节点后缀'}
                                            </label>
                                            <input
                                                id="user-detail-clone-label"
                                                type="text"
                                                className="form-input"
                                                maxLength={48}
                                                value={cloneForm.nodeLabel}
                                                onChange={(e) => setCloneForm((prev) => ({ ...prev, nodeLabel: e.target.value }))}
                                                placeholder={locale === 'en-US' ? 'Clean IP' : '纯净 IP'}
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label htmlFor="user-detail-clone-email" className="form-label">
                                                {locale === 'en-US' ? 'Client Name (Optional)' : '客户端名（可选）'}
                                            </label>
                                            <input
                                                id="user-detail-clone-email"
                                                type="text"
                                                className="form-input font-mono"
                                                maxLength={120}
                                                value={cloneForm.clientEmail}
                                                onChange={(e) => setCloneForm((prev) => ({ ...prev, clientEmail: e.target.value }))}
                                                placeholder={`${user.subscriptionEmail || user.email || user.username}-pure`}
                                            />
                                        </div>
                                    </div>
                                    {(() => {
                                        const selectedServer = serverById.get(String(cloneForm.serverId || '').trim());
                                        const selectedInbound = (serverInboundsByServerId[cloneForm.serverId] || [])
                                            .find((ib: any) => String(ib.id) === String(cloneForm.inboundId));
                                        if (!selectedInbound) return null;
                                        const baseName = String(selectedInbound.remark || selectedInbound.protocol || 'NODE').trim();
                                        const suffix = cloneForm.nodeLabel.trim() || (locale === 'en-US' ? 'Clean IP' : '纯净 IP');
                                        const flag = selectedServer?.countryCode ? countryCodeToFlag(selectedServer.countryCode) : '';
                                        const previewName = `${flag ? `${flag} ` : ''}${baseName} - ${suffix}`;
                                        return (
                                            <div className="text-xs text-muted mb-3">
                                                {locale === 'en-US' ? 'Preview: ' : '节点名预览：'}
                                                <strong className="text-primary">{previewName}</strong>
                                            </div>
                                        );
                                    })()}
                                    <div className="form-group">
                                        <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                                            <label htmlFor="user-detail-clone-traffic" className="form-label mb-0">
                                                {locale === 'en-US' ? 'Traffic Limit (GB)' : '流量限额 (GB)'}
                                            </label>
                                            <div className="flex items-center gap-1 flex-wrap">
                                                {[
                                                    { label: copy.labels.unlimited, value: '0' },
                                                    { label: '10 GB', value: '10' },
                                                    { label: '50 GB', value: '50' },
                                                    { label: '100 GB', value: '100' },
                                                    { label: '500 GB', value: '500' },
                                                ].map((preset) => (
                                                    <button
                                                        key={preset.value}
                                                        type="button"
                                                        className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5"
                                                        onClick={() => setCloneForm((prev) => ({ ...prev, trafficLimitGb: preset.value }))}
                                                    >
                                                        {preset.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                        <input
                                            id="user-detail-clone-traffic"
                                            type="number"
                                            min="0"
                                            step="0.5"
                                            className="form-input"
                                            value={cloneForm.trafficLimitGb}
                                            onChange={(e) => setCloneForm((prev) => ({ ...prev, trafficLimitGb: e.target.value }))}
                                        />
                                        <div className="text-xs text-muted mt-1">
                                            {locale === 'en-US' ? '0 = unlimited' : '0 表示不限制'}
                                        </div>
                                    </div>
                                    <div className="grid-auto-220">
                                        <div className="form-group">
                                            <label htmlFor="user-detail-clone-expiry" className="form-label">
                                                {copy.labels.expiryTime}
                                            </label>
                                            <input
                                                id="user-detail-clone-expiry"
                                                type="datetime-local"
                                                className="form-input"
                                                value={cloneForm.expiryDate}
                                                onChange={(e) => setCloneForm((prev) => ({ ...prev, expiryDate: e.target.value }))}
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label htmlFor="user-detail-clone-limit-ip" className="form-label">
                                                {copy.labels.limitIp}
                                            </label>
                                            <input
                                                id="user-detail-clone-limit-ip"
                                                type="number"
                                                min="0"
                                                step="1"
                                                className="form-input"
                                                value={cloneForm.limitIp}
                                                onChange={(e) => setCloneForm((prev) => ({ ...prev, limitIp: e.target.value }))}
                                            />
                                        </div>
                                    </div>
                                </div>
                                <div className="modal-footer">
                                    <button type="button" className="btn btn-secondary" onClick={closeCloneModal} disabled={cloneSubmitting}>
                                        {t('comp.common.cancel')}
                                    </button>
                                    <button type="submit" className="btn btn-primary" disabled={cloneSubmitting || !cloneForm.serverId || !cloneForm.inboundId}>
                                        {cloneSubmitting ? <span className="spinner" /> : (locale === 'en-US' ? 'Confirm' : '确定')}
                                    </button>
                                </div>
                            </form>
                        )}
                    </div>
                </ModalShell>
            )}

            {canManageThisUser && quotaModalTarget && (
                <ModalShell isOpen={Boolean(quotaModalTarget)} onClose={closeQuotaModal}>
                    <div className="modal modal-md">
                        <div className="modal-header">
                            <h3 className="modal-title">
                                {locale === 'en-US' ? 'Node Quota' : '节点限额'}
                            </h3>
                            <button
                                type="button"
                                className="modal-close"
                                onClick={closeQuotaModal}
                                aria-label={t('comp.common.close')}
                                title={t('comp.common.close')}
                            >
                                <HiOutlineXMark />
                            </button>
                        </div>
                        <form
                            onSubmit={(e) => {
                                e.preventDefault();
                                void submitQuotaUpdate('override');
                            }}
                        >
                            <div className="modal-body">
                                <div className="mb-4 p-3 rounded bg-surface-soft border border-stroke-soft text-xs flex flex-col gap-1">
                                    <div>
                                        <span className="text-muted">{copy.labels.server}{locale === 'en-US' ? ': ' : '：'}</span>
                                        <strong>
                                            <CountryFlag
                                                flag={resolveServerFlag(serverById.get(String(quotaModalTarget.serverId || '').trim()) || { name: quotaModalTarget.serverName })}
                                                label={quotaModalTarget.serverName}
                                            />
                                            {quotaModalTarget.serverName}
                                        </strong>
                                    </div>
                                    <div>
                                        <span className="text-muted">{copy.labels.inbound}{locale === 'en-US' ? ': ' : '：'}</span>
                                        <strong>{quotaModalTarget.inboundRemark || quotaModalTarget.inboundId}</strong>
                                        {quotaModalTarget.nodeLabel ? <span className="badge badge-info ml-2">{quotaModalTarget.nodeLabel}</span> : null}
                                    </div>
                                    <div>
                                        <span className="text-muted">{locale === 'en-US' ? 'Client: ' : '客户端名：'}</span>
                                        <code className="font-mono">{quotaModalTarget.email}</code>
                                    </div>
                                </div>
                                <div className="form-group">
                                    <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                                        <label htmlFor="user-detail-quota-traffic" className="form-label mb-0">
                                            {locale === 'en-US' ? 'Traffic Limit (GB)' : '流量限额 (GB)'}
                                        </label>
                                        <div className="flex items-center gap-1 flex-wrap">
                                            {[
                                                { label: copy.labels.unlimited, value: '0' },
                                                { label: '10 GB', value: '10' },
                                                { label: '50 GB', value: '50' },
                                                { label: '100 GB', value: '100' },
                                                { label: '500 GB', value: '500' },
                                            ].map((preset) => (
                                                <button
                                                    key={preset.value}
                                                    type="button"
                                                    className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5"
                                                    onClick={() => setQuotaForm((prev) => ({ ...prev, trafficLimitGb: preset.value }))}
                                                >
                                                    {preset.label}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                    <input
                                        id="user-detail-quota-traffic"
                                        type="number"
                                        min="0"
                                        step="0.5"
                                        className="form-input"
                                        value={quotaForm.trafficLimitGb}
                                        onChange={(e) => setQuotaForm((prev) => ({ ...prev, trafficLimitGb: e.target.value }))}
                                    />
                                </div>
                                <div className="grid-auto-220">
                                    <div className="form-group">
                                        <label htmlFor="user-detail-quota-expiry" className="form-label">
                                            {copy.labels.expiryTime}
                                        </label>
                                        <input
                                            id="user-detail-quota-expiry"
                                            type="datetime-local"
                                            className="form-input"
                                            value={quotaForm.expiryDate}
                                            onChange={(e) => setQuotaForm((prev) => ({ ...prev, expiryDate: e.target.value }))}
                                        />
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="user-detail-quota-limit-ip" className="form-label">
                                            {copy.labels.limitIp}
                                        </label>
                                        <input
                                            id="user-detail-quota-limit-ip"
                                            type="number"
                                            min="0"
                                            step="1"
                                            className="form-input"
                                            value={quotaForm.limitIp}
                                            onChange={(e) => setQuotaForm((prev) => ({ ...prev, limitIp: e.target.value }))}
                                        />
                                    </div>
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button
                                    type="button"
                                    className="btn btn-ghost btn-sm mr-auto"
                                    onClick={() => void submitQuotaUpdate('follow_policy')}
                                    disabled={quotaSaving}
                                >
                                    {locale === 'en-US' ? 'Follow Policy' : '跟随策略'}
                                </button>
                                <button type="button" className="btn btn-secondary" onClick={closeQuotaModal} disabled={quotaSaving}>
                                    {t('comp.common.cancel')}
                                </button>
                                <button type="submit" className="btn btn-primary" disabled={quotaSaving}>
                                    {quotaSaving ? <span className="spinner" /> : (locale === 'en-US' ? 'Save' : '保存')}
                                </button>
                            </div>
                        </form>
                    </div>
                </ModalShell>
            )}

            {canManageThisUser && migrateModalTarget && (
                <ModalShell isOpen={Boolean(migrateModalTarget)} onClose={() => { if (!migrateSubmitting) { setMigrateModalTarget(null); setMigrateResult(null); } }}>
                    <div className="modal modal-md">
                        <div className="modal-header">
                            <h3 className="modal-title">
                                {locale === 'en-US' ? 'Safe Cross-Node Migration' : '跨节点安全迁移'}
                            </h3>
                            <button
                                type="button"
                                className="modal-close"
                                onClick={() => { setMigrateModalTarget(null); setMigrateResult(null); }}
                                disabled={migrateSubmitting}
                                aria-label={t('comp.common.close')}
                                title={t('comp.common.close')}
                            >
                                <HiOutlineXMark />
                            </button>
                        </div>
                        {migrateResult ? (
                            <div className="modal-body">
                                <div className="p-3 rounded bg-surface-soft border border-stroke-soft text-sm flex flex-col gap-2">
                                    <div className="font-semibold text-success">
                                        {locale === 'en-US' ? 'Migration verified & completed' : '目标节点校验通过，迁移完成'}
                                    </div>
                                    <div className="text-xs text-muted">
                                        {locale === 'en-US' ? 'Source:' : '源节点：'} {migrateResult.source?.serverName} ({migrateResult.source?.actionApplied})
                                    </div>
                                    <div className="text-xs text-muted">
                                        {locale === 'en-US' ? 'Target:' : '目标节点：'} {migrateResult.target?.serverName} · <code>{migrateResult.target?.clientEmail}</code>
                                    </div>
                                    {migrateResult.source?.actionError && (
                                        <div className="text-xs text-warning">{migrateResult.source.actionError}</div>
                                    )}
                                </div>
                                <div className="modal-footer px-0 pb-0 mt-4">
                                    <button type="button" className="btn btn-primary" onClick={() => { setMigrateModalTarget(null); setMigrateResult(null); }}>
                                        {locale === 'en-US' ? 'Done' : '完成'}
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <form onSubmit={submitMigrateClient}>
                                <div className="modal-body">
                                    <div className="mb-3 p-3 rounded bg-surface-soft border border-stroke-soft text-xs">
                                        <div><strong>{locale === 'en-US' ? 'Source:' : '源客户端：'}</strong> {migrateModalTarget.serverName} / {migrateModalTarget.inboundRemark || migrateModalTarget.inboundId} (<code>{migrateModalTarget.email}</code>)</div>
                                        <div className="text-muted mt-1">
                                            {locale === 'en-US'
                                                ? 'Creates & verifies the client on the target node FIRST before modifying the source node.'
                                                : '将先在目标节点创建并回读校验成功后，再按所选动作处理源节点；目标失败时源节点零变动。'}
                                        </div>
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="user-detail-migrate-server" className="form-label">{locale === 'en-US' ? 'Target Server' : '目标服务器'} *</label>
                                        <select
                                            id="user-detail-migrate-server"
                                            className="form-select"
                                            value={migrateForm.targetServerId}
                                            onChange={(e) => void handleMigrateServerChange(e.target.value)}
                                            required
                                        >
                                            <option value="">{locale === 'en-US' ? 'Select target server' : '请选择目标服务器'}</option>
                                            {servers.map((srv: any) => (
                                                <option key={srv.id} value={srv.id}>{formatOptionWithFlag(srv.name, srv)}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="user-detail-migrate-inbound" className="form-label">{locale === 'en-US' ? 'Target Inbound' : '目标入站'} *</label>
                                        <select
                                            id="user-detail-migrate-inbound"
                                            className="form-select"
                                            value={migrateForm.targetInboundId}
                                            onChange={(e) => setMigrateForm((prev) => ({ ...prev, targetInboundId: e.target.value }))}
                                            disabled={!migrateForm.targetServerId || cloneLoadingInbounds}
                                            required
                                        >
                                            <option value="">{locale === 'en-US' ? 'Select target inbound' : '请选择目标入站'}</option>
                                            {(serverInboundsByServerId[migrateForm.targetServerId] || []).map((ib: any) => (
                                                <option key={String(ib.id)} value={String(ib.id)}>
                                                    {`${ib.remark || ib.protocol} (${String(ib.protocol || '').toUpperCase()}:${ib.port})`}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="user-detail-migrate-source-action" className="form-label">{locale === 'en-US' ? 'After Target Verified' : '目标校验成功后源节点处理'}</label>
                                        <select
                                            id="user-detail-migrate-source-action"
                                            className="form-select"
                                            value={migrateForm.sourceAction}
                                            onChange={(e) => setMigrateForm((prev) => ({ ...prev, sourceAction: e.target.value as 'keep' | 'disable' | 'delete' }))}
                                        >
                                            <option value="disable">{locale === 'en-US' ? 'Disable source client (Recommended)' : '停用源节点客户端（推荐）'}</option>
                                            <option value="keep">{locale === 'en-US' ? 'Keep source client active' : '保留源节点客户端不变'}</option>
                                            <option value="delete">{locale === 'en-US' ? 'Delete source client' : '删除源节点客户端'}</option>
                                        </select>
                                    </div>
                                    <div className="flex flex-col gap-2">
                                        <label className="flex items-center gap-2 text-sm">
                                            <input
                                                type="checkbox"
                                                checked={migrateForm.preserveRemainingQuota}
                                                onChange={(e) => setMigrateForm((prev) => ({ ...prev, preserveRemainingQuota: e.target.checked }))}
                                            />
                                            <span>{locale === 'en-US' ? 'Carry over remaining quota (deduct source used bytes)' : '继承剩余配额（自动扣除源节点已用流量）'}</span>
                                        </label>
                                        <label className="flex items-center gap-2 text-sm">
                                            <input
                                                type="checkbox"
                                                checked={migrateForm.rotateCredentials}
                                                onChange={(e) => setMigrateForm((prev) => ({ ...prev, rotateCredentials: e.target.checked }))}
                                            />
                                            <span>{locale === 'en-US' ? 'Rotate UUID/password (default preserves existing credentials)' : '同时轮换 UUID / 密码（默认沿用原凭据）'}</span>
                                        </label>
                                    </div>
                                </div>
                                <div className="modal-footer">
                                    <button type="button" className="btn btn-secondary" onClick={() => setMigrateModalTarget(null)} disabled={migrateSubmitting}>
                                        {t('comp.common.cancel')}
                                    </button>
                                    <button type="submit" className="btn btn-primary" disabled={migrateSubmitting || !migrateForm.targetServerId || !migrateForm.targetInboundId}>
                                        {migrateSubmitting ? <span className="spinner" /> : (locale === 'en-US' ? 'Start Migration' : '开始迁移')}
                                    </button>
                                </div>
                            </form>
                        )}
                    </div>
                </ModalShell>
            )}

            {canManageThisUser && inlineEditOpen && (
                <ModalShell isOpen={inlineEditOpen} onClose={() => { if (!inlineEditSaving) setInlineEditOpen(false); }}>
                    <div className="modal modal-md">
                        <div className="modal-header">
                            <h3 className="modal-title">{locale === 'en-US' ? 'Edit User Profile' : '编辑用户资料'}</h3>
                            <button
                                type="button"
                                className="modal-close"
                                onClick={() => setInlineEditOpen(false)}
                                disabled={inlineEditSaving}
                                aria-label={t('comp.common.close')}
                                title={t('comp.common.close')}
                            >
                                <HiOutlineXMark />
                            </button>
                        </div>
                        <form onSubmit={submitInlineEdit}>
                            <div className="modal-body">
                                <div className="form-group">
                                    <label htmlFor="user-detail-edit-username" className="form-label">{locale === 'en-US' ? 'Username' : '用户名'} *</label>
                                    <input
                                        id="user-detail-edit-username"
                                        className="form-input"
                                        value={inlineEditForm.username}
                                        onChange={(e) => setInlineEditForm((prev) => ({ ...prev, username: e.target.value }))}
                                        required
                                    />
                                </div>
                                <div className="form-group">
                                    <label htmlFor="user-detail-edit-email" className="form-label">{locale === 'en-US' ? 'Login Email' : '登录邮箱'}</label>
                                    <input
                                        id="user-detail-edit-email"
                                        type="email"
                                        className="form-input"
                                        value={inlineEditForm.email}
                                        onChange={(e) => setInlineEditForm((prev) => ({ ...prev, email: e.target.value }))}
                                    />
                                </div>
                                <div className="form-group">
                                    <label htmlFor="user-detail-edit-sub-email" className="form-label">{copy.labels.subscriptionEmail}</label>
                                    <input
                                        id="user-detail-edit-sub-email"
                                        type="email"
                                        className="form-input"
                                        value={inlineEditForm.subscriptionEmail}
                                        onChange={(e) => setInlineEditForm((prev) => ({ ...prev, subscriptionEmail: e.target.value }))}
                                    />
                                </div>
                                <div className="form-group mb-0">
                                    <label htmlFor="user-detail-edit-group" className="form-label">{locale === 'en-US' ? 'User Group' : '所属用户分组'}</label>
                                    <select
                                        id="user-detail-edit-group"
                                        className="form-select"
                                        value={inlineEditForm.groupId}
                                        onChange={(e) => setInlineEditForm((prev) => ({ ...prev, groupId: e.target.value }))}
                                    >
                                        <option value="">{locale === 'en-US' ? 'No group (individual policy)' : '未分组（使用个人策略）'}</option>
                                        {inlineEditGroups.map((grp: any) => (
                                            <option key={grp.id} value={grp.id}>{grp.name}</option>
                                        ))}
                                    </select>
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button
                                    type="button"
                                    className="btn btn-ghost btn-sm mr-auto"
                                    onClick={() => {
                                        setInlineEditOpen(false);
                                        navigate(`/clients?edit=${encodeURIComponent(user.id)}`);
                                    }}
                                >
                                    {locale === 'en-US' ? 'Full Policy Editor' : '完整策略编辑'}
                                </button>
                                <button type="button" className="btn btn-secondary" onClick={() => setInlineEditOpen(false)} disabled={inlineEditSaving}>
                                    {t('comp.common.cancel')}
                                </button>
                                <button type="submit" className="btn btn-primary" disabled={inlineEditSaving}>
                                    {inlineEditSaving ? <span className="spinner" /> : (locale === 'en-US' ? 'Save' : '保存')}
                                </button>
                            </div>
                        </form>
                    </div>
                </ModalShell>
            )}

            <BatchResultModal
                isOpen={!!batchResultData}
                onClose={() => setBatchResultData(null)}
                title={batchResultTitle}
                data={batchResultData}
            />

            <ClientIpModal
                isOpen={clientIpModal.open}
                title={clientIpModal.title}
                subtitle={clientIpModal.subtitle}
                loading={clientIpModal.loading}
                clearing={clientIpModal.clearing}
                items={clientIpModal.items}
                error={clientIpModal.error}
                onClose={closeClientIpModal}
                onRefresh={() => loadClientIps({
                    serverId: clientIpModal.serverId,
                    serverName: clientIpModal.serverName,
                    email: clientIpModal.email,
                    inboundRemark: '',
                    inboundId: '',
                }, { preserveOpen: true })}
                onClear={!canMutate || clientIpSupportByServer[clientIpModal.serverId]?.supported === false ? undefined : clearClientIps}
                extra={clientIpModal.serverId && clientIpModal.email && !isSuiServer(servers.find((item) => String(item?.id) === String(clientIpModal.serverId))) ? (
                    <ClientHwidSection key={`${clientIpModal.serverId}:${clientIpModal.email}`} serverId={clientIpModal.serverId} email={clientIpModal.email} />
                ) : null}
            />
        </>
    );
}
