import { checkAccountPassword } from '../lib/passwordValidator.js';
import { createHttpError } from '../lib/httpError.js';
import {
    localizeUserStoreErrorMessage,
    normalizeAppLocale,
    pickLocalizedText,
    type AppLocale,
} from '../lib/requestLocale.js';
import { buildCsvCell } from '../lib/csv.js';
import jobStore from '../store/jobStore.js';
import userRepository from '../repositories/userRepository.js';
import serverRepository from '../repositories/serverRepository.js';
import userPolicyRepository from '../repositories/userPolicyRepository.js';
import userGroupRepository from '../repositories/userGroupRepository.js';
import lifecycleStateStore from '../store/lifecycleStateStore.js';
import {
    getInboundScopeKey,
    isProtocolAllowedByPolicy,
    isServerAllowedByPolicy,
    normalizeStringList,
    resolveEffectivePolicy,
    sanitizePolicy,
} from '../lib/userPolicyResolver.js';
import subscriptionTokenRepository from '../repositories/subscriptionTokenRepository.js';
import {
    isValidEmail,
    normalizeEmailInput,
} from './emailAuthService.js';
import {
    autoDeployClients,
    autoSetManagedClientsEnabled,
    autoRemoveClients,
    ensurePersistentSubscriptionToken,
    migrateManagedSubscriptionEmail,
    provisionSubscriptionForUser,
} from './subscriptionSyncService.js';

function resolveUserSubscriptionEmail(user: any): string {
    if (!user || typeof user !== 'object') return '';
    const explicitSubEmail = normalizeEmailInput(user.subscriptionEmail);
    if (explicitSubEmail) {
        return explicitSubEmail;
    }
    return normalizeEmailInput(user.email);
}

function normalizeExpiryTime(value: unknown): number {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed && !/^\d+$/.test(trimmed)) {
            const parsed = Date.parse(trimmed);
            if (Number.isFinite(parsed) && parsed > 0) {
                return Math.floor(parsed);
            }
        }
    }
    return Math.max(0, Math.floor(Number(value) || 0));
}

function normalizeManagedRole(value: unknown): string {
    const text = String(value || '').trim().toLowerCase();
    if (!text) return '';
    if (text === 'admin') return 'admin';
    if (text === 'operator') return 'operator';
    if (text === 'auditor' || text === 'viewer') return 'auditor';
    if (text === 'user') return 'user';
    return '';
}

function shouldFollowLoginEmail(target: any, payload: any = {}): boolean {
    if (!Object.prototype.hasOwnProperty.call(payload || {}, 'email')) return false;
    if (Object.prototype.hasOwnProperty.call(payload || {}, 'subscriptionEmail')) return false;
    const currentEmail = normalizeEmailInput(target?.email);
    const currentSubscriptionEmail = resolveUserSubscriptionEmail(target);
    return !currentSubscriptionEmail || currentSubscriptionEmail === currentEmail;
}

function buildSafeSubscriptionMigrationError(result: any, locale: AppLocale = 'zh-CN') {
    const details = Array.isArray(result?.details) ? result.details : [];
    if (details.some((item: any) => item?.error === 'target-email-client-exists')) {
        return createHttpError(
            409,
            pickLocalizedText(
                locale,
                '目标订阅邮箱在部分入站中已存在客户端，无法安全迁移',
                'Target subscription email already exists in some inbounds and cannot be safely migrated'
            )
        );
    }
    if (Number(result?.rollbackFailed || 0) > 0) {
        return createHttpError(
            500,
            pickLocalizedText(
                locale,
                '订阅绑定迁移失败，且部分节点回滚失败，请先核查入站客户端',
                'Subscription binding migration failed and rollback failed on some nodes; please inspect inbound clients'
            )
        );
    }
    if (Number(result?.failed || 0) > 0) {
        return createHttpError(
            500,
            pickLocalizedText(
                locale,
                '订阅绑定迁移失败，已停止本次更新',
                'Subscription binding migration failed; update aborted'
            )
        );
    }
    return createHttpError(
        500,
        pickLocalizedText(locale, '订阅绑定迁移失败', 'Subscription binding migration failed')
    );
}

function resolveUpdateManagedUserArgs(actorOrDeps: any = 'admin', deps: any = {}) {
    if (actorOrDeps && typeof actorOrDeps === 'object' && !Array.isArray(actorOrDeps)) {
        return {
            actor: 'admin',
            deps: actorOrDeps,
        };
    }
    return {
        actor: String(actorOrDeps || 'admin'),
        deps,
    };
}

async function rollbackSubscriptionEmailTransition({
    fromEmail = '',
    toEmail = '',
    actor = 'admin',
    allServers = [],
    subscriptionMigration = null,
    policyMigration = null,
    tokenMigration = null,
}: any, deps: any = {}): Promise<{ ok: boolean; issues: string[] }> {
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    const tokenRepo = deps.subscriptionTokenRepository || subscriptionTokenRepository;
    const issues: string[] = [];

    if (tokenMigration?.moved > 0) {
        try {
            tokenRepo.reassignEmail(toEmail, fromEmail, {
                tokenIds: tokenMigration.tokenIds,
            });
        } catch (error: any) {
            issues.push(`token rollback failed: ${error.message || 'unknown'}`);
        }
    }

    if (policyMigration?.moved === true) {
        try {
            policyRepo.reassignEmail(toEmail, fromEmail, actor);
        } catch (error: any) {
            issues.push(`policy rollback failed: ${error.message || 'unknown'}`);
        }
    }

    if (Number(subscriptionMigration?.updated || 0) > 0) {
        try {
            const rollback = await migrateManagedSubscriptionEmail(toEmail, fromEmail, {
                allServers,
            }, deps);
            if (Number(rollback.failed || 0) > 0 || Number(rollback.rollbackFailed || 0) > 0) {
                issues.push('client rollback failed');
            }
        } catch (error: any) {
            issues.push(`client rollback failed: ${error.message || 'unknown'}`);
        }
    }

    return {
        ok: issues.length === 0,
        issues,
    };
}

function emptyClientSyncResult() {
    return { total: 0, updated: 0, skipped: 0, failed: 0, details: [] as any[] };
}

function emptyDeploymentResult() {
    return { total: 0, created: 0, updated: 0, skipped: 0, failed: 0, details: [] as any[] };
}

function buildManagedUserEmailAliases(targetUser: any = null, primaryEmail: string = ''): string[] {
    const normalizedPrimaryEmail = normalizeEmailInput(primaryEmail);
    return Array.from(new Set(
        [
            normalizeEmailInput(targetUser?.email),
            normalizeEmailInput(targetUser?.subscriptionEmail),
        ]
            .filter((item) => item && item !== normalizedPrimaryEmail)
    ));
}

function applyInboundRetryScope(policy: any = null, targetInboundKeys: any = []) {
    const keys = normalizeStringList(targetInboundKeys);
    if (keys.length === 0) return policy;
    if (!policy || typeof policy !== 'object') {
        return { allowedInboundKeys: keys };
    }

    const currentKeys = normalizeStringList(policy.allowedInboundKeys);
    const scopedKeys = currentKeys.length > 0
        ? keys.filter((key: string) => currentKeys.includes(key))
        : keys;

    return {
        ...policy,
        allowedInboundKeys: scopedKeys,
    };
}

function resolveUserGroupForPolicy(targetUser: any = null, deps: any = {}) {
    const groupRepo = deps.userGroupRepository || userGroupRepository;
    const groupId = String(targetUser?.groupId || '').trim();
    if (!groupId || typeof groupRepo.getById !== 'function') return null;
    return groupRepo.getById(groupId);
}

function resolveEffectivePolicyForUser(targetUser: any = null, rawPolicy: any = {}, deps: any = {}) {
    return resolveEffectivePolicy(
        targetUser,
        rawPolicy,
        resolveUserGroupForPolicy(targetUser, deps)
    );
}

function buildInboundScopeKey(serverId: string = '', inboundId: string = '') {
    return getInboundScopeKey(serverId, inboundId);
}

function isPolicyServerAllowed(policy: any = {}, serverId: string = ''): boolean {
    return isServerAllowedByPolicy(policy, serverId);
}

function isPolicyProtocolAllowed(policy: any = {}, protocol: string = ''): boolean {
    return isProtocolAllowedByPolicy(policy, protocol);
}

function isPolicyInboundBlocked(policy: any = {}, serverId: string = '', inboundId: string = ''): boolean {
    const key = buildInboundScopeKey(serverId, inboundId);
    if (!key) return true;
    return normalizeStringList(policy?.blockedInboundKeys).includes(key);
}

