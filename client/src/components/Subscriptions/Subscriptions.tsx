import React, { Suspense, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
    HiOutlineArrowPath,
    HiOutlineBolt,
    HiOutlineCodeBracket,
    HiOutlineExclamationTriangle,
    HiOutlineLink,
    HiOutlineQrCode,
    HiOutlineSignal,
    HiOutlineXMark,
} from 'react-icons/hi2';
import ExpandableQRCode from '../UI/ExpandableQRCode';
import toast from 'react-hot-toast';
import api from '../../api/client';
import { useConfirm } from '../../contexts/ConfirmContext';
import { formatBytes, formatDateOnly, getErrorMessage } from '../../utils/format';
import { formatOptionWithFlag } from '../../utils/accessGeo';
import { buildSubscriptionProfileBundle, findSubscriptionProfile } from '../../utils/subscriptionProfiles';
import Header from '../Layout/Header';
import { useServer } from '../../contexts/ServerContext';
import { useAuth } from '../../contexts/AuthContext';
import { useI18n } from '../../contexts/LanguageContext';
import { canMutateOperations, isAdminRole, isStaffRole } from '../../utils/permissions';
import useMediaQuery from '../../hooks/useMediaQuery';
import ListToolbar from '../UI/ListToolbar';
import SectionHeader from '../UI/SectionHeader';
import EmptyState from '../UI/EmptyState';
import ModalShell from '../UI/ModalShell';
import CopyFeedbackButton from '../UI/CopyFeedbackButton';
import { readSessionSnapshot, writeSessionSnapshot } from '../../utils/sessionSnapshot';
import { handleRovingTabKeyDown } from '../../utils/rovingTabs';
import { lazyWithRetry } from '../../utils/lazyWithRetry';

const SubscriptionRuleTemplatesPanel = lazyWithRetry(
    () => import('./SubscriptionRuleTemplatesPanel'),
    'SubscriptionRuleTemplatesPanel'
);
const SubscriptionFailoverPanel = lazyWithRetry(
    () => import('./SubscriptionFailoverPanel'),
    'SubscriptionFailoverPanel'
);

const SUBSCRIPTIONS_SNAPSHOT_KEY = 'subscriptions_center_bootstrap_v1';
const SUBSCRIPTIONS_SNAPSHOT_TTL_MS = 2 * 60_000;

function readSubscriptionsSnapshot() {
    const snapshot = readSessionSnapshot(SUBSCRIPTIONS_SNAPSHOT_KEY, {
        maxAgeMs: SUBSCRIPTIONS_SNAPSHOT_TTL_MS,
        fallback: null,
    });
    if (!snapshot || typeof snapshot !== 'object') return null;

    return {
        users: Array.isArray(snapshot?.users) ? snapshot.users : [],
        usersAccessDenied: snapshot?.usersAccessDenied === true,
        selectedEmail: String(snapshot?.selectedEmail || '').trim(),
        selectedServerId: String(snapshot?.selectedServerId || '').trim() || 'all',
        profileKey: String(snapshot?.profileKey || '').trim(),
        subscriptionEmail: String(snapshot?.subscriptionEmail || '').trim(),
        subscriptionServerId: String(snapshot?.subscriptionServerId || '').trim(),
        subscriptionPayload: snapshot?.subscriptionPayload && typeof snapshot.subscriptionPayload === 'object'
            ? snapshot.subscriptionPayload
            : null,
    };
}

function normalizeInactiveReason(reason, locale = 'zh-CN') {
    const text = String(reason || '').trim().toLowerCase();
    if (locale === 'en-US') {
        if (!text) return 'Available';
        if (text === 'expired' || text === 'subscription_expired' || text === 'all-expired-or-disabled') return 'All nodes have expired or are disabled';
        if (text === 'depleted' || text === 'traffic_depleted') return 'Traffic quota depleted';
        if (text === 'disabled' || text === 'user_disabled') return 'Account is disabled';
        if (text === 'blocked-by-policy') return 'Blocked by subscription policy';
        if (text === 'user-not-found') return 'User not found';
        if (text === 'no-links-found') return 'No usable node links were generated';
        return reason;
    }
    if (!text) return '可用';
    if (text === 'expired' || text === 'subscription_expired' || text === 'all-expired-or-disabled') return '全部节点已过期或禁用';
    if (text === 'depleted' || text === 'traffic_depleted') return '流量配额已耗尽';
    if (text === 'disabled' || text === 'user_disabled') return '用户已被停用';
    if (text === 'blocked-by-policy') return '被订阅权限策略限制';
    if (text === 'user-not-found') return '未找到该用户';
    if (text === 'no-links-found') return '未生成可用节点链接';
    return reason;
}


function appendRoutingPolicy(url, policy) {
    if (!url || typeof url !== 'string') return url;
    const selection = String(policy || '').trim();
    if (!selection || selection === 'rules') return url;
    try {
        const parsed = new URL(url, window.location.origin);
        if (selection.startsWith('template:')) {
            const templateId = selection.slice('template:'.length).trim();
            if (!templateId) return url;
            parsed.searchParams.delete('policy');
            parsed.searchParams.set('template', templateId);
        } else {
            parsed.searchParams.delete('template');
            parsed.searchParams.set('policy', selection);
        }
        return /^https?:\/\//i.test(url) ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
        if (selection.startsWith('template:')) {
            const templateId = encodeURIComponent(selection.slice('template:'.length).trim());
            if (!templateId) return url;
            const cleaned = url.replace(/([?&])(policy|template)=[^&]*/g, '$1').replace(/[?&]&+/g, '?').replace(/[?&]$/, '');
            return cleaned.includes('?') ? `${cleaned}&template=${templateId}` : `${cleaned}?template=${templateId}`;
        }
        if (url.includes('policy=')) return url.replace(/policy=[^&]*/, `policy=${encodeURIComponent(selection)}`);
        return url.includes('?') ? `${url}&policy=${encodeURIComponent(selection)}` : `${url}?policy=${encodeURIComponent(selection)}`;
    }
}

function compactSubscriptionUrl(url) {
    const value = String(url || '').trim();
    if (value.length <= 34) return value;
    try {
        const parsed = new URL(value);
        const token = parsed.pathname.split('/').filter(Boolean).pop() || '';
        const tokenLabel = token.length > 8 ? `${token.slice(0, 4)}...${token.slice(-4)}` : token;
        return `${parsed.origin}/.../${tokenLabel}`;
    } catch {
        return `${value.slice(0, 18)}...${value.slice(-10)}`;
    }
}

function clampProgress(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.min(100, numeric));
}

function pickProgressTone(progress, { inverse = false } = {}) {
    if (!inverse) {
        if (progress >= 95) return 'danger';
        if (progress >= 80) return 'warning';
        return 'info';
    }
    if (progress <= 5) return 'danger';
    if (progress <= 20) return 'warning';
    return 'success';
}

function buildExpiryProgress(expiryTime, locale = 'zh-CN') {
    const timestamp = Number(expiryTime || 0);
    if (!(timestamp > 0)) {
        // Permanent: nothing is running down, so there is no bar to draw.
        return {
            progress: 0,
            tone: 'success',
            meta: '',
            bounded: false,
        };
    }

    const remainingMs = timestamp - Date.now();
    if (remainingMs <= 0) {
        const expiredLabel = locale === 'en-US' ? 'Expired' : '已到期';
        return {
            progress: 0,
            tone: 'danger',
            meta: expiredLabel,
            bounded: false,
        };
    }

    const remainingDays = Math.max(1, Math.ceil(remainingMs / 86400000));
    const remainingLabel = locale === 'en-US' ? `${remainingDays}d` : `${remainingDays} 天`;
    return {
        progress: clampProgress((remainingDays / 30) * 100),
        tone: remainingDays <= 3 ? 'danger' : remainingDays <= 7 ? 'warning' : 'success',
        meta: remainingLabel,
        bounded: true,
    };
}

interface SubscriptionMeterItem {
    key: string;
    label: string;
    value: string;
    meta: string;
    progress: number;
    tone: string;
    /** False when there is no limit (unlimited traffic, permanent account), so no bar is drawn. */
    bounded: boolean;
}

// Usage figures: label, value, and a thin bar only when there is a real limit to measure against.
function SubscriptionMeterStrip({ items, label }: { items: SubscriptionMeterItem[]; label: string }) {
    return (
        <div className="subscription-user-meter-strip" role="group" aria-label={label}>
            {items.map((item) => (
                <div key={item.key} className={`subscription-user-meter-pill subscription-user-meter-pill--${item.tone}`}>
                    <div className="subscription-user-meter-header">
                        <span className="subscription-user-meter-label">{item.label}</span>
                        {item.meta ? <span className="subscription-user-meter-meta">{item.meta}</span> : null}
                    </div>
                    <span className="subscription-user-meter-value">{item.value}</span>
                    {item.bounded ? (
                        <div className="subscription-user-meter-track" aria-hidden="true">
                            <div
                                className={`subscription-user-meter-bar subscription-user-meter-bar--${item.tone}`}
                                style={{ width: item.progress > 0 ? `${Math.max(4, Math.min(100, item.progress))}%` : '0%' }}
                            />
                        </div>
                    ) : null}
                </div>
            ))}
        </div>
    );
}

