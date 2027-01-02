import test from 'node:test';
import assert from 'node:assert/strict';
import { SubscriptionRuleTemplateStore, DEFAULT_REGION_GROUPS } from '../store/subscriptionRuleTemplateStore.js';
import {
    applyRuleTemplateToMihomoConfig,
    applyRuleTemplateToSingboxConfig,
    applyRuleTemplateToSurgeConfig,
    parseCustomRuleToken,
} from '../lib/subscriptionRuleCompiler.js';
import {
    buildMihomoConfigFromLinks,
    buildSingboxConfigFromLinks,
    buildSurgeConfigFromLinks,
} from '../routes/subscriptions.js';

const SAMPLE_LINKS = [
    'vless://11111111-1111-4111-8111-111111111111@hk.example.com:443?security=tls&type=ws&path=%2Fws#%F0%9F%87%AD%F0%9F%87%B0%20HK-Edge',
    'trojan://secretpass@jp.example.com:443?security=tls&sni=jp.example.com#%F0%9F%87%AF%F0%9F%87%B5%20JP-Tokyo',
    'trojan://secretpass@us.example.com:443?security=tls&sni=us.example.com#%F0%9F%87%BA%F0%9F%87%B8%20US-West',
];

test('parseCustomRuleToken classifies domains, CIDRs, and explicit rule prefixes', () => {
    assert.deepEqual(parseCustomRuleToken('company.internal'), { kind: 'domain_suffix', value: 'company.internal', raw: 'company.internal' });
    assert.deepEqual(parseCustomRuleToken('10.20.0.0/16'), { kind: 'ip_cidr', value: '10.20.0.0/16', raw: '10.20.0.0/16' });
    assert.deepEqual(parseCustomRuleToken('DOMAIN-KEYWORD,openai'), { kind: 'domain_keyword', value: 'openai', raw: 'DOMAIN-KEYWORD,openai' });
});

test('SubscriptionRuleTemplateStore validates overrides, protects built-in presets, and resolves end-user visibility', () => {
    const store = new SubscriptionRuleTemplateStore();
    store.resetForTests();

    assert.throws(() => store.remove('smart-routing'), /不可删除/);
    assert.throws(() => store.create({ name: 'BadJSON', singboxOverrideJson: '{invalid' }), /syntax error/i);
    assert.throws(() => store.create({ name: 'BadRegex', regionGroups: [{ id: 'x', name: 'Bad', pattern: '[unclosed' }] }), /regex/i);

    const created = store.create({
        name: 'Team Custom Split',
        basePreset: 'smart-routing',
        allowEndUserSelect: false,
        customDirectRules: ['corp.internal', '10.88.0.0/16'],
        customProxyRules: ['special.dev'],
        enableTun: true,
        dnsMode: 'redir-host',
        singboxOverrideJson: '{"log":{"level":"warn"}}',
        mihomoOverrideYaml: 'log-level: warning\nrules:\n  - DOMAIN,pinned.example.com,DIRECT',
    }, 'tester');

    assert.equal(created.builtin, false);
    assert.equal(created.enableTun, true);

    // End-user cannot pick a hidden template unless bound by policy
    const fallback = store.resolveTemplate({ requestedTemplateId: created.id, isEndUser: true });
    assert.equal(fallback.id, 'smart-routing');
    const bound = store.resolveTemplate({ requestedTemplateId: created.id, userPolicyTemplateId: created.id, isEndUser: true });
    assert.equal(bound.id, created.id);

    assert.equal(store.remove(created.id), true);
});

