import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateProxyAccess } from '../lib/proxyAccessPolicy.js';
import { redactRequestUrl } from '../lib/httpSecurity.js';
import { createSsrfSafeLookup } from '../lib/ssrfProtection.js';
import { parseSimpleMihomoOverrideYaml } from '../lib/subscriptionRuleCompiler.js';
import {
    buildClientLink,
    buildSingboxConfigFromLinks,
    buildSurgeConfigFromLinks,
} from '../routes/subscriptions.js';
import { UserLifecycleService } from '../lib/userLifecycleService.js';
import { LifecycleStateStore } from '../store/lifecycleStateStore.js';
import auditStore from '../store/auditStore.js';
import jobStore from '../store/jobStore.js';
import userStore from '../store/userStore.js';
import { createLoginSession, completeTwoFactorLogin } from '../services/authSessionService.js';
import { generateTotp, generateTotpSecret } from '../lib/totp.js';
import { saveBackupArchiveLocally, getBackupStatus, resetBackupStatusForTests } from '../lib/systemBackup.js';

test('Wave 1.1: proxyAccessPolicy blocks trailing-slash bypasses and operator admin endpoints', () => {
    assert.equal(evaluateProxyAccess('operator', 'POST', '/sui/save/', { object: 'settings' }).allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'POST', '/sui/save///', { object: 'users' }).allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'GET', '/panel/api/server/getDb/').allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'GET', '/panel/api/server/database/export/').allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'POST', '/panel/api/server/database/import/').allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'POST', '/panel/api/server/importDB/').allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'POST', '/sui/update').allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'POST', '/sui/update/').allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'GET', '/panel/api/backuptotgbot').allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'POST', '/panel/api/server/telegram/backup').allowed, false);
    assert.equal(evaluateProxyAccess('operator', 'POST', '/sui/save/', { object: 'clients' }).allowed, true);
});

test('Wave 1.1: auditStore.appendEvent redacts public subscription secrets and WS ticket query params', () => {
    const redacted = redactRequestUrl('/ws?ticket=ws-secret-123&token=tok-456');
    assert.doesNotMatch(redacted, /ws-secret-123/);
    assert.doesNotMatch(redacted, /tok-456/);

    const entry = auditStore.appendEvent({
        event: 'subscription_access_denied',
        req: {
            method: 'GET',
            originalUrl: '/api/subscriptions/public/t/pubid123/topsecretvalue?ticket=ws123&token=abc',
            user: { username: 'tester', role: 'user' },
        },
        outcome: 'denied',
    });
    assert.ok(entry.path);
    assert.doesNotMatch(entry.path, /topsecretvalue/);
    assert.doesNotMatch(entry.path, /ws123/);
    assert.doesNotMatch(entry.path, /abc/);
});

test('Wave 1.1: createSsrfSafeLookup blocks private/rebound IPs unless allowPrivate is true', async () => {
    const strictLookup = createSsrfSafeLookup({
        allowPrivate: false,
        lookup: async (host) => {
            if (host === 'rebound.example.com') return [{ address: '127.0.0.1', family: 4 }];
            if (host === 'public.example.com') return [{ address: '93.184.216.34', family: 4 }];
            return [{ address: '169.254.169.254', family: 4 }];
        },
    });

    await assert.rejects(
        () => new Promise((resolve, reject) => strictLookup('rebound.example.com', {}, (err, addr) => err ? reject(err) : resolve(addr))),
        /private or internal/i
    );
    await assert.rejects(
        () => new Promise((resolve, reject) => strictLookup('127.0.0.1', {}, (err, addr) => err ? reject(err) : resolve(addr))),
        /private or internal/i
    );

    const okAddr = await new Promise((resolve, reject) => strictLookup('public.example.com', {}, (err, addr) => err ? reject(err) : resolve(addr)));
    assert.equal(okAddr, '93.184.216.34');

    const relaxedLookup = createSsrfSafeLookup({ allowPrivate: true });
    const loopbackAddr = await new Promise((resolve, reject) => relaxedLookup('127.0.0.1', {}, (err, addr) => err ? reject(err) : resolve(addr)));
    assert.equal(loopbackAddr, '127.0.0.1');
});