function getSubscriptionCopy(locale = 'zh-CN', { userCount = 0, nodeCount = 0 } = {}) {
    if (locale === 'en-US') {
        return {
            allNodes: 'All Nodes',
            adminRole: 'Admin',
            userEmail: 'User Email',
            scope: 'Scope',
            manageUsers: 'User Management',
            refreshUsers: 'Refresh Users',
            reload: 'Reload',
            listDenied: 'Your role cannot view the full user list. Enter the email manually.',
            listLoaded: `Loaded ${userCount} users. Search or pick one directly.`,
            loadingAddress: 'Loading subscription address',
            noAssignedLink: 'No subscription link has been assigned yet',
            inputEmailHint: 'Enter an email to load the subscription address',
            userTitle: 'Your Subscription',
            adminTitle: 'Subscription Address & Import',
            userSubtitle: 'Select a config format and import it into your client.',
            adminSubtitle: 'Select a config format to copy the URL or scan the QR code.',
            available: 'Subscription Ready',
            quotaExhausted: 'Quota Exhausted',
            unavailable: 'Subscription Unavailable',
            nodeCount: `${nodeCount} nodes`,
            currentProfileFallback: 'Choose a config',
            currentType: 'Current Config',
            copyAddress: 'Copy Address',
            scanImport: 'Scan to Import',
            noQr: 'No QR code is available for this format.',
            noQuickImport: 'Direct import is not supported for this format. Copy the address instead.',
            resetLink: 'Reset Subscription Link',
            copiedAddress: '{label} subscription address copied',
            selectedNode: 'Node {id}',
            currentNode: 'Current node ({id})',
            resetDetailsTarget: 'Target Email',
            resetDetailsScope: 'Scope',
            resetDetailsAccount: 'Subscription account',
            userStepKicker: 'Steps',
            userStepTitle: 'Choose config',
            userStepText: 'Select the format supported by your client.',
            copyOrScanTitle: 'Copy or import',
            copyOrScanText: 'Copy the URL, scan the QR code, or import directly.',
            resetRiskTitle: 'Reset only if leaked',
            resetRiskText: 'The old link stops working immediately.',
            heroTitle: 'Import your subscription',
            heroText: 'Select a config format, then copy, scan, or import.',
            manualImportHint: 'If direct import is unavailable, copy the URL below into your client.',
            adminConverterHint: 'Admin note: dedicated subscriptions currently use an external converter',
            goSettings: 'Change in Settings',
            qrAriaLabel: 'Subscription QR code · {label}',
            quickImportHint: 'Click to import directly in supported clients.',
            adminQuickImportHint: 'Direct import actions for the current format.',
            moreImports: 'More imports',
            qrHint: 'Scan with a supported client.',
            guideTitle: 'Import Guide',
            guideSubtitle: 'Follow these steps to import.',
            guideStep1Title: 'Choose a config',
            guideStep1Text: 'Install a client for your device and pick the matching format.',
            guideStep2Title: 'Copy or import',
            guideStep2Text: 'Use direct import when available, or copy the URL above and paste it into your client.',
            summaryTitle: 'Status',
            summarySubtitle: 'Subscription status and node overview',
            summaryUser: 'Current User',
            summaryStatus: 'Subscription Status',
            summaryStatusReady: 'Ready to import',
            summaryStatusBlocked: 'Unavailable',
            summaryNodes: 'Available Nodes',
            summaryMatched: 'Matched {active}/{raw}',
            summaryScope: 'Current Scope',
            summaryFilters: 'Expired {expired} / Disabled {disabled} / Policy {policy}',
            usedTraffic: 'Used Traffic',
            availableTraffic: 'Available Traffic',
            expiryTime: 'Expiry Time',
            unlimited: 'Unlimited',
            permanent: 'Permanent',
        };
    }

    return {
        allNodes: '全部节点',
        adminRole: '管理员',
        userEmail: '用户邮箱',
        scope: '订阅范围',
        manageUsers: '用户管理',
        refreshUsers: '刷新用户列表',
        reload: '重新加载',
        listDenied: '当前角色无全量用户列表权限，请手动输入邮箱',
        listLoaded: `已加载 ${userCount} 个用户，可直接搜索或选择`,
        loadingAddress: '正在加载订阅地址',
        noAssignedLink: '管理员尚未为当前账号分配订阅链接',
        inputEmailHint: '输入邮箱后会自动加载订阅地址',
        userTitle: '你的订阅地址',
        adminTitle: '订阅地址与导入',
        userSubtitle: '选择配置格式并导入客户端',
        adminSubtitle: '选择配置格式，复制地址或扫码导入',
        available: '订阅可用',
        quotaExhausted: '流量已耗尽',
        unavailable: '订阅不可用',
        nodeCount: `${nodeCount} 个节点`,
        currentProfileFallback: '请选择订阅类型',
        currentType: '当前配置文件',
        copyAddress: '复制地址',
        scanImport: '扫码导入',
        noQr: '当前格式暂无二维码',
        noQuickImport: '当前格式不支持直接拉起客户端，请复制地址导入。',
        resetLink: '重置订阅链接',
        copiedAddress: '{label} 订阅地址已复制',
        selectedNode: '节点 {id}',
        currentNode: '当前节点 ({id})',
        resetDetailsTarget: '目标邮箱',
        resetDetailsScope: '范围',
        resetDetailsAccount: '订阅账号',
        userStepKicker: '步骤',
        userStepTitle: '选择配置文件',
        userStepText: '选择客户端支持的格式。',
        copyOrScanTitle: '复制或导入',
        copyOrScanText: '复制地址、扫码或快捷导入。',
        resetRiskTitle: '地址泄露时再重置',
        resetRiskText: '重置后旧地址立即失效。',
        heroTitle: '导入你的订阅',
        heroText: '选择配置格式后复制、扫码或快捷导入。',
        manualImportHint: '无法直接拉起客户端时，复制下方地址手动导入。',
        adminConverterHint: '管理提示：专用订阅当前走外部转换器',
        goSettings: '前往系统设置',
        qrAriaLabel: '订阅二维码 · {label}',
        quickImportHint: '支持的客户端可直接点击导入。',
        adminQuickImportHint: '当前格式的快捷导入入口。',
        moreImports: '更多导入',
        qrHint: '使用支持的客户端扫码导入。',
        guideTitle: '导入说明',
        guideSubtitle: '按步骤完成客户端导入',
        guideStep1Title: '选择配置文件',
        guideStep1Text: '根据设备选择客户端和对应的配置格式。',
        guideStep2Title: '复制地址并导入',
        guideStep2Text: '支持快捷导入时直接点击导入，否则复制地址粘贴到客户端。',
        summaryTitle: '状态',
        summarySubtitle: '订阅状态与节点概览',
        summaryUser: '当前用户',
        summaryStatus: '订阅状态',
        summaryStatusReady: '可正常导入',
        summaryStatusBlocked: '暂不可用',
        summaryNodes: '可用节点',
        summaryMatched: '已匹配 {active}/{raw}',
        summaryScope: '查看范围',
        summaryFilters: '过期 {expired} / 禁用 {disabled} / 限制 {policy}',
        usedTraffic: '已用流量',
        availableTraffic: '可用流量',
        expiryTime: '到期时间',
        unlimited: '不限',
        permanent: '永久',
    };
}

function normalizeProfileKey(profileKey) {
    return String(profileKey || '').trim() === 'mihomo' ? 'clash' : String(profileKey || '').trim();
}

function getUserFacingProfileLabel(profile) {
    if (String(profile?.key || '').trim() !== 'v2rayn') {
        return String(profile?.label || '').trim();
    }
    return 'v2rayN / Shadowrocket';
}

function rewriteImportSchemeUrl(href, policy) {
    if (!href || !policy || policy === 'rules') return href;
    try {
        const rawHref = String(href);
        if (/^sub:\/\//i.test(rawHref)) {
            const payload = rawHref.slice(6);
            const hashIdx = payload.indexOf('#');
            const encoded = hashIdx >= 0 ? payload.slice(0, hashIdx) : payload;
            const hashPart = hashIdx >= 0 ? payload.slice(hashIdx) : '';
            const normalizedB64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
            const padded = normalizedB64.padEnd(Math.ceil(normalizedB64.length / 4) * 4, '=');
            const decoded = window.atob(padded);
            if (/^https?:\/\//i.test(decoded)) {
                const updatedInner = appendRoutingPolicy(decoded, policy);
                const reencoded = window.btoa(updatedInner).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                return `sub://${reencoded}${hashPart}`;
            }
            return rawHref;
        }
        const match = rawHref.match(/^([a-z0-9+-]+:\/\/[^?]*\?)(.*)$/i);
        if (!match) return href;
        const prefix = match[1];
        const rest = match[2];
        const hashIdx = rest.indexOf('#');
        const queryPart = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
        const hashPart = hashIdx >= 0 ? rest.slice(hashIdx) : '';
        const params = new URLSearchParams(queryPart);
        const innerUrl = params.get('url');
        if (!innerUrl) return href;
        params.set('url', appendRoutingPolicy(innerUrl, policy));
        return `${prefix}${params.toString()}${hashPart}`;
    } catch {
        return href;
    }
}

function buildSelectedImportActions(bundle, profileKey, locale = 'zh-CN', routingPolicy = 'rules') {
    const normalizedProfileKey = normalizeProfileKey(profileKey);
    const importActions = Array.isArray(bundle?.importActions) ? bundle.importActions : [];
    const pushLink = (items, href, label) => {
        if (!String(href || '').trim() || !String(label || '').trim()) return;
        items.push({ href: rewriteImportSchemeUrl(href, routingPolicy), label });
    };

    if (normalizedProfileKey === 'v2rayn') {
        const items = [];
        const shadowrocket = importActions.find((item) => item.key === 'shadowrocket');
        const v2rayng = importActions.find((item) => item.key === 'v2rayng');
        const happ = importActions.find((item) => item.key === 'happ');
        pushLink(items, shadowrocket?.href, locale === 'en-US' ? `Import to ${shadowrocket?.label || 'Shadowrocket'}` : `导入到 ${shadowrocket?.label || 'Shadowrocket'}`);
        pushLink(items, v2rayng?.href, locale === 'en-US' ? `Import to ${v2rayng?.label || 'v2rayNG'}` : `导入到 ${v2rayng?.label || 'v2rayNG'}`);
        pushLink(items, happ?.href, locale === 'en-US' ? `Import to ${happ?.label || 'Happ'}` : `导入到 ${happ?.label || 'Happ'}`);
        return items;
    }

    if (normalizedProfileKey === 'happ') {
        const happ = importActions.find((item) => item.key === 'happ');
        return happ?.href ? [{ href: rewriteImportSchemeUrl(happ.href, routingPolicy), label: locale === 'en-US' ? 'Import to Happ' : '导入到 Happ' }] : [];
    }

    if (normalizedProfileKey === 'clash') {
        const clashFamily = importActions.find((item) => item.key === 'clash-family');
        const items = [];
        (Array.isArray(clashFamily?.actions) ? clashFamily.actions : []).forEach((action) => {
            pushLink(items, action.href, locale === 'en-US' ? `Import to ${action.label}` : `导入到 ${action.label}`);
        });
        return items;
    }

    if (normalizedProfileKey === 'surge') {
        const items = [];
        const surge = importActions.find((item) => item.key === 'surge');
        const loon = importActions.find((item) => item.key === 'loon');
        pushLink(items, surge?.href, locale === 'en-US' ? `Import to ${surge?.label || 'Surge'}` : `导入到 ${surge?.label || 'Surge'}`);
        pushLink(items, loon?.href, locale === 'en-US' ? `Import to ${loon?.label || 'Loon'}` : `导入到 ${loon?.label || 'Loon'}`);
        return items;
    }

    if (normalizedProfileKey === 'singbox') {
        const items = [];
        const singbox = importActions.find((item) => item.key === 'singbox');
        const hiddify = importActions.find((item) => item.key === 'hiddify');
        const karing = importActions.find((item) => item.key === 'karing');
        pushLink(items, singbox?.href, locale === 'en-US' ? `Import to ${singbox?.label || 'sing-box'}` : `导入到 ${singbox?.label || 'sing-box'}`);
        pushLink(items, hiddify?.href, locale === 'en-US' ? `Import to ${hiddify?.label || 'Hiddify'}` : `导入到 ${hiddify?.label || 'Hiddify'}`);
        pushLink(items, karing?.href, locale === 'en-US' ? `Import to ${karing?.label || 'Karing'}` : `导入到 ${karing?.label || 'Karing'}`);
        return items;
    }

    return [];
}

const BUILTIN_RULE_TEMPLATE_NAMES_EN: Record<string, string> = {
    'smart-routing': 'Smart Split (Regions + AI/Media)',
    global: 'Global Proxy',
    'direct-nodes': 'Direct Nodes (Auto-Select)',
};

