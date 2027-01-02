import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_DATA_DIR = path.join(os.tmpdir(), `nms-subscriptions-route-test-${process.pid}-${Date.now()}`);
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-key-for-subscription-routes';

after(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
        fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
});

const {
    buildClientLink,
    buildHappLinks,
    buildHysteria2Link,
    buildMasqueLink,
    buildTuicLink,
    buildSubscriptionUserInfoHeader,
    buildMihomoConfigFromLinks,
    buildSurgeConfigFromLinks,
    buildSingboxConfigFromLinks,
    buildSubscriptionUrls,
    buildRequestScopedSubscriptionUrls,
    buildXhttpExtra,
    getPublicSubCacheEntry,
    getPublicSubCacheSize,
    invalidatePublicSubCache,
    mergeInboundClientEntries,
    normalizeEchConfigBase64,
    normalizeSubscriptionFormat,
    resolveFormatForUserAgent,
    resolvePublicBase,
    resolveSingboxConfigVersion,
    selectNativeSubIds,
    setPublicSubCacheEntry,
    summarizeSubscriptionUsage,
    sortInboundsForServer,
    sortServersForSubscription,
    verifyPublicTokenRequest,
} = await import('../routes/subscriptions.js');
const { default: systemSettingsStore } = await import('../store/systemSettingsStore.js');
const { default: subscriptionTokenStore } = await import('../store/subscriptionTokenStore.js');

const vmessPayload = Buffer.from(JSON.stringify({
    v: '2',
    ps: 'NODE-A',
    add: 'edge.example.com',
    port: '443',
    id: '11111111-1111-1111-1111-111111111111',
    aid: '0',
    scy: 'auto',
    net: 'ws',
    host: 'cdn.example.com',
    path: '/ws',
    tls: 'tls',
    sni: 'sni.example.com',
})).toString('base64');

const vmessLink = `vmess://${vmessPayload}`;
const vlessLink = 'vless://22222222-2222-2222-2222-222222222222@reality.example.com:443?type=ws&security=reality&encryption=none&path=%2Fvless&host=cdn.example.com&sni=target.example.com&pbk=public-key-123&fp=chrome&sid=abcd#NODE-B';
const trojanLink = 'trojan://trojan-pass@trojan.example.com:443?type=ws&security=tls&path=%2Ftr&host=cdn.example.com&sni=trojan.example.com#NODE-T';
const ssObfsLink = 'ss://YWVzLTEyOC1nY206dGVzdC1wYXNzd29yZC0xMjM0@test.example.com:8388/?plugin=simple-obfs%3Bobfs%3Dhttp%3Bobfs-host%3Dcdn.example.com#NODE-SS';
const ssV2rayLink = 'ss://Y2hhY2hhMjAtaWV0Zi1wb2x5MTMwNTp0ZXN0LXBhc3N3b3Jk@example.com:443/?plugin=v2ray-plugin%3Bmode%3Dwebsocket%3Bhost%3Dexample.com%3Bpath%3D%2Fv2ray%3Btls#NODE-SS2';
const hy2Link = 'hy2://hy2-secret@hy2.example.com:8443?alpn=h3&sni=hy2.example.com&ports=8443,8444&hop-interval=120&upmbps=50&downmbps=100#NODE-C';
const tuicLink = 'tuic://33333333-3333-3333-3333-333333333333:tuic-pass@tuic.example.com:443?congestion_control=bbr&sni=tuic.example.com&alpn=h3&udp-relay-mode=native#NODE-D';

function parseYamlScalar(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    if (text === 'null') return null;
    if (text === 'true') return true;
    if (text === 'false') return false;
    if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
    if (text.startsWith('"')) return JSON.parse(text);
    return text;
}

function countIndent(line) {
    return line.length - line.trimStart().length;
}

function parseGeneratedYamlBlock(lines, startIndex = 0, indent = 0) {
    const line = lines[startIndex];
    const trimmed = line?.slice(indent) || '';
    if (trimmed.startsWith('-')) {
        const items = [];
        let index = startIndex;
        while (index < lines.length) {
            const currentLine = lines[index];
            if (!currentLine.trim()) {
                index += 1;
                continue;
            }
            const currentIndent = countIndent(currentLine);
            if (currentIndent < indent) break;
            const currentTrimmed = currentLine.slice(indent);
            if (!currentTrimmed.startsWith('-')) break;
            const remainder = currentTrimmed.slice(1).trimStart();
            if (remainder) {
                items.push(parseYamlScalar(remainder));
                index += 1;
                continue;
            }
            const parsedChild = parseGeneratedYamlBlock(lines, index + 1, indent + 2);
            items.push(parsedChild.value);
            index = parsedChild.nextIndex;
        }
        return { value: items, nextIndex: index };
    }

    const objectValue = {};
    let index = startIndex;
    while (index < lines.length) {
        const currentLine = lines[index];
        if (!currentLine.trim()) {
            index += 1;
            continue;
        }
        const currentIndent = countIndent(currentLine);
        if (currentIndent < indent) break;
        const currentTrimmed = currentLine.slice(indent);
        if (currentTrimmed.startsWith('-')) break;
        const separatorIndex = currentTrimmed.indexOf(':');
        if (separatorIndex < 0) {
            index += 1;
            continue;
        }
        const key = currentTrimmed.slice(0, separatorIndex);
        const remainder = currentTrimmed.slice(separatorIndex + 1).trimStart();
        if (remainder) {
            objectValue[key] = parseYamlScalar(remainder);
            index += 1;
            continue;
        }
        const parsedChild = parseGeneratedYamlBlock(lines, index + 1, indent + 2);
        objectValue[key] = parsedChild.value;
        index = parsedChild.nextIndex;
    }
    return { value: objectValue, nextIndex: index };
}

function parseGeneratedYaml(yamlText) {
    const normalized = String(yamlText || '')
        .split('\n')
        .filter((line) => line.trim() && !line.startsWith('#SUBSCRIBED '));
    return parseGeneratedYamlBlock(normalized, 0, 0).value;
}

function buildExpectedExternalUrl(baseUrl, format, sourceUrl, configUrl) {
    const params = new URLSearchParams({
        target: format,
        url: sourceUrl,
        config: configUrl,
    });
    return `${baseUrl}/sub?${params.toString()}`;
}

function buildExpectedWorkerDirectUrl(baseUrl, format, sourceUrl, query = {}) {
    const params = new URLSearchParams({
        ...query,
        config: sourceUrl,
        ua: Object.prototype.hasOwnProperty.call(query, 'ua') ? query.ua : '',
        customRules: Object.prototype.hasOwnProperty.call(query, 'customRules') ? query.customRules : '[]',
    });
    return `${baseUrl}/${format}?${params.toString()}`;
}

describe('subscription native fallback selection', () => {
    it('returns all unique subIds in native mode', () => {
        assert.deepEqual(
            selectNativeSubIds('native', [' sub-a ', 'sub-b', 'sub-a'], ['sub-c']),
            ['sub-a', 'sub-b']
        );
    });

    it('returns only fallback subIds in auto mode', () => {
        assert.deepEqual(
            selectNativeSubIds('auto', ['sub-a', 'sub-b'], [' sub-b ', 'sub-c', '']),
            ['sub-b', 'sub-c']
        );
    });

    it('does not request native links in reconstructed-only mode', () => {
        assert.deepEqual(
            selectNativeSubIds('reconstructed', ['sub-a'], ['sub-b']),
            []
        );
    });
});

