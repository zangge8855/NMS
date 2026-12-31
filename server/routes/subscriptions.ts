import { Router } from 'express';
import crypto from 'crypto';
import net from 'node:net';
import { authMiddleware, adminOnly, operatorOrAbove, auditorOrAbove } from '../middleware/auth.js';
import {
    formatHostHeaderWithPort,
    isPrivateOrLocalIp,
    normalizeIpAddress,
    stripIpv6Brackets,
} from '../lib/ipGeoResolver.js';
import { ensureAuthenticated } from '../lib/panelClient.js';
import serverStore from '../store/serverStore.js';
import subscriptionTokenStore, {
    verifyLegacyEmailSignature,
} from '../store/subscriptionTokenStore.js';
import { appendSecurityAudit } from '../lib/securityAudit.js';
import config from '../config.js';
import auditStore from '../store/auditStore.js';
import userPolicyStore from '../store/userPolicyStore.js';
import userStore from '../store/userStore.js';
import userGroupStore from '../store/userGroupStore.js';
import {
    isInboundAllowedByPolicy,
    resolveEffectivePolicy,
} from '../lib/userPolicyResolver.js';
import { isSuiPanelContext } from '../lib/clientProtocols.js';
import { isSuiPanelServer } from '../lib/panelType.js';
import { parseInboundClients } from '../lib/panelApiCompat.js';
import { getServerPanelSnapshot, getServerPanelSnapshots } from '../lib/serverPanelSnapshotService.js';
import { getCachedClusterStatusSnapshot, MAINTENANCE, UNREACHABLE } from '../lib/serverStatusService.js';
import inboundPortProbeService from '../lib/inboundPortProbeService.js';
import subscriptionRuleTemplateStore, {
    normalizeCustomTemplate,
    type SubscriptionRuleTemplate,
} from '../store/subscriptionRuleTemplateStore.js';
import {
    applyRuleTemplateToMihomoConfig,
    applyRuleTemplateToSingboxConfig,
    applyRuleTemplateToSurgeConfig,
} from '../lib/subscriptionRuleCompiler.js';
import { canAccessSubscriptionEmail } from '../lib/subscriptionAccess.js';
import { resolveClientIpDetails } from '../lib/requestIp.js';
import { normalizeBoolean, parseJsonObjectLike } from '../lib/normalize.js';
import {
    issueSubscriptionToken,
    listSubscriptionTokens,
    querySubscriptionAccess,
    resetPersistentSubscriptionToken,
    revokeSubscriptionTokens,
    summarizeSubscriptionAccess,
} from '../services/subscriptionAuditService.js';
import systemSettingsStore from '../store/systemSettingsStore.js';
import { rotateManagedSubscriptionCredentials } from '../services/subscriptionSyncService.js';
import { pickRequestText } from '../lib/requestLocale.js';
import { countryCodeToFlag, formatFlaggedLabel } from '../lib/countryFlag.js';

const router = Router();
inboundPortProbeService.setStateChangedListener(() => invalidatePublicSubCache());

function canOperatorManageSubscriptionTarget(requestedEmail: string): boolean {
    const normalized = normalizeEmail(requestedEmail);
    if (!normalized) return true;
    const targetUser = userStore.getBySubscriptionEmail(normalized) || userStore.getByEmail(normalized) || null;
    if (!targetUser) return true;
    return String(targetUser.role || '').trim().toLowerCase() === 'user';
}

/**
 * 订阅邮件访问控制中间件 (只读)。
 * admin / operator / auditor 可查看所有订阅；
 * user 仅可访问与自己身份绑定的邮箱/用户名。
 */
function ensureEmailAccess(req, res, next) {
    const role = String(req.user?.role || '').trim().toLowerCase();
    const requestedEmail = normalizeEmail(req.params.email);
    const allowed = role === 'admin'
        || role === 'operator'
        || role === 'auditor'
        || canAccessSubscriptionEmail(req.user, requestedEmail, {
            findUserById: (id) => userStore.getById(id),
        });
    if (!allowed) {
        return res.status(403).json({
            success: false,
            msg: pickRequestText(req, '权限不足: 只能查看自己的订阅链接', 'Permission denied: you can only view your own subscription links'),
        });
    }
    next();
}

function ensureOperatorTargetUserAccess(req, res, next) {
    const role = String(req.user?.role || '').trim().toLowerCase();
    if (role === 'operator' && !canOperatorManageSubscriptionTarget(req.params.email)) {
        return res.status(403).json({
            success: false,
            msg: pickRequestText(req, '权限不足: 操作员仅可管理普通用户的订阅链接', 'Permission denied: operators can only manage subscriptions for user accounts'),
        });
    }
    next();
}

function ensureResetLinkAccess(req, res, next) {
    const role = String(req.user?.role || '').trim().toLowerCase();
    if (role === 'auditor') {
        return res.status(403).json({
            success: false,
            msg: pickRequestText(req, '权限不足: 审计员仅支持只读访问', 'Permission denied: auditors have read-only access'),
        });
    }
    if (role === 'operator') {
        if (!canOperatorManageSubscriptionTarget(req.params.email)) {
            return res.status(403).json({
                success: false,
                msg: pickRequestText(req, '权限不足: 操作员仅可重置普通用户的订阅链接', 'Permission denied: operators can only reset subscription links for user accounts'),
            });
        }
        return next();
    }
    return ensureEmailAccess(req, res, next);
}

const RECONSTRUCTED_PROTOCOLS = new Set(['vmess', 'vless', 'trojan', 'shadowsocks', 'hysteria', 'hysteria2', 'hy2', 'tuic', 'masque']);
const LINK_PATTERN = /^(vmess|vless|trojan|ss|hy2|hysteria2?|tuic|anytls|masque|socks5?|https?|http2|naive\+https|naive\+quic):\/\//i;
const MODE_SET = new Set(['auto', 'native', 'reconstructed']);
const POLICY_SCOPE_SET = new Set(['all', 'selected', 'none']);

function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

function resolveEffectivePolicyForEmail(email) {
    const normalizedEmail = normalizeEmail(email);
    const rawPolicy = userPolicyStore.get(normalizedEmail);
    const policyUser = userStore.getBySubscriptionEmail(normalizedEmail) || userStore.getByEmail(normalizedEmail) || null;
    const policyGroup = policyUser?.groupId ? userGroupStore.getById(policyUser.groupId) : null;
    return resolveEffectivePolicy(policyUser, rawPolicy, policyGroup);
}

function normalizeNonNegativeNumber(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return parsed;
}

function buildSubscriptionClientKeys(client: any = {}) {
    return Array.from(new Set(
        [
            client?.email,
            client?.id,
            client?.uuid,
            client?.password,
            client?.auth,
        ]
            .map((value) => String(value || '').trim().toLowerCase())
            .filter(Boolean)
    ));
}

function mergeInboundClientEntries(inbound: any = {}) {
    const clients = parseInboundClients(inbound);
    const stats = Array.isArray(inbound.clientStats) ? inbound.clientStats : [];
    const statIndex = new Map();

    stats.forEach((item) => {
        buildSubscriptionClientKeys(item).forEach((key) => {
            if (!statIndex.has(key)) {
                statIndex.set(key, item);
            }
        });
    });

    return clients.map((entry) => {
        const matchedStat = buildSubscriptionClientKeys(entry)
            .map((key) => statIndex.get(key))
            .find(Boolean);
        if (!matchedStat) return entry;
        return {
            ...entry,
            up: normalizeNonNegativeNumber(matchedStat.up),
            down: normalizeNonNegativeNumber(matchedStat.down),
        };
    });
}

function summarizeSubscriptionUsage(entries: any[] = [], policy: any = {}) {
    const summary = {
        uploadTrafficBytes: 0,
        downloadTrafficBytes: 0,
        usedTrafficBytes: 0,
        trafficLimitBytes: 0,
        remainingTrafficBytes: 0,
        expiryTime: 0,
    };
    const seenSuiClients = new Set();

    (Array.isArray(entries) ? entries : []).forEach((item) => {
        const entry = item?.entry || item || {};
        const serverId = String(item?.serverId || entry?.serverId || item?.inbound?.serverId || '').trim();
        const rawSuiClientId = entry?.suiClientId;
        const suiClientId = rawSuiClientId !== undefined && rawSuiClientId !== null && String(rawSuiClientId).trim() !== ''
            ? String(rawSuiClientId).trim()
            : '';
        const dedupKey = suiClientId ? `${serverId}:${suiClientId}` : '';
        const isDuplicateSuiClient = Boolean(dedupKey && seenSuiClients.has(dedupKey));
        if (dedupKey) {
            seenSuiClients.add(dedupKey);
        }
        if (!isDuplicateSuiClient) {
            summary.uploadTrafficBytes += normalizeNonNegativeNumber(entry.up);
            summary.downloadTrafficBytes += normalizeNonNegativeNumber(entry.down);
            // Note: 3x-ui's "totalGB" field is bytes despite the misleading name.
            summary.trafficLimitBytes += normalizeNonNegativeNumber(entry.totalGB);
        }
        const expiryTime = normalizeNonNegativeNumber(entry.expiryTime);
        if (expiryTime > 0 && (summary.expiryTime === 0 || expiryTime < summary.expiryTime)) {
            summary.expiryTime = expiryTime;
        }
    });

    summary.usedTrafficBytes = summary.uploadTrafficBytes + summary.downloadTrafficBytes;

    if (summary.trafficLimitBytes === 0) {
        summary.trafficLimitBytes = normalizeNonNegativeNumber(policy?.trafficLimitBytes);
    }
    if (summary.expiryTime === 0) {
        summary.expiryTime = normalizeNonNegativeNumber(policy?.expiryTime);
    }
    if (summary.trafficLimitBytes > 0) {
        summary.remainingTrafficBytes = Math.max(summary.trafficLimitBytes - summary.usedTrafficBytes, 0);
    }

    return summary;
}

function buildSubscriptionUserInfoHeader(summary: any = {}) {
    const upload = Math.max(0, Math.floor(normalizeNonNegativeNumber(summary.uploadTrafficBytes)));
    const download = Math.max(0, Math.floor(normalizeNonNegativeNumber(summary.downloadTrafficBytes)));
    const total = Math.max(0, Math.floor(normalizeNonNegativeNumber(summary.trafficLimitBytes)));
    const expire = Math.max(0, Math.floor(normalizeNonNegativeNumber(summary.expiryTime) / 1000));
    return `upload=${upload}; download=${download}; total=${total}; expire=${expire}`;
}

function normalizeMode(mode) {
    const normalized = String(mode || 'auto').trim().toLowerCase();
    return MODE_SET.has(normalized) ? normalized : 'auto';
}

function normalizeServerId(serverId) {
    const value = String(serverId || '').trim();
    return value || '';
}

function normalizePolicyScopeMode(mode, selectedItems: any[] = []) {
    const hasSelected = Array.isArray(selectedItems) && selectedItems.length > 0;
    const fallback = hasSelected ? 'selected' : 'all';
    const text = String(mode || '').trim().toLowerCase();
    if (!text) return fallback;
    if (!POLICY_SCOPE_SET.has(text)) return fallback;
    if (text === 'selected' && !hasSelected) return 'none';
    return text;
}

function verifyEmailSig(email, sig) {
    return verifyLegacyEmailSignature(email, sig);
}

function toPositiveInt(value, fallback) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.floor(parsed);
}

function resolveTtlDays(value) {
    const requested = toPositiveInt(value, config.subscription.defaultTtlDays);
    return Math.max(1, Math.min(requested, config.subscription.maxTtlDays));
}

function shouldIncludeGeoLookup(req) {
    const raw = req?.query?.withGeo;
    if (raw === undefined || raw === null || raw === '') return true;
    return normalizeBoolean(raw, true);
}

function appendQuery(url, query: any = {}) {
    const entries = Object.entries(query)
        .filter(([, value]) => value !== undefined && value !== null && String(value) !== '');
    if (entries.length === 0) return url;
    const qs = entries
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&');
    return `${url}${url.includes('?') ? '&' : '?'}${qs}`;
}

function getServerHost(serverUrl) {
    try {
        return new URL(serverUrl).hostname;
    } catch {
        return serverUrl;
    }
}

function sanitizeNodeLabel(value) {
    const text = String(value || '')
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return text.slice(0, 48);
}

function buildSafeTag(inbound) {
    const remark = sanitizeNodeLabel(inbound?.remark);
    const protocol = String(inbound?.protocol || 'node').trim().toUpperCase() || 'NODE';
    return remark || protocol;
}

function getTag(server, inbound, _email, extraBinding: any = null) {
    let tag = buildSafeTag(inbound);
    if (extraBinding) {
        const suffix = sanitizeNodeLabel(extraBinding.nodeLabel)
            || sanitizeNodeLabel(extraBinding.clientEmail)
            || '2';
        if (suffix && !tag.endsWith(suffix)) {
            tag = `${tag} - ${suffix}`;
        }
    }
    const explicitFlag = countryCodeToFlag(server?.countryCode);
    if (explicitFlag) {
        tag = formatFlaggedLabel(tag, explicitFlag);
    }
    return tag;
}

function sortInboundsForServer(serverId, inbounds: any[] = []) {
    return systemSettingsStore.sortInboundList(serverId, inbounds);
}

function sortServersForSubscription(servers: any[] = []) {
    const rows = Array.isArray(servers) ? [...servers] : [];
    const order = systemSettingsStore.getServerOrder();
    const orderIndex = new Map(order.map((id, index) => [String(id || '').trim(), index]));

    return rows.sort((left, right) => {
        const leftId = String(left?.id || '').trim();
        const rightId = String(right?.id || '').trim();
        const leftIndex = orderIndex.get(leftId);
        const rightIndex = orderIndex.get(rightId);
        const leftKnown = Number.isInteger(leftIndex);
        const rightKnown = Number.isInteger(rightIndex);

        if (leftKnown && rightKnown) return leftIndex - rightIndex;
        if (leftKnown) return -1;
        if (rightKnown) return 1;

        const leftLabel = String(left?.name || leftId);
        const rightLabel = String(right?.name || rightId);
        return leftLabel.localeCompare(rightLabel);
    });
}

function rewriteLinkFragment(link, label) {
    const raw = String(link || '').trim();
    if (!raw || !label) return raw;
    const hashIndex = raw.indexOf('#');
    if (hashIndex >= 0) {
        return `${raw.slice(0, hashIndex)}#${encodeURIComponent(label)}`;
    }
    return `${raw}#${encodeURIComponent(label)}`;
}

function rewriteNativeLinkLabel(link, label) {
    const raw = String(link || '').trim();
    if (!raw || !label) return raw;

    if (raw.startsWith('vmess://')) {
        const encoded = raw.slice('vmess://'.length).trim();
        if (!encoded) return raw;

        try {
            const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
            const padding = normalized.length % 4 === 0
                ? ''
                : '='.repeat(4 - (normalized.length % 4));
            const payload = Buffer.from(normalized + padding, 'base64').toString('utf8');
            const data = JSON.parse(payload);
            data.ps = label;
            return `vmess://${Buffer.from(JSON.stringify(data)).toString('base64')}`;
        } catch {
            return raw;
        }
    }

    return rewriteLinkFragment(raw, label);
}

function selectNativeSubIds(mode, allSubIds: any[] = [], fallbackSubIds: any[] = []) {
    const source = mode === 'native' ? allSubIds : (mode === 'auto' ? fallbackSubIds : []);
    return Array.from(new Set(
        (Array.isArray(source) ? source : [])
            .map((value) => String(value || '').trim())
            .filter(Boolean)
    ));
}

function setParamIfPresent(params, key, value) {
    if (value === undefined || value === null) return;
    const text = String(value);
    if (!text) return;
    params.set(key, text);
}

function firstNonEmpty(...values) {
    for (const value of values) {
        if (value === undefined || value === null) continue;
        const text = String(value);
        if (text) return text;
    }
    return '';
}

function toTrimmedList(value) {
    if (Array.isArray(value)) {
        return value
            .map((item) => String(item || '').trim())
            .filter(Boolean);
    }
    if (typeof value === 'string') {
        return value
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
    }
    return [];
}

function joinCsv(value) {
    if (Array.isArray(value)) {
        return value
            .map((item) => String(item || '').trim())
            .filter(Boolean)
            .join(',');
    }
    return String(value || '').trim();
}

function getHeaderValue(headers, name) {
    if (!headers) return '';
    const target = String(name || '').trim().toLowerCase();
    if (!target) return '';

    if (Array.isArray(headers)) {
        const found = headers.find((row) => String(row?.name || '').trim().toLowerCase() === target);
        return firstNonEmpty(found?.value);
    }

    if (typeof headers === 'object') {
        const key = Object.keys(headers).find((item) => String(item || '').trim().toLowerCase() === target);
        if (!key) return '';
        const value = headers[key];
        if (Array.isArray(value)) return firstNonEmpty(value.find(Boolean));
        return firstNonEmpty(value);
    }

    return '';
}

function buildXhttpHeaderMap(headers) {
    if (!headers) return null;
    const output = {};
    const pushHeader = (name, value) => {
        const key = String(name || '').trim();
        if (!key || key.toLowerCase() === 'host') return;
        const headerValue = Array.isArray(value)
            ? firstNonEmpty(value.find(Boolean))
            : firstNonEmpty(value);
        output[key] = headerValue;
    };

    if (Array.isArray(headers)) {
        headers.forEach((item) => pushHeader(item?.name, item?.value));
    } else if (typeof headers === 'object') {
        Object.entries(headers).forEach(([key, value]) => pushHeader(key, value));
    }

    return Object.keys(output).length > 0 ? output : null;
}

function buildXhttpExtra(xhttpSettings: any = {}) {
    if (!xhttpSettings || typeof xhttpSettings !== 'object') return null;
    const extra: Record<string, any> = {};
    const xPaddingBytes = firstNonEmpty(xhttpSettings.xPaddingBytes);
    if (xPaddingBytes) {
        extra.xPaddingBytes = xPaddingBytes;
    }

    if (xhttpSettings.xPaddingObfsMode === true) {
        extra.xPaddingObfsMode = true;
        ['xPaddingKey', 'xPaddingHeader', 'xPaddingPlacement', 'xPaddingMethod'].forEach((field) => {
            const value = firstNonEmpty(xhttpSettings[field]);
            if (value) extra[field] = value;
        });
    }

    const mode = firstNonEmpty(xhttpSettings.mode);
    if (mode) {
        extra.mode = mode;
    }

    [
        'sessionPlacement',
        'sessionKey',
        'seqPlacement',
        'seqKey',
        'uplinkDataPlacement',
        'uplinkDataKey',
        'scMaxEachPostBytes',
    ].forEach((field) => {
        const value = firstNonEmpty(xhttpSettings[field]);
        if (value) extra[field] = value;
    });

    const headers = buildXhttpHeaderMap(xhttpSettings.headers);
    if (headers) {
        extra.headers = headers;
    }

    const xmux = xhttpSettings.xmux || xhttpSettings.extra?.xmux;
    if (xmux && typeof xmux === 'object' && Object.keys(xmux).length > 0) {
        extra.xmux = xmux;
    }

    const downloadSettings = xhttpSettings.downloadSettings || xhttpSettings.extra?.downloadSettings;
    if (downloadSettings && typeof downloadSettings === 'object' && Object.keys(downloadSettings).length > 0) {
        extra.downloadSettings = downloadSettings;
    }

    const h2Params = xhttpSettings.h2Params || xhttpSettings.extra?.h2Params;
    if (h2Params && typeof h2Params === 'object' && Object.keys(h2Params).length > 0) {
        extra.h2Params = h2Params;
    }

    return Object.keys(extra).length > 0 ? extra : null;
}

function applyXhttpExtraToParams(xhttpSettings, params) {
    if (!xhttpSettings || typeof xhttpSettings !== 'object') return;
    setParamIfPresent(params, 'path', xhttpSettings.path || '/');
    setParamIfPresent(params, 'host', firstNonEmpty(
        xhttpSettings.host,
        getHeaderValue(xhttpSettings.headers, 'Host')
    ));
    setParamIfPresent(params, 'mode', xhttpSettings.mode);
    setParamIfPresent(params, 'x_padding_bytes', xhttpSettings.xPaddingBytes);

    const extra = buildXhttpExtra(xhttpSettings);
    if (extra) {
        params.set('extra', JSON.stringify(extra));
    }
}

function applyXhttpExtraToVmessObject(xhttpSettings, vmessObj) {
    if (!xhttpSettings || typeof xhttpSettings !== 'object' || !vmessObj) return;
    const xPaddingBytes = firstNonEmpty(xhttpSettings.xPaddingBytes);
    if (xPaddingBytes) {
        vmessObj.x_padding_bytes = xPaddingBytes;
    }
    const extra = buildXhttpExtra(xhttpSettings);
    if (extra) {
        Object.assign(vmessObj, extra);
    }
}

function getRealityParams(stream) {
    const rs = stream.realitySettings || {};
    const rsSettings = rs.settings || {};
    const serverNames = toTrimmedList(rs.serverNames);
    const shortIds = toTrimmedList(rs.shortIds);

    // Sanaei 3x-ui nests client-facing params under realitySettings.settings,
    // while other panel forks store them flat on realitySettings.
    const sni = firstNonEmpty(rsSettings.serverName, rs.serverName, serverNames[0]);
    const pbk = firstNonEmpty(rsSettings.publicKey, rs.publicKey);
    const fp = firstNonEmpty(rsSettings.fingerprint, rs.fingerprint, 'chrome');
    const sid = firstNonEmpty(shortIds[0]);
    const spx = firstNonEmpty(rsSettings.spiderX, rs.spiderX, '/');
    const pqv = firstNonEmpty(rsSettings.mldsa65Verify, rs.mldsa65Verify);

    return { sni, pbk, fp, sid, spx, pqv };
}

function applyTransportParams(params, stream) {
    const net = stream.network || 'tcp';
    if (net === 'ws') {
        params.set('path', stream.wsSettings?.path || '/');
        setParamIfPresent(params, 'host', firstNonEmpty(
            stream.wsSettings?.host,
            getHeaderValue(stream.wsSettings?.headers, 'Host')
        ));
    } else if (net === 'grpc') {
        setParamIfPresent(params, 'serviceName', stream.grpcSettings?.serviceName);
        setParamIfPresent(params, 'authority', stream.grpcSettings?.authority);
        if (stream.grpcSettings?.multiMode === true) {
            params.set('mode', 'multi');
        }
    } else if (net === 'tcp') {
        const headerType = stream.tcpSettings?.header?.type;
        if (headerType && headerType !== 'none') {
            params.set('headerType', headerType);
            if (headerType === 'http') {
                const request = stream.tcpSettings?.header?.request || {};
                const requestPaths = toTrimmedList(request.path);
                if (requestPaths.length > 0) {
                    params.set('path', requestPaths.join(','));
                }
                setParamIfPresent(params, 'host', getHeaderValue(request.headers, 'Host'));
            }
        }
    } else if (net === 'httpupgrade') {
        setParamIfPresent(params, 'path', stream.httpupgradeSettings?.path || '/');
        setParamIfPresent(params, 'host', firstNonEmpty(
            stream.httpupgradeSettings?.host,
            getHeaderValue(stream.httpupgradeSettings?.headers, 'Host')
        ));
    } else if (net === 'h2' || net === 'http') {
        const httpSettings = stream.httpSettings || {};
        setParamIfPresent(params, 'path', httpSettings.path || '/');
        const hosts = toTrimmedList(httpSettings.host);
        if (hosts.length > 0) {
            params.set('host', hosts.join(','));
        }
    } else if (net === 'xhttp') {
        applyXhttpExtraToParams(stream.xhttpSettings, params);
    } else if (net === 'kcp') {
        setParamIfPresent(params, 'seed', stream.kcpSettings?.seed);
        setParamIfPresent(params, 'headerType', stream.kcpSettings?.header?.type);
    } else if (net === 'quic') {
        setParamIfPresent(params, 'quicSecurity', stream.quicSettings?.security);
        setParamIfPresent(params, 'key', stream.quicSettings?.key);
        setParamIfPresent(params, 'headerType', stream.quicSettings?.header?.type);
    }
}

function buildVmessLink({ server, inbound, client, stream, diagnostics, extraBinding = null }: any) {
    const uuid = client.id || client.uuid;
    if (!uuid) {
        diagnostics.push('missing uuid');
        return null;
    }

    const net = stream.network || 'tcp';
    const security = stream.security || 'none';
    const realityServerNames = toTrimmedList(stream.realitySettings?.serverNames);
    const sni = stream.tlsSettings?.serverName
        || stream.realitySettings?.settings?.serverName
        || realityServerNames[0]
        || '';

    const rawScy = String(client.security || '').trim().toLowerCase();
    const vmessObj: Record<string, any> = {
        v: '2',
        ps: getTag(server, inbound, client.email || '', extraBinding),
        add: stripIpv6Brackets(getServerHost(server.url)),
        port: String(inbound.port),
        id: uuid,
        aid: String(client.alterId || 0),
        scy: (!rawScy || rawScy === 'none' || rawScy === 'zero') ? 'auto' : client.security,
        net,
        type: stream.tcpSettings?.header?.type || 'none',
        host: firstNonEmpty(stream.wsSettings?.host, getHeaderValue(stream.wsSettings?.headers, 'Host'))
            || (Array.isArray(stream.httpSettings?.host)
                ? stream.httpSettings.host.join(',')
                : (stream.httpSettings?.host || ''))
            || (net === 'grpc' ? firstNonEmpty(stream.grpcSettings?.authority) : '')
            || firstNonEmpty(stream.httpupgradeSettings?.host, getHeaderValue(stream.httpupgradeSettings?.headers, 'Host'))
            || firstNonEmpty(stream.xhttpSettings?.host, getHeaderValue(stream.xhttpSettings?.headers, 'Host')),
        path: stream.wsSettings?.path
            || stream.httpSettings?.path
            || stream.grpcSettings?.serviceName
            || stream.httpupgradeSettings?.path
            || stream.xhttpSettings?.path
            || '/',
        tls: security === 'none' ? '' : (security === 'reality' ? 'tls' : security),
        sni,
        alpn: Array.isArray(stream.tlsSettings?.alpn) ? stream.tlsSettings.alpn.join(',') : '',
    };

    const tlsFingerprint = firstNonEmpty(stream.tlsSettings?.settings?.fingerprint, stream.tlsSettings?.fingerprint);
    if (security === 'tls') {
        if (tlsFingerprint) vmessObj.fp = tlsFingerprint;
        if (stream.tlsSettings?.allowInsecure === true) {
            vmessObj.allowInsecure = 1;
        }
    } else if (security === 'reality') {
        const reality = getRealityParams(stream);
        if (!reality.sni || !reality.pbk || !reality.fp) {
            diagnostics.push('missing reality required params: sni/pbk/fp');
            return null;
        }
        vmessObj.sni = reality.sni;
        vmessObj.pbk = reality.pbk;
        vmessObj.fp = reality.fp;
        vmessObj.sid = reality.sid || '';
        vmessObj.spx = reality.spx || '/';
    }

    if (net === 'xhttp') {
        const xhttpMode = stream.xhttpSettings?.mode || vmessObj.type;
        vmessObj.type = xhttpMode;
        if (stream.xhttpSettings?.mode) {
            vmessObj.mode = stream.xhttpSettings.mode;
        }
        applyXhttpExtraToVmessObject(stream.xhttpSettings, vmessObj);
    }

    return `vmess://${Buffer.from(JSON.stringify(vmessObj)).toString('base64')}`;
}

