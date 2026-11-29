import { Router } from 'express';
import { authMiddleware, auditorOrAbove, operatorOrAbove } from '../middleware/auth.js';
import { ensureAuthenticated } from '../lib/panelClient.js';
import { appendSecurityAudit } from '../lib/securityAudit.js';
import config from '../config.js';
import jobStore from '../store/jobStore.js';
import systemSettingsStore from '../store/systemSettingsStore.js';
import {
    buildManagedUserSyncJobPayload,
    resyncManagedUserNodes,
    syncAddedInboundsToExistingUsers,
} from '../services/userAdminService.js';
import { autoRemoveClients } from '../services/subscriptionSyncService.js';
import serverRepository from '../repositories/serverRepository.js';
import batchRiskTokenStore, {
    assessBatchRisk,
    buildBatchRiskOperationKey,
} from '../lib/batchRiskControl.js';
import { normalizeBoolean } from '../lib/normalize.js';
import { pickLocalizedText, resolveRequestLocale } from '../lib/requestLocale.js';
import { toHttpError } from '../lib/httpError.js';
import {
    fetchPanelInboundByIdCompat,
    parseInboundClients,
    postAddClientCompat,
    postAddInboundCompat,
    postDeleteClientFromInboundCompat,
    postDeleteInboundCompat,
    postUpdateClientCompat,
    postUpdateInboundCompat,
    resolveClientIdentifier,
    resetInboundTrafficCompat as resetPanelInboundTrafficCompat,
    sanitizeSettingsForPanel,
} from '../lib/panelApiCompat.js';
import { invalidateServerPanelSnapshotCache } from '../lib/serverPanelSnapshotService.js';
import { isManagedClientProtocol } from '../lib/clientProtocols.js';
import { invalidatePublicSubCache } from './subscriptions.js';

const router = Router();

const CLIENT_ACTIONS = new Set(['add', 'update', 'enable', 'disable', 'delete', 'adjust']);
const INBOUND_ACTIONS = new Set(['add', 'update', 'enable', 'disable', 'delete', 'resetTraffic', 'syncExistingUsers']);
const FLOW_PROTOCOLS = new Set(['vless']);
const UUID_PROTOCOLS = new Set(['vmess', 'vless', 'tuic']);
const PASSWORD_PROTOCOLS = new Set(['trojan', 'shadowsocks', 'hysteria', 'hysteria2', 'hy2', 'anytls', 'naive', 'shadowtls', 'snell', 'socks', 'http', 'mixed']);
const AUTH_PROTOCOLS = new Set(['hysteria', 'hysteria2', 'hy2']);
const SENSITIVE_BATCH_ACTIONS = new Set(['delete', 'disable']);
const JOB_ID_PATTERN = '[0-9a-fA-F-]{36}';
const RETRY_GROUP_MODES = new Set(['none', 'server', 'error', 'server_error']);

function invalidateBatchMutationCaches(serverId: string): void {
    invalidateServerPanelSnapshotCache(serverId);
    invalidatePublicSubCache();
}

function recordRetrySecurityAudit(historyItem: any, historyEntry: any, retried: any, req: any, output: any): void {
    if (SENSITIVE_BATCH_ACTIONS.has(historyItem.action)) {
        appendSecurityAudit('batch_sensitive_retry', req, {
            type: historyItem.type,
            action: historyItem.action,
            sourceHistoryId: historyItem.id,
            retryHistoryId: historyEntry.id,
            total: output.summary.total,
            failed: output.summary.failed,
            riskLevel: retried.risk?.level || 'unknown',
        });
    } else if (retried.risk?.level === 'high') {
        appendSecurityAudit('batch_high_risk_retry', req, {
            type: historyItem.type,
            action: historyItem.action,
            sourceHistoryId: historyItem.id,
            retryHistoryId: historyEntry.id,
            total: output.summary.total,
            failed: output.summary.failed,
            riskLevel: retried.risk.level,
        });
    }
}

function toStringValue(value) {
    if (value === undefined || value === null) return '';
    return String(value);
}

function toNumberValue(value, fallback = 0) {
    if (value === undefined || value === null || value === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeProtocol(value) {
    return toStringValue(value).trim().toLowerCase();
}

function normalizeConcurrency(value, fallback = 5) {
    const parsed = toNumberValue(value, fallback);
    const bounded = Math.max(1, Math.floor(parsed));
    const maxConcurrency = Math.max(
        1,
        Number(systemSettingsStore.getJobs().maxConcurrency || config.jobs?.maxConcurrency || 10)
    );
    return Math.min(bounded, maxConcurrency);
}

function normalizeClientIdentifier(target: any = {}, fallbackClient: any = {}, protocolHint = '') {
    if (target.clientIdentifier !== undefined && target.clientIdentifier !== null && String(target.clientIdentifier) !== '') {
        return toStringValue(target.clientIdentifier);
    }

    const protocol = normalizeProtocol(protocolHint || target.protocol || fallbackClient.protocol);
    if (AUTH_PROTOCOLS.has(protocol)) {
        return toStringValue(
            target.auth
            || target.password
            || target.id
            || target.email
            || fallbackClient.auth
            || fallbackClient.password
            || fallbackClient.id
            || fallbackClient.email
        );
    }
    if (PASSWORD_PROTOCOLS.has(protocol)) {
        return toStringValue(
            target.password
            || target.auth
            || target.id
            || target.email
            || fallbackClient.password
            || fallbackClient.auth
            || fallbackClient.id
            || fallbackClient.email
        );
    }
    if (UUID_PROTOCOLS.has(protocol)) {
        return toStringValue(
            target.uuid
            || target.id
            || target.password
            || target.email
            || fallbackClient.uuid
            || fallbackClient.id
            || fallbackClient.password
            || fallbackClient.email
        );
    }

    return toStringValue(
        target.uuid
        || target.id
        || target.auth
        || target.password
        || target.email
        || fallbackClient.uuid
        || fallbackClient.id
        || fallbackClient.auth
        || fallbackClient.password
        || fallbackClient.email
    );
}

function normalizeClientData(input: any = {}, fallbackIdentifier = '', options: any = {}) {
    const allowFlow = options.allowFlow !== false;
    const protocol = normalizeProtocol(options.protocol || input.protocol);
    const idValue = toStringValue(input.id || input.uuid);
    const passwordValue = toStringValue(input.password || input.auth);
    const fallback = toStringValue(fallbackIdentifier);
    const legacyIdentifier = toStringValue(idValue || passwordValue || fallback);
    let normalizedId = '';
    let normalizedPassword = '';

    if (UUID_PROTOCOLS.has(protocol)) {
        normalizedId = toStringValue(idValue || fallback || passwordValue);
        normalizedPassword = passwordValue;
    } else if (PASSWORD_PROTOCOLS.has(protocol)) {
        normalizedId = idValue;
        normalizedPassword = toStringValue(passwordValue || fallback || idValue);
    } else {
        normalizedId = legacyIdentifier;
        normalizedPassword = toStringValue(passwordValue || legacyIdentifier);
    }

    const email = toStringValue(input.email);

    return {
        id: normalizedId,
        ...(protocol === 'tuic' && normalizedId ? { uuid: normalizedId } : {}),
        password: normalizedPassword,
        ...(AUTH_PROTOCOLS.has(protocol) ? { auth: normalizedPassword } : {}),
        email,
        totalGB: toNumberValue(input.totalGB, 0),
        expiryTime: toNumberValue(input.expiryTime, 0),
        enable: normalizeBoolean(input.enable, true),
        tgId: toNumberValue(input.tgId, 0),
        subId: toStringValue(input.subId),
        limitIp: toNumberValue(input.limitIp, 0),
        flow: allowFlow ? toStringValue(input.flow) : '',
        comment: toStringValue(input.comment),
        reset: toNumberValue(input.reset, 0),
        speedLimitUp: toNumberValue(input.speedLimitUp, 0),
        speedLimitDown: toNumberValue(input.speedLimitDown, 0),
        ...pickPanelClientExtras(input),
    };
}

const CLIENT_TRAFFIC_RESET_CYCLES = new Set(['never', 'hourly', 'daily', 'weekly', 'monthly']);

function clampInt(value: any, min: number, max: number): number {
    const parsed = Math.floor(Number(value));
    if (!Number.isFinite(parsed)) return min;
    return Math.min(max, Math.max(min, parsed));
}

/**
 * Fields newer panels keep per client (3x-ui v3 group, calendar renewal and traffic
 * reset cycle; s-ui group). Passed through only when the caller sent them, so older
 * panels see the same payload as before.
 */
function pickPanelClientExtras(input: any = {}) {
    const has = (key: string) => Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined && input[key] !== null;
    const extras: Record<string, any> = {};
    if (has('group')) extras.group = toStringValue(input.group).trim();
    if (has('resetDay')) extras.resetDay = clampInt(input.resetDay, 0, 31);
    if (has('resetWeekday')) extras.resetWeekday = clampInt(input.resetWeekday, 0, 7);
    if (has('resetMax')) extras.resetMax = clampInt(input.resetMax, 0, Number.MAX_SAFE_INTEGER);
    if (has('trafficReset')) {
        const cycle = toStringValue(input.trafficReset).toLowerCase();
        extras.trafficReset = CLIENT_TRAFFIC_RESET_CYCLES.has(cycle) ? cycle : 'never';
    }
    if (has('trafficResetDay')) extras.trafficResetDay = clampInt(input.trafficResetDay, 1, 31);
    return extras;
}

function hasRequiredCredential(client: any = {}, protocol = '') {
    const normalizedProtocol = normalizeProtocol(protocol);
    if (UUID_PROTOCOLS.has(normalizedProtocol)) {
        return Boolean(toStringValue(client.id));
    }
    if (PASSWORD_PROTOCOLS.has(normalizedProtocol)) {
        return Boolean(toStringValue(client.password));
    }
    return Boolean(toStringValue(client.id || client.password));
}

function requiredCredentialLabel(protocol = '') {
    const normalizedProtocol = normalizeProtocol(protocol);
    if (UUID_PROTOCOLS.has(normalizedProtocol)) return 'Missing client UUID';
    if (PASSWORD_PROTOCOLS.has(normalizedProtocol)) return 'Missing client password';
    return 'Missing client id/password';
}

function buildFormBody(data: any = {}) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(data)) {
        if (value === undefined || value === null) continue;
        if (typeof value === 'object') {
            params.append(key, JSON.stringify(value));
        } else {
            params.append(key, String(value));
        }
    }
    return params.toString();
}

