import test from 'node:test';
import assert from 'node:assert/strict';
import {
    UserLifecycleService,
    aggregateUserTrafficFromSnapshots,
    computeResetPeriodKey,
} from '../lib/userLifecycleService.js';
import { LifecycleStateStore } from '../store/lifecycleStateStore.js';

function createMemoryDeps(overrides = {}) {
    const stateStore = new LifecycleStateStore();
    stateStore.resetForTests();

    const auditEvents = [];
    const jobs = [];
    const notifications = [];
    const resetCalls = [];
    const toggleCalls = [];
    const invalidatedServers = [];
    const invalidatedEmails = [];

    const servers = overrides.servers || [
        { id: 'srv-1', name: 'Node-HK-3xui', panelType: '3x-ui', health: 'healthy' },
        { id: 'srv-2', name: 'Node-JP-sui', panelType: 's-ui', health: 'healthy' },
    ];
    const users = overrides.users || [];
    const policies = overrides.policies || {};
    const groups = overrides.groups || {};
    const snapshots = overrides.snapshots || [];
    const automationConfig = {
        lifecycleEnabled: true,
        lifecycleDryRunOnly: false,
        lifecycleIntervalMinutes: 15,
        lifecycleTimezone: 'Asia/Shanghai',
        enableTrafficReset: true,
        enableExpiryDisable: true,
        enableQuotaDisable: true,
        enableAutoRestore: true,
        ...(overrides.automationConfig || {}),
    };

    const failingResetServers = new Set(overrides.failingResetServers || []);
    const failingToggleServers = new Set(overrides.failingToggleServers || []);

    const deps = {
        serverStore: {
            getAll: () => servers,
            getById: (id) => servers.find((s) => s.id === id) || null,
        },
        userStore: {
            getAll: () => users,
            getBySubscriptionEmail: (email) => users.find((u) => (u.subscriptionEmail || u.email) === email) || null,
            getByEmail: (email) => users.find((u) => u.email === email) || null,
        },
        userPolicyStore: {
            get: (email) => policies[email] || {},
        },
        userGroupStore: {
            getById: (id) => groups[id] || null,
        },
        systemSettingsStore: {
            getAutomation: () => automationConfig,
        },
        lifecycleStateStore: stateStore,
        auditStore: {
            append: (ev) => auditEvents.push(ev),
        },
        jobStore: {
            append: (job) => jobs.push(job),
        },
        notificationService: {
            notify: (n) => notifications.push(n),
        },
        getServerPanelSnapshots: async () => snapshots,
        invalidateServerPanelSnapshotCache: (id) => invalidatedServers.push(id),
        invalidatePublicSubCache: (email) => invalidatedEmails.push(email),
        resetClientTrafficOnServer: async (server, email) => {
            if (failingResetServers.has(server.id)) {
                throw new Error(`Node ${server.id} offline`);
            }
            resetCalls.push({ serverId: server.id, email });
        },
        setClientEnabledOnServer: async (server, email, enabled) => {
            if (failingToggleServers.has(server.id)) {
                throw new Error(`Node ${server.id} unreachable`);
            }
            toggleCalls.push({ serverId: server.id, email, enabled });
        },
        now: overrides.now || (() => Date.parse('2026-05-01T01:00:00+08:00')),
    };

    return {
        deps,
        stateStore,
        auditEvents,
        jobs,
        notifications,
        resetCalls,
        toggleCalls,
        failingResetServers,
        failingToggleServers,
        invalidatedServers,
        invalidatedEmails,
    };
}