function buildVlessLink({ server, inbound, client, stream, diagnostics, extraBinding = null }: any) {
    const uuid = client.id || client.uuid;
    if (!uuid) {
        diagnostics.push('missing uuid');
        return null;
    }

    const net = stream.network || 'tcp';
    const inboundSettings = parseJsonObjectLike(inbound.settings, {});
    const params = new URLSearchParams();
    params.set('type', net);
    params.set('encryption', firstNonEmpty(inboundSettings.encryption, client.encryption, 'none'));

    if ((net === 'tcp' || net === 'raw') && inbound.disableFlow !== true) {
        setParamIfPresent(params, 'flow', client.flow);
    }
    applyTransportParams(params, stream);

    const security = stream.security || 'none';
    if (security === 'tls') {
        params.set('security', 'tls');
        const realityServerNames = toTrimmedList(stream.realitySettings?.serverNames);
        const sni = stream.tlsSettings?.serverName
            || stream.realitySettings?.settings?.serverName
            || realityServerNames[0]
            || '';
        setParamIfPresent(params, 'sni', sni);
        const alpn = joinCsv(stream.tlsSettings?.alpn);
        if (alpn) {
            params.set('alpn', alpn);
        }
        const cipherSuites = firstNonEmpty(stream.tlsSettings?.cipherSuites, stream.tlsSettings?.settings?.cipherSuites);
        const fp = cipherSuites ? 'unsafe' : firstNonEmpty(stream.tlsSettings?.settings?.fingerprint);
        if (fp) {
            params.set('fp', fp);
        }
        if (cipherSuites) {
            params.set('cs', cipherSuites);
        }
        const ech = firstNonEmpty(stream.tlsSettings?.settings?.echConfigList);
        if (ech) {
            params.set('ech', ech);
        }
        const pcs = firstNonEmpty(stream.tlsSettings?.settings?.pinnedPeerCertSha256);
        if (pcs) {
            params.set('pcs', pcs);
        }
        const vcn = firstNonEmpty(stream.tlsSettings?.settings?.verifyPeerCertByName);
        if (vcn) {
            params.set('vcn', vcn);
        }
        if (stream.tlsSettings?.allowInsecure === true) {
            params.set('allowInsecure', '1');
        }
    } else if (security === 'reality') {
        params.set('security', 'reality');
        const { sni, pbk, fp, sid, spx, pqv } = getRealityParams(stream);
        if (!sni || !pbk || !fp) {
            diagnostics.push('missing reality required params: sni/pbk/fp');
            return null;
        }
        params.set('sni', sni);
        params.set('pbk', pbk);
        params.set('fp', fp);
        setParamIfPresent(params, 'sid', sid);
        params.set('spx', spx);
        setParamIfPresent(params, 'pqv', pqv);
        const alpn = joinCsv(stream.tlsSettings?.alpn);
        if (alpn) {
            params.set('alpn', alpn);
        }
    }

    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `vless://${encodeURIComponent(uuid)}@${getServerHost(server.url)}:${inbound.port}?${params.toString()}#${tag}`;
}

function buildTrojanLink({ server, inbound, client, stream, diagnostics, extraBinding = null }: any) {
    const password = client.password || client.id;
    if (!password) {
        diagnostics.push('missing password');
        return null;
    }

    const net = stream.network || 'tcp';
    const params = new URLSearchParams();
    params.set('type', net);
    applyTransportParams(params, stream);

    const security = stream.security || 'none';
    if (security === 'tls') {
        params.set('security', 'tls');
        const sni = stream.tlsSettings?.serverName || '';
        setParamIfPresent(params, 'sni', sni);
        const alpn = joinCsv(stream.tlsSettings?.alpn);
        if (alpn) {
            params.set('alpn', alpn);
        }
        const fp = firstNonEmpty(stream.tlsSettings?.settings?.fingerprint);
        if (fp) {
            params.set('fp', fp);
        }
        const ech = firstNonEmpty(stream.tlsSettings?.settings?.echConfigList);
        if (ech) {
            params.set('ech', ech);
        }
        if (stream.tlsSettings?.allowInsecure === true) {
            params.set('allowInsecure', '1');
        }
    } else if (security === 'reality') {
        params.set('security', 'reality');
        const { sni, pbk, fp, sid, spx, pqv } = getRealityParams(stream);
        if (!sni || !pbk || !fp) {
            diagnostics.push('missing reality required params: sni/pbk/fp');
            return null;
        }
        params.set('sni', sni);
        params.set('pbk', pbk);
        params.set('fp', fp);
        setParamIfPresent(params, 'sid', sid);
        params.set('spx', spx || '/');
        setParamIfPresent(params, 'pqv', pqv);
    }

    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `trojan://${encodeURIComponent(password)}@${getServerHost(server.url)}:${inbound.port}?${params.toString()}#${tag}`;
}

const SS2022_EIH_METHODS = new Set(['2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm']);

function buildShadowsocksLink({ server, inbound, client, settings, diagnostics, extraBinding = null }: any) {
    const method = client.method || settings.method;
    const password = client.password;
    if (!method || !password) {
        diagnostics.push('missing shadowsocks method or password');
        return null;
    }

    const normalizedMethod = String(method).trim().toLowerCase();
    const serverPassword = String(settings?.password || '').trim();
    const clientPassword = String(password).trim();
    const combinedPassword = SS2022_EIH_METHODS.has(normalizedMethod)
        && serverPassword
        && !clientPassword.includes(':')
        ? `${serverPassword}:${password}`
        : password;
    const userInfo = Buffer.from(`${method}:${combinedPassword}`).toString('base64url');
    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `ss://${userInfo}@${getServerHost(server.url)}:${inbound.port}#${tag}`;
}

/** First finalmask UDP mask of a type (3x-ui v3 keeps salamander obfs and udphop there). */
function findUdpMask(stream, type) {
    const masks = Array.isArray(stream?.finalmask?.udp) ? stream.finalmask.udp : [];
    return masks.find((mask) => mask && mask.type === type) || null;
}

function buildHysteria2Link({ server, inbound, client, settings, stream, diagnostics, extraBinding = null }: any) {
    const password = client.auth || client.password;
    if (!password) {
        diagnostics.push('missing hysteria2 password');
        return null;
    }

    const host = getServerHost(server.url);
    const params = new URLSearchParams();
    const tlsSettings = stream?.tlsSettings || {};

    const sni = tlsSettings.serverName || stream?.externalProxy?.[0]?.dest || '';
    if (sni) {
        params.set('sni', sni);
    }
    const alpn = joinCsv(tlsSettings.alpn);
    if (alpn) {
        params.set('alpn', alpn);
    }
    const fingerprint = tlsSettings.settings?.fingerprint || tlsSettings.fingerprint;
    if (fingerprint) {
        params.set('fp', fingerprint);
    }
    if (tlsSettings.allowInsecure === true || tlsSettings.settings?.allowInsecure === true) {
        params.set('insecure', '1');
    }
    const ech = firstNonEmpty(tlsSettings.settings?.echConfigList, tlsSettings.echConfigList);
    if (ech) {
        params.set('ech', normalizeEchConfigBase64(ech));
    }

    // Legacy catalog rows keep obfs in settings; 3x-ui v3 moved it to a salamander/packetSize finalmask.
    const salamanderPassword = findUdpMask(stream, 'salamander')?.settings?.password;
    const packetSizeSettings = findUdpMask(stream, 'packetSize')?.settings;
    const obfsType = settings?.obfs?.type
        || (salamanderPassword ? 'salamander' : '')
        || (packetSizeSettings ? 'gecko' : '');
    const obfsPassword = settings?.obfs?.password || salamanderPassword;
    if (obfsType) {
        params.set('obfs', obfsType);
        if (obfsPassword) {
            params.set('obfs-password', obfsPassword);
        }
        const minSize = packetSizeSettings?.minSize ?? settings?.obfs?.min_packet_size ?? settings?.obfs?.minSize;
        const maxSize = packetSizeSettings?.maxSize ?? settings?.obfs?.max_packet_size ?? settings?.obfs?.maxSize;
        if (minSize !== undefined && minSize !== null && String(minSize) !== '') {
            params.set('obfs-min-packet-size', String(minSize));
        }
        if (maxSize !== undefined && maxSize !== null && String(maxSize) !== '') {
            params.set('obfs-max-packet-size', String(maxSize));
        }
    }

    const hopPorts = String(
        findUdpMask(stream, 'udphop')?.settings?.remotePorts
        || stream?.finalmask?.quicParams?.udpHop?.ports
        || ''
    ).trim();
    if (hopPorts) {
        params.set('mport', hopPorts);
    }

    const queryStr = params.toString();
    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `hysteria2://${encodeURIComponent(password)}@${host}:${inbound.port}${queryStr ? `?${queryStr}` : ''}#${tag}`;
}

function masqueDialAlpn(offered: unknown): string {
    const list = toTrimmedList(offered).map((item) => item.toLowerCase());
    if (list.includes('h2') && !list.includes('h3')) return 'h2';
    return 'h3';
}

function buildMasqueLink({ server, inbound, client, stream, diagnostics, extraBinding = null }: any) {
    const email = String(client?.email || '').trim();
    const password = String(client?.password || '').trim();
    if (!password) {
        diagnostics.push('missing masque password');
        return null;
    }

    const host = getServerHost(server.url);
    const params = new URLSearchParams();
    params.set('type', 'masque');
    params.set('security', 'tls');

    const tlsSettings = stream?.tlsSettings || {};
    const sni = firstNonEmpty(tlsSettings.serverName, stream?.externalProxy?.[0]?.dest);
    if (sni) params.set('sni', sni);
    params.set('alpn', masqueDialAlpn(tlsSettings.alpn));
    const fp = firstNonEmpty(tlsSettings.settings?.fingerprint, tlsSettings.fingerprint);
    if (fp) params.set('fp', fp);
    const ech = firstNonEmpty(tlsSettings.settings?.echConfigList, tlsSettings.echConfigList);
    if (ech) params.set('ech', normalizeEchConfigBase64(ech));
    const pcs = firstNonEmpty(tlsSettings.settings?.pinnedPeerCertSha256);
    if (pcs) params.set('pcs', pcs);
    const vcn = firstNonEmpty(tlsSettings.settings?.verifyPeerCertByName);
    if (vcn) params.set('vcn', vcn);
    if (tlsSettings.allowInsecure === true || tlsSettings.settings?.allowInsecure === true) {
        params.set('allowInsecure', '1');
    }

    const masquePath = firstNonEmpty(stream?.masqueSettings?.path, '/.well-known/masque/ip/*/*/');
    if (masquePath) params.set('path', masquePath);

    const basicCreds = Buffer.from(`${email}:${password}`, 'utf8').toString('base64');
    params.set('headers', JSON.stringify({ Authorization: `Basic ${basicCreds}` }));

    // 3x-ui v3.13.0: v2rayNG decodes '+' literally instead of space inside Basic Authorization header.
    const queryStr = params.toString().replace(/\+/g, '%20');
    const tag = encodeURIComponent(getTag(server, inbound, email, extraBinding));
    return `masque://${host}:${inbound.port}?${queryStr}#${tag}`;
}

function buildTuicLink({ server, inbound, client, settings, stream, diagnostics, extraBinding = null }: any) {
    const uuid = client.uuid || client.id;
    const password = client.password;
    if (!uuid || !password) {
        diagnostics.push('missing tuic uuid or password');
        return null;
    }

    const host = getServerHost(server.url);
    const params = new URLSearchParams();

    // 3x-ui v3.8+ runs a native TUIC server configured under settings.server.
    const tuicServer = settings?.server || {};
    const sni = tuicServer.sni || stream?.tlsSettings?.serverName || stream?.externalProxy?.[0]?.dest || '';
    if (sni) {
        params.set('sni', sni);
    }
    const alpn = joinCsv(tuicServer.alpn || settings?.alpn || stream?.tlsSettings?.alpn || ['h3']);
    if (alpn) {
        params.set('alpn', alpn);
    }
    if (stream?.tlsSettings?.allowInsecure === true) {
        params.set('allow_insecure', '1');
    }
    const congestionControl = tuicServer.congestion_control || settings?.congestion_control;
    if (congestionControl) {
        params.set('congestion_control', congestionControl);
    }
    const udpRelayMode = tuicServer.udp_relay_mode || settings?.udp_relay_mode;
    if (udpRelayMode) {
        params.set('udp_relay_mode', udpRelayMode);
    }
    if (tuicServer.zero_rtt_handshake === true || settings?.zero_rtt_handshake === true) {
        params.set('zero-rtt', '1');
    }

    const queryStr = params.toString();
    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `tuic://${encodeURIComponent(uuid)}:${encodeURIComponent(password)}@${host}:${inbound.port}${queryStr ? `?${queryStr}` : ''}#${tag}`;
}

function buildHysteria1Link({ server, inbound, client, settings, stream, diagnostics, extraBinding = null }: any) {
    const auth = client.auth || client.password || client.auth_str || settings?.auth_str;
    if (!auth) {
        diagnostics.push('missing hysteria auth');
        return null;
    }
    const host = getServerHost(server.url);
    const params = new URLSearchParams();
    params.set('auth', String(auth));
    const tlsSettings = stream?.tlsSettings || {};
    const sni = tlsSettings.serverName || stream?.externalProxy?.[0]?.dest || '';
    if (sni) params.set('peer', sni);
    const alpn = joinCsv(tlsSettings.alpn);
    if (alpn) params.set('alpn', alpn);
    if (tlsSettings.allowInsecure === true || tlsSettings.settings?.allowInsecure === true) {
        params.set('insecure', '1');
    }
    if (settings?.up_mbps) params.set('upmbps', String(settings.up_mbps));
    if (settings?.down_mbps) params.set('downmbps', String(settings.down_mbps));
    if (settings?.obfs && typeof settings.obfs === 'string') {
        params.set('obfsParam', settings.obfs);
    }
    const queryStr = params.toString();
    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `hysteria://${host}:${inbound.port}${queryStr ? `?${queryStr}` : ''}#${tag}`;
}

function buildClientLink({ server, inbound, client, settings, stream, diagnostics, extraBinding = null }: any) {
    switch ((inbound.protocol || '').toLowerCase()) {
        case 'vmess':
            return buildVmessLink({ server, inbound, client, stream, diagnostics, extraBinding });
        case 'vless':
            return buildVlessLink({ server, inbound, client, stream, diagnostics, extraBinding });
        case 'trojan':
            return buildTrojanLink({ server, inbound, client, stream, diagnostics, extraBinding });
        case 'shadowsocks':
            return buildShadowsocksLink({ server, inbound, client, settings, diagnostics, extraBinding });
        // 3x-ui v3 stores Hysteria2 as `hysteria` (version 2); s-ui distinguishes `hysteria` (v1) vs `hysteria2`.
        case 'hysteria':
            if (Number(settings?.version) === 1 || (server?.panelType === 'sui' && Number(settings?.version) !== 2)) {
                return buildHysteria1Link({ server, inbound, client, settings, stream, diagnostics, extraBinding });
            }
            return buildHysteria2Link({ server, inbound, client, settings, stream, diagnostics, extraBinding });
        case 'hysteria2':
        case 'hy2':
            return buildHysteria2Link({ server, inbound, client, settings, stream, diagnostics, extraBinding });
        case 'tuic':
            return buildTuicLink({ server, inbound, client, settings, stream, diagnostics, extraBinding });
        case 'masque':
            return buildMasqueLink({ server, inbound, client, stream, diagnostics, extraBinding });
        default:
            return null;
    }
}

function parseSubscriptionLinks(rawPayload) {
    const payload = String(rawPayload || '').trim();
    if (!payload) return [];

    const splitLines = (text) => text
        .split(/\r?\n/g)
        .map((line) => line.trim())
        .filter((line) => line && LINK_PATTERN.test(line));

    const directLines = splitLines(payload);
    if (directLines.length > 0) return directLines;

    const compact = payload.replace(/\s+/g, '');
    const normalizedBase64 = compact.replace(/-/g, '+').replace(/_/g, '/');
    const base64Like = normalizedBase64.length >= 16 && /^[A-Za-z0-9+/=]+$/.test(normalizedBase64);
    if (!base64Like) return [];

    try {
        const padding = normalizedBase64.length % 4 === 0
            ? ''
            : '='.repeat(4 - (normalizedBase64.length % 4));
        const decoded = Buffer.from(normalizedBase64 + padding, 'base64').toString('utf8');
        return splitLines(decoded);
    } catch {
        return [];
    }
}

function isNativeLinkAllowedByPolicy(link: string, protocolScopeMode: string = 'all', allowedProtocols: Set<string> = new Set()): boolean {
    const mode = String(protocolScopeMode || 'all').trim().toLowerCase();
    if (mode === 'none') return false;
    if (mode !== 'selected') return true;
    const raw = String(link || '').trim();
    const schemeMatch = raw.match(/^([a-z0-9+.-]+):\/\//i);
    if (!schemeMatch) return false;
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'ss') {
        return allowedProtocols.has('shadowsocks') || allowedProtocols.has('ss');
    }
    if (scheme === 'hy2' || scheme === 'hysteria2' || scheme === 'hysteria') {
        return allowedProtocols.has('hysteria2') || allowedProtocols.has('hy2') || allowedProtocols.has('hysteria');
    }
    if (scheme === 'socks' || scheme === 'socks5') {
        return allowedProtocols.has('socks') || allowedProtocols.has('mixed');
    }
    if (scheme === 'http' || scheme === 'https' || scheme === 'http2') {
        return allowedProtocols.has('http') || allowedProtocols.has('mixed');
    }
    if (scheme === 'naive+https' || scheme === 'naive+quic') {
        return allowedProtocols.has('naive');
    }
    return allowedProtocols.has(scheme);
}

const SUBSCRIPTION_SERVER_FETCH_TIMEOUT_MS = 8_000;
const SUBSCRIPTION_NATIVE_LINK_TIMEOUT_MS = 6_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
    if (!(timeoutMs > 0)) return promise;
    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(timeoutMessage));
        }, timeoutMs);
        if (typeof timer?.unref === 'function') {
            timer.unref();
        }
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

async function collectNativeLinks({
    client,
    subIds,
    serverMeta,
    perServer,
    warnings,
    protocolScopeMode = 'all',
    allowedProtocols = new Set(),
    subIdExtraLabels = new Map(),
    timeoutMs = SUBSCRIPTION_NATIVE_LINK_TIMEOUT_MS,
}: {
    client: any;
    subIds: any[];
    serverMeta: any;
    perServer: any;
    warnings: any[];
    protocolScopeMode?: string;
    allowedProtocols?: Set<string>;
    subIdExtraLabels?: Map<string, string>;
    timeoutMs?: number;
}) {
    const links = new Set();
    const explicitFlag = countryCodeToFlag(serverMeta?.countryCode);
    const settled = await Promise.all(
        subIds.map(async (subId) => {
            try {
                const response = await withTimeout<any>(
                    client.get(`/sub/${encodeURIComponent(subId)}`, {
                        responseType: 'text',
                        transformResponse: [(data) => data],
                        timeout: timeoutMs,
                    }),
                    timeoutMs + 500,
                    `native subscription timeout after ${timeoutMs}ms`
                );
                const payload = typeof response.data === 'string'
                    ? response.data
                    : Buffer.from(response.data || '').toString('utf8');
                const parsed = parseSubscriptionLinks(payload);
                return { subId, parsed, error: null };
            } catch (error) {
                return { subId, parsed: [], error };
            }
        })
    );

    for (const item of settled) {
        const { subId, parsed, error } = item;
        if (error) {
            const reason = `native subscription failed for subId=${subId}: ${error.message}`;
            const detail = {
                type: 'native-error',
                server: serverMeta.name,
                subId,
                reason,
            };
            warnings.push(detail);
            perServer.warnings.push(detail);
            continue;
        }
        if (parsed.length === 0) {
            const reason = `native subscription returned no parseable links for subId=${subId}`;
            const detail = {
                type: 'native-empty',
                server: serverMeta.name,
                subId,
                reason,
            };
            warnings.push(detail);
            perServer.warnings.push(detail);
            continue;
        }

        const extraSuffix = sanitizeNodeLabel(subIdExtraLabels.get(String(subId || '').trim()));
        parsed
            .filter((line) => isNativeLinkAllowedByPolicy(line, protocolScopeMode, allowedProtocols))
            .forEach((line) => {
                let label = `NODE-${links.size + 1}`;
                if (extraSuffix) {
                    label = `${label} - ${extraSuffix}`;
                }
                if (explicitFlag) {
                    label = formatFlaggedLabel(label, explicitFlag);
                }
                links.add(rewriteNativeLinkLabel(line, label));
            });
    }
    return Array.from(links);
}

// s-ui generates every link itself (including addresses, TLS and transports NMS
// cannot rebuild), so those panels hand them over on each client entry.
function extractPanelShareLinks(entry) {
    return (Array.isArray(entry?.shareLinks) ? entry.shareLinks : [])
        .map((link) => String(link || '').trim())
        .filter((link) => link && LINK_PATTERN.test(link));
}

function labelPanelShareLinks(server, inbound, shareLinks: string[] = [], extraBinding: any = null) {
    const base = getTag(server, inbound, '', extraBinding);
    return shareLinks.map((link, index) => rewriteNativeLinkLabel(link, index === 0 ? base : `${base}-${index + 1}`));
}

function isClientEnabled(entry) {
    return entry?.enable !== false;
}

function isClientExpired(entry, nowTs) {
    const expiry = Number(entry?.expiryTime || 0);
    if (!Number.isFinite(expiry) || expiry <= 0) return false;
    return expiry <= nowTs;
}

async function collectByServer(serverMeta, normalizedEmail, mode, options: any = {}) {
    const allowedServerIdList = Array.isArray(options.policy?.allowedServerIds) ? options.policy.allowedServerIds : [];
    const allowedProtocolList = Array.isArray(options.policy?.allowedProtocols) ? options.policy.allowedProtocols : [];
    const blockedServerIdList = Array.isArray(options.policy?.blockedServerIds) ? options.policy.blockedServerIds : [];
    const serverScopeMode = normalizePolicyScopeMode(options.policy?.serverScopeMode, allowedServerIdList);
    const protocolScopeMode = normalizePolicyScopeMode(options.policy?.protocolScopeMode, allowedProtocolList);
    const allowedServerIds = new Set<string>(allowedServerIdList.map((item) => String(item || '').trim()).filter(Boolean));
    const allowedProtocols = new Set<string>(allowedProtocolList.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean));
    const blockedServerIds = new Set<string>(blockedServerIdList.map((item) => String(item || '').trim()).filter(Boolean));
    const nowTs = Number(options.nowTs || Date.now());
    const serverTimeoutMs = Number(options.serverTimeoutMs ?? SUBSCRIPTION_SERVER_FETCH_TIMEOUT_MS);

    const perServer = {
        serverId: serverMeta.id,
        server: serverMeta.name,
        matchedClientsRaw: 0,
        matchedClientsActive: 0,
        filteredExpired: 0,
        filteredDisabled: 0,
        filteredByPolicy: 0,
        nativeLinks: 0,
        reconstructedLinks: 0,
        filteredByFailover: 0,
        usedTrafficBytes: 0,
        trafficLimitBytes: 0,
        remainingTrafficBytes: 0,
        expiryTime: 0,
        warnings: [],
    };
    const warnings = [];
    const skipped = [];
    const links = new Set();
    let nativeLinks = [];
    let reconstructedLinks = [];

    if (serverScopeMode === 'none') {
        const detail = {
            type: 'policy-server-denied',
            server: serverMeta.name,
            reason: 'server scope mode is none',
        };
        perServer.filteredByPolicy = 1;
        perServer.warnings.push(detail);
        warnings.push(detail);
        return {
            links: [],
            skipped,
            warnings,
            perServer,
        };
    }

    if (blockedServerIds.has(serverMeta.id)) {
        const detail = {
            type: 'policy-server-denied',
            server: serverMeta.name,
            reason: `server ${serverMeta.id} is blocked`,
        };
        perServer.filteredByPolicy = 1;
        perServer.warnings.push(detail);
        warnings.push(detail);
        return {
            links: [],
            skipped,
            warnings,
            perServer,
        };
    }

    if (serverScopeMode === 'selected' && !allowedServerIds.has(serverMeta.id)) {
        const detail = {
            type: 'policy-server-denied',
            server: serverMeta.name,
            reason: `server ${serverMeta.id} not in allowedServerIds`,
        };
        perServer.filteredByPolicy = 1;
        perServer.warnings.push(detail);
        warnings.push(detail);
        return {
            links: [],
            skipped,
            warnings,
            perServer,
        };
    }

    try {
        let client = null;
        const panelSnapshot = await withTimeout(
            getServerPanelSnapshot(serverMeta, {
                includeOnlines: false,
                allowStale: true,
            }),
            serverTimeoutMs,
            `server snapshot timed out after ${serverTimeoutMs}ms`
        );
        const inbounds = sortInboundsForServer(serverMeta.id, panelSnapshot?.inbounds || []);
        const serverIsSui = isSuiPanelServer(serverMeta) || inbounds.some((item) => isSuiPanelContext(item));
        const hasInboundScopePolicy = (Array.isArray(options.policy?.allowedInboundKeys) && options.policy.allowedInboundKeys.length > 0)
            || (Array.isArray(options.policy?.blockedInboundKeys) && options.policy.blockedInboundKeys.length > 0);
        let hasExcludedInbound = false;
        const matchedEntries = [];
        const panelLinks = [];
        const subIds = new Set();
        const fallbackSubIds = new Set();
        const subIdExtraLabels = new Map<string, string>();
        const serverExtraClients = (Array.isArray(options.extraClients) ? options.extraClients : [])
            .filter((item: any) => String(item?.serverId || '').trim() === String(serverMeta.id || '').trim());

        for (const inbound of inbounds) {
            if (
                inbound?.excludeFromSub === true
                || inbound?.hiddenFromUsers === true
                || systemSettingsStore.isInboundHidden(serverMeta.id, inbound?.id)
            ) {
                hasExcludedInbound = true;
                continue;
            }
            if (
                options.excludedInboundKeys instanceof Set
                && options.excludedInboundKeys.has(`${serverMeta.id}:${inbound?.id}`)
            ) {
                hasExcludedInbound = true;
                perServer.filteredByFailover = Number(perServer.filteredByFailover || 0) + 1;
                continue;
            }
            if (inbound?.enable === false) continue;
            const protocol = String(inbound.protocol || '').toLowerCase();
            const settings = parseJsonObjectLike(inbound.settings, {});
            const stream = parseJsonObjectLike(inbound.streamSettings, {});
            const clients = mergeInboundClientEntries(inbound);

            for (const entry of clients) {
                const entryEmail = normalizeEmail(entry.email);
                const isPrimaryMatch = entryEmail === normalizedEmail;
                const matchedExtraBinding = !isPrimaryMatch && entryEmail
                    ? serverExtraClients.find((binding: any) => (
                        normalizeEmail(binding?.clientEmail) === entryEmail
                        && (!binding?.inboundId || String(binding.inboundId) === String(inbound.id))
                    )) || null
                    : null;
                if (!isPrimaryMatch && !matchedExtraBinding) continue;
                perServer.matchedClientsRaw += 1;

                if (!isClientEnabled(entry)) {
                    perServer.filteredDisabled += 1;
                    continue;
                }
                if (isClientExpired(entry, nowTs)) {
                    perServer.filteredExpired += 1;
                    continue;
                }
                if (protocolScopeMode === 'none') {
                    perServer.filteredByPolicy += 1;
                    continue;
                }
                const isProtocolAllowed = protocolScopeMode !== 'selected'
                    || allowedProtocols.has(protocol)
                    || (
                        (protocol === 'hysteria' || protocol === 'hysteria2' || protocol === 'hy2')
                        && (allowedProtocols.has('hysteria') || allowedProtocols.has('hysteria2') || allowedProtocols.has('hy2'))
                    );
                if (!isProtocolAllowed) {
                    perServer.filteredByPolicy += 1;
                    continue;
                }
                if (!isInboundAllowedByPolicy(options.policy, serverMeta.id, inbound.id)) {
                    perServer.filteredByPolicy += 1;
                    continue;
                }

                const shareLinks = extractPanelShareLinks(entry);
                const trimmedSubId = entry.subId ? String(entry.subId).trim() : '';
                if (trimmedSubId && matchedExtraBinding) {
                    const extraLabel = sanitizeNodeLabel(matchedExtraBinding.nodeLabel)
                        || sanitizeNodeLabel(matchedExtraBinding.clientEmail);
                    if (extraLabel) {
                        subIdExtraLabels.set(trimmedSubId, extraLabel);
                    }
                }
                matchedEntries.push({
                    serverId: serverMeta.id,
                    inbound,
                    protocol,
                    entry,
                    settings,
                    stream,
                    shareLinks,
                    extraBinding: matchedExtraBinding,
                    subId: trimmedSubId,
                });
                if (shareLinks.length > 0 && mode !== 'reconstructed') {
                    labelPanelShareLinks(serverMeta, inbound, shareLinks, matchedExtraBinding).forEach((link) => {
                        panelLinks.push(link);
                        links.add(link);
                    });
                    continue;
                }
                if (trimmedSubId && !serverIsSui) subIds.add(trimmedSubId);
            }
        }

        perServer.matchedClientsActive = matchedEntries.length;
        Object.assign(perServer, summarizeSubscriptionUsage(matchedEntries));

        const shouldReconstruct = mode === 'auto' || mode === 'reconstructed';

        if (shouldReconstruct) {
            for (const item of matchedEntries) {
                if (mode !== 'reconstructed' && item.shareLinks.length > 0) continue;
                if (!RECONSTRUCTED_PROTOCOLS.has(item.protocol)) {
                    const reason = `unsupported protocol for reconstruction: ${item.protocol}`;
                    const detail = {
                        type: 'reconstructed-unsupported-protocol',
                        server: serverMeta.name,
                        inboundId: item.inbound.id,
                        protocol: item.protocol,
                        email: item.entry.email,
                        reason,
                    };
                    warnings.push(detail);
                    perServer.warnings.push(detail);
                    if (item.subId && !serverIsSui) fallbackSubIds.add(item.subId);
                    continue;
                }

                const diagnostics = [];
                const link = buildClientLink({
                    server: serverMeta,
                    inbound: item.inbound,
                    client: item.entry,
                    settings: item.settings,
                    stream: item.stream,
                    diagnostics,
                    extraBinding: item.extraBinding || null,
                });

                if (!link) {
                    skipped.push({
                        server: serverMeta.name,
                        inboundId: item.inbound.id,
                        protocol: item.protocol,
                        email: item.entry.email,
                        reason: diagnostics.length > 0
                            ? diagnostics.join('; ')
                            : 'unsupported or missing parameters',
                    });
                    if (item.subId && !serverIsSui) fallbackSubIds.add(item.subId);
                    continue;
                }

                reconstructedLinks.push(link);
                links.add(link);
            }
        }

        const hasPolicyExcludes = hasExcludedInbound
            || perServer.filteredByPolicy > 0
            || protocolScopeMode !== 'all'
            || hasInboundScopePolicy;
        const nativeCandidateSubIds = (serverIsSui || hasExcludedInbound || hasInboundScopePolicy || protocolScopeMode === 'none')
            ? []
            : Array.from(subIds);
        const fallbackCandidateSubIds = (serverIsSui || hasPolicyExcludes)
            ? []
            : Array.from(fallbackSubIds);
        const nativeSubIds = selectNativeSubIds(mode, nativeCandidateSubIds, fallbackCandidateSubIds);
        const shouldCollectNative = nativeSubIds.length > 0;
        if (shouldCollectNative) {
            client = await ensureAuthenticated(serverMeta.id);
            nativeLinks = await collectNativeLinks({
                client,
                subIds: nativeSubIds,
                serverMeta,
                perServer,
                warnings,
                protocolScopeMode,
                allowedProtocols,
                subIdExtraLabels,
            });
            nativeLinks.forEach((link) => links.add(link));
        }
        perServer.nativeLinks = nativeLinks.length + panelLinks.length;

        perServer.reconstructedLinks = reconstructedLinks.length;
        return {
            links: Array.from(links),
            skipped,
            warnings,
            perServer,
        };
    } catch (error) {
        const detail = {
            type: 'server-fetch-error',
            server: serverMeta.name,
            reason: error.message,
        };
        perServer.warnings.push(detail);
        warnings.push(detail);
        return {
            links: [],
            skipped,
            warnings,
            perServer,
        };
    }
}