function assertOperatorCanManageTargetUser(
    target: any,
    deps: any = {},
    locale: string = 'zh-CN',
    requestedRole?: unknown
): void {
    const actorRole = String(deps?.actorRole || '').trim().toLowerCase();
    if (actorRole !== 'operator') return;
    if (requestedRole !== undefined && requestedRole !== null) {
        const nextRole = String(requestedRole).trim().toLowerCase();
        if (nextRole && nextRole !== 'user') {
            throw createHttpError(
                403,
                pickLocalizedText(
                    locale as any,
                    '仅超级管理员可创建或修改管理角色账号',
                    'Only administrators can assign or modify staff account roles'
                )
            );
        }
    }
    const targetRole = String(target?.role || 'user').trim().toLowerCase();
    if (target && targetRole !== 'user') {
        throw createHttpError(
            403,
            pickLocalizedText(
                locale as any,
                '仅超级管理员可管理非普通用户账号（admin / operator / auditor）',
                'Only administrators can manage staff accounts (admin, operator, or auditor)'
            )
        );
    }
}

async function syncAddedInboundsToExistingUsers(addedInbounds: any[] = [], actor: string = 'admin', deps: any = {}): Promise<any> {
    const userRepo = deps.userRepository || userRepository;
    const serverRepo = deps.serverRepository || serverRepository;
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    const deployClients = deps.autoDeployClients || autoDeployClients;
    const candidates = Array.isArray(addedInbounds)
        ? addedInbounds
            .map((item) => ({
                serverId: String(item?.serverId || '').trim(),
                serverName: String(item?.serverName || '').trim(),
                inboundId: String(item?.inboundId || item?.id || '').trim(),
                inboundRemark: String(item?.inboundRemark || item?.remark || '').trim(),
                protocol: String(item?.protocol || '').trim().toLowerCase(),
                port: Number(item?.port || 0),
            }))
            .filter((item) => item.serverId && item.inboundId && item.protocol)
        : [];

    const result: any = {
        requestedInboundCount: candidates.length,
        totalUsers: 0,
        eligibleUsers: 0,
        syncedUsers: 0,
        skippedUsers: 0,
        failedUsers: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        failed: 0,
        details: [],
    };

    if (candidates.length === 0) {
        return result;
    }

    const allServers = Array.isArray(serverRepo.list()) ? serverRepo.list() : [];
    const serverMap = new Map(allServers.map((item: any) => [String(item?.id || '').trim(), item]));
    const users = (Array.isArray(userRepo.list()) ? userRepo.list() : []).filter((item: any) => (item?.role || 'user') === 'user');

    for (const targetUser of users) {
        result.totalUsers += 1;

        const subscriptionEmail = resolveUserSubscriptionEmail(targetUser);
        if (!subscriptionEmail) {
            result.skippedUsers += 1;
            result.details.push({
                userId: String(targetUser?.id || '').trim(),
                username: String(targetUser?.username || '').trim(),
                subscriptionEmail: '',
                status: 'skipped',
                reason: 'missing-subscription-email',
                actor,
                matchedInboundKeys: [],
            });
            continue;
        }

        const rawPolicy = policyRepo.get(subscriptionEmail);
        const policy = resolveEffectivePolicyForUser(targetUser, rawPolicy, deps);
        const explicitInboundKeys = new Set(normalizeStringList(policy?.allowedInboundKeys));
        const eligibleInbounds = candidates.filter((item) => {
            if (!isPolicyServerAllowed(policy, item.serverId)) return false;
            if (!isPolicyProtocolAllowed(policy, item.protocol)) return false;
            if (isPolicyInboundBlocked(policy, item.serverId, item.inboundId)) return false;
            return true;
        });

        if (eligibleInbounds.length === 0) {
            result.skippedUsers += 1;
            result.details.push({
                userId: String(targetUser?.id || '').trim(),
                username: String(targetUser?.username || '').trim(),
                subscriptionEmail,
                status: 'skipped',
                reason: 'policy-scope',
                actor,
                matchedInboundKeys: [],
            });
            continue;
        }

        result.eligibleUsers += 1;
        const allowedInboundKeys = eligibleInbounds
            .map((item) => buildInboundScopeKey(item.serverId, item.inboundId))
            .filter(Boolean);
        const targetServers = Array.from(new Set(eligibleInbounds.map((item) => item.serverId)))
            .map((serverId) => serverMap.get(serverId))
            .filter(Boolean);
        if (targetServers.length === 0) {
            result.skippedUsers += 1;
            result.details.push({
                userId: String(targetUser?.id || '').trim(),
                username: String(targetUser?.username || '').trim(),
                subscriptionEmail,
                status: 'skipped',
                reason: 'missing-server-context',
                actor,
                matchedInboundKeys: allowedInboundKeys,
            });
            continue;
        }

        try {
            const mergedInboundKeys = explicitInboundKeys.size > 0
                ? normalizeStringList([...explicitInboundKeys, ...allowedInboundKeys])
                : [];
            const policyNeedsInboundBackfill = rawPolicy?.inheritGroup !== true
                && explicitInboundKeys.size > 0
                && mergedInboundKeys.length > explicitInboundKeys.size;
            const effectivePolicy = policyNeedsInboundBackfill
                ? policyRepo.upsert(
                    subscriptionEmail,
                    {
                        ...rawPolicy,
                        allowedInboundKeys: mergedInboundKeys,
                    },
                    actor
                )
                : policy;
            const deploymentPolicy = targetUser?.groupId
                ? effectivePolicy
                : (policyNeedsInboundBackfill ? effectivePolicy : rawPolicy);

            const deployment = await deployClients(subscriptionEmail, deploymentPolicy, {
                allServers: targetServers,
                allowedInboundKeys,
                clientEnabled: targetUser?.enabled !== false,
            });
            result.created += Number(deployment?.created || 0);
            result.updated += Number(deployment?.updated || 0);
            result.skipped += Number(deployment?.skipped || 0);
            result.failed += Number(deployment?.failed || 0);

            if (Number(deployment?.failed || 0) > 0) {
                result.failedUsers += 1;
            } else {
                result.syncedUsers += 1;
            }

            result.details.push({
                userId: String(targetUser?.id || '').trim(),
                username: String(targetUser?.username || '').trim(),
                subscriptionEmail,
                status: Number(deployment?.failed || 0) > 0 ? 'partial_failure' : 'synced',
                actor,
                matchedInboundKeys: allowedInboundKeys,
                policyUpdated: policyNeedsInboundBackfill,
                created: Number(deployment?.created || 0),
                updated: Number(deployment?.updated || 0),
                skipped: Number(deployment?.skipped || 0),
                failed: Number(deployment?.failed || 0),
            });
        } catch (error: any) {
            result.failedUsers += 1;
            result.failed += 1;
            result.details.push({
                userId: String(targetUser?.id || '').trim(),
                username: String(targetUser?.username || '').trim(),
                subscriptionEmail,
                status: 'failed',
                actor,
                matchedInboundKeys: allowedInboundKeys,
                error: error.message || 'auto-deploy-failed',
            });
        }
    }

    return result;
}

