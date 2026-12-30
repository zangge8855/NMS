import test from 'node:test';
import assert from 'node:assert/strict';
import { InboundPortProbeService, isUdpOrNonTcpInbound } from '../lib/inboundPortProbeService.js';

function createProbeFixture(overrides = {}) {
    const notifications = [];
    const probeResults = overrides.probeResults || new Map();
    const automationCfg = {
        failoverEnabled: true,
        failoverProbeIntervalSeconds: 120,
        failoverProbeTimeoutMs: 1000,
        failoverFailureThreshold: 2,
        failoverCircuitBreakerRatio: 0.7,
        failoverHideMaintenanceNodes: true,
        ...(overrides.automationCfg || {}),
    };
    const snapshots = overrides.snapshots || [
        {
            server: { id: 'srv-1', name: 'HK-Node', url: 'https://hk.example.com:2053' },
            inbounds: [
                { id: 1, remark: 'VLESS-443', protocol: 'vless', port: 443, enable: true, streamSettings: JSON.stringify({ network: 'tcp' }) },
                { id: 2, remark: 'VLESS-8443', protocol: 'vless', port: 8443, enable: true, streamSettings: JSON.stringify({ network: 'ws' }) },
                { id: 3, remark: 'HY2-UDP', protocol: 'hysteria2', port: 1443, enable: true, streamSettings: '{}' },
            ],
        },
        {
            server: { id: 'srv-2', name: 'JP-Node', url: 'https://jp.example.com:2053' },
            inbounds: [
                { id: 10, remark: 'Trojan-443', protocol: 'trojan', port: 443, enable: true, streamSettings: JSON.stringify({ network: 'tcp' }) },
                { id: 11, remark: 'WG-UDP', protocol: 'wireguard', port: 51820, enable: true, streamSettings: '{}' },
            ],
        },
    ];

    const service = new InboundPortProbeService({
        serverStore: { getAll: () => snapshots.map((s) => s.server) },
        systemSettingsStore: { getAutomation: () => automationCfg },
        getServerPanelSnapshots: async () => snapshots,
        notificationService: { notify: (n) => notifications.push(n) },
        tcpProbe: async (host, port) => {
            const key = `${host}:${port}`;
            if (probeResults.has(key)) return probeResults.get(key);
            return { ok: true, latencyMs: 25 };
        },
    });

    return { service, notifications, probeResults, automationCfg };
}

test('isUdpOrNonTcpInbound skips UDP protocols, kcp transport, and disabled inbounds', () => {
    assert.equal(isUdpOrNonTcpInbound({ protocol: 'hysteria2', port: 443, enable: true }).skip, true);
    assert.equal(isUdpOrNonTcpInbound({ protocol: 'tuic', port: 443, enable: true }).skip, true);
    assert.equal(isUdpOrNonTcpInbound({ protocol: 'wireguard', port: 51820, enable: true }).skip, true);
    assert.equal(isUdpOrNonTcpInbound({ protocol: 'vless', port: 443, enable: true, streamSettings: JSON.stringify({ network: 'kcp' }) }).reason, 'udp_transport');
    assert.equal(isUdpOrNonTcpInbound({ protocol: 'vless', port: 443, enable: true, streamSettings: JSON.stringify({ network: 'tcp' }) }).skip, false);
});

test('inboundPortProbeService excludes only failing port after threshold while preserving sibling port and skipping UDP', async () => {
    const { service, probeResults, notifications } = createProbeFixture();
    probeResults.set('hk.example.com:443', { ok: false, latencyMs: -1, error: 'ECONNREFUSED' });
    probeResults.set('hk.example.com:8443', { ok: true, latencyMs: 18 });
    probeResults.set('jp.example.com:443', { ok: true, latencyMs: 32 });

    // Round 1: 1 failure < threshold (2) -> not yet excluded
    const round1 = await service.probeAll({ force: true });
    assert.equal(round1.summary.udpSkippedInbounds, 2);
    assert.equal(round1.summary.probeableInbounds, 3);
    assert.equal(service.isInboundExcluded('srv-1', 1), false);
    assert.equal(service.isInboundExcluded('srv-1', 2), false);

    // Round 2: 2 consecutive failures -> only srv-1:1 excluded, sibling srv-1:2 stays healthy!
    const round2 = await service.probeAll({ force: true });
    assert.equal(round2.summary.excludedInbounds, 1);
    assert.equal(service.isInboundExcluded('srv-1', 1), true);
    assert.equal(service.isInboundExcluded('srv-1', 2), false);
    assert.equal(service.isInboundExcluded('srv-1', 3), false); // UDP never excluded
    assert.equal(notifications.some((n) => n.type === 'subscription_failover_excluded'), true);

    // Round 3: port 443 recovers -> immediately restored
    probeResults.set('hk.example.com:443', { ok: true, latencyMs: 20 });
    await service.probeAll({ force: true });
    assert.equal(service.isInboundExcluded('srv-1', 1), false);
    assert.equal(notifications.some((n) => n.type === 'subscription_failover_recovered'), true);
});