const MERGED_LINKS_CACHE = new Map<string, { value: any; timestamp: number }>();
const MERGED_LINKS_IN_FLIGHT = new Map<string, Promise<any>>();
const MERGED_LINKS_CACHE_TTL_MS = 15_000;
const MERGED_LINKS_CACHE_MAX_ENTRIES = 500;

function invalidateMergedLinksCache(email: string = ''): void {
    if (!email) {
        MERGED_LINKS_CACHE.clear();
        MERGED_LINKS_IN_FLIGHT.clear();
        return;
    }
    const norm = normalizeEmail(email);
    for (const key of Array.from(MERGED_LINKS_CACHE.keys())) {
        if (key.startsWith(`${norm}:`)) {
            MERGED_LINKS_CACHE.delete(key);
        }
    }
    for (const key of Array.from(MERGED_LINKS_IN_FLIGHT.keys())) {
        if (key.startsWith(`${norm}:`)) {
            MERGED_LINKS_IN_FLIGHT.delete(key);
        }
    }
}

function getMergedLinksCacheEntry(cacheKey: string, now: number = Date.now()) {
    const entry = MERGED_LINKS_CACHE.get(cacheKey);
    if (!entry) return null;
    if ((now - entry.timestamp) >= MERGED_LINKS_CACHE_TTL_MS) {
        MERGED_LINKS_CACHE.delete(cacheKey);
        return null;
    }
    MERGED_LINKS_CACHE.delete(cacheKey);
    MERGED_LINKS_CACHE.set(cacheKey, entry);
    return entry.value;
}

function setMergedLinksCacheEntry(cacheKey: string, value: any, now: number = Date.now()) {
    if (MERGED_LINKS_CACHE.has(cacheKey)) {
        MERGED_LINKS_CACHE.delete(cacheKey);
    } else if (MERGED_LINKS_CACHE.size >= MERGED_LINKS_CACHE_MAX_ENTRIES) {
        for (const [k, item] of MERGED_LINKS_CACHE.entries()) {
            if (!item || (now - item.timestamp) >= MERGED_LINKS_CACHE_TTL_MS) {
                MERGED_LINKS_CACHE.delete(k);
            }
        }
        while (MERGED_LINKS_CACHE.size >= MERGED_LINKS_CACHE_MAX_ENTRIES) {
            const oldestKey = MERGED_LINKS_CACHE.keys().next().value;
            if (oldestKey === undefined) break;
            MERGED_LINKS_CACHE.delete(oldestKey);
        }
    }
    MERGED_LINKS_CACHE.set(cacheKey, { value, timestamp: now });
}

async function buildMergedLinksByEmail(email, options: any = {}) {
    const normalizedEmail = normalizeEmail(email);
    const mode = normalizeMode(options.mode);
    const requestedServerId = normalizeServerId(options.serverId);
    const bypassCache = options.bypassCache === true;
    const applyFailover = options.applyFailover !== false;
    const cacheKey = `${normalizedEmail}:${mode}:${requestedServerId || 'all'}:${applyFailover ? 'fo1' : 'fo0'}`;

    if (normalizedEmail && !bypassCache) {
        const cached = getMergedLinksCacheEntry(cacheKey);
        if (cached) return cached;
        const inFlight = MERGED_LINKS_IN_FLIGHT.get(cacheKey);
        if (inFlight) return inFlight;
    }

    const work = computeMergedLinksByEmail(normalizedEmail, mode, requestedServerId, options)
        .then((result) => {
            if (normalizedEmail && !bypassCache && !result?.serverNotFound) {
                setMergedLinksCacheEntry(cacheKey, result);
            }
            return result;
        })
        .finally(() => {
            if (MERGED_LINKS_IN_FLIGHT.get(cacheKey) === work) {
                MERGED_LINKS_IN_FLIGHT.delete(cacheKey);
            }
        });

    if (normalizedEmail && !bypassCache) {
        MERGED_LINKS_IN_FLIGHT.set(cacheKey, work);
    }
    return work;
}

async function computeMergedLinksByEmail(normalizedEmail, mode, requestedServerId, options: any = {}) {
    const nowTs = Date.now();
    const policy = resolveEffectivePolicyForEmail(normalizedEmail);
    const policyAllowedServerIds = Array.isArray(policy.allowedServerIds) ? policy.allowedServerIds : [];
    const policyAllowedProtocols = Array.isArray(policy.allowedProtocols) ? policy.allowedProtocols : [];
    const policyBlockedServerIds = Array.isArray(policy.blockedServerIds) ? policy.blockedServerIds : [];
    const policyServerScopeMode = normalizePolicyScopeMode(policy.serverScopeMode, policyAllowedServerIds);
    const policyProtocolScopeMode = normalizePolicyScopeMode(policy.protocolScopeMode, policyAllowedProtocols);
    const policyRestrictive = policyServerScopeMode !== 'all'
        || policyProtocolScopeMode !== 'all'
        || (Array.isArray(policy.allowedInboundKeys) && policy.allowedInboundKeys.length > 0)
        || (Array.isArray(policy.blockedServerIds) && policy.blockedServerIds.length > 0)
        || (Array.isArray(policy.blockedInboundKeys) && policy.blockedInboundKeys.length > 0);
    if (!normalizedEmail) {
        return {
            links: [],
            skipped: [],
            warnings: [],
            perServer: [],
            sourceMode: 'none',
            mode,
            serverNotFound: false,
            matchedClientsRaw: 0,
            matchedClientsActive: 0,
            filteredExpired: 0,
            filteredDisabled: 0,
            filteredByPolicy: 0,
            subscriptionActive: false,
            inactiveReason: 'email-required',
            policy,
        };
    }

    const links = new Set();
    const skipped = [];
    const warnings = [];
    const perServer = [];

    const applyFailover = options.applyFailover !== false;
    const automationCfg = typeof systemSettingsStore.getAutomation === 'function'
        ? systemSettingsStore.getAutomation()
        : {};
    const failoverActive = applyFailover && automationCfg.failoverEnabled !== false;
    const hideMaintenance = failoverActive && automationCfg.failoverHideMaintenanceNodes !== false;
    const excludedInboundKeys = failoverActive ? inboundPortProbeService.getExcludedInboundKeys() : new Set<string>();

    const clusterStatus = getCachedClusterStatusSnapshot()?.items || [];
    const statusByServerId = new Map<string, any>();
    clusterStatus.forEach((item: any) => {
        if (item?.serverId) statusByServerId.set(String(item.serverId), item);
    });
    const unreachableServerIds = new Set(
        clusterStatus
            .filter((item: any) => item.health === UNREACHABLE || item.reasonCode === 'auth_failed')
            .map((item: any) => item.serverId)
    );
    const maintenanceServerIds = new Set(
        clusterStatus
            .filter((item: any) => item.health === MAINTENANCE)
            .map((item: any) => item.serverId)
    );

    const allServers = serverStore.getAll();
    allServers.forEach((srv: any) => {
        const h = String(srv?.health || '').trim().toLowerCase();
        if (h === MAINTENANCE) maintenanceServerIds.add(srv.id);
        if (h === UNREACHABLE) unreachableServerIds.add(srv.id);
    });

    const requestedMatches = requestedServerId
        ? allServers.filter((item) => item.id === requestedServerId)
        : allServers;
    const serverNotFound = Boolean(requestedServerId && requestedMatches.length === 0);

    let excludedByHealth = 0;
    let excludedByMaintenance = 0;
    const scopedServers = requestedMatches.filter((item) => {
        if (failoverActive && unreachableServerIds.has(item.id)) {
            excludedByHealth += 1;
            return false;
        }
        if (hideMaintenance && maintenanceServerIds.has(item.id)) {
            excludedByMaintenance += 1;
            return false;
        }
        return true;
    });
    const servers = sortServersForSubscription(scopedServers);
    const requestedBlockedByPolicy = requestedServerId
        && (
            policyServerScopeMode === 'none'
            || (policyServerScopeMode === 'selected' && !policyAllowedServerIds.includes(requestedServerId))
            || policyBlockedServerIds.includes(requestedServerId)
        );

    const emptyAvailability = {
        totalNodes: allServers.length,
        availableNodes: Math.max(0, allServers.length - excludedByHealth - excludedByMaintenance),
        excludedByMaintenance,
        excludedByHealth,
        excludedByPortProbe: 0,
        circuitBreakerOpen: inboundPortProbeService.circuitBreakerOpen,
        applyFailover,
    };

    if (serverNotFound) {
        return {
            links: [],
            skipped: [],
            warnings: [],
            perServer: [],
            sourceMode: 'none',
            mode,
            serverNotFound: true,
            matchedClientsRaw: 0,
            matchedClientsActive: 0,
            filteredExpired: 0,
            filteredDisabled: 0,
            filteredByPolicy: 0,
            subscriptionActive: false,
            inactiveReason: 'server-not-found',
            policy,
            availability: emptyAvailability,
        };
    }
    if (requestedBlockedByPolicy) {
        return {
            links: [],
            skipped: [],
            warnings: [],
            perServer: [],
            sourceMode: 'none',
            mode,
            serverNotFound: false,
            matchedClientsRaw: 0,
            matchedClientsActive: 0,
            filteredExpired: 0,
            filteredDisabled: 0,
            filteredByPolicy: 1,
            subscriptionActive: false,
            inactiveReason: 'blocked-by-policy',
            policy,
            availability: emptyAvailability,
        };
    }

    const subUser = userStore.getBySubscriptionEmail(normalizedEmail)
        || userStore.getByEmail(normalizedEmail)
        || null;
    const extraClients = Array.isArray(subUser?.extraClients) ? subUser.extraClients : [];

    const collected = await Promise.all(
        servers.map((serverMeta) => collectByServer(serverMeta, normalizedEmail, mode, {
            nowTs,
            policy,
            extraClients,
            excludedInboundKeys,
        }))
    );

    for (const item of collected) {
        item.links.forEach((link) => links.add(link));
        skipped.push(...item.skipped);
        warnings.push(...item.warnings);
        perServer.push(item.perServer);
    }

    const nativeTotal = perServer.reduce((sum, item) => sum + Number(item.nativeLinks || 0), 0);
    const reconstructedTotal = perServer.reduce((sum, item) => sum + Number(item.reconstructedLinks || 0), 0);
    const matchedClientsRaw = perServer.reduce((sum, item) => sum + Number(item.matchedClientsRaw || 0), 0);
    const matchedClientsActive = perServer.reduce((sum, item) => sum + Number(item.matchedClientsActive || 0), 0);
    const filteredExpired = perServer.reduce((sum, item) => sum + Number(item.filteredExpired || 0), 0);
    const filteredDisabled = perServer.reduce((sum, item) => sum + Number(item.filteredDisabled || 0), 0);
    const filteredByPolicy = perServer.reduce((sum, item) => sum + Number(item.filteredByPolicy || 0), 0);
    const filteredByFailover = perServer.reduce((sum, item) => sum + Number(item.filteredByFailover || 0), 0);
    const uploadTrafficBytes = perServer.reduce((sum, item) => sum + Number(item.uploadTrafficBytes || 0), 0);
    const downloadTrafficBytes = perServer.reduce((sum, item) => sum + Number(item.downloadTrafficBytes || 0), 0);
    const usedTrafficBytes = perServer.reduce((sum, item) => sum + Number(item.usedTrafficBytes || 0), 0);
    const trafficLimitBytes = perServer.reduce((sum, item) => sum + Number(item.trafficLimitBytes || 0), 0)
        || normalizeNonNegativeNumber(policy?.trafficLimitBytes);
    const remainingTrafficBytes = trafficLimitBytes > 0
        ? Math.max(trafficLimitBytes - usedTrafficBytes, 0)
        : 0;
    const expiryTime = perServer.reduce((earliest, item) => {
        const value = normalizeNonNegativeNumber(item.expiryTime);
        if (value <= 0) return earliest;
        if (earliest === 0 || value < earliest) return value;
        return earliest;
    }, 0) || normalizeNonNegativeNumber(policy?.expiryTime);

    let sourceMode = 'none';
    if (nativeTotal > 0 && reconstructedTotal > 0) sourceMode = 'mixed';
    else if (nativeTotal > 0) sourceMode = 'native';
    else if (reconstructedTotal > 0) sourceMode = 'reconstructed';

    const totalLinks = links.size;
    let inactiveReason = '';
    if (totalLinks === 0) {
        if (matchedClientsRaw === 0 && (policyRestrictive || filteredByPolicy > 0)) inactiveReason = 'blocked-by-policy';
        else if (matchedClientsRaw === 0) inactiveReason = 'user-not-found';
        else if (matchedClientsActive === 0 && filteredByPolicy > 0) inactiveReason = 'blocked-by-policy';
        else if (matchedClientsActive === 0 && (filteredExpired > 0 || filteredDisabled > 0)) inactiveReason = 'all-expired-or-disabled';
        else inactiveReason = 'no-links-found';
    }

    const availability = {
        totalNodes: allServers.length,
        availableNodes: Math.max(0, allServers.length - excludedByHealth - excludedByMaintenance),
        excludedByMaintenance,
        excludedByHealth,
        excludedByPortProbe: filteredByFailover,
        circuitBreakerOpen: inboundPortProbeService.circuitBreakerOpen,
        applyFailover,
    };

    return {
        links: Array.from(links),
        skipped,
        warnings,
        perServer,
        sourceMode,
        mode,
        serverNotFound: false,
        matchedClientsRaw,
        matchedClientsActive,
        filteredExpired,
        filteredDisabled,
        filteredByPolicy,
        uploadTrafficBytes,
        downloadTrafficBytes,
        usedTrafficBytes,
        trafficLimitBytes,
        remainingTrafficBytes,
        expiryTime,
        subscriptionActive: totalLinks > 0,
        inactiveReason,
        policy,
        availability,
    };
}

function buildSubscriptionPayload(links) {
    const raw = links.join('\n');
    const encoded = Buffer.from(raw, 'utf8').toString('base64');
    return { raw, encoded };
}

const METACUBEX_GEOX_URL = {
    geoip: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat',
    geosite: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat',
    mmdb: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/country.mmdb',
    asn: 'https://github.com/xishang0128/geoip/releases/download/latest/GeoLite2-ASN.mmdb',
};

const SINGBOX_GEOIP_CN_RULESET_URL = 'https://cdn.jsdelivr.net/gh/Loyalsoldier/geoip@release/srs/cn.srs';
const STASH_MANAGED_PREFIX = '#SUBSCRIBED';
const SURGE_MANAGED_INTERVAL_SECONDS = 43200;
const LOCAL_DIRECT_RULES = [
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
    'IP-CIDR6,::1/128,DIRECT,no-resolve',
    'IP-CIDR6,fc00::/7,DIRECT,no-resolve',
    'IP-CIDR6,fe80::/10,DIRECT,no-resolve',
];
const SURGE_GENERAL_CONFIG = {
    'allow-wifi-access': false,
    'wifi-access-http-port': 6152,
    'wifi-access-socks5-port': 6153,
    'http-listen': '127.0.0.1:6152',
    'socks5-listen': '127.0.0.1:6153',
    'allow-hotspot-access': false,
    'skip-proxy': '127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,100.64.0.0/10,17.0.0.0/8,fc00::/7,fe80::/10,localhost,*.local',
    'test-timeout': 5,
    'proxy-test-url': 'http://cp.cloudflare.com/generate_204',
    'internet-test-url': 'http://www.apple.com/library/test/success.html',
    'geoip-maxmind-url': 'https://raw.githubusercontent.com/Loyalsoldier/geoip/release/Country.mmdb',
    ipv6: true,
    'show-error-page-for-reject': true,
    'dns-server': '119.29.29.29, 180.184.1.1, 223.5.5.5, system',
    'encrypted-dns-server': 'https://223.5.5.5/dns-query',
    'exclude-simple-hostnames': true,
    'read-etc-hosts': true,
    'always-real-ip': '*.msftconnecttest.com, *.msftncsi.com, *.srv.nintendo.net, *.stun.playstation.net, stun.l.google.com',
    'hijack-dns': '*:53',
    'udp-policy-not-supported-behaviour': 'REJECT',
    'hide-vpn-icon': false,
};
const SURGE_REPLICA_CONFIG = {
    'hide-apple-request': true,
    'hide-crashlytics-request': true,
    'use-keyword-filter': false,
    'hide-udp': false,
};

function normalizeSubscriptionFormat(format) {
    const text = String(format || '').trim().toLowerCase();
    if (text === 'auto') return 'auto';
    if (text === 'raw') return 'raw';
    if (text === 'happ') return 'happ';
    if (text === 'clash' || text === 'mihomo') return 'clash';
    if (text === 'singbox' || text === 'sing-box' || text === 'json') return 'singbox';
    if (text === 'surge') return 'surge';
    return 'encoded';
}

/**
 * Resolve automatic subscription format from User-Agent product token (aligned with
 * s-ui v1.6.8 `sub/userAgent.go` & 3x-ui Mihomo/Clash detection).
 */
function resolveFormatForUserAgent(userAgent: string = ''): string {
    const raw = String(userAgent || '').trim().toLowerCase();
    if (!raw) return 'encoded';
    const product = raw.split(/[/\s]/)[0] || '';
    if (product === 'happ') return 'happ';
    if (product.includes('clash') || product === 'mihomo' || product === 'stash' || product === 'flclash') {
        return 'clash';
    }
    if (product === 'sing-box' || product === 'sfa' || product === 'sfi' || product === 'sfm' || product === 'sft') {
        return 'singbox';
    }
    if (product.startsWith('surge')) return 'surge';
    return 'encoded';
}

/**
 * Happ accepts `socks://` for SOCKS5 and has no URI format for HTTP proxies (s-ui v1.6.8 `sub/happ.go`).
 */
function buildHappLinks(links: string[] = []): string[] {
    const out: string[] = [];
    for (const raw of Array.isArray(links) ? links : []) {
        const link = String(raw || '').trim();
        if (!link) continue;
        const idx = link.indexOf('://');
        if (idx > 0) {
            const scheme = link.slice(0, idx).toLowerCase();
            if (scheme === 'http' || scheme === 'https') continue;
            if (scheme === 'socks5') {
                out.push(`socks://${link.slice(idx + 3)}`);
                continue;
            }
        }
        out.push(link);
    }
    return out;
}

/** Strip PEM header/footer lines so Clash/Mihomo `ech-opts.config` receives bare base64. */
function normalizeEchConfigBase64(raw: unknown): string {
    const text = String(raw || '').trim();
    if (!text) return '';
    if (!text.includes('-----BEGIN')) return text;
    return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('-----BEGIN') && !line.startsWith('-----END'))
        .join('');
}

function decodeBase64Text(text) {
    const normalized = String(text || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!normalized) return '';
    const padding = normalized.length % 4 === 0
        ? ''
        : '='.repeat(4 - (normalized.length % 4));
    return Buffer.from(normalized + padding, 'base64').toString('utf8');
}