async function runManagedUserNodeSync(targetUser: any, actor: string = 'admin', options: any = {}, deps: any = {}): Promise<any> {
    const serverRepo = deps.serverRepository || serverRepository;
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    const toggleClients = deps.autoSetManagedClientsEnabled || autoSetManagedClientsEnabled;
    const deployClients = deps.autoDeployClients || autoDeployClients;

    const enabled = options.enabled !== undefined ? !!options.enabled : (targetUser?.enabled !== false);
    const subscriptionEmail = resolveUserSubscriptionEmail(targetUser);
    if (!subscriptionEmail) {
        return {
            subscriptionEmail: '',
            policy: null,
            clientSync: emptyClientSyncResult(),
            deployment: emptyDeploymentResult(),
            partialFailure: false,
        };
    }
    const emailAliases = buildManagedUserEmailAliases(targetUser, subscriptionEmail);
    const extraClients = Array.isArray(targetUser?.extraClients) ? targetUser.extraClients : [];

    const targetServerIds = normalizeStringList(options.targetServerIds);
    const allServers = serverRepo.list();
    const scopedServers = targetServerIds.length > 0
        ? allServers.filter((item: any) => targetServerIds.includes(String(item?.id || '').trim()))
        : allServers;

    const basePolicy = options.policyOverride !== undefined
        ? options.policyOverride
        : policyRepo.get(subscriptionEmail);
    const effectivePolicy = resolveEffectivePolicyForUser(targetUser, basePolicy, deps);
    const scopedPolicy = applyInboundRetryScope(effectivePolicy, options.targetInboundKeys);

    let clientSync = emptyClientSyncResult();
    const shouldResetBeforeDeploy = enabled && options.includeDeploy === true;
    if (options.includeToggle === true) {
        try {
            clientSync = await toggleClients(subscriptionEmail, shouldResetBeforeDeploy ? false : enabled, {
                allServers: scopedServers,
                policy: shouldResetBeforeDeploy ? null : scopedPolicy,
                emailAliases,
                ...(shouldResetBeforeDeploy ? {} : { extraClients }),
            });
        } catch (error: any) {
            clientSync = {
                total: 0,
                updated: 0,
                skipped: 0,
                failed: 1,
                details: [{ status: 'failed', error: error.message || 'client-toggle-failed' }],
            };
        }
    }

    let deployment = emptyDeploymentResult();
    if (options.includeDeploy === true && scopedPolicy) {
        try {
            deployment = await deployClients(subscriptionEmail, scopedPolicy, {
                allServers: scopedServers,
                allowedInboundKeys: scopedPolicy.allowedInboundKeys,
                clientEnabled: enabled,
                emailAliases,
                forceExpiryTime: options.forceExpiryTime,
            });
        } catch (error: any) {
            deployment = {
                total: 0,
                created: 0,
                updated: 0,
                skipped: 0,
                failed: 1,
                details: [{ status: 'failed', error: error.message || 'client-deploy-failed' }],
            };
        }
    }

    if (options.includeToggle === true && shouldResetBeforeDeploy && extraClients.length > 0) {
        try {
            const extraSync = await toggleClients(subscriptionEmail, true, {
                allServers: scopedServers,
                policy: scopedPolicy,
                extraClients,
                onlyExtraClients: true,
            });
            clientSync.total += Number(extraSync?.total || 0);
            clientSync.updated += Number(extraSync?.updated || 0);
            clientSync.skipped += Number(extraSync?.skipped || 0);
            clientSync.failed += Number(extraSync?.failed || 0);
            if (Array.isArray(extraSync?.details) && extraSync.details.length > 0) {
                clientSync.details.push(...extraSync.details);
            }
        } catch (error: any) {
            clientSync.failed += 1;
            clientSync.details.push({ status: 'failed', error: error.message || 'extra-client-toggle-failed' });
        }
    }

    return {
        subscriptionEmail,
        policy: scopedPolicy || null,
        rawPolicy: basePolicy || null,
        clientSync,
        deployment,
        partialFailure: Number(clientSync.failed || 0) > 0 || Number(deployment.failed || 0) > 0,
    };
}

function flattenManagedUserSyncDetails(target: any, subscriptionEmail: string, enabled: boolean, group: any, stage: string) {
    const userId = String(target?.id || '').trim();
    const username = String(target?.username || '').trim();
    const normalizedStage = String(stage || '').trim();
    const details = Array.isArray(group?.details) ? group.details : [];

    return details.map((item: any) => {
        const success = String(item?.status || '').trim().toLowerCase() !== 'failed';
        return {
            success,
            retriable: !success,
            stage: normalizedStage,
            userId,
            username,
            subscriptionEmail: String(subscriptionEmail || '').trim(),
            enabled: Boolean(enabled),
            serverId: String(item?.serverId || '').trim(),
            serverName: String(item?.serverName || '').trim(),
            inboundId: item?.inboundId ?? null,
            inboundRemark: String(item?.inboundRemark || '').trim(),
            protocol: String(item?.protocol || '').trim(),
            msg: String(item?.error || item?.reason || item?.status || 'unknown').trim(),
        };
    });
}

function buildManagedUserSyncJobPayload({
    operation = '',
    target = null,
    subscriptionEmail = '',
    enabled = true,
    clientSync = null,
    deployment = null,
}: any) {
    const results = [
        ...flattenManagedUserSyncDetails(target, subscriptionEmail, enabled, clientSync, 'client_toggle'),
        ...flattenManagedUserSyncDetails(target, subscriptionEmail, enabled, deployment, 'client_deploy'),
    ];
    const summary = {
        total: results.length,
        success: results.filter((item) => item.success).length,
        failed: results.filter((item) => item.success === false).length,
    };

    return {
        action: String(operation || 'managed_sync'),
        output: {
            summary,
            results,
        },
        requestSnapshot: {
            operation: String(operation || 'managed_sync'),
            userId: String(target?.id || '').trim(),
        },
    };
}

async function resyncManagedUserNodes(id: string, payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const target = userRepo.getById(id);

    if (!target) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }
    if (target.role === 'admin') {
        throw createHttpError(400, pickLocalizedText(locale, '管理员账号无法执行节点同步', 'Administrator accounts cannot perform node sync'));
    }

    const operation = String(payload?.operation || '').trim().toLowerCase();
    const enabled = target.enabled !== false;
    const includeToggle = Object.prototype.hasOwnProperty.call(payload || {}, 'includeToggle')
        ? payload.includeToggle === true
        : operation === 'set_enabled';
    const includeDeploy = Object.prototype.hasOwnProperty.call(payload || {}, 'includeDeploy')
        ? payload.includeDeploy === true
        : (
            operation === 'update_expiry'
            || operation === 'provision_subscription'
            || (operation === 'set_enabled' && enabled)
        );

    const sync = await runManagedUserNodeSync(
        target,
        actor,
        {
            enabled,
            includeToggle,
            includeDeploy,
            targetServerIds: payload.targetServerIds,
            targetInboundKeys: payload.targetInboundKeys,
        },
        deps
    );

    return {
        target,
        updated: stripSubscriptionAliasPath(target),
        enabled,
        ...sync,
    };
}

function stripSubscriptionAliasPath(user: any): any {
    if (!user || typeof user !== 'object') return user;
    const next = { ...user };
    delete next.subscriptionAliasPath;
    return next;
}

function listUsers(deps: any = {}) {
    const userRepo = deps.userRepository || userRepository;
    const groupRepo = deps.userGroupRepository || userGroupRepository;
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    const groups = new Map(
        (typeof groupRepo.list === 'function' ? groupRepo.list() : [])
            .map((item: any) => [String(item?.id || '').trim(), item])
    );
    return userRepo.list().map((item: any) => {
        const groupId = String(item?.groupId || '').trim();
        const group: any = groupId ? groups.get(groupId) : null;
        const subscriptionEmail = resolveUserSubscriptionEmail(item);
        const rawPolicy = subscriptionEmail && typeof policyRepo?.get === 'function'
            ? policyRepo.get(subscriptionEmail)
            : null;
        const effectivePolicy = subscriptionEmail
            ? resolveEffectivePolicy(item, rawPolicy, group)
            : null;
        const trafficLimitBytes = Math.max(0, Number(effectivePolicy?.trafficLimitBytes || 0));
        const expiryTime = Math.max(0, Number(effectivePolicy?.expiryTime || 0));
        return stripSubscriptionAliasPath({
            ...item,
            groupId,
            groupName: group?.name || '',
            trafficLimitBytes,
            trafficLimit: trafficLimitBytes,
            expiryTime,
            extraClients: Array.isArray(item?.extraClients) ? item.extraClients : [],
        });
    });
}

function createManagedUser(payload: any = {}, deps: any = {}) {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const groupRepo = deps.userGroupRepository || userGroupRepository;
    const username = String(payload?.username || '').trim();
    const password = String(payload?.password || '');
    const role = payload?.role;
    const email = normalizeEmailInput(payload?.email);
    const subscriptionEmail = Object.prototype.hasOwnProperty.call(payload || {}, 'subscriptionEmail')
        ? normalizeEmailInput(payload?.subscriptionEmail)
        : email;

    if (email && !isValidEmail(email)) {
        throw createHttpError(400, pickLocalizedText(locale, '邮箱格式不正确', 'Invalid email format'));
    }
    if (subscriptionEmail && !isValidEmail(subscriptionEmail)) {
        throw createHttpError(400, pickLocalizedText(locale, '订阅绑定邮箱格式不正确', 'Invalid subscription email format'));
    }
    const groupId = String(payload?.groupId || '').trim();
    if (groupId && !groupRepo.getById(groupId)) {
        throw createHttpError(400, pickLocalizedText(locale, '用户分组不存在', 'User group not found'));
    }

    const passwordCheck = checkAccountPassword(password, locale);
    if (!passwordCheck.valid) {
        throw createHttpError(400, passwordCheck.reason);
    }

    let user: any;
    try {
        user = userRepo.add({
            username,
            password,
            role,
            email,
            subscriptionEmail,
            groupId,
            emailVerified: true,
            enabled: true,
        });
    } catch (error: any) {
        throw createHttpError(400, localizeUserStoreErrorMessage(error?.message, locale));
    }

    return {
        user: stripSubscriptionAliasPath(user),
        audit: {
            targetUser: username,
            role,
            email,
            subscriptionEmail: user.subscriptionEmail || '',
            groupId,
        },
    };
}