describe('subscription ordering', () => {
    it('sorts inbounds with the persisted inbound order so user subscriptions follow inbound management order', () => {
        systemSettingsStore.setInboundOrder('server-a', ['inbound-2', 'inbound-1']);

        const sorted = sortInboundsForServer('server-a', [
            { id: 'inbound-1', remark: 'Node 1' },
            { id: 'inbound-2', remark: 'Node 2' },
            { id: 'inbound-3', remark: 'Node 3' },
        ]);

        assert.deepEqual(sorted.map((item) => item.id), ['inbound-2', 'inbound-1', 'inbound-3']);
    });

    it('sorts servers with the persisted server order before merging subscription links', () => {
        systemSettingsStore.setServerOrder(['server-b', 'server-a']);

        const sorted = sortServersForSubscription([
            { id: 'server-a', name: 'Alpha' },
            { id: 'server-b', name: 'Beta' },
            { id: 'server-c', name: 'Gamma' },
        ]);

        assert.deepEqual(sorted.map((item) => item.id), ['server-b', 'server-a', 'server-c']);
    });
});

describe('subscription usage summary', () => {
    it('merges clientStats into inbound clients so used traffic follows the latest panel counters', () => {
        const clients = mergeInboundClientEntries({
            settings: JSON.stringify({
                clients: [
                    { id: 'uuid-a', email: 'alice@example.com', totalGB: 2048, expiryTime: 2000 },
                ],
            }),
            clientStats: [
                { id: 'uuid-a', email: 'alice@example.com', up: 300, down: 500 },
            ],
        });

        assert.deepEqual(clients, [
            {
                id: 'uuid-a',
                email: 'alice@example.com',
                totalGB: 2048,
                expiryTime: 2000,
                up: 300,
                down: 500,
            },
        ]);
    });

    it('builds used, remaining, and expiry summary from matched entries without affecting subscription urls', () => {
        const summary = summarizeSubscriptionUsage([
            { entry: { up: 300, down: 500, totalGB: 2048, expiryTime: 4000 } },
            { entry: { up: 100, down: 200, totalGB: 1024, expiryTime: 3000 } },
        ]);

        assert.equal(summary.uploadTrafficBytes, 400);
        assert.equal(summary.downloadTrafficBytes, 700);
        assert.equal(summary.usedTrafficBytes, 1100);
        assert.equal(summary.trafficLimitBytes, 3072);
        assert.equal(summary.remainingTrafficBytes, 1972);
        assert.equal(summary.expiryTime, 3000);
    });

    it('formats the standard subscription-userinfo header without changing the existing subscription url scheme', () => {
        const header = buildSubscriptionUserInfoHeader({
            uploadTrafficBytes: 400,
            downloadTrafficBytes: 700,
            trafficLimitBytes: 3072,
            expiryTime: 3000,
        });

        assert.equal(header, 'upload=400; download=700; total=3072; expire=3');
    });
});

describe('subscription response formats', () => {
    it('normalizes supported output formats', () => {
        assert.equal(normalizeSubscriptionFormat('clash'), 'clash');
        assert.equal(normalizeSubscriptionFormat('mihomo'), 'clash');
        assert.equal(normalizeSubscriptionFormat('singbox'), 'singbox');
        assert.equal(normalizeSubscriptionFormat('surge'), 'surge');
        assert.equal(normalizeSubscriptionFormat('raw'), 'raw');
        assert.equal(normalizeSubscriptionFormat('encoded'), 'encoded');
        assert.equal(normalizeSubscriptionFormat('something-else'), 'encoded');
    });
});

describe('subscription xhttp share links', () => {
    it('emits xhttp padding and extra params for vless links', () => {
        const diagnostics = [];
        const link = buildClientLink({
            server: { url: 'https://edge.example.com' },
            inbound: {
                protocol: 'vless',
                port: 443,
                remark: 'XHTTP',
                settings: JSON.stringify({ encryption: 'none' }),
            },
            client: {
                id: '22222222-2222-2222-2222-222222222222',
                email: 'alice@example.com',
            },
            settings: {},
            stream: {
                network: 'xhttp',
                security: 'tls',
                tlsSettings: { serverName: 'sni.example.com' },
                xhttpSettings: {
                    path: '/xhttp',
                    mode: 'packet-up',
                    xPaddingBytes: '100-200',
                    sessionKey: 'session-secret',
                    headers: [
                        { name: 'Host', value: 'cdn.example.com' },
                        { name: 'X-Client-Key', value: 'client-key' },
                    ],
                },
            },
            diagnostics,
        });

        assert.equal(diagnostics.length, 0);
        const parsed = new URL(link);
        assert.equal(parsed.searchParams.get('path'), '/xhttp');
        assert.equal(parsed.searchParams.get('host'), 'cdn.example.com');
        assert.equal(parsed.searchParams.get('mode'), 'packet-up');
        assert.equal(parsed.searchParams.get('x_padding_bytes'), '100-200');
        assert.deepEqual(JSON.parse(parsed.searchParams.get('extra')), {
            xPaddingBytes: '100-200',
            mode: 'packet-up',
            sessionKey: 'session-secret',
            headers: {
                'X-Client-Key': 'client-key',
            },
        });
    });

    it('flattens xhttp extra fields into vmess link objects', () => {
        const diagnostics = [];
        const link = buildClientLink({
            server: { url: 'https://edge.example.com' },
            inbound: {
                protocol: 'vmess',
                port: 443,
                remark: 'VMess XHTTP',
            },
            client: {
                id: '11111111-1111-1111-1111-111111111111',
                email: 'alice@example.com',
            },
            settings: {},
            stream: {
                network: 'xhttp',
                security: 'none',
                xhttpSettings: {
                    path: '/vmess-xhttp',
                    host: 'cdn.example.com',
                    mode: 'stream-up',
                    xPaddingBytes: '10-20',
                    seqKey: 'seq-secret',
                },
            },
            diagnostics,
        });

        const payload = JSON.parse(Buffer.from(link.slice('vmess://'.length), 'base64').toString('utf8'));
        assert.equal(payload.net, 'xhttp');
        assert.equal(payload.path, '/vmess-xhttp');
        assert.equal(payload.host, 'cdn.example.com');
        assert.equal(payload.type, 'stream-up');
        assert.equal(payload.x_padding_bytes, '10-20');
        assert.equal(payload.xPaddingBytes, '10-20');
        assert.equal(payload.seqKey, 'seq-secret');
        assert.deepEqual(buildXhttpExtra({ headers: { Host: 'ignored', 'X-Test': 'ok' } }), {
            headers: { 'X-Test': 'ok' },
        });
    });
});

