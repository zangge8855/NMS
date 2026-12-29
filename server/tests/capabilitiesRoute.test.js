import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    buildCapabilitiesPayload,
    detectToolCapabilities,
    resolveCapabilityProbeErrorStatus,
} from '../routes/capabilities.js';

describe('capabilities payload alignment', () => {
    it('canonicalizes legacy inbound protocol names in the response payload', () => {
        const payload = buildCapabilitiesPayload({
            serverId: 'node-a',
            status: { online: true },
            inbounds: [
                { protocol: 'dokodemo-door' },
                { protocol: 'tunnel' },
                { protocol: 'socks' },
                { protocol: 'mixed' },
            ],
            xrayVersions: ['1.8.24'],
            tools: {},
        });

        assert.deepEqual(payload.protocols, ['mixed', 'tunnel']);
        assert.deepEqual(payload.protocolDetails, [
            { key: 'mixed', label: 'Mixed', legacyKeys: ['socks'] },
            { key: 'tunnel', label: 'Tunnel', legacyKeys: ['dokodemo-door'] },
        ]);
    });

    it('exposes integrated and guided-only 3x-ui capability states', () => {
        const payload = buildCapabilitiesPayload({
            serverId: 'node-b',
            status: null,
            inbounds: [],
            xrayVersions: [],
            tools: {},
        });

        const databaseManagement = payload.systemModules.find((item) => item.key === 'databaseManagement');
        const telegramBot = payload.systemModules.find((item) => item.key === 'telegramBot');

        assert.equal(databaseManagement?.status, 'integrated');
        assert.equal(databaseManagement?.supportedByNms, true);
        assert.equal(telegramBot?.status, 'integrated');
        assert.equal(telegramBot?.supportedByNms, true);
    });

    it('probes current 3x-ui log capabilities with POST', async () => {
        const calls = [];
        const tools = await detectToolCapabilities(async (request) => {
            calls.push([request.method, request.url]);
            return { data: { success: true } };
        });

        assert.equal(tools.panelLogs.method, 'post');
        assert.equal(tools.xrayLogs.method, 'post');
        assert.deepEqual(
            calls.filter(([, url]) => url.includes('/logs/')),
            [['post', '/panel/api/server/logs/20']]
        );
        assert.deepEqual(
            calls.filter(([, url]) => url.includes('/xraylogs/')),
            [['post', '/panel/api/server/xraylogs/20']]
        );
    });

    it('probes the s-ui tool catalog instead of 3x-ui only endpoints for s-ui nodes', async () => {
        const calls = [];
        const tools = await detectToolCapabilities(async (request) => {
            calls.push([request.method, request.url]);
            if (request.url === '/sui/endpoints') throw new Error('not found');
            return { data: { success: true } };
        }, { panelType: 's-ui' });

        assert.equal(tools.mldsa65, undefined);
        assert.equal(tools.xrayLogs, undefined);
        assert.equal(tools.tlsProfiles.available, true);
        assert.equal(tools.endpoints.available, false);
        assert.equal(tools.routeRules.available, true);
        assert.equal(tools.dnsServers.available, true);
        assert.equal(tools.dnsRules.available, true);
        assert.equal(tools.coreControl.available, null);
        assert.equal(calls.some(([, url]) => url === '/panel/api/server/restartXrayService'), false);
        assert.equal(calls.some(([, url]) => url.startsWith('/panel/api/xray')), false);
    });

    it('includes 3x-ui v3.12–v3.13 capabilities in probe results', async () => {
        const tools = await detectToolCapabilities(async () => ({ data: { success: true } }));

        assert.equal(tools.realityWatch.available, true);
        assert.equal(tools.openvpnStatus.available, true);
        assert.equal(tools.remoteCertHash.available, null);
        assert.equal(tools.scanRealityTarget.available, null);
        assert.equal(tools.sharedNodeRouting.available, null);
        assert.equal(tools.hwidBlock.available, null);
        assert.equal(tools.clientUsageHistory.available, null);
    });

    it('marks custom geo resources as removed in latest 3x-ui without probing old routes', async () => {
        const calls = [];
        const tools = await detectToolCapabilities(async (request) => {
            calls.push([request.method, request.url]);
            return { data: { success: true } };
        });

        assert.equal(tools.customGeoResources.supportedBy3xui, false);
        assert.equal(tools.customGeoResources.supportedByNms, false);
        assert.equal(tools.customGeoResources.status, 'removed_upstream');
        assert.equal(tools.customGeoResources.available, false);
        assert.equal(tools.customGeoResources.source, 'upstream_removed');
        assert.equal(calls.some(([, url]) => url === '/panel/api/custom-geo/list'), false);
    });

    it('localizes uiActionLabel entries for en-US while keeping zh-CN default', () => {
        const zhPayload = buildCapabilitiesPayload({
            serverId: 'node-zh',
            status: null,
            inbounds: [],
            xrayVersions: [],
            tools: {
                uuid: {
                    key: 'uuid',
                    uiAction: 'node_console',
                    uiActionLabel: '节点控制台',
                },
            },
        });
        assert.equal(zhPayload.tools.uuid.uiActionLabel, '节点控制台');
        assert.equal(zhPayload.systemModules.find((item) => item.key === 'xrayVersion')?.uiActionLabel, '节点控制台');

        const enPayload = buildCapabilitiesPayload({
            serverId: 'node-en',
            status: null,
            inbounds: [],
            xrayVersions: [],
            tools: {
                uuid: {
                    key: 'uuid',
                    uiAction: 'node_console',
                    uiActionLabel: '节点控制台',
                },
            },
            locale: 'en-US',
        });
        assert.equal(enPayload.tools.uuid.uiActionLabel, 'Node Console');
        assert.equal(enPayload.systemModules.find((item) => item.key === 'xrayVersion')?.uiActionLabel, 'Node Console');
        assert.equal(enPayload.systemModules.find((item) => item.key === 'databaseManagement')?.uiActionLabel, 'Node Console');
    });

    it('maps capability probe failures to accurate upstream HTTP status codes', () => {
        assert.equal(resolveCapabilityProbeErrorStatus(new Error('Server not found: node-x')), 404);

        const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:2053'), { code: 'ECONNREFUSED' });
        assert.equal(resolveCapabilityProbeErrorStatus(refused), 503);

        const authErr = Object.assign(new Error('Panel login failed'), {
            isPanelAuthError: true,
            code: 'PANEL_LOGIN_FAILED',
        });
        assert.equal(resolveCapabilityProbeErrorStatus(authErr), 502);

        assert.equal(resolveCapabilityProbeErrorStatus(new Error('unexpected bug')), 500);
    });
});