function splitCommaValues(value) {
    return String(value || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
}

function decodeMaybeEncoded(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    try {
        return decodeURIComponent(text);
    } catch {
        return text;
    }
}

function normalizeLinkScheme(link = '') {
    const raw = String(link || '').trim();
    if (!raw) return '';
    return raw.replace(/^hy2:\/\//i, 'hysteria2://');
}

function pickQueryText(params, ...keys) {
    for (const key of keys) {
        const value = firstNonEmpty(params.get(key));
        if (value) return value;
    }
    return '';
}

const INSECURE_QUERY_KEYS = ['allowInsecure', 'allow_insecure', 'insecure', 'skip-cert-verify'];

function pickQueryInsecure(params, fallback = false) {
    return pickQueryBoolean(params, fallback, ...INSECURE_QUERY_KEYS);
}

function pickObjectInsecure(payload: any = {}) {
    const raw = [
        payload?.allowInsecure,
        payload?.allow_insecure,
        payload?.insecure,
        payload?.['skip-cert-verify'],
    ].find((value) => value !== undefined && value !== null && value !== '');
    return raw !== undefined ? normalizeBoolean(raw, false) : false;
}

function pickQueryBoolean(params, fallback = false, ...keys) {
    for (const key of keys) {
        const value = params.get(key);
        if (value === null || value === undefined || value === '') continue;
        return normalizeBoolean(value, fallback);
    }
    return fallback;
}

function parseNumericParam(value, fallback = undefined) {
    if (value === undefined || value === null || value === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function parseWindowDays(value) {
    return Array.from(new Set(
        String(value || '')
            .split(',')
            .map((item) => Number.parseInt(String(item || '').trim(), 10))
            .filter((item) => Number.isInteger(item) && item > 0 && item <= 365)
    )).slice(0, 6);
}

function extractLinkLabel(link, fallback = '') {
    const hashIndex = String(link || '').indexOf('#');
    const raw = hashIndex >= 0 ? String(link).slice(hashIndex + 1) : '';
    const decoded = sanitizeNodeLabel(decodeMaybeEncoded(raw));
    return decoded || fallback;
}

function makeUniqueName(base, usedNames) {
    const seed = sanitizeNodeLabel(base) || 'NODE';
    if (!usedNames.has(seed)) {
        usedNames.add(seed);
        return seed;
    }
    let index = 2;
    let candidate = `${seed}-${index}`;
    while (usedNames.has(candidate)) {
        index += 1;
        candidate = `${seed}-${index}`;
    }
    usedNames.add(candidate);
    return candidate;
}

function isYamlPlainString(value) {
    return /^[A-Za-z_/][A-Za-z0-9._/@%-]*$/.test(value)
        && !['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n', '~'].includes(value.toLowerCase());
}

function formatYamlScalar(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    const text = String(value);
    if (!text) return '""';
    if (isYamlPlainString(text)) return text;
    return JSON.stringify(text);
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toYaml(value, indent = 0) {
    const pad = ' '.repeat(indent);
    if (Array.isArray(value)) {
        if (value.length === 0) return `${pad}[]`;
        return value.map((item) => {
            if (Array.isArray(item) || isPlainObject(item)) {
                const rendered = toYaml(item, indent + 2);
                return `${pad}-\n${rendered}`;
            }
            return `${pad}- ${formatYamlScalar(item)}`;
        }).join('\n');
    }

    if (isPlainObject(value)) {
        const entries = Object.entries(value).filter(([, item]) => item !== undefined);
        if (entries.length === 0) return `${pad}{}`;
        return entries.map(([key, item]) => {
            if (Array.isArray(item) || isPlainObject(item)) {
                return `${pad}${key}:\n${toYaml(item, indent + 2)}`;
            }
            return `${pad}${key}: ${formatYamlScalar(item)}`;
        }).join('\n');
    }

    return `${pad}${formatYamlScalar(value)}`;
}

function applySharedTlsConfig(proxy, options: any = {}) {
    const security = String(options.security || '').trim().toLowerCase();
    const servername = firstNonEmpty(options.servername, options.sni);
    const alpn = splitCommaValues(options.alpn);
    const fingerprint = firstNonEmpty(options.fingerprint);
    const clientFingerprint = firstNonEmpty(options.clientFingerprint);
    const publicKey = firstNonEmpty(options.publicKey);
    const shortId = firstNonEmpty(options.shortId);
    const echConfig = firstNonEmpty(options.ech);

    if (security === 'tls' || security === 'reality' || options.forceTls === true) {
        if (options.tlsField !== false) {
            proxy.tls = true;
        }
        if (options.servernameField === 'sni') {
            if (servername) proxy.sni = servername;
        } else if (servername) {
            proxy.servername = servername;
        }
        if (alpn.length > 0) proxy.alpn = alpn;
        if (fingerprint) proxy.fingerprint = fingerprint;
        if (clientFingerprint) proxy['client-fingerprint'] = clientFingerprint;
        if (options.skipCertVerify === true) proxy['skip-cert-verify'] = true;
        if (echConfig) {
            const bareEch = normalizeEchConfigBase64(echConfig);
            if (bareEch) {
                proxy['ech-opts'] = {
                    enable: true,
                    config: bareEch,
                };
            }
        }
    }

    if (security === 'reality' || publicKey) {
        if (!publicKey) return false;
        proxy['reality-opts'] = {
            'public-key': publicKey,
            'support-x25519mlkem768': true,
        };
        if (shortId) {
            proxy['reality-opts']['short-id'] = shortId;
        }
    }

    return true;
}

function applyTransportToMihomoProxy(proxy, network, options: any = {}) {
    const normalized = String(network || 'tcp').trim().toLowerCase() || 'tcp';
    if (['kcp', 'quic'].includes(normalized)) {
        return false;
    }

    if (normalized === 'httpupgrade') {
        proxy.network = 'httpupgrade';
        proxy['http-upgrade-opts'] = { path: decodeMaybeEncoded(options.path) || '/' };
        const host = decodeMaybeEncoded(options.host);
        if (host) {
            proxy['http-upgrade-opts'].headers = { Host: host };
        }
        return true;
    }

    if (normalized === 'xhttp') {
        proxy.network = 'xhttp';
        proxy['xhttp-opts'] = { path: decodeMaybeEncoded(options.path) || '/' };
        const host = decodeMaybeEncoded(options.host);
        if (host) {
            proxy['xhttp-opts'].host = host;
        }
        const mode = decodeMaybeEncoded(options.mode || options.headerType);
        if (mode && mode !== 'none') {
            proxy['xhttp-opts'].mode = mode;
        }
        return true;
    }

    if (normalized === 'http' || normalized === 'h2') {
        proxy.network = normalized;
        const path = decodeMaybeEncoded(options.path) || '/';
        const hostList = splitCommaValues(decodeMaybeEncoded(options.host));
        if (normalized === 'http') {
            proxy['http-opts'] = {
                path: splitCommaValues(path).length > 0 ? splitCommaValues(path) : [path],
            };
            if (hostList.length > 0) {
                proxy['http-opts'].headers = { Host: hostList };
            }
        } else {
            proxy['h2-opts'] = { path };
            if (hostList.length > 0) {
                proxy['h2-opts'].host = hostList;
            }
        }
        return true;
    }

    if (normalized === 'ws') {
        proxy.network = 'ws';
        const rawPath = decodeMaybeEncoded(options.path) || '/';
        const edMatch = rawPath.match(/^(.*?)\?ed=(\d+)$/i);
        const cleanPath = edMatch ? (edMatch[1] || '/') : rawPath;
        const maxEarlyData = Number(options.maxEarlyData || (edMatch ? edMatch[2] : 0)) || 0;
        proxy['ws-opts'] = { path: cleanPath };
        // s-ui v1.6.8 (#1334): fall back to SNI for ws Host when Host header is omitted.
        const host = decodeMaybeEncoded(options.host) || decodeMaybeEncoded(options.sni);
        if (host) {
            proxy['ws-opts'].headers = { Host: host };
        }
        if (maxEarlyData > 0) {
            proxy['ws-opts']['max-early-data'] = maxEarlyData;
            proxy['ws-opts']['early-data-header-name'] = decodeMaybeEncoded(options.earlyDataHeaderName) || 'Sec-WebSocket-Protocol';
        }
        return true;
    }

    if (normalized === 'grpc') {
        const serviceName = decodeMaybeEncoded(options.serviceName) || decodeMaybeEncoded(options.path);
        if (!serviceName) return false;
        proxy.network = 'grpc';
        proxy['grpc-opts'] = { 'grpc-service-name': serviceName };
        return true;
    }

    if (normalized === 'tcp') {
        const headerType = String(options.headerType || '').trim().toLowerCase();
        if (headerType && headerType !== 'none') {
            return false;
        }
        proxy.network = 'tcp';
        return true;
    }

    return false;
}

function parseVmessProxy(link, usedNames, index) {
    const encoded = String(link || '').slice('vmess://'.length).trim();
    if (!encoded) return null;

    let payload;
    try {
        payload = JSON.parse(decodeBase64Text(encoded));
    } catch {
        return null;
    }
    // JSON.parse("null") / a bare scalar or array parses without throwing but
    // has no vmess fields; guard before property access so one malformed node
    // link can't throw past the caller and hang the whole config build.
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

    const server = stripIpv6Brackets(firstNonEmpty(payload.add, payload.server));
    const port = Number(payload.port);
    const uuid = firstNonEmpty(payload.id, payload.uuid);
    if (!server || !Number.isFinite(port) || port <= 0 || !uuid) return null;

    const name = makeUniqueName(payload.ps || extractLinkLabel(link, `NODE-${index}`), usedNames);
    const proxy = {
        name,
        type: 'vmess',
        server,
        port,
        udp: true,
        uuid,
        alterId: Number(payload.aid || 0) || 0,
        cipher: firstNonEmpty(payload.scy, payload.cipher, 'auto'),
    };

    if (!applyTransportToMihomoProxy(proxy, payload.net || 'tcp', {
        path: payload.path,
        host: firstNonEmpty(payload.host, payload.authority),
        sni: payload.sni,
        serviceName: payload.path,
        headerType: payload.type,
        mode: payload.mode || payload.type,
    })) {
        return null;
    }

    if (!applySharedTlsConfig(proxy, {
        security: payload.tls === 'tls' ? 'tls' : (payload.pbk ? 'reality' : ''),
        servername: payload.sni,
        alpn: payload.alpn,
        publicKey: payload.pbk,
        shortId: payload.sid,
        clientFingerprint: payload.fp,
        ech: payload.ech,
        skipCertVerify: pickObjectInsecure(payload),
    })) {
        return null;
    }

    return proxy;
}

function parseVlessProxy(link, usedNames, index) {
    let parsed;
    try {
        parsed = new URL(link);
    } catch {
        return null;
    }

    const server = stripIpv6Brackets(parsed.hostname);
    const port = Number(parsed.port);
    const uuid = decodeMaybeEncoded(parsed.username);
    if (!server || !Number.isFinite(port) || port <= 0 || !uuid) return null;

    const query = parsed.searchParams;
    const network = query.get('type') || 'tcp';
    const name = makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames);
    const encryption = firstNonEmpty(query.get('encryption'), '');
    const proxy: any = {
        name,
        type: 'vless',
        server,
        port,
        udp: true,
        uuid,
        ...(encryption && encryption.toLowerCase() !== 'none' ? { encryption } : {}),
    };

    const flow = firstNonEmpty(query.get('flow'));
    if (flow) proxy.flow = flow;

    if (!applyTransportToMihomoProxy(proxy, network, {
        path: query.get('path'),
        host: query.get('host'),
        sni: query.get('sni'),
        serviceName: query.get('serviceName'),
        headerType: query.get('headerType'),
        mode: query.get('mode'),
        maxEarlyData: query.get('ed') || query.get('max-early-data') || query.get('max_early_data'),
        earlyDataHeaderName: query.get('eh') || query.get('early-data-header-name'),
    })) {
        return null;
    }

    if (!applySharedTlsConfig(proxy, {
        security: query.get('security'),
        servername: query.get('sni'),
        alpn: query.get('alpn'),
        publicKey: query.get('pbk'),
        shortId: query.get('sid'),
        clientFingerprint: query.get('fp'),
        ech: query.get('ech'),
        skipCertVerify: pickQueryInsecure(query, false),
    })) {
        return null;
    }

    return proxy;
}

function parseTrojanProxy(link, usedNames, index) {
    let parsed;
    try {
        parsed = new URL(link);
    } catch {
        return null;
    }

    const server = stripIpv6Brackets(parsed.hostname);
    const port = Number(parsed.port);
    const password = decodeMaybeEncoded(parsed.username);
    if (!server || !Number.isFinite(port) || port <= 0 || !password) return null;

    const query = parsed.searchParams;
    const network = query.get('type') || 'tcp';
    const name = makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames);
    const proxy = {
        name,
        type: 'trojan',
        server,
        port,
        udp: true,
        password,
    };

    if (!applyTransportToMihomoProxy(proxy, network, {
        path: query.get('path'),
        host: query.get('host'),
        sni: query.get('sni'),
        serviceName: query.get('serviceName'),
        headerType: query.get('headerType'),
        mode: query.get('mode'),
        maxEarlyData: query.get('ed') || query.get('max-early-data') || query.get('max_early_data'),
        earlyDataHeaderName: query.get('eh') || query.get('early-data-header-name'),
    })) {
        return null;
    }

    if (!applySharedTlsConfig(proxy, {
        security: query.get('security') || 'tls',
        sni: query.get('sni'),
        servernameField: 'sni',
        forceTls: true,
        alpn: query.get('alpn'),
        publicKey: query.get('pbk'),
        shortId: query.get('sid'),
        clientFingerprint: query.get('fp'),
        ech: query.get('ech'),
        skipCertVerify: pickQueryInsecure(query, false),
    })) {
        return null;
    }

    return proxy;
}

function parseShadowsocksUserInfo(value) {
    const raw = decodeMaybeEncoded(String(value || '').trim()).trim();
    if (!raw) return { method: '', password: '' };
    if (raw.includes(':')) {
        const splitIndex = raw.indexOf(':');
        return {
            method: raw.slice(0, splitIndex),
            password: raw.slice(splitIndex + 1),
        };
    }
    try {
        const decoded = decodeBase64Text(raw);
        const splitIndex = decoded.indexOf(':');
        if (splitIndex < 0) return { method: '', password: '' };
        return {
            method: decoded.slice(0, splitIndex),
            password: decoded.slice(splitIndex + 1),
        };
    } catch {
        return { method: '', password: '' };
    }
}

function parseShadowsocksEndpoint(serverPart) {
    const raw = String(serverPart || '').trim().replace(/\/+$/, '');
    if (!raw) return { server: '', port: NaN };
    const ipv6Match = raw.match(/^\[([^\]]+)\]:(\d+)$/);
    if (ipv6Match) {
        return {
            server: ipv6Match[1],
            port: Number(ipv6Match[2]),
        };
    }
    const splitIndex = raw.lastIndexOf(':');
    if (splitIndex < 0) {
        return { server: '', port: NaN };
    }
    return {
        server: raw.slice(0, splitIndex),
        port: Number(raw.slice(splitIndex + 1)),
    };
}

function normalizeShadowsocksPluginName(name, target = 'mihomo') {
    const normalized = String(name || '').trim().toLowerCase();
    if (!normalized) return '';
    if (target === 'singbox') {
        if (normalized === 'simple-obfs' || normalized === 'obfs') return 'obfs-local';
        return normalized;
    }
    if (normalized === 'simple-obfs' || normalized === 'obfs-local') return 'obfs';
    return normalized;
}

function parseShadowsocksPluginFlagValue(value) {
    const text = String(value || '').trim().toLowerCase();
    if (text === 'true') return true;
    if (text === 'false') return false;
    return value;
}

function parseShadowsocksPluginInfo(pluginValue, target = 'mihomo') {
    const raw = String(pluginValue || '').trim();
    if (!raw) return null;

    const segments = raw.split(';').map((item) => item.trim()).filter(Boolean);
    if (segments.length === 0) return null;

    const plugin = normalizeShadowsocksPluginName(segments[0], target);
    if (!plugin) return null;

    if (target === 'singbox') {
        const pluginOpts = segments.slice(1).join(';');
        return {
            plugin,
            plugin_opts: pluginOpts || undefined,
        };
    }

    const pluginOpts: Record<string, any> = {};
    segments.slice(1).forEach((segment) => {
        const eqIndex = segment.indexOf('=');
        if (eqIndex < 0) {
            pluginOpts[segment] = true;
            return;
        }

        const key = segment.slice(0, eqIndex).trim();
        const value = segment.slice(eqIndex + 1);
        if (!key) return;

        if (key === 'obfs') {
            pluginOpts.mode = value;
            return;
        }
        if (key === 'obfs-host') {
            pluginOpts.host = value;
            return;
        }
        if (key === 'obfs-uri') {
            pluginOpts.path = value;
            return;
        }
        pluginOpts[key] = parseShadowsocksPluginFlagValue(value);
    });

    return {
        plugin,
        pluginOpts: Object.keys(pluginOpts).length > 0 ? pluginOpts : undefined,
    };
}

function parseHysteriaHopInterval(value) {
    const text = String(value || '').trim();
    if (!text) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
        return `${text}s`;
    }
    return text;
}

function normalizeMihomoHopInterval(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const text = String(value).trim();
    const match = text.match(/^(\d+(?:\.\d+)?)s$/i);
    if (match) {
        const parsed = Number(match[1]);
        return Number.isFinite(parsed) ? parsed : text;
    }
    return text;
}

function parseShadowsocksProxy(link, usedNames, index) {
    const withoutScheme = String(link || '').slice('ss://'.length);
    if (!withoutScheme) return null;

    const [targetPart] = withoutScheme.split('#');
    const targetText = String(targetPart || '');
    const queryIndex = targetText.indexOf('?');
    const mainPart = queryIndex >= 0 ? targetText.slice(0, queryIndex) : targetText;
    const queryText = queryIndex >= 0 ? targetText.slice(queryIndex + 1) : '';
    if (!mainPart) return null;

    let userInfo = '';
    let serverInfo = '';
    if (mainPart.includes('@')) {
        const splitIndex = mainPart.lastIndexOf('@');
        userInfo = mainPart.slice(0, splitIndex);
        serverInfo = mainPart.slice(splitIndex + 1);
    } else {
        try {
            const decoded = decodeBase64Text(mainPart);
            const splitIndex = decoded.lastIndexOf('@');
            if (splitIndex < 0) return null;
            userInfo = decoded.slice(0, splitIndex);
            serverInfo = decoded.slice(splitIndex + 1);
        } catch {
            return null;
        }
    }

    const { server, port } = parseShadowsocksEndpoint(serverInfo);
    const { method, password } = parseShadowsocksUserInfo(userInfo);
    if (!server || !Number.isFinite(port) || port <= 0 || !method || !password) return null;

    const name = makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames);
    const proxy: any = {
        name,
        type: 'ss',
        server,
        port,
        udp: true,
        cipher: method,
        password,
    };

    if (queryText) {
        const params = new URLSearchParams(queryText);
        const pluginInfo = parseShadowsocksPluginInfo(params.get('plugin'), 'mihomo');
        if (pluginInfo?.plugin) proxy.plugin = pluginInfo.plugin;
        if (pluginInfo?.pluginOpts) proxy['plugin-opts'] = pluginInfo.pluginOpts;
    }

    return proxy;
}

function parseHysteria2Outbound(link, usedNames, index) {
    let parsed;
    try {
        parsed = new URL(normalizeLinkScheme(link));
    } catch {
        return null;
    }

    const server = stripIpv6Brackets(parsed.hostname);
    const serverPort = Number(parsed.port);
    if (!server || !Number.isFinite(serverPort) || serverPort <= 0) return null;

    const query = parsed.searchParams;
    const password = decodeMaybeEncoded(parsed.username)
        || pickQueryText(query, 'auth', 'password');
    if (!password) return null;

    const outbound: any = {
        type: 'hysteria2',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        password,
        tls: {
            enabled: true,
            insecure: pickQueryInsecure(query, false),
        },
    };

    const serverName = pickQueryText(query, 'sni', 'peer');
    const alpn = splitCommaValues(query.get('alpn'));
    const ech = normalizeEchConfigBase64(pickQueryText(query, 'ech'));
    if (serverName) outbound.tls.server_name = serverName;
    if (alpn.length > 0) outbound.tls.alpn = alpn;
    if (ech) outbound.tls.ech = { enabled: true, config: [ech] };

    const obfsType = pickQueryText(query, 'obfs');
    const obfsPassword = pickQueryText(query, 'obfs-password');
    const obfsMin = parseNumericParam(pickQueryText(query, 'obfs-min', 'obfs-min-packet-size'));
    const obfsMax = parseNumericParam(pickQueryText(query, 'obfs-max', 'obfs-max-packet-size'));
    if (obfsType && (obfsPassword || obfsType.toLowerCase() === 'gecko')) {
        outbound.obfs = {
            type: obfsType,
            ...(obfsPassword ? { password: obfsPassword } : {}),
            ...(obfsMin !== undefined ? { min_size: obfsMin } : {}),
            ...(obfsMax !== undefined ? { max_size: obfsMax } : {}),
        };
    }

    const auth = pickQueryText(query, 'auth');
    const serverPorts = pickQueryText(query, 'ports', 'mport');
    const recvWindowConn = parseNumericParam(query.get('recv_window_conn'));
    const hopInterval = parseHysteriaHopInterval(query.get('hop-interval'));
    const up = parseNumericParam(pickQueryText(query, 'up', 'upmbps'));
    const down = parseNumericParam(pickQueryText(query, 'down', 'downmbps'));

    if (auth) outbound.auth = auth;
    if (serverPorts) outbound.server_ports = serverPorts;
    if (recvWindowConn !== undefined) outbound.recv_window_conn = recvWindowConn;
    if (hopInterval !== undefined) outbound.hop_interval = hopInterval;
    if (up !== undefined) outbound.up_mbps = up;
    if (down !== undefined) outbound.down_mbps = down;

    const fastOpen = pickQueryText(query, 'fast-open', 'fastopen');
    if (fastOpen) {
        outbound.fast_open = normalizeBoolean(fastOpen, false);
    }

    return outbound;
}

function parseTuicOutbound(link, usedNames, index) {
    let parsed;
    try {
        parsed = new URL(link);
    } catch {
        return null;
    }

    const server = stripIpv6Brackets(parsed.hostname);
    const serverPort = Number(parsed.port);
    const uuid = decodeMaybeEncoded(parsed.username);
    const password = decodeMaybeEncoded(parsed.password);
    if (!server || !Number.isFinite(serverPort) || serverPort <= 0 || !uuid || !password) return null;

    const query = parsed.searchParams;
    const outbound: any = {
        type: 'tuic',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        uuid,
        password,
        tls: {
            enabled: true,
            insecure: pickQueryInsecure(query, false),
        },
    };

    const serverName = pickQueryText(query, 'sni');
    const alpn = splitCommaValues(query.get('alpn'));
    const ech = normalizeEchConfigBase64(pickQueryText(query, 'ech'));
    if (serverName) outbound.tls.server_name = serverName;
    if (alpn.length > 0) outbound.tls.alpn = alpn;
    if (ech) outbound.tls.ech = { enabled: true, config: [ech] };

    const congestionControl = pickQueryText(query, 'congestion_control');
    const flow = pickQueryText(query, 'flow');
    const udpRelayMode = pickQueryText(query, 'udp-relay-mode', 'udp_relay_mode');

    if (congestionControl) outbound.congestion_control = congestionControl;
    if (flow) outbound.flow = flow;
    if (udpRelayMode) outbound.udp_relay_mode = udpRelayMode;

    const zeroRtt = query.get('zero-rtt');
    if (zeroRtt !== null && zeroRtt !== '') {
        outbound.zero_rtt = normalizeBoolean(zeroRtt, false);
    }
    const reduceRtt = query.get('reduce-rtt');
    if (reduceRtt !== null && reduceRtt !== '') {
        outbound.reduce_rtt = normalizeBoolean(reduceRtt, false);
    }
    const fastOpen = query.get('fast-open');
    if (fastOpen !== null && fastOpen !== '') {
        outbound.fast_open = normalizeBoolean(fastOpen, false);
    }
    const disableSni = query.get('disable-sni');
    if (disableSni !== null && disableSni !== '') {
        outbound.disable_sni = normalizeBoolean(disableSni, false);
    }

    return outbound;
}

function parseLinkEndpoint(link) {
    let parsed;
    try {
        parsed = new URL(link);
    } catch {
        return null;
    }
    const server = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
    const serverPort = Number(parsed.port);
    if (!server || !Number.isFinite(serverPort) || serverPort <= 0) return null;
    return { parsed, server, serverPort, query: parsed.searchParams };
}

function applyLinkTls(outbound, query, options: any = {}) {
    const security = pickQueryText(query, 'security').toLowerCase();
    if (!options.forceTls && security !== 'tls' && security !== 'reality') return;
    outbound.tls = {
        enabled: true,
        insecure: pickQueryBoolean(query, false, 'insecure', 'allowInsecure', 'allow_insecure', 'skip-cert-verify'),
    };
    const serverName = pickQueryText(query, 'sni', 'peer');
    const alpn = splitCommaValues(query.get('alpn'));
    const fingerprint = pickQueryText(query, 'fp');
    const ech = normalizeEchConfigBase64(pickQueryText(query, 'ech'));
    if (serverName) outbound.tls.server_name = serverName;
    if (alpn.length > 0) outbound.tls.alpn = alpn;
    if (fingerprint) outbound.tls.utls = { enabled: true, fingerprint };
    if (ech) outbound.tls.ech = { enabled: true, config: [ech] };
}

// hysteria://host:port?auth=...&upmbps=..&downmbps=..&obfsParam=.. (Hysteria v1, as written by s-ui).
function parseHysteriaOutbound(link, usedNames, index) {
    const endpoint = parseLinkEndpoint(link);
    if (!endpoint) return null;
    const { parsed, server, serverPort, query } = endpoint;

    const outbound: any = {
        type: 'hysteria',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        up_mbps: parseNumericParam(pickQueryText(query, 'upmbps', 'up'), 10),
        down_mbps: parseNumericParam(pickQueryText(query, 'downmbps', 'down'), 50),
    };
    applyLinkTls(outbound, query, { forceTls: true });

    const authStr = pickQueryText(query, 'auth', 'auth_str') || decodeMaybeEncoded(parsed.username);
    if (authStr) outbound.auth_str = authStr;
    // The URI scheme names the method in `obfs` and the key in `obfsParam`; s-ui writes the key itself to `obfs`.
    const obfsParam = pickQueryText(query, 'obfsParam', 'obfs-password');
    const obfs = pickQueryText(query, 'obfs');
    if (obfsParam) {
        outbound.obfs = obfsParam;
    } else if (obfs && obfs.toLowerCase() !== 'xplus' && obfs.toLowerCase() !== 'none') {
        outbound.obfs = obfs;
    }
    const serverPorts = pickQueryText(query, 'mport', 'ports');
    if (serverPorts) outbound.server_ports = serverPorts;
    const fastOpen = pickQueryText(query, 'fastopen', 'fast-open');
    if (fastOpen) outbound.fast_open = normalizeBoolean(fastOpen, false);
    return outbound;
}

// anytls://password@host:port?security=tls&sni=..&insecure=1
function parseAnytlsOutbound(link, usedNames, index) {
    const endpoint = parseLinkEndpoint(link);
    if (!endpoint) return null;
    const { parsed, server, serverPort, query } = endpoint;
    const password = decodeMaybeEncoded(parsed.username) || pickQueryText(query, 'password');
    if (!password) return null;

    const outbound: any = {
        type: 'anytls',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        password,
    };
    applyLinkTls(outbound, query, { forceTls: true });
    return outbound;
}

// socks5://user:pass@host:port and http(s)/http2://user:pass@host:port
function parseSocksOrHttpOutbound(link, usedNames, index) {
    const endpoint = parseLinkEndpoint(link);
    if (!endpoint) return null;
    const { parsed, server, serverPort, query } = endpoint;
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    const isHttp = scheme === 'http' || scheme === 'https' || scheme === 'http2';

    const outbound: any = {
        type: isHttp ? 'http' : 'socks',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
    };
    if (!isHttp) outbound.version = '5';
    const username = decodeMaybeEncoded(parsed.username);
    const password = decodeMaybeEncoded(parsed.password);
    if (username) outbound.username = username;
    if (password) outbound.password = password;
    if (scheme === 'https' || scheme === 'http2') {
        outbound.tls = {
            enabled: true,
            insecure: pickQueryInsecure(query, false),
            server_name: pickQueryText(query, 'sni', 'peer') || server,
        };
    }
    return outbound;
}

function toMihomoHysteriaProxy(outbound: any) {
    if (!outbound) return null;
    const proxy: any = {
        name: outbound.tag,
        type: 'hysteria',
        server: outbound.server,
        port: outbound.server_port,
        up: outbound.up_mbps,
        down: outbound.down_mbps,
        sni: outbound.tls?.server_name || '',
        'skip-cert-verify': !!outbound.tls?.insecure,
    };
    if (outbound.auth_str) proxy['auth-str'] = outbound.auth_str;
    if (outbound.obfs) proxy.obfs = outbound.obfs;
    if (outbound.server_ports) proxy.ports = outbound.server_ports;
    if (Array.isArray(outbound.tls?.alpn) && outbound.tls.alpn.length > 0) proxy.alpn = outbound.tls.alpn;
    if (outbound.fast_open !== undefined) proxy['fast-open'] = outbound.fast_open;
    return proxy;
}

function toMihomoAnytlsProxy(outbound: any) {
    if (!outbound) return null;
    const proxy: any = {
        name: outbound.tag,
        type: 'anytls',
        server: outbound.server,
        port: outbound.server_port,
        password: outbound.password,
        udp: true,
        sni: outbound.tls?.server_name || '',
        'skip-cert-verify': !!outbound.tls?.insecure,
    };
    if (Array.isArray(outbound.tls?.alpn) && outbound.tls.alpn.length > 0) proxy.alpn = outbound.tls.alpn;
    if (outbound.tls?.utls?.fingerprint) proxy['client-fingerprint'] = outbound.tls.utls.fingerprint;
    const echCfg = Array.isArray(outbound.tls?.ech?.config) ? outbound.tls.ech.config[0] : outbound.tls?.ech?.config;
    if (echCfg) proxy['ech-opts'] = { enable: true, config: normalizeEchConfigBase64(echCfg) };
    return proxy;
}

function toMihomoSocksOrHttpProxy(outbound: any) {
    if (!outbound) return null;
    const proxy: any = {
        name: outbound.tag,
        type: outbound.type === 'http' ? 'http' : 'socks5',
        server: outbound.server,
        port: outbound.server_port,
    };
    if (outbound.username) proxy.username = outbound.username;
    if (outbound.password) proxy.password = outbound.password;
    if (outbound.type === 'socks') proxy.udp = true;
    if (outbound.tls?.enabled) {
        proxy.tls = true;
        if (outbound.tls.server_name) proxy.sni = outbound.tls.server_name;
    }
    return proxy;
}