test('rule compiler produces valid Mihomo, sing-box, and Surge configs with regions, feature groups, custom rules, and overrides', () => {
    const customTemplate = {
        id: 'tpl-test',
        name: 'Team Pro',
        description: 'Custom split',
        builtin: false,
        basePreset: 'smart-routing',
        allowEndUserSelect: true,
        regionAutoGroup: true,
        regionGroups: DEFAULT_REGION_GROUPS,
        featureGroups: { ai: true, streaming: true, telegram: true },
        customDirectRules: ['corp.internal', '10.99.0.0/16'],
        customProxyRules: ['work.global'],
        dnsMode: 'redir-host',
        enableTun: true,
        enableIpv6: false,
        mihomoOverrideYaml: 'log-level: warning\nrules:\n  - DOMAIN,top.example.com,DIRECT',
        singboxOverrideJson: JSON.stringify({ log: { level: 'warn' } }),
        surgeOverrideConf: '[Rule]\nDOMAIN,surge-top.example.com,DIRECT',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        updatedBy: 'admin',
    };

    // Mihomo YAML
    const mihomoYaml = buildMihomoConfigFromLinks(SAMPLE_LINKS, '', 'rules', customTemplate);
    assert.match(mihomoYaml, /log-level: warning/);
    assert.match(mihomoYaml, /enhanced-mode: redir-host/);
    assert.match(mihomoYaml, /tun:/);
    assert.match(mihomoYaml, /香港节点/);
    assert.match(mihomoYaml, /🤖 AI/);
    assert.match(mihomoYaml, /DOMAIN-SUFFIX,corp\.internal,DIRECT/);
    assert.match(mihomoYaml, /IP-CIDR,10\.99\.0\.0\/16,DIRECT,no-resolve/);
    assert.match(mihomoYaml, /DOMAIN,top\.example\.com,DIRECT/);

    // sing-box JSON
    const singboxRaw = buildSingboxConfigFromLinks(SAMPLE_LINKS, { version: '1.12', ruleTemplate: customTemplate });
    const singboxObj = JSON.parse(singboxRaw);
    assert.equal(singboxObj.log?.level, 'warn');
    assert.equal(singboxObj.dns?.strategy, 'ipv4_only');
    assert.equal(singboxObj.dns?.servers?.some((s) => s.type === 'fakeip'), false);
    assert.equal(singboxObj.dns?.rules?.some((r) => r.server === 'dns_fakeip'), false);
    assert.equal(singboxObj.experimental?.cache_file?.store_fakeip, false);
    assert.ok(singboxObj.outbounds.some((o) => o.tag === '🇭🇰 香港节点' && o.type === 'urltest'));
    assert.ok(singboxObj.outbounds.some((o) => o.tag === '🤖 AI' && o.type === 'selector'));
    assert.equal(singboxObj.outbounds.some((o) => o.type === 'block'), false);
    assert.ok(singboxObj.route.rules.some((r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('corp.internal')));
    assert.ok(singboxObj.route.rules.some((r) => Array.isArray(r.ip_cidr) && r.ip_cidr.includes('10.99.0.0/16')));

    // Surge CONF (note VLESS is skipped by Surge builder, Trojan JP & US remain)
    const surgeConf = buildSurgeConfigFromLinks(SAMPLE_LINKS, '', 'rules', customTemplate);
    assert.match(surgeConf, /ipv6 = false/);
    assert.match(surgeConf, /日本节点 = url-test/);
    assert.match(surgeConf, /🤖 AI = select/);
    assert.match(surgeConf, /DOMAIN,surge-top\.example\.com,DIRECT/);
    assert.match(surgeConf, /DOMAIN-SUFFIX,corp\.internal,DIRECT/);

    // Direct helper sanity check
    const directApplied = applyRuleTemplateToMihomoConfig({ dns: {}, rules: ['MATCH,PROXY'] }, customTemplate, ['🇭🇰 HK-Edge']);
    assert.equal(directApplied.ipv6, false);
    const sbApplied = applyRuleTemplateToSingboxConfig({ dns: {}, inbounds: [], outbounds: [{ type: 'selector', tag: 'PROXY', outbounds: ['🇭🇰 HK-Edge'] }], route: { rules: [] } }, customTemplate, ['🇭🇰 HK-Edge'], '1.12');
    assert.ok(sbApplied.inbounds.some((i) => i.type === 'tun'));
    const sgApplied = applyRuleTemplateToSurgeConfig({ general: {}, groups: ['PROXY = select, AUTO, DIRECT'], rules: ['FINAL,PROXY'] }, customTemplate, ['🇺🇸 US-West']);
    assert.ok(sgApplied.groups.some((g) => g.includes('美国节点')));
});

test('global and direct-nodes presets apply cleanly across sing-box and Surge without keeping CN split rules', () => {
    const globalTemplate = {
        id: 'global',
        name: '全局代理',
        description: '',
        builtin: true,
        basePreset: 'global',
        allowEndUserSelect: true,
        regionAutoGroup: true,
        regionGroups: DEFAULT_REGION_GROUPS,
        featureGroups: { ai: false, streaming: false, telegram: false },
        customDirectRules: ['office.internal'],
        customProxyRules: [],
        dnsMode: 'fake-ip',
        enableTun: false,
        enableIpv6: true,
        mihomoOverrideYaml: '',
        singboxOverrideJson: '',
        surgeOverrideConf: '',
    };

    const sbGlobal = JSON.parse(buildSingboxConfigFromLinks(SAMPLE_LINKS, { version: '1.12', ruleTemplate: globalTemplate }));
    assert.equal(sbGlobal.route.rules.some((r) => Array.isArray(r.rule_set) && r.rule_set.some((rs) => String(rs).includes('cn'))), false);
    assert.ok(sbGlobal.route.rules.some((r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('office.internal')));

    const sgGlobal = buildSurgeConfigFromLinks(SAMPLE_LINKS, '', 'rules', globalTemplate);
    assert.match(sgGlobal, /DOMAIN-SUFFIX,office\.internal,DIRECT/);
    assert.match(sgGlobal, /FINAL,PROXY/);
    assert.doesNotMatch(sgGlobal, /GEOIP,CN,DIRECT/);
    // Global preset has no AUTO group, so PROXY = select must not reference a missing AUTO group
    assert.doesNotMatch(sgGlobal, /^PROXY = select, AUTO,/m);

    const directNodesTemplate = { ...globalTemplate, id: 'direct-nodes', basePreset: 'direct-nodes' };
    const sgDirectNodes = buildSurgeConfigFromLinks(SAMPLE_LINKS, '', 'rules', directNodesTemplate);
    assert.match(sgDirectNodes, /FINAL,AUTO/);
});

test('direct-nodes customProxyRules avoid dangling PROXY, Surge overrides preserve order, and store guards ReDoS/commas', () => {
    const store = new SubscriptionRuleTemplateStore();
    store.resetForTests();

    assert.throws(
        () => store.create({ name: 'ReDoS', regionGroups: [{ id: 'r1', name: 'Bad', pattern: '(a+)+$' }] }),
        /unsafe/i
    );

    const created = store.create({
        name: 'Direct With Custom Proxy',
        basePreset: 'direct-nodes',
        regionAutoGroup: true,
        regionGroups: [{ id: 'jp', name: 'JP, = Fast', pattern: 'JP|Japan' }],
        featureGroups: { ai: false, streaming: false, telegram: false },
        customDirectRules: 'DOMAIN-KEYWORD,corp\nIP-CIDR,10.0.0.0/8',
        customProxyRules: 'DOMAIN-SUFFIX,openai.com\nDOMAIN-KEYWORD,claude',
        surgeOverrideConf: '[Rule]\nDOMAIN,first.example.com,DIRECT\nDOMAIN,second.example.com,DIRECT',
    }, 'tester');

    assert.deepEqual(created.customDirectRules, ['DOMAIN-KEYWORD,corp', 'IP-CIDR,10.0.0.0/8']);
    assert.deepEqual(created.customProxyRules, ['DOMAIN-SUFFIX,openai.com', 'DOMAIN-KEYWORD,claude']);

    const mihomoYaml = buildMihomoConfigFromLinks(SAMPLE_LINKS, '', 'rules', created);
    assert.match(mihomoYaml, /DOMAIN-SUFFIX,openai\.com,AUTO/);
    assert.doesNotMatch(mihomoYaml, /DOMAIN-SUFFIX,openai\.com,PROXY/);

    const sb112 = JSON.parse(buildSingboxConfigFromLinks(SAMPLE_LINKS, { version: '1.12', ruleTemplate: created }));
    const openaiRule = sb112.route.rules.find((r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('openai.com'));
    assert.ok(openaiRule);
    assert.equal(openaiRule.outbound, 'AUTO');

    const surgeConf = buildSurgeConfigFromLinks(SAMPLE_LINKS, '', 'rules', created);
    assert.match(surgeConf, /DOMAIN-SUFFIX,openai\.com,AUTO/);
    assert.doesNotMatch(surgeConf, /DOMAIN-SUFFIX,openai\.com,PROXY/);
    assert.match(surgeConf, /^JP Fast = url-test,/m);
    const firstIdx = surgeConf.indexOf('DOMAIN,first.example.com,DIRECT');
    const secondIdx = surgeConf.indexOf('DOMAIN,second.example.com,DIRECT');
    assert.ok(firstIdx > -1 && secondIdx > firstIdx, 'Surge override rules must preserve declaration order');
});