async function bulkSetUsersEnabled(payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userIds = Array.isArray(payload?.userIds) ? payload.userIds : [];
    const enabled = !!payload?.enabled;
    const setUserEnabled = deps.setManagedUserEnabled || setManagedUserEnabled;

    if (userIds.length === 0) {
        throw createHttpError(400, pickLocalizedText(locale, '请提供用户 ID 列表', 'Please provide a list of user IDs'));
    }

    const results: any[] = [];
    for (const uid of userIds) {
        try {
            const updated = await setUserEnabled(uid, { enabled }, actor, deps);
            results.push({
                id: uid,
                success: true,
                enabled: updated.enabled,
                target: updated.target,
                subscriptionEmail: updated.subscriptionEmail,
                partialFailure: updated.partialFailure === true,
                clientSync: updated.clientSync,
                deployment: updated.deployment,
            });
        } catch (error: any) {
            results.push({ id: uid, success: false, msg: error.message });
        }
    }

    return {
        enabled,
        total: userIds.length,
        successCount: results.filter((item) => item.success).length,
        partialFailureCount: results.filter((item) => item.partialFailure === true).length,
        results,
    };
}

function buildUsersCsv(deps: any = {}): string {
    const users = listUsers(deps);
    const header = 'ID,用户名,邮箱,订阅邮箱,用户分组,角色,状态,邮箱已验证,创建时间,最后登录';
    const rows = users.map((user: any) => [
        buildCsvCell(user.id || ''),
        buildCsvCell(user.username),
        buildCsvCell(user.email),
        buildCsvCell(user.subscriptionEmail),
        buildCsvCell(user.groupName || user.groupId || ''),
        buildCsvCell(user.role || ''),
        user.enabled ? '启用' : '停用',
        user.emailVerified ? '是' : '否',
        buildCsvCell(user.createdAt || ''),
        buildCsvCell(user.lastLoginAt || ''),
    ].join(','));

    return '\uFEFF' + [header, ...rows].join('\n');
}

async function updateManagedUser(id: string, payload: any = {}, actorOrDeps: any = 'admin', deps: any = {}): Promise<any> {
    const resolved = resolveUpdateManagedUserArgs(actorOrDeps, deps);
    const actor = resolved.actor;
    const runtimeDeps = resolved.deps;
    const locale = normalizeAppLocale(runtimeDeps?.locale, 'zh-CN');
    const userRepo = runtimeDeps.userRepository || userRepository;
    const serverRepo = runtimeDeps.serverRepository || serverRepository;
    const policyRepo = runtimeDeps.userPolicyRepository || userPolicyRepository;
    const tokenRepo = runtimeDeps.subscriptionTokenRepository || subscriptionTokenRepository;
    const groupRepo = runtimeDeps.userGroupRepository || userGroupRepository;
    const target = userRepo.getById(id);

    if (!target) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }
    assertOperatorCanManageTargetUser(target, runtimeDeps, locale, payload?.role);

    const nextData: any = {};
    const currentUsername = String(target.username || '').trim();
    const currentEmail = normalizeEmailInput(target.email);
    const currentSubscriptionEmail = resolveUserSubscriptionEmail(target);

    if (Object.prototype.hasOwnProperty.call(payload || {}, 'username')) {
        const username = String(payload?.username || '').trim();
        if (!username) {
            throw createHttpError(400, pickLocalizedText(locale, '用户名不能为空', 'Username is required'));
        }
        const existing = userRepo.getByUsername(username);
        if (existing && existing.id !== id) {
            throw createHttpError(400, pickLocalizedText(locale, `用户名 "${username}" 已存在`, `Username "${username}" already exists`));
        }
        nextData.username = username;
    }

    if (Object.prototype.hasOwnProperty.call(payload || {}, 'email')) {
        const email = normalizeEmailInput(payload?.email);
        if (email && !isValidEmail(email)) {
            throw createHttpError(400, pickLocalizedText(locale, '邮箱格式不正确', 'Invalid email format'));
        }
        const existing = email ? userRepo.getByEmail(email) : null;
        if (existing && existing.id !== id) {
            throw createHttpError(400, pickLocalizedText(locale, `邮箱 "${email}" 已被注册`, `Email "${email}" is already registered`));
        }
        nextData.email = email;
    }

    if (Object.prototype.hasOwnProperty.call(payload || {}, 'role')) {
        const role = normalizeManagedRole(payload?.role);
        if (!role) {
            throw createHttpError(400, pickLocalizedText(locale, `无效角色: ${payload?.role}`, `Invalid role: ${payload?.role}`));
        }
        nextData.role = role;
    }

    if (Object.prototype.hasOwnProperty.call(payload || {}, 'groupId')) {
        const groupId = String(payload?.groupId || '').trim();
        if (groupId) {
            const group = groupRepo.getById(groupId);
            if (!group) {
                throw createHttpError(400, pickLocalizedText(locale, '用户分组不存在', 'User group not found'));
            }
        }
        nextData.groupId = groupId;
    }

    const password = String(payload?.password || '');
    if (password) {
        const passwordCheck = checkAccountPassword(password, locale);
        if (!passwordCheck.valid) {
            throw createHttpError(400, passwordCheck.reason);
        }
        nextData.password = password;
    }

    let nextSubscriptionEmail = currentSubscriptionEmail;
    if (Object.prototype.hasOwnProperty.call(payload || {}, 'subscriptionEmail')) {
        nextSubscriptionEmail = normalizeEmailInput(payload?.subscriptionEmail);
        if (nextSubscriptionEmail && !isValidEmail(nextSubscriptionEmail)) {
            throw createHttpError(400, pickLocalizedText(locale, '订阅绑定邮箱格式不正确', 'Invalid subscription email format'));
        }
        nextData.subscriptionEmail = nextSubscriptionEmail;
    } else if (shouldFollowLoginEmail(target, payload)) {
        nextSubscriptionEmail = Object.prototype.hasOwnProperty.call(nextData, 'email')
            ? nextData.email
            : currentEmail;
        nextData.subscriptionEmail = nextSubscriptionEmail;
    }

    if (Object.prototype.hasOwnProperty.call(nextData, 'subscriptionEmail')) {
        const existing = nextSubscriptionEmail
            ? userRepo.getBySubscriptionEmail(nextSubscriptionEmail)
            : null;
        if (existing && existing.id !== id) {
            throw createHttpError(
                400,
                pickLocalizedText(
                    locale,
                    `订阅绑定邮箱 "${nextSubscriptionEmail}" 已被其他账号占用`,
                    `Subscription email "${nextSubscriptionEmail}" is already bound to another account`
                )
            );
        }
    }

    const migrationNeeded = currentSubscriptionEmail
        && nextSubscriptionEmail
        && nextSubscriptionEmail !== currentSubscriptionEmail;
    const allServers = serverRepo.list();
    let subscriptionMigration: any = {
        fromEmail: currentSubscriptionEmail,
        toEmail: nextSubscriptionEmail,
        total: 0,
        updated: 0,
        failed: 0,
        rolledBack: 0,
        rollbackFailed: 0,
        details: [],
    };
    let policyMigration: any = {
        moved: false,
        fromEmail: currentSubscriptionEmail,
        toEmail: nextSubscriptionEmail,
        policy: null,
    };
    let tokenMigration: any = {
        moved: 0,
        fromEmail: currentSubscriptionEmail,
        toEmail: nextSubscriptionEmail,
        tokenIds: [],
        publicTokenIds: [],
    };

    if (migrationNeeded) {
        subscriptionMigration = await migrateManagedSubscriptionEmail(
            currentSubscriptionEmail,
            nextSubscriptionEmail,
            { allServers },
            runtimeDeps
        );
        if (Number(subscriptionMigration.failed || 0) > 0 || Number(subscriptionMigration.rollbackFailed || 0) > 0) {
            throw buildSafeSubscriptionMigrationError(subscriptionMigration, locale);
        }

        try {
            policyMigration = policyRepo.reassignEmail(currentSubscriptionEmail, nextSubscriptionEmail, actor);
        } catch (error: any) {
            await rollbackSubscriptionEmailTransition({
                fromEmail: currentSubscriptionEmail,
                toEmail: nextSubscriptionEmail,
                actor,
                allServers,
                subscriptionMigration,
            }, runtimeDeps);
            throw createHttpError(
                409,
                error.message || pickLocalizedText(locale, '订阅策略迁移失败', 'Failed to migrate subscription policy')
            );
        }

        try {
            tokenMigration = tokenRepo.reassignEmail(currentSubscriptionEmail, nextSubscriptionEmail);
        } catch (error: any) {
            const rollback = await rollbackSubscriptionEmailTransition({
                fromEmail: currentSubscriptionEmail,
                toEmail: nextSubscriptionEmail,
                actor,
                allServers,
                subscriptionMigration,
                policyMigration,
            }, runtimeDeps);
            const suffix = rollback.ok
                ? ''
                : pickLocalizedText(
                    locale,
                    `；回滚异常: ${rollback.issues.join('；')}`,
                    `; rollback errors: ${rollback.issues.join('; ')}`
                );
            throw createHttpError(
                500,
                `${error.message || pickLocalizedText(locale, '订阅令牌迁移失败', 'Failed to migrate subscription tokens')}${suffix}`
            );
        }
    }

    let user: any;
    try {
        user = userRepo.update(id, nextData);
    } catch (error: any) {
        const localizedError = localizeUserStoreErrorMessage(error?.message, locale);
        if (migrationNeeded) {
            const rollback = await rollbackSubscriptionEmailTransition({
                fromEmail: currentSubscriptionEmail,
                toEmail: nextSubscriptionEmail,
                actor,
                allServers,
                subscriptionMigration,
                policyMigration,
                tokenMigration,
            }, runtimeDeps);
            const suffix = rollback.ok
                ? ''
                : pickLocalizedText(
                    locale,
                    `；回滚异常: ${rollback.issues.join('；')}`,
                    `; rollback errors: ${rollback.issues.join('; ')}`
                );
            throw createHttpError(
                400,
                `${localizedError || pickLocalizedText(locale, '更新用户失败', 'Failed to update user')}${suffix}`
            );
        }
        throw createHttpError(400, localizedError || pickLocalizedText(locale, '更新用户失败', 'Failed to update user'));
    }

    if (!user) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }

    let groupSync = null;
    if (Object.prototype.hasOwnProperty.call(nextData, 'groupId') && target.role !== 'admin') {
        try {
            groupSync = await runManagedUserNodeSync(user, actor, {
                enabled: user.enabled !== false,
                includeToggle: true,
                includeDeploy: user.enabled !== false,
            }, runtimeDeps);
        } catch (error: any) {
            groupSync = {
                subscriptionEmail: resolveUserSubscriptionEmail(user),
                partialFailure: true,
                clientSync: emptyClientSyncResult(),
                deployment: {
                    ...emptyDeploymentResult(),
                    failed: 1,
                    details: [{ status: 'failed', error: error.message || 'group-assignment-sync-failed' }],
                },
            };
        }
    }

    return {
        target: {
            id,
            username: currentUsername,
            email: currentEmail,
            subscriptionEmail: currentSubscriptionEmail,
        },
        user: stripSubscriptionAliasPath(user),
        subscriptionMigration,
        policyMigration,
        tokenMigration,
        groupSync,
    };
}

