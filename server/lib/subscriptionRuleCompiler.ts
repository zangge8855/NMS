import type { SubscriptionRuleTemplate, RegionGroupRule } from '../store/subscriptionRuleTemplateStore.js';

const AI_DOMAINS = [
    'openai.com',
    'chatgpt.com',
    'oaistatic.com',
    'oaiusercontent.com',
    'anthropic.com',
    'claude.ai',
    'gemini.google.com',
    'generativelanguage.googleapis.com',
    'aistudio.google.com',
    'perplexity.ai',
    'x.ai',
    'grok.com',
];

const STREAMING_DOMAINS = [
    'netflix.com',
    'nflxvideo.net',
    'youtube.com',
    'googlevideo.com',
    'ytimg.com',
    'disneyplus.com',
    'bamgrid.com',
    'spotify.com',
    'tiktok.com',
    'hulu.com',
    'twitch.tv',
];

const TELEGRAM_DOMAINS = [
    't.me',
    'telegram.org',
    'telegram.me',
    'tdesktop.com',
    'telegra.ph',
];

const TELEGRAM_CIDRS = [
    '91.108.4.0/22',
    '91.108.8.0/22',
    '91.108.56.0/22',
    '149.154.160.0/20',
];

export interface ParsedCustomRule {
    kind: 'domain' | 'domain_suffix' | 'domain_keyword' | 'ip_cidr' | 'geoip' | 'geosite';
    value: string;
    raw: string;
}

const CIDR_V4_RE = /^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
const CIDR_V6_RE = /^[0-9a-f:]+:\d{0,4}\/\d{1,3}$/i;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export function parseCustomRuleToken(entry: string): ParsedCustomRule | null {
    const raw = String(entry || '').trim();
    if (!raw || raw.startsWith('#')) return null;

    const commaIdx = raw.indexOf(',');
    if (commaIdx > 0) {
        const prefix = raw.slice(0, commaIdx).trim().toUpperCase();
        const rest = raw.slice(commaIdx + 1).split(',')[0].trim();
        if (!rest) return null;
        if (prefix === 'DOMAIN') return { kind: 'domain', value: rest, raw };
        if (prefix === 'DOMAIN-SUFFIX') return { kind: 'domain_suffix', value: rest.replace(/^\./, ''), raw };
        if (prefix === 'DOMAIN-KEYWORD') return { kind: 'domain_keyword', value: rest, raw };
        if (prefix === 'IP-CIDR' || prefix === 'IP-CIDR6') return { kind: 'ip_cidr', value: rest, raw };
        if (prefix === 'GEOIP') return { kind: 'geoip', value: rest, raw };
        if (prefix === 'GEOSITE') return { kind: 'geosite', value: rest, raw };
    }

    if (CIDR_V4_RE.test(raw) || CIDR_V6_RE.test(raw)) {
        return { kind: 'ip_cidr', value: raw, raw };
    }
    if (IPV4_RE.test(raw)) {
        return { kind: 'ip_cidr', value: `${raw}/32`, raw };
    }

    const cleanedDomain = raw.replace(/^\*\./, '').replace(/^\./, '');
    if (!cleanedDomain || /\s/.test(cleanedDomain)) return null;
    return { kind: 'domain_suffix', value: cleanedDomain, raw };
}

function toMihomoRuleLine(rule: ParsedCustomRule, target: string): string {
    switch (rule.kind) {
        case 'domain':
            return `DOMAIN,${rule.value},${target}`;
        case 'domain_suffix':
            return `DOMAIN-SUFFIX,${rule.value},${target}`;
        case 'domain_keyword':
            return `DOMAIN-KEYWORD,${rule.value},${target}`;
        case 'ip_cidr':
            return `${rule.value.includes(':') ? 'IP-CIDR6' : 'IP-CIDR'},${rule.value},${target},no-resolve`;
        case 'geoip':
            return `GEOIP,${rule.value},${target}`;
        case 'geosite':
            return `GEOSITE,${rule.value},${target}`;
    }
}

const SURGE_GEOSITE_RULESET_PATHS: Record<string, string> = {
    'category-ads-all': 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/category-ads-all.list',
    openai: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/openai.list',
    netflix: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/netflix.list',
    youtube: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/youtube.list',
    disney: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/disney.list',
    telegram: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/telegram.list',
    google: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/google.list',
    cn: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/cn.list',
};

export function normalizeMirrorPrefix(prefix: unknown = ''): string {
    const raw = String(prefix || '').trim();
    if (!raw) return '';
    try {
        const parsed = new URL(raw);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '';
        return raw.endsWith('/') ? raw : `${raw}/`;
    } catch {
        return '';
    }
}

