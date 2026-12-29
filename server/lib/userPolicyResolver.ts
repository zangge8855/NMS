import { ALL_CLIENT_PROTOCOLS } from './clientProtocols.js';

const ALLOWED_PROTOCOLS = ALL_CLIENT_PROTOCOLS;
const POLICY_SCOPE_MODES = new Set<string>(['all', 'selected', 'none']);
const TRAFFIC_RESET_CYCLES = new Set<string>(['none', 'hourly', 'daily', 'weekly', 'monthly']);
const TRAFFIC_RESET_ANCHORS = new Set<string>(['calendar', 'rolling']);
const IP_LIMIT_POLICIES = new Set<string>(['first-wins', 'last-wins']);

function normalizeEmail(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

function normalizeText(value: unknown): string {
    return String(value || '').trim();
}

function normalizeStringList(input: unknown = [], mapper: (x: any) => string = normalizeText): string[] {
    const result: string[] = [];
    const seen = new Set<string>();
    (Array.isArray(input) ? input : []).forEach((item) => {
        const text = mapper(item);
        if (!text || seen.has(text)) return;
        seen.add(text);
        result.push(text);
    });
    return result;
}

function normalizeScopeMode(value: unknown, selectedItems: unknown[] = [], fallback: string = 'all'): string {
    const selected = Array.isArray(selectedItems) ? selectedItems : [];
    const normalizedFallback = POLICY_SCOPE_MODES.has(String(fallback || '').trim().toLowerCase())
        ? String(fallback || '').trim().toLowerCase()
        : (selected.length > 0 ? 'selected' : 'all');
    const text = String(value || '').trim().toLowerCase();
    if (!text) return normalizedFallback;
    if (!POLICY_SCOPE_MODES.has(text)) return normalizedFallback;
    if (text === 'selected' && selected.length === 0) return 'none';
    return text;
}

function normalizeNonNegativeInt(value: unknown, fallback: number = 0): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.max(0, Math.floor(parsed));
}

function normalizeTrafficResetCycle(value: unknown, fallback: string = 'none'): string {
    const text = String(value || '').trim().toLowerCase();
    if (TRAFFIC_RESET_CYCLES.has(text)) return text;
    return TRAFFIC_RESET_CYCLES.has(fallback) ? fallback : 'none';
}

function normalizeTrafficResetAnchor(value: unknown, fallback: string = 'calendar'): string {
    const text = String(value || '').trim().toLowerCase();
    if (TRAFFIC_RESET_ANCHORS.has(text)) return text;
    return TRAFFIC_RESET_ANCHORS.has(fallback) ? fallback : 'calendar';
}

function normalizeIpLimitPolicy(value: unknown, fallback: string = 'first-wins'): string {
    const text = String(value || '').trim().toLowerCase();
    if (IP_LIMIT_POLICIES.has(text)) return text;
    return IP_LIMIT_POLICIES.has(fallback) ? fallback : 'first-wins';
}

export interface SanitizedPolicy {
    allowedServerIds: string[];
    blockedServerIds: string[];
    allowedProtocols: string[];
    allowedInboundKeys: string[];
    blockedInboundKeys: string[];
    serverScopeMode: string;
    protocolScopeMode: string;
    expiryTime: number;
    limitIp: number;
    trafficLimitBytes: number;
    speedLimitUp: number;
    speedLimitDown: number;
    trafficResetCycle: string;
    trafficResetAnchor: string;
    trafficResetAnchorAt: number;
    subscriptionRuleTemplateId: string;
    ipLimitPolicy: string;
    tgId: number;
    group: string;
    comment: string;
    reset: number;
}