test('Wave 1.1: 2FA secret is encrypted at rest, rotatable, binds tokenVersion to challenge, and revokes on disable/passkey delete', async () => {
    const created = userStore.add({
        username: `w1_2fa_${Date.now()}`,
        password: 'StrongPassword123!',
        email: `w1_2fa_${Date.now()}@example.com`,
        emailVerified: true,
        role: 'user',
    });
    try {
        const secret = generateTotpSecret();
        userStore.setTwoFactor(created.id, { secret, backupCodeHashes: [] });
        const rawUser = userStore.users.find((u) => u.id === created.id);
        assert.equal(rawUser.twoFactor.secret, undefined);
        assert.match(String(rawUser.twoFactor.secretEnc || ''), /^nms-2fa:v1:/);
        assert.equal(userStore.getTwoFactor(created.id)?.secret, secret);

        // 2FA challenge bound to tokenVersion fails if password/tokenVersion changes mid-challenge
        const loginRes = await createLoginSession({ identifier: created.username, password: 'StrongPassword123!' });
        assert.equal(loginRes.reason, 'two_factor_required');
        assert.ok(loginRes.challengeToken);
        userStore.update(created.id, { password: 'AnotherStrongPassword123!' });
        assert.throws(
            () => completeTwoFactorLogin({ challengeToken: loginRes.challengeToken, code: generateTotp(secret) }),
            /invalid or expired|无效或已过期/i
        );

        // clearTwoFactor bumps tokenVersion
        const versionBeforeDisable = userStore.getById(created.id).tokenVersion;
        userStore.clearTwoFactor(created.id);
        assert.equal(userStore.getById(created.id).tokenVersion, versionBeforeDisable + 1);

        // removePasskey bumps tokenVersion
        userStore.addPasskey(created.id, { id: 'pk-1', credentialID: 'pk-1', deviceName: 'Test Key' });
        const versionBeforePkDel = userStore.getById(created.id).tokenVersion;
        assert.equal(userStore.removePasskey(created.id, 'pk-1'), true);
        assert.equal(userStore.getById(created.id).tokenVersion, versionBeforePkDel + 1);
    } finally {
        userStore.remove(created.id);
    }
});