async function updateUserSubscriptionBinding(id: string, payload: any = {}, actorOrDeps: any = 'admin', deps: any = {}): Promise<any> {
    if (!Object.prototype.hasOwnProperty.call(payload || {}, 'subscriptionEmail')) {
        throw createHttpError(400, 'subscriptionEmail is required');
    }

    const result = await updateManagedUser(id, {
        subscriptionEmail: payload.subscriptionEmail,
    }, actorOrDeps, deps);

    return {
        target: result.target,
        updated: result.user,
        subscriptionMigration: result.subscriptionMigration,
    };
}

async function setManagedUserEnabled(id: string, payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const ensurePersistentToken = deps.ensurePersistentSubscriptionToken || ensurePersistentSubscriptionToken;
    const target = userRepo.getById(id);

    if (!target) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }
    if (target.role === 'admin') {
        throw createHttpError(400, pickLocalizedText(locale, '管理员账号无法停用', 'Administrator accounts cannot be disabled'));
    }
    assertOperatorCanManageTargetUser(target, deps, locale);

    const enabled = !!payload?.enabled;
    const updated = userRepo.setEnabled(id, enabled);
    const syncTarget = updated && typeof updated === 'object'
        ? { ...target, ...updated, enabled }
        : { ...target, enabled };
    const sync = await runManagedUserNodeSync(syncTarget, actor, {
        enabled,
        includeToggle: true,
        includeDeploy: enabled,
    }, deps);

    if (sync.subscriptionEmail) {
        try {
            lifecycleStateStore.clearAutoSuspension(sync.subscriptionEmail);
        } catch {
            // best-effort
        }
    }

    if (enabled && sync.subscriptionEmail && sync.policy) {
        try {
            ensurePersistentToken(sync.subscriptionEmail, actor);
        } catch {
            // best-effort
        }
    }

    return {
        target,
        updated,
        enabled,
        subscriptionEmail: sync.subscriptionEmail,
        clientSync: sync.clientSync,
        deployment: sync.deployment,
        partialFailure: sync.partialFailure,
    };
}

async function updateManagedUserExpiry(id: string, payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    const target = userRepo.getById(id);

    if (!target) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }
    assertOperatorCanManageTargetUser(target, deps, locale);

    const subscriptionEmail = resolveUserSubscriptionEmail(target);
    if (!subscriptionEmail) {
        throw createHttpError(400, pickLocalizedText(locale, '该用户无订阅邮箱', 'User has no subscription email'));
    }

    const expiryTime = normalizeExpiryTime(payload?.expiryTime);
    const currentPolicy = policyRepo.get(subscriptionEmail);
    const nextPolicy = policyRepo.upsert(
        subscriptionEmail,
        {
            ...currentPolicy,
            expiryTime,
            overrideFields: Array.from(new Set([
                ...normalizeStringList(currentPolicy.overrideFields),
                'expiryTime',
            ])),
        },
        actor
    );
    const sync = await runManagedUserNodeSync(target, actor, {
        enabled: target.enabled !== false,
        includeToggle: false,
        includeDeploy: true,
        policyOverride: nextPolicy,
        forceExpiryTime: expiryTime,
    }, deps);

    return {
        target,
        subscriptionEmail,
        expiryTime,
        deployment: sync.deployment,
    };
}

async function updateManagedUserPolicyByEmail(email: string, payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    const serverRepo = deps.serverRepository || serverRepository;
    const toggleClients = deps.autoSetManagedClientsEnabled || autoSetManagedClientsEnabled;
    const deployClients = deps.autoDeployClients || autoDeployClients;

    const requestedEmail = normalizeEmailInput(email);
    if (!requestedEmail) {
        throw createHttpError(400, pickLocalizedText(locale, '订阅邮箱不能为空', 'Subscription email is required'));
    }

    const target = userRepo.getBySubscriptionEmail(requestedEmail) || userRepo.getByEmail(requestedEmail) || null;
    assertOperatorCanManageTargetUser(target, deps, locale);
    const subscriptionEmail = normalizeEmailInput(target?.subscriptionEmail || target?.email || requestedEmail);
    const emailAliases = buildManagedUserEmailAliases(target, subscriptionEmail);
    const currentPolicy = policyRepo.get(subscriptionEmail);
    const hasAllowedInboundKeys = Object.prototype.hasOwnProperty.call(payload || {}, 'allowedInboundKeys');
    const nextPolicy = policyRepo.upsert(
        subscriptionEmail,
        {
            ...currentPolicy,
            ...payload,
            allowedInboundKeys: hasAllowedInboundKeys
                ? normalizeStringList(payload.allowedInboundKeys)
                : normalizeStringList(currentPolicy.allowedInboundKeys),
        },
        actor
    );

    if (requestedEmail !== subscriptionEmail) {
        try {
            policyRepo.remove(requestedEmail);
        } catch {
            // best-effort cleanup for legacy email-keyed policy records
        }
    }

    if (!target || target.role === 'admin') {
        return {
            requestedEmail,
            subscriptionEmail,
            target,
            policy: nextPolicy,
            effectivePolicy: target ? resolveEffectivePolicyForUser(target, nextPolicy, deps) : sanitizePolicy(nextPolicy),
            clientSync: emptyClientSyncResult(),
            deployment: emptyDeploymentResult(),
            partialFailure: false,
        };
    }

    const allServers = serverRepo.list();
    let clientSync = emptyClientSyncResult();
    let deployment = emptyDeploymentResult();

    try {
        clientSync = await toggleClients(subscriptionEmail, false, { allServers, emailAliases }, deps);
    } catch (error: any) {
        clientSync = {
            total: 0,
            updated: 0,
            skipped: 0,
            failed: 1,
            details: [{ status: 'failed', error: error.message || 'client-toggle-failed' }],
        };
    }

    const effectivePolicy = resolveEffectivePolicyForUser(target, nextPolicy, deps);

    if (target.enabled !== false && effectivePolicy.serverScopeMode !== 'none' && effectivePolicy.protocolScopeMode !== 'none') {
        try {
            deployment = await deployClients(subscriptionEmail, effectivePolicy, {
                allServers,
                allowedInboundKeys: effectivePolicy.allowedInboundKeys,
                clientEnabled: true,
                emailAliases,
            }, deps);
        } catch (error: any) {
            deployment = {
                total: 0,
                created: 0,
                updated: 0,
                skipped: 0,
                failed: 1,
                details: [{ status: 'failed', error: error.message || 'client-deploy-failed' }],
            };
        }
    }

    return {
        requestedEmail,
        subscriptionEmail,
        target,
        policy: nextPolicy,
        effectivePolicy,
        clientSync,
        deployment,
        partialFailure: Number(clientSync.failed || 0) > 0 || Number(deployment.failed || 0) > 0,
    };
}