describe('subscription hysteria2 share links', () => {
    it('generates hysteria2 link from inbound client data', () => {
        const diagnostics = [];
        const link = buildClientLink({
            server: { url: 'https://hy2.example.com' },
            inbound: {
                protocol: 'hysteria2',
                port: 8443,
                remark: 'HY2-NODE',
            },
            client: {
                password: 'secret-password',
                email: 'user@example.com',
            },
            settings: {
                obfs: {
                    type: 'salamander',
                    password: 'obfs-password',
                },
            },
            stream: {
                tlsSettings: {
                    serverName: 'sni.example.com',
                    alpn: ['h3'],
                    allowInsecure: true,
                },
            },
            diagnostics,
        });

        assert.equal(diagnostics.length, 0);
        assert.ok(link.startsWith('hysteria2://secret-password@hy2.example.com:8443'));
        const parsed = new URL(link);
        assert.equal(parsed.searchParams.get('sni'), 'sni.example.com');
        assert.equal(parsed.searchParams.get('alpn'), 'h3');
        assert.equal(parsed.searchParams.get('insecure'), '1');
        assert.equal(parsed.searchParams.get('obfs'), 'salamander');
        assert.equal(parsed.searchParams.get('obfs-password'), 'obfs-password');
        assert.ok(decodeURIComponent(parsed.hash).includes('HY2-NODE'));
    });
});

describe('subscription tuic share links', () => {
    it('generates tuic link from inbound client data', () => {
        const diagnostics = [];
        const link = buildClientLink({
            server: { url: 'https://tuic.example.com' },
            inbound: {
                protocol: 'tuic',
                port: 9443,
                remark: 'TUIC-NODE',
            },
            client: {
                uuid: '550e8400-e29b-41d4-a716-446655440000',
                password: 'tuic-password',
                email: 'user@example.com',
            },
            settings: {
                congestion_control: 'bbr',
            },
            stream: {
                tlsSettings: {
                    serverName: 'sni.tuic.example.com',
                    alpn: ['h3'],
                    allowInsecure: true,
                },
            },
            diagnostics,
        });

        assert.equal(diagnostics.length, 0);
        assert.ok(link.startsWith('tuic://550e8400-e29b-41d4-a716-446655440000:tuic-password@tuic.example.com:9443'));
        const parsed = new URL(link);
        assert.equal(parsed.searchParams.get('sni'), 'sni.tuic.example.com');
        assert.equal(parsed.searchParams.get('alpn'), 'h3');
        assert.equal(parsed.searchParams.get('allow_insecure'), '1');
        assert.equal(parsed.searchParams.get('congestion_control'), 'bbr');
        assert.ok(decodeURIComponent(parsed.hash).includes('TUIC-NODE'));
    });
});

describe('subscription links for 3x-ui v3 hysteria and native tuic', () => {
    it('builds a hysteria2 link from a protocol "hysteria" version 2 inbound', () => {
        const diagnostics = [];
        const link = buildClientLink({
            server: { url: 'https://hy.example.com' },
            inbound: { protocol: 'hysteria', port: 443, remark: 'HY-V3' },
            client: { auth: 'auth-secret', email: 'user@example.com' },
            settings: { version: 2 },
            stream: {
                network: 'hysteria',
                security: 'tls',
                tlsSettings: { serverName: 'hy.example.com', alpn: ['h3'], settings: { fingerprint: 'chrome' } },
                hysteriaSettings: { version: 2, udpIdleTimeout: 60 },
                finalmask: {
                    udp: [
                        { type: 'salamander', settings: { password: 'mask-pass' } },
                        { type: 'udphop', settings: { remotePorts: '20000-30000' } },
                    ],
                },
            },
            diagnostics,
        });

        assert.equal(diagnostics.length, 0);
        assert.ok(link.startsWith('hysteria2://auth-secret@hy.example.com:443'));
        const parsed = new URL(link);
        assert.equal(parsed.searchParams.get('sni'), 'hy.example.com');
        assert.equal(parsed.searchParams.get('fp'), 'chrome');
        assert.equal(parsed.searchParams.get('obfs'), 'salamander');
        assert.equal(parsed.searchParams.get('obfs-password'), 'mask-pass');
        assert.equal(parsed.searchParams.get('mport'), '20000-30000');
    });

    it('reads native tuic options from settings.server', () => {
        const diagnostics = [];
        const link = buildClientLink({
            server: { url: 'https://tuic.example.com' },
            inbound: { protocol: 'tuic', port: 8443, remark: 'TUIC-V3' },
            client: { uuid: '550e8400-e29b-41d4-a716-446655440000', password: 'pw', email: 'user@example.com' },
            settings: { server: { sni: 'native.tuic.example.com', alpn: ['h3'], congestion_control: 'cubic', udp_relay_mode: 'quic' } },
            stream: {},
            diagnostics,
        });

        assert.equal(diagnostics.length, 0);
        const parsed = new URL(link);
        assert.equal(parsed.searchParams.get('sni'), 'native.tuic.example.com');
        assert.equal(parsed.searchParams.get('congestion_control'), 'cubic');
        assert.equal(parsed.searchParams.get('udp_relay_mode'), 'quic');
    });
});