function sanitizePolicy(input: any = {}, options: { defaults?: any } = {}): SanitizedPolicy {
    const defaults = options.defaults && typeof options.defaults === 'object' ? options.defaults : {};
    const blockedServerIds = normalizeStringList(
        input.blockedServerIds ?? input.deniedServerIds ?? defaults.blockedServerIds ?? defaults.deniedServerIds
    );
    const blockedServerIdSet = new Set(blockedServerIds);
    const allowedServerIds = normalizeStringList(input.allowedServerIds ?? defaults.allowedServerIds)
        .filter((item) => !blockedServerIdSet.has(item));
    const allowedProtocols = normalizeStringList(
        input.allowedProtocols ?? defaults.allowedProtocols,
        (item) => normalizeText(item).toLowerCase()
    ).filter((item) => ALLOWED_PROTOCOLS.has(item));
    const blockedInboundKeys = normalizeStringList(
        input.blockedInboundKeys ?? input.deniedInboundKeys ?? defaults.blockedInboundKeys ?? defaults.deniedInboundKeys
    );
    const blockedInboundKeySet = new Set(blockedInboundKeys);
    const allowedInboundKeys = normalizeStringList(input.allowedInboundKeys ?? defaults.allowedInboundKeys)
        .filter((item) => !blockedInboundKeySet.has(item));

    const inferredServerMode = allowedServerIds.length > 0 ? 'selected' : 'all';
    const inferredProtocolMode = allowedProtocols.length > 0 ? 'selected' : 'all';
    const serverScopeMode = normalizeScopeMode(
        input.serverScopeMode ?? defaults.serverScopeMode,
        allowedServerIds,
        inferredServerMode
    );
    const protocolScopeMode = normalizeScopeMode(
        input.protocolScopeMode ?? defaults.protocolScopeMode,
        allowedProtocols,
        inferredProtocolMode
    );

    return {
        allowedServerIds: serverScopeMode === 'selected' ? allowedServerIds : [],
        blockedServerIds,
        allowedProtocols: protocolScopeMode === 'selected' ? allowedProtocols : [],
        allowedInboundKeys,
        blockedInboundKeys,
        serverScopeMode,
        protocolScopeMode,
        expiryTime: normalizeNonNegativeInt(input.expiryTime, normalizeNonNegativeInt(defaults.expiryTime, 0)),
        limitIp: normalizeNonNegativeInt(input.limitIp, normalizeNonNegativeInt(defaults.limitIp, 0)),
        trafficLimitBytes: normalizeNonNegativeInt(
            input.trafficLimitBytes,
            normalizeNonNegativeInt(defaults.trafficLimitBytes, 0)
        ),
        speedLimitUp: normalizeNonNegativeInt(
            input.speedLimitUp,
            normalizeNonNegativeInt(defaults.speedLimitUp, 0)
        ),
        speedLimitDown: normalizeNonNegativeInt(
            input.speedLimitDown,
            normalizeNonNegativeInt(defaults.speedLimitDown, 0)
        ),
        trafficResetCycle: normalizeTrafficResetCycle(
            input.trafficResetCycle,
            normalizeTrafficResetCycle(defaults.trafficResetCycle, 'none')
        ),
        trafficResetAnchor: normalizeTrafficResetAnchor(
            input.trafficResetAnchor,
            normalizeTrafficResetAnchor(defaults.trafficResetAnchor, 'calendar')
        ),
        trafficResetAnchorAt: normalizeNonNegativeInt(
            input.trafficResetAnchorAt,
            normalizeNonNegativeInt(defaults.trafficResetAnchorAt, 0)
        ),
        subscriptionRuleTemplateId: normalizeText(
            input.subscriptionRuleTemplateId !== undefined
                ? input.subscriptionRuleTemplateId
                : (defaults.subscriptionRuleTemplateId || '')
        ).slice(0, 64),
        ipLimitPolicy: normalizeIpLimitPolicy(input.ipLimitPolicy, defaults.ipLimitPolicy || 'first-wins'),
        tgId: Number(input.tgId ?? defaults.tgId ?? 0) || 0,
        group: String(input.group ?? defaults.group ?? '').trim(),
        comment: String(input.comment ?? defaults.comment ?? '').trim(),
        reset: Number(input.reset ?? defaults.reset ?? 0) || 0,
    };
}

function sanitizeUserPolicy(input: any = {}): any {
    const policy = sanitizePolicy(input);
    const overrideFields = normalizeStringList(input.overrideFields)
        .filter((field) => Object.prototype.hasOwnProperty.call(policy, field));
    return {
        ...policy,
        inheritGroup: input.inheritGroup === true,
        overrideFields,
    };
}

function sanitizeGroupPolicy(input: any = {}): any {
    return {
        ...sanitizePolicy(input),
        name: normalizeText(input.name),
        description: normalizeText(input.description),
        enabled: input.enabled !== false,
    };
}

function getInboundScopeKey(serverId: string = '', inboundId: string = ''): string {
    const normalizedServerId = normalizeText(serverId);
    const normalizedInboundId = normalizeText(inboundId);
    if (!normalizedServerId || !normalizedInboundId) return '';
    return `${normalizedServerId}:${normalizedInboundId}`;
}

function isServerAllowedByPolicy(policy: any = {}, serverId: string = ''): boolean {
    const normalizedServerId = normalizeText(serverId);
    if (!normalizedServerId) return false;
    const sanitized = sanitizePolicy(policy);
    if (sanitized.blockedServerIds.includes(normalizedServerId)) return false;
    if (sanitized.serverScopeMode === 'none') return false;
    if (sanitized.serverScopeMode === 'selected' && !sanitized.allowedServerIds.includes(normalizedServerId)) return false;
    return true;
}

const HYSTERIA_PROTOCOL_ALIASES = new Set(['hysteria', 'hysteria2', 'hy2']);