function assertSuccess(response: any, fallbackMessage = '操作失败') {
    if (response && response.data && typeof response.data === 'object' && response.data.success === false) {
        const msg = response.data.msg || response.data.message || fallbackMessage;
        const err: any = new Error(msg);
        err.response = response;
        throw err;
    }
    return response;
}

async function postForm(client, path, data) {
    const response = await client.post(path, buildFormBody(data), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    return assertSuccess(response, '操作失败');
}

async function setInboundEnableCompat(client, inboundId, enable, fallbackPayload) {
    try {
        return await postForm(client, `/panel/api/inbounds/setEnable/${inboundId}`, { enable });
    } catch (error) {
        const status = Number(error?.response?.status || 0);
        if (status !== 404 && status !== 405) {
            throw error;
        }
        return postForm(client, `/panel/api/inbounds/update/${inboundId}`, fallbackPayload);
    }
}

export async function resetInboundTrafficCompat(client, inboundId) {
    return resetPanelInboundTrafficCompat(client, inboundId);
}

function normalizeInboundSnapshot(input: any = {}, enableOverride = null) {
    const normalizeJson = (value, fallback) => {
        if (value === undefined || value === null || value === '') {
            return fallback;
        }
        if (typeof value === 'string') return value;
        return JSON.stringify(value);
    };

    const enable = enableOverride === null
        ? normalizeBoolean(input.enable, true)
        : Boolean(enableOverride);
    const hasStreamSettings = Object.prototype.hasOwnProperty.call(input, 'streamSettings');

    return {
        id: toNumberValue(input.id),
        remark: toStringValue(input.remark),
        protocol: toStringValue(input.protocol),
        port: toNumberValue(input.port),
        listen: toStringValue(input.listen),
        total: toNumberValue(input.total, 0),
        expiryTime: toNumberValue(input.expiryTime, 0),
        trafficReset: toStringValue(input.trafficReset) || 'never',
        tag: toStringValue(input.tag) || (input.port ? `inbound-${input.port}` : ''),
        settings: normalizeJson(sanitizeSettingsForPanel(input.settings), '{}'),
        streamSettings: hasStreamSettings && input.streamSettings !== undefined
            ? normalizeJson(input.streamSettings, '{}')
            : '{}',
        sniffing: normalizeJson(
            input.sniffing,
            JSON.stringify({ enabled: false, destOverride: ['http', 'tls', 'quic', 'fakedns'], metadataOnly: false, routeOnly: false })
        ),
        enable,
    };
}

async function runWithConcurrency(items, worker, concurrency = 5) {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) return [];

    const size = Math.max(1, Math.min(concurrency, list.length));
    const results = new Array(list.length);
    let cursor = 0;

    const runners = Array.from({ length: size }, async () => {
        while (true) {
            const index = cursor;
            cursor += 1;
            if (index >= list.length) break;
            results[index] = await worker(list[index], index);
        }
    });

    await Promise.all(runners);
    return results;
}

function summarizeBatchResults(action, results) {
    const total = results.length;
    const success = results.filter((item) => item.success).length;
    const skipped = results.filter((item) => item.skipped === true).length;
    const failed = total - success;
    return {
        action,
        summary: { total, success, skipped, failed },
        results,
    };
}

function buildInboundSyncTargetKey(item: any = {}) {
    const serverId = toStringValue(item.serverId).trim();
    const inboundId = toStringValue(item.inboundId ?? item.id).trim();
    if (!serverId || !inboundId) return '';
    return `${serverId}:${inboundId}`;
}

function buildInboundSubscriptionSyncOutput(action: any, syncResult: any = {}, candidates: any[] = []) {
    const candidateMap = new Map<string, any>(
        (Array.isArray(candidates) ? candidates : [])
            .map((item) => {
                const key = buildInboundSyncTargetKey(item);
                if (!key) return null;
                return [key, {
                    serverId: toStringValue(item.serverId).trim(),
                    serverName: toStringValue(item.serverName).trim(),
                    inboundId: item.inboundId ?? item.id ?? null,
                    inboundRemark: toStringValue(item.inboundRemark || item.remark).trim(),
                    protocol: normalizeProtocol(item.protocol),
                }] as [string, any];
            })
            .filter((entry): entry is [string, any] => Boolean(entry))
    );

    const details = Array.isArray(syncResult?.details) ? syncResult.details : [];
    const results = details.map((item) => {
        const matchedInboundKeys = Array.isArray(item?.matchedInboundKeys)
            ? item.matchedInboundKeys.map((entry) => toStringValue(entry).trim()).filter(Boolean)
            : [];
        const matchedInbound = candidateMap.get(matchedInboundKeys[0]) || null;
        const status = toStringValue(item?.status).trim().toLowerCase();
        const success = status !== 'failed' && status !== 'partial_failure';
        let msg = toStringValue(item?.error || item?.reason);

        if (!msg) {
            if (status === 'synced' || status === 'partial_failure') {
                msg = `created=${Number(item?.created || 0)}, updated=${Number(item?.updated || 0)}, skipped=${Number(item?.skipped || 0)}, failed=${Number(item?.failed || 0)}`;
            } else {
                msg = toStringValue(item?.status || 'unknown');
            }
        }

        return {
            action,
            success,
            retriable: !success,
            userId: toStringValue(item?.userId).trim(),
            username: toStringValue(item?.username).trim(),
            subscriptionEmail: toStringValue(item?.subscriptionEmail).trim(),
            serverId: matchedInbound?.serverId || '',
            serverName: matchedInbound?.serverName || '',
            inboundId: matchedInbound?.inboundId ?? null,
            inboundRemark: matchedInbound?.inboundRemark || '',
            protocol: matchedInbound?.protocol || '',
            msg,
        };
    });

    if (results.length === 0 && syncResult?.error) {
        results.push({
            action,
            success: false,
            retriable: true,
            userId: '',
            username: '',
            subscriptionEmail: '',
            serverId: '',
            serverName: '',
            inboundId: null,
            inboundRemark: '',
            protocol: '',
            msg: toStringValue(syncResult.error),
        });
    }

    const failed = results.filter((item) => item.success === false).length;
    const success = results.length - failed;

    return {
        action,
        summary: {
            total: results.length,
            success,
            failed,
        },
        results,
        subscriptionSync: syncResult,
    };
}

