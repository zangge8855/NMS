/**
 * Role policy for the node-panel proxy (`/api/panel/:serverId/*`).
 *
 * The proxy forwards requests to 3x-ui / s-ui panels with the panel's own
 * administrator session, so anything reachable here runs with full panel
 * rights. NMS roles therefore have to be enforced on the path itself:
 *
 *   admin    → everything the proxy allows.
 *   operator → node and client management, but not the panel's own
 *              administration surface (panel settings and credentials, API
 *              tokens, panel users and sessions, the 3x-ui multi-node registry
 *              with its stored node credentials, raw database export/import).
 *              Those stay admin-only, matching the adminOnly NMS routes for
 *              panel API tokens.
 *   auditor  → an explicit allow-list of read-only queries. Anything not
 *              listed is denied, so new panel endpoints are closed by default.
 *   other    → denied.
 *
 * Paths are matched after decoding and posix normalisation, so callers must pass
 * the canonical path computed by the proxy route.
 */

export type ProxyAccessDenyReason =
    | 'role_not_permitted'
    | 'admin_only_endpoint'
    | 'auditor_read_only';

export interface ProxyAccessDecision {
    allowed: boolean;
    reason?: ProxyAccessDenyReason;
}

const KEY_GENERATOR_PATHS = [
    /^\/panel\/api\/server\/getNew(?:UUID|X25519Cert|mldsa65|mlkem768|VlessEnc|EchCert|WireguardKeypair)$/,
    /^\/panel\/api\/inbounds\/getNew(?:X25519Cert|mlkem768)$/,
];

/** POST endpoints that only read state (3x-ui uses POST for several queries). */
const READ_ONLY_POST_PATHS = [
    /^\/panel\/api\/clients\/(?:onlines|onlinesByGuid|onlinesByNode|lastOnline)$/,
    /^\/panel\/api\/inbounds\/(?:onlines|lastOnline)$/,
    /^\/panel\/api\/inbounds\/clientIps\/[^/]+$/,
    /^\/panel\/api\/clients\/ips\/[^/]+$/,
    // 3x-ui v3 HWID device list (DELETE on the same path clears it).
    /^\/panel\/api\/clients\/hwids\/[^/]+$/,
    /^\/panel\/api\/server\/logs\/[^/]+$/,
    /^\/panel\/api\/server\/xraylogs\/[^/]+$/,
    /^\/panel\/api\/inbounds\/getClientTraffics\/[^/]+$/,
    /^\/server\/api\/server\/log$/,
    ...KEY_GENERATOR_PATHS,
];

/** GET endpoints an auditor may read. */
const AUDITOR_GET_PATHS = [
    /^\/panel\/api\/inbounds\/list$/,
    /^\/panel\/api\/inbounds\/get\/[^/]+$/,
    /^\/panel\/api\/inbounds\/getClientTraffics\/[^/]+$/,
    /^\/panel\/api\/inbounds\/getClientTrafficsById\/[^/]+$/,
    /^\/panel\/api\/clients\/list$/,
    /^\/panel\/api\/clients\/list\/paged$/,
    /^\/panel\/api\/clients\/get\/[^/]+$/,
    /^\/panel\/api\/clients\/get\/subId\/[^/]+$/,
    /^\/panel\/api\/clients\/get\/tgId\/[^/]+$/,
    /^\/panel\/api\/clients\/usageHistory\/[^/]+$/,
    /^\/panel\/api\/clients\/wireguardDevices$/,
    /^\/panel\/api\/clients\/lastOnline$/,
    /^\/panel\/api\/server\/(?:status|getXrayVersion|getPanelUpdateInfo|xrayMetricsState|xrayObservatory|fail2banStatus|networkInterfaces|history\/[^/]+\/[^/]+|overviewHistory\/[^/]+)$/,
    /^\/panel\/api\/realityWatch\/(?:list|status\/[^/]+)$/,
    /^\/panel\/api\/xray\/(?:openvpnStatus|geodata\/(?:files|categories|entries))$/,
    /^\/panel\/api\/custom-geo\/list$/,
    // 3x-ui v3 client groups, subscription hosts and subscription balancers.
    // Outbound subscriptions are left out: their URLs usually embed access tokens.
    /^\/panel\/api\/clients\/groups$/,
    /^\/panel\/api\/clients\/groups\/[^/]+\/emails$/,
    /^\/panel\/api\/hosts\/(?:list|raw|tags|get\/[^/]+|byInbound\/[^/]+)$/,
    /^\/panel\/api\/sub-balancers$/,
    /^\/server\/api\/server\/log$/,
    ...KEY_GENERATOR_PATHS,
    // Native s-ui reads (including v1.7+ split rules / dnsservers / dnsrules).
    // Excluded on purpose: load (bundles users and settings), users, settings,
    // sessions, tokens, getdb, and checkOutbound (makes the node dial out).
    /^\/sui\/(?:inbounds|outbounds|endpoints|services|tls|clients|config|rules|dnsservers|dnsrules|stats|status|onlines|logs|changes|keypairs|singbox-config|checkUpdate)$/,
];

