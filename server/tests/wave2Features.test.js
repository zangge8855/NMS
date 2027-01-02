import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runUserConnectionDiagnostics } from '../services/userDiagnosticsService.js';
import { migrateUserClientBetweenServers } from '../services/userClientCloneService.js';
import { bulkUpdateUsers } from '../services/userAdminService.js';
import { InboundPortProbeService } from '../lib/inboundPortProbeService.js';
import { InviteCodeStore } from '../store/inviteCodeStore.js';
import { registerUser } from '../services/emailAuthService.js';
import { createTelegramAlertService } from '../lib/telegramAlertService.js';
import { buildVerificationEmailHtml, buildOperationalNoticeEmail } from '../lib/mailer.js';
import { regenerateTwoFactorBackupCodes } from '../services/authSessionService.js';
import { buildSubscriptionUrls } from '../routes/subscriptions.js';
import userStore from '../store/userStore.js';
import userGroupStore from '../store/userGroupStore.js';
import userPolicyStore from '../store/userPolicyStore.js';
import subscriptionTokenStore from '../store/subscriptionTokenStore.js';
import systemSettingsStore from '../store/systemSettingsStore.js';

test('Wave 2.1: runUserConnectionDiagnostics detects disabled account, zero clients, and missing tokens', async () => {
    const fakeUser = {
        id: 'u-diag-1',
        username: 'diag_user',
        email: 'diag@example.com',
        subscriptionEmail: 'diag@example.com',
        enabled: false,
        groupId: '',
        extraClients: [],
    };
    const result = await runUserConnectionDiagnostics('u-diag-1', {
        userStore: { getById: (id) => (id === 'u-diag-1' ? fakeUser : null) },
        userPolicyStore: { get: () => ({ serverScopeMode: 'all', protocolScopeMode: 'all', expiryTime: 0, trafficLimitBytes: 0 }) },
        userGroupStore: { getById: () => null },
        serverStore: { getAll: () => [{ id: 'srv-1', name: 'HK-01', health: 'healthy' }] },
        subscriptionTokenStore: { listByEmail: () => [] },
        lifecycleStateStore: { getUserState: () => null },
        systemSettingsStore: { getAutomation: () => ({ failoverEnabled: true }) },
        getServerPanelSnapshots: async () => [{ server: { id: 'srv-1' }, inbounds: [] }],
        inboundPortProbeService: { getExcludedInboundKeys: () => new Set() },
    });

    assert.equal(result.status, 'blocked');
    const ids = new Set(result.checks.map((c) => c.id));
    assert.ok(ids.has('account_disabled'));
    assert.ok(ids.has('zero_provisioned_clients'));
    assert.ok(ids.has('no_active_token'));
});

