import { stripIpv6Brackets } from '../../ipGeoResolver.js';
import { normalizeBoolean, parseJsonObjectLike } from '../../normalize.js';
import type { SubscriptionRuleTemplate } from '../../../store/subscriptionRuleTemplateStore.js';
import { applyRuleTemplateToMihomoConfig } from '../../subscriptionRuleCompiler.js';
import { LINK_PATTERN, firstNonEmpty, sanitizeNodeLabel } from '../protocolLinks.js';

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

export {
    buildSubscriptionPayload,
    METACUBEX_GEOX_URL,
    SINGBOX_GEOIP_CN_RULESET_URL,
    STASH_MANAGED_PREFIX,
    SURGE_MANAGED_INTERVAL_SECONDS,
    LOCAL_DIRECT_RULES,
    SURGE_GENERAL_CONFIG,
    SURGE_REPLICA_CONFIG,
    normalizeSubscriptionFormat,
    resolveFormatForUserAgent,
    buildHappLinks,
    normalizeEchConfigBase64,
    decodeBase64Text,
    splitCommaValues,
    decodeMaybeEncoded,
    normalizeLinkScheme,
    pickQueryText,
    INSECURE_QUERY_KEYS,
    pickQueryInsecure,
    pickObjectInsecure,
    pickQueryBoolean,
    parseNumericParam,
    parseWindowDays,
    extractLinkLabel,
    makeUniqueName,
    toYaml,
    parseShadowsocksUserInfo,
    parseShadowsocksEndpoint,
    normalizeShadowsocksPluginName,
    parseShadowsocksPluginFlagValue,
    parseShadowsocksPluginInfo,
    parseHysteriaHopInterval,
    normalizeMihomoHopInterval,
    parseHysteria2Outbound,
    parseTuicOutbound,
    parseLinkEndpoint,
    applyLinkTls,
    parseHysteriaOutbound,
    parseAnytlsOutbound,
    parseSocksOrHttpOutbound,
    SOCKS_OR_HTTP_LINK,
    parseMihomoProxyFromLink,
    buildMihomoConfigObject,
    hasMihomoCompatibleLinks,
    buildMihomoConfigFromLinks,
};