test('computeResetPeriodKey computes calendar and rolling period boundaries accurately', () => {
    const mayFirst = Date.parse('2026-05-01T00:05:00+08:00');
    const aprilLast = Date.parse('2026-04-30T23:55:00+08:00');
    assert.equal(computeResetPeriodKey({ cycle: 'monthly', anchor: 'calendar', nowMs: aprilLast, timeZone: 'Asia/Shanghai' }), 'cal:monthly:2026-04');
    assert.equal(computeResetPeriodKey({ cycle: 'monthly', anchor: 'calendar', nowMs: mayFirst, timeZone: 'Asia/Shanghai' }), 'cal:monthly:2026-05');
    assert.equal(computeResetPeriodKey({ cycle: 'daily', anchor: 'calendar', nowMs: mayFirst, timeZone: 'Asia/Shanghai' }), 'cal:daily:2026-05-01');

    // Rolling 30-day anchor
    const anchorAtMs = Date.parse('2026-04-01T00:00:00Z');
    assert.equal(computeResetPeriodKey({ cycle: 'monthly', anchor: 'rolling', anchorAtMs, nowMs: anchorAtMs + 29 * 86400_000 }), 'rolling:monthly:0');
    assert.equal(computeResetPeriodKey({ cycle: 'monthly', anchor: 'rolling', anchorAtMs, nowMs: anchorAtMs + 31 * 86400_000 }), 'rolling:monthly:1');
});

test('aggregateUserTrafficFromSnapshots sums cross-node traffic across 3x-ui and s-ui without double counting', () => {
    const summary = aggregateUserTrafficFromSnapshots('alice@example.com', [
        {
            server: { id: 'srv-1' },
            inbounds: [
                {
                    id: 1,
                    settings: JSON.stringify({ clients: [{ email: 'alice@example.com', enable: true }] }),
                    clientStats: [{ id: 10, email: 'alice@example.com', up: 400, down: 600, enable: true }],
                },
            ],
        },
        {
            server: { id: 'srv-2' },
            inbounds: [
                {
                    id: 2,
                    settings: JSON.stringify({ clients: [{ email: 'alice@example.com', enable: true }] }),
                    clientStats: [{ id: 20, email: 'alice@example.com', up: 200, down: 300, enable: true }],
                },
            ],
        },
    ]);
    assert.equal(summary.usedBytes, 1500);
    assert.deepEqual(summary.matchedServerIds, ['srv-1', 'srv-2']);
    assert.equal(summary.enabledOnAnyServer, true);
});

test('userLifecycleService never auto-restores manually disabled accounts and strictly distinguishes auto-suspended accounts', async () => {
    const nowMs = Date.parse('2026-05-01T01:00:00+08:00');
    const ctx = createMemoryDeps({
        now: () => nowMs,
        users: [
            { id: 'u-manual', username: 'manualban', email: 'manual@example.com', role: 'user', enabled: false },
            { id: 'u-auto', username: 'autoban', email: 'auto@example.com', role: 'user', enabled: true },
        ],
        policies: {
            'manual@example.com': { trafficLimitBytes: 10_000, expiryTime: nowMs + 86400_000, updatedAt: '2026-04-01T00:00:00Z' },
            'auto@example.com': { trafficLimitBytes: 10_000, expiryTime: nowMs + 86400_000, updatedAt: '2026-04-01T00:00:00Z' },
        },
        snapshots: [
            {
                server: { id: 'srv-1' },
                inbounds: [{
                    id: 1,
                    settings: JSON.stringify({
                        clients: [
                            { email: 'manual@example.com', enable: false },
                            { email: 'auto@example.com', enable: false },
                        ],
                    }),
                    clientStats: [
                        { id: 1, email: 'manual@example.com', up: 100, down: 100, enable: false },
                        { id: 2, email: 'auto@example.com', up: 100, down: 100, enable: false },
                    ],
                }],
            },
        ],
    });

    // Mark u-auto as previously auto-suspended for quota exhaustion (now quota has been topped up)
    ctx.stateStore.setUserState('auto@example.com', {
        autoSuspendedReason: 'quota_exhausted',
        autoSuspendedAt: '2026-04-28T00:00:00Z',
    });

    const svc = new UserLifecycleService(ctx.deps);
    const { summary } = await svc.run({ dryRun: false, trigger: 'manual' });

    assert.equal(summary.restored, 1);
    assert.deepEqual(ctx.toggleCalls, [{ serverId: 'srv-1', email: 'auto@example.com', enabled: true }]);
    assert.equal(ctx.stateStore.getUserState('auto@example.com').autoSuspendedReason, null);
    // Manual ban was completely untouched
    assert.equal(ctx.toggleCalls.some((c) => c.email === 'manual@example.com'), false);
});

