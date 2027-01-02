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
    buildSurgeGeositeRulesetUrl,
    normalizeMirrorPrefix,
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
import {
    RECONSTRUCTED_PROTOCOLS,
    LINK_PATTERN,
    getServerHost,
    sanitizeNodeLabel,
    buildSafeTag,
    getTag,
    sortInboundsForServer,
    sortServersForSubscription,
    rewriteLinkFragment,
    rewriteNativeLinkLabel,
    selectNativeSubIds,
    firstNonEmpty,
    buildXhttpExtra,
    buildClientLink,
    buildHysteria2Link,
    buildMasqueLink,
    buildTuicLink,
    parseSubscriptionLinks,
    isNativeLinkAllowedByPolicy,
} from '../lib/subscriptions/protocolLinks.js';
import {
    buildSubscriptionPayload,
    normalizeSubscriptionFormat,
    resolveFormatForUserAgent,
    buildHappLinks,
    normalizeEchConfigBase64,
    extractLinkLabel,
    parseWindowDays,
    hasMihomoCompatibleLinks,
    buildMihomoConfigFromLinks,
} from '../lib/subscriptions/compilers/mihomo.js';
import {
    hasSurgeCompatibleLinks,
    buildSurgeConfigFromLinks,
} from '../lib/subscriptions/compilers/surge.js';
import {
    resolveSingboxConfigVersion,
    hasSingboxCompatibleLinks,
    buildSingboxConfigFromLinks,
} from '../lib/subscriptions/compilers/singbox.js';
import {
    buildSanitizedNodeHealthList,
    computeNextTrafficResetAt,
} from '../lib/subscriptions/failoverFilter.js';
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

    // Bring node-level unreachable failover under the global circuit breaker so a transient
    // NMS egress outage never wipes all nodes and serves HTTP 410 empty subscriptions.
    const breakerThreshold = Number(automationCfg.failoverCircuitBreakerRatio || 0.7);
    const nonMaintenanceCandidates = requestedMatches.filter((item) => !maintenanceServerIds.has(item.id));
    const unreachableCandidateCount = nonMaintenanceCandidates.filter((item) => unreachableServerIds.has(item.id)).length;
    const nodeLevelBreakerOpen = failoverActive && (
        inboundPortProbeService.isCircuitBreakerOpen()
        || (nonMaintenanceCandidates.length >= 2 && (unreachableCandidateCount / nonMaintenanceCandidates.length) >= breakerThreshold)
        || (nonMaintenanceCandidates.length === 1 && unreachableCandidateCount === 1)
    );

    let excludedByHealth = 0;
    let excludedByMaintenance = 0;
    const scopedServers = requestedMatches.filter((item) => {
        if (failoverActive && !nodeLevelBreakerOpen && unreachableServerIds.has(item.id)) {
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
            subscriptionUrlHapp: '',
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
    const subscriptionUrlHapp = appendQuery(subscriptionUrl, { format: 'happ' });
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
        subscriptionUrlHapp,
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

router.post('/failover/probe-target', authMiddleware, operatorOrAbove, async (req, res, next) => {
    try {
        const serverId = String(req.body?.serverId || '').trim();
        const inboundId = String(req.body?.inboundId ?? '').trim();
        if (!serverId || !inboundId) {
            return res.status(400).json({
                success: false,
                msg: pickRequestText(req, '缺少服务器 ID 或入站 ID', 'serverId and inboundId are required'),
            });
        }
        const item = await inboundPortProbeService.probeSingleInbound(serverId, inboundId);
        invalidatePublicSubCache();
        return res.json({
            success: true,
            msg: pickRequestText(req, '单端口探测已完成', 'Single-port probe completed'),
            obj: {
                item,
                status: inboundPortProbeService.getStatus(),
            },
        });
    } catch (error) {
        return next(error);
    }
});

router.post('/failover/override', authMiddleware, operatorOrAbove, (req, res) => {
    const serverId = String(req.body?.serverId || '').trim();
    const inboundId = String(req.body?.inboundId ?? '').trim();
    const rawMode = String(req.body?.mode || '').trim().toLowerCase();
    if (!serverId || !inboundId) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '缺少服务器 ID 或入站 ID', 'serverId and inboundId are required'),
        });
    }
    const mode = rawMode === 'exclude' || rawMode === 'include' ? rawMode : null;
    const item = inboundPortProbeService.setManualOverride(serverId, inboundId, mode);
    invalidatePublicSubCache();
    appendSecurityAudit('subscription_failover_override_updated', req, {
        serverId,
        inboundId,
        mode: mode || 'auto',
    });
    return res.json({
        success: true,
        msg: pickRequestText(req, '容灾覆盖状态已更新', 'Failover override updated'),
        obj: {
            item,
            status: inboundPortProbeService.getStatus(),
        },
    });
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
        const warnings: string[] = [];
        if (format === 'singbox') {
            const skippedXhttpNodes = links
                .filter((raw) => /[?&]type=xhttp(?:&|#|$)/i.test(String(raw || '')))
                .map((raw) => extractLinkLabel(raw, 'XHTTP'));
            if (skippedXhttpNodes.length > 0) {
                warnings.push(
                    `Official sing-box does not support XHTTP transport; skipped ${skippedXhttpNodes.length} node(s): ${skippedXhttpNodes.slice(0, 5).join(', ')}`
                );
            }
            const skippedPqVlessNodes = links
                .filter((raw) => /^vless:\/\//i.test(String(raw || '')) && /[?&]encryption=(?!none(?:&|#|$))[^&#]+/i.test(String(raw || '')))
                .map((raw) => extractLinkLabel(raw, 'VLESS-ENC'));
            if (skippedPqVlessNodes.length > 0) {
                warnings.push(
                    `Official sing-box does not support VLESS encryption (ML-KEM); skipped ${skippedPqVlessNodes.length} node(s): ${skippedPqVlessNodes.slice(0, 5).join(', ')}`
                );
            }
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
                warnings,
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
        let subscriptionUrlHapp = '';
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
            subscriptionUrlHapp = builtUrls.subscriptionUrlHapp;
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

        const trafficResetCycle = String(policy?.trafficResetCycle || 'none').trim().toLowerCase() || 'none';
        const trafficResetAnchor = String(policy?.trafficResetAnchor || 'calendar').trim().toLowerCase() || 'calendar';
        const nextResetAt = computeNextTrafficResetAt(trafficResetCycle);

        const nodeHealthList = buildSanitizedNodeHealthList(policy, serverId);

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
                trafficResetCycle,
                trafficResetAnchor,
                nextResetAt,
                nodeHealthList,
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
                subscriptionUrlHapp,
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
