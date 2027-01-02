import systemSettingsStore from '../../../store/systemSettingsStore.js';
import type { SubscriptionRuleTemplate } from '../../../store/subscriptionRuleTemplateStore.js';
import {
    applyRuleTemplateToSurgeConfig,
    buildSurgeGeositeRulesetUrl,
    normalizeMirrorPrefix,
} from '../../subscriptionRuleCompiler.js';
import {
    LOCAL_DIRECT_RULES,
    SURGE_GENERAL_CONFIG,
    SURGE_MANAGED_INTERVAL_SECONDS,
    SURGE_REPLICA_CONFIG,
    parseMihomoProxyFromLink,
} from './mihomo.js';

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
    // Surge supports raw TCP and WebSocket (ws=true); gRPC/HTTPUpgrade/XHTTP are unsupported.
    if (!['tcp', 'ws'].includes(net)) {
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

function resolveRuleSetMirrorPrefix(): string {
    const subSettings = systemSettingsStore.getSubscription?.() || {};
    return normalizeMirrorPrefix(subSettings.ruleSetMirrorPrefix || process.env.SUB_RULESET_MIRROR_PREFIX || '');
}

function buildSurgeConfigObject(links: any[] = [], routingPolicy = "rules", options: { ruleSetMirrorPrefix?: string } = {}) {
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

    const mirrorPrefix = normalizeMirrorPrefix(options.ruleSetMirrorPrefix ?? resolveRuleSetMirrorPrefix());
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
                        `RULE-SET,${buildSurgeGeositeRulesetUrl('category-ads-all', mirrorPrefix)},REJECT`,
                        `RULE-SET,${buildSurgeGeositeRulesetUrl('openai', mirrorPrefix)},PROXY`,
                        'DOMAIN-SUFFIX,openai.com,PROXY',
                        'DOMAIN-SUFFIX,chatgpt.com,PROXY',
                        'DOMAIN-SUFFIX,claude.ai,PROXY',
                        `RULE-SET,${buildSurgeGeositeRulesetUrl('netflix', mirrorPrefix)},PROXY`,
                        'DOMAIN-SUFFIX,netflix.com,PROXY',
                        `RULE-SET,${buildSurgeGeositeRulesetUrl('youtube', mirrorPrefix)},PROXY`,
                        'DOMAIN-SUFFIX,youtube.com,PROXY',
                        `RULE-SET,${buildSurgeGeositeRulesetUrl('disney', mirrorPrefix)},PROXY`,
                        'DOMAIN-SUFFIX,disneyplus.com,PROXY',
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
    const mirrorPrefix = resolveRuleSetMirrorPrefix();
    const effectivePolicy = ruleTemplate
        ? (ruleTemplate.basePreset === 'global' ? 'global' : (ruleTemplate.basePreset === 'direct-nodes' ? 'auto' : 'rules'))
        : routingPolicy;
    let config: any = buildSurgeConfigObject(links, effectivePolicy, { ruleSetMirrorPrefix: mirrorPrefix });
    if (!config) return '';
    if (ruleTemplate) {
        const proxyNames = Array.isArray(config.proxies) ? config.proxies.map((p: any) => String(p?.name || '')).filter(Boolean) : [];
        config = applyRuleTemplateToSurgeConfig(config, ruleTemplate, proxyNames, { ruleSetMirrorPrefix: mirrorPrefix });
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

export {
    buildSurgeProxyLine,
    buildSurgeConfigObject,
    buildSurgeConfigFromLinks,
    hasSurgeCompatibleLinks,
};