test('userLifecycleService is idempotent within the same reset period, supports dry-run zero writes, and queues & replays offline nodes', async () => {
    const nowMs = Date.parse('2026-05-01T01:00:00+08:00');
    const ctx = createMemoryDeps({
        now: () => nowMs,
        failingResetServers: ['srv-2'],
        users: [
            { id: 'u1', username: 'alice', email: 'alice@example.com', role: 'user', enabled: true },
        ],
        policies: {
            'alice@example.com': {
                trafficResetCycle: 'monthly',
                trafficResetAnchor: 'calendar',
                trafficLimitBytes: 1000,
                expiryTime: nowMs + 86400_000,
                updatedAt: '2026-04-01T00:00:00Z',
            },
        },
        snapshots: [
            {
                server: { id: 'srv-1' },
                inbounds: [{
                    id: 1,
                    settings: JSON.stringify({ clients: [{ email: 'alice@example.com', enable: false }] }),
                    clientStats: [{ id: 1, email: 'alice@example.com', up: 700, down: 500, enable: false }],
                }],
            },
            {
                server: { id: 'srv-2' },
                inbounds: [{
                    id: 2,
                    settings: JSON.stringify({ clients: [{ email: 'alice@example.com', enable: false }] }),
                    clientStats: [{ id: 2, email: 'alice@example.com', up: 100, down: 100, enable: false }],
                }],
            },
        ],
    });

    // Previous period was April, and user was auto-suspended for quota exhaustion
    ctx.stateStore.setUserState('alice@example.com', {
        lastResetPeriodKey: 'cal:monthly:2026-04',
        autoSuspendedReason: 'quota_exhausted',
        autoSuspendedAt: '2026-04-29T00:00:00Z',
    });

    const svc = new UserLifecycleService(ctx.deps);

    // 1. Dry-run produces preview without touching any panel or mutating state
    const preview = await svc.preview();
    assert.equal(preview.dryRun, true);
    assert.equal(preview.counts.resets, 1);
    assert.equal(preview.counts.restored, 1);
    assert.equal(ctx.resetCalls.length, 0);
    assert.equal(ctx.toggleCalls.length, 0);

    // 2. Live execution: srv-1 succeeds, srv-2 fails & gets queued for offline compensation, user auto-restored
    const firstRun = await svc.run({ dryRun: false, trigger: 'scheduler' });
    assert.equal(firstRun.summary.resets, 1);
    assert.equal(firstRun.summary.restored, 1);
    assert.equal(firstRun.summary.pendingQueued, 1);
    assert.equal(ctx.resetCalls.length, 1);
    assert.equal(ctx.resetCalls[0].serverId, 'srv-1');
    assert.equal(ctx.stateStore.listPendingActions({ serverId: 'srv-2' }).length, 1);
    assert.equal(ctx.notifications.length, 1); // single batched digest notification

    // 3. Re-running in the same month is idempotent (no duplicate resets!)
    const secondRun = await svc.run({ dryRun: false, trigger: 'scheduler' });
    assert.equal(secondRun.summary.resets, 0);

    // 4. Node srv-2 recovers online -> automatic compensation replays the queued reset
    ctx.failingResetServers.delete('srv-2');
    await svc.replayPendingForServer('srv-2');
    assert.equal(ctx.stateStore.listPendingActions({ serverId: 'srv-2' }).length, 0);
    assert.equal(ctx.resetCalls.filter((c) => c.serverId === 'srv-2').length, 1);
});

