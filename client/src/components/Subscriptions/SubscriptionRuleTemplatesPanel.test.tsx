import React from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import api from '../../api/client';
import { useConfirm } from '../../contexts/ConfirmContext';
import { renderWithRouter } from '../../test/render';
import SubscriptionRuleTemplatesPanel from './SubscriptionRuleTemplatesPanel';
import SubscriptionFailoverPanel from './SubscriptionFailoverPanel';

vi.mock('../../api/client', () => ({
    default: {
        get: vi.fn(),
        post: vi.fn(),
        put: vi.fn(),
        delete: vi.fn(),
    },
}));

vi.mock('../../contexts/ConfirmContext', () => ({
    useConfirm: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({
    default: {
        success: vi.fn(),
        error: vi.fn(),
    },
}));

describe('SubscriptionRuleTemplatesPanel & SubscriptionFailoverPanel', () => {
    beforeEach(() => {
        api.get.mockReset();
        api.post.mockReset();
        api.put.mockReset();
        api.delete.mockReset();
        useConfirm.mockReturnValue(vi.fn().mockResolvedValue(true));
    });

    it('loads built-in presets and compiles live Mihomo preview in SubscriptionRuleTemplatesPanel', async () => {
        const user = userEvent.setup();
        api.get.mockResolvedValue({
            data: {
                success: true,
                obj: {
                    defaultTemplateId: 'smart-routing',
                    items: [
                        {
                            id: 'smart-routing',
                            name: '智能分流',
                            description: '国内外分流',
                            builtin: true,
                            basePreset: 'smart-routing',
                            allowEndUserSelect: true,
                            isDefault: true,
                            regionAutoGroup: true,
                            regionGroups: [{ id: 'hk', name: '🇭🇰 香港节点', pattern: 'HK' }],
                            featureGroups: { ai: true, streaming: true, telegram: true },
                            customDirectRules: [],
                            customProxyRules: [],
                            dnsMode: 'fake-ip',
                            enableTun: false,
                            enableIpv6: true,
                            mihomoOverrideYaml: '',
                            singboxOverrideJson: '',
                            surgeOverrideConf: '',
                        },
                    ],
                },
            },
        });
        api.post.mockResolvedValue({
            data: {
                success: true,
                obj: {
                    format: 'clash',
                    content: 'proxy-groups:\n  - name: 🇭🇰 香港节点',
                    warnings: [],
                },
            },
        });

        renderWithRouter(<SubscriptionRuleTemplatesPanel previewEmail="alice@example.com" canEdit />);

        expect((await screen.findAllByText('智能分流')).length).toBeGreaterThan(0);
        const previewBtn = screen.getByRole('button', { name: /实时编译预览/ });
        await user.click(previewBtn);

        await waitFor(() => {
            expect(api.post).toHaveBeenCalledWith(
                '/subscriptions/rule-templates/preview',
                expect.objectContaining({
                    email: 'alice@example.com',
                    format: 'clash',
                })
            );
        });
        expect(await screen.findByText(/proxy-groups:/)).toBeInTheDocument();
    });

    it('shows circuit breaker alert and triggers manual port probe in SubscriptionFailoverPanel', async () => {
        const user = userEvent.setup();
        const payload = {
            summary: {
                circuitBreakerOpen: true,
                failureRatio: 1,
                circuitBreakerRatio: 0.7,
                lastRunAt: '2026-12-29T12:00:00.000Z',
                probeableInbounds: 2,
                reachableInbounds: 0,
                excludedInbounds: 0,
                udpSkippedInbounds: 1,
            },
            items: [
                {
                    key: 's1:1',
                    serverName: 'HK-1',
                    remark: 'vless-443',
                    protocol: 'vless',
                    host: '198.51.100.1',
                    port: 443,
                    probeable: true,
                    reachable: false,
                    consecutiveFailures: 2,
                    excluded: false,
                    latencyMs: null,
                    lastError: 'ETIMEDOUT',
                },
                {
                    key: 's1:2',
                    serverName: 'HK-1',
                    remark: 'hy2-udp',
                    protocol: 'hysteria2',
                    host: '198.51.100.1',
                    port: 8443,
                    probeable: false,
                    skippedReason: 'udp_protocol',
                    reachable: null,
                    consecutiveFailures: 0,
                    excluded: false,
                },
            ],
        };
        api.get.mockResolvedValue({ data: { success: true, obj: payload } });
        api.post.mockResolvedValue({ data: { success: true, msg: '探测完成', obj: payload } });

        renderWithRouter(<SubscriptionFailoverPanel canProbe />);

        expect(await screen.findByText(/全局熔断保护已触发/)).toBeInTheDocument();
        expect(screen.getByText('vless-443')).toBeInTheDocument();
        expect(screen.getByText('hy2-udp')).toBeInTheDocument();

        const probeBtn = screen.getByRole('button', { name: /立即执行端口探测/ });
        await user.click(probeBtn);
        await waitFor(() => {
            expect(api.post).toHaveBeenCalledWith('/subscriptions/failover/probe');
        });
    });

    it('formats IPv6 probe targets safely and avoids rendering null latency in SubscriptionFailoverPanel', async () => {
        api.get.mockResolvedValue({
            data: {
                success: true,
                obj: {
                    summary: {
                        circuitBreakerOpen: false,
                        probeableInbounds: 2,
                        reachableInbounds: 1,
                        excludedInbounds: 0,
                        udpSkippedInbounds: 0,
                    },
                    items: [
                        {
                            key: 's2:1',
                            serverName: 'IPv6-Node',
                            remark: 'vless-v6',
                            protocol: 'vless',
                            host: '2001:db8::1',
                            port: 443,
                            probeable: true,
                            reachable: true,
                            consecutiveFailures: 0,
                            excluded: false,
                            latencyMs: null,
                            lastError: '',
                        },
                        {
                            key: 's2:2',
                            serverName: 'IPv6-Node',
                            remark: 'trojan-pending',
                            protocol: 'trojan',
                            host: '2001:db8::1',
                            port: 8443,
                            probeable: true,
                            reachable: null,
                            consecutiveFailures: 0,
                            excluded: false,
                            latencyMs: null,
                            lastError: '',
                        },
                    ],
                },
            },
        });

        renderWithRouter(<SubscriptionFailoverPanel canProbe={false} />);

        expect(await screen.findByText('[2001:db8::1]:443')).toBeInTheDocument();
        expect(screen.getByText('在线')).toBeInTheDocument();
        expect(screen.getByText('待探测')).toBeInTheDocument();
        expect(screen.queryByText(/nullms/i)).not.toBeInTheDocument();
    });
});