test('Wave 1.2: userLifecycleService works with real auditStore/jobStore, queues offline nodes, and updates userState on replay', async () => {
    const stateStore = new LifecycleStateStore();
    stateStore.resetForTests();

    const nowMs = Date.parse('2026-06-01T02:00:00+08:00');
    stateStore.setUserState('bob@example.com', { lastResetPeriodKey: 'cal:monthly:2026-05' });

    let node2Online = false;
    const resetHits = [];
    const svc = new UserLifecycleService({
        serverStore: {
            getAll: () => [
                { id: 'srv-a', name: 'Node-A', health: 'healthy' },
                { id: 'srv-b', name: 'Node-B', health: node2Online ? 'healthy' : 'unreachable' },
            ],
            getById: (id) => (id === 'srv-a'
                ? { id: 'srv-a', name: 'Node-A', health: 'healthy' }
                : { id: 'srv-b', name: 'Node-B', health: node2Online ? 'healthy' : 'unreachable' }),
        },
        userStore: {
            getAll: () => [{ id: 'u-bob', username: 'bob', email: 'bob@example.com', role: 'user', enabled: true }],
            getBySubscriptionEmail: () => ({ id: 'u-bob', username: 'bob', email: 'bob@example.com', role: 'user', enabled: true }),
            getByEmail: () => ({ id: 'u-bob', username: 'bob', email: 'bob@example.com', role: 'user', enabled: true }),
        },
        userPolicyStore: {
            get: () => ({ trafficResetCycle: 'monthly', trafficResetAnchor: 'calendar', trafficLimitBytes: 1000 }),
        },
        userGroupStore: { getById: () => null },
        systemSettingsStore: {
            getAutomation: () => ({
                lifecycleEnabled: true,
                lifecycleDryRunOnly: false,
                lifecycleTimezone: 'Asia/Shanghai',
                enableTrafficReset: true,
                enableExpiryDisable: true,
                enableQuotaDisable: true,
                enableAutoRestore: true,
            }),
        },
        lifecycleStateStore: stateStore,
        auditStore,
        jobStore,
        notificationService: { notify: () => {} },
        getServerPanelSnapshots: async () => [
            {
                server: { id: 'srv-a' },
                inbounds: [{ id: 1, settings: JSON.stringify({ clients: [{ email: 'bob@example.com', enable: true }] }), clientStats: [{ email: 'bob@example.com', up: 100, down: 100 }] }],
            },
            {
                server: { id: 'srv-b' },
                inbounds: [],
                inboundsError: 'ECONNREFUSED',
            },
        ],
        invalidateServerPanelSnapshotCache: () => {},
        invalidatePublicSubCache: () => {},
        resetClientTrafficOnServer: async (server, email) => {
            if (server.id === 'srv-b' && !node2Online) throw new Error('offline');
            resetHits.push(`${server.id}:${email}`);
        },
        setClientEnabledOnServer: async () => {},
        now: () => nowMs,
    });

    // Run with real auditStore & jobStore: must NOT throw TypeError, and offline srv-b must be queued
    const runRes = await svc.run({ dryRun: false, trigger: 'manual', actor: 'admin' });
    assert.equal(runRes.summary.resets, 1);
    assert.equal(runRes.summary.pendingQueued, 1);
    assert.deepEqual(resetHits, ['srv-a:bob@example.com']);
    assert.equal(stateStore.listPendingActions({ serverId: 'srv-b' }).length, 1);

    // Recover srv-b and replay
    node2Online = true;
    await svc.replayPendingForServer('srv-b');
    assert.equal(stateStore.listPendingActions({ serverId: 'srv-b' }).length, 0);
    assert.deepEqual(resetHits, ['srv-a:bob@example.com', 'srv-b:bob@example.com']);

    // removeUserState cleans up cleanly
    assert.equal(stateStore.removeUserState('bob@example.com'), true);
    assert.equal(stateStore.getUserState('bob@example.com').lastResetPeriodKey, '');
});