const SOCKS_OR_HTTP_LINK = /^(socks5?|https?|http2):\/\//i;

function toMihomoHysteria2Proxy(outbound: any) {
    if (!outbound) return null;
    const proxy: any = {
        name: outbound.tag,
        type: 'hysteria2',
        server: outbound.server,
        port: outbound.server_port,
        password: outbound.password,
        sni: outbound.tls?.server_name || '',
        'skip-cert-verify': !!outbound.tls?.insecure,
    };
    const trimmedPorts = String(outbound.server_ports || '').trim();
    if (trimmedPorts) proxy.ports = trimmedPorts;
    if (outbound.obfs?.type) proxy.obfs = outbound.obfs.type;
    if (outbound.obfs?.password) proxy['obfs-password'] = outbound.obfs.password;
    if (outbound.obfs?.min_size !== undefined) proxy['obfs-min-packet-size'] = outbound.obfs.min_size;
    if (outbound.obfs?.max_size !== undefined) proxy['obfs-max-packet-size'] = outbound.obfs.max_size;
    const hy2Ech = Array.isArray(outbound.tls?.ech?.config) ? outbound.tls.ech.config[0] : outbound.tls?.ech?.config;
    if (hy2Ech) proxy['ech-opts'] = { enable: true, config: normalizeEchConfigBase64(hy2Ech) };
    if (outbound.auth) proxy.auth = outbound.auth;
    if (outbound.up_mbps !== undefined) proxy.up = outbound.up_mbps;
    if (outbound.down_mbps !== undefined) proxy.down = outbound.down_mbps;
    if (outbound.recv_window_conn !== undefined) proxy['recv-window-conn'] = outbound.recv_window_conn;
    if (outbound.hop_interval !== undefined) proxy['hop-interval'] = normalizeMihomoHopInterval(outbound.hop_interval);
    if (Array.isArray(outbound.tls?.alpn) && outbound.tls.alpn.length > 0) proxy.alpn = outbound.tls.alpn;
    if (outbound.fast_open !== undefined) proxy['fast-open'] = outbound.fast_open;
    return proxy;
}

function toMihomoTuicProxy(outbound: any) {
    if (!outbound) return null;
    const proxy: any = {
        name: outbound.tag,
        type: 'tuic',
        server: outbound.server,
        port: outbound.server_port,
        uuid: outbound.uuid,
        password: outbound.password,
        'skip-cert-verify': !!outbound.tls?.insecure,
        sni: outbound.tls?.server_name || '',
        'udp-relay-mode': outbound.udp_relay_mode || 'native',
    };
    if (outbound.congestion_control) proxy['congestion-controller'] = outbound.congestion_control;
    if (Array.isArray(outbound.tls?.alpn) && outbound.tls.alpn.length > 0) proxy.alpn = outbound.tls.alpn;
    if (outbound.zero_rtt !== undefined) proxy['zero-rtt'] = outbound.zero_rtt;
    if (outbound.reduce_rtt !== undefined) proxy['reduce-rtt'] = outbound.reduce_rtt;
    if (outbound.fast_open !== undefined) proxy['fast-open'] = outbound.fast_open;
    if (outbound.disable_sni !== undefined) proxy['disable-sni'] = outbound.disable_sni;
    const tuicEch = Array.isArray(outbound.tls?.ech?.config) ? outbound.tls.ech.config[0] : outbound.tls?.ech?.config;
    if (tuicEch) proxy['ech-opts'] = { enable: true, config: normalizeEchConfigBase64(tuicEch) };
    return proxy;
}

function parseMihomoProxyFromLink(link, usedNames, index) {
    const normalized = String(link || '').trim();
    if (!normalized) return null;
    if (normalized.startsWith('vmess://')) return parseVmessProxy(normalized, usedNames, index);
    if (normalized.startsWith('vless://')) return parseVlessProxy(normalized, usedNames, index);
    if (normalized.startsWith('trojan://')) return parseTrojanProxy(normalized, usedNames, index);
    if (normalized.startsWith('ss://')) return parseShadowsocksProxy(normalized, usedNames, index);
    if (/^(hy2|hysteria2):\/\//i.test(normalized)) {
        return toMihomoHysteria2Proxy(parseHysteria2Outbound(normalized, usedNames, index));
    }
    if (normalized.startsWith('tuic://')) {
        return toMihomoTuicProxy(parseTuicOutbound(normalized, usedNames, index));
    }
    if (normalized.startsWith('hysteria://')) {
        return toMihomoHysteriaProxy(parseHysteriaOutbound(normalized, usedNames, index));
    }
    if (normalized.startsWith('anytls://')) {
        return toMihomoAnytlsProxy(parseAnytlsOutbound(normalized, usedNames, index));
    }
    if (SOCKS_OR_HTTP_LINK.test(normalized)) {
        return toMihomoSocksOrHttpProxy(parseSocksOrHttpOutbound(normalized, usedNames, index));
    }
    return null;
}

function buildMihomoConfigObject(links: any[] = [], routingPolicy: string = 'rules') {
    const usedNames = new Set();
    const proxies = [];
    (Array.isArray(links) ? links : []).forEach((link, index) => {
        const proxy = parseMihomoProxyFromLink(link, usedNames, index + 1);
        if (proxy) proxies.push(proxy);
    });
    if (proxies.length === 0) return null;

    const proxyNames = proxies.map((item) => item.name);
    
    let proxyGroups = [];
    let rules = [];
    
    if (routingPolicy === 'global') {
        proxyGroups = [
            { name: 'PROXY', type: 'select', proxies: proxyNames }
        ];
        rules = ['MATCH,PROXY'];
    } else if (routingPolicy === 'auto') {
        proxyGroups = [
            { name: 'AUTO', type: 'url-test', proxies: proxyNames, url: 'https://www.gstatic.com/generate_204', interval: 300, tolerance: 50 }
        ];
        rules = ['MATCH,AUTO'];
    } else {
        proxyGroups = [
            { name: 'PROXY', type: 'select', proxies: ['AUTO', ...proxyNames, 'DIRECT'] },
            { name: 'AUTO', type: 'url-test', proxies: proxyNames, url: 'https://www.gstatic.com/generate_204', interval: 300, tolerance: 50 }
        ];
        rules = [
            ...LOCAL_DIRECT_RULES,
            'DOMAIN-SUFFIX,cn,DIRECT',
            'GEOIP,CN,DIRECT',
            'MATCH,PROXY'
        ];
    }

    return {
        port: 7890,
        'socks-port': 7891,
        'allow-lan': false,
        mode: 'rule',
        'log-level': 'info',
        'geodata-mode': true,
        'geo-auto-update': true,
        'geodata-loader': 'standard',
        'geo-update-interval': 24,
        'geox-url': METACUBEX_GEOX_URL,
        ipv6: true,
        'unified-delay': true,
        'rule-providers': {},
        profile: {
            'store-selected': true,
            'store-fake-ip': true,
        },
        dns: {
            enable: true,
            ipv6: true,
            'respect-rules': true,
            'enhanced-mode': 'fake-ip',
            nameserver: [
                'https://120.53.53.53/dns-query',
                'https://223.5.5.5/dns-query',
            ],
            'proxy-server-nameserver': [
                'https://120.53.53.53/dns-query',
                'https://223.5.5.5/dns-query',
            ],
            'nameserver-policy': {
                'geosite:cn,private': [
                    'https://120.53.53.53/dns-query',
                    'https://223.5.5.5/dns-query',
                ],
                'geosite:geolocation-!cn': [
                    'https://dns.cloudflare.com/dns-query',
                    'https://dns.google/dns-query',
                ],
            },
        },
        proxies,
        'proxy-groups': proxyGroups,
        rules
    };
}

function hasMihomoCompatibleLinks(links: any[] = []) {
    return !!buildMihomoConfigObject(links);
}

function buildMihomoConfigFromLinks(
    links: any[] = [],
    subscriptionUrl = '',
    routingPolicy = 'rules',
    ruleTemplate: SubscriptionRuleTemplate | null = null
) {
    const effectivePolicy = ruleTemplate
        ? (ruleTemplate.basePreset === 'global' ? 'global' : (ruleTemplate.basePreset === 'direct-nodes' ? 'auto' : 'rules'))
        : routingPolicy;
    let config: any = buildMihomoConfigObject(links, effectivePolicy);
    if (!config) return '';
    if (ruleTemplate) {
        const proxyNames = Array.isArray(config.proxies) ? config.proxies.map((p: any) => String(p?.name || '')).filter(Boolean) : [];
        config = applyRuleTemplateToMihomoConfig(config, ruleTemplate, proxyNames);
    }
    const lines = [];
    const managedUrl = String(subscriptionUrl || '').trim();
    if (managedUrl) {
        lines.push(`${STASH_MANAGED_PREFIX} ${managedUrl}`);
    }
    lines.push(toYaml(config));
    return `${lines.join('\n')}\n`;
}

function formatSurgeParamValue(value) {
    const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!text) return '""';
    if (/[,="\s]/.test(text)) {
        return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }
    return text;
}

function sanitizeSurgeProxyName(name, usedNames = null) {
    const seed = String(name || '').replace(/[,=\r\n]/g, ' ').replace(/\s+/g, ' ').trim() || 'NODE';
    if (!usedNames) return seed;
    let candidate = seed;
    let index = 2;
    while (usedNames.has(candidate)) {
        candidate = `${seed}-${index}`;
        index += 1;
    }
    usedNames.add(candidate);
    return candidate;
}

function buildSurgeTransportSuffix(proxy) {
    const net = String(proxy.network || 'tcp').trim().toLowerCase() || 'tcp';
    if (!['tcp', 'ws', 'grpc'].includes(net)) {
        return null;
    }
    if (net === 'ws') {
        let suffix = `, ws=true, ws-path=${formatSurgeParamValue(proxy['ws-opts']?.path || '/')}`;
        const host = String(proxy['ws-opts']?.headers?.Host || '').trim();
        if (host) {
            suffix += `, ws-headers=${formatSurgeParamValue(`Host:${host}`)}`;
        }
        return suffix;
    }
    if (net === 'grpc' && proxy['grpc-opts']?.['grpc-service-name']) {
        return `, grpc-service-name=${formatSurgeParamValue(proxy['grpc-opts']['grpc-service-name'])}`;
    }
    return '';
}

function buildSurgeProxyLine(proxy, usedNames = null) {
    if (!proxy || !proxy.type || proxy.type === 'vless' || proxy['reality-opts']) return '';

    let body = '';
    if (proxy.type === 'ss') {
        body = `ss, ${proxy.server}, ${proxy.port}, encrypt-method=${proxy.cipher}, password=${formatSurgeParamValue(proxy.password)}`;
        if (proxy.plugin) {
            if (proxy.plugin !== 'obfs') return '';
            const obfsMode = String(proxy['plugin-opts']?.mode || '').trim().toLowerCase();
            if (obfsMode !== 'http' && obfsMode !== 'tls') return '';
            body += `, obfs=${formatSurgeParamValue(obfsMode)}`;
            const obfsHost = String(proxy['plugin-opts']?.host || '').trim();
            if (obfsHost) body += `, obfs-host=${formatSurgeParamValue(obfsHost)}`;
        }
    } else if (proxy.type === 'vmess') {
        const transportSuffix = buildSurgeTransportSuffix(proxy);
        if (transportSuffix === null) return '';
        body = `vmess, ${proxy.server}, ${proxy.port}, username=${proxy.uuid}`;
        if (Number(proxy.alterId || 0) === 0) body += ', vmess-aead=true';
        if (proxy.tls) {
            body += ', tls=true';
            if (proxy.servername) body += `, sni=${formatSurgeParamValue(proxy.servername)}`;
            if (proxy['skip-cert-verify']) body += ', skip-cert-verify=true';
            if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) {
                body += `, alpn=${formatSurgeParamValue(proxy.alpn.join(','))}`;
            }
        }
        body += transportSuffix;
    } else if (proxy.type === 'trojan') {
        const transportSuffix = buildSurgeTransportSuffix(proxy);
        if (transportSuffix === null) return '';
        body = `trojan, ${proxy.server}, ${proxy.port}, password=${formatSurgeParamValue(proxy.password)}`;
        if (proxy.sni) body += `, sni=${formatSurgeParamValue(proxy.sni)}`;
        if (proxy['skip-cert-verify']) body += ', skip-cert-verify=true';
        if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) {
            body += `, alpn=${formatSurgeParamValue(proxy.alpn.join(','))}`;
        }
        body += transportSuffix;
    } else if (proxy.type === 'hysteria2') {
        if (proxy.obfs || proxy['obfs-password']) return '';
        body = `hysteria2, ${proxy.server}, ${proxy.port}, password=${formatSurgeParamValue(proxy.password)}`;
        if (proxy.sni) body += `, sni=${formatSurgeParamValue(proxy.sni)}`;
        if (proxy['skip-cert-verify']) body += ', skip-cert-verify=true';
        if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) {
            body += `, alpn=${formatSurgeParamValue(proxy.alpn.join(','))}`;
        }
        if (proxy['hop-interval'] !== undefined) body += `, hop-interval=${proxy['hop-interval']}`;
    } else if (proxy.type === 'tuic') {
        body = `tuic, ${proxy.server}, ${proxy.port}, password=${formatSurgeParamValue(proxy.password)}, uuid=${formatSurgeParamValue(proxy.uuid)}`;
        if (proxy.sni) body += `, sni=${formatSurgeParamValue(proxy.sni)}`;
        if (proxy['skip-cert-verify']) body += ', skip-cert-verify=true';
        if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) {
            body += `, alpn=${formatSurgeParamValue(proxy.alpn.join(','))}`;
        }
        if (proxy['congestion-controller']) {
            body += `, congestion-controller=${formatSurgeParamValue(proxy['congestion-controller'])}`;
        }
        if (proxy['udp-relay-mode']) {
            body += `, udp-relay-mode=${formatSurgeParamValue(proxy['udp-relay-mode'])}`;
        }
    } else if (proxy.type === 'socks5' || proxy.type === 'http') {
        const kind = proxy.type === 'http' ? (proxy.tls ? 'https' : 'http') : (proxy.tls ? 'socks5-tls' : 'socks5');
        body = `${kind}, ${proxy.server}, ${proxy.port}`;
        if (proxy.username || proxy.password) {
            body += `, ${formatSurgeParamValue(proxy.username || '')}, ${formatSurgeParamValue(proxy.password || '')}`;
        }
        if (proxy.tls && proxy.sni) body += `, sni=${formatSurgeParamValue(proxy.sni)}`;
        if (proxy.type === 'socks5' && proxy.udp) body += ', udp-relay=true';
    } else {
        return '';
    }

    const proxyName = sanitizeSurgeProxyName(proxy.name, usedNames);
    return `${proxyName} = ${body}`;
}

function buildSurgeConfigObject(links: any[] = [], routingPolicy = "rules") {
    const usedNames = new Set();
    const surgeUsedNames = new Set();
    const proxies = [];
    (Array.isArray(links) ? links : []).forEach((link, index) => {
        const proxy = parseMihomoProxyFromLink(link, usedNames, index + 1);
        if (!proxy || proxy.type === 'vless') return;
        const line = buildSurgeProxyLine(proxy, surgeUsedNames);
        if (line) {
            const eqIndex = line.indexOf(' = ');
            proxies.push({
                name: eqIndex >= 0 ? line.slice(0, eqIndex) : sanitizeSurgeProxyName(proxy.name),
                line,
            });
        }
    });
    if (proxies.length === 0) return null;

    const proxyNames = proxies.map((item) => item.name);
    return {
        general: SURGE_GENERAL_CONFIG,
        replica: SURGE_REPLICA_CONFIG,
        proxies,
        ...(() => {
                if (routingPolicy === 'global') return { groups: [`PROXY = select, ${proxyNames.join(', ')}`], rules: ['FINAL,PROXY'] };
                if (routingPolicy === 'auto') return { groups: [`AUTO = url-test, ${proxyNames.join(', ')}, url=http://cp.cloudflare.com/generate_204, interval=300`], rules: ['FINAL,AUTO'] };
                return {
                    groups: [
                        `PROXY = select, AUTO, ${proxyNames.join(', ')}, DIRECT`,
                        `AUTO = url-test, ${proxyNames.join(', ')}, url=http://cp.cloudflare.com/generate_204, interval=300`,
                    ],
                    rules: [
                        ...LOCAL_DIRECT_RULES,
                        'DOMAIN-SET,geosite:category-ads-all,REJECT',
                        'DOMAIN-SET,geosite:openai,PROXY',
                        'DOMAIN-SET,geosite:netflix,PROXY',
                        'DOMAIN-SET,geosite:youtube,PROXY',
                        'DOMAIN-SET,geosite:disney,PROXY',
                        'DOMAIN-SUFFIX,cn,DIRECT',
                        'GEOIP,CN,DIRECT',
                        'FINAL,PROXY'
                    ]
                };
            })(),
    };
}

function buildSurgeConfigFromLinks(
    links: any[] = [],
    subscriptionUrl = '',
    routingPolicy = 'rules',
    ruleTemplate: SubscriptionRuleTemplate | null = null
) {
    const effectivePolicy = ruleTemplate
        ? (ruleTemplate.basePreset === 'global' ? 'global' : (ruleTemplate.basePreset === 'direct-nodes' ? 'auto' : 'rules'))
        : routingPolicy;
    let config: any = buildSurgeConfigObject(links, effectivePolicy);
    if (!config) return '';
    if (ruleTemplate) {
        const proxyNames = Array.isArray(config.proxies) ? config.proxies.map((p: any) => String(p?.name || '')).filter(Boolean) : [];
        config = applyRuleTemplateToSurgeConfig(config, ruleTemplate, proxyNames);
    }

    const lines = [];
    const managedUrl = String(subscriptionUrl || '').trim();
    if (managedUrl) {
        lines.push(`#!MANAGED-CONFIG ${managedUrl} interval=${SURGE_MANAGED_INTERVAL_SECONDS} strict=false`);
        lines.push('');
    }

    lines.push('[General]');
    Object.entries(config.general).forEach(([key, value]) => {
        lines.push(`${key} = ${value}`);
    });
    lines.push('');

    lines.push('[Replica]');
    Object.entries(config.replica).forEach(([key, value]) => {
        lines.push(`${key} = ${value}`);
    });
    lines.push('');

    lines.push('[Proxy]');
    lines.push('DIRECT = direct');
    config.proxies.forEach((item) => {
        lines.push(item.line);
    });
    lines.push('');

    lines.push('[Proxy Group]');
    config.groups.forEach((item) => {
        lines.push(item);
    });
    lines.push('');

    lines.push('[Rule]');
    config.rules.forEach((item) => {
        lines.push(item);
    });

    return `${lines.join('\n')}\n`;
}

function hasSurgeCompatibleLinks(links: any[] = []) {
    return !!buildSurgeConfigObject(links);
}

function parseSemverLike(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    const match = text.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    if (!match) return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: match[3] ? Number(match[3]) : 0,
    };
}

function isSingboxLegacyConfig(version) {
    if (!version || Number.isNaN(version.major) || Number.isNaN(version.minor)) {
        return false;
    }
    if (version.major !== 1) {
        return version.major < 1;
    }
    return version.minor < 12;
}

function resolveSingboxConfigVersion(requestedVersion, userAgent = '') {
    const normalizedRequested = String(requestedVersion || '').trim().toLowerCase();
    if (normalizedRequested && normalizedRequested !== 'auto') {
        if (normalizedRequested === 'legacy') return '1.11';
        if (normalizedRequested === 'latest') return '1.12';
        const parsedRequested = parseSemverLike(normalizedRequested);
        if (parsedRequested) {
            return isSingboxLegacyConfig(parsedRequested) ? '1.11' : '1.12';
        }
    }

    const uaText = String(userAgent || '').trim();
    if (uaText) {
        const uaMatch = uaText.match(/sing-box\/(\d+\.\d+(?:\.\d+)?)/i) || uaText.match(/sing-box\s+(\d+\.\d+(?:\.\d+)?)/i);
        const parsedUaVersion = uaMatch?.[1] ? parseSemverLike(uaMatch[1]) : null;
        if (parsedUaVersion) {
            return isSingboxLegacyConfig(parsedUaVersion) ? '1.11' : '1.12';
        }
    }

    return '1.12';
}

function applyTransportToSingboxOutbound(outbound, network, options: any = {}) {
    const normalized = String(network || 'tcp').trim().toLowerCase() || 'tcp';
    if (['kcp', 'quic'].includes(normalized)) {
        return false;
    }
    if (normalized === 'tcp') {
        const headerType = String(options.headerType || '').trim().toLowerCase();
        if (headerType && headerType !== 'none') {
            return false;
        }
        return true;
    }
    if (normalized === 'xhttp') {
        const transport: any = {
            type: 'xhttp',
            path: decodeMaybeEncoded(options.path) || '/',
        };
        const host = decodeMaybeEncoded(options.host);
        if (host) {
            transport.host = host;
        }
        const mode = decodeMaybeEncoded(options.mode);
        if (mode && mode !== 'none') {
            transport.mode = mode;
        }
        outbound.transport = transport;
        return true;
    }
    if (normalized === 'http' || normalized === 'h2') {
        const transport: any = {
            type: 'http',
            path: decodeMaybeEncoded(options.path) || '/',
        };
        const hosts = splitCommaValues(decodeMaybeEncoded(options.host));
        if (hosts.length > 0) {
            transport.host = hosts;
        }
        outbound.transport = transport;
        return true;
    }
    if (normalized === 'ws') {
        const rawPath = decodeMaybeEncoded(options.path) || '/';
        const edMatch = rawPath.match(/^(.*?)\?ed=(\d+)$/i);
        const cleanPath = edMatch ? (edMatch[1] || '/') : rawPath;
        const maxEarlyData = Number(options.maxEarlyData || (edMatch ? edMatch[2] : 0)) || 0;
        const transport: any = {
            type: 'ws',
            path: cleanPath,
        };
        const host = decodeMaybeEncoded(options.host) || decodeMaybeEncoded(options.sni);
        if (host) {
            transport.headers = { Host: host };
        }
        if (maxEarlyData > 0) {
            transport.max_early_data = maxEarlyData;
            transport.early_data_header_name = decodeMaybeEncoded(options.earlyDataHeaderName) || 'Sec-WebSocket-Protocol';
        }
        outbound.transport = transport;
        return true;
    }
    if (normalized === 'grpc') {
        const serviceName = decodeMaybeEncoded(options.serviceName) || decodeMaybeEncoded(options.path);
        if (!serviceName) return false;
        outbound.transport = {
            type: 'grpc',
            service_name: serviceName,
        };
        return true;
    }
    if (normalized === 'httpupgrade') {
        const transport: any = {
            type: 'httpupgrade',
            path: decodeMaybeEncoded(options.path) || '/',
        };
        const host = decodeMaybeEncoded(options.host);
        if (host) {
            transport.host = host;
            transport.headers = { Host: host };
        }
        outbound.transport = transport;
        return true;
    }
    return false;
}

function applySharedSingboxTls(outbound, options: any = {}) {
    const security = String(options.security || '').trim().toLowerCase();
    const serverName = firstNonEmpty(options.servername, options.sni);
    const fingerprint = firstNonEmpty(options.clientFingerprint, options.fingerprint);
    const alpn = splitCommaValues(options.alpn);
    const publicKey = firstNonEmpty(options.publicKey);
    const shortId = firstNonEmpty(options.shortId);
    const echConfig = firstNonEmpty(options.ech);
    const skipCertVerify = normalizeBoolean(options.allowInsecure, false) || options.skipCertVerify === true;

    if (security === 'tls' || security === 'reality' || options.forceTls === true) {
        outbound.tls = {
            enabled: true,
            insecure: skipCertVerify,
        };
        if (serverName) outbound.tls.server_name = serverName;
        if (alpn.length > 0) outbound.tls.alpn = alpn;
        if (fingerprint) {
            outbound.tls.utls = {
                enabled: true,
                fingerprint,
            };
        }
        if (echConfig) {
            const bareEch = normalizeEchConfigBase64(echConfig);
            if (bareEch) {
                outbound.tls.ech = {
                    enabled: true,
                    config: [bareEch],
                };
            }
        }
    }

    if (security === 'reality' || publicKey) {
        if (!publicKey) return false;
        outbound.tls = outbound.tls || { enabled: true };
        outbound.tls.reality = {
            enabled: true,
            public_key: publicKey,
        };
        if (shortId) outbound.tls.reality.short_id = shortId;
    }
    return true;
}