describe('subscription url generation', () => {
    it('builds core subscription variants from the token url', () => {
        const urls = buildSubscriptionUrls(
            'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
            'auto',
            ''
        );

        assert.equal(urls.subscriptionUrl, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value');
        assert.equal(urls.subscriptionUrlRaw, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=raw');
        assert.equal(urls.subscriptionUrlClash, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=clash');
        assert.equal(urls.subscriptionUrlMihomo, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=clash');
        assert.equal(urls.subscriptionUrlSingbox, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=singbox');
        assert.equal(urls.subscriptionUrlSurge, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=surge');
    });

    it('wraps client-specific subscription links with an external converter when configured', () => {
        const urls = buildSubscriptionUrls(
            'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
            'auto',
            '',
            {
                converterBaseUrl: 'https://converter.example.com/',
                converterClashConfigUrl: 'https://worker.example.com/subconverter?selectedRules=balanced',
                converterSingboxConfigUrl: 'https://worker.example.com/subconverter?selectedRules=comprehensive',
                converterSurgeConfigUrl: 'https://worker.example.com/subconverter?selectedRules=minimal',
            }
        );

        assert.equal(urls.subscriptionUrlRaw, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=raw');
        assert.equal(
            urls.subscriptionUrlClash,
            buildExpectedExternalUrl(
                'https://converter.example.com',
                'clash',
                'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=raw',
                'https://worker.example.com/subconverter?selectedRules=balanced'
            )
        );
        assert.equal(
            urls.subscriptionUrlSingbox,
            buildExpectedExternalUrl(
                'https://converter.example.com',
                'singbox',
                'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=raw',
                'https://worker.example.com/subconverter?selectedRules=comprehensive'
            )
        );
        assert.equal(
            urls.subscriptionUrlSurge,
            buildExpectedExternalUrl(
                'https://converter.example.com',
                'surge',
                'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=raw',
                'https://worker.example.com/subconverter?selectedRules=minimal'
            )
        );
        assert.equal(urls.subscriptionConverterConfigured, true);
    });

    it('falls back per target when a matching converter config url is missing', () => {
        const urls = buildSubscriptionUrls(
            'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
            'auto',
            '',
            {
                converterBaseUrl: 'https://converter.example.com/',
                converterClashConfigUrl: 'https://worker.example.com/subconverter?selectedRules=balanced',
            }
        );

        assert.equal(
            urls.subscriptionUrlClash,
            buildExpectedExternalUrl(
                'https://converter.example.com',
                'clash',
                'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=raw',
                'https://worker.example.com/subconverter?selectedRules=balanced'
            )
        );
        assert.equal(urls.subscriptionUrlSingbox, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=singbox');
        assert.equal(urls.subscriptionUrlSurge, 'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=surge');
        assert.equal(urls.subscriptionConverterConfigured, true);
    });

    it('uses direct worker endpoints when converter base and subconverter config share the same origin', () => {
        const urls = buildSubscriptionUrls(
            'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
            'auto',
            '',
            {
                converterBaseUrl: 'https://worker.example.com/',
                converterClashConfigUrl: 'https://worker.example.com/subconverter?selectedRules=balanced',
                converterSingboxConfigUrl: 'https://worker.example.com/subconverter?selectedRules=comprehensive&group_by_country=true',
                converterSurgeConfigUrl: 'https://worker.example.com/subconverter?selectedRules=minimal&include_auto_select=false',
            }
        );

        assert.equal(
            urls.subscriptionUrlClash,
            buildExpectedWorkerDirectUrl(
                'https://worker.example.com',
                'clash',
                'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
                { selectedRules: 'balanced' }
            )
        );
        assert.equal(
            urls.subscriptionUrlSingbox,
            buildExpectedWorkerDirectUrl(
                'https://worker.example.com',
                'singbox',
                'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
                { selectedRules: 'comprehensive', group_by_country: 'true' }
            )
        );
        assert.equal(
            urls.subscriptionUrlSurge,
            buildExpectedWorkerDirectUrl(
                'https://worker.example.com',
                'surge',
                'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
                { selectedRules: 'minimal', include_auto_select: 'false' }
            )
        );
        assert.equal(urls.subscriptionConverterConfigured, true);
    });

    it('normalizes converter base urls that already include a target path or /sub', () => {
        const fromSubPath = buildSubscriptionUrls(
            'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
            'auto',
            '',
            {
                converterBaseUrl: 'https://converter.example.com/sub',
                converterClashConfigUrl: 'https://worker.example.com/subconverter?selectedRules=balanced',
            }
        );
        const fromLegacyTargetPath = buildSubscriptionUrls(
            'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
            'auto',
            '',
            {
                converterBaseUrl: 'https://converter.example.com/clash',
                converterClashConfigUrl: 'https://worker.example.com/subconverter?selectedRules=balanced',
            }
        );

        const expected = buildExpectedExternalUrl(
            'https://converter.example.com',
            'clash',
            'https://new.example.com/api/subscriptions/public/t/token-id/token-value?format=raw',
            'https://worker.example.com/subconverter?selectedRules=balanced'
        );

        assert.equal(fromSubPath.subscriptionUrlClash, expected);
        assert.equal(fromLegacyTargetPath.subscriptionUrlClash, expected);
    });

    it('normalizes same-origin worker base urls that already include a target path', () => {
        const urls = buildSubscriptionUrls(
            'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
            'auto',
            '',
            {
                converterBaseUrl: 'https://worker.example.com/clash',
                converterClashConfigUrl: 'https://worker.example.com/subconverter?selectedRules=balanced',
            }
        );

        assert.equal(
            urls.subscriptionUrlClash,
            buildExpectedWorkerDirectUrl(
                'https://worker.example.com',
                'clash',
                'https://new.example.com/api/subscriptions/public/t/token-id/token-value',
                { selectedRules: 'balanced' }
            )
        );
    });

});

describe('public token verification', () => {
    it('falls back to token-id lookup for legacy email-path links after email migration', () => {
        const sourceEmail = 'legacy-path@example.com';
        const targetEmail = 'migrated-path@example.com';
        const issued = subscriptionTokenStore.issue(sourceEmail, {
            name: 'legacy-path-test',
            noExpiry: true,
            ignoreActiveLimit: true,
            createdBy: 'test',
        });

        subscriptionTokenStore.reassignEmail(sourceEmail, targetEmail, {
            tokenIds: [issued.metadata.id],
        });

        const verification = verifyPublicTokenRequest(
            sourceEmail,
            issued.publicTokenId,
            issued.tokenSecret
        );

        assert.equal(verification.ok, true);
        assert.equal(verification.email, targetEmail);
    });

    it('accepts email-less /public/t/:tokenId/:token verification for tokens issued under legacy jwt.secret after secret upgrade', async () => {
        const { default: config } = await import('../config.js');
        const prevJwt = config.jwt.secret;
        const prevCred = config.credentials.secret;
        const prevSub = config.subscription.tokenSecret;
        const prevLegacy = config.subscription.legacySecrets;
        const origSave = subscriptionTokenStore._save;
        const origTokens = subscriptionTokenStore.exportState();

        subscriptionTokenStore._save = () => {};
        try {
            config.jwt.secret = 'route-legacy-jwt-secret-1234567890abcdef';
            config.credentials.secret = '';
            config.subscription.tokenSecret = '';
            config.subscription.legacySecrets = [];

            const issued = subscriptionTokenStore.issue('legacy-public-route@example.com', {
                name: 'pre-upgrade-public-token',
                noExpiry: true,
                ignoreActiveLimit: true,
                createdBy: 'test',
            });

            config.credentials.secret = 'route-upgraded-credentials-secret-123456789';
            config.subscription.tokenSecret = 'route-upgraded-credentials-secret-123456789';

            const verification = verifyPublicTokenRequest('', issued.publicTokenId, issued.tokenSecret);
            assert.equal(verification.ok, true);
            assert.equal(verification.reason, 'ok');
            assert.equal(verification.email, 'legacy-public-route@example.com');
        } finally {
            subscriptionTokenStore._save = origSave;
            subscriptionTokenStore.importState(origTokens);
            config.jwt.secret = prevJwt;
            config.credentials.secret = prevCred;
            config.subscription.tokenSecret = prevSub;
            config.subscription.legacySecrets = prevLegacy;
        }
    });
});

describe('mihomo config generation', () => {
    it('builds a managed clash yaml with inline proxies for clash/mihomo/stash clients', () => {
        const yamlText = buildMihomoConfigFromLinks(
            [vmessLink, vlessLink, trojanLink, ssObfsLink, hy2Link, tuicLink, 'socks://unsupported.example.com'],
            'https://sub.example.com/base?format=clash'
        );
        const parsed = parseGeneratedYaml(yamlText);

        assert.ok(yamlText.startsWith('#SUBSCRIBED https://sub.example.com/base?format=clash\n'));
        assert.equal(parsed.mode, 'rule');
        assert.equal(parsed['proxy-groups'][0].name, 'PROXY');
        assert.ok(parsed['proxy-groups'][0].proxies.includes('DIRECT'));
        assert.deepEqual(
            parsed.proxies.map((item) => item.type),
            ['vmess', 'vless', 'trojan', 'ss', 'hysteria2', 'tuic']
        );
        assert.equal(parsed.proxies.find((item) => item.type === 'trojan')?.tls, true);
        assert.deepEqual(parsed.proxies.find((item) => item.name === 'NODE-SS')?.['plugin-opts'], {
            mode: 'http',
            host: 'cdn.example.com',
        });
        assert.equal(parsed.proxies.find((item) => item.name === 'NODE-SS')?.plugin, 'obfs');
        assert.equal(parsed.proxies.find((item) => item.name === 'NODE-C')?.ports, '8443,8444');
        assert.equal(parsed.proxies.find((item) => item.name === 'NODE-C')?.up, 50);
        assert.equal(parsed.proxies.find((item) => item.name === 'NODE-C')?.down, 100);
        assert.equal(parsed.proxies.find((item) => item.name === 'NODE-C')?.['hop-interval'], 120);
        assert.ok(parsed.rules.includes('DOMAIN-SUFFIX,cn,DIRECT'));
        assert.ok(parsed.rules.includes('GEOIP,CN,DIRECT'));
        assert.ok(parsed.rules.includes('MATCH,PROXY'));
    });

    it('returns an empty payload when no clash-compatible links exist', () => {
        assert.equal(buildMihomoConfigFromLinks(['socks://unsupported.example.com']), '');
    });

    it('skips a malformed vmess link (base64 "null") without throwing', () => {
        // JSON.parse("null") returns null and used to throw on the next property
        // access, aborting the whole build and hanging the client request.
        const nullVmess = `vmess://${Buffer.from('null').toString('base64')}`;
        const scalarVmess = `vmess://${Buffer.from('42').toString('base64')}`;
        let yamlText;
        assert.doesNotThrow(() => {
            yamlText = buildMihomoConfigFromLinks(
                [nullVmess, scalarVmess, vmessLink],
                'https://sub.example.com/base?format=clash'
            );
        });
        const parsed = parseGeneratedYaml(yamlText);
        // Only the one valid vmess node survives; the malformed links are dropped.
        assert.deepEqual(parsed.proxies.map((item) => item.type), ['vmess']);
    });
});

describe('surge config generation', () => {
    it('builds a managed surge profile for supported surge protocols only', () => {
        const profile = buildSurgeConfigFromLinks(
            [vmessLink, trojanLink, hy2Link, tuicLink, vlessLink, ssObfsLink],
            'https://sub.example.com/base?format=surge'
        );

        assert.ok(profile.startsWith('#!MANAGED-CONFIG https://sub.example.com/base?format=surge interval=43200 strict=false'));
        assert.match(profile, /\[General\]/);
        assert.match(profile, /\[Proxy\]/);
        assert.match(profile, /\[Proxy Group\]/);
        assert.match(profile, /\[Rule\]/);
        assert.match(profile, /NODE-A = vmess,/);
        assert.match(profile, /NODE-T = trojan,/);
        assert.match(profile, /NODE-C = hysteria2,/);
        assert.match(profile, /NODE-D = tuic,/);
        assert.match(profile, /NODE-SS = ss,/);
        assert.doesNotMatch(profile, /reality\.example\.com/);
        assert.match(profile, /FINAL,PROXY/);
    });

    it('returns an empty payload when no surge-compatible links exist', () => {
        assert.equal(buildSurgeConfigFromLinks([vlessLink]), '');
    });
});

describe('sing-box config generation', () => {
    it('builds a remote profile with supported proxies and a minimal cn/non-cn split', () => {
        const profile = buildSingboxConfigFromLinks([
            vmessLink,
            vlessLink,
            trojanLink,
            ssObfsLink,
            ssV2rayLink,
            hy2Link,
            tuicLink,
            'socks://unsupported.example.com',
        ]);
        const parsed = JSON.parse(profile);

        assert.equal(parsed.inbounds[0].type, 'mixed');
        assert.equal(parsed.inbounds[1].type, 'tun');
        assert.deepEqual(
            parsed.outbounds.filter((item) => item.server).map((item) => item.type),
            ['vmess', 'vless', 'trojan', 'shadowsocks', 'shadowsocks', 'hysteria2', 'tuic']
        );
        assert.equal(parsed.outbounds[0].tag, 'DIRECT');
        assert.equal(parsed.outbounds.some((item) => item.type === 'block'), false);
        assert.ok(parsed.route.rules.some((item) => item.action === 'reject'));
        assert.ok(parsed.outbounds.some((item) => item.tag === 'AUTO' && item.type === 'urltest'));
        assert.ok(parsed.outbounds.some((item) => item.tag === 'PROXY' && item.type === 'selector'));
        assert.equal(parsed.route.final, 'PROXY');
        assert.equal(parsed.route.rule_set[0].tag, 'geoip-cn');
        assert.ok(parsed.route.rules.some((item) => item.domain_suffix?.includes('.cn')));
        assert.ok(parsed.dns.rules.some((item) => item.server === 'dns_fakeip'));
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-T')?.tls?.enabled, true);
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-SS')?.plugin, 'obfs-local');
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-SS')?.plugin_opts, 'obfs=http;obfs-host=cdn.example.com');
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-SS2')?.plugin, 'v2ray-plugin');
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-SS2')?.plugin_opts, 'mode=websocket;host=example.com;path=/v2ray;tls');
        assert.deepEqual(parsed.outbounds.find((item) => item.tag === 'NODE-C')?.server_ports, ['8443:8443', '8444:8444']);
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-C')?.fast_open, undefined);
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-C')?.up_mbps, 50);
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-C')?.down_mbps, 100);
        assert.equal(parsed.outbounds.find((item) => item.tag === 'NODE-C')?.hop_interval, '120s');
        const tuicOutbound = parsed.outbounds.find((item) => item.type === 'tuic');
        assert.equal(tuicOutbound?.zero_rtt, undefined);
        assert.equal(tuicOutbound?.flow, undefined);
        assert.equal(tuicOutbound?.reduce_rtt, undefined);
        assert.equal(tuicOutbound?.fast_open, undefined);
        assert.doesNotMatch(profile, /unsupported\.example\.com/);
    });

    it('returns a legacy-compatible config for sing-box 1.11 user agents', () => {
        const profile = buildSingboxConfigFromLinks([vmessLink], {
            userAgent: 'SFI/1.12.2 (Build 2; sing-box 1.11.4; language zh_CN)',
        });
        const parsed = JSON.parse(profile);

        assert.equal(resolveSingboxConfigVersion('', 'SFI/1.12.2 (Build 2; sing-box 1.11.4; language zh_CN)'), '1.11');
        assert.equal(parsed.dns.servers[0].address, 'tls://1.1.1.1');
        assert.equal(parsed.dns.servers[0].type, undefined);
        assert.equal(parsed.route.default_domain_resolver, undefined);
        assert.deepEqual(parsed.dns.fakeip, {
            enabled: true,
            inet4_range: '198.18.0.0/15',
            inet6_range: 'fc00::/18',
        });
    });

    it('returns the 1.12+ config shape for newer sing-box user agents', () => {
        const profile = buildSingboxConfigFromLinks([vmessLink], {
            userAgent: 'SFA/1.12.12 (587; sing-box 1.12.12; language zh_Hans_CN)',
        });
        const parsed = JSON.parse(profile);

        assert.equal(resolveSingboxConfigVersion('', 'SFA/1.12.12 (587; sing-box 1.12.12; language zh_Hans_CN)'), '1.12');
        assert.equal(parsed.dns.servers[0].type, 'tcp');
        assert.equal(parsed.dns.servers[0].server, '1.1.1.1');
        assert.equal(parsed.route.default_domain_resolver, 'dns_resolver');
    });

    it('returns an empty payload when no sing-box-compatible links exist', () => {
        assert.equal(buildSingboxConfigFromLinks(['socks://unsupported.example.com']), '');
    });
});

describe('s-ui protocol links in client configs', () => {
    const hysteriaLink = 'hysteria://hy.example.com:9443?downmbps=100&upmbps=50&auth=hy-auth&security=tls&insecure=1&sni=hy.example.com&alpn=h3&obfs=obfs-key&fastopen=0&mport=9443,9444#NODE-HY';
    const anytlsLink = 'anytls://anytls-pass@any.example.com:443?security=tls&sni=any.example.com&fp=chrome#NODE-ANY';
    const socksLink = 'socks5://user:pass@socks.example.com:1080#NODE-SOCKS';
    const httpsLink = 'https://user:pass@proxy.example.com:8443#NODE-HTTPS';
    const suiHy2Link = 'hysteria2://pw@hy2s.example.com:443?upmbps=10&downmbps=20&security=tls&sni=hy2s.example.com&fastopen=1&mport=20000-30000#NODE-HY2S';
    const links = [hysteriaLink, anytlsLink, socksLink, httpsLink, suiHy2Link];

    it('converts hysteria, anytls, socks5 and http(s) links for mihomo', () => {
        const parsed = parseGeneratedYaml(buildMihomoConfigFromLinks(links, 'https://sub.example.com/base?format=clash'));
        assert.deepEqual(parsed.proxies.map((item) => item.type), ['hysteria', 'anytls', 'socks5', 'http', 'hysteria2']);
        const hysteria = parsed.proxies.find((item) => item.name === 'NODE-HY');
        assert.equal(hysteria['auth-str'], 'hy-auth');
        assert.equal(hysteria.up, 50);
        assert.equal(hysteria.down, 100);
        assert.equal(hysteria.obfs, 'obfs-key');
        assert.equal(hysteria.ports, '9443,9444');
        assert.equal(hysteria['skip-cert-verify'], true);
        assert.equal(hysteria.sni, 'hy.example.com');
        const anytls = parsed.proxies.find((item) => item.name === 'NODE-ANY');
        assert.equal(anytls.password, 'anytls-pass');
        assert.equal(anytls['client-fingerprint'], 'chrome');
        const socks = parsed.proxies.find((item) => item.name === 'NODE-SOCKS');
        assert.equal(socks.username, 'user');
        assert.equal(socks.password, 'pass');
        assert.equal(parsed.proxies.find((item) => item.name === 'NODE-HTTPS').tls, true);
        const hy2 = parsed.proxies.find((item) => item.name === 'NODE-HY2S');
        assert.equal(hy2.ports, '20000-30000');
        assert.equal(hy2['fast-open'], true);
    });

    it('converts the same links into sing-box outbounds', () => {
        const parsed = JSON.parse(buildSingboxConfigFromLinks(links));
        const outbounds = parsed.outbounds.filter((item) => item.server);
        assert.deepEqual(outbounds.map((item) => item.type), ['hysteria', 'anytls', 'socks', 'http', 'hysteria2']);
        const hysteria = outbounds.find((item) => item.tag === 'NODE-HY');
        assert.equal(hysteria.auth_str, 'hy-auth');
        assert.equal(hysteria.tls.insecure, true);
        assert.deepEqual(hysteria.tls.alpn, ['h3']);
        assert.equal(outbounds.find((item) => item.tag === 'NODE-ANY').tls.utls.fingerprint, 'chrome');
        assert.equal(outbounds.find((item) => item.tag === 'NODE-SOCKS').version, '5');
        assert.equal(outbounds.find((item) => item.tag === 'NODE-HTTPS').tls.server_name, 'proxy.example.com');
    });

    it('adds socks5 and https proxies to surge profiles', () => {
        const profile = buildSurgeConfigFromLinks(links, 'https://sub.example.com/base?format=surge');
        assert.match(profile, /NODE-SOCKS = socks5, socks\.example\.com, 1080, user, pass, udp-relay=true/);
        assert.match(profile, /NODE-HTTPS = https, proxy\.example\.com, 8443, user, pass, sni=proxy\.example\.com/);
        assert.match(profile, /NODE-HY2S = hysteria2,/);
        assert.doesNotMatch(profile, /NODE-HY = /);
    });
});

describe('ipv6 subscription link conversion and forwarded public base resolution', () => {
    it('builds valid client links from ipv6 server urls with unbracketed vmess add and bracketed uri hosts', () => {
        const ipv6Server = { id: 'srv-v6', name: 'IPv6 Edge', url: 'https://[2001:4860:4860::8888]:2053' };
        const diagnostics = [];

        const vmessOut = buildClientLink({
            server: ipv6Server,
            inbound: { id: 1, remark: 'VM-V6', protocol: 'vmess', port: 443 },
            client: { id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' },
            settings: {},
            stream: { network: 'ws', security: 'tls', wsSettings: { path: '/ws', headers: { Host: 'v6.example.com' } } },
            diagnostics,
        });
        const vmessJson = JSON.parse(Buffer.from(vmessOut.slice('vmess://'.length), 'base64').toString('utf8'));
        assert.equal(vmessJson.add, '2001:4860:4860::8888');

        const vlessOut = buildClientLink({
            server: ipv6Server,
            inbound: { id: 2, remark: 'VL-V6', protocol: 'vless', port: 443 },
            client: { id: '22222222-2222-2222-2222-222222222222', email: 'u@example.com' },
            settings: {},
            stream: { network: 'tcp', security: 'tls', tlsSettings: { serverName: 'v6.example.com' } },
            diagnostics,
        });
        assert.ok(vlessOut.includes('@[2001:4860:4860::8888]:443'));

        const links = [
            vmessOut,
            vlessOut,
            'trojan://tr-pass@[2001:4860:4860::8888]:8443?security=tls&sni=v6.example.com#TR-V6',
            'hy2://hy-pass@[2001:4860:4860::8888]:9443?sni=v6.example.com#HY2-V6',
            'tuic://33333333-3333-3333-3333-333333333333:tuic-pass@[2001:4860:4860::8888]:10443?sni=v6.example.com#TUIC-V6',
        ];

        const mihomoParsed = parseGeneratedYaml(buildMihomoConfigFromLinks(links));
        for (const proxy of mihomoParsed.proxies) {
            assert.equal(proxy.server, '2001:4860:4860::8888');
        }
        assert.ok(mihomoParsed.rules.includes('IP-CIDR6,::1/128,DIRECT,no-resolve'));
        assert.ok(mihomoParsed.rules.includes('IP-CIDR6,fc00::/7,DIRECT,no-resolve'));

        const singboxParsed = JSON.parse(buildSingboxConfigFromLinks(links));
        const outbounds = singboxParsed.outbounds.filter((item) => item.server);
        assert.equal(outbounds.length, 5);
        for (const outbound of outbounds) {
            assert.equal(outbound.server, '2001:4860:4860::8888');
        }

        const surgeProfile = buildSurgeConfigFromLinks(links, 'https://[2001:4860:4860::8888]:8443/sub?format=surge');
        assert.match(surgeProfile, /ipv6 = true/);
        assert.match(surgeProfile, /VM-V6 = vmess, 2001:4860:4860::8888, 443/);
        assert.match(surgeProfile, /TR-V6 = trojan, 2001:4860:4860::8888, 8443/);
        assert.match(surgeProfile, /HY2-V6 = hysteria2, 2001:4860:4860::8888, 9443/);
        assert.match(surgeProfile, /TUIC-V6 = tuic, 2001:4860:4860::8888, 10443/);
        assert.match(surgeProfile, /IP-CIDR6,::1\/128,DIRECT,no-resolve/);
    });

    it('resolves ipv6 forwarded hosts cleanly in resolvePublicBase', () => {
        const makeReq = (headers, fallbackHost = 'localhost:3000') => ({
            protocol: 'http',
            headers,
            get(name) {
                return this.headers[String(name).toLowerCase()] || fallbackHost;
            },
        });

        assert.equal(
            resolvePublicBase(makeReq({
                'x-forwarded-proto': 'https',
                'x-forwarded-host': '[2001:db8::1]',
                'x-forwarded-port': '8443',
            })),
            'https://[2001:db8::1]:8443'
        );

        assert.equal(
            resolvePublicBase(makeReq({
                'x-forwarded-proto': 'https',
                'x-forwarded-host': '2001:db8::1',
            })),
            'https://[2001:db8::1]'
        );

        assert.equal(resolvePublicBase(makeReq({
                'x-forwarded-proto': 'https',
                'x-forwarded-host': 'panel.example.com',
                'x-forwarded-port': '8443',
            })),
            'https://panel.example.com:8443'
        );

        assert.equal(
            resolvePublicBase({
                protocol: 'https',
                ip: '203.0.113.99',
                socket: { remoteAddress: '203.0.113.99' },
                headers: {
                    host: 'panel.example.com',
                    origin: 'https://evil.example.net',
                    referer: 'https://evil.example.net/steal',
                    'x-forwarded-host': 'evil.example.net',
                },
                get(name) {
                    return this.headers[String(name).toLowerCase()] || '';
                },
            }),
            'https://panel.example.com'
        );
    });

    it('routes sing-box 1.11 dns_proxy detour to 🚀 节点选择 under rules policy and PROXY under global', () => {
        const rulesParsed = JSON.parse(buildSingboxConfigFromLinks([vmessLink], {
            userAgent: 'SFI/1.12.2 (Build 2; sing-box 1.11.4; language zh_CN)',
            routingPolicy: 'rules',
        }));
        const rulesDnsProxy = rulesParsed.dns.servers.find((item) => item.tag === 'dns_proxy');
        assert.equal(rulesDnsProxy?.detour, '🚀 节点选择');
        assert.ok(rulesParsed.outbounds.some((item) => item.tag === rulesDnsProxy?.detour));

        const globalParsed = JSON.parse(buildSingboxConfigFromLinks([vmessLink], {
            userAgent: 'SFI/1.12.2 (Build 2; sing-box 1.11.4; language zh_CN)',
            routingPolicy: 'global',
        }));
        const globalDnsProxy = globalParsed.dns.servers.find((item) => item.tag === 'dns_proxy');
        assert.equal(globalDnsProxy?.detour, 'PROXY');
        assert.ok(globalParsed.outbounds.some((item) => item.tag === globalDnsProxy?.detour));
    });

    it('bounds PUBLIC_SUB_CACHE size with LRU eviction and supports invalidation', () => {
        invalidatePublicSubCache();
        setPublicSubCacheEntry('alice@example.com:k1', {
            body: '1', contentType: 'text/plain', userInfo: '', tokenId: 't1', status: 200, timestamp: Date.now(),
        }, 2);
        setPublicSubCacheEntry('bob@example.com:k2', {
            body: '2', contentType: 'text/plain', userInfo: '', tokenId: 't2', status: 200, timestamp: Date.now(),
        }, 2);
        assert.equal(getPublicSubCacheEntry('alice@example.com:k1')?.body, '1');
        setPublicSubCacheEntry('carol@example.com:k3', {
            body: '3', contentType: 'text/plain', userInfo: '', tokenId: 't3', status: 200, timestamp: Date.now(),
        }, 2);
        assert.equal(getPublicSubCacheSize(), 2);
        assert.equal(getPublicSubCacheEntry('bob@example.com:k2'), null);
        assert.equal(getPublicSubCacheEntry('alice@example.com:k1')?.body, '1');
        invalidatePublicSubCache();
        assert.equal(getPublicSubCacheSize(), 0);
    });

    it('builds 3x-ui v3.13 MASQUE links with Basic auth header, alpn, and %20 spaces', () => {
        const server = { id: 'srv-masque', name: 'US', url: 'https://edge.example.com:2053' };
        const inbound = { id: 21, protocol: 'masque', remark: 'US MASQUE', port: 443 };
        const client = { email: 'alice', password: 'secret-pw' };
        const stream = {
            network: 'masque',
            security: 'tls',
            tlsSettings: { serverName: 'masque.example.com', alpn: ['h3'], settings: { fingerprint: 'chrome' } },
            masqueSettings: { path: '/masque' },
        };
        const link = buildMasqueLink({ server, inbound, client, stream, diagnostics: [] });
        assert.ok(link.startsWith('masque://edge.example.com:443?'));
        assert.match(link, /type=masque/);
        assert.match(link, /alpn=h3/);
        assert.match(link, /headers=/);
        assert.equal(link.includes('+'), false, 'spaces use %20 for v2rayNG compatibility');
        assert.equal(buildClientLink({ server, inbound, client, settings: {}, stream, diagnostics: [] }), link);
    });

    it('supports Hysteria2 gecko obfs, ECH PEM stripping, WS Host fallback & max_early_data, and NaiveProxy uot across converters', () => {
        const pemEch = '-----BEGIN ECH CONFIGS-----\nQUFBQUFB\n-----END ECH CONFIGS-----';
        assert.equal(normalizeEchConfigBase64(pemEch), 'QUFBQUFB');

        const server = { id: 'srv-hy', name: 'HY', url: 'https://hy.example.com:2053' };
        const hyGeckoInbound = { id: 22, protocol: 'hysteria2', remark: 'HY-GECKO', port: 8443 };
        const hyGeckoStream = {
            network: 'hysteria',
            security: 'tls',
            tlsSettings: { serverName: 'hy.example.com', settings: { echConfigList: pemEch } },
            finalmask: { udp: [{ type: 'packetSize', settings: { minSize: 40, maxSize: 160 } }] },
        };
        const hyGeckoLink = buildHysteria2Link({
            server,
            inbound: hyGeckoInbound,
            client: { email: 'alice', auth: 'hy-pass' },
            settings: {},
            stream: hyGeckoStream,
            diagnostics: [],
        });
        assert.match(hyGeckoLink, /obfs=gecko/);
        assert.match(hyGeckoLink, /obfs-min-packet-size=40/);
        assert.match(hyGeckoLink, /obfs-max-packet-size=160/);
        assert.match(hyGeckoLink, /ech=QUFBQUFB/);

        const wsEarlyLink = 'vless://22222222-2222-2222-2222-222222222222@ws.example.com:443?type=ws&security=tls&encryption=none&sni=sni.example.com&path=%2Fws%3Fed%3D2048&eh=Sec-WebSocket-Protocol#WS-ED';
        const pqVlessLink = 'vless://22222222-2222-2222-2222-222222222222@pq.example.com:443?type=tcp&security=tls&encryption=mlkem768x25519plus.native.0rtt.pub#VLESS-PQ';
        const naiveLink = 'naive+https://alice:secret@naive.example.com:443?sni=naive.example.com&uot=1#NAIVE-1';
        const anytlsEchLink = 'anytls://any-secret@any.example.com:443?sni=any.example.com&ech=QUFBQUFB#ANY-ECH';

        const hyTag = decodeURIComponent(hyGeckoLink.split('#')[1]);
        const mihomoParsed = parseGeneratedYaml(buildMihomoConfigFromLinks([hyGeckoLink, wsEarlyLink, pqVlessLink, anytlsEchLink]));
        const mihomoHy = mihomoParsed.proxies.find((item) => item.name === hyTag);
        assert.equal(mihomoHy.obfs, 'gecko');
        assert.equal(mihomoHy['obfs-min-packet-size'], 40);
        assert.equal(mihomoHy['obfs-max-packet-size'], 160);
        assert.equal(mihomoHy.ports, undefined);
        assert.equal(mihomoHy['ech-opts']?.config, 'QUFBQUFB');

        const mihomoWs = mihomoParsed.proxies.find((item) => item.name === 'WS-ED');
        assert.equal(mihomoWs['ws-opts']?.headers?.Host, 'sni.example.com');
        assert.equal(mihomoWs['ws-opts']?.['max-early-data'], 2048);
        assert.equal(mihomoWs['ws-opts']?.['early-data-header-name'], 'Sec-WebSocket-Protocol');
        assert.equal(mihomoWs.encryption, undefined, 'none encryption omitted in Clash');

        const mihomoPq = mihomoParsed.proxies.find((item) => item.name === 'VLESS-PQ');
        assert.equal(mihomoPq.encryption, 'mlkem768x25519plus.native.0rtt.pub');

        const mihomoAny = mihomoParsed.proxies.find((item) => item.name === 'ANY-ECH');
        assert.equal(mihomoAny['ech-opts']?.config, 'QUFBQUFB');

        const singboxParsed = JSON.parse(buildSingboxConfigFromLinks([hyGeckoLink, wsEarlyLink, naiveLink, anytlsEchLink], {
            singboxVersion: '1.12',
        }));
        const sbHy = singboxParsed.outbounds.find((item) => item.tag === hyTag);
        assert.deepEqual(sbHy.obfs, { type: 'gecko', min_packet_size: 40, max_packet_size: 160 });
        assert.deepEqual(sbHy.tls?.ech, { enabled: true, config: ['QUFBQUFB'] });

        const sbWs = singboxParsed.outbounds.find((item) => item.tag === 'WS-ED');
        assert.equal(sbWs.transport?.headers?.Host, 'sni.example.com');
        assert.equal(sbWs.transport?.max_early_data, 2048);
        assert.equal(sbWs.transport?.early_data_header_name, 'Sec-WebSocket-Protocol');

        const sbNaive = singboxParsed.outbounds.find((item) => item.tag === 'NAIVE-1');
        assert.equal(sbNaive.type, 'naive');
        assert.equal(sbNaive.username, 'alice');
        assert.equal(sbNaive.password, 'secret');
        assert.equal(sbNaive.udp_over_tcp, true);
        assert.equal(sbNaive.tls?.server_name, 'naive.example.com');

        const sbAny = singboxParsed.outbounds.find((item) => item.tag === 'ANY-ECH');
        assert.deepEqual(sbAny.tls?.ech, { enabled: true, config: ['QUFBQUFB'] });
    });

    it('preserves XHTTP downloadSettings and h2Params and emits VMess XHTTP mode', () => {
        const extra = buildXhttpExtra({
            downloadSettings: { address: 'dl.example.com', port: 443 },
            h2Params: { maxFrameSize: 32768 },
        });
        assert.deepEqual(extra.downloadSettings, { address: 'dl.example.com', port: 443 });
        assert.deepEqual(extra.h2Params, { maxFrameSize: 32768 });

        const vmessXhttp = buildClientLink({
            server: { id: 'srv-vm', name: 'VM', url: 'https://xhttp.example.com:2053' },
            inbound: { id: 23, protocol: 'vmess', remark: 'VM-XHTTP', port: 443 },
            client: { id: '11111111-1111-4111-8111-111111111111', email: 'alice' },
            settings: {},
            stream: {
                network: 'xhttp',
                security: 'tls',
                tlsSettings: { serverName: 'xhttp.example.com' },
                xhttpSettings: { path: '/x', host: 'xhttp.example.com', mode: 'stream-up' },
            },
            diagnostics: [],
        });
        const decoded = JSON.parse(Buffer.from(vmessXhttp.replace(/^vmess:\/\//, ''), 'base64').toString('utf8'));
        assert.equal(decoded.net, 'xhttp');
        assert.equal(decoded.mode, 'stream-up');
        assert.equal(decoded.type, 'stream-up');
    });

    it('supports Happ link normalization and s-ui v1.7+ User-Agent auto format detection', () => {
        const happ = buildHappLinks([
            'vless://u@a.example:443#v',
            'socks5://u:p@b.example:1080#s',
            'http://u:p@c.example:8080#h',
            'https://u:p@d.example:8443#hs',
        ]);
        assert.deepEqual(happ, [
            'vless://u@a.example:443#v',
            'socks://u:p@b.example:1080#s',
        ]);

        assert.equal(normalizeSubscriptionFormat('happ'), 'happ');
        assert.equal(normalizeSubscriptionFormat('auto'), 'auto');
        assert.equal(normalizeSubscriptionFormat(''), 'encoded');

        assert.equal(resolveFormatForUserAgent('Happ/2.4.0 (iOS)'), 'happ');
        assert.equal(resolveFormatForUserAgent('clash-verge/v2.0.1'), 'clash');
        assert.equal(resolveFormatForUserAgent('FlClash/0.8.8'), 'clash');
        assert.equal(resolveFormatForUserAgent('sing-box 1.12.0'), 'singbox');
        assert.equal(resolveFormatForUserAgent('SFI/1.12.0'), 'singbox');
        assert.equal(resolveFormatForUserAgent('Surge iOS/3000'), 'surge');
        assert.equal(resolveFormatForUserAgent('Mozilla/5.0'), 'encoded');
    });

    it('preserves requested template and policy query parameters in managed subscription URLs', () => {
        const fakeReq = {
            protocol: 'https',
            headers: { host: 'sub.example.com' },
            get: (name) => (String(name || '').toLowerCase() === 'host' ? 'sub.example.com' : ''),
            baseUrl: '/api/subscriptions',
            path: '/public/t/tok-123/secret-456',
            query: { template: 'tpl-office' },
        };
        const scopedWithTemplate = buildRequestScopedSubscriptionUrls(fakeReq, 'auto', '');
        assert.match(scopedWithTemplate.subscriptionUrlClash, /format=clash/);
        assert.match(scopedWithTemplate.subscriptionUrlClash, /template=tpl-office/);
        assert.match(scopedWithTemplate.subscriptionUrlSurge, /format=surge/);
        assert.match(scopedWithTemplate.subscriptionUrlSurge, /template=tpl-office/);

        const scopedWithPolicy = buildRequestScopedSubscriptionUrls({ ...fakeReq, query: { policy: 'global' } }, 'auto', '');
        assert.match(scopedWithPolicy.subscriptionUrlClash, /policy=global/);
        assert.match(scopedWithPolicy.subscriptionUrlSurge, /policy=global/);

        const scopedDefault = buildRequestScopedSubscriptionUrls({ ...fakeReq, query: { policy: 'rules' } }, 'auto', '');
        assert.doesNotMatch(scopedDefault.subscriptionUrlClash, /policy=/);
        assert.doesNotMatch(scopedDefault.subscriptionUrlClash, /template=/);
    });
});