test('Wave 1.3: sing-box 1.12, Surge HTTPS RULE-SET, Shadowsocks stream links, and Mihomo YAML URL parsing', () => {
    // 1. sing-box 1.12 schema + ML-KEM VLESS preserved + XHTTP skipped cleanly
    const links = [
        'vless://11111111-1111-4111-8111-111111111111@vless-pq.example.com:443?encryption=mlkem768x25519plus.native.0rtt.abc&security=tls&type=ws&path=%2Fws#VLESS-PQ',
        'vless://22222222-2222-4222-8222-222222222222@xhttp.example.com:443?security=tls&type=xhttp&path=%2Fxhttp#VLESS-XHTTP',
        'trojan://secretpass@jp.example.com:443?security=tls&sni=jp.example.com&type=grpc&serviceName=grpcSvc#Trojan-gRPC',
        'trojan://secretpass@us.example.com:443?security=tls&sni=us.example.com#Trojan-TCP',
    ];
    const sb112 = JSON.parse(buildSingboxConfigFromLinks(links, { version: '1.12', routingPolicy: 'rules' }));
    assert.equal(sb112.outbounds.some((o) => o.type === 'block'), false);
    assert.equal(sb112.inbounds.find((i) => i.type === 'mixed')?.listen, '127.0.0.1');
    const tunIn = sb112.inbounds.find((i) => i.type === 'tun');
    assert.ok(Array.isArray(tunIn?.address));
    assert.equal(tunIn?.sniff, undefined);
    assert.ok(sb112.route.rules.some((r) => r.action === 'reject'));
    // Official sing-box skips unsupported VLESS PQ encryption and XHTTP transport so the config loads cleanly
    assert.equal(sb112.outbounds.some((o) => o.tag === 'VLESS-PQ'), false);
    assert.equal(sb112.outbounds.some((o) => o.tag === 'VLESS-XHTTP'), false);
    assert.equal(sb112.outbounds.some((o) => o.tag === 'Trojan-TCP'), true);

    // 2. Surge rules never emit invalid DOMAIN-SET,geosite: and skip unsupported gRPC
    const surgeConf = buildSurgeConfigFromLinks(links, '', 'rules');
    assert.doesNotMatch(surgeConf, /DOMAIN-SET,geosite:/);
    assert.match(surgeConf, /RULE-SET,https:\/\//);
    assert.doesNotMatch(surgeConf, /grpc-service-name=/);
    assert.match(surgeConf, /Trojan-TCP = trojan,/);

    // 3. Shadowsocks link preserves stream TLS + WS and REALITY parameters
    const ssWsTls = buildClientLink({
        server: { url: 'https://ss.example.com:443', name: 'SS' },
        inbound: { protocol: 'shadowsocks', port: 443, remark: 'SS-WS' },
        client: { email: 'u@example.com', password: 'pass' },
        settings: { method: 'aes-256-gcm' },
        stream: {
            network: 'ws',
            security: 'tls',
            wsSettings: { path: '/ss-ws', host: 'cdn.example.com' },
            tlsSettings: { serverName: 'cdn.example.com', alpn: ['http/1.1'] },
        },
        diagnostics: [],
    });
    assert.match(ssWsTls, /type=ws/);
    assert.match(ssWsTls, /security=tls/);
    assert.match(ssWsTls, /sni=cdn\.example\.com/);
    assert.match(ssWsTls, /path=%2Fss-ws/);

    // 4. Mihomo override YAML parser preserves URLs and host:port in sequences
    const parsedYaml = parseSimpleMihomoOverrideYaml([
        'dns:',
        '  enable: true',
        '  nameserver:',
        '    - https://dns.alidns.com/dns-query',
        '    - tls://8.8.8.8:853',
        '  fallback-filter:',
        '    ipcidr: [240.0.0.0/4, 0.0.0.0/32]',
        'tun:',
        '  dns-hijack:',
        '    - any:53',
    ].join('\n'));
    assert.deepEqual(parsedYaml.dns.nameserver, ['https://dns.alidns.com/dns-query', 'tls://8.8.8.8:853']);
    assert.deepEqual(parsedYaml.dns['fallback-filter'].ipcidr, ['240.0.0.0/4', '0.0.0.0/32']);
    assert.deepEqual(parsedYaml.tun['dns-hijack'], ['any:53']);
});

test('Wave 1.1: listLocalBackups reads unencrypted envelope metadata without requiring decryption', () => {
    resetBackupStatusForTests();
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nms-w1-backup-'));
    try {
        const saved = saveBackupArchiveLocally({ keys: ['users'] }, {
            backupDir,
            backupSecret: 'secret-one-very-long-32-chars-minimum',
        });
        // Listing with a completely different backupSecret succeeds because envelope metadata is read directly
        const status = getBackupStatus({
            backupDir,
            backupSecret: 'different-secret-that-cannot-decrypt-payload',
        });
        assert.equal(status.localBackups.length, 1);
        assert.equal(status.localBackups[0].filename, saved.filename);
        assert.deepEqual(status.localBackups[0].storeKeys, ['users']);
        assert.equal(status.localBackups[0].encrypted, true);
    } finally {
        fs.rmSync(backupDir, { recursive: true, force: true });
    }
});