function findTargetClientInInbound(inbound: any = {}, target: any = {}, protocolHint = '') {
    const protocol = normalizeProtocol(protocolHint || target.protocol || inbound.protocol);
    const identifier = normalizeClientIdentifier(target, target.client || {}, protocol);
    const email = String(target.email || target.client?.email || '').trim().toLowerCase();
    const clients = parseInboundClients(inbound);
    return clients.find((item) => {
        const candidateIdentifier = resolveClientIdentifier(item, protocol);
        return (identifier && candidateIdentifier === identifier)
            || (email && String(item?.email || '').trim().toLowerCase() === email);
    }) || null;
}

function buildClientAdjustPatch(sourceClient: any = {}, payload: any = {}) {
    const addDays = Number(payload.addDays || 0) || 0;
    const addBytes = Number(payload.addBytes || 0) || 0;
    const now = Date.now();
    const nextClient = { ...sourceClient };
    const notes = [];
    let changed = false;

    if (addDays !== 0) {
        const currentExpiry = Number(sourceClient.expiryTime || 0) || 0;
        if (currentExpiry <= 0) {
            notes.push('unlimited expiry skipped');
        } else {
            const deltaMs = Math.trunc(addDays * 24 * 60 * 60 * 1000);
            const baseExpiry = addDays > 0 ? Math.max(currentExpiry, now) : currentExpiry;
            const nextExpiry = baseExpiry + deltaMs;
            if (nextExpiry <= now) {
                notes.push('expiry reduction exceeds remaining time');
            } else {
                nextClient.expiryTime = nextExpiry;
                changed = true;
            }
        }
    }

    if (addBytes !== 0) {
        const currentTotal = Number(sourceClient.totalGB || 0) || 0;
        const used = (Number(sourceClient.up || 0) || 0) + (Number(sourceClient.down || 0) || 0);
        if (currentTotal <= 0) {
            notes.push('unlimited traffic skipped');
        } else {
            const nextTotal = currentTotal + Math.trunc(addBytes);
            if (nextTotal < 0 || nextTotal < used) {
                notes.push('traffic reduction exceeds remaining quota');
            } else {
                nextClient.totalGB = nextTotal;
                changed = true;
            }
        }
    }

    return {
        client: nextClient,
        changed,
        notes,
    };
}

function defaultConcurrencyFallback() {
    return Math.max(1, Number(systemSettingsStore.getJobs().defaultConcurrency || 5));
}