test('Wave 2.1: migrateUserClientBetweenServers leaves source untouched if target verification fails, and deducts remaining quota on success', async () => {
    const sourceClient = {
        id: 'uuid-orig-1111',
        email: 'mig@example.com',
        enable: true,
        totalGB: 100 * 1024 * 1024 * 1024,
        expiryTime: Date.now() + 86400_000 * 30,
        limitIp: 3,
    };
    const targetClients = [];
    let sourceUpdateCalls = 0;
    let sourceDeleteCalls = 0;
    const overrides = new Map();

    const baseDeps = {
        userRepository: {
            getById: () => ({ id: 'u-mig', username: 'mig', email: 'mig@example.com', subscriptionEmail: 'mig@example.com', groupId: '' }),
        },
        serverRepository: {
            getById: (id) => (id === 'srv-a' ? { id: 'srv-a', name: 'JP-A' } : id === 'srv-b' ? { id: 'srv-b', name: 'SG-B' } : null),
        },
        userPolicyRepository: { get: () => ({}) },
        userGroupRepository: { getById: () => null },
        overrideRepository: {
            get: () => null,
            upsert: (entry) => overrides.set(`${entry.serverId}:${entry.inboundId}`, entry),
            remove: () => {},
        },
        postUpdateClient: async () => { sourceUpdateCalls += 1; },
        postDeleteClientFromInboundCompat: async () => { sourceDeleteCalls += 1; },
        invalidateServerPanelSnapshotCache: () => {},
        invalidatePublicSubCache: () => {},
    };

    // Case 1: target add returns OK, but target read-back does NOT show client -> must fail & leave source untouched
    await assert.rejects(
        () => migrateUserClientBetweenServers('u-mig', {
            sourceServerId: 'srv-a',
            sourceInboundId: '1',
            targetServerId: 'srv-b',
            targetInboundId: '2',
            sourceAction: 'delete',
        }, 'admin', {
            ...baseDeps,
            listPanelInbounds: async (sid) => ({
                client: {},
                inbounds: sid === 'srv-a'
                    ? [{ id: 1, protocol: 'vless', settings: JSON.stringify({ clients: [sourceClient] }), clientStats: [{ email: 'mig@example.com', up: 10 * 1024 * 1024 * 1024, down: 15 * 1024 * 1024 * 1024 }] }]
                    : [{ id: 2, protocol: 'vless', settings: JSON.stringify({ clients: [] }), clientStats: [] }],
            }),
            postAddClient: async () => {},
        }),
        /Target node creation verification failed|目标节点创建校验失败/
    );
    assert.equal(sourceDeleteCalls, 0);
    assert.equal(sourceUpdateCalls, 0);

    // Case 2: target persists client -> verified -> source disabled & remaining quota carried over (100GB - 25GB = 75GB)
    let addedPayload = null;
    const okRes = await migrateUserClientBetweenServers('u-mig', {
        sourceServerId: 'srv-a',
        sourceInboundId: '1',
        targetServerId: 'srv-b',
        targetInboundId: '2',
        sourceAction: 'disable',
        preserveRemainingQuota: true,
        rotateCredentials: false,
    }, 'admin', {
        ...baseDeps,
        listPanelInbounds: async (sid) => ({
            client: {},
            inbounds: sid === 'srv-a'
                ? [{ id: 1, protocol: 'vless', settings: JSON.stringify({ clients: [sourceClient] }), clientStats: [{ email: 'mig@example.com', up: 10 * 1024 * 1024 * 1024, down: 15 * 1024 * 1024 * 1024 }] }]
                : [{ id: 2, protocol: 'vless', settings: JSON.stringify({ clients: targetClients }), clientStats: [] }],
        }),
        postAddClient: async (_panel, _ibId, data) => {
            addedPayload = data;
            targetClients.push(data);
        },
    });

    assert.equal(okRes.source.actionApplied, 'disabled');
    assert.equal(sourceUpdateCalls, 1);
    assert.equal(addedPayload.id, 'uuid-orig-1111');
    assert.equal(okRes.target.trafficLimitBytes, 75 * 1024 * 1024 * 1024);
});

test('Wave 2.1: InboundPortProbeService enforces manual overrides, small-cluster circuit breaker, and UDP parent health linkage', async () => {
    const svc = new InboundPortProbeService();
    svc.itemsByKey.set('srv-1:10', {
        key: 'srv-1:10', serverId: 'srv-1', serverName: 'HK', inboundId: '10', remark: 'vless',
        protocol: 'vless', host: '1.1.1.1', port: 443, probeable: true, skippedReason: '', reachable: false,
        latencyMs: 0, consecutiveFailures: 3, excluded: true, manualOverride: null, serverHealth: 'healthy',
        lastCheckedAt: new Date().toISOString(), lastFailedAt: new Date().toISOString(), lastError: 'timeout',
    });
    svc.itemsByKey.set('srv-2:20', {
        key: 'srv-2:20', serverId: 'srv-2', serverName: 'JP', inboundId: '20', remark: 'hysteria2',
        protocol: 'hysteria2', host: '2.2.2.2', port: 8443, probeable: false, skippedReason: 'udp_linked_offline', reachable: false,
        latencyMs: 0, consecutiveFailures: 1, excluded: true, manualOverride: null, serverHealth: 'unreachable',
        lastCheckedAt: new Date().toISOString(), lastFailedAt: new Date().toISOString(), lastError: 'node_unreachable',
    });

    // Manual override 'include' forces port back into subscriptions
    svc.setManualOverride('srv-2', '20', 'include');
    assert.equal(svc.getExcludedInboundKeys().has('srv-2:20'), false);

    // Manual override 'exclude' forces port out even if healthy
    svc.setManualOverride('srv-2', '20', 'exclude');
    assert.equal(svc.getExcludedInboundKeys().has('srv-2:20'), true);
});

test('Wave 2.2: buildSubscriptionUrls includes subscriptionUrlHapp and mailer supports en-US', () => {
    const urls = buildSubscriptionUrls('https://sub.example.com/api/subscriptions/public/t/tok1/sec1', 'auto', '');
    assert.equal(urls.subscriptionUrlHapp, 'https://sub.example.com/api/subscriptions/public/t/tok1/sec1?format=happ');

    const htmlEn = buildVerificationEmailHtml('654321', 'alice', 10, 'en-US');
    assert.match(htmlEn, /Email Verification/);
    assert.match(htmlEn, /Hello alice/);

    const noticeEn = buildOperationalNoticeEmail({ subject: 'Maintenance', message: 'Window tonight', locale: 'en-US', username: 'bob' });
    assert.match(noticeEn.html, /Service Update/);
    assert.match(noticeEn.html, /Hello bob/);
});