function isProtocolAllowedByPolicy(policy: any = {}, protocol: string = ''): boolean {
    const normalizedProtocol = normalizeText(protocol).toLowerCase();
    if (!normalizedProtocol) return false;
    const sanitized = sanitizePolicy(policy);
    if (sanitized.protocolScopeMode === 'none') return false;
    if (sanitized.protocolScopeMode === 'selected') {
        if (sanitized.allowedProtocols.includes(normalizedProtocol)) return true;
        if (
            HYSTERIA_PROTOCOL_ALIASES.has(normalizedProtocol)
            && sanitized.allowedProtocols.some((item: string) => HYSTERIA_PROTOCOL_ALIASES.has(item))
        ) {
            return true;
        }
        return false;
    }
    return true;
}

function isInboundAllowedByPolicy(policy: any = {}, serverId: string = '', inboundId: string = ''): boolean {
    const key = getInboundScopeKey(serverId, inboundId);
    if (!key) return false;
    const sanitized = sanitizePolicy(policy);
    if (sanitized.blockedInboundKeys.includes(key)) return false;
    if (sanitized.allowedInboundKeys.length > 0 && !sanitized.allowedInboundKeys.includes(key)) return false;
    return true;
}

function resolveEffectivePolicy(user: any = null, rawPolicy: any = {}, group: any = null): any {
    const userPolicy = sanitizeUserPolicy(rawPolicy || {});
    const groupPolicy = group && group.enabled !== false ? sanitizePolicy(group) : null;
    const hasPersistedPolicy = Boolean(rawPolicy?.updatedAt);
    const shouldInheritGroup = groupPolicy
        && (userPolicy.inheritGroup === true || !hasPersistedPolicy);
    if (!groupPolicy || !shouldInheritGroup) {
        return {
            ...userPolicy,
            source: groupPolicy ? 'user' : 'user',
            groupId: normalizeText(user?.groupId),
            groupName: groupPolicy ? normalizeText(group?.name) : '',
            inheritGroup: userPolicy.inheritGroup,
        };
    }

    const effective: any = {
        ...groupPolicy,
    };
    userPolicy.overrideFields.forEach((field: string) => {
        if (Object.prototype.hasOwnProperty.call(userPolicy, field)) {
            effective[field] = userPolicy[field];
        }
    });

    return {
        ...sanitizePolicy(effective),
        inheritGroup: true,
        overrideFields: userPolicy.overrideFields,
        source: 'group',
        groupId: normalizeText(user?.groupId || group?.id),
        groupName: normalizeText(group?.name),
    };
}

export interface UserPolicyLookupDeps {
    policyRepository?: { get?: (email: string) => any };
    policyStore?: { get?: (email: string) => any };
    groupRepository?: { getById?: (groupId: string) => any; getAll?: () => any[] };
    userGroupRepository?: { getById?: (groupId: string) => any; getAll?: () => any[] };
    userGroupStore?: { getById?: (groupId: string) => any; getAll?: () => any[] };
}

export function resolveEffectivePolicyForSubscription(
    user: any = null,
    rawPolicy: any = null,
    deps: UserPolicyLookupDeps = {}
): any {
    const groupRepo = deps.userGroupRepository || deps.userGroupStore || deps.groupRepository;
    const groupId = normalizeText(user?.groupId);
    let group: any = null;
    if (groupId && groupRepo) {
        if (typeof groupRepo.getById === 'function') {
            group = groupRepo.getById(groupId);
        } else if (typeof groupRepo.getAll === 'function') {
            group = groupRepo.getAll().find((item: any) => normalizeText(item?.id) === groupId) || null;
        }
    }
    const policyRepo = deps.policyRepository || deps.policyStore;
    const email = normalizeEmail(user?.subscriptionEmail || user?.email);
    const resolvedRawPolicy = rawPolicy !== null && rawPolicy !== undefined
        ? rawPolicy
        : (email && typeof policyRepo?.get === 'function' ? policyRepo.get(email) : {});
    return resolveEffectivePolicy(user, resolvedRawPolicy || {}, group);
}

export {
    ALLOWED_PROTOCOLS,
    IP_LIMIT_POLICIES,
    POLICY_SCOPE_MODES,
    TRAFFIC_RESET_ANCHORS,
    TRAFFIC_RESET_CYCLES,
    getInboundScopeKey,
    isInboundAllowedByPolicy,
    isProtocolAllowedByPolicy,
    isServerAllowedByPolicy,
    normalizeEmail,
    normalizeNonNegativeInt,
    normalizeScopeMode,
    normalizeStringList,
    sanitizeGroupPolicy,
    sanitizePolicy,
    sanitizeUserPolicy,
    resolveEffectivePolicy,
};