function safeClone(value) {
    if (value === undefined) return undefined;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

function pushBatchHistory(type, action, output, req, requestSnapshot, extra: any = {}) {
    return jobStore.appendBatch({
        type,
        action,
        output,
        actor: req.user?.role || 'unknown',
        requestSnapshot: safeClone(requestSnapshot),
        retryOf: extra.retryOf || null,
        risk: safeClone(extra.risk || null),
        retryStrategy: safeClone(extra.retryStrategy || null),
    });
}

function toHistoryItem(entry, includeResults = false) {
    return {
        id: entry.id,
        type: entry.type,
        action: entry.action,
        status: entry.status || 'unknown',
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt || entry.createdAt,
        canceledAt: entry.canceledAt || null,
        actor: entry.actor,
        summary: entry.summary,
        retryOf: entry.retryOf,
        risk: entry.risk || null,
        retryStrategy: entry.retryStrategy || null,
        failureGroups: Array.isArray(entry.failureGroups) ? entry.failureGroups : [],
        results: includeResults ? entry.results : undefined,
    };
}

async function executeClientAction({ action, target, globalClient, payload, targetIndex }) {
    const targetProtocol = normalizeProtocol(target.protocol);
    const clientIdentifier = normalizeClientIdentifier(target, globalClient, targetProtocol);
    const baseResult = {
        action,
        serverId: target.serverId || null,
        serverName: target.serverName || '',
        inboundId: target.inboundId || null,
        email: target.email || target.client?.email || globalClient?.email || '',
        protocol: targetProtocol || '',
        clientIdentifier,
        targetIndex: typeof targetIndex === 'number' ? targetIndex : null,
    };

    try {
        if (!target.serverId) throw new Error('Missing serverId');
        if (!target.inboundId) throw new Error('Missing inboundId');

        const client = await ensureAuthenticated(target.serverId);

        if (targetProtocol && !isManagedClientProtocol(targetProtocol, client)) {
            throw new Error(`Unsupported client protocol for batch clients action: ${targetProtocol}`);
        }
        const allowFlow = !targetProtocol || FLOW_PROTOCOLS.has(targetProtocol);

        if (action === 'add') {
            const clientData = normalizeClientData(
                target.client || globalClient || {},
                clientIdentifier,
                { allowFlow, protocol: targetProtocol }
            );
            if (!hasRequiredCredential(clientData, targetProtocol)) {
                throw new Error(requiredCredentialLabel(targetProtocol));
            }

            await postAddClientCompat(client, target.inboundId, clientData, { protocol: targetProtocol });
            invalidateBatchMutationCaches(target.serverId);

            return {
                ...baseResult,
                success: true,
                msg: 'Client added',
            };
        }

        if (action === 'delete') {
            // Older 3x-ui delete routes usually match by UUID/password. The
            // compat helper resolves email when the latest clients API is needed.
            const deleteId = toStringValue(target.id) || clientIdentifier;
            if (!deleteId) throw new Error('Missing client identifier');

            await postDeleteClientFromInboundCompat(client, target.inboundId, deleteId, {
                email: target.email || target.client?.email || globalClient?.email,
                protocol: targetProtocol,
                clientData: target.client || globalClient || {},
            });
            invalidateBatchMutationCaches(target.serverId);

            return {
                ...baseResult,
                success: true,
                msg: 'Client deleted',
            };
        }

        if (action === 'adjust') {
            const addDays = Number(payload?.addDays || 0) || 0;
            const addBytes = Number(payload?.addBytes || 0) || 0;
            if (addDays === 0 && addBytes === 0) {
                throw new Error('addDays or addBytes is required');
            }

            const inbound = await fetchPanelInboundByIdCompat(client, target.inboundId);
            if (!inbound) throw new Error('Inbound not found');
            const sourceClient = findTargetClientInInbound(inbound, target, targetProtocol);
            if (!sourceClient) throw new Error('Client not found');
            const sourceIdentifier = resolveClientIdentifier(sourceClient, targetProtocol || inbound.protocol);
            const adjusted = buildClientAdjustPatch(sourceClient, { addDays, addBytes });
            if (!adjusted.changed) {
                return {
                    ...baseResult,
                    clientIdentifier: sourceIdentifier || clientIdentifier,
                    email: sourceClient.email || baseResult.email,
                    success: true,
                    skipped: true,
                    msg: adjusted.notes.join('; ') || 'No adjustable fields',
                };
            }

            await postUpdateClientCompat(client, target.inboundId, sourceIdentifier || clientIdentifier, adjusted.client, {
                email: sourceClient.email || target.email,
                protocol: targetProtocol || inbound.protocol,
                clientData: adjusted.client,
            });
            invalidateBatchMutationCaches(target.serverId);

            return {
                ...baseResult,
                clientIdentifier: sourceIdentifier || clientIdentifier,
                email: sourceClient.email || baseResult.email,
                success: true,
                skipped: false,
                msg: adjusted.notes.length > 0
                    ? `Client adjusted (${adjusted.notes.join('; ')})`
                    : 'Client adjusted',
            };
        }

        let normalizedClient;
        let resolvedIdentifier = clientIdentifier;
        let resolvedEmail = target.email;
        let resolvedProtocol = targetProtocol;
        if (action === 'enable' || action === 'disable') {
            const inbound = await fetchPanelInboundByIdCompat(client, target.inboundId);
            if (!inbound) throw new Error('Inbound not found');
            const sourceClient = findTargetClientInInbound(inbound, target, targetProtocol);
            if (!sourceClient) throw new Error('Client not found');
            resolvedProtocol = targetProtocol || normalizeProtocol(inbound.protocol);
            resolvedIdentifier = resolveClientIdentifier(sourceClient, resolvedProtocol) || clientIdentifier;
            resolvedEmail = sourceClient.email || target.email;
            normalizedClient = {
                ...sourceClient,
                enable: action === 'enable',
            };
        } else {
            if (!clientIdentifier) throw new Error('Missing client identifier');
            normalizedClient = normalizeClientData(
                target.client || globalClient || {},
                clientIdentifier,
                { allowFlow, protocol: targetProtocol }
            );
            if (!hasRequiredCredential(normalizedClient, targetProtocol)) {
                throw new Error(requiredCredentialLabel(targetProtocol));
            }
        }

        await postUpdateClientCompat(client, target.inboundId, resolvedIdentifier, normalizedClient, {
            email: resolvedEmail,
            protocol: resolvedProtocol,
            clientData: normalizedClient,
        });
        invalidateBatchMutationCaches(target.serverId);

        return {
            ...baseResult,
            clientIdentifier: resolvedIdentifier || baseResult.clientIdentifier,
            email: resolvedEmail || baseResult.email,
            protocol: resolvedProtocol || baseResult.protocol,
            success: true,
            msg: action === 'update'
                ? 'Client updated'
                : (action === 'enable' ? 'Client enabled' : 'Client disabled'),
        };
    } catch (error) {
        return {
            ...baseResult,
            success: false,
            retriable: true,
            msg: error.message,
        };
    }
}

async function executeInboundAction({ action, target, payload, targetIndex }) {
    const baseResult = {
        action,
        serverId: target.serverId || null,
        serverName: target.serverName || '',
        inboundId: target.id || target.inboundId || null,
        remark: target.remark || '',
        protocol: target.protocol || '',
        port: target.port || null,
        targetIndex: typeof targetIndex === 'number' ? targetIndex : null,
    };

    try {
        if (!target.serverId) throw new Error('Missing serverId');
        const client = await ensureAuthenticated(target.serverId);

        if (action === 'add') {
            const inboundData = normalizeInboundSnapshot(payload || {});
            const protocolLower = String(inboundData.protocol || '').trim().toLowerCase();
            const isPortlessProtocol = protocolLower === 'tun' || protocolLower === 'cloudflared';
            if (!inboundData.protocol) throw new Error('Missing protocol');
            if (!isPortlessProtocol && !inboundData.port) throw new Error('Missing port');

            const response = await postAddInboundCompat(client, inboundData);
            const createdInbound = response?.data?.obj && typeof response.data.obj === 'object'
                ? response.data.obj
                : {};
            invalidateBatchMutationCaches(target.serverId);

            return {
                ...baseResult,
                inboundId: createdInbound.id ?? createdInbound.inboundId ?? baseResult.inboundId,
                remark: toStringValue(createdInbound.remark || inboundData.remark),
                protocol: toStringValue(createdInbound.protocol || inboundData.protocol),
                port: toNumberValue(createdInbound.port, inboundData.port),
                success: true,
                msg: 'Inbound added',
            };
        }

        const inboundId = target.id || target.inboundId;
        if (!inboundId) throw new Error('Missing inbound id');

        if (action === 'delete') {
            await postDeleteInboundCompat(client, inboundId);
            systemSettingsStore.removeInboundRemark(target.serverId, inboundId);
            systemSettingsStore.removeInboundHidden(target.serverId, inboundId);
            invalidateBatchMutationCaches(target.serverId);
            return {
                ...baseResult,
                success: true,
                msg: 'Inbound deleted',
            };
        }

        if (action === 'resetTraffic') {
            await resetInboundTrafficCompat(client, inboundId);
            invalidateBatchMutationCaches(target.serverId);
            return {
                ...baseResult,
                success: true,
                msg: 'Inbound traffic reset',
            };
        }

        const enableOverride = action === 'enable'
            ? true
            : (action === 'disable' ? false : null);

        const existingInbound = await fetchPanelInboundByIdCompat(client, inboundId);
        if (!existingInbound) throw new Error('Inbound not found');

        const merged = {
            ...existingInbound,
            ...target,
            ...(payload || {}),
            remark: existingInbound.remark,
        };
        const inboundData = normalizeInboundSnapshot(merged, enableOverride);

        if (action === 'enable' || action === 'disable') {
            await setInboundEnableCompat(client, inboundId, enableOverride, inboundData);
        } else {
            await postUpdateInboundCompat(client, inboundId, inboundData);
            if (payload && Object.prototype.hasOwnProperty.call(payload, 'remark')) {
                const nextRemark = toStringValue(payload.remark).trim();
                const panelRemark = toStringValue(existingInbound.remark).trim();
                systemSettingsStore.setInboundRemark(target.serverId, inboundId, nextRemark === panelRemark ? '' : nextRemark);
            }
        }
        invalidateBatchMutationCaches(target.serverId);

        return {
            ...baseResult,
            success: true,
            msg: action === 'update'
                ? 'Inbound updated'
                : (action === 'enable' ? 'Inbound enabled' : 'Inbound disabled'),
        };
    } catch (error) {
        return {
            ...baseResult,
            success: false,
            retriable: true,
            msg: error.message,
        };
    }
}

async function performClientBatch({ action, targets, concurrency, globalClient, payload }) {
    if (!CLIENT_ACTIONS.has(action)) {
        return {
            error: {
                status: 400,
                msg: `Unsupported client action: ${action}`,
            },
        };
    }
    if (!Array.isArray(targets) || targets.length === 0) {
        return {
            error: {
                status: 400,
                msg: 'targets is required',
            },
        };
    }

    const results = await runWithConcurrency(
        targets,
        (target, idx) => executeClientAction({
            action,
            target,
            globalClient,
            payload,
            targetIndex: idx,
        }),
        concurrency
    );
    return { output: summarizeBatchResults(action, results) };
}

async function performInboundBatch({
    action,
    targets,
    payload,
    serverIds,
    concurrency,
    syncExistingSubscriptions = false,
    actor = 'admin',
}) {
    if (!INBOUND_ACTIONS.has(action)) {
        return {
            error: {
                status: 400,
                msg: `Unsupported inbound action: ${action}`,
            },
        };
    }

    if (action === 'add') {
        const addTargets = Array.isArray(targets) && targets.length > 0
            ? targets
            : (Array.isArray(serverIds)
                ? serverIds.map((serverId) => ({ serverId }))
                : []);

        if (addTargets.length === 0) {
            return {
                error: {
                    status: 400,
                    msg: 'targets or serverIds is required for add action',
                },
            };
        }

        const results = await runWithConcurrency(
            addTargets,
            (target, idx) => executeInboundAction({
                action,
                target,
                payload: target.payload || payload,
                targetIndex: idx,
            }),
            concurrency
        );
        const output: any = summarizeBatchResults(action, results);
        if (syncExistingSubscriptions) {
            const syncedInbounds = results
                .filter((item) => item?.success === true)
                .map((item) => ({
                    serverId: item.serverId,
                    serverName: item.serverName,
                    inboundId: item.inboundId,
                    inboundRemark: item.remark,
                    protocol: item.protocol,
                    port: item.port,
                }))
                .filter((item) => item.serverId && item.inboundId !== null && item.inboundId !== undefined && item.inboundId !== '');
            try {
                output.subscriptionSync = await syncAddedInboundsToExistingUsers(syncedInbounds, actor);
            } catch (error) {
                output.subscriptionSync = {
                    requestedInboundCount: syncedInbounds.length,
                    totalUsers: 0,
                    eligibleUsers: 0,
                    syncedUsers: 0,
                    skippedUsers: 0,
                    failedUsers: 1,
                    created: 0,
                    updated: 0,
                    skipped: 0,
                    failed: 1,
                    details: [],
                    error: error.message || 'subscription-sync-failed',
                };
            }
        }
        return { output };
    }

    if (action === 'syncExistingUsers') {
        if (!Array.isArray(targets) || targets.length === 0) {
            return {
                error: {
                    status: 400,
                    msg: 'targets is required for syncExistingUsers action',
                },
            };
        }

        const syncTargets = targets
            .map((item) => ({
                serverId: toStringValue(item?.serverId).trim(),
                serverName: toStringValue(item?.serverName).trim(),
                inboundId: toStringValue(item?.inboundId ?? item?.id).trim(),
                inboundRemark: toStringValue(item?.inboundRemark || item?.remark).trim(),
                protocol: normalizeProtocol(item?.protocol),
                port: toNumberValue(item?.port, 0),
            }))
            .filter((item) => item.serverId && item.inboundId && item.protocol);

        if (syncTargets.length === 0) {
            return {
                error: {
                    status: 400,
                    msg: 'No valid inbound targets to sync',
                },
            };
        }

        try {
            const subscriptionSync = await syncAddedInboundsToExistingUsers(syncTargets, actor);
            return {
                output: buildInboundSubscriptionSyncOutput(action, subscriptionSync, syncTargets),
            };
        } catch (error) {
            return {
                output: buildInboundSubscriptionSyncOutput(action, {
                    requestedInboundCount: syncTargets.length,
                    totalUsers: 0,
                    eligibleUsers: 0,
                    syncedUsers: 0,
                    skippedUsers: 0,
                    failedUsers: 1,
                    created: 0,
                    updated: 0,
                    skipped: 0,
                    failed: 1,
                    details: [],
                    error: error.message || 'subscription-sync-failed',
                }, syncTargets),
            };
        }
    }

    if (!Array.isArray(targets) || targets.length === 0) {
        return {
            error: {
                status: 400,
                msg: 'targets is required',
            },
        };
    }

    const results = await runWithConcurrency(
        targets,
        (target, idx) => executeInboundAction({ action, target, payload, targetIndex: idx }),
        concurrency
    );
    return { output: summarizeBatchResults(action, results) };
}

function buildClientTargetKey(target: any = {}) {
    return [
        toStringValue(target.serverId),
        toStringValue(target.inboundId),
        toStringValue(normalizeClientIdentifier(target) || target.email),
    ].join('|');
}

function buildInboundTargetKey(target: any = {}) {
    const inboundId = target.id ?? target.inboundId;
    return [
        toStringValue(target.serverId),
        toStringValue(inboundId),
    ].join('|');
}

function normalizeRetryGroupBy(value) {
    const text = toStringValue(value).trim().toLowerCase();
    if (!text || !RETRY_GROUP_MODES.has(text)) return 'none';
    return text;
}

function buildRetryGroupKey(item, groupBy) {
    const serverId = toStringValue(item?.serverId || item?.serverName || 'unknown-server');
    const error = toStringValue(item?.msg || 'unknown-error');
    if (groupBy === 'server') return `server:${serverId}`;
    if (groupBy === 'error') return `error:${error}`;
    if (groupBy === 'server_error') return `server_error:${serverId}|${error}`;
    return 'all';
}

function buildRetryGroups(failedResults, groupBy) {
    if (groupBy === 'none') return [];
    const map = new Map();
    failedResults.forEach((item) => {
        const key = buildRetryGroupKey(item, groupBy);
        if (!map.has(key)) {
            map.set(key, {
                key,
                count: 0,
                serverId: toStringValue(item?.serverId || ''),
                serverName: toStringValue(item?.serverName || ''),
                error: toStringValue(item?.msg || ''),
            });
        }
        map.get(key).count += 1;
    });

    return Array.from(map.values())
        .sort((a, b) => b.count - a.count);
}

function filterFailedResultsByGroup(failedResults, groupBy, groupKey) {
    if (!groupKey || groupBy === 'none') return failedResults;
    return failedResults.filter((item) => buildRetryGroupKey(item, groupBy) === groupKey);
}

function requestContainsRedactedSecret(value) {
    if (value === '[REDACTED]') return true;
    if (Array.isArray(value)) return value.some((item) => requestContainsRedactedSecret(item));
    if (value && typeof value === 'object') {
        return Object.values(value).some((item) => requestContainsRedactedSecret(item));
    }
    return false;
}

function buildRetryRequestSnapshot(entry, options: any = {}) {
    const failedOnly = options.failedOnly !== false;
    const overrideConcurrency = options.overrideConcurrency;
    const groupBy = normalizeRetryGroupBy(options.groupBy);
    const requestedGroupKey = toStringValue(options.groupKey);

    const snapshot = safeClone(entry.request || entry.retryPayload) || {};
    const results = Array.isArray(entry.results) ? entry.results : [];
    const userSyncOperation = toStringValue(snapshot.operation || entry.action);

    if (overrideConcurrency !== null && overrideConcurrency !== undefined) {
        snapshot.concurrency = overrideConcurrency;
    }

    const failed = results.filter((item) => item && (item.success === false || (item.success === undefined && item.status === 'failed')));
    const groups = buildRetryGroups(failed, groupBy);
    const validGroupKeys = new Set(groups.map((item) => item.key));
    const groupKey = requestedGroupKey || '';
    const selectedFailed = requestedGroupKey && !validGroupKeys.has(requestedGroupKey)
        ? []
        : filterFailedResultsByGroup(failed, groupBy, groupKey);

    if (!failedOnly) {
        return {
            snapshot,
            failedOnly,
            groupBy,
            groupKey,
            groups,
            totalFailedCount: failed.length,
            selectedFailedCount: selectedFailed.length,
        };
    }

    if (selectedFailed.length === 0) {
        if (
            entry.type === 'user_sync'
            && userSyncOperation === 'delete_user_cleanup'
            && results.length === 0
            && !requestedGroupKey
        ) {
            return {
                snapshot,
                failedOnly,
                groupBy,
                groupKey,
                groups,
                totalFailedCount: failed.length,
                selectedFailedCount: 0,
            };
        }
        return {
            snapshot: {
                ...snapshot,
                targets: [],
                serverIds: [],
                ...(entry.type === 'user_sync' && userSyncOperation === 'delete_user_cleanup' ? { emails: [] } : {}),
            },
            failedOnly,
            groupBy,
            groupKey,
            groups,
            totalFailedCount: failed.length,
            selectedFailedCount: 0,
        };
    }

    if (entry.type === 'clients') {
        const failedIndices = new Set(selectedFailed.map((item) => item.targetIndex).filter((idx) => typeof idx === 'number'));
        const currentTargets = Array.isArray(snapshot.targets) ? snapshot.targets : [];
        if (failedIndices.size > 0) {
            snapshot.targets = currentTargets.filter((target, idx) => failedIndices.has(idx));
        } else {
            const failedKeys = new Set(selectedFailed.map((item) => buildClientTargetKey(item)));
            snapshot.targets = currentTargets.filter((target) => failedKeys.has(buildClientTargetKey(target)));
        }
    } else if (entry.type === 'inbounds') {
        const failedIndices = new Set(selectedFailed.map((item) => item.targetIndex).filter((idx) => typeof idx === 'number'));
        if (entry.action === 'add') {
            const failedServerIds = new Set(selectedFailed.map((item) => toStringValue(item.serverId)));
            if (Array.isArray(snapshot.targets) && snapshot.targets.length > 0) {
                if (failedIndices.size > 0) {
                    snapshot.targets = snapshot.targets.filter((_target, idx) => failedIndices.has(idx));
                } else {
                    snapshot.targets = snapshot.targets.filter((target) => failedServerIds.has(toStringValue(target.serverId)));
                }
            } else if (Array.isArray(snapshot.serverIds)) {
                if (failedIndices.size > 0) {
                    snapshot.serverIds = snapshot.serverIds.filter((_id, idx) => failedIndices.has(idx));
                } else {
                    snapshot.serverIds = snapshot.serverIds.filter((id) => failedServerIds.has(toStringValue(id)));
                }
            }
        } else {
            const currentTargets = Array.isArray(snapshot.targets) ? snapshot.targets : [];
            if (failedIndices.size > 0) {
                snapshot.targets = currentTargets.filter((target, idx) => failedIndices.has(idx));
            } else {
                const failedKeys = new Set(selectedFailed.map((item) => buildInboundTargetKey(item)));
                snapshot.targets = currentTargets.filter((target) => failedKeys.has(buildInboundTargetKey(target)));
            }
        }
    } else if (entry.type === 'user_sync') {
        if (userSyncOperation === 'delete_user_cleanup') {
            snapshot.operation = 'delete_user_cleanup';
            const failedEmails = Array.from(new Set(
                selectedFailed.map((item) => toStringValue(item.email)).filter(Boolean)
            ));
            const failedServerIds = Array.from(new Set(
                selectedFailed.map((item) => toStringValue(item.serverId)).filter(Boolean)
            ));
            if (failedEmails.length > 0) {
                snapshot.emails = failedEmails;
            }
            if (failedServerIds.length > 0) {
                snapshot.serverIds = failedServerIds;
            }
        } else {
            snapshot.targets = selectedFailed.map((item) => ({
                stage: toStringValue(item.stage),
                serverId: toStringValue(item.serverId),
                inboundId: item.inboundId ?? null,
            }));
        }
    }

    return {
        snapshot,
        failedOnly,
        groupBy,
        groupKey,
        groups,
        totalFailedCount: failed.length,
        selectedFailedCount: selectedFailed.length,
    };
}

function inferInboundTargetCount(action, targets: any[] = [], serverIds: any[] = []) {
    if (action === 'add') {
        if (Array.isArray(targets) && targets.length > 0) return targets.length;
        if (Array.isArray(serverIds) && serverIds.length > 0) return serverIds.length;
        return 0;
    }
    return Array.isArray(targets) ? targets.length : 0;
}

function buildRiskEnvelope({ type, action, targetCount, isRetry = false }) {
    return assessBatchRisk({
        type,
        action,
        targetCount,
        isRetry,
        securitySettings: systemSettingsStore.getSecurity(),
    });
}

function consumeRiskTokenIfRequired(req, { type, action, targetCount, isRetry = false }) {
    const risk = buildRiskEnvelope({
        type,
        action,
        targetCount,
        isRetry,
    });
    if (!risk.requiresToken) {
        return { risk, error: null };
    }

    const token = toStringValue(req.body?.confirmToken);
    const operationKey = buildBatchRiskOperationKey({
        type,
        action,
        isRetry,
    });
    const consumed = batchRiskTokenStore.consume({
        token,
        actor: {
            userId: req.user?.userId,
            username: req.user?.username,
            role: req.user?.role,
        },
        operationKey,
    });
    if (!consumed.ok) {
        return {
            risk,
            error: {
                status: 403,
                msg: 'High-risk action requires a valid confirmation token',
                reason: consumed.reason,
            },
        };
    }
    return { risk, error: null };
}

router.use(authMiddleware);

function getHistoryEntry(id) {
    return jobStore.getById(id);
}

function buildHistoryListResponse(req, options: any = {}) {
    const includeResults = normalizeBoolean(
        options.includeResults !== undefined
            ? options.includeResults
            : req.query.includeResults,
        false
    );
    const listResult = jobStore.list({
        page: options.page !== undefined ? options.page : req.query.page,
        pageSize: options.pageSize !== undefined ? options.pageSize : req.query.pageSize,
        limit: options.limit !== undefined ? options.limit : req.query.limit,
        type: options.type !== undefined ? options.type : req.query.type,
        action: options.action !== undefined ? options.action : req.query.action,
        status: options.status !== undefined ? options.status : req.query.status,
    });
    return {
        success: true,
        obj: {
            total: listResult.total,
            page: listResult.page,
            pageSize: listResult.pageSize,
            totalPages: listResult.totalPages,
            items: listResult.items.map((entry) => toHistoryItem(entry, includeResults)),
        },
    };
}

async function retryHistoryItem(historyItem, req) {
    if (!historyItem?.request) {
        return {
            error: {
                status: 400,
                msg: 'This batch item cannot be retried',
            },
        };
    }

    // Prefer the unredacted request snapshot (in-session cache). Job history persisted to
    // disk/DB and shown in the UI is redacted, so retrying off `historyItem.request` would
    // either select zero targets (key mismatch) or replay the literal '[REDACTED]' as a real
    // password, overwriting client credentials with a guessable constant.
    const unredactedRequest = jobStore.getUnredactedRequest(historyItem.id);
    if (unredactedRequest) {
        historyItem = { ...historyItem, request: unredactedRequest };
    } else if (requestContainsRedactedSecret(historyItem.request)) {
        const locale = resolveRequestLocale(req);
        return {
            error: {
                status: 409,
                msg: pickLocalizedText(
                    locale,
                    '该批量任务包含已脱敏的凭据（通常因服务重启导致），无法安全重试，请重新发起批量操作',
                    'This batch job contains redacted credentials (usually due to a service restart) and cannot be safely retried; please start a new batch operation'
                ),
            },
        };
    }

    const failedOnly = normalizeBoolean(req.body?.failedOnly, true);
    const overrideConcurrency = req.body?.concurrency !== undefined
        ? normalizeConcurrency(req.body?.concurrency, defaultConcurrencyFallback())
        : undefined;
    const retrySelection = buildRetryRequestSnapshot(historyItem, {
        failedOnly,
        overrideConcurrency,
        groupBy: req.body?.groupBy,
        groupKey: req.body?.groupKey,
    });
    const retryRequest = retrySelection.snapshot;

    if (
        failedOnly
        && normalizeRetryGroupBy(req.body?.groupBy) !== 'none'
        && req.body?.groupKey
        && retrySelection.selectedFailedCount === 0
    ) {
        return {
            error: {
                status: 400,
                msg: 'No failed items matched the selected retry group',
            },
        };
    }

    if (historyItem.type === 'clients' && (!Array.isArray(retryRequest.targets) || retryRequest.targets.length === 0)) {
        return {
            error: {
                status: 400,
                msg: 'No retryable client targets',
            },
        };
    }

    if (historyItem.type === 'inbounds') {
        const addMode = historyItem.action === 'add';
        const hasTargets = Array.isArray(retryRequest.targets) && retryRequest.targets.length > 0;
        const hasServerIds = Array.isArray(retryRequest.serverIds) && retryRequest.serverIds.length > 0;
        if ((addMode && !hasTargets && !hasServerIds) || (!addMode && !hasTargets)) {
            return {
                error: {
                    status: 400,
                    msg: 'No retryable inbound targets',
                },
            };
        }
    }
    const userSyncOperation = toStringValue(retryRequest.operation || historyItem.action);
    const isDeleteUserCleanup = historyItem.type === 'user_sync' && userSyncOperation === 'delete_user_cleanup';
    if (historyItem.type === 'user_sync' && failedOnly) {
        const hasTargets = Array.isArray(retryRequest.targets) && retryRequest.targets.length > 0;
        const hasCleanupTargets = isDeleteUserCleanup
            && Array.isArray(retryRequest.emails)
            && retryRequest.emails.length > 0;
        if (!hasTargets && !hasCleanupTargets) {
            return {
                error: {
                    status: 400,
                    msg: 'No retryable user sync targets',
                },
            };
        }
    }

    const targetCount = historyItem.type === 'clients'
        ? (Array.isArray(retryRequest.targets) ? retryRequest.targets.length : 0)
        : (isDeleteUserCleanup
            ? (Array.isArray(retryRequest.serverIds) && retryRequest.serverIds.length > 0
                ? retryRequest.serverIds.length
                : (Array.isArray(retryRequest.emails) ? retryRequest.emails.length : 0))
            : (historyItem.type === 'user_sync'
                ? (Array.isArray(retryRequest.targets) ? retryRequest.targets.length : 0)
                : inferInboundTargetCount(historyItem.action, retryRequest.targets, retryRequest.serverIds)));
    const riskCheck = consumeRiskTokenIfRequired(req, {
        type: historyItem.type,
        action: historyItem.action,
        targetCount,
        isRetry: true,
    });
    if (riskCheck.error) {
        return {
            error: {
                status: riskCheck.error.status,
                msg: riskCheck.error.msg,
            },
            risk: riskCheck.risk,
        };
    }

    let run;
    try {
        if (historyItem.type === 'clients') {
            run = await performClientBatch({
                action: historyItem.action,
                targets: retryRequest.targets || [],
                concurrency: normalizeConcurrency(retryRequest.concurrency, defaultConcurrencyFallback()),
                globalClient: retryRequest.client,
                payload: retryRequest.payload,
            });
        } else if (historyItem.type === 'inbounds') {
            run = await performInboundBatch({
                action: historyItem.action,
                targets: retryRequest.targets || [],
                payload: retryRequest.payload || null,
                serverIds: retryRequest.serverIds || [],
                concurrency: normalizeConcurrency(retryRequest.concurrency, defaultConcurrencyFallback()),
                syncExistingSubscriptions: normalizeBoolean(retryRequest.syncExistingSubscriptions, false),
                actor: req.user?.username || req.user?.role || 'admin',
            });
        } else if (historyItem.type === 'user_sync') {
            if (isDeleteUserCleanup) {
                const cleanupEmails = Array.from(new Set<string>(
                    (Array.isArray(retryRequest.emails) ? retryRequest.emails : [])
                        .map((item) => toStringValue(item).toLowerCase())
                        .filter(Boolean)
                ));
                if (cleanupEmails.length === 0) {
                    return {
                        error: {
                            status: 400,
                            msg: 'No retryable user sync targets',
                        },
                    };
                }
                const retryServerIds = Array.from(new Set<string>(
                    (Array.isArray(retryRequest.serverIds) ? retryRequest.serverIds : [])
                        .map((item) => toStringValue(item))
                        .filter(Boolean)
                ));
                const allServers = retryServerIds.length > 0
                    ? retryServerIds.map((id) => serverRepository.getById(id)).filter(Boolean)
                    : undefined;

                let total = 0;
                let removed = 0;
                let failed = 0;
                const results: any[] = [];
                for (const email of cleanupEmails) {
                    const removal = await autoRemoveClients(email, allServers ? { allServers } : {});
                    total += Number(removal?.total || 0);
                    removed += Number(removal?.removed || 0);
                    failed += Number(removal?.failed || 0);
                    const details = Array.isArray(removal?.details) ? removal.details : [];
                    for (const detail of details) {
                        results.push({
                            stage: 'delete_user_cleanup',
                            email,
                            serverId: toStringValue(detail?.serverId),
                            serverName: toStringValue(detail?.serverName),
                            inboundId: detail?.inboundId ?? null,
                            inboundRemark: toStringValue(detail?.inboundRemark),
                            protocol: toStringValue(detail?.protocol),
                            success: detail?.status !== 'failed',
                            status: toStringValue(detail?.status || 'removed'),
                            msg: toStringValue(detail?.error || detail?.reason || detail?.status || 'removed'),
                        });
                    }
                }
                run = {
                    output: {
                        operation: 'delete_user_cleanup',
                        summary: {
                            total: total || results.length,
                            success: removed,
                            failed,
                        },
                        results,
                    },
                };
            } else {
                const selectedTargets = Array.isArray(retryRequest.targets) ? retryRequest.targets : [];
                const targetServerIds = Array.from(new Set(
                    selectedTargets
                        .map((item) => toStringValue(item.serverId))
                        .filter(Boolean)
                ));
                const targetInboundKeys = Array.from(new Set(
                    selectedTargets
                        .filter((item) => toStringValue(item.serverId) && item.inboundId !== null && item.inboundId !== undefined && item.inboundId !== '')
                        .map((item) => `${toStringValue(item.serverId)}:${toStringValue(item.inboundId)}`)
                ));
                const stages = new Set(selectedTargets.map((item) => toStringValue(item.stage)));
                const locale = resolveRequestLocale(req);
                const syncResult = await resyncManagedUserNodes(
                    retryRequest.userId,
                    {
                        operation: retryRequest.operation,
                        includeToggle: selectedTargets.length > 0 ? stages.has('client_toggle') : undefined,
                        includeDeploy: selectedTargets.length > 0 ? stages.has('client_deploy') : undefined,
                        targetServerIds,
                        targetInboundKeys,
                    },
                    String(req.user?.username || req.user?.role || 'admin'),
                    { locale }
                );
                const payload = buildManagedUserSyncJobPayload({
                    operation: retryRequest.operation,
                    target: syncResult.target,
                    subscriptionEmail: syncResult.subscriptionEmail,
                    enabled: syncResult.enabled,
                    clientSync: syncResult.clientSync,
                    deployment: syncResult.deployment,
                });
                run = {
                    output: payload.output,
                };
            }
        } else {
            return {
                error: {
                    status: 400,
                    msg: `Unsupported history type: ${historyItem.type}`,
                },
            };
        }
    } catch (err) {
        // Without this, a thrown error (e.g. resyncManagedUserNodes throwing 404 when the
        // target user was since deleted) would reject up through the bare async route
        // handler and, on Express 4, leave the HTTP request hanging forever.
        const locale = resolveRequestLocale(req);
        const httpError = toHttpError(err, 400, pickLocalizedText(locale, '重试失败', 'Retry failed'));
        return {
            error: {
                status: httpError.status,
                msg: httpError.message,
            },
            risk: riskCheck.risk,
        };
    }

    if (run.error) {
        return {
            error: {
                status: run.error.status,
                msg: run.error.msg,
            },
        };
    }

    return {
        run: run.output,
        retryRequest,
        failedOnly,
        risk: riskCheck.risk,
        retryGroups: retrySelection.groups,
        groupBy: retrySelection.groupBy,
        groupKey: retrySelection.groupKey,
        retryStrategy: {
            groupBy: retrySelection.groupBy,
            groupKey: retrySelection.groupKey,
            totalFailedCount: retrySelection.totalFailedCount,
            selectedFailedCount: retrySelection.selectedFailedCount,
        },
    };
}

router.get('/history', auditorOrAbove, (req, res) => {
    return res.json(buildHistoryListResponse(req, {
        limit: Math.max(1, Math.min(toNumberValue(req.query.limit, 50), 500)),
    }));
});

router.get('/history/:id', auditorOrAbove, (req, res) => {
    const item = getHistoryEntry(req.params.id);
    if (!item) {
        return res.status(404).json({
            success: false,
            msg: 'Batch history item not found',
        });
    }
    return res.json({
        success: true,
        obj: toHistoryItem(item, true),
    });
});

router.delete('/history', operatorOrAbove, (req, res) => {
    const cleared = jobStore.clear();
    appendSecurityAudit('batch_history_cleared', req, { cleared });
    return res.json({
        success: true,
        msg: `Cleared ${cleared} batch history records`,
    });
});

router.post('/clients', operatorOrAbove, async (req, res) => {
    try {
        const action = String(req.body?.action || '').trim();
        const targets = Array.isArray(req.body?.targets) ? req.body.targets : [];
        const concurrency = normalizeConcurrency(req.body?.concurrency, defaultConcurrencyFallback());
        if (!CLIENT_ACTIONS.has(action)) {
            return res.status(400).json({
                success: false,
                msg: `Unsupported client action: ${action}`,
            });
        }
        if (targets.length === 0) {
            return res.status(400).json({
                success: false,
                msg: 'targets is required',
            });
        }

        const riskCheck = consumeRiskTokenIfRequired(req, {
            type: 'clients',
            action,
            targetCount: targets.length,
            isRetry: false,
        });
        if (riskCheck.error) {
            return res.status(riskCheck.error.status).json({
                success: false,
                msg: riskCheck.error.msg,
            });
        }

        const run = await performClientBatch({
            action,
            targets,
            concurrency,
            globalClient: req.body?.client,
            payload: req.body?.payload,
        });
        if (run.error) {
            return res.status(run.error.status).json({
                success: false,
                msg: run.error.msg,
            });
        }

        const output = {
            ...run.output,
            risk: riskCheck.risk,
        };
        const historyEntry = pushBatchHistory(
            'clients',
            action,
            output,
            req,
            {
                action,
                targets,
                client: req.body?.client,
                payload: req.body?.payload,
                concurrency,
            },
            { risk: riskCheck.risk }
        );
        if (SENSITIVE_BATCH_ACTIONS.has(action)) {
            appendSecurityAudit('batch_clients_sensitive_action', req, {
                action,
                total: output.summary.total,
                failed: output.summary.failed,
                historyId: historyEntry.id,
                riskLevel: riskCheck.risk.level,
            });
        } else if (riskCheck.risk.level === 'high') {
            appendSecurityAudit('batch_clients_high_risk_action', req, {
                action,
                total: output.summary.total,
                failed: output.summary.failed,
                historyId: historyEntry.id,
                riskLevel: riskCheck.risk.level,
            });
        }
        return res.status(output.summary.failed > 0 ? 207 : 200).json({
            success: output.summary.failed === 0,
            obj: {
                ...output,
                historyId: historyEntry.id,
            },
        });
    } catch (err) {
        const error = toHttpError(err, 500, pickLocalizedText(resolveRequestLocale(req), '批量操作客户端失败', 'Batch client operation failed'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

router.post('/inbounds', operatorOrAbove, async (req, res) => {
    try {
        const action = String(req.body?.action || '').trim();
        const targets = Array.isArray(req.body?.targets) ? req.body.targets : [];
        const payload = req.body?.payload || null;
        const serverIds = Array.isArray(req.body?.serverIds) ? req.body.serverIds : [];
        const syncExistingSubscriptions = normalizeBoolean(req.body?.syncExistingSubscriptions, false);
        const concurrency = normalizeConcurrency(req.body?.concurrency, defaultConcurrencyFallback());
        if (!INBOUND_ACTIONS.has(action)) {
            return res.status(400).json({
                success: false,
                msg: `Unsupported inbound action: ${action}`,
            });
        }
        if (action === 'add') {
            if (targets.length === 0 && serverIds.length === 0) {
                return res.status(400).json({
                    success: false,
                    msg: 'targets or serverIds is required for add action',
                });
            }
        } else if (targets.length === 0) {
            return res.status(400).json({
                success: false,
                msg: 'targets is required',
            });
        }

        const riskCheck = consumeRiskTokenIfRequired(req, {
            type: 'inbounds',
            action,
            targetCount: inferInboundTargetCount(action, targets, serverIds),
            isRetry: false,
        });
        if (riskCheck.error) {
            return res.status(riskCheck.error.status).json({
                success: false,
                msg: riskCheck.error.msg,
            });
        }

        const run = await performInboundBatch({
            action,
            targets,
            payload,
            serverIds,
            concurrency,
            syncExistingSubscriptions,
            actor: req.user?.username || req.user?.role || 'admin',
        });
        if (run.error) {
            return res.status(run.error.status).json({
                success: false,
                msg: run.error.msg,
            });
        }

        const output = {
            ...run.output,
            risk: riskCheck.risk,
        };
        const historyEntry = pushBatchHistory(
            'inbounds',
            action,
            output,
            req,
            {
                action,
                targets,
                payload,
                serverIds,
                syncExistingSubscriptions,
                concurrency,
            },
            { risk: riskCheck.risk }
        );
        if (SENSITIVE_BATCH_ACTIONS.has(action)) {
            appendSecurityAudit('batch_inbounds_sensitive_action', req, {
                action,
                total: output.summary.total,
                failed: output.summary.failed,
                historyId: historyEntry.id,
                riskLevel: riskCheck.risk.level,
            });
        } else if (riskCheck.risk.level === 'high') {
            appendSecurityAudit('batch_inbounds_high_risk_action', req, {
                action,
                total: output.summary.total,
                failed: output.summary.failed,
                historyId: historyEntry.id,
                riskLevel: riskCheck.risk.level,
            });
        }
        return res.status(output.summary.failed > 0 ? 207 : 200).json({
            success: output.summary.failed === 0,
            obj: {
                ...output,
                historyId: historyEntry.id,
            },
        });
    } catch (err) {
        const error = toHttpError(err, 500, pickLocalizedText(resolveRequestLocale(req), '批量操作入站失败', 'Batch inbound operation failed'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

router.post('/history/:id/retry', operatorOrAbove, async (req, res) => {
    try {
        const historyItem = getHistoryEntry(req.params.id);
        if (!historyItem) {
            return res.status(404).json({
                success: false,
                msg: 'Batch history item not found',
            });
        }

        const retried = await retryHistoryItem(historyItem, req);
        if (retried.error) {
            return res.status(retried.error.status).json({
                success: false,
                msg: retried.error.msg,
            });
        }

        const output = retried.run;
        const historyEntry = pushBatchHistory(
            historyItem.type,
            historyItem.action,
            output,
            req,
            retried.retryRequest,
            {
                retryOf: historyItem.id,
                risk: retried.risk || null,
                retryStrategy: retried.retryStrategy || null,
            }
        );
        recordRetrySecurityAudit(historyItem, historyEntry, retried, req, output);

        return res.status(output.summary.failed > 0 ? 207 : 200).json({
            success: output.summary.failed === 0,
            obj: {
                ...output,
                risk: retried.risk || null,
                retryGroups: retried.retryGroups || [],
                retryStrategy: retried.retryStrategy || null,
                historyId: historyEntry.id,
                retriedFrom: historyItem.id,
                failedOnly: retried.failedOnly,
            },
        });
    } catch (err) {
        const error = toHttpError(err, 500, pickLocalizedText(resolveRequestLocale(req), '重试失败', 'Retry failed'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

// Note: batch history entries are recorded only after the underlying run has
// finished (every status is terminal), so a "cancel" endpoint can never
// succeed. The former /history/:id/cancel and /:id/cancel routes were removed
// as dead code; long-running work is cancelled through the task queue instead.

// Job-style aliases for /api/jobs mount.
router.get('/', auditorOrAbove, (req, res) => {
    return res.json(buildHistoryListResponse(req));
});

router.get(`/:id(${JOB_ID_PATTERN})`, auditorOrAbove, (req, res) => {
    const item = getHistoryEntry(req.params.id);
    if (!item) {
        return res.status(404).json({
            success: false,
            msg: 'Job not found',
        });
    }
    return res.json({
        success: true,
        obj: toHistoryItem(item, true),
    });
});

router.post(`/:id(${JOB_ID_PATTERN})/retry`, operatorOrAbove, async (req, res) => {
    try {
        const historyItem = getHistoryEntry(req.params.id);
        if (!historyItem) {
            return res.status(404).json({
                success: false,
                msg: 'Job not found',
            });
        }

        const retried = await retryHistoryItem(historyItem, req);
        if (retried.error) {
            return res.status(retried.error.status).json({
                success: false,
                msg: retried.error.msg,
            });
        }

        const historyEntry = pushBatchHistory(
            historyItem.type,
            historyItem.action,
            retried.run,
            req,
            retried.retryRequest,
            {
                retryOf: historyItem.id,
                risk: retried.risk || null,
                retryStrategy: retried.retryStrategy || null,
            }
        );
        recordRetrySecurityAudit(historyItem, historyEntry, retried, req, retried.run);
        return res.status(retried.run.summary.failed > 0 ? 207 : 200).json({
            success: retried.run.summary.failed === 0,
            obj: {
                ...retried.run,
                risk: retried.risk || null,
                retryGroups: retried.retryGroups || [],
                retryStrategy: retried.retryStrategy || null,
                historyId: historyEntry.id,
                retriedFrom: historyItem.id,
                failedOnly: retried.failedOnly,
            },
        });
    } catch (err) {
        const error = toHttpError(err, 500, pickLocalizedText(resolveRequestLocale(req), '重试失败', 'Retry failed'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

export default router;
export {
    buildClientAdjustPatch,
    findTargetClientInInbound,
    normalizeClientData,
    pickPanelClientExtras,
    setInboundEnableCompat,
};