test('userLifecycleService auto-disables expired and aggregated-quota-exhausted accounts', async () => {
    const nowMs = Date.parse('2026-05-10T12:00:00Z');
    const ctx = createMemoryDeps({
        now: () => nowMs,
        users: [
            { id: 'u-exp', username: 'expiredUser', email: 'exp@example.com', role: 'user', enabled: true },
            { id: 'u-quota', username: 'quotaUser', email: 'quota@example.com', role: 'user', enabled: true },
        ],
        policies: {
            'exp@example.com': { expiryTime: nowMs - 1000, trafficLimitBytes: 0, updatedAt: '2026-04-01T00:00:00Z' },
            'quota@example.com': { expiryTime: nowMs + 86400_000, trafficLimitBytes: 1000, updatedAt: '2026-04-01T00:00:00Z' },
        },
        snapshots: [
            {
                server: { id: 'srv-1' },
                inbounds: [{
                    id: 1,
                    settings: JSON.stringify({
                        clients: [
                            { email: 'exp@example.com', enable: true },
                            { email: 'quota@example.com', enable: true },
                        ],
                    }),
                    clientStats: [
                        { id: 1, email: 'exp@example.com', up: 10, down: 10, enable: true },
                        { id: 2, email: 'quota@example.com', up: 400, down: 200, enable: true },
                    ],
                }],
            },
            {
                server: { id: 'srv-2' },
                inbounds: [{
                    id: 2,
                    settings: JSON.stringify({ clients: [{ email: 'quota@example.com', enable: true }] }),
                    clientStats: [
                        { id: 3, email: 'quota@example.com', up: 300, down: 200, enable: true }, // aggregated = 1100 >= 1000!
                    ],
                }],
            },
        ],
    });

    const svc = new UserLifecycleService(ctx.deps);
    const { summary } = await svc.run({ dryRun: false, trigger: 'manual' });

    assert.equal(summary.disabledExpired, 1);
    assert.equal(summary.disabledQuota, 1);
    assert.equal(ctx.stateStore.getUserState('exp@example.com').autoSuspendedReason, 'expired');
    assert.equal(ctx.stateStore.getUserState('quota@example.com').autoSuspendedReason, 'quota_exhausted');
    assert.equal(ctx.toggleCalls.filter((c) => c.email === 'quota@example.com' && c.enabled === false).length, 2);
});

test('aggregateUserTrafficFromSnapshots includes cloned extraClients keyed by clientEmail', () => {
    const agg = aggregateUserTrafficFromSnapshots(
        'primary@example.com',
        [
            {
                server: { id: 'srv-1' },
                inbounds: [{
                    id: 1,
                    settings: JSON.stringify({
                        clients: [
                            { email: 'primary@example.com', enable: true },
                            { email: 'primary-clone@example.com', enable: true },
                        ],
                    }),
                    clientStats: [
                        { id: 1, email: 'primary@example.com', up: 300, down: 200, enable: true },
                        { id: 2, email: 'primary-clone@example.com', up: 400, down: 100, enable: true },
                    ],
                }],
            },
        ],
        [{ serverId: 'srv-1', inboundId: '1', clientEmail: 'primary-clone@example.com' }]
    );
    assert.equal(agg.usedBytes, 1000);
    assert.deepEqual(agg.matchedServerIds, ['srv-1']);
    assert.equal(agg.enabledOnAnyServer, true);
});

