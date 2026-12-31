import React from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import api from '../../api/client';
import { useConfirm } from '../../contexts/ConfirmContext';
import { renderWithRouter } from '../../test/render';
import AutomationSettingsTab from './AutomationSettingsTab';

vi.mock('../../api/client', () => ({
    default: {
        get: vi.fn(),
        post: vi.fn(),
        put: vi.fn(),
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

describe('AutomationSettingsTab', () => {
    const confirmMock = vi.fn();

    beforeEach(() => {
        api.get.mockReset();
        api.post.mockReset();
        api.put.mockReset();
        useConfirm.mockReset();
        confirmMock.mockReset();
        confirmMock.mockResolvedValue(true);
        useConfirm.mockReturnValue(confirmMock);

        api.get.mockImplementation((url: string) => {
            if (url === '/system/settings') {
                return Promise.resolve({
                    data: {
                        success: true,
                        obj: {
                            automation: {
                                lifecycleEnabled: true,
                                lifecycleDryRunOnly: true,
                                lifecycleIntervalMinutes: 15,
                                lifecycleTimezone: 'Asia/Shanghai',
                                enableTrafficReset: true,
                                enableExpiryDisable: true,
                                enableQuotaDisable: true,
                                enableAutoRestore: true,
                                failoverEnabled: true,
                                failoverProbeIntervalSeconds: 120,
                                failoverProbeTimeoutMs: 3000,
                                failoverFailureThreshold: 2,
                                failoverCircuitBreakerRatio: 0.7,
                                failoverHideMaintenanceNodes: true,
                            },
                        },
                    },
                });
            }
            if (url === '/system/automation/status') {
                return Promise.resolve({
                    data: {
                        success: true,
                        obj: {
                            lifecycle: {
                                running: false,
                                autoSuspendedCount: 1,
                                pendingCount: 1,
                                pendingActions: [
                                    {
                                        id: 'act-1',
                                        serverId: 'srv-1',
                                        serverName: 'HK-1',
                                        username: 'alice',
                                        email: 'alice@example.com',
                                        action: 'reset_traffic',
                                        reason: 'period:2026-12',
                                        attempts: 1,
                                        lastError: 'connection timeout',
                                        updatedAt: '2026-12-29T10:00:00.000Z',
                                    },
                                ],
                                lastRunSummary: null,
                            },
                            failover: {
                                summary: {
                                    circuitBreakerOpen: false,
                                    probeableInbounds: 3,
                                    reachableInbounds: 3,
                                    excludedInbounds: 0,
                                    udpSkippedInbounds: 1,
                                },
                            },
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });
    });

    it('renders cold-start dry-run banner, pending compensation queue, and executes dry-run preview', async () => {
        const user = userEvent.setup();
        api.post.mockImplementation((url: string) => {
            if (url === '/system/automation/lifecycle/preview') {
                return Promise.resolve({
                    data: {
                        success: true,
                        obj: {
                            evaluatedUsers: 2,
                            manuallyDisabledSkipped: 0,
                            actions: [
                                {
                                    userId: 'u-1',
                                    username: 'bob',
                                    email: 'bob@example.com',
                                    action: 'disable_client',
                                    reason: 'quota_exhausted',
                                    usedBytes: 105 * 1024 ** 3,
                                    trafficLimitBytes: 100 * 1024 ** 3,
                                    targetServerNames: ['HK-1'],
                                },
                            ],
                        },
                    },
                });
            }
            throw new Error(`Unexpected POST ${url}`);
        });

        renderWithRouter(<AutomationSettingsTab />);

        expect(await screen.findByText(/当前处于安全冷启动/)).toBeInTheDocument();
        expect(screen.getByText('HK-1')).toBeInTheDocument();
        expect(screen.getByText('alice@example.com')).toBeInTheDocument();
        expect(screen.getByText('1/24')).toBeInTheDocument();

        const previewBtn = screen.getByRole('button', { name: /生成本次影响预览/ });
        await user.click(previewBtn);

        await waitFor(() => {
            expect(api.post).toHaveBeenCalledWith('/system/automation/lifecycle/preview');
        });
        expect(await screen.findByText('bob')).toBeInTheDocument();
    });

    it('saves updated automation settings via PUT /system/settings', async () => {
        const user = userEvent.setup();
        api.put.mockResolvedValue({ data: { success: true } });

        renderWithRouter(<AutomationSettingsTab />);
        const saveBtn = await screen.findByRole('button', { name: /保存自动化配置/ });
        await user.click(saveBtn);

        await waitFor(() => {
            expect(api.put).toHaveBeenCalledWith(
                '/system/settings',
                expect.objectContaining({
                    automation: expect.objectContaining({
                        lifecycleDryRunOnly: true,
                        failoverCircuitBreakerRatio: 0.7,
                    }),
                })
            );
        });
    });

    it('notifies onDirtyChange and preserves empty string draft while editing numeric fields', async () => {
        const user = userEvent.setup();
        const onDirtyChange = vi.fn();

        renderWithRouter(<AutomationSettingsTab onDirtyChange={onDirtyChange} />);
        const intervalInput = await screen.findByLabelText(/巡检间隔/);
        await user.clear(intervalInput);
        expect(intervalInput).toHaveValue(null);
        await user.type(intervalInput, '15');
        expect(intervalInput).toHaveValue(15);
        expect(onDirtyChange).toHaveBeenCalledWith(true);
    });
});