function localizeRuleTemplateName(tpl: any, locale = 'zh-CN'): string {
    const id = String(tpl?.id || '').trim();
    const rawName = String(tpl?.name || id).trim();
    if (locale === 'en-US' && id && BUILTIN_RULE_TEMPLATE_NAMES_EN[id]) {
        return BUILTIN_RULE_TEMPLATE_NAMES_EN[id];
    }
    return rawName;
}

function buildSubscriptionResult(payload, { locale = 'zh-CN', resolvedEmail = '', selectedServerId = 'all' } = {}) {
    const bundle = buildSubscriptionProfileBundle(payload, locale);
    const circuitBreakerOpen = payload?.availability?.circuitBreakerOpen === true
        || payload?.availability?.circuitBreakerActive === true;
    const availability = payload?.availability && typeof payload.availability === 'object'
        ? {
            totalNodes: Number(payload.availability.totalNodes || 0),
            availableNodes: Number(payload.availability.availableNodes || 0),
            excludedByMaintenance: Number(payload.availability.excludedByMaintenance || 0),
            excludedByHealth: Number(payload.availability.excludedByHealth || 0),
            excludedByPortProbe: Number(payload.availability.excludedByPortProbe || 0),
            circuitBreakerOpen,
            circuitBreakerActive: circuitBreakerOpen,
        }
        : null;
    const availableRuleTemplates = Array.isArray(payload?.availableRuleTemplates)
        ? payload.availableRuleTemplates
        : [];
    return {
        email: payload.email || resolvedEmail,
        total: Number(payload.total || 0),
        sourceMode: payload.sourceMode || 'unknown',
        mergedUrl: bundle.mergedUrl,
        bundle,
        subscriptionActive: payload.subscriptionActive !== false,
        inactiveReason: normalizeInactiveReason(payload.inactiveReason, locale),
        filteredExpired: Number(payload.filteredExpired || 0),
        filteredDisabled: Number(payload.filteredDisabled || 0),
        filteredByPolicy: Number(payload.filteredByPolicy || 0),
        usedTrafficBytes: Number(payload.usedTrafficBytes || 0),
        trafficLimitBytes: Number(payload.trafficLimitBytes || 0),
        remainingTrafficBytes: Number(payload.remainingTrafficBytes || 0),
        expiryTime: Number(payload.expiryTime || 0),
        trafficResetCycle: String(payload.trafficResetCycle || 'none').trim().toLowerCase() || 'none',
        trafficResetAnchor: String(payload.trafficResetAnchor || 'calendar').trim().toLowerCase() || 'calendar',
        nextResetAt: payload.nextResetAt ? String(payload.nextResetAt) : null,
        nodeHealthList: Array.isArray(payload.nodeHealthList) ? payload.nodeHealthList : [],
        matchedClientsRaw: Number(payload.matchedClientsRaw || 0),
        matchedClientsActive: Number(payload.matchedClientsActive || 0),
        availability,
        activeRuleTemplateId: String(payload?.activeRuleTemplateId || '').trim(),
        availableRuleTemplates,
        scope: selectedServerId && selectedServerId !== 'all' ? 'server' : 'all',
        serverId: selectedServerId && selectedServerId !== 'all' ? selectedServerId : '',
        rawPayload: payload,
    };
}