export function buildSurgeGeositeRulesetUrl(tag: string, mirrorPrefix: string = ''): string {
    const normalizedTag = String(tag || '').trim().toLowerCase().replace(/[^a-z0-9@!._-]/g, '');
    if (!normalizedTag) return '';
    const baseUrl = SURGE_GEOSITE_RULESET_PATHS[normalizedTag]
        || `https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/${encodeURIComponent(normalizedTag)}.list`;
    const prefix = normalizeMirrorPrefix(mirrorPrefix);
    return prefix ? `${prefix}${baseUrl}` : baseUrl;
}

export function formatSingboxDomainSuffix(domain: string): string {
    const cleaned = String(domain || '').trim().replace(/^\*\./, '').replace(/^\.+/, '');
    if (!cleaned) return '';
    // Keep leading dot only for bare single-label TLDs like `.cn`; multi-label domains
    // must omit the leading dot in sing-box so both apex (`openai.com`) and subdomains match.
    return cleaned.includes('.') ? cleaned : `.${cleaned}`;
}

function toSurgeRuleLine(rule: ParsedCustomRule, target: string, mirrorPrefix: string = ''): string {
    switch (rule.kind) {
        case 'domain':
            return `DOMAIN,${rule.value},${target}`;
        case 'domain_suffix':
            return `DOMAIN-SUFFIX,${rule.value},${target}`;
        case 'domain_keyword':
            return `DOMAIN-KEYWORD,${rule.value},${target}`;
        case 'ip_cidr':
            return `${rule.value.includes(':') ? 'IP-CIDR6' : 'IP-CIDR'},${rule.value},${target},no-resolve`;
        case 'geoip':
            return `GEOIP,${rule.value},${target}`;
        case 'geosite': {
            const url = buildSurgeGeositeRulesetUrl(rule.value, mirrorPrefix);
            return url ? `RULE-SET,${url},${target}` : `DOMAIN-KEYWORD,${rule.value},${target}`;
        }
    }
}

function toSingboxRuleObjects(rules: ParsedCustomRule[], outbound: string, isV112: boolean): any[] {
    const domains: string[] = [];
    const suffixes: string[] = [];
    const keywords: string[] = [];
    const cidrs: string[] = [];
    const geoips: string[] = [];
    const geosites: string[] = [];

    for (const r of rules) {
        if (r.kind === 'domain') domains.push(r.value);
        else if (r.kind === 'domain_suffix') {
            const formatted = formatSingboxDomainSuffix(r.value);
            if (formatted) suffixes.push(formatted);
        }
        else if (r.kind === 'domain_keyword') keywords.push(r.value);
        else if (r.kind === 'ip_cidr') cidrs.push(r.value);
        else if (r.kind === 'geoip') geoips.push(r.value.toLowerCase());
        else if (r.kind === 'geosite') geosites.push(r.value.toLowerCase());
    }

    const out: any[] = [];
    const baseAction = isV112 ? { action: 'route', outbound } : { outbound };
    if (domains.length > 0) out.push({ domain: domains, ...baseAction });
    if (suffixes.length > 0) out.push({ domain_suffix: suffixes, ...baseAction });
    if (keywords.length > 0) out.push({ domain_keyword: keywords, ...baseAction });
    if (cidrs.length > 0) out.push({ ip_cidr: cidrs, ...baseAction });
    if (geoips.length > 0) {
        if (isV112) {
            out.push({ rule_set: geoips.map((code) => `geoip-${code}`), ...baseAction });
        } else {
            out.push({ geoip: geoips, ...baseAction });
        }
    }
    if (geosites.length > 0) {
        if (isV112) {
            out.push({ rule_set: geosites.map((tag) => `geosite-${tag}`), ...baseAction });
        } else {
            out.push({ geosite: geosites, ...baseAction });
        }
    }
    return out;
}

export function matchRegionGroups(proxyNames: string[], regionGroups: RegionGroupRule[] = []): Array<{ name: string; proxies: string[] }> {
    const matched: Array<{ name: string; proxies: string[] }> = [];
    for (const group of (Array.isArray(regionGroups) ? regionGroups : [])) {
        if (!group?.name || !group?.pattern) continue;
        try {
            const re = new RegExp(group.pattern, 'i');
            const members = proxyNames.filter((name) => re.test(name));
            if (members.length > 0) {
                matched.push({ name: group.name, proxies: members });
            }
        } catch {
            // Skip invalid regex safely
        }
    }
    return matched;
}

function stripInlineYamlComment(raw: string): string {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') inDouble = !inDouble;
        else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
            return raw.slice(0, i).trim();
        }
    }
    return raw.trim();
}