async function provisionManagedUserSubscription(id: string, payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const provisionSubscription = deps.provisionSubscriptionForUser || provisionSubscriptionForUser;
    const target = userRepo.getById(id);
    if (!target) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }
    if (target.role === 'admin') {
        throw createHttpError(400, pickLocalizedText(locale, '管理员账号无需开通订阅', 'Administrator accounts do not require subscription provisioning'));
    }
    assertOperatorCanManageTargetUser(target, deps, locale);

    const requestedEmail = Object.prototype.hasOwnProperty.call(payload || {}, 'subscriptionEmail')
        ? payload?.subscriptionEmail
        : (target.subscriptionEmail || target.email);
    const subscriptionEmail = normalizeEmailInput(requestedEmail);
    if (!subscriptionEmail) {
        throw createHttpError(
            400,
            pickLocalizedText(
                locale,
                '订阅绑定邮箱不能为空，请先为该用户设置邮箱',
                'Subscription email is required; set an email address for this user first'
            )
        );
    }
    if (!isValidEmail(subscriptionEmail)) {
        throw createHttpError(400, pickLocalizedText(locale, '订阅绑定邮箱格式不正确', 'Invalid subscription email format'));
    }

    const result = await provisionSubscription(
        target,
        {
            ...payload,
            subscriptionEmail,
        },
        actor,
        {
            userRepository: userRepo,
        }
    );

    return {
        target,
        ...result,
    };
}

function adminResetUserPassword(id: string, payload: any = {}, deps: any = {}) {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const newPassword = String(payload?.newPassword || '');
    if (!newPassword) {
        throw createHttpError(400, pickLocalizedText(locale, '新密码不能为空', 'New password is required'));
    }

    const passwordCheck = checkAccountPassword(newPassword, locale);
    if (!passwordCheck.valid) {
        throw createHttpError(400, passwordCheck.reason);
    }

    const target = userRepo.getById(id);
    if (!target) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }
    assertOperatorCanManageTargetUser(target, deps, locale);

    userRepo.update(id, { password: newPassword });
    userRepo.clearPasswordResetCode(id);
    return { target };
}

async function deleteManagedUser(id: string, deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    const tokenRepo = deps.subscriptionTokenRepository || subscriptionTokenRepository;
    const serverRepo = deps.serverRepository || serverRepository;
    const removeClients = deps.autoRemoveClients || autoRemoveClients;
    const targetUser = userRepo.getById(id);

    if (!targetUser) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }
    if (targetUser.role === 'admin') {
        throw createHttpError(400, pickLocalizedText(locale, '管理员账号不支持在此处删除', 'Administrator accounts cannot be deleted here'));
    }
    assertOperatorCanManageTargetUser(targetUser, deps, locale);

    const cleanupEmails = Array.from(new Set([
        normalizeEmailInput(targetUser.email),
        resolveUserSubscriptionEmail(targetUser),
    ].filter(Boolean)));
    const extraClients = Array.isArray(targetUser?.extraClients) ? targetUser.extraClients : [];

    const allServers = serverRepo.list();
    let preCleaned = false;
    let clientCleanup: any = { total: 0, removed: 0, failed: 0, failedServerIds: [] as string[] };
    let cleanupError = '';

    const runRemoteCleanup = async () => {
        const failedServerIds = new Set<string>();
        const cleanupDetails: any[] = [];
        const cleanupTargets = cleanupEmails.length > 0
            ? cleanupEmails.map((email, index) => ({
                email,
                extraClients: index === 0 ? extraClients : [],
            }))
            : (extraClients.length > 0 ? [{ email: '', extraClients }] : []);

        for (const target of cleanupTargets) {
            const { email } = target;
            try {
                const removal = await removeClients(email, {
                    allServers,
                    ...(target.extraClients.length > 0 ? { extraClients: target.extraClients } : {}),
                });
                clientCleanup.total += Number(removal?.total || 0);
                clientCleanup.removed += Number(removal?.removed || 0);
                clientCleanup.failed += Number(removal?.failed || 0);
                const details = Array.isArray(removal?.details) ? removal.details : [];
                details.forEach((detail: any) => {
                    cleanupDetails.push({ email, ...detail });
                    if (detail?.status === 'failed' && detail?.serverId) {
                        failedServerIds.add(String(detail.serverId));
                    }
                });
                if (Number(removal?.failed || 0) > 0) {
                    cleanupError = pickLocalizedText(
                        locale,
                        '部分面板不可达或客户端删除失败，部分客户端可能残留，请手动检查',
                        'Some panels were unreachable or client removal failed; residual clients may remain, please check manually'
                    );
                }
            } catch (error: any) {
                cleanupError = error.message || 'cleanup-failed';
                clientCleanup.failed += 1;
                allServers.forEach((srv: any) => {
                    if (srv?.id) failedServerIds.add(String(srv.id));
                });
                cleanupDetails.push({
                    email,
                    status: 'failed',
                    reason: error.message || 'cleanup-failed',
                });
            }
        }
        clientCleanup.failedServerIds = Array.from(failedServerIds);
        return cleanupDetails;
    };

    let cleanupDetails: any[] = [];
    if (deps.force === false && (cleanupEmails.length > 0 || extraClients.length > 0) && allServers.length > 0) {
        preCleaned = true;
        cleanupDetails = await runRemoteCleanup();
        if (clientCleanup.failed > 0) {
            throw createHttpError(
                409,
                cleanupError || pickLocalizedText(
                    locale,
                    '部分面板客户端清理失败，请先恢复节点连通性或开启强制删除',
                    'Panel client cleanup failed on some nodes; restore connectivity or enable force delete'
                )
            );
        }
    }

    const ok = userRepo.remove(id);
    if (!ok) {
        throw createHttpError(404, pickLocalizedText(locale, '用户不存在', 'User not found'));
    }

    let revokedTokenCount = 0;
    const removedPolicyEmails: string[] = [];
    const lifecycleStore = deps.lifecycleStateStore || lifecycleStateStore;
    for (const email of cleanupEmails) {
        try {
            revokedTokenCount += tokenRepo.revokeAllByEmail(email, 'user-deleted');
            const removed = policyRepo.remove(email);
            if (removed) removedPolicyEmails.push(email);
            lifecycleStore?.removeUserState?.(email);
        } catch (error: any) {
            cleanupError = error.message || 'cleanup-failed';
        }
    }

    if (!preCleaned) {
        cleanupDetails = await runRemoteCleanup();
    }

    let compensatingJobId = '';
    if (clientCleanup.failed > 0 && cleanupEmails.length > 0) {
        try {
            const jobRecorder = deps.jobRepository || jobStore;
            const summaryTotal = clientCleanup.total || cleanupDetails.length || allServers.length;
            const jobEntry = jobRecorder?.appendBatch?.({
                type: 'user_sync',
                action: 'delete_user_cleanup',
                target: 'clients',
                actor: String(deps.actor || 'system'),
                strategy: 'compensating',
                total: summaryTotal,
                successCount: clientCleanup.removed,
                failedCount: clientCleanup.failed,
                failedServerIds: clientCleanup.failedServerIds,
                retryable: clientCleanup.failedServerIds.length > 0,
                retryPayload: {
                    emails: cleanupEmails,
                    serverIds: clientCleanup.failedServerIds,
                },
                results: cleanupDetails,
                output: {
                    summary: {
                        total: summaryTotal,
                        success: clientCleanup.removed,
                        failed: clientCleanup.failed,
                    },
                    results: cleanupDetails,
                },
                requestSnapshot: {
                    operation: 'delete_user_cleanup',
                    emails: cleanupEmails,
                    serverIds: clientCleanup.failedServerIds,
                },
            });
            compensatingJobId = String(jobEntry?.id || '');
        } catch {
            // Best-effort compensating job recording
        }
    }

    return {
        targetUser,
        cleanupEmails,
        revokedTokenCount,
        removedPolicyEmails,
        cleanupError,
        clientCleanup,
        compensatingJobId: compensatingJobId || undefined,
    };
}