/** Panel administration endpoints reserved for NMS admins. */
const ADMIN_ONLY_PATHS = [
    // 3x-ui panel settings, panel login credentials and API tokens.
    /^\/panel\/api\/setting(?:\/|$)/,
    // 3x-ui v3.12+ built-in MCP server runs arbitrary panel tool calls.
    /^\/panel\/api\/mcp(?:\/|$)/,
    // Raw panel database: contains the panel admin credentials and tokens, and an
    // import replaces them.
    /^\/panel\/api\/server\/(?:database\/(?:export|import)|getDb|importDB)(?:\/|$)/,
    // 3x-ui panel backup exfiltration to Telegram bot.
    /^\/panel\/api\/(?:backuptotgbot|server\/telegram\/backup)(?:\/|$)/,
    // 3x-ui v3 multi-node registry: stores API tokens for other panels, can push
    // panel updates to them and manages the mTLS CA.
    /^\/panel\/api\/nodes(?:\/|$)/,
    // s-ui panel administration and self-update.
    /^\/sui\/(?:tokens|addToken|deleteToken|users|sessions|closeSessions|settings|load|getdb|importdb|update)(?:\/|$)/,
];

function normalizeCanonicalProxyPath(canonicalPath: string): string {
    const raw = String(canonicalPath || '').trim();
    if (!raw || raw === '/') return '/';
    const stripped = raw.replace(/\/+$/, '');
    return stripped || '/';
}

function matchesAny(patterns: RegExp[], value: string): boolean {
    return patterns.some((pattern) => pattern.test(value));
}

export function isReadOnlyProxyPost(method: string, canonicalPath: string): boolean {
    const normalizedPath = normalizeCanonicalProxyPath(canonicalPath);
    return String(method || '').toUpperCase() === 'POST' && matchesAny(READ_ONLY_POST_PATHS, normalizedPath);
}

export function isMutatingProxyRequest(method: string, canonicalPath: string): boolean {
    const normalizedMethod = String(method || '').toUpperCase();
    const normalizedPath = normalizeCanonicalProxyPath(canonicalPath);
    if (normalizedMethod === 'PUT' || normalizedMethod === 'PATCH' || normalizedMethod === 'DELETE') {
        return true;
    }
    if (normalizedMethod === 'POST') {
        return !isReadOnlyProxyPost(normalizedMethod, normalizedPath);
    }
    return false;
}

const SUI_OPERATOR_ALLOWED_SAVE_OBJECTS = new Set([
    'inbounds',
    'outbounds',
    'endpoints',
    'services',
    'tls',
    'clients',
    'config',
    'rules',
    'dnsservers',
    'dnsrules',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** `/sui/save` writes an s-ui object; operators may only write explicitly allowlisted non-admin objects. */
function isDisallowedSuiSaveForOperator(canonicalPath: string, body: unknown): boolean {
    const normalizedPath = normalizeCanonicalProxyPath(canonicalPath);
    if (normalizedPath !== '/sui/save') return false;
    if (!isPlainObject(body)) return true;
    const object = String(body.object || '').trim().toLowerCase();
    return !SUI_OPERATOR_ALLOWED_SAVE_OBJECTS.has(object);
}

export function isAdminOnlyProxyRequest(canonicalPath: string, body?: unknown): boolean {
    const normalizedPath = normalizeCanonicalProxyPath(canonicalPath);
    return matchesAny(ADMIN_ONLY_PATHS, normalizedPath) || isDisallowedSuiSaveForOperator(normalizedPath, body);
}

export function evaluateProxyAccess(
    role: unknown,
    method: string,
    canonicalPath: string,
    body?: unknown,
): ProxyAccessDecision {
    const normalizedRole = String(role || '').trim().toLowerCase();
    const normalizedMethod = String(method || '').toUpperCase();
    const normalizedPath = normalizeCanonicalProxyPath(canonicalPath);

    if (normalizedRole === 'admin') {
        return { allowed: true };
    }

    if (normalizedRole === 'operator') {
        if (isAdminOnlyProxyRequest(normalizedPath, body)) {
            return { allowed: false, reason: 'admin_only_endpoint' };
        }
        return { allowed: true };
    }

    if (normalizedRole === 'auditor') {
        if (normalizedMethod === 'GET' && matchesAny(AUDITOR_GET_PATHS, normalizedPath)) {
            return { allowed: true };
        }
        if (isReadOnlyProxyPost(normalizedMethod, normalizedPath)) {
            return { allowed: true };
        }
        return { allowed: false, reason: 'auditor_read_only' };
    }

    return { allowed: false, reason: 'role_not_permitted' };
}