function parseSingboxVmessOutbound(link, usedNames, index) {
    const encoded = String(link || '').slice('vmess://'.length).trim();
    if (!encoded) return null;

    let payload;
    try {
        payload = JSON.parse(decodeBase64Text(encoded));
    } catch {
        return null;
    }
    // See parseVmessProxy: a non-object payload (null/array/scalar) parses
    // cleanly but would throw on the property access below.
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

    const server = stripIpv6Brackets(firstNonEmpty(payload.add, payload.server));
    const serverPort = Number(payload.port);
    const uuid = firstNonEmpty(payload.id, payload.uuid);
    if (!server || !Number.isFinite(serverPort) || serverPort <= 0 || !uuid) return null;

    const outbound = {
        type: 'vmess',
        tag: makeUniqueName(payload.ps || extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        uuid,
        alter_id: Number(payload.aid || 0) || 0,
        security: firstNonEmpty(payload.scy, payload.cipher, 'auto'),
    };

    if (!applyTransportToSingboxOutbound(outbound, payload.net || 'tcp', {
        path: payload.path,
        host: firstNonEmpty(payload.host, payload.authority),
        sni: payload.sni,
        serviceName: payload.path,
        headerType: payload.type,
        mode: payload.mode || payload.type,
    })) {
        return null;
    }

    if (!applySharedSingboxTls(outbound, {
        security: payload.tls === 'tls' ? 'tls' : (payload.pbk ? 'reality' : ''),
        servername: payload.sni,
        alpn: payload.alpn,
        publicKey: payload.pbk,
        shortId: payload.sid,
        clientFingerprint: payload.fp,
        ech: payload.ech,
        allowInsecure: pickObjectInsecure(payload),
    })) {
        return null;
    }

    return outbound;
}

function parseSingboxVlessOutbound(link, usedNames, index) {
    let parsed;
    try {
        parsed = new URL(link);
    } catch {
        return null;
    }
    const server = stripIpv6Brackets(parsed.hostname);
    const serverPort = Number(parsed.port);
    const uuid = decodeMaybeEncoded(parsed.username);
    if (!server || !Number.isFinite(serverPort) || serverPort <= 0 || !uuid) return null;

    const query = parsed.searchParams;
    const encryption = String(query.get('encryption') || 'none').trim().toLowerCase();
    if (encryption && encryption !== 'none') return null;

    const outbound: any = {
        type: 'vless',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        uuid,
    };

    const flow = firstNonEmpty(query.get('flow'));
    if (flow) outbound.flow = flow;

    if (!applyTransportToSingboxOutbound(outbound, query.get('type') || 'tcp', {
        path: query.get('path'),
        host: query.get('host'),
        sni: query.get('sni'),
        serviceName: query.get('serviceName'),
        headerType: query.get('headerType'),
        mode: query.get('mode'),
        maxEarlyData: query.get('ed') || query.get('max-early-data') || query.get('max_early_data'),
        earlyDataHeaderName: query.get('eh') || query.get('early-data-header-name'),
    })) {
        return null;
    }

    if (!applySharedSingboxTls(outbound, {
        security: query.get('security'),
        servername: query.get('sni'),
        alpn: query.get('alpn'),
        publicKey: query.get('pbk'),
        shortId: query.get('sid'),
        clientFingerprint: query.get('fp'),
        ech: query.get('ech'),
        allowInsecure: pickQueryInsecure(query, false),
    })) {
        return null;
    }
    return outbound;
}

function parseSingboxTrojanOutbound(link, usedNames, index) {
    let parsed;
    try {
        parsed = new URL(link);
    } catch {
        return null;
    }
    const server = stripIpv6Brackets(parsed.hostname);
    const serverPort = Number(parsed.port);
    const password = decodeMaybeEncoded(parsed.username);
    if (!server || !Number.isFinite(serverPort) || serverPort <= 0 || !password) return null;

    const query = parsed.searchParams;
    const outbound = {
        type: 'trojan',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        password,
    };

    if (!applyTransportToSingboxOutbound(outbound, query.get('type') || 'tcp', {
        path: query.get('path'),
        host: query.get('host'),
        sni: query.get('sni'),
        serviceName: query.get('serviceName'),
        headerType: query.get('headerType'),
        mode: query.get('mode'),
        maxEarlyData: query.get('ed') || query.get('max-early-data') || query.get('max_early_data'),
        earlyDataHeaderName: query.get('eh') || query.get('early-data-header-name'),
    })) {
        return null;
    }

    if (!applySharedSingboxTls(outbound, {
        security: query.get('security') || 'tls',
        sni: query.get('sni'),
        alpn: query.get('alpn'),
        publicKey: query.get('pbk'),
        shortId: query.get('sid'),
        clientFingerprint: query.get('fp'),
        ech: query.get('ech'),
        allowInsecure: pickQueryInsecure(query, false),
        forceTls: true,
    })) {
        return null;
    }
    return outbound;
}

function parseSingboxShadowsocksOutbound(link, usedNames, index) {
    const withoutScheme = String(link || '').slice('ss://'.length);
    if (!withoutScheme) return null;
    const [targetPart] = withoutScheme.split('#');
    const targetText = String(targetPart || '');
    const queryIndex = targetText.indexOf('?');
    const mainPart = queryIndex >= 0 ? targetText.slice(0, queryIndex) : targetText;
    const queryText = queryIndex >= 0 ? targetText.slice(queryIndex + 1) : '';
    if (!mainPart) return null;

    let userInfo = '';
    let serverInfo = '';
    if (mainPart.includes('@')) {
        const splitIndex = mainPart.lastIndexOf('@');
        userInfo = mainPart.slice(0, splitIndex);
        serverInfo = mainPart.slice(splitIndex + 1);
    } else {
        try {
            const decoded = decodeBase64Text(mainPart);
            const splitIndex = decoded.lastIndexOf('@');
            if (splitIndex < 0) return null;
            userInfo = decoded.slice(0, splitIndex);
            serverInfo = decoded.slice(splitIndex + 1);
        } catch {
            return null;
        }
    }

    const { server, port: serverPort } = parseShadowsocksEndpoint(serverInfo);
    const { method, password } = parseShadowsocksUserInfo(userInfo);
    if (!server || !Number.isFinite(serverPort) || serverPort <= 0 || !method || !password) return null;

    const outbound: any = {
        type: 'shadowsocks',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        method,
        password,
    };

    if (queryText) {
        const params = new URLSearchParams(queryText);
        const pluginInfo = parseShadowsocksPluginInfo(params.get('plugin'), 'singbox');
        if (pluginInfo?.plugin) outbound.plugin = pluginInfo.plugin;
        if (pluginInfo?.plugin_opts) outbound.plugin_opts = pluginInfo.plugin_opts;
    }

    return outbound;
}

function formatSingboxServerPorts(rawPorts: unknown): string[] {
    const items = Array.isArray(rawPorts)
        ? rawPorts
        : String(rawPorts || '').split(/[,\s]+/);
    return items
        .map((item) => String(item || '').trim())
        .filter(Boolean)
        .map((entry) => {
            if (entry.includes(':')) return entry;
            if (entry.includes('-')) return entry.replace('-', ':');
            return `${entry}:${entry}`;
        });
}

function parseSingboxHysteria2Outbound(link, usedNames, index) {
    const base = parseHysteria2Outbound(link, usedNames, index);
    if (!base) return null;
    const outbound: any = {
        type: 'hysteria2',
        tag: base.tag,
        server: base.server,
        server_port: base.server_port,
        password: base.password,
        tls: base.tls,
    };
    if (base.obfs?.type) {
        const obfsType = String(base.obfs.type).trim().toLowerCase();
        if (obfsType === 'gecko') {
            outbound.obfs = {
                type: 'gecko',
                ...(base.obfs.password ? { password: base.obfs.password } : {}),
                ...(base.obfs.min_size !== undefined ? { min_packet_size: base.obfs.min_size } : {}),
                ...(base.obfs.max_size !== undefined ? { max_packet_size: base.obfs.max_size } : {}),
            };
        } else if (base.obfs.password) {
            outbound.obfs = {
                type: base.obfs.type,
                password: base.obfs.password,
            };
        }
    }
    const serverPorts = formatSingboxServerPorts(base.server_ports);
    if (serverPorts.length > 0) {
        outbound.server_ports = serverPorts;
    }
    if (base.hop_interval !== undefined) outbound.hop_interval = base.hop_interval;
    if (base.up_mbps !== undefined) outbound.up_mbps = base.up_mbps;
    if (base.down_mbps !== undefined) outbound.down_mbps = base.down_mbps;
    return outbound;
}

function parseSingboxTuicOutbound(link, usedNames, index) {
    const base = parseTuicOutbound(link, usedNames, index);
    if (!base) return null;
    const outbound: any = {
        type: 'tuic',
        tag: base.tag,
        server: base.server,
        server_port: base.server_port,
        uuid: base.uuid,
        password: base.password,
        tls: base.tls,
    };
    if (base.congestion_control) outbound.congestion_control = base.congestion_control;
    if (base.udp_relay_mode) outbound.udp_relay_mode = base.udp_relay_mode;
    if (typeof base.zero_rtt === 'boolean') {
        outbound.zero_rtt_handshake = base.zero_rtt;
    }
    return outbound;
}

// naive+https://user:pass@host:port?sni=...&uot=1 (s-ui v1.6.9/v1.6.11)
function parseSingboxNaiveOutbound(link, usedNames, index) {
    const endpoint = parseLinkEndpoint(link);
    if (!endpoint) return null;
    const { parsed, server, serverPort, query } = endpoint;
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    const username = decodeMaybeEncoded(parsed.username);
    const password = decodeMaybeEncoded(parsed.password);
    if (!username && !password) return null;

    // s-ui v1.6.9 (#1360): NaiveProxy outbounds reject uTLS / extra TLS options; keep minimal TLS block.
    const tls: Record<string, any> = { enabled: true };
    const serverName = pickQueryText(query, 'sni', 'peer');
    if (serverName) tls.server_name = serverName;
    if (pickQueryInsecure(query, false)) tls.insecure = true;

    const outbound: any = {
        type: 'naive',
        tag: makeUniqueName(extractLinkLabel(link, `NODE-${index}`), usedNames),
        server,
        server_port: serverPort,
        username,
        password,
        tls,
    };
    if (scheme === 'naive+quic') {
        outbound.quic = true;
    }
    // s-ui v1.6.11 (#1377): preserve UDP over TCP (`uot`) setting in Naive links.
    const uot = pickQueryText(query, 'uot', 'udp-over-tcp');
    if (uot) {
        outbound.udp_over_tcp = normalizeBoolean(uot, false);
    }
    return outbound;
}

function parseSingboxOutboundFromLink(link, usedNames, index) {
    const normalized = String(link || '').trim();
    if (!normalized) return null;
    if (normalized.startsWith('vmess://')) return parseSingboxVmessOutbound(normalized, usedNames, index);
    if (normalized.startsWith('vless://')) return parseSingboxVlessOutbound(normalized, usedNames, index);
    if (normalized.startsWith('trojan://')) return parseSingboxTrojanOutbound(normalized, usedNames, index);
    if (normalized.startsWith('ss://')) return parseSingboxShadowsocksOutbound(normalized, usedNames, index);
    if (/^(hy2|hysteria2):\/\//i.test(normalized)) return parseSingboxHysteria2Outbound(normalized, usedNames, index);
    if (normalized.startsWith('tuic://')) return parseSingboxTuicOutbound(normalized, usedNames, index);
    if (normalized.startsWith('hysteria://')) return parseHysteriaOutbound(normalized, usedNames, index);
    if (normalized.startsWith('anytls://')) return parseAnytlsOutbound(normalized, usedNames, index);
    if (/^naive\+(?:https|quic):\/\//i.test(normalized)) return parseSingboxNaiveOutbound(normalized, usedNames, index);
    if (SOCKS_OR_HTTP_LINK.test(normalized)) return parseSocksOrHttpOutbound(normalized, usedNames, index);
    return null;
}

function buildSingboxConfigObject(links: any[] = [], options: any = {}) {
    const configVersion = resolveSingboxConfigVersion(options.version, options.userAgent);
    const routingPolicy = options.routingPolicy || "rules";
    const usedNames = new Set();
    const proxies = [];
    (Array.isArray(links) ? links : []).forEach((link, index) => {
        const outbound = parseSingboxOutboundFromLink(link, usedNames, index + 1);
        if (outbound) proxies.push(outbound);
    });
    if (proxies.length === 0) return null;
    const proxyTags = proxies.map((item) => item.tag);

    if (configVersion === '1.11') {
        const defaultProxyDetour = routingPolicy === 'rules' ? '🚀 节点选择' : 'PROXY';
        return {
            dns: {
                servers: [
                    {
                        tag: 'dns_proxy',
                        address: 'tls://1.1.1.1',
                        detour: defaultProxyDetour,
                    },
                    {
                        tag: 'dns_direct',
                        address: 'https://dns.alidns.com/dns-query',
                        detour: 'DIRECT',
                        address_resolver: 'dns_resolver',
                    },
                    {
                        tag: 'dns_resolver',
                        address: '223.5.5.5',
                        detour: 'DIRECT',
                    },
                    {
                        tag: 'dns_fakeip',
                        address: 'fakeip',
                    },
                ],
                rules: [
                    {
                        domain_suffix: ['.cn'],
                        query_type: ['A', 'AAAA', 'CNAME'],
                        server: 'dns_direct',
                    },
                    {
                        query_type: ['A', 'AAAA'],
                        server: 'dns_fakeip',
                    },
                    {
                        query_type: 'CNAME',
                        server: 'dns_proxy',
                    },
                    {
                        query_type: ['A', 'AAAA', 'CNAME'],
                        invert: true,
                        server: 'dns_direct',
                        disable_cache: true,
                    },
                ],
                final: 'dns_direct',
                strategy: 'prefer_ipv4',
                independent_cache: true,
                fakeip: {
                    enabled: true,
                    inet4_range: '198.18.0.0/15',
                    inet6_range: 'fc00::/18',
                },
            },
            ntp: {
                enabled: true,
                server: 'time.apple.com',
                server_port: 123,
                interval: '30m',
            },
            inbounds: [
                { type: 'mixed', tag: 'mixed-in', listen: '0.0.0.0', listen_port: 2080 },
                { type: 'tun', tag: 'tun-in', address: '172.19.0.1/30', auto_route: true, strict_route: true, stack: 'mixed', sniff: true },
            ],
            ...(() => {
                if (routingPolicy === 'global') {
                    return { outbounds: [{ type: 'block', tag: 'REJECT' }, { type: 'direct', tag: 'DIRECT' }, ...proxies, { type: 'selector', tag: 'PROXY', outbounds: proxyTags }] };
                }
                if (routingPolicy === 'auto') {
                    return {
                        outbounds: [
                            { type: 'block', tag: 'REJECT' },
                            { type: 'direct', tag: 'DIRECT' },
                            ...proxies,
                            { type: 'urltest', tag: 'AUTO', outbounds: proxyTags, url: 'https://www.gstatic.com/generate_204', interval: '10m', tolerance: 50 },
                            { type: 'selector', tag: 'PROXY', outbounds: ['AUTO', ...proxyTags] },
                        ]
                    };
                }
                return {
                    outbounds: [
                        { type: 'block', tag: 'REJECT' },
                        { type: 'direct', tag: 'DIRECT' },
                        ...proxies,
                        { type: 'urltest', tag: '⚡ 自动优选', outbounds: proxyTags, url: 'https://www.gstatic.com/generate_204', interval: '10m', tolerance: 50 },
                        { type: 'selector', tag: '🚀 节点选择', outbounds: ['⚡ 自动优选', ...proxyTags, '🎯 全球直连'] },
                        { type: 'selector', tag: '🤖 AI 服务', outbounds: ['🚀 节点选择', ...proxyTags] },
                        { type: 'selector', tag: '🎬 国际流媒体', outbounds: ['🚀 节点选择', ...proxyTags] },
                        { type: 'selector', tag: '🛑 广告拦截', outbounds: ['REJECT', 'DIRECT'] },
                        { type: 'selector', tag: '🎯 全球直连', outbounds: ['DIRECT', '🚀 节点选择'] }
                    ]
                };
            })(),
            route: {
                rule_set: [
                { type: 'remote', tag: 'geoip-cn', format: 'binary', url: SINGBOX_GEOIP_CN_RULESET_URL, update_interval: '7d' },
                ...(routingPolicy === 'rules' ? [
                    { type: 'remote', tag: 'geosite-category-ads-all', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-category-ads-all.srs', update_interval: '7d' },
                    { type: 'remote', tag: 'geosite-openai', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-openai.srs', update_interval: '7d' },
                    { type: 'remote', tag: 'geosite-netflix', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-netflix.srs', update_interval: '7d' },
                    { type: 'remote', tag: 'geosite-youtube', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-youtube.srs', update_interval: '7d' },
                    { type: 'remote', tag: 'geosite-disney', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-disney.srs', update_interval: '7d' }
                ] : [])
            ],
                ...(() => {
                if (routingPolicy === 'global') return { rules: [{action:'sniff',timeout:'1s'},{protocol:'dns',action:'hijack-dns'},{ip_is_private:true,outbound:'DIRECT'}], final: 'PROXY' };
                if (routingPolicy === 'auto') return { rules: [{action:'sniff',timeout:'1s'},{protocol:'dns',action:'hijack-dns'},{ip_is_private:true,outbound:'DIRECT'}], final: 'AUTO' };
                return {
                    rules: [
                        {action:'sniff',timeout:'1s'},
                        {protocol:'dns',action:'hijack-dns'},
                        {ip_is_private:true,outbound:'🎯 全球直连'},
                        {rule_set:['geosite-category-ads-all'],outbound:'🛑 广告拦截'},
                        {rule_set:['geosite-openai'],outbound:'🤖 AI 服务'},
                        {rule_set:['geosite-netflix','geosite-youtube','geosite-disney'],outbound:'🎬 国际流媒体'},
                        {domain_suffix:['.cn'],outbound:'🎯 全球直连'},
                        {rule_set:['geoip-cn'],outbound:'🎯 全球直连'}
                    ],
                    final: '🚀 节点选择'
                };
            })(),
                auto_detect_interface: true,
            },
            experimental: {
                cache_file: {
                    enabled: true,
                    store_fakeip: true,
                },
            },
        };
    }

    return {
        dns: {
            servers: [
                {
                    type: 'tcp',
                    tag: 'dns_proxy',
                    server: '1.1.1.1',
                    detour: 'PROXY',
                    domain_resolver: 'dns_resolver',
                },
                {
                    type: 'https',
                    tag: 'dns_direct',
                    server: 'dns.alidns.com',
                    domain_resolver: 'dns_resolver',
                },
                {
                    type: 'udp',
                    tag: 'dns_resolver',
                    server: '223.5.5.5',
                },
                {
                    type: 'fakeip',
                    tag: 'dns_fakeip',
                    inet4_range: '198.18.0.0/15',
                    inet6_range: 'fc00::/18',
                },
            ],
            rules: [
                {
                    domain_suffix: ['.cn'],
                    query_type: ['A', 'AAAA'],
                    server: 'dns_direct',
                },
                {
                    query_type: ['A', 'AAAA'],
                    server: 'dns_fakeip',
                },
                {
                    query_type: 'CNAME',
                    server: 'dns_proxy',
                },
                {
                    query_type: ['A', 'AAAA', 'CNAME'],
                    invert: true,
                    action: 'predefined',
                    rcode: 'REFUSED',
                },
            ],
            final: 'dns_direct',
            independent_cache: true,
        },
        ntp: {
            enabled: true,
            server: 'time.apple.com',
            server_port: 123,
            interval: '30m',
        },
        inbounds: [
            { type: 'mixed', tag: 'mixed-in', listen: '0.0.0.0', listen_port: 2080 },
            { type: 'tun', tag: 'tun-in', address: '172.19.0.1/30', auto_route: true, strict_route: true, stack: 'mixed', sniff: true },
        ],
        ...(() => {
                if (routingPolicy === 'global') {
                    return { outbounds: [{ type: 'block', tag: 'REJECT' }, { type: 'direct', tag: 'DIRECT' }, ...proxies, { type: 'selector', tag: 'PROXY', outbounds: proxyTags }] };
                }
                if (routingPolicy === 'auto') {
                    return {
                        outbounds: [
                            { type: 'block', tag: 'REJECT' },
                            { type: 'direct', tag: 'DIRECT' },
                            ...proxies,
                            { type: 'urltest', tag: 'AUTO', outbounds: proxyTags, url: 'https://www.gstatic.com/generate_204', interval: '10m', tolerance: 50 },
                            { type: 'selector', tag: 'PROXY', outbounds: ['AUTO', ...proxyTags] },
                        ]
                    };
                }
                return {
                    outbounds: [
                        { type: 'block', tag: 'REJECT' },
                        { type: 'direct', tag: 'DIRECT' },
                        ...proxies,
                        { type: 'urltest', tag: 'AUTO', outbounds: proxyTags, url: 'https://www.gstatic.com/generate_204', interval: '10m', tolerance: 50 },
                        { type: 'selector', tag: 'PROXY', outbounds: ['AUTO', ...proxyTags, 'DIRECT'] },
                    ]
                };
            })(),
        route: {
            default_domain_resolver: 'dns_resolver',
            rule_set: [
                { type: 'remote', tag: 'geoip-cn', format: 'binary', url: SINGBOX_GEOIP_CN_RULESET_URL, update_interval: '7d' },
                ...(routingPolicy === 'rules' ? [
                    { type: 'remote', tag: 'geosite-category-ads-all', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-category-ads-all.srs', update_interval: '7d' },
                    { type: 'remote', tag: 'geosite-openai', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-openai.srs', update_interval: '7d' },
                    { type: 'remote', tag: 'geosite-netflix', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-netflix.srs', update_interval: '7d' },
                    { type: 'remote', tag: 'geosite-youtube', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-youtube.srs', update_interval: '7d' },
                    { type: 'remote', tag: 'geosite-disney', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-disney.srs', update_interval: '7d' }
                ] : [])
            ],
            ...(() => {
                if (routingPolicy === 'global') return { rules: [{action:'sniff',timeout:'1s'},{protocol:'dns',action:'hijack-dns'},{ip_is_private:true,action:'route',outbound:'DIRECT'}], final: 'PROXY' };
                if (routingPolicy === 'auto') return { rules: [{action:'sniff',timeout:'1s'},{protocol:'dns',action:'hijack-dns'},{ip_is_private:true,action:'route',outbound:'DIRECT'}], final: 'AUTO' };
                return {
                    rules: [
                        { action: 'sniff', timeout: '1s' },
                        { protocol: 'dns', action: 'hijack-dns' },
                        { ip_is_private: true, action: 'route', outbound: 'DIRECT' },
                        { rule_set: ['geosite-category-ads-all'], action: 'route', outbound: 'REJECT' },
                        { rule_set: ['geosite-openai'], action: 'route', outbound: 'PROXY' },
                        { rule_set: ['geosite-netflix', 'geosite-youtube', 'geosite-disney'], action: 'route', outbound: 'PROXY' },
                        { domain_suffix: ['.cn'], action: 'route', outbound: 'DIRECT' },
                        { rule_set: ['geoip-cn'], action: 'route', outbound: 'DIRECT' }
                    ],
                    final: 'PROXY'
                };
            })(),
            auto_detect_interface: true,
        },
        experimental: {
            cache_file: {
                enabled: true,
                store_fakeip: true,
            },
        },
    };
}

function buildSingboxConfigFromLinks(links: any[] = [], options: any = {}) {
    const ruleTemplate: SubscriptionRuleTemplate | null = options?.ruleTemplate || null;
    const effectiveOptions = ruleTemplate
        ? {
            ...options,
            routingPolicy: ruleTemplate.basePreset === 'global'
                ? 'global'
                : (ruleTemplate.basePreset === 'direct-nodes' ? 'auto' : 'rules'),
        }
        : options;
    let config: any = buildSingboxConfigObject(links, effectiveOptions);
    if (!config) return '';
    if (ruleTemplate) {
        const configVersion = resolveSingboxConfigVersion(effectiveOptions?.version, effectiveOptions?.userAgent);
        const builtinTypes = new Set(['direct', 'block', 'dns', 'selector', 'urltest']);
        const proxyTags = Array.isArray(config.outbounds)
            ? config.outbounds
                .filter((o: any) => o?.tag && !builtinTypes.has(String(o?.type || '').toLowerCase()))
                .map((o: any) => String(o.tag))
            : [];
        config = applyRuleTemplateToSingboxConfig(config, ruleTemplate, proxyTags, configVersion);
    }
    return `${JSON.stringify(config, null, 2)}\n`;
}

function hasSingboxCompatibleLinks(links: any[] = []) {
    return !!buildSingboxConfigObject(links);
}

function getForwardedProtocol(req) {
    const raw = req.headers['x-forwarded-proto'];
    if (Array.isArray(raw)) return raw[0] || req.protocol;
    if (typeof raw === 'string' && raw.trim()) return raw.split(',')[0].trim();
    return req.protocol;
}

function pickHeaderFirstValue(raw) {
    if (Array.isArray(raw)) {
        return String(raw[0] || '').trim();
    }
    const text = String(raw || '').trim();
    if (!text) return '';
    return text.split(',')[0].trim();
}

function normalizeBaseUrl(urlLike) {
    const text = String(urlLike || '').trim();
    if (!text) return '';
    try {
        const parsed = new URL(text);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '';
        return `${parsed.protocol}//${parsed.host}`;
    } catch {
        return '';
    }
}

function normalizeHttpUrlPreservePath(urlLike) {
    const text = String(urlLike || '').trim();
    if (!text) return '';
    try {
        const parsed = new URL(text);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '';
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString().replace(/\/+$/, '');
    } catch {
        return '';
    }
}

function normalizeSubscriptionConverterBaseUrl(urlLike) {
    const normalized = normalizeHttpUrlPreservePath(urlLike);
    if (!normalized) return '';
    try {
        const parsed = new URL(normalized);
        const pathname = parsed.pathname.replace(/\/+$/, '');
        parsed.pathname = pathname.replace(/\/(?:sub|clash|singbox|surge)$/i, '') || '/';
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString().replace(/\/+$/, '');
    } catch {
        return normalized;
    }
}

function parseHttpUrlSafe(urlLike) {
    const text = String(urlLike || '').trim();
    if (!text) return null;
    try {
        const parsed = new URL(text);
        if (!['http:', 'https:'].includes(parsed.protocol)) return null;
        return parsed;
    } catch {
        return null;
    }
}

function normalizeHttpUrlKeepQuery(urlLike) {
    const text = String(urlLike || '').trim();
    if (!text) return '';
    try {
        const parsed = new URL(text);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '';
        parsed.hash = '';
        return parsed.toString();
    } catch {
        return '';
    }
}

function canTrustForwardedBaseHeaders(req: any): boolean {
    const trustProxy = config.security?.trustProxy;
    if (trustProxy === true) return true;
    if (trustProxy === false) return false;
    const upstreamIp = normalizeIpAddress(req?.socket?.remoteAddress || '') || normalizeIpAddress(req?.ip || '');
    // Preserve unit-test compatibility when synthetic request mocks omit socket/ip fields.
    if (!upstreamIp) return true;
    return isPrivateOrLocalIp(upstreamIp) || (Array.isArray(req?.ips) && req.ips.length > 0);
}

function resolvePublicBase(req) {
    const runtime = systemSettingsStore.getSubscription();
    const configured = normalizeBaseUrl(runtime?.publicBaseUrl || config.subscription?.publicBaseUrl || '');
    if (configured) return configured;

    const trustForwarded = canTrustForwardedBaseHeaders(req);
    if (trustForwarded) {
        const forwardedProtocol = pickHeaderFirstValue(req.headers['x-forwarded-proto']) || getForwardedProtocol(req) || req.protocol;
        const forwardedHostRaw = pickHeaderFirstValue(req.headers['x-forwarded-host']);
        const forwardedPort = pickHeaderFirstValue(req.headers['x-forwarded-port']);
        if (forwardedHostRaw) {
            const host = formatHostHeaderWithPort(forwardedHostRaw, forwardedPort);
            const base = normalizeBaseUrl(`${forwardedProtocol}://${host}`);
            if (base) return base;
        }
    }

    const host = formatHostHeaderWithPort(typeof req.get === 'function' ? req.get('host') : req.headers?.host);
    const protocol = trustForwarded ? getForwardedProtocol(req) : (req.protocol || 'http');
    return normalizeBaseUrl(`${protocol}://${host}`);
}

function resolveSubscriptionConverterBaseUrl() {
    const runtime = systemSettingsStore.getSubscription();
    return normalizeSubscriptionConverterBaseUrl(
        runtime?.converterBaseUrl || config.subscription?.converter?.baseUrl || ''
    );
}

function resolveSubscriptionConverterConfigUrls(options: any = {}) {
    const runtime = systemSettingsStore.getSubscription();
    return {
        clash: normalizeHttpUrlKeepQuery(firstNonEmpty(
            options.converterClashConfigUrl,
            runtime?.converterClashConfigUrl,
            config.subscription?.converter?.clashConfigUrl || ''
        )),
        singbox: normalizeHttpUrlKeepQuery(firstNonEmpty(
            options.converterSingboxConfigUrl,
            runtime?.converterSingboxConfigUrl,
            config.subscription?.converter?.singboxConfigUrl || ''
        )),
        surge: normalizeHttpUrlKeepQuery(firstNonEmpty(
            options.converterSurgeConfigUrl,
            runtime?.converterSurgeConfigUrl,
            config.subscription?.converter?.surgeConfigUrl || ''
        )),
    };
}

function buildWorkerDirectConverterUrl(baseUrl, format, sourceUrl, configUrl) {
    const base = normalizeSubscriptionConverterBaseUrl(baseUrl);
    const source = normalizeHttpUrlKeepQuery(sourceUrl);
    const baseParsed = parseHttpUrlSafe(base);
    const configParsed = parseHttpUrlSafe(configUrl);
    if (!baseParsed || !configParsed || !source) return '';

    const configPath = configParsed.pathname.replace(/\/+$/, '');
    const sameOrigin = baseParsed.origin === configParsed.origin;
    const isWorkerConfigPath = /(?:^|\/)subconverter$/i.test(configPath);
    if (!sameOrigin || !isWorkerConfigPath) return '';

    const query: Record<string, any> = {};
    for (const [key, value] of configParsed.searchParams.entries()) {
        query[key] = value;
    }
    query.config = source;
    if (!Object.prototype.hasOwnProperty.call(query, 'ua')) {
        query.ua = '';
    }
    if (!Object.prototype.hasOwnProperty.call(query, 'customRules')) {
        query.customRules = '[]';
    }
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        params.append(key, String(value));
    }
    return `${base}/${format}?${params.toString()}`;
}

function buildExternalConverterUrl(baseUrl, format, sourceUrl, configUrl, options: any = {}) {
    const directUrl = buildWorkerDirectConverterUrl(
        baseUrl,
        format,
        firstNonEmpty(options.directSourceUrl, sourceUrl),
        configUrl
    );
    if (directUrl) return directUrl;

    const base = normalizeSubscriptionConverterBaseUrl(baseUrl);
    const source = normalizeHttpUrlKeepQuery(sourceUrl);
    const configSource = String(configUrl || '').trim();
    if (!base || !source || !configSource) return '';
    return appendQuery(`${base}/sub`, {
        target: format,
        url: source,
        config: configSource,
    });
}

function buildTokenPublicBase(req, email, rawToken) {
    const base = resolvePublicBase(req);
    const { tokenId, tokenSecret } = subscriptionTokenStore.parseToken(rawToken);
    if (!tokenId || !tokenSecret || !base) return '';
    return `${base}/api/subscriptions/public/t/${encodeURIComponent(tokenId)}/${encodeURIComponent(tokenSecret)}`;
}

function buildSubscriptionUrls(publicBase, mode, serverId, options: any = {}) {
    const base = String(publicBase || '').trim();
    if (!base) {
        return {
            subscriptionUrl: '',
            subscriptionUrlRaw: '',
            subscriptionUrlNative: '',
            subscriptionUrlReconstructed: '',
            subscriptionUrlNativeRaw: '',
            subscriptionUrlReconstructedRaw: '',
            subscriptionUrlV2rayn: '',
            subscriptionUrlClash: '',
            subscriptionUrlMihomo: '',
            subscriptionUrlSingbox: '',
            subscriptionUrlSurge: '',
            subscriptionConverterConfigured: false,
        };
    }
    const query = {
        serverId: serverId || undefined,
        mode: mode === 'auto' ? undefined : mode,
    };
    const subscriptionUrl = appendQuery(base, query);
    const subscriptionUrlRaw = appendQuery(subscriptionUrl, { format: 'raw' });
    const subscriptionUrlNative = appendQuery(base, {
        serverId: serverId || undefined,
        mode: 'native',
    });
    const subscriptionUrlReconstructed = appendQuery(base, {
        serverId: serverId || undefined,
        mode: 'reconstructed',
    });
    const subscriptionUrlNativeRaw = appendQuery(base, {
        serverId: serverId || undefined,
        mode: 'native',
        format: 'raw',
    });
    const subscriptionUrlReconstructedRaw = appendQuery(base, {
        serverId: serverId || undefined,
        mode: 'reconstructed',
        format: 'raw',
    });

    const subscriptionUrlV2rayn = subscriptionUrl;
    const converterBaseUrl = normalizeSubscriptionConverterBaseUrl(
        firstNonEmpty(options.converterBaseUrl, resolveSubscriptionConverterBaseUrl())
    );
    const converterConfigUrls = resolveSubscriptionConverterConfigUrls(options);
    const converterSourceUrl = subscriptionUrlRaw || subscriptionUrl;
    const directConverterSourceUrl = subscriptionUrl || converterSourceUrl;
    const externalClashUrl = buildExternalConverterUrl(
        converterBaseUrl,
        'clash',
        converterSourceUrl,
        converterConfigUrls.clash,
        { directSourceUrl: directConverterSourceUrl }
    );
    const externalSingboxUrl = buildExternalConverterUrl(
        converterBaseUrl,
        'singbox',
        converterSourceUrl,
        converterConfigUrls.singbox,
        { directSourceUrl: directConverterSourceUrl }
    );
    const externalSurgeUrl = buildExternalConverterUrl(
        converterBaseUrl,
        'surge',
        converterSourceUrl,
        converterConfigUrls.surge,
        { directSourceUrl: directConverterSourceUrl }
    );
    const subscriptionUrlClash = externalClashUrl || appendQuery(subscriptionUrl, { format: 'clash' });
    const subscriptionUrlMihomo = subscriptionUrlClash;
    const subscriptionUrlSingbox = externalSingboxUrl || appendQuery(subscriptionUrl, { format: 'singbox' });
    const subscriptionUrlSurge = externalSurgeUrl || appendQuery(subscriptionUrl, { format: 'surge' });
    const subscriptionConverterConfigured = !!(externalClashUrl || externalSingboxUrl || externalSurgeUrl);

    return {
        subscriptionUrl,
        subscriptionUrlRaw,
        subscriptionUrlNative,
        subscriptionUrlReconstructed,
        subscriptionUrlNativeRaw,
        subscriptionUrlReconstructedRaw,
        subscriptionUrlV2rayn,
        subscriptionUrlClash,
        subscriptionUrlMihomo,
        subscriptionUrlSingbox,
        subscriptionUrlSurge,
        subscriptionConverterConfigured,
        subscriptionClashExternalConfigured: !!externalClashUrl,
        subscriptionSingboxExternalConfigured: !!externalSingboxUrl,
        subscriptionSurgeExternalConfigured: !!externalSurgeUrl,
    };
}

function buildRequestScopedSubscriptionUrls(req, mode, serverId) {
    const base = resolvePublicBase(req);
    if (!base) return buildSubscriptionUrls('', mode, serverId);
    const urls = buildSubscriptionUrls(`${base}${req.baseUrl}${req.path}`, mode, serverId);
    const requestedTemplate = String(req?.query?.template || '').trim();
    const requestedPolicy = String(req?.query?.policy || '').trim();
    const extraQuery: Record<string, string> = {};
    if (requestedTemplate) {
        extraQuery.template = requestedTemplate;
    } else if (requestedPolicy && requestedPolicy.toLowerCase() !== 'rules') {
        extraQuery.policy = requestedPolicy;
    }
    if (Object.keys(extraQuery).length === 0) {
        return urls;
    }
    return {
        ...urls,
        subscriptionUrlClash: !urls.subscriptionClashExternalConfigured && urls.subscriptionUrlClash
            ? appendQuery(urls.subscriptionUrlClash, extraQuery)
            : urls.subscriptionUrlClash,
        subscriptionUrlMihomo: !urls.subscriptionClashExternalConfigured && urls.subscriptionUrlMihomo
            ? appendQuery(urls.subscriptionUrlMihomo, extraQuery)
            : urls.subscriptionUrlMihomo,
        subscriptionUrlSurge: !urls.subscriptionSurgeExternalConfigured && urls.subscriptionUrlSurge
            ? appendQuery(urls.subscriptionUrlSurge, extraQuery)
            : urls.subscriptionUrlSurge,
    };
}

function buildScopeTokenName(serverId = '') {
    return `auto-persistent:${serverId || 'all'}`;
}

function getOrCreateScopeToken(email, serverId = '', actor = 'admin', options: any = {}) {
    const scopeName = buildScopeTokenName(serverId);
    const existing = subscriptionTokenStore.getFirstActiveTokenByName(email, scopeName);
    if (existing?.token) {
        return {
            token: existing.token,
            metadata: existing.metadata,
            scopeName,
            autoIssued: false,
            issueError: null,
        };
    }

    // Only mint a new persistent token when the caller confirms this email resolves to a
    // real subscription. The admin subscription preview fetches on every keystroke, so
    // auto-issuing for any arbitrary string would mint never-expiring tokens (and audit
    // noise) for partial emails like "a", "al", "ali"…
    if (options.allowIssue === false) {
        return {
            token: '',
            metadata: null,
            scopeName,
            autoIssued: false,
            issueError: null,
        };
    }

    try {
        const issued = subscriptionTokenStore.issue(email, {
            name: scopeName,
            noExpiry: true,
            ttlDays: 0,
            ignoreActiveLimit: true,
            createdBy: actor,
        });
        return {
            token: issued.token,
            metadata: issued.metadata,
            scopeName,
            autoIssued: true,
            issueError: null,
        };
    } catch (error) {
        return {
            token: '',
            metadata: null,
            scopeName,
            autoIssued: false,
            issueError: error.message || 'Failed to issue persistent token',
        };
    }
}

function appendSubscriptionAccessAudit(req, payload: any = {}) {
    const ipDetails = resolveClientIpDetails(req);
    auditStore.appendSubscriptionAccess({
        email: payload.email,
        tokenId: payload.tokenId,
        ip: ipDetails.clientIp,
        clientIp: ipDetails.clientIp,
        proxyIp: ipDetails.proxyIp,
        ipSource: ipDetails.ipSource,
        cfCountry: ipDetails.cfCountry,
        userAgent: req?.headers?.['user-agent'] || '',
        status: payload.status,
        reason: payload.reason,
        serverId: payload.serverId,
        mode: payload.mode,
        format: payload.format,
    });
}

function resolveSingboxBuildOptions(req) {
    return {
        version: firstNonEmpty(req?.query?.singbox_version, req?.query?.sb_version, req?.query?.sb_ver),
        userAgent: pickHeaderFirstValue(req?.headers?.["user-agent"]) || "",
        routingPolicy: String(req?.query?.policy || "rules").toLowerCase(),
    };
}

function verifyPublicTokenRequest(hintedEmail, tokenId, tokenSecret, store = subscriptionTokenStore) {
    const normalizedHint = normalizeEmail(hintedEmail);
    let cleanSecret = String(tokenSecret || '').trim();
    const dotIndex = cleanSecret.indexOf('.');
    if (dotIndex >= 0) {
        cleanSecret = cleanSecret.slice(dotIndex + 1);
    }

    if (!normalizedHint) {
        return store.verifyByTokenId(tokenId, cleanSecret);
    }

    const verification = store.verify(normalizedHint, tokenId, cleanSecret);
    if (verification.ok || verification.reason !== 'not-found') {
        return {
            ...verification,
            email: normalizedHint,
        };
    }
    return store.verifyByTokenId(tokenId, cleanSecret);
}

interface PublicSubCacheEntry {
    body: string;
    contentType: string;
    userInfo: string;
    tokenId: string;
    status: number;
    timestamp: number;
}

const PUBLIC_SUB_CACHE = new Map<string, PublicSubCacheEntry>();
const PUBLIC_SUB_CACHE_TTL = 30_000;
const PUBLIC_SUB_CACHE_MAX_ENTRIES = 500;

function pruneExpiredPublicSubCache(now: number = Date.now()): void {
    for (const [key, entry] of PUBLIC_SUB_CACHE.entries()) {
        if (!entry || (now - entry.timestamp) >= PUBLIC_SUB_CACHE_TTL) {
            PUBLIC_SUB_CACHE.delete(key);
        }
    }
}

export function getPublicSubCacheEntry(cacheKey: string, now: number = Date.now()): PublicSubCacheEntry | null {
    const entry = PUBLIC_SUB_CACHE.get(cacheKey);
    if (!entry) return null;
    if ((now - entry.timestamp) >= PUBLIC_SUB_CACHE_TTL) {
        PUBLIC_SUB_CACHE.delete(cacheKey);
        return null;
    }
    PUBLIC_SUB_CACHE.delete(cacheKey);
    PUBLIC_SUB_CACHE.set(cacheKey, entry);
    return entry;
}

export function setPublicSubCacheEntry(
    cacheKey: string,
    entry: PublicSubCacheEntry,
    maxEntries: number = PUBLIC_SUB_CACHE_MAX_ENTRIES
): void {
    const cap = Math.max(1, Number(maxEntries) || PUBLIC_SUB_CACHE_MAX_ENTRIES);
    if (PUBLIC_SUB_CACHE.has(cacheKey)) {
        PUBLIC_SUB_CACHE.delete(cacheKey);
    } else if (PUBLIC_SUB_CACHE.size >= cap) {
        pruneExpiredPublicSubCache(entry.timestamp);
        while (PUBLIC_SUB_CACHE.size >= cap) {
            const oldestKey = PUBLIC_SUB_CACHE.keys().next().value;
            if (oldestKey === undefined) break;
            PUBLIC_SUB_CACHE.delete(oldestKey);
        }
    }
    PUBLIC_SUB_CACHE.set(cacheKey, entry);
}

export function getPublicSubCacheSize(): number {
    return PUBLIC_SUB_CACHE.size;
}

export function invalidatePublicSubCache(email: string = ''): void {
    invalidateMergedLinksCache(email);
    if (!email) {
        PUBLIC_SUB_CACHE.clear();
        return;
    }
    const norm = normalizeEmail(email);
    for (const key of Array.from(PUBLIC_SUB_CACHE.keys())) {
        if (key.startsWith(`${norm}:`)) {
            PUBLIC_SUB_CACHE.delete(key);
        }
    }
}

function sanitizeProfileTitleHeader(value: unknown): string {
    return String(value || '')
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
        .trim()
        .slice(0, 64);
}

const EMPTY_CLASH_POLICY_YAML = 'proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n';
const EMPTY_SINGBOX_POLICY_JSON = '{"outbounds":[{"type":"direct","tag":"DIRECT"}]}';
const EMPTY_SURGE_POLICY_CONF = '[General]\nloglevel = notify\n\n[Rule]\nFINAL,DIRECT\n';

function buildPolicyBlockedPayload(format: string) {
    if (format === 'clash') {
        return {
            contentType: 'text/yaml; charset=utf-8',
            body: EMPTY_CLASH_POLICY_YAML,
        };
    }
    if (format === 'singbox') {
        return {
            contentType: 'application/json; charset=utf-8',
            body: EMPTY_SINGBOX_POLICY_JSON,
        };
    }
    if (format === 'surge') {
        return {
            contentType: 'text/plain; charset=utf-8',
            body: EMPTY_SURGE_POLICY_CONF,
        };
    }
    const emptyPayload = buildSubscriptionPayload([]);
    return {
        contentType: 'text/plain; charset=utf-8',
        body: format === 'raw' ? emptyPayload.raw : emptyPayload.encoded,
    };
}

async function handlePublicTokenRequest(req, res, emailFromPath = '') {
    const hintedEmail = normalizeEmail(emailFromPath || req.params.email);
    const tokenId = String(req.params.tokenId || '').trim();
    const tokenSecret = String(req.params.token || '').trim();
    const mode = normalizeMode(req.query.mode);
    const serverId = normalizeServerId(req.query.serverId);
    const routingPolicy = String(req.query.policy || "rules").toLowerCase();
    // `target` is the subconverter-style alias for `format` that most client apps send.
    const requestedFormat = normalizeSubscriptionFormat(firstNonEmpty(req.query.format, req.query.target));
    const rawUserAgent = String(req.headers['user-agent'] || '');
    const format = requestedFormat === 'auto' ? resolveFormatForUserAgent(rawUserAgent) : requestedFormat;

    if (!tokenId || !tokenSecret) {
        appendSecurityAudit('subscription_public_denied', req, {
            reason: 'missing-token',
            email: hintedEmail,
            tokenId,
        });
        appendSubscriptionAccessAudit(req, {
            email: hintedEmail,
            tokenId,
            status: 'denied',
            reason: 'missing-token',
            mode,
            serverId,
            format,
        });
        return res.status(403).send('invalid subscription token');
    }

    const verification = verifyPublicTokenRequest(hintedEmail, tokenId, tokenSecret);
    const email = normalizeEmail(verification?.email || hintedEmail);
    if (!verification.ok) {
        appendSecurityAudit('subscription_public_denied', req, {
            reason: verification.reason,
            email,
            tokenId,
        });
        appendSubscriptionAccessAudit(req, {
            email,
            tokenId,
            status: verification.reason === 'expired'
                ? 'expired'
                : (verification.reason === 'revoked' ? 'revoked' : 'denied'),
            reason: verification.reason,
            mode,
            serverId,
            format,
        });
        if (verification.reason === 'expired') {
            return res.status(410).send('subscription token expired');
        }
        if (verification.reason === 'revoked') {
            return res.status(401).send('subscription token revoked');
        }
        if (verification.reason === 'not-found') {
            return res.status(404).send('subscription token not found');
        }
        return res.status(401).send('invalid subscription token');
    }

    const user = userStore.getBySubscriptionEmail(email) || userStore.getByEmail(email) || null;
    if (user) {
        if (user.enabled === false) {
            return res.status(403).send('user is disabled');
        }
        if (user.isGuest === true && user.guestExpiresAt && new Date(user.guestExpiresAt).getTime() < Date.now()) {
            return res.status(410).send('guest pass expired');
        }
        if (user.expiresAt && new Date(user.expiresAt).getTime() < Date.now()) {
            return res.status(410).send('user subscription expired');
        }
    }

    const ua = rawUserAgent.slice(0, 50);
    const resolvedSingboxVersion = format === 'singbox'
        ? resolveSingboxConfigVersion(resolveSingboxBuildOptions(req).version, rawUserAgent)
        : '';
    const effectivePolicyForTemplate = resolveEffectivePolicyForEmail(email);
    const requestedTemplateId = String(req.query.template || '').trim();
    const ruleTemplate = subscriptionRuleTemplateStore.resolveTemplate({
        requestedTemplateId,
        legacyPolicy: String(req.query.policy || '').trim(),
        userPolicyTemplateId: effectivePolicyForTemplate?.subscriptionRuleTemplateId || '',
        isEndUser: true,
    });
    const publicBase = resolvePublicBase(req);
    const profileTitle = sanitizeProfileTitleHeader(email || 'NMS');
    const cacheKey = `${email}:${tokenId}:${format}:${mode}:${serverId || 'all'}:${routingPolicy}:${ruleTemplate.id}:${resolvedSingboxVersion}:${publicBase}:${ua}`;
    const cached = getPublicSubCacheEntry(cacheKey);
    if (cached) {
        subscriptionTokenStore.touchLastUsedByTokenId(tokenId);
        res.setHeader('Content-Type', cached.contentType);
        res.setHeader('X-Subscription-Token-Id', cached.tokenId);
        if (profileTitle) {
            res.setHeader('Profile-Title', profileTitle);
        }
        if (cached.userInfo) {
            res.setHeader('Subscription-Userinfo', cached.userInfo);
        }
        res.setHeader('X-NMS-Cache', 'HIT');
        return res.status(cached.status).send(cached.body);
    }

    const {
        links,
        serverNotFound,
        inactiveReason,
        uploadTrafficBytes,
        downloadTrafficBytes,
        trafficLimitBytes,
        expiryTime,
    } = await buildMergedLinksByEmail(email, { mode, serverId, applyFailover: true });
    if (serverNotFound) {
        appendSubscriptionAccessAudit(req, {
            email,
            tokenId,
            status: 'denied',
            reason: 'server-not-found',
            mode,
            serverId,
            format,
        });
        return res.status(404).send('server not found');
    }
    if (links.length === 0) {
        // A valid token whose policy scopes the user to zero servers is enforcement,
        // not a broken link: serve an empty 200 payload so client apps clear their
        // node list instead of keeping stale nodes behind a 410 error.
        if (inactiveReason === 'blocked-by-policy') {
            subscriptionTokenStore.touchLastUsedByTokenId(tokenId);
            appendSubscriptionAccessAudit(req, {
                email,
                tokenId,
                status: 'success',
                reason: 'blocked-by-policy',
                mode,
                serverId,
                format,
            });
            const userInfo = buildSubscriptionUserInfoHeader({
                uploadTrafficBytes,
                downloadTrafficBytes,
                trafficLimitBytes,
                expiryTime,
            });
            const blockedPayload = buildPolicyBlockedPayload(format);
            res.setHeader('Content-Type', blockedPayload.contentType);
            res.setHeader('X-Subscription-Token-Id', tokenId);
            res.setHeader('Subscription-Userinfo', userInfo);
            setPublicSubCacheEntry(cacheKey, {
                body: blockedPayload.body,
                contentType: blockedPayload.contentType,
                userInfo,
                tokenId,
                status: 200,
                timestamp: Date.now(),
            });
            return res.send(blockedPayload.body);
        }
        appendSubscriptionAccessAudit(req, {
            email,
            tokenId,
            status: inactiveReason === 'all-expired-or-disabled' ? 'expired' : 'denied',
            reason: inactiveReason || 'no-links-found',
            mode,
            serverId,
            format,
        });
        return res.status(410).send(inactiveReason || 'no links found');
    }

    subscriptionTokenStore.touchLastUsedByTokenId(tokenId);
    appendSubscriptionAccessAudit(req, {
        email,
        tokenId,
        status: 'success',
        reason: 'ok',
        mode,
        serverId,
        format,
    });
    const { raw, encoded } = buildSubscriptionPayload(links);
    const scopedUrls = buildRequestScopedSubscriptionUrls(req, mode, serverId);
    const userInfo = buildSubscriptionUserInfoHeader({
        uploadTrafficBytes,
        downloadTrafficBytes,
        trafficLimitBytes,
        expiryTime,
    });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Subscription-Token-Id', tokenId);
    if (profileTitle) {
        res.setHeader('Profile-Title', profileTitle);
    }
    res.setHeader('Subscription-Userinfo', userInfo);
    if (format === 'clash') {
        const yaml = buildMihomoConfigFromLinks(links, scopedUrls.subscriptionUrlClash, routingPolicy, ruleTemplate);
        if (!yaml) {
            return res.status(410).send('no clash-compatible links found');
        }
        res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
        setPublicSubCacheEntry(cacheKey, {
            body: yaml,
            contentType: 'text/yaml; charset=utf-8',
            userInfo,
            tokenId,
            status: 200,
            timestamp: Date.now(),
        });
        return res.send(yaml);
    }
    if (format === 'singbox') {
        const profile = buildSingboxConfigFromLinks(links, {
            ...resolveSingboxBuildOptions(req),
            ruleTemplate,
        });
        if (!profile) {
            return res.status(410).send('no sing-box-compatible links found');
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        setPublicSubCacheEntry(cacheKey, {
            body: profile,
            contentType: 'application/json; charset=utf-8',
            userInfo,
            tokenId,
            status: 200,
            timestamp: Date.now(),
        });
        return res.send(profile);
    }
    if (format === 'surge') {
        const profile = buildSurgeConfigFromLinks(links, scopedUrls.subscriptionUrlSurge, routingPolicy, ruleTemplate);
        if (!profile) {
            return res.status(410).send('no surge-compatible links found');
        }
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        setPublicSubCacheEntry(cacheKey, {
            body: profile,
            contentType: 'text/plain; charset=utf-8',
            userInfo,
            tokenId,
            status: 200,
            timestamp: Date.now(),
        });
        return res.send(profile);
    }
    if (format === 'happ') {
        const happPayload = buildSubscriptionPayload(buildHappLinks(links)).encoded;
        setPublicSubCacheEntry(cacheKey, {
            body: happPayload,
            contentType: 'text/plain; charset=utf-8',
            userInfo,
            tokenId,
            status: 200,
            timestamp: Date.now(),
        });
        return res.send(happPayload);
    }
    const finalBody = format === 'raw' ? raw : encoded;
    setPublicSubCacheEntry(cacheKey, {
        body: finalBody,
        contentType: 'text/plain; charset=utf-8',
        userInfo,
        tokenId,
        status: 200,
        timestamp: Date.now(),
    });
    return res.send(finalBody);
}

router.get('/public/t/:tokenId/:token', async (req, res, next) => {
    try {
        return await handlePublicTokenRequest(req, res, '');
    } catch (error) {
        return next(error);
    }
});

// Legacy route for backward compatibility.
router.get('/public/:email/:tokenId/:token', async (req, res, next) => {
    try {
        return await handlePublicTokenRequest(req, res, req.params.email);
    } catch (error) {
        return next(error);
    }
});

router.get('/public/:email/:sig', async (req, res, next) => {
    try {
        if (config.subscription.legacySignatureEnabled !== true) {
            // Legacy links are permanent and not individually revocable, so they are
            // off by default (SUB_LEGACY_SIGNATURE_ENABLED). No audit write here: this
            // path is unauthenticated and must not grow the audit store per request.
            return res.status(410).send('legacy subscription links are disabled; request a new subscription link');
        }
        const email = normalizeEmail(req.params.email);
        const sig = String(req.params.sig || '');
        const mode = normalizeMode(req.query.mode);
        const serverId = normalizeServerId(req.query.serverId);
        const routingPolicy = String(req.query.policy || "rules").toLowerCase();
        const requestedFormat = normalizeSubscriptionFormat(firstNonEmpty(req.query.format, req.query.target));
        const format = requestedFormat === 'auto'
            ? resolveFormatForUserAgent(String(req.headers['user-agent'] || ''))
            : requestedFormat;

        if (!email || !verifyEmailSig(email, sig)) {
            appendSecurityAudit('subscription_public_denied_legacy', req, {
                reason: 'invalid-signature',
                email,
            });
            appendSubscriptionAccessAudit(req, {
                email,
                tokenId: 'legacy-signature',
                status: 'denied',
                reason: 'invalid-signature',
                mode,
                serverId,
                format,
            });
            return res.status(403).send('invalid subscription signature');
        }

        const user = userStore.getBySubscriptionEmail(email) || userStore.getByEmail(email) || null;
        if (user) {
            if (user.enabled === false) {
                return res.status(403).send('user is disabled');
            }
            if (user.isGuest === true && user.guestExpiresAt && new Date(user.guestExpiresAt).getTime() < Date.now()) {
                return res.status(410).send('guest pass expired');
            }
            if (user.expiresAt && new Date(user.expiresAt).getTime() < Date.now()) {
                return res.status(410).send('user subscription expired');
            }
        }

        subscriptionTokenStore.migrateLegacySigToken(email, sig, { createdBy: 'legacy-signature' });
        const effectivePolicyForTemplate = resolveEffectivePolicyForEmail(email);
        const requestedTemplateId = String(req.query.template || '').trim();
        const ruleTemplate = subscriptionRuleTemplateStore.resolveTemplate({
            requestedTemplateId,
            legacyPolicy: String(req.query.policy || '').trim(),
            userPolicyTemplateId: effectivePolicyForTemplate?.subscriptionRuleTemplateId || '',
            isEndUser: true,
        });
        const {
            links,
            serverNotFound,
            inactiveReason,
            uploadTrafficBytes,
            downloadTrafficBytes,
            trafficLimitBytes,
            expiryTime,
        } = await buildMergedLinksByEmail(email, { mode, serverId, applyFailover: true });
        if (serverNotFound) {
            appendSubscriptionAccessAudit(req, {
                email,
                tokenId: 'legacy-signature',
                status: 'denied',
                reason: 'server-not-found',
                mode,
                serverId,
                format,
            });
            return res.status(404).send('server not found');
        }
        const profileTitle = sanitizeProfileTitleHeader(email || 'NMS');
        if (links.length === 0) {
            // Mirror the token route: policy-scoped-to-zero is enforcement, serve empty 200.
            if (inactiveReason === 'blocked-by-policy') {
                appendSubscriptionAccessAudit(req, {
                    email,
                    tokenId: 'legacy-signature',
                    status: 'success',
                    reason: 'blocked-by-policy',
                    mode,
                    serverId,
                    format,
                });
                const blockedPayload = buildPolicyBlockedPayload(format);
                res.setHeader('Content-Type', blockedPayload.contentType);
                res.setHeader('X-Subscription-Legacy', '1');
                if (profileTitle) {
                    res.setHeader('Profile-Title', profileTitle);
                }
                res.setHeader('Subscription-Userinfo', buildSubscriptionUserInfoHeader({
                    uploadTrafficBytes,
                    downloadTrafficBytes,
                    trafficLimitBytes,
                    expiryTime,
                }));
                return res.send(blockedPayload.body);
            }
            appendSubscriptionAccessAudit(req, {
                email,
                tokenId: 'legacy-signature',
                status: inactiveReason === 'all-expired-or-disabled' ? 'expired' : 'denied',
                reason: inactiveReason || 'no-links-found',
                mode,
                serverId,
                format,
            });
            return res.status(410).send(inactiveReason || 'no links found');
        }

        appendSubscriptionAccessAudit(req, {
            email,
            tokenId: 'legacy-signature',
            status: 'success',
            reason: 'ok',
            mode,
            serverId,
            format,
        });
        const { raw, encoded } = buildSubscriptionPayload(links);
        const scopedUrls = buildRequestScopedSubscriptionUrls(req, mode, serverId);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('X-Subscription-Legacy', '1');
        if (profileTitle) {
            res.setHeader('Profile-Title', profileTitle);
        }
        res.setHeader('Subscription-Userinfo', buildSubscriptionUserInfoHeader({
            uploadTrafficBytes,
            downloadTrafficBytes,
            trafficLimitBytes,
            expiryTime,
        }));
        if (format === 'clash') {
            const yaml = buildMihomoConfigFromLinks(links, scopedUrls.subscriptionUrlClash, routingPolicy, ruleTemplate);
            if (!yaml) {
                return res.status(410).send('no clash-compatible links found');
            }
            res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
            return res.send(yaml);
        }
        if (format === 'singbox') {
            const profile = buildSingboxConfigFromLinks(links, {
                ...resolveSingboxBuildOptions(req),
                ruleTemplate,
            });
            if (!profile) {
                return res.status(410).send('no sing-box-compatible links found');
            }
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            return res.send(profile);
        }
        if (format === 'surge') {
            const profile = buildSurgeConfigFromLinks(links, scopedUrls.subscriptionUrlSurge, routingPolicy, ruleTemplate);
            if (!profile) {
                return res.status(410).send('no surge-compatible links found');
            }
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            return res.send(profile);
        }
        if (format === 'happ') return res.send(buildSubscriptionPayload(buildHappLinks(links)).encoded);
        if (format === 'raw') return res.send(raw);
        return res.send(encoded);
    } catch (error) {
        return next(error);
    }
});

router.get('/users', authMiddleware, auditorOrAbove, async (req, res, next) => {
    try {
        const requestedServerId = normalizeServerId(req.query.serverId);
        const allServers = serverStore.getAll();
        const targetServers = requestedServerId
            ? allServers.filter((item) => item.id === requestedServerId)
            : allServers;

        if (requestedServerId && targetServers.length === 0) {
            return res.status(404).json({ success: false, msg: pickRequestText(req, '节点不存在，请刷新节点列表后重试', 'Node not found. Refresh the node list and try again.') });
        }

        const emails = new Set<string>();
        const warnings = [];

        const snapshots = await getServerPanelSnapshots({
            servers: targetServers,
            includeOnlines: false,
        });

        snapshots.forEach((snapshot, index) => {
            const serverMeta = targetServers[index] || snapshot?.server || {};
            const inbounds = sortInboundsForServer(serverMeta.id, Array.isArray(snapshot?.inbounds) ? snapshot.inbounds : []);

            if (snapshot?.inboundsError) {
                warnings.push({
                    serverId: serverMeta.id,
                    server: serverMeta.name,
                    reason: snapshot.inboundsError.message,
                });
                return;
            }

            for (const inbound of inbounds) {
                const clients = parseInboundClients(inbound);
                for (const entry of clients) {
                    const email = normalizeEmail(entry.email);
                    if (email) emails.add(email);
                }
            }
        });

        const users = Array.from(emails).sort((a, b) => a.localeCompare(b));
        return res.json({
            success: true,
            obj: {
                users,
                total: users.length,
                serverScope: requestedServerId || 'all',
                warnings,
            },
        });
    } catch (error) {
        return next(error);
    }
});

router.get('/access/summary', authMiddleware, auditorOrAbove, async (req, res) => {
    try {
        const baseFilters = {
            from: req.query.from,
            to: req.query.to,
            email: req.query.email,
            tokenId: req.query.tokenId,
            status: req.query.status,
            ip: req.query.ip,
            serverId: req.query.serverId,
        };
        const summary = await summarizeSubscriptionAccess(baseFilters, {
            includeGeo: shouldIncludeGeoLookup(req),
        });
        const windows = {};
        const windowDays = parseWindowDays(req.query.windows);

        if (windowDays.length > 0) {
            const now = Date.now();
            for (const days of windowDays) {
                const from = new Date(now - (days * 24 * 60 * 60 * 1000)).toISOString();
                const to = new Date(now).toISOString();
                windows[String(days)] = await summarizeSubscriptionAccess({
                    ...baseFilters,
                    from,
                    to,
                }, {
                    includeGeo: false,
                });
            }
        }
        return res.json({
            success: true,
            obj: {
                ...summary,
                windows,
            },
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            msg: error.message || 'Failed to query access summary',
        });
    }
});

router.get('/access', authMiddleware, auditorOrAbove, async (req, res) => {
    try {
        const result = await querySubscriptionAccess({
            page: req.query.page,
            pageSize: req.query.pageSize,
            from: req.query.from,
            to: req.query.to,
            email: req.query.email,
            tokenId: req.query.tokenId,
            status: req.query.status,
            ip: req.query.ip,
            serverId: req.query.serverId,
        }, {
            includeGeo: shouldIncludeGeoLookup(req),
        });
        return res.json({
            success: true,
            obj: result,
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            msg: error.message || 'Failed to query access logs',
        });
    }
});

/**
 * GET /api/subscriptions/concurrency-sentinel — 获取集群并发监控报告
 */
router.get('/concurrency-sentinel', authMiddleware, auditorOrAbove, async (req: any, res: any) => {
    try {
        const { sweepClusterConcurrency } = await import('../services/concurrencySentinel.js');
        const force = req.query.force === 'true' || req.query.force === '1';
        const targetEmail = typeof req.query.email === 'string' ? req.query.email : undefined;
        const report = await sweepClusterConcurrency({ force, targetEmail });
        return res.json({ success: true, obj: report });
    } catch (error: any) {
        return res.status(500).json({ success: false, msg: error.message || 'Failed to sweep concurrency' });
    }
});

/**
 * POST /api/subscriptions/concurrency-sentinel/sweep — 手动触发全局并发扫描
 */
router.post('/concurrency-sentinel/sweep', authMiddleware, operatorOrAbove, async (req: any, res: any) => {
    try {
        const { sweepClusterConcurrency } = await import('../services/concurrencySentinel.js');
        const autoKick = req.body?.autoKick === true;
        const targetEmail = typeof req.body?.email === 'string' ? req.body.email : undefined;
        const report = await sweepClusterConcurrency({ force: true, targetEmail, autoKick });
        return res.json({ success: true, obj: report });
    } catch (error: any) {
        return res.status(500).json({ success: false, msg: error.message || 'Failed to execute concurrency sweep' });
    }
});

/**
 * POST /api/subscriptions/concurrency-sentinel/kick — 强制踢出用户在线连接
 */
router.post('/concurrency-sentinel/kick', authMiddleware, operatorOrAbove, async (req: any, res: any) => {
    try {
        const email = String(req.body?.email || '').trim();
        if (!email) {
            return res.status(400).json({ success: false, msg: 'Email is required' });
        }
        const { kickUserSessions } = await import('../services/concurrencySentinel.js');
        const serverIds = Array.isArray(req.body?.serverIds) ? req.body.serverIds : undefined;
        const result = await kickUserSessions(email, serverIds);
        return res.json({ success: true, obj: result });
    } catch (error: any) {
        return res.status(500).json({ success: false, msg: error.message || 'Failed to kick user sessions' });
    }
});

// ── Active Port-Level Failover ───────────────────────────────

router.get('/failover/status', authMiddleware, auditorOrAbove, (_req, res) => {
    return res.json({
        success: true,
        obj: inboundPortProbeService.getStatus(),
    });
});

router.post('/failover/probe', authMiddleware, operatorOrAbove, async (req, res, next) => {
    try {
        const result = await inboundPortProbeService.probeAll({ force: true });
        invalidatePublicSubCache();
        appendSecurityAudit('subscription_failover_probe_triggered', req, {
            probeableInbounds: result.summary.probeableInbounds,
            excludedInbounds: result.summary.excludedInbounds,
            circuitBreakerOpen: result.summary.circuitBreakerOpen,
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '入站端口探测已完成', 'Inbound port probe completed'),
            obj: result,
        });
    } catch (error) {
        return next(error);
    }
});

// ── Subscription Rule Templates ──────────────────────────────

router.get('/rule-templates', authMiddleware, (req: any, res) => {
    const role = String(req.user?.role || '').trim().toLowerCase();
    const isStaff = role === 'admin' || role === 'operator' || role === 'auditor';
    if (isStaff) {
        return res.json({
            success: true,
            obj: {
                defaultTemplateId: subscriptionRuleTemplateStore.getDefaultTemplateId(),
                items: subscriptionRuleTemplateStore.listAll(),
            },
        });
    }
    const storedUser = req.user?.userId ? userStore.getById(req.user.userId) : null;
    const email = normalizeEmail(
        storedUser?.subscriptionEmail
        || storedUser?.email
        || req.user?.subscriptionEmail
        || req.user?.email
    );
    const effectivePolicy = email ? resolveEffectivePolicyForEmail(email) : null;
    const boundId = effectivePolicy?.subscriptionRuleTemplateId || '';
    return res.json({
        success: true,
        obj: {
            defaultTemplateId: boundId || subscriptionRuleTemplateStore.getDefaultTemplateId(),
            items: subscriptionRuleTemplateStore.listPublicForEndUser(boundId),
        },
    });
});

router.post('/rule-templates', authMiddleware, adminOnly, (req: any, res) => {
    try {
        const actor = req.user?.username || req.user?.role || 'admin';
        const created = subscriptionRuleTemplateStore.create(req.body || {}, actor);
        invalidatePublicSubCache();
        appendSecurityAudit('subscription_rule_template_created', req, {
            templateId: created.id,
            name: created.name,
            basePreset: created.basePreset,
        });
        return res.status(201).json({
            success: true,
            msg: pickRequestText(req, '规则模板已创建', 'Rule template created'),
            obj: created,
        });
    } catch (error: any) {
        return res.status(400).json({
            success: false,
            msg: error?.message || 'Failed to create rule template',
        });
    }
});

router.put('/rule-templates/:id', authMiddleware, adminOnly, (req: any, res) => {
    try {
        const actor = req.user?.username || req.user?.role || 'admin';
        const updated = subscriptionRuleTemplateStore.update(req.params.id, req.body || {}, actor);
        if (!updated) {
            return res.status(404).json({
                success: false,
                msg: pickRequestText(req, '规则模板不存在', 'Rule template not found'),
            });
        }
        invalidatePublicSubCache();
        appendSecurityAudit('subscription_rule_template_updated', req, {
            templateId: updated.id,
            name: updated.name,
            isDefault: updated.isDefault === true,
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '规则模板已更新', 'Rule template updated'),
            obj: updated,
        });
    } catch (error: any) {
        return res.status(400).json({
            success: false,
            msg: error?.message || 'Failed to update rule template',
        });
    }
});

router.delete('/rule-templates/:id', authMiddleware, adminOnly, (req: any, res) => {
    try {
        const removed = subscriptionRuleTemplateStore.remove(req.params.id);
        if (!removed) {
            return res.status(404).json({
                success: false,
                msg: pickRequestText(req, '规则模板不存在', 'Rule template not found'),
            });
        }
        invalidatePublicSubCache();
        appendSecurityAudit('subscription_rule_template_deleted', req, {
            templateId: req.params.id,
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '规则模板已删除', 'Rule template deleted'),
        });
    } catch (error: any) {
        return res.status(400).json({
            success: false,
            msg: error?.message || 'Failed to delete rule template',
        });
    }
});

router.post('/rule-templates/preview', authMiddleware, auditorOrAbove, async (req: any, res) => {
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const format = normalizeSubscriptionFormat(body.format || 'clash');
        const email = normalizeEmail(body.email || '');
        const previewAsUser = body.previewAsUser !== false;

        let ruleTemplate: SubscriptionRuleTemplate;
        if (body.template && typeof body.template === 'object') {
            if (body.template.builtin && body.template.id) {
                ruleTemplate = subscriptionRuleTemplateStore.getById(body.template.id)
                    || subscriptionRuleTemplateStore.resolveTemplate({});
            } else {
                ruleTemplate = normalizeCustomTemplate(
                    { name: body.template.name || 'Preview Draft', ...body.template },
                    null,
                    req.user?.username || 'admin'
                );
            }
        } else {
            ruleTemplate = subscriptionRuleTemplateStore.resolveTemplate({
                requestedTemplateId: String(body.templateId || '').trim(),
                isEndUser: false,
            });
        }

        let links: string[] = [];
        let availability: any = null;
        if (email) {
            const merged = await buildMergedLinksByEmail(email, { mode: 'auto', applyFailover: previewAsUser });
            links = merged.links || [];
            availability = merged.availability || null;
        }
        let usedSampleLinks = false;
        if (links.length === 0) {
            usedSampleLinks = true;
            links = [
                'vless://11111111-1111-4111-8111-111111111111@hk.example.com:443?security=tls&type=ws&path=%2Fws#%F0%9F%87%AD%F0%9F%87%B0%20HK-01',
                'trojan://sample-pass@jp.example.com:443?security=tls&sni=jp.example.com#%F0%9F%87%AF%F0%9F%87%B5%20JP-01',
                'trojan://sample-pass@us.example.com:443?security=tls&sni=us.example.com#%F0%9F%87%BA%F0%9F%87%B8%20US-01',
            ];
        }

        let content = '';
        if (format === 'singbox') {
            content = buildSingboxConfigFromLinks(links, { version: '1.12', ruleTemplate });
        } else if (format === 'surge') {
            content = buildSurgeConfigFromLinks(links, '', 'rules', ruleTemplate);
        } else {
            content = buildMihomoConfigFromLinks(links, '', 'rules', ruleTemplate);
        }

        return res.json({
            success: true,
            obj: {
                format,
                templateId: ruleTemplate.id,
                templateName: ruleTemplate.name,
                usedSampleLinks,
                linkCount: links.length,
                availability,
                content,
            },
        });
    } catch (error: any) {
        return res.status(400).json({
            success: false,
            msg: error?.message || 'Failed to preview rule template',
        });
    }
});

router.get('/:email/tokens', authMiddleware, auditorOrAbove, (req, res) => {
    try {
        return res.json({
            success: true,
            obj: listSubscriptionTokens(req.params.email),
        });
    } catch (error) {
        return res.status(error?.status || 400).json({ success: false, msg: error.message || 'Email is required' });
    }
});

router.post('/:email/issue', authMiddleware, operatorOrAbove, ensureOperatorTargetUserAccess, (req, res) => {
    try {
        const issued = issueSubscriptionToken(req.params.email, {
            name: req.body?.name,
            ttlDays: req.body?.ttlDays,
            createdBy: req.user?.role || 'admin',
            buildUrls: (token) => {
                const publicBase = buildTokenPublicBase(req, req.params.email, token);
                return buildSubscriptionUrls(publicBase, 'auto', '');
            },
        });
        appendSecurityAudit('subscription_token_issued', req, {
            email: issued.email,
            tokenId: issued.tokenId,
            ttlDays: issued.ttlDays,
            name: issued.name,
        });

        return res.json({
            success: true,
            obj: {
                email: issued.email,
                name: issued.name,
                ttlDays: issued.ttlDays,
                tokenId: issued.tokenId,
                token: issued.token,
                metadata: issued.metadata,
                ...issued.urls,
            },
        });
    } catch (error) {
        return res.status(error?.status || 400).json({
            success: false,
            msg: error.message || 'Failed to issue token',
        });
    }
});

router.post('/:email/revoke', authMiddleware, operatorOrAbove, ensureOperatorTargetUserAccess, (req, res) => {
    try {
        const result = revokeSubscriptionTokens(req.params.email, req.body);
        if (result.revokeAll) {
            appendSecurityAudit('subscription_token_revoke_all', req, {
                email: result.email,
                revoked: result.revoked,
                reason: result.reason,
            }, { outcome: 'success' });
            invalidatePublicSubCache(result.email);
            return res.json({
                success: true,
                obj: { email: result.email, revoked: result.revoked },
            });
        }

        appendSecurityAudit('subscription_token_revoked', req, {
            email: result.email,
            tokenId: result.tokenId,
            reason: result.reason,
        }, { outcome: 'success' });
        invalidatePublicSubCache(result.email);
        return res.json({
            success: true,
            obj: result.revoked,
        });
    } catch (error) {
        return res.status(error?.status || 400).json({ success: false, msg: error.message || 'Failed to revoke token' });
    }
});

router.post('/:email/reset-link', authMiddleware, ensureResetLinkAccess, async (req, res) => {
    try {
        const serverId = normalizeServerId(req.body?.serverId);
        const scopeName = buildScopeTokenName(serverId);
        const issued = resetPersistentSubscriptionToken(req.params.email, {
            name: scopeName,
            reason: serverId ? 'subscription-link-reset:server' : 'subscription-link-reset:all',
            createdBy: req.user?.username || req.user?.role || 'system',
            buildUrls: (token) => {
                const publicBase = buildTokenPublicBase(req, req.params.email, token);
                return buildSubscriptionUrls(publicBase, 'auto', serverId);
            },
        });
        invalidatePublicSubCache(issued.email);
        const basePolicy = resolveEffectivePolicyForEmail(issued.email);
        const rotationPolicy = serverId
            ? {
                ...basePolicy,
                serverScopeMode: 'selected',
                allowedServerIds: [serverId],
            }
            : basePolicy;
        const credentialRotation = await rotateManagedSubscriptionCredentials(issued.email, rotationPolicy, {
            serverId,
        });

        appendSecurityAudit('subscription_link_reset', req, {
            email: issued.email,
            scope: serverId ? 'server' : 'all',
            serverId: serverId || '',
            revoked: issued.revokedCount,
            tokenId: issued.tokenId,
            rotatedClients: credentialRotation.updated,
            createdClients: credentialRotation.created,
            failedClients: credentialRotation.failed,
        });

        return res.json({
            success: true,
            obj: {
                email: issued.email,
                scope: serverId ? 'server' : 'all',
                serverId: serverId || '',
                revokedCount: issued.revokedCount,
                tokenId: issued.tokenId,
                token: issued.token,
                metadata: issued.metadata,
                credentialRotation: {
                    total: credentialRotation.total,
                    created: credentialRotation.created,
                    updated: credentialRotation.updated,
                    skipped: credentialRotation.skipped,
                    failed: credentialRotation.failed,
                },
                ...issued.urls,
            },
        });
    } catch (error) {
        return res.status(error?.status || 400).json({
            success: false,
            msg: error.message || 'Failed to reset subscription link',
        });
    }
});

router.get('/:email/raw', authMiddleware, ensureEmailAccess, async (req, res, next) => {
    try {
        const email = normalizeEmail(req.params.email);
        const mode = normalizeMode(req.query.mode);
        const serverId = normalizeServerId(req.query.serverId);
        const { links, serverNotFound, inactiveReason } = await buildMergedLinksByEmail(email, { mode, serverId });
        if (serverNotFound) {
            return res.status(404).json({ success: false, msg: pickRequestText(req, '节点不存在，请刷新节点列表后重试', 'Node not found. Refresh the node list and try again.') });
        }
        if (links.length === 0) {
            return res.status(410).json({
                success: false,
                msg: inactiveReason || 'No active links found for this user',
            });
        }
        const { raw } = buildSubscriptionPayload(links);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.send(raw);
    } catch (error) {
        return next(error);
    }
});

router.get('/:email', authMiddleware, ensureEmailAccess, async (req, res, next) => {
    try {
        const email = normalizeEmail(req.params.email);
        const mode = normalizeMode(req.query.mode);
        const serverId = normalizeServerId(req.query.serverId);
        const actorRole = String(req.user?.role || '').trim().toLowerCase();
        const isEndUser = actorRole === 'user';
        const previewAsUser = isEndUser || req.query.previewAsUser === 'true' || req.query.previewAsUser === '1';

        const {
            links,
            skipped,
            warnings,
            perServer,
            sourceMode,
            serverNotFound,
            matchedClientsRaw,
            matchedClientsActive,
            filteredExpired,
            filteredDisabled,
            filteredByPolicy,
            uploadTrafficBytes,
            downloadTrafficBytes,
            usedTrafficBytes,
            trafficLimitBytes,
            remainingTrafficBytes,
            expiryTime,
            subscriptionActive,
            inactiveReason,
            policy,
            availability,
        } = await buildMergedLinksByEmail(email, { mode, serverId, applyFailover: previewAsUser });

        if (serverNotFound) {
            return res.status(404).json({ success: false, msg: pickRequestText(req, '节点不存在，请刷新节点列表后重试', 'Node not found. Refresh the node list and try again.') });
        }

        const { raw, encoded } = buildSubscriptionPayload(links);
        // Don't auto-issue a persistent token unless this email actually resolved to a
        // subscription (matched at least one client / produced links). Prevents per-keystroke
        // token minting from the admin preview UI.
        const hasResolvedSubscription = (Array.isArray(links) && links.length > 0)
            || Number(matchedClientsRaw || 0) > 0;
        const canAutoIssue = actorRole !== 'auditor' && hasResolvedSubscription;
        const scopeToken = getOrCreateScopeToken(email, serverId, req.user?.role || 'admin', {
            allowIssue: canAutoIssue,
        });
        const tokenRequired = !scopeToken?.token;
        if (scopeToken.autoIssued && scopeToken.metadata?.id) {
            appendSecurityAudit('subscription_token_auto_issued', req, {
                email,
                tokenId: scopeToken.metadata.id,
                ttlDays: 0,
                scope: scopeToken.scopeName,
            });
        }

        let subscriptionUrl = '';
        let subscriptionUrlRaw = '';
        let subscriptionUrlNative = '';
        let subscriptionUrlReconstructed = '';
        let subscriptionUrlNativeRaw = '';
        let subscriptionUrlReconstructedRaw = '';
        let subscriptionUrlV2rayn = '';
        let subscriptionUrlClash = '';
        let subscriptionUrlMihomo = '';
        let subscriptionUrlSingbox = '';
        let subscriptionUrlSurge = '';
        let subscriptionConverterConfigured = false;

        if (scopeToken?.token) {
            const publicBase = buildTokenPublicBase(req, email, scopeToken.token);
            const builtUrls = buildSubscriptionUrls(publicBase, mode, serverId);
            subscriptionUrl = builtUrls.subscriptionUrl;
            subscriptionUrlRaw = builtUrls.subscriptionUrlRaw;
            subscriptionUrlNative = builtUrls.subscriptionUrlNative;
            subscriptionUrlReconstructed = builtUrls.subscriptionUrlReconstructed;
            subscriptionUrlNativeRaw = builtUrls.subscriptionUrlNativeRaw;
            subscriptionUrlReconstructedRaw = builtUrls.subscriptionUrlReconstructedRaw;
            subscriptionUrlV2rayn = builtUrls.subscriptionUrlV2rayn;
            const clashExternallyAvailable = builtUrls.subscriptionClashExternalConfigured === true;
            const singboxExternallyAvailable = builtUrls.subscriptionSingboxExternalConfigured === true;
            const surgeExternallyAvailable = builtUrls.subscriptionSurgeExternalConfigured === true;
            const clashAvailable = clashExternallyAvailable || hasMihomoCompatibleLinks(links);
            subscriptionUrlClash = clashAvailable ? builtUrls.subscriptionUrlClash : '';
            subscriptionUrlMihomo = clashAvailable ? builtUrls.subscriptionUrlMihomo : '';
            subscriptionUrlSingbox = (singboxExternallyAvailable || hasSingboxCompatibleLinks(links))
                ? builtUrls.subscriptionUrlSingbox
                : '';
            subscriptionUrlSurge = (surgeExternallyAvailable || hasSurgeCompatibleLinks(links))
                ? builtUrls.subscriptionUrlSurge
                : '';
            subscriptionConverterConfigured = builtUrls.subscriptionConverterConfigured === true;
        }
        const legacySubscriptionUrl = '';
        const tokens = subscriptionTokenStore.listByEmail(email, {
            includeRevoked: true,
            includeExpired: true,
        });
        const boundTemplateId = String(policy?.subscriptionRuleTemplateId || '').trim();
        const activeRuleTemplateId = boundTemplateId || subscriptionRuleTemplateStore.getDefaultTemplateId();
        const availableRuleTemplates = (isEndUser
            ? subscriptionRuleTemplateStore.listPublicForEndUser(boundTemplateId)
            : subscriptionRuleTemplateStore.listAll()
        ).map((item) => ({
            id: item.id,
            name: item.name,
            description: item.description,
            builtin: item.builtin,
            basePreset: item.basePreset,
            isDefault: item.isDefault === true,
            allowEndUserSelect: item.allowEndUserSelect === true,
        }));

        return res.json({
            success: true,
            obj: {
                email,
                total: links.length,
                links,
                skipped,
                warnings,
                perServer,
                sourceMode,
                mode,
                subscriptionActive,
                inactiveReason: inactiveReason || null,
                matchedClientsRaw,
                matchedClientsActive,
                filteredExpired,
                filteredDisabled,
                filteredByPolicy,
                uploadTrafficBytes,
                downloadTrafficBytes,
                usedTrafficBytes,
                trafficLimitBytes,
                remainingTrafficBytes,
                expiryTime,
                policy,
                availability,
                activeRuleTemplateId,
                availableRuleTemplates,
                raw,
                subscription: encoded,
                subscriptionUrl,
                subscriptionUrlRaw,
                subscriptionUrlNative,
                subscriptionUrlReconstructed,
                subscriptionUrlNativeRaw,
                subscriptionUrlReconstructedRaw,
                subscriptionUrlV2rayn,
                subscriptionUrlClash,
                subscriptionUrlMihomo,
                subscriptionUrlSingbox,
                subscriptionUrlSurge,
                subscriptionConverterConfigured,
                legacySubscriptionUrl,
                token: {
                    tokenRequired,
                    currentTokenId: scopeToken?.metadata?.id || '',
                    scope: serverId ? 'server' : 'all',
                    serverId: serverId || '',
                    activeCount: subscriptionTokenStore.countActiveByEmail(email),
                    activeLimit: config.subscription.maxActiveTokensPerUser,
                    tokens,
                    autoIssued: scopeToken.autoIssued,
                    issueError: scopeToken.issueError || null,
                },
            },
        });
    } catch (error) {
        return next(error);
    }
});

export default router;
export {
    buildSubscriptionUserInfoHeader,
    collectByServer,
    buildMihomoConfigFromLinks,
    buildClientLink,
    buildHappLinks,
    buildHysteria2Link,
    buildMasqueLink,
    buildTuicLink,
    buildSurgeConfigFromLinks,
    buildSingboxConfigFromLinks,
    buildSubscriptionUrls,
    buildRequestScopedSubscriptionUrls,
    buildXhttpExtra,
    getTag,
    mergeInboundClientEntries,
    normalizeEchConfigBase64,
    normalizeSubscriptionFormat,
    resolveFormatForUserAgent,
    resolvePublicBase,
    resolveSingboxConfigVersion,
    selectNativeSubIds,
    summarizeSubscriptionUsage,
    sortInboundsForServer,
    sortServersForSubscription,
    verifyPublicTokenRequest,
};