function summarizeGroupMembers(groupId: string = '', deps: any = {}) {
    const userRepo = deps.userRepository || userRepository;
    const normalizedGroupId = String(groupId || '').trim();
    return (Array.isArray(userRepo.list()) ? userRepo.list() : [])
        .filter((item: any) => item?.role !== 'admin' && String(item?.groupId || '').trim() === normalizedGroupId);
}

function normalizeUserIdList(input: any = []): string[] {
    return normalizeStringList(input);
}

function listUserGroups(deps: any = {}) {
    const groupRepo = deps.userGroupRepository || userGroupRepository;
    const userRepo = deps.userRepository || userRepository;
    const users = Array.isArray(userRepo.list()) ? userRepo.list() : [];
    return groupRepo.list().map((group: any) => {
        const members = users
            .filter((user: any) => user?.role !== 'admin' && String(user?.groupId || '').trim() === group.id)
            .map((user: any) => ({
                id: user.id,
                username: user.username,
                email: user.email || '',
                subscriptionEmail: user.subscriptionEmail || '',
                enabled: user.enabled !== false,
            }));
        return {
            ...group,
            memberCount: members.length,
            memberIds: members.map((item: any) => item.id),
            members,
        };
    });
}

function buildPolicyForGroupAssignment(currentPolicy: any = {}) {
    if (currentPolicy?.updatedAt) {
        return {
            ...currentPolicy,
            inheritGroup: true,
            overrideFields: [],
        };
    }
    return {
        ...currentPolicy,
        allowedServerIds: [],
        blockedServerIds: [],
        allowedProtocols: [],
        allowedInboundKeys: [],
        blockedInboundKeys: [],
        serverScopeMode: 'none',
        protocolScopeMode: 'none',
        expiryTime: 0,
        limitIp: 0,
        trafficLimitBytes: 0,
        trafficResetCycle: 'none',
        ipLimitPolicy: 'first-wins',
        inheritGroup: true,
        overrideFields: [],
    };
}

function setUserGroupPolicyInheritance(targetUser: any, inheritGroup: boolean, actor: string = 'admin', deps: any = {}) {
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    if (!policyRepo || typeof policyRepo.get !== 'function' || typeof policyRepo.upsert !== 'function') return null;
    const subscriptionEmail = resolveUserSubscriptionEmail(targetUser);
    if (!subscriptionEmail) return null;
    const currentPolicy = policyRepo.get(subscriptionEmail);
    const payload = inheritGroup
        ? buildPolicyForGroupAssignment(currentPolicy)
        : {
            ...currentPolicy,
            inheritGroup: false,
        };
    return policyRepo.upsert(subscriptionEmail, payload, actor);
}

function applyUserGroupMembership(groupId: string = '', memberUserIds: any = null, actor: string = 'admin', deps: any = {}) {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    if (!Array.isArray(memberUserIds)) {
        return {
            requested: false,
            memberIds: [],
            assignedUsers: [],
            removedUsers: [],
            changedUsers: [],
        };
    }

    const normalizedGroupId = String(groupId || '').trim();
    const desiredIds = normalizeUserIdList(memberUserIds);
    const users = (Array.isArray(userRepo.list()) ? userRepo.list() : [])
        .filter((item: any) => item?.role !== 'admin');
    const userById = new Map(users.map((item: any) => [String(item?.id || '').trim(), item]));
    const invalidIds = desiredIds.filter((id: string) => !userById.has(id));
    if (invalidIds.length > 0) {
        throw createHttpError(
            400,
            pickLocalizedText(
                locale,
                `用户不存在或不能加入分组: ${invalidIds.join(', ')}`,
                `Users not found or cannot join group: ${invalidIds.join(', ')}`
            )
        );
    }

    const desiredSet = new Set(desiredIds);
    const assignedUsers: any[] = [];
    const removedUsers: any[] = [];
    const changedUsers: any[] = [];

    users.forEach((user: any) => {
        const userId = String(user?.id || '').trim();
        const currentGroupId = String(user?.groupId || '').trim();
        const shouldBeMember = desiredSet.has(userId);
        if (shouldBeMember) {
            const isNewMember = currentGroupId !== normalizedGroupId;
            const updated = isNewMember
                ? (userRepo.update(userId, { groupId: normalizedGroupId }) || { ...user, groupId: normalizedGroupId })
                : user;
            if (isNewMember) {
                setUserGroupPolicyInheritance(updated, true, actor, deps);
                changedUsers.push(updated);
            }
            assignedUsers.push(updated);
            return;
        }

        if (currentGroupId === normalizedGroupId) {
            const updated = userRepo.update(userId, { groupId: '' }) || { ...user, groupId: '' };
            setUserGroupPolicyInheritance(updated, false, actor, deps);
            removedUsers.push(updated);
            changedUsers.push(updated);
        }
    });

    return {
        requested: true,
        memberIds: desiredIds,
        assignedUsers,
        removedUsers,
        changedUsers,
    };
}

function createEmptyGroupSyncResult(group: any = null) {
    return {
        group,
        totalUsers: 0,
        syncedUsers: 0,
        failedUsers: 0,
        clientSync: emptyClientSyncResult(),
        deployment: emptyDeploymentResult(),
        details: [] as any[],
    };
}

function addSyncGroupTotals(target: any, source: any) {
    target.totalUsers += Number(source?.totalUsers || 0);
    target.syncedUsers += Number(source?.syncedUsers || 0);
    target.failedUsers += Number(source?.failedUsers || 0);
    target.clientSync.total += Number(source?.clientSync?.total || 0);
    target.clientSync.updated += Number(source?.clientSync?.updated || 0);
    target.clientSync.skipped += Number(source?.clientSync?.skipped || 0);
    target.clientSync.failed += Number(source?.clientSync?.failed || 0);
    target.deployment.total += Number(source?.deployment?.total || 0);
    target.deployment.created += Number(source?.deployment?.created || 0);
    target.deployment.updated += Number(source?.deployment?.updated || 0);
    target.deployment.skipped += Number(source?.deployment?.skipped || 0);
    target.deployment.failed += Number(source?.deployment?.failed || 0);
    target.details.push(...(Array.isArray(source?.details) ? source.details : []));
}

async function syncManagedUsersWithEffectivePolicies(members: any[] = [], actor: string = 'admin', deps: any = {}, detailDefaults: any = {}): Promise<any> {
    const result = createEmptyGroupSyncResult(null);

    for (const member of (Array.isArray(members) ? members : [])) {
        result.totalUsers += 1;
        const subscriptionEmail = resolveUserSubscriptionEmail(member);
        if (!subscriptionEmail) {
            result.details.push({
                userId: member.id,
                username: member.username,
                status: 'skipped',
                reason: 'missing-subscription-email',
                ...detailDefaults,
            });
            continue;
        }

        try {
            const sync = await runManagedUserNodeSync(member, actor, {
                enabled: member.enabled !== false,
                includeToggle: true,
                includeDeploy: member.enabled !== false,
            }, deps);
            result.clientSync.total += Number(sync.clientSync?.total || 0);
            result.clientSync.updated += Number(sync.clientSync?.updated || 0);
            result.clientSync.skipped += Number(sync.clientSync?.skipped || 0);
            result.clientSync.failed += Number(sync.clientSync?.failed || 0);
            result.deployment.total += Number(sync.deployment?.total || 0);
            result.deployment.created += Number(sync.deployment?.created || 0);
            result.deployment.updated += Number(sync.deployment?.updated || 0);
            result.deployment.skipped += Number(sync.deployment?.skipped || 0);
            result.deployment.failed += Number(sync.deployment?.failed || 0);
            if (sync.partialFailure) {
                result.failedUsers += 1;
            } else {
                result.syncedUsers += 1;
            }
            result.details.push({
                userId: member.id,
                username: member.username,
                subscriptionEmail,
                status: sync.partialFailure ? 'partial_failure' : 'synced',
                clientSync: sync.clientSync,
                deployment: sync.deployment,
                ...detailDefaults,
            });
        } catch (error: any) {
            result.failedUsers += 1;
            result.details.push({
                userId: member.id,
                username: member.username,
                subscriptionEmail,
                status: 'failed',
                error: error.message || 'group-member-sync-failed',
                ...detailDefaults,
            });
        }
    }

    return result;
}