test('inboundPortProbeService trips 70% global circuit breaker and refuses to empty subscriptions', async () => {
    const { service, probeResults, notifications } = createProbeFixture();
    // All 3 probeable TCP ports fail simultaneously (100% > 70% circuit breaker!)
    probeResults.set('hk.example.com:443', { ok: false, latencyMs: -1, error: 'ETIMEDOUT' });
    probeResults.set('hk.example.com:8443', { ok: false, latencyMs: -1, error: 'ETIMEDOUT' });
    probeResults.set('jp.example.com:443', { ok: false, latencyMs: -1, error: 'ETIMEDOUT' });

    await service.probeAll({ force: true });
    const round2 = await service.probeAll({ force: true });

    assert.equal(round2.summary.circuitBreakerOpen, true);
    assert.equal(service.getExcludedInboundKeys().size, 0);
    assert.equal(service.isInboundExcluded('srv-1', 1), false);
    assert.equal(notifications.some((n) => n.type === 'subscription_failover_circuit_breaker'), true);

    // Network recovers -> circuit breaker closes
    probeResults.set('hk.example.com:443', { ok: true, latencyMs: 21 });
    probeResults.set('hk.example.com:8443', { ok: true, latencyMs: 22 });
    probeResults.set('jp.example.com:443', { ok: true, latencyMs: 31 });
    const round3 = await service.probeAll({ force: true });
    assert.equal(round3.summary.circuitBreakerOpen, false);
    assert.equal(notifications.some((n) => n.type === 'subscription_failover_circuit_breaker_recovered'), true);
});

test('resolveInboundProbeTarget prefers streamSettings.externalProxy dest and port over panel host', async () => {
    const { resolveInboundProbeTarget } = await import('../lib/inboundPortProbeService.js');
    const server = { id: 'srv-1', url: 'https://origin.example.com:2053' };
    const inboundWithExternal = {
        port: 10443,
        streamSettings: JSON.stringify({
            network: 'ws',
            externalProxy: [{ dest: 'relay.example.net', port: 443 }],
        }),
    };
    const inboundPlain = {
        port: 8443,
        streamSettings: JSON.stringify({ network: 'tcp' }),
    };

    assert.deepEqual(resolveInboundProbeTarget(server, inboundWithExternal), { host: 'relay.example.net', port: 443 });
    assert.deepEqual(resolveInboundProbeTarget(server, inboundPlain), { host: 'origin.example.com', port: 8443 });
});

test('inboundPortProbeService getStatus reports zero excluded inbounds when failover is disabled and stop clears bootTimer', async () => {
    const { service, probeResults, automationCfg } = createProbeFixture({
        automationCfg: { failoverFailureThreshold: 1 },
    });
    probeResults.set('hk.example.com:443', { ok: false, latencyMs: -1, error: 'ECONNREFUSED' });
    probeResults.set('hk.example.com:8443', { ok: true, latencyMs: 18 });
    probeResults.set('jp.example.com:443', { ok: true, latencyMs: 25 });

    await service.probeAll({ force: true });
    assert.equal(service.getStatus().summary.excludedInbounds, 1);

    automationCfg.failoverEnabled = false;
    assert.equal(service.getStatus().summary.excludedInbounds, 0);
    assert.equal(service.getStatus().items.every((item) => item.excluded === false), true);

    service.start();
    assert.notEqual(service.bootTimer, null);
    service.stop();
    assert.equal(service.bootTimer, null);
    assert.equal(service.timer, null);
});

