import net from 'node:net';
import { stripIpv6Brackets } from '../../ipGeoResolver.js';
import { normalizeBoolean, parseJsonObjectLike } from '../../normalize.js';
import { firstNonEmpty } from '../protocolLinks.js';
import type { SubscriptionRuleTemplate } from '../../../store/subscriptionRuleTemplateStore.js';
import { applyRuleTemplateToSingboxConfig } from '../../subscriptionRuleCompiler.js';
import {
    SINGBOX_GEOIP_CN_RULESET_URL,
    decodeBase64Text,
    decodeMaybeEncoded,
    extractLinkLabel,
    makeUniqueName,
    normalizeEchConfigBase64,
    normalizeLinkScheme,
    parseAnytlsOutbound,
    parseHysteria2Outbound,
    parseHysteriaOutbound,
    parseLinkEndpoint,
    parseNumericParam,
    parseShadowsocksEndpoint,
    parseShadowsocksPluginInfo,
    parseShadowsocksUserInfo,
    parseSocksOrHttpOutbound,
    parseTuicOutbound,
    pickObjectInsecure,
    pickQueryBoolean,
    pickQueryInsecure,
    pickQueryText,
    SOCKS_OR_HTTP_LINK,
    splitCommaValues,
} from './mihomo.js';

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
        // Official upstream sing-box does not support XHTTP transport; skip the node so the
        // generated config remains 100% loadable on official sing-box clients.
        return false;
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
    // Official sing-box does not support Xray VLESS encryption (ML-KEM-768 / non-none);
    // emitting an unknown `encryption` field causes a fatal config load error.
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
                { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 },
                { type: 'tun', tag: 'tun-in', address: ['172.19.0.1/30'], auto_route: true, strict_route: true, stack: 'mixed', sniff: true },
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
            { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 },
            { type: 'tun', tag: 'tun-in', address: ['172.19.0.1/30'], auto_route: true, strict_route: true, stack: 'mixed' },
        ],
        ...(() => {
                if (routingPolicy === 'global') {
                    return { outbounds: [{ type: 'direct', tag: 'DIRECT' }, ...proxies, { type: 'selector', tag: 'PROXY', outbounds: proxyTags }] };
                }
                if (routingPolicy === 'auto') {
                    return {
                        outbounds: [
                            { type: 'direct', tag: 'DIRECT' },
                            ...proxies,
                            { type: 'urltest', tag: 'AUTO', outbounds: proxyTags, url: 'https://www.gstatic.com/generate_204', interval: '10m', tolerance: 50 },
                            { type: 'selector', tag: 'PROXY', outbounds: ['AUTO', ...proxyTags] },
                        ]
                    };
                }
                return {
                    outbounds: [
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
                        { rule_set: ['geosite-category-ads-all'], action: 'reject' },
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

export {
    parseSemverLike,
    isSingboxLegacyConfig,
    resolveSingboxConfigVersion,
    parseSingboxOutboundFromLink,
    buildSingboxConfigObject,
    buildSingboxConfigFromLinks,
    hasSingboxCompatibleLinks,
};