function parseSimpleYamlScalar(raw: string): any {
    const trimmed = stripInlineYamlComment(raw);
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed === 'null' || trimmed === '~') return null;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return [];
        return inner.split(',').map((part) => parseSimpleYamlScalar(part));
    }
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

function matchYamlKeyValueLine(content: string): { key: string; valPart: string } | null {
    // Only treat `key: value` or `key:` (colon followed by whitespace or EOL) as a YAML
    // mapping entry so URLs (`https://...`, `tls://8.8.8.8:853`) and `host:port` (`any:53`)
    // remain intact string scalars.
    const match = content.match(/^([A-Za-z0-9_.*@/+-]+|'[^']+'|"[^"]+"):\s*(.*)$/);
    if (!match) return null;
    const rawKey = match[1];
    const colonPos = rawKey.length;
    const afterColon = content[colonPos + 1];
    if (afterColon !== undefined && !/\s/.test(afterColon)) {
        return null;
    }
    const key = ((rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'")))
        ? rawKey.slice(1, -1)
        : rawKey.trim();
    return { key, valPart: stripInlineYamlComment(match[2] || '') };
}

function sanitizeSurgeGroupName(name: string): string {
    return String(name || '').replace(/[,=\r\n]/g, ' ').replace(/\s+/g, ' ').trim() || 'Region';
}

/**
 * Lightweight, safe YAML snippet parser for Mihomo expert overrides:
 * supports nested maps of arbitrary depth, scalar lists (including URLs and host:port),
 * flow arrays, and list-of-objects.
 */
export function parseSimpleMihomoOverrideYaml(yamlText: string): Record<string, any> {
    const text = String(yamlText || '').trim();
    if (!text) return {};
    const rawLines = text.split(/\r?\n/);
    const tokens: Array<{ indent: number; content: string }> = [];
    for (const rawLine of rawLines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        tokens.push({
            indent: rawLine.length - rawLine.trimStart().length,
            content: trimmed,
        });
    }

    function parseBlock(startIndex: number, minIndent: number): { value: any; nextIndex: number } {
        if (startIndex >= tokens.length || tokens[startIndex].indent < minIndent) {
            return { value: null, nextIndex: startIndex };
        }
        const blockIndent = tokens[startIndex].indent;
        const isSeq = tokens[startIndex].content === '-' || tokens[startIndex].content.startsWith('- ');

        if (isSeq) {
            const arr: any[] = [];
            let i = startIndex;
            while (i < tokens.length && tokens[i].indent === blockIndent && (tokens[i].content === '-' || tokens[i].content.startsWith('- '))) {
                const rest = tokens[i].content.slice(1).trim();
                i += 1;
                if (!rest) {
                    if (i < tokens.length && tokens[i].indent > blockIndent) {
                        const child = parseBlock(i, blockIndent + 1);
                        arr.push(child.value);
                        i = child.nextIndex;
                    } else {
                        arr.push(null);
                    }
                    continue;
                }
                const inlineKv = !rest.startsWith('"') && !rest.startsWith("'") && !/^[A-Z0-9_-]+,/.test(rest)
                    ? matchYamlKeyValueLine(rest)
                    : null;
                if (inlineKv) {
                    const { key, valPart } = inlineKv;
                    const obj: Record<string, any> = {};
                    if (valPart) {
                        obj[key] = parseSimpleYamlScalar(valPart);
                    } else if (i < tokens.length && tokens[i].indent > blockIndent) {
                        const child = parseBlock(i, blockIndent + 1);
                        obj[key] = child.value;
                        i = child.nextIndex;
                    } else {
                        obj[key] = null;
                    }
                    // Consume sibling map keys indented deeper than `-`
                    while (i < tokens.length && tokens[i].indent > blockIndent) {
                        const sib = tokens[i];
                        const sibKv = matchYamlKeyValueLine(sib.content);
                        if (!sibKv) break;
                        const { key: sibKey, valPart: sibVal } = sibKv;
                        i += 1;
                        if (sibVal) {
                            obj[sibKey] = parseSimpleYamlScalar(sibVal);
                        } else if (i < tokens.length && tokens[i].indent > sib.indent) {
                            const child = parseBlock(i, sib.indent + 1);
                            obj[sibKey] = child.value;
                            i = child.nextIndex;
                        } else {
                            obj[sibKey] = null;
                        }
                    }
                    arr.push(obj);
                } else {
                    arr.push(parseSimpleYamlScalar(rest));
                }
            }
            return { value: arr, nextIndex: i };
        }

        const obj: Record<string, any> = {};
        let i = startIndex;
        while (i < tokens.length && tokens[i].indent === blockIndent) {
            const line = tokens[i].content;
            if (line.startsWith('- ')) break;
            const kv = matchYamlKeyValueLine(line);
            if (!kv) {
                i += 1;
                continue;
            }
            const { key, valPart } = kv;
            i += 1;
            if (valPart) {
                obj[key] = parseSimpleYamlScalar(valPart);
            } else if (i < tokens.length && tokens[i].indent > blockIndent) {
                const child = parseBlock(i, blockIndent + 1);
                obj[key] = child.value;
                i = child.nextIndex;
            } else {
                obj[key] = null;
            }
        }
        return { value: obj, nextIndex: i };
    }

    const parsed = parseBlock(0, 0).value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function deepMergeObjects(target: Record<string, any>, patch: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = { ...target };
    for (const [key, value] of Object.entries(patch || {})) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (
            value
            && typeof value === 'object'
            && !Array.isArray(value)
            && out[key]
            && typeof out[key] === 'object'
            && !Array.isArray(out[key])
        ) {
            out[key] = deepMergeObjects(out[key], value);
        } else if (value !== null && value !== undefined) {
            out[key] = value;
        }
    }
    return out;
}

export function applyRuleTemplateToMihomoConfig(
    baseConfig: Record<string, any>,
    template: SubscriptionRuleTemplate,
    proxyNames: string[]
): Record<string, any> {
    if (!baseConfig || !template) return baseConfig;

    const config: Record<string, any> = JSON.parse(JSON.stringify(baseConfig));
    config.ipv6 = template.enableIpv6 !== false;

    if (config.dns && typeof config.dns === 'object') {
        config.dns.ipv6 = template.enableIpv6 !== false;
        config.dns['enhanced-mode'] = template.dnsMode === 'redir-host' ? 'redir-host' : 'fake-ip';
    }

    if (template.enableTun) {
        config.tun = {
            enable: true,
            stack: 'mixed',
            'auto-route': true,
            'auto-detect-interface': true,
            'dns-hijack': ['any:53'],
        };
    }

    const regions = template.regionAutoGroup
        ? matchRegionGroups(proxyNames, template.regionGroups)
        : [];
    const regionNames = regions.map((r) => r.name);

    const basePreset = template.basePreset || 'smart-routing';
    const proxyRuleTarget = basePreset === 'direct-nodes' ? 'AUTO' : 'PROXY';

    const directRules = (template.customDirectRules || [])
        .map(parseCustomRuleToken)
        .filter((item): item is ParsedCustomRule => item !== null)
        .map((r) => toMihomoRuleLine(r, 'DIRECT'));

    const proxyRules = (template.customProxyRules || [])
        .map(parseCustomRuleToken)
        .filter((item): item is ParsedCustomRule => item !== null)
        .map((r) => toMihomoRuleLine(r, proxyRuleTarget));

    if (basePreset === 'global') {
        config['proxy-groups'] = [
            { name: 'PROXY', type: 'select', proxies: [...regionNames, ...proxyNames] },
            ...regions.map((r) => ({
                name: r.name,
                type: 'url-test',
                proxies: r.proxies,
                url: 'https://www.gstatic.com/generate_204',
                interval: 300,
                tolerance: 50,
            })),
        ];
        config.rules = [...directRules, ...proxyRules, 'MATCH,PROXY'];
    } else if (basePreset === 'direct-nodes') {
        config['proxy-groups'] = [
            { name: 'AUTO', type: 'url-test', proxies: proxyNames, url: 'https://www.gstatic.com/generate_204', interval: 300, tolerance: 50 },
            ...regions.map((r) => ({
                name: r.name,
                type: 'url-test',
                proxies: r.proxies,
                url: 'https://www.gstatic.com/generate_204',
                interval: 300,
                tolerance: 50,
            })),
        ];
        config.rules = [...directRules, ...proxyRules, 'MATCH,AUTO'];
    } else {
        const groups: any[] = [
            { name: 'PROXY', type: 'select', proxies: ['AUTO', ...regionNames, ...proxyNames, 'DIRECT'] },
            { name: 'AUTO', type: 'url-test', proxies: proxyNames, url: 'https://www.gstatic.com/generate_204', interval: 300, tolerance: 50 },
        ];
        const featureRules: string[] = [];

        if (template.featureGroups?.ai) {
            groups.push({ name: '🤖 AI', type: 'select', proxies: ['PROXY', ...regionNames, ...proxyNames] });
            AI_DOMAINS.forEach((d) => featureRules.push(`DOMAIN-SUFFIX,${d},🤖 AI`));
        }
        if (template.featureGroups?.streaming) {
            groups.push({ name: '🎬 Streaming', type: 'select', proxies: ['PROXY', ...regionNames, ...proxyNames] });
            STREAMING_DOMAINS.forEach((d) => featureRules.push(`DOMAIN-SUFFIX,${d},🎬 Streaming`));
        }
        if (template.featureGroups?.telegram) {
            groups.push({ name: '✈️ Telegram', type: 'select', proxies: ['PROXY', ...regionNames, ...proxyNames] });
            TELEGRAM_DOMAINS.forEach((d) => featureRules.push(`DOMAIN-SUFFIX,${d},✈️ Telegram`));
            TELEGRAM_CIDRS.forEach((c) => featureRules.push(`IP-CIDR,${c},✈️ Telegram,no-resolve`));
        }

        regions.forEach((r) => {
            groups.push({
                name: r.name,
                type: 'url-test',
                proxies: r.proxies,
                url: 'https://www.gstatic.com/generate_204',
                interval: 300,
                tolerance: 50,
            });
        });

        const existingRules = Array.isArray(config.rules) ? config.rules : [];
        const tailRules = existingRules.filter((line: string) => !/^MATCH,/i.test(String(line)));
        config['proxy-groups'] = groups;
        config.rules = [
            ...directRules,
            ...proxyRules,
            ...featureRules,
            ...tailRules,
            'MATCH,PROXY',
        ];
    }

    // Apply expert YAML override safely
    if (template.mihomoOverrideYaml) {
        try {
            const override = parseSimpleMihomoOverrideYaml(template.mihomoOverrideYaml);
            const { rules: overrideRules, ...restOverride } = override;
            const merged = deepMergeObjects(config, restOverride);
            if (Array.isArray(overrideRules) && overrideRules.length > 0) {
                merged.rules = [
                    ...overrideRules.map((item) => String(item)),
                    ...(Array.isArray(merged.rules) ? merged.rules : []),
                ];
            }
            return merged;
        } catch {
            // Fallback to safe base compiled config if override fails
        }
    }

    return config;
}

export function applyRuleTemplateToSingboxConfig(
    baseConfig: Record<string, any>,
    template: SubscriptionRuleTemplate,
    proxyTags: string[],
    configVersion = '1.12'
): Record<string, any> {
    if (!baseConfig || !template) return baseConfig;
    const config: Record<string, any> = JSON.parse(JSON.stringify(baseConfig));
    const isV112 = configVersion !== '1.11';

    if (config.dns && typeof config.dns === 'object') {
        config.dns.strategy = template.enableIpv6 === false ? 'ipv4_only' : 'prefer_ipv4';
        if (template.dnsMode === 'redir-host') {
            if (config.dns.fakeip && typeof config.dns.fakeip === 'object') {
                config.dns.fakeip.enabled = false;
            }
            if (isV112 && Array.isArray(config.dns.servers)) {
                const fakeipTags = new Set(
                    config.dns.servers
                        .filter((srv: any) => String(srv?.type || '').toLowerCase() === 'fakeip')
                        .map((srv: any) => String(srv?.tag || '').trim())
                        .filter(Boolean)
                );
                if (fakeipTags.size > 0) {
                    config.dns.servers = config.dns.servers.filter(
                        (srv: any) => String(srv?.type || '').toLowerCase() !== 'fakeip'
                    );
                    const fallbackDnsTag = config.dns.servers.some((srv: any) => srv?.tag === 'dns_proxy')
                        ? 'dns_proxy'
                        : (config.dns.final || 'dns_direct');
                    if (Array.isArray(config.dns.rules)) {
                        config.dns.rules = config.dns.rules.map((rule: any) => (
                            rule && typeof rule === 'object' && fakeipTags.has(String(rule.server || '').trim())
                                ? { ...rule, server: fallbackDnsTag }
                                : rule
                        ));
                    }
                    if (config.experimental?.cache_file && typeof config.experimental.cache_file === 'object') {
                        config.experimental.cache_file.store_fakeip = false;
                    }
                }
            }
        }
    }

    if (Array.isArray(config.inbounds) && (template.builtin === false || template.enableTun === true)) {
        const hasTun = config.inbounds.some((i: any) => i?.type === 'tun');
        if (!template.enableTun && hasTun) {
            config.inbounds = config.inbounds.filter((i: any) => i?.type !== 'tun');
        } else if (template.enableTun && !hasTun) {
            config.inbounds.push({
                type: 'tun',
                tag: 'tun-in',
                address: ['172.19.0.1/30'],
                auto_route: true,
                strict_route: true,
                stack: 'mixed',
            });
        }
    }

    const regions = template.regionAutoGroup
        ? matchRegionGroups(proxyTags, template.regionGroups)
        : [];
    const regionTags = regions.map((r) => r.name);

    if (Array.isArray(config.outbounds)) {
        const existingTags = new Set(config.outbounds.map((o: any) => String(o?.tag || '')));
        const mainSelectorTag = existingTags.has('🚀 节点选择')
            ? '🚀 节点选择'
            : (existingTags.has('PROXY') ? 'PROXY' : (existingTags.has('AUTO') ? 'AUTO' : 'DIRECT'));

        // Append region urltest groups and wire into main selector
        regions.forEach((r) => {
            if (!existingTags.has(r.name)) {
                config.outbounds.push({
                    type: 'urltest',
                    tag: r.name,
                    outbounds: r.proxies,
                    url: 'https://www.gstatic.com/generate_204',
                    interval: '10m',
                    tolerance: 50,
                });
                existingTags.add(r.name);
            }
        });

        const mainSelector = config.outbounds.find((o: any) => o?.tag === mainSelectorTag && o?.type === 'selector');
        if (mainSelector && Array.isArray(mainSelector.outbounds) && regionTags.length > 0) {
            const head = mainSelector.outbounds[0] === 'AUTO' || mainSelector.outbounds[0] === '⚡ 自动优选'
                ? [mainSelector.outbounds[0]]
                : [];
            const tail = mainSelector.outbounds.slice(head.length).filter((t: string) => !regionTags.includes(t));
            mainSelector.outbounds = [...head, ...regionTags, ...tail];
        }

        const extraRouteRules: any[] = [];
        const baseRoute = (outbound: string) => (isV112 ? { action: 'route', outbound } : { outbound });

        // Custom direct/proxy rules take top priority after sniff/dns
        const parsedDirect = (template.customDirectRules || [])
            .map(parseCustomRuleToken)
            .filter((item): item is ParsedCustomRule => item !== null);
        const parsedProxy = (template.customProxyRules || [])
            .map(parseCustomRuleToken)
            .filter((item): item is ParsedCustomRule => item !== null);

        const proxyRuleOutbound = template.basePreset === 'direct-nodes'
            ? (existingTags.has('⚡ 自动优选') ? '⚡ 自动优选' : (existingTags.has('AUTO') ? 'AUTO' : mainSelectorTag))
            : mainSelectorTag;

        extraRouteRules.push(...toSingboxRuleObjects(parsedDirect, 'DIRECT', isV112));
        extraRouteRules.push(...toSingboxRuleObjects(parsedProxy, proxyRuleOutbound, isV112));

        // Ensure remote rule_set entries exist for custom geoip/geosite rules in v1.12
        if (isV112 && config.route) {
            if (!Array.isArray(config.route.rule_set)) {
                config.route.rule_set = [];
            }
            const existingRuleSets = new Set(config.route.rule_set.map((rs: any) => String(rs?.tag || '')));
            for (const rule of [...parsedDirect, ...parsedProxy]) {
                if (rule.kind === 'geoip') {
                    const code = rule.value.toLowerCase();
                    const tag = `geoip-${code}`;
                    if (!existingRuleSets.has(tag)) {
                        config.route.rule_set.push({
                            type: 'remote',
                            tag,
                            format: 'binary',
                            url: `https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-${code}.srs`,
                            update_interval: '7d',
                        });
                        existingRuleSets.add(tag);
                    }
                } else if (rule.kind === 'geosite') {
                    const name = rule.value.toLowerCase();
                    const tag = `geosite-${name}`;
                    if (!existingRuleSets.has(tag)) {
                        config.route.rule_set.push({
                            type: 'remote',
                            tag,
                            format: 'binary',
                            url: `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-${name}.srs`,
                            update_interval: '7d',
                        });
                        existingRuleSets.add(tag);
                    }
                }
            }
        }

        if (template.basePreset === 'smart-routing') {
            if (template.featureGroups?.ai) {
                const aiTag = existingTags.has('🤖 AI 服务') ? '🤖 AI 服务' : '🤖 AI';
                if (!existingTags.has(aiTag)) {
                    config.outbounds.push({ type: 'selector', tag: aiTag, outbounds: [mainSelectorTag, ...regionTags, ...proxyTags] });
                    existingTags.add(aiTag);
                }
                extraRouteRules.push({ domain_suffix: AI_DOMAINS.map(formatSingboxDomainSuffix), ...baseRoute(aiTag) });
            } else if (template.builtin === false) {
                config.outbounds = config.outbounds.filter((o: any) => o?.tag !== '🤖 AI 服务' && o?.tag !== '🤖 AI');
                if (config.route && Array.isArray(config.route.rules)) {
                    config.route.rules = config.route.rules.filter((r: any) => r?.outbound !== '🤖 AI 服务' && r?.outbound !== '🤖 AI');
                }
            }
            if (template.featureGroups?.streaming) {
                const streamTag = existingTags.has('🎬 国际流媒体') ? '🎬 国际流媒体' : '🎬 Streaming';
                if (!existingTags.has(streamTag)) {
                    config.outbounds.push({ type: 'selector', tag: streamTag, outbounds: [mainSelectorTag, ...regionTags, ...proxyTags] });
                    existingTags.add(streamTag);
                }
                extraRouteRules.push({ domain_suffix: STREAMING_DOMAINS.map(formatSingboxDomainSuffix), ...baseRoute(streamTag) });
            } else if (template.builtin === false) {
                config.outbounds = config.outbounds.filter((o: any) => o?.tag !== '🎬 国际流媒体' && o?.tag !== '🎬 Streaming');
                if (config.route && Array.isArray(config.route.rules)) {
                    config.route.rules = config.route.rules.filter((r: any) => r?.outbound !== '🎬 国际流媒体' && r?.outbound !== '🎬 Streaming');
                }
            }
            if (template.featureGroups?.telegram) {
                const tgTag = '✈️ Telegram';
                if (!existingTags.has(tgTag)) {
                    config.outbounds.push({ type: 'selector', tag: tgTag, outbounds: [mainSelectorTag, ...regionTags, ...proxyTags] });
                    existingTags.add(tgTag);
                }
                extraRouteRules.push({ domain_suffix: TELEGRAM_DOMAINS.map(formatSingboxDomainSuffix), ...baseRoute(tgTag) });
                extraRouteRules.push({ ip_cidr: TELEGRAM_CIDRS, ...baseRoute(tgTag) });
            }
        }

        if (config.route && Array.isArray(config.route.rules)) {
            if (template.basePreset === 'global' || template.basePreset === 'direct-nodes') {
                // Keep only protocol preamble (sniff/dns/private IP) + custom rules
                const preambleRules = config.route.rules.filter((r: any) => (
                    r?.action === 'sniff'
                    || r?.protocol === 'dns'
                    || r?.action === 'hijack-dns'
                    || r?.ip_is_private === true
                ));
                config.route.rules = [...preambleRules, ...extraRouteRules];
                if (template.basePreset === 'direct-nodes') {
                    const autoTag = existingTags.has('⚡ 自动优选')
                        ? '⚡ 自动优选'
                        : (existingTags.has('AUTO') ? 'AUTO' : mainSelectorTag);
                    config.route.final = autoTag;
                } else {
                    config.route.final = mainSelectorTag;
                }
            } else if (extraRouteRules.length > 0) {
                const preambleCount = config.route.rules.findIndex((r: any) => r?.action !== 'sniff' && r?.protocol !== 'dns');
                const insertAt = preambleCount >= 0 ? preambleCount : config.route.rules.length;
                config.route.rules = [
                    ...config.route.rules.slice(0, insertAt),
                    ...extraRouteRules,
                    ...config.route.rules.slice(insertAt),
                ];
            }
        }
    }

    // Apply expert JSON override safely
    if (template.singboxOverrideJson) {
        try {
            const parsed = JSON.parse(template.singboxOverrideJson);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const extraRules = Array.isArray(parsed?.route?.rules) ? parsed.route.rules : null;
                const merged = deepMergeObjects(config, parsed);
                if (extraRules && Array.isArray(config?.route?.rules)) {
                    const preambleCount = config.route.rules.findIndex((r: any) => r?.action !== 'sniff' && r?.protocol !== 'dns' && r?.action !== 'hijack-dns');
                    const insertAt = preambleCount >= 0 ? preambleCount : config.route.rules.length;
                    merged.route = {
                        ...(merged.route || {}),
                        rules: [
                            ...config.route.rules.slice(0, insertAt),
                            ...extraRules,
                            ...config.route.rules.slice(insertAt),
                        ],
                    };
                }
                return merged;
            }
        } catch {
            // Fallback safely
        }
    }

    return config;
}

export function applyRuleTemplateToSurgeConfig(
    baseConfig: Record<string, any>,
    template: SubscriptionRuleTemplate,
    proxyNames: string[],
    options: { ruleSetMirrorPrefix?: string } = {}
): Record<string, any> {
    if (!baseConfig || !template) return baseConfig;
    const mirrorPrefix = normalizeMirrorPrefix(options.ruleSetMirrorPrefix);
    const config: Record<string, any> = JSON.parse(JSON.stringify(baseConfig));
    if (config.general && typeof config.general === 'object') {
        config.general.ipv6 = template.enableIpv6 !== false ? 'true' : 'false';
    }

    const regions = template.regionAutoGroup
        ? matchRegionGroups(proxyNames, template.regionGroups).map((r) => ({
            ...r,
            name: sanitizeSurgeGroupName(r.name),
        }))
        : [];
    const regionNames = regions.map((r) => r.name);
    const surgeProxyTarget = template.basePreset === 'direct-nodes' ? 'AUTO' : 'PROXY';

    const directRules = (template.customDirectRules || [])
        .map(parseCustomRuleToken)
        .filter((item): item is ParsedCustomRule => item !== null)
        .map((r) => toSurgeRuleLine(r, 'DIRECT', mirrorPrefix));
    const proxyRules = (template.customProxyRules || [])
        .map(parseCustomRuleToken)
        .filter((item): item is ParsedCustomRule => item !== null)
        .map((r) => toSurgeRuleLine(r, surgeProxyTarget, mirrorPrefix));

    const extraGroups: string[] = [];
    const featureRules: string[] = [];

    if (template.basePreset === 'smart-routing') {
        if (template.featureGroups?.ai) {
            extraGroups.push(`🤖 AI = select, PROXY, ${[...regionNames, ...proxyNames].join(', ')}`);
            AI_DOMAINS.forEach((d) => featureRules.push(`DOMAIN-SUFFIX,${d},🤖 AI`));
        }
        if (template.featureGroups?.streaming) {
            extraGroups.push(`🎬 Streaming = select, PROXY, ${[...regionNames, ...proxyNames].join(', ')}`);
            STREAMING_DOMAINS.forEach((d) => featureRules.push(`DOMAIN-SUFFIX,${d},🎬 Streaming`));
        }
        if (template.featureGroups?.telegram) {
            extraGroups.push(`✈️ Telegram = select, PROXY, ${[...regionNames, ...proxyNames].join(', ')}`);
            TELEGRAM_DOMAINS.forEach((d) => featureRules.push(`DOMAIN-SUFFIX,${d},✈️ Telegram`));
            TELEGRAM_CIDRS.forEach((c) => featureRules.push(`IP-CIDR,${c},✈️ Telegram,no-resolve`));
        }
    }

    regions.forEach((r) => {
        extraGroups.push(`${r.name} = url-test, ${r.proxies.join(', ')}, url=http://cp.cloudflare.com/generate_204, interval=300`);
    });

    if (Array.isArray(config.groups)) {
        if (regionNames.length > 0 && config.groups[0]?.startsWith('PROXY = select,')) {
            const hasAutoGroup = config.groups.some((g: string) => /^AUTO\s*=/i.test(String(g || '').trim()));
            if (template.basePreset === 'global' || !hasAutoGroup) {
                config.groups[0] = `PROXY = select, ${[...regionNames, ...proxyNames].join(', ')}`;
            } else {
                config.groups[0] = `PROXY = select, AUTO, ${[...regionNames, ...proxyNames, 'DIRECT'].join(', ')}`;
            }
        }
        config.groups = [...config.groups, ...extraGroups];
    }

    if (Array.isArray(config.rules)) {
        if (template.basePreset === 'global') {
            config.rules = [...directRules, ...proxyRules, 'FINAL,PROXY'];
        } else if (template.basePreset === 'direct-nodes') {
            config.rules = [...directRules, ...proxyRules, 'FINAL,AUTO'];
        } else {
            const finalLine = config.rules.find((line: string) => /^FINAL,/i.test(String(line))) || 'FINAL,PROXY';
            const nonFinal = config.rules.filter((line: string) => !/^FINAL,/i.test(String(line)));
            config.rules = [...directRules, ...proxyRules, ...featureRules, ...nonFinal, finalLine];
        }
    }

    // Apply Surge section-aware override safely (preserving rule order)
    if (template.surgeOverrideConf) {
        let section = '';
        const overrideRules: string[] = [];
        for (const rawLine of template.surgeOverrideConf.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith(';')) continue;
            if (line.startsWith('[') && line.endsWith(']')) {
                section = line.slice(1, -1).trim().toLowerCase();
                continue;
            }
            if (section === 'general') {
                const eqIdx = line.indexOf('=');
                if (eqIdx > 0 && config.general) {
                    config.general[line.slice(0, eqIdx).trim()] = line.slice(eqIdx + 1).trim();
                }
            } else if (section === 'proxy group' && Array.isArray(config.groups)) {
                config.groups.push(line);
            } else if (section === 'rule') {
                overrideRules.push(line);
            }
        }
        if (overrideRules.length > 0 && Array.isArray(config.rules)) {
            config.rules = [...overrideRules, ...config.rules];
        }
    }

    return config;
}