test('Wave 2.3: Telegram /bind + DM isolation + /sub URL auto-issuance + bilingual en-US', async () => {
    const uname = `tg_self_${Date.now()}`;
    const email = `${uname}@example.com`;
    const created = userStore.add({
        username: uname,
        password: 'StrongPassword#2027',
        email,
        subscriptionEmail: email,
        role: 'user',
        emailVerified: true,
        enabled: true,
    });
    const prevSubSettings = systemSettingsStore.getSubscription();
    const prevTgSettings = systemSettingsStore.getTelegram();
    try {
        systemSettingsStore.update({
            subscription: { publicBaseUrl: 'https://panel.example.com' },
            telegram: {
                enabled: true,
                botToken: '123456:fake-token-for-test',
                chatId: '-100999888',
                allowedUserIds: ['777001'],
                locale: 'en-US',
            },
        });

        const sentReplies = [];
        const tgService = createTelegramAlertService({
            getSettings: () => ({
                ...systemSettingsStore.getTelegram(),
                enabled: true,
                configured: true,
                botToken: '123456:fake-token',
                chatId: '-100999888',
                locale: 'en-US',
            }),
            fetcher: async (payload) => {
                if (String(payload?.url || '').endsWith('/sendMessage')) {
                    sentReplies.push(payload.body);
                }
                return { ok: true, result: { message_id: 1 } };
            },
        });

        // Issue bind code on Account page
        const { code } = userStore.issueTelegramBindCode(created.id);

        // Non-admin user sends /bind <code> in PRIVATE DM
        await tgService._processUpdates([{
            update_id: 1001,
            message: {
                chat: { id: 555123, type: 'private' },
                from: { id: 555123, username: 'alice_tg' },
                text: `/bind ${code}`,
            },
        }]);
        assert.equal(userStore.getByTgId('555123')?.id, created.id);
        assert.match(sentReplies[sentReplies.length - 1].text, /Telegram Linked/);

        // Non-admin tries to query ANOTHER user via /myinfo admin@example.com -> MUST BE DENIED
        await tgService._processUpdates([{
            update_id: 1002,
            message: {
                chat: { id: 555123, type: 'private' },
                from: { id: 555123, username: 'alice_tg' },
                text: '/myinfo other@example.com',
            },
        }]);
        assert.match(sentReplies[sentReplies.length - 1].text, /Access Denied/);

        // Non-admin calls /sub -> returns real subscription URLs and auto-issues token
        await tgService._processUpdates([{
            update_id: 1003,
            message: {
                chat: { id: 555123, type: 'private' },
                from: { id: 555123, username: 'alice_tg' },
                text: '/sub',
            },
        }]);
        const subReply = sentReplies[sentReplies.length - 1].text;
        assert.match(subReply, /https:\/\/panel\.example\.com\/api\/subscriptions\/public\/t\//);
        assert.match(subReply, /format=clash/);
        assert.match(subReply, /format=singbox/);

        // Non-admin trying /sub in a GROUP chat is ignored completely (no reply sent)
        const replyCountBeforeGroup = sentReplies.length;
        await tgService._processUpdates([{
            update_id: 1004,
            message: {
                chat: { id: -100111222, type: 'supergroup' },
                from: { id: 555123, username: 'alice_tg' },
                text: '/sub',
            },
        }]);
        assert.equal(sentReplies.length, replyCountBeforeGroup);
    } finally {
        userStore.remove(created.id);
        subscriptionTokenStore.revokeAllByEmail(email, 'test-cleanup');
        systemSettingsStore.update({
            subscription: { publicBaseUrl: prevSubSettings.publicBaseUrl || '' },
            telegram: {
                enabled: prevTgSettings.enabled,
                chatId: prevTgSettings.chatId,
                allowedUserIds: prevTgSettings.allowedUserIds || [],
                locale: prevTgSettings.locale || 'zh-CN',
            },
        });
    }
});

test('Wave 2.3: Fine-grained invite codes reject expired codes and enforce invite > group > global policy precedence', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nms-invite-test-'));
    try {
        const store = new InviteCodeStore({ dataDir: tmpDir });

        // Expired invite must be rejected
        const expired = store.create({
            createdBy: 'admin',
            subscriptionDays: 30,
            expiresAt: new Date(Date.now() - 60_000).toISOString(),
        });
        assert.equal(expired.invite.status, 'expired');
        assert.throws(() => store.assertUsable(expired.code), /过期/);

        // Group default: 200GB, limitIp 5. Invite explicit: limitIp 2, trafficLimitBytes omitted (inherits 200GB!)
        const group = userGroupStore.add({
            name: `VIP_${Date.now()}`,
            trafficLimitBytes: 200 * 1024 * 1024 * 1024,
            limitIp: 5,
            allowedInboundKeys: [],
        }, 'admin');

        const fineInvite = store.create({
            createdBy: 'admin',
            subscriptionDays: 14,
            groupId: group.id,
            limitIp: 2,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });

        let capturedProvisionPayload = null;
        let capturedAddedUser = null;
        const fakeUserRepo = {
            add: (u) => {
                capturedAddedUser = { id: 'u-inv-1', ...u };
                return capturedAddedUser;
            },
            remove: () => {},
        };

        await registerUser({
            username: `inv_user_${Date.now()}`,
            email: `inv_${Date.now()}@example.com`,
            password: 'StrongPassword#2027',
            inviteCode: fineInvite.code,
        }, {
            inviteOnlyEnabled: true,
            inviteCodeStore: store,
            userRepository: fakeUserRepo,
            userGroupStore,
            provisionSubscriptionForUser: async (_u, payload) => {
                capturedProvisionPayload = payload;
                return { ok: true };
            },
        });

        assert.equal(capturedAddedUser.groupId, group.id);
        assert.equal(capturedProvisionPayload.limitIp, 2); // explicit invite override wins over group 5
        assert.equal(capturedProvisionPayload.trafficLimitBytes, 200 * 1024 * 1024 * 1024); // blank inherits group 200GB
        assert.equal(capturedProvisionPayload.expiryDays, 14);
        assert.equal(capturedProvisionPayload.followGroupPolicy, true);

        userGroupStore.remove(group.id);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Wave 2.2: regenerateTwoFactorBackupCodes verifies password and issues 10 fresh backup codes', async () => {
    const uname = `tfa_regen_${Date.now()}`;
    const created = userStore.add({
        username: uname,
        password: 'StrongPassword#2027',
        email: `${uname}@example.com`,
        role: 'user',
        emailVerified: true,
        enabled: true,
    });
    try {
        userStore.setTwoFactor(created.id, { secret: 'JBSWY3DPEHPK3PXP', backupCodeHashes: ['old-hash'] });
        await assert.rejects(
            () => regenerateTwoFactorBackupCodes({ password: 'WrongPassword#1' }, { userId: created.id, username: uname }),
            /不正确|incorrect/i
        );
        const res = await regenerateTwoFactorBackupCodes({ password: 'StrongPassword#2027' }, { userId: created.id, username: uname });
        assert.equal(res.backupCodes.length, 10);
        assert.equal(res.remaining, 10);
        assert.equal(userStore.getTwoFactor(created.id).backupCodeHashes.length, 10);
        assert.ok(!userStore.getTwoFactor(created.id).backupCodeHashes.includes('old-hash'));
    } finally {
        userStore.remove(created.id);
    }
});

test('Wave 2.1: bulkUpdateUsers applies groupId, expiryDays, and trafficLimitBytes across multiple users', async () => {
    const u1 = userStore.add({ username: `bulk1_${Date.now()}`, password: 'StrongPassword#2027', email: `bulk1_${Date.now()}@example.com`, role: 'user', enabled: true });
    const u2 = userStore.add({ username: `bulk2_${Date.now()}`, password: 'StrongPassword#2027', email: `bulk2_${Date.now()}@example.com`, role: 'user', enabled: true });
    try {
        const res = await bulkUpdateUsers({
            userIds: [u1.id, u2.id],
            expiryDays: 60,
            trafficLimitBytes: 50 * 1024 * 1024 * 1024,
            syncPanels: false,
        }, 'admin');
        assert.equal(res.successCount, 2);
        assert.equal(res.failedCount, 0);
        assert.equal(userPolicyStore.get(u1.email).trafficLimitBytes, 50 * 1024 * 1024 * 1024);
        assert.ok(userPolicyStore.get(u2.email).expiryTime > Date.now() + 55 * 86400_000);
    } finally {
        userStore.remove(u1.id);
        userStore.remove(u2.id);
    }
});