export default function Subscriptions() {
    const { servers } = useServer();
    const { user } = useAuth();
    const confirmAction = useConfirm();
    const { t, locale } = useI18n();
    const isCompactViewport = useMediaQuery('(max-width: 768px)');
    const [searchParams, setSearchParams] = useSearchParams();
    const isAdmin = isAdminRole(user?.role);
    const isStaff = isStaffRole(user?.role);
    const canResetSubscriptionLink = !isStaff || canMutateOperations(user?.role);
    const isUserOnly = !isStaff;
    const defaultIdentity = useMemo(
        () => String(user?.subscriptionEmail || user?.email || user?.username || '').trim(),
        [user?.subscriptionEmail, user?.email, user?.username]
    );
    const queryEmail = String(searchParams.get('email') || '').trim();
    const queryServerId = String(searchParams.get('serverId') || '').trim();
    const queryWorkspaceTab = String(searchParams.get('tab') || '').trim();
    const resolveWorkspaceTab = (raw: string): 'distribution' | 'templates' | 'failover' => {
        if (isStaff && (raw === 'templates' || raw === 'rules')) return 'templates';
        if (isStaff && raw === 'failover') return 'failover';
        return 'distribution';
    };
    const [activeWorkspaceTab, setActiveWorkspaceTab] = useState<'distribution' | 'templates' | 'failover'>(
        () => resolveWorkspaceTab(queryWorkspaceTab)
    );
    const [templatesDirty, setTemplatesDirty] = useState(false);
    const [previewAsUser, setPreviewAsUser] = useState(false);
    const bootstrapRef = useRef(readSubscriptionsSnapshot());
    const hasHydratedLiveRef = useRef(false);
    const subscriptionRequestIdRef = useRef(0);
    const initialSelectedEmail = queryEmail || (isUserOnly ? defaultIdentity : bootstrapRef.current?.selectedEmail || '');
    const initialSelectedServerId = isStaff ? (queryServerId || bootstrapRef.current?.selectedServerId || 'all') : 'all';
    const initialScopedServerId = initialSelectedServerId !== 'all' ? initialSelectedServerId : '';
    const initialResult = bootstrapRef.current?.subscriptionPayload
        && bootstrapRef.current?.subscriptionEmail === initialSelectedEmail
        && bootstrapRef.current?.subscriptionServerId === initialScopedServerId
        ? buildSubscriptionResult(bootstrapRef.current.subscriptionPayload, {
            locale,
            resolvedEmail: initialSelectedEmail,
            selectedServerId: initialSelectedServerId,
        })
        : null;
    const [users, setUsers] = useState(() => (isStaff ? bootstrapRef.current?.users || [] : []));
    const [usersLoading, setUsersLoading] = useState(false);
    const [usersAccessDenied, setUsersAccessDenied] = useState(() => isStaff ? bootstrapRef.current?.usersAccessDenied === true : false);
    const [selectedEmail, setSelectedEmail] = useState(initialSelectedEmail);
    const [selectedServerId, setSelectedServerId] = useState(initialSelectedServerId);
    const [loading, setLoading] = useState(() => Boolean(initialSelectedEmail) && initialResult == null);
    const [refreshing, setRefreshing] = useState(false);
    const [loadError, setLoadError] = useState('');
    const [result, setResult] = useState(initialResult);
    const [profileKey, setProfileKey] = useState(() => bootstrapRef.current?.profileKey || initialResult?.bundle?.defaultProfileKey || 'v2rayn');
    const [routingPolicy, setRoutingPolicy] = useState('rules');
    const [resetLoading, setResetLoading] = useState(false);
    const [qrModalOpen, setQrModalOpen] = useState(false);
    const ui = useMemo(
        () => getSubscriptionCopy(locale, { userCount: users.length, nodeCount: Number(result?.total || 0) }),
        [locale, users.length, result?.total]
    );

    const normalizedEmail = useMemo(() => String(selectedEmail || '').trim(), [selectedEmail]);
    const deferredEmail = useDeferredValue(normalizedEmail);
    const activeProfile = useMemo(() => {
        const profile = findSubscriptionProfile(result?.bundle, profileKey);
        if (!profile || !profile.url) return profile;
        if (routingPolicy && routingPolicy !== 'rules') {
            return {
                ...profile,
                url: appendRoutingPolicy(profile.url, routingPolicy),
            };
        }
        return profile;
    }, [result, profileKey, routingPolicy]);
    const availableRuleTemplates = useMemo(
        () => (Array.isArray(result?.availableRuleTemplates) ? result.availableRuleTemplates : []),
        [result?.availableRuleTemplates]
    );
    const routingSelectOptions = useMemo(() => {
        if (availableRuleTemplates.length === 0) {
            return [
                { value: 'rules', label: locale === 'en-US' ? 'Rules' : '规则策略' },
                { value: 'global', label: locale === 'en-US' ? 'Global' : '全局代理' },
                { value: 'auto', label: locale === 'en-US' ? 'Auto Select' : '自动优选' },
            ];
        }
        const activeTpl = availableRuleTemplates.find((tpl: any) => tpl.id === result?.activeRuleTemplateId)
            || availableRuleTemplates.find((tpl: any) => tpl.isDefault)
            || availableRuleTemplates[0];
        const activeTplName = activeTpl ? localizeRuleTemplateName(activeTpl, locale) : '';
        const options = [
            {
                value: 'rules',
                label: activeTplName
                    ? (locale === 'en-US' ? `${activeTplName} · Default` : `${activeTplName} · 默认`)
                    : (locale === 'en-US' ? 'Default Rules' : '默认规则模板'),
            },
        ];
        availableRuleTemplates.forEach((tpl: any) => {
            if (activeTpl && tpl.id === activeTpl.id) return;
            options.push({
                value: `template:${tpl.id}`,
                label: localizeRuleTemplateName(tpl, locale),
            });
        });
        const hasDirectNodesOption = availableRuleTemplates.some(
            (tpl: any) => tpl.id === 'direct-nodes' || tpl.basePreset === 'direct-nodes'
        );
        if (!hasDirectNodesOption) {
            options.push({
                value: 'auto',
                label: locale === 'en-US' ? 'Auto Select (URL-Test)' : '自动优选（延迟测速）',
            });
        }
        return options;
    }, [availableRuleTemplates, locale, result?.activeRuleTemplateId]);

    useEffect(() => {
        if (routingSelectOptions.length === 0) return;
        if (!routingSelectOptions.some((opt) => opt.value === routingPolicy)) {
            setRoutingPolicy('rules');
        }
    }, [routingPolicy, routingSelectOptions]);

    const availabilitySummary = result?.availability || null;
    const excludedNodeCount = availabilitySummary
        ? Number(availabilitySummary.excludedByMaintenance || 0) + Number(availabilitySummary.excludedByHealth || 0)
        : 0;
    const excludedPortCount = availabilitySummary
        ? Number(availabilitySummary.excludedByPortProbe || 0)
        : 0;
    const excludedAvailabilityCount = excludedNodeCount + excludedPortCount;
    const availabilityPillText = useMemo(() => {
        if (!availabilitySummary || excludedAvailabilityCount <= 0) return '';
        if (locale === 'en-US') {
            const parts: string[] = [];
            if (excludedNodeCount > 0) parts.push(`${excludedNodeCount} node${excludedNodeCount > 1 ? 's' : ''} hidden`);
            if (excludedPortCount > 0) parts.push(`${excludedPortCount} port${excludedPortCount > 1 ? 's' : ''} excluded`);
            return `${availabilitySummary.availableNodes}/${availabilitySummary.totalNodes} nodes ready · ${parts.join(', ')}`;
        }
        const parts: string[] = [];
        if (excludedNodeCount > 0) parts.push(`${excludedNodeCount} 节点维护/离线`);
        if (excludedPortCount > 0) parts.push(`${excludedPortCount} 端口容灾摘除`);
        return `${availabilitySummary.availableNodes}/${availabilitySummary.totalNodes} 节点在线 · 已屏蔽 ${parts.join(' / ')}`;
    }, [availabilitySummary, excludedAvailabilityCount, excludedNodeCount, excludedPortCount, locale]);
    const activeProfileSupportedClients = useMemo(
        () => (Array.isArray(activeProfile?.supportedClients) ? activeProfile.supportedClients : []),
        [activeProfile]
    );
    const activeProfileSupportedClientsLabel = useMemo(
        () => activeProfile?.supportedClientsLabel || (locale === 'en-US' ? 'Compatible Clients' : '适用软件'),
        [activeProfile, locale]
    );
    const activeProfileLabel = useMemo(
        () => (isUserOnly ? getUserFacingProfileLabel(activeProfile) : String(activeProfile?.label || '').trim()),
        [activeProfile, isUserOnly]
    );
    // Always keep the real, untruncated URL in the input value so users tapping to select/copy
    // on mobile never copy an ellipsis-broken link; visual clipping is handled by CSS text-overflow.
    const activeProfileUrlDisplay = activeProfile?.url || '';
    const shouldShowProfileContext = activeProfileSupportedClients.length > 0;
    const availableProfiles = useMemo(
        () => (Array.isArray(result?.bundle?.availableProfiles) ? result.bundle.availableProfiles : []),
        [result]
    );
    const displayedProfiles = useMemo(
        () => availableProfiles.map((item) => ({
            ...item,
            label: isUserOnly ? getUserFacingProfileLabel(item) : item.label,
        })),
        [availableProfiles, isUserOnly]
    );
    const selectedImportActions = useMemo(
        () => buildSelectedImportActions(result?.bundle, profileKey, locale, routingPolicy),
        [result, profileKey, locale, routingPolicy]
    );
    const primaryImportActions = useMemo(
        () => (isCompactViewport ? selectedImportActions.slice(0, 1) : selectedImportActions),
        [isCompactViewport, selectedImportActions]
    );
    const secondaryImportActions = useMemo(
        () => (isCompactViewport ? selectedImportActions.slice(1) : []),
        [isCompactViewport, selectedImportActions]
    );
    const linkedUserHref = normalizedEmail ? `/clients?q=${encodeURIComponent(normalizedEmail)}` : '';
    const selectedServerDisplayName = useMemo(
        () => servers.find((item) => item.id === selectedServerId)?.name || selectedServerId,
        [servers, selectedServerId]
    );
    const summaryScopeLabel = isStaff && selectedServerId && selectedServerId !== 'all'
        ? ui.selectedNode.replace('{id}', selectedServerDisplayName)
        : ui.allNodes;
    // The user list could not be loaded, so the email has to be typed in.
    const manualInputOnlyLabel = locale === 'en-US' ? 'Manual input only' : '仅支持手动输入';
    const usedTrafficBytes = Number(result?.usedTrafficBytes || 0);
    const trafficLimitBytes = Number(result?.trafficLimitBytes || 0);
    const remainingTrafficBytes = Number(result?.remainingTrafficBytes || 0);
    const usedTrafficLabel = formatBytes(usedTrafficBytes);
    const availableTrafficLabel = trafficLimitBytes > 0
        ? formatBytes(remainingTrafficBytes)
        : ui.unlimited;
    const expiryTimeLabel = Number(result?.expiryTime || 0) > 0
        ? formatDateOnly(Number(result.expiryTime), locale)
        : ui.permanent;
    // Without a quota there is nothing to fill: unlimited meters show the
    // figure alone instead of an empty or misleadingly full bar.
    const hasTrafficLimit = trafficLimitBytes > 0;
    const isQuotaExhausted = Boolean(hasTrafficLimit && remainingTrafficBytes <= 0);
    const subscriptionStatusLabel = !result?.subscriptionActive
        ? ui.unavailable
        : (isQuotaExhausted ? ui.quotaExhausted : ui.available);
    const subscriptionStatusToneClass = !result?.subscriptionActive
        ? 'badge-warning'
        : (isQuotaExhausted ? 'badge-danger' : 'badge-success');
    const usedTrafficProgress = hasTrafficLimit
        ? clampProgress((usedTrafficBytes / trafficLimitBytes) * 100)
        : 0;
    const availableTrafficProgress = hasTrafficLimit
        ? clampProgress((remainingTrafficBytes / trafficLimitBytes) * 100)
        : 0;
    const expiryProgressState = buildExpiryProgress(result?.expiryTime, locale);
    const resetCountdownLabel = useMemo(() => {
        const cycle = String(result?.trafficResetCycle || 'none');
        if (!cycle || cycle === 'none') return '';
        const cycleLabels: Record<string, string> = locale === 'en-US'
            ? { hourly: 'Hourly', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }
            : { hourly: '每小时', daily: '每日', weekly: '每周', monthly: '每月' };
        const cycleName = cycleLabels[cycle] || cycle;
        if (!result?.nextResetAt) return cycleName;
        const diffMs = Math.max(0, Date.parse(result.nextResetAt) - Date.now());
        const diffHours = Math.ceil(diffMs / 3600000);
        const diffDays = Math.floor(diffHours / 24);
        const countdown = diffDays >= 1
            ? (locale === 'en-US' ? `in ${diffDays}d ${diffHours % 24}h` : `${diffDays} 天 ${diffHours % 24} 小时后`)
            : (locale === 'en-US' ? `in ${Math.max(1, diffHours)}h` : `${Math.max(1, diffHours)} 小时后`);
        return `${cycleName} · ${countdown}`;
    }, [locale, result?.nextResetAt, result?.trafficResetCycle]);
    const ruleTemplateApplicable = ['clash', 'mihomo', 'singbox', 'surge'].includes(normalizeProfileKey(profileKey));
    const statusCards: SubscriptionMeterItem[] = [
        {
            key: 'used',
            label: ui.usedTraffic,
            value: usedTrafficLabel,
            meta: hasTrafficLimit ? `${Math.round(usedTrafficProgress)}%` : '',
            progress: usedTrafficProgress,
            tone: hasTrafficLimit ? pickProgressTone(usedTrafficProgress) : 'info',
            bounded: hasTrafficLimit,
        },
        {
            key: 'available',
            label: ui.availableTraffic,
            value: availableTrafficLabel,
            meta: hasTrafficLimit ? `${Math.round(availableTrafficProgress)}%` : '',
            progress: availableTrafficProgress,
            tone: hasTrafficLimit ? pickProgressTone(availableTrafficProgress, { inverse: true }) : 'success',
            bounded: hasTrafficLimit,
        },
        {
            key: 'expiry',
            label: ui.expiryTime,
            value: expiryTimeLabel,
            meta: expiryProgressState.meta,
            progress: expiryProgressState.progress,
            tone: expiryProgressState.tone,
            bounded: expiryProgressState.bounded,
        },
        ...(resetCountdownLabel ? [{
            key: 'reset',
            label: locale === 'en-US' ? 'Traffic Reset' : '流量重置周期',
            value: resetCountdownLabel,
            meta: '',
            progress: 0,
            tone: 'info',
            bounded: false,
        }] : []),
    ];
    const canShowQr = Boolean(activeProfile?.url && result?.subscriptionActive);
    const shouldShowInlineQr = !isCompactViewport;
    const shouldShowUserSummarySideColumn = false;
    const shouldShowSideColumn = !isUserOnly || shouldShowUserSummarySideColumn;
    const tRef = useRef(t);
    tRef.current = t;
    const localeRef = useRef(locale);
    localeRef.current = locale;
    const normalizedEmailRef = useRef(normalizedEmail);
    normalizedEmailRef.current = normalizedEmail;
    const selectedServerIdRef = useRef(selectedServerId);
    selectedServerIdRef.current = selectedServerId;
    const previewAsUserRef = useRef(previewAsUser);
    previewAsUserRef.current = previewAsUser;

    const handleWorkspaceTabChange = async (nextTab: 'distribution' | 'templates' | 'failover') => {
        if (activeWorkspaceTab === 'templates' && nextTab !== 'templates' && templatesDirty) {
            const ok = await confirmAction({
                title: locale === 'en-US' ? 'Unsaved rule template changes' : '规则模板尚未保存',
                message: locale === 'en-US'
                    ? 'The Rule Templates tab has unsaved edits. Switch tabs and discard them?'
                    : '「规则模板」标签页存在未保存的编辑内容，切换页面将丢弃修改，是否继续？',
                confirmText: t('comp.common.discardChanges'),
                tone: 'warning',
            });
            if (!ok) return;
            setTemplatesDirty(false);
        }
        setActiveWorkspaceTab(nextTab);
        const nextParams = new URLSearchParams(searchParams);
        if (nextTab === 'distribution') {
            nextParams.delete('tab');
        } else {
            nextParams.set('tab', nextTab);
        }
        setSearchParams(nextParams, { replace: true });
    };

    const syncFromQuery = () => {
        const emailFromQuery = String(searchParams.get('email') || '').trim();
        const serverIdFromQuery = String(searchParams.get('serverId') || '').trim();
        const profileFromQuery = normalizeProfileKey(searchParams.get('profile') || '');
        const tabFromQuery = String(searchParams.get('tab') || '').trim();
        if (emailFromQuery) setSelectedEmail(emailFromQuery);
        if (isStaff && serverIdFromQuery) setSelectedServerId(serverIdFromQuery);
        if (profileFromQuery) setProfileKey(profileFromQuery);
        if (isStaff && (tabFromQuery === 'templates' || tabFromQuery === 'failover' || tabFromQuery === 'distribution')) {
            setActiveWorkspaceTab(tabFromQuery);
        } else if (!isStaff) {
            setActiveWorkspaceTab('distribution');
        }
    };

    const loadUsers = async (options: any = {}) => {
        if (!isStaff) {
            setUsers([]);
            setUsersAccessDenied(true);
            return;
        }
        const preserveCurrent = options.preserveCurrent === true || (options.preserveCurrent == null && users.length > 0);
        setUsersLoading(true);
        try {
            const res = await api.get('/subscriptions/users');
            const payload = res.data?.obj || {};
            const list = Array.isArray(payload.users) ? payload.users : [];
            hasHydratedLiveRef.current = true;
            setUsers(list);
            setUsersAccessDenied(false);

            if (!normalizedEmailRef.current && list.length > 0 && !searchParams.get('email')) {
                setSelectedEmail(list[0]);
            }

            const warningCount = Array.isArray(payload.warnings) ? payload.warnings.length : 0;
            if (warningCount > 0) {
                toast.error(localeRef.current === 'en-US'
                    ? `${warningCount} node user lists failed to load`
                    : `有 ${warningCount} 个节点用户列表拉取失败`, { id: 'subscriptions-users-warning' });
            }
        } catch (error) {
            if (error.response?.status === 403) {
                hasHydratedLiveRef.current = true;
                setUsers([]);
                setUsersAccessDenied(true);
            } else {
                const msg = getErrorMessage(error, tRef.current('comp.subscriptions.userListFailed'), localeRef.current);
                toast.error(msg, { id: 'subscriptions-users-error' });
                if (!preserveCurrent) {
                    setUsers([]);
                }
            }
        }
        setUsersLoading(false);
    };

    const loadSubscription = async (targetEmail = normalizedEmailRef.current, options: any = {}) => {
        const resolvedEmail = String(targetEmail || '').trim();
        const requestServerId = isStaff
            ? String((options.serverId ?? selectedServerIdRef.current) || '').trim() || 'all'
            : 'all';
        const requestPreviewAsUser = isStaff
            ? Boolean(options.previewAsUser ?? previewAsUserRef.current)
            : false;
        if (!resolvedEmail) {
            subscriptionRequestIdRef.current += 1;
            setResult(null);
            setLoading(false);
            setRefreshing(false);
            return;
        }

        const preserveCurrent = options.preserveCurrent === true;
        const requestId = subscriptionRequestIdRef.current + 1;
        subscriptionRequestIdRef.current = requestId;
        setLoadError('');
        if (!preserveCurrent) {
            setLoading(true);
        } else {
            setRefreshing(true);
        }
        try {
            const query = new URLSearchParams();
            if (isStaff && requestServerId && requestServerId !== 'all') {
                query.append('serverId', requestServerId);
            }
            if (isStaff && requestPreviewAsUser) {
                query.append('previewAsUser', 'true');
            }

            const res = await api.get(`/subscriptions/${encodeURIComponent(resolvedEmail)}${query.toString() ? `?${query.toString()}` : ''}`);
            if (requestId !== subscriptionRequestIdRef.current) return;
            const payload = res.data?.obj || {};
            const nextResult = buildSubscriptionResult(payload, {
                locale: localeRef.current,
                resolvedEmail,
                selectedServerId: requestServerId,
            });
            hasHydratedLiveRef.current = true;
            setLoadError('');
            setResult(nextResult);
            setProfileKey((currentKey) => {
                const availableKeys = Array.isArray(nextResult.bundle?.availableProfiles)
                    ? nextResult.bundle.availableProfiles.map((item) => String(item?.key || '').trim()).filter(Boolean)
                    : [];
                if (currentKey && availableKeys.includes(currentKey)) {
                    return currentKey;
                }
                return nextResult.bundle?.defaultProfileKey || availableKeys[0] || currentKey || 'v2rayn';
            });
        } catch (error) {
            if (requestId !== subscriptionRequestIdRef.current) return;
            const msg = getErrorMessage(error, tRef.current('comp.subscriptions.subLoadFailed'), localeRef.current);
            setLoadError(msg);
            if (!preserveCurrent) {
                setResult(null);
            }
            toast.error(msg);
        } finally {
            if (requestId === subscriptionRequestIdRef.current) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    };

    const syncFromQueryRef = useRef(syncFromQuery);
    syncFromQueryRef.current = syncFromQuery;
    const loadUsersRef = useRef(loadUsers);
    loadUsersRef.current = loadUsers;
    const loadSubscriptionRef = useRef(loadSubscription);
    loadSubscriptionRef.current = loadSubscription;

    useEffect(() => {
        if (searchParams || isStaff) {
            syncFromQueryRef.current();
        }
    }, [searchParams, isStaff]);

    useEffect(() => {
        if (!isStaff) {
            loadUsersRef.current({ preserveCurrent: false });
            return;
        }
        loadUsersRef.current({
            preserveCurrent: bootstrapRef.current != null
                && (bootstrapRef.current.users.length > 0 || bootstrapRef.current.usersAccessDenied === true),
        });
    }, [isStaff]);

    useEffect(() => {
        const handlePageRefresh = (event?: Event) => {
            event?.preventDefault?.();
            loadUsersRef.current({ preserveCurrent: true });
            if (normalizedEmailRef.current) {
                loadSubscriptionRef.current(normalizedEmailRef.current, {
                    preserveCurrent: true,
                    serverId: selectedServerIdRef.current,
                    previewAsUser: previewAsUserRef.current,
                });
            }
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, []);

    useEffect(() => {
        if (!isUserOnly || !defaultIdentity) return;
        if (selectedEmail !== defaultIdentity) {
            setSelectedEmail(defaultIdentity);
        }
    }, [defaultIdentity, isUserOnly, selectedEmail]);

    useEffect(() => {
        const snapshot = readSubscriptionsSnapshot();
        const scopedServerId = selectedServerId && selectedServerId !== 'all' ? selectedServerId : '';
        const canUseSnapshot = !previewAsUser
            && snapshot?.subscriptionPayload
            && snapshot?.subscriptionEmail === deferredEmail
            && snapshot?.subscriptionServerId === scopedServerId;
        if (canUseSnapshot) {
            setResult(buildSubscriptionResult(snapshot.subscriptionPayload, {
                locale: localeRef.current,
                resolvedEmail: deferredEmail,
                selectedServerId,
            }));
            if (snapshot.profileKey) {
                setProfileKey(snapshot.profileKey);
            }
            setLoading(false);
        }
        loadSubscriptionRef.current(deferredEmail, {
            preserveCurrent: canUseSnapshot,
            serverId: selectedServerId,
            previewAsUser,
        });
    }, [deferredEmail, selectedServerId, previewAsUser]);

    useEffect(() => {
        setResult((prev) => {
            if (!prev?.rawPayload) return prev;
            return buildSubscriptionResult(prev.rawPayload, {
                locale,
                resolvedEmail: prev.email || normalizedEmailRef.current,
                selectedServerId: selectedServerIdRef.current,
            });
        });
    }, [locale]);

    useEffect(() => {
        if (!hasHydratedLiveRef.current || previewAsUser) return;
        writeSessionSnapshot(SUBSCRIPTIONS_SNAPSHOT_KEY, {
            users,
            usersAccessDenied,
            selectedEmail,
            selectedServerId,
            profileKey,
            subscriptionEmail: normalizedEmail,
            subscriptionServerId: selectedServerId && selectedServerId !== 'all' ? selectedServerId : '',
            subscriptionPayload: result?.rawPayload || null,
        });
    }, [normalizedEmail, previewAsUser, profileKey, result, selectedEmail, selectedServerId, users, usersAccessDenied]);

    useEffect(() => {
        if (!canShowQr) {
            setQrModalOpen(false);
        }
    }, [canShowQr]);

    const handleResetLink = async () => {
        if (!normalizedEmail || !canResetSubscriptionLink) return;
        const scopeLabel = isStaff && selectedServerId && selectedServerId !== 'all'
            ? ui.currentNode.replace('{id}', selectedServerDisplayName)
            : t('comp.subscriptions.currentScope');
        const resetMessage = isStaff
            ? t('comp.subscriptions.resetAdminMsg')
            : t('comp.subscriptions.resetUserMsg');
        const ok = await confirmAction({
            title: t('comp.subscriptions.resetTitle'),
            message: resetMessage,
            details: isStaff
                ? `${ui.resetDetailsTarget}: ${normalizedEmail}\n${ui.resetDetailsScope}: ${scopeLabel}`
                : `${ui.resetDetailsAccount}: ${normalizedEmail}`,
            confirmText: t('comp.common.confirmReset'),
            tone: 'danger',
        });
        if (!ok) return;
        setResetLoading(true);
        try {
            const payload: Record<string, any> = {};
            if (isStaff && selectedServerId && selectedServerId !== 'all') {
                payload.serverId = selectedServerId;
            }
            await api.post(`/subscriptions/${encodeURIComponent(normalizedEmail)}/reset-link`, payload);
            toast.success(t('comp.subscriptions.subResetDone'));
            await loadSubscription(normalizedEmail, {
                serverId: selectedServerId,
                previewAsUser: previewAsUserRef.current,
            });
        } catch (error) {
            toast.error(getErrorMessage(error, t('comp.subscriptions.resetSubFailed'), locale));
        }
        setResetLoading(false);
    };

    const subscriptionBusy = loading || refreshing;

    const userInlineQrCard = isUserOnly && result && shouldShowInlineQr ? (
        <div className="subscription-inline-qr subscription-inline-qr--featured subscription-inline-qr--user-side subscription-user-qr-panel subscription-user-pass-stub">
            {activeProfile?.url && result.subscriptionActive ? (
                <>
                    <div className="subscription-inline-qr-title">{ui.scanImport}</div>
                    <div className="qr-surface subscription-inline-qr-surface">
                        <ExpandableQRCode
                            value={activeProfile.url}
                            size={136}
                            level="M"
                            includeMargin
                            label={activeProfileLabel || activeProfile.label}
                            ariaLabel={ui.qrAriaLabel.replace('{label}', activeProfileLabel || activeProfile.label)}
                        />
                    </div>
                    <div className="subscription-inline-qr-text">{ui.qrHint}</div>
                </>
            ) : (
                <div className="subscription-inline-qr-empty" role="note" aria-label={ui.noQr}>
                    <HiOutlineQrCode className="subscription-inline-qr-empty-icon" aria-hidden="true" />
                    <div className="subscription-inline-qr-empty-title">{ui.unavailable}</div>
                    <div className="subscription-inline-qr-empty-text">{ui.noQr}</div>
                </div>
            )}
        </div>
    ) : null;

    const userImportPanel = isUserOnly && result ? (
        <div className="subscription-user-workbench">
            {/* The pass: a sheet with the account's details and the two import
                steps, torn off at a perforation from a stub that carries the QR. */}
            <div className={`subscription-user-pass${userInlineQrCard ? ' subscription-user-pass--with-stub' : ''}`}>
                <div className="subscription-user-pass-sheet">
                    <div className="subscription-user-pass-body">
                        <div className="subscription-user-hero-strip">
                            <div className="subscription-user-hero-copy">
                                <h2 className="subscription-user-title">{ui.heroTitle}</h2>
                                <p className="subscription-user-subtitle">{ui.heroText}</p>
                            </div>
                            <div className="subscription-user-status-pills">
                                <span className={`badge ${subscriptionStatusToneClass}`}>
                                    <span className="subscription-status-pulse-dot" aria-hidden="true" />
                                    {subscriptionStatusLabel}
                                </span>
                                {availabilityPillText ? (
                                    <span className="badge badge-info sub-availability-pill">
                                        {availabilityPillText}
                                    </span>
                                ) : (
                                    <span className="badge badge-neutral">{ui.nodeCount}</span>
                                )}
                                {availabilitySummary?.circuitBreakerOpen ? (
                                    <span className="badge badge-warning sub-availability-pill">
                                        {locale === 'en-US' ? 'Failover circuit open' : '容灾熔断保护中'}
                                    </span>
                                ) : null}
                            </div>
                        </div>

                        <SubscriptionMeterStrip items={statusCards} label={ui.summaryTitle} />

                        <div className="subscription-user-import-stage">
                            <div className="subscription-user-import-main">
                                <div className="subscription-user-step">
                                    <span className="subscription-user-step-index" aria-hidden="true">1</span>
                                    <div className="subscription-user-step-body">
                                        <div className="subscription-user-section-head">
                                            <h3 className="subscription-user-section-label">{ui.userStepTitle}</h3>
                                        </div>

                                        <div className="subscription-user-config-controls">
                                            {displayedProfiles.length > 0 && (
                                                <div
                                                    className="subscription-profile-switches subscription-profile-switches--compact subscription-profile-switches--user-stage"
                                                    role="group"
                                                    aria-label={ui.userStepTitle}
                                                >
                                                    {displayedProfiles.map((item) => (
                                                        <button
                                                            key={item.key}
                                                            type="button"
                                                            className="btn btn-sm btn-secondary"
                                                            aria-pressed={profileKey === item.key}
                                                            onClick={() => setProfileKey(item.key)}
                                                        >
                                                            {item.label}
                                                        </button>
                                                    ))}
                                                </div>
                                            )}

                                            <div className="subscription-routing-policy">
                                                <label htmlFor="subscription-user-routing-policy-select" className="subscription-routing-policy-label">
                                                    {locale === 'en-US' ? 'Rule template' : '路由模板'}
                                                </label>
                                                <select
                                                    id="subscription-user-routing-policy-select"
                                                    className="form-select form-select-sm subscription-routing-policy-select"
                                                    value={routingPolicy}
                                                    disabled={!ruleTemplateApplicable}
                                                    title={!ruleTemplateApplicable
                                                        ? (locale === 'en-US'
                                                            ? 'Rule templates apply to Mihomo / sing-box / Surge profiles only'
                                                            : '路由规则模板仅对 Mihomo / sing-box / Surge 结构化配置生效')
                                                        : undefined}
                                                    onChange={e => setRoutingPolicy(e.target.value)}
                                                >
                                                    {routingSelectOptions.map((opt) => (
                                                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                                                    ))}
                                                </select>
                                                {!ruleTemplateApplicable && (
                                                    <span className="text-xs text-muted">
                                                        {locale === 'en-US' ? 'Structured configs only' : '仅对结构化配置生效'}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                </div>

                                <div className="subscription-user-step">
                                    <span className="subscription-user-step-index" aria-hidden="true">2</span>
                                    <div className={`subscription-link-card subscription-link-card--user-focus subscription-user-address-card subscription-user-step-body${result.subscriptionActive ? '' : ' is-unavailable'}`}>
                                        <div className="subscription-user-address-head">
                                            <h3 className="subscription-user-address-label">{ui.copyOrScanTitle}</h3>
                                        </div>
                                        {shouldShowProfileContext && (
                                            <div className="subscription-link-card-meta">
                                                {activeProfileSupportedClients.length > 0 && (
                                                    <div className="subscription-current-profile-tools subscription-current-profile-tools--embedded">
                                                        <span className="subscription-current-profile-tools-label">
                                                            {activeProfileSupportedClientsLabel}
                                                        </span>
                                                        <div className="subscription-current-profile-tools-list">
                                                            {activeProfileSupportedClients.map((client) => (
                                                                <span key={client} className="badge badge-neutral">{client}</span>
                                                            ))}
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                        <div className="subscription-user-address-main">
                                            <div className="subscription-url-dock">
                                                <input name="subscriptionsActiveProfileUrlDisplay"
                                                    className="form-input font-mono text-xs subscription-url-input"
                                                    value={activeProfileUrlDisplay}
                                                    readOnly
                                                    aria-label={activeProfileLabel || activeProfile?.label || ui.copyAddress}
                                                    aria-disabled={!result.subscriptionActive}
                                                    title={activeProfile?.url || ''}
                                                    dir="ltr"
                                                    spellCheck={false}
                                                />
                                                <CopyFeedbackButton
                                                    className="btn btn-primary btn-sm subscription-user-copy-btn"
                                                    text={activeProfile?.url || ''}
                                                    successText={ui.copiedAddress.replace('{label}', activeProfileLabel || activeProfile?.label || ui.copyAddress)}
                                                    errorText={t('comp.common.noCopyableUrl')}
                                                    disabled={!activeProfile?.url || !result.subscriptionActive}
                                                >
                                                    {ui.copyAddress}
                                                </CopyFeedbackButton>
                                            </div>
                                            <div className="subscription-user-address-actions">
                                                {result.subscriptionActive ? (
                                                    <>
                                                        {isCompactViewport && canShowQr ? (
                                                            <button
                                                                type="button"
                                                                className="btn btn-secondary btn-sm subscription-user-import-btn"
                                                                onClick={() => setQrModalOpen(true)}
                                                            >
                                                                <HiOutlineQrCode /> {ui.scanImport}
                                                            </button>
                                                        ) : null}
                                                        {primaryImportActions.map((item) => (
                                                            <a key={item.label} href={item.href} className="btn btn-secondary btn-sm subscription-user-import-btn">
                                                                <HiOutlineBolt className="subscription-btn-icon-accent" /> {item.label}
                                                            </a>
                                                        ))}
                                                    </>
                                                ) : (
                                                    <div className="subscription-user-import-disabled" role="note">
                                                        {result.inactiveReason
                                                            ? normalizeInactiveReason(result.inactiveReason, locale)
                                                            : ui.unavailable}
                                                    </div>
                                                )}
                                            </div>
                                            {result.subscriptionActive && secondaryImportActions.length > 0 && (
                                                <details className="subscription-import-disclosure">
                                                    <summary className="subscription-import-disclosure-toggle">{ui.moreImports}</summary>
                                                    <div className="subscription-import-disclosure-actions">
                                                        {secondaryImportActions.map((item) => (
                                                            <a key={item.label} href={item.href} className="btn btn-secondary btn-sm subscription-user-import-btn">
                                                                <HiOutlineBolt className="subscription-btn-icon-accent" /> {item.label}
                                                            </a>
                                                        ))}
                                                    </div>
                                                </details>
                                            )}
                                            {selectedImportActions.length === 0 ? (
                                                <div className="subscription-user-address-note">
                                                    {ui.noQuickImport}
                                                </div>
                                            ) : null}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                    {userInlineQrCard}
                </div>
            </div>

            {Array.isArray(result.nodeHealthList) && result.nodeHealthList.length > 0 && (
                <div className="card p-4" aria-label={locale === 'en-US' ? 'Node availability overview' : '地区与节点在线状态'}>
                    <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                        <h3 className="text-sm font-semibold m-0">
                            {locale === 'en-US' ? 'Region & Node Availability' : '地区与节点在线状态'}
                        </h3>
                        <span className="text-xs text-muted">
                            {locale === 'en-US'
                                ? `${result.nodeHealthList.filter((n: any) => n.status === 'online').length}/${result.nodeHealthList.length} online`
                                : `${result.nodeHealthList.filter((n: any) => n.status === 'online').length}/${result.nodeHealthList.length} 节点在线`}
                        </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        {result.nodeHealthList.map((node: any, idx: number) => {
                            const dotColor = node.status === 'online'
                                ? 'var(--accent-success)'
                                : node.status === 'maintenance'
                                    ? 'var(--accent-warning)'
                                    : 'var(--accent-danger)';
                            const statusLabel = node.status === 'online'
                                ? (locale === 'en-US' ? 'Online' : '在线')
                                : node.status === 'maintenance'
                                    ? (locale === 'en-US' ? 'Maintenance' : '维护中')
                                    : (locale === 'en-US' ? 'Offline' : '异常');
                            return (
                                <span
                                    key={`${node.label}-${idx}`}
                                    className="badge badge-neutral flex items-center gap-1.5"
                                    title={statusLabel}
                                >
                                    <span
                                        style={{ width: 8, height: 8, borderRadius: '999px', backgroundColor: dotColor, display: 'inline-block' }}
                                        aria-hidden="true"
                                    />
                                    <span>{node.label}</span>
                                    <span className="text-xs text-muted">{statusLabel}</span>
                                </span>
                            );
                        })}
                    </div>
                </div>
            )}

            <div className="subscription-user-address-foot subscription-user-danger-row">
                <button
                    type="button"
                    className="btn btn-danger btn-sm subscription-user-reset-inline-btn"
                    onClick={handleResetLink}
                    disabled={resetLoading || !normalizedEmail}
                >
                    {resetLoading ? <span className="spinner" /> : <><HiOutlineArrowPath /> {ui.resetLink}</>}
                </button>
                <div className="subscription-user-reset-inline-copy">
                    <HiOutlineExclamationTriangle className="subscription-user-reset-inline-icon" aria-hidden="true" />
                    <span className="subscription-user-reset-inline-note">
                        <span className="subscription-user-reset-inline-title">{ui.resetRiskTitle}</span>
                        <span className="subscription-user-reset-inline-text">{ui.resetRiskText}</span>
                    </span>
                </div>
            </div>
        </div>
    ) : null;

    const userSummaryPanel = isUserOnly && result ? (
        <div className="subscription-user-panel subscription-user-panel--summary subscription-user-panel--side">
            <div className="subscription-user-panel-title">{ui.summaryTitle}</div>
            <div className="subscription-user-panel-meta" aria-label={ui.summaryTitle}>
                <span className={`badge ${subscriptionStatusToneClass}`}>
                    {subscriptionStatusLabel}
                </span>
                <span className="badge badge-neutral">
                    {activeProfileLabel || activeProfile?.label || ui.currentProfileFallback}
                </span>
            </div>
            <div className="subscription-user-status-block subscription-user-status-block--summary">
                <SubscriptionMeterStrip
                    items={statusCards}
                    label={locale === 'en-US' ? 'Subscription status summary' : '订阅状态摘要'}
                />
            </div>
        </div>
    ) : null;

    const staffWorkspaceTabs = useMemo(
        () => ([
            {
                id: 'distribution' as const,
                label: locale === 'en-US' ? 'Distribution & Preview' : '分发与预览',
                icon: <HiOutlineLink aria-hidden="true" />,
            },
            {
                id: 'templates' as const,
                label: locale === 'en-US' ? 'Rule Templates' : '规则模板',
                icon: <HiOutlineCodeBracket aria-hidden="true" />,
            },
            {
                id: 'failover' as const,
                label: locale === 'en-US' ? 'Failover & Port Probe' : '容灾与端口探测',
                icon: <HiOutlineSignal aria-hidden="true" />,
            },
        ]),
        [locale]
    );

    return (
        <>
            <Header title={t('pages.subscriptions.title')} />
            <div className="page-content page-content--wide page-enter subscriptions-page">
                {isStaff && (
                    <div
                        className="sub-workspace-tabs"
                        role="tablist"
                        aria-label={locale === 'en-US' ? 'Subscription workspaces' : '订阅管理工作区'}
                        onKeyDown={(e) => handleRovingTabKeyDown(e, staffWorkspaceTabs, activeWorkspaceTab, (nextId) => { void handleWorkspaceTabChange(nextId); })}
                    >
                        {staffWorkspaceTabs.map((tab) => {
                            const isActive = activeWorkspaceTab === tab.id;
                            return (
                                <button
                                    key={tab.id}
                                    id={`sub-workspace-tab-${tab.id}`}
                                    type="button"
                                    role="tab"
                                    aria-selected={isActive}
                                    aria-controls={`sub-workspace-panel-${tab.id}`}
                                    tabIndex={isActive ? 0 : -1}
                                    className={`sub-workspace-tab${isActive ? ' is-active' : ''}`}
                                    onClick={() => { void handleWorkspaceTabChange(tab.id); }}
                                >
                                    {tab.icon}
                                    <span>{tab.label}</span>
                                </button>
                            );
                        })}
                    </div>
                )}

                {isStaff && activeWorkspaceTab === 'templates' ? (
                    <div id="sub-workspace-panel-templates" role="tabpanel" aria-labelledby="sub-workspace-tab-templates">
                        <Suspense fallback={<div className="card p-6 text-sm text-muted">{locale === 'en-US' ? 'Loading rule templates...' : '正在加载规则模板...'}</div>}>
                            <SubscriptionRuleTemplatesPanel
                                previewEmail={normalizedEmail}
                                canEdit={isAdmin}
                                onDirtyChange={setTemplatesDirty}
                                onTemplatesChanged={() => {
                                    if (normalizedEmailRef.current) {
                                        loadSubscriptionRef.current(normalizedEmailRef.current, {
                                            preserveCurrent: true,
                                            serverId: selectedServerIdRef.current,
                                            previewAsUser: previewAsUserRef.current,
                                        });
                                    }
                                }}
                            />
                        </Suspense>
                    </div>
                ) : isStaff && activeWorkspaceTab === 'failover' ? (
                    <div id="sub-workspace-panel-failover" role="tabpanel" aria-labelledby="sub-workspace-tab-failover">
                        <Suspense fallback={<div className="card p-6 text-sm text-muted">{locale === 'en-US' ? 'Loading port failover status...' : '正在加载端口探测状态...'}</div>}>
                            <SubscriptionFailoverPanel canProbe={canResetSubscriptionLink} />
                        </Suspense>
                    </div>
                ) : (
                <div
                    id="sub-workspace-panel-distribution"
                    role={isStaff ? 'tabpanel' : undefined}
                    aria-labelledby={isStaff ? 'sub-workspace-tab-distribution' : undefined}
                >
                {isStaff && (
                    <ListToolbar
                        className="card mb-8 subscriptions-toolbar"
                        stackOnTablet
                        filters={(
                            <>
                                <div className="form-group subscriptions-toolbar-field">
                                    <label htmlFor="subscriptions-user-example-com" className="form-label">{ui.userEmail}</label>
                                    <input id="subscriptions-user-example-com" name="subscriptionsUserExampleCom"
                                        type="email"
                                        className="form-input"
                                        placeholder="user@example.com"
                                        list="subscription-user-list"
                                        value={selectedEmail}
                                        onChange={(e) => setSelectedEmail(e.target.value)}
                                        readOnly={isUserOnly}
                                    />
                                    <datalist id="subscription-user-list">
                                        {users.map((email) => (
                                            <option key={email} value={email} />
                                        ))}
                                    </datalist>
                                </div>
                                <div className="form-group subscriptions-toolbar-field subscriptions-toolbar-field-sm">
                                    <label htmlFor="subscriptions-selected-server-id" className="form-label">{ui.scope}</label>
                                    <select id="subscriptions-selected-server-id" name="subscriptionsSelectedServerId"
                                        className="form-select"
                                        aria-label={ui.scope}
                                        value={selectedServerId}
                                        onChange={(e) => setSelectedServerId(e.target.value)}
                                    >
                                        <option value="all">{ui.allNodes}</option>
                                        {servers.map((server) => (
                                            <option key={server.id} value={server.id}>{formatOptionWithFlag(server.name, server)}</option>
                                        ))}
                                    </select>
                                </div>
                            </>
                        )}
                        actions={(
                            <>
                                <div className="subscriptions-toolbar-secondary">
                                    <label className="btn btn-secondary sub-preview-user-toggle" title={locale === 'en-US' ? 'Apply maintenance & failover node filtering just like end users see' : '启用后将与普通用户视角一致，自动屏蔽维护与异常端口节点'}>
                                        <input
                                            type="checkbox"
                                            checked={previewAsUser}
                                            onChange={(e) => setPreviewAsUser(e.target.checked)}
                                        />
                                        <span>{locale === 'en-US' ? 'Preview as user' : '按用户视角预览'}</span>
                                    </label>
                                    {normalizedEmail && (
                                        <Link className="btn btn-secondary" to={linkedUserHref}>
                                            {ui.manageUsers}
                                        </Link>
                                    )}
                                    {result && (
                                        <button type="button" className="btn btn-secondary" onClick={loadUsers} disabled={usersLoading}>
                                            {usersLoading ? <span className="spinner" /> : <><HiOutlineArrowPath /> {ui.refreshUsers}</>}
                                        </button>
                                    )}
                                </div>
                                <div className="subscriptions-toolbar-primary">
                                    <button type="button" className="btn btn-secondary" onClick={() => loadSubscription()} disabled={subscriptionBusy || !normalizedEmail}>
                                        {subscriptionBusy ? <span className="spinner" /> : <><HiOutlineArrowPath /> {ui.reload}</>}
                                    </button>
                                </div>
                            </>
                        )}
                        meta={usersAccessDenied ? (
                            <div className="subscriptions-toolbar-meta">
                                <span className="subscriptions-toolbar-chip is-warning">{manualInputOnlyLabel}</span>
                            </div>
                        ) : null}
                    />
                )}

                <div className={`subscriptions-workbench${shouldShowSideColumn ? '' : ' subscriptions-workbench--simple'}${shouldShowUserSummarySideColumn ? ' subscriptions-workbench--user-split' : ''}`}>
                    <div className="subscriptions-main-column">
                        {!result ? (
                            isUserOnly && loading && defaultIdentity ? (
                                <div className="subscription-user-workbench" role="status" aria-live="polite" aria-label={ui.loadingAddress}>
                                    <div className="subscription-user-pass subscription-user-pass--with-stub subscription-pass-skeleton">
                                        <div className="subscription-user-pass-sheet">
                                            <div className="subscription-user-pass-body">
                                                <div className="subscription-pass-skeleton-head">
                                                    <div className="skeleton" style={{ width: '180px', height: '28px', borderRadius: '6px' }} />
                                                    <div className="skeleton" style={{ width: '280px', height: '16px', borderRadius: '4px' }} />
                                                </div>
                                                <div className="subscription-pass-skeleton-meters">
                                                    {[1, 2, 3].map((idx) => (
                                                        <div key={idx} className="subscription-pass-skeleton-meter">
                                                            <div className="skeleton" style={{ width: '64px', height: '13px', borderRadius: '4px' }} />
                                                            <div className="skeleton" style={{ width: '104px', height: '28px', borderRadius: '6px' }} />
                                                            <div className="skeleton" style={{ width: '100%', height: '4px', borderRadius: '999px' }} />
                                                        </div>
                                                    ))}
                                                </div>
                                                <div className="subscription-pass-skeleton-stage">
                                                    <div className="skeleton" style={{ width: '72%', height: '38px', borderRadius: '9px' }} />
                                                    <div className="skeleton" style={{ width: '100%', height: '44px', borderRadius: '9px' }} />
                                                </div>
                                            </div>
                                            {shouldShowInlineQr ? (
                                                <div className="subscription-inline-qr subscription-user-pass-stub subscription-pass-skeleton-stub">
                                                    <div className="skeleton" style={{ width: '76px', height: '14px', borderRadius: '4px' }} />
                                                    <div className="skeleton" style={{ width: '148px', height: '148px', borderRadius: '14px' }} />
                                                    <div className="skeleton" style={{ width: '132px', height: '13px', borderRadius: '4px' }} />
                                                </div>
                                            ) : null}
                                        </div>
                                    </div>
                                </div>
                            ) : (
                                <div className="card subscription-empty-card">
                                    <EmptyState
                                        title={
                                            isUserOnly
                                                ? (loadError
                                                    ? (locale === 'en-US' ? 'Unable to load subscription' : '订阅地址加载失败')
                                                    : (defaultIdentity ? ui.loadingAddress : ui.noAssignedLink))
                                                : ui.inputEmailHint
                                        }
                                        subtitle={isUserOnly && loadError ? loadError : undefined}
                                        icon={isUserOnly && loadError
                                            ? <HiOutlineExclamationTriangle className="empty-state-svg" />
                                            : <HiOutlineLink className="empty-state-svg" />}
                                        action={isUserOnly ? (
                                            <button
                                                type="button"
                                                className={`btn ${loadError ? 'btn-primary' : 'btn-secondary'}`}
                                                onClick={() => loadSubscription(defaultIdentity)}
                                                disabled={subscriptionBusy || !defaultIdentity}
                                            >
                                                <HiOutlineArrowPath className={subscriptionBusy ? 'spinning' : ''} /> {ui.reload}
                                            </button>
                                        ) : (
                                            <button type="button" className="btn btn-secondary" onClick={loadUsers} disabled={usersLoading}>
                                                <HiOutlineArrowPath /> {ui.refreshUsers}
                                            </button>
                                        )}
                                    />
                                </div>
                            )
                        ) : (
                            <>
                                <div className={`card subscription-primary-card${isUserOnly ? ' subscription-primary-card--user' : ''}`}>
                                    {!isUserOnly && (
                                        <SectionHeader
                                            compact divider
                                            title={ui.adminTitle}
                                            actions={canResetSubscriptionLink ? (
                                                <button
                                                    type="button"
                                                    className="btn btn-secondary btn-sm"
                                                    onClick={handleResetLink}
                                                    disabled={resetLoading || !normalizedEmail}
                                                >
                                                    {resetLoading ? <span className="spinner" /> : <><HiOutlineArrowPath /> {ui.resetLink}</>}
                                                </button>
                                            ) : undefined}
                                        />
                                    )}
                                    {isUserOnly ? userImportPanel : (
                                        <>
                                            <div className="subscription-profile-switches">
                                                {availableProfiles.map((item) => (
                                                    <button
                                                        key={item.key}
                                                        type="button"
                                                        className="btn btn-sm btn-secondary"
                                                        aria-pressed={profileKey === item.key}
                                                        onClick={() => setProfileKey(item.key)}
                                                    >
                                                        {item.label}
                                                    </button>
                                                ))}
                                            </div>

                                            <div className="subscription-routing-policy mt-2 mb-2">
                                                <label htmlFor="subscription-routing-policy-select" className="subscription-routing-policy-label">
                                                    {locale === 'en-US' ? 'Rule template' : '路由模板'}
                                                </label>
                                                <select
                                                    id="subscription-routing-policy-select"
                                                    className="form-select form-select-sm subscription-routing-policy-select"
                                                    aria-label={locale === 'en-US' ? 'Rule template' : '路由模板'}
                                                    value={routingPolicy}
                                                    onChange={e => setRoutingPolicy(e.target.value)}
                                                >
                                                    {routingSelectOptions.map((opt) => (
                                                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                                                    ))}
                                                </select>
                                            </div>

                                            {isAdmin && result?.bundle?.externalConverterConfigured && (
                                                <div className="subscription-profile-notes">
                                                    <div className="text-xs text-muted">
                                                        {ui.adminConverterHint}
                                                        {' '}
                                                        <a
                                                            href={result.bundle.externalConverterBaseUrl}
                                                            target="_blank"
                                                            rel="noreferrer"
                                                        >
                                                            {result.bundle.externalConverterHost || result.bundle.externalConverterBaseUrl}
                                                        </a>
                                                        {' '}
                                                        ·
                                                        {' '}
                                                        <Link to="/settings">{ui.goSettings}</Link>
                                                    </div>
                                                </div>
                                            )}
                                                <div className="subscription-link-with-qr">
                                                    <div className="subscription-link-card subscription-link-card--import-focus">
                                                        <div className="subscription-user-address-head">
                                                            <div className="subscription-user-address-copy">
                                                                <div className="subscription-user-address-label">{ui.copyOrScanTitle}</div>
                                                            </div>
                                                        </div>
                                                    {shouldShowProfileContext && (
                                                        <div className="subscription-link-card-meta">
                                                            {activeProfileSupportedClients.length > 0 && (
                                                                <div className="subscription-current-profile-tools subscription-current-profile-tools--embedded">
                                                                    <span className="subscription-current-profile-tools-label">
                                                                        {activeProfileSupportedClientsLabel}
                                                                    </span>
                                                                    <div className="subscription-current-profile-tools-list">
                                                                        {activeProfileSupportedClients.map((client) => (
                                                                            <span key={client} className="badge badge-neutral">{client}</span>
                                                                        ))}
                                                                    </div>
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}
                                                    <div className="subscription-link-grid">
                                                        <input name="subscriptionsActiveProfileUrlDisplay2"
                                                            className="form-input font-mono text-xs subscription-url-input"
                                                            value={activeProfileUrlDisplay}
                                                            readOnly
                                                            aria-label={activeProfileLabel || activeProfile?.label || ui.copyAddress}
                                                            title={activeProfile?.url || ''}
                                                            dir="ltr"
                                                            spellCheck={false}
                                                        />
                                                        <CopyFeedbackButton
                                                            className="btn btn-primary"
                                                            text={activeProfile?.url || ''}
                                                            successText={ui.copiedAddress.replace('{label}', activeProfileLabel || activeProfile?.label || ui.copyAddress)}
                                                            errorText={t('comp.common.noCopyableUrl')}
                                                            disabled={!activeProfile?.url || !result.subscriptionActive}
                                                        >
                                                            {ui.copyAddress}
                                                        </CopyFeedbackButton>
                                                    </div>
                                                    <SubscriptionMeterStrip
                                                        items={statusCards}
                                                        label={locale === 'en-US' ? 'Subscription status summary' : '订阅状态摘要'}
                                                    />
                                                </div>
                                                    <div className="subscription-inline-qr">
                                                        {activeProfile?.url && result.subscriptionActive ? (
                                                            <>
                                                                <div className="subscription-inline-qr-title">{ui.scanImport}</div>
                                                                <div className="qr-surface subscription-inline-qr-surface">
                                                                    <ExpandableQRCode
                                                                    value={activeProfile.url}
                                                                    size={124}
                                                                    level="M"
                                                                    includeMargin={false}
                                                                    label={activeProfile.label}
                                                                    ariaLabel={ui.qrAriaLabel.replace('{label}', activeProfile.label)}
                                                                />
                                                                </div>
                                                                {primaryImportActions.length > 0 ? (
                                                                    <div className="subscription-inline-quick-actions">
                                                                        <div className="subscription-inline-quick-list">
                                                                            {primaryImportActions.map((item) => (
                                                                                <a key={item.label} href={item.href} className="btn btn-secondary btn-sm subscription-inline-quick-btn">
                                                                                    {item.label}
                                                                                </a>
                                                                            ))}
                                                                        </div>
                                                                        {secondaryImportActions.length > 0 && (
                                                                            <details className="subscription-import-disclosure subscription-import-disclosure--inline">
                                                                                <summary className="subscription-import-disclosure-toggle">{ui.moreImports}</summary>
                                                                                <div className="subscription-import-disclosure-actions">
                                                                                    {secondaryImportActions.map((item) => (
                                                                                        <a key={item.label} href={item.href} className="btn btn-secondary btn-sm subscription-inline-quick-btn">
                                                                                            {item.label}
                                                                                        </a>
                                                                                    ))}
                                                                                </div>
                                                                            </details>
                                                                        )}
                                                                    </div>
                                                                ) : (
                                                                    <div className="subscription-inline-quick-hint">{ui.noQuickImport}</div>
                                                                )}
                                                            </>
                                                        ) : (
                                                            <div className="text-sm text-muted">{ui.noQr}</div>
                                                    )}
                                                </div>
                                            </div>
                                        </>
                                    )}
                                </div>
                            </>
                        )}
                    </div>

                    {shouldShowSideColumn && (
                        <div className="subscriptions-side-column">
                        {isUserOnly && userSummaryPanel}
                        {!isUserOnly && (
                            <div className="card subscription-guide-card">
                                <SectionHeader
                                    compact divider
                                    title={ui.guideTitle}
                                />
                                <div className="subscription-guide-grid">
                                    <div className="subscription-guide-step">
                                        <span className="subscription-guide-index">1</span>
                                        <div className="subscription-guide-copy">
                                            <div className="subscription-guide-line">
                                                <span className="subscription-guide-title">{ui.guideStep1Title}</span>
                                                <span className="subscription-guide-separator" aria-hidden="true">·</span>
                                                <span className="subscription-guide-text">{ui.guideStep1Text}</span>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="subscription-guide-step">
                                        <span className="subscription-guide-index">2</span>
                                        <div className="subscription-guide-copy">
                                            <div className="subscription-guide-line">
                                                <span className="subscription-guide-title">{ui.guideStep2Title}</span>
                                                <span className="subscription-guide-separator" aria-hidden="true">·</span>
                                                <span className="subscription-guide-text">{ui.guideStep2Text}</span>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )}

                        {!isUserOnly && result && (
                            <>
                                <div className="card subscription-summary-card">
                                    <SectionHeader
                                        compact divider
                                        title={ui.summaryTitle}
                                    />
                                        <div className="subscription-summary-grid">
                                            <div className="subscription-summary-item">
                                                <div className="subscription-summary-label">{ui.summaryUser}</div>
                                            {isStaff ? (
                                                <div className="subscription-summary-value subscription-summary-value--email">
                                                    <Link className="subscription-email-link" to={linkedUserHref}>
                                                        {result.email}
                                                    </Link>
                                                </div>
                                            ) : (
                                                <div className="subscription-summary-value subscription-summary-value--email">{result.email}</div>
                                            )}
                                        </div>
                                        <div className="subscription-summary-item">
                                            <div className="subscription-summary-label">{ui.summaryStatus}</div>
                                            <div className="subscription-summary-value">{result.subscriptionActive ? ui.summaryStatusReady : ui.summaryStatusBlocked}</div>
                                            {!result.subscriptionActive && result.inactiveReason ? (
                                                <div className="subscription-summary-meta">{result.inactiveReason}</div>
                                            ) : null}
                                        </div>
                                        <div className="subscription-summary-item">
                                            <div className="subscription-summary-label">{ui.summaryNodes}</div>
                                            <div className="subscription-summary-value">{result.total}</div>
                                            <div className="subscription-summary-meta">
                                                {ui.summaryMatched.replace('{active}', String(result.matchedClientsActive)).replace('{raw}', String(result.matchedClientsRaw))}
                                                {excludedAvailabilityCount > 0 ? (
                                                    <>
                                                        {' · '}
                                                        {locale === 'en-US'
                                                            ? `Filtered ${excludedNodeCount > 0 ? `${excludedNodeCount} node(s)` : ''}${excludedNodeCount > 0 && excludedPortCount > 0 ? ', ' : ''}${excludedPortCount > 0 ? `${excludedPortCount} port(s)` : ''}`
                                                            : `已屏蔽 ${excludedNodeCount > 0 ? `${excludedNodeCount} 节点` : ''}${excludedNodeCount > 0 && excludedPortCount > 0 ? ' / ' : ''}${excludedPortCount > 0 ? `${excludedPortCount} 端口` : ''}`}
                                                    </>
                                                ) : null}
                                                {availabilitySummary?.circuitBreakerOpen ? (
                                                    <>
                                                        {' · '}
                                                        <span className="badge badge-warning">
                                                            {locale === 'en-US' ? 'Circuit breaker active' : '熔断保护中'}
                                                        </span>
                                                    </>
                                                ) : null}
                                            </div>
                                        </div>
                                            <div className="subscription-summary-item">
                                                <div className="subscription-summary-label">{ui.summaryScope}</div>
                                                <div className="subscription-summary-value">{summaryScopeLabel}</div>
                                                <div className="subscription-summary-meta">
                                                    {(result.filteredExpired + result.filteredDisabled + result.filteredByPolicy) > 0
                                                        ? ui.summaryFilters
                                                            .replace('{expired}', String(result.filteredExpired))
                                                            .replace('{disabled}', String(result.filteredDisabled))
                                                            .replace('{policy}', String(result.filteredByPolicy))
                                                        : (locale === 'en-US' ? 'All nodes active' : '全部节点有效')}
                                                </div>
                                            </div>
                                        </div>
                                </div>

                            </>
                        )}
                        </div>
                    )}
                </div>
                </div>
                )}
            </div>
            <ModalShell isOpen={qrModalOpen} onClose={() => setQrModalOpen(false)}>
                {qrModalOpen ? (
                    <div className="modal subscription-qr-modal">
                        <div className="modal-header">
                            <h3 className="modal-title">{ui.scanImport}</h3>
                            <button type="button" className="modal-close" onClick={() => setQrModalOpen(false)} aria-label={t('comp.common.close')} title={t('comp.common.close')}>
                                <HiOutlineXMark />
                            </button>
                        </div>
                        <div className="modal-body">
                            {canShowQr ? (
                                <div className="subscription-qr-modal-body">
                                    <div className="qr-surface subscription-qr-modal-surface">
                                        <ExpandableQRCode
                                            value={activeProfile?.url || ''}
                                            size={220}
                                            level="M"
                                            includeMargin={false}
                                            enlargedSize={360}
                                            label={activeProfileLabel || activeProfile?.label || ui.scanImport}
                                            ariaLabel={ui.qrAriaLabel.replace('{label}', activeProfileLabel || activeProfile?.label || ui.scanImport)}
                                        />
                                    </div>
                                    <div className="subscription-qr-modal-copy">{ui.qrHint}</div>
                                </div>
                            ) : (
                                <div className="text-sm text-muted">{ui.noQr}</div>
                            )}
                        </div>
                    </div>
                ) : null}
            </ModalShell>
        </>
    );
}