test('userLifecycleService reports evaluation.dryRun accurately on manual live run and rejects concurrent manual runs with 409', async () => {
    const nowMs = Date.parse('2026-05-10T12:00:00Z');
    let releaseSlowToggle;
    const toggleStarted = new Promise((resolve) => {
        releaseSlowToggle = resolve;
    });
    let finishSlowToggle;
    const slowToggleGate = new Promise((resolve) => {
        finishSlowToggle = resolve;
    });

    const ctx = createMemoryDeps({
        now: () => nowMs,
        automationConfig: { lifecycleDryRunOnly: true },
        users: [
            { id: 'u-exp', username: 'expiredUser', email: 'exp@example.com', role: 'user', enabled: true },
        ],
        policies: {
            'exp@example.com': { expiryTime: nowMs - 1000, trafficLimitBytes: 0, updatedAt: '2026-04-01T00:00:00Z' },
        },
        snapshots: [
            {
                server: { id: 'srv-1' },
                inbounds: [{
                    id: 1,
                    settings: JSON.stringify({ clients: [{ email: 'exp@example.com', enable: true }] }),
                    clientStats: [{ id: 1, email: 'exp@example.com', up: 10, down: 10, enable: true }],
                }],
            },
        ],
    });
    ctx.deps.setClientEnabledOnServer = async (server, email, enabled) => {
        releaseSlowToggle();
        await slowToggleGate;
        ctx.toggleCalls.push({ serverId: server.id, email, enabled });
    };

    const svc = new UserLifecycleService(ctx.deps);
    const firstRunPromise = svc.run({ dryRun: false, trigger: 'manual' });
    await toggleStarted;

    await assert.rejects(
        () => svc.run({ dryRun: false, trigger: 'manual' }),
        (err) => err?.status === 409 && /already in progress/i.test(err?.message || '')
    );

    finishSlowToggle();
    const firstResult = await firstRunPromise;
    assert.equal(firstResult.summary.dryRun, false);
    assert.equal(firstResult.evaluation.dryRun, false);
    assert.equal(firstResult.summary.disabledExpired, 1);
});

test('userLifecycleService preserves state when all nodes fail and allows recovery trigger to retry exhausted pending actions', async () => {
    const nowMs = Date.parse('2026-05-10T12:00:00Z');
    let failServer = true;

    const ctx = createMemoryDeps({
        now: () => nowMs,
        automationConfig: { lifecycleDryRunOnly: false },
        users: [
            { id: 'u-fail', username: 'failUser', email: 'fail@example.com', role: 'user', enabled: true },
        ],
        policies: {
            'fail@example.com': {
                expiryTime: nowMs - 1000,
                trafficLimitBytes: 0,
                updatedAt: '2026-04-01T00:00:00Z',
            },
        },
        snapshots: [
            {
                server: { id: 'srv-1' },
                inbounds: [{
                    id: 1,
                    settings: JSON.stringify({ clients: [{ email: 'fail@example.com', enable: true }] }),
                    clientStats: [{ id: 1, email: 'fail@example.com', up: 10, down: 10, enable: true }],
                }],
            },
        ],
    });
    ctx.deps.setClientEnabledOnServer = async (server, email, enabled) => {
        if (failServer) {
            throw new Error('panel offline');
        }
        ctx.toggleCalls.push({ serverId: server.id, email, enabled });
    };

    const svc = new UserLifecycleService(ctx.deps);
    const failedRun = await svc.run({ dryRun: false, trigger: 'manual' });
    assert.equal(failedRun.summary.disabledExpired, 0);
    assert.equal(failedRun.summary.pendingQueued, 1);
    assert.equal(Boolean(ctx.stateStore.getUserState('u-fail')?.autoDisabled), false);

    // Exhaust attempts on the pending action, then verify trigger='recovery' still replays once node recovers
    const pendingList = ctx.stateStore.listPendingActions();
    assert.equal(pendingList.length, 1);
    pendingList[0].attempts = 99;
    failServer = false;

    const recoveryRun = await svc.run({ dryRun: false, trigger: 'recovery', replayPendingOnly: true });
    assert.equal(recoveryRun.summary.replayedSucceeded, 1);
    assert.equal(ctx.stateStore.listPendingActions().length, 0);
    assert.equal(ctx.toggleCalls.length, 1);
});