async function createUserGroup(payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const groupRepo = deps.userGroupRepository || userGroupRepository;
    const created = groupRepo.add(payload, actor);
    const membership = applyUserGroupMembership(created.id, payload.memberUserIds, actor, deps);
    const sync = membership.requested
        ? {
            ...(await syncUserGroupMembers(created.id, actor, deps)),
            membership,
        }
        : createEmptyGroupSyncResult(created);
    return {
        group: created,
        membership,
        sync,
    };
}

async function syncUserGroupMembers(groupId: string = '', actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const groupRepo = deps.userGroupRepository || userGroupRepository;
    const group = groupRepo.getById(groupId);
    if (!group) {
        throw createHttpError(404, pickLocalizedText(locale, '用户分组不存在', 'User group not found'));
    }

    const members = summarizeGroupMembers(group.id, deps);
    const result = await syncManagedUsersWithEffectivePolicies(members, actor, deps, { membership: 'member' });
    result.group = group;

    return result;
}

async function updateUserGroup(id: string, payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const groupRepo = deps.userGroupRepository || userGroupRepository;
    const updated = groupRepo.update(id, payload, actor);
    if (!updated) {
        throw createHttpError(404, pickLocalizedText(locale, '用户分组不存在', 'User group not found'));
    }
    const membership = applyUserGroupMembership(updated.id, payload.memberUserIds, actor, deps);
    const sync = createEmptyGroupSyncResult(updated);
    const memberSync = await syncUserGroupMembers(updated.id, actor, deps);
    addSyncGroupTotals(sync, memberSync);
    if (membership.removedUsers.length > 0) {
        const removedSync = await syncManagedUsersWithEffectivePolicies(
            membership.removedUsers,
            actor,
            deps,
            { membership: 'removed' }
        );
        addSyncGroupTotals(sync, removedSync);
    }
    (sync as any).membership = membership;
    return {
        group: updated,
        membership,
        sync,
    };
}

async function deleteUserGroup(id: string, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const groupRepo = deps.userGroupRepository || userGroupRepository;
    const userRepo = deps.userRepository || userRepository;
    const group = groupRepo.getById(id);
    if (!group) {
        throw createHttpError(404, pickLocalizedText(locale, '用户分组不存在', 'User group not found'));
    }

    const members = summarizeGroupMembers(group.id, deps);
    members.forEach((member: any) => {
        userRepo.update(member.id, { groupId: '' });
        setUserGroupPolicyInheritance(member, false, actor, deps);
    });
    groupRepo.remove(group.id);

    const sync: any = {
        group,
        totalUsers: members.length,
        syncedUsers: 0,
        failedUsers: 0,
        details: [],
    };
    for (const member of members) {
        const updatedMember = userRepo.getById(member.id) || { ...member, groupId: '' };
        try {
            const result = await runManagedUserNodeSync(updatedMember, actor, {
                enabled: updatedMember.enabled !== false,
                includeToggle: true,
                includeDeploy: updatedMember.enabled !== false,
            }, deps);
            if (result.partialFailure) sync.failedUsers += 1;
            else sync.syncedUsers += 1;
            sync.details.push({
                userId: updatedMember.id,
                username: updatedMember.username,
                subscriptionEmail: result.subscriptionEmail,
                status: result.partialFailure ? 'partial_failure' : 'synced',
                clientSync: result.clientSync,
                deployment: result.deployment,
            });
        } catch (error: any) {
            sync.failedUsers += 1;
            sync.details.push({
                userId: updatedMember.id,
                username: updatedMember.username,
                status: 'failed',
                error: error.message || 'group-delete-sync-failed',
            });
        }
    }

    return {
        group,
        sync,
    };
}

async function bulkUpdateUsers(payload: any = {}, actor: string = 'admin', deps: any = {}): Promise<any> {
    const locale = normalizeAppLocale(deps?.locale, 'zh-CN');
    const userRepo = deps.userRepository || userRepository;
    const policyRepo = deps.userPolicyRepository || userPolicyRepository;
    const groupRepo = deps.userGroupRepository || userGroupRepository;

    const userIds = Array.from(
        new Set(
            (Array.isArray(payload?.userIds) ? payload.userIds : [])
                .map((id: any) => String(id || '').trim())
                .filter(Boolean)
        )
    );
    if (userIds.length === 0) {
        throw createHttpError(400, pickLocalizedText(locale, '请选择至少一个用户', 'Select at least one user'));
    }

    const hasGroupUpdate = payload?.groupId !== undefined;
    const nextGroupId = hasGroupUpdate ? String(payload.groupId || '').trim() : '';
    if (hasGroupUpdate && nextGroupId) {
        const grp = groupRepo.getById(nextGroupId);
        if (!grp) {
            throw createHttpError(404, pickLocalizedText(locale, '目标用户分组不存在', 'Target user group not found'));
        }
    }

    const hasExpiryTime = payload?.expiryTime !== undefined && payload?.expiryTime !== null && payload?.expiryTime !== '';
    const hasExpiryDays = payload?.expiryDays !== undefined && payload?.expiryDays !== null && payload?.expiryDays !== '';
    const hasTrafficLimit = payload?.trafficLimitBytes !== undefined && payload?.trafficLimitBytes !== null && payload?.trafficLimitBytes !== '';
    const syncPanels = payload?.syncPanels !== false;

    const appliedFields: string[] = [];
    if (hasGroupUpdate) appliedFields.push('groupId');
    if (hasExpiryTime || hasExpiryDays) appliedFields.push('expiryTime');
    if (hasTrafficLimit) appliedFields.push('trafficLimitBytes');
    if (appliedFields.length === 0) {
        throw createHttpError(400, pickLocalizedText(locale, '请至少指定一项需要批量修改的字段', 'Specify at least one field to bulk update'));
    }

    const parsedTrafficLimit = hasTrafficLimit ? Math.max(0, Number(payload.trafficLimitBytes || 0)) : 0;
    const parsedExpiryTime = hasExpiryTime
        ? Math.max(0, Number(payload.expiryTime || 0))
        : (hasExpiryDays
            ? (Number(payload.expiryDays) > 0 ? Date.now() + Number(payload.expiryDays) * 24 * 60 * 60 * 1000 : 0)
            : 0);

    const results: any[] = [];
    let successCount = 0;
    let failedCount = 0;

    for (const id of userIds) {
        const target = userRepo.getById(id);
        if (!target) {
            failedCount += 1;
            results.push({ userId: id, success: false, error: 'User not found' });
            continue;
        }
        try {
            assertOperatorCanManageTargetUser(target, deps, locale);
            if (hasGroupUpdate) {
                userRepo.update(target.id, { groupId: nextGroupId });
            }
            const refreshed = userRepo.getById(target.id) || target;
            const subEmail = resolveUserSubscriptionEmail(refreshed);
            if (subEmail && (hasExpiryTime || hasExpiryDays || hasTrafficLimit || hasGroupUpdate)) {
                const existingPolicy = policyRepo.get(subEmail) || {};
                const policyPatch: Record<string, any> = { ...existingPolicy };
                if (hasExpiryTime || hasExpiryDays) policyPatch.expiryTime = parsedExpiryTime;
                if (hasTrafficLimit) policyPatch.trafficLimitBytes = parsedTrafficLimit;
                if (hasGroupUpdate) policyPatch.followGroupPolicy = Boolean(nextGroupId);
                policyRepo.upsert(subEmail, policyPatch, actor);
            }
            if (syncPanels && subEmail) {
                await runManagedUserNodeSync(refreshed, actor, {
                    enabled: refreshed.enabled !== false,
                    includeToggle: false,
                    includeDeploy: refreshed.enabled !== false,
                }, deps).catch(() => null);
            }
            successCount += 1;
            results.push({ userId: target.id, username: target.username, success: true });
        } catch (err: any) {
            failedCount += 1;
            results.push({ userId: id, username: target.username, success: false, error: err?.message || 'Update failed' });
        }
    }

    return {
        total: userIds.length,
        successCount,
        failedCount,
        appliedFields,
        results,
    };
}

function buildUsersExportFilename(now: Date = new Date()): string {
    return `users_${now.toISOString().slice(0, 10)}.csv`;
}

export {
    buildManagedUserSyncJobPayload,
    listUsers,
    listUserGroups,
    createUserGroup,
    updateUserGroup,
    deleteUserGroup,
    syncUserGroupMembers,
    createManagedUser,
    bulkSetUsersEnabled,
    bulkUpdateUsers,
    buildUsersCsv,
    resyncManagedUserNodes,
    syncAddedInboundsToExistingUsers,
    updateManagedUser,
    updateManagedUserPolicyByEmail,
    updateUserSubscriptionBinding,
    setManagedUserEnabled,
    updateManagedUserExpiry,
    provisionManagedUserSubscription,
    adminResetUserPassword,
    deleteManagedUser,
    buildUsersExportFilename,
};
